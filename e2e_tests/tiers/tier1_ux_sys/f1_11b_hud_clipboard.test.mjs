import {
  assertCleanBrowserSession,
  assertNoHorizontalOverflow,
  connectClientUiToHarness,
  createProductClientHarness,
  findFirstElement,
  getSampleH264AnnexBFrames,
  waitForCondition,
} from './ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.11B-01',
    tier: 1,
    features: ['F1.11b'],
    title: 'Live stats HUD displays and updates fps, mbps, e2e_ms, and S1..S4 stages',
    description:
      'Streams 40-byte timestamped video frames plus clock_pong to desktop client and asserts live HUD renders numeric fps, mbps, e2e_ms, and S1..S4 stage metrics.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const aus = getSampleH264AnnexBFrames(ctx);
      const baseUs = process.hrtime.bigint() / 1000n;
      for (let i = 0; i < 12; i += 1) {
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
          tEncUs: tCap + 1500n,
          tSendUs: tCap + 2000n,
          payload: au.data,
        });
        await new Promise((r) => setTimeout(r, 35));
      }

      const hudPanel = await findFirstElement(desktop.page, [
        '[data-testid="stats-hud"]',
        '[data-testid="hud"]',
        '.hud',
      ]);
      ctx.assert.ok(hudPanel, 'Desktop client must render a stats HUD element');

      const hudSnapshot = await waitForCondition(
        async () => {
          const text = await hudPanel.innerText();
          if (/NaN|undefined|Infinity/i.test(text)) {
            throw new Error(`Invalid token in HUD text: ${text}`);
          }
          const hasStages = /S1/i.test(text) && /S2/i.test(text) && /S3/i.test(text) && /S4/i.test(text);
          const hasRates = /\d+(\.\d+)?\s*fps/i.test(text) && /\d+(\.\d+)?\s*mbps/i.test(text);
          const hasE2e = /e2e(?:[_\s-]*ms)?\s*[:=]?\s*\d+(?:\.\d+)?(?:\s*ms)?/i.test(text);
          return hasStages && hasRates && hasE2e ? text : null;
        },
        { timeoutMs: 5000, label: 'numeric HUD metrics (fps, mbps, e2e_ms, S1..S4)' }
      );

      assertCleanBrowserSession(ctx, desktop, 'T1-F1.11B-01');
      return { metrics: { hudTextSample: hudSnapshot.slice(0, 160) } };
    },
  },
  {
    id: 'T1-F1.11B-02',
    tier: 1,
    features: ['F1.11b'],
    title: 'Live quality preset selector UI switches smooth -> balanced -> ultra -> max',
    description:
      'Cycles through all 4 quality presets via the client UI selector and verifies set_preset WSS messages and UI state updates without disconnecting.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const presetSelect = await findFirstElement(desktop.page, [
        '[data-testid="preset-select"]',
        'select[name="preset"]',
        'select[aria-label*="preset" i]',
      ]);

      const presets = ['smooth', 'balanced', 'ultra', 'max'];
      for (const presetId of presets) {
        harness.receivedMessages.length = 0;
        if (presetSelect) {
          await presetSelect.selectOption(presetId);
        } else {
          const btn = await findFirstElement(desktop.page, [
            `[data-testid="preset-${presetId}"]`,
            `button:has-text("${presetId}")`,
          ]);
          ctx.assert.ok(btn, `Preset UI control for "${presetId}" must exist`);
          await btn.click();
        }

        const msg = await waitForCondition(
          () => harness.receivedMessages.find((m) => m.type === 'set_preset' && m.presetId === presetId),
          { timeoutMs: 4000, label: `set_preset ${presetId}` }
        );
        ctx.assert.equal(msg.presetId, presetId);
      }

      ctx.assert.equal(harness.connectedClients.size, 1, 'Preset switches must not disconnect WSS session');
      assertCleanBrowserSession(ctx, desktop, 'T1-F1.11B-02');
      return { metrics: { presetsTested: presets } };
    },
  },
  {
    id: 'T1-F1.11B-03',
    tier: 1,
    features: ['F1.11b'],
    title: 'Remote hotkey capture toggle forwards system/browser shortcuts when enabled',
    description:
      'Enables the remote hotkey capture toggle, dispatches Control+KeyR while focused on canvas, and asserts the page does not reload and forwards input_key events.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const hotkeyToggle = await findFirstElement(desktop.page, [
        '[data-testid="hotkey-toggle"]',
        'input[type="checkbox"][name*="hotkey" i]',
        'button[aria-label*="hotkey" i]',
        'button:has-text("Hotkey")',
        'button:has-text("热键")',
      ]);
      ctx.assert.ok(hotkeyToggle, 'Desktop client must expose Hotkey Capture toggle');
      const isAlreadyActive = await hotkeyToggle.evaluate((el) => {
        if (el.tagName === 'INPUT') return Boolean(el.checked);
        return el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-active') === 'true';
      });
      if (!isAlreadyActive) {
        await hotkeyToggle.click();
      }

      const canvas = await findFirstElement(desktop.page, ['[data-testid="remote-canvas"]', 'canvas']);
      ctx.assert.ok(canvas, 'Canvas element must exist');
      await canvas.click();

      await desktop.page.evaluate(() => {
        window.__noReloadMarker = 42;
      });

      harness.receivedMessages.length = 0;
      await desktop.page.keyboard.down('Control');
      await desktop.page.keyboard.press('KeyR');
      await desktop.page.keyboard.up('Control');

      const keyMsgs = await waitForCondition(
        () => {
          const found = harness.receivedMessages.filter((m) => m.type === 'input_key');
          return found.length >= 2 ? found : null;
        },
        { timeoutMs: 4000, label: 'forwarded hotkey input_key events' }
      );

      const marker = await desktop.page.evaluate(() => window.__noReloadMarker);
      ctx.assert.equal(marker, 42, 'Browser must not reload when Control+KeyR is captured');
      assertCleanBrowserSession(ctx, desktop, 'T1-F1.11B-03');
      return { metrics: { forwardedKeyEvents: keyMsgs.length } };
    },
  },
  {
    id: 'T1-F1.11B-04',
    tier: 1,
    features: ['F1.11b'],
    title: 'Windows Desktop Client bidirectional clipboard UI (client -> host & host -> client)',
    description:
      'Sends UTF-8 text from desktop clipboard UI to host and pushes host clipboard update back to UI, verifying bidirectional sync.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const clipOpenBtn = await findFirstElement(desktop.page, [
        '[data-testid="clipboard-toggle"]',
        'button:has-text("Clipboard")',
        'button:has-text("剪贴板")',
      ]);
      if (clipOpenBtn) await clipOpenBtn.click();

      const clipInput = await findFirstElement(desktop.page, [
        '[data-testid="clipboard-input"]',
        'textarea[name="clipboard"]',
        'textarea[placeholder*="clipboard" i]',
        'textarea[placeholder*="剪贴板" i]',
      ]);
      const sendBtn = await findFirstElement(desktop.page, [
        '[data-testid="clipboard-send"]',
        'button:has-text("Send Clipboard")',
        'button:has-text("同步剪贴板")',
        'button:has-text("发送")',
      ]);
      ctx.assert.ok(clipInput && sendBtn, 'Desktop clipboard input and send button must exist');

      const clientSample = 'CampusStream_Win_Clip_你好';
      await clipInput.fill(clientSample);
      await sendBtn.click();

      const sentMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'clipboard_set'),
        { timeoutMs: 4000, label: 'clipboard_set from desktop client' }
      );
      ctx.assert.equal(sentMsg.text, clientSample);

      const hostSample = 'Host_To_Client_123';
      harness.broadcastJson({ type: 'clipboard_sync', text: hostSample });
      await waitForCondition(
        async () => {
          const val = await clipInput.inputValue().catch(() => '');
          const bodyText = await desktop.page.locator('body').innerText();
          return val.includes(hostSample) || bodyText.includes(hostSample);
        },
        { timeoutMs: 4000, label: 'host clipboard update reflected in desktop UI' }
      );

      assertCleanBrowserSession(ctx, desktop, 'T1-F1.11B-04');
      return { metrics: { clientToHost: clientSample, hostToClient: hostSample } };
    },
  },
  {
    id: 'T1-F1.11B-05',
    tier: 1,
    features: ['F1.11b'],
    title: 'Mobile PWA bidirectional clipboard UI drawer (mobile -> host & host -> mobile)',
    description:
      'Opens Mobile PWA clipboard drawer at 390x844, verifies UTF-8 emoji clipboard sync in both directions without horizontal overflow.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'mobile', pin: '654321' });
      const mobile = await ctx.browser.openMobilePwa(harness.baseUrl);
      await connectClientUiToHarness(mobile.page, harness);
      await harness.waitForAuthOk(5000);

      const clipDrawerBtn = await findFirstElement(mobile.page, [
        '[data-testid="clipboard-toggle"]',
        'button:has-text("Clipboard")',
        'button:has-text("剪贴板")',
      ]);
      if (clipDrawerBtn) await clipDrawerBtn.click();

      const clipInput = await findFirstElement(mobile.page, [
        '[data-testid="clipboard-input"]',
        'textarea[name="clipboard"]',
        'textarea[placeholder*="clipboard" i]',
        'textarea[placeholder*="剪贴板" i]',
      ]);
      const sendBtn = await findFirstElement(mobile.page, [
        '[data-testid="clipboard-send"]',
        'button:has-text("Send Clipboard")',
        'button:has-text("同步")',
        'button:has-text("发送")',
      ]);
      ctx.assert.ok(clipInput && sendBtn, 'Mobile PWA clipboard drawer controls must exist');

      const sample = 'Mobile_Clip_测试_🚀';
      await clipInput.fill(sample);
      await sendBtn.click();

      const sent = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'clipboard_set' && m.text === sample),
        { timeoutMs: 4000, label: 'mobile clipboard_set message' }
      );
      ctx.assert.equal(sent.text, sample);

      const hostText = 'Host_To_Mobile_456';
      harness.broadcastJson({ type: 'clipboard_sync', text: hostText });
      await waitForCondition(
        async () => {
          const val = await clipInput.inputValue().catch(() => '');
          const bodyText = await mobile.page.locator('body').innerText();
          return val.includes(hostText) || bodyText.includes(hostText);
        },
        { timeoutMs: 4000, label: 'host clipboard reflected in Mobile PWA' }
      );

      await assertNoHorizontalOverflow(ctx, mobile.page, 'Mobile PWA clipboard drawer');
      assertCleanBrowserSession(ctx, mobile, 'T1-F1.11B-05');
      return { metrics: { mobileSent: sample, hostPushed: hostText } };
    },
  },
  {
    id: 'T1-F1.11B-06',
    tier: 1,
    features: ['F1.11b'],
    title: 'Client telemetry_report feedback loop emits stage timestamps to host',
    description:
      'Streams timestamped frames to connected client and verifies emission of telemetry_report JSON with frameSeq, tRecvUs, tDecUs, tRenUs, and e2eMs >= 0.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const aus = getSampleH264AnnexBFrames(ctx);
      const baseUs = process.hrtime.bigint() / 1000n;
      for (let i = 0; i < 10; i += 1) {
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
          tSendUs: tCap + 1300n,
          payload: au.data,
        });
        await new Promise((r) => setTimeout(r, 40));
      }

      const report = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'telemetry_report'),
        { timeoutMs: 5000, label: 'telemetry_report from client' }
      );

      ctx.assert.ok(Number.isFinite(Number(report.frameSeq)), 'telemetry_report requires numeric frameSeq');
      ctx.assert.ok(Number.isFinite(Number(report.tRecvUs)), 'telemetry_report requires numeric tRecvUs');
      ctx.assert.ok(Number.isFinite(Number(report.tDecUs)), 'telemetry_report requires numeric tDecUs');
      ctx.assert.ok(Number.isFinite(Number(report.tRenUs)), 'telemetry_report requires numeric tRenUs');
      ctx.assert.ok(Number(report.e2eMs) >= 0, `telemetry_report e2eMs must be >= 0, got ${report.e2eMs}`);

      assertCleanBrowserSession(ctx, desktop, 'T1-F1.11B-06');
      return { metrics: report };
    },
  },
];
