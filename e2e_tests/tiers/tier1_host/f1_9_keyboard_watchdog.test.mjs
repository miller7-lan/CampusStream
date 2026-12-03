import {
  assertSendInputOutcome,
  connectAgentTcp,
  getDesktopInfo,
  getForegroundHwnd,
  launchIsolatedTkWindow,
  sleep,
  snapshotWin32State,
} from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.9-01',
    tier: 1,
    features: ['F1.9'],
    title: 'Safe VK_SHIFT scancode (0x2A) down and up',
    description:
      'Injects Left Shift scancode 0x2A down then up, verifying SendInput INPUT dispatch and zero remaining held keys after up.',
    timeoutMs: 20000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      const dRes = await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      assertSendInputOutcome(ctx, dRes, 1, desk.isInteractiveDefaultDesktop);

      const uRes = await client.rpcOk('inject_key', { scancode: 0x2a, down: false });
      assertSendInputOutcome(ctx, uRes, 1, desk.isInteractiveDefaultDesktop);

      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.equal(rel.keysReleased, 0);
      return { metrics: { interactiveDesktop: desk.isInteractiveDefaultDesktop, dRes, uRes } };
    },
  },
  {
    id: 'T1-F1.9-02',
    tier: 1,
    features: ['F1.9'],
    title: 'Extended keys (VK_RCONTROL and VK_RIGHT) injection',
    description:
      'Injects extended VKs 0xA3 (VK_RCONTROL) and 0x27 (VK_RIGHT); verifies delivery to focused isolated tkinter window on Default desktop or clean INPUT dispatch + release tracking on isolated desktop.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      let tkWin = null;
      if (desk.isInteractiveDefaultDesktop) {
        tkWin = await launchIsolatedTkWindow(ctx);
        const foc = await tkWin.focus();
        const fg = await getForegroundHwnd(ctx);
        ctx.assert.equal(
          fg,
          tkWin.rootHwnd,
          `Refusing key test: foreground HWND ${fg} != tkWin ${tkWin.rootHwnd} (focus=${JSON.stringify(foc)})`
        );
      }

      for (const [vk, expectedKeysym] of [
        [0xa3, 'Control_R'],
        [0x27, 'Right'],
      ]) {
        const kd = await client.rpcOk('inject_key', { vk, down: true });
        assertSendInputOutcome(ctx, kd, 1, desk.isInteractiveDefaultDesktop);
        const ku = await client.rpcOk('inject_key', { vk, down: false });
        assertSendInputOutcome(ctx, ku, 1, desk.isInteractiveDefaultDesktop);
        if (tkWin) {
          await tkWin.waitEvent((e) => e.ev === 'key_down' && e.keysym === expectedKeysym, 3000, expectedKeysym);
        }
      }

      return { metrics: { interactiveDesktop: desk.isInteractiveDefaultDesktop, extendedKeys: ['Control_R', 'Right'] } };
    },
  },
  {
    id: 'T1-F1.9-03',
    tier: 1,
    features: ['F1.9'],
    title: 'Unicode / IME textUtf8 BMP and emoji injection',
    description:
      'Injects UTF-8 string "Hello测🚀" via KEYEVENTF_UNICODE (16 UTF-16LE down+up INPUTs) and verifies exact delivered text in isolated tkinter Text widget on Default desktop.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      const payload = 'Hello测🚀';

      if (!desk.isInteractiveDefaultDesktop) {
        const res = await client.rpcOk('inject_key', { textUtf8: payload });
        assertSendInputOutcome(ctx, res, 16, false);
        return { metrics: { interactiveDesktop: false, expectedInputs: res.expected } };
      }

      const tkWin = await launchIsolatedTkWindow(ctx);
      await tkWin.focus();
      const fg = await getForegroundHwnd(ctx);
      ctx.assert.equal(fg, tkWin.rootHwnd, `Expected tkWin foreground (${tkWin.rootHwnd}), got ${fg}`);

      const res = await client.rpcOk('inject_key', { textUtf8: payload });
      assertSendInputOutcome(ctx, res, 16, true);
      await sleep(120);
      const actual = await tkWin.getText();
      ctx.assert.equal(actual, payload);
      return { metrics: { sentEvents: res.sent, deliveredTextLength: actual.length } };
    },
  },
  {
    id: 'T1-F1.9-04',
    tier: 1,
    features: ['F1.9'],
    title: 'release_all_keys clears multiple held modifiers',
    description:
      'Holds Left Shift (scancode 0x2A) and Right Control (vk 0xA3) and verifies release_all_keys reports keysReleased === 2.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      await client.rpcOk('inject_key', { vk: 0xa3, down: true });
      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.equal(rel.keysReleased, 2);
      ctx.assert.equal(rel.totalReleased, 2);
      return { metrics: rel };
    },
  },
  {
    id: 'T1-F1.9-05',
    tier: 1,
    features: ['F1.9'],
    title: 'stop_stream auto-releases held keys',
    description:
      'Starts a testpattern stream, holds Left Shift (scancode 0x2A), calls stop_stream, and verifies released.keysReleased >= 1.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      const stopped = await client.rpcOk('stop_stream');
      ctx.assert.ok(stopped.released.keysReleased >= 1);
      const after = await client.rpcOk('release_all_keys');
      ctx.assert.equal(after.keysReleased, 0);
      return { metrics: stopped.released };
    },
  },
];
