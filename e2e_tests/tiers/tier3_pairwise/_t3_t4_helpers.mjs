import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ERROR_CODES, HarnessError } from '../../lib/report_writer.mjs';
import { listValidCampusNics, listRejectedNics } from '../../../network/nic_classifier.js';
import { createPinnedUdpSocket } from '../../../network/unicast_pin.js';
import { buildSanitizedProxyEnv, directFetch } from '../../../network/proxy_guard.js';
import {
  CR_HEADER_BYTES,
  CR_MAGIC,
  CR_MSG_AUDIO,
  CR_MSG_VIDEO,
  UdpFrameReassembler,
  decodeCrPacket,
  decodeUdpAck,
  encodeUdpHello,
  encodeUdpInput,
  encodeUdpKeepalive,
} from '../../../transport/protocol.js';

export const CRPC_MAGIC = 'CRPC';
export const CRPC_FRAME_RPC_RESPONSE = 1;
export const CRPC_FRAME_STATUS_EVENT = 2;
export const CRPC_FRAME_VIDEO_FRAME = 3;
export const CRPC_FRAME_AUDIO_FRAME = 4;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function requireTargets(ctx, relPaths) {
  const resolved = {};
  for (const rel of relPaths) {
    const abs = path.join(ctx.workspaceRoot, rel);
    ctx.assert.assertTargetExists(abs, `Missing required product target: ${rel}`);
    resolved[rel] = abs;
  }
  return resolved;
}

export function resolveEntrypoints(ctx) {
  const paths = {
    hostDaemon: 'transport/host_daemon.js',
    winClient: 'client-win/win_client.js',
    rendezvous: 'network/rendezvous.js',
    nicClassifier: 'network/nic_classifier.js',
    benchLatency: 'benchmarks/bench_latency.js',
    benchBandwidth: 'benchmarks/bench_bandwidth.js',
    benchPresets: 'benchmarks/bench_presets.js',
    hostAgent: 'host-agent/agent.py',
  };
  const resolved = requireTargets(ctx, Object.values(paths));
  return {
    hostDaemon: resolved[paths.hostDaemon],
    winClient: resolved[paths.winClient],
    rendezvous: resolved[paths.rendezvous],
    nicClassifier: resolved[paths.nicClassifier],
    benchLatency: resolved[paths.benchLatency],
    benchBandwidth: resolved[paths.benchBandwidth],
    benchPresets: resolved[paths.benchPresets],
    hostAgent: resolved[paths.hostAgent],
    pythonCmd: ctx.proc.resolvePythonCmd(ctx.workspaceRoot),
  };
}

export function createTempDir(ctx, prefix = 'crd-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ctx.onCleanup(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      // best effort cleanup
    }
  });
  return dir;
}

export function getUnusedLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function waitForCondition(
  predicateFn,
  { timeoutMs = 6000, intervalMs = 50, label = 'condition' } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicateFn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new HarnessError(
    ERROR_CODES.ASSERTION_FAILED,
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`
  );
}

export async function startHostDaemon(
  ctx,
  {
    nic = '127.0.0.1',
    allowLoopback = true,
    httpsPort = 0,
    udpPort = 0,
    pin = '123456',
    source = 'testpattern',
    encoderMode = 'auto',
    audioSource = 'synthetic',
    codec = null,
    preset = 'balanced',
    certDir = null,
    rendezvousUrl = null,
    roomCode = null,
    ipcMode = 'tcp',
    noMdns = true,
    extraArgs = [],
    env = null,
    readyTimeoutMs = 15000,
  } = {}
) {
  const ep = resolveEntrypoints(ctx);
  // Register temp dir BEFORE spawning daemon so LIFO cleanup stops daemon first, then removes certDir
  const resolvedCertDir = certDir || createTempDir(ctx, 'crd-daemon-cert-');

  const args = [
    ep.hostDaemon,
    '--nic',
    String(nic),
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
    '--cert-dir',
    resolvedCertDir,
    '--ipc-mode',
    String(ipcMode),
    '--json-ready',
  ];
  if (allowLoopback) args.push('--allow-loopback');
  if (codec) args.push('--codec', String(codec));
  if (rendezvousUrl) args.push('--rendezvous-url', String(rendezvousUrl));
  if (roomCode) args.push('--room-code', String(roomCode));
  if (noMdns) args.push('--no-mdns');
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);

  const spawnEnv = env || buildSanitizedProxyEnv(process.env);

  const handle = await ctx.proc.spawnManaged(process.execPath, args, {
    cwd: ctx.workspaceRoot,
    env: spawnEnv,
    checkExistsPath: ep.hostDaemon,
    readyPattern: /\{"ready":true,[^\r\n]+\}/,
    readyTimeoutMs,
  });

  const m = handle.getStdout().match(/\{"ready":true,[^\r\n]+\}/);
  ctx.assert.ok(m, `host_daemon.js did not emit ready JSON. stdout=${handle.getStdout()} stderr=${handle.getStderr()}`);
  const readyInfo = JSON.parse(m[0]);

  ctx.onCleanup(async () => {
    try {
      handle.sendStdin('{"cmd":"shutdown"}\n');
      await handle._waitExit(2500);
    } catch {
      // ignore
    }
    await handle.stop(1500);
    if (readyInfo.agentPid && ctx.proc.isPidAlive(readyInfo.agentPid)) {
      await ctx.proc.killProcessTree(readyInfo.agentPid);
    }
    const deadDeadline = Date.now() + 1500;
    while (readyInfo.agentPid && ctx.proc.isPidAlive(readyInfo.agentPid) && Date.now() < deadDeadline) {
      await sleep(50);
    }
  });

  const primaryEp = readyInfo.endpoints?.[0];
  const primaryIp = primaryEp?.ip || (nic === 'auto' ? '127.0.0.1' : String(nic));
  const actualHttpsPort = readyInfo.httpsPort;
  const actualUdpPort = readyInfo.udpPort;

  const caCertPath = path.join(resolvedCertDir, 'ca-cert.pem');
  const caCertPem = fs.existsSync(caCertPath) ? fs.readFileSync(caCertPath, 'utf8') : null;

  return {
    handle,
    readyInfo,
    httpsPort: actualHttpsPort,
    udpPort: actualUdpPort,
    primaryIp,
    httpsUrl: `https://${primaryIp}:${actualHttpsPort}`,
    wssUrl: `wss://${primaryIp}:${actualHttpsPort}/ws`,
    pin: readyInfo.pin || String(pin),
    certSha256: readyInfo.certSha256,
    certDir: resolvedCertDir,
    caCertPath,
    caCertPem,
    pid: readyInfo.pid,
    agentPid: readyInfo.agentPid,
    endpoints: readyInfo.endpoints || [],
  };
}

