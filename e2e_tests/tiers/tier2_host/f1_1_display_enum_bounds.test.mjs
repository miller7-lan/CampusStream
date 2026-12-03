import { connectAgentTcp } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.1-01',
    tier: 2,
    features: ['F1.1'],
    title: 'Non-existent displayId (\\\\.\\DISPLAY99) rejected cleanly',
    description:
      'Attempts start_stream with non-existent displayId \\\\.\\DISPLAY99 under ddagrab and verifies KeyError rejection while agent remains alive for ping.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        { displayId: '\\\\.\\DISPLAY99', source: 'ddagrab', audioEnabled: false },
        'KeyError'
      );
      ctx.assert.match(err.message, /DISPLAY99/i);
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.1-02',
    tier: 2,
    features: ['F1.1'],
    title: 'Malformed and whitespace displayId values rejected',
    description:
      'Sends malformed string "NO_SUCH_MON" and whitespace-only "   " as displayId to start_stream(ddagrab) and verifies structured errors without crashing.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const e1 = await client.rpcErr(
        'start_stream',
        { displayId: 'NO_SUCH_MON', source: 'ddagrab', audioEnabled: false },
        'KeyError'
      );
      const e2 = await client.rpcErr(
        'start_stream',
        { displayId: '   ', source: 'ddagrab', audioEnabled: false },
        'KeyError'
      );
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { err1: e1.code, err2: e2.code } };
    },
  },
  {
    id: 'T2-F1.1-03',
    tier: 2,
    features: ['F1.1'],
    title: 'Non-string displayId types rejected cleanly',
    description:
      'Passes integer 12345 and object {} as displayId to start_stream(ddagrab) and verifies structured error responses and agent liveness.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const e1 = await client.rpcErr('start_stream', {
        displayId: 12345,
        source: 'ddagrab',
        audioEnabled: false,
      });
      const e2 = await client.rpcErr('start_stream', {
        displayId: { bad: 1 },
        source: 'ddagrab',
        audioEnabled: false,
      });
      ctx.assert.ok(e1.code && e2.code);
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { err1: e1.code, err2: e2.code } };
    },
  },
  {
    id: 'T2-F1.1-04',
    tier: 2,
    features: ['F1.1'],
    title: 'Repeated list_displays determinism across stream lifecycle',
    description:
      'Calls list_displays before, during, and after a ddagrab stream and asserts identical display IDs and bounding rectangles.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const d1 = await client.rpcOk('list_displays');
      await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const d2 = await client.rpcOk('list_displays');
      await client.rpcOk('stop_stream');
      const d3 = await client.rpcOk('list_displays');

      const simplify = (list) => list.displays.map((d) => ({ id: d.id, rect: d.rect, isPrimary: d.isPrimary }));
      ctx.assert.deepEqual(simplify(d2), simplify(d1));
      ctx.assert.deepEqual(simplify(d3), simplify(d1));
      return { metrics: { displayCount: d1.displays.length } };
    },
  },
  {
    id: 'T2-F1.1-05',
    tier: 2,
    features: ['F1.1'],
    title: 'Clean stream recovery after failed displayId selection',
    description:
      'Follows a rejected start_stream(invalid displayId) with a valid start_stream(primary displayId) and verifies ddagrab frames flow normally.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];

      await client.rpcErr(
        'start_stream',
        { displayId: '\\\\.\\DISPLAY77', source: 'ddagrab', audioEnabled: false },
        'KeyError'
      );

      const started = await client.rpcOk(
        'start_stream',
        { displayId: primary.id, source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.displayId, primary.id);
      if (!started.video.secureDesktopActive) {
        const frames = await client.waitForVideoFrames(3, 8000);
        ctx.assert.ok(frames.length >= 3);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { recoveredDisplayId: started.video.displayId } };
    },
  },
];
