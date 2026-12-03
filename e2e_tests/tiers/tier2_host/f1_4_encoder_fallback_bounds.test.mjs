import { connectAgentTcp, parseAnnexBNals } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.4-01',
    tier: 2,
    features: ['F1.4'],
    title: 'Real automatic NVENC -> CPU fallback on 4100x720 H.264 width',
    description:
      'Starts testpattern with encoderMode="auto", codec="h264_nvenc", and width=4100 (>4096 NVENC limit) and verifies ENCODER_FALLBACK_CPU, libx264 switch, and 4100x720 frames.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          encoderMode: 'auto',
          codec: 'h264_nvenc',
          width: 4100,
          height: 720,
          fps: 30,
          bitrateKbps: 4000,
          audioEnabled: false,
        },
        15000
      );
      ctx.assert.equal(started.video.encoderMode, 'cpu');
      ctx.assert.equal(started.video.preset.codec, 'libx264');
      const fb = await client.waitForStatus('ENCODER_FALLBACK_CPU', 4000);
      ctx.assert.equal(fb.detail.codec, 'libx264');

      const frames = await client.waitForVideoFrames(3, 8000);
      ctx.assert.equal(frames[0].meta.width, 4100);
      ctx.assert.equal(frames[0].meta.height, 720);
      const parsed = parseAnnexBNals(frames[0].payload, 'h264');
      ctx.assert.ok(parsed.nalTypes.includes(7) && parsed.nalTypes.includes(5));
      await client.rpcOk('stop_stream');
      return { metrics: { fallbackCodec: fb.detail.codec, frameWidth: frames[0].meta.width } };
    },
  },
  {
    id: 'T2-F1.4-02',
    tier: 2,
    features: ['F1.4'],
    title: 'Post-fallback set_preset stays in CPU libx264 mode',
    description:
      'After triggering ENCODER_FALLBACK_CPU, calls set_preset(balanced, codec="h264_nvenc") and verifies the stream stays on libx264 cleanly.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          encoderMode: 'auto',
          codec: 'h264_nvenc',
          width: 4100,
          height: 720,
          fps: 30,
          bitrateKbps: 4000,
          audioEnabled: false,
        },
        15000
      );
      await client.waitForStatus('ENCODER_FALLBACK_CPU', 4000);
      client.clearCapturedEvents();
      const sw = await client.rpcOk(
        'set_preset',
        { presetId: 'balanced', codec: 'h264_nvenc' },
        10000
      );
      ctx.assert.equal(sw.preset.codec, 'libx264');
      const frames = await client.waitForVideoFrames(2, 8000, (f) => f.meta.presetId === 'balanced');
      ctx.assert.equal(frames[0].meta.width, 1920);
      await client.rpcOk('stop_stream');
      return { metrics: { postFallbackCodec: sw.preset.codec } };
    },
  },
  {
    id: 'T2-F1.4-03',
    tier: 2,
    features: ['F1.4'],
    title: 'Unsupported codec name rejected with ValueError',
    description:
      'Passes codec="vp9_invalid" to start_stream and asserts ok=false with error.code="ValueError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', codec: 'vp9_invalid', audioEnabled: false },
        'ValueError'
      );
      ctx.assert.match(err.message, /Unsupported codec/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.4-04',
    tier: 2,
    features: ['F1.4'],
    title: 'Unsupported encoderMode rejected with ValueError',
    description:
      'Passes encoderMode="qsv_bogus" to start_stream and asserts ok=false with error.code="ValueError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', encoderMode: 'qsv_bogus', audioEnabled: false },
        'ValueError'
      );
      ctx.assert.match(err.message, /Unsupported encoderMode/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.4-05',
    tier: 2,
    features: ['F1.4'],
    title: 'Codec alias normalization (h264/hevc and cpu override)',
    description:
      'Verifies codec="h264" normalizes to h264_nvenc, codec="hevc" normalizes to hevc_nvenc, and encoderMode="cpu" with codec="h264" resolves to libx264.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const s1 = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', codec: 'h264', encoderMode: 'nvenc', audioEnabled: false },
        12000
      );
      ctx.assert.equal(s1.video.preset.codec, 'h264_nvenc');
      await client.rpcOk('stop_stream');

      const s2 = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', codec: 'hevc', encoderMode: 'nvenc', audioEnabled: false },
        12000
      );
      ctx.assert.equal(s2.video.preset.codec, 'hevc_nvenc');
      await client.rpcOk('stop_stream');

      const s3 = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', codec: 'h264', encoderMode: 'cpu', audioEnabled: false },
        12000
      );
      ctx.assert.equal(s3.video.preset.codec, 'libx264');
      await client.rpcOk('stop_stream');
      return { metrics: { aliases: [s1.video.preset.codec, s2.video.preset.codec, s3.video.preset.codec] } };
    },
  },
];
