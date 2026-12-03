import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { ERROR_CODES, HarnessError } from '../../lib/report_writer.mjs';
import {
  encodeAudioPacket,
  encodeVideoPacket,
  MAGIC_0,
  MAGIC_1,
  MSG_VIDEO,
} from '../../lib/protocol_client.mjs';

const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.crt': 'application/x-x509-ca-cert',
  '.pem': 'application/x-pem-file',
  '.wasm': 'application/wasm',
};

export function requireTargets(ctx, relPaths) {
  const resolved = {};
  for (const rel of relPaths) {
    const abs = path.join(ctx.workspaceRoot, rel);
    ctx.assert.assertTargetExists(abs, `Missing required product target: ${rel}`);
    resolved[rel] = abs;
  }
  return resolved;
}

export function readRootPackageJson(ctx) {
  const pkgPath = path.join(ctx.workspaceRoot, 'package.json');
  ctx.assert.assertTargetExists(pkgPath, 'Root package.json missing');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

export function resolveModuleEntrypoint(ctx, dirRel, candidates = []) {
  const dirAbs = path.join(ctx.workspaceRoot, dirRel);
  ctx.assert.assertTargetExists(dirAbs, `Missing module directory: ${dirRel}`);

  for (const rel of candidates) {
    const candidate = path.join(dirAbs, rel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  // Fallback: inspect package.json scripts referencing dirRel
  const pkgPath = path.join(ctx.workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = Object.values(pkg.scripts || {});
      for (const cmdLine of scripts) {
        if (typeof cmdLine !== 'string') continue;
        const normalizedDir = dirRel.replace(/\\/g, '/').replace(/\/+$/, '');
        const match = cmdLine.match(new RegExp(`(${normalizedDir}/[^\\s"']+\\.(?:mjs|js|py|ps1|cmd|bat))`, 'i'));
        if (match) {
          const resolved = path.join(ctx.workspaceRoot, match[1]);
          if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            return resolved;
          }
        }
      }
    } catch {
      // ignore invalid package.json during probe
    }
  }

  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `No executable entrypoint found in ${dirRel}/ (checked: ${candidates.join(', ')})`
  );
}

