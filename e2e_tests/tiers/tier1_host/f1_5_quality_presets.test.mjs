import { connectAgentTcp } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.5-01',
    tier: 1,
    features: ['F1.5'],
    title: 'Preset catalog exposes >= 4 CBR presets ordered by index',
    description:
      'Queries list_displays and verifies presets smooth, balanced, ultra, and max are present, ordered by index, and configured for CBR.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const res = await client.rpcOk('list_displays');
      ctx.assert.ok(Array.isArray(res.presets) && res.presets.length >= 4);
      const ids = res.presets.map((p) => p.id);
      ctx.assert.deepEqual(ids.slice(0, 4), ['smooth', 'balanced', 'ultra', 'max']);
      for (let i = 0; i < res.presets.length; i++) {
        const p = res.presets[i];
        ctx.assert.equal(p.rc, 'cbr');
        if (i > 0) {
          ctx.assert.ok(p.index > res.presets[i - 1].index);
        }
      }
      return { metrics: { presetIds: ids } };
    },
  },
  {
    id: 'T1-F1.5-02',
    tier: 1,
    features: ['F1.5'],
    title: 'smooth (720p30) and balanced (1080p60) preset streams',
    description:
      'Starts smooth and balanced streams and verifies emitted video frames match each preset width, height, and presetId.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const s1 = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      ctx.assert.equal(s1.video.preset.width, 1280);
      ctx.assert.equal(s1.video.preset.height, 720);
      ctx.assert.equal(s1.video.preset.fps, 30);
      ctx.assert.equal(s1.video.preset.bitrateKbps, 4000);
      const f1 = await client.waitForVideoFrames(3, 8000);
      ctx.assert.equal(f1[0].meta.width, 1280);
      ctx.assert.equal(f1[0].meta.height, 720);
      ctx.assert.equal(f1[0].meta.presetId, 'smooth');
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      const s2 = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'balanced', audioEnabled: false },
        12000
      );
      ctx.assert.equal(s2.video.preset.width, 1920);
      ctx.assert.equal(s2.video.preset.height, 1080);
      ctx.assert.equal(s2.video.preset.fps, 60);
      ctx.assert.equal(s2.video.preset.bitrateKbps, 20000);
      const f2 = await client.waitForVideoFrames(3, 8000);
      ctx.assert.equal(f2[0].meta.width, 1920);
      ctx.assert.equal(f2[0].meta.height, 1080);
      ctx.assert.equal(f2[0].meta.presetId, 'balanced');
      await client.rpcOk('stop_stream');
      return { metrics: { smoothOk: true, balancedOk: true } };
    },
  },
  {
    id: 'T1-F1.5-03',
    tier: 1,
    features: ['F1.5'],
    title: 'ultra (1440p60, 50 Mbps) CBR preset stream',
    description:
      'Starts ultra preset and verifies 2560x1440 resolution, 50000 kbps target bitrate, and delivered 1440p video frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'ultra', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.width, 2560);
      ctx.assert.equal(started.video.preset.height, 1440);
      ctx.assert.equal(started.video.preset.bitrateKbps, 50000);
      const frames = await client.waitForVideoFrames(4, 8000);
      for (const f of frames) {
        ctx.assert.equal(f.meta.width, 2560);
        ctx.assert.equal(f.meta.height, 1440);
        ctx.assert.equal(f.meta.presetId, 'ultra');
      }
      await client.rpcOk('stop_stream');
      return { metrics: { framesReceived: frames.length } };
    },
  },
  {
    id: 'T1-F1.5-04',
    tier: 1,
    features: ['F1.5'],
    title: 'max high-bitrate (160 Mbps) CBR stream',
    description:
      'Runs max preset with bitrateKbps=160000 on animated testpattern and verifies high-throughput (>60 Mbps) CBR output.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'max', bitrateKbps: 160000, audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.bitrateKbps, 160000);
      await client.waitForVideoFrames(5, 8000);
      client.clearCapturedEvents();
      const t0 = Date.now();
      const batch = await client.waitForVideoFrames(45, 8000);
      const elapsedSec = Math.max(0.1, (Date.now() - t0) / 1000);
      const totalBytes = batch.reduce((acc, f) => acc + f.payload.length, 0);
      const measuredMbps = (totalBytes * 8) / (elapsedSec * 1e6);
      ctx.assert.ok(
        measuredMbps > 60,
        `Expected high-bitrate CBR throughput > 60 Mbps, measured ${measuredMbps.toFixed(2)} Mbps`
      );
      await client.rpcOk('stop_stream');
      return { metrics: { measuredMbps: Number(measuredMbps.toFixed(2)), frameCount: batch.length } };
    },
  },
  {
    id: 'T1-F1.5-05',
    tier: 1,
    features: ['F1.5'],
    title: 'max 120 fps preset configuration',
    description:
      'Starts max preset with fps=120 and bitrateKbps=160000 and confirms preset.fps=120 and high-rate frame streaming.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'max', fps: 120, bitrateKbps: 160000, audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.fps, 120);
      ctx.assert.equal(started.video.preset.bitrateKbps, 160000);
      const frames = await client.waitForVideoFrames(20, 8000);
      ctx.assert.ok(frames.length >= 20);
      await client.rpcOk('stop_stream');
      return { metrics: { fps: started.video.preset.fps, framesReceived: frames.length } };
    },
  },
];
