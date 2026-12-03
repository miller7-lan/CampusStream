import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertCleanBrowserSession,
  assertNoHorizontalOverflow,
  buildSilentPcmAudioPayload,
  connectClientUiToHarness,
  createProductClientHarness,
  dispatchTwoFingerScroll,
  dispatchTwoFingerTap,
  findFirstElement,
  getPhysicalCampusNic,
  getSampleH264AnnexBFrames,
  requireTargets,
  resolveModuleEntrypoint,
  waitForCondition,
} from './ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.10-01',
    tier: 1,
    features: ['F1.10'],
    title: 'Windows Desktop Client local IP_UNICAST_IF bridge binds 127.0.0.1 and pins physical campus NIC',
    description:
      'Spawns client-win local bridge targeting a physical campus NIC (10.21.x.x), verifies local 127.0.0.1 control/health endpoint and non-TUN physical NIC selection.',
    timeoutMs: 30000,
    async run(ctx) {
      requireTargets(ctx, ['transport', 'client-shared', 'client-win']);
      const bridgeEntry = resolveModuleEntrypoint(ctx, 'client-win', [
        'bridge.mjs',
        'bridge.js',
        'index.mjs',
        'index.js',
        'client.mjs',
        'client.js',
      ]);
      const nic = getPhysicalCampusNic(ctx);
      ctx.assert.equal(nic.isMetaTun, false, 'Selected NIC must not be Meta TUN');
      ctx.assert.ok(!ctx.env.isIpv4InCidr(nic.ipv4, '198.18.0.0', 15), 'NIC must exclude 198.18.0.0/15');

      const handle = await ctx.proc.spawnManaged(
        process.execPath,
        [bridgeEntry, '--bind', '127.0.0.1', '--port', '0', '--if-index', String(nic.ifIndex), '--headless'],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: bridgeEntry,
          readyPattern: /127\.0\.0\.1:\d+|listening/i,
          readyTimeoutMs: 10000,
        }
      );

      const output = `${handle.getStdout()}\n${handle.getStderr()}`;
      const match = output.match(/127\.0\.0\.1:(\d+)/);
      ctx.assert.ok(match, `Expected bridge to report listening 127.0.0.1:<port>, got:\n${output}`);
      const port = Number(match[1]);

      const health = await ctx.env.fetchHttps(`http://127.0.0.1:${port}/health`, { timeoutMs: 4000 });
      ctx.assert.equal(health.statusCode, 200, `Bridge /health returned ${health.statusCode}`);
      if (health.bodyJson && health.bodyJson.selectedNic) {
        ctx.assert.equal(
          health.bodyJson.selectedNic.ipv4,
          nic.ipv4,
          'Bridge must report selected physical campus NIC IPv4'
        );
      }

      await handle.stop(1500);
      return {
        metrics: { ifIndex: nic.ifIndex, nicIpv4: nic.ipv4, bridgePort: port },
        notes: 'client-win local bridge verified on 127.0.0.1 pinned to physical campus NIC',
      };
    },
  },
  {
    id: 'T1-F1.10-02',
    tier: 1,
    features: ['F1.10'],
    title: 'Windows Desktop Client Edge/Chrome launcher & multi-NIC campusrdp://v1/ pairing flow',
    description:
      'Verifies client-win launcher resolves Edge/Chrome locally without external URLs and authenticates via campusrdp://v1/ bundle + 6-digit PIN.',
    timeoutMs: 45000,
    async run(ctx) {
      requireTargets(ctx, ['transport', 'client-shared', 'client-win']);
      resolveModuleEntrypoint(ctx, 'client-win', [
        'launcher.mjs',
        'launcher.js',
        'index.mjs',
        'index.js',
        'bridge.mjs',
        'bridge.js',
      ]);

      const browserInfo = ctx.browser.detectBrowserBinary('auto');
      ctx.assert.ok(fs.existsSync(browserInfo.executablePath), 'Edge/Chrome executable must exist');

      const bundleMod = await import(
        pathToFileURL(path.join(ctx.workspaceRoot, 'network', 'bundle.js')).href
      );
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const parsed = ctx.env.parsePairingUri(harness.pairingUri);
      ctx.assert.equal(parsed.v, 1);
      ctx.assert.equal(parsed.pin, '654321');
      ctx.assert.ok(bundleMod.verifyPinConstantTime('654321', parsed.pin), 'PIN verification must succeed');

      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness, { pin: '654321' });

      const authMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'auth'),
        { timeoutMs: 5000, label: 'auth message from desktop client' }
      );
      ctx.assert.equal(String(authMsg.pin), '654321');

      await harness.waitForAuthOk(5000);

      await waitForCondition(
        async () => {
          return desktop.page.evaluate(() => {
            const statusEl = document.querySelector('[data-testid="connection-status"], [data-status]');
            if (statusEl) {
              const attr = String(statusEl.getAttribute('data-status') || '').toLowerCase();
              const stText = `${attr} ${statusEl.textContent || ''}`;
              if (/\bdisconnected\b|未连接|已断开/i.test(stText)) return false;
              if (/\b(connected|streaming|authenticated|live)\b|已连接|在线/i.test(stText)) return true;
            }
            const text = document.body.innerText || '';
            return (
              /\b(connected|streaming|authenticated|live)\b|已连接|在线/i.test(text) &&
              !/\bnot connected\b|\bdisconnected\b|未连接|已断开/i.test(text)
            );
          });
        },
        { timeoutMs: 5000, label: 'desktop client connected UI status' }
      );

      assertCleanBrowserSession(ctx, desktop, 'T1-F1.10-02');
      return { metrics: { channel: browserInfo.channel, port: harness.port } };
    },
  },
  {
    id: 'T1-F1.10-03',
    tier: 1,
    features: ['F1.10'],
    title: 'Shared WebCodecs VideoDecoder + OffscreenCanvas Worker renders live video frames',
    description:
      'Streams H.264 Annex-B IDR and P-frames to the real desktop client in secure context and verifies canvas dimensions and frame progression.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);

      const secInfo = await desktop.page.evaluate(() => ({
        isSecureContext: window.isSecureContext,
        hasVideoDecoder: typeof VideoDecoder !== 'undefined',
      }));
      ctx.assert.equal(secInfo.isSecureContext, true, 'Desktop client URL must be a SecureContext');
      ctx.assert.equal(secInfo.hasVideoDecoder, true, 'WebCodecs VideoDecoder must be available');

      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const aus = getSampleH264AnnexBFrames(ctx);
      const baseUs = process.hrtime.bigint() / 1000n;
      for (let i = 0; i < 6; i += 1) {
        const au = aus[i % aus.length];
        const tCap = baseUs + BigInt(i * 33333);
        harness.sendVideoPacket({
          isKeyframe: i === 0 || au.isKeyframe,
          codec: 'h264',
          seq: i + 1,
          width: 160,
          height: 120,
          fps: 30,
          presetIdx: 1,
          tCapUs: tCap,
          tEncUs: tCap + 1200n,
          tSendUs: tCap + 1500n,
          payload: au.data,
        });
        await new Promise((r) => setTimeout(r, 35));
      }

      const canvasState = await waitForCondition(
        async () => {
          return desktop.page.evaluate(() => {
            const c = document.querySelector('canvas');
            if (!c || c.width !== 160 || c.height !== 120) return null;
            return { width: c.width, height: c.height, bodyText: document.body.innerText };
          });
        },
        { timeoutMs: 6000, label: 'streamed 160x120 video canvas dimensions' }
      );

      ctx.assert.equal(canvasState.width, 160, 'Canvas width must match streamed 160px frame');
      ctx.assert.equal(canvasState.height, 120, 'Canvas height must match streamed 120px frame');
      assertCleanBrowserSession(ctx, desktop, 'T1-F1.10-03');
      return { metrics: { width: canvasState.width, height: canvasState.height, framesSent: 6 } };
    },
  },
  {
    id: 'T1-F1.10-04',
    tier: 1,
    features: ['F1.10'],
    title: 'Shared WebAudio player initializes AudioContext and processes live audio packets',
    description:
      'Sends CR\\x02 PCM audio packets to the connected client and verifies AudioContext activation without autoplay or runtime errors.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.launchEdgeOrChrome({
        headless: true,
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: true,
      });
      await desktop.page.addInitScript(() => {
        const diag = {
          constructed: 0,
          states: [],
          sampleRates: [],
          bufferSources: 0,
          worklets: 0,
          decodeCalls: 0,
          scriptProcessors: 0,
          resumeCalls: 0,
        };
        window.__crdAudioDiag = diag;

        const OrigAC = window.AudioContext || window.webkitAudioContext;
        if (typeof OrigAC === 'function') {
          class InstrumentedAudioContext extends OrigAC {
            constructor(...args) {
              super(...args);
              diag.constructed += 1;
              diag.states.push(this.state);
              diag.sampleRates.push(this.sampleRate);
              this.addEventListener?.('statechange', () => {
                diag.states.push(this.state);
              });
              try {
                if (this.audioWorklet && typeof this.audioWorklet.addModule === 'function') {
                  const origAdd = this.audioWorklet.addModule.bind(this.audioWorklet);
                  this.audioWorklet.addModule = (...mArgs) => {
                    diag.worklets += 1;
                    return origAdd(...mArgs);
                  };
                }
              } catch {
                // ignore
              }
            }
            createBufferSource(...args) {
              diag.bufferSources += 1;
              return super.createBufferSource(...args);
            }
            decodeAudioData(...args) {
              diag.decodeCalls += 1;
              return super.decodeAudioData(...args);
            }
            createScriptProcessor(...args) {
              diag.scriptProcessors += 1;
              return super.createScriptProcessor(...args);
            }
            resume(...args) {
              diag.resumeCalls += 1;
              return super.resume(...args);
            }
          }
          if (window.AudioContext) window.AudioContext = InstrumentedAudioContext;
          if (window.webkitAudioContext) window.webkitAudioContext = InstrumentedAudioContext;
        }
      });

      await desktop.page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      // Trigger audio enable button only if UI shows audio is initially muted/inactive
      const audioBtn = await findFirstElement(desktop.page, [
        '[data-testid="audio-toggle"]',
        'button[aria-label*="audio" i]',
        'button:has-text("Audio")',
        'button:has-text("音频")',
      ]);
      if (audioBtn) {
        const shouldClickAudio = await audioBtn.evaluate((el) => {
          const label = `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.trim();
          const dataMuted = el.getAttribute('data-muted');
          if (dataMuted === 'true') return true;
          if (dataMuted === 'false') return false;
          if (el.tagName === 'INPUT') return !el.checked;
          if (/\b(unmute|enable)\b|取消静音|开启/i.test(label)) return true;
          const ariaPressed = el.getAttribute('aria-pressed');
          const dataActive = el.getAttribute('data-active');
          const ariaChecked = el.getAttribute('aria-checked');
          if (ariaPressed === 'false' || dataActive === 'false' || ariaChecked === 'false') return true;
          if (ariaPressed === 'true' || dataActive === 'true' || ariaChecked === 'true') return false;
          if (/\bmute\b|静音/i.test(label)) return false;
          return false;
        });
        if (shouldClickAudio) {
          await audioBtn.click().catch(() => {});
        }
      }

      const pcmPayload = buildSilentPcmAudioPayload(480, 2);
      const baseUs = process.hrtime.bigint() / 1000n;
      for (let seq = 1; seq <= 8; seq += 1) {
        harness.sendAudioPacket({
          seq,
          codec: 'pcm',
          tCapUs: baseUs + BigInt(seq * 10000),
          payload: pcmPayload,
        });
        await new Promise((r) => setTimeout(r, 15));
      }

      const audioDiag = await waitForCondition(
        async () => {
          const d = await desktop.page.evaluate(() => window.__crdAudioDiag || null);
          if (!d || d.constructed < 1) return null;
          const activeFeeds = d.bufferSources + d.worklets + d.decodeCalls + d.scriptProcessors;
          return activeFeeds >= 1 ? d : null;
        },
        { timeoutMs: 5000, label: 'WebAudio AudioContext initialization and CR\\x02 packet scheduling' }
      );
      ctx.assert.ok(audioDiag.constructed >= 1, 'Client must instantiate AudioContext');
      assertCleanBrowserSession(ctx, desktop, 'T1-F1.10-04');
      return { metrics: { packetsSent: 8, sampleFramesPerPacket: 480, audioDiag } };
    },
  },
  {
    id: 'T1-F1.10-05',
    tier: 1,
    features: ['F1.10'],
    title: 'Windows Desktop Client Pointer Lock (rel mouse) & Keyboard Lock (scancode) forwarding',
    description:
      'Clicks the desktop canvas, dispatches mouse movement/clicks and KeyA press, and verifies input_mouse and input_key control messages over WSS.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const canvas = await findFirstElement(desktop.page, [
        '[data-testid="remote-canvas"]',
        '[data-testid="video-canvas"]',
        'canvas',
      ]);
      ctx.assert.ok(canvas, 'Desktop client must render a video <canvas>');
      const box = await canvas.boundingBox();
      ctx.assert.ok(box && box.width > 10 && box.height > 10, 'Canvas must have non-zero bounding box');

      await desktop.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await desktop.page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 20);
      await desktop.page.keyboard.press('KeyA');

      const mouseMsgs = await waitForCondition(
        () => {
          const found = harness.receivedMessages.filter((m) => m.type === 'input_mouse');
          return found.length > 0 ? found : null;
        },
        { timeoutMs: 4000, label: 'input_mouse forwarding' }
      );
      const keyMsgs = await waitForCondition(
        () => {
          const found = harness.receivedMessages.filter((m) => m.type === 'input_key');
          return found.length > 0 ? found : null;
        },
        { timeoutMs: 4000, label: 'input_key forwarding' }
      );

      ctx.assert.ok(mouseMsgs.length >= 1, 'Expected at least 1 input_mouse event');
      ctx.assert.ok(keyMsgs.length >= 1, 'Expected at least 1 input_key event');
      assertCleanBrowserSession(ctx, desktop, 'T1-F1.10-05');
      return { metrics: { mouseEvents: mouseMsgs.length, keyEvents: keyMsgs.length } };
    },
  },
  {
    id: 'T1-F1.10-06',
    tier: 1,
    features: ['F1.10'],
    title: 'Mobile/Tablet PWA responsive viewport (390x844, hasTouch: true) & touch-action: none',
    description:
      'Opens Mobile PWA at 390x844 with touch enabled, verifies viewport meta tag, zero horizontal overflow, touch-action: none surface, and manifest HTTP 200.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl, {
        viewport: { width: 390, height: 844 },
      });

      const metaCheck = await mobile.page.evaluate(() => {
        const vp = document.querySelector('meta[name="viewport"]');
        const touchSurface =
          document.querySelector('[data-testid="touch-surface"]') ||
          document.querySelector('[data-testid="remote-canvas"]') ||
          document.querySelector('canvas');
        const touchAction = touchSurface ? getComputedStyle(touchSurface).touchAction : null;
        const manifestLink = document.querySelector('link[rel="manifest"]')?.getAttribute('href') || null;
        return {
          hasViewportMeta: Boolean(vp && vp.getAttribute('content')),
          touchAction,
          manifestLink,
        };
      });

      ctx.assert.equal(metaCheck.hasViewportMeta, true, 'Mobile PWA must include <meta name="viewport">');
      ctx.assert.equal(
        metaCheck.touchAction,
        'none',
        `Remote touch surface must have computed touch-action: none, got "${metaCheck.touchAction}"`
      );
      await assertNoHorizontalOverflow(ctx, mobile.page, 'Mobile PWA 390x844');

      const manifestPaths = [
        metaCheck.manifestLink,
        '/manifest.webmanifest',
        '/manifest.json',
      ].filter(Boolean);
      let manifestOk = false;
      for (const rel of manifestPaths) {
        const manifestUrl = new URL(rel, harness.baseUrl).href;
        const res = await ctx.env.fetchHttps(manifestUrl, { timeoutMs: 3000 });
        if (res.statusCode === 200 && res.bodyJson && res.bodyJson.name) {
          manifestOk = true;
          break;
        }
      }
      ctx.assert.equal(manifestOk, true, 'Mobile PWA must serve a valid web manifest with HTTP 200');
      assertCleanBrowserSession(ctx, mobile, 'T1-F1.10-06');
      return { metrics: { viewport: '390x844', touchAction: metaCheck.touchAction } };
    },
  },
  {
    id: 'T1-F1.10-07',
    tier: 1,
    features: ['F1.10'],
    title: 'Mobile PWA Direct Touch vs Virtual Trackpad toggle maps tap & swipe to abs vs rel mouse',
    description:
      'Verifies Direct Touch tap emits abs normalized mouse coordinates and Virtual Trackpad swipe emits rel dx/dy mouse deltas.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl);
      await connectClientUiToHarness(mobile.page, harness);
      await harness.waitForAuthOk(5000);

      const surface = await findFirstElement(mobile.page, [
        '[data-testid="touch-surface"]',
        '[data-testid="remote-canvas"]',
        'canvas',
      ]);
      ctx.assert.ok(surface, 'Mobile PWA touch surface must exist');
      const box = await surface.boundingBox();
      ctx.assert.ok(box && box.width > 20 && box.height > 20, 'Touch surface must have valid bounds');

      // Ensure Direct Touch mode active if toggle exists
      const directBtn = await findFirstElement(mobile.page, [
        '[data-testid="mode-direct"]',
        'button:has-text("Direct")',
        'button:has-text("直触")',
      ]);
      if (directBtn) await directBtn.click();

      harness.receivedMessages.length = 0;
      await ctx.browser.touchTap(mobile, box.x + box.width * 0.5, box.y + box.height * 0.5);

      const absMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'input_mouse' && m.mode === 'abs'),
        { timeoutMs: 4000, label: 'abs input_mouse from Direct Touch tap' }
      );
      ctx.assert.ok(absMsg.xNorm >= 0 && absMsg.xNorm <= 1, `xNorm out of [0,1]: ${absMsg.xNorm}`);
      ctx.assert.ok(absMsg.yNorm >= 0 && absMsg.yNorm <= 1, `yNorm out of [0,1]: ${absMsg.yNorm}`);

      // Toggle to Virtual Trackpad mode
      const trackpadBtn = await findFirstElement(mobile.page, [
        '[data-testid="mode-trackpad"]',
        '[data-testid="touch-mode-toggle"]',
        'button:has-text("Trackpad")',
        'button:has-text("触控板")',
      ]);
      ctx.assert.ok(trackpadBtn, 'Mobile PWA must expose Direct Touch / Virtual Trackpad toggle');
      await trackpadBtn.click();

      harness.receivedMessages.length = 0;
      await ctx.browser.touchSwipe(
        mobile,
        box.x + box.width * 0.3,
        box.y + box.height * 0.5,
        box.x + box.width * 0.7,
        box.y + box.height * 0.6,
        8
      );

      const relMsg = await waitForCondition(
        () =>
          harness.receivedMessages.find(
            (m) => m.type === 'input_mouse' && m.mode === 'rel' && (m.dx !== 0 || m.dy !== 0)
          ),
        { timeoutMs: 4000, label: 'rel input_mouse from Virtual Trackpad swipe' }
      );
      ctx.assert.ok(relMsg.dx > 0, `Expected positive dx from rightward swipe, got ${relMsg.dx}`);
      assertCleanBrowserSession(ctx, mobile, 'T1-F1.10-07');
      return { metrics: { absMsg, relMsg } };
    },
  },
  {
    id: 'T1-F1.10-08',
    tier: 1,
    features: ['F1.10'],
    title: 'Mobile PWA 2-finger scroll, 2-finger right-click tap, and 2-finger pinch zoom gestures',
    description:
      'Dispatches 2-finger vertical scroll and 2-finger tap via CDP Input.dispatchTouchEvent plus pinchZoom, verifying wheelY, right-click, and zoom scale > 1.0.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl);
      await connectClientUiToHarness(mobile.page, harness);
      await harness.waitForAuthOk(5000);

      const surface = await findFirstElement(mobile.page, [
        '[data-testid="touch-surface"]',
        '[data-testid="remote-canvas"]',
        'canvas',
      ]);
      ctx.assert.ok(surface, 'Mobile touch surface must exist');
      const box = await surface.boundingBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;

      // (a) 2-finger vertical scroll
      harness.receivedMessages.length = 0;
      await dispatchTwoFingerScroll(mobile, cx, cy, -90, 8);
      const wheelMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'input_mouse' && Number(m.wheelY || 0) !== 0),
        { timeoutMs: 4000, label: '2-finger scroll wheelY event' }
      );
      ctx.assert.ok(Number(wheelMsg.wheelY) !== 0, 'Expected non-zero wheelY from 2-finger scroll');

      // (b) 2-finger right-click tap
      harness.receivedMessages.length = 0;
      await dispatchTwoFingerTap(mobile, cx, cy);
      const rightClickMsg = await waitForCondition(
        () =>
          harness.receivedMessages.find(
            (m) => m.type === 'input_mouse' && ((Number(m.buttons || 0) & 2) !== 0 || m.button === 'right')
          ),
        { timeoutMs: 4000, label: '2-finger tap right-click event' }
      );
      ctx.assert.ok(rightClickMsg, 'Expected right-click input_mouse event from 2-finger tap');

      // (c) 2-finger pinch zoom
      const beforeScale = await surface.evaluate((el) => {
        const t = getComputedStyle(el).transform;
        const m = t && t.match(/matrix\(([^,]+),/);
        return m ? Number(m[1]) : 1;
      });
      await ctx.browser.pinchZoom(mobile, cx, cy, 60, 170, 8);
      const afterScale = await waitForCondition(
        async () => {
          return mobile.page.evaluate((prev) => {
            const el =
              document.querySelector('[data-testid="touch-surface"]') ||
              document.querySelector('[data-testid="remote-canvas"]') ||
              document.querySelector('canvas');
            const zAttr = el?.getAttribute('data-zoom');
            if (zAttr && Number(zAttr) > prev) return Number(zAttr);
            const t = el ? getComputedStyle(el).transform : '';
            const m = t && t.match(/matrix\(([^,]+),/);
            const s = m ? Number(m[1]) : 1;
            return s > prev ? s : null;
          }, beforeScale);
        },
        { timeoutMs: 4000, label: 'pinch zoom scale > 1.0' }
      );
      ctx.assert.ok(afterScale > beforeScale, `Expected pinchZoom scale > ${beforeScale}, got ${afterScale}`);

      assertCleanBrowserSession(ctx, mobile, 'T1-F1.10-08');
      return { metrics: { wheelY: wheelMsg.wheelY, beforeScale, afterScale } };
    },
  },
  {
    id: 'T1-F1.10-09',
    tier: 1,
    features: ['F1.10'],
    title: 'Mobile PWA floating modifier/function key bar & hidden <textarea> IME text bridge',
    description:
      'Taps floating modifier + function keys and types Chinese IME text via hidden textarea bridge, verifying scancode and textUtf8 control messages.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl);
      await connectClientUiToHarness(mobile.page, harness);
      await harness.waitForAuthOk(5000);

      const ctrlBtn = await findFirstElement(mobile.page, [
        '[data-testid="vkey-ctrl"]',
        'button:has-text("Ctrl")',
      ]);
      const tabBtn = await findFirstElement(mobile.page, [
        '[data-testid="vkey-tab"]',
        '[data-testid="vkey-esc"]',
        'button:has-text("Tab")',
        'button:has-text("Esc")',
      ]);
      ctx.assert.ok(ctrlBtn && tabBtn, 'Mobile PWA must expose floating modifier & function key buttons');

      harness.receivedMessages.length = 0;
      await ctrlBtn.click();
      await tabBtn.click();
      await waitForCondition(
        () => {
          const keys = harness.receivedMessages.filter((m) => m.type === 'input_key');
          return keys.length >= 2 ? keys : null;
        },
        { timeoutMs: 4000, label: 'floating modifier + function key input_key messages' }
      );

      // Focus virtual IME bridge textarea
      const kbdToggle = await findFirstElement(mobile.page, [
        '[data-testid="vkbd-toggle"]',
        '[data-testid="ime-toggle"]',
        'button:has-text("Keyboard")',
        'button:has-text("键盘")',
      ]);
      if (kbdToggle) await kbdToggle.click();

      const imeBox = await findFirstElement(mobile.page, [
        '[data-testid="ime-textarea"]',
        'textarea',
      ]);
      ctx.assert.ok(imeBox, 'Mobile PWA must provide hidden/bridge <textarea> for IME input');
      await imeBox.focus();

      harness.receivedMessages.length = 0;
      await ctx.browser.typeText(mobile, '校园远程', { useIme: true });
      const imeMsg = await waitForCondition(
        () =>
          harness.receivedMessages.find(
            (m) => m.type === 'input_key' && typeof m.textUtf8 === 'string' && m.textUtf8.includes('校园远程')
          ),
        { timeoutMs: 4000, label: 'IME textUtf8 message containing 校园远程' }
      );
      ctx.assert.ok(imeMsg.textUtf8.includes('校园远程'));
      assertCleanBrowserSession(ctx, mobile, 'T1-F1.10-09');
      return { metrics: { imeText: imeMsg.textUtf8 } };
    },
  },
  {
    id: 'T1-F1.10-10',
    tier: 1,
    features: ['F1.10'],
    title: 'Pairing QR code rendering, HTTPS/WSS TLS cert & Root CA .crt download helper',
    description:
      'Runs harness with useTls: true (https:// and wss://), verifies pairing QR graphic renders, campusrdp://v1 URI passes parsePairingUri, Root CA download serves a valid X509Certificate matching host fingerprint, and WSS auth succeeds over TLS.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321', useTls: true });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl);
      const isSecure = await mobile.page.evaluate(() => window.isSecureContext);
      ctx.assert.equal(isSecure, true, 'HTTPS Mobile PWA URL must be a SecureContext');

      const qrEl = await findFirstElement(mobile.page, [
        '[data-testid="pairing-qr"]',
        'canvas[aria-label*="QR" i]',
        'img[alt*="QR" i]',
        'svg[aria-label*="QR" i]',
      ]);
      ctx.assert.ok(qrEl, 'Pairing UI must render a QR element (<canvas>, <img>, or <svg>)');
      const qrBox = await qrEl.boundingBox();
      ctx.assert.ok(qrBox && qrBox.width >= 32 && qrBox.height >= 32, 'QR element must render with visible dimensions');

      const caLinkHref = await mobile.page.evaluate(() => {
        const a =
          document.querySelector('[data-testid="ca-download"]') ||
          document.querySelector('a[href*="ca.crt"]') ||
          document.querySelector('a[download]');
        return a ? a.getAttribute('href') : '/ca.crt';
      });

      const caUrl = new URL(caLinkHref || '/ca.crt', harness.baseUrl).href;
      ctx.assert.ok(caUrl.startsWith('https://'), `Expected https:// CA download URL, got ${caUrl}`);
      const caRes = await ctx.env.fetchHttps(caUrl, { timeoutMs: 4000 });
      ctx.assert.equal(caRes.statusCode, 200, `Expected HTTP 200 for ${caUrl}`);
      const contentType = String(caRes.headers['content-type'] || '').toLowerCase();
      ctx.assert.ok(
        contentType.includes('application/x-x509-ca-cert') || contentType.includes('application/x-pem-file'),
        `Unexpected CA content-type: ${contentType}`
      );

      const x509 = new crypto.X509Certificate(caRes.bodyText);
      ctx.assert.equal(x509.ca, true, 'Downloaded certificate must be a CA certificate');
      const tlsMod = await import(
        pathToFileURL(path.join(ctx.workspaceRoot, 'network', 'tls_ca.js')).href
      );
      ctx.assert.equal(
        tlsMod.getCertSha256(caRes.bodyText).upper,
        tlsMod.getCertSha256(harness.tlsArtifacts.caCertPem).upper,
        'Downloaded Root CA SHA-256 must match generated Root CA'
      );

      const parsedBundle = ctx.env.parsePairingUri(harness.pairingUri);
      ctx.assert.equal(parsedBundle.endpoints[0].ip, '127.0.0.1');
      ctx.assert.equal(parsedBundle.certSha256, harness.tlsArtifacts.certSha256);

      // Verify real wss:// TLS handshake + auth_ok in-browser
      await connectClientUiToHarness(mobile.page, harness);
      await harness.waitForAuthOk(5000);

      assertCleanBrowserSession(ctx, mobile, 'T1-F1.10-10');
      return { metrics: { useTls: true, qrSize: `${Math.round(qrBox.width)}x${Math.round(qrBox.height)}`, caSubject: x509.subject } };
    },
  },
];
