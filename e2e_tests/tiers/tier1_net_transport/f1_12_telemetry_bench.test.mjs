import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MSG_AUDIO, MSG_VIDEO } from '../../lib/protocol_client.mjs';
import { ERROR_CODES, HarnessError } from '../../lib/report_writer.mjs';

function resolveTransportEntrypoint(workspaceRoot) {
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts || {};
      for (const key of ['start:host', 'host:daemon', 'transport:daemon', 'transport:start']) {
        if (typeof scripts[key] === 'string') {
          const match = scripts[key].match(/([a-zA-Z0-9_./\\-]+\.(?:js|mjs))/);
          if (match) {
            const candidate = path.resolve(workspaceRoot, match[1]);
            if (fs.existsSync(candidate)) return { type: 'node', filePath: candidate };
          }
        }
      }
    } catch {
      // ignore package.json parse issues
    }
  }

  const candidates = [
    'transport/host_daemon.js',
    'transport/host_daemon.mjs',
    'transport/daemon.mjs',
    'transport/daemon.js',
    'transport/server.mjs',
    'transport/server.js',
    'transport/index.mjs',
    'transport/index.js',
  ];
  for (const rel of candidates) {
    const abs = path.join(workspaceRoot, rel);
    if (fs.existsSync(abs)) return { type: 'node', filePath: abs };
  }

  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `M3 transport/ Host Daemon entrypoint not built under ${path.join(workspaceRoot, 'transport')}`,
    { checkedCandidates: candidates }
  );
}

