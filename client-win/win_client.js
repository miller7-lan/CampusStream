import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

import {
  IP_UNICAST_IF,
  checkRouteSafety,
  classifyIpv4Address,
  classifyNics,
  createMdnsService,
  createPinnedUdpSocket,
  createProxyAndRouteGuard,
  getBestRoute,
  ipInCidr,
  parseBundleInput,
  probeAndSelectBestEndpoint,
  resolveHost,
} from '../network/index.js';
import {
  CR_FLAG_KEYFRAME,
  CR_MSG_VIDEO,
  UdpFrameReassembler,
  decodeUdpAck,
  encodeUdpHello,
  encodeUdpInput,
  encodeUdpKeepalive,
  isCrDatagram,
} from '../transport/protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.crt': 'application/x-x509-ca-cert',
});

export function discoverLocalBrowser(
  preferred = 'auto',
  { platform = process.platform, existsSync = fs.existsSync } = {}
) {
  const pref = String(preferred || 'auto').trim();
  if (pref !== 'auto' && pref !== 'edge' && pref !== 'chrome') {
    if (existsSync(pref)) return pref;
    throw new Error(`Browser binary not found: ${pref}`);
  }

  if (platform === 'darwin') {
    const homeDir = os.homedir();
    const edgePaths = [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(homeDir, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ];
    const chromePaths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(homeDir, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(homeDir, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
    const candidates = pref === 'edge'
      ? [...edgePaths, ...chromePaths]
      : [...chromePaths, ...edgePaths];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

  const edgePaths = [
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const chromePaths = [
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];

  const candidates = pref === 'chrome'
    ? [...chromePaths, ...edgePaths]
    : [...edgePaths, ...chromePaths];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function parseDnsSdBrowseOutput(raw = '') {
  const instances = [];
  const seen = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = /^\s*\S+\s+Add\s+\d+\s+\d+\s+\S+\s+_campusrdp\._udp\.?\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      instances.push(name);
    }
  }
  return instances;
}

export function parseDnsSdLookupOutput(raw = '') {
  const text = String(raw || '');
  const reachMatch = /can be reached at\s+([^\s:]+):(\d+)/i.exec(text);
  if (!reachMatch) return null;
  const targetHost = reachMatch[1];
  const srvPort = Number(reachMatch[2]);
  const txtMap = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('=') || /can be reached at/i.test(line) || /^\s*Lookup\s+/i.test(line)) continue;
    const tokens = line.trim().match(/(?:[^\s\\]|\\.)+/g) || [];
    for (const tok of tokens) {
      const eq = tok.indexOf('=');
      if (eq <= 0) continue;
      const k = tok.slice(0, eq);
      const v = tok
        .slice(eq + 1)
        .replace(/\\032/g, ' ')
        .replace(/\\(.)/g, '$1');
      txtMap[k] = v;
    }
  }
  const httpsPort = Number(txtMap.httpsPort || srvPort || 48443);
  const udpPort = Number(txtMap.udpPort || 48444);
  const ifIndex = Number(txtMap.ifIndex || 0);
  return {
    targetHost,
    hostId: txtMap.hostId || null,
    hostName: txtMap.hostName || null,
    httpsPort: Number.isInteger(httpsPort) && httpsPort >= 1 && httpsPort <= 65535 ? httpsPort : 48443,
    udpPort: Number.isInteger(udpPort) && udpPort >= 1 && udpPort <= 65535 ? udpPort : 48444,
    ifIndex: Number.isFinite(ifIndex) ? ifIndex : 0,
    kind: txtMap.kind || null,
    certSha256: txtMap.certSha256 || null,
  };
}

export function parseDnsSdAddrOutput(raw = '') {
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = /\bAdd\b[^\n]*?\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(line);
    if (m) return m[1];
  }
  return null;
}

function runDnsSdTimed(args, timeoutMs = 800) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let proc;
    try {
      proc = spawn('/usr/bin/dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve('');
      return;
    }
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve(stdout);
    };
    const timer = setTimeout(finish, timeoutMs);
    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (args[0] === '-L' && stdout.includes('can be reached at') && stdout.includes('httpsPort=')) {
        setTimeout(finish, 40);
      } else if (args[0] === '-G' && parseDnsSdAddrOutput(stdout)) {
        finish();
      }
    });
    proc.once('error', finish);
    proc.once('exit', finish);
  });
}

async function discoverDarwinMdns({ allowLoopback = false, allowCgnat = false, allowWan = false, timeoutMs = 1200 } = {}) {
  const browseOut = await runDnsSdTimed(['-B', '_campusrdp._udp', 'local.'], Math.min(timeoutMs, 1000));
  const instances = parseDnsSdBrowseOutput(browseOut);
  if (instances.length === 0) return [];

  const hosts = [];
  for (const instance of instances.slice(0, 8)) {
    const lookupOut = await runDnsSdTimed(['-L', instance, '_campusrdp._udp', 'local.'], 700);
    const parsed = parseDnsSdLookupOutput(lookupOut);
    if (!parsed || !parsed.targetHost) continue;
    const addrOut = await runDnsSdTimed(['-G', 'v4', parsed.targetHost], 700);
    const ip = parseDnsSdAddrOutput(addrOut);
    if (!ip) continue;
    const cls = classifyIpv4Address(ip, { allowLoopback, allowCgnat, allowWan });
    if (!cls.allowed) continue;
    hosts.push({
      service: '_campusrdp._udp.local',
      instanceName: `${instance}._campusrdp._udp.local`,
      hostId: parsed.hostId || instance,
      hostName: parsed.hostName || instance,
      ip,
      httpsPort: parsed.httpsPort,
      udpPort: parsed.udpPort,
      ifIndex: parsed.ifIndex,
      kind: parsed.kind,
      certSha256: parsed.certSha256,
    });
  }
  return hosts;
}

