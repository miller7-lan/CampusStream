import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  classifyNics,
  createPinnedUdpSocket,
  ipInCidr,
} from '../../network/index.js';
import {
  ClockSyncEstimator,
  UdpFrameReassembler,
  decodeCrPacket,
  decodeUdpAck,
  encodeUdpHello,
  encodeUdpKeepalive,
  hostNowUs,
} from '../../transport/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../..');

function killTreeWin(pid) {
  return new Promise((resolve) => {
    if (!pid || process.platform !== 'win32') return resolve(false);
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, () =>
      resolve(true)
    );
  });
}

export function resolveClientEndpoint({ nicSelector = null, allowLoopback = true } = {}) {
  const { valid, rejected } = classifyNics({ allowLoopback: true });
  if (nicSelector && nicSelector !== 'auto' && nicSelector !== '127.0.0.1' && String(nicSelector) !== '1') {
    const sel = String(nicSelector).trim();
    const hit = valid.find(
      (n) => n.ipv4 === sel || String(n.ifIndex) === sel || n.name.toLowerCase() === sel.toLowerCase()
    );
    if (!hit) {
      throw new Error(`Requested NIC '${sel}' not found among valid campus NICs`);
    }
    return { nic: hit, valid, rejected, isSameHostLocal: true };
  }

  if (allowLoopback) {
    return {
      nic: {
        ifIndex: 1,
        name: 'Loopback',
        description: 'Loopback Pseudo-Interface 1',
        ipv4: '127.0.0.1',
        prefixLen: 8,
        gateway: '',
        subnet: '127.0.0.0/8',
        linkSpeedMbps: null,
        isWireless: false,
        isLoopback: true,
        kind: 'loopback',
      },
      valid,
      rejected,
      isSameHostLocal: true,
    };
  }

  const physical = valid.find((n) => !n.isLoopback);
  if (!physical) {
    throw new Error('No physical campus NIC available');
  }
  return { nic: physical, valid, rejected, isSameHostLocal: true };
}

export function consumeStdoutReadyLines(buf) {
  let remaining = buf;
  let nl;
  while ((nl = remaining.indexOf('\n')) >= 0) {
    const line = remaining.slice(0, nl).trim();
    remaining = remaining.slice(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.ready) {
        return { readyInfo: parsed, remaining };
      }
    } catch {
      // ignore non-json log lines if any
    }
  }
  return { readyInfo: null, remaining };
}

export async function spawnHostDaemonProcess({
  nic = null,
  allowLoopback = true,
  httpsPort = 0,
  udpPort = 0,
  pin = '246810',
  source = 'testpattern',
  encoderMode = 'auto',
  audioSource = 'off',
  preset = 'balanced',
  codec = null,
  certDir = null,
  noMdns = true,
  startupTimeoutMs = 15_000,
} = {}) {
  const args = [
    path.join(REPO_ROOT, 'transport', 'host_daemon.js'),
    '--https-port',
    String(httpsPort),
    '--udp-port',
    String(udpPort),
    '--pin',
    String(pin),
    '--source',
    String(source),
    '--encoder-mode',
    String(encoderMode),
    '--audio-source',
    String(audioSource),
    '--preset',
    String(preset),
    '--json-ready',
  ];
  if (allowLoopback) args.push('--allow-loopback');
  if (nic) args.push('--nic', String(nic));
  if (codec) args.push('--codec', String(codec));
  if (certDir) args.push('--cert-dir', String(certDir));
  if (noMdns) args.push('--no-mdns');

  const proc = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stderrLines = [];
  proc.stderr.on('data', (chunk) => {
    for (const l of chunk.toString('utf8').split(/\r?\n/)) {
      if (l.trim()) stderrLines.push(l);
    }
  });

  const readyInfo = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;
    const timer = setTimeout(async () => {
      if (!settled) {
        settled = true;
        if (proc.pid) {
          await killTreeWin(proc.pid);
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error(`host_daemon startup timeout (${startupTimeoutMs}ms). stderr: ${stderrLines.join(' | ')}`));
      }
    }, startupTimeoutMs);

    proc.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`host_daemon exited early (${code}). stderr: ${stderrLines.join(' | ')}`));
      }
    });

    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBuf += chunk.toString('utf8');
      const res = consumeStdoutReadyLines(stdoutBuf);
      stdoutBuf = res.remaining;
      if (res.readyInfo) {
        settled = true;
        clearTimeout(timer);
        resolve(res.readyInfo);
      }
    });
  });

  const isPidAlive = (pid) => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const stop = async () => {
    if (proc.exitCode === null) {
      let sentGraceful = false;
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write('{"cmd":"shutdown"}\n');
          proc.stdin.end();
          sentGraceful = true;
        }
      } catch {
        // ignore
      }

      if (!sentGraceful) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }

      const exited = await Promise.race([
        new Promise((resolve) => proc.once('exit', () => resolve(true))),
        new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
      ]);
      if (!exited && proc.exitCode === null && proc.pid) {
        await killTreeWin(proc.pid);
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        await Promise.race([
          new Promise((resolve) => proc.once('exit', () => resolve(true))),
          new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
        ]);
      }
    }

    if (readyInfo?.agentPid && isPidAlive(readyInfo.agentPid)) {
      await killTreeWin(readyInfo.agentPid);
    }
  };

  return { proc, readyInfo, stderrLines, stop };
}

