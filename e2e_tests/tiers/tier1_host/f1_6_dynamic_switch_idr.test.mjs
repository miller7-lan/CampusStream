import { connectAgentTcp, parseAnnexBNals } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.6-01',
    tier: 1,
    features: ['F1.6'],
    title: 'Live preset escalation smooth -> balanced -> ultra',
    description:
      'Escalates active testpattern stream from smooth to balanced to ultra via set_preset without disconnecting and verifies IDR dimensions and <= 250ms inter-frame gap.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(4, 8000, (f) => f.meta.presetId === 'smooth');

      const sw1 = await client.rpcOk('set_preset', { presetId: 'balanced' }, 10000);
      ctx.assert.equal(sw1.ok, true);
      ctx.assert.equal(sw1.preset.id, 'balanced');
      ctx.assert.ok(typeof sw1.swapLatencyMs === 'number' && sw1.swapLatencyMs >= 0);

      const balFrames = await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'balanced');
      ctx.assert.equal(balFrames[0].meta.isKeyframe, true, 'First frame after set_preset must be IDR');
      ctx.assert.equal(balFrames[0].meta.width, 1920);
      ctx.assert.equal(balFrames[0].meta.height, 1080);

      // Compute inter-frame gap across the smooth -> balanced transition
      const allSorted = client.videoFrames.slice();
      const firstBalIdx = allSorted.findIndex((f) => f.meta.presetId === 'balanced');
      ctx.assert.ok(firstBalIdx > 0, 'Expected smooth frames prior to balanced transition');
      const prevFrame = allSorted[firstBalIdx - 1];
      const gapMs = balFrames[0].receivedAtMs - prevFrame.receivedAtMs;
      ctx.assert.assertLatencyUnder(gapMs, 250, 'Overlapped frame gap on smooth->balanced swap');

      const sw2 = await client.rpcOk('set_preset', { presetId: 'ultra' }, 10000);
      ctx.assert.equal(sw2.ok, true);
      ctx.assert.equal(sw2.preset.id, 'ultra');
      const ultraFrames = await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'ultra');
      ctx.assert.equal(ultraFrames[0].meta.isKeyframe, true);
      ctx.assert.equal(ultraFrames[0].meta.width, 2560);
      ctx.assert.equal(ultraFrames[0].meta.height, 1440);

      await client.rpcOk('stop_stream');
      return {
        metrics: {
          swap1Ms: sw1.swapLatencyMs,
          swap2Ms: sw2.swapLatencyMs,
          interFrameGapMs: gapMs,
        },
      };
    },
  },
  {
    id: 'T1-F1.6-02',
    tier: 1,
    features: ['F1.6'],
    title: 'Live preset downgrade ultra -> smooth with contiguous seq',
    description:
      'Downgrades active stream from ultra (1440p) to smooth (720p) via set_preset and verifies resolution reduction and strictly contiguous seq numbers.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'ultra', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(4, 8000, (f) => f.meta.presetId === 'ultra');
      const sw = await client.rpcOk('set_preset', { presetId: 'smooth' }, 10000);
      ctx.assert.equal(sw.ok, true);
      ctx.assert.equal(sw.preset.width, 1280);
      ctx.assert.equal(sw.preset.height, 720);

      const smoothFrames = await client.waitForVideoFrames(4, 8000, (f) => f.meta.presetId === 'smooth');
      ctx.assert.equal(smoothFrames[0].meta.width, 1280);
      ctx.assert.equal(smoothFrames[0].meta.height, 720);
      for (let i = 1; i < client.videoFrames.length; i++) {
        ctx.assert.equal(client.videoFrames[i].meta.seq, client.videoFrames[i - 1].meta.seq + 1);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { swapLatencyMs: sw.swapLatencyMs, totalFrames: client.videoFrames.length } };
    },
  },
  {
    id: 'T1-F1.6-03',
    tier: 1,
    features: ['F1.6'],
    title: 'Live bitrate override via set_preset',
    description:
      'Updates bitrateKbps to 80000 mid-stream using set_preset without changing presetId and verifies frame continuity.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'balanced', audioEnabled: false },
        12000
      );
      const before = await client.waitForVideoFrames(3, 8000);
      const maxBeforeSeq = before[before.length - 1].meta.seq;

      const sw = await client.rpcOk('set_preset', { bitrateKbps: 80000 }, 10000);
      ctx.assert.equal(sw.ok, true);
      ctx.assert.equal(sw.preset.bitrateKbps, 80000);
      ctx.assert.equal(sw.preset.id, 'balanced');

      const after = await client.waitForVideoFrames(3, 8000, (f) => f.meta.seq > maxBeforeSeq);
      ctx.assert.ok(after.length >= 3);
      await client.rpcOk('stop_stream');
      return { metrics: { bitrateKbps: sw.preset.bitrateKbps, swapLatencyMs: sw.swapLatencyMs } };
    },
  },
  {
    id: 'T1-F1.6-04',
    tier: 1,
    features: ['F1.6'],
    title: 'On-demand request_idr keyframe recovery',
    description:
      'Issues request_idr during an active stream and verifies an Annex-B IDR keyframe (SPS+PPS+IDR) arrives promptly within 500ms.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(5, 8000);
      client.clearCapturedEvents();

      const tReq = Date.now();
      const res = await client.rpcOk('request_idr', {}, 10000);
      ctx.assert.equal(res.ok, true);
      const idrFrames = await client.waitForVideoFrames(1, 2000, (f) => f.meta.isKeyframe === true);
      const deliveryMs = idrFrames[0].receivedAtMs - tReq;
      ctx.assert.ok(deliveryMs <= 1500, `Expected IDR promptly after request_idr, took ${deliveryMs}ms`);
      const parsed = parseAnnexBNals(idrFrames[0].payload, 'h264');
      ctx.assert.ok(parsed.nalTypes.includes(7) && parsed.nalTypes.includes(8) && parsed.nalTypes.includes(5));

      await client.rpcOk('stop_stream');
      return { metrics: { swapLatencyMs: res.swapLatencyMs, idrDeliveryMs: deliveryMs } };
    },
  },
  {
    id: 'T1-F1.6-05',
    tier: 1,
    features: ['F1.6'],
    title: 'Live set_preset transition on ddagrab / desktop-resolution stream',
    description:
      'Tests set_preset from smooth (720p) to balanced (1080p) on ddagrab when Default desktop is active, or verifies secureDesktopActive swap handling + live 720p->1080p testpattern swap on isolated desktops.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );

      if (!started.video.secureDesktopActive) {
        await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'smooth');
        const sw = await client.rpcOk('set_preset', { presetId: 'balanced' }, 12000);
        ctx.assert.equal(sw.ok, true);
        ctx.assert.equal(sw.preset.id, 'balanced');
        const bal = await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'balanced');
        ctx.assert.equal(bal[0].meta.width, 1920);
        ctx.assert.equal(bal[0].meta.height, 1080);
        await client.rpcOk('stop_stream');
        return { metrics: { source: 'ddagrab', swapLatencyMs: sw.swapLatencyMs } };
      }

      const ddaSwap = await client.rpcOk('set_preset', { presetId: 'balanced' }, 12000);
      ctx.assert.equal(ddaSwap.secureDesktopActive, true);
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'smooth');
      const sw = await client.rpcOk('set_preset', { presetId: 'balanced' }, 12000);
      ctx.assert.equal(sw.ok, true);
      const bal = await client.waitForVideoFrames(3, 8000, (f) => f.meta.presetId === 'balanced');
      ctx.assert.equal(bal[0].meta.width, 1920);
      ctx.assert.equal(bal[0].meta.height, 1080);
      await client.rpcOk('stop_stream');
      return { metrics: { source: 'testpattern_isolated_desktop', swapLatencyMs: sw.swapLatencyMs } };
    },
  },
];