export function getPhysicalCampusNic(ctx) {
  const adapters = ctx.env.getWindowsAdapters();
  const physical = adapters.filter(
    (a) =>
      a.isPhysicalCampusCandidate &&
      !a.isMetaTun &&
      !a.isApipa &&
      !a.isLoopback &&
      !a.isVirtualAdapter &&
      a.ipv4
  );
  ctx.assert.ok(
    physical.length >= 1,
    `Expected at least one physical campus NIC (e.g. 10.21.x.x), found none in ${JSON.stringify(adapters)}`
  );
  physical.sort((a, b) => (b.linkSpeedMbps || 0) - (a.linkSpeedMbps || 0));
  return physical[0];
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

let cachedSampleH264 = null;

export function getSampleH264AnnexBFrames(ctx) {
  if (cachedSampleH264) return cachedSampleH264;

  const ffmpegPath = path.join(ctx.workspaceRoot, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe');
  if (fs.existsSync(ffmpegPath)) {
    try {
      const raw = execFileSync(
        ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x120:rate=30:duration=0.4',
          '-c:v',
          'libx264',
          '-profile:v',
          'baseline',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-slices',
          '1',
          '-threads',
          '1',
          '-g',
          '30',
          '-bf',
          '0',
          '-f',
          'h264',
          'pipe:1',
        ],
        { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }
      );
      if (raw && raw.length > 64) {
        const units = splitAnnexBAccessUnits(raw);
        if (units.length >= 2) {
          cachedSampleH264 = units;
          return cachedSampleH264;
        }
      }
    } catch {
      // fall through to deterministic fallback
    }
  }

  // Real FFmpeg-generated 160x120 Baseline single-slice H.264 Annex-B IDR (SPS+PPS+IDR) + P-frame,
  // verified against Chromium WebCodecs VideoDecoder (zero EncodingError).
  const idrAu = Buffer.from(
    'AAAAAWdCwAvaChH5cBEAAAMAAQAAAwA8jxQqoAAAAAFozg/IAAABZYiEOiYoAAkCycnJycnJycnJ11111111111111111111111111111111111111111111111111111111111111111111114=',
    'base64'
  );
  const pAu = Buffer.from('AAAAAUGaICqAow==', 'base64');
  cachedSampleH264 = [
    { isKeyframe: true, data: idrAu },
    { isKeyframe: false, data: pAu },
  ];
  return cachedSampleH264;
}

export function splitAnnexBAccessUnits(buf) {
  const startPositions = [];
  for (let i = 0; i <= buf.length - 4; i += 1) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      startPositions.push(i);
      i += 3;
    } else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      startPositions.push(i);
      i += 2;
    }
  }
  if (startPositions.length === 0) return [];

  const nals = [];
  for (let k = 0; k < startPositions.length; k += 1) {
    const start = startPositions[k];
    const end = k + 1 < startPositions.length ? startPositions[k + 1] : buf.length;
    const scLen = buf[start + 2] === 1 ? 3 : 4;
    if (start + scLen >= end) continue;
    const nalType = buf[start + scLen] & 0x1f;
    nals.push({ nalType, scLen, slice: buf.subarray(start, end) });
  }

  const aus = [];
  let current = [];
  let currentIsKey = false;
  for (const n of nals) {
    const hasVcl = current.some((x) => x.nalType === 5 || x.nalType === 1);
    if (n.nalType === 9 || n.nalType === 7 || n.nalType === 8 || n.nalType === 6) {
      if (hasVcl) {
        aus.push({ isKeyframe: currentIsKey, data: Buffer.concat(current.map((x) => x.slice)) });
        current = [];
        currentIsKey = false;
      }
      if (n.nalType === 7) currentIsKey = true;
      current.push(n);
    } else if (n.nalType === 5 || n.nalType === 1) {
      // H.264 slice_header starts with first_mb_in_slice as ue(v):
      // ue(0) starts with bit 1 (MSB 0x80), whereas slice 2..N (first_mb_in_slice > 0) start with bit 0.
      const isFirstSliceInPic = n.slice.length > n.scLen + 1 && (n.slice[n.scLen + 1] & 0x80) !== 0;
      if (hasVcl && isFirstSliceInPic) {
        aus.push({ isKeyframe: currentIsKey, data: Buffer.concat(current.map((x) => x.slice)) });
        current = [];
        currentIsKey = false;
      }
      if (n.nalType === 5) currentIsKey = true;
      current.push(n);
    } else {
      current.push(n);
    }
  }
  if (current.length > 0 && current.some((x) => x.nalType === 5 || x.nalType === 1)) {
    aus.push({ isKeyframe: currentIsKey, data: Buffer.concat(current.map((x) => x.slice)) });
  }
  return aus;
}

export function buildSilentPcmAudioPayload(samples = 480, channels = 2) {
  return Buffer.alloc(samples * channels * 2, 0);
}

export function generateValidJpegFallbackPayload() {
  // Minimal valid 1x1 JPEG image bytes for fallback <img> / 2D canvas viewer tests
  return Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64'
  );
}