export async function startRendezvousDaemon(ctx, { host = '127.0.0.1', port = 0, env = null } = {}) {
  const ep = resolveEntrypoints(ctx);
  const chosenPort = port === 0 ? await getUnusedLoopbackPort() : port;
  const spawnEnv = {
    ...(env || buildSanitizedProxyEnv(process.env)),
    RENDEZVOUS_HOST: host,
    RENDEZVOUS_PORT: String(chosenPort),
  };

  const handle = await ctx.proc.spawnManaged(process.execPath, [ep.rendezvous], {
    cwd: ctx.workspaceRoot,
    env: spawnEnv,
    checkExistsPath: ep.rendezvous,
    readyPattern: /listening on https?:\/\/[^\s]+/i,
    readyTimeoutMs: 8000,
  });

  ctx.onCleanup(async () => {
    await handle.stop(1500);
  });

  const out = handle.getStdout();
  const match = out.match(/listening on (https?:\/\/[^\s]+)/i);
  const baseUrl = match ? match[1] : `http://${host}:${chosenPort}`;
  return {
    handle,
    host,
    port: chosenPort,
    baseUrl,
  };
}

export async function startWinClientBridge(
  ctx,
  {
    uri = null,
    host = null,
    port = null,
    udpPort = null,
    pin = null,
    certSha256 = null,
    caFile = null,
    rendezvous = null,
    room = null,
    nic = 'auto',
    transport = 'auto',
    mode = 'balanced',
    allowLoopback = false,
    localPort = 0,
    mdns = false,
    extraArgs = [],
    env = null,
    readyTimeoutMs = 15000,
  } = {}
) {
  const ep = resolveEntrypoints(ctx);
  const args = [
    ep.winClient,
    '--local-port',
    String(localPort),
    '--nic',
    String(nic),
    '--transport',
    String(transport),
    '--mode',
    String(mode),
    '--headless',
    '--keep-alive',
    '--json-ready',
  ];
  if (allowLoopback) args.push('--allow-loopback');
  if (mdns) args.push('--mdns');
  if (uri) args.push('--uri', String(uri));
  if (host) args.push('--host', String(host));
  if (port !== null && port !== undefined) args.push('--port', String(port));
  if (udpPort !== null && udpPort !== undefined) args.push('--udp-port', String(udpPort));
  if (pin) args.push('--pin', String(pin));
  if (certSha256) args.push('--cert-sha256', String(certSha256));
  if (caFile) args.push('--ca-file', String(caFile));
  if (rendezvous) args.push('--rendezvous', String(rendezvous));
  if (room) args.push('--room', String(room));
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);

  const handle = await ctx.proc.spawnManaged(process.execPath, args, {
    cwd: ctx.workspaceRoot,
    env: env || buildSanitizedProxyEnv(process.env),
    checkExistsPath: ep.winClient,
    readyPattern: /\{"ready":true,[^\r\n]+\}/,
    readyTimeoutMs,
  });

  ctx.onCleanup(async () => {
    await handle.stop(1500);
  });

  const m = handle.getStdout().match(/\{"ready":true,[^\r\n]+\}/);
  ctx.assert.ok(m, `win_client.js did not emit ready JSON. stdout=${handle.getStdout()} stderr=${handle.getStderr()}`);
  const readyInfo = JSON.parse(m[0]);

  return {
    handle,
    readyInfo,
    localPort: readyInfo.localPort,
    localUrl: readyInfo.localUrl,
    baseUrl: `http://127.0.0.1:${readyInfo.localPort}`,
    wsUrl: readyInfo.wsUrl,
    connected: readyInfo.connected,
    activeTransport: readyInfo.activeTransport,
    selectedEndpoint: readyInfo.selectedEndpoint,
    localNic: readyInfo.localNic,
  };
}

export function decodeCr40AudioStrict(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length < CR_HEADER_BYTES) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio packet: truncated (${buf.length} < 40 bytes)`
    );
  }
  if (buf[0] !== CR_MAGIC[0] || buf[1] !== CR_MAGIC[1] || buf[2] !== CR_MSG_AUDIO) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio magic/type: 0x${buf[0].toString(16)} 0x${buf[1].toString(16)} 0x${buf[2].toString(16)}`
    );
  }
  const seq = buf.readUInt32LE(4);
  const sampleRate = buf.readUInt16LE(8);
  const channels = buf.readUInt16LE(10);
  const frameMs = buf[12];
  const rsv0 = buf[13];
  const rsv1 = buf.readUInt16LE(14);
  const tCapUs = buf.readBigUInt64LE(16);
  const tEncUs = buf.readBigUInt64LE(24);
  const tSendUs = buf.readBigUInt64LE(32);
  const payload = buf.subarray(CR_HEADER_BYTES);

  if (rsv0 !== 0 || rsv1 !== 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio reserved bytes: rsv0=${rsv0}, rsv1=${rsv1}`
    );
  }
  if (sampleRate < 8000 || sampleRate > 192000) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio sampleRate: ${sampleRate}`
    );
  }
  if (channels < 1 || channels > 8) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio channels: ${channels}`
    );
  }
  if (!(tCapUs > 0n && tEncUs >= tCapUs && tSendUs >= tEncUs)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio timestamps: tCapUs=${tCapUs}, tEncUs=${tEncUs}, tSendUs=${tSendUs}`
    );
  }
  if (payload.length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      'Invalid 40B CR 0x02 audio packet: empty payload'
    );
  }
  return {
    format: 'cr40',
    msgType: CR_MSG_AUDIO,
    flags: buf[3],
    codec: (buf[3] & 0x04) !== 0 ? 'pcm' : 'opus',
    seq,
    sampleRate,
    channels,
    frameMs,
    tCapUs,
    tEncUs,
    tSendUs,
    payload,
    wireBytes: buf.length,
  };
}

export async function authenticateWss(
  ctx,
  wssUrl,
  {
    pin,
    sessionToken = null,
    mediaTransport = 'wss',
    ca = undefined,
    rejectUnauthorized = false,
    localAddress = undefined,
    clientType = 'e2e',
    clientName = 'e2e-harness',
    timeoutMs = 8000,
    expectError = false,
  } = {}
) {
  const conn = await ctx.proto.connectWss(wssUrl, {
    ca,
    rejectUnauthorized,
    localAddress,
    timeoutMs,
  });
  ctx.onCleanup(() => conn.close());

  const authPayload = {
    type: 'auth',
    mediaTransport,
    clientType,
    clientName,
  };
  if (sessionToken) authPayload.sessionToken = sessionToken;
  else authPayload.pin = pin;

  ctx.proto.sendJson(conn, authPayload);

  if (expectError) {
    const errMsg = await ctx.proto.recvJson(conn, { type: 'auth_error', timeoutMs });
    return { conn, authError: errMsg };
  }

  const msg = await ctx.proto.recvJson(conn, {
    predicate: (m) => m?.type === 'auth_ok' || m?.type === 'auth_error',
    timeoutMs,
  });
  ctx.assert.equal(msg.type, 'auth_ok', `Expected auth_ok, got ${JSON.stringify(msg)}`);
  return { conn, authOk: msg };
}