export async function discoverMdnsHosts({
  nics = null,
  adapterProvider = undefined,
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  timeoutMs = 1200,
  waitForFirst = false,
} = {}) {
  const activeNics = Array.isArray(nics)
    ? nics
    : classifyNics({ allowLoopback, allowCgnat, allowWan, adapterProvider }).valid;

  const found = [];
  const seen = new Set();
  const addHost = (svc) => {
    if (!svc || !svc.ip) return;
    const key = `${svc.hostId || ''}|${svc.ip}:${svc.httpsPort || 48443}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(svc);
  };

  if (activeNics.length > 0) {
    const mdns = createMdnsService({
      nics: activeNics,
      allowLoopback,
      allowCgnat,
      allowWan,
    });
    try {
      await mdns.start();
      if (mdns.getActiveNics().length > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          mdns.on('discovered', (svc) => {
            addHost(svc);
            if (waitForFirst && found.length > 0) {
              clearTimeout(timer);
              resolve();
            }
          });
          mdns.query();
        });
      }
    } finally {
      await mdns.stop().catch(() => {});
    }
  }

  if (found.length === 0 && process.platform === 'darwin') {
    const darwinFound = await discoverDarwinMdns({ allowLoopback, allowCgnat, allowWan, timeoutMs });
    for (const svc of darwinFound) {
      addHost(svc);
    }
  }

  return found;
}

export function selectLocalNicForTarget(
  targetIp,
  validNics = [],
  requestedNicSelector = 'auto',
  { allowLoopback = false } = {}
) {
  const sel = String(requestedNicSelector ?? 'auto').trim();
  if (sel && sel.toLowerCase() !== 'auto') {
    const asNum = Number(sel);
    const matched = validNics.find(
      (n) =>
        (Number.isFinite(asNum) && n.ifIndex === asNum) ||
        n.ipv4 === sel ||
        n.name.toLowerCase() === sel.toLowerCase()
    );
    if (!matched) {
      const err = new Error(`Requested NIC '${sel}' is not in valid physical NICs`);
      err.status = 400;
      err.code = 'ERR_NIC_NOT_FOUND';
      throw err;
    }
    return matched;
  }

  if (targetIp && ipInCidr(targetIp, '127.0.0.0/8')) {
    if (!allowLoopback) {
      const err = new Error(`Loopback target ${targetIp} requires --allow-loopback`);
      err.status = 400;
      err.code = 'ERR_DISALLOWED_ROUTE';
      throw err;
    }
    const lb = validNics.find((n) => n.isLoopback || ipInCidr(n.ipv4, '127.0.0.0/8'));
    return lb || {
      ifIndex: 1,
      name: process.platform === 'darwin' ? 'lo0' : 'Loopback Pseudo-Interface 1',
      description: 'Software Loopback Interface 1',
      ipv4: '127.0.0.1',
      prefixLen: 8,
      gateway: '',
      subnet: '127.0.0.0/8',
      linkSpeedMbps: 10000,
      isWireless: false,
      isLoopback: true,
      kind: 'loopback',
      metric: 1,
      priorityScore: 1,
    };
  }

  const physical = validNics.filter((n) => !n.isLoopback && !ipInCidr(n.ipv4, '127.0.0.0/8'));
  if (physical.length === 0) {
    if (allowLoopback && validNics.length > 0) return validNics[0];
    const err = new Error('No valid physical campus NIC available');
    err.code = 'ERR_NO_CAMPUS_NIC';
    throw err;
  }

  if (targetIp) {
    const onLink = physical.find((n) => n.subnet && ipInCidr(targetIp, n.subnet));
    if (onLink) return onLink;
  }

  return physical[0];
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidLocalHostHeader(hostHeader, bindHost, boundPort) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const raw = hostHeader.trim().toLowerCase();
  let hostPart = raw;
  let portPart = null;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return false;
    hostPart = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(':')) return false;
      portPart = rest.slice(1);
    }
  } else {
    const colonIdx = raw.lastIndexOf(':');
    if (colonIdx !== -1) {
      hostPart = raw.slice(0, colonIdx);
      portPart = raw.slice(colonIdx + 1);
    }
  }
  const allowedHosts = new Set([
    '127.0.0.1',
    'localhost',
    '[::1]',
    '::1',
    String(bindHost || '127.0.0.1').toLowerCase(),
  ]);
  if (!allowedHosts.has(hostPart)) return false;
  if (portPart !== null) {
    if (!/^\d+$/.test(portPart)) return false;
    if (boundPort > 0 && Number(portPart) !== boundPort) return false;
  }
  return true;
}

function isValidLocalOriginHeader(originHeader, bindHost, boundPort) {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false;
  let u;
  try {
    u = new URL(originHeader);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  const allowedHosts = new Set([
    '127.0.0.1',
    'localhost',
    '[::1]',
    '::1',
    String(bindHost || '127.0.0.1').toLowerCase(),
  ]);
  if (!allowedHosts.has(h)) return false;
  const originPort = u.port ? Number(u.port) : 80;
  if (boundPort > 0 && originPort !== boundPort) return false;
  return true;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large');
      err.status = 413;
      err.code = 'ERR_PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (parseErr) {
    const err = new Error(parseErr.message || 'Invalid JSON request body');
    err.status = 400;
    err.code = 'ERR_INVALID_JSON';
    throw err;
  }
}

function serveStaticFile(req, res, mount) {
  let urlObj;
  let pathname;
  try {
    urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    pathname = decodeURIComponent(urlObj.pathname);
  } catch {
    sendJson(res, 400, { ok: false, error: 'ERR_BAD_URL', code: 'ERR_BAD_URL' });
    return;
  }

  let rel = pathname.startsWith(mount.prefix)
    ? pathname.slice(mount.prefix.length)
    : pathname;
  rel = rel.replace(/^\/+/, '');
  if (!rel) rel = mount.indexFile || 'index.html';

  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':')) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return;
  }
  const segs = rel.split('/');
  for (const s of segs) {
    if (s === '.' || s === '..' || s.startsWith('.')) {
      sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
      return;
    }
  }

  const rootDir = path.resolve(mount.rootDir);
  let targetPath = path.resolve(rootDir, rel);
  if (targetPath !== rootDir && !targetPath.startsWith(rootDir + path.sep)) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return;
  }

  if (!fs.existsSync(targetPath)) {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return;
  }
  if (fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(targetPath, 'index.html');
    if (!fs.existsSync(targetPath)) {
      sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
      return;
    }
  }

  try {
    const rootReal = fs.realpathSync(rootDir);
    const targetReal = fs.realpathSync(targetPath);
    const isWin = process.platform === 'win32';
    const rCmp = isWin ? rootReal.toLowerCase() : rootReal;
    const tCmp = isWin ? targetReal.toLowerCase() : targetReal;
    if (tCmp !== rCmp && !tCmp.startsWith(rCmp + path.sep)) {
      sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
      return;
    }
  } catch {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
    ...(mount.extraHeaders || {}),
  });
  fs.createReadStream(targetPath).pipe(res);
}

function killTreeWindows(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

export function createWinClient(options = {}) {
  const allowLoopback = Boolean(options.allowLoopback);
  const allowCgnat = Boolean(options.allowCgnat);
  const allowWan = Boolean(options.allowWan);
  const bindHost =
    options.bind !== undefined && options.bind !== null ? String(options.bind).trim() : '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    const err = new Error(`Local bridge --bind must be loopback (got '${bindHost}')`);
    err.code = 'ERR_INVALID_BIND';
    throw err;
  }
  const localPort = Number.isFinite(Number(options.localPort)) ? Number(options.localPort) : 0;
  const headless = Boolean(options.headless);
  const keepAlive = Boolean(options.keepAlive);
  const browserPref = options.browser || 'auto';
  const mode = options.mode === 'throughput' ? 'throughput' : 'balanced';
  const adapterProvider = typeof options.adapterProvider === 'function' ? options.adapterProvider : undefined;

  let nicSelector = options.nic ?? 'auto';
  let transportPref = options.transport ?? 'auto'; // 'auto' | 'udp' | 'wss'
  let fecPercent =
    options.fecPercent !== undefined && Number.isFinite(Number(options.fecPercent))
      ? Math.max(0, Math.min(30, Number(options.fecPercent)))
      : 15;
  let caPem = options.caFile ? fs.readFileSync(options.caFile, 'utf8') : (options.caPem || null);

  let httpServer = null;
  let localWss = null;
  let boundLocalPort = 0;
  let browserProc = null;
  let tempProfileDir = null;
  let stopping = false;
  const bridgeToken = crypto.randomBytes(24).toString('base64url');

  // Remote session state
  let connected = false;
  let connecting = false;
  let connectPromise = null;
  let connectAbortFn = null;
  let stopPromise = null;
  let lastError = null;

  function makeStoppedError() {
    const err = new Error('WinClient is stopping');
    err.code = 'ERR_CLIENT_STOPPED';
    err.status = 499;
    return err;
  }
  let activeTransport = null; // 'udp' | 'wss' | null
  let remoteWs = null;
  let remoteAgents = null;
  let udpSock = null;
  let udpKeepaliveTimer = null;
  let reassembler = null;
  let sessionToken = null;
  let authOkPayload = null;
  let currentHostInfo = null;
  let selectedEndpoint = null;
  let selectedLocalNic = null;
  let lastProbeDiagnostics = null;
  let lastRouteSafety = null;
  let lastProxyState = null;
  let currentConnectConfig = null;
  const heldRemoteKeys = new Set();

  const stats = {
    udpFrames: 0,
    wssFrames: 0,
    udpDrops: 0,
    fecRecoveredChunks: 0,
    fecRecoveredFrames: 0,
    bridgeDroppedDelta: 0,
    udpAudioFrames: 0,
    wssAudioFrames: 0,
  };

  function getNicSnapshot() {
    return classifyNics({
      allowLoopback,
      allowCgnat,
      allowWan,
      adapterProvider,
      sortMode: mode === 'throughput' ? 'throughput' : 'balanced',
    });
  }

  function forwardMediaToLocalBrowsers(rawBuf) {
    if (!localWss || localWss.clients.size === 0) return;
    const isVideo = rawBuf.length >= 40 && rawBuf[2] === CR_MSG_VIDEO;
    const isKey = isVideo && (rawBuf[3] & CR_FLAG_KEYFRAME) !== 0;

    for (const client of localWss.clients) {
      if (client.readyState !== WebSocket.OPEN || !client.__bridgeReady) continue;
      if (isVideo && !isKey && client.bufferedAmount > 512 * 1024) {
        stats.bridgeDroppedDelta += 1;
        continue;
      }
      client.send(rawBuf, { binary: true });
    }
  }

  function forwardControlToLocalBrowsers(obj) {
    if (!localWss || localWss.clients.size === 0) return;
    const text = JSON.stringify(obj);
    for (const client of localWss.clients) {
      if (client.readyState === WebSocket.OPEN && client.__bridgeReady) {
        client.send(text);
      }
    }
  }

  function releaseHeldKeys(keysSet = heldRemoteKeys) {
    if (keysSet.size > 0 && remoteWs && remoteWs.readyState === WebSocket.OPEN) {
      for (const jsonKey of keysSet) {
        try {
          const parsed = JSON.parse(jsonKey);
          remoteWs.send(JSON.stringify({ type: 'input_key', ...parsed, down: false }));
        } catch {
          // ignore
        }
      }
    }
    if (keysSet !== heldRemoteKeys) {
      for (const jsonKey of keysSet) {
        heldRemoteKeys.delete(jsonKey);
      }
    } else {
      heldRemoteKeys.clear();
    }
    keysSet.clear();
  }

  async function disconnectRemote() {
    if (udpKeepaliveTimer) {
      clearInterval(udpKeepaliveTimer);
      udpKeepaliveTimer = null;
    }
    releaseHeldKeys(heldRemoteKeys);
    if (udpSock) {
      try {
        await udpSock.close();
      } catch {
        // ignore
      }
      udpSock = null;
    }
    if (reassembler) {
      reassembler.clear();
      reassembler = null;
    }
    if (remoteWs) {
      try {
        remoteWs.removeAllListeners();
        remoteWs.on('error', () => {});
        if (stopping && typeof remoteWs.terminate === 'function') {
          remoteWs.terminate();
        } else {
          remoteWs.close();
        }
      } catch {
        // ignore
      }
      remoteWs = null;
    }
    if (remoteAgents) {
      try {
        remoteAgents.destroy();
      } catch {
        // ignore
      }
      remoteAgents = null;
    }
    connected = false;
    activeTransport = null;
    sessionToken = null;
  }

  async function resolveConnectTarget(cfg) {
    let pin = cfg.pin ?? '';
    let expectedCertSha256 = cfg.certSha256 || null;
    let hostId = null;
    let hostName = null;
    let endpoints = [];

    if (cfg.uri) {
      let bundle;
      try {
        bundle = parseBundleInput(cfg.uri, { allowLoopback, allowCgnat, allowWan });
      } catch (err) {
        if (!err.status) err.status = 400;
        throw err;
      }
      endpoints = bundle.endpoints;
      pin = pin || bundle.pin;
      expectedCertSha256 = expectedCertSha256 || bundle.certSha256;
      hostId = bundle.hostId;
      hostName = bundle.hostName;
    } else if (cfg.rendezvous && cfg.room) {
      const guard = createProxyAndRouteGuard({ allowLoopback, allowCgnat, allowWan });
      const resolved = await resolveHost(cfg.rendezvous, cfg.room, {
        allowLoopback,
        allowCgnat,
        allowWan,
        caPem: caPem || undefined,
        allowInsecure: !caPem,
      });
      if (!resolved || !Array.isArray(resolved.endpoints) || resolved.endpoints.length === 0) {
        const err = new Error(`Rendezvous room '${cfg.room}' not found`);
        err.code = 'ERR_RENDEZVOUS_NOT_FOUND';
        throw err;
      }
      void guard;
      endpoints = resolved.endpoints;
      expectedCertSha256 = expectedCertSha256 || resolved.certSha256;
      hostId = resolved.hostId;
      hostName = resolved.hostName;
    } else if (cfg.host) {
      if (typeof cfg.host !== 'string' || !cfg.host.trim()) {
        const err = new Error('Host IP must be a non-empty string');
        err.status = 400;
        err.code = 'ERR_DISALLOWED_ENDPOINT_IP';
        throw err;
      }
      const cls = classifyIpv4Address(cfg.host, { allowLoopback, allowCgnat, allowWan });
      if (!cls.allowed) {
        const err = new Error(`Host IP ${cfg.host} rejected: ${cls.reason}`);
        err.status = 400;
        err.code = 'ERR_DISALLOWED_ENDPOINT_IP';
        throw err;
      }
      const httpsPort = Number(cfg.port ?? 48443);
      const udpPort = Number(cfg.udpPort ?? 48444);
      if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
        const err = new Error(`Invalid port: ${cfg.port}`);
        err.status = 400;
        err.code = 'ERR_INVALID_PORT';
        throw err;
      }
      if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) {
        const err = new Error(`Invalid udpPort: ${cfg.udpPort}`);
        err.status = 400;
        err.code = 'ERR_INVALID_PORT';
        throw err;
      }
      endpoints = [
        {
          ip: cfg.host,
          httpsPort,
          udpPort,
          ifIndex: 0,
          linkSpeedMbps: 0,
          kind: cls.category === 'loopback' ? 'loopback' : 'unknown',
        },
      ];
    } else if (cfg.mdns) {
      const nicsSnap = getNicSnapshot();
      const found = await discoverMdnsHosts({
        nics: nicsSnap.valid,
        allowLoopback,
        allowCgnat,
        allowWan,
        timeoutMs: 1500,
        waitForFirst: true,
      });
      const discovered = found[0] || null;
      if (!discovered || !discovered.ip) {
        const err = new Error('No CampusStream hosts discovered via mDNS');
        err.code = 'ERR_MDNS_NO_HOST';
        throw err;
      }
      endpoints = [
        {
          ip: discovered.ip,
          httpsPort: Number(discovered.httpsPort || 48443),
          udpPort: Number(discovered.udpPort || 48444),
          ifIndex: Number(discovered.ifIndex || 0),
          linkSpeedMbps: 0,
          kind: discovered.kind || 'unknown',
        },
      ];
      hostId = discovered.hostId || null;
      hostName = discovered.hostName || null;
      expectedCertSha256 = expectedCertSha256 || discovered.certSha256 || null;
    } else {
      const err = new Error('No connection target provided (--uri, --host, --rendezvous, or --mdns)');
      err.status = 400;
      err.code = 'ERR_MISSING_TARGET';
      throw err;
    }

    const pinStr = String(pin ?? '').trim();
    if (!pinStr) {
      const err = new Error('PIN is required');
      err.status = 400;
      err.code = 'ERR_INVALID_PIN';
      throw err;
    }

    return { endpoints, pin: pinStr, expectedCertSha256, hostId, hostName };
  }

  async function openPinnedRemoteWs(targetIp, httpsPort, agents, { pin, mediaTransport }) {
    if (stopping) {
      throw makeStoppedError();
    }
    const ws = new WebSocket(`wss://${targetIp}:${httpsPort}/ws`, {
      agent: agents.httpsAgent,
      perMessageDeflate: false,
      handshakeTimeout: 5000,
    });

    let pendingError = null;
    let pendingClose = false;
    let onPostAuthError = null;
    let onPostAuthClose = null;

    const authOk = await new Promise((resolve, reject) => {
      let settled = false;
      let abort = null;
      const cleanup = () => {
        if (abort && connectAbortFn === abort) {
          connectAbortFn = null;
        }
        ws.removeListener('error', onError);
        ws.removeListener('close', onClose);
        ws.removeListener('open', onOpen);
        ws.removeListener('message', onMessage);
      };

      abort = () => {
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          cleanup();
          ws.on('error', () => {});
          try {
            if (typeof ws.terminate === 'function') ws.terminate();
            else ws.close();
          } catch {
            // ignore
          }
          reject(makeStoppedError());
        }
      };
      connectAbortFn = abort;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          ws.on('error', () => {});
          reject(new Error('Remote WebSocket auth timeout'));
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, 8000);

      const onError = (err) => {
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          cleanup();
          ws.on('error', () => {});
          reject(err);
        }
      };

      const onClose = (code) => {
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          cleanup();
          ws.on('error', () => {});
          reject(new Error(`Remote WS closed before auth_ok (code=${code})`));
        }
      };

      const onOpen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            pin,
            clientType: process.platform === 'darwin' ? 'mac' : 'win',
            clientName: os.hostname(),
            mediaTransport,
            mediaFecPercent: fecPercent,
          })
        );
      };

      const onMessage = (data, isBinary) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        if (!isPlainObject(msg)) return;
        if (msg.type === 'auth_ok' && !settled) {
          clearTimeout(timer);
          settled = true;
          cleanup();
          onPostAuthError = (err) => {
            pendingError = err;
          };
          onPostAuthClose = () => {
            pendingClose = true;
          };
          ws.on('error', onPostAuthError);
          ws.on('close', onPostAuthClose);
          resolve(msg);
        } else if (msg.type === 'auth_error' && !settled) {
          clearTimeout(timer);
          settled = true;
          cleanup();
          ws.on('error', () => {});
          try {
            ws.close();
          } catch {
            // ignore
          }
          const err = new Error(msg.message || msg.code || 'Authentication failed');
          err.code = msg.code || 'ERR_INVALID_PIN';
          err.status = msg.code === 'ERR_AUTH_LOCKED' ? 429 : 400;
          reject(err);
        }
      };

      ws.on('error', onError);
      ws.on('close', onClose);
      ws.on('open', onOpen);
      ws.on('message', onMessage);
    });

    return {
      ws,
      authOk,
      consumePostAuthGuards() {
        if (onPostAuthError) {
          ws.removeListener('error', onPostAuthError);
          onPostAuthError = null;
        }
        if (onPostAuthClose) {
          ws.removeListener('close', onPostAuthClose);
          onPostAuthClose = null;
        }
        const state = { pendingError, pendingClose };
        pendingError = null;
        pendingClose = false;
        return state;
      },
    };
  }

  function wireRemoteWsEvents(ws, wsConn = null) {
    ws.on('error', (err) => {
      if (remoteWs === ws && !stopping) {
        lastError = err?.message || String(err);
        forwardControlToLocalBrowsers({
          type: 'status',
          statusType: 'HOST_WS_ERROR',
          detail: { message: lastError },
        });
      }
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (isCrDatagram(buf)) {
          if (buf[2] === CR_MSG_VIDEO) stats.wssFrames += 1;
          else stats.wssAudioFrames += 1;
          forwardMediaToLocalBrowsers(buf);
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!isPlainObject(msg)) return;

      if (msg.type === 'preset_changed' && msg.preset && authOkPayload) {
        authOkPayload.activePreset = msg.preset;
        if (Number.isFinite(Number(msg.preset.fecPercent))) {
          fecPercent = Math.max(0, Math.min(30, Number(msg.preset.fecPercent)));
        }
      } else if (msg.type === 'display_changed' && authOkPayload) {
        authOkPayload.activeDisplay = msg.displayId || authOkPayload.activeDisplay;
        if (msg.preset) authOkPayload.activePreset = msg.preset;
      } else if (msg.type === 'udp_registered') {
        activeTransport = 'udp';
        if (authOkPayload) authOkPayload.mediaTransport = 'udp';
      }

      forwardControlToLocalBrowsers(msg);
    });

    ws.on('close', () => {
      if (remoteWs === ws && !stopping) {
        connected = false;
        activeTransport = null;
        if (udpKeepaliveTimer) {
          clearInterval(udpKeepaliveTimer);
          udpKeepaliveTimer = null;
        }
        forwardControlToLocalBrowsers({
          type: 'status',
          statusType: 'HOST_DISCONNECTED',
          detail: { message: 'Remote host connection closed' },
        });
      }
    });

    const postAuth = wsConn?.consumePostAuthGuards
      ? wsConn.consumePostAuthGuards()
      : { pendingError: null, pendingClose: false };

    if (postAuth.pendingError && remoteWs === ws && !stopping) {
      lastError = postAuth.pendingError?.message || String(postAuth.pendingError);
      forwardControlToLocalBrowsers({
        type: 'status',
        statusType: 'HOST_WS_ERROR',
        detail: { message: lastError },
      });
    }
    if ((postAuth.pendingClose || ws.readyState !== WebSocket.OPEN) && remoteWs === ws && !stopping) {
      connected = false;
      activeTransport = null;
      forwardControlToLocalBrowsers({
        type: 'status',
        statusType: 'HOST_DISCONNECTED',
        detail: { message: 'Remote host connection closed' },
      });
    }
    return postAuth;
  }

  async function performUdpHandshake(sock, targetIp, hostUdpPort, token) {
    if (stopping) {
      throw makeStoppedError();
    }
    const nonce = crypto.randomBytes(8);
    const helloPkt = encodeUdpHello({ token, clientNonce: nonce });

    return new Promise((resolve, reject) => {
      let settled = false;
      let retryTimer = null;
      let abort = null;

      const cleanup = () => {
        if (abort && connectAbortFn === abort) {
          connectAbortFn = null;
        }
        if (retryTimer) {
          clearInterval(retryTimer);
          retryTimer = null;
        }
        sock.removeListener('message', onMsg);
      };

      abort = () => {
        if (!settled) {
          settled = true;
          clearTimeout(overallTimer);
          cleanup();
          reject(makeStoppedError());
        }
      };
      connectAbortFn = abort;

      const overallTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          const err = new Error(`UDP CRUH/CRUA handshake timeout to ${targetIp}:${hostUdpPort}`);
          err.code = 'ERR_UDP_HANDSHAKE_TIMEOUT';
          reject(err);
        }
      }, 2200);

      const onMsg = (buf) => {
        const ack = decodeUdpAck(buf);
        if (ack && ack.clientNonce.equals(nonce)) {
          if (!settled) {
            settled = true;
            clearTimeout(overallTimer);
            cleanup();
            resolve(ack);
          }
        }
      };

      sock.on('message', onMsg);
      sock.send(helloPkt, hostUdpPort, targetIp);
      retryTimer = setInterval(() => {
        if (!settled) {
          try {
            sock.send(helloPkt, hostUdpPort, targetIp);
          } catch {
            // ignore
          }
        }
      }, 350);
    });
  }

  async function connect(cfg) {
    if (!isPlainObject(cfg)) {
      const err = new Error('Connect configuration must be a non-null JSON object');
      err.status = 400;
      err.code = 'ERR_INVALID_CONFIG';
      throw err;
    }
    if (stopping) {
      throw makeStoppedError();
    }
    if (connecting) {
      const err = new Error('Connection already in progress');
      err.status = 409;
      err.code = 'ERR_CONNECT_IN_PROGRESS';
      throw err;
    }
    connecting = true;
    lastError = null;
    const hadActiveSession = connected || Boolean(remoteWs);
    const prevNicSelector = nicSelector;
    const prevTransportPref = transportPref;
    const prevFecPercent = fecPercent;

    const runConnect = async () => {
      try {
        if (cfg.nic !== undefined) nicSelector = cfg.nic;
        if (cfg.transport !== undefined) transportPref = cfg.transport;
        if (cfg.fecPercent !== undefined && Number.isFinite(Number(cfg.fecPercent))) {
          fecPercent = Math.max(0, Math.min(30, Number(cfg.fecPercent)));
        }
        await disconnectRemote();
        if (stopping) throw makeStoppedError();

        const target = await resolveConnectTarget(cfg);
        if (stopping) throw makeStoppedError();
        const nicSnap = getNicSnapshot();
        const proxyGuard = createProxyAndRouteGuard({ allowLoopback, allowCgnat, allowWan });
        lastProxyState = proxyGuard.inspectLocalProxyState();

        // Build unique probe keys so endpoints sharing ifIndex=0 still probe with their right local NIC
        const localAddressByIfIndex = {};
        const probeEndpoints = target.endpoints.map((ep, idx) => {
          const nic = selectLocalNicForTarget(ep.ip, nicSnap.valid, nicSelector, { allowLoopback });
          const probeKey = 100000 + idx;
          localAddressByIfIndex[probeKey] = { ifIndex: nic.ifIndex, ipv4: nic.ipv4 };
          return { ...ep, ifIndex: probeKey, __origEp: ep, __localNic: nic };
        });

        const probeRes = await probeAndSelectBestEndpoint(probeEndpoints, {
          mode,
          pinByIfIndex: true,
          localAddressByIfIndex,
          expectedCertSha256: target.expectedCertSha256 || undefined,
          useTls: true,
          allowLoopback,
          allowCgnat,
          allowWan,
        });
        if (stopping) throw makeStoppedError();
        lastProbeDiagnostics = {
          ...probeRes.diagnostics,
          ranked: probeRes.ranked.map((r) => ({
            ip: r.endpoint.ip,
            reachable: r.reachable,
            transportMode: r.transportMode,
            diagnosis: r.diagnosis,
            effectiveRttMs: r.effectiveRttMs,
            score: r.score,
          })),
        };

        if (!probeRes.selected) {
          const certMismatch = probeRes.diagnostics?.hasCertMismatch;
          const err = new Error(
            certMismatch
              ? 'TLS certificate fingerprint mismatch (CERT_MISMATCH)'
              : 'No reachable host endpoint found'
          );
          err.code = certMismatch ? 'CERT_MISMATCH' : 'ERR_ENDPOINT_UNREACHABLE';
          throw err;
        }

        const chosenProbeEp = probeRes.selected.endpoint;
        selectedEndpoint = chosenProbeEp.__origEp;
        selectedLocalNic = chosenProbeEp.__localNic;
        lastRouteSafety = checkRouteSafety(selectedEndpoint.ip, {
          validNics: nicSnap.valid,
          bestRouteFn: getBestRoute,
          allowLoopback,
        });

        let effectiveSha256 = target.expectedCertSha256 || null;
        let effectiveCaPem = caPem || null;

        // In manual --host mode without explicit certSha256/caFile, fetch /ca.crt once (pinned)
        if (!effectiveSha256 && !effectiveCaPem) {
          const caRes = await proxyGuard.directFetch(
            `https://${selectedEndpoint.ip}:${selectedEndpoint.httpsPort}/ca.crt`,
            {
              ifIndex: selectedLocalNic.ifIndex,
              localIpv4: selectedLocalNic.ipv4,
              allowInsecure: true,
              allowLoopback,
              allowCgnat,
              allowWan,
            }
          );
          if (stopping) throw makeStoppedError();
          if (caRes.ok) {
            effectiveCaPem = await caRes.text();
            if (stopping) throw makeStoppedError();
          }
          const statusRes = await proxyGuard.directFetch(
            `https://${selectedEndpoint.ip}:${selectedEndpoint.httpsPort}/api/status`,
            {
              ifIndex: selectedLocalNic.ifIndex,
              localIpv4: selectedLocalNic.ipv4,
              caPem: effectiveCaPem || undefined,
              allowInsecure: !effectiveCaPem,
              allowLoopback,
              allowCgnat,
              allowWan,
            }
          );
          if (stopping) throw makeStoppedError();
          if (statusRes.ok) {
            const st = await statusRes.json();
            if (stopping) throw makeStoppedError();
            effectiveSha256 = st?.tls?.certSha256 || null;
          }
        }

        if (stopping) throw makeStoppedError();
        const agents = proxyGuard.createDirectHttpAgents({
          ifIndex: selectedLocalNic.ifIndex,
          localIpv4: selectedLocalNic.ipv4,
          certSha256: effectiveSha256 || undefined,
          caPem: effectiveCaPem || undefined,
          targetHostForSan: selectedEndpoint.ip,
          allowInsecure: false,
          keepAlive: false,
          timeoutMs: 4000,
        });
        remoteAgents = agents;

        let wantedTransport = transportPref;
        if (wantedTransport === 'auto') {
          wantedTransport = probeRes.selected.transportMode === 'wss_only' ? 'wss' : 'udp';
        }

        let wsConn = await openPinnedRemoteWs(selectedEndpoint.ip, selectedEndpoint.httpsPort, agents, {
          pin: target.pin,
          mediaTransport: wantedTransport,
        });
        if (stopping) {
          try {
            wsConn.consumePostAuthGuards?.();
            wsConn.ws.removeAllListeners();
            wsConn.ws.on('error', () => {});
            if (typeof wsConn.ws.terminate === 'function') wsConn.ws.terminate();
            else wsConn.ws.close();
          } catch {
            // ignore
          }
          throw makeStoppedError();
        }
        remoteWs = wsConn.ws;
        const postAuth = wireRemoteWsEvents(remoteWs, wsConn);
        if (stopping) throw makeStoppedError();
        if (postAuth.pendingError || postAuth.pendingClose || remoteWs.readyState !== WebSocket.OPEN) {
          const err = postAuth.pendingError || new Error('Remote WebSocket closed immediately after auth_ok');
          if (!err.status) err.status = 502;
          if (!err.code) err.code = 'ERR_REMOTE_WS_FAILED';
          throw err;
        }
        authOkPayload = wsConn.authOk;
        sessionToken = wsConn.authOk.sessionToken;
        currentHostInfo = {
          hostId: wsConn.authOk.hostId || target.hostId,
          hostName: wsConn.authOk.hostName || target.hostName,
          ip: selectedEndpoint.ip,
          httpsPort: selectedEndpoint.httpsPort,
          udpPort: wsConn.authOk.hostUdpPort || selectedEndpoint.udpPort || 48444,
          certSha256: effectiveSha256,
        };

        if (wantedTransport === 'udp') {
          const hostUdpPort = currentHostInfo.udpPort;
          const sock = createPinnedUdpSocket({
            ifIndex: selectedLocalNic.ifIndex,
            localIpv4: selectedLocalNic.ipv4,
            port: 0,
          });
          udpSock = sock;
          sock.on('error', (err) => {
            const errMsg = err?.message || String(err);
            if (udpSock === sock && !stopping) {
              lastError = errMsg;
              forwardControlToLocalBrowsers({
                type: 'status',
                statusType: 'UDP_SOCKET_ERROR',
                detail: { message: errMsg, wsaError: err?.wsaError ?? null },
              });
            }
          });

          try {
            await performUdpHandshake(sock, selectedEndpoint.ip, hostUdpPort, sessionToken);
            if (stopping) throw makeStoppedError();
            reassembler = new UdpFrameReassembler({
              maxInFlight: 32,
              ttlMs: 150,
              onDrop: () => {
                stats.udpDrops += 1;
              },
            });
            sock.on('message', (buf, rinfo) => {
              if (!reassembler) return;
              const prevFecFrames = reassembler.stats?.fecRecoveredFrames || 0;
              const res = reassembler.pushDatagram(buf, `${rinfo.address}:${rinfo.port}`);
              if (reassembler.stats) {
                stats.fecRecoveredChunks = reassembler.stats.fecRecoveredChunks || 0;
                stats.fecRecoveredFrames = reassembler.stats.fecRecoveredFrames || 0;
                if (stats.fecRecoveredFrames !== prevFecFrames) {
                  forwardControlToLocalBrowsers({ type: 'bridge_stats', stats: { ...stats } });
                }
              }
              if (res?.complete && res.rawPacket) {
                if (res.packet?.kind === 'video') stats.udpFrames += 1;
                else stats.udpAudioFrames += 1;
                forwardMediaToLocalBrowsers(res.rawPacket);
              }
            });
            activeTransport = 'udp';
            authOkPayload.mediaTransport = 'udp';
            udpKeepaliveTimer = setInterval(() => {
              if (udpSock && sessionToken) {
                try {
                  udpSock.send(encodeUdpKeepalive({ token: sessionToken }), hostUdpPort, selectedEndpoint.ip);
                } catch {
                  // ignore
                }
              }
            }, 4000);
            if (typeof udpKeepaliveTimer.unref === 'function') udpKeepaliveTimer.unref();
          } catch (udpErr) {
            try {
              await sock.close();
            } catch {
              // ignore
            }
            udpSock = null;
            if (stopping || udpErr?.code === 'ERR_CLIENT_STOPPED' || transportPref === 'udp') {
              throw udpErr;
            }
            // Fallback to WSS cleanly when transport=auto
            try {
              wsConn.ws.removeAllListeners();
              wsConn.ws.on('error', () => {});
              wsConn.ws.close();
            } catch {
              // ignore
            }
            wsConn = await openPinnedRemoteWs(selectedEndpoint.ip, selectedEndpoint.httpsPort, agents, {
              pin: target.pin,
              mediaTransport: 'wss',
            });
            if (stopping) {
              try {
                wsConn.consumePostAuthGuards?.();
                wsConn.ws.removeAllListeners();
                wsConn.ws.on('error', () => {});
                if (typeof wsConn.ws.terminate === 'function') wsConn.ws.terminate();
                else wsConn.ws.close();
              } catch {
                // ignore
              }
              throw makeStoppedError();
            }
            remoteWs = wsConn.ws;
            const fallbackPostAuth = wireRemoteWsEvents(remoteWs, wsConn);
            if (stopping) throw makeStoppedError();
            if (
              fallbackPostAuth.pendingError ||
              fallbackPostAuth.pendingClose ||
              remoteWs.readyState !== WebSocket.OPEN
            ) {
              const err =
                fallbackPostAuth.pendingError || new Error('Remote WebSocket closed immediately after auth_ok');
              if (!err.status) err.status = 502;
              if (!err.code) err.code = 'ERR_REMOTE_WS_FAILED';
              throw err;
            }
            authOkPayload = wsConn.authOk;
            sessionToken = wsConn.authOk.sessionToken;
            activeTransport = 'wss';
            authOkPayload.mediaTransport = 'wss';
          }
        } else {
          activeTransport = 'wss';
          authOkPayload.mediaTransport = 'wss';
        }

        if (stopping) throw makeStoppedError();
        if (!remoteWs || remoteWs.readyState !== WebSocket.OPEN) {
          const err = new Error('Remote WebSocket closed during connection setup');
          err.status = 502;
          err.code = 'ERR_REMOTE_WS_FAILED';
          throw err;
        }

        currentConnectConfig = { ...cfg };
        connected = true;

        // Notify any already-attached local browser WS clients
        forwardControlToLocalBrowsers({
          type: 'bridge_reconnected',
          authOk: getSanitizedAuthOk(),
        });

        return getStatus();
      } catch (err) {
        lastError = err.message || String(err);
        nicSelector = prevNicSelector;
        transportPref = prevTransportPref;
        fecPercent = prevFecPercent;
        await disconnectRemote().catch(() => {});
        if (hadActiveSession && !stopping) {
          forwardControlToLocalBrowsers({
            type: 'status',
            statusType: 'HOST_DISCONNECTED',
            detail: { message: lastError },
          });
        }
        throw err;
      } finally {
        connecting = false;
      }
    };

    const task = runConnect();
    connectPromise = task;
    try {
      return await task;
    } finally {
      if (connectPromise === task) {
        connectPromise = null;
      }
    }
  }

  function getSanitizedAuthOk() {
    if (!authOkPayload) return null;
    return {
      ...authOkPayload,
      sessionToken: 'bridge-local',
      mediaTransport: activeTransport || authOkPayload.mediaTransport || 'wss',
      localIfIndex: selectedLocalNic?.ifIndex ?? null,
      ipUnicastIf: IP_UNICAST_IF,
      platform: process.platform,
      ifPinMode: process.platform === 'darwin' ? 'IP_BOUND_IF=25' : 'IP_UNICAST_IF=31',
    };
  }

  function getStatus() {
    const nicSnap = getNicSnapshot();
    return {
      ok: true,
      connected,
      connecting,
      error: lastError,
      activeTransport,
      platform: process.platform,
      ipUnicastIf: IP_UNICAST_IF,
      ifPinMode: process.platform === 'darwin' ? 'IP_BOUND_IF=25' : 'IP_UNICAST_IF=31',
      host: currentHostInfo,
      activeDisplay: authOkPayload?.activeDisplay || null,
      activePreset: authOkPayload?.activePreset || null,
      displays: authOkPayload?.displays || [],
      presets: authOkPayload?.presets || [],
      localNics: nicSnap.valid,
      rejectedNics: nicSnap.rejected,
      nicDiagnostics: nicSnap.diagnostics,
      selectedLocalNic,
      selectedEndpoint,
      probeDiagnostics: lastProbeDiagnostics,
      routeSafety: lastRouteSafety,
      proxyState: lastProxyState,
      stats: { ...stats },
      bridgeToken,
      localPort: boundLocalPort || null,
      localUrl: boundLocalPort ? `http://127.0.0.1:${boundLocalPort}/win` : null,
      wsUrl: boundLocalPort ? `ws://127.0.0.1:${boundLocalPort}/ws` : null,
    };
  }

  function handleLocalWsConnection(clientWs, req) {
    clientWs.__bridgeReady = false;
    clientWs.__hasOrigin = Boolean(req?.headers?.origin !== undefined);
    const clientHeldKeys = new Set();
    clientWs.on('error', () => {});
    clientWs.on('close', () => {
      releaseHeldKeys(clientHeldKeys);
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!isPlainObject(msg)) return;

      if (msg.type === 'clock_ping') {
        if (remoteWs && remoteWs.readyState === WebSocket.OPEN) {
          remoteWs.send(JSON.stringify(msg));
        } else {
          const nowUs = Number(process.hrtime.bigint() / 1000n);
          clientWs.send(
            JSON.stringify({
              type: 'clock_pong',
              seq: msg.seq,
              clientSendUs: msg.clientSendUs,
              hostRecvUs: nowUs,
              hostSendUs: nowUs,
            })
          );
        }
        return;
      }

      if (msg.type === 'auth') {
        if (clientWs.__hasOrigin) {
          const supplied = msg.bridgeToken || msg.pin;
          if (supplied !== bridgeToken) {
            clientWs.send(
              JSON.stringify({
                type: 'auth_error',
                code: 'ERR_FORBIDDEN_ORIGIN',
                message: 'Invalid local bridge auth token',
              })
            );
            clientWs.close(4003, 'ERR_FORBIDDEN_ORIGIN');
            return;
          }
        }
        if (!connected || !authOkPayload) {
          clientWs.send(
            JSON.stringify({
              type: 'auth_error',
              code: 'ERR_NOT_CONNECTED',
              message: 'Bridge is not connected to a host yet',
            })
          );
          return;
        }
        clientWs.__bridgeReady = true;
        clientWs.send(JSON.stringify(getSanitizedAuthOk()));
        // Immediately request IDR so WebCodecs starts cleanly on attach
        if (remoteWs && remoteWs.readyState === WebSocket.OPEN) {
          remoteWs.send(JSON.stringify({ type: 'request_idr', id: `attach_idr_${Date.now()}` }));
        }
        return;
      }

      if (!clientWs.__bridgeReady) {
        clientWs.send(
          JSON.stringify({
            type: 'error',
            code: 'ERR_UNAUTHENTICATED',
            message: 'Authenticate local bridge WebSocket before sending commands',
          })
        );
        return;
      }

      if (!connected) {
        clientWs.send(JSON.stringify({ type: 'error', code: 'ERR_NOT_CONNECTED', message: 'Not connected' }));
        return;
      }

      if (msg.type === 'input_key') {
        const keySig = JSON.stringify({
          scancode: msg.scancode,
          vk: msg.vk,
          extended: Boolean(msg.extended),
        });
        if (msg.textUtf8) {
          // Unicode text goes as-is
        } else if (msg.down === false) {
          heldRemoteKeys.delete(keySig);
          clientHeldKeys.delete(keySig);
        } else {
          heldRemoteKeys.add(keySig);
          clientHeldKeys.add(keySig);
        }
      }

      if (
        (msg.type === 'input_mouse' || msg.type === 'input_key') &&
        activeTransport === 'udp' &&
        !msg.ack &&
        udpSock &&
        sessionToken &&
        currentHostInfo
      ) {
        try {
          const pkt = encodeUdpInput({ token: sessionToken, input: msg });
          udpSock.send(pkt, currentHostInfo.udpPort, currentHostInfo.ip);
          return;
        } catch {
          // fall through to WSS
        }
      }

      if (msg.type === 'set_preset' && msg.fecPercent !== undefined && Number.isFinite(Number(msg.fecPercent))) {
        fecPercent = Math.max(0, Math.min(30, Number(msg.fecPercent)));
      }

      if (remoteWs && remoteWs.readyState === WebSocket.OPEN) {
        remoteWs.send(JSON.stringify(msg));
      }
    });
  }

  async function startLocalServer() {
    const winDir = path.join(REPO_ROOT, 'client-win');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');

    httpServer = http.createServer(async (req, res) => {
      try {
        if (!isValidLocalHostHeader(req.headers.host, bindHost, boundLocalPort)) {
          sendJson(res, 403, { ok: false, error: 'Invalid Host header', code: 'ERR_FORBIDDEN_HOST' });
          return;
        }
        if (!isValidLocalOriginHeader(req.headers.origin, bindHost, boundLocalPort)) {
          sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected', code: 'ERR_FORBIDDEN_ORIGIN' });
          return;
        }

        let urlObj;
        try {
          urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          const err = new Error('Malformed request URL');
          err.status = 400;
          err.code = 'ERR_BAD_URL';
          throw err;
        }
        const p = urlObj.pathname;

        if (req.method === 'POST' && p.startsWith('/api/') && req.headers.origin !== undefined) {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!ct.includes('application/json')) {
            sendJson(res, 403, {
              ok: false,
              error: 'POST /api/* with Origin requires Content-Type: application/json',
              code: 'ERR_FORBIDDEN_CONTENT_TYPE',
            });
            return;
          }
        }

        if (req.method === 'GET' && (p === '/health' || p === '/healthz' || p === '/api/health')) {
          const st = getStatus();
          sendJson(res, 200, {
            ok: true,
            connected: st.connected,
            activeTransport: st.activeTransport,
            selectedNic: st.selectedLocalNic,
            selectedLocalNic: st.selectedLocalNic,
            localPort: st.localPort,
            ipUnicastIf: st.ipUnicastIf,
          });
          return;
        }

        if (req.method === 'GET' && (p === '/api/client-status' || p === '/api/status')) {
          sendJson(res, 200, p === '/api/status' ? { ...getStatus(), bridgeMode: true } : getStatus());
          return;
        }

        if (req.method === 'GET' && p === '/api/telemetry') {
          if (!connected || !currentHostInfo || !remoteAgents) {
            sendJson(res, 200, { ok: true, connected: false, bridgeStats: { ...stats } });
            return;
          }
          try {
            const proxyGuard = createProxyAndRouteGuard({ allowLoopback, allowCgnat, allowWan });
            const r = await proxyGuard.directFetch(
              `https://${currentHostInfo.ip}:${currentHostInfo.httpsPort}/api/telemetry`,
              {
                ifIndex: selectedLocalNic?.ifIndex,
                localIpv4: selectedLocalNic?.ipv4,
                certSha256: currentHostInfo.certSha256 || undefined,
                caPem: caPem || undefined,
                allowInsecure: !currentHostInfo.certSha256 && !caPem,
                allowLoopback,
                allowCgnat,
                allowWan,
                headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {},
              }
            );
            const data = await r.json();
            sendJson(res, r.status, { ...data, bridgeStats: { ...stats } });
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err.message, bridgeStats: { ...stats } });
          }
          return;
        }

        if (req.method === 'POST' && p === '/api/connect') {
          const body = await readJsonBody(req);
          if (!isPlainObject(body)) {
            const err = new Error('Request body must be a non-null JSON object');
            err.status = 400;
            err.code = 'ERR_INVALID_BODY';
            throw err;
          }
          const status = await connect(body);
          sendJson(res, 200, status);
          return;
        }

        if (req.method === 'POST' && p === '/api/reconnect') {
          if (!currentConnectConfig) {
            const err = new Error('No previous connection configuration to reconnect');
            err.status = 400;
            err.code = 'ERR_NO_CONNECT_CONFIG';
            throw err;
          }
          const body = await readJsonBody(req);
          const nextCfg = { ...currentConnectConfig, nic: nicSelector };
          if (isPlainObject(body)) {
            if (typeof body.transport === 'string' && ['auto', 'udp', 'wss'].includes(body.transport)) {
              nextCfg.transport = body.transport;
            }
            if (body.fecPercent !== undefined && Number.isFinite(Number(body.fecPercent))) {
              nextCfg.fecPercent = Math.max(0, Math.min(30, Number(body.fecPercent)));
            }
          }
          const status = await connect(nextCfg);
          sendJson(res, 200, status);
          return;
        }

        if (req.method === 'POST' && p === '/api/disconnect') {
          await disconnectRemote();
          sendJson(res, 200, getStatus());
          return;
        }

        if (req.method === 'POST' && p === '/api/select-nic') {
          const body = await readJsonBody(req);
          if (!isPlainObject(body)) {
            const err = new Error('Request body must be a non-null JSON object');
            err.status = 400;
            err.code = 'ERR_INVALID_BODY';
            throw err;
          }
          const nextNic = body.nic ?? 'auto';
          if (String(nextNic).trim().toLowerCase() !== 'auto') {
            const nicSnap = getNicSnapshot();
            selectLocalNicForTarget(null, nicSnap.valid, nextNic, { allowLoopback });
          }
          if (connected && currentConnectConfig) {
            const status = await connect({ ...currentConnectConfig, nic: nextNic });
            sendJson(res, 200, status);
          } else {
            nicSelector = nextNic;
            sendJson(res, 200, getStatus());
          }
          return;
        }

        if (req.method === 'POST' && p === '/api/discover/mdns') {
          const nicSnap = getNicSnapshot();
          const found = await discoverMdnsHosts({
            nics: nicSnap.valid,
            allowLoopback,
            allowCgnat,
            allowWan,
            timeoutMs: 1200,
          });
          sendJson(res, 200, { ok: true, hosts: found });
          return;
        }

        if (req.method === 'GET' && (p === '/' || p === '/win' || p.startsWith('/win/'))) {
          serveStaticFile(req, res, {
            prefix: '/win',
            rootDir: winDir,
            indexFile: 'index.html',
          });
          return;
        }
        if (req.method === 'GET' && p.startsWith('/shared/')) {
          serveStaticFile(req, res, { prefix: '/shared', rootDir: sharedDir });
          return;
        }

        sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
      } catch (err) {
        sendJson(res, err.status || 500, { ok: false, error: err.message, code: err.code || 'ERR_INTERNAL' });
      }
    });

    httpServer.on('connection', (socket) => {
      socket.setNoDelay(true);
    });

    localWss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 32 * 1024 * 1024,
    });
    localWss.on('connection', handleLocalWsConnection);

    httpServer.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {});
      if (
        !isValidLocalHostHeader(req.headers.host, bindHost, boundLocalPort) ||
        !isValidLocalOriginHeader(req.headers.origin, bindHost, boundLocalPort)
      ) {
        try {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          });
        } catch {
          socket.destroy();
        }
        return;
      }
      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          });
        } catch {
          socket.destroy();
        }
        return;
      }
      if (urlObj.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.setNoDelay(true);
      localWss.handleUpgrade(req, socket, head, (ws) => {
        localWss.emit('connection', ws, req);
      });
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(localPort, bindHost, () => {
        boundLocalPort = httpServer.address().port;
        resolve();
      });
    });

    if (!selectedLocalNic && nicSelector && String(nicSelector).trim().toLowerCase() !== 'auto') {
      try {
        const nicSnap = getNicSnapshot();
        selectedLocalNic = selectLocalNicForTarget(null, nicSnap.valid, nicSelector, { allowLoopback });
      } catch {
        // leave null until connect() validates target/NIC
      }
    }
  }

  function launchAppWindow() {
    const exe = discoverLocalBrowser(browserPref);
    if (!exe) {
      throw new Error('Neither Microsoft Edge nor Google Chrome was found on this machine');
    }
    tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-win-profile-'));
    const appUrl = `http://127.0.0.1:${boundLocalPort}/win`;
    browserProc = spawn(
      exe,
      [
        `--app=${appUrl}`,
        `--user-data-dir=${tempProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeOnRamp',
      ],
      {
        stdio: 'ignore',
        windowsHide: false,
      }
    );

    browserProc.once('exit', () => {
      browserProc = null;
      if (!keepAlive && !stopping) {
        stop().catch(() => {});
      }
    });

    return { exe, pid: browserProc.pid, appUrl };
  }

  async function start() {
    await startLocalServer();
    if (options.uri || options.host || options.rendezvous || options.mdns) {
      await connect({
        uri: options.uri,
        host: options.host,
        port: options.port,
        udpPort: options.udpPort,
        pin: options.pin,
        certSha256: options.certSha256,
        rendezvous: options.rendezvous,
        room: options.room,
        mdns: options.mdns,
        nic: nicSelector,
        transport: transportPref,
      });
    }
    let browserInfo = null;
    if (!headless) {
      browserInfo = launchAppWindow();
    }
    return {
      ...getStatus(),
      localPort: boundLocalPort,
      browser: browserInfo,
    };
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      if (connectAbortFn) {
        try {
          connectAbortFn();
        } catch {
          // ignore
        }
      }

      if (browserProc) {
        const pid = browserProc.pid;
        await new Promise((resolve) => {
          const timer = setTimeout(async () => {
            await killTreeWindows(pid);
            resolve();
          }, 2000);
          browserProc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            browserProc.kill();
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
        browserProc = null;
      }

      if (connectPromise) {
        await connectPromise.catch(() => {});
      }

      await disconnectRemote().catch(() => {});

      if (localWss) {
        for (const client of localWss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
        await new Promise((resolve) => localWss.close(() => resolve()));
        localWss = null;
      }

      if (httpServer) {
        if (typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
        await new Promise((resolve) => httpServer.close(() => resolve()));
        httpServer = null;
      }

      if (tempProfileDir) {
        try {
          fs.rmSync(tempProfileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {
          // ignore transient file locks on Windows shutdown
        }
        tempProfileDir = null;
      }
    })();
    return stopPromise;
  }

  return {
    start,
    stop,
    connect,
    disconnect: disconnectRemote,
    getStatus,
    getLocalUrl: () => (boundLocalPort ? `http://127.0.0.1:${boundLocalPort}/win` : null),
    getLocalPort: () => boundLocalPort,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    bind: '127.0.0.1',
    nic: 'auto',
    transport: 'auto',
    mode: 'balanced',
    localPort: 0,
    browser: 'auto',
    allowLoopback: false,
    headless: false,
    jsonReady: false,
    mdns: false,
    keepAlive: false,
  };
  let localPortExplicit = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (flag) => {
      if (i + 1 >= argv.length) {
        const err = new Error(`Missing value for CLI option: ${flag}`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      i += 1;
      return argv[i];
    };
    if (a === '--uri') opts.uri = next(a);
    else if (a === '--host') opts.host = next(a);
    else if (a === '--bind') opts.bind = next(a);
    else if (a === '--port') opts.port = Number(next(a));
    else if (a === '--udp-port') opts.udpPort = Number(next(a));
    else if (a === '--pin') opts.pin = next(a);
    else if (a === '--cert-sha256') opts.certSha256 = next(a);
    else if (a === '--ca-file') opts.caFile = next(a);
    else if (a === '--rendezvous') opts.rendezvous = next(a);
    else if (a === '--room') opts.room = next(a);
    else if (a === '--mdns') opts.mdns = true;
    else if (a === '--nic' || a === '--if-index') opts.nic = next(a);
    else if (a === '--transport') opts.transport = next(a);
    else if (a === '--mode') opts.mode = next(a);
    else if (a === '--allow-loopback') opts.allowLoopback = true;
    else if (a === '--local-port') {
      opts.localPort = Number(next(a));
      localPortExplicit = true;
    } else if (a === '--headless' || a === '--no-launch') opts.headless = true;
    else if (a === '--browser') opts.browser = next(a);
    else if (a === '--json-ready') opts.jsonReady = true;
    else if (a === '--keep-alive') opts.keepAlive = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else {
      const err = new Error(`Unknown CLI option: ${a}`);
      err.code = 'ERR_UNKNOWN_ARG';
      throw err;
    }
  }

  const hasRemoteTarget = Boolean(opts.uri || opts.host || opts.rendezvous || opts.mdns);
  if (!localPortExplicit && opts.port !== undefined && Number.isFinite(opts.port) && !hasRemoteTarget) {
    opts.localPort = opts.port;
    opts.port = undefined;
  }

  return opts;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
  if (opts.help) {
    console.log(
      'Usage: node client-win/win_client.js [--uri <campusrdp://...>] [--host <ip>] [--port 48443] ' +
        '[--udp-port 48444] [--pin <pin>] [--bind 127.0.0.1] [--local-port 0] [--nic <ifIndex|ip|auto>] ' +
        '[--transport auto|udp|wss] [--mode balanced|throughput] [--allow-loopback] [--headless] [--json-ready] [--keep-alive]'
    );
    process.exit(0);
  }
  let client;
  try {
    client = createWinClient(opts);
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }

  const shutdown = async () => {
    await client.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  client
    .start()
    .then((status) => {
      if (opts.jsonReady) {
        process.stdout.write(
          `${JSON.stringify({
            ready: true,
            localUrl: status.localUrl,
            localPort: status.localPort,
            wsUrl: status.wsUrl,
            connected: status.connected,
            activeTransport: status.activeTransport,
            selectedEndpoint: status.selectedEndpoint,
            localNic: status.selectedLocalNic,
          })}\n`
        );
      } else {
        const label = process.platform === 'darwin' ? 'Mac' : 'Win';
        console.log(`CampusStream ${label} Client listening at ${status.localUrl}`);
        console.log(
          `Transport: ${status.activeTransport || 'idle'} | NIC: ${status.selectedLocalNic?.name || 'auto'}`
        );
      }
    })
    .catch((err) => {
      console.error('Win Client failed:', err);
      process.exit(1);
    });
}
