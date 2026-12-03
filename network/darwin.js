import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import { closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';

const require = createRequire(import.meta.url);
const commandOptions = { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' } };
let cachedNative = null;
const native = () => {
  if (cachedNative) return cachedNative;
  try {
    cachedNative = require('./native/darwin_net.node');
    return cachedNative;
  } catch (err) {
    const wrapped = new Error(
      `Failed to load darwin_net.node (run 'npm run build:native' on macOS): ${err.message}`
    );
    wrapped.code = 'ERR_NATIVE_ADDON_LOAD';
    wrapped.cause = err;
    throw wrapped;
  }
};

export function darwinAdapters(interfaces, hardwarePorts, indexOf) {
  const ports = new Map();
  for (const match of hardwarePorts.matchAll(/^Hardware Port: (.+)\r?\nDevice: (\S+)/gm)) {
    ports.set(match[2], match[1].trim());
  }
  return Object.entries(interfaces).map(([name, addresses]) => {
    const ifIndex = indexOf(name);
    const description = ports.get(name) ?? name;
    return {
      ifIndex, name, description,
      operStatus: ifIndex ? 1 : 0,
      hardwareInterface: /^en\d+$/.test(name) && ports.has(name),
      ifType: name === 'lo0' ? 24 : (/Wi-Fi|AirPort|802\.11/i.test(description) ? 71 : 6),
      unicastAddresses: (addresses || []).filter((a) => a.family === 'IPv4' && a.cidr)
        .map((a) => ({ ip: a.address, prefixLen: Number(a.cidr.split('/')[1]) })),
    };
  });
}

export function enumerateDarwinAdapters() {
  const ports = execFileSync('/usr/sbin/networksetup', ['-listallhardwareports'], commandOptions);
  return darwinAdapters(os.networkInterfaces(), ports, native().interfaceIndex);
}

export function darwinRoute(ip, ifIndex) {
  const failure = { status: 1, ifIndex: 0, srcIp: '', nextHop: '', metric: 0 };
  const addon = native();
  try {
    const args = ['-n', 'get', '-inet'];
    if (ifIndex) {
      const name = typeof addon.interfaceName === 'function'
        ? addon.interfaceName(ifIndex)
        : Object.keys(os.networkInterfaces()).find((s) => addon.interfaceIndex(s) === ifIndex);
      if (!name) return failure;
      args.push('-ifscope', name);
    }
    const route = execFileSync('/sbin/route', [...args, ip], commandOptions);
    const name = /^\s*interface:\s*(\S+)/m.exec(route)?.[1];
    const actualIndex = name ? addon.interfaceIndex(name) : 0;
    if (!actualIndex || (ifIndex && ifIndex !== actualIndex)) return failure;
    const gateway = /^\s*gateway:\s*(\S+)/m.exec(route)?.[1];
    return { status: 0, ifIndex: actualIndex, srcIp: addon.routeSource(ifIndex, ip),
      nextHop: net.isIPv4(gateway ?? '') ? gateway : '', metric: 0 };
  } catch {
    return failure;
  }
}

export function pinDarwinFd(handle, ifIndex, localIpv4) {
  const verifiedIfIndex = native().pin(Number(handle), ifIndex);
  return { ok: true, ipBoundIf: 25, ifIndex, verifiedIfIndex, localIpv4 };
}

// Adapt Node's descriptor ownership and event loop to PinnedUdpSocket's native contract.
export const darwinUdp = {
  createPinnedUdpSocket({ ifIndex, localIp, port, reuseAddr }) {
    const addon = native();
    const socket = dgram.createSocket('udp4');
    const fd = addon.openBound(ifIndex, localIp, port, true, reuseAddr);
    try {
      socket.bind({ fd, exclusive: true });
    } catch (error) {
      closeSync(fd);
      socket.close();
      throw error;
    }
    return { handle: { fd, socket }, socketHandle: fd, localIp,
      localPort: socket.address().port, verifiedIfIndex: ifIndex };
  },
  udpOnMessage({ socket }, callback) {
    socket.on('message', (buf, peer) => callback(buf, peer.address, peer.port, 0));
    socket.on('error', (error) => callback(null, '', 0, error.errno || -1));
  },
  udpSend({ fd }, buffer, port, host) { return native().sendUdp(fd, buffer, port, host); },
  udpInfo({ fd }) { return { verifiedIfIndex: native().boundIndex(fd) }; },
  udpClose({ socket }) { socket.close(); },
};

export async function connectDarwinTcp({ ifIndex, localIpv4, host, port, timeoutMs }) {
  const fd = native().openBound(ifIndex, localIpv4, 0, false, false);
  let socket;
  try {
    // Defer the initial read until connect completes on this pre-bound descriptor.
    socket = new net.Socket({ fd, readable: true, writable: true, manualStart: true });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  socket.socketHandle = fd;
  socket.verifiedIfIndex = ifIndex;
  socket.once('close', () => { socket.socketHandle = -1; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error('Pinned TCP connect timed out')), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onError = (error) => { cleanup(); reject(error); };
      const onClose = () => { cleanup(); reject(new Error('Pinned TCP socket closed before connect')); };
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.connect({ host, port, family: 4 }, () => {
        cleanup();
        resolve();
      });
    });
    return socket.setNoDelay(true);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