export async function recvCr40VideoFrames(
  ctx,
  conn,
  { minCount = 1, warmupSkip = 0, timeoutMs = 10000, predicate = null } = {}
) {
  const frames = [];
  let skipped = 0;
  const deadline = Date.now() + timeoutMs;

  while (frames.length < minCount) {
    const remaining = Math.max(100, deadline - Date.now());
    if (Date.now() >= deadline) {
      throw new HarnessError(
        ERROR_CODES.TIMEOUT,
        `Timed out waiting for ${minCount} CR 0x01 video frame(s), collected ${frames.length}`
      );
    }
    const pkt = await ctx.proto.recvPacket(conn, {
      msgType: CR_MSG_VIDEO,
      headerSize: 40,
      timeoutMs: remaining,
    });
    if (skipped < warmupSkip) {
      skipped += 1;
      continue;
    }
    if (predicate && !predicate(pkt)) continue;
    frames.push(pkt);
  }
  return frames;
}

export async function recvCr40AudioFrames(ctx, conn, { minCount = 1, timeoutMs = 10000 } = {}) {
  const frames = [];
  const deadline = Date.now() + timeoutMs;

  while (frames.length < minCount) {
    // Scan packetQueue for CR 0x02 packets without discarding CR 0x01 video packets
    let foundIdx = -1;
    for (let i = 0; i < conn.packetQueue.length; i += 1) {
      const b = conn.packetQueue[i];
      if (b.length >= 3 && b[0] === CR_MAGIC[0] && b[1] === CR_MAGIC[1] && b[2] === CR_MSG_AUDIO) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx !== -1) {
      const [raw] = conn.packetQueue.splice(foundIdx, 1);
      frames.push(decodeCr40AudioStrict(raw));
      continue;
    }

    if (Date.now() >= deadline) {
      throw new HarnessError(
        ERROR_CODES.TIMEOUT,
        `Timed out waiting for ${minCount} 40B CR 0x02 audio frame(s), collected ${frames.length}`
      );
    }

    const remaining = Math.max(100, deadline - Date.now());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = conn._packetWaiters.indexOf(entry);
        if (idx !== -1) conn._packetWaiters.splice(idx, 1);
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `Timed out waiting for 40B CR 0x02 audio frame`));
      }, remaining);
      const entry = {
        tryConsume(buf) {
          if (buf.length >= 3 && buf[0] === CR_MAGIC[0] && buf[1] === CR_MAGIC[1] && buf[2] === CR_MSG_AUDIO) {
            try {
              return { status: 'matched', value: decodeCr40AudioStrict(buf) };
            } catch (err) {
              return { status: 'rejected', error: err };
            }
          }
          return { status: 'skip' };
        },
        resolve(val) {
          clearTimeout(timer);
          frames.push(val);
          resolve();
        },
        reject(err) {
          clearTimeout(timer);
          reject(err);
        },
      };
      conn._packetWaiters.push(entry);
    });
  }
  return frames;
}

export async function createUdpCrReceiver(
  ctx,
  { ifIndex, localIpv4, hostIp, hostUdpPort, sessionToken, timeoutMs = 5000 }
) {
  const sock = createPinnedUdpSocket({ ifIndex, localIpv4, port: 0 });
  const reassembler = new UdpFrameReassembler({ maxInFlight: 64, ttlMs: 250 });
  const videoFrames = [];
  const audioFrames = [];
  const waiters = new Set();
  let ackInfo = null;
  let closed = false;

  const notify = () => {
    for (const fn of waiters) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const clientNonce = crypto.randomBytes(8);

  sock.on('message', (buf) => {
    if (closed || !Buffer.isBuffer(buf) || buf.length < 4) return;
    const ack = decodeUdpAck(buf);
    if (ack) {
      if (ack.clientNonce.equals(clientNonce)) {
        ackInfo = ack;
        notify();
      }
      return;
    }
    const res = reassembler.pushDatagram(buf, 'host');
    if (res && res.complete) {
      if (res.packet.msgType === CR_MSG_VIDEO) {
        videoFrames.push(res.packet);
      } else if (res.packet.msgType === CR_MSG_AUDIO) {
        audioFrames.push(decodeCr40AudioStrict(res.rawPacket));
      }
      notify();
    }
  });

  const close = () => {
    if (closed) return;
    closed = true;
    try {
      sock.close();
    } catch {
      // ignore
    }
    notify();
  };
  ctx.onCleanup(close);

  const helloPkt = encodeUdpHello({ token: sessionToken, clientNonce });
  const deadline = Date.now() + timeoutMs;
  while (!ackInfo && Date.now() < deadline) {
    sock.send(helloPkt, hostUdpPort, hostIp);
    await sleep(60);
  }
  ctx.assert.ok(ackInfo, `UDP CRUH->CRUA handshake timed out to ${hostIp}:${hostUdpPort}`);

  const waitForFrames = (arr, minCount, waitMs, label) =>
    waitForCondition(() => (arr.length >= minCount ? arr.slice() : null), {
      timeoutMs: waitMs,
      intervalMs: 25,
      label,
    });

  return {
    sock,
    localPort: sock.localPort,
    verifiedIfIndex: sock.getPinnedIfIndex(),
    ack: ackInfo,
    videoFrames,
    audioFrames,
    reassembler,
    waitForVideoFrames: (minCount = 1, waitMs = 8000) =>
      waitForFrames(videoFrames, minCount, waitMs, `${minCount} UDP CR 0x01 video frame(s)`),
    waitForAudioFrames: (minCount = 1, waitMs = 8000) =>
      waitForFrames(audioFrames, minCount, waitMs, `${minCount} UDP CR 0x02 audio frame(s)`),
    sendKeepalive() {
      sock.send(encodeUdpKeepalive({ token: sessionToken }), hostUdpPort, hostIp);
    },
    sendInput(inputObj) {
      sock.send(encodeUdpInput({ token: sessionToken, input: inputObj }), hostUdpPort, hostIp);
    },
    getStats() {
      return {
        ...reassembler.stats,
        videoCount: videoFrames.length,
        audioCount: audioFrames.length,
      };
    },
    close,
  };
}

export function getPhysicalNicsLocal(ctx) {
  const validNics = listValidCampusNics();
  const rejectedNics = listRejectedNics();
  const adapters = ctx.env.getWindowsAdapters();
  const physicalNics = adapters.filter(
    (a) =>
      a.isPhysicalCampusCandidate &&
      !a.isMetaTun &&
      !a.isApipa &&
      !a.isLoopback &&
      !a.isVirtualAdapter &&
      a.ipv4
  );
  const hasMetaTun = adapters.some((a) => a.isMetaTun);
  return { validNics, rejectedNics, physicalNics, adapters, hasMetaTun };
}

export function parseAnnexBNals(buf, codec = 'h264') {
  const nals = [];
  let startCode4Count = 0;
  let startCode3Count = 0;

  let i = 0;
  const starts = [];
  while (i <= buf.length - 3) {
    if (i <= buf.length - 4 && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      starts.push({ scPos: i, dataPos: i + 4, scLen: 4 });
      startCode4Count += 1;
      i += 4;
      continue;
    }
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push({ scPos: i, dataPos: i + 3, scLen: 3 });
      startCode3Count += 1;
      i += 3;
      continue;
    }
    i += 1;
  }

  for (let idx = 0; idx < starts.length; idx += 1) {
    const start = starts[idx];
    const endPos = idx + 1 < starts.length ? starts[idx + 1].scPos : buf.length;
    if (start.dataPos >= endPos) continue;
    const b0 = buf[start.dataPos];
    const nalType = codec === 'hevc' ? (b0 >> 1) & 0x3f : b0 & 0x1f;
    nals.push({
      startCodeLen: start.scLen,
      nalType,
      length: endPos - start.dataPos,
    });
  }

  return {
    startCode4Count,
    startCode3Count,
    nals,
    nalTypes: nals.map((n) => n.nalType),
  };
}

