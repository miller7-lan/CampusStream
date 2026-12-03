import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  BenchmarkMediaClient,
  REPO_ROOT,
  ensureReportsDir,
  resolveClientEndpoint,
  spawnHostDaemonProcess,
} from './lib/client_harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function validateOptions(opts) {
  if (!['testpattern', 'ddagrab'].includes(opts.source)) {
    throw new Error(`Invalid --source '${opts.source}': expected testpattern or ddagrab`);
  }
  if (!['udp', 'wss'].includes(opts.transport)) {
    throw new Error(`Invalid --transport '${opts.transport}': expected udp or wss`);
  }
  if (!Number.isFinite(opts.holdMs) || opts.holdMs <= 0) {
    throw new Error(`Invalid --hold-ms '${opts.holdMs}': must be > 0`);
  }
  if (!Number.isFinite(opts.maxBitrateKbps) || opts.maxBitrateKbps < 500 || opts.maxBitrateKbps > 250000) {
    throw new Error(`Invalid --max-bitrate-kbps '${opts.maxBitrateKbps}': must be in [500, 250000]`);
  }
  if (!Number.isFinite(opts.maxFps) || opts.maxFps < 10 || opts.maxFps > 240) {
    throw new Error(`Invalid --max-fps '${opts.maxFps}': must be in [10, 240]`);
  }
  return opts;
}

function parseArgs(argv) {
  const opts = {
    source: 'testpattern',
    transport: 'udp',
    nic: null,
    allowLoopback: true,
    holdMs: 1200,
    maxBitrateKbps: 120000,
    maxFps: 60,
    pin: '246810',
    outDir: path.join(REPO_ROOT, 'benchmarks', 'reports'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (flag) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };
    const nextNum = (flag) => {
      const raw = next(flag);
      const trimmed = String(raw).trim();
      if (!trimmed) return Number.NaN;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : Number.NaN;
    };
    if (a === '--source') opts.source = next(a);
    else if (a === '--transport') opts.transport = next(a);
    else if (a === '--nic') opts.nic = next(a);
    else if (a === '--allow-loopback') opts.allowLoopback = true;
    else if (a === '--no-loopback') opts.allowLoopback = false;
    else if (a === '--hold-ms') opts.holdMs = nextNum(a);
    else if (a === '--max-bitrate-kbps') opts.maxBitrateKbps = nextNum(a);
    else if (a === '--max-fps') opts.maxFps = nextNum(a);
    else if (a === '--pin') opts.pin = next(a);
    else if (a === '--out-dir') opts.outDir = path.resolve(next(a));
    else throw new Error(`Unknown CLI option: ${a}`);
  }
  return validateOptions(opts);
}

function formatMarkdownReport(report) {
  const lines = [
    '# CampusStream Live Multi-Preset Switch Benchmark',
    '',
    `- **Verdict**: **${report.passed ? 'PASS' : 'FAIL'}**`,
    `- **Timestamp**: ${report.timestamp}`,
    `- **Session Disconnects**: \`${report.disconnects}\` | **Seq Monotonic**: \`${report.seqMonotonic}\` | **Bitrate Monotonic**: \`${report.bitrateMonotonic}\``,
    '',
    '| Preset | idx | Expected | Observed CR Header | First Frame IDR | Swap RPC (ms) | Client Gap (ms) | Measured FPS | Wire Mbps |',
    '|---|---:|---|---|---|---:|---:|---:|---:|',
  ];
  for (const t of report.tiers) {
    lines.push(
      `| ${t.presetId} | ${t.expectedIdx} | ${t.expectedWidth}x${t.expectedHeight}@${t.expectedFps} | ${t.observedWidth}x${t.observedHeight}@${t.observedFps} (idx=${t.observedIdx}) | ${t.firstIsKeyframe} | ${t.swapLatencyMs !== null ? t.swapLatencyMs.toFixed(2) : '-'} | ${t.clientGapMs !== null ? t.clientGapMs.toFixed(2) : '-'} | ${t.measuredFps.toFixed(2)} | ${t.wireMbps.toFixed(2)} |`
    );
  }
  if (report.failures.length > 0) {
    lines.push('', '## Failures', ...report.failures.map((f) => `- ${f}`));
  }
  lines.push('');
  return lines.join('\n');
}

