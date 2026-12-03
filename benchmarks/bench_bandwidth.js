import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  connectPinnedTcp,
  createPinnedUdpSocket,
  listValidCampusNics,
} from '../network/index.js';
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
  if (!Number.isFinite(opts.bitrateKbps) || opts.bitrateKbps < 500 || opts.bitrateKbps > 250000) {
    throw new Error(`Invalid --bitrate-kbps '${opts.bitrateKbps}': must be in [500, 250000]`);
  }
  if (!Number.isFinite(opts.fps) || opts.fps < 10 || opts.fps > 240) {
    throw new Error(`Invalid --fps '${opts.fps}': must be in [10, 240]`);
  }
  if (!Number.isInteger(opts.width) || opts.width < 128 || opts.width > 7680 || opts.width % 2 !== 0) {
    throw new Error(`Invalid --width '${opts.width}'`);
  }
  if (!Number.isInteger(opts.height) || opts.height < 128 || opts.height > 4320 || opts.height % 2 !== 0) {
    throw new Error(`Invalid --height '${opts.height}'`);
  }
  if (!['udp', 'wss'].includes(opts.transport)) {
    throw new Error(`Invalid --transport '${opts.transport}': expected udp or wss`);
  }
  if (opts.port !== null && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    throw new Error(`Invalid --port '${opts.port}'`);
  }
  if (!Number.isFinite(opts.warmupMs) || opts.warmupMs < 0) {
    throw new Error(`Invalid --warmup-ms '${opts.warmupMs}': must be >= 0`);
  }
  if (!Number.isFinite(opts.durationMs) || opts.durationMs <= 0) {
    throw new Error(`Invalid --duration-ms '${opts.durationMs}': must be > 0`);
  }
  if (!Number.isFinite(opts.minRatio) || opts.minRatio <= 0 || opts.minRatio > 1) {
    throw new Error(`Invalid --min-ratio '${opts.minRatio}': must be in (0, 1]`);
  }
  return opts;
}

function parseArgs(argv) {
  const opts = {
    bitrateKbps: 160000,
    fps: 60,
    width: 2560,
    height: 1440,
    transport: 'udp',
    nic: null,
    allowLoopback: true,
    host: null,
    port: null,
    pin: '246810',
    warmupMs: 800,
    durationMs: 3000,
    probeDurationMs: 1000,
    minRatio: 0.80,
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
    const nextInt = (flag) => {
      const raw = next(flag);
      const trimmed = String(raw).trim();
      return /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    };
    const nextNum = (flag) => {
      const raw = next(flag);
      const trimmed = String(raw).trim();
      if (!trimmed) return Number.NaN;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : Number.NaN;
    };
    if (a === '--bitrate-kbps') opts.bitrateKbps = nextNum(a);
    else if (a === '--fps') opts.fps = nextNum(a);
    else if (a === '--width') opts.width = nextInt(a);
    else if (a === '--height') opts.height = nextInt(a);
    else if (a === '--transport') opts.transport = next(a);
    else if (a === '--nic') opts.nic = next(a);
    else if (a === '--allow-loopback') opts.allowLoopback = true;
    else if (a === '--no-loopback') opts.allowLoopback = false;
    else if (a === '--host') opts.host = next(a);
    else if (a === '--port') opts.port = nextInt(a);
    else if (a === '--pin') opts.pin = next(a);
    else if (a === '--warmup-ms') opts.warmupMs = nextNum(a);
    else if (a === '--duration-ms') opts.durationMs = nextNum(a);
    else if (a === '--min-ratio') opts.minRatio = nextNum(a);
    else if (a === '--out-dir') opts.outDir = path.resolve(next(a));
    else throw new Error(`Unknown CLI option: ${a}`);
  }
  return validateOptions(opts);
}