const WIN32_PROBE_PY = `
import ctypes, json, os, sys
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

class POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

op = sys.argv[1]
if op == "snapshot":
    pt = POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    fg = int(user32.GetForegroundWindow() or 0)
    vrect = {
        "x": int(user32.GetSystemMetrics(76)),
        "y": int(user32.GetSystemMetrics(77)),
        "width": int(user32.GetSystemMetrics(78)) or int(user32.GetSystemMetrics(0)),
        "height": int(user32.GetSystemMetrics(79)) or int(user32.GetSystemMetrics(1)),
    }
    print(json.dumps({"cursor": {"x": int(pt.x), "y": int(pt.y)}, "fgHwnd": fg, "virtualRect": vrect}))
elif op == "restore":
    x = int(sys.argv[2]); y = int(sys.argv[3]); fg = int(sys.argv[4])
    user32.SetCursorPos(x, y)
    if fg:
        user32.SetForegroundWindow(wintypes.HWND(fg))
    print(json.dumps({"ok": True}))
elif op == "window_from_point":
    x = int(sys.argv[2]); y = int(sys.argv[3])
    pt = POINT(x, y)
    hwnd = int(user32.WindowFromPoint(pt) or 0)
    root = int(user32.GetAncestor(wintypes.HWND(hwnd), 2) or 0) if hwnd else 0
    fg = int(user32.GetForegroundWindow() or 0)
    print(json.dumps({"hwnd": hwnd, "rootHwnd": root, "fgHwnd": fg}))
elif op == "foreground":
    print(json.dumps({"fgHwnd": int(user32.GetForegroundWindow() or 0)}))
elif op == "async_keys":
    vks = json.loads(sys.argv[2])
    out = {}
    for vk in vks:
        raw = int(user32.GetAsyncKeyState(int(vk)))
        out[str(vk)] = {"raw": raw, "isDown": bool(raw & 0x8000)}
    print(json.dumps(out))
elif op == "child_ffmpeg":
    import psutil
    pid = int(sys.argv[2])
    pids = []
    try:
        p = psutil.Process(pid)
        for ch in p.children(recursive=True):
            try:
                if "ffmpeg" in (ch.name() or "").lower():
                    pids.append(int(ch.pid))
            except Exception:
                pass
    except Exception:
        pass
    print(json.dumps({"pids": pids}))
elif op == "snapshot_child_ffmpeg":
    import psutil
    parents = [int(x) for x in json.loads(sys.argv[2]) if x]
    procs = []
    seen = set()
    for pid in parents:
        try:
            p = psutil.Process(pid)
            for ch in p.children(recursive=True):
                try:
                    if "ffmpeg" in (ch.name() or "").lower():
                        cpid = int(ch.pid)
                        if cpid in seen:
                            continue
                        seen.add(cpid)
                        procs.append({
                            "pid": cpid,
                            "ppid": int(ch.ppid() or 0),
                            "createTime": round(float(ch.create_time() or 0.0), 3),
                        })
                except Exception:
                    pass
        except Exception:
            pass
    print(json.dumps({"processes": procs}))
elif op == "find_scoped_ffmpeg":
    import psutil
    parents = {int(x) for x in json.loads(sys.argv[2]) if x}
    tracked_raw = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []
    tracked_keys = {
        (int(t["pid"]), round(float(t.get("createTime") or 0.0), 3))
        for t in tracked_raw
        if isinstance(t, dict) and t.get("pid")
    }
    pids = []
    for p in psutil.process_iter(["pid", "name"]):
        try:
            if "ffmpeg" not in (p.info.get("name") or "").lower():
                continue
            pid = int(p.info["pid"])
            ppid = int(p.ppid() or 0)
            ctime = round(float(p.create_time() or 0.0), 3)
            if ppid in parents or (pid, ctime) in tracked_keys:
                pids.append(pid)
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            pass
    print(json.dumps({"pids": sorted(set(pids))}))
elif op == "desktop_info":
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    def _read_desk_name(hd):
        if not hd:
            return None
        buf = ctypes.create_unicode_buffer(256)
        needed = wintypes.DWORD(0)
        if user32.GetUserObjectInformationW(hd, 2, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
            return buf.value
        return None
    h_in = user32.OpenInputDesktop(0, False, 0x0001)
    in_name = _read_desk_name(h_in)
    if h_in:
        user32.CloseDesktop(h_in)
    h_th = user32.GetThreadDesktop(k32.GetCurrentThreadId())
    th_name = _read_desk_name(h_th)
    interactive = bool(in_name and th_name and in_name.lower() == "default" and th_name.lower() == "default")
    print(json.dumps({"inputDesktop": in_name, "threadDesktop": th_name, "isInteractiveDefaultDesktop": interactive}))
`;

async function runPythonProbe(ctx, code, args = []) {
  const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
  const res = await ctx.proc.runCli(pythonCmd, ['-c', code, ...args], {
    cwd: ctx.workspaceRoot,
    timeoutMs: 8000,
    parseJson: true,
  });
  ctx.assert.equal(res.exitCode, 0, `Python probe failed (${res.exitCode}): ${res.stderr}`);
  return res.json;
}

export async function getDesktopInfo(ctx) {
  return runPythonProbe(ctx, WIN32_PROBE_PY, ['desktop_info']);
}

export async function snapshotWin32State(ctx) {
  const snap = await runPythonProbe(ctx, WIN32_PROBE_PY, ['snapshot']);
  ctx.onCleanup(async () => {
    try {
      await runPythonProbe(ctx, WIN32_PROBE_PY, [
        'restore',
        String(snap.cursor.x),
        String(snap.cursor.y),
        String(snap.fgHwnd),
      ]);
    } catch {
      // best-effort restore
    }
  });
  return snap;
}

export async function getWindowFromPoint(ctx, x, y) {
  return runPythonProbe(ctx, WIN32_PROBE_PY, [
    'window_from_point',
    String(Math.round(x)),
    String(Math.round(y)),
  ]);
}

export async function getForegroundHwnd(ctx) {
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, ['foreground']);
  return res.fgHwnd;
}

