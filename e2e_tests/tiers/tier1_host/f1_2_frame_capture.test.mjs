import {
  connectAgentStdio,
  connectAgentTcp,
  getDesktopInfo,
  parseAnnexBNals,
  resolveHostAgentEntrypoints,
} from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.2-01',
    tier: 1,
    features: ['F1.2'],
    title: 'Live ddagrab capture and CRPC Annex-B frames',
    description:
      'Starts a ddagrab stream (or verifies SECURE_DESKTOP_ACTIVE + testpattern CRPC frames on isolated desktops) and asserts keyframe-first delivery, 4-byte Annex-B start codes, and exact payloadBytes.',
    timeoutMs: 25000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      const started = await client.rpcOk(
        'start_stream',
        { source: 'ddagrab', presetId: 'smooth', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.ok, true);

      if (desk.isInteractiveDefaultDesktop && !started.video.secureDesktopActive) {
        const frames = await client.waitForVideoFrames(5, 8000);
        ctx.assert.equal(frames[0].meta.isKeyframe, true, 'First emitted video frame must be an IDR keyframe');
        for (const f of frames) {
          ctx.assert.equal(f.meta.payloadBytes, f.payload.length);
          ctx.assert.ok(f.payload.length > 0);
          const parsed = parseAnnexBNals(f.payload, f.meta.codec);
          ctx.assert.ok(parsed.startCode4Count >= 1, 'Expected 4-byte Annex-B start code in video payload');
        }
        await client.rpcOk('stop_stream');
        return { metrics: { source: 'ddagrab', frameCount: frames.length } };
      }

      ctx.assert.equal(started.video.secureDesktopActive, true);
      await client.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      await client.rpcOk('stop_stream');

      client.clearCapturedEvents();
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const frames = await client.waitForVideoFrames(5, 8000);
      ctx.assert.equal(frames[0].meta.isKeyframe, true, 'First emitted video frame must be an IDR keyframe');
      for (const f of frames) {
        ctx.assert.equal(f.meta.payloadBytes, f.payload.length);
        ctx.assert.ok(f.payload.length > 0);
        const parsed = parseAnnexBNals(f.payload, f.meta.codec);
        ctx.assert.ok(parsed.startCode4Count >= 1, 'Expected 4-byte Annex-B start code in video payload');
      }
      await client.rpcOk('stop_stream');
      return { metrics: { source: 'testpattern_isolated_desktop', frameCount: frames.length } };
    },
  },
  {
    id: 'T1-F1.2-02',
    tier: 1,
    features: ['F1.2'],
    title: 'Monotonic QPC capture and encode timestamps',
    description:
      'Streams >=8 frames and verifies tCapUs <= tEncStartUs <= tEncEndUs, non-decreasing tCapUs across frames, and contiguous seq=0..N-1.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', audioEnabled: false },
        12000
      );
      const frames = await client.waitForVideoFrames(8, 8000);
      let prevCap = -1;
      for (let i = 0; i < frames.length; i++) {
        const m = frames[i].meta;
        ctx.assert.equal(m.seq, i, `Expected contiguous seq=${i}, got ${m.seq}`);
        ctx.assert.ok(m.tCapUs > 0 && m.tEncStartUs >= m.tCapUs && m.tEncEndUs >= m.tEncStartUs);
        ctx.assert.ok(m.tCapUs >= prevCap, `tCapUs regressed at seq=${m.seq}: ${m.tCapUs} < ${prevCap}`);
        prevCap = m.tCapUs;
      }
      await client.rpcOk('stop_stream');
      return { metrics: { framesChecked: frames.length } };
    },
  },
  {
    id: 'T1-F1.2-03',
    tier: 1,
    features: ['F1.2'],
    title: 'Native display capture resolution match',
    description:
      'Starts native max preset against the primary display and verifies resolved/emitted video dimensions match the primary display rect.',
    timeoutMs: 25000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];
      const source = desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern';
      const started = await client.rpcOk(
        'start_stream',
        { source, displayId: primary.id, presetId: 'max', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.preset.width, primary.rect.width);
      ctx.assert.equal(started.video.preset.height, primary.rect.height);
      const frames = await client.waitForVideoFrames(3, 8000);
      for (const f of frames) {
        ctx.assert.equal(f.meta.width, primary.rect.width);
        ctx.assert.equal(f.meta.height, primary.rect.height);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { source, width: frames[0].meta.width, height: frames[0].meta.height } };
    },
  },
  {
    id: 'T1-F1.2-04',
    tier: 1,
    features: ['F1.2'],
    title: 'Deterministic testpattern capture with AUD and Filler stripped',
    description:
      'Captures >=10 testpattern H.264 frames and verifies AccessUnitCleaner emits 4-byte Annex-B NALs with zero AUD(9) and zero Filler(12) units.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcOk(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', codec: 'h264_nvenc', audioEnabled: false },
        12000
      );
      const frames = await client.waitForVideoFrames(10, 8000);
      for (const f of frames) {
        const parsed = parseAnnexBNals(f.payload, 'h264');
        ctx.assert.equal(parsed.startCode3Count, 0, 'Expected normalized 4-byte start codes only');
        ctx.assert.ok(parsed.nals.length >= 1);
        ctx.assert.ok(!parsed.nalTypes.includes(9), 'AUD NAL (9) must be stripped');
        ctx.assert.ok(!parsed.nalTypes.includes(12), 'Filler NAL (12) must be stripped');
      }
      await client.rpcOk('stop_stream');
      return { metrics: { framesVerified: frames.length } };
    },
  },
  {
    id: 'T1-F1.2-05',
    tier: 1,
    features: ['F1.2'],
    title: 'Portable FFmpeg check CLI and raw stdio CRPC smoke test',
    description:
      'Runs ffmpeg_setup.py --check against the workspace root and executes ping + shutdown over raw binary --ipc-mode stdio CRPC framing.',
    timeoutMs: 20000,
    async run(ctx) {
      const { pythonCmd, ffmpegSetupPath } = resolveHostAgentEntrypoints(ctx);
      ctx.assert.assertTargetExists(ffmpegSetupPath, `Missing ffmpeg_setup.py: ${ffmpegSetupPath}`);
      const checkRes = await ctx.proc.runCli(
        pythonCmd,
        [ffmpegSetupPath, '--check', '--project-root', ctx.workspaceRoot],
        { cwd: ctx.workspaceRoot, checkExistsPath: ffmpegSetupPath, timeoutMs: 10000 }
      );
      ctx.assert.equal(checkRes.exitCode, 0, `ffmpeg_setup --check failed: ${checkRes.stderr}`);
      ctx.assert.match(checkRes.stdout, /OK:\s*ffmpeg=/);

      const stdioClient = await connectAgentStdio(ctx);
      const pong = await stdioClient.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      ctx.assert.ok(typeof pong.tsUs === 'number' && pong.tsUs > 0);
      const shut = await stdioClient.rpcOk('shutdown');
      ctx.assert.equal(shut.shutdown, true);
      const exitInfo = await stdioClient.waitExit(3000);
      ctx.assert.equal(exitInfo.exitCode, 0);
      return { metrics: { tsUs: pong.tsUs } };
    },
  },
];
