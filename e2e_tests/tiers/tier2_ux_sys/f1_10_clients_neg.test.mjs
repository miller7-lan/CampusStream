import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertCleanBrowserSession,
  assertNoHorizontalOverflow,
  connectClientUiToHarness,
  createProductClientHarness,
  findFirstElement,
  generateValidJpegFallbackPayload,
  getSampleH264AnnexBFrames,
  getUnusedLoopbackPort,
  waitForCondition,
} from '../tier1_ux_sys/ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.10-01',
    tier: 2,
    features: ['F1.10'],
    title: 'Invalid / wrong 6-digit PIN rejection in Desktop & Mobile UI',
    description:
      'Submits wrong PIN ("000000" when host expects "654321") in both Desktop Client and Mobile PWA, verifying auth rejection, error feedback, and zero uncaught errors.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness, { pin: '000000' });

      await waitForCondition(
        async () => {
          const text = await desktop.page.locator('body').innerText();
          return /invalid|incorrect|rejected|denied|error|错误|拒绝|失败/i.test(text);
        },
        { timeoutMs: 5000, label: 'Desktop PIN rejection feedback' }
      );
      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-01-desktop');
      await desktop.close();

      const mobileHarness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(mobileHarness.baseUrl);
      await connectClientUiToHarness(mobile.page, mobileHarness, { pin: '000000' });

      await waitForCondition(
        async () => {
          const text = await mobile.page.locator('body').innerText();
          return /invalid|incorrect|rejected|denied|error|错误|拒绝|失败/i.test(text);
        },
        { timeoutMs: 5000, label: 'Mobile PIN rejection feedback' }
      );
      assertCleanBrowserSession(ctx, mobile, 'T2-F1.10-01-mobile');
      return { metrics: { desktopRejected: true, mobileRejected: true } };
    },
  },
  {
    id: 'T2-F1.10-02',
    tier: 2,
    features: ['F1.10'],
    title: 'WebSocket abrupt disconnect recovery & client held-key release',
    description:
      'Holds Shift key in Desktop Client, drops the WSS connection abruptly, verifies disconnect feedback without crash, and confirms reconnect restores session.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const canvas = await findFirstElement(desktop.page, ['[data-testid="remote-canvas"]', 'canvas']);
      if (canvas) await canvas.click();
      await desktop.page.keyboard.down('Shift');

      harness.dropAllClients(1006);

      await waitForCondition(
        async () => {
          const text = await desktop.page.locator('body').innerText();
          return /disconnect|reconnect|lost|closed|断开|重连/i.test(text);
        },
        { timeoutMs: 5000, label: 'Client disconnect/reconnect banner' }
      );

      await desktop.page.keyboard.up('Shift').catch(() => {});

      const reconnectBtn = await findFirstElement(desktop.page, [
        '[data-testid="reconnect-btn"]',
        '[data-testid="connect-btn"]',
        'button:has-text("Reconnect")',
        'button:has-text("Connect")',
        'button:has-text("重连")',
        'button:has-text("连接")',
      ]);
      if (reconnectBtn) {
        await reconnectBtn.click();
      }
      await harness.waitForAuthOk(6000);

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-02');
      return { metrics: { reconnected: true } };
    },
  },
  {
    id: 'T2-F1.10-03',
    tier: 2,
    features: ['F1.10'],
    title: 'Extreme narrow phone (320x568) & tablet rotation (768x1024 <-> 1024x768) layout integrity',
    description:
      'Verifies Mobile PWA stays overflow-free with visible controls at 320x568 narrow phone and across portrait/landscape tablet rotations.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl, {
        viewport: { width: 320, height: 568 },
      });

      await assertNoHorizontalOverflow(ctx, mobile.page, '320x568 narrow phone');
      const connectBtn = await findFirstElement(mobile.page, [
        '[data-testid="connect-btn"]',
        'button:has-text("Connect")',
        'button:has-text("连接")',
        'button',
      ]);
      ctx.assert.ok(connectBtn, 'Interactive button must exist on 320x568 viewport');
      const btnBox = await connectBtn.boundingBox();
      ctx.assert.ok(
        btnBox && btnBox.width > 0 && btnBox.height > 0 && btnBox.x + btnBox.width <= 321,
        `Primary control clipped or out of 320px viewport: ${JSON.stringify(btnBox)}`
      );

      await mobile.page.setViewportSize({ width: 768, height: 1024 });
      await assertNoHorizontalOverflow(ctx, mobile.page, '768x1024 tablet portrait');

      await mobile.page.setViewportSize({ width: 1024, height: 768 });
      await assertNoHorizontalOverflow(ctx, mobile.page, '1024x768 tablet landscape');

      assertCleanBrowserSession(ctx, mobile, 'T2-F1.10-03');
      return { metrics: { checkedViewports: ['320x568', '768x1024', '1024x768'] } };
    },
  },
  {
    id: 'T2-F1.10-04',
    tier: 2,
    features: ['F1.10'],
    title: 'Malformed campusrdp:// URI & unreachable closed loopback endpoint handling',
    description:
      'Feeds malformed pairing URIs and an unused local loopback port into Desktop UI, verifying bounded validation/connection errors with zero external probes.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      const closedPort = await getUnusedLoopbackPort();

      const uriSelectors = [
        '[data-testid="pairing-uri-input"]',
        '[data-testid="pairing-input"]',
        'input[name="pairingUri"]',
        'input[placeholder*="campusrdp" i]',
        'input[type="text"]',
      ];
      const pinSelectors = [
        '[data-testid="pin-input"]',
        'input[name="pin"]',
        'input[placeholder*="PIN" i]',
        'input[maxlength="6"]',
        'input[type="password"]',
      ];
      const connectSelectors = [
        '[data-testid="connect-btn"]',
        '[data-testid="pair-btn"]',
        'button:has-text("Connect")',
        'button:has-text("Pair")',
        'button:has-text("连接")',
        'button:has-text("配对")',
        'button[type="submit"]',
      ];

      for (const badUri of ['campusrdp://v1/!!!invalid', 'campusrdp://evil.com/v1']) {
        await desktop.page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 });
        const uriInput = await findFirstElement(desktop.page, uriSelectors);
        const connectBtn = await findFirstElement(desktop.page, connectSelectors);
        ctx.assert.ok(uriInput && connectBtn, 'Desktop pairing URI input and Connect button must exist');

        await uriInput.fill(badUri);
        await connectBtn.click();
        await waitForCondition(
          async () => {
            const text = await desktop.page.locator('body').innerText();
            return /invalid|malformed|error|unsupported|格式|无效|错误/i.test(text);
          },
          { timeoutMs: 3000, label: `validation error for ${badUri}` }
        );
      }

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-04-bad-uris');

      const bundleMod = await import(
        pathToFileURL(path.join(ctx.workspaceRoot, 'network', 'bundle.js')).href
      );
      const unreachableBundle = bundleMod.createPairingBundle({
        hostId: 'closed-loopback-host',
        hostName: 'ClosedLoopbackHost',
        nics: [{ ipv4: '127.0.0.1', ifIndex: 1, linkSpeedMbps: 1000, isWireless: false }],
        httpsPort: closedPort,
        udpPort: closedPort + 1,
        pin: '654321',
        certSha256: harness.tlsArtifacts.certSha256,
        allowLoopback: true,
      });
      const unreachableUri = bundleMod.serializeBundleUri(unreachableBundle);

      await desktop.page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 });
      const uriInput = await findFirstElement(desktop.page, uriSelectors);
      const pinInput = await findFirstElement(desktop.page, pinSelectors);
      const connectBtn = await findFirstElement(desktop.page, connectSelectors);
      ctx.assert.ok(uriInput && connectBtn, 'Desktop pairing URI input and Connect button must exist');

      await uriInput.fill(unreachableUri);
      if (pinInput) {
        await pinInput.fill('654321');
      }
      const started = Date.now();
      await connectBtn.click();
      await waitForCondition(
        async () => {
          const text = await desktop.page.locator('body').innerText();
          return /failed|unreachable|refused|timeout|error|失败|无法连接/i.test(text);
        },
        { timeoutMs: 7000, label: 'unreachable closed loopback error' }
      );
      const elapsedMs = Date.now() - started;
      ctx.assert.ok(elapsedMs < 7000, `Unreachable loopback endpoint took too long: ${elapsedMs}ms`);

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-04', {
        allowedConsoleErrorPatterns: [
          new RegExp(`127\\.0\\.0\\.1:${closedPort}[^\\n]*ERR_CONNECTION_REFUSED|ERR_CONNECTION_REFUSED[^\\n]*127\\.0\\.0\\.1:${closedPort}`, 'i'),
          /^Failed to load resource: net::ERR_CONNECTION_REFUSED$/i,
        ],
      });
      return { metrics: { closedPort, unreachableFailMs: elapsedMs } };
    },
  },
  {
    id: 'T2-F1.10-05',
    tier: 2,
    features: ['F1.10'],
    title: 'WebCodecs unsupported fallback viewer activation',
    description:
      'Deletes window.VideoDecoder via addInitScript before opening Desktop Client and verifies fallback viewer activates cleanly with zero ReferenceError.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.launchEdgeOrChrome({
        headless: true,
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: true,
      });
      await desktop.page.addInitScript(() => {
        try {
          delete window.VideoDecoder;
        } catch {
          window.VideoDecoder = undefined;
        }
        try {
          Object.defineProperty(globalThis, 'VideoDecoder', {
            value: undefined,
            configurable: true,
            writable: true,
          });
        } catch {
          // ignore
        }
        const OrigWorker = window.Worker;
        if (typeof OrigWorker === 'function') {
          window.Worker = class NoWebCodecsWorker extends OrigWorker {
            constructor(scriptURL, options) {
              const absUrl = new URL(String(scriptURL), location.href).href;
              const preamble =
                'try { delete self.VideoDecoder; } catch {} ' +
                'try { Object.defineProperty(globalThis, "VideoDecoder", { value: undefined, configurable: true, writable: true }); } catch {} ';
              const isModule = options && options.type === 'module';
              const shimSource = isModule
                ? `${preamble}
const __crdBufferedMessages = [];
const __crdBufferListener = (ev) => { __crdBufferedMessages.push(ev); };
self.addEventListener('message', __crdBufferListener);
await import(${JSON.stringify(absUrl)});
self.removeEventListener('message', __crdBufferListener);
for (const ev of __crdBufferedMessages) {
  self.dispatchEvent(new MessageEvent('message', {
    data: ev.data,
    ports: Array.from(ev.ports || []),
    origin: ev.origin,
    lastEventId: ev.lastEventId,
  }));
}`
                : `${preamble}\nimportScripts(${JSON.stringify(absUrl)});`;
              const blob = new Blob([shimSource], { type: 'application/javascript' });
              const blobUrl = URL.createObjectURL(blob);
              super(blobUrl, options);
            }
          };
        }
      });
      await desktop.page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
      const initialBodyText = await desktop.page.evaluate(() => (document.body.innerText || '').trim());
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      // Emit a fallback JPEG frame notification / binary or JSON fallback if supported
      const jpegB64 = generateValidJpegFallbackPayload().toString('base64');
      harness.broadcastJson({ type: 'fallback_frame', format: 'jpeg', dataBase64: jpegB64, width: 160, height: 120 });

      const fallbackState = await waitForCondition(
        async () => {
          return desktop.page.evaluate((beforeBodyText) => {
            const isElVisible = (el) => {
              if (!el) return false;
              if (typeof el.checkVisibility === 'function') {
                if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
                  return false;
                }
              }
              for (let cur = el; cur; cur = cur.parentElement) {
                if (cur.hidden) return false;
                const cs = getComputedStyle(cur);
                if (
                  cs.display === 'none' ||
                  cs.visibility === 'hidden' ||
                  cs.visibility === 'collapse' ||
                  cs.opacity === '0'
                ) {
                  return false;
                }
              }
              return true;
            };

            const fallbackEls = Array.from(
              document.querySelectorAll('[data-testid="fallback-viewer"], [data-fallback="true"]')
            );
            const fallbackViewer = fallbackEls.find((el) => isElVisible(el)) || null;
            const img = Array.from(document.querySelectorAll('img[src]')).find(
              (el) => isElVisible(el) && el.complete && el.naturalWidth > 0
            );
            const imgLoaded = Boolean(img);

            // Never allow static/status fallback text to pass if fallback-viewer elements exist and stay hidden
            if (fallbackEls.length > 0 && !fallbackViewer && !imgLoaded) {
              return null;
            }

            const fallbackTextRe = /\b(fallback|jpeg|mjpeg|mse|software)\b|降级|兼容/i;
            const unavailableWebCodecsRe =
              /\b(unavailable|disabled|unsupported|missing|off|none)\b|不可用|不支持/i;
            const isActiveFallbackStatusLine = (line) => {
              const t = String(line || '').trim();
              if (!t || !fallbackTextRe.test(t)) return false;
              if (/\bwebcodecs\b/i.test(t) && !unavailableWebCodecsRe.test(t)) {
                return false;
              }
              return true;
            };

            const statusEls = Array.from(
              document.querySelectorAll(
                '[data-testid="decoder-mode"], [data-testid="connection-status"], [data-status], [role="status"]'
              )
            ).filter((el) => isElVisible(el));
            const statusLines = new Set();
            const statusFallback = statusEls.some((el) => {
              const fullText = (el.innerText || '').trim();
              const lines = fullText
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
              for (const line of lines) {
                statusLines.add(line);
              }
              if (!isActiveFallbackStatusLine(fullText)) return false;
              return lines.some((line) => isActiveFallbackStatusLine(line));
            });

            const selectLines = new Set();
            for (const sel of document.querySelectorAll('select')) {
              for (const line of (sel.innerText || '').split(/\r?\n/)) {
                const t = line.trim();
                if (t) selectLines.add(t);
              }
              for (const opt of sel.querySelectorAll('option')) {
                const t = (opt.textContent || '').trim();
                if (t) selectLines.add(t);
              }
            }

            const beforeLines = new Set(
              String(beforeBodyText || '')
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
            );
            const currentLines = (document.body.innerText || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            const newFallbackText = currentLines
              .filter(
                (line) =>
                  !beforeLines.has(line) && !statusLines.has(line) && !selectLines.has(line)
              )
              .some((line) => isActiveFallbackStatusLine(line));
            const activeFallbackStatus = statusFallback || newFallbackText;

            if (!fallbackViewer && !imgLoaded && !activeFallbackStatus) return null;
            return {
              hasFallbackEl: Boolean(fallbackViewer || imgLoaded),
              imgLoaded,
              activeFallbackStatus,
            };
          }, initialBodyText);
        },
        { timeoutMs: 4000, label: 'fallback viewer activation' }
      );

      ctx.assert.ok(
        fallbackState.hasFallbackEl || fallbackState.imgLoaded || fallbackState.activeFallbackStatus,
        `Fallback viewer or active fallback status must activate when WebCodecs is unavailable: ${JSON.stringify(fallbackState)}`
      );
      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-05');
      return { metrics: fallbackState };
    },
  },
  {
    id: 'T2-F1.10-06',
    tier: 2,
    features: ['F1.10'],
    title: 'Truncated / invalid-magic binary media packets dropped safely by client Worker',
    description:
      'Sends <32B truncated buffers and BAD! magic binary packets before valid H.264 keyframes, verifying worker drops malformed frames without crashing.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      // Inject truncated (<32B) and invalid-magic packets
      harness.broadcastBinary(Buffer.from([0x43, 0x52, 0x01, 0x01, 0x00, 0x00]));
      harness.broadcastBinary(Buffer.from('BAD!_INVALID_MAGIC_FRAME_DATA_000000000000000000'));
      await new Promise((r) => setTimeout(r, 80));

      // Now send valid H.264 Annex-B frames and verify client recovers & renders
      const aus = getSampleH264AnnexBFrames(ctx);
      const baseUs = process.hrtime.bigint() / 1000n;
      for (let i = 0; i < 4; i += 1) {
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
          tEncUs: tCap + 1000n,
          tSendUs: tCap + 1200n,
          payload: au.data,
        });
        await new Promise((r) => setTimeout(r, 35));
      }

      const canvas = await waitForCondition(
        async () => {
          return desktop.page.evaluate(() => {
            const c = document.querySelector('canvas');
            return c && c.width === 160 && c.height === 120 ? { width: c.width, height: c.height } : null;
          });
        },
        { timeoutMs: 5000, label: 'streamed 160x120 canvas recovery after malformed binary packets' }
      );

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.10-06');
      return { metrics: { recoveredCanvas: canvas } };
    },
  },
];