export async function getAsyncKeyStates(ctx, vks) {
  return runPythonProbe(ctx, WIN32_PROBE_PY, ['async_keys', JSON.stringify(vks)]);
}

export async function getChildFfmpegPids(ctx, agentPid) {
  if (!agentPid) return [];
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, ['child_ffmpeg', String(agentPid)]);
  return res.pids;
}

export async function snapshotChildFfmpegProcesses(ctx, parentPids) {
  const validPids = (Array.isArray(parentPids) ? parentPids : [parentPids])
    .map((p) => Number(p))
    .filter((p) => Number.isInteger(p) && p > 0);
  if (validPids.length === 0) return [];
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, ['snapshot_child_ffmpeg', JSON.stringify(validPids)]);
  return res.processes || [];
}

export async function findScopedFfmpegPids(ctx, parentPids, tracked = []) {
  const validPids = (Array.isArray(parentPids) ? parentPids : [parentPids])
    .map((p) => Number(p))
    .filter((p) => Number.isInteger(p) && p > 0);
  const validTracked = Array.isArray(tracked) ? tracked : [];
  if (validPids.length === 0 && validTracked.length === 0) return [];
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, [
    'find_scoped_ffmpeg',
    JSON.stringify(validPids),
    JSON.stringify(validTracked),
  ]);
  return res.pids || [];
}

export function assertSendInputOutcome(ctx, res, expectedCount, isInteractiveDefaultDesktop) {
  ctx.assert.equal(res.expected, expectedCount, `Expected INPUT count=${expectedCount}, got ${res.expected}`);
  if (isInteractiveDefaultDesktop) {
    ctx.assert.equal(res.ok, true, `Expected SendInput ok=true on Default desktop, got winerr=${res.winerr}`);
    ctx.assert.equal(res.sent, expectedCount);
    ctx.assert.equal(res.winerr, 0);
  } else {
    const valid =
      (res.ok === true && res.sent === expectedCount && res.winerr === 0) ||
      (res.ok === false && res.sent === 0 && res.winerr === 5);
    ctx.assert.ok(valid, `Unexpected SendInput outcome on isolated desktop: ${JSON.stringify(res)}`);
  }
}

export async function setupClipboardRestore(ctx, client) {
  const initial = await client.rpcOk('get_clipboard');
  ctx.onCleanup(async () => {
    try {
      if (initial.available && typeof initial.text === 'string' && initial.byteLength <= 1_048_576) {
        await client.rpc('set_clipboard', { text: initial.text }, 4000).catch(() => {});
      }
    } catch {
      // best-effort restore
    }
  });
  return initial;
}

export async function setupDaemonClipboardRestore(ctx, wssConn) {
  ctx.proto.sendJson(wssConn, { type: 'clipboard_get', id: 'clip_snap_init' });
  const initial = await ctx.proto.recvJson(wssConn, {
    type: 'clipboard_data',
    predicate: (m) => m?.id === 'clip_snap_init',
    timeoutMs: 5000,
  });
  ctx.onCleanup(async () => {
    try {
      if (initial.available && typeof initial.text === 'string' && initial.byteLength <= 1_048_576) {
        if (wssConn?.ws && wssConn.ws.readyState === 1) {
          ctx.proto.sendJson(wssConn, { type: 'clipboard_set', id: 'clip_restore', text: initial.text });
          await ctx.proto.recvJson(wssConn, {
            type: 'clipboard_ack',
            predicate: (m) => m?.id === 'clip_restore',
            timeoutMs: 3000,
          }).catch(() => {});
        }
      }
    } catch {
      // best-effort restore
    }
  });
  return initial;
}

const TK_TARGET_PY = `
import ctypes, json, sys, threading
from ctypes import wintypes
import tkinter as tk

user32 = ctypes.WinDLL("user32", use_last_error=True)
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

root = tk.Tk()
root.title("CampusStream E2E Input Target")
root.attributes("-topmost", True)
sw = root.winfo_screenwidth()
sh = root.winfo_screenheight()
w, h = 360, 260
x = max(80, (sw - w) // 2)
y = max(80, (sh - h) // 2)
root.geometry(f"{w}x{h}+{x}+{y}")

text_widget = tk.Text(root, width=40, height=12)
text_widget.pack(fill="both", expand=True)

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

for btn in (1, 2, 3):
    text_widget.bind(f"<ButtonPress-{btn}>", lambda e, b=btn: emit({"ev": "btn_down", "button": b}))
    text_widget.bind(f"<ButtonRelease-{btn}>", lambda e, b=btn: emit({"ev": "btn_up", "button": b}))

text_widget.bind("<MouseWheel>", lambda e: emit({"ev": "wheel", "delta": int(e.delta)}))
text_widget.bind("<Shift-MouseWheel>", lambda e: emit({"ev": "hwheel", "delta": int(e.delta)}))
text_widget.bind("<KeyPress>", lambda e: emit({"ev": "key_down", "keysym": e.keysym, "keycode": int(e.keycode), "char": e.char}))
text_widget.bind("<KeyRelease>", lambda e: emit({"ev": "key_up", "keysym": e.keysym, "keycode": int(e.keycode), "char": e.char}))

def stdin_loop():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue
        op = cmd.get("op")
        if op == "focus":
            def _do_focus():
                root.lift()
                root.focus_force()
                text_widget.focus_set()
                emit({"ev": "focused"})
            root.after(0, _do_focus)
        elif op == "get_text":
            def _do_get():
                emit({"ev": "text", "value": text_widget.get("1.0", "end-1c")})
            root.after(0, _do_get)
        elif op == "clear_text":
            def _do_clear():
                text_widget.delete("1.0", "end")
                emit({"ev": "cleared"})
            root.after(0, _do_clear)
        elif op == "quit":
            root.after(0, root.destroy)
            break

t = threading.Thread(target=stdin_loop, daemon=True)
t.start()

def report_ready():
    root.update_idletasks()
    hwnd = int(root.winfo_id())
    top_hwnd = int(user32.GetAncestor(wintypes.HWND(hwnd), 2) or hwnd)
    rect = {
        "x": int(root.winfo_rootx()),
        "y": int(root.winfo_rooty()),
        "width": int(root.winfo_width()),
        "height": int(root.winfo_height()),
    }
    text_widget.focus_set()
    emit({"ready": True, "rootHwnd": top_hwnd, "rect": rect, "screenW": int(sw), "screenH": int(sh)})

root.after(150, report_ready)
root.mainloop()
`;

