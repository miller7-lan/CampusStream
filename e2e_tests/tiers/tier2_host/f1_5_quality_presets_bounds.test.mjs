import { connectAgentTcp } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.5-01',
    tier: 2,
    features: ['F1.5'],
    title: 'Lower bitrate boundary (500 kbps accepted vs 499 kbps rejected)',
    description:
      'Confirms bitrateKbps=500 starts and streams while bitrateKbps=499 is rejected with ValueError.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', bitrateKbps: 499, audioEnabled: false },
        'ValueError'
      );
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', bitrateKbps: 500, audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.bitrateKbps, 500);
      await client.waitForVideoFrames(2, 6000);
      await client.rpcOk('stop_stream');
      return { metrics: { minBitrateKbps: 500 } };
    },
  },
  {
    id: 'T2-F1.5-02',
    tier: 2,
    features: ['F1.5'],
    title: 'Upper bitrate boundary (250000 kbps accepted vs 250001 kbps rejected)',
    description:
      'Confirms bitrateKbps=250000 starts and streams while bitrateKbps=250001 is rejected with ValueError.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'max', bitrateKbps: 250001, audioEnabled: false },
        'ValueError'
      );
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'max', bitrateKbps: 250000, audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.bitrateKbps, 250000);
      await client.waitForVideoFrames(2, 6000);
      await client.rpcOk('stop_stream');
      return { metrics: { maxBitrateKbps: 250000 } };
    },
  },
  {
    id: 'T2-F1.5-03',
    tier: 2,
    features: ['F1.5'],
    title: 'Unknown presetId rejected with KeyError',
    description:
      'Requests start_stream with presetId="nonexistent" and verifies ok=false with error.code="KeyError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'nonexistent', audioEnabled: false },
        'KeyError'
      );
      ctx.assert.match(err.message, /Unknown presetId/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.5-04',
    tier: 2,
    features: ['F1.5'],
    title: 'Resolution lower boundary (128x128 accepted vs 126x128 / 128x126 rejected)',
    description:
      'Verifies 128x128 streams under testpattern/cpu while sub-minimum 126x128 and 128x126 are rejected with ValueError.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', width: 126, height: 128, encoderMode: 'cpu', audioEnabled: false },
        'ValueError'
      );
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', width: 128, height: 126, encoderMode: 'cpu', audioEnabled: false },
        'ValueError'
      );
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', width: 128, height: 128, encoderMode: 'cpu', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.width, 128);
      ctx.assert.equal(started.video.preset.height, 128);
      const frames = await client.waitForVideoFrames(2, 6000);
      ctx.assert.equal(frames[0].meta.width, 128);
      await client.rpcOk('stop_stream');
      return { metrics: { minResolution: '128x128' } };
    },
  },
  {
    id: 'T2-F1.5-05',
    tier: 2,
    features: ['F1.5'],
    title: 'FPS boundary values (10 and 240 accepted vs 9 and 241 rejected)',
    description:
      'Checks fps=10 and fps=240 start cleanly in start_stream while fps=9 and fps=241 fail with ValueError.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', fps: 9, audioEnabled: false },
        'ValueError'
      );
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', fps: 241, audioEnabled: false },
        'ValueError'
      );

      const sLow = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', fps: 10, audioEnabled: false },
        12000
      );
      ctx.assert.equal(sLow.video.preset.fps, 10);
      await client.rpcOk('stop_stream');

      const sHigh = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', fps: 240, audioEnabled: false },
        12000
      );
      ctx.assert.equal(sHigh.video.preset.fps, 240);
      await client.rpcOk('stop_stream');
      return { metrics: { acceptedFps: [10, 240] } };
    },
  },
];
