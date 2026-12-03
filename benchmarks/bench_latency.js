import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { hostNowUs, summarizeMs } from '../transport/index.js';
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
  if (!['smooth', 'balanced', 'ultra', 'max'].includes(opts.preset)) {
    throw new Error(`Invalid --preset '${opts.preset}': expected smooth, balanced, ultra, or max`);
  }
  if (!['auto', 'nvenc', 'cpu'].includes(opts.encoder)) {
    throw new Error(`Invalid --encoder '${opts.encoder}': expected auto, nvenc, or cpu`);
  }
  if (!['pyav'].includes(opts.decoder)) {
    throw new Error(`Invalid --decoder '${opts.decoder}': expected pyav`);
  }
  if (!['h264', 'hevc'].includes(opts.codec)) {
    throw new Error(`Invalid --codec '${opts.codec}': expected h264 or hevc`);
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
  if (!Number.isFinite(opts.thresholdMs) || opts.thresholdMs <= 0) {
    throw new Error(`Invalid --threshold-ms '${opts.thresholdMs}': must be > 0`);
  }
  if (!Number.isInteger(opts.inputPings) || opts.inputPings < 0) {
    throw new Error(`Invalid --input-pings '${opts.inputPings}': must be integer >= 0`);
  }
  return opts;
}

function parseArgs(argv) {
  const opts = {
    source: 'testpattern',
    preset: 'balanced',
    transport: 'udp',
    encoder: 'auto',
    decoder: 'pyav',
    codec: 'h264',
    nic: null,
    allowLoopback: true,
    host: null,
    port: null,
    pin: '246810',
    warmupMs: 800,
    durationMs: 4000,
    thresholdMs: 30,
    inputPings: 30,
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
    if (a === '--source') opts.source = next(a);
    else if (a === '--preset') opts.preset = next(a);
    else if (a === '--transport') opts.transport = next(a);
    else if (a === '--encoder') opts.encoder = next(a);
    else if (a === '--decoder') opts.decoder = next(a);
    else if (a === '--codec') opts.codec = next(a);
    else if (a === '--nic') opts.nic = next(a);
    else if (a === '--allow-loopback') opts.allowLoopback = true;
    else if (a === '--no-loopback') opts.allowLoopback = false;
    else if (a === '--host') opts.host = next(a);
    else if (a === '--port') opts.port = nextInt(a);
    else if (a === '--pin') opts.pin = next(a);
    else if (a === '--warmup-ms') opts.warmupMs = nextNum(a);
    else if (a === '--duration-ms') opts.durationMs = nextNum(a);
    else if (a === '--threshold-ms') opts.thresholdMs = nextNum(a);
    else if (a === '--input-pings') opts.inputPings = nextInt(a);
    else if (a === '--out-dir') opts.outDir = path.resolve(next(a));
    else throw new Error(`Unknown CLI option: ${a}`);
  }
  return validateOptions(opts);
}

class PyAvDecodeClient {
  constructor(codec = 'h264') {
    this.codec = codec === 'hevc' ? 'hevc' : 'h264';
    this.proc = null;
    this._queue = [];
    this._buf = Buffer.alloc(0);
  }