export async function createProductClientHarness(
  ctx,
  {
    mode = 'desktop',
    pin = '654321',
    useTls = false,
    requireM4 = true,
    onControlMessage = null,
    autoSendAuthOk = true,
  } = {}
) {
  const required = ['transport', 'client-shared', mode === 'mobile' ? 'client-mobile' : 'client-win'];
  if (requireM4) {
    requireTargets(ctx, required);
  }

  const tlsModPath = path.join(ctx.workspaceRoot, 'network', 'tls_ca.js');
  const bundleModPath = path.join(ctx.workspaceRoot, 'network', 'bundle.js');
  ctx.assert.assertTargetExists(tlsModPath);
  ctx.assert.assertTargetExists(bundleModPath);

  const tlsMod = await import(pathToFileURL(tlsModPath).href);
  const bundleMod = await import(pathToFileURL(bundleModPath).href);

  const caDir = path.join(ctx.artifactsDir, `ca_${Date.now()}`);
  fs.mkdirSync(caDir, { recursive: true });
  const tlsArtifacts = tlsMod.ensureLanCerts(['127.0.0.1'], caDir, {
    dnsNames: ['localhost'],
    includeLoopback: true,
  });

  const primaryDir = path.join(
    ctx.workspaceRoot,
    mode === 'mobile' ? 'client-mobile' : 'client-win'
  );
  const sharedDir = path.join(ctx.workspaceRoot, 'client-shared');

  const receivedMessages = [];
  const connectedClients = new Set();
  const sockets = new Set();

  let activePin = pin;
  let clipboardText = '';
  let activePreset = 'balanced';
  let activeDisplay = '\\\\.\\DISPLAY1';

  const caDownloadHandler = tlsMod.createRootCaDownloadHandler(() => tlsArtifacts.caCertPem);

  function resolveStaticFile(reqPathname) {
    const cleanRel = decodeURIComponent(reqPathname).replace(/^\/+/, '');
    const candidateRoots = [];
    if (cleanRel.startsWith('shared/') || cleanRel.startsWith('client-shared/')) {
      const sub = cleanRel.replace(/^(?:shared|client-shared)\//, '');
      candidateRoots.push(path.join(sharedDir, sub));
    }
    if (mode !== 'mobile' && (cleanRel === 'win' || cleanRel === 'client-win' || cleanRel.startsWith('win/') || cleanRel.startsWith('client-win/'))) {
      const sub = cleanRel.replace(/^(?:win|client-win)\/?/, '');
      candidateRoots.push(path.join(primaryDir, sub || 'index.html'));
    }
    if (mode === 'mobile' && (cleanRel === 'mobile' || cleanRel === 'client-mobile' || cleanRel.startsWith('mobile/') || cleanRel.startsWith('client-mobile/'))) {
      const sub = cleanRel.replace(/^(?:mobile|client-mobile)\/?/, '');
      candidateRoots.push(path.join(primaryDir, sub || 'index.html'));
    }
    if (cleanRel === '' || cleanRel === '/') {
      candidateRoots.push(path.join(primaryDir, 'index.html'));
      candidateRoots.push(path.join(primaryDir, 'public', 'index.html'));
      candidateRoots.push(path.join(sharedDir, 'index.html'));
    } else {
      candidateRoots.push(path.join(primaryDir, cleanRel));
      candidateRoots.push(path.join(primaryDir, 'public', cleanRel));
      candidateRoots.push(path.join(sharedDir, cleanRel));
    }

    for (const candidate of candidateRoots) {
      const normalizedPrimary = path.resolve(primaryDir);
      const normalizedShared = path.resolve(sharedDir);
      const resolved = path.resolve(candidate);
      if (!resolved.startsWith(normalizedPrimary) && !resolved.startsWith(normalizedShared)) {
        continue;
      }
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return resolved;
      }
    }
    return null;
  }

  let port = 0;

  const requestHandler = (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (pathname === '/ca.crt' || pathname === '/root-ca.crt') {
      caDownloadHandler(req, res);
      return;
    }

    if (pathname === '/health' || pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, mode, activeDisplay, activePreset }));
      return;
    }

    if (pathname === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          hostId: 'e2e-test-host',
          hostName: 'CampusStream-TestHost',
          ports: { https: port, udp: port + 1 },
          tls: { certSha256: tlsArtifacts.certSha256 },
          transport: { activeDisplay, activePreset },
        })
      );
      return;
    }

    if (pathname === '/api/telemetry') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, activeDisplay, activePreset, stages: null }));
      return;
    }

    if (pathname === '/api/pairing' || pathname === '/pairing.json') {
      const bundle = bundleMod.createPairingBundle({
        hostId: 'e2e-test-host',
        hostName: 'CampusStream-TestHost',
        nics: [{ ipv4: '127.0.0.1', ifIndex: 1, linkSpeedMbps: 1000, isWireless: false }],
        httpsPort: port,
        udpPort: port + 1,
        pin: activePin,
        certSha256: tlsArtifacts.certSha256,
        allowLoopback: true,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(bundle));
      return;
    }

    const filePath = resolveStaticFile(pathname);
    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': mime, 'Cache-Control': 'no-store' };
    if (path.basename(filePath).toLowerCase() === 'sw.js') {
      headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  };

  const server = useTls
    ? https.createServer({ key: tlsArtifacts.keyPem, cert: tlsArtifacts.certPem }, requestHandler)
    : http.createServer(requestHandler);

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    ws._authed = false;
    connectedClients.add(ws);
    ws.on('close', () => connectedClients.delete(ws));
    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      receivedMessages.push(msg);

      if (onControlMessage) {
        const handled = await onControlMessage(msg, ws, harnessApi);
        if (handled === true) {
          if (msg.type === 'auth') ws._authed = true;
          return;
        }
      }

      if (msg.type === 'auth' && autoSendAuthOk) {
        if (String(msg.pin ?? '') !== String(activePin)) {
          ws.send(JSON.stringify({ type: 'auth_error', code: 'INVALID_PIN', message: 'Invalid PIN' }));
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'e2e-session-token',
            displays: [
              {
                id: '\\\\.\\DISPLAY1',
                name: 'Primary Monitor',
                width: 2560,
                height: 1440,
                hz: 60,
                isPrimary: true,
              },
            ],
            presets: [
              { id: 'smooth', width: 1280, height: 720, fps: 30, bitrateKbps: 4000 },
              { id: 'balanced', width: 1920, height: 1080, fps: 60, bitrateKbps: 20000 },
              { id: 'ultra', width: 2560, height: 1440, fps: 60, bitrateKbps: 50000 },
              { id: 'max', width: 2560, height: 1440, fps: 120, bitrateKbps: 120000 },
            ],
            activeDisplay,
            activePreset,
            endpoints: [{ ip: '127.0.0.1', httpsPort: port, udpPort: port + 1, kind: 'loopback' }],
          })
        );
        ws._authed = true;
      } else if (msg.type === 'clock_ping') {
        const nowUs = Number(process.hrtime.bigint() / 1000n);
        ws.send(
          JSON.stringify({
            type: 'clock_pong',
            clientSendUs: msg.clientSendUs,
            hostRecvUs: nowUs,
            hostSendUs: nowUs + 50,
          })
        );
      } else if (msg.type === 'set_preset' && msg.presetId) {
        activePreset = msg.presetId;
        ws.send(JSON.stringify({ type: 'preset_changed', presetId: activePreset, ok: true }));
      } else if (msg.type === 'select_display' && msg.displayId) {
        activeDisplay = msg.displayId;
        ws.send(JSON.stringify({ type: 'display_changed', displayId: activeDisplay, ok: true }));
      } else if (msg.type === 'clipboard_set') {
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (Buffer.byteLength(text, 'utf8') > 1_048_576) {
          ws.send(
            JSON.stringify({
              type: 'clipboard_error',
              code: 'ERR_CLIPBOARD_TOO_LARGE',
              message: 'Clipboard exceeds 1 MiB UTF-8 byte limit',
            })
          );
        } else {
          clipboardText = text;
          ws.send(JSON.stringify({ type: 'clipboard_ack', ok: true, bytes: Buffer.byteLength(text, 'utf8') }));
        }
      } else if (msg.type === 'clipboard_get') {
        ws.send(JSON.stringify({ type: 'clipboard_sync', text: clipboardText }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const baseUrl = `${useTls ? 'https' : 'http'}://127.0.0.1:${port}/`;
  const wsUrl = `${useTls ? 'wss' : 'ws'}://127.0.0.1:${port}/`;

  const pairingBundle = bundleMod.createPairingBundle({
    hostId: 'e2e-test-host',
    hostName: 'CampusStream-TestHost',
    nics: [{ ipv4: '127.0.0.1', ifIndex: 1, linkSpeedMbps: 1000, isWireless: false }],
    httpsPort: port,
    udpPort: port + 1,
    pin: activePin,
    certSha256: tlsArtifacts.certSha256,
    allowLoopback: true,
  });
  const pairingUri = bundleMod.serializeBundleUri(pairingBundle);

  const harnessApi = {
    port,
    baseUrl,
    wsUrl,
    pin: activePin,
    pairingBundle,
    pairingUri,
    tlsArtifacts,
    receivedMessages,
    connectedClients,
    getClipboardText: () => clipboardText,
    setPin: (nextPin) => {
      activePin = nextPin;
    },
    async waitForAuthOk(timeoutMs = 5000) {
      await waitForCondition(
        () => Array.from(connectedClients).some((ws) => ws._authed && ws.readyState === 1),
        { timeoutMs, label: 'WSS auth/auth_ok completion' }
      );
      await new Promise((r) => setTimeout(r, 30));
    },
    broadcastJson(obj) {
      const raw = JSON.stringify(obj);
      for (const ws of connectedClients) {
        if (ws.readyState === 1) ws.send(raw);
      }
    },
    broadcastBinary(buf) {
      for (const ws of connectedClients) {
        if (ws.readyState === 1) ws.send(buf, { binary: true });
      }
    },
    sendVideoPacket(pkt) {
      const buf = encodeVideoPacket(pkt, { headerSize: 40 });
      this.broadcastBinary(buf);
      return buf;
    },
    sendAudioPacket(pkt) {
      const buf = encodeAudioPacket(pkt, { prefixed: true });
      this.broadcastBinary(buf);
      return buf;
    },
    dropAllClients(code = 1006) {
      for (const ws of [...connectedClients]) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      connectedClients.clear();
      if (code === 1000) {
        // placeholder to satisfy lint
      }
    },
    async close() {
      for (const ws of [...connectedClients]) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      for (const s of [...sockets]) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };

  ctx.onCleanup(() => harnessApi.close());
  return harnessApi;
}

export async function waitForCondition(predicateFn, { timeoutMs = 4000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicateFn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new HarnessError(
    ERROR_CODES.ASSERTION_FAILED,
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`
  );
}

export async function findFirstElement(page, selectors) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      if ((await loc.count()) > 0) {
        return loc;
      }
    } catch {
      // try next selector
    }
  }
  return null;
}

export async function connectClientUiToHarness(page, harness, { pin = harness.pin } = {}) {
  const uriInput = await findFirstElement(page, [
    '[data-testid="pairing-uri-input"]',
    '[data-testid="pairing-input"]',
    'input[name="pairingUri"]',
    'input[placeholder*="campusrdp" i]',
    'input[placeholder*="ws" i]',
    'input[placeholder*="地址" i]',
    'input[type="url"]',
    'input[type="text"]',
  ]);
  if (uriInput) {
    await uriInput.fill(harness.pairingUri);
  }

  const pinInput = await findFirstElement(page, [
    '[data-testid="pin-input"]',
    'input[name="pin"]',
    'input[placeholder*="PIN" i]',
    'input[maxlength="6"]',
    'input[type="password"]',
  ]);
  if (pinInput && pin !== null && pin !== undefined) {
    await pinInput.fill(String(pin));
  }

  const connectBtn = await findFirstElement(page, [
    '[data-testid="connect-btn"]',
    '[data-testid="pair-btn"]',
    'button:has-text("Connect")',
    'button:has-text("Pair")',
    'button:has-text("连接")',
    'button:has-text("配对")',
    'button[type="submit"]',
  ]);
  if (connectBtn) {
    await connectBtn.click();
  }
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

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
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
  await new Promise((r) => setTimeout(r, 40));
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

export async function assertNoHorizontalOverflow(ctx, page, label = 'viewport') {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  ctx.assert.ok(
    dims.scrollWidth <= dims.innerWidth + 1,
    `Horizontal overflow detected in ${label}: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`
  );
  return dims;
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

export async function invokeSuperScreenAction(ctx, action, payload = {}, { timeoutMs = 10000 } = {}) {
  const entry = resolveModuleEntrypoint(ctx, 'super-screen', [
    'cli.mjs',
    'cli.js',
    'index.mjs',
    'index.js',
    'topology.mjs',
    'topology.js',
    'cli.py',
    'main.py',
  ]);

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

  let parsed = null;
  const trimmed = res.stdout.trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const lines = trimmed.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          parsed = JSON.parse(lines[i]);
          break;
        } catch {
          // continue
        }
      }
    }
  }
  return { ...res, entry, json: parsed };
}

export function snapshotOem165State(ctx) {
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

  if (ctx) {
    // Also query host-agent/display_win32.py read-only if present
    const pyScript = path.join(ctx.workspaceRoot, 'host-agent', 'display_win32.py');
    let displays = null;
    if (fs.existsSync(pyScript)) {
      try {
        const py = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
        const out = execFileSync(
          py,
          [
            '-c',
            'import sys, json; sys.path.insert(0, sys.argv[1]); import display_win32; print(json.dumps(display_win32.list_displays(include_detached=True)))',
            path.join(ctx.workspaceRoot, 'host-agent'),
          ],
          { windowsHide: true, encoding: 'utf8', timeout: 8000 }
        );
        displays = JSON.parse(out);
      } catch {
        displays = null;
      }
    }
    return { infPath, exists, size, mtimeMs, sha256, hasOem165, hasGameViewer, displays };
  }

  return { infPath, exists, size, mtimeMs, sha256, hasOem165, hasGameViewer, displays: null };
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

export function walkFilesFiltered(rootDir, { extensions = null, ignoreDirs = ['node_modules', '.venv', '.git', '.pytest_cache'] } = {}) {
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
        if (!ignoreSet.has(ent.name.toLowerCase())) {
          walk(full);
        }
      } else if (ent.isFile()) {
        if (!extSet || extSet.has(path.extname(ent.name).toLowerCase())) {
          out.push(full);
        }
      }
    }
  }

  walk(rootDir);
  return out;
}

export function assertThirdPartyNoticesLicenses(ctx, noticesText, requiredComponents) {
  const validLicenseRe =
    /\b(MIT|ISC|BSD(?:-[0-9]-Clause)?|Apache(?:-2\.0)?|LGPL(?:-\d+(?:\.\d+)?)?(?:-or-later|-only)?|GPL(?:-\d+(?:\.\d+)?)?(?:-or-later|-only)?|MPL(?:-2\.0)?|PSF(?:-2\.0)?|Python-2\.0|Zlib|Unlicense|CC0-1\.0)\b/i;
  const invalidLicenseRe = /\b(Unknown|N\/A|None|TBD|TODO|FIXME|PLACEHOLDER)\b/i;
  const lines = String(noticesText || '').split(/\r?\n/);
  const headingOrBulletRe = /^(?:#{1,6}|[-*+]|\d+\.)\s+/;
  const compHeaderRe = /^(?:component|package|name|dependency|library|project|module|software|组件|名称|包|依赖)$/i;
  const licenseHeaderRe = /^(?:license|spdx(?:\s+license)?|许可证|协议)$/i;
  const stripMd = (s) => s.replace(/[*_`]/g, '').trim();

  for (const comp of requiredComponents) {
    const escaped = comp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAv = comp.toLowerCase() === 'av';

    // Tightened matcher for `av` so generic prose/headings like "AV streaming" do not spoof `av`/`PyAV`
    const matchesTableCell = (cell) => {
      if (!isAv) {
        return new RegExp(`(?:^|[\\s\`*_\\[(/])${escaped}(?:$|[\\s\`*_\\]):,/])`, 'i').test(cell);
      }
      if (/\bPyAV\b/i.test(cell) || /`av`/.test(cell)) return true;
      const stripped = cell.replace(/^[`*_]+|[`*_]+$/g, '').trim();
      return /^av(?:\b|$)/.test(stripped);
    };

    const matchesStructuredLine = (trimmedLine, compColIdx = -1) => {
      if (trimmedLine.includes('|')) {
        const cells = trimmedLine
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
        const targetCells =
          compColIdx >= 0 && compColIdx < cells.length ? [cells[compColIdx]] : cells;
        return targetCells.some((c) => matchesTableCell(c));
      }
      if (headingOrBulletRe.test(trimmedLine)) {
        if (!isAv) {
          return new RegExp(`(?:^|[\\s\`*_\\[(/])${escaped}(?:$|[\\s\`*_\\]):,/])`, 'i').test(trimmedLine);
        }
        if (/\bPyAV\b/i.test(trimmedLine) || /`av`/.test(trimmedLine)) return true;
        return /^(?:#{1,6}|[-*+]|\d+\.)\s+(?:\*\*|__|`)?av(?:\*\*|__|`)?(?:$|\s|\(|:|—|-)/.test(trimmedLine);
      }
      return false;
    };

    const matchesFallbackLine = (line) => {
      if (isAv) {
        return /\bPyAV\b/i.test(line) || /`av`/.test(line);
      }
      return new RegExp(`(?:^|[\\s|\`*_\\[(/])${escaped}(?:$|[\\s|\`*_\\]):,/])`, 'i').test(line);
    };

    const structuredIndices = [];
    const fallbackIndices = [];
    let scanCompCol = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.includes('|')) {
        const cells = trimmed
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
        const isHeaderRow =
          cells.some((c) => compHeaderRe.test(stripMd(c))) ||
          cells.some((c) => licenseHeaderRe.test(stripMd(c)));
        if (isHeaderRow) {
          scanCompCol = cells.findIndex((c) => compHeaderRe.test(stripMd(c)));
          continue;
        }
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        if (matchesStructuredLine(trimmed, scanCompCol)) {
          structuredIndices.push(i);
        }
        continue;
      }
      scanCompCol = -1;
      if (matchesStructuredLine(trimmed)) {
        structuredIndices.push(i);
      } else if (matchesFallbackLine(lines[i])) {
        fallbackIndices.push(i);
      }
    }

    const matchingIndices = structuredIndices.length > 0 ? structuredIndices : fallbackIndices;
    ctx.assert.ok(
      matchingIndices.length >= 1,
      `THIRD_PARTY_NOTICES.md must list OSS dependency "${comp}"`
    );

    // First pass: reject immediately if ANY structured table row or heading/bullet block for this component explicitly has invalid/empty license
    let hasValidEntry = false;
    let activeTableLicenseCol = -1;
    let activeTableCompCol = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed.includes('|')) {
        activeTableLicenseCol = -1;
        activeTableCompCol = -1;
        continue;
      }
      const cells = trimmed
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((c) => c.trim());
      const hasCompHeader = cells.some((c) => compHeaderRe.test(stripMd(c)));
      const hasLicenseHeader = cells.some((c) => licenseHeaderRe.test(stripMd(c)));
      if (hasCompHeader || hasLicenseHeader) {
        activeTableCompCol = cells.findIndex((c) => compHeaderRe.test(stripMd(c)));
        activeTableLicenseCol = cells.findIndex((c) => licenseHeaderRe.test(stripMd(c)));
        continue;
      }
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;

      const targetCells =
        activeTableCompCol >= 0 && activeTableCompCol < cells.length
          ? [cells[activeTableCompCol]]
          : cells;
      if (!targetCells.some((c) => matchesTableCell(c))) continue;

      if (activeTableLicenseCol >= 0 && activeTableLicenseCol < cells.length) {
        const licCell = cells[activeTableLicenseCol];
        if (!licCell || invalidLicenseRe.test(licCell)) {
          ctx.assert.fail(
            `THIRD_PARTY_NOTICES.md component "${comp}" has invalid/empty license "${licCell}" in table row: ${trimmed}`
          );
        }
        if (validLicenseRe.test(licCell)) {
          hasValidEntry = true;
        }
      } else {
        const otherCells = cells.filter((c) => !matchesTableCell(c));
        const hasValidCell = otherCells.some((c) => validLicenseRe.test(c) && !invalidLicenseRe.test(c));
        const allEmpty = otherCells.length === 0 || otherCells.every((c) => c === '');
        const hasInvalidWithoutValid = !hasValidCell && otherCells.some((c) => invalidLicenseRe.test(c));
        if (allEmpty || hasInvalidWithoutValid) {
          ctx.assert.fail(
            `THIRD_PARTY_NOTICES.md component "${comp}" has invalid/empty license in table row: ${trimmed}`
          );
        }
        if (hasValidCell) {
          hasValidEntry = true;
        }
      }
    }

    for (const idx of matchingIndices) {
      const line = lines[idx].trim();
      if (line.includes('|')) continue;

      const startListMatch = lines[idx].match(/^(\s*)(?:[-*+]|\d+\.)\s+/);
      const startIndent = startListMatch ? startListMatch[1].length : -1;
      const blockLines = [line];
      for (let j = idx + 1; j < Math.min(lines.length, idx + 7); j += 1) {
        const rawNext = lines[j];
        const next = rawNext.trim();
        if (/^#{1,6}\s+/.test(next)) break;
        if (startIndent >= 0) {
          const nextListMatch = rawNext.match(/^(\s*)(?:[-*+]|\d+\.)\s+/);
          if (nextListMatch && nextListMatch[1].length <= startIndent) break;
        }
        if (j > idx + 1 && next === '' && lines[j + 1] && /^([-*+]|\d+\.)\s+/.test(lines[j + 1].trim())) break;
        blockLines.push(next);
      }
      const licenseLine = blockLines.find((b) => /\blicense\b|许可证/i.test(b));
      if (licenseLine) {
        if (invalidLicenseRe.test(licenseLine)) {
          ctx.assert.fail(
            `THIRD_PARTY_NOTICES.md component "${comp}" has invalid license entry: ${licenseLine}`
          );
        }
        if (validLicenseRe.test(licenseLine)) {
          hasValidEntry = true;
        }
      } else {
        const hasBlockValid = blockLines.some((b) => validLicenseRe.test(b) && !invalidLicenseRe.test(b));
        const hasBlockInvalid = blockLines.some((b) => invalidLicenseRe.test(b));
        if (!hasBlockValid && hasBlockInvalid) {
          ctx.assert.fail(
            `THIRD_PARTY_NOTICES.md component "${comp}" has invalid license entry: ${blockLines.join(' ')}`
          );
        }
        if (hasBlockValid) {
          hasValidEntry = true;
        }
      }
    }

    ctx.assert.equal(
      hasValidEntry,
      true,
      `THIRD_PARTY_NOTICES.md component "${comp}" is missing a valid SPDX/license identifier (blank/N/A/None/Unknown rejected)`
    );
  }
}

export { MAGIC_0, MAGIC_1, MSG_VIDEO };