function resolveBenchmarkEntrypoint(workspaceRoot, kind) {
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts || {};
      const scriptKeys =
        kind === 'saturation'
          ? ['benchmark:saturation', 'bench:saturation', 'benchmark:bandwidth', 'bench:bandwidth']
          : kind === 'presets'
            ? ['benchmark:presets', 'bench:presets']
            : ['benchmark:latency', 'bench:latency', 'benchmark:all'];
      for (const key of scriptKeys) {
        if (typeof scripts[key] === 'string') {
          const match = scripts[key].match(/([a-zA-Z0-9_./\\-]+\.(?:js|mjs|py))/);
          if (match) {
            const candidate = path.resolve(workspaceRoot, match[1]);
            if (fs.existsSync(candidate)) return candidate;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const byKind = {
    latency: [
      'benchmarks/bench_latency.js',
      'benchmarks/latency.mjs',
      'benchmarks/latency.js',
      'benchmarks/run_all.mjs',
      'benchmarks/run_all.js',
    ],
    saturation: [
      'benchmarks/bench_bandwidth.js',
      'benchmarks/saturation.mjs',
      'benchmarks/saturation.js',
      'benchmarks/bandwidth.mjs',
      'benchmarks/bandwidth.js',
      'benchmarks/run_all.mjs',
      'benchmarks/run_all.js',
    ],
    presets: [
      'benchmarks/bench_presets.js',
      'benchmarks/presets.mjs',
      'benchmarks/presets.js',
      'benchmarks/preset_switch.mjs',
      'benchmarks/preset_switch.js',
      'benchmarks/run_all.mjs',
      'benchmarks/run_all.js',
    ],
  };
  const candidates = byKind[kind] || byKind.latency;
  for (const rel of candidates) {
    const abs = path.join(workspaceRoot, rel);
    if (fs.existsSync(abs)) return abs;
  }

  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `M3 benchmarks/ (${kind}) entrypoint not built under ${path.join(workspaceRoot, 'benchmarks')}`,
    { kind, checkedCandidates: candidates }
  );
}

function parseDaemonPortFromOutput(out) {
  const jsonMatch = out.match(/\{"ready":true,[^\r\n]+\}/);
  if (jsonMatch) {
    try {
      const ready = JSON.parse(jsonMatch[0]);
      const p = Number(ready.httpsPort ?? ready.endpoints?.[0]?.httpsPort);
      if (Number.isInteger(p) && p > 0) return p;
    } catch {
      // fall through to text regexes
    }
  }
  const textMatch = out.match(/Host Daemon ready on HTTPS:(\d+)\s+UDP:(\d+)/i);
  if (textMatch) {
    const p = Number(textMatch[1]);
    if (Number.isInteger(p) && p > 0) return p;
  }
  const urlMatch = out.match(/(?:wss|https):\/\/127\.0\.0\.1:(\d+)/i);
  if (urlMatch) {
    const p = Number(urlMatch[1]);
    if (Number.isInteger(p) && p > 0) return p;
  }
  return null;
}

async function startTransportDaemon(
  ctx,
  { pin = '123456', source = 'testpattern', audioSource = 'synthetic', extraArgs = [] } = {}
) {
  const entry = resolveTransportEntrypoint(ctx.workspaceRoot);
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-cert-'));
  // LIFO order (runner.mjs): register certDir cleanup BEFORE handle.stop() so handle stops first
  ctx.onCleanup(() => fs.rmSync(certDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const handle = await ctx.proc.spawnManaged(
    process.execPath,
    [
      entry.filePath,
      '--allow-loopback',
      '--nic',
      '127.0.0.1',
      '--https-port',
      '0',
      '--udp-port',
      '0',
      '--pin',
      pin,
      '--source',
      source,
      '--audio-source',
      audioSource,
      '--cert-dir',
      certDir,
      '--no-mdns',
      '--json-ready',
      ...extraArgs,
    ],
    {
      cwd: ctx.workspaceRoot,
      checkExistsPath: entry.filePath,
      readyPattern: /\{"ready":true,[^\r\n]+\}|Host Daemon ready on HTTPS:\d+\s+UDP:\d+|(?:wss|https):\/\/127\.0\.0\.1:\d+/i,
      readyTimeoutMs: 15000,
    }
  );
  ctx.onCleanup(() => handle.stop());

  const out = `${handle.getStdout()}\n${handle.getStderr()}`;
  const httpsPort = parseDaemonPortFromOutput(out);
  if (!httpsPort) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      'Host Daemon did not log ready JSON or bound HTTPS/WSS port on 127.0.0.1',
      { stdout: handle.getStdout(), stderr: handle.getStderr() }
    );
  }
  return {
    handle,
    httpsPort,
    wssUrl: `wss://127.0.0.1:${httpsPort}/ws`,
    httpsUrl: `https://127.0.0.1:${httpsPort}`,
    pin,
    certDir,
  };
}

function decodeCr40AudioStrict(buf) {
  if (buf.length < 40) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio packet: truncated (${buf.length} < 40 bytes)`
    );
  }
  const seq = buf.readUInt32LE(4);
  const sampleRate = buf.readUInt16LE(8);
  const channels = buf.readUInt16LE(10);
  const frameMs = buf[12];
  const rsv0 = buf[13];
  const rsv1 = buf.readUInt16LE(14);
  const tCapUs = buf.readBigUInt64LE(16);
  const tEncUs = buf.readBigUInt64LE(24);
  const tSendUs = buf.readBigUInt64LE(32);
  const payload = buf.subarray(40);

  if (rsv0 !== 0 || rsv1 !== 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio reserved bytes: rsv0=${rsv0}, rsv1=${rsv1}`
    );
  }
  if (sampleRate < 8000 || sampleRate > 192000) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio sampleRate: ${sampleRate} (expected 8000..192000)`
    );
  }
  if (channels < 1 || channels > 8) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio channels: ${channels} (expected 1..8)`
    );
  }
  if (!(tCapUs > 0n && tEncUs >= tCapUs && tSendUs >= tEncUs)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid 40B CR 0x02 audio timestamps: tCapUs=${tCapUs}, tEncUs=${tEncUs}, tSendUs=${tSendUs}`
    );
  }
  if (payload.length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      'Invalid 40B CR 0x02 audio packet: empty payload'
    );
  }
  return {
    format: 'cr40',
    msgType: MSG_AUDIO,
    flags: buf[3],
    seq,
    sampleRate,
    channels,
    frameMs,
    tCapUs,
    tEncUs,
    tSendUs,
    payload,
  };
}

function tryDecodeAudioCompat(ctx, rawBuf, { expectCr40 = false } = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length >= 3 && buf[0] === 0x43 && buf[1] === 0x52) {
    if (buf[2] !== MSG_AUDIO) return null;

    // When video uses unified 40B CR framing, forbid cr16 fallback completely.
    if (expectCr40) {
      return decodeCr40AudioStrict(buf);
    }

    // Unified 40-byte CR 0x02 audio header (transport/protocol.js:139-176)
    if (buf.length >= 40) {
      const sampleRate = buf.readUInt16LE(8);
      const channels = buf.readUInt16LE(10);
      const rsv0 = buf[13];
      const rsv1 = buf.readUInt16LE(14);
      const isCr40Signature =
        rsv0 === 0 &&
        rsv1 === 0 &&
        sampleRate >= 8000 &&
        sampleRate <= 192000 &&
        channels >= 1 &&
        channels <= 8;

      if (isCr40Signature) {
        return decodeCr40AudioStrict(buf);
      }
    }

    // Legacy 16-byte prefixed CR 0x02 audio header (protocol_client.mjs)
    let decoded;
    try {
      decoded = ctx.proto.decodeAudioPacket(buf, { prefixed: true });
    } catch (err) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Invalid CR 0x02 audio packet: ${err.message}`
      );
    }
    if (!((decoded.codec === 1 || decoded.codec === 2) && decoded.tCapUs > 0n && decoded.payload.length > 0)) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Invalid 16B CR 0x02 audio packet: codec=${decoded.codec}, tCapUs=${decoded.tCapUs}, payloadBytes=${decoded.payload.length}`
      );
    }
    return { format: 'cr16', ...decoded };
  }

  if (expectCr40) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Expected 40B CR 0x02 audio packet (video uses 40B CR framing), got non-CR binary frame (len=${buf.length})`
    );
  }

  // Legacy 13-byte unprefixed audio header
  try {
    const decoded = ctx.proto.decodeAudioPacket(buf, { prefixed: false });
    if ((decoded.codec === 1 || decoded.codec === 2) && decoded.tCapUs > 0n && decoded.payload.length > 0) {
      return { format: 'raw13', ...decoded };
    }
  } catch {
    return null;
  }
  return null;
}

