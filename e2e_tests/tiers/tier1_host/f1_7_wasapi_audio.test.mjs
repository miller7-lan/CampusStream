import { connectAgentTcp } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.7-01',
    tier: 1,
    features: ['F1.7'],
    title: 'WASAPI loopback open and fast < 500ms stop_stream',
    description:
      'Starts stream with audioSource="wasapi", audioCodec="opus", audioFrameMs=10 and verifies 48kHz stereo config and < 500ms stop_stream teardown.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'wasapi',
          audioCodec: 'opus',
          audioFrameMs: 10,
        },
        12000
      );
      ctx.assert.equal(started.audio.ok, true);
      ctx.assert.equal(started.audio.source, 'wasapi');
      ctx.assert.equal(started.audio.sampleRate, 48000);
      ctx.assert.equal(started.audio.channels, 2);
      ctx.assert.equal(started.audio.frameMs, 10);

      const t0 = Date.now();
      const stopped = await client.rpcOk('stop_stream', {}, 8000);
      const stopMs = Date.now() - t0;
      ctx.assert.equal(stopped.audio.wasRunning, true);
      ctx.assert.assertLatencyUnder(stopMs, 500, 'WASAPI stop_stream');
      return { metrics: { stopMs, codec: started.audio.codec } };
    },
  },
  {
    id: 'T1-F1.7-02',
    tier: 1,
    features: ['F1.7'],
    title: 'Synthetic 440Hz 10ms Opus audio framing',
    description:
      'Streams synthetic 440Hz audio encoded to 10ms Opus frames and verifies >=10 frames with 48kHz stereo metadata, contiguous seq, and monotonic tCapUs.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'synthetic',
          audioCodec: 'opus',
          audioFrameMs: 10,
          syntheticFreqHz: 440,
        },
        12000
      );
      ctx.assert.equal(started.audio.codec, 'opus');
      const frames = await client.waitForAudioFrames(10, 6000);
      let prevCap = -1;
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        ctx.assert.equal(f.meta.sampleRate, 48000);
        ctx.assert.equal(f.meta.channels, 2);
        ctx.assert.equal(f.meta.codec, 'opus');
        ctx.assert.equal(f.meta.seq, i);
        ctx.assert.equal(f.meta.payloadBytes, f.payload.length);
        ctx.assert.ok(f.payload.length > 0);
        ctx.assert.ok(f.meta.tCapUs >= prevCap);
        prevCap = f.meta.tCapUs;
      }
      await client.rpcOk('stop_stream');
      return { metrics: { audioFrames: frames.length, firstOpusBytes: frames[0].payload.length } };
    },
  },
  {
    id: 'T1-F1.7-03',
    tier: 1,
    features: ['F1.7'],
    title: 'Synthetic 20ms Opus audio framing',
    description:
      'Configures audioFrameMs=20 with Opus encoding and verifies audio.frameMs=20 and valid non-empty Opus packets.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'synthetic',
          audioCodec: 'opus',
          audioFrameMs: 20,
        },
        12000
      );
      ctx.assert.equal(started.audio.frameMs, 20);
      ctx.assert.equal(started.audio.codec, 'opus');
      const frames = await client.waitForAudioFrames(6, 6000);
      for (const f of frames) {
        ctx.assert.equal(f.meta.codec, 'opus');
        ctx.assert.ok(f.payload.length > 0);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { audioFrames: frames.length } };
    },
  },
  {
    id: 'T1-F1.7-04',
    tier: 1,
    features: ['F1.7'],
    title: 'Raw PCM s16le 10ms and 20ms exact payload byte sizes',
    description:
      'Verifies raw PCM s16le synthetic frames emit exact 1920-byte chunks at 10ms and 3840-byte chunks at 20ms (48kHz * 2ch * 2B).',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'synthetic',
          audioCodec: 'pcm',
          audioFrameMs: 10,
        },
        12000
      );
      const pcm10 = await client.waitForAudioFrames(5, 6000);
      for (const f of pcm10) {
        ctx.assert.equal(f.meta.codec, 'pcm');
        ctx.assert.equal(f.payload.length, 1920);
      }
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      await client.rpcOk(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'synthetic',
          audioCodec: 'pcm',
          audioFrameMs: 20,
        },
        12000
      );
      const pcm20 = await client.waitForAudioFrames(5, 6000);
      for (const f of pcm20) {
        ctx.assert.equal(f.meta.codec, 'pcm');
        ctx.assert.equal(f.payload.length, 3840);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { pcm10Bytes: 1920, pcm20Bytes: 3840 } };
    },
  },
  {
    id: 'T1-F1.7-05',
    tier: 1,
    features: ['F1.7'],
    title: 'audioEnabled=false disables audio cleanly while video streams',
    description:
      'Starts stream with audioEnabled=false and confirms audio.enabled=false and zero audio_frame packets while video frames arrive.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.audio.ok, true);
      ctx.assert.equal(started.audio.enabled, false);
      const vframes = await client.waitForVideoFrames(8, 8000);
      ctx.assert.ok(vframes.length >= 8);
      ctx.assert.equal(client.audioFrames.length, 0, 'Expected zero audio frames when audioEnabled=false');
      await client.rpcOk('stop_stream');
      return { metrics: { videoFrames: vframes.length, audioFrames: client.audioFrames.length } };
    },
  },
];
