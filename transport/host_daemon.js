import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  IP_UNICAST_IF,
  classifyNics,
  diagnosePublicFirewall,
  ipInCidr,
  ensureLanCerts,
  createRootCaDownloadHandler,
  getCaTrustInstructions,
  createPairingBundle,
  serializeBundleUri,
  generateBundleQr,
  createProxyAndRouteGuard,
  registerHost,
  unregisterHost,
  createMdnsService,
} from '../network/index.js';
import { AuthManager, normalizeRemoteIp } from './auth.js';
import { hostNowUs, TelemetryTracker } from './clock_sync.js';
import { HostAgentBridge } from './ipc_bridge.js';
import {
  encodeCrVideoPacket,
  encodeCrAudioPacket,
  presetIdToIndex,
} from './protocol.js';
import { normalizeFecPercent, UdpMediaServer } from './udp_media.js';
import { WssMediaHub } from './ws_media.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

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

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      fail(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
      return;
    }

    req.on('data', (chunk) => {
      total += chunk.length;
      if (settled) return;
      if (total > maxBytes) {
        chunks.length = 0;
        req.resume();
        fail(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function sendJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  };
  if (statusCode === 413) {
    headers.Connection = 'close';
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function serveStaticFile(req, res, mount) {
  let reqPath;
  try {
    const urlObj = new URL(req.url || '/', 'https://localhost');
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch {
    sendJson(res, 400, { error: 'ERR_BAD_URL' });
    return true;
  }

  let rel = reqPath.slice(mount.prefix.length);
  if (rel.startsWith('/')) rel = rel.slice(1);
  if (!rel) rel = mount.indexFile || 'index.html';

  if (rel.includes('\0') || rel.includes('\\') || rel.includes(':')) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const normalizedRel = rel.replace(/\\/g, '/');
  const segments = normalizedRel.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..' || s.startsWith('.'))) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const rootDir = path.resolve(mount.dir);
  let targetPath = path.resolve(rootDir, normalizedRel);
  if (targetPath !== rootDir && !targetPath.startsWith(rootDir + path.sep)) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  if (!fs.existsSync(targetPath)) {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return true;
  }
  const stat = fs.statSync(targetPath);
  if (stat.isDirectory()) {
    targetPath = path.join(targetPath, mount.indexFile || 'index.html');
    if (!fs.existsSync(targetPath)) {
      sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
      return true;
    }
  }

  let rootReal;
  let targetReal;
  try {
    rootReal = fs.realpathSync(rootDir);
    targetReal = fs.realpathSync(targetPath);
  } catch {
    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
    return true;
  }
  const isWin = process.platform === 'win32';
  const rootCmp = isWin ? rootReal.toLowerCase() : rootReal;
  const targetCmp = isWin ? targetReal.toLowerCase() : targetReal;
  if (targetCmp !== rootCmp && !targetCmp.startsWith(rootCmp + path.sep)) {
    sendJson(res, 403, { error: 'ERR_FORBIDDEN_PATH' });
    return true;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' || path.basename(targetPath) === 'sw.js' ? 'no-cache' : 'public, max-age=300',
    ...(mount.headers || {}),
  };
  if (path.basename(targetPath) === 'sw.js') {
    headers['Service-Worker-Allowed'] = '/';
  }

  const data = fs.readFileSync(targetPath);
  headers['Content-Length'] = String(data.length);
  res.writeHead(200, headers);
  res.end(data);
  return true;
}

const defaultVideoSource = process.platform === 'darwin' ? 'avfoundation' : 'ddagrab';
const defaultAudioSource = process.platform === 'darwin' ? 'system' : 'wasapi';
const hardwareEncoder = process.platform === 'darwin' ? 'videotoolbox' : 'nvenc';

function selectDaemonNics({
  nicSelector = 'auto',
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  sortMode = 'balanced',
} = {}) {
  const report = classifyNics({ allowLoopback, allowCgnat, allowWan, sortMode });
  let valid = [...report.valid];

  if (allowLoopback && !valid.some((n) => n.ipv4 === '127.0.0.1')) {
    valid.push({
      ifIndex: 1,
      name: 'Loopback',
      description: 'Loopback Pseudo-Interface 1',
      ipv4: '127.0.0.1',
      prefixLen: 8,
      gateway: '',
      subnet: '127.0.0.0/8',
      linkSpeedMbps: 10000,
      isWireless: false,
      isLoopback: true,
      kind: 'loopback',
      metric: 0,
      priorityScore: -4000,
    });
  }

  // Defense in depth: strictly exclude Meta TUN and APIPA
  valid = valid.filter(
    (n) => !ipInCidr(n.ipv4, '198.18.0.0/15') && !ipInCidr(n.ipv4, '169.254.0.0/16')
  );

  if (nicSelector && nicSelector !== 'auto') {
    const sel = String(nicSelector).trim();
    const matched = valid.filter(
      (n) =>
        n.ipv4 === sel ||
        String(n.ifIndex) === sel ||
        n.name.toLowerCase() === sel.toLowerCase()
    );
    if (matched.length === 0) {
      const err = new Error(`Requested --nic '${sel}' not found among valid campus NICs`);
      err.code = 'ERR_NO_CAMPUS_NIC';
      err.rejected = report.rejected;
      throw err;
    }
    if (allowLoopback) {
      const loopback = valid.find((n) => n.ipv4 === '127.0.0.1');
      if (loopback && !matched.some((n) => n.ipv4 === '127.0.0.1')) {
        matched.push(loopback);
      }
    }
    valid = matched;
  }

  if (valid.length === 0) {
    const err = new Error('No valid physical campus NIC found (and --allow-loopback not set)');
    err.code = 'ERR_NO_CAMPUS_NIC';
    err.rejected = report.rejected;
    err.diagnostics = report.diagnostics;
    throw err;
  }

  return { valid, rejected: report.rejected, diagnostics: report.diagnostics };
}

export function createHostDaemon(options = {}) {
  if (IP_UNICAST_IF !== 31) {
    throw new Error(`Invariant violation: IP_UNICAST_IF must be 31, got ${IP_UNICAST_IF}`);
  }

  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const hostId = String(options.hostId || `campus-${os.hostname()}-${crypto.randomBytes(3).toString('hex')}`);
  const hostName = String(options.hostName || os.hostname());
  const allowLoopback = Boolean(options.allowLoopback);
  const allowCgnat = Boolean(options.allowCgnat);
  const allowWan = Boolean(options.allowWan);
  const nicSelector = options.nic || 'auto';
  const requestedHttpsPort = options.httpsPort !== undefined ? Number(options.httpsPort) : 48443;
  const requestedUdpPort = options.udpPort !== undefined ? Number(options.udpPort) : 48444;
  const source = options.source || defaultVideoSource;
  const encoderMode = options.encoderMode || 'auto';
  const audioSource = options.audioSource || defaultAudioSource;
  const defaultPresetId = options.presetId || 'balanced';
  const defaultCodec = options.codec || undefined;
  const defaultWidth = options.width !== undefined ? Number(options.width) : undefined;
  const defaultHeight = options.height !== undefined ? Number(options.height) : undefined;
  const defaultFps = options.fps !== undefined ? Number(options.fps) : undefined;
  const defaultBitrateKbps = options.bitrateKbps !== undefined ? Number(options.bitrateKbps) : undefined;
  const defaultRc = options.rc || undefined;
  const defaultGopSeconds = options.gopSeconds !== undefined ? Number(options.gopSeconds) : undefined;
  const defaultNvencPreset = options.nvencPreset || undefined;
  const defaultFecPercent =
    options.fecPercent !== undefined ? normalizeFecPercent(options.fecPercent, 15) : undefined;
  const certDir = path.resolve(
    options.certDir || path.join(os.tmpdir(), 'campusstream-certs')
  );
  const ipcMode = options.ipcMode === 'tcp' ? 'tcp' : 'stdio';
  const autoStartStream = options.autoStartStream !== false;
  const stopOnLastDisconnect = options.stopOnLastDisconnect !== false;
  const enableMdns = options.enableMdns !== false;
  const rendezvousUrl = options.rendezvousUrl || null;
  const rendezvousTtlSec = Number(options.rendezvousTtlSec || 60);
  const roomCode = options.roomCode || undefined;

  const proxyGuard = createProxyAndRouteGuard({ allowLoopback, allowCgnat, allowWan });
  const authManager = new AuthManager({
    pin: options.pin,
    pinTtlMs: options.pinTtlMs,
    sessionTtlMs: options.sessionTtlMs,
  });
  const telemetry = new TelemetryTracker();

  let started = false;
  let stopped = false;
  const startedAtMs = Date.now();

  let validNics = [];
  let rejectedNics = [];
  let nicDiagnostics = null;
  let proxyState = null;
  let certs = null;
  let httpsServers = [];
  let boundHttpsEndpoints = [];
  let udpServer = null;
  let wssHub = null;
  let agentBridge = null;
  let mdnsService = null;
  let mdnsAnnounceTimer = null;
  let rendezvousTimer = null;
  let rendezvousInfo = null;
  let firewallDiag = null;
  let pairingBundle = null;
  let pairingUri = null;
  let pairingQr = null;

  let displays = [];
  let presets = [];
  let tccPermissions = null;
  let activeDisplayId = options.displayId || null;
  let activePreset = {
    id: defaultPresetId,
    fps: defaultFps || 60,
    width: defaultWidth || 1920,
    height: defaultHeight || 1080,
    codec: defaultCodec || 'h264',
    rc: defaultRc || 'vbr',
    gopSeconds: defaultGopSeconds ?? 3,
    nvencPreset: defaultNvencPreset || 'p2',
    fecPercent: defaultFecPercent ?? 15,
  };
  let streaming = false;
  let streamControlChain = Promise.resolve();
  let streamControlDepth = 0;
  let stopRequestedWhileStarting = false;
  let currentFpsHint = 60;
  const presetFpsMap = new Map([
    ['smooth', 30],
    ['balanced', 60],
    ['ultra', 60],
    ['max', 60],
  ]);

  const ALLOWED_MOUSE_INPUT_KEYS = [
    'mode',
    'xNorm',
    'yNorm',
    'dx',
    'dy',
    'buttons',
    'wheelX',
    'wheelY',
    'seq',
    'ack',
  ];
  const ALLOWED_KEY_INPUT_KEYS = [
    'scancode',
    'vk',
    'extended',
    'down',
    'textUtf8',
    'text',
    'seq',
    'ack',
  ];

  function sanitizeInputPayload(raw, allowedKeys) {
    const clean = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
        clean[key] = raw[key];
      }
    }
    return clean;
  }

  function enqueueStreamControl(taskFn) {
    streamControlDepth += 1;
    const run = streamControlChain.then(taskFn, taskFn);
    streamControlChain = run
      .catch(() => {})
      .finally(() => {
        streamControlDepth = Math.max(0, streamControlDepth - 1);
      });
    return run;
  }

  const buildStaticMounts = () => {
    const mounts = Array.isArray(options.staticMounts) ? [...options.staticMounts] : [];
    const staticRoot = path.resolve(options.defaultStaticRoot || repoRoot);
    const autoDirs = [
      { prefix: '/shared', dir: path.join(staticRoot, 'client-shared') },
      { prefix: '/mobile', dir: path.join(staticRoot, 'client-mobile') },
      { prefix: '/win', dir: path.join(staticRoot, 'client-win') },
    ];
    for (const item of autoDirs) {
      if (fs.existsSync(item.dir) && fs.statSync(item.dir).isDirectory()) {
        if (!mounts.some((m) => m.prefix === item.prefix)) {
          mounts.push(item);
        }
      }
    }
    return mounts;
  };

  async function ensureStreaming(overrideOpts = {}, { fromClientAuth = false } = {}) {
    if (!agentBridge || !agentBridge.isRunning) {
      throw new Error('HostAgentBridge is not running');
    }
    if (stopped) {
      throw new Error('HostDaemon is stopped');
    }
    return enqueueStreamControl(async () => {
      if (!agentBridge || !agentBridge.isRunning) {
        throw new Error('HostAgentBridge is not running');
      }
      if (stopped) {
        throw new Error('HostDaemon is stopped');
      }
      const hasOverrides = Object.keys(overrideOpts).length > 0;
      if (streaming && !hasOverrides) {
        return { alreadyStreaming: true, activeDisplay: activeDisplayId, activePreset };
      }
      if (fromClientAuth && stopOnLastDisconnect && wssHub && wssHub.authenticatedClients.length === 0) {
        return { stoppedOnIdle: true, activeDisplay: activeDisplayId, activePreset };
      }

      stopRequestedWhileStarting = false;
      const audioEnabled = audioSource !== 'off' && audioSource !== 'none';
      const streamOpts = {
        displayId: overrideOpts.displayId ?? activeDisplayId ?? undefined,
        presetId: overrideOpts.presetId ?? activePreset?.id ?? defaultPresetId,
        width: overrideOpts.width ?? defaultWidth,
        height: overrideOpts.height ?? defaultHeight,
        fps: overrideOpts.fps ?? defaultFps,
        bitrateKbps: overrideOpts.bitrateKbps ?? defaultBitrateKbps,
        codec: overrideOpts.codec ?? defaultCodec,
        rc: overrideOpts.rc ?? defaultRc,
        gopSeconds: overrideOpts.gopSeconds ?? defaultGopSeconds,
        nvencPreset: overrideOpts.nvencPreset ?? defaultNvencPreset,
        fecPercent: overrideOpts.fecPercent ?? defaultFecPercent,
        encoderMode,
        source,
        audioEnabled,
        audioSource: audioEnabled ? audioSource : 'synthetic',
      };

      const res = await agentBridge.startStream(streamOpts);
      const noActiveClients = !wssHub || wssHub.authenticatedClients.length === 0;
      const shouldStopIdle =
        stopOnLastDisconnect && (stopRequestedWhileStarting || fromClientAuth) && noActiveClients;
      if (stopped || shouldStopIdle) {
        streaming = false;
        agentBridge?.stopHeartbeat();
        await agentBridge.stopStream().catch(() => {});
        await agentBridge.releaseAllKeys().catch(() => {});
        return { ...(res && typeof res === 'object' ? res : {}), stoppedOnIdle: true };
      }
      streaming = true;
      if (res?.video?.preset) {
        activePreset = res.video.preset;
        currentFpsHint = Number(res.video.preset.fps || 60);
        if (res.video.preset.fecPercent !== undefined && udpServer) {
          udpServer.setDefaultFecPercent(res.video.preset.fecPercent);
        }
      }
      if (res?.video?.displayId) {
        activeDisplayId = res.video.displayId;
      }
      return res;
    });
  }

  async function maybeStopStreamIfIdle() {
    if (!stopOnLastDisconnect) return;
    if (streamControlDepth > 0) {
      stopRequestedWhileStarting = true;
    }
    return enqueueStreamControl(async () => {
      if (!stopOnLastDisconnect) return;
      if (wssHub && wssHub.authenticatedClients.length > 0) return;
      agentBridge?.stopHeartbeat();
      if (streaming && agentBridge?.isRunning) {
        streaming = false;
        await agentBridge.stopStream().catch(() => {});
        await agentBridge.releaseAllKeys().catch(() => {});
      }
    });
  }

  function buildStatusPayload() {
    const wssStats = wssHub ? wssHub.getAggregateStats() : { authenticatedClients: 0, droppedWss: 0 };
    return {
      ok: true,
      hostId,
      hostName,
      protocolVersion: 1,
      authRequired: true,
      uptimeMs: Date.now() - startedAtMs,
      tls: {
        certSha256: certs?.certSha256 || '',
        caTrustUrl: '/ca.crt',
      },
      ports: {
        https: boundHttpsEndpoints[0]?.httpsPort || 0,
        udp: udpServer?.primaryPort || 0,
      },
      endpoints: pairingBundle?.endpoints || [],
      transport: {
        udpEnabled: true,
        wssEnabled: true,
        ipUnicastIf: IP_UNICAST_IF,
        activeClients: wssStats.authenticatedClients,
        streaming,
        activeDisplay: activeDisplayId,
        activePreset,
        fecPercent: activePreset?.fecPercent ?? udpServer?.defaultFecPercent ?? 15,
        displays,
        presets,
        permissions: tccPermissions,
      },
      network: {
        validNics,
        rejectedCount: rejectedNics.length,
        diagnostics: nicDiagnostics,
        proxyWarnings: proxyState?.warnings || [],
        firewall: firewallDiag,
        mdnsDiagnostics: mdnsService ? mdnsService.getDiagnostics() : null,
        udpStats: udpServer ? { ...udpServer.stats } : {},
        rendezvous: {
          enabled: Boolean(rendezvousUrl),
          roomCode: rendezvousInfo?.roomCode || roomCode || null,
        },
      },
    };
  }

  function buildTelemetryPayload() {
    const summary = telemetry.getSummary();
    const wssStats = wssHub ? wssHub.getAggregateStats() : { droppedWss: 0 };
    const udpStats = udpServer ? { ...udpServer.stats } : {};
    summary.video.droppedWss = wssStats.droppedWss;
    summary.video.fecShardsSent = udpStats.fecShardsSent ?? 0;
    summary.video.fecFramesProtected = udpStats.fecFramesProtected ?? 0;
    summary.video.fecRecoveredChunks = udpStats.fecRecoveredChunks ?? 0;
    summary.video.fecRecoveredFrames = udpStats.fecRecoveredFrames ?? 0;
    summary.sessions = (wssHub ? wssHub.authenticatedClients : []).map((c) => ({
      clientId: c.session?.clientId || null,
      remoteIp: c.remoteIp,
      mediaTransport: c.mediaTransport,
      mediaFecPercent: c.mediaFecPercent ?? udpServer?.defaultFecPercent ?? 15,
      stats: c.stats,
    }));
    summary.network = {
      pinnedSockets: udpServer?.getBoundEndpoints() || [],
      udpStats,
    };
    return summary;
  }

  async function handleHttpRequest(req, res) {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'https://localhost');
    } catch {
      sendJson(res, 400, { error: 'ERR_BAD_URL', message: 'Malformed request URL' });
      return;
    }
    const pathname = urlObj.pathname;

    if (typeof options.customHttpHandler === 'function') {
      const handled = await options.customHttpHandler(req, res, { authManager, telemetry });
      if (handled) return;
    }

    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/api/health')) {
      sendJson(res, 200, { ok: true, uptimeMs: Date.now() - startedAtMs });
      return;
    }

    if (req.method === 'GET' && (pathname === '/ca.crt' || pathname === '/api/ca.crt')) {
      const caHandler = createRootCaDownloadHandler(() => certs.caCertPem);
      caHandler(req, res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      sendJson(res, 200, buildStatusPayload());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/pairing') {
      const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
      const caTrust = getCaTrustInstructions({
        downloadUrl: '/ca.crt',
        sha256: certs?.certSha256 || '',
      });
      if (authRes.authorized) {
        sendJson(res, 200, {
          redacted: false,
          bundle: pairingBundle,
          uri: pairingUri,
          qr: pairingQr,
          caTrust,
        });
      } else if (urlObj.searchParams.get('strict') === '1') {
        sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
      } else {
        sendJson(res, 200, {
          redacted: true,
          hostId,
          hostName,
          endpoints: pairingBundle?.endpoints || [],
          certSha256: certs?.certSha256 || '',
          caTrust,
          pinRequired: true,
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const remoteIp = req.socket?.remoteAddress || '';
      const result = authManager.authenticatePin(body?.pin, remoteIp, {
        clientType: body?.clientType || 'http',
        clientName: body?.clientName || '',
      });
      if (!result.ok) {
        sendJson(res, result.statusCode, {
          ok: false,
          error: result.error,
          remainingAttempts: result.remainingAttempts,
          retryAfterMs: result.retryAfterMs,
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        sessionToken: result.sessionToken,
        expiresAtMs: result.expiresAtMs,
        hostId,
        hostName,
        udpPort: udpServer?.primaryPort || 0,
      });
      return;
    }

    if (pathname === '/api/telemetry') {
      if (req.method === 'GET') {
        const authRes = authManager.isRequestAuthorized(req, { allowLoopback: true });
        if (!authRes.authorized) {
          sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
          return;
        }
        sendJson(res, 200, buildTelemetryPayload());
        return;
      }
      if (req.method === 'POST') {
        const authRes = authManager.isRequestAuthorized(req, { allowLoopback: false });
        if (!authRes.authorized || authRes.via !== 'bearer') {
          sendJson(res, 401, { error: 'ERR_UNAUTHORIZED' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const joined = telemetry.ingestClientReport(body);
          if (udpServer && (body?.fecRecoveredChunks !== undefined || body?.fecRecoveredFrames !== undefined)) {
            udpServer.recordClientFecRecovery({
              sessionToken: authRes.session?.token || 'http',
              fecRecoveredChunks: body.fecRecoveredChunks,
              fecRecoveredFrames: body.fecRecoveredFrames,
            });
          }
          sendJson(res, 200, { ok: true, joined });
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        return;
      }
    }

    if (req.method === 'GET') {
      const mounts = buildStaticMounts();
      for (const mount of mounts) {
        if (pathname === mount.prefix || pathname.startsWith(mount.prefix + '/')) {
          serveStaticFile(req, res, mount);
          return;
        }
      }

      if (pathname === '/') {
        const wantWin = urlObj.searchParams.get('client') === 'win';
        const winMount = mounts.find((m) => m.prefix === '/win');
        const mobileMount = mounts.find((m) => m.prefix === '/mobile');
        const chosen = wantWin ? winMount || mobileMount : mobileMount || winMount;
        if (chosen) {
          serveStaticFile(
            { ...req, url: `${chosen.prefix}/${chosen.indexFile || 'index.html'}` },
            res,
            chosen
          );
          return;
        }
        sendJson(res, 200, {
          name: 'CampusStream Host Daemon',
          statusUrl: '/api/status',
          pairingUrl: '/api/pairing',
          caCertUrl: '/ca.crt',
          wsPath: '/ws',
          udpPort: udpServer?.primaryPort || 0,
        });
        return;
      }
    }

    sendJson(res, 404, { error: 'ERR_NOT_FOUND' });
  }

  function resolveUdpPortForClient(client) {
    const localIp = normalizeRemoteIp(client?.req?.socket?.localAddress);
    if (localIp && udpServer) {
      const matched = udpServer.getBoundEndpoints().find((ep) => ep.ip === localIp);
      if (matched) return matched.udpPort;
    }
    return udpServer?.primaryPort || 0;
  }

  function wireWsClient(client) {
    client.on('error', () => {});
    client.on('controlMessage', async (msg) => {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      const type = String(msg.type || '');

      if (type === 'clock_ping') {
        const hostRecvUs = Number(hostNowUs());
        const hostSendUs = Number(hostNowUs());
        client.sendJson({
          type: 'clock_pong',
          seq: msg.seq,
          clientSendUs: msg.clientSendUs,
          hostRecvUs,
          hostSendUs,
        });
        return;
      }

      if (type === 'auth') {
        let session = null;
        if (msg.sessionToken) {
          session = authManager.validateToken(String(msg.sessionToken));
          if (!session) {
            client.sendJson({ type: 'auth_error', code: 'ERR_INVALID_TOKEN', message: 'Invalid or expired token' });
            return;
          }
        } else {
          const authRes = authManager.authenticatePin(msg.pin, client.remoteIp, {
            clientType: msg.clientType || 'ws',
            clientName: msg.clientName || '',
          });
          if (!authRes.ok) {
            client.sendJson({
              type: 'auth_error',
              code: authRes.error,
              remainingAttempts: authRes.remainingAttempts,
              retryAfterMs: authRes.retryAfterMs,
            });
            return;
          }
          session = authRes.session;
        }

        const requestedTransport = msg.mediaTransport === 'udp' ? 'udp' : 'wss';
        client.markAuthenticated(session, requestedTransport);
        const rawAuthFec = msg.mediaFecPercent !== undefined ? msg.mediaFecPercent : msg.fecPercent;
        if (rawAuthFec !== undefined && udpServer) {
          client.mediaFecPercent = udpServer.setPeerFecPercent(session.token, rawAuthFec);
        } else {
          client.mediaFecPercent = activePreset?.fecPercent ?? defaultFecPercent ?? 15;
          if (udpServer && defaultFecPercent !== undefined) {
            udpServer.setPeerFecPercent(session.token, client.mediaFecPercent);
          }
        }
        agentBridge?.startHeartbeat();

        const wasStreaming = streaming;
        if (autoStartStream && !streaming) {
          try {
            await ensureStreaming({}, { fromClientAuth: true });
          } catch (err) {
            client.sendJson({
              type: 'status',
              statusType: 'STREAM_START_ERROR',
              detail: { message: err.message },
            });
          }
          if (client._closed || !client.authenticated) {
            await maybeStopStreamIfIdle().catch(() => {});
            return;
          }
        } else if (wasStreaming && client.mediaTransport === 'wss' && agentBridge?.isRunning) {
          agentBridge.requestIdr().catch(() => {});
        }

        const matchedUdpPort = resolveUdpPortForClient(client);
        client.sendJson({
          type: 'auth_ok',
          sessionToken: session.token,
          expiresAtMs: session.expiresAtMs,
          hostId,
          hostName,
          hostClockUs: Number(hostNowUs()),
          udpPort: matchedUdpPort,
          hostUdpPort: matchedUdpPort,
          mediaTransport: client.mediaTransport,
          mediaFecPercent: client.mediaFecPercent,
          fecPercent: client.mediaFecPercent,
          displays,
          presets,
          activeDisplay: activeDisplayId,
          activePreset,
          endpoints: pairingBundle?.endpoints || [],
        });
        return;
      }

      if (!client.authenticated) {
        client.sendJson({
          type: 'error',
          code: 'ERR_UNAUTHENTICATED',
          message: 'Authenticate before sending control messages',
        });
        return;
      }
      if (!wssHub._isSessionValid(client)) {
        return;
      }

      try {
        if (type === 'udp_register') {
          client.mediaTransport = 'udp';
          client.udpInfo = {
            port: msg.udpPort || null,
            ip: msg.udpIp || client.remoteIp,
          };
          const regFec = msg.mediaFecPercent !== undefined ? msg.mediaFecPercent : msg.fecPercent;
          if (regFec !== undefined && udpServer && client.sessionToken) {
            client.mediaFecPercent = udpServer.setPeerFecPercent(client.sessionToken, regFec);
          }
          client.sendJson({
            type: 'udp_register_ack',
            ok: true,
            hostUdpPort: resolveUdpPortForClient(client),
            mediaFecPercent: client.mediaFecPercent ?? udpServer?.defaultFecPercent ?? 15,
            endpoints: pairingBundle?.endpoints || [],
          });
          return;
        }

        if (type === 'set_preset') {
          const ackPayload = await enqueueStreamControl(async () => {
            if (stopped || client._closed || !client.authenticated) return null;
            if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;

            const t0 = performance.now();
            const res = await agentBridge.setPreset({
              presetId: msg.presetId,
              width: msg.width,
              height: msg.height,
              fps: msg.fps,
              bitrateKbps: msg.bitrateKbps,
              codec: msg.codec,
              rc: msg.rc,
              gopSeconds: msg.gopSeconds,
              nvencPreset: msg.nvencPreset,
              fecPercent: msg.fecPercent,
            });
            if (stopped) return null;
            const swapLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
            if (msg.presetId && Number.isFinite(Number(msg.fps))) {
              presetFpsMap.set(String(msg.presetId), Number(msg.fps));
            } else if (msg.presetId) {
              const matchedPreset = presets.find((p) => p.id === msg.presetId);
              if (matchedPreset?.fps) {
                presetFpsMap.set(String(msg.presetId), Number(matchedPreset.fps));
              }
            }
            if (res?.preset) {
              activePreset = res.preset;
              currentFpsHint = Number(res.preset.fps || 60);
              if (res.preset.id) {
                presetFpsMap.set(String(res.preset.id), currentFpsHint);
              }
            }
            if (msg.fecPercent !== undefined) {
              const appliedFec = normalizeFecPercent(
                res?.preset?.fecPercent ?? msg.fecPercent,
                udpServer?.defaultFecPercent ?? 15
              );
              client.mediaFecPercent = appliedFec;
              if (udpServer) {
                udpServer.setDefaultFecPercent(appliedFec);
                if (client.sessionToken) {
                  udpServer.setPeerFecPercent(client.sessionToken, appliedFec);
                }
              }
            } else if (res?.preset?.fecPercent !== undefined && udpServer) {
              udpServer.setDefaultFecPercent(res.preset.fecPercent);
            }
            if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) {
              return null;
            }
            return {
              type: 'preset_changed',
              id: msg.id,
              ok: true,
              preset: activePreset,
              swapLatencyMs: res?.swapLatencyMs ?? swapLatencyMs,
              result: res,
            };
          });
          if (ackPayload) {
            wssHub.broadcastJson(ackPayload);
          }
          return;
        }

        if (type === 'select_display') {
          const dispPayload = await enqueueStreamControl(async () => {
            if (stopped || client._closed || !client.authenticated) return null;
            if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;

            stopRequestedWhileStarting = false;
            const res = await agentBridge.selectDisplay(msg.displayId);
            const noActiveClients = !wssHub || wssHub.authenticatedClients.length === 0;
            const shouldStopIdle = stopOnLastDisconnect && noActiveClients;
            if (stopped || shouldStopIdle) {
              streaming = false;
              agentBridge?.stopHeartbeat();
              await agentBridge.stopStream().catch(() => {});
              await agentBridge.releaseAllKeys().catch(() => {});
              return null;
            }
            streaming = true;
            activeDisplayId = res?.video?.displayId || msg.displayId;
            if (res?.video?.preset) {
              activePreset = res.video.preset;
              currentFpsHint = Number(res.video.preset.fps || 60);
            }
            return {
              type: 'display_changed',
              id: msg.id,
              ok: true,
              displayId: activeDisplayId,
              preset: activePreset,
              result: res,
            };
          });
          if (dispPayload) {
            wssHub.broadcastJson(dispPayload);
          }
          return;
        }

        if (type === 'request_idr') {
          const idrPayload = await enqueueStreamControl(async () => {
            if (stopped || client._closed || !client.authenticated) return null;
            if (stopOnLastDisconnect && (!wssHub || wssHub.authenticatedClients.length === 0)) return null;
            const res = await agentBridge.requestIdr();
            return { type: 'rpc_result', id: msg.id, cmd: 'request_idr', ok: true, result: res };
          });
          if (idrPayload) {
            client.sendJson(idrPayload);
          }
          return;
        }

        if (type === 'input_mouse') {
          const cleanMouse = sanitizeInputPayload(msg, ALLOWED_MOUSE_INPUT_KEYS);
          const res = await agentBridge.injectMouse(cleanMouse);
          if (msg.ack) {
            client.sendJson({
              type: 'input_ack',
              seq: msg.seq,
              clientTsUs: msg.clientTsUs,
              hostExecUs: Number(hostNowUs()),
              ok: Boolean(res?.ok !== false),
              result: res,
            });
          }
          return;
        }

        if (type === 'input_key') {
          const cleanKey = sanitizeInputPayload(msg, ALLOWED_KEY_INPUT_KEYS);
          const res = await agentBridge.injectKey(cleanKey);
          if (msg.ack) {
            client.sendJson({
              type: 'input_ack',
              seq: msg.seq,
              clientTsUs: msg.clientTsUs,
              hostExecUs: Number(hostNowUs()),
              ok: Boolean(res?.ok !== false),
              result: res,
            });
          }
          return;
        }

        if (type === 'clipboard_get') {
          const res = await agentBridge.getClipboard();
          client.sendJson({ type: 'clipboard_data', id: msg.id, ...res });
          return;
        }

        if (type === 'clipboard_set') {
          const res = await agentBridge.setClipboard(msg.text ?? '');
          client.sendJson({ type: 'clipboard_ack', id: msg.id, ...res });
          return;
        }

        if (type === 'telemetry_report') {
          telemetry.ingestClientReport(msg);
          if (udpServer && (msg.fecRecoveredChunks !== undefined || msg.fecRecoveredFrames !== undefined)) {
            udpServer.recordClientFecRecovery({
              sessionToken: client.sessionToken,
              fecRecoveredChunks: msg.fecRecoveredChunks,
              fecRecoveredFrames: msg.fecRecoveredFrames,
            });
          }
          return;
        }

        client.sendJson({
          type: 'error',
          id: msg.id,
          code: 'ERR_UNKNOWN_MESSAGE',
          message: `Unknown WS message type '${type}'`,
        });
      } catch (err) {
        client.sendJson({
          type: 'error',
          id: msg.id,
          code: err.code || 'ERR_RPC_FAILED',
          message: err.message,
        });
      }
    });

    client.once('close', () => {
      if (client.sessionToken) {
        udpServer?.removePeerByToken(client.sessionToken);
      }
      if (agentBridge?.isRunning) {
        agentBridge.releaseAllKeys().catch(() => {});
      }
      maybeStopStreamIfIdle().catch(() => {});
    });
  }

  async function start() {
    if (started) return getConnectionInfo();
    started = true;

    proxyState = proxyGuard.inspectLocalProxyState();
    const nicResult = selectDaemonNics({
      nicSelector,
      allowLoopback,
      allowCgnat,
      allowWan,
      sortMode: options.sortMode || 'balanced',
    });
    validNics = nicResult.valid;
    rejectedNics = nicResult.rejected;
    nicDiagnostics = nicResult.diagnostics;

    const bindIps = validNics.map((n) => n.ipv4);
    certs = ensureLanCerts(bindIps, certDir, {
      includeLoopback: allowLoopback,
      dnsNames: ['localhost', os.hostname()],
    });

    udpServer = new UdpMediaServer({
      nics: validNics,
      port: requestedUdpPort,
      authManager,
      proxyGuard,
      allowLoopback,
      defaultFecPercent: defaultFecPercent ?? 15,
    });
    await udpServer.start();

    let lastAutoIdrAtMs = 0;
    wssHub = new WssMediaHub({
      authManager,
      onNeedsIdr: () => {
        const now = Date.now();
        if (now - lastAutoIdrAtMs < 1500) return;
        if (streaming && agentBridge?.isRunning) {
          lastAutoIdrAtMs = now;
          agentBridge.requestIdr().catch(() => {});
        }
      },
    });
    wssHub.on('clientConnected', wireWsClient);

    udpServer.on('peerRegistered', (info) => {
      for (const client of wssHub.authenticatedClients) {
        if (client.sessionToken === info.sessionToken) {
          client.mediaTransport = 'udp';
          client.sendJson({
            type: 'udp_registered',
            remoteIp: info.remoteIp,
            remotePort: info.remotePort,
            hostNicIp: info.hostNicIp,
            hostIfIndex: info.hostIfIndex,
          });
        }
      }
      if (streaming && agentBridge?.isRunning) {
        agentBridge.requestIdr().catch(() => {});
      }
    });

    udpServer.on('udpInput', ({ input }) => {
      if (!agentBridge?.isRunning || !input || typeof input !== 'object' || Array.isArray(input)) return;
      if (input.type === 'input_mouse') {
        agentBridge.injectMouse(sanitizeInputPayload(input, ALLOWED_MOUSE_INPUT_KEYS)).catch(() => {});
      } else if (input.type === 'input_key') {
        agentBridge.injectKey(sanitizeInputPayload(input, ALLOWED_KEY_INPUT_KEYS)).catch(() => {});
      }
    });

    // Bind per-NIC HTTPS servers (NEVER 0.0.0.0)
    let resolvedHttpsPort = requestedHttpsPort;
    httpsServers = [];
    boundHttpsEndpoints = [];

    for (let i = 0; i < validNics.length; i += 1) {
      const nic = validNics[i];
      const server = https.createServer({
        key: certs.keyPem,
        cert: certs.certPem,
      });
      server.on('request', (req, res) => {
        handleHttpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'ERR_INTERNAL', message: err.message });
          }
        });
      });
      wssHub.attachHttpServer(server);

      const listenPort = async (portToBind) =>
        new Promise((resolve, reject) => {
          const onErr = (err) => {
            server.off('listening', onListen);
            reject(err);
          };
          const onListen = () => {
            server.off('error', onErr);
            resolve(server.address().port);
          };
          server.once('error', onErr);
          server.once('listening', onListen);
          server.listen(portToBind, nic.ipv4);
        });

      let actualPort;
      try {
        actualPort = await listenPort(resolvedHttpsPort);
      } catch (err) {
        if (i > 0 && requestedHttpsPort === 0 && err.code === 'EADDRINUSE') {
          actualPort = await listenPort(0);
        } else {
          await stop();
          throw err;
        }
      }

      if (i === 0 && resolvedHttpsPort === 0) {
        resolvedHttpsPort = actualPort;
      }

      const udpEp = udpServer.getBoundEndpoints().find((u) => u.ip === nic.ipv4);
      httpsServers.push(server);
      boundHttpsEndpoints.push({
        ip: nic.ipv4,
        httpsPort: actualPort,
        udpPort: udpEp?.udpPort ?? udpServer.primaryPort,
        ifIndex: nic.ifIndex,
        linkSpeedMbps: nic.linkSpeedMbps,
        kind: nic.kind,
      });
    }

    const sanitizedEnv = proxyGuard.buildSanitizedProxyEnv(process.env, bindIps);
    agentBridge = new HostAgentBridge({
      repoRoot,
      ipcMode,
      env: sanitizedEnv,
    });

    agentBridge.on('error', (err) => {
      if (
        err &&
        (err.code === 'EPIPE' ||
          err.code === 'ERR_STREAM_DESTROYED' ||
          err.code === 'ERR_STREAM_WRITE_AFTER_END')
      ) {
        streaming = false;
      }
      if (typeof options.onAgentError === 'function') {
        options.onAgentError(err);
      }
      wssHub?.broadcastJson({
        type: 'status',
        statusType: 'HOST_AGENT_ERROR',
        detail: {
          code: err?.code || 'ERR_AGENT_IPC',
          message: err?.message || String(err),
        },
      });
    });

    agentBridge.on('exit', ({ code, signal }) => {
      streaming = false;
      if (!stopped) {
        wssHub?.broadcastJson({
          type: 'status',
          statusType: 'HOST_AGENT_EXITED',
          detail: { code, signal },
        });
      }
    });

    agentBridge.on('status', (ev) => {
      if (ev?.statusType === 'TCC_PERMISSIONS') {
        tccPermissions = ev.detail || null;
      }
      if (typeof options.onAgentStatus === 'function') {
        options.onAgentStatus(ev);
      }
      wssHub?.broadcastJson({ type: 'status', ...ev });
    });

    agentBridge.on('videoFrame', (meta, payload) => {
      const tSendUs = hostNowUs();
      const fpsVal = Number(
        meta.fps ??
          (meta.presetId && presetFpsMap.get(String(meta.presetId))) ??
          activePreset?.fps ??
          currentFpsHint ??
          60
      );
      const crBuf = encodeCrVideoPacket({
        seq: meta.seq,
        width: meta.width,
        height: meta.height,
        fps: fpsVal,
        presetId: meta.presetId,
        isKeyframe: meta.isKeyframe,
        codec: meta.codec,
        tCapUs: meta.tCapUs,
        tEncUs: meta.tEncEndUs ?? meta.tCapUs,
        tSendUs,
        payload,
      });

      telemetry.recordHostFrame(
        { ...meta, fps: fpsVal },
        tSendUs,
        crBuf.length
      );

      if (udpServer) {
        udpServer.broadcastCrPacket(crBuf, {
          isKeyframe: Boolean(meta.isKeyframe),
          isAudio: false,
        });
      }
      if (wssHub) {
        wssHub.broadcastVideo(crBuf, {
          isKeyframe: Boolean(meta.isKeyframe),
          excludeUdpClients: true,
        });
      }
    });

    agentBridge.on('audioFrame', (meta, payload) => {
      const tSendUs = hostNowUs();
      const crBuf = encodeCrAudioPacket({
        seq: meta.seq,
        sampleRate: meta.sampleRate,
        channels: meta.channels,
        frameMs: meta.frameMs || 10,
        codec: meta.codec,
        tCapUs: meta.tCapUs,
        tEncUs: tSendUs,
        tSendUs,
        payload,
      });

      telemetry.recordAudioFrame(meta);

      if (udpServer) {
        udpServer.broadcastCrPacket(crBuf, { isKeyframe: false, isAudio: true });
      }
      if (wssHub) {
        wssHub.broadcastAudio(crBuf, { excludeUdpClients: true });
      }
    });

    await agentBridge.start();
    if (process.platform === 'darwin') {
      tccPermissions = await agentBridge
        .getPermissions({ request: Boolean(options.requestPermissions) })
        .catch(() => null);
      if (tccPermissions && typeof options.onAgentStatus === 'function') {
        options.onAgentStatus({ statusType: 'TCC_PERMISSIONS', detail: tccPermissions });
      }
    }
    const dispRes = await agentBridge.listDisplays(false);
    displays = dispRes?.displays || [];
    presets = dispRes?.presets || [];
    if (!activeDisplayId && displays.length > 0) {
      const primary = displays.find((d) => d.isPrimary) || displays[0];
      activeDisplayId = primary.displayId ?? primary.id ?? null;
    }
    const foundPreset = presets.find((p) => p.id === defaultPresetId);
    if (foundPreset) {
      activePreset = {
        ...foundPreset,
        ...(defaultWidth !== undefined ? { width: defaultWidth } : {}),
        ...(defaultHeight !== undefined ? { height: defaultHeight } : {}),
        ...(defaultFps !== undefined ? { fps: defaultFps } : {}),
        ...(defaultBitrateKbps !== undefined ? { bitrateKbps: defaultBitrateKbps } : {}),
        codec: defaultCodec || foundPreset.codec,
        rc: defaultRc || foundPreset.rc || 'vbr',
        gopSeconds: defaultGopSeconds ?? foundPreset.gopSeconds ?? 3,
        nvencPreset: defaultNvencPreset || foundPreset.nvencPreset || 'p2',
        fecPercent: defaultFecPercent ?? foundPreset.fecPercent ?? 15,
      };
      currentFpsHint = Number(activePreset.fps || 60);
      if (udpServer && activePreset.fecPercent !== undefined) {
        udpServer.setDefaultFecPercent(activePreset.fecPercent);
      }
    }

    const primaryHttpsPort = boundHttpsEndpoints[0].httpsPort;
    const primaryUdpPort = udpServer.primaryPort;

    pairingBundle = createPairingBundle({
      hostId,
      hostName,
      nics: boundHttpsEndpoints,
      httpsPort: primaryHttpsPort,
      udpPort: primaryUdpPort,
      pin: authManager.getPin(),
      certSha256: certs.certSha256,
      allowLoopback,
      allowCgnat,
      allowWan,
    });
    pairingUri = serializeBundleUri(pairingBundle);
    pairingQr = await generateBundleQr(pairingUri, { format: 'all', payloadType: 'uri' }).catch(
      () => ({ payload: pairingUri })
    );

    firewallDiag = diagnosePublicFirewall({
      ports: [primaryHttpsPort, primaryUdpPort],
    });

    const physicalNonLoopback = validNics.filter((n) => !n.isLoopback);
    if (enableMdns && physicalNonLoopback.length > 0) {
      try {
        mdnsService = createMdnsService({
          nics: physicalNonLoopback,
          allowLoopback: false,
          allowCgnat,
          allowWan,
          port: options.mdnsPort ?? 5353,
        });
        await mdnsService.start();
        const announcePayload = {
          hostId,
          hostName,
          httpsPort: primaryHttpsPort,
          udpPort: primaryUdpPort,
          certSha256: certs.certSha256,
        };
        mdnsService.announce(announcePayload);
        mdnsService.on('query', () => mdnsService.announce(announcePayload));
        mdnsAnnounceTimer = setInterval(() => {
          mdnsService?.announce(announcePayload);
        }, 15_000);
        if (typeof mdnsAnnounceTimer.unref === 'function') mdnsAnnounceTimer.unref();
      } catch {
        mdnsService = null;
      }
    }

    if (rendezvousUrl) {
      const doRegister = async () => {
        try {
          rendezvousInfo = await registerHost(
            rendezvousUrl,
            {
              hostId,
              hostName,
              endpoints: pairingBundle.endpoints,
              certSha256: certs.certSha256,
              ttlSec: rendezvousTtlSec,
              roomCode,
            },
            { allowLoopback, caPem: options.rendezvousCaPem }
          );
        } catch {
          // non-fatal
        }
      };
      await doRegister();
      const renewMs = Math.max(10_000, rendezvousTtlSec * 500);
      rendezvousTimer = setInterval(doRegister, renewMs);
      if (typeof rendezvousTimer.unref === 'function') rendezvousTimer.unref();
    }

    return getConnectionInfo();
  }

  function getConnectionInfo() {
    return {
      ready: started && !stopped,
      pid: process.pid,
      agentPid: agentBridge?.pid || null,
      hostId,
      hostName,
      httpsPort: boundHttpsEndpoints[0]?.httpsPort || 0,
      udpPort: udpServer?.primaryPort || 0,
      endpoints: pairingBundle?.endpoints || boundHttpsEndpoints,
      certSha256: certs?.certSha256 || '',
      caCertPem: certs?.caCertPem || '',
      pin: authManager.getPin(),
      uri: pairingUri,
      validNics,
      rejectedNics,
      permissions: tccPermissions,
    };
  }

  async function getPermissions(opts = {}) {
    if (!agentBridge || !agentBridge.isRunning) {
      return tccPermissions;
    }
    const perms = await agentBridge.getPermissions(opts);
    tccPermissions = perms || null;
    if (perms && typeof options.onAgentStatus === 'function') {
      options.onAgentStatus({ statusType: 'TCC_PERMISSIONS', detail: perms });
    }
    return perms;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;

    if (mdnsAnnounceTimer) {
      clearInterval(mdnsAnnounceTimer);
      mdnsAnnounceTimer = null;
    }
    if (rendezvousTimer) {
      clearInterval(rendezvousTimer);
      rendezvousTimer = null;
    }

    if (mdnsService) {
      await mdnsService.stop().catch(() => {});
      mdnsService = null;
    }

    if (rendezvousUrl) {
      await Promise.race([
        unregisterHost(rendezvousUrl, hostId, { allowLoopback, caPem: options.rendezvousCaPem }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }

    if (wssHub) {
      await wssHub.close().catch(() => {});
    }

    if (udpServer) {
      await udpServer.close().catch(() => {});
    }

    if (httpsServers.length > 0) {
      await Promise.all(
        httpsServers.map(
          (srv) =>
            new Promise((resolve) => {
              try {
                srv.close(() => resolve());
                if (typeof srv.closeAllConnections === 'function') {
                  srv.closeAllConnections();
                }
              } catch {
                resolve();
              }
            })
        )
      );
      httpsServers = [];
    }

    if (agentBridge) {
      await agentBridge.close().catch(() => {});
    }
  }

  return {
    start,
    stop,
    ensureStreaming,
    getPermissions,
    getConnectionInfo,
    getStatus: buildStatusPayload,
    getTelemetry: buildTelemetryPayload,
    getAuthManager: () => authManager,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (flag) => {
      if (i + 1 >= argv.length) {
        const err = new Error(`Missing value for CLI option: ${flag}`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      i += 1;
      return argv[i];
    };
    const nextInt = (flag, min = 0, max = Number.MAX_SAFE_INTEGER) => {
      const raw = next(flag);
      const trimmed = String(raw).trim();
      const val = /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
      if (!Number.isFinite(val) || !Number.isInteger(val) || val < min || val > max) {
        const err = new Error(`Invalid integer value for ${flag}: ${raw} (expected ${min}..${max})`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      return val;
    };
    const nextEnum = (flag, allowed) => {
      const val = String(next(flag)).trim();
      if (!allowed.includes(val)) {
        const err = new Error(`Invalid ${flag} value '${val}' (expected ${allowed.join('|')})`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      return val;
    };
    if (arg === '--nic') opts.nic = next(arg);
    else if (arg === '--allow-loopback') opts.allowLoopback = true;
    else if (arg === '--allow-cgnat') opts.allowCgnat = true;
    else if (arg === '--allow-wan') opts.allowWan = true;
    else if (arg === '--https-port') opts.httpsPort = nextInt(arg, 0, 65535);
    else if (arg === '--udp-port') opts.udpPort = nextInt(arg, 0, 65535);
    else if (arg === '--pin') {
      const pinVal = String(next(arg)).trim();
      if (pinVal.length < 4) {
        const err = new Error('PIN must be at least 4 characters');
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      opts.pin = pinVal;
    } else if (arg === '--pin-ttl-ms') opts.pinTtlMs = nextInt(arg, 0);
    else if (arg === '--session-ttl-ms') opts.sessionTtlMs = nextInt(arg, 1000);
    else if (arg === '--source') opts.source = nextEnum(arg, [defaultVideoSource, 'testpattern']);
    else if (arg === '--encoder-mode') opts.encoderMode = nextEnum(arg, ['auto', hardwareEncoder, 'cpu']);
    else if (arg === '--audio-source') opts.audioSource = nextEnum(arg, [defaultAudioSource, 'synthetic', 'off', 'none']);
    else if (arg === '--codec') opts.codec = nextEnum(arg, ['h264', 'hevc', 'h264_nvenc', 'hevc_nvenc', 'libx264']);
    else if (arg === '--preset') opts.presetId = nextEnum(arg, ['smooth', 'balanced', 'ultra', 'max', 'custom']);
    else if (arg === '--width') opts.width = nextInt(arg, 128, 7680);
    else if (arg === '--height') opts.height = nextInt(arg, 128, 4320);
    else if (arg === '--fps') opts.fps = nextInt(arg, 10, 240);
    else if (arg === '--bitrate-kbps') opts.bitrateKbps = nextInt(arg, 500, 250000);
    else if (arg === '--rc') opts.rc = nextEnum(arg, ['vbr', 'cbr']);
    else if (arg === '--gop-seconds') opts.gopSeconds = nextInt(arg, 1, 5);
    else if (arg === '--nvenc-preset') opts.nvencPreset = nextEnum(arg, ['p1', 'p2', 'p3', 'p4']);
    else if (arg === '--fec-percent') opts.fecPercent = nextInt(arg, 0, 30);
    else if (arg === '--cert-dir') opts.certDir = next(arg);
    else if (arg === '--rendezvous-url') opts.rendezvousUrl = next(arg);
    else if (arg === '--room-code') {
      const rc = String(next(arg)).trim();
      if (rc.length < 4) {
        const err = new Error('Invalid --room-code: must be at least 4 characters');
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      opts.roomCode = rc;
    } else if (arg === '--ipc-mode') opts.ipcMode = nextEnum(arg, ['stdio', 'tcp']);
    else if (arg === '--no-mdns') opts.enableMdns = false;
    else if (arg === '--json-ready') opts.jsonReady = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else {
      const err = new Error(`Unknown CLI option: ${arg}`);
      err.code = 'ERR_UNKNOWN_ARG';
      throw err;
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let cliOpts;
  try {
    cliOpts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
  if (cliOpts.help) {
    console.log(
      'Usage: node transport/host_daemon.js [--nic <ifIndex|ip|auto>] [--allow-loopback] ' +
        `[--https-port 48443] [--udp-port 48444] [--pin <pin>] [--pin-ttl-ms <ms>] [--source ${defaultVideoSource}|testpattern] ` +
        `[--encoder-mode auto|${hardwareEncoder}|cpu] [--audio-source ${defaultAudioSource}|synthetic|off] ` +
        '[--cert-dir <dir>] [--rendezvous-url <url>] [--no-mdns] [--ipc-mode stdio|tcp] [--json-ready]'
    );
    process.exit(0);
  }

  let daemon;
  try {
    daemon = createHostDaemon(cliOpts);
  } catch (err) {
    console.error(`[CampusStream] Invalid configuration: ${err.message}`);
    process.exit(1);
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (process.stdin && typeof process.stdin.on === 'function') {
    let stdinBuf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      stdinBuf += chunk;
      const lines = stdinBuf.split(/\r?\n/);
      stdinBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'shutdown' || trimmed === '{"cmd":"shutdown"}') {
          shutdown();
        }
      }
    });
    process.stdin.on('error', () => {});
    if (typeof process.stdin.unref === 'function') {
      process.stdin.unref();
    }
  }

  daemon
    .start()
    .then((info) => {
      if (cliOpts.jsonReady) {
        console.log(
          JSON.stringify({
            ready: true,
            httpsPort: info.httpsPort,
            udpPort: info.udpPort,
            endpoints: info.endpoints,
            certSha256: info.certSha256,
            pin: info.pin,
            pid: info.pid,
            agentPid: info.agentPid,
          })
        );
      } else {
        console.log(`[CampusStream] Host Daemon ready on HTTPS:${info.httpsPort} UDP:${info.udpPort}`);
        console.log(`[CampusStream] PIN: ${info.pin}`);
        console.log(`[CampusStream] URI: ${info.uri}`);
      }
    })
    .catch(async (err) => {
      console.error(`[CampusStream] Failed to start host daemon: ${err.message}`);
      await daemon.stop();
      process.exit(1);
    });
}
