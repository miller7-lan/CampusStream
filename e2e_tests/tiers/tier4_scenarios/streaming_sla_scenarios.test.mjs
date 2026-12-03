import {
  assertSendInputOutcome,
  authenticateWss,
  connectAgentTcp,
  createTempDir,
  getAsyncKeyStates,
  getChildFfmpegPids,
  getDesktopInfo,
  parseAnnexBNals,
  recvCr40VideoFrames,
  resolveEntrypoints,
  runBenchScript,
  sleep,
  startHostDaemon,
  waitForCondition,
} from '../tier3_pairwise/_t3_t4_helpers.mjs';
import { directFetch } from '../../../network/proxy_guard.js';

export const tests = [
  {
    id: 'T4-SCEN-03',
    tier: 4,
    features: ['F1.4', 'F1.5', 'F1.6', 'F1.12'],
    title: 'Full 4-preset live escalation (smooth -> balanced -> ultra -> max) + IDR recovery',
    description:
      'Runs benchmarks/bench_presets.js across all 4 presets verifying <=250ms swap, IDR first frame, monotonic seq/bitrate, and 0 disconnects, then verifies live mid-stream request_idr + /api/telemetry.',
    timeoutMs: 75000,
    async run(ctx) {
      const ep = resolveEntrypoints(ctx);
      const outDir = createTempDir(ctx, 'crd-t4-scen03-');

      const { exitCode, report } = await runBenchScript(
        ctx,
        ep.benchPresets,
        [
          '--source',
          'testpattern',
          '--transport',
          'udp',
          '--allow-loopback',
          '--hold-ms',
          '1000',
          '--max-bitrate-kbps',
          '120000',
          '--max-fps',
          '60',
        ],
        outDir,
        'bench_presets_latest.json',
        50000
      );

      ctx.assert.equal(exitCode, 0, `bench_presets.js failed: ${JSON.stringify(report.failures)}`);
      ctx.assert.equal(report.passed, true);
      ctx.assert.equal(report.disconnects, 0);
      ctx.assert.equal(report.seqMonotonic, true);
      ctx.assert.equal(report.bitrateMonotonic, true);
      ctx.assert.equal(report.tiers.length, 4);
      for (const tier of report.tiers) {
        ctx.assert.equal(tier.firstIsKeyframe, true, `${tier.presetId} first frame must be IDR`);
        ctx.assert.ok(tier.swapLatencyMs === null || tier.swapLatencyMs <= 250, `swapLatencyMs > 250 on ${tier.presetId}`);
        ctx.assert.ok(tier.clientGapMs === null || tier.clientGapMs <= 350, `clientGapMs > 350 on ${tier.presetId}`);
      }

      // Live request_idr + telemetry verification
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'balanced',
      });
      const { conn, authOk } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const preFrames = await recvCr40VideoFrames(ctx, conn, { minCount: 2, timeoutMs: 8000 });
      const lastSeq = preFrames[preFrames.length - 1].seq;

      ctx.proto.sendJson(conn, { type: 'request_idr', id: 'scen03-idr' });
      const idrAck = await ctx.proto.recvJson(conn, {
        type: 'rpc_result',
        predicate: (m) => m?.id === 'scen03-idr',
        timeoutMs: 4000,
      });
      ctx.assert.equal(idrAck.ok, true);

      const idrFrames = await recvCr40VideoFrames(ctx, conn, {
        minCount: 1,
        timeoutMs: 2500,
        predicate: (p) => p.isKeyframe && p.seq > lastSeq,
      });
      const nals = parseAnnexBNals(idrFrames[0].payload, idrFrames[0].codec);
      ctx.assert.ok(nals.nalTypes.includes(5) || nals.nalTypes.includes(19) || nals.nalTypes.includes(20));

      const teleRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        headers: { Authorization: `Bearer ${authOk.sessionToken}` },
      });
      const tele = await teleRes.json();
      ctx.assert.ok(tele.stages.s1CaptureMs >= 0 && tele.stages.s2EncodeMs >= 0);

      return {
        metrics: {
          benchTiers: report.tiers.map((t) => ({ id: t.presetId, mbps: t.wireMbps, swapMs: t.swapLatencyMs })),
          idrSeq: idrFrames[0].seq,
        },
      };
    },
  },
  {
    id: 'T4-SCEN-04',
    tier: 4,
    features: ['F1.2', 'F1.4', 'F1.5', 'F1.12'],
    title: 'High-bitrate (>=80% link capacity) CBR saturation & stage latency <=30ms SLA',
    description:
      'Executes benchmarks/bench_latency.js (E2E <= 30ms p50/p95, S1..S4 stages) and benchmarks/bench_bandwidth.js (160 Mbps CBR >= 80% target goodput) into isolated temp directories.',
    timeoutMs: 90000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const ep = resolveEntrypoints(ctx);
      const latDir = createTempDir(ctx, 'crd-t4-lat-');
      const bwDir = createTempDir(ctx, 'crd-t4-bw-');

      const latRes = await runBenchScript(
        ctx,
        ep.benchLatency,
        [
          '--source',
          desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern',
          '--preset',
          'balanced',
          '--transport',
          'udp',
          '--allow-loopback',
          '--warmup-ms',
          '800',
          '--duration-ms',
          '2500',
          '--threshold-ms',
          '30',
        ],
        latDir,
        'bench_latency_latest.json',
        45000
      );
      ctx.assert.equal(latRes.exitCode, 0, `bench_latency failed: ${JSON.stringify(latRes.report.failures)}`);
      ctx.assert.equal(latRes.report.passed, true);
      ctx.assert.ok(latRes.report.counts.decodedFrames >= 30);
      ctx.assert.equal(latRes.report.counts.decodeErrors, 0);
      ctx.assert.ok(latRes.report.stages.e2eMs.p50 <= 30, `E2E p50 ${latRes.report.stages.e2eMs.p50} > 30ms`);
      ctx.assert.ok(latRes.report.stages.e2eMs.p95 <= 30, `E2E p95 ${latRes.report.stages.e2eMs.p95} > 30ms`);
      ctx.assert.ok(latRes.report.stages.inputRttMs.p50 <= 30);

      const bwRes = await runBenchScript(
        ctx,
        ep.benchBandwidth,
        [
          '--bitrate-kbps',
          '160000',
          '--fps',
          '60',
          '--width',
          '2560',
          '--height',
          '1440',
          '--transport',
          'udp',
          '--allow-loopback',
          '--warmup-ms',
          '1200',
          '--duration-ms',
          '3000',
          '--min-ratio',
          '0.80',
        ],
        bwDir,
        'bench_bandwidth_latest.json',
        45000
      );
      ctx.assert.equal(bwRes.exitCode, 0, `bench_bandwidth failed: ${JSON.stringify(bwRes.report.failures)}`);
      ctx.assert.equal(bwRes.report.passed, true);
      ctx.assert.ok(bwRes.report.media.framesReceived >= 30);
      ctx.assert.ok(bwRes.report.media.frameLossPct <= 2.0);
      ctx.assert.ok(
        bwRes.report.comparison.pctOfConfiguredTarget >= 80 || bwRes.report.comparison.pctOfNicLink >= 80,
        `Saturation below 80%: ${JSON.stringify(bwRes.report.comparison)}`
      );

      return {
        metrics: {
          e2eP50Ms: latRes.report.stages.e2eMs.p50,
          e2eP95Ms: latRes.report.stages.e2eMs.p95,
          wireGoodputMbps: bwRes.report.media.wireGoodputMbps,
          pctOfTarget: bwRes.report.comparison.pctOfConfiguredTarget,
        },
      };
    },
  },
  {
    id: 'T4-SCEN-08',
    tier: 4,
    features: ['F1.3', 'F1.6', 'F1.9', 'F1.12'],
    title: 'Network churn, held-key watchdog release & Secure Desktop UAC resilience',
    description:
      'Tests host_daemon ddagrab Secure Desktop resilience, abrupt WSS termination (release_all_keys + 0 orphan ffmpeg), reconnect preset/IDR recovery, and direct CRPC INPUT_WATCHDOG_RELEASED idle release.',
    timeoutMs: 60000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);

      // Leg A: host_daemon ddagrab Secure Desktop continuity + abrupt disconnect & reconnect IDR recovery
      const ddaDaemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'ddagrab',
        audioSource: 'off',
        preset: 'smooth',
      });
      const { conn: c1 } = await authenticateWss(ctx, ddaDaemon.wssUrl, {
        pin: ddaDaemon.pin,
        mediaTransport: 'wss',
        ca: ddaDaemon.caCertPem,
        rejectUnauthorized: true,
      });

      if (!desk.isInteractiveDefaultDesktop) {
        const secStatus = await ctx.proto.recvJson(c1, {
          type: 'status',
          predicate: (m) => m?.statusType === 'SECURE_DESKTOP_ACTIVE',
          timeoutMs: 5000,
        });
        ctx.assert.equal(secStatus.detail?.isAdminElevated, false);
      } else {
        await recvCr40VideoFrames(ctx, c1, { minCount: 2, timeoutMs: 8000 });
      }

      // Daemon stays healthy & responsive to clock_ping and /api/status under Secure Desktop
      const clk = await ctx.proto.clockSync(c1, { samples: 3 });
      ctx.assert.ok(clk.minRttUs >= 0n);

      // Hold LShift then abruptly terminate socket -> stopOnLastDisconnect releases keys & stops ffmpeg
      ctx.proto.sendJson(c1, { type: 'input_key', scancode: 0x2a, vk: 16, down: true, ack: true, seq: 1 });
      const keyAck = await ctx.proto.recvJson(c1, { type: 'input_ack', timeoutMs: 4000 });
      assertSendInputOutcome(ctx, keyAck.result, 1, desk.isInteractiveDefaultDesktop);

      c1.ws.terminate();
      await sleep(350);

      if (desk.isInteractiveDefaultDesktop) {
        const keys = await getAsyncKeyStates(ctx, [16]);
        ctx.assert.equal(keys['16'].isDown, false, 'LShift remained down after abrupt WSS drop');
      }

      await waitForCondition(
        async () => ((await getChildFfmpegPids(ctx, ddaDaemon.agentPid)).length === 0 ? true : false),
        { timeoutMs: 3000, label: 'ffmpeg teardown after last client disconnect' }
      );
      await ddaDaemon.handle.stop(1500);

      // Reconnect + preset swap + IDR recovery on testpattern daemon
      const tpDaemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });
      const { conn: c2 } = await authenticateWss(ctx, tpDaemon.wssUrl, {
        pin: tpDaemon.pin,
        mediaTransport: 'wss',
        ca: tpDaemon.caCertPem,
        rejectUnauthorized: true,
      });
      await recvCr40VideoFrames(ctx, c2, { minCount: 2, timeoutMs: 8000 });
      c2.ws.terminate();
      await sleep(250);

      const { conn: c3 } = await authenticateWss(ctx, tpDaemon.wssUrl, {
        pin: tpDaemon.pin,
        mediaTransport: 'wss',
        ca: tpDaemon.caCertPem,
        rejectUnauthorized: true,
      });
      ctx.proto.sendJson(c3, { type: 'set_preset', id: 'churn-p', presetId: 'balanced' });
      const pAck = await ctx.proto.recvJson(c3, {
        type: 'preset_changed',
        predicate: (m) => m?.id === 'churn-p',
        timeoutMs: 6000,
      });
      ctx.assert.equal(pAck.ok, true);
      ctx.proto.sendJson(c3, { type: 'request_idr', id: 'churn-idr' });
      const idrAck = await ctx.proto.recvJson(c3, {
        type: 'rpc_result',
        predicate: (m) => m?.id === 'churn-idr',
        timeoutMs: 4000,
      });
      ctx.assert.equal(idrAck.ok, true);
      const recovered = await recvCr40VideoFrames(ctx, c3, {
        minCount: 1,
        timeoutMs: 5000,
        predicate: (p) => p.presetIdx === 1 && p.isKeyframe,
      });
      ctx.assert.equal(recovered[0].isKeyframe, true);

      // Leg B: Direct CRPC held-key watchdog idle timeout (>1.0s without heartbeat)
      const agent = await connectAgentTcp(ctx);
      await agent.rpcOk('start_stream', { source: 'testpattern', presetId: 'smooth', fps: 30, encoderMode: 'auto' });
      await agent.rpcOk('inject_key', { scancode: 0x2a, vk: 16, down: true });
      const wd = await agent.waitForStatus('INPUT_WATCHDOG_RELEASED', 3500);
      ctx.assert.ok((wd.detail?.keysReleased ?? 0) >= 1);
      await agent.rpcOk('stop_stream');

      return {
        metrics: {
          desktop: desk.threadDesktop,
          recoveredSeq: recovered[0].seq,
          watchdogKeysReleased: wd.detail?.keysReleased,
        },
      };
    },
  },
];
