import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { createWinClient, discoverLocalBrowser } from '../../client-win/win_client.js';

const execFileAsync = promisify(execFile);

async function countFfmpegProcesses() {
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', '(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Measure-Object).Count'],
      { windowsHide: true, timeout: 4000 }
    );
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

async function sampleCanvasNonBlank(page, selector = '#remote-canvas') {
  return page.evaluate((sel) => {
    const c = document.querySelector(sel);
    if (!c || c.width === 0 || c.height === 0) return { nonBlank: false, width: 0, height: 0 };
    const tmp = document.createElement('canvas');
    tmp.width = 64;
    tmp.height = 36;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(c, 0, 0, 64, 36);
    const data = ctx.getImageData(0, 0, 64, 36).data;
    let nonZero = 0;
    let minVal = 255;
    let maxVal = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (lum > 1) nonZero += 1;
      if (lum < minVal) minVal = lum;
      if (lum > maxVal) maxVal = lum;
    }
    return {
      nonBlank: nonZero > 10 && maxVal - minVal > 15,
      width: c.width,
      height: c.height,
      nonZero,
      contrast: maxVal - minVal,
    };
  }, selector);
}

describe('M4 E2E Headless Browser Integration (Edge WebCodecs Win + Mobile PWA)', () => {
  const browserExe = discoverLocalBrowser('edge') || discoverLocalBrowser('chrome');

  it('Windows Desktop Client renders WebCodecs frames (UDP & WSS), switches presets, syncs clipboard, and releases keys on Ctrl+Alt+Shift+Q', { timeout: 60000 }, async () => {
    assert.ok(browserExe, 'Preinstalled Edge or Chrome executable is required');
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-e2e-win-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '223344',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      certDir,
      enableMdns: false,
    });

    let winClient = null;
    let winClientWss = null;
    let browser = null;

    try {
      const info = await daemon.start();
      winClient = createWinClient({
        uri: info.uri,
        allowLoopback: true,
        headless: true,
        localPort: 0,
        transport: 'udp',
      });
      const started = await winClient.start();

      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-sync',
          '--autoplay-policy=no-user-gesture-required',
          '--ignore-certificate-errors',
        ],
      });

      const pageErrors = [];
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(started.localUrl, { waitUntil: 'domcontentloaded' });

      // Wait until WebCodecs renders frames onto canvas
      await page.waitForFunction(
        () => {
          const st = window.__campusWinApp?.getState();
          return st && st.authenticated && st.metrics.framesRendered >= 5;
        },
        null,
        { timeout: 15000 }
      );

      const state1 = await page.evaluate(() => ({
        isSecureContext: window.isSecureContext,
        app: window.__campusWinApp.getState(),
        transportText: document.querySelector('[data-testid="transport-pill"]')?.textContent,
        nicCount: document.querySelectorAll('[data-testid="nic-select"] option').length,
      }));
      assert.equal(state1.isSecureContext, true);
      assert.equal(state1.app.metrics.decodeErrors, 0);
      assert.equal(state1.app.metrics.decoderMode === 'annexb' || state1.app.metrics.decoderMode === 'avcc', true);
      assert.match(state1.transportText, /UDP Pinned/);
      assert.ok(state1.nicCount >= 1);

      const px1 = await sampleCanvasNonBlank(page);
      assert.equal(px1.nonBlank, true, `Expected non-blank decoded canvas, got ${JSON.stringify(px1)}`);
      assert.equal(px1.width, 1280);
      assert.equal(px1.height, 720);

      // Switch preset smooth -> balanced and verify canvas updates to 1920x1080
      await page.selectOption('[data-testid="preset-select"]', 'balanced');
      await page.waitForFunction(
        () => {
          const c = document.querySelector('#remote-canvas');
          const st = window.__campusWinApp?.getState();
          return c && c.width === 1920 && c.height === 1080 && st.metrics.decodeErrors === 0;
        },
        null,
        { timeout: 15000 }
      );

      // Clipboard roundtrip via UI
      await page.click('[data-testid="btn-clipboard-toggle"]');
      const clipPayload = `CampusM4-Clip-${Date.now()}`;
      await page.fill('[data-testid="clipboard-text"]', clipPayload);
      await page.click('[data-testid="btn-clip-push"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="clipboard-msg"]')?.textContent?.includes('Pushed'),
        null,
        { timeout: 5000 }
      );
      await page.fill('[data-testid="clipboard-text"]', '');
      await page.click('[data-testid="btn-clip-pull"]');
      await page.waitForFunction(
        (expected) => document.querySelector('[data-testid="clipboard-text"]')?.value === expected,
        clipPayload,
        { timeout: 5000 }
      );

      // Click canvas, hold a key, then trigger Ctrl+Alt+Shift+Q escape hatch
      await page.click('#remote-canvas');
      await page.keyboard.down('KeyW');
      const heldBefore = await page.evaluate(() => window.__campusWinApp.getState().pressedCodes);
      assert.ok(heldBefore.includes('KeyW'));

      await page.keyboard.down('ControlLeft');
      await page.keyboard.down('AltLeft');
      await page.keyboard.down('ShiftLeft');
      await page.keyboard.press('KeyQ');
      await page.keyboard.up('ShiftLeft');
      await page.keyboard.up('AltLeft');
      await page.keyboard.up('ControlLeft');

      const afterEscape = await page.evaluate(() => ({
        state: window.__campusWinApp.getState(),
        toastHidden: document.querySelector('[data-testid="win-toast"]')?.hidden,
      }));
      assert.equal(afterEscape.state.hotkeyCaptureEnabled, false);
      assert.equal(afterEscape.state.pressedCodes.length, 0);
      assert.equal(afterEscape.toastHidden, false);

      await context.close();

      // Verify WSS mode through win_client as well
      winClientWss = createWinClient({
        uri: info.uri,
        allowLoopback: true,
        headless: true,
        localPort: 0,
        transport: 'wss',
      });
      const startedWss = await winClientWss.start();
      const ctxWss = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const pageWss = await ctxWss.newPage();
      await pageWss.goto(startedWss.localUrl, { waitUntil: 'domcontentloaded' });
      await pageWss.waitForFunction(
        () => {
          const st = window.__campusWinApp?.getState();
          return st && st.authenticated && st.metrics.framesRendered >= 3;
        },
        null,
        { timeout: 15000 }
      );
      const wssTransportText = await pageWss.textContent('[data-testid="transport-pill"]');
      assert.match(wssTransportText, /WSS Pinned/);
      await ctxWss.close();

      assert.deepEqual(pageErrors, []);
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (winClientWss) await winClientWss.stop().catch(() => {});
      if (winClient) await winClient.stop().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses();
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });

  it('Mobile/Tablet PWA loads manifest/SW, decodes video on touch viewport, and sends touch/trackpad/toolbar/IME events', { timeout: 60000 }, async () => {
    assert.ok(browserExe, 'Preinstalled Edge or Chrome executable is required');
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-e2e-mob-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '556677',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      certDir,
      enableMdns: false,
    });

    let browser = null;

    try {
      const info = await daemon.start();
      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-sync',
          '--autoplay-policy=no-user-gesture-required',
          '--ignore-certificate-errors',
        ],
      });

      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`https://127.0.0.1:${info.httpsPort}/mobile`, { waitUntil: 'domcontentloaded' });

      // Check PWA assets & headers
      const pwaCheck = await page.evaluate(async () => {
        const [mRes, swRes, caRes] = await Promise.all([
          fetch('/mobile/manifest.webmanifest'),
          fetch('/mobile/sw.js'),
          fetch('/ca.crt'),
        ]);
        const manifest = await mRes.json();
        return {
          manifestStatus: mRes.status,
          startUrl: manifest.start_url,
          swStatus: swRes.status,
          swScopeHeader: swRes.headers.get('service-worker-allowed'),
          caStatus: caRes.status,
        };
      });
      assert.equal(pwaCheck.manifestStatus, 200);
      assert.equal(pwaCheck.startUrl, '/mobile/');
      assert.equal(pwaCheck.swStatus, 200);
      assert.equal(pwaCheck.swScopeHeader, '/');
      assert.equal(pwaCheck.caStatus, 200);

      // Attach a real MediaStream track to verify PairingUI.setVisible(false) stops camera tracks on connect
      await page.evaluate(() => {
        const tmp = document.createElement('canvas');
        tmp.width = 16;
        tmp.height = 16;
        const stream = tmp.captureStream(1);
        window.__qrTrack = stream.getTracks()[0];
        const vid = document.querySelector('[data-testid="qr-video"]');
        vid.srcObject = stream;
      });

      // Connect via Pairing UI (loopback auto-populates PIN from /api/pairing, or enter explicitly)
      await page.fill('[data-testid="pairing-input"]', '556677');
      await page.click('[data-testid="btn-pair-connect"]');

      await page.waitForFunction(
        () => {
          const st = window.__campusMobileApp?.getState();
          return st && st.authenticated && st.metrics.framesRendered >= 5;
        },
        null,
        { timeout: 15000 }
      );

      const qrStopped = await page.evaluate(() => ({
        trackState: window.__qrTrack?.readyState,
        hasSrcObject: Boolean(document.querySelector('[data-testid="qr-video"]')?.srcObject),
      }));
      assert.equal(qrStopped.trackState, 'ended');
      assert.equal(qrStopped.hasSrcObject, false);

      const overlayHidden = await page.getAttribute('[data-testid="pairing-overlay"]', 'hidden');
      assert.notEqual(overlayHidden, null);

      const mobPx = await sampleCanvasNonBlank(page);
      assert.equal(mobPx.nonBlank, true, `Expected non-blank mobile canvas, got ${JSON.stringify(mobPx)}`);

      // Intercept outboundWS messages on page briefly to verify Direct Touch, Trackpad, Toolbar, and IME payloads
      await page.evaluate(() => {
        const ws = window.__campusMobileApp.streamClient.ws;
        const origSend = ws.send.bind(ws);
        window.__sentMsgs = [];
        ws.send = (data) => {
          if (typeof data === 'string') window.__sentMsgs.push(JSON.parse(data));
          return origSend(data);
        };
      });

      // 1. Direct Touch tap via TouchController pointer events
      await page.evaluate(() => {
        const tc = window.__campusMobileApp.touchController;
        tc.handlePointerDown({ pointerId: 11, clientX: 195, clientY: 422 });
        tc.handlePointerUp({ pointerId: 11, clientX: 195, clientY: 422 });
      });

      // 2. Toggle Trackpad mode & move
      await page.click('[data-testid="tb-touch-mode"]');
      await page.evaluate(() => {
        const tc = window.__campusMobileApp.touchController;
        tc.handlePointerDown({ pointerId: 12, clientX: 100, clientY: 400 });
        tc.handlePointerMove({ pointerId: 12, clientX: 140, clientY: 420 });
        tc.handlePointerUp({ pointerId: 12, clientX: 140, clientY: 420 });
      });

      // 3. Toolbar quick key (Esc)
      await page.click('[data-testid="tb-key-escape"]');

      // 4. Hidden 16px textarea IME CJK composition
      const cdp = await context.newCDPSession(page);
      await page.click('[data-testid="tb-keyboard"]');
      await cdp.send('Input.insertText', { text: '你好' });

      const sentCheck = await page.evaluate(() => {
        const msgs = window.__sentMsgs || [];
        return {
          hasAbsTap: msgs.some((m) => m.type === 'input_mouse' && m.mode === 'abs' && m.buttons === 1),
          hasRelMove: msgs.some((m) => m.type === 'input_mouse' && m.mode === 'rel' && m.dx > 0),
          hasEscKey: msgs.some((m) => m.type === 'input_key' && m.vk === 0x1b),
          hasImeText: msgs.some((m) => m.type === 'input_key' && m.textUtf8 === '你好'),
        };
      });
      assert.equal(sentCheck.hasAbsTap, true);
      assert.equal(sentCheck.hasRelMove, true);
      assert.equal(sentCheck.hasEscKey, true);
      assert.equal(sentCheck.hasImeText, true);

      assert.deepEqual(pageErrors, []);
      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses();
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });

  it('First-click Enable Audio (Win) and tb-audio (Mobile) unlock suspended AudioContext without muting', { timeout: 60000 }, async () => {
    assert.ok(browserExe, 'Preinstalled Edge or Chrome executable is required');
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-e2e-audio-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '778899',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      certDir,
      enableMdns: false,
    });

    let winClient = null;
    let browser = null;

    try {
      const info = await daemon.start();
      winClient = createWinClient({
        uri: info.uri,
        allowLoopback: true,
        headless: true,
        localPort: 0,
        transport: 'wss',
      });
      const started = await winClient.start();

      browser = await chromium.launch({
        executablePath: browserExe,
        headless: true,
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-sync',
          '--ignore-certificate-errors',
        ],
      });

      const suspendAudioInit = () => {
        const OrigCtx = window.AudioContext || window.webkitAudioContext;
        if (!OrigCtx) return;
        window.AudioContext = class SuspendedAudioContext extends OrigCtx {
          constructor(opts) {
            super(opts);
            this._simSuspended = true;
          }
          get state() {
            return this._simSuspended ? 'suspended' : super.state;
          }
          async resume() {
            this._simSuspended = false;
            await super.resume();
            this.onstatechange?.();
          }
        };
      };

      // 1. Windows Client: Enable Audio -> Audio: ON (muted === false) on first click, Audio: Muted on second
      const winCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await winCtx.addInitScript(suspendAudioInit);
      const winPage = await winCtx.newPage();
      await winPage.goto(started.localUrl, { waitUntil: 'domcontentloaded' });
      await winPage.waitForFunction(
        () => {
          const st = window.__campusWinApp?.getState();
          return st && st.authenticated && st.metrics.audio?.state === 'suspended';
        },
        null,
        { timeout: 15000 }
      );
      assert.equal(await winPage.textContent('[data-testid="btn-audio"]'), 'Enable Audio');

      await winPage.click('[data-testid="btn-audio"]');
      await winPage.waitForFunction(
        () => window.__campusWinApp?.getState()?.metrics?.audio?.state === 'running',
        null,
        { timeout: 5000 }
      );
      const afterWinClick1 = await winPage.evaluate(() => ({
        btnText: document.querySelector('[data-testid="btn-audio"]')?.textContent,
        audio: window.__campusWinApp.getState().metrics.audio,
      }));
      assert.equal(afterWinClick1.audio.muted, false);
      assert.equal(afterWinClick1.btnText, 'Audio: ON');

      await winPage.click('[data-testid="btn-audio"]');
      const afterWinClick2 = await winPage.evaluate(() => ({
        btnText: document.querySelector('[data-testid="btn-audio"]')?.textContent,
        audio: window.__campusWinApp.getState().metrics.audio,
      }));
      assert.equal(afterWinClick2.audio.muted, true);
      assert.equal(afterWinClick2.btnText, 'Audio: Muted');
      await winCtx.close();

      // 2. Mobile Client: tb-audio unlocks suspended AudioContext with muted === false on first click
      const mobCtx = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      await mobCtx.addInitScript(suspendAudioInit);
      const mobPage = await mobCtx.newPage();
      await mobPage.goto(`https://127.0.0.1:${info.httpsPort}/mobile`, { waitUntil: 'domcontentloaded' });
      await mobPage.fill('[data-testid="pairing-input"]', '778899');
      await mobPage.click('[data-testid="btn-pair-connect"]');
      await mobPage.waitForFunction(
        () => {
          const st = window.__campusMobileApp?.getState();
          return st && st.authenticated && st.metrics.audio?.state === 'suspended';
        },
        null,
        { timeout: 15000 }
      );

      await mobPage.click('[data-testid="tb-audio"]');
      await mobPage.waitForFunction(
        () => window.__campusMobileApp?.getState()?.metrics?.audio?.state === 'running',
        null,
        { timeout: 5000 }
      );
      const afterMobClick1 = await mobPage.evaluate(() => window.__campusMobileApp.getState().metrics.audio);
      assert.equal(afterMobClick1.muted, false);

      await mobPage.click('[data-testid="tb-audio"]');
      const afterMobClick2 = await mobPage.evaluate(() => window.__campusMobileApp.getState().metrics.audio);
      assert.equal(afterMobClick2.muted, true);
      await mobCtx.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (winClient) await winClient.stop().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses();
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });
});