async function recvAudioFrameCompat(ctx, conn, { timeoutMs = 8000, expectCr40 = false } = {}) {
  for (let i = 0; i < conn.packetQueue.length; i += 1) {
    const decoded = tryDecodeAudioCompat(ctx, conn.packetQueue[i], { expectCr40 });
    if (decoded) {
      conn.packetQueue.splice(i, 1);
      return decoded;
    }
  }

  if (conn.closed) {
    throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'WebSocket already closed before receiving audio packet');
  }

  return await new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (conn.ws) {
        conn.ws.off?.('message', onMessage) ?? conn.ws.removeListener?.('message', onMessage);
        conn.ws.off?.('close', onClose) ?? conn.ws.removeListener?.('close', onClose);
        conn.ws.off?.('error', onError) ?? conn.ws.removeListener?.('error', onError);
      }
    };

    const onMessage = (data, isBinary) => {
      if (!isBinary) return;
      let decoded;
      try {
        decoded = tryDecodeAudioCompat(ctx, data, { expectCr40 });
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      if (decoded) {
        cleanup();
        resolve(decoded);
      }
    };
    const onClose = (code) => {
      cleanup();
      reject(
        new HarnessError(
          ERROR_CODES.TARGET_UNAVAILABLE,
          `WebSocket closed (code=${code}) while waiting for audio packet`
        )
      );
    };
    const onError = (err) => {
      cleanup();
      reject(new HarnessError(ERROR_CODES.ASSERTION_FAILED, `WebSocket error waiting for audio: ${err.message}`));
    };

    timer = setTimeout(() => {
      cleanup();
      reject(new HarnessError(ERROR_CODES.TIMEOUT, `Timed out after ${timeoutMs}ms waiting for audio packet`));
    }, timeoutMs);

    conn.ws.on('message', onMessage);
    conn.ws.once('close', onClose);
    conn.ws.once('error', onError);
  });
}

function readBenchJsonReport(outDir, filename, stdoutText) {
  const reportPath = path.join(outDir, filename);
  if (fs.existsSync(reportPath)) {
    return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  }
  const trimmed = String(stdoutText || '').trim();
  if (trimmed) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const lastLine = trimmed.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
      if (lastLine) return JSON.parse(lastLine);
    }
  }
  throw new HarnessError(
    ERROR_CODES.ASSERTION_FAILED,
    `Benchmark did not write ${filename} in ${outDir} or emit JSON on stdout`,
    { reportPath, stdout: stdoutText }
  );
}