export function httpsRequestJson({ host, port, method = 'GET', pathname = '/', headers = {}, body = null, caPem = null, rejectUnauthorized = true }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        port,
        method,
        path: pathname,
        headers,
        ca: caPem || undefined,
        rejectUnauthorized,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const ct = String(res.headers['content-type'] || '');
          let parsed = null;
          if (ct.includes('application/json')) {
            try {
              parsed = JSON.parse(buf.toString('utf8'));
            } catch {
              parsed = null;
            }
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, raw: buf, json: parsed });
        });
      }
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }
    req.end();
  });
}

export class BenchmarkMediaClient extends EventEmitter {
  constructor({
    host,
    httpsPort,
    pin,
    transport = 'udp',
    localIp = '127.0.0.1',
    ifIndex = 1,
    caPem = null,
  }) {
    super();
    this.host = host;
    this.httpsPort = httpsPort;
    this.pin = pin;
    this.transport = transport === 'wss' ? 'wss' : 'udp';
    this.localIp = localIp;
    this.ifIndex = ifIndex;
    this.caPem = caPem;

    this.ws = null;
    this.udpSock = null;
    this.reassembler = new UdpFrameReassembler({
      maxInFlight: 32,
      ttlMs: 150,
      onDrop: (drop) => this.emit('udpDrop', drop),
    });
    this.clockEstimator = new ClockSyncEstimator({ maxSamples: 16 });
    this.authOk = null;
    this.sessionToken = null;
    this.hostUdpPort = 0;

    this._pendingClockPings = new Map();
    this._pendingRpcs = new Map();
    this._pendingInputAcks = new Map();
    this._keepaliveTimer = null;
    this._clockSeq = 1;
    this._rpcId = 1;
    this._closed = false;
  }

