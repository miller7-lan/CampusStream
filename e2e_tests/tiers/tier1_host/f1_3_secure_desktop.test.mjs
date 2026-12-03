import {
  connectAgentTcp,
  getChildFfmpegPids,
  getDesktopInfo,
} from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.3-01',
    tier: 1,
    features: ['F1.3'],
    title: 'secureDesktopActive contract on ddagrab stream start',
    description:
      'Verifies start_stream(ddagrab) returns boolean video.secureDesktopActive matching desktop accessibility and emits SECURE_DESKTOP_ACTIVE with isAdminElevated=false when DXGI duplication is denied.',
    timeoutMs: 20000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      ctx.assert.equal(typeof started.video.secureDesktopActive, 'boolean');
      if (desk.isInteractiveDefaultDesktop) {
        ctx.assert.equal(started.video.secureDesktopActive, false);
      } else {
        ctx.assert.equal(started.video.secureDesktopActive, true);
        const ev = await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
        ctx.assert.equal(ev.detail.isAdminElevated, false);
      }
      await client.rpcOk('stop_stream');
      return {
        metrics: {
          inputDesktop: desk.inputDesktop,
          threadDesktop: desk.threadDesktop,
          secureDesktopActive: started.video.secureDesktopActive,
        },
      };
    },
  },
  {
    id: 'T1-F1.3-02',
    tier: 1,
    features: ['F1.3'],
    title: 'Capture monitor never blocks IPC RPC loop',
    description:
      'While CaptureMonitor and ddagrab are active, verifies ping, heartbeat, and list_displays each respond in under 500ms.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const latencies = {};
      for (const cmd of ['ping', 'heartbeat', 'list_displays']) {
        const t0 = Date.now();
        await client.rpcOk(cmd);
        const ms = Date.now() - t0;
        latencies[cmd] = ms;
        ctx.assert.assertLatencyUnder(ms, 500, `RPC ${cmd} during ddagrab`);
      }
      await client.rpcOk('stop_stream');
      return { metrics: latencies };
    },
  },
  {
    id: 'T1-F1.3-03',
    tier: 1,
    features: ['F1.3'],
    title: 'Input desktop probe stability during ddagrab capture',
    description:
      'Executes non-destructive zero-delta mouse and key-up input probes during active ddagrab streaming and confirms IPC stability and expected desktop status events.',
    timeoutMs: 20000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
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

      const mRes = await client.rpcOk('inject_mouse', { mode: 'rel', dx: 0, dy: 0 });
      ctx.assert.equal(mRes.ok, true);
      const kRes = await client.rpc('inject_key', { scancode: 0x2a, down: false });
      ctx.assert.equal(kRes.ok, true);
      if (desk.isInteractiveDefaultDesktop) {
        ctx.assert.equal(kRes.result.ok, true);
        const secEvents = client.statusEvents.filter((e) => e.type === 'SECURE_DESKTOP_ACTIVE');
        ctx.assert.equal(secEvents.length, 0, 'Unexpected SECURE_DESKTOP_ACTIVE on Default desktop');
      }
      await client.rpcOk('stop_stream');
      return { metrics: { mouseSent: mRes.sent, keyExpected: kRes.result.expected } };
    },
  },
  {
    id: 'T1-F1.3-04',
    tier: 1,
    features: ['F1.3'],
    title: 'ddagrab stop and re-acquire continuity',
    description:
      'Starts ddagrab, stops stream, and starts again cleanly across consecutive capture cycles without crashing or leaking monitor state.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const s1 = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      let firstCount = 0;
      if (!s1.video.secureDesktopActive) {
        const firstBatch = await client.waitForVideoFrames(3, 6000);
        firstCount = firstBatch.length;
      } else {
        await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      }
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      const s2 = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      let secondCount = 0;
      if (!s2.video.secureDesktopActive) {
        const secondBatch = await client.waitForVideoFrames(3, 6000);
        secondCount = secondBatch.length;
      } else {
        await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { secureDesktopActive: s2.video.secureDesktopActive, firstCount, secondCount } };
    },
  },
  {
    id: 'T1-F1.3-05',
    tier: 1,
    features: ['F1.3'],
    title: 'Clean shutdown and zero orphaned ffmpeg.exe processes',
    description:
      'Runs an active FFmpeg capture stream, stops stream, issues shutdown, and verifies zero child ffmpeg.exe processes remain under the agent PID.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      await client.waitForVideoFrames(2, 6000);
      const childDuring = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.ok(childDuring.length >= 1, 'Expected active child ffmpeg.exe during stream');

      await client.rpcOk('stop_stream');
      const childAfterStop = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.equal(childAfterStop.length, 0, `Orphaned ffmpeg.exe after stop_stream: ${childAfterStop}`);

      const shut = await client.rpcOk('shutdown');
      ctx.assert.equal(shut.shutdown, true);
      await client.close();
      return { metrics: { childDuringCount: childDuring.length, childAfterStopCount: childAfterStop.length } };
    },
  },
];
