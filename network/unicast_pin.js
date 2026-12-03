import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { ipInCidr } from './nic_classifier.js';
import { connectDarwinTcp, darwinRoute, darwinUdp, pinDarwinFd } from './darwin.js';

const require = createRequire(import.meta.url);

export const IP_UNICAST_IF = 31;
export const IP_BOUND_IF = 25;
export const IPPROTO_IP = 0;

let cachedNative = null;
function loadNativeAddon() {
  if (cachedNative) return cachedNative;
  cachedNative = require('./native/win_net_native.node');
  return cachedNative;
}

export function pinSocketToInterface(socketHandleOrFd, ifIndex, localIpv4 = null) {
  if (!Number.isInteger(ifIndex) || ifIndex <= 0 || ifIndex > 0xffffffff) {
    throw new Error(`ifIndex must be a positive integer (1..4294967295), got ${ifIndex}`);
  }
  const handle =
    socketHandleOrFd && typeof socketHandleOrFd === 'object' && 'socketHandle' in socketHandleOrFd
      ? socketHandleOrFd.socketHandle
      : socketHandleOrFd;

  if (typeof handle !== 'number' && typeof handle !== 'bigint') {
    throw new Error('socketHandleOrFd must be a native Winsock SOCKET handle (number or BigInt)');
  }

  if (process.platform === 'darwin') return pinDarwinFd(handle, ifIndex, localIpv4);
  const res = loadNativeAddon().pinSocketHandle(handle, ifIndex);
  if (!res.ok) {
    const err = new Error(
      `Failed to pin socket handle to ifIndex=${ifIndex} (wsaError=${res.wsaError}, verified=${res.verifiedIfIndex})`
    );
    err.code = 'ERR_IP_UNICAST_IF';
    err.wsaError = res.wsaError;
    throw err;
  }

  return {
    ok: true,
    ipUnicastIf: IP_UNICAST_IF,
    ifIndex,
    verifiedIfIndex: res.verifiedIfIndex,
    localIpv4,
  };
}

export class PinnedUdpSocket extends EventEmitter {
  constructor(nativeInfo, native) {
    super();
    this._native = native;
    this._handle = nativeInfo.handle;
    this.socketHandle = nativeInfo.socketHandle;
    this.localIp = nativeInfo.localIp;
    this.localPort = nativeInfo.localPort;
    this.verifiedIfIndex = nativeInfo.verifiedIfIndex;
    this._closed = false;

    this._native.udpOnMessage(this._handle, (buf, remoteIp, remotePort, errCode) => {
      if (this._closed) return;
      if (errCode) {
        const err = new Error(`UDP receive error (WSA ${errCode})`);
        err.wsaError = errCode;
        this.emit('error', err);
        return;
      }
      this.emit('message', buf, {
        address: remoteIp,
        family: 'IPv4',
        port: remotePort,
        size: buf.length,
      });
    });
  }

  send(msg, port, host, callback) {
    if (this._closed) {
      const err = new Error('UDP socket is closed');
      err.code = 'ERR_SOCKET_CLOSED';
      if (callback) return callback(err);
      throw err;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      const err = new Error(`port must be an integer between 1 and 65535, got ${port}`);
      err.code = 'ERR_INVALID_PORT';
      if (callback) return callback(err);
      throw err;
    }
    const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
    try {
      const sent = this._native.udpSend(this._handle, buf, port, host);
      if (callback) callback(null, sent);
      return sent;
    } catch (err) {
      if (callback) return callback(err);
      throw err;
    }
  }

  address() {
    return {
      address: this.localIp,
      family: 'IPv4',
      port: this.localPort,
    };
  }

  getPinnedIfIndex() {
    if (this._closed) return this.verifiedIfIndex;
    return this._native.udpInfo(this._handle).verifiedIfIndex;
  }

  close(callback) {
    if (!this._closed) {
      this._closed = true;
      this._native.udpClose(this._handle);
      if (process.platform === 'darwin') this.socketHandle = -1;
      this.emit('close');
    }
    if (callback) queueMicrotask(callback);
  }
}

