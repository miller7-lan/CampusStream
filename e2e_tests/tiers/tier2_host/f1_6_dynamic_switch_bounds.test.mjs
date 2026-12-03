import { connectAgentTcp, getChildFfmpegPids } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.6-01',
    tier: 2,
    features: ['F1.6'],
    title: 'set_preset rejected with RuntimeError when stream is stopped',
    description:
      'Calls set_preset before start_stream and verifies ok=false with error.code="RuntimeError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr('set_preset', { presetId: 'balanced' }, 'RuntimeError');
      ctx.assert.match(err.message, /not running/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.6-02',
    tier: 2,
    features: ['F1.6'],
    title: 'request_idr rejected with RuntimeError when stream is stopped',
    description:
      'Calls request_idr without an active stream and verifies ok=false with error.code="RuntimeError".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr('request_idr', {}, 'RuntimeError');
      ctx.assert.match(err.message, /not running/i);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.6-03',
    tier: 2,
    features: ['F1.6'],
    title: 'Invalid presetId in set_preset mid-stream preserves active stream',
    description:
      'Calls set_preset(presetId="bogus") during an active stream, expects KeyError, and confirms the active stream keeps delivering frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const before = await client.waitForVideoFrames(3, 8000);
      const maxSeq = before[before.length - 1].meta.seq;

      await client.rpcErr('set_preset', { presetId: 'bogus' }, 'KeyError');
      const after = await client.waitForVideoFrames(3, 6000, (f) => f.meta.seq > maxSeq);
      ctx.assert.equal(after[0].meta.presetId, 'smooth');
      await client.rpcOk('stop_stream');
      return { metrics: { framesAfterError: after.length } };
    },
  },
  {
    id: 'T2-F1.6-04',
    tier: 2,
    features: ['F1.6'],
    title: 'Out-of-range bitrateKbps in set_preset preserves active stream',
    description:
      'Calls set_preset(bitrateKbps=999999) mid-stream, expects ValueError, and confirms stream continues emitting frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const before = await client.waitForVideoFrames(3, 8000);
      const maxSeq = before[before.length - 1].meta.seq;

      await client.rpcErr('set_preset', { bitrateKbps: 999999 }, 'ValueError');
      const after = await client.waitForVideoFrames(3, 6000, (f) => f.meta.seq > maxSeq);
      ctx.assert.ok(after.length >= 3);
      await client.rpcOk('stop_stream');
      return { metrics: { framesAfterError: after.length } };
    },
  },
  {
    id: 'T2-F1.6-05',
    tier: 2,
    features: ['F1.6'],
    title: 'Rapid preset thrash + request_idr leaks zero ffmpeg.exe processes',
    description:
      'Executes rapid set_preset transitions smooth -> balanced -> ultra -> smooth plus request_idr, verifying monotonic seq and zero leaked child ffmpeg.exe after stop_stream.',
    timeoutMs: 35000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(2, 8000);

      await client.rpcOk('set_preset', { presetId: 'balanced' }, 10000);
      await client.rpcOk('set_preset', { presetId: 'ultra' }, 10000);
      await client.rpcOk('set_preset', { presetId: 'smooth' }, 10000);
      const idr = await client.rpcOk('request_idr', {}, 10000);
      ctx.assert.equal(idr.ok, true);

      const frames = await client.waitForVideoFrames(2, 6000, (f) => f.meta.presetId === 'smooth');
      ctx.assert.ok(frames.length >= 2);
      for (let i = 1; i < client.videoFrames.length; i++) {
        ctx.assert.ok(
          client.videoFrames[i].meta.seq > client.videoFrames[i - 1].meta.seq,
          'Video seq must remain strictly increasing across rapid swaps'
        );
      }

      await client.rpcOk('stop_stream');
      const leaked = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.equal(leaked.length, 0, `Leaked ffmpeg.exe PIDs after preset thrash: ${leaked}`);
      return { metrics: { totalFrames: client.videoFrames.length, leakedCount: leaked.length } };
    },
  },
];