export async function launchIsolatedTkWindow(ctx) {
  const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
  const handle = await ctx.proc.spawnManaged(pythonCmd, ['-c', TK_TARGET_PY], {
    cwd: ctx.workspaceRoot,
    readyPattern: /"ready"\s*:\s*true/,
    readyTimeoutMs: 8000,
  });

  const events = [];
  let lineCountParsed = 0;

  const parseLines = () => {
    const lines = handle.getStdout().split(/\r?\n/).filter((l) => l.trim().length > 0);
    while (lineCountParsed < lines.length) {
      const raw = lines[lineCountParsed++];
      try {
        events.push(JSON.parse(raw));
      } catch {
        // ignore non-json
      }
    }
  };

  parseLines();
  const readyInfo = events.find((e) => e.ready === true);
  ctx.assert.ok(readyInfo, `Tk input target failed to report geometry: ${handle.getStdout()}`);

  ctx.onCleanup(async () => {
    try {
      handle.sendStdin(JSON.stringify({ op: 'quit' }) + '\n');
      await sleep(80);
    } catch {
      // ignore
    }
    await handle.stop(800);
  });

  async function waitEvent(pred, timeoutMs = 4000, label = 'Tk event') {
    return waitForCondition(
      () => {
        parseLines();
        return events.find(pred) ?? null;
      },
      { timeoutMs, intervalMs: 30, label }
    );
  }

  return {
    rootHwnd: readyInfo.rootHwnd,
    rect: readyInfo.rect,
    screenW: readyInfo.screenW,
    screenH: readyInfo.screenH,
    center: {
      x: readyInfo.rect.x + Math.floor(readyInfo.rect.width / 2),
      y: readyInfo.rect.y + Math.floor(readyInfo.rect.height / 2),
    },
    events,
    clearEvents() {
      parseLines();
      events.length = 0;
    },
    async focus() {
      this.clearEvents();
      handle.sendStdin(JSON.stringify({ op: 'focus' }) + '\n');
      await waitEvent((e) => e.ev === 'focused', 2500, 'Tk focus');
    },
    async getText() {
      this.clearEvents();
      handle.sendStdin(JSON.stringify({ op: 'get_text' }) + '\n');
      const res = await waitEvent((e) => e.ev === 'text', 2500, 'Tk text');
      return res.value;
    },
    waitEvent,
  };
}