export function createPinnedUdpSocket({ ifIndex, localIpv4, port = 0, reuseAddr = false }) {
  if (!Number.isInteger(ifIndex) || ifIndex <= 0 || ifIndex > 0xffffffff) {
    throw new Error(`ifIndex must be a positive integer (1..4294967295), got ${ifIndex}`);
  }
  if (!net.isIPv4(localIpv4)) {
    throw new Error(`localIpv4 must be a valid IPv4 address, got ${localIpv4}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`port must be an integer between 0 and 65535, got ${port}`);
  }
  const native = process.platform === 'darwin' ? darwinUdp : loadNativeAddon();
  const info = native.createPinnedUdpSocket({
    ifIndex,
    localIp: localIpv4,
    port,
    reuseAddr: Boolean(reuseAddr),
  });
  return new PinnedUdpSocket(info, native);
}

export class PinnedTcpStream extends Duplex {
  constructor(nativeInfo, native) {
    // Use allowHalfOpen: true on Duplex so tls.TLSSocket can flush close_notify on peer EOF
    // before writable end; our deferred 'end' handler below closes plain non-TLS streams cleanly.
    super({ allowHalfOpen: true, autoDestroy: true });
    this._native = native;
    this._handle = nativeInfo.handle;
    this.socketHandle = nativeInfo.socketHandle;
    this.localAddress = nativeInfo.localIp;
    this.localPort = nativeInfo.localPort;
    this.remoteAddress = nativeInfo.remoteIp;
    this.remotePort = nativeInfo.remotePort;
    this.remoteFamily = 'IPv4';
    this.verifiedIfIndex = nativeInfo.verifiedIfIndex;
    this._closedNative = false;
    this._shutdownSent = false;
    this._inactivityTimer = null;

    this.once('end', () => {
      setImmediate(() => {
        if (!this.destroyed && !this.writableEnded) {
          this.end();
        }
      });
    });

    this._native.tcpOnData(this._handle, (kind, chunk, errCode) => {
      if (this._closedNative) return;
      if (kind === 0 && chunk) {
        this.push(chunk);
      } else if (kind === 1) {
        this.push(null);
      } else if (kind === 2) {
        const err = new Error(`Pinned TCP socket error (WSA ${errCode})`);
        err.wsaError = errCode;
        this.destroy(err);
      }
    });
  }

  _read() {
    // Data is pushed asynchronously from native WSAEventSelect receiver thread.
  }

  _write(chunk, encoding, callback) {
    if (this._closedNative || this._shutdownSent) {
      return callback(new Error('TCP stream is closed'));
    }
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      this._native.tcpSend(this._handle, buf);
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    if (!this._closedNative && !this._shutdownSent) {
      this._shutdownSent = true;
      try {
        this._native.tcpShutdownSend(this._handle);
      } catch (err) {
        return callback(err);
      }
    }
    callback();
  }

  _destroy(err, callback) {
    this._clearInactivityTimer();
    this._closeNative();
    callback(err);
  }

  _closeNative() {
    if (!this._closedNative) {
      this._closedNative = true;
      this._native.tcpClose(this._handle);
    }
  }

  _clearInactivityTimer() {
    if (this._inactivityTimer) {
      clearTimeout(this._inactivityTimer);
      this._inactivityTimer = null;
    }
  }

  address() {
    return {
      address: this.localAddress,
      family: 'IPv4',
      port: this.localPort,
    };
  }

  setNoDelay() {
    // TCP_NODELAY=1 is enabled at native socket creation time.
    return this;
  }

  setKeepAlive() {
    return this;
  }

  setTimeout(msecs, callback) {
    this._clearInactivityTimer();
    if (typeof callback === 'function') {
      this.once('timeout', callback);
    }
    if (msecs > 0) {
      this._inactivityTimer = setTimeout(() => {
        this.emit('timeout');
      }, msecs);
      if (typeof this._inactivityTimer.unref === 'function') {
        this._inactivityTimer.unref();
      }
    }
    return this;
  }

  ref() {
    if (!this._closedNative && typeof this._native.tcpSetRef === 'function') {
      this._native.tcpSetRef(this._handle, true);
    }
    return this;
  }

  unref() {
    if (!this._closedNative && typeof this._native.tcpSetRef === 'function') {
      this._native.tcpSetRef(this._handle, false);
    }
    return this;
  }
}

export async function connectPinnedTcp({ ifIndex, localIpv4, host, port, timeoutMs = 2000 }) {
  if (!Number.isInteger(ifIndex) || ifIndex <= 0 || ifIndex > 0xffffffff) {
    throw new Error(`ifIndex must be a positive integer (1..4294967295), got ${ifIndex}`);
  }
  if (!net.isIPv4(localIpv4)) {
    throw new Error(`localIpv4 must be a valid IPv4 address, got ${localIpv4}`);
  }
  if (!net.isIPv4(host)) {
    throw new Error(`host must be a valid IPv4 address, got ${host}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port must be an integer between 1 and 65535, got ${port}`);
  }
  if (process.platform === 'darwin') {
    return connectDarwinTcp({ ifIndex, localIpv4, host, port, timeoutMs });
  }
  const native = loadNativeAddon();
  const info = await native.createPinnedTcpConnection({
    ifIndex,
    localIp: localIpv4,
    host,
    port,
    timeoutMs,
  });
  return new PinnedTcpStream(info, native);
}

export function getBestRoute(destIpv4, ifIndex = 0) {
  if (!net.isIPv4(destIpv4)) {
    throw new Error(`Invalid IPv4 address: ${destIpv4}`);
  }
  if (!Number.isInteger(ifIndex) || ifIndex < 0 || ifIndex > 0xffffffff) {
    throw new Error(`ifIndex must be an integer between 0 and 4294967295, got ${ifIndex}`);
  }
  return process.platform === 'darwin' ? darwinRoute(destIpv4, ifIndex)
    : loadNativeAddon().getBestRoute(destIpv4, ifIndex);
}

export function verifyCrossSubnetEgress({ ifIndex, localIpv4, destIpv4 }) {
  const unpinned = getBestRoute(destIpv4, 0);
  const pinned = getBestRoute(destIpv4, ifIndex);

  const unpinnedHijackedByMeta =
    ipInCidr(unpinned.srcIp, '198.18.0.0/15') || ipInCidr(unpinned.nextHop, '198.18.0.0/15');
  const pinnedBypassesMeta =
    pinned.status === 0 &&
    pinned.ifIndex === ifIndex &&
    (!localIpv4 || pinned.srcIp === localIpv4) &&
    !ipInCidr(pinned.srcIp, '198.18.0.0/15') &&
    !ipInCidr(pinned.nextHop, '198.18.0.0/15');

  return {
    destIpv4,
    targetIfIndex: ifIndex,
    unpinned,
    pinned,
    unpinnedHijackedByMeta,
    pinnedBypassesMeta,
  };
}

export function diagnosePublicFirewall({ ports = [48443, 48444], exePaths = [process.execPath] } = {}) {
  if (process.platform === 'darwin') {
    return { supported: false, publicProfileActive: false, firewallEnabled: false,
      defaultInboundAction: 'unknown', matchedRules: [], missingPorts: [], missingExePaths: [],
      remediationHint: null };
  }
  const native = loadNativeAddon();
  const res = native.checkPublicFirewall({ ports, exePaths });
  const needsRule =
    Boolean(res.supported) &&
    Boolean(res.publicProfileActive) &&
    Boolean(res.firewallEnabled) &&
    res.defaultInboundAction === 'block' &&
    ((res.missingPorts?.length ?? 0) > 0 || (res.missingExePaths?.length ?? 0) > 0);

  return {
    ...res,
    remediationHint: needsRule
      ? `Run elevated setup once to permit inbound TCP/UDP ports [${(res.missingPorts || []).join(', ')}] on the Public firewall profile.`
      : null,
  };
}