  async connect() {
    if (!this.caPem) {
      const caRes = await httpsRequestJson({
        host: this.host,
        port: this.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      if (caRes.statusCode !== 200) {
        throw new Error(`Failed to fetch /ca.crt (status=${caRes.statusCode})`);
      }
      this.caPem = caRes.raw.toString('utf8');
    }

    this.ws = new WebSocket(`wss://${this.host}:${this.httpsPort}/ws`, {
      ca: this.caPem,
      perMessageDeflate: false,
      rejectUnauthorized: true,
    });

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WSS connect timeout')), 8000);
      this.ws.once('open', () => {
        clearTimeout(t);
        if (this.ws._socket && typeof this.ws._socket.setNoDelay === 'function') {
          this.ws._socket.setNoDelay(true);
        }
        resolve();
      });
      this.ws.once('error', (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    this.ws.on('message', (data, isBinary) => {
      const tRecvUs = hostNowUs();
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        try {
          const packet = decodeCrPacket(buf);
          this.emit('crPacket', { packet, wireBytes: buf.length, tRecvUs, via: 'wss' });
        } catch {
          // ignore
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'clock_pong') {
        const pending = this._pendingClockPings.get(msg.seq);
        if (pending) {
          this._pendingClockPings.delete(msg.seq);
          clearTimeout(pending.timer);
          pending.resolve({ ...msg, clientRecvUs: tRecvUs });
        }
        return;
      }

      if (msg.type === 'input_ack') {
        const pending = this._pendingInputAcks.get(msg.seq);
        if (pending) {
          this._pendingInputAcks.delete(msg.seq);
          clearTimeout(pending.timer);
          pending.resolve({ ...msg, clientRecvUs: tRecvUs });
        }
        return;
      }

      if (msg.type === 'preset_changed' || msg.type === 'display_changed' || msg.type === 'rpc_result' || msg.type === 'clipboard_data' || msg.type === 'clipboard_ack') {
        if (msg.id && this._pendingRpcs.has(msg.id)) {
          const pending = this._pendingRpcs.get(msg.id);
          this._pendingRpcs.delete(msg.id);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
        this.emit('rpcEvent', msg);
        return;
      }

      if (msg.type === 'error' && msg.id && this._pendingRpcs.has(msg.id)) {
        const pending = this._pendingRpcs.get(msg.id);
        this._pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        pending.reject(new Error(msg.message || msg.code || 'WS RPC error'));
        return;
      }

      this.emit('controlMessage', msg);
    });

    this.ws.once('close', (code, reason) => {
      if (!this._closed) {
        this.emit('unexpectedClose', { code, reason: reason?.toString('utf8') || '' });
      }
    });

    // Authenticate
    const authOk = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('auth timeout')), 8000);
      const onMsg = (msg) => {
        if (msg.type === 'auth_ok') {
          clearTimeout(timer);
          this.off('controlMessage', onMsg);
          resolve(msg);
        } else if (msg.type === 'auth_error') {
          clearTimeout(timer);
          this.off('controlMessage', onMsg);
          reject(new Error(`auth_error: ${msg.code}`));
        }
      };
      this.on('controlMessage', onMsg);
      this.ws.send(
        JSON.stringify({
          type: 'auth',
          pin: this.pin,
          clientType: 'benchmark',
          mediaTransport: this.transport,
        })
      );
    });

    this.authOk = authOk;
    this.sessionToken = authOk.sessionToken;
    this.hostUdpPort = authOk.udpPort || authOk.hostUdpPort;

    if (this.transport === 'udp') {
      await this._registerUdp();
    }
    return authOk;
  }

  async _registerUdp() {
    if (ipInCidr(this.localIp, '198.18.0.0/15') || ipInCidr(this.localIp, '169.254.0.0/16')) {
      throw new Error(`Refusing disallowed UDP local IP ${this.localIp}`);
    }
    this.udpSock = createPinnedUdpSocket({
      ifIndex: this.ifIndex,
      localIpv4: this.localIp,
      port: 0,
    });

    const nonce = crypto.randomBytes(8);
    const ackPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UDP CRUH/CRUA handshake timeout')), 5000);
      const onData = (buf) => {
        const ack = decodeUdpAck(buf);
        if (ack && ack.clientNonce.equals(nonce)) {
          clearTimeout(timer);
          this.udpSock.off('message', onData);
          resolve(ack);
        }
      };
      this.udpSock.on('message', onData);
    });