export async function connectAgentTcp(ctx) {
  const ep = resolveEntrypoints(ctx);
  const handle = await ctx.proc.spawnManaged(
    ep.pythonCmd,
    [ep.hostAgent, '--ipc-mode', 'tcp', '--tcp-port', '0'],
    {
      cwd: ctx.workspaceRoot,
      checkExistsPath: ep.hostAgent,
      readyPattern: /"listening"\s*:\s*"127\.0\.0\.1"/,
      readyTimeoutMs: 8000,
    }
  );

  const match = handle.getStdout().match(/\{"listening"\s*:\s*"127\.0\.0\.1"\s*,\s*"port"\s*:\s*(\d+)\}/);
  ctx.assert.ok(match, `Expected TCP listening JSON line on stdout, got: ${handle.getStdout()}`);
  const port = Number(match[1]);

  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.setNoDelay(true);
    const timer = setTimeout(() => {
      s.destroy();
      reject(new HarnessError(ERROR_CODES.TIMEOUT, `TCP connect timed out on 127.0.0.1:${port}`));
    }, 4000);
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `TCP connect failed: ${err.message}`));
    });
  });

  let buf = Buffer.alloc(0);
  let nextId = 1;
  let closed = false;
  const pendingRpc = new Map();
  const statusEvents = [];
  const videoFrames = [];
  const audioFrames = [];
  const waiters = new Set();

  const notifyWaiters = () => {
    for (const w of waiters) {
      try {
        w();
      } catch {
        // ignore
      }
    }
  };

  const onFrame = (frame) => {
    if (frame.frameType === CRPC_FRAME_RPC_RESPONSE) {
      const resp = frame.meta;
      const p = resp.id != null ? pendingRpc.get(String(resp.id)) : null;
      if (p) {
        pendingRpc.delete(String(resp.id));
        p.resolve(resp);
      }
      notifyWaiters();
    } else if (frame.frameType === CRPC_FRAME_STATUS_EVENT) {
      statusEvents.push(frame.meta);
      notifyWaiters();
    } else if (frame.frameType === CRPC_FRAME_VIDEO_FRAME) {
      videoFrames.push(frame);
      notifyWaiters();
    } else if (frame.frameType === CRPC_FRAME_AUDIO_FRAME) {
      audioFrames.push(frame);
      notifyWaiters();
    }
  };

  socket.on('data', (chunk) => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buf = buf.length === 0 ? incoming : Buffer.concat([buf, incoming]);
    while (buf.length >= 16) {
      const magic = buf.subarray(0, 4).toString('ascii');
      if (magic !== CRPC_MAGIC) break;
      const version = buf.readUInt8(4);
      const frameType = buf.readUInt8(5);
      const reserved = buf.readUInt16LE(6);
      const jsonLen = buf.readUInt32LE(8);
      const payloadLen = buf.readUInt32LE(12);
      const totalLen = 16 + jsonLen + payloadLen;
      if (buf.length < totalLen) break;
      const meta = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
      const payload = Buffer.from(buf.subarray(16 + jsonLen, totalLen));
      buf = buf.subarray(totalLen);
      onFrame({ version, frameType, reserved, meta, payload });
    }
  });

  const failPending = (err) => {
    for (const [, p] of pendingRpc) p.reject(err);
    pendingRpc.clear();
    notifyWaiters();
  };

  socket.on('error', (err) => {
    closed = true;
    failPending(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `CRPC socket error: ${err.message}`));
  });
  socket.on('close', () => {
    closed = true;
    failPending(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'CRPC socket closed'));
  });

  const rpc = (cmd, params = {}, timeoutMs = 8000) => {
    if (closed) {
      return Promise.reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `CRPC closed before ${cmd}`));
    }
    const id = `req-${nextId++}`;
    const line = JSON.stringify({ id, cmd, ...params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `RPC ${cmd} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pendingRpc.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      socket.write(line, (err) => {
        if (err) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err);
        }
      });
    });
  };

  const rpcOk = async (cmd, params = {}, timeoutMs = 8000) => {
    const resp = await rpc(cmd, params, timeoutMs);
    ctx.assert.equal(resp.ok, true, `RPC ${cmd} failed: ${JSON.stringify(resp.error ?? resp)}`);
    return resp.result;
  };

  const close = async () => {
    if (closed) return;
    try {
      await rpc('stop_stream', {}, 2500).catch(() => {});
      await rpc('shutdown', {}, 1500).catch(() => {});
    } catch {
      // ignore
    }
    closed = true;
    try {
      if (!socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
    await ctx.proc.stopManaged(handle, 1200);
  };

  ctx.onCleanup(close);

  return {
    pid: handle.pid,
    port,
    handle,
    statusEvents,
    videoFrames,
    audioFrames,
    rpc,
    rpcOk,
    clearCapturedEvents() {
      statusEvents.length = 0;
      videoFrames.length = 0;
      audioFrames.length = 0;
    },
    waitForVideoFrames(minCount, timeoutMs = 8000, predicate = null) {
      return waitForCondition(
        () => {
          const m = predicate ? videoFrames.filter(predicate) : videoFrames;
          return m.length >= minCount ? m.slice() : null;
        },
        { timeoutMs, intervalMs: 30, label: `${minCount} CRPC video frame(s)` }
      );
    },
    waitForStatus(typeOrPred, timeoutMs = 6000) {
      const pred = typeof typeOrPred === 'function' ? typeOrPred : (e) => e.type === typeOrPred;
      return waitForCondition(() => statusEvents.find(pred) ?? null, {
        timeoutMs,
        intervalMs: 30,
        label: 'CRPC status event',
      });
    },
    close,
  };
}

export function assertCleanBrowserSession(
  ctx,
  session,
  label = 'browser',
  { allowedConsoleErrorPatterns = [] } = {}
) {
  ctx.assert.equal(
    session.errors.length,
    0,
    `Uncaught pageerror(s) in ${label}: ${JSON.stringify(session.errors)}`
  );
  const consoleErrors = (session.consoleLogs || []).filter((l) => {
    if (l.type !== 'error') return false;
    return !allowedConsoleErrorPatterns.some((re) => re.test(String(l.text || '')));
  });
  ctx.assert.equal(
    consoleErrors.length,
    0,
    `Console error(s) in ${label}: ${JSON.stringify(consoleErrors)}`
  );
}

export async function assertNoHorizontalOverflow(ctx, page, label = 'viewport') {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  ctx.assert.ok(
    dims.scrollWidth <= dims.innerWidth + 1,
    `Horizontal overflow in ${label}: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`
  );
  return dims;
}

export async function dispatchTwoFingerScroll(sessionOrPage, cx, cy, deltaY = -80, steps = 8) {
  const cdp = sessionOrPage.cdp;
  const totalSteps = Math.max(1, Math.trunc(steps));
  const sep = 22;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: Math.round(cx - sep), y: Math.round(cy), id: 0, force: 1 },
      { x: Math.round(cx + sep), y: Math.round(cy), id: 1, force: 1 },
    ],
  });
  for (let i = 1; i <= totalSteps; i += 1) {
    const y = Math.round(cy + (deltaY * i) / totalSteps);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: Math.round(cx - sep), y, id: 0, force: 1 },
        { x: Math.round(cx + sep), y, id: 1, force: 1 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

export async function dispatchTwoFingerTap(sessionOrPage, cx, cy) {
  const cdp = sessionOrPage.cdp;
  const sep = 24;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: Math.round(cx - sep), y: Math.round(cy), id: 0, force: 1 },
      { x: Math.round(cx + sep), y: Math.round(cy), id: 1, force: 1 },
    ],
  });
  await sleep(40);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

export async function runBenchScript(ctx, scriptPath, args, outDir, reportFilename, timeoutMs = 45000) {
  ctx.assert.assertTargetExists(scriptPath);
  const fullArgs = [scriptPath, ...args, '--out-dir', outDir];
  const res = await ctx.proc.runCli(process.execPath, fullArgs, {
    cwd: ctx.workspaceRoot,
    env: buildSanitizedProxyEnv(process.env),
    timeoutMs,
    checkExistsPath: scriptPath,
  });
  const reportPath = path.join(outDir, reportFilename);
  ctx.assert.ok(
    fs.existsSync(reportPath),
    `Expected benchmark report ${reportPath} (exit=${res.exitCode}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  return { ...res, reportPath, report };
}

export function snapshotOem165State() {
  const infPath = 'C:\\Windows\\INF\\oem165.inf';
  const exists = fs.existsSync(infPath);
  let size = null;
  let mtimeMs = null;
  let sha256 = null;
  if (exists) {
    const stat = fs.statSync(infPath);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
    sha256 = crypto.createHash('sha256').update(fs.readFileSync(infPath)).digest('hex').toUpperCase();
  }
  let pnputilOutput = '';
  try {
    pnputilOutput = execFileSync('pnputil.exe', ['/enum-drivers'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    });
  } catch (err) {
    pnputilOutput = String(err.stdout || '');
  }
  const hasOem165 = /oem165\.inf/i.test(pnputilOutput);
  const hasGameViewer = /GameViewer/i.test(pnputilOutput);

  return { infPath, exists, size, mtimeMs, sha256, hasOem165, hasGameViewer };
}

export async function invokeSuperScreenAction(ctx, action, payload = {}, { timeoutMs = 15000 } = {}) {
  const dirAbs = path.join(ctx.workspaceRoot, 'super-screen');
  ctx.assert.assertTargetExists(dirAbs, 'Missing super-screen/ directory (M5)');

  const topologyJs = path.join(dirAbs, 'display_topology.js');
  if (fs.existsSync(topologyJs) && fs.statSync(topologyJs).isFile()) {
    const cmdMap = {
      'list-displays': 'list_displays',
      'attach-virtual': 'attach_virtual_display',
      'detach-virtual': 'detach_virtual_display',
      'set-active': 'set_active_stream_display',
      'switch-topology': 'switch_topology',
    };
    const mappedCmd = cmdMap[action] || action;
    const args = [topologyJs, '--cmd', mappedCmd, '--args', JSON.stringify(payload || {})];
    const res = await ctx.proc.runCli(process.execPath, args, {
      cwd: ctx.workspaceRoot,
      timeoutMs,
      checkExistsPath: topologyJs,
    });
    let json = null;
    try {
      json = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
    } catch {
      json = null;
    }
    return { ...res, entry: topologyJs, json };
  }

  const candidates = ['cli.mjs', 'cli.js', 'index.mjs', 'index.js', 'topology.mjs', 'topology.js', 'cli.py', 'main.py'];
  let entry = null;
  for (const rel of candidates) {
    const c = path.join(dirAbs, rel);
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      entry = c;
      break;
    }
  }
  if (!entry) {
    throw new HarnessError(
      ERROR_CODES.MISSING_ENTRYPOINT,
      `No executable entrypoint found in super-screen/ (checked: display_topology.js, ${candidates.join(', ')})`
    );
  }
  const ext = path.extname(entry).toLowerCase();
  const cmd = ext === '.py' ? ctx.proc.resolvePythonCmd(ctx.workspaceRoot) : process.execPath;
  const args = [entry, '--action', action, '--json'];
  if (payload.width !== undefined) args.push('--width', String(payload.width));
  if (payload.height !== undefined) args.push('--height', String(payload.height));
  if (payload.hz !== undefined) args.push('--hz', String(payload.hz));
  if (payload.id !== undefined) args.push('--id', String(payload.id));
  if (payload.displayId !== undefined) args.push('--display-id', String(payload.displayId));

  const res = await ctx.proc.runCli(cmd, args, {
    cwd: ctx.workspaceRoot,
    timeoutMs,
    checkExistsPath: entry,
  });
  let json = null;
  const trimmed = res.stdout.trim();
  if (trimmed) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      const lines = trimmed.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          json = JSON.parse(lines[i]);
          break;
        } catch {
          // continue
        }
      }
    }
  }
  return { ...res, entry, json };
}