export async function runPresetsBenchmark(rawOpts = {}) {
  const opts = validateOptions({ ...parseArgs([]), ...rawOpts });
  const endpointInfo = resolveClientEndpoint({
    nicSelector: opts.nic,
    allowLoopback: opts.allowLoopback,
  });

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-bench-presets-'));
  const daemon = await spawnHostDaemonProcess({
    nic: opts.nic,
    allowLoopback: opts.allowLoopback,
    httpsPort: 0,
    udpPort: 0,
    pin: opts.pin,
    source: opts.source,
    encoderMode: 'auto',
    audioSource: 'off',
    preset: 'smooth',
    certDir,
  });

  const client = new BenchmarkMediaClient({
    host: endpointInfo.nic.ipv4,
    httpsPort: daemon.readyInfo.httpsPort,
    pin: opts.pin,
    transport: opts.transport,
    localIp: endpointInfo.nic.ipv4,
    ifIndex: endpointInfo.nic.ifIndex,
  });

  let disconnects = 0;
  client.on('unexpectedClose', () => {
    disconnects += 1;
  });

  const tierSpecs = [
    { presetId: 'smooth', expectedIdx: 0, expectedWidth: 1280, expectedHeight: 720, expectedFps: 30 },
    { presetId: 'balanced', expectedIdx: 1, expectedWidth: 1920, expectedHeight: 1080, expectedFps: 60 },
    { presetId: 'ultra', expectedIdx: 2, expectedWidth: 2560, expectedHeight: 1440, expectedFps: 60 },
    { presetId: 'max', expectedIdx: 3, expectedWidth: 2560, expectedHeight: 1440, expectedFps: opts.maxFps, bitrateKbps: opts.maxBitrateKbps },
  ];

  const allSeqs = [];
  const tiers = [];

  try {
    await client.connect();
    const authDisplays = Array.isArray(client.authOk?.displays) ? client.authOk.displays : [];
    const activeDisp =
      authDisplays.find((d) => d.id === client.authOk?.activeDisplay) ||
      authDisplays.find((d) => d.isPrimary) ||
      authDisplays[0];
    const nativeW = Number(activeDisp?.rect?.width ?? activeDisp?.width);
    const nativeH = Number(activeDisp?.rect?.height ?? activeDisp?.height);
    if (Number.isFinite(nativeW) && nativeW > 0 && Number.isFinite(nativeH) && nativeH > 0) {
      tierSpecs[3].expectedWidth = nativeW;
      tierSpecs[3].expectedHeight = nativeH;
    }

    const measureTier = async (spec, isInitial) => {
      let lastOldArrivalMs = null;
      let firstNewArrivalMs = null;
      let firstNewFrame = null;
      const frames = [];
      let swapLatencyMs = null;
      let activeCollecting = false;

      const onPacket = ({ packet, wireBytes }) => {
        if (packet.kind !== 'video') return;
        allSeqs.push(packet.seq);
        const now = performance.now();

        if (!activeCollecting) {
          const matchesPreset =
            packet.presetIdx === spec.expectedIdx &&
            packet.width === spec.expectedWidth &&
            packet.height === spec.expectedHeight;
          // On initial stream join, align collection start to the first IDR keyframe;
          // on mid-stream preset switches, capture the very first frame of the new preset
          // and verify it is an IDR keyframe.
          if (matchesPreset && (!isInitial || packet.isKeyframe)) {
            activeCollecting = true;
            firstNewArrivalMs = now;
            firstNewFrame = packet;
            frames.push({ packet, wireBytes, now });
          } else {
            lastOldArrivalMs = now;
          }
          return;
        }

        if (packet.presetIdx === spec.expectedIdx) {
          frames.push({ packet, wireBytes, now });
        }
      };

      client.on('crPacket', onPacket);
      try {
        if (!isInitial) {
          const tRpc0 = performance.now();
          const rpcRes = await client.setPreset({
            presetId: spec.presetId,
            fps: spec.expectedFps,
            bitrateKbps: spec.bitrateKbps,
          });
          swapLatencyMs = rpcRes.swapLatencyMs ?? Math.round((performance.now() - tRpc0) * 100) / 100;
        } else {
          // Wait for initial keyframe
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('Initial smooth stream timeout')), 6000);
            const check = setInterval(() => {
              if (activeCollecting) {
                clearTimeout(t);
                clearInterval(check);
                resolve();
              }
            }, 25);
          });
        }

        // Wait until first frame of new preset arrives if not yet received
        if (!activeCollecting) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`Preset '${spec.presetId}' switch timeout`)), 5000);
            const check = setInterval(() => {
              if (activeCollecting) {
                clearTimeout(t);
                clearInterval(check);
                resolve();
              }
            }, 15);
          });
        }

        // Hold steady-state window
        await new Promise((r) => setTimeout(r, opts.holdMs));
      } finally {
        client.off('crPacket', onPacket);
      }

      const firstMs = frames[0]?.now ?? performance.now();
      const lastMs = frames[frames.length - 1]?.now ?? firstMs;
      const spanSec = Math.max(0.2, (lastMs - firstMs) / 1000);
      const totalWireBytes = frames.reduce((acc, f) => acc + f.wireBytes, 0);
      const wireMbps = Math.round(((totalWireBytes * 8) / spanSec / 1e6) * 100) / 100;
      const measuredFps = Math.round((frames.length / spanSec) * 100) / 100;
      const clientGapMs =
        lastOldArrivalMs !== null && firstNewArrivalMs !== null
          ? Math.round((firstNewArrivalMs - lastOldArrivalMs) * 100) / 100
          : null;

      return {
        presetId: spec.presetId,
        expectedIdx: spec.expectedIdx,
        expectedWidth: spec.expectedWidth,
        expectedHeight: spec.expectedHeight,
        expectedFps: spec.expectedFps,
        observedIdx: firstNewFrame?.presetIdx ?? -1,
        observedWidth: firstNewFrame?.width ?? 0,
        observedHeight: firstNewFrame?.height ?? 0,
        observedFps: firstNewFrame?.fps ?? 0,
        firstIsKeyframe: Boolean(firstNewFrame?.isKeyframe),
        swapLatencyMs,
        clientGapMs,
        framesReceived: frames.length,
        measuredFps,
        wireMbps,
      };
    };

    for (let i = 0; i < tierSpecs.length; i += 1) {
      const res = await measureTier(tierSpecs[i], i === 0);
      tiers.push(res);
    }

    let seqMonotonic = allSeqs.length > 0;
    for (let i = 1; i < allSeqs.length; i += 1) {
      if (allSeqs[i] <= allSeqs[i - 1]) {
        seqMonotonic = false;
        break;
      }
    }

    const bitrateMonotonic =
      tiers.length === 4 &&
      tiers[0].wireMbps < tiers[1].wireMbps &&
      tiers[1].wireMbps < tiers[2].wireMbps &&
      tiers[2].wireMbps < tiers[3].wireMbps;

    const failures = [];
    if (disconnects > 0) failures.push(`Session disconnected ${disconnects} times during live switch`);
    if (!seqMonotonic) failures.push('Video frame seq was not strictly monotonic across switches');
    if (!bitrateMonotonic) {
      failures.push(`Wire Mbps did not scale monotonically: ${tiers.map((t) => `${t.presetId}=${t.wireMbps}`).join(', ')}`);
    }
    for (const t of tiers) {
      if (
        t.observedIdx !== t.expectedIdx ||
        t.observedWidth !== t.expectedWidth ||
        t.observedHeight !== t.expectedHeight ||
        t.observedFps !== t.expectedFps
      ) {
        failures.push(
          `Header mismatch on ${t.presetId}: expected ${t.expectedWidth}x${t.expectedHeight}@${t.expectedFps} (idx=${t.expectedIdx}), ` +
            `got ${t.observedWidth}x${t.observedHeight}@${t.observedFps} (idx=${t.observedIdx})`
        );
      }
      if (!t.firstIsKeyframe) {
        failures.push(`First frame of ${t.presetId} was not an IDR keyframe`);
      }
      if (t.swapLatencyMs !== null && t.swapLatencyMs > 250) {
        failures.push(`Swap RPC latency on ${t.presetId} = ${t.swapLatencyMs} ms > 250 ms`);
      }
      if (t.clientGapMs !== null && t.clientGapMs > 350) {
        failures.push(`Client inter-frame gap on ${t.presetId} = ${t.clientGapMs} ms > 350 ms`);
      }
    }

    const report = {
      benchmark: 'presets',
      timestamp: new Date().toISOString(),
      passed: failures.length === 0,
      failures,
      config: {
        source: opts.source,
        transport: opts.transport,
        holdMs: opts.holdMs,
        maxBitrateKbps: opts.maxBitrateKbps,
        maxFps: opts.maxFps,
      },
      disconnects,
      seqMonotonic,
      bitrateMonotonic,
      totalFramesObserved: allSeqs.length,
      tiers,
    };

    ensureReportsDir(opts.outDir);
    const tsTag = report.timestamp.replace(/[:.]/g, '-');
    const jsonLatest = path.join(opts.outDir, 'bench_presets_latest.json');
    const mdLatest = path.join(opts.outDir, 'bench_presets_latest.md');
    const jsonTs = path.join(opts.outDir, `bench_presets_${tsTag}.json`);
    const mdText = formatMarkdownReport(report);

    fs.writeFileSync(jsonLatest, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(jsonTs, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(mdLatest, mdText, 'utf8');

    return { report, jsonLatest, mdLatest };
  } finally {
    await client.close().catch(() => {});
    await daemon.stop().catch(() => {});
    fs.rmSync(certDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error('[bench:presets] Invalid arguments:', err.message);
    process.exit(1);
  }
  runPresetsBenchmark(opts)
    .then(({ report, jsonLatest, mdLatest }) => {
      const summary = report.tiers
        .map((t) => `${t.presetId}:${t.observedWidth}x${t.observedHeight}@${t.observedFps}=${t.wireMbps}Mbps`)
        .join(' -> ');
      console.log(`[bench:presets] ${report.passed ? 'PASS' : 'FAIL'} | ${summary}`);
      console.log(`[bench:presets] Reports: ${jsonLatest} , ${mdLatest}`);
      if (!report.passed) {
        console.error('[bench:presets] Failures:', report.failures);
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('[bench:presets] Fatal error:', err);
      process.exit(1);
    });
}
