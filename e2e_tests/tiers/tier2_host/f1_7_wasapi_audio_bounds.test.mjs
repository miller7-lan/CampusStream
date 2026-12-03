import { connectAgentTcp } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.7-01',
    tier: 2,
    features: ['F1.7'],
    title: 'Rapid wasapi <-> synthetic audio rebind and < 500ms teardown recovery',
    description:
      'Cycles audioSource wasapi -> stop -> synthetic -> stop -> wasapi, verifying each stop_stream completes in < 500ms and audio seq increases monotonically.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const stopTimes = [];
      let prevMaxSeq = -1;

      for (const audioSource of ['wasapi', 'synthetic', 'wasapi']) {
        client.clearCapturedEvents();
        const started = await client.rpcOk(
          'start_stream',
          {
            source: 'testpattern',
            presetId: 'smooth',
            audioEnabled: true,
            audioSource,
            audioCodec: 'opus',
            audioFrameMs: 10,
          },
          12000
        );
        ctx.assert.equal(started.audio.source, audioSource);
        if (audioSource === 'synthetic') {
          const af = await client.waitForAudioFrames(4, 5000);
          ctx.assert.ok(af[0].meta.seq > prevMaxSeq);
          prevMaxSeq = af[af.length - 1].meta.seq;
        }
        const t0 = Date.now();
        await client.rpcOk('stop_stream');
        const stopMs = Date.now() - t0;
        stopTimes.push(stopMs);
        ctx.assert.assertLatencyUnder(stopMs, 500, `stop_stream for ${audioSource}`);
      }
      return { metrics: { stopTimesMs: stopTimes } };
    },
  },
  {
    id: 'T2-F1.7-02',
    tier: 2,
    features: ['F1.7'],
    title: 'Zero-frequency silence (0 Hz) PCM boundary',
    description:
      'Starts synthetic audio with syntheticFreqHz=0, audioCodec="pcm", audioFrameMs=10 and verifies exact 1920-byte zeroed PCM payloads.',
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
          syntheticFreqHz: 0,
        },
        12000
      );
      const frames = await client.waitForAudioFrames(4, 6000);
      const zeros = Buffer.alloc(1920, 0);
      for (const f of frames) {
        ctx.assert.equal(f.payload.length, 1920);
        ctx.assert.equal(f.payload.compare(zeros), 0, 'Expected silent all-zero PCM buffer for 0Hz');
      }
      await client.rpcOk('stop_stream');
      return { metrics: { silentFrames: frames.length } };
    },
  },
  {
    id: 'T2-F1.7-03',
    tier: 2,
    features: ['F1.7'],
    title: 'Invalid audioFrameMs values (5 and 15) rejected with ValueError',
    description:
      'Rejects unsupported audioFrameMs=5 and audioFrameMs=15 with ValueError and confirms agent remains responsive.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      for (const badMs of [5, 15]) {
        await client.rpcErr(
          'start_stream',
          {
            source: 'testpattern',
            presetId: 'smooth',
            audioEnabled: true,
            audioSource: 'synthetic',
            audioFrameMs: badMs,
          },
          'ValueError'
        );
      }
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { rejectedFrameMs: [5, 15] } };
    },
  },
  {
    id: 'T2-F1.7-04',
    tier: 2,
    features: ['F1.7'],
    title: 'Invalid audioCodec ("aac") rejected with ValueError',
    description:
      'Attempts start_stream with unsupported audioCodec="aac" and asserts ValueError rejection.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'synthetic',
          audioCodec: 'aac',
        },
        'ValueError'
      );
      ctx.assert.match(err.message, /audioCodec|codec/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.7-05',
    tier: 2,
    features: ['F1.7'],
    title: 'Invalid audioSource ("alsa_bogus") rejected with ValueError',
    description:
      'Attempts start_stream with unsupported audioSource="alsa_bogus" and asserts ValueError rejection.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        {
          source: 'testpattern',
          presetId: 'smooth',
          audioEnabled: true,
          audioSource: 'alsa_bogus',
        },
        'ValueError'
      );
      ctx.assert.match(err.message, /Unsupported audio source/i);
      return { metrics: { errorCode: err.code } };
    },
  },
];
