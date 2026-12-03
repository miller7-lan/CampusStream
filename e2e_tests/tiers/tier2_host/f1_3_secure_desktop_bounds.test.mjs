import {
  connectAgentTcp,
  getChildFfmpegPids,
  getDesktopInfo,
  killSinglePid,
  sleep,
} from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.3-01',
    tier: 2,
    features: ['F1.3'],
    title: 'Agent continuity on external child ffmpeg.exe termination',
    description:
      'Terminates only the spawned agent child ffmpeg.exe process during streaming and verifies agent survives, responds to ping, and restarts cleanly.',
    timeoutMs: 25000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const source = desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern';
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source, presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(2, 6000);
      const pids = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.ok(pids.length >= 1, 'Expected active child ffmpeg.exe PID');

      await killSinglePid(ctx, pids[0]);
      await sleep(250);

      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      await client.rpcOk(
        'start_stream',
        { source, presetId: 'smooth', audioEnabled: false },
        12000
      );
      const recovered = await client.waitForVideoFrames(2, 6000);
      ctx.assert.ok(recovered.length >= 2);
      await client.rpcOk('stop_stream');
      return { metrics: { source, killedFfmpegPid: pids[0], recoveredFrames: recovered.length } };
    },
  },
  {
    id: 'T2-F1.3-02',
    tier: 2,
    features: ['F1.3'],
    title: 'Monotonic seq recovery after ffmpeg.exe interruption',
    description:
      'Records max video seq before child ffmpeg.exe termination, restarts stream, and confirms recovered frames carry strictly higher monotonic seq.',
    timeoutMs: 25000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const source = desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern';
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source, presetId: 'smooth', audioEnabled: false },
        12000
      );
      const before = await client.waitForVideoFrames(4, 6000);
      const maxBeforeSeq = before[before.length - 1].meta.seq;
      const pids = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.ok(pids.length >= 1);
      await killSinglePid(ctx, pids[0]);
      await sleep(200);

      await client.rpcOk('stop_stream');
      client.clearCapturedEvents();
      await client.rpcOk(
        'start_stream',
        { source, presetId: 'smooth', audioEnabled: false },
        12000
      );
      const after = await client.waitForVideoFrames(3, 6000);
      ctx.assert.ok(after[0].meta.seq > maxBeforeSeq, `Expected seq > ${maxBeforeSeq}, got ${after[0].meta.seq}`);
      for (let i = 1; i < after.length; i++) {
        ctx.assert.equal(after[i].meta.seq, after[i - 1].meta.seq + 1);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { source, maxBeforeSeq, firstAfterSeq: after[0].meta.seq } };
    },
  },
  {
    id: 'T2-F1.3-03',
    tier: 2,
    features: ['F1.3'],
    title: 'Prompt < 1500ms stop_stream teardown during ddagrab CaptureMonitor',
    description:
      'Runs ddagrab stream and verifies stop_stream terminates CaptureMonitor and worker within 1500ms with zero Python tracebacks in stderr.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      if (!started.video.secureDesktopActive) {
        await client.waitForVideoFrames(3, 6000);
      } else {
        await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      }
      const t0 = Date.now();
      await client.rpcOk('stop_stream');
      const stopMs = Date.now() - t0;
      ctx.assert.assertLatencyUnder(stopMs, 1500, 'ddagrab stop_stream');
      ctx.assert.ok(!/Traceback \(most recent call last\)/i.test(client.getStderr()), 'Unexpected traceback in stderr');
      return { metrics: { stopMs } };
    },
  },
  {
    id: 'T2-F1.3-04',
    tier: 2,
    features: ['F1.3'],
    title: 'Rapid ddagrab <-> testpattern switching without monitor exhaustion',
    description:
      'Cycles ddagrab -> testpattern -> ddagrab -> testpattern -> ddagrab rapidly and confirms clean testpattern frames and expected desktop status behavior.',
    timeoutMs: 35000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      for (const src of ['ddagrab', 'testpattern', 'ddagrab', 'testpattern', 'ddagrab']) {
        client.clearCapturedEvents();
        const started = await client.rpcOk(
          'start_stream',
          { source: src, presetId: 'smooth', audioEnabled: false },
          12000
        );
        if (src === 'testpattern' || desk.isInteractiveDefaultDesktop) {
          ctx.assert.equal(started.video.secureDesktopActive, false);
          const frames = await client.waitForVideoFrames(2, 8000);
          ctx.assert.ok(frames.length >= 2);
        } else {
          ctx.assert.equal(started.video.secureDesktopActive, true);
          await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
        }
      }
      await client.rpcOk('stop_stream');
      if (desk.isInteractiveDefaultDesktop) {
        const secEvents = client.statusEvents.filter((e) => e.type === 'SECURE_DESKTOP_ACTIVE');
        ctx.assert.equal(secEvents.length, 0);
      }
      return { metrics: { switchesCompleted: 5, interactiveDesktop: desk.isInteractiveDefaultDesktop } };
    },
  },
  {
    id: 'T2-F1.3-05',
    tier: 2,
    features: ['F1.3'],
    title: 'Malformed and > 8 MiB NDJSON resilience during active ddagrab',
    description:
      'Sends malformed JSON and a > 8 MiB oversized line while ddagrab/CaptureMonitor is active; asserts ERR_INVALID_JSON and ERR_LINE_TOO_LARGE while agent and ping stay operational.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      if (!started.video.secureDesktopActive) {
        await client.waitForVideoFrames(2, 6000);
      } else {
        await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      }

      client.clearCapturedEvents();
      await client.sendRawLine('{not-valid-json');
      const eJson = await client.waitForNullRpcError(4000, (e) => e.error?.code === 'ERR_INVALID_JSON');
      ctx.assert.equal(eJson.ok, false);

      client.clearCapturedEvents();
      const bigPad = 'A'.repeat(8 * 1024 * 1024 + 1024);
      await client.sendRawLine(`{"id":"oversize","cmd":"ping","pad":"${bigPad}"}\n`);
      const eSize = await client.waitForNullRpcError(6000, (e) => e.error?.code === 'ERR_LINE_TOO_LARGE');
      ctx.assert.equal(eSize.ok, false);

      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      await client.rpcOk('stop_stream');
      return { metrics: { handledErrors: ['ERR_INVALID_JSON', 'ERR_LINE_TOO_LARGE'] } };
    },
  },
];