async function runRawSocketProbe({ transport, ifIndex, localIp, targetIp, durationMs = 1000 }) {
  if (transport === 'wss') {
    let rxBytes = 0;
    const srv = net.createServer((sock) => {
      sock.setNoDelay(true);
      sock.on('data', (chunk) => {
        rxBytes += chunk.length;
      });
    });
    await new Promise((resolve) => srv.listen(0, targetIp, resolve));
    const port = srv.address().port;
    const tx = await connectPinnedTcp({ ifIndex, localIpv4: localIp, host: targetIp, port, timeoutMs: 3000 });
    tx.setNoDelay(true);
    const buf = Buffer.alloc(32 * 1024, 0x5a);
    const t0 = performance.now();
    while (performance.now() - t0 < durationMs) {
      if (!tx.write(buf)) {
        await new Promise((r) => tx.once('drain', r));
      }
    }
    await new Promise((r) => setTimeout(r, 40));
    const elapsedSec = Math.max(0.1, (performance.now() - t0) / 1000);
    tx.destroy();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    return {
      rawSocketMbps: Math.round(((rxBytes * 8) / elapsedSec / 1e6) * 100) / 100,
      rawLossPct: 0,
      bytesSent: rxBytes,
      bytesReceived: rxBytes,
    };
  }

  const rx = createPinnedUdpSocket({ ifIndex, localIpv4: localIp, port: 0 });
  const tx = createPinnedUdpSocket({ ifIndex, localIpv4: localIp, port: 0 });
  let rxPackets = 0;
  let rxBytes = 0;
  let txPackets = 0;
  let txBytes = 0;

  rx.on('message', (msg) => {
    rxPackets += 1;
    rxBytes += msg.length;
  });

  const payload = Buffer.alloc(1360, 0x42);
  const t0 = performance.now();
  try {
    let seq = 0;
    while (performance.now() - t0 < durationMs) {
      payload.writeUInt32LE(seq >>> 0, 0);
      try {
        tx.send(payload, rx.localPort, localIp);
        txPackets += 1;
        txBytes += payload.length;
      } catch {
        // count send errors implicitly as loss
      }
      seq += 1;
      if (seq % 32 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    await new Promise((r) => tx.close(r));
    await new Promise((r) => rx.close(r));
  }

  const elapsedSec = Math.max(0.1, (performance.now() - t0) / 1000);
  const rawSocketMbps = Math.round(((rxBytes * 8) / elapsedSec / 1e6) * 100) / 100;
  const rawLossPct =
    txPackets > 0 ? Math.round((Math.max(0, txPackets - rxPackets) / txPackets) * 10000) / 100 : 0;

  return { rawSocketMbps, rawLossPct, packetsSent: txPackets, packetsReceived: rxPackets, bytesReceived: rxBytes };
}

function formatMarkdownReport(report) {
  const b = report.baseline;
  const m = report.media;
  const c = report.comparison;
  const lines = [
    '# CampusStream High-Bitrate Bandwidth Saturation Benchmark',
    '',
    `- **Verdict**: **${report.passed ? 'PASS' : 'FAIL'}**`,
    `- **Bottleneck Classification**: \`${c.bottleneckClassification}\``,
    `- **Timestamp**: ${report.timestamp}`,
    `- **Endpoint**: \`${report.endpoint.hostIp}\` (ifIndex \`${report.endpoint.ifIndex}\`, NIC \`${report.endpoint.nicName}\`, Same-Host Local: \`${b.isSameHostLocal}\`)`,
    `- **Preset Config**: \`max\` (\`${report.config.width}x${report.config.height}@${report.config.fps}\`, target \`${c.configuredTargetMbps} Mbps\` CBR, transport \`${report.config.transport}\`)`,
    '',
    '## Phase 1 vs Phase 2 Throughput Ceilings',
    '',
    '| Metric | Value | Notes |',
    '|---|---:|---|',
    `| Raw Socket Baseline | ${b.rawSocketMbps.toFixed(2)} Mbps | 1.0s pinned socket probe (loss ${b.rawLossPct.toFixed(2)}%) |`,
    `| Physical NIC Link Speed | ${b.nicLinkSpeedMbps !== null ? `${b.nicLinkSpeedMbps} Mbps` : 'N/A (Loopback)'} | From local NIC adapter attributes |`,
    `| Configured CBR Target | ${c.configuredTargetMbps.toFixed(2)} Mbps | \`max\` preset target (\`presets.json\` cap 250 Mbps) |`,
    `| Wire Media Goodput | ${m.wireGoodputMbps.toFixed(2)} Mbps | Measured 40B CR frames |`,
    `| VCL Payload Goodput | ${m.vclGoodputMbps.toFixed(2)} Mbps | Pure Annex-B NAL payload |`,
    `| % of Configured Target | ${c.pctOfConfiguredTarget.toFixed(1)}% | Required >= ${(report.config.minRatio * 100).toFixed(0)}% |`,
    `| % of Raw Socket Baseline | ${c.pctOfRawSocket.toFixed(1)}% | Same-host loopback short-circuits above 250 Mbps cap |`,
    `| % of Physical NIC Link | ${c.pctOfNicLink !== null ? `${c.pctOfNicLink.toFixed(1)}%` : 'N/A'} | Evaluated when physical NIC <= 250 Mbps selected |`,
    `| Received FPS | ${m.receivedFps.toFixed(2)} fps | Frames: ${m.framesReceived}, Max Frame: ${(m.maxFrameBytes / 1024).toFixed(1)} KB |`,
    `| Frame Loss | ${m.frameLossPct.toFixed(3)}% | UDP incomplete drops: ${m.udpIncompleteDrops} |`,
  ];
  if (report.failures.length > 0) {
    lines.push('', '## Failures', ...report.failures.map((f) => `- ${f}`));
  }
  lines.push('');
  return lines.join('\n');
}

export async function runBandwidthBenchmark(rawOpts = {}) {
  const opts = validateOptions({ ...parseArgs([]), ...rawOpts });
  const endpointInfo = resolveClientEndpoint({
    nicSelector: opts.nic,
    allowLoopback: opts.allowLoopback,
  });

  const validPhysical = listValidCampusNics();
  const targetHost = opts.host || endpointInfo.nic.ipv4;
  const isSameHostLocal =
    !opts.host || targetHost === '127.0.0.1' || validPhysical.some((n) => n.ipv4 === targetHost);

  const nicLinkSpeedMbps = endpointInfo.nic.isLoopback ? null : endpointInfo.nic.linkSpeedMbps;

  // Phase 1: Raw baseline link capacity probe
  const rawProbe = await runRawSocketProbe({
    transport: opts.transport,
    ifIndex: endpointInfo.nic.ifIndex,
    localIp: endpointInfo.nic.ipv4,
    targetIp: targetHost,
    durationMs: opts.probeDurationMs,
  });

  let daemon = null;
  let httpsPort = opts.port;
  let certDir = null;

  if (!opts.host || !opts.port) {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-bench-bw-'));
    daemon = await spawnHostDaemonProcess({
      nic: opts.nic,
      allowLoopback: opts.allowLoopback,
      httpsPort: 0,
      udpPort: 0,
      pin: opts.pin,
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'off',
      preset: 'max',
      certDir,
    });
    httpsPort = daemon.readyInfo.httpsPort;
  }

  const client = new BenchmarkMediaClient({
    host: targetHost,
    httpsPort,
    pin: opts.pin,
    transport: opts.transport,
    localIp: endpointInfo.nic.ipv4,
    ifIndex: endpointInfo.nic.ifIndex,
  });

  let framesReceived = 0;
  let totalWireBytes = 0;
  let totalVclBytes = 0;
  let maxFrameBytes = 0;
  let firstSeq = null;
  let lastSeq = null;
  let seqGaps = 0;
  let prevSeq = null;
  let measureStartActualMs = 0;
  let measureEndActualMs = 0;

  try {
    await client.connect();
    await client.setPreset({
      presetId: 'max',
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
      bitrateKbps: opts.bitrateKbps,
    });

    const tStart = performance.now();
    const warmupUntil = tStart + opts.warmupMs;
    const stopAt = warmupUntil + opts.durationMs;

    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (performance.now() >= stopAt) {
          clearInterval(timer);
          resolve();
        }
      }, 50);

      client.on('crPacket', ({ packet, wireBytes }) => {
        if (packet.kind !== 'video') return;
        const now = performance.now();
        if (now < warmupUntil || now > stopAt) return;

        if (measureStartActualMs === 0) measureStartActualMs = now;
        measureEndActualMs = now;

        framesReceived += 1;
        totalWireBytes += wireBytes;
        totalVclBytes += packet.payload.length;
        if (wireBytes > maxFrameBytes) maxFrameBytes = wireBytes;

        if (firstSeq === null) firstSeq = packet.seq;
        lastSeq = packet.seq;
        if (prevSeq !== null && packet.seq > prevSeq + 1) {
          seqGaps += packet.seq - prevSeq - 1;
        }
        prevSeq = packet.seq;
      });
    });

    const elapsedSec =
      measureEndActualMs > measureStartActualMs
        ? (measureEndActualMs - measureStartActualMs) / 1000
        : opts.durationMs / 1000;

    const wireGoodputMbps = Math.round(((totalWireBytes * 8) / elapsedSec / 1e6) * 100) / 100;
    const vclGoodputMbps = Math.round(((totalVclBytes * 8) / elapsedSec / 1e6) * 100) / 100;
    const receivedFps = Math.round((framesReceived / elapsedSec) * 100) / 100;
    const expectedFrames = firstSeq !== null && lastSeq !== null ? lastSeq - firstSeq + 1 : framesReceived;
    const frameLossPct =
      expectedFrames > 0 ? Math.round((seqGaps / expectedFrames) * 100000) / 1000 : 0;

    const configuredTargetMbps = Math.round((opts.bitrateKbps / 1000) * 100) / 100;
    const pctOfConfiguredTarget =
      configuredTargetMbps > 0 ? Math.round((wireGoodputMbps / configuredTargetMbps) * 1000) / 10 : 0;
    const pctOfRawSocket =
      rawProbe.rawSocketMbps > 0 ? Math.round((wireGoodputMbps / rawProbe.rawSocketMbps) * 1000) / 10 : 0;
    const pctOfNicLink =
      nicLinkSpeedMbps && nicLinkSpeedMbps > 0
        ? Math.round((wireGoodputMbps / nicLinkSpeedMbps) * 1000) / 10
        : null;

    let bottleneckClassification = 'ENCODER_CEILING';
    if (isSameHostLocal && rawProbe.rawSocketMbps > 250) {
      bottleneckClassification = 'LOOPBACK_EXCEEDS_NVENC_PRESET_CEILING';
    } else if (nicLinkSpeedMbps !== null && nicLinkSpeedMbps <= 250) {
      bottleneckClassification = 'PHYSICAL_NIC_LINK_SATURATED';
    } else if (!isSameHostLocal && rawProbe.rawSocketMbps <= 250) {
      bottleneckClassification = 'PHYSICAL_LINK_SATURATED';
    }

    const failures = [];
    if (framesReceived < 30) {
      failures.push(`Too few frames received: ${framesReceived}`);
    }
    if (frameLossPct > 2.0) {
      failures.push(`Frame loss ${frameLossPct}% exceeds 2.0%`);
    }

    if (!isSameHostLocal) {
      const effCeiling = Math.min(rawProbe.rawSocketMbps, 250);
      if (wireGoodputMbps < opts.minRatio * effCeiling) {
        failures.push(
          `Wire goodput ${wireGoodputMbps} Mbps < ${(opts.minRatio * 100).toFixed(0)}% of effective ceiling ${effCeiling} Mbps`
        );
      }
    } else {
      if (wireGoodputMbps < opts.minRatio * configuredTargetMbps) {
        failures.push(
          `Wire goodput ${wireGoodputMbps} Mbps < ${(opts.minRatio * 100).toFixed(0)}% of configured ${configuredTargetMbps} Mbps`
        );
      }
      if (nicLinkSpeedMbps !== null && nicLinkSpeedMbps <= 250 && wireGoodputMbps < opts.minRatio * nicLinkSpeedMbps) {
        failures.push(
          `Wire goodput ${wireGoodputMbps} Mbps < ${(opts.minRatio * 100).toFixed(0)}% of physical NIC ${nicLinkSpeedMbps} Mbps`
        );
      }
    }

    const report = {
      benchmark: 'bandwidth',
      timestamp: new Date().toISOString(),
      passed: failures.length === 0,
      failures,
      config: {
        width: opts.width,
        height: opts.height,
        fps: opts.fps,
        bitrateKbps: opts.bitrateKbps,
        transport: opts.transport,
        warmupMs: opts.warmupMs,
        durationMs: opts.durationMs,
        minRatio: opts.minRatio,
      },
      endpoint: {
        hostIp: targetHost,
        httpsPort,
        udpPort: client.hostUdpPort,
        ifIndex: endpointInfo.nic.ifIndex,
        nicName: endpointInfo.nic.name,
      },
      baseline: {
        isSameHostLocal,
        nicLinkSpeedMbps,
        ...rawProbe,
      },
      media: {
        framesReceived,
        receivedFps,
        wireGoodputMbps,
        vclGoodputMbps,
        maxFrameBytes,
        seqGaps,
        frameLossPct,
        udpIncompleteDrops: client.reassembler.stats.incompleteFramesDropped,
        udpDatagramsReassembled: client.reassembler.stats.reassembledFrames,
      },
      comparison: {
        configuredTargetMbps,
        pctOfConfiguredTarget,
        pctOfRawSocket,
        pctOfNicLink,
        bottleneckClassification,
      },
    };

    ensureReportsDir(opts.outDir);
    const tsTag = report.timestamp.replace(/[:.]/g, '-');
    const jsonLatest = path.join(opts.outDir, 'bench_bandwidth_latest.json');
    const mdLatest = path.join(opts.outDir, 'bench_bandwidth_latest.md');
    const jsonTs = path.join(opts.outDir, `bench_bandwidth_${tsTag}.json`);
    const mdText = formatMarkdownReport(report);

    fs.writeFileSync(jsonLatest, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(jsonTs, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(mdLatest, mdText, 'utf8');

    return { report, jsonLatest, mdLatest };
  } finally {
    await client.close().catch(() => {});
    if (daemon) await daemon.stop().catch(() => {});
    if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error('[bench:bandwidth] Invalid arguments:', err.message);
    process.exit(1);
  }
  runBandwidthBenchmark(opts)
    .then(({ report, jsonLatest, mdLatest }) => {
      console.log(
        `[bench:bandwidth] ${report.passed ? 'PASS' : 'FAIL'} | ` +
          `wire=${report.media.wireGoodputMbps}Mbps vcl=${report.media.vclGoodputMbps}Mbps ` +
          `target=${report.comparison.configuredTargetMbps}Mbps (${report.comparison.pctOfConfiguredTarget}%) | ` +
          `rawSocket=${report.baseline.rawSocketMbps}Mbps | loss=${report.media.frameLossPct}% | ` +
          `${report.comparison.bottleneckClassification}`
      );
      console.log(`[bench:bandwidth] Reports: ${jsonLatest} , ${mdLatest}`);
      if (!report.passed) {
        console.error('[bench:bandwidth] Failures:', report.failures);
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('[bench:bandwidth] Fatal error:', err);
      process.exit(1);
    });
}