    this.udpSock.on('message', (buf, rinfo) => {
      const tRecvUs = hostNowUs();
      if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'CRUA') return;
      const res = this.reassembler.pushDatagram(buf, `${rinfo.address}:${rinfo.port}`);
      if (res && res.complete) {
        this.emit('crPacket', {
          packet: res.packet,
          wireBytes: res.rawPacket.length,
          tRecvUs,
          via: 'udp',
        });
      }
    });

    const hello = encodeUdpHello({ token: this.sessionToken, clientNonce: nonce });
    this.udpSock.send(hello, this.hostUdpPort, this.host);
    const ack = await ackPromise;

    this._keepaliveTimer = setInterval(() => {
      if (!this._closed && this.udpSock) {
        try {
          this.udpSock.send(encodeUdpKeepalive({ token: this.sessionToken }), this.hostUdpPort, this.host);
        } catch {
          // ignore
        }
      }
    }, 5000);
    if (typeof this._keepaliveTimer.unref === 'function') this._keepaliveTimer.unref();

    return ack;
  }

  async clockPingOnce() {
    const seq = this._clockSeq++;
    const clientSendUs = Number(hostNowUs());
    const pong = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingClockPings.delete(seq);
        reject(new Error('clock_ping timeout'));
      }, 3000);
      this._pendingClockPings.set(seq, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'clock_ping', seq, clientSendUs }));
    });
    return this.clockEstimator.addSample({
      clientSendUs: pong.clientSendUs,
      hostRecvUs: pong.hostRecvUs,
      hostSendUs: pong.hostSendUs,
      clientRecvUs: pong.clientRecvUs,
    });
  }

  async calibrateClock(samples = 9) {
    let est = null;
    for (let i = 0; i < samples; i += 1) {
      est = await this.clockPingOnce();
    }
    return est;
  }

  async sendRpc(payload, timeoutMs = 8000) {
    const id = this._rpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpcs.delete(id);
        reject(new Error(`WS RPC ${payload.type} timeout`));
      }, timeoutMs);
      this._pendingRpcs.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...payload, id }));
    });
  }

  async setPreset(opts) {
    return this.sendRpc({ type: 'set_preset', ...opts });
  }

  async requestIdr() {
    return this.sendRpc({ type: 'request_idr' });
  }

  async sendMousePing(seq) {
    const clientTsUs = Number(hostNowUs());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingInputAcks.delete(seq);
        reject(new Error('input_ack timeout'));
      }, 3000);
      this._pendingInputAcks.set(seq, { resolve, reject, timer });
      this.ws.send(
        JSON.stringify({
          type: 'input_mouse',
          mode: 'rel',
          dx: 0,
          dy: 0,
          buttons: 0,
          seq,
          clientTsUs,
          ack: true,
        })
      );
    });
  }

  async fetchTelemetry() {
    const res = await httpsRequestJson({
      host: this.host,
      port: this.httpsPort,
      pathname: '/api/telemetry',
      headers: { Authorization: `Bearer ${this.sessionToken}` },
      caPem: this.caPem,
      rejectUnauthorized: true,
    });
    if (res.statusCode !== 200) {
      throw new Error(`/api/telemetry failed (${res.statusCode})`);
    }
    return res.json;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
    for (const p of this._pendingClockPings.values()) clearTimeout(p.timer);
    for (const p of this._pendingRpcs.values()) clearTimeout(p.timer);
    for (const p of this._pendingInputAcks.values()) clearTimeout(p.timer);
    this._pendingClockPings.clear();
    this._pendingRpcs.clear();
    this._pendingInputAcks.clear();

    if (this.udpSock) {
      await new Promise((resolve) => this.udpSock.close(resolve));
      this.udpSock = null;
    }
    if (this.ws) {
      await new Promise((resolve) => {
        if (this.ws.readyState === WebSocket.CLOSED) return resolve();
        this.ws.once('close', resolve);
        try {
          this.ws.close();
        } catch {
          resolve();
        }
        setTimeout(resolve, 1000);
      });
      this.ws = null;
    }
  }
}

export function ensureReportsDir(outDir = path.join(REPO_ROOT, 'benchmarks', 'reports')) {
  fs.mkdirSync(outDir, { recursive: true });
  return outDir;
}
