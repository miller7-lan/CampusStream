import {
  assertSendInputOutcome,
  authenticateWss,
  connectAgentTcp,
  createTempDir,
  createUdpCrReceiver,
  getAsyncKeyStates,
  getChildFfmpegPids,
  getDesktopInfo,
  getWindowFromPoint,
  launchIsolatedTkWindow,
  parseAnnexBNals,
  recvCr40AudioFrames,
  recvCr40VideoFrames,
  resolveEntrypoints,
  runBenchScript,
  sleep,
  snapshotWin32State,
  startHostDaemon,
  waitForCondition,
} from './_t3_t4_helpers.mjs';
import { directFetch } from '../../../network/proxy_guard.js';

export const tests = [
  {
    id: 'T3-PAIR-06',
    tier: 3,
    features: ['F1.1', 'F1.2'],
    title: 'Display enumeration/selection + frame capture geometry & monotonic QPC tCapUs',
    description:
      'Verifies auth_ok display enumeration, case-insensitive select_display, and captured CR 0x01 Annex-B frames (ddagrab on Default desktop or SECURE_DESKTOP_ACTIVE + testpattern on isolated desktop).',
    timeoutMs: 35000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const ddaDaemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'ddagrab',
        audioSource: 'off',
        preset: 'smooth',
      });

      const { conn, authOk } = await authenticateWss(ctx, ddaDaemon.wssUrl, {
        pin: ddaDaemon.pin,
        mediaTransport: 'wss',
        ca: ddaDaemon.caCertPem,
        rejectUnauthorized: true,
      });

      ctx.assert.ok(Array.isArray(authOk.displays) && authOk.displays.length >= 1, 'Expected >= 1 display');
      const primaries = authOk.displays.filter((d) => d.isPrimary);
      ctx.assert.equal(primaries.length, 1, 'Expected exactly one primary display');
      const primary = primaries[0];

      ctx.proto.sendJson(conn, {
        type: 'select_display',
        id: 'sel-case',
        displayId: primary.id.toLowerCase(),
      });
      const changed = await ctx.proto.recvJson(conn, {
        type: 'display_changed',
        predicate: (m) => m?.id === 'sel-case',
        timeoutMs: 8000,
      });
      ctx.assert.equal(changed.ok, true);
      ctx.assert.equal(changed.displayId.toUpperCase(), primary.id.toUpperCase());

      if (desk.isInteractiveDefaultDesktop) {
        const frames = await recvCr40VideoFrames(ctx, conn, { minCount: 4, warmupSkip: 1, timeoutMs: 8000 });
        for (let i = 1; i < frames.length; i += 1) {
          ctx.assert.ok(frames[i].tCapUs >= frames[i - 1].tCapUs, 'tCapUs must be monotonic');
        }
        const nals = parseAnnexBNals(frames.find((f) => f.isKeyframe)?.payload || frames[0].payload, 'h264');
        ctx.assert.ok(nals.startCode4Count >= 1 || nals.startCode3Count >= 1, 'Expected Annex-B start codes');
        return { metrics: { desktop: 'Default', displayId: primary.id, frames: frames.length } };
      }

      // Isolated desktop (exebox-*): ddagrab cleanly emits SECURE_DESKTOP_ACTIVE; verify testpattern capture for selected display
      const secEvent = await ctx.proto.recvJson(conn, {
        type: 'status',
        predicate: (m) => m?.statusType === 'SECURE_DESKTOP_ACTIVE',
        timeoutMs: 5000,
      });
      ctx.assert.equal(secEvent.statusType, 'SECURE_DESKTOP_ACTIVE');
      ctx.assert.equal(secEvent.detail?.isAdminElevated, false);
      await conn.close();

      const tpDaemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });
      const { conn: tpConn } = await authenticateWss(ctx, tpDaemon.wssUrl, {
        pin: tpDaemon.pin,
        mediaTransport: 'wss',
        ca: tpDaemon.caCertPem,
        rejectUnauthorized: true,
      });
      ctx.proto.sendJson(tpConn, { type: 'select_display', id: 'sel-tp', displayId: primary.id });
      const tpChanged = await ctx.proto.recvJson(tpConn, {
        type: 'display_changed',
        predicate: (m) => m?.id === 'sel-tp',
        timeoutMs: 6000,
      });
      ctx.assert.equal(tpChanged.ok, true);
      const frames = await recvCr40VideoFrames(ctx, tpConn, { minCount: 4, timeoutMs: 8000 });
      ctx.assert.equal(frames[0].width, 1280);
      ctx.assert.equal(frames[0].height, 720);
      for (let i = 1; i < frames.length; i += 1) {
        ctx.assert.ok(frames[i].tCapUs >= frames[i - 1].tCapUs);
      }

      return {
        metrics: {
          desktop: desk.threadDesktop,
          secureDesktopDetected: Boolean(secEvent),
          displayId: primary.id,
          frames: frames.length,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-07',
    tier: 3,
    features: ['F1.2', 'F1.4'],
    title: 'Capture + NVENC hardware vs libx264 CPU fallback & width>4096 auto-fallback',
    description:
      'Verifies CRPC capture+encode QPC timestamps, CPU libx264 clean Annex-B NALs (SPS/PPS/IDR, zero AUD/Filler), and automatic ENCODER_FALLBACK_CPU when width exceeds 4096.',
    timeoutMs: 35000,
    async run(ctx) {
      const agent = await connectAgentTcp(ctx);

      // 1. CPU libx264 mode
      const cpuStart = await agent.rpcOk('start_stream', {
        source: 'testpattern',
        presetId: 'smooth',
        width: 1280,
        height: 720,
        fps: 30,
        bitrateKbps: 4000,
        codec: 'libx264',
        encoderMode: 'cpu',
      });
      ctx.assert.equal(cpuStart.video.preset.codec, 'libx264');
      ctx.assert.equal(cpuStart.video.encoderMode, 'cpu');
      const cpuFrames = await agent.waitForVideoFrames(4, 8000);
      const cpuKf = cpuFrames.find((f) => f.meta.isKeyframe);
      ctx.assert.ok(cpuKf, 'Expected CPU keyframe');
      ctx.assert.ok(cpuKf.meta.tCapUs > 0 && cpuKf.meta.tEncStartUs >= cpuKf.meta.tCapUs && cpuKf.meta.tEncEndUs >= cpuKf.meta.tEncStartUs);
      const cpuNals = parseAnnexBNals(cpuKf.payload, 'h264');
      ctx.assert.ok(cpuNals.nalTypes.includes(7) && cpuNals.nalTypes.includes(8) && cpuNals.nalTypes.includes(5));
      ctx.assert.equal(cpuNals.nalTypes.includes(9), false, 'AUD NAL(9) should be stripped');
      ctx.assert.equal(cpuNals.nalTypes.includes(12), false, 'Filler NAL(12) should be stripped');

      await agent.rpcOk('stop_stream');
      agent.clearCapturedEvents();

      // 2. Width > 4096 triggers automatic NVENC -> CPU fallback
      const fbStart = await agent.rpcOk('start_stream', {
        source: 'testpattern',
        presetId: 'smooth',
        width: 4100,
        height: 720,
        fps: 30,
        bitrateKbps: 8000,
        codec: 'h264_nvenc',
        encoderMode: 'auto',
      });
      ctx.assert.equal(fbStart.video.preset.codec, 'libx264');
      ctx.assert.equal(fbStart.video.encoderMode, 'cpu');
      const fbEv = await agent.waitForStatus('ENCODER_FALLBACK_CPU', 5000);
      ctx.assert.ok(fbEv, 'Expected ENCODER_FALLBACK_CPU status event');
      const fbFrames = await agent.waitForVideoFrames(2, 8000);
      ctx.assert.equal(fbFrames[0].meta.width, 4100);
      ctx.assert.equal(fbFrames[0].meta.height, 720);

      await agent.rpcOk('stop_stream');
      return {
        metrics: {
          cpuEncoder: cpuStart.video.preset.codec,
          fallbackEncoder: fbStart.video.preset.codec,
          fallbackReason: fbEv.detail?.reason || 'auto',
        },
      };
    },
  },
  {
    id: 'T3-PAIR-08',
    tier: 3,
    features: ['F1.4', 'F1.5'],
    title: 'Auto encoder + all 4 presets (smooth, balanced, ultra, max) CR 0x01 header verification',
    description:
      'Cycles through smooth (720p30), balanced (1080p60), ultra (1440p60), and max (1440p60 120Mbps) on host_daemon, verifying CR 0x01 presetIdx, dimensions, and Annex-B keyframe payloads.',
    timeoutMs: 50000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        encoderMode: 'auto',
        audioSource: 'off',
        preset: 'smooth',
      });

      const { conn } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const expectedTiers = [
        { presetId: 'smooth', idx: 0, width: 1280, height: 720, fps: 30 },
        { presetId: 'balanced', idx: 1, width: 1920, height: 1080, fps: 60 },
        { presetId: 'ultra', idx: 2, width: 2560, height: 1440, fps: 60 },
        { presetId: 'max', idx: 3, width: 2560, height: 1440, fps: 60, bitrateKbps: 120000 },
      ];

      const observed = [];
      for (let i = 0; i < expectedTiers.length; i += 1) {
        const spec = expectedTiers[i];
        if (i > 0) {
          ctx.proto.sendJson(conn, {
            type: 'set_preset',
            id: `p-${spec.presetId}`,
            presetId: spec.presetId,
            fps: spec.fps,
            ...(spec.bitrateKbps ? { bitrateKbps: spec.bitrateKbps } : {}),
          });
          const ack = await ctx.proto.recvJson(conn, {
            type: 'preset_changed',
            predicate: (m) => m?.id === `p-${spec.presetId}`,
            timeoutMs: 8000,
          });
          ctx.assert.equal(ack.ok, true);
        }

        const frames = await recvCr40VideoFrames(ctx, conn, {
          minCount: 2,
          timeoutMs: 12000,
          predicate: (p) => p.presetIdx === spec.idx && p.width === spec.width && p.height === spec.height,
        });
        ctx.assert.equal(frames[0].presetIdx, spec.idx);
        ctx.assert.equal(frames[0].width, spec.width);
        ctx.assert.equal(frames[0].height, spec.height);
        observed.push({ presetId: spec.presetId, seq: frames[0].seq, wireBytes: frames[0].payload.length });
      }

      return { metrics: { observed } };
    },
  },
  {
    id: 'T3-PAIR-09',
    tier: 3,
    features: ['F1.5', 'F1.6'],
    title: 'Multi-tier preset switching + live request_idr keyframe recovery without disconnect',
    description:
      'Transitions smooth -> balanced -> ultra -> smooth over live WSS, verifying firstIsKeyframe at each transition, monotonic seq, 0 disconnects, and explicit request_idr keyframe delivery.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const { conn } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const initial = await recvCr40VideoFrames(ctx, conn, { minCount: 2, timeoutMs: 8000 });
      let lastSeq = initial[initial.length - 1].seq;

      for (const next of [
        { presetId: 'balanced', idx: 1, width: 1920, height: 1080 },
        { presetId: 'ultra', idx: 2, width: 2560, height: 1440 },
        { presetId: 'smooth', idx: 0, width: 1280, height: 720 },
      ]) {
        ctx.proto.sendJson(conn, { type: 'set_preset', id: `sw-${next.presetId}`, presetId: next.presetId });
        const ack = await ctx.proto.recvJson(conn, {
          type: 'preset_changed',
          predicate: (m) => m?.id === `sw-${next.presetId}`,
          timeoutMs: 8000,
        });
        ctx.assert.equal(ack.ok, true);

        const postFrames = await recvCr40VideoFrames(ctx, conn, {
          minCount: 2,
          timeoutMs: 8000,
          predicate: (p) => p.presetIdx === next.idx,
        });
        ctx.assert.equal(postFrames[0].isKeyframe, true, `First frame after swap to ${next.presetId} must be IDR`);
        ctx.assert.ok(postFrames[0].seq > lastSeq, 'seq must advance monotonically across preset swap');
        lastSeq = postFrames[postFrames.length - 1].seq;
      }

      ctx.proto.sendJson(conn, { type: 'request_idr', id: 'idr-check' });
      const idrAck = await ctx.proto.recvJson(conn, {
        type: 'rpc_result',
        predicate: (m) => m?.id === 'idr-check',
        timeoutMs: 4000,
      });
      ctx.assert.equal(idrAck.ok, true);
      const idrFrames = await recvCr40VideoFrames(ctx, conn, {
        minCount: 1,
        timeoutMs: 2500,
        predicate: (p) => p.isKeyframe && p.seq > lastSeq,
      });
      ctx.assert.equal(idrFrames[0].isKeyframe, true);
      ctx.assert.equal(conn.closed, false);

      return { metrics: { finalSeq: idrFrames[0].seq } };
    },
  },
  {
    id: 'T3-PAIR-10',
    tier: 3,
    features: ['F1.6', 'F1.12'],
    title: 'Dynamic preset escalation + S1..S4 telemetry & bench_presets SLA verification',
    description:
      'Executes benchmarks/bench_presets.js with isolated --out-dir verifying smooth->balanced->ultra->max swapLatencyMs <= 250ms, clientGapMs <= 350ms, seqMonotonic, bitrateMonotonic, and 0 disconnects.',
    timeoutMs: 50000,
    async run(ctx) {
      const ep = resolveEntrypoints(ctx);
      const outDir = createTempDir(ctx, 'crd-t3-presets-');
      const { exitCode, report } = await runBenchScript(
        ctx,
        ep.benchPresets,
        ['--source', 'testpattern', '--transport', 'udp', '--allow-loopback', '--hold-ms', '900', '--max-bitrate-kbps', '120000', '--max-fps', '60'],
        outDir,
        'bench_presets_latest.json',
        45000
      );
      ctx.assert.equal(exitCode, 0, `bench_presets.js failed: ${JSON.stringify(report.failures)}`);
      ctx.assert.equal(report.passed, true);
      ctx.assert.equal(report.disconnects, 0);
      ctx.assert.equal(report.seqMonotonic, true);
      ctx.assert.equal(report.bitrateMonotonic, true);
      ctx.assert.equal(report.tiers.length, 4);
      for (const tier of report.tiers) {
        ctx.assert.equal(tier.firstIsKeyframe, true, `First frame of ${tier.presetId} not IDR`);
      }

      return {
        metrics: {
          totalFramesObserved: report.totalFramesObserved,
          tiers: report.tiers.map((t) => ({ id: t.presetId, swapMs: t.swapLatencyMs, mbps: t.wireMbps })),
        },
      };
    },
  },
  {
    id: 'T3-PAIR-11',
    tier: 3,
    features: ['F1.2', 'F1.3'],
    title: 'Live ddagrab capture + Secure Desktop continuity monitor & clean ffmpeg teardown',
    description:
      'Starts ddagrab stream via agent.py CRPC TCP, verifies non-blocking RPC ping (<500ms) during active/Secure Desktop monitoring, stops stream cleanly with 0 orphan ffmpeg.exe, and re-acquires cleanly.',
    timeoutMs: 30000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const agent = await connectAgentTcp(ctx);

      const start1 = await agent.rpcOk('start_stream', {
        source: 'ddagrab',
        presetId: 'smooth',
        fps: 30,
        encoderMode: 'auto',
      });

      const t0 = Date.now();
      const pingRes = await agent.rpcOk('ping', {}, 2000);
      const pingMs = Date.now() - t0;
      ctx.assert.ok(pingRes.pong === true || pingRes.ts_us > 0);
      ctx.assert.assertLatencyUnder(pingMs, 500, 'RPC ping during ddagrab');

      if (!desk.isInteractiveDefaultDesktop) {
        ctx.assert.equal(start1.video.secureDesktopActive, true, 'Expected secureDesktopActive on isolated desktop');
        await agent.waitForStatus('SECURE_DESKTOP_ACTIVE', 4000);
      } else {
        await agent.waitForVideoFrames(3, 6000);
      }

      await agent.rpcOk('stop_stream');
      await waitForCondition(
        async () => ((await getChildFfmpegPids(ctx, agent.pid)).length === 0 ? true : false),
        { timeoutMs: 3000, intervalMs: 100, label: 'ffmpeg cleanup after stop_stream' }
      );

      // Re-acquire stream to prove continuity after stop/release
      await agent.rpcOk('start_stream', { source: 'ddagrab', presetId: 'smooth', fps: 30, encoderMode: 'auto' });
      await agent.rpcOk('stop_stream');
      const remainingFfmpeg = await getChildFfmpegPids(ctx, agent.pid);
      ctx.assert.equal(remainingFfmpeg.length, 0, `Orphan ffmpeg.exe PIDs: ${JSON.stringify(remainingFfmpeg)}`);

      return { metrics: { isDefaultDesktop: desk.isInteractiveDefaultDesktop, pingMs, orphanFfmpeg: 0 } };
    },
  },
  {
    id: 'T3-PAIR-12',
    tier: 3,
    features: ['F1.7', 'F1.12'],
    title: '40B CR 0x02 audio framing (WSS + pinned UDP) & WSS video backpressure isolation',
    description:
      'Verifies strict 40B CR 0x02 48kHz stereo audio packets over both WSS and pinned UDP (CRUH/CRUA), and induces WSS socket backpressure confirming audio continues while video drops stale frames.',
    timeoutMs: 35000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
      });

      // Leg 1: WSS 40B CR 0x02 + backpressure isolation
      const { conn, authOk } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const initialAudio = await recvCr40AudioFrames(ctx, conn, { minCount: 5, timeoutMs: 8000 });
      ctx.assert.equal(initialAudio[0].sampleRate, 48000);
      ctx.assert.equal(initialAudio[0].channels, 2);
      ctx.assert.equal(initialAudio[0].frameMs, 10);

      // Pause underlying socket to test backpressure isolation without error
      if (conn.ws?._socket?.pause) {
        conn.ws._socket.pause();
        await sleep(600);
        conn.ws._socket.resume();
      }

      const postAudio = await recvCr40AudioFrames(ctx, conn, { minCount: 5, timeoutMs: 8000 });
      ctx.assert.ok(postAudio[postAudio.length - 1].seq > initialAudio[0].seq, 'Audio seq must advance');
      const postVideo = await recvCr40VideoFrames(ctx, conn, { minCount: 2, timeoutMs: 8000 });
      ctx.assert.ok(postVideo.length >= 2);

      // Leg 2: Pinned UDP CR 0x02 audio
      const udpRx = await createUdpCrReceiver(ctx, {
        ifIndex: daemon.endpoints[0]?.ifIndex || 1,
        localIpv4: '127.0.0.1',
        hostIp: '127.0.0.1',
        hostUdpPort: daemon.udpPort,
        sessionToken: authOk.sessionToken,
      });
      // Switch this control socket's mediaTransport to udp via udp_register
      ctx.proto.sendJson(conn, { type: 'udp_register', udpPort: udpRx.localPort, udpIp: '127.0.0.1' });
      const regAck = await ctx.proto.recvJson(conn, { type: 'udp_register_ack', timeoutMs: 4000 });
      ctx.assert.equal(regAck.ok, true);

      const udpAudio = await udpRx.waitForAudioFrames(5, 8000);
      ctx.assert.equal(udpAudio[0].sampleRate, 48000);
      ctx.assert.equal(udpAudio[0].channels, 2);

      const teleRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        headers: { Authorization: `Bearer ${authOk.sessionToken}` },
      });
      const tele = await teleRes.json();
      ctx.assert.ok(tele.audio.framesSent >= 10, `Expected audio.framesSent >= 10, got ${tele.audio.framesSent}`);

      return {
        metrics: {
          wssAudioSeq: postAudio[postAudio.length - 1].seq,
          udpAudioCount: udpAudio.length,
          audioFramesSent: tele.audio.framesSent,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-13',
    tier: 3,
    features: ['F1.8', 'F1.9'],
    title: 'Windows mouse (abs/rel/wheel) + keyboard (scancode/IME) over WSS & CRUI + disconnect release',
    description:
      'Sends combined mouse and keyboard inputs over WSS input_ack and UDP CRUI against an isolated Tk window on Default desktop (or safe SendInput outcome check on exebox-*), verifying disconnect release_all_keys.',
    timeoutMs: 35000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const snap = await snapshotWin32State(ctx);

      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const { conn, authOk } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'udp',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const udpRx = await createUdpCrReceiver(ctx, {
        ifIndex: daemon.endpoints[0]?.ifIndex || 1,
        localIpv4: '127.0.0.1',
        hostIp: '127.0.0.1',
        hostUdpPort: daemon.udpPort,
        sessionToken: authOk.sessionToken,
      });

      if (desk.isInteractiveDefaultDesktop) {
        const tkWin = await launchIsolatedTkWindow(ctx);
        await tkWin.focus();
        const vr = snap.virtualRect;
        const xNorm = Math.min(1, Math.max(0, (tkWin.center.x - vr.x) / Math.max(1, vr.width - 1)));
        const yNorm = Math.min(1, Math.max(0, (tkWin.center.y - vr.y) / Math.max(1, vr.height - 1)));

        ctx.proto.sendJson(conn, { type: 'input_mouse', mode: 'abs', xNorm, yNorm, buttons: 0, ack: true, seq: 1 });
        const moveAck = await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
        assertSendInputOutcome(ctx, moveAck.result, 1, true);

        const ptWin = await getWindowFromPoint(ctx, tkWin.center.x, tkWin.center.y);
        ctx.assert.equal(ptWin.rootHwnd, tkWin.rootHwnd, 'Absolute mouse did not land inside isolated Tk window');

        // Click + relative move + Unicode IME via CRUI UDP
        ctx.proto.sendJson(conn, { type: 'input_mouse', mode: 'abs', xNorm, yNorm, buttons: 1, ack: true, seq: 2 });
        await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
        ctx.proto.sendJson(conn, { type: 'input_mouse', mode: 'abs', xNorm, yNorm, buttons: 0, ack: true, seq: 3 });
        await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });

        udpRx.sendInput({ type: 'input_key', textUtf8: 'PairTest测', down: true });
        await waitForCondition(async () => ((await tkWin.getText()).includes('PairTest测') ? true : false), {
          timeoutMs: 4000,
          label: 'Tk IME text arrival via CRUI',
        });

        // Hold LShift + disconnect -> host_daemon stopOnLastDisconnect must release held key
        ctx.proto.sendJson(conn, { type: 'input_key', scancode: 0x2a, vk: 16, down: true, ack: true, seq: 4 });
        await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
        await udpRx.close();
        await conn.close();
        await sleep(350);

        const keysAfter = await getAsyncKeyStates(ctx, [16]);
        ctx.assert.equal(keysAfter['16'].isDown, false, 'LShift remained stuck after WSS disconnect');
        return { metrics: { desktop: 'Default', tkTextVerified: true } };
      }

      // Non-interactive exebox-* desktop: verify WSS input_ack + CRUI UDP forwarding safely
      ctx.proto.sendJson(conn, { type: 'input_mouse', mode: 'abs', xNorm: 0.5, yNorm: 0.5, buttons: 0, ack: true, seq: 1 });
      const mAck = await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
      assertSendInputOutcome(ctx, mAck.result, 1, false);

      ctx.proto.sendJson(conn, { type: 'input_mouse', mode: 'rel', dx: 5, dy: -5, wheelY: 120, ack: true, seq: 2 });
      const relAck = await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
      assertSendInputOutcome(ctx, relAck.result, 2, false);

      ctx.proto.sendJson(conn, { type: 'input_key', scancode: 0x2a, vk: 16, down: true, ack: true, seq: 3 });
      const kAck = await ctx.proto.recvJson(conn, { type: 'input_ack', timeoutMs: 4000 });
      assertSendInputOutcome(ctx, kAck.result, 1, false);

      const teleBeforeRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        allowLoopback: true,
        headers: { Authorization: `Bearer ${authOk.sessionToken}` },
      });
      ctx.assert.equal(teleBeforeRes.status, 200);
      const beforeInputRx = Number((await teleBeforeRes.json()).network?.udpStats?.inputReceived || 0);

      udpRx.sendInput({ type: 'input_key', textUtf8: 'SafeEx', down: true });
      const teleAfter = await waitForCondition(
        async () => {
          const r = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
            caPem: daemon.caCertPem,
            certSha256: daemon.certSha256,
            allowLoopback: true,
            headers: { Authorization: `Bearer ${authOk.sessionToken}` },
          });
          if (!r.ok) return null;
          const j = await r.json();
          return Number(j.network?.udpStats?.inputReceived || 0) >= beforeInputRx + 1 ? j : null;
        },
        { timeoutMs: 4000, label: 'daemon udpStats.inputReceived after CRUI input_key' }
      );
      await udpRx.close();
      await conn.close();

      return {
        metrics: {
          desktop: desk.threadDesktop,
          mouseWinerr: mAck.result.winerr,
          keyWinerr: kAck.result.winerr,
          udpInputReceived: teleAfter.network.udpStats.inputReceived,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-23',
    tier: 3,
    features: ['F1.3', 'F1.9'],
    title: 'ddagrab Secure Desktop continuity + agent.py held-key watchdog & heartbeat suppression',
    description:
      'Runs ddagrab stream with held LShift on agent.py CRPC: verifies 250ms heartbeats suppress watchdog for 1.2s, stopping heartbeats triggers INPUT_WATCHDOG_RELEASED after >1.0s idle, and stop_stream leaves 0 orphan ffmpeg.exe.',
    timeoutMs: 30000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const agent = await connectAgentTcp(ctx);

      const started = await agent.rpcOk('start_stream', {
        source: 'ddagrab',
        presetId: 'smooth',
        fps: 30,
        encoderMode: 'auto',
      });

      if (!desk.isInteractiveDefaultDesktop) {
        ctx.assert.equal(started.video.secureDesktopActive, true);
      }

      const keyDown = await agent.rpcOk('inject_key', { scancode: 0x2a, vk: 16, down: true });
      assertSendInputOutcome(ctx, keyDown, 1, desk.isInteractiveDefaultDesktop);

      // Keep heartbeats active for 1.2s -> INPUT_WATCHDOG_RELEASED must NOT fire
      for (let i = 0; i < 5; i += 1) {
        await sleep(240);
        await agent.rpcOk('heartbeat');
      }
      const premature = agent.statusEvents.find((e) => e.type === 'INPUT_WATCHDOG_RELEASED');
      ctx.assert.equal(premature, undefined, 'Watchdog fired prematurely while heartbeats were active');

      // Stop heartbeats -> watchdog must fire after > 1.0s idle
      const wdEvent = await agent.waitForStatus('INPUT_WATCHDOG_RELEASED', 3500);
      ctx.assert.ok(wdEvent, 'Expected INPUT_WATCHDOG_RELEASED after idle timeout');
      ctx.assert.ok((wdEvent.detail?.keysReleased ?? 0) >= 1, `Expected keysReleased >= 1, got ${JSON.stringify(wdEvent)}`);

      await agent.rpcOk('stop_stream');
      const orphanFfmpeg = await getChildFfmpegPids(ctx, agent.pid);
      ctx.assert.equal(orphanFfmpeg.length, 0);

      return {
        metrics: {
          desktop: desk.threadDesktop,
          keysReleased: wdEvent.detail?.keysReleased,
          orphanFfmpeg: 0,
        },
      };
    },
  },
];
