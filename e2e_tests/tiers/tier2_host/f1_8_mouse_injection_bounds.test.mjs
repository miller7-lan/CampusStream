import {
  assertSendInputOutcome,
  connectAgentTcp,
  getCursorPos,
  getDesktopInfo,
  sleep,
  snapshotWin32State,
} from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.8-01',
    tier: 2,
    features: ['F1.8'],
    title: 'Out-of-range xNorm/yNorm clamping (-0.5, 1.5) within virtual screen',
    description:
      'Sends normalized coordinates (-0.5, -0.5) and (1.5, 1.5) with buttons=0; verifies clamping succeeds without ValueError, cursor stays within virtual screen on Default desktop, and restores cursor.',
    timeoutMs: 20000,
    async run(ctx) {
      const snap = await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const vr = snap.virtualRect;
      const client = await connectAgentTcp(ctx);

      const r1 = await client.rpcOk('inject_mouse', { mode: 'abs', xNorm: -0.5, yNorm: -0.5, buttons: 0 });
      assertSendInputOutcome(ctx, r1, 1, desk.isInteractiveDefaultDesktop);
      if (desk.isInteractiveDefaultDesktop) {
        await sleep(30);
        const p1 = await getCursorPos(ctx);
        ctx.assert.ok(p1.x >= vr.x && p1.x <= vr.x + vr.width - 1);
        ctx.assert.ok(p1.y >= vr.y && p1.y <= vr.y + vr.height - 1);
      }

      const r2 = await client.rpcOk('inject_mouse', { mode: 'abs', xNorm: 1.5, yNorm: 1.5, buttons: 0 });
      assertSendInputOutcome(ctx, r2, 1, desk.isInteractiveDefaultDesktop);
      if (desk.isInteractiveDefaultDesktop) {
        await sleep(30);
        const p2 = await getCursorPos(ctx);
        ctx.assert.ok(p2.x >= vr.x && p2.x <= vr.x + vr.width - 1);
        ctx.assert.ok(p2.y >= vr.y && p2.y <= vr.y + vr.height - 1);
      }
      return { metrics: { interactiveDesktop: desk.isInteractiveDefaultDesktop, r1, r2 } };
    },
  },
  {
    id: 'T2-F1.8-02',
    tier: 2,
    features: ['F1.8'],
    title: 'Invalid non-numeric xNorm and dx rejected cleanly',
    description:
      'Sends xNorm="bad" and dx="bad" to inject_mouse and verifies ValueError rejection while agent stays responsive.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr('inject_mouse', { mode: 'abs', xNorm: 'bad', yNorm: 0.5 }, 'ValueError');
      await client.rpcErr('inject_mouse', { mode: 'rel', dx: 'bad', dy: 0 }, 'ValueError');
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { rejectedInvalidCoords: 2 } };
    },
  },
  {
    id: 'T2-F1.8-03',
    tier: 2,
    features: ['F1.8'],
    title: 'Unsupported mouse mode ("teleport") rejected with ValueError',
    description:
      'Sends mode="teleport" to inject_mouse and verifies ok=false with error.code="ValueError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr('inject_mouse', { mode: 'teleport' }, 'ValueError');
      ctx.assert.match(err.message, /Unsupported mouse mode/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.8-04',
    tier: 2,
    features: ['F1.8'],
    title: 'Unsupported mouse button ("sideways") rejected with ValueError',
    description:
      'Sends button="sideways" to inject_mouse and verifies ok=false with error.code="ValueError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr('inject_mouse', { button: 'sideways', down: true }, 'ValueError');
      ctx.assert.match(err.message, /Unsupported mouse button/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.8-05',
    tier: 2,
    features: ['F1.8'],
    title: 'Zero-button boundary sweep and no false UIPI warning',
    description:
      'Sweeps all 4 corners (0,0), (1,0), (1,1), (0,1) with buttons=0 on un-elevated desktop, verifying zero UIPI_ELEVATION_REQUIRED and cursor restoration.',
    timeoutMs: 20000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      for (const [xNorm, yNorm] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]) {
        const res = await client.rpcOk('inject_mouse', { mode: 'abs', xNorm, yNorm, buttons: 0 });
        assertSendInputOutcome(ctx, res, 1, desk.isInteractiveDefaultDesktop);
      }
      await sleep(100);
      const uipiEvents = client.statusEvents.filter((e) => e.type === 'UIPI_ELEVATION_REQUIRED');
      ctx.assert.equal(uipiEvents.length, 0, 'Unexpected UIPI_ELEVATION_REQUIRED on un-elevated test run');
      return { metrics: { cornersSwept: 4, interactiveDesktop: desk.isInteractiveDefaultDesktop } };
    },
  },
];
