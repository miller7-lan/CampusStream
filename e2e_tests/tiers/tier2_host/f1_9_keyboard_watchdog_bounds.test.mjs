import {
  assertSendInputOutcome,
  connectAgentTcp,
  getAsyncKeyStates,
  getDesktopInfo,
  getForegroundHwnd,
  launchIsolatedTkWindow,
  sleep,
  snapshotWin32State,
} from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.9-01',
    tier: 2,
    features: ['F1.9'],
    title: 'Held-key watchdog auto-release after > 1.0s idle',
    description:
      'Starts stream watchdog, holds scancode 0x2A, stops sending heartbeats for ~1.4s, and verifies INPUT_WATCHDOG_RELEASED fires with keysReleased >= 1.',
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
      const wd = await client.waitForStatus('INPUT_WATCHDOG_RELEASED', 3500);
      ctx.assert.ok(wd.detail.keysReleased >= 1);

      const after = await client.rpcOk('release_all_keys');
      ctx.assert.equal(after.keysReleased, 0);
      await client.rpcOk('stop_stream');
      return { metrics: wd.detail };
    },
  },
  {
    id: 'T2-F1.9-02',
    tier: 2,
    features: ['F1.9'],
    title: 'Active heartbeat prevents premature watchdog release',
    description:
      'Holds scancode 0x2A while sending heartbeat every 250ms for 1.25s, asserting zero INPUT_WATCHDOG_RELEASED events until manual release_all_keys.',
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
      for (let i = 0; i < 5; i++) {
        await sleep(250);
        await client.rpcOk('heartbeat');
      }
      const premature = client.statusEvents.filter((e) => e.type === 'INPUT_WATCHDOG_RELEASED');
      ctx.assert.equal(premature.length, 0, 'Watchdog must not release while heartbeats are active');

      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.equal(rel.keysReleased, 1);
      await client.rpcOk('stop_stream');
      return { metrics: { heartbeatsSent: 5, releasedByRpc: rel.keysReleased } };
    },
  },
  {
    id: 'T2-F1.9-03',
    tier: 2,
    features: ['F1.9'],
    title: 'Missing key parameters and empty textUtf8 rejected with ValueError',
    description:
      'Verifies inject_key {} and inject_key { textUtf8: "" } return ValueError and non-int scancode is rejected.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr('inject_key', {}, 'ValueError');
      await client.rpcErr('inject_key', { textUtf8: '' }, 'ValueError');
      await client.rpcErr('inject_key', { scancode: 'bad' }, 'ValueError');
      return { metrics: { rejectedPayloads: 3 } };
    },
  },
  {
    id: 'T2-F1.9-04',
    tier: 2,
    features: ['F1.9'],
    title: 'Idempotent key-up and duplicate key-down tracking',
    description:
      'Sends key-up on an unpressed key (succeeding with 0 held keys), then sends duplicate down=true on scancode 0x2A and verifies release_all_keys counts 1 held entry.',
    timeoutMs: 20000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      const upRes = await client.rpcOk('inject_key', { scancode: 0x2a, down: false });
      assertSendInputOutcome(ctx, upRes, 1, desk.isInteractiveDefaultDesktop);

      await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.equal(rel.keysReleased, 1);
      return { metrics: rel };
    },
  },
  {
    id: 'T2-F1.9-05',
    tier: 2,
    features: ['F1.9'],
    title: 'Mixed modifier + non-modifier release and GetAsyncKeyState check',
    description:
      'Focuses isolated tkinter window, holds scancode 0x1E (A) and scancode 0x2A (LShift), invokes release_all_keys (keysReleased=2), and verifies GetAsyncKeyState shows neither stuck.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      if (desk.isInteractiveDefaultDesktop) {
        const tkWin = await launchIsolatedTkWindow(ctx);
        await tkWin.focus();
        const fg = await getForegroundHwnd(ctx);
        ctx.assert.equal(fg, tkWin.rootHwnd, `Expected tkWin foreground (${tkWin.rootHwnd}), got ${fg}`);
      }

      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      await client.rpcOk('inject_key', { scancode: 0x2a, down: true });
      await client.rpcOk('inject_key', { scancode: 0x1e, down: true });
      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.equal(rel.keysReleased, 2);

      await sleep(40);
      // VK_A=0x41, VK_LSHIFT=0xA0, VK_SHIFT=0x10
      const states = await getAsyncKeyStates(ctx, [0x41, 0xa0, 0x10]);
      ctx.assert.equal(states['65'].isDown, false, 'VK_A must not remain stuck down');
      ctx.assert.equal(states['160'].isDown, false, 'VK_LSHIFT must not remain stuck down');
      ctx.assert.equal(states['16'].isDown, false, 'VK_SHIFT must not remain stuck down');
      return { metrics: { released: rel, states } };
    },
  },
];