  start() {
    const venvPy = path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe');
    const workerScript = path.join(__dirname, 'lib', 'pyav_decode_worker.py');
    const cmd = fs.existsSync(venvPy) ? venvPy : 'uv';
    const args = fs.existsSync(venvPy)
      ? [workerScript, '--codec', this.codec]
      : ['run', '--no-sync', 'python', workerScript, '--codec', this.codec];

    this.proc = spawn(cmd, args, {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc.stdout.on('data', (chunk) => {
      this._buf = Buffer.concat([this._buf, chunk]);
      while (this._buf.length >= 17) {
        const rec = this._buf.subarray(0, 17);
        this._buf = this._buf.subarray(17);
        const seq = rec.readUInt32LE(0);
        const ok = rec.readUInt8(4) === 1;
        const width = rec.readUInt16LE(5);
        const height = rec.readUInt16LE(7);
        const decodeUs = Number(rec.readBigUInt64LE(9));
        const tDecEndUs = hostNowUs();

        const pending = this._queue.shift();
        if (pending) {
          pending.resolve({ seq, ok, width, height, decodeUs, tDecEndUs });
        }
      }
    });

    this.proc.on('error', (err) => {
      while (this._queue.length > 0) {
        const p = this._queue.shift();
        p.reject(new Error(`PyAV decode worker process error: ${err.message}`));
      }
    });

    if (this.proc.stdin) {
      this.proc.stdin.on('error', () => {});
    }

    this.proc.on('exit', (code) => {
      while (this._queue.length > 0) {
        const p = this._queue.shift();
        p.reject(new Error(`PyAV decode worker exited (${code})`));
      }
    });
  }

  decode(seq, payload) {
    return new Promise((resolve, reject) => {
      if (!this.proc || this.proc.exitCode !== null) {
        reject(new Error('PyAV worker not running'));
        return;
      }
      const hdr = Buffer.allocUnsafe(8);
      hdr.writeUInt32LE(seq >>> 0, 0);
      hdr.writeUInt32LE(payload.length >>> 0, 4);
      this._queue.push({ resolve, reject });
      this.proc.stdin.write(Buffer.concat([hdr, payload]));
    });
  }

  async close() {
    if (!this.proc || this.proc.exitCode !== null) return;
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    await Promise.race([
      new Promise((resolve) => this.proc.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    if (this.proc.exitCode === null) {
      try {
        this.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

function formatMarkdownReport(report) {
  const s = report.stages;
  const rows = [
    ['S1 (Capture)', s.s1Ms],
    ['S2 (Encode)', s.s2Ms],
    ['S_ipc (Host IPC + Queue)', s.sIpcMs],
    ['S3 (Network One-Way)', s.s3Ms],
    ['S4 (Client Decode)', s.s4Ms],
    ['E2E (Total)', s.e2eMs],
    ['Input RTT', s.inputRttMs],
  ];
  const lines = [
    `# CampusStream Latency Benchmark Report`,
    '',
    `- **Verdict**: **${report.passed ? 'PASS' : 'FAIL'}** (Threshold: \`<= ${report.config.thresholdMs} ms\` p50 & p95)`,
    `- **Timestamp**: ${report.timestamp}`,
    `- **Source / Preset / Transport / Encoder / Decoder**: \`${report.config.source}\` / \`${report.config.preset}\` / \`${report.config.transport}\` / \`${report.config.encoder}\` / \`${report.config.decoder}\``,
    `- **Endpoint**: \`${report.endpoint.hostIp}:${report.endpoint.httpsPort}\` (UDP \`${report.endpoint.udpPort}\`, ifIndex \`${report.endpoint.ifIndex}\`)`,
    `- **Decoded Frames**: \`${report.counts.decodedFrames}\` (errors: \`${report.counts.decodeErrors}\`, dropped UDP: \`${report.counts.udpIncompleteDrops}\`)`,
    `- **Clock Calibration**: offset \`${report.clockSync.offsetMs.toFixed(3)} ms\`, WS RTT \`${report.clockSync.rttMs.toFixed(3)} ms\` (${report.clockSync.sampleCount} samples)`,
    '',
    '| Stage | min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | mean (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [label, st] of rows) {
    lines.push(
      `| ${label} | ${st.min.toFixed(3)} | ${st.p50.toFixed(3)} | ${st.p95.toFixed(3)} | ${st.p99.toFixed(3)} | ${st.max.toFixed(3)} | ${st.mean.toFixed(3)} |`
    );
  }
  if (report.failures.length > 0) {
    lines.push('', '## Failures', ...report.failures.map((f) => `- ${f}`));
  }
  lines.push('');
  return lines.join('\n');
}

export async function runLatencyBenchmark(rawOpts = {}) {
  const opts = validateOptions({ ...parseArgs([]), ...rawOpts });
  const endpointInfo = resolveClientEndpoint({
    nicSelector: opts.nic,
    allowLoopback: opts.allowLoopback,
  });

  const targetHost = opts.host || endpointInfo.nic.ipv4;
  let daemon = null;
  let httpsPort = opts.port;
  let certDir = null;

  if (!opts.host || !opts.port) {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-bench-lat-'));
    daemon = await spawnHostDaemonProcess({
      nic: opts.nic,
      allowLoopback: opts.allowLoopback,
      httpsPort: 0,
      udpPort: 0,
      pin: opts.pin,
      source: opts.source,
      encoderMode: opts.encoder,
      audioSource: 'off',
      preset: opts.preset,
      codec: opts.codec === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc',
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

  const decoder = new PyAvDecodeClient(opts.codec);
  decoder.start();

  const records = [];
  let decodeErrors = 0;
  let warmupDone = false;
  let seenKeyframe = false;
  let measureStartMs = 0;
  let measureEndMs = 0;
  let decodeChain = Promise.resolve();

  try {
    await client.connect();
    await client.calibrateClock(9);

    const warmupStartMs = performance.now();
    measureEndMs = warmupStartMs + opts.warmupMs + opts.durationMs;

    const collectionDone = new Promise((resolve) => {
      const checkDoneTimer = setInterval(() => {
        if (performance.now() >= measureEndMs) {
          clearInterval(checkDoneTimer);
          resolve();
        }
      }, 50);

      client.on('crPacket', ({ packet, tRecvUs }) => {
        if (packet.kind !== 'video') return;
        const nowMs = performance.now();
        if (nowMs > measureEndMs) return;

        if (!seenKeyframe) {
          if (!packet.isKeyframe) return;
          seenKeyframe = true;
        }

        const inWindow = nowMs >= warmupStartMs + opts.warmupMs;
        if (inWindow && !warmupDone) {
          warmupDone = true;
          measureStartMs = nowMs;
        }

        const payloadCopy = Buffer.from(packet.payload);
        decodeChain = decodeChain.then(async () => {
          try {
            const dec = await decoder.decode(packet.seq, payloadCopy);
            if (!dec.ok) {
              decodeErrors += 1;
              return;
            }
            if (!inWindow) return;

            const clockEst = client.clockEstimator.getEstimate();
            const rawS3Us = (tRecvUs - packet.tSendUs) + clockEst.offsetUs;
            const s3Us = Number(rawS3Us < 0n ? 0n : rawS3Us);
            const ipcUs = Number(packet.tSendUs >= packet.tEncUs ? packet.tSendUs - packet.tEncUs : 0n);
            const s4Us = Number(dec.tDecEndUs >= tRecvUs ? dec.tDecEndUs - tRecvUs : 0n);
            const capToEncUs = Number(packet.tEncUs >= packet.tCapUs ? packet.tEncUs - packet.tCapUs : 0n);

            records.push({
              seq: packet.seq,
              width: dec.width,
              height: dec.height,
              isKeyframe: packet.isKeyframe,
              capToEncUs,
              ipcUs,
              s3Us,
              s4Us,
              workerDecodeUs: dec.decodeUs,
              wireBytes: packet.wireBytes,
            });
          } catch {
            decodeErrors += 1;
          }
        });
      });
    });

    const clockInterval = setInterval(() => {
      client.clockPingOnce().catch(() => {});
    }, 500);

    await collectionDone;
    clearInterval(clockInterval);
    await decodeChain;

    // Input RTT probe (30 paced zero-delta relative mouse pings)
    const inputRttsMs = [];
    for (let i = 1; i <= opts.inputPings; i += 1) {
      const t0 = hostNowUs();
      await client.sendMousePing(i);
      const t1 = hostNowUs();
      inputRttsMs.push(Number(t1 - t0) / 1000);
      await new Promise((r) => setTimeout(r, 20));
    }

    const telemetry = await client.fetchTelemetry();
    const timingBySeq = new Map();
    for (const ft of telemetry.frameTimings || []) {
      timingBySeq.set(Number(ft.seq), ft);
    }

    const s1List = [];
    const s2List = [];
    const ipcList = [];
    const s3List = [];
    const s4List = [];
    const e2eList = [];

    for (const r of records) {
      const hostFt = timingBySeq.get(r.seq);
      const s1Us = hostFt ? hostFt.s1Us : Math.round(r.capToEncUs * 0.2);
      const s2Us = hostFt ? hostFt.s2Us : r.capToEncUs - s1Us;
      const s1Ms = s1Us / 1000;
      const s2Ms = s2Us / 1000;
      const ipcMs = r.ipcUs / 1000;
      const s3Ms = r.s3Us / 1000;
      const s4Ms = r.s4Us / 1000;
      const e2eMs = s1Ms + s2Ms + ipcMs + s3Ms + s4Ms;

      s1List.push(s1Ms);
      s2List.push(s2Ms);
      ipcList.push(ipcMs);
      s3List.push(s3Ms);
      s4List.push(s4Ms);
      e2eList.push(e2eMs);
    }

    const stages = {
      s1Ms: summarizeMs(s1List),
      s2Ms: summarizeMs(s2List),
      sIpcMs: summarizeMs(ipcList),
      s3Ms: summarizeMs(s3List),
      s4Ms: summarizeMs(s4List),
      e2eMs: summarizeMs(e2eList),
      inputRttMs: summarizeMs(inputRttsMs),
    };

    const failures = [];
    if (records.length < 30) {
      failures.push(`Insufficient decoded frames: ${records.length} < 30`);
    }
    if (decodeErrors > 0) {
      failures.push(`Decode errors occurred: ${decodeErrors}`);
    }
    if (stages.e2eMs.p50 > opts.thresholdMs) {
      failures.push(`E2E p50 ${stages.e2eMs.p50} ms exceeds ${opts.thresholdMs} ms`);
    }
    if (stages.e2eMs.p95 > opts.thresholdMs) {
      failures.push(`E2E p95 ${stages.e2eMs.p95} ms exceeds ${opts.thresholdMs} ms`);
    }

    const clockEst = client.clockEstimator.getEstimate();
    const report = {
      benchmark: 'latency',
      timestamp: new Date().toISOString(),
      passed: failures.length === 0,
      failures,
      config: {
        source: opts.source,
        preset: opts.preset,
        transport: opts.transport,
        encoder: opts.encoder,
        decoder: opts.decoder,
        codec: opts.codec,
        warmupMs: opts.warmupMs,
        durationMs: opts.durationMs,
        thresholdMs: opts.thresholdMs,
        inputPings: opts.inputPings,
      },
      endpoint: {
        hostIp: targetHost,
        httpsPort,
        udpPort: client.hostUdpPort,
        ifIndex: endpointInfo.nic.ifIndex,
        nicName: endpointInfo.nic.name,
      },
      clockSync: {
        sampleCount: clockEst.sampleCount,
        usedCount: clockEst.usedCount,
        offsetUs: clockEst.offsetUs.toString(),
        offsetMs: clockEst.offsetMs,
        rttMs: clockEst.rttMs,
      },
      counts: {
        decodedFrames: records.length,
        decodeErrors,
        udpIncompleteDrops: client.reassembler.stats.incompleteFramesDropped,
        windowDurationMs: Math.round(performance.now() - (measureStartMs || warmupStartMs)),
      },
      stages,
    };

    ensureReportsDir(opts.outDir);
    const tsTag = report.timestamp.replace(/[:.]/g, '-');
    const jsonLatest = path.join(opts.outDir, 'bench_latency_latest.json');
    const mdLatest = path.join(opts.outDir, 'bench_latency_latest.md');
    const jsonTs = path.join(opts.outDir, `bench_latency_${tsTag}.json`);
    const mdText = formatMarkdownReport(report);

    fs.writeFileSync(jsonLatest, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(jsonTs, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(mdLatest, mdText, 'utf8');

    return { report, jsonLatest, mdLatest };
  } finally {
    await decoder.close().catch(() => {});
    await client.close().catch(() => {});
    if (daemon) {
      await daemon.stop().catch(() => {});
    }
    if (certDir) {
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error('[bench:latency] Invalid arguments:', err.message);
    process.exit(1);
  }
  runLatencyBenchmark(opts)
    .then(({ report, jsonLatest, mdLatest }) => {
      console.log(
        `[bench:latency] ${report.passed ? 'PASS' : 'FAIL'} | decoded=${report.counts.decodedFrames} | ` +
          `S1_p50=${report.stages.s1Ms.p50}ms S2_p50=${report.stages.s2Ms.p50}ms S3_p50=${report.stages.s3Ms.p50}ms S4_p50=${report.stages.s4Ms.p50}ms | ` +
          `E2E_p50=${report.stages.e2eMs.p50}ms E2E_p95=${report.stages.e2eMs.p95}ms | inputRTT_p50=${report.stages.inputRttMs.p50}ms`
      );
      console.log(`[bench:latency] Reports: ${jsonLatest} , ${mdLatest}`);
      if (!report.passed) {
        console.error('[bench:latency] Failures:', report.failures);
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('[bench:latency] Fatal error:', err);
      process.exit(1);
    });
}
