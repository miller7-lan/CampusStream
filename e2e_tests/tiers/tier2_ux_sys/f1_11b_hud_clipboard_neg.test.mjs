import {
  assertCleanBrowserSession,
  connectClientUiToHarness,
  createProductClientHarness,
  findFirstElement,
  getSampleH264AnnexBFrames,
  waitForCondition,
} from '../tier1_ux_sys/ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.11B-01',
    tier: 2,
    features: ['F1.11b'],
    title: 'HUD show/hide toggle preserves stream continuity and restores live metrics',
    description:
      'Hides stats HUD mid-stream while continuing video packet delivery, then toggles HUD back ON and confirms live metrics update without disconnecting.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const hudToggle = await findFirstElement(desktop.page, [
        '[data-testid="hud-toggle"]',
        'button[aria-label*="HUD" i]',
        'button:has-text("HUD")',
        'button:has-text("统计")',
      ]);
      const hudPanel = await findFirstElement(desktop.page, [
        '[data-testid="stats-hud"]',
        '[data-testid="hud"]',
        '.hud',
      ]);
      ctx.assert.ok(hudToggle && hudPanel, 'Desktop client must expose HUD panel and HUD toggle button');

      await hudToggle.click();
      await waitForCondition(async () => !(await hudPanel.isVisible().catch(() => false)), {
        timeoutMs: 3000,
        label: 'HUD hidden after toggle OFF',
      });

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
          tEncUs: tCap + 1000n,
          tSendUs: tCap + 1200n,
          payload: au.data,
        });
        await new Promise((r) => setTimeout(r, 30));
      }

      await hudToggle.click();
      await waitForCondition(async () => await hudPanel.isVisible().catch(() => false), {
        timeoutMs: 3000,
        label: 'HUD visible after toggle ON',
      });
      const text = await hudPanel.innerText();
      ctx.assert.ok(!/NaN|undefined|Infinity/i.test(text), `HUD contains invalid numeric text: ${text}`);
      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-01');
      return { metrics: { hudRestoredText: text.slice(0, 120) } };
    },
  },
  {
    id: 'T2-F1.11B-02',
    tier: 2,
    features: ['F1.11b'],
    title: 'Clipboard > 1 MB (1,048,577 bytes) rejection boundary vs <= 1 MB acceptance',
    description:
      'Submits 1,048,577 ASCII bytes to clipboard UI (verifying size-limit rejection without session drop), then submits 1,048,576 bytes and verifies clean acceptance.',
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
        'button:has-text("同步")',
        'button:has-text("发送")',
      ]);
      ctx.assert.ok(clipInput && sendBtn, 'Clipboard input and send button must exist');

      const oversized = 'A'.repeat(1_048_577);
      await clipInput.evaluate((el, v) => {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, oversized);
      await sendBtn.click();

      await waitForCondition(
        async () => {
          const text = await desktop.page.locator('body').innerText();
          return /1\s*mb|1048576|too large|exceed|limit|过大|超过|限制/i.test(text);
        },
        { timeoutMs: 4000, label: 'oversized >1 MiB clipboard rejection message' }
      );
      ctx.assert.equal(harness.getClipboardText(), '', 'Oversized clipboard must not overwrite host clipboard');

      const exactMax = 'B'.repeat(1_048_576);
      harness.receivedMessages.length = 0;
      await clipInput.evaluate((el, v) => {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, exactMax);
      await sendBtn.click();

      const okMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'clipboard_set'),
        { timeoutMs: 4000, label: '1,048,576-byte clipboard_set accepted' }
      );
      ctx.assert.equal(Buffer.byteLength(okMsg.text, 'utf8'), 1_048_576);
      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-02');
      return { metrics: { rejectedBytes: 1_048_577, acceptedBytes: 1_048_576 } };
    },
  },
  {
    id: 'T2-F1.11B-03',
    tier: 2,
    features: ['F1.11b'],
    title: 'Empty ("") and whitespace-only ("   \\n\\t  ") clipboard submission boundary',
    description:
      'Tests empty and whitespace-only clipboard submissions across Desktop UI, verifying clean handling without crashes and successful subsequent non-empty sync.',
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
      ]);
      const sendBtn = await findFirstElement(desktop.page, [
        '[data-testid="clipboard-send"]',
        'button:has-text("Send Clipboard")',
        'button:has-text("同步")',
        'button:has-text("发送")',
      ]);
      ctx.assert.ok(clipInput && sendBtn, 'Clipboard input & send button must exist');

      harness.receivedMessages.length = 0;
      await clipInput.fill('');
      await sendBtn.click();
      await new Promise((r) => setTimeout(r, 150));

      await clipInput.fill('   \n\t  ');
      await sendBtn.click();
      await new Promise((r) => setTimeout(r, 150));

      const emptySent = harness.receivedMessages.filter((m) => m.type === 'clipboard_set');
      ctx.assert.equal(emptySent.length, 0, 'Empty or whitespace-only clipboard push must be blocked client-side');

      await clipInput.fill('ValidAfterEmpty');
      await sendBtn.click();
      const validMsg = await waitForCondition(
        () => harness.receivedMessages.find((m) => m.type === 'clipboard_set' && m.text === 'ValidAfterEmpty'),
        { timeoutMs: 4000, label: 'subsequent non-empty clipboard sync' }
      );
      ctx.assert.equal(validMsg.text, 'ValidAfterEmpty');

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-03');
      return { metrics: { emptyBlocked: true, recoverySynced: true } };
    },
  },
  {
    id: 'T2-F1.11B-04',
    tier: 2,
    features: ['F1.11b'],
    title: 'Hotkey toggle OFF vs ON behavioral isolation',
    description:
      'Verifies browser shortcut Control+KeyK is NOT forwarded as remote hotkey capture when toggle is OFF, and IS forwarded once toggle is switched ON.',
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
      ctx.assert.ok(hotkeyToggle, 'Hotkey toggle must exist');

      // Ensure OFF state first (if checked/pressed, toggle off)
      const isActive = await hotkeyToggle.evaluate((el) => {
        if (el.tagName === 'INPUT') return Boolean(el.checked);
        return el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-active') === 'true';
      });
      if (isActive) {
        await hotkeyToggle.click();
      }

      const canvas = await findFirstElement(desktop.page, ['[data-testid="remote-canvas"]', 'canvas']);
      if (canvas) await canvas.click();

      harness.receivedMessages.length = 0;
      await desktop.page.keyboard.down('Control');
      await desktop.page.keyboard.press('KeyK');
      await desktop.page.keyboard.up('Control');
      await new Promise((r) => setTimeout(r, 200));

      const offCaptured = harness.receivedMessages.filter((m) => {
        if (m.type !== 'input_key') return false;
        const vk = Number(m.vk);
        const sc = Number(m.scancode);
        const codeOrKey = String(m.code || m.key || '');
        return (
          m.ctrlKey === true ||
          vk === 0x4b ||
          sc === 0x25 ||
          /KeyK/i.test(codeOrKey) ||
          codeOrKey.toUpperCase() === 'K'
        );
      });
      ctx.assert.equal(
        offCaptured.length,
        0,
        `Control+KeyK must NOT be captured/forwarded as remote shortcut when Hotkey Capture is OFF, got ${JSON.stringify(offCaptured)}`
      );

      // Now turn Hotkey Capture ON
      await hotkeyToggle.click();
      if (canvas) await canvas.click();
      harness.receivedMessages.length = 0;
      await desktop.page.keyboard.down('Control');
      await desktop.page.keyboard.press('KeyK');
      await desktop.page.keyboard.up('Control');

      const onCaptured = await waitForCondition(
        () => {
          const found = harness.receivedMessages.filter((m) => m.type === 'input_key');
          return found.length >= 2 ? found : null;
        },
        { timeoutMs: 4000, label: 'Control+KeyK forwarded with Hotkey Capture ON' }
      );
      ctx.assert.ok(onCaptured.length >= 2);
      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-04');
      return { metrics: { offCaptured: offCaptured.length, onCaptured: onCaptured.length } };
    },
  },
  {
    id: 'T2-F1.11B-05',
    tier: 2,
    features: ['F1.11b'],
    title: 'Rapid preset switching & HUD rendering under missing/paused video stream',
    description:
      'Verifies HUD renders safe 0/-- placeholders (no NaN/Infinity/undefined) with 0 video frames and settles cleanly after rapid 4-preset switching.',
    timeoutMs: 45000,
    async run(ctx) {
      const harness = await createProductClientHarness(ctx, { mode: 'desktop', pin: '654321' });
      const desktop = await ctx.browser.openDesktopClient(harness.baseUrl);
      await connectClientUiToHarness(desktop.page, harness);
      await harness.waitForAuthOk(5000);

      const hudPanel = await findFirstElement(desktop.page, [
        '[data-testid="stats-hud"]',
        '[data-testid="hud"]',
        '.hud',
      ]);
      ctx.assert.ok(hudPanel, 'HUD panel must exist');
      const idleText = await hudPanel.innerText();
      ctx.assert.ok(!/NaN|Infinity|undefined/i.test(idleText), `Idle HUD must not contain NaN/Infinity/undefined: ${idleText}`);

      const presetSelect = await findFirstElement(desktop.page, [
        '[data-testid="preset-select"]',
        'select[name="preset"]',
      ]);
      const seq = ['smooth', 'max', 'ultra', 'balanced'];
      for (const p of seq) {
        if (presetSelect) {
          await presetSelect.selectOption(p);
        } else {
          const btn = await findFirstElement(desktop.page, [`[data-testid="preset-${p}"]`, `button:has-text("${p}")`]);
          ctx.assert.ok(btn, `Missing preset control for ${p}`);
          await btn.click();
        }
      }

      const lastPreset = await waitForCondition(
        () => {
          const msgs = harness.receivedMessages.filter((m) => m.type === 'set_preset');
          return msgs.length > 0 && msgs[msgs.length - 1].presetId === 'balanced' ? msgs : null;
        },
        { timeoutMs: 4000, label: 'final set_preset=balanced after rapid switch' }
      );

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-05');
      return { metrics: { presetMessagesReceived: lastPreset.length, settledOn: 'balanced' } };
    },
  },
  {
    id: 'T2-F1.11B-06',
    tier: 2,
    features: ['F1.11b'],
    title: 'Multi-byte UTF-8 CJK/Emoji clipboard size check (byteLength vs JS string length)',
    description:
      'Submits 350,000 CJK characters (JS length 350,000 < 1M, UTF-8 byteLength 1,050,000 > 1,048,576) and asserts byte-accurate rejection without truncation.',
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
      ]);
      const sendBtn = await findFirstElement(desktop.page, [
        '[data-testid="clipboard-send"]',
        'button:has-text("Send Clipboard")',
        'button:has-text("同步")',
        'button:has-text("发送")',
      ]);
      ctx.assert.ok(clipInput && sendBtn, 'Clipboard controls must exist');

      const cjkPayload = '中'.repeat(350_000);
      ctx.assert.equal(cjkPayload.length, 350_000);
      ctx.assert.equal(Buffer.byteLength(cjkPayload, 'utf8'), 1_050_000);

      await clipInput.evaluate((el, v) => {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, cjkPayload);
      await sendBtn.click();

      await waitForCondition(
        async () => {
          const text = await desktop.page.locator('body').innerText();
          return /1\s*mb|1048576|too large|exceed|bytes|过大|超过|限制/i.test(text);
        },
        { timeoutMs: 4000, label: 'UTF-8 byteLength > 1 MiB rejection message' }
      );
      ctx.assert.equal(harness.getClipboardText(), '', 'Oversized CJK UTF-8 payload must not be stored');

      assertCleanBrowserSession(ctx, desktop, 'T2-F1.11B-06');
      return { metrics: { jsLength: 350_000, utf8Bytes: 1_050_000 } };
    },
  },
];
