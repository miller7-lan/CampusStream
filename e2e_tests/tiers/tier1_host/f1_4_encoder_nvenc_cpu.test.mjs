import { connectAgentTcp, parseAnnexBNals } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.4-01',
    tier: 1,
    features: ['F1.4'],
    title: 'Hardware h264_nvenc encoding verification',
    description:
      'Starts a testpattern stream with encoderMode="nvenc" and codec="h264_nvenc" and verifies NVENC mode and SPS(7)/PPS(8)/IDR(5) NAL units.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          encoderMode: 'nvenc',
          codec: 'h264_nvenc',
          audioEnabled: false,
        },
        12000
      );
      ctx.assert.equal(started.video.encoderMode, 'nvenc');
      ctx.assert.equal(started.video.preset.codec, 'h264_nvenc');
      const frames = await client.waitForVideoFrames(3, 8000);
      const idr = frames.find((f) => f.meta.isKeyframe);
      ctx.assert.ok(idr, 'Expected H.264 IDR keyframe');
      ctx.assert.equal(idr.meta.codec, 'h264');
      const parsed = parseAnnexBNals(idr.payload, 'h264');
      ctx.assert.ok(parsed.nalTypes.includes(7), `Expected H.264 SPS(7), got ${parsed.nalTypes}`);
      ctx.assert.ok(parsed.nalTypes.includes(8), `Expected H.264 PPS(8), got ${parsed.nalTypes}`);
      ctx.assert.ok(parsed.nalTypes.includes(5), `Expected H.264 IDR(5), got ${parsed.nalTypes}`);
      await client.rpcOk('stop_stream');
      return { metrics: { nalTypes: parsed.nalTypes } };
    },
  },
  {
    id: 'T1-F1.4-02',
    tier: 1,
    features: ['F1.4'],
    title: 'Hardware hevc_nvenc encoding verification',
    description:
      'Starts a testpattern stream with encoderMode="nvenc" and codec="hevc_nvenc" and verifies HEVC frames containing VPS(32), SPS(33), PPS(34), and IDR(19|20|21).',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          encoderMode: 'nvenc',
          codec: 'hevc_nvenc',
          audioEnabled: false,
        },
        12000
      );
      ctx.assert.equal(started.video.encoderMode, 'nvenc');
      ctx.assert.equal(started.video.preset.codec, 'hevc_nvenc');
      const frames = await client.waitForVideoFrames(3, 8000);
      const idr = frames.find((f) => f.meta.isKeyframe);
      ctx.assert.ok(idr, 'Expected HEVC IDR keyframe');
      ctx.assert.equal(idr.meta.codec, 'hevc');
      const parsed = parseAnnexBNals(idr.payload, 'hevc');
      ctx.assert.ok(parsed.nalTypes.includes(32), `Expected HEVC VPS(32), got ${parsed.nalTypes}`);
      ctx.assert.ok(parsed.nalTypes.includes(33), `Expected HEVC SPS(33), got ${parsed.nalTypes}`);
      ctx.assert.ok(parsed.nalTypes.includes(34), `Expected HEVC PPS(34), got ${parsed.nalTypes}`);
      ctx.assert.ok(
        parsed.nalTypes.some((t) => t === 19 || t === 20 || t === 21),
        `Expected HEVC IRAP/IDR(19|20|21), got ${parsed.nalTypes}`
      );
      await client.rpcOk('stop_stream');
      return { metrics: { nalTypes: parsed.nalTypes } };
    },
  },
  {
    id: 'T1-F1.4-03',
    tier: 1,
    features: ['F1.4'],
    title: 'Explicit CPU libx264 software encoding',
    description:
      'Starts a stream with encoderMode="cpu" and verifies preset.codec="libx264", encoderMode="cpu", and valid H.264 Annex-B frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', encoderMode: 'cpu', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.encoderMode, 'cpu');
      ctx.assert.equal(started.video.preset.codec, 'libx264');
      const frames = await client.waitForVideoFrames(4, 8000);
      const parsed = parseAnnexBNals(frames[0].payload, 'h264');
      ctx.assert.ok(parsed.nalTypes.includes(7) && parsed.nalTypes.includes(5));
      await client.rpcOk('stop_stream');
      return { metrics: { frameCount: frames.length } };
    },
  },
  {
    id: 'T1-F1.4-04',
    tier: 1,
    features: ['F1.4'],
    title: 'auto mode selects NVENC on capable RTX 4060 GPU',
    description:
      'Starts a 1280x720 stream with encoderMode="auto" and verifies hardware NVENC selection and valid encode timestamps.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', encoderMode: 'auto', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.encoderMode, 'nvenc');
      const frames = await client.waitForVideoFrames(4, 8000);
      for (const f of frames) {
        ctx.assert.ok(f.meta.tEncEndUs >= f.meta.tEncStartUs);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { encoderMode: started.video.encoderMode } };
    },
  },
  {
    id: 'T1-F1.4-05',
    tier: 1,
    features: ['F1.4'],
    title: 'Live ddagrab / 1080p paired with h264_nvenc hardware path',
    description:
      'Starts balanced (1920x1080) with encoderMode="nvenc" (via ddagrab on Default desktop or testpattern after ddagrab SECURE_DESKTOP_ACTIVE probe) and verifies 1080p NVENC frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'balanced', encoderMode: 'nvenc', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.encoderMode, 'nvenc');
      if (started.video.secureDesktopActive) {
        await client.rpcOk('stop_stream');
        client.clearCapturedEvents();
        const s2 = await client.rpcOk(
          'start_stream',
          { source: 'testpattern', presetId: 'balanced', encoderMode: 'nvenc', audioEnabled: false },
          12000
        );
        ctx.assert.equal(s2.video.encoderMode, 'nvenc');
      }
      const frames = await client.waitForVideoFrames(4, 8000);
      for (const f of frames) {
        ctx.assert.equal(f.meta.width, 1920);
        ctx.assert.equal(f.meta.height, 1080);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { framesReceived: frames.length } };
    },
  },
];