export function listPackagingScripts(ctx) {
  const scriptsDir = path.join(ctx.workspaceRoot, 'scripts');
  ctx.assert.assertTargetExists(scriptsDir, 'Missing scripts/ directory (M5)');
  const allowedExts = new Set(['.ps1', '.cmd', '.bat', '.mjs', '.js']);
  const files = fs
    .readdirSync(scriptsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && allowedExts.has(path.extname(d.name).toLowerCase()))
    .map((d) => path.join(scriptsDir, d.name));
  ctx.assert.ok(files.length >= 2, `Expected >= 2 scripts in scripts/, found ${files.length}`);
  return files;
}

export async function runWrappedScript(ctx, scriptPath, args = [], { timeoutMs = 10000 } = {}) {
  ctx.assert.assertTargetExists(scriptPath);
  const ext = path.extname(scriptPath).toLowerCase();
  if (ext === '.ps1') {
    return ctx.proc.runCli(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { cwd: ctx.workspaceRoot, timeoutMs, checkExistsPath: scriptPath }
    );
  }
  if (ext === '.cmd' || ext === '.bat') {
    return ctx.proc.runCli('cmd.exe', ['/d', '/c', 'call', scriptPath, ...args], {
      cwd: ctx.workspaceRoot,
      timeoutMs,
      checkExistsPath: scriptPath,
    });
  }
  return ctx.proc.runCli(process.execPath, [scriptPath, ...args], {
    cwd: ctx.workspaceRoot,
    timeoutMs,
    checkExistsPath: scriptPath,
  });
}

export function walkFilesFiltered(
  rootDir,
  { extensions = null, ignoreDirs = ['node_modules', '.venv', '.git', '.pytest_cache'] } = {}
) {
  if (!fs.existsSync(rootDir)) return [];
  const ignoreSet = new Set(ignoreDirs.map((d) => d.toLowerCase()));
  const extSet = extensions ? new Set(extensions.map((e) => e.toLowerCase())) : null;
  const out = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!ignoreSet.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile()) {
        if (!extSet || extSet.has(path.extname(ent.name).toLowerCase())) out.push(full);
      }
    }
  }
  walk(rootDir);
  return out;
}

export const EXTERNAL_PROBE_PATTERNS = [
  { name: 'curl', re: /(?:^|[\s;|&([,])["']?(?:[A-Za-z]:[\\/][^\s"']*[\\/])?curl(?:\.exe)?(?=$|[\s"'),\]])/i },
  { name: 'public IP lookup', re: /\b(ipify|ifconfig\.me|ipinfo\.io|icanhazip|checkip\.amazonaws|ident\.me)\b/i },
  { name: 'public DNS IP', re: /\b(8\.8\.8\.8|1\.1\.1\.1)\b/ },
];

export function scanExternalProbeViolations(rootDir, files) {
  const violations = [];
  for (const file of files) {
    const isMd = file.toLowerCase().endsWith('.md');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!isMd && /^(?:#|\/\/|REM\b|::|\*)/i.test(trimmed)) return;
      for (const pat of EXTERNAL_PROBE_PATTERNS) {
        if (pat.re.test(line)) {
          violations.push({
            file: path.relative(rootDir, file),
            line: idx + 1,
            rule: pat.name,
          });
        }
      }
    });
  }
  return violations;
}

export function assertThirdPartyNoticesLicenses(ctx, noticesText, requiredComponents) {
  const validLicenseRe =
    /\b(MIT|ISC|BSD(?:-[0-9]-Clause)?|Apache(?:-2\.0)?|LGPL(?:-\d+(?:\.\d+)?)?(?:-or-later|-only)?|GPL(?:-\d+(?:\.\d+)?)?(?:-or-later|-only)?|MPL(?:-2\.0)?|PSF(?:-2\.0)?|Python-2\.0|Zlib|Unlicense|CC0-1\.0)\b/i;
  const invalidLicenseRe = /\b(Unknown|N\/A|None|TBD|TODO|FIXME|PLACEHOLDER)\b/i;
  const lines = String(noticesText || '').split(/\r?\n/);

  for (const comp of requiredComponents) {
    const escaped = comp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAv = comp.toLowerCase() === 'av';
    const matchesLine = (line) => {
      if (isAv) return /\bPyAV\b/i.test(line) || /`av`/.test(line) || /\|\s*av\s*\|/i.test(line);
      return new RegExp(`(?:^|[\\s|\`*_\\[(/])${escaped}(?:$|[\\s|\`*_\\]):,/])`, 'i').test(line);
    };
    let found = false;
    let validLic = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (!matchesLine(lines[i])) continue;
      found = true;
      const windowText = lines.slice(i, Math.min(lines.length, i + 6)).join('\n');
      if (validLicenseRe.test(windowText) && !invalidLicenseRe.test(lines[i])) {
        validLic = true;
        break;
      }
    }
    ctx.assert.ok(found, `THIRD_PARTY_NOTICES.md missing component "${comp}"`);
    ctx.assert.ok(validLic, `THIRD_PARTY_NOTICES.md component "${comp}" missing valid license`);
  }
}

export async function fetchDaemonPairing(ctx, daemon, { ifIndex, localIpv4 } = {}) {
  const loginRes = await directFetch(`${daemon.httpsUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: daemon.pin, clientType: 'e2e', clientName: 'e2e-pairing' }),
    ifIndex,
    localIpv4,
    caPem: daemon.caCertPem,
    certSha256: daemon.certSha256,
    allowLoopback: true,
  });
  ctx.assert.equal(loginRes.status, 200, `Daemon /api/auth/login failed (${loginRes.status})`);
  const loginJson = await loginRes.json();
  const pairingRes = await directFetch(`${daemon.httpsUrl}/api/pairing`, {
    ifIndex,
    localIpv4,
    caPem: daemon.caCertPem,
    certSha256: daemon.certSha256,
    allowLoopback: true,
    headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
  });
  ctx.assert.equal(pairingRes.status, 200, `Daemon /api/pairing failed (${pairingRes.status})`);
  const pairing = await pairingRes.json();
  ctx.assert.equal(pairing.redacted, false, 'Expected unredacted pairing bundle');
  return pairing;
}

export async function openDesktopClientClean(ctx, url, opts = {}) {
  const session = await ctx.browser.launchEdgeOrChrome({
    preferred: opts.preferred ?? 'auto',
    headless: opts.headless ?? true,
    viewport: opts.viewport ?? { width: 1280, height: 800 },
    hasTouch: false,
    isMobile: false,
    deviceScaleFactor: opts.deviceScaleFactor ?? 1,
    ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? true,
    appUrl: opts.appMode ? url : null,
    extraArgs: opts.extraArgs ?? [],
  });
  await session.page.route('**/favicon.ico', (route) => route.fulfill({ status: 204, body: '' }));
  await session.page.goto(url, {
    waitUntil: opts.waitUntil ?? 'domcontentloaded',
    timeout: opts.timeoutMs ?? 12000,
  });
  return session;
}

export { pathToFileURL };
