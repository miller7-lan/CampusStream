import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import WebSocket, { WebSocketServer } from 'ws';

import { ensureLanCerts } from '../../network/index.js';
import { decodeUdpHello, encodeUdpAck } from '../../transport/protocol.js';
import { AudioPlayer } from '../../client-shared/audio_player.js';
import { StreamClient } from '../../client-shared/stream_client.js';
import { createVideoFallbackViewer } from '../../client-shared/video_fallback.js';
import { getWorkerStateForTest, handleWorkerMessage } from '../../client-shared/video_worker.js';
import { createWinClient, discoverLocalBrowser } from '../../client-win/win_client.js';
import { TouchController, mapClientToNorm } from '../../client-mobile/touch_controller.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('Tier 5 Adversarial Hardening: Clients (client-win, client-mobile, client-shared)', () => {
  it('win_client rejects CSWSH (Origin), CSRF (POST /api/*), DNS rebinding (Host), and survives malformed WS frames (GAP-C1, GAP-C2, GAP-C11)', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-win-sec-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    let remoteWsSide = null;
    remoteWss.on('connection', (ws) => {
      remoteWsSide = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-sec',
            hostId: 'h1',
            hostName: 'MockHost',
            mediaTransport: 'wss',
            displays: [],
            presets: [],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const winClient = createWinClient({
      host: '127.0.0.1',
      port: hostPort,
      pin: '123456',
      certSha256: certs.certSha256,
      caPem: certs.caCertPem,
      allowLoopback: true,
      headless: true,
      transport: 'wss',
      localPort: 0,
    });

    try {
      const started = await winClient.start();
      const base = `http://127.0.0.1:${started.localPort}`;

      // 1. Cross-origin WebSocket upgrade rejected with 403
      await new Promise((resolve, reject) => {
        const evilWs = new WebSocket(started.wsUrl, { origin: 'https://evil.example' });
        evilWs.once('open', () => reject(new Error('Expected cross-origin WS to be rejected')));
        evilWs.once('unexpected-response', (_req, res) => {
          assert.equal(res.statusCode, 403);
          resolve();
        });
        evilWs.once('error', () => {});
      });

      // 2. Cross-origin POST /api/disconnect & /api/connect rejected with 403
      for (const apiPath of ['/api/disconnect', '/api/connect']) {
        const res = await fetch(`${base}${apiPath}`, {
          method: 'POST',
          headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
          body: '{}',
        });
        assert.equal(res.status, 403);
      }

      // 3. DNS rebinding Host header rejected with 403
      const rebindRaw = await new Promise((resolve, reject) => {
        const s = net.connect(started.localPort, '127.0.0.1', () => {
          s.write('GET /api/client-status HTTP/1.1\r\nHost: evil.example:9999\r\nConnection: close\r\n\r\n');
        });
        let out = '';
        s.on('data', (c) => { out += c.toString('utf8'); });
        s.on('end', () => resolve(out));
        s.on('error', reject);
      });
      assert.match(rebindRaw, /^HTTP\/1\.1 403 /);

      // 4. Malformed RSV1-set WebSocket frame on local /ws does NOT crash win_client
      await new Promise((resolve, reject) => {
        const sock = net.connect(started.localPort, '127.0.0.1', () => {
          const key = Buffer.from('t5-rsv1-test-key').toString('base64');
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${started.localPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        sock.on('data', (chunk) => {
          if (!upgraded && chunk.toString('utf8').includes('101 Switching Protocols')) {
            upgraded = true;
            // Send masked frame with RSV1=1 (0xC1)
            sock.write(Buffer.from([0xc1, 0x80, 0x00, 0x00, 0x00, 0x00]));
          }
        });
        sock.on('close', () => resolve());
        sock.on('error', () => resolve());
        setTimeout(() => { sock.destroy(); reject(new Error('Expected malformed WS frame to close socket')); }, 2000);
      });

      // Bridge still healthy
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);

      // 5. Remote WS frame error does NOT crash win_client
      if (remoteWsSide?._socket) {
        // Send RSV1=1 frame from remote server to bridge
        remoteWsSide._socket.write(Buffer.from([0xc1, 0x00]));
        await new Promise((r) => setTimeout(r, 80));
        const health2 = await fetch(`${base}/health`);
        assert.equal(health2.status, 200);
      }
    } finally {
      await winClient.stop().catch(() => {});
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_app direct-mode resilience against prior bridge visit & favicon present (GAP-C3, GAP-C4)', { timeout: 60000 }, async () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'client-win', 'index.html'), 'utf8');
    assert.match(html, /rel="icon"/i);

    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-win-direct-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    const winDir = path.join(REPO_ROOT, 'client-win');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');
    const mockHost = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, network: { validNics: [] } }));
        return;
      }
      if (p === '/win' || p.startsWith('/win/') || p.startsWith('/shared/')) {
        const isWin = p === '/win' || p.startsWith('/win/');
        const baseDir = isWin ? winDir : sharedDir;
        let rel = isWin ? p.slice('/win'.length) : p.slice('/shared'.length);
        rel = rel.replace(/^\/+/, '') || 'index.html';
        const fp = path.join(baseDir, rel);
        if (!fs.existsSync(fp)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(fp);
        const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : 'text/css';
        res.writeHead(200, { 'Content-Type': ct });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise((r) => mockHost.listen(0, '127.0.0.1', r));
    const mockPort = mockHost.address().port;

    const winClient = createWinClient({ allowLoopback: true, headless: true, localPort: 0 });
    let browser = null;
    try {
      const started = await winClient.start();
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors'],
      });

      const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // Visit bridge /win first, then navigate to direct https://127.0.0.1:<mockPort>/win
      await page.goto(started.localUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__campusWinApp), null, { timeout: 10000 });
      await page.goto(`https://127.0.0.1:${mockPort}/win`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="connect-dialog"]')?.open),
        null,
        { timeout: 10000 }
      );

      const dialogOpen = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="connect-dialog"]');
        return Boolean(dlg && dlg.open);
      });
      assert.equal(dialogOpen, true);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      await winClient.stop().catch(() => {});
      mockHost.closeAllConnections?.();
      await new Promise((r) => mockHost.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('StreamClient rejects pending RPCs on abrupt onclose and resets metrics/clockSync/worker on reconnect (GAP-C5)', async () => {
    const origWs = globalThis.WebSocket;
    const instances = [];

    class MockWebSocket {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.binaryType = 'arraybuffer';
        this.sent = [];
        instances.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send(data) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = MockWebSocket;

    try {
      const postedToWorker = [];
      const fakeCanvas = {
        width: 1280,
        height: 720,
        getContext: () => ({ fillRect() {}, fillText() {}, drawImage() {} }),
        transferControlToOffscreen() { return {}; },
      };
      const origWorker = globalThis.Worker;
      const origVideoDecoder = globalThis.VideoDecoder;
      const origOffscreen = globalThis.OffscreenCanvas;
      const origIsSecure = globalThis.isSecureContext;
      globalThis.isSecureContext = true;
      globalThis.VideoDecoder = function () {};
      globalThis.OffscreenCanvas = function () {};
      globalThis.Worker = class {
        postMessage(msg) { postedToWorker.push(msg); }
        terminate() {}
      };

      try {
        const client = new StreamClient({ canvas: fakeCanvas });

        // Session 1
        const p1 = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '111111' });
        await new Promise((r) => setTimeout(r, 10));
        const ws1 = instances[0];
        ws1.onmessage({
          data: JSON.stringify({
            type: 'clock_pong',
            seq: 1,
            clientSendUs: '1000',
            hostRecvUs: '2000',
            hostSendUs: '2100',
          }),
        });
        ws1.onmessage({
          data: JSON.stringify({ type: 'auth_ok', sessionToken: 's1', presets: [], displays: [] }),
        });
        await p1;

        client.metrics.framesReceived = 50;
        client.metrics.framesRendered = 50;
        client._lastRendered = { seq: 50 };
        assert.equal(client.clockSync.getEstimate().sampleCount, 1);

        // In-flight RPC must reject promptly when ws1 closes abruptly
        const rpcPromise = client.setPreset('ultra');
        const t0 = Date.now();
        ws1.onclose({ code: 1006 });
        await assert.rejects(() => rpcPromise, /closed/i);
        assert.ok(Date.now() - t0 < 100);

        // Reconnect session 2 -> metrics, clockSync, _lastRendered reset and worker receives reset
        postedToWorker.length = 0;
        const p2 = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '111111' });
        await new Promise((r) => setTimeout(r, 10));
        instances[1].onmessage({
          data: JSON.stringify({ type: 'auth_ok', sessionToken: 's2', presets: [], displays: [] }),
        });
        await p2;

        assert.equal(client.metrics.framesReceived, 0);
        assert.equal(client.metrics.framesRendered, 0);
        assert.equal(client.clockSync.getEstimate().sampleCount, 0);
        assert.equal(client._lastRendered, null);
        assert.ok(postedToWorker.some((m) => m.type === 'reset'));
        client.destroy();
      } finally {
        globalThis.Worker = origWorker;
        globalThis.VideoDecoder = origVideoDecoder;
        globalThis.OffscreenCanvas = origOffscreen;
        globalThis.isSecureContext = origIsSecure;
      }
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('video_worker synchronous decode() throw clears activeConfigKey and resets decoder (GAP-C6)', async () => {
    const origVD = globalThis.VideoDecoder;
    const origChunk = globalThis.EncodedVideoChunk;
    const origPost = globalThis.postMessage;

    let resetCalls = 0;
    let shouldThrow = true;
    globalThis.postMessage = () => {};
    globalThis.EncodedVideoChunk = class {
      constructor(i) { Object.assign(this, i); }
    };
    globalThis.VideoDecoder = class {
      constructor() { this.state = 'unconfigured'; }
      get decodeQueueSize() { return 0; }
      static async isConfigSupported(cfg) { return { supported: true, config: cfg }; }
      configure() { this.state = 'configured'; }
      decode() {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('sync decode failure');
        }
      }
      reset() {
        resetCalls += 1;
        this.state = 'unconfigured';
      }
      close() { this.state = 'closed'; }
    };

    try {
      handleWorkerMessage({
        type: 'init',
        canvas: { width: 1280, height: 720, getContext: () => ({ drawImage() {} }) },
      });

      const keyPayload = Uint8Array.from([
        0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1e, 0xac,
        0, 0, 0, 1, 0x68, 0xeb, 0x8f, 0x2c,
        0, 0, 0, 1, 0x65, 0x88, 0x84,
      ]);

      await handleWorkerMessage({
        type: 'frame',
        seq: 1,
        isKeyframe: true,
        codec: 'h264',
        width: 1280,
        height: 720,
        fps: 60,
        presetIdx: 0,
        payload: keyPayload,
      });

      const st = getWorkerStateForTest();
      assert.equal(st.activeConfigKey, '');
      assert.equal(st.state, 'WAITING_IDR');
      assert.ok(resetCalls >= 1);

      // Next IDR configures cleanly
      await handleWorkerMessage({
        type: 'frame',
        seq: 2,
        isKeyframe: true,
        codec: 'h264',
        width: 1280,
        height: 720,
        fps: 60,
        presetIdx: 0,
        payload: keyPayload,
      });
      assert.equal(getWorkerStateForTest().state, 'DECODING');
    } finally {
      globalThis.VideoDecoder = origVD;
      globalThis.EncodedVideoChunk = origChunk;
      globalThis.postMessage = origPost;
    }
  });

  it('video_fallback invokes onDiagnostic/onError on img.onerror without incrementing framesRendered (GAP-C7)', () => {
    const origImage = globalThis.Image;
    const diagnostics = [];
    const errors = [];
    let rendered = 0;

    globalThis.Image = class {
      set src(_val) {
        queueMicrotask(() => this.onerror?.(new Error('corrupt')));
      }
    };

    try {
      const fakeCanvas = { width: 640, height: 360, getContext: () => ({ fillRect() {}, fillText() {}, drawImage() {} }) };
      const viewer = createVideoFallbackViewer(fakeCanvas, {
        onRendered: () => { rendered += 1; },
        onDiagnostic: (msg) => diagnostics.push(msg),
        onError: (err) => errors.push(err),
      });
      diagnostics.length = 0;
      viewer.pushFallbackFrame({ format: 'jpeg', dataBase64: 'bad-base64' });
      return new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
        assert.equal(rendered, 0);
        assert.equal(diagnostics.length, 1);
        assert.equal(errors.length, 1);
        viewer.destroy();
      });
    } finally {
      globalThis.Image = origImage;
    }
  });

  it('audio_player destroy() during await addModule() race leaves 0 listeners and throws no error (GAP-C8)', async () => {
    const origAudioCtx = globalThis.AudioContext;
    const origWorkletNode = globalThis.AudioWorkletNode;
    const origWindow = globalThis.window;

    const listeners = new Map();
    globalThis.window = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    };
    globalThis.AudioWorkletNode = class {
      connect() {}
      disconnect() {}
    };

    let resolveAddModule;
    globalThis.AudioContext = class {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
        this.audioWorklet = {
          addModule: () => new Promise((r) => { resolveAddModule = r; }),
        };
      }
      createGain() { return { gain: { value: 1 }, connect() {} }; }
      async close() { this.state = 'closed'; }
    };

    try {
      const ap = new AudioPlayer();
      const initP = ap.init();
      ap.destroy();
      resolveAddModule();
      const res = await initP;
      assert.equal(res, false);
      assert.equal(listeners.size, 0);
    } finally {
      globalThis.AudioContext = origAudioCtx;
      globalThis.AudioWorkletNode = origWorkletNode;
      globalThis.window = origWindow;
    }
  });

  it('mobile_app HUD setVisible sync, abrupt disconnect reconnect UX + stickyMods clear, and TouchController NaN guard (GAP-C9, GAP-C9a, GAP-C10)', { timeout: 60000 }, async () => {
    // 1. TouchController & mapClientToNorm NaN guard
    const norm = mapClientToNorm({
      clientX: Number.NaN,
      clientY: Number.NaN,
      stageRect: { left: 0, top: 0, width: 400, height: 800 },
      videoWidth: 1920,
      videoHeight: 1080,
    });
    assert.equal(Number.isFinite(norm.xNorm), true);
    assert.equal(Number.isFinite(norm.yNorm), true);

    const mouseCmds = [];
    const tc = new TouchController({
      getStageRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
      getVideoDims: () => ({ width: 1920, height: 1080 }),
      onMouse: (cmd) => mouseCmds.push(cmd),
    });
    tc.handlePointerDown({ pointerId: 1, clientX: Number.NaN, clientY: Number.NaN });
    tc.handlePointerMove({ pointerId: 1, clientX: Number.NaN, clientY: Number.NaN });
    tc.handlePointerUp({ pointerId: 1, clientX: Number.NaN, clientY: Number.NaN });
    assert.equal(mouseCmds.length, 0);
    tc.destroy();

    // 2. Headless Edge on /mobile: HUD sync + abrupt WS disconnect clears stickyMods & shows reconnect UI
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-mob-ux-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const mobDir = path.join(REPO_ROOT, 'client-mobile');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');

    const srv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hostName: 'MockMobHost', ports: { https: srv.address().port }, tls: { certSha256: certs.certSha256 } }));
        return;
      }
      if (p === '/api/pairing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ redacted: true, certSha256: certs.certSha256, caTrust: { sha256: certs.certSha256, android: [], ios: [] } }));
        return;
      }
      if (p === '/mobile' || p.startsWith('/mobile/') || p.startsWith('/shared/')) {
        const isMob = p === '/mobile' || p.startsWith('/mobile/');
        const baseDir = isMob ? mobDir : sharedDir;
        let rel = isMob ? p.slice('/mobile'.length) : p.slice('/shared'.length);
        rel = rel.replace(/^\/+/, '') || 'index.html';
        const fp = path.join(baseDir, rel);
        if (!fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
        const ext = path.extname(fp);
        const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : ext === '.svg' ? 'image/svg+xml' : 'application/json';
        res.writeHead(200, { 'Content-Type': ct });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: srv, path: '/ws' });
    let activeWs = null;
    wss.on('connection', (ws) => {
      activeWs = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({ type: 'auth_ok', sessionToken: 'mob-tok', presets: [], displays: [] }));
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let browser = null;
    try {
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors'],
      });
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      await page.goto(`https://127.0.0.1:${port}/mobile`, { waitUntil: 'networkidle' });
      await page.fill('[data-testid="pairing-input"]', '123456');
      await page.click('[data-testid="btn-pair-connect"]');
      await page.waitForFunction(() => window.__campusMobileApp?.getState()?.authenticated === true);

      // Verify HUD visible sync
      const hudSyncInit = await page.evaluate(() => window.__campusMobileApp.hud.visible === !document.getElementById('hud-root').hidden);
      assert.equal(hudSyncInit, true);
      await page.click('[data-testid="tb-hud"]');
      const hudSyncAfter = await page.evaluate(() => ({
        visible: window.__campusMobileApp.hud.visible,
        domHidden: document.getElementById('hud-root').hidden,
      }));
      assert.equal(hudSyncAfter.visible, true);
      assert.equal(hudSyncAfter.domHidden, false);

      // Activate sticky modifier, then terminate server WS abruptly
      await page.click('[data-testid="tb-mod-ctrl"]');
      assert.deepEqual(await page.evaluate(() => window.__campusMobileApp.toolbar.getStickyModifiers()), ['ControlLeft']);
      activeWs.terminate();

      await page.waitForFunction(() => !document.querySelector('[data-testid="pairing-overlay"]').hidden, null, { timeout: 5000 });
      const afterDrop = await page.evaluate(() => ({
        stickyMods: window.__campusMobileApp.toolbar.getStickyModifiers(),
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        errText: document.querySelector('[data-testid="pairing-err"]')?.textContent,
      }));
      assert.equal(afterDrop.stickyMods.length, 0);
      assert.equal(afterDrop.reconnectHidden, false);
      assert.match(afterDrop.errText, /Disconnected/i);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      wss.close();
      await new Promise((r) => srv.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client survives UDP socket error (WSA 10054) under --force-node-api-uncaught-exceptions-policy=true (GAP-R2-1)', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-win-udp-err-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const caPath = path.join(certDir, 'ca.crt');
    fs.writeFileSync(caPath, certs.caCertPem, 'utf8');

    let hostUdp = dgram.createSocket('udp4');
    await new Promise((r) => hostUdp.bind(0, '127.0.0.1', r));
    const hostUdpPort = hostUdp.address().port;

    hostUdp.on('message', (msg, rinfo) => {
      if (msg.subarray(0, 4).toString('ascii') === 'CRDP') {
        hostUdp.send(msg, rinfo.port, rinfo.address);
        return;
      }
      const hello = decodeUdpHello(msg);
      if (hello) {
        const ack = encodeUdpAck({ clientNonce: hello.clientNonce, hostIfIndex: 1 });
        hostUdp.send(ack, rinfo.port, rinfo.address);
      }
    });

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    remoteWss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-udp-err',
            hostId: 'h-udp',
            hostName: 'MockUdpHost',
            hostUdpPort,
            mediaTransport: 'udp',
            displays: [],
            presets: [],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostHttpsPort = httpsServer.address().port;

    const child = spawn(
      process.execPath,
      [
        '--force-node-api-uncaught-exceptions-policy=true',
        path.join(REPO_ROOT, 'client-win', 'win_client.js'),
        '--host', '127.0.0.1',
        '--port', String(hostHttpsPort),
        '--udp-port', String(hostUdpPort),
        '--pin', '123456',
        '--cert-sha256', certs.certSha256,
        '--ca-file', caPath,
        '--allow-loopback',
        '--headless',
        '--transport', 'udp',
        '--local-port', '0',
        '--json-ready',
        '--keep-alive',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

    try {
      const ready = await new Promise((resolve, reject) => {
        let outBuf = '';
        const timer = setTimeout(() => reject(new Error(`win_client startup timeout; stderr=${stderrBuf}`)), 8000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`win_client exited early (${code}); stderr=${stderrBuf}`));
        });
        child.stdout.on('data', (chunk) => {
          outBuf += chunk.toString('utf8');
          for (const line of outBuf.split(/\r?\n/)) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const obj = JSON.parse(t);
              if (obj.ready) {
                clearTimeout(timer);
                resolve(obj);
                return;
              }
            } catch {
              // ignore non-json line
            }
          }
        });
      });

      assert.equal(ready.activeTransport, 'udp');

      // Close host UDP socket so subsequent CRUI triggers ICMP Port Unreachable (WSA 10054)
      await new Promise((r) => hostUdp.close(() => r()));
      hostUdp = null;

      await new Promise((resolve, reject) => {
        const localWs = new WebSocket(ready.wsUrl);
        localWs.once('open', () => {
          localWs.send(JSON.stringify({ type: 'auth' }));
        });
        localWs.on('message', (data, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(data.toString('utf8'));
          if (m.type === 'auth_ok') {
            localWs.send(JSON.stringify({ type: 'input_mouse', mode: 'rel', dx: 4, dy: -4 }));
            setTimeout(() => {
              localWs.close();
              resolve();
            }, 250);
          }
        });
        localWs.once('error', reject);
      });

      assert.equal(child.exitCode, null, `win_client crashed on UDP error: ${stderrBuf}`);
      const health = await fetch(`http://127.0.0.1:${ready.localPort}/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).ok, true);
    } finally {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
      if (hostUdp) await new Promise((r) => hostUdp.close(() => r()));
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('AudioPlayer.pushAudioPacket() does not instantiate AudioDecoder if destroy() runs during await init() (GAP-R2-3)', async () => {
    const origAudioCtx = globalThis.AudioContext;
    const origWorkletNode = globalThis.AudioWorkletNode;
    const origAudioDecoder = globalThis.AudioDecoder;
    const origEncodedAudioChunk = globalThis.EncodedAudioChunk;
    const origWindow = globalThis.window;

    let decoderCreated = 0;
    let resolveAddModule;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.AudioWorkletNode = class {
      connect() {}
      disconnect() {}
    };
    globalThis.AudioContext = class {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
        this.audioWorklet = {
          addModule: () => new Promise((r) => { resolveAddModule = r; }),
        };
      }
      createGain() { return { gain: { value: 1 }, connect() {} }; }
      async close() { this.state = 'closed'; }
    };
    globalThis.EncodedAudioChunk = class {};
    globalThis.AudioDecoder = class {
      constructor() {
        decoderCreated += 1;
        this.state = 'unconfigured';
      }
      configure() { this.state = 'configured'; }
      decode() {}
      close() { this.state = 'closed'; }
    };

    try {
      const ap = new AudioPlayer();
      const pushP = ap.pushAudioPacket({
        codec: 'opus',
        sampleRate: 48000,
        channels: 2,
        seq: 1,
        payload: new Uint8Array([1, 2, 3]),
      });
      ap.destroy();
      resolveAddModule();
      await pushP;

      assert.equal(decoderCreated, 0);
      assert.equal(ap.opusDecoder, null);
      assert.equal(ap.getStats().packetsReceived, 0);
      assert.equal(ap.getStats().opusPackets, 0);
    } finally {
      globalThis.AudioContext = origAudioCtx;
      globalThis.AudioWorkletNode = origWorkletNode;
      globalThis.AudioDecoder = origAudioDecoder;
      globalThis.EncodedAudioChunk = origEncodedAudioChunk;
      globalThis.window = origWindow;
    }
  });

  it('win_client and StreamClient survive JSON null/primitive WS frames without crashing (GAP-R3-1)', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-ws-null-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const caPath = path.join(certDir, 'ca.crt');
    fs.writeFileSync(caPath, certs.caCertPem, 'utf8');

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    remoteWss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          // Send non-object JSON frames BEFORE auth_ok (tests openPinnedRemoteWs) and AFTER auth_ok (tests wireRemoteWsEvents)
          ws.send('null');
          ws.send('123');
          ws.send('[1,2]');
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-null-guard',
            hostId: 'h-null',
            hostName: 'MockNullHost',
            mediaTransport: 'wss',
            displays: [],
            presets: [],
          }));
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send('null');
              ws.send('"primitive"');
              ws.send('[true]');
            }
          }, 20);
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'client-win', 'win_client.js'),
        '--host', '127.0.0.1',
        '--port', String(hostPort),
        '--pin', '123456',
        '--cert-sha256', certs.certSha256,
        '--ca-file', caPath,
        '--allow-loopback',
        '--headless',
        '--transport', 'wss',
        '--local-port', '0',
        '--json-ready',
        '--keep-alive',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

    try {
      const ready = await new Promise((resolve, reject) => {
        let outBuf = '';
        const timer = setTimeout(() => reject(new Error(`win_client startup timeout; stderr=${stderrBuf}`)), 8000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`win_client exited early (${code}); stderr=${stderrBuf}`));
        });
        child.stdout.on('data', (chunk) => {
          outBuf += chunk.toString('utf8');
          for (const line of outBuf.split(/\r?\n/)) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const obj = JSON.parse(t);
              if (obj.ready) {
                clearTimeout(timer);
                resolve(obj);
                return;
              }
            } catch {
              // ignore
            }
          }
        });
      });

      // Send "null", "123", "[1]" to unauthenticated local /ws
      await new Promise((resolve, reject) => {
        const localWs = new WebSocket(ready.wsUrl);
        localWs.once('open', () => {
          localWs.send('null');
          localWs.send('123');
          localWs.send('[1]');
          setTimeout(() => {
            localWs.close();
            resolve();
          }, 80);
        });
        localWs.once('error', reject);
      });

      assert.equal(child.exitCode, null, `win_client crashed on null/primitive JSON frame: ${stderrBuf}`);
      const health = await fetch(`http://127.0.0.1:${ready.localPort}/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).ok, true);

      // Also verify StreamClient ignores "null" / "123" / "[1]" cleanly
      const origWs = globalThis.WebSocket;
      const origWorker = globalThis.Worker;
      const origVideoDecoder = globalThis.VideoDecoder;
      const origOffscreen = globalThis.OffscreenCanvas;
      const origIsSecure = globalThis.isSecureContext;
      const instances = [];
      globalThis.WebSocket = class {
        static OPEN = 1;
        constructor() {
          this.readyState = 1;
          instances.push(this);
          queueMicrotask(() => this.onopen?.());
        }
        send() {}
        close() { this.readyState = 3; }
      };
      globalThis.isSecureContext = true;
      globalThis.VideoDecoder = function () {};
      globalThis.OffscreenCanvas = function () {};
      globalThis.Worker = class { postMessage() {} terminate() {} };
      try {
        const fakeCanvas = {
          width: 640,
          height: 360,
          getContext: () => ({ fillRect() {}, fillText() {}, drawImage() {} }),
          transferControlToOffscreen() { return {}; },
        };
        const sc = new StreamClient({ canvas: fakeCanvas });
        const cp = sc.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '111111' });
        await new Promise((r) => setTimeout(r, 10));
        const wsInst = instances[0];
        wsInst.onmessage({ data: 'null' });
        wsInst.onmessage({ data: '123' });
        wsInst.onmessage({ data: '[1,2]' });
        wsInst.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-null', presets: [], displays: [] }) });
        await cp;
        wsInst.onmessage({ data: 'null' });
        wsInst.onmessage({ data: '"bad"' });
        assert.equal(sc.authenticated, true);
        sc.destroy();
      } finally {
        globalThis.WebSocket = origWs;
        globalThis.Worker = origWorker;
        globalThis.VideoDecoder = origVideoDecoder;
        globalThis.OffscreenCanvas = origOffscreen;
        globalThis.isSecureContext = origIsSecure;
      }
    } finally {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client disconnect() and openPinnedRemoteWs timeout close without unhandled error crash (GAP-R3-2)', { timeout: 20000 }, async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-ws-close-err-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    // 1. disconnect() racing invalid RSV1 frame on remoteWs
    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    let remoteWsSide = null;
    remoteWss.on('connection', (ws) => {
      remoteWsSide = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-disc',
            hostId: 'h-disc',
            hostName: 'MockDiscHost',
            mediaTransport: 'wss',
            displays: [],
            presets: [],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const winClient = createWinClient({
      host: '127.0.0.1',
      port: hostPort,
      pin: '123456',
      certSha256: certs.certSha256,
      caPem: certs.caCertPem,
      allowLoopback: true,
      headless: true,
      transport: 'wss',
      localPort: 0,
    });

    try {
      const started = await winClient.start();
      assert.ok(remoteWsSide?._socket);

      // Call disconnect() concurrently with invalid RSV1 frame from remote side
      const discP = winClient.disconnect();
      remoteWsSide._socket.write(Buffer.from([0xc1, 0x00]));
      await discP;
      await new Promise((r) => setTimeout(r, 80));

      const health = await fetch(`http://127.0.0.1:${started.localPort}/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).connected, false);
    } finally {
      await winClient.stop().catch(() => {});
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
    }

    // 2. openPinnedRemoteWs auth timeout (8s) + auth_error close without unhandled error crash
    const stallServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tls: { certSha256: certs.certSha256 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    let stallMode = 'silent';
    const stallWss = new WebSocketServer({ server: stallServer, path: '/ws' });
    stallWss.on('connection', (ws) => {
      ws.on('message', () => {
        if (stallMode === 'auth_error') {
          ws.send(JSON.stringify({ type: 'auth_error', code: 'ERR_INVALID_PIN', message: 'bad pin' }));
          if (ws._socket) {
            ws._socket.write(Buffer.from([0xc1, 0x00]));
          }
        }
        // in 'silent' mode, never reply with auth_ok -> triggers openPinnedRemoteWs 8s auth timeout
      });
    });

    await new Promise((r) => stallServer.listen(0, '127.0.0.1', r));
    const stallPort = stallServer.address().port;

    const winClient2 = createWinClient({
      allowLoopback: true,
      headless: true,
      caPem: certs.caCertPem,
      localPort: 0,
    });

    try {
      await winClient2.start();
      stallMode = 'auth_error';
      await assert.rejects(
        () =>
          winClient2.connect({
            host: '127.0.0.1',
            port: stallPort,
            pin: '123456',
            certSha256: certs.certSha256,
            transport: 'wss',
          }),
        /bad pin|ERR_INVALID_PIN/i
      );

      stallMode = 'silent';
      await assert.rejects(
        () =>
          winClient2.connect({
            host: '127.0.0.1',
            port: stallPort,
            pin: '123456',
            certSha256: certs.certSha256,
            transport: 'wss',
          }),
        /auth timeout/i
      );
      await new Promise((r) => setTimeout(r, 80));
      const health2 = await fetch(`http://127.0.0.1:${winClient2.getLocalPort()}/health`);
      assert.equal(health2.status, 200);
    } finally {
      stallWss.close();
      await winClient2.stop().catch(() => {});
      await new Promise((r) => stallServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client survives malformed WS frame concatenated with auth_ok in single TLS chunk (GAP-R4-1)', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-ws-authok-badframe-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const caPath = path.join(certDir, 'ca.crt');
    fs.writeFileSync(caPath, certs.caCertPem, 'utf8');

    const encodeServerTextFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    };

    let mode = 'bad_after_auth';
    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tls: { certSha256: certs.certSha256 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    remoteWss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          const authOkStr = JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-r4-1',
            hostId: 'h-r4-1',
            hostName: 'MockR4Host',
            mediaTransport: 'wss',
            displays: [],
            presets: [],
          });
          if (mode === 'bad_after_auth') {
            const f1 = encodeServerTextFrame(authOkStr);
            const f2 = Buffer.from([0xc1, 0x00]); // Invalid RSV1=1 frame in same TLS write
            ws._socket.write(Buffer.concat([f1, f2]));
          } else {
            ws.send(authOkStr);
          }
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'client-win', 'win_client.js'),
        '--ca-file', caPath,
        '--allow-loopback',
        '--headless',
        '--transport', 'wss',
        '--local-port', '0',
        '--json-ready',
        '--keep-alive',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

    try {
      const ready = await new Promise((resolve, reject) => {
        let outBuf = '';
        const timer = setTimeout(() => reject(new Error(`win_client startup timeout; stderr=${stderrBuf}`)), 8000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`win_client exited early (${code}); stderr=${stderrBuf}`));
        });
        child.stdout.on('data', (chunk) => {
          outBuf += chunk.toString('utf8');
          for (const line of outBuf.split(/\r?\n/)) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const obj = JSON.parse(t);
              if (obj.ready) {
                clearTimeout(timer);
                resolve(obj);
                return;
              }
            } catch {
              // ignore
            }
          }
        });
      });

      const base = `http://127.0.0.1:${ready.localPort}`;
      const connRes = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: '127.0.0.1',
          port: hostPort,
          pin: '123456',
          certSha256: certs.certSha256,
          transport: 'wss',
        }),
      });
      assert.equal(connRes.status, 502);
      const connBody = await connRes.json();
      assert.equal(connBody.ok, false);
      assert.match(connBody.error, /RSV1|closed/i);

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(child.exitCode, null, `win_client crashed after auth_ok + bad frame: ${stderrBuf}`);
      assert.equal(stderrBuf, '', `Expected empty stderr, got: ${stderrBuf}`);

      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthBody = await health.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.connected, false);

      // Verify bridge is not wedged and can connect cleanly on subsequent attempt
      mode = 'clean';
      const connRes2 = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: '127.0.0.1',
          port: hostPort,
          pin: '123456',
          certSha256: certs.certSha256,
          transport: 'wss',
        }),
      });
      assert.equal(connRes2.status, 200);
      assert.equal((await connRes2.json()).connected, true);
    } finally {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client returns 502 and stays disconnected when remoteWs closes during UDP handshake (GAP-R5-2)', { timeout: 20000 }, async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-ws-drop-udp-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const caPath = path.join(certDir, 'ca.crt');
    fs.writeFileSync(caPath, certs.caCertPem, 'utf8');

    let dropOnCruh = true;
    let activeRemoteWs = null;
    const hostUdp = dgram.createSocket('udp4');
    await new Promise((r) => hostUdp.bind(0, '127.0.0.1', r));
    const hostUdpPort = hostUdp.address().port;

    hostUdp.on('message', (msg, rinfo) => {
      if (msg.subarray(0, 4).toString('ascii') === 'CRDP') {
        hostUdp.send(msg, rinfo.port, rinfo.address);
        return;
      }
      const hello = decodeUdpHello(msg);
      if (hello) {
        if (dropOnCruh && activeRemoteWs && activeRemoteWs.readyState === WebSocket.OPEN) {
          activeRemoteWs.close(1001, 'Going away during UDP handshake');
        }
        setTimeout(() => {
          try {
            const ack = encodeUdpAck({ clientNonce: hello.clientNonce, hostIfIndex: 1 });
            hostUdp.send(ack, rinfo.port, rinfo.address);
          } catch {
            // ignore
          }
        }, 60);
      }
    });

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    remoteWss.on('connection', (ws) => {
      activeRemoteWs = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-r5-2',
            hostId: 'h-r5-2',
            hostName: 'MockUdpDropHost',
            hostUdpPort,
            mediaTransport: 'udp',
            displays: [],
            presets: [],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'client-win', 'win_client.js'),
        '--ca-file', caPath,
        '--allow-loopback',
        '--headless',
        '--transport', 'udp',
        '--local-port', '0',
        '--json-ready',
        '--keep-alive',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

    try {
      const ready = await new Promise((resolve, reject) => {
        let outBuf = '';
        const timer = setTimeout(() => reject(new Error(`win_client startup timeout; stderr=${stderrBuf}`)), 8000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`win_client exited early (${code}); stderr=${stderrBuf}`));
        });
        child.stdout.on('data', (chunk) => {
          outBuf += chunk.toString('utf8');
          for (const line of outBuf.split(/\r?\n/)) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const obj = JSON.parse(t);
              if (obj.ready) {
                clearTimeout(timer);
                resolve(obj);
                return;
              }
            } catch {
              // ignore
            }
          }
        });
      });

      const base = `http://127.0.0.1:${ready.localPort}`;
      const connRes = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: '127.0.0.1',
          port: hostPort,
          udpPort: hostUdpPort,
          pin: '123456',
          certSha256: certs.certSha256,
          transport: 'udp',
        }),
      });
      assert.equal(connRes.status, 502);
      const connBody = await connRes.json();
      assert.equal(connBody.ok, false);
      assert.equal(connBody.code, 'ERR_REMOTE_WS_FAILED');

      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthBody = await health.json();
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.connected, false);
      assert.equal(child.exitCode, null);
      assert.equal(stderrBuf, '');

      // Clean subsequent UDP connect works
      dropOnCruh = false;
      const connOk = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: '127.0.0.1',
          port: hostPort,
          udpPort: hostUdpPort,
          pin: '123456',
          certSha256: certs.certSha256,
          transport: 'udp',
        }),
      });
      assert.equal(connOk.status, 200);
      const okBody = await connOk.json();
      assert.equal(okBody.connected, true);
      assert.equal(okBody.activeTransport, 'udp');
    } finally {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
      await new Promise((r) => hostUdp.close(() => r()));
      remoteWss.close();
      httpsServer.closeAllConnections?.();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client + win_app bridge mode transitions UI to disconnected on HOST_DISCONNECTED and reconnects via POST /api/reconnect (GAP-R5-3)', { timeout: 60000 }, async () => {
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-bridge-reconnect-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/telemetry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stages: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    let remoteWsSide = null;
    let authCount = 0;
    remoteWss.on('connection', (ws) => {
      remoteWsSide = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          authCount += 1;
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: `tok-r5-3-${authCount}`,
            hostId: 'h-r5-3',
            hostName: 'MockBridgeHost',
            mediaTransport: 'wss',
            displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, primary: true }],
            presets: [{ id: 'balanced', label: 'Balanced' }],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    // 1. Fresh idle winClient rejects POST /api/reconnect with 400 ERR_NO_CONNECT_CONFIG
    const idleWinClient = createWinClient({ allowLoopback: true, headless: true, localPort: 0 });
    try {
      const idleStarted = await idleWinClient.start();
      const noCfgRes = await fetch(`http://127.0.0.1:${idleStarted.localPort}/api/reconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noCfgRes.status, 400);
      assert.equal((await noCfgRes.json()).code, 'ERR_NO_CONNECT_CONFIG');
    } finally {
      await idleWinClient.stop().catch(() => {});
    }

    // 2. Full bridge UI flow in headless Edge
    const winClient = createWinClient({
      host: '127.0.0.1',
      port: hostPort,
      pin: '123456',
      certSha256: certs.certSha256,
      caPem: certs.caCertPem,
      allowLoopback: true,
      headless: true,
      transport: 'wss',
      localPort: 0,
    });

    let browser = null;
    try {
      const started = await winClient.start();
      const base = `http://127.0.0.1:${started.localPort}`;
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check'],
      });
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(started.localUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => window.__campusWinApp?.getState()?.authenticated === true,
        null,
        { timeout: 10000 }
      );

      const initState = await page.evaluate(() => ({
        state: window.__campusWinApp.getState(),
        connDotConnected: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(initState.state.bridgeMode, true);
      assert.equal(initState.connDotConnected, 'true');
      assert.equal(initState.reconnectHidden, true);
      assert.match(initState.transportPill, /^Connected/);

      // Terminate remote host WS -> bridge emits HOST_DISCONNECTED -> UI transitions cleanly
      remoteWsSide.terminate();

      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'false' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 5000 }
      );

      const afterDrop = await page.evaluate(() => ({
        state: window.__campusWinApp.getState(),
        connDotConnected: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        connDotStatus: document.querySelector('[data-testid="conn-dot"]')?.dataset.status,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(afterDrop.state.authenticated, false);
      assert.equal(afterDrop.connDotConnected, 'false');
      assert.equal(afterDrop.connDotStatus, 'disconnected');
      assert.equal(afterDrop.reconnectHidden, false);
      assert.equal(afterDrop.disconnectHidden, true);
      assert.equal(afterDrop.transportPill, 'Disconnected');

      const healthAfterDrop = await (await fetch(`${base}/health`)).json();
      assert.equal(healthAfterDrop.connected, false);

      // Click Reconnect -> calls POST /api/reconnect + attachLocalWs() -> restores connected: true
      await page.click('[data-testid="reconnect-btn"]');
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 10000 }
      );

      const afterReconnect = await page.evaluate(() => ({
        state: window.__campusWinApp.getState(),
        connDotConnected: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(authCount, 2);
      assert.equal(afterReconnect.state.authenticated, true);
      assert.equal(afterReconnect.connDotConnected, 'true');
      assert.equal(afterReconnect.reconnectHidden, true);
      assert.equal(afterReconnect.disconnectHidden, false);
      assert.match(afterReconnect.transportPill, /^Connected/);

      const healthAfterReconnect = await (await fetch(`${base}/health`)).json();
      assert.equal(healthAfterReconnect.connected, true);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      await winClient.stop().catch(() => {});
      remoteWss.close();
      httpsServer.closeAllConnections?.();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_client + win_app syncs UI to disconnected on failing nic-select and connect-form + modal cancel while connected (GAP-R6-1)', { timeout: 60000 }, async () => {
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-bridge-desync-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/telemetry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stages: {} }));
        return;
      }
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tls: { certSha256: certs.certSha256 } }));
        return;
      }
      if (p === '/ca.crt') {
        res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert' });
        res.end(certs.caCertPem);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    let authCount = 0;
    remoteWss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          if (msg.pin !== '123456') {
            ws.send(JSON.stringify({ type: 'auth_error', code: 'ERR_INVALID_PIN', message: 'Wrong PIN' }));
            ws.close(4001, 'Wrong PIN');
            return;
          }
          authCount += 1;
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: `tok-r6-1-${authCount}`,
            hostId: 'h-r6-1',
            hostName: 'MockBridgeHost',
            mediaTransport: 'wss',
            displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, primary: true }],
            presets: [{ id: 'balanced', label: 'Balanced' }],
          }));
        }
      });
    });

    await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
    const hostPort = httpsServer.address().port;

    const winClient = createWinClient({
      host: '127.0.0.1',
      port: hostPort,
      pin: '123456',
      certSha256: certs.certSha256,
      caPem: certs.caCertPem,
      allowLoopback: true,
      headless: true,
      transport: 'wss',
      localPort: 0,
    });

    let browser = null;
    try {
      const started = await winClient.start();
      const base = `http://127.0.0.1:${started.localPort}`;
      const statusInit = await (await fetch(`${base}/api/client-status`)).json();
      const nonLoopbackNic = (statusInit.localNics || []).find(
        (n) => !n.isLoopback && !String(n.ipv4 || '').startsWith('127.')
      );
      assert.ok(nonLoopbackNic, 'Expected at least one non-loopback physical NIC for Case A1');

      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check'],
      });
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(started.localUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true',
        null,
        { timeout: 10000 }
      );

      // Case A1: Switch nic-select while connected to a non-loopback NIC that cannot reach 127.0.0.1
      await page.selectOption('[data-testid="nic-select"]', String(nonLoopbackNic.ifIndex));
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === false &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'false' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 10000 }
      );

      const afterCaseA1 = await page.evaluate(() => ({
        authenticated: window.__campusWinApp.getState().authenticated,
        connDot: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(afterCaseA1.authenticated, false);
      assert.equal(afterCaseA1.connDot, 'false');
      assert.equal(afterCaseA1.reconnectHidden, false);
      assert.equal(afterCaseA1.disconnectHidden, true);
      assert.equal(afterCaseA1.transportPill, 'Disconnected');
      assert.equal((await (await fetch(`${base}/health`)).json()).connected, false);

      // Clean reconnect after Case A1
      await page.click('[data-testid="reconnect-btn"]');
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 10000 }
      );
      assert.equal((await (await fetch(`${base}/health`)).json()).connected, true);

      // Case A2: Submit connect-form with wrong PIN while connected, then cancel modal
      await page.click('[data-testid="btn-connect-modal"]');
      await page.fill('[data-testid="input-host"]', '127.0.0.1');
      await page.fill('[data-testid="input-port"]', String(hostPort));
      await page.fill('[data-testid="input-pin"]', '999999');
      await page.selectOption('[data-testid="input-transport"]', 'wss');
      await page.click('[data-testid="connect-btn"]');

      await page.waitForFunction(
        () => {
          const errEl = document.querySelector('[data-testid="modal-error"]');
          return errEl && !errEl.hidden && /Wrong PIN/i.test(errEl.textContent || '');
        },
        null,
        { timeout: 10000 }
      );
      await page.click('[data-testid="btn-modal-cancel"]');

      await page.waitForFunction(
        () =>
          !document.querySelector('[data-testid="connect-dialog"]')?.open &&
          window.__campusWinApp?.getState()?.authenticated === false &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'false' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 10000 }
      );

      const afterCaseA2 = await page.evaluate(() => ({
        authenticated: window.__campusWinApp.getState().authenticated,
        connDot: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(afterCaseA2.authenticated, false);
      assert.equal(afterCaseA2.connDot, 'false');
      assert.equal(afterCaseA2.reconnectHidden, false);
      assert.equal(afterCaseA2.disconnectHidden, true);
      assert.equal(afterCaseA2.transportPill, 'Disconnected');
      assert.equal((await (await fetch(`${base}/health`)).json()).connected, false);

      // Clean reconnect after Case A2
      await page.click('[data-testid="reconnect-btn"]');
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 10000 }
      );
      assert.equal((await (await fetch(`${base}/health`)).json()).connected, true);
      assert.equal(authCount, 3);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      await winClient.stop().catch(() => {});
      remoteWss.close();
      httpsServer.closeAllConnections?.();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('mobile_app and win_app direct-mode preserve valid reconnect opts and auth_error across failed post-disconnect pairing (GAP-R7-2)', { timeout: 60000 }, async () => {
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-r7-2-reconnect-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const mobDir = path.join(REPO_ROOT, 'client-mobile');
    const winDir = path.join(REPO_ROOT, 'client-win');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');

    const srv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hostName: 'MockR7Host', ports: { https: srv.address().port }, tls: { certSha256: certs.certSha256 } }));
        return;
      }
      if (p === '/api/pairing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ redacted: true, certSha256: certs.certSha256, caTrust: { sha256: certs.certSha256, android: [], ios: [] } }));
        return;
      }
      if (p === '/api/telemetry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stages: {} }));
        return;
      }
      if (p === '/mobile' || p.startsWith('/mobile/') || p === '/win' || p.startsWith('/win/') || p.startsWith('/shared/')) {
        const isMob = p === '/mobile' || p.startsWith('/mobile/');
        const isWin = p === '/win' || p.startsWith('/win/');
        const baseDir = isMob ? mobDir : isWin ? winDir : sharedDir;
        const prefix = isMob ? '/mobile' : isWin ? '/win' : '/shared';
        let rel = p.slice(prefix.length).replace(/^\/+/, '') || 'index.html';
        const fp = path.join(baseDir, rel);
        if (!fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
        const ext = path.extname(fp);
        const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : ext === '.svg' ? 'image/svg+xml' : 'application/json';
        res.writeHead(200, { 'Content-Type': ct });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: srv, path: '/ws' });
    let activeWs = null;
    let validAuthCount = 0;
    wss.on('connection', (ws) => {
      activeWs = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          if (msg.pin !== '123456') {
            ws.send(JSON.stringify({ type: 'auth_error', code: 'ERR_INVALID_PIN', message: 'Wrong PIN' }));
            ws.close(4001, 'Wrong PIN');
            return;
          }
          validAuthCount += 1;
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: `tok-r7-2-${validAuthCount}`,
            hostId: 'h-r7-2',
            hostName: 'MockR7Host',
            mediaTransport: 'wss',
            displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, primary: true }],
            presets: [{ id: 'balanced', label: 'Balanced' }],
          }));
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let browser = null;
    try {
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors'],
      });

      // 1. Mobile PWA post-disconnect wrong-PIN submit -> preserves "Wrong PIN" & Reconnect recovers
      const mobCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const mobPage = await mobCtx.newPage();
      const mobErrors = [];
      mobPage.on('pageerror', (e) => mobErrors.push(e.message));

      await mobPage.goto(`https://127.0.0.1:${port}/mobile`, { waitUntil: 'networkidle' });
      await mobPage.fill('[data-testid="pairing-input"]', '123456');
      await mobPage.click('[data-testid="btn-pair-connect"]');
      await mobPage.waitForFunction(() => window.__campusMobileApp?.getState()?.authenticated === true, null, { timeout: 8000 });

      activeWs.terminate();
      await mobPage.waitForFunction(
        () =>
          !document.querySelector('[data-testid="pairing-overlay"]')?.hidden &&
          !document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        null,
        { timeout: 8000 }
      );

      await mobPage.fill('[data-testid="pairing-input"]', '999999');
      await mobPage.click('[data-testid="btn-pair-connect"]');
      await mobPage.waitForFunction(
        () => {
          const errEl = document.querySelector('[data-testid="pairing-err"]');
          return errEl && !errEl.hidden && /Wrong PIN/i.test(errEl.textContent || '');
        },
        null,
        { timeout: 8000 }
      );
      // Give ws.onclose (code=4001) a moment to settle and verify it does NOT overwrite "Wrong PIN"
      await mobPage.waitForTimeout(80);
      const mobAfterBadPin = await mobPage.evaluate(() => ({
        err: document.querySelector('[data-testid="pairing-err"]')?.textContent || '',
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
      }));
      assert.equal(mobAfterBadPin.err, 'Wrong PIN');
      assert.equal(mobAfterBadPin.reconnectHidden, false);

      await mobPage.click('[data-testid="reconnect-btn"]');
      await mobPage.waitForFunction(
        () =>
          window.__campusMobileApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="pairing-overlay"]')?.hidden === true,
        null,
        { timeout: 8000 }
      );
      assert.equal(validAuthCount, 2);
      assert.deepEqual(mobErrors, []);
      await mobCtx.close();

      // 2. Win direct-mode post-disconnect wrong-PIN submit -> Reconnect recovers with prior valid credentials
      const winCtx = await browser.newContext({ ignoreHTTPSErrors: true });
      const winPage = await winCtx.newPage();
      const winErrors = [];
      winPage.on('pageerror', (e) => winErrors.push(e.message));

      await winPage.goto(`https://127.0.0.1:${port}/win`, { waitUntil: 'domcontentloaded' });
      await winPage.waitForSelector('[data-testid="connect-dialog"][open]', { timeout: 8000 });
      await winPage.fill('[data-testid="input-host"]', '127.0.0.1');
      await winPage.fill('[data-testid="input-port"]', String(port));
      await winPage.fill('[data-testid="input-pin"]', '123456');
      await winPage.click('[data-testid="connect-btn"]');
      await winPage.waitForFunction(() => window.__campusWinApp?.getState()?.authenticated === true, null, { timeout: 8000 });

      activeWs.terminate();
      await winPage.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === false &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 8000 }
      );

      await winPage.click('[data-testid="btn-connect-modal"]');
      await winPage.fill('[data-testid="input-pin"]', '999999');
      await winPage.click('[data-testid="connect-btn"]');
      await winPage.waitForFunction(
        () => {
          const errEl = document.querySelector('[data-testid="modal-error"]');
          return errEl && !errEl.hidden && /Wrong PIN/i.test(errEl.textContent || '');
        },
        null,
        { timeout: 8000 }
      );
      await winPage.click('[data-testid="btn-modal-cancel"]');
      await winPage.click('[data-testid="reconnect-btn"]');
      await winPage.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 8000 }
      );
      assert.equal(validAuthCount, 4);
      assert.deepEqual(winErrors, []);
      await winCtx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      wss.close();
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('winClient.stop() aborts in-flight connect() awaiting auth_ok or UDP handshake without leaking sockets (GAP-R8-1)', async () => {
    for (const transport of ['wss', 'udp']) {
      const certDir = fs.mkdtempSync(path.join(os.tmpdir(), `t5-r8-1-stop-${transport}-`));
      const certs = ensureLanCerts(['127.0.0.1'], certDir);

      const udpSrv = dgram.createSocket('udp4');
      await new Promise((r) => udpSrv.bind(0, '127.0.0.1', r));
      const hostUdpPort = udpSrv.address().port;
      let udpHelloSeen = false;
      udpSrv.on('message', (msg, rinfo) => {
        if (msg.subarray(0, 4).toString('ascii') === 'CRDP') {
          udpSrv.send(msg, rinfo.port, rinfo.address);
          return;
        }
        const hello = decodeUdpHello(msg);
        if (hello) {
          // Pause UDP handshake indefinitely (never send CRUA) when testing transport='udp'
          udpHelloSeen = true;
        }
      });

      const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
        const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
        if (p === '/api/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tls: { certSha256: certs.certSha256 } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
      const serverSockets = [];
      let authReceived = false;
      remoteWss.on('connection', (ws) => {
        serverSockets.push(ws);
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.type === 'auth') {
            authReceived = true;
            if (transport === 'udp') {
              // Send auth_ok so connect() proceeds to UDP handshake and pauses there
              ws.send(JSON.stringify({
                type: 'auth_ok',
                sessionToken: 'tok-r8-1-udp',
                hostId: 'h-r8-1',
                hostName: 'MockStopHost',
                hostUdpPort,
                mediaTransport: 'udp',
                displays: [],
                presets: [],
              }));
            }
            // When transport === 'wss', intentionally pause before sending auth_ok
          }
        });
      });

      await new Promise((r) => httpsServer.listen(0, '127.0.0.1', r));
      const hostPort = httpsServer.address().port;

      const winClient = createWinClient({
        allowLoopback: true,
        headless: true,
        localPort: 0,
      });

      try {
        await winClient.start();
        let connectErr = null;
        const connectP = winClient.connect({
          host: '127.0.0.1',
          port: hostPort,
          udpPort: hostUdpPort,
          pin: '123456',
          certSha256: certs.certSha256,
          caPem: certs.caCertPem,
          transport,
        }).catch((err) => {
          connectErr = err;
        });

        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 5000;
          const check = setInterval(() => {
            const ready = transport === 'wss' ? authReceived : udpHelloSeen;
            if (ready) {
              clearInterval(check);
              resolve();
            } else if (Date.now() > deadline) {
              clearInterval(check);
              reject(new Error(`Timed out waiting for ${transport} connect pause point`));
            }
          }, 10);
        });

        const tStop = Date.now();
        await winClient.stop();
        await connectP;
        const stopElapsed = Date.now() - tStop;
        assert.ok(stopElapsed < 1500, `Expected prompt stop() abort, took ${stopElapsed}ms`);

        // Wait a tick for server socket close propagation
        await new Promise((r) => setTimeout(r, 30));

        const status = winClient.getStatus();
        const serverOpenWsCount = serverSockets.filter((s) => s.readyState === WebSocket.OPEN).length;
        assert.ok(connectErr, 'Expected in-flight connect() to reject when stop() is called');
        assert.equal(connectErr.code, 'ERR_CLIENT_STOPPED');
        assert.equal(status.connected, false);
        assert.equal(status.connecting, false);
        assert.equal(serverOpenWsCount, 0);

        // Subsequent connect() after stop() must also reject with ERR_CLIENT_STOPPED
        await assert.rejects(
          () => winClient.connect({ host: '127.0.0.1', port: hostPort, pin: '123456' }),
          (err) => err.code === 'ERR_CLIENT_STOPPED'
        );
      } finally {
        await winClient.stop().catch(() => {});
        remoteWss.close();
        httpsServer.closeAllConnections?.();
        await new Promise((r) => httpsServer.close(() => r()));
        await new Promise((r) => udpSrv.close(() => r()));
        fs.rmSync(certDir, { recursive: true, force: true });
      }
    }
  });

  it('win_app direct-mode invalid port 99999 + Cancel reconciles disconnected UI & Reconnect recovers, and StreamClient wraps sync WebSocket throw (GAP-R8-2)', { timeout: 60000 }, async () => {
    // 1. Unit check: StreamClient.connect() handles synchronous WebSocket URL/constructor failure cleanly
    {
      const origWs = globalThis.WebSocket;
      let errorEvents = 0;
      let closeEvents = 0;
      globalThis.WebSocket = class {
        constructor() {
          throw new Error('DOMException: invalid URL');
        }
      };
      try {
        const fakeCanvas = { width: 1280, height: 720, getContext: () => null };
        const sc = new StreamClient({
          canvas: fakeCanvas,
          onError: () => { errorEvents += 1; },
          onClose: () => { closeEvents += 1; },
        });
        await assert.rejects(() => sc.connect({ wsUrl: 'wss://127.0.0.1:99999/ws', pin: '123456' }));
        assert.equal(sc.connected, false);
        assert.equal(sc.authenticated, false);
        assert.equal(errorEvents, 1);
        assert.equal(closeEvents, 1);
      } finally {
        globalThis.WebSocket = origWs;
      }
    }

    // 2. Headless Edge check on win_app direct mode
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-r8-2-direct-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const winDir = path.join(REPO_ROOT, 'client-win');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');

    const srv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, network: { validNics: [] } }));
        return;
      }
      if (p === '/api/telemetry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stages: {} }));
        return;
      }
      if (p === '/win' || p.startsWith('/win/') || p.startsWith('/shared/')) {
        const isWin = p === '/win' || p.startsWith('/win/');
        const baseDir = isWin ? winDir : sharedDir;
        const prefix = isWin ? '/win' : '/shared';
        let rel = p.slice(prefix.length).replace(/^\/+/, '') || 'index.html';
        const fp = path.join(baseDir, rel);
        if (!fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
        const ext = path.extname(fp);
        const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : 'application/json';
        res.writeHead(200, { 'Content-Type': ct });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: srv, path: '/ws' });
    let authCount = 0;
    wss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          authCount += 1;
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: `tok-r8-2-${authCount}`,
            hostId: 'h-r8-2',
            hostName: 'MockDirectHost',
            mediaTransport: 'wss',
            displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, primary: true }],
            presets: [{ id: 'balanced', label: 'Balanced' }],
          }));
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let browser = null;
    try {
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors'],
      });
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));

      await page.goto(`https://127.0.0.1:${port}/win`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="connect-dialog"][open]', { timeout: 8000 });
      await page.fill('[data-testid="input-host"]', '127.0.0.1');
      await page.fill('[data-testid="input-port"]', String(port));
      await page.fill('[data-testid="input-pin"]', '123456');
      await page.click('[data-testid="connect-btn"]');
      await page.waitForFunction(() => window.__campusWinApp?.getState()?.authenticated === true, null, { timeout: 8000 });

      // Open Connect modal while connected, submit invalid port 99999, then Cancel
      await page.click('[data-testid="btn-connect-modal"]');
      await page.fill('[data-testid="input-host"]', '127.0.0.1');
      await page.fill('[data-testid="input-port"]', '99999');
      await page.fill('[data-testid="input-pin"]', '123456');
      await page.click('[data-testid="connect-btn"]');

      await page.waitForFunction(
        () => {
          const errEl = document.querySelector('[data-testid="modal-error"]');
          return errEl && !errEl.hidden && (errEl.textContent || '').trim().length > 0;
        },
        null,
        { timeout: 8000 }
      );
      await page.click('[data-testid="btn-modal-cancel"]');

      await page.waitForFunction(
        () =>
          !document.querySelector('[data-testid="connect-dialog"]')?.open &&
          window.__campusWinApp?.getState()?.authenticated === false &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'false' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 8000 }
      );

      const afterCancel = await page.evaluate(() => ({
        authenticated: window.__campusWinApp.getState().authenticated,
        connDot: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
      }));
      assert.equal(afterCancel.authenticated, false);
      assert.equal(afterCancel.connDot, 'false');
      assert.equal(afterCancel.transportPill, 'Disconnected');
      assert.equal(afterCancel.reconnectHidden, false);
      assert.equal(afterCancel.disconnectHidden, true);

      // Reconnect button recovers cleanly
      await page.click('[data-testid="reconnect-btn"]');
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 8000 }
      );
      assert.equal(authCount, 2);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      wss.close();
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('win_app direct-mode stalled connect() + Cancel aborts pending connect, reconciles disconnected UI, ignores late auth_ok, and preserves Reconnect (GAP-R9-2)', { timeout: 60000 }, async () => {
    const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');
    assert.ok(browserExe, 'Edge or Chrome executable required');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-r9-2-cancel-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const winDir = path.join(REPO_ROOT, 'client-win');
    const sharedDir = path.join(REPO_ROOT, 'client-shared');

    const srv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const p = new URL(req.url || '/', 'https://127.0.0.1').pathname;
      if (p === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, network: { validNics: [] } }));
        return;
      }
      if (p === '/api/telemetry') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stages: {} }));
        return;
      }
      if (p === '/win' || p.startsWith('/win/') || p.startsWith('/shared/')) {
        const isWin = p === '/win' || p.startsWith('/win/');
        const baseDir = isWin ? winDir : sharedDir;
        const prefix = isWin ? '/win' : '/shared';
        let rel = p.slice(prefix.length).replace(/^\/+/, '') || 'index.html';
        const fp = path.join(baseDir, rel);
        if (!fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
        const ext = path.extname(fp);
        const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : 'application/json';
        res.writeHead(200, { 'Content-Type': ct });
        fs.createReadStream(fp).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: srv, path: '/ws' });
    let stallMode = false;
    let stalledWs = null;
    let stalledAuthSeen = false;
    let authCount = 0;
    wss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth') {
          if (stallMode) {
            stalledWs = ws;
            stalledAuthSeen = true;
            return;
          }
          authCount += 1;
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: `tok-r9-2-${authCount}`,
            hostId: 'h-r9-2',
            hostName: 'MockDirectHost',
            mediaTransport: 'wss',
            displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, primary: true }],
            presets: [{ id: 'balanced', label: 'Balanced' }],
          }));
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let browser = null;
    try {
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors'],
      });
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));

      await page.goto(`https://127.0.0.1:${port}/win`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="connect-dialog"][open]', { timeout: 10000 });
      await page.fill('[data-testid="input-host"]', '127.0.0.1');
      await page.fill('[data-testid="input-port"]', String(port));
      await page.fill('[data-testid="input-pin"]', '123456');
      await page.click('[data-testid="connect-btn"]');
      await page.waitForFunction(() => window.__campusWinApp?.getState()?.authenticated === true, null, { timeout: 10000 });

      // Switch server to stalled mode, open modal, submit Connect while in flight
      stallMode = true;
      await page.click('[data-testid="btn-connect-modal"]');
      await page.fill('[data-testid="input-host"]', '127.0.0.1');
      await page.fill('[data-testid="input-port"]', String(port));
      await page.fill('[data-testid="input-pin"]', '123456');
      await page.click('[data-testid="connect-btn"]');

      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const check = setInterval(() => {
          if (stalledAuthSeen) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for stalled auth request'));
          }
        }, 10);
      });

      // Even while in flight, topbar must already reflect disconnected state
      const snapInFlight = await page.evaluate(() => ({
        authenticated: window.__campusWinApp.getState().authenticated,
        connDot: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
      }));
      assert.equal(snapInFlight.authenticated, false);
      assert.equal(snapInFlight.connDot, 'false');
      assert.equal(snapInFlight.transportPill, 'Disconnected');

      // Click Cancel while connect() is still pending
      await page.click('[data-testid="btn-modal-cancel"]');
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-testid="connect-dialog"]')?.open &&
          window.__campusWinApp?.getState()?.authenticated === false &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'false' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === false,
        null,
        { timeout: 5000 }
      );

      // Even if stalled server attempts late auth_ok, it must be ignored
      if (stalledWs && stalledWs.readyState === WebSocket.OPEN) {
        stalledWs.send(JSON.stringify({
          type: 'auth_ok',
          sessionToken: 'tok-late-ignored',
          hostId: 'h-r9-2',
          hostName: 'MockDirectHost',
          mediaTransport: 'wss',
          displays: [],
          presets: [],
        }));
      }
      await page.waitForTimeout(100);

      const snapAfterCancel = await page.evaluate(() => ({
        authenticated: window.__campusWinApp.getState().authenticated,
        connected: window.__campusWinApp.getState().connected,
        dialogOpen: Boolean(document.querySelector('[data-testid="connect-dialog"]')?.open),
        connDot: document.querySelector('[data-testid="conn-dot"]')?.dataset.connected,
        transportPill: document.querySelector('[data-testid="transport-pill"]')?.textContent,
        reconnectHidden: document.querySelector('[data-testid="reconnect-btn"]')?.hidden,
        disconnectHidden: document.querySelector('[data-testid="btn-disconnect"]')?.hidden,
      }));
      assert.equal(snapAfterCancel.authenticated, false);
      assert.equal(snapAfterCancel.connected, false);
      assert.equal(snapAfterCancel.dialogOpen, false);
      assert.equal(snapAfterCancel.connDot, 'false');
      assert.equal(snapAfterCancel.transportPill, 'Disconnected');
      assert.equal(snapAfterCancel.reconnectHidden, false);
      assert.equal(snapAfterCancel.disconnectHidden, true);

      // Reconnect recovers cleanly once server is healthy
      stallMode = false;
      await page.click('[data-testid="reconnect-btn"]');
      await page.waitForFunction(
        () =>
          window.__campusWinApp?.getState()?.authenticated === true &&
          document.querySelector('[data-testid="conn-dot"]')?.dataset.connected === 'true' &&
          document.querySelector('[data-testid="reconnect-btn"]')?.hidden === true,
        null,
        { timeout: 10000 }
      );
      assert.equal(authCount, 2);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      wss.close();
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });
});