export const tests = [
  {
    id: 'T1-F1.12-01',
    tier: 1,
    features: ['F1.12'],
    title: 'Host Daemon WSS auth and CR binary video/audio packet framing conformance',
    description:
      'Starts the M3 transport/ Host Daemon, authenticates with auth { pin }, and validates CR 0x01 video headers (Annex-B NAL, monotonic seq, QPC timestamps) and CR 0x02 audio packets.',
    timeoutMs: 25000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      const authOk = await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });
      ctx.assert.ok(authOk.sessionToken, 'auth_ok must include sessionToken');
      ctx.assert.ok(Array.isArray(authOk.presets) && authOk.presets.length >= 4);

      const v1 = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: 8000 });
      const v2 = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: 8000 });

      ctx.assert.ok(v2.seq > v1.seq, `Video seq must advance: ${v1.seq} -> ${v2.seq}`);
      ctx.assert.ok(v1.width >= 128 && v1.height >= 128);
      ctx.assert.ok(v1.fps >= 10);
      ctx.assert.ok(v1.tCapUs > 0n && v1.tEncUs >= v1.tCapUs);
      if (v1.tSendUs !== null) {
        ctx.assert.ok(v1.tSendUs >= v1.tEncUs);
      }
      const hasAnnexB =
        (v1.payload[0] === 0 && v1.payload[1] === 0 && v1.payload[2] === 1) ||
        (v1.payload[0] === 0 && v1.payload[1] === 0 && v1.payload[2] === 0 && v1.payload[3] === 1);
      ctx.assert.equal(hasAnnexB, true, 'Video payload must begin with Annex-B NAL start code');

      const a1 = await recvAudioFrameCompat(ctx, conn, {
        timeoutMs: 8000,
        expectCr40: v1.headerBytes === 40,
      });
      if (a1.format === 'cr40') {
        ctx.assert.ok(a1.sampleRate > 0, `40B CR 0x02 audio sampleRate must be > 0, got ${a1.sampleRate}`);
        ctx.assert.ok(a1.channels > 0, `40B CR 0x02 audio channels must be > 0, got ${a1.channels}`);
        ctx.assert.ok(a1.tCapUs > 0n && a1.tEncUs >= a1.tCapUs && a1.tSendUs >= a1.tEncUs);
      } else {
        ctx.assert.ok(a1.codec === 1 || a1.codec === 2);
        ctx.assert.ok(a1.tCapUs > 0n);
      }
      ctx.assert.ok(a1.payload.length > 0);
    },
  },

  {
    id: 'T1-F1.12-02',
    tier: 1,
    features: ['F1.12'],
    title: 'NTP 4-timestamp clock_ping / clock_pong synchronization over WSS',
    description:
      'Executes 5-sample clockSync against the M3 transport/ Host Daemon and validates monotonic hostRecvUs <= hostSendUs and sub-20ms loopback RTT.',
    timeoutMs: 20000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });

      const sync = await ctx.proto.clockSync(conn, { samples: 5, timeoutMs: 5000 });
      ctx.assert.equal(sync.samples.length, 5);
      for (const s of sync.samples) {
        ctx.assert.ok(s.t3 >= s.t2, `hostSendUs (${s.t3}) must be >= hostRecvUs (${s.t2})`);
        ctx.assert.ok(s.rttUs >= 0n, `RTT must be non-negative, got ${s.rttUs}`);
      }
      const minRttMs = Number(sync.minRttUs) / 1000;
      ctx.assert.assertLatencyUnder(minRttMs, 20, 'loopback clockSync minRTT');
      return { metrics: { minRttMs, offsetUs: sync.offsetUs.toString() } };
    },
  },

  {
    id: 'T1-F1.12-03',
    tier: 1,
    features: ['F1.12'],
    title: 'Stage-by-stage S1..S4 telemetry and <= 30 ms loopback E2E latency SLA',
    description:
      'Measures clock-offset-adjusted S1..S3 delivery latency on freshly received loopback frames, submits telemetry_report to Host Daemon, and executes benchmarks/latency --json verifying S1..S4 breakdown and E2E <= 30 ms SLA.',
    timeoutMs: 35000,
    async run(ctx) {
      const benchPath = resolveBenchmarkEntrypoint(ctx.workspaceRoot, 'latency');
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });

      const sync = await ctx.proto.clockSync(conn, { samples: 5 });
      conn.packetQueue.length = 0;

      const pkt = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: 8000 });
      const tRecvUs = ctx.proto.nowUs();
      const tDecUs = tRecvUs + 500n;
      const tRenUs = tDecUs + 500n;

      ctx.assert.ok(pkt.tCapUs > 0n, `Packet tCapUs must be > 0, got ${pkt.tCapUs}`);
      ctx.assert.ok(
        pkt.tEncUs >= pkt.tCapUs,
        `S1 encode timestamp (${pkt.tEncUs}) must be >= capture (${pkt.tCapUs})`
      );
      if (pkt.tSendUs !== null) {
        ctx.assert.ok(
          pkt.tSendUs >= pkt.tEncUs,
          `S2 send timestamp (${pkt.tSendUs}) must be >= encode (${pkt.tEncUs})`
        );
      }

      const hostRecvApproxUs = tRecvUs + sync.offsetUs;
      const e2eMs = Number(hostRecvApproxUs - pkt.tCapUs) / 1000;
      ctx.assert.ok(
        Number.isFinite(e2eMs) && e2eMs >= -2,
        `Expected clock-adjusted latency >= -2 ms, got ${e2eMs}`
      );
      ctx.assert.assertLatencyUnder(Math.max(0, e2eMs), 30, 'loopback S1..S3 delivery latency');

      ctx.proto.sendJson(conn, {
        type: 'telemetry_report',
        frameSeq: pkt.seq,
        tRecvUs,
        tDecUs,
        tRenUs,
        e2eMs,
      });

      const benchOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-bench-'));
      ctx.onCleanup(() => fs.rmSync(benchOutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

      const benchRes = await ctx.proc.runCli(
        process.execPath,
        [benchPath, '--out-dir', benchOutDir, '--duration-ms', '2500', '--warmup-ms', '500'],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: benchPath,
          timeoutMs: 25000,
          parseJson: false,
        }
      );
      ctx.assert.equal(benchRes.exitCode, 0, `Latency benchmark failed: ${benchRes.stderr}`);
      const parsedLat = readBenchJsonReport(benchOutDir, 'bench_latency_latest.json', benchRes.stdout);
      const lat = parsedLat?.latency ?? parsedLat;
      ctx.assert.ok(lat && typeof lat === 'object', 'Latency benchmark must output JSON object');
      ctx.assert.notEqual(lat.passed, false, `Latency benchmark reported passed=false: ${JSON.stringify(lat.failures)}`);
      if (lat.counts && typeof lat.counts === 'object') {
        if (lat.counts.decodedFrames !== undefined) {
          ctx.assert.ok(
            typeof lat.counts.decodedFrames === 'number' && lat.counts.decodedFrames >= 30,
            `Expected decodedFrames >= 30, got ${lat.counts.decodedFrames}`
          );
        }
        if (lat.counts.decodeErrors !== undefined) {
          ctx.assert.equal(
            lat.counts.decodeErrors,
            0,
            `Expected decodeErrors === 0, got ${lat.counts.decodeErrors}`
          );
        }
      }
      const stages = lat.stages ?? lat;
      let stageSumMs = 0;
      let partialMeanSumMs = 0;
      let meanFallbackSumMs = 0;
      let meanStageCount = 0;
      const stageP95Values = [];
      for (const key of ['S1', 'S2', 'S3', 'S4']) {
        const lower = key.toLowerCase();
        const stageObj = stages[key] ?? stages[lower] ?? stages[`${lower}Ms`];
        const valMs =
          typeof stageObj === 'number'
            ? stageObj
            : stageObj?.p50 ?? stageObj?.mean ?? stageObj?.avgMs ?? stageObj?.p50Ms ?? stageObj?.ms ?? stageObj?.meanMs;
        ctx.assert.ok(
          typeof valMs === 'number' && Number.isFinite(valMs) && valMs >= 0,
          `Latency benchmark missing non-negative finite ${key} stage latency: ${JSON.stringify(stageObj)}`
        );
        stageSumMs += valMs;
        const meanMs = stageObj?.mean ?? stageObj?.meanMs ?? stageObj?.avgMs;
        if (meanMs !== undefined && meanMs !== null) {
          ctx.assert.ok(
            typeof meanMs === 'number' && Number.isFinite(meanMs) && meanMs >= 0,
            `Expected non-negative finite ${key} mean latency, got ${meanMs}`
          );
          partialMeanSumMs += meanMs;
          meanFallbackSumMs += meanMs;
          meanStageCount += 1;
        } else {
          meanFallbackSumMs += valMs;
        }
        if (stageObj?.p95 !== undefined && stageObj?.p95 !== null) {
          ctx.assert.ok(
            typeof stageObj.p95 === 'number' && Number.isFinite(stageObj.p95) && stageObj.p95 >= 0,
            `Expected non-negative finite ${key} p95 latency, got ${stageObj.p95}`
          );
          stageP95Values.push({ key, p95: stageObj.p95 });
        }
      }
      ctx.assert.assertLatencyUnder(stageSumMs, 30, 'benchmarks/latency S1..S4 stage sum SLA');
      if (meanStageCount > 0) {
        ctx.assert.assertLatencyUnder(partialMeanSumMs, 30, 'benchmarks/latency S1..S4 partial mean sum SLA');
        ctx.assert.assertLatencyUnder(meanFallbackSumMs, 30, 'benchmarks/latency S1..S4 mean sum SLA');
      }
      const benchE2eMs =
        stages?.e2eMs?.p50 ??
        stages?.e2eMs?.mean ??
        lat.e2eMs?.p50 ??
        lat.e2eMs?.mean ??
        (typeof lat.e2eMs === 'number' ? lat.e2eMs : undefined) ??
        lat.p50E2eMs ??
        lat.avgE2eMs ??
        lat.totalMs;
      ctx.assert.ok(
        typeof benchE2eMs === 'number' && Number.isFinite(benchE2eMs) && benchE2eMs >= 0,
        `Latency benchmark missing non-negative finite e2eMs: ${JSON.stringify(lat)}`
      );
      ctx.assert.assertLatencyUnder(benchE2eMs, 30, 'benchmarks/latency E2E SLA');
      const benchE2eP95 = stages?.e2eMs?.p95 ?? lat.e2eMs?.p95 ?? lat.p95E2eMs;
      if (benchE2eP95 !== undefined && benchE2eP95 !== null) {
        ctx.assert.ok(
          typeof benchE2eP95 === 'number' && Number.isFinite(benchE2eP95) && benchE2eP95 >= 0,
          `Expected non-negative finite benchmarks/latency E2E p95, got ${benchE2eP95}`
        );
        ctx.assert.assertLatencyUnder(benchE2eP95, 30, 'benchmarks/latency E2E p95 SLA');
      }
      if (
        lat.e2eMs?.p95 !== undefined &&
        lat.e2eMs?.p95 !== null &&
        lat.e2eMs.p95 !== benchE2eP95
      ) {
        ctx.assert.ok(
          typeof lat.e2eMs.p95 === 'number' && Number.isFinite(lat.e2eMs.p95) && lat.e2eMs.p95 >= 0,
          `Expected non-negative finite top-level e2eMs.p95, got ${lat.e2eMs.p95}`
        );
        ctx.assert.assertLatencyUnder(lat.e2eMs.p95, 30, 'benchmarks/latency top-level E2E p95 SLA');
      }
      for (const { key, p95 } of stageP95Values) {
        ctx.assert.assertLatencyUnder(p95, 30, `benchmarks/latency ${key} p95 SLA`);
        if (typeof benchE2eP95 === 'number' && Number.isFinite(benchE2eP95)) {
          ctx.assert.ok(
            p95 <= benchE2eP95 + 0.05,
            `benchmarks/latency ${key} p95 (${p95} ms) exceeded E2E p95 (${benchE2eP95} ms)`
          );
        }
      }

      return { metrics: { frameSeq: pkt.seq, e2eMs, benchE2eMs, stageSumMs } };
    },
  },

  {
    id: 'T1-F1.12-04',
    tier: 1,
    features: ['F1.12'],
    title: 'Dual-channel UDP + WSS endpoint advertisement and local egress without Meta TUN leak',
    description:
      'Verifies auth_ok exposes non-TUN endpoints with valid udpPort/httpsPort and performs a local UDP probe to the daemon UDP port.',
    timeoutMs: 20000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      const authOk = await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });
      ctx.assert.ok(Array.isArray(authOk.endpoints) && authOk.endpoints.length >= 1);
      for (const ep of authOk.endpoints) {
        ctx.assert.equal(ctx.env.isIpv4InCidr(ep.ip, '198.18.0.0', 15), false);
        ctx.assert.equal(ctx.env.isIpv4InCidr(ep.ip, '169.254.0.0', 16), false);
        ctx.assert.ok(Number.isInteger(ep.udpPort) && ep.udpPort > 0);
      }

      const targetEp = authOk.endpoints[0];
      const probe = await ctx.proto.udpProbe({
        targetIp: targetEp.ip,
        targetPort: targetEp.udpPort,
        localAddress: targetEp.ip === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
        waitForReply: false,
      });
      ctx.assert.ok(probe.bytesSent > 0);
    },
  },

  {
    id: 'T1-F1.12-05',
    tier: 1,
    features: ['F1.12'],
    title: 'CBR link saturation benchmark achieves >= 80% of target capacity without crash',
    description:
      'Runs the M3 benchmarks/ CBR saturation script locally on testpattern frames and asserts measured effective ratio >= 0.80 (or documented hardware encoder ceiling).',
    timeoutMs: 60000,
    async run(ctx) {
      const benchPath = resolveBenchmarkEntrypoint(ctx.workspaceRoot, 'saturation');
      const benchOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-bench-'));
      ctx.onCleanup(() => fs.rmSync(benchOutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

      const res = await ctx.proc.runCli(
        process.execPath,
        [benchPath, '--bitrate-kbps', '100000', '--duration-ms', '3000', '--out-dir', benchOutDir],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: benchPath,
          timeoutMs: 50000,
          parseJson: false,
        }
      );

      ctx.assert.equal(res.exitCode, 0, `Saturation benchmark failed: ${res.stderr}`);
      const parsedSat = readBenchJsonReport(benchOutDir, 'bench_bandwidth_latest.json', res.stdout);
      const sat = parsedSat.saturation ?? parsedSat;
      ctx.assert.notEqual(sat.passed, false, `Saturation benchmark reported passed=false: ${JSON.stringify(sat.failures)}`);

      const achievedMbps = sat.media?.wireGoodputMbps ?? sat.achievedMbps;
      const targetMbps = sat.comparison?.configuredTargetMbps ?? sat.targetMbps;
      const frames = sat.media?.framesReceived ?? sat.framesEncoded ?? sat.bytesSent;

      ctx.assert.ok(
        typeof achievedMbps === 'number' && Number.isFinite(achievedMbps) && achievedMbps > 0,
        `Expected positive finite achievedMbps, got ${achievedMbps}`
      );
      ctx.assert.ok(
        typeof targetMbps === 'number' && Number.isFinite(targetMbps) && targetMbps >= 100,
        `Expected configured targetMbps >= 100 Mbps, got ${targetMbps}`
      );
      if (sat.media && typeof sat.media === 'object') {
        ctx.assert.ok(
          typeof frames === 'number' && Number.isFinite(frames) && frames >= 30,
          `Expected media.framesReceived >= 30, got ${frames}`
        );
      } else {
        ctx.assert.ok(
          typeof frames === 'number' && Number.isFinite(frames) && frames > 0,
          `Expected framesEncoded/bytesSent > 0, got ${frames}`
        );
      }

      const ratio = achievedMbps / targetMbps;
      const ceilingReached =
        sat.encoderCeilingReached === true || sat.comparison?.bottleneckClassification === 'ENCODER_CEILING';
      if (ceilingReached) {
        const ceilingMeta =
          sat.ceilingReason ??
          sat.encoderCeilingReason ??
          sat.comparison?.bottleneckClassification ??
          sat.encoder;
        ctx.assert.ok(
          typeof ceilingMeta === 'string' && ceilingMeta.trim().length > 0,
          'encoderCeilingReached=true requires non-empty ceilingReason, bottleneckClassification, or encoder string'
        );
        ctx.assert.ok(
          achievedMbps >= 10,
          `encoderCeilingReached=true still requires realistic achievedMbps >= 10, got ${achievedMbps}`
        );
        ctx.assert.ok(frames > 0, 'encoderCeilingReached=true requires frames > 0');
      } else {
        ctx.assert.assertRatioAtLeast(ratio, 0.8, 'CBR saturation ratio');
      }
      return { metrics: { achievedMbps, targetMbps, ratio } };
    },
  },

  {
    id: 'T1-F1.12-06',
    tier: 1,
    features: ['F1.12'],
    title: 'Preset verification benchmark confirms smooth/balanced/ultra/max bitrate & dimension shifts',
    description:
      'Runs the M3 benchmarks/ preset verification script across all 4 quality presets and verifies resolution, FPS, and measured throughput scale monotonically.',
    timeoutMs: 60000,
    async run(ctx) {
      const benchPath = resolveBenchmarkEntrypoint(ctx.workspaceRoot, 'presets');
      const benchOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-bench-'));
      ctx.onCleanup(() => fs.rmSync(benchOutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

      const res = await ctx.proc.runCli(
        process.execPath,
        [benchPath, '--out-dir', benchOutDir, '--hold-ms', '1000'],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: benchPath,
          timeoutMs: 50000,
          parseJson: false,
        }
      );

      ctx.assert.equal(res.exitCode, 0, `Preset benchmark failed: ${res.stderr}`);
      const report = readBenchJsonReport(benchOutDir, 'bench_presets_latest.json', res.stdout);
      ctx.assert.notEqual(report.passed, false, `Preset benchmark reported passed=false: ${JSON.stringify(report.failures)}`);
      if (report.disconnects !== undefined) {
        ctx.assert.equal(report.disconnects, 0, `Expected disconnects === 0, got ${report.disconnects}`);
      }
      if (report.seqMonotonic !== undefined) {
        ctx.assert.equal(report.seqMonotonic, true, `Expected seqMonotonic === true, got ${report.seqMonotonic}`);
      }

      const rawPresets = report.tiers ?? report.presets ?? report.results;
      ctx.assert.ok(Array.isArray(rawPresets) && rawPresets.length >= 4, 'Expected results for >= 4 presets');
      const byId = new Map(
        rawPresets.map((p) => [
          p.presetId || p.id,
          {
            presetId: p.presetId || p.id,
            width: p.observedWidth ?? p.width,
            height: p.observedHeight ?? p.height,
            fps: p.observedFps ?? p.fps,
            achievedMbps: p.wireMbps ?? p.achievedMbps,
            bitrateKbps: p.bitrateKbps,
            firstIsKeyframe: p.firstIsKeyframe,
            expectedWidth: p.expectedWidth,
            expectedHeight: p.expectedHeight,
            expectedFps: p.expectedFps,
            expectedIdx: p.expectedIdx,
            observedIdx: p.observedIdx,
          },
        ])
      );
      for (const reqId of ['smooth', 'balanced', 'ultra', 'max']) {
        const p = byId.get(reqId);
        ctx.assert.ok(p, `Missing preset verification for ${reqId}`);
        ctx.assert.ok(
          typeof p.width === 'number' && Number.isFinite(p.width) && p.width > 0,
          `${reqId}.width must be > 0, got ${p?.width}`
        );
        ctx.assert.ok(
          typeof p.height === 'number' && Number.isFinite(p.height) && p.height > 0,
          `${reqId}.height must be > 0, got ${p?.height}`
        );
        ctx.assert.ok(
          typeof p.fps === 'number' && Number.isFinite(p.fps) && p.fps > 0,
          `${reqId}.fps must be > 0, got ${p?.fps}`
        );
        ctx.assert.ok(
          typeof p.achievedMbps === 'number' && Number.isFinite(p.achievedMbps) && p.achievedMbps > 0,
          `${reqId}.achievedMbps must be > 0, got ${p?.achievedMbps}`
        );
        if (p.bitrateKbps !== undefined) {
          ctx.assert.ok(
            typeof p.bitrateKbps === 'number' && Number.isFinite(p.bitrateKbps) && p.bitrateKbps > 0,
            `${reqId}.bitrateKbps must be > 0 when present, got ${p.bitrateKbps}`
          );
        }
        if (p.firstIsKeyframe !== undefined) {
          ctx.assert.equal(p.firstIsKeyframe, true, `${reqId}.firstIsKeyframe must be true`);
        }
        if (p.expectedWidth !== undefined) {
          ctx.assert.equal(p.width, p.expectedWidth, `${reqId} observedWidth mismatch`);
        }
        if (p.expectedHeight !== undefined) {
          ctx.assert.equal(p.height, p.expectedHeight, `${reqId} observedHeight mismatch`);
        }
        if (p.expectedFps !== undefined) {
          ctx.assert.equal(p.fps, p.expectedFps, `${reqId} observedFps mismatch`);
        }
        if (p.expectedIdx !== undefined && p.observedIdx !== undefined) {
          ctx.assert.equal(p.observedIdx, p.expectedIdx, `${reqId} observedIdx mismatch`);
        }
      }

      const smooth = byId.get('smooth');
      const balanced = byId.get('balanced');
      const ultra = byId.get('ultra');
      const max = byId.get('max');
      ctx.assert.ok(
        smooth.width < balanced.width && balanced.width < ultra.width && ultra.width <= max.width,
        `Expected monotonic width progression smooth(${smooth.width}) < balanced(${balanced.width}) < ultra(${ultra.width}) <= max(${max.width})`
      );
      ctx.assert.ok(
        smooth.height < balanced.height && balanced.height < ultra.height && ultra.height <= max.height,
        `Expected monotonic height progression smooth(${smooth.height}) < balanced(${balanced.height}) < ultra(${ultra.height}) <= max(${max.height})`
      );
      ctx.assert.ok(
        smooth.fps <= balanced.fps && balanced.fps <= ultra.fps && ultra.fps <= max.fps,
        `Expected monotonic fps progression smooth(${smooth.fps}) <= balanced(${balanced.fps}) <= ultra(${ultra.fps}) <= max(${max.fps})`
      );
      ctx.assert.ok(
        smooth.achievedMbps < balanced.achievedMbps &&
          balanced.achievedMbps < ultra.achievedMbps &&
          ultra.achievedMbps <= max.achievedMbps,
        `Expected monotonic bitrate progression smooth(${smooth.achievedMbps}) < balanced(${balanced.achievedMbps}) < ultra(${ultra.achievedMbps}) <= max(${max.achievedMbps})`
      );
    },
  },
];
