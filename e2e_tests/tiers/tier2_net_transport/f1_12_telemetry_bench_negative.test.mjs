import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MSG_AUDIO,
  MSG_VIDEO,
  decodeAudioPacket,
  decodeMediaPacket,
  decodeVideoPacket,
  encodeAudioPacket,
  encodeVideoPacket,
} from '../../lib/protocol_client.mjs';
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
            if (fs.existsSync(candidate)) return candidate;
          }
        }
      }
    } catch {
      // ignore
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
    if (fs.existsSync(abs)) return abs;
  }

  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `M3 transport/ Host Daemon entrypoint not built under ${path.join(workspaceRoot, 'transport')}`,
    { checkedCandidates: candidates }
  );
}

function resolveBenchmarkEntrypoint(workspaceRoot) {
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts || {};
      for (const key of [
        'bench:presets',
        'bench:bandwidth',
        'bench:latency',
        'bench:all',
        'benchmark:presets',
        'benchmark:saturation',
        'benchmark:latency',
        'benchmark:all',
      ]) {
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
  const candidates = [
    'benchmarks/bench_presets.js',
    'benchmarks/bench_bandwidth.js',
    'benchmarks/bench_latency.js',
    'benchmarks/presets.mjs',
    'benchmarks/presets.js',
    'benchmarks/saturation.mjs',
    'benchmarks/saturation.js',
    'benchmarks/latency.mjs',
    'benchmarks/latency.js',
    'benchmarks/run_all.mjs',
    'benchmarks/run_all.js',
  ];
  for (const rel of candidates) {
    const abs = path.join(workspaceRoot, rel);
    if (fs.existsSync(abs)) return abs;
  }
  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `M3 benchmarks/ entrypoint not built under ${path.join(workspaceRoot, 'benchmarks')}`,
    { checkedCandidates: candidates }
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
      // fall through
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
      entry,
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
      checkExistsPath: entry,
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

async function awaitJsonErrorOrClose(ctx, conn, timeoutMs = 4000) {
  if (conn.closed) {
    return { type: 'ws_closed', code: conn.closeCode };
  }
  let onClose = null;
  const closePromise = new Promise((resolve) => {
    onClose = (code) => resolve({ type: 'ws_closed', code });
    conn.ws.once('close', onClose);
  });
  try {
    return await Promise.race([
      ctx.proto
        .recvJson(conn, { timeoutMs })
        .catch((err) =>
          err?.code === ERROR_CODES.TARGET_UNAVAILABLE || err?.code === 'TARGET_UNAVAILABLE' || conn.closed
            ? { type: 'ws_closed', code: conn.closeCode }
            : Promise.reject(err)
        ),
      closePromise,
    ]);
  } finally {
    if (onClose && conn.ws) {
      if (typeof conn.ws.off === 'function') conn.ws.off('close', onClose);
      else if (typeof conn.ws.removeListener === 'function') conn.ws.removeListener('close', onClose);
    }
  }
}

export const tests = [
  {
    id: 'T2-F1.12-01',
    tier: 2,
    features: ['F1.12'],
    title: 'Corrupt magic, unknown msgType, truncated video/audio headers & invalid audio codec',
    description:
      'Launches the M3 transport/ Host Daemon, sends malformed/truncated CR binary packets over authenticated WSS & UDP (bad magic XX\\x01, unknown msgType 0x09, truncated 31B video & 12B audio headers, invalid audio codec 99), verifies clean handling without crashing and healthy second client streaming, plus protocol_client codec checks.',
    timeoutMs: 25000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);

      const validVideo32 = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 1,
          width: 1280,
          height: 720,
          fps: 30,
          presetIdx: 0,
          tCapUs: 1000n,
          tEncUs: 2000n,
          payload: Buffer.from([0, 0, 0, 1, 0x65]),
        },
        { headerSize: 32 }
      );
      const badMagic = Buffer.from(validVideo32);
      badMagic[0] = 0x58; // 'X'
      badMagic[1] = 0x58; // 'X'

      const unknownType = Buffer.from(validVideo32);
      unknownType[2] = 0x09;

      const truncatedVideo31 = validVideo32.subarray(0, 31);

      const validAudio16 = encodeAudioPacket(
        { seq: 7, codec: 'opus', tCapUs: 5000n, payload: Buffer.from([1, 2, 3]) },
        { prefixed: true }
      );
      const unprefixed = encodeAudioPacket(
        { seq: 7, codec: 'pcm', tCapUs: 5000n, payload: Buffer.from([1, 2, 3]) },
        { prefixed: false }
      );
      const truncatedAudio12 = unprefixed.subarray(0, 12);

      const badCodec = Buffer.from(validAudio16);
      badCodec[7] = 99;

      // Secondary checks on harness codec
      ctx.assert.throws(() => decodeVideoPacket(badMagic, { headerSize: 32 }));
      ctx.assert.throws(() => decodeMediaPacket(badMagic));
      ctx.assert.throws(() => decodeVideoPacket(unknownType, { headerSize: 32 }));
      ctx.assert.throws(() => decodeMediaPacket(unknownType));
      ctx.assert.throws(() => decodeVideoPacket(truncatedVideo31));
      ctx.assert.throws(() => decodeVideoPacket(validVideo32.subarray(0, 35), { headerSize: 40 }));
      ctx.assert.throws(() => decodeAudioPacket(validAudio16.subarray(0, 15), { prefixed: true }));
      ctx.assert.throws(() => decodeAudioPacket(truncatedAudio12, { prefixed: false }));
      ctx.assert.throws(() => decodeAudioPacket(badCodec, { prefixed: true }));
      ctx.assert.equal(decodeVideoPacket(validVideo32, { headerSize: 32 }).msgType, MSG_VIDEO);
      ctx.assert.equal(decodeAudioPacket(validAudio16, { prefixed: true }).msgType, MSG_AUDIO);

      // Live M3 daemon probe: send malformed binary frames over authenticated WSS & UDP
      let activeConn = null;
      let firstAuthOk = null;
      const ensureAuthedConn = async () => {
        if (activeConn && !activeConn.closed && activeConn.ws.readyState === 1) {
          return activeConn;
        }
        const c = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
        ctx.onCleanup(() => c.close());
        ctx.proto.sendJson(c, { type: 'auth', pin });
        const ok = await ctx.proto.recvJson(c, { type: 'auth_ok', timeoutMs: 6000 });
        if (!firstAuthOk) firstAuthOk = ok;
        activeConn = c;
        return c;
      };

      const malformedFrames = [
        badMagic,
        unknownType,
        truncatedVideo31,
        truncatedAudio12,
        badCodec,
      ];
      for (const frame of malformedFrames) {
        const conn = await ensureAuthedConn();
        conn.ws.send(frame);
        // Allow daemon a brief moment to either emit an error, close socket, or ignore safely
        const outcome = await awaitJsonErrorOrClose(ctx, conn, 250).catch((err) =>
          err?.code === ERROR_CODES.TIMEOUT || err?.code === 'TIMEOUT'
            ? { type: 'ignored' }
            : Promise.reject(err)
        );
        ctx.assert.ok(
          outcome.type === 'error' ||
            Boolean(outcome.error) ||
            outcome.type === 'ws_closed' ||
            outcome.type === 'ignored',
          `Unexpected reply to malformed binary frame: ${JSON.stringify(outcome)}`
        );
      }

      const targetEp = firstAuthOk?.endpoints?.[0];
      if (targetEp && Number.isInteger(targetEp.udpPort) && targetEp.udpPort > 0) {
        const localAddress = targetEp.ip === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
        for (const udpPayload of [badMagic, truncatedVideo31]) {
          await ctx.proto.udpProbe({
            targetIp: targetEp.ip,
            targetPort: targetEp.udpPort,
            localAddress,
            payload: udpPayload,
            waitForReply: false,
          });
        }
      }

      // Healthy second client must still authenticate and receive valid video stream
      const healthyConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => healthyConn.close());
      ctx.proto.sendJson(healthyConn, { type: 'auth', pin });
      const ok2 = await ctx.proto.recvJson(healthyConn, { type: 'auth_ok', timeoutMs: 6000 });
      ctx.assert.ok(ok2.sessionToken, 'Healthy client must authenticate after malformed binary frames');
      const vPkt = await ctx.proto.recvPacket(healthyConn, { msgType: MSG_VIDEO, timeoutMs: 8000 });
      ctx.assert.ok(vPkt.seq >= 1, 'Healthy client must still receive valid video frames');
    },
  },

  {
    id: 'T2-F1.12-02',
    tier: 2,
    features: ['F1.12'],
    title: 'Host Daemon rejects oversized control/binary payloads without crashing',
    description:
      'Sends an oversized >2 MiB clipboard_set JSON payload and an oversized >2 MiB binary frame to the M3 transport/ Host Daemon over WSS, verifies both offending sockets receive an error or close, and confirms a healthy client still authenticates.',
    timeoutMs: 25000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);

      const badConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => badConn.close());
      ctx.proto.sendJson(badConn, { type: 'auth', pin });
      await ctx.proto.recvJson(badConn, { type: 'auth_ok', timeoutMs: 6000 });

      badConn.ws.send(JSON.stringify({ type: 'clipboard_set', text: 'A'.repeat(2 * 1024 * 1024) }));
      const jsonOutcome = await awaitJsonErrorOrClose(ctx, badConn, 4000);
      ctx.assert.ok(
        jsonOutcome.type === 'error' || Boolean(jsonOutcome.error) || jsonOutcome.type === 'ws_closed',
        `Oversized 2 MiB clipboard_set must be rejected with error or socket close, got ${JSON.stringify(jsonOutcome)}`
      );

      const badBinConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => badBinConn.close());
      ctx.proto.sendJson(badBinConn, { type: 'auth', pin });
      await ctx.proto.recvJson(badBinConn, { type: 'auth_ok', timeoutMs: 6000 });

      const oversizedBin = Buffer.alloc(2 * 1024 * 1024 + 1024, 0xaa);
      oversizedBin[0] = 0x43;
      oversizedBin[1] = 0x52;
      oversizedBin[2] = 0x01;
      badBinConn.ws.send(oversizedBin);
      const binOutcome = await awaitJsonErrorOrClose(ctx, badBinConn, 4000);
      ctx.assert.ok(
        binOutcome.type === 'error' || Boolean(binOutcome.error) || binOutcome.type === 'ws_closed',
        `Oversized >2 MiB binary frame must be rejected with error or socket close, got ${JSON.stringify(binOutcome)}`
      );

      const goodConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => goodConn.close());
      ctx.proto.sendJson(goodConn, { type: 'auth', pin });
      const ok = await ctx.proto.recvJson(goodConn, { type: 'auth_ok', timeoutMs: 6000 });
      ctx.assert.ok(ok.sessionToken, 'Second legitimate client must still authenticate after oversized payloads');
    },
  },

  {
    id: 'T2-F1.12-03',
    tier: 2,
    features: ['F1.12'],
    title: 'Extreme, negative, missing, and non-numeric clock_ping inputs handled safely',
    description:
      'Sends boundary clock_ping payloads (-1, 99999999999999999999, "bad", missing field) to M3 transport/ Host Daemon and asserts zero crashes and valid subsequent clockSync.',
    timeoutMs: 20000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });

      for (const badPing of [
        { type: 'clock_ping', clientSendUs: -1 },
        { type: 'clock_ping', clientSendUs: '99999999999999999999' },
        { type: 'clock_ping', clientSendUs: 'not-a-number' },
        { type: 'clock_ping' },
      ]) {
        ctx.proto.sendJson(conn, badPing);
      }

      const sync = await ctx.proto.clockSync(conn, { samples: 3, timeoutMs: 5000 });
      ctx.assert.equal(sync.samples.length, 3);
      for (const s of sync.samples) {
        ctx.assert.ok(s.t3 >= s.t2);
      }
    },
  },

  {
    id: 'T2-F1.12-04',
    tier: 2,
    features: ['F1.12'],
    title: 'Unauthenticated privileged control messages and malformed JSON rejected cleanly',
    description:
      'Connects to M3 transport/ Host Daemon without auth, tests unauthenticated set_preset/request_idr and invalid JSON "{bad_json" on separate connections, asserts strict error/close rejection with zero pre-auth media frames, and verifies healthy auth afterwards.',
    timeoutMs: 20000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);

      const unauthConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => unauthConn.close());
      ctx.proto.sendJson(unauthConn, { type: 'set_preset', presetId: 'ultra' });
      const unauthResp1 = await awaitJsonErrorOrClose(ctx, unauthConn, 3000);
      ctx.assert.ok(
        unauthResp1.type === 'error' || Boolean(unauthResp1.error) || unauthResp1.type === 'ws_closed',
        `Unauthenticated set_preset must be rejected with error or close, got ${JSON.stringify(unauthResp1)}`
      );
      ctx.assert.equal(unauthConn.packetQueue.length, 0, 'Unauthenticated connection must not receive media frames');

      const unauthIdrConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => unauthIdrConn.close());
      ctx.proto.sendJson(unauthIdrConn, { type: 'request_idr' });
      const unauthResp2 = await awaitJsonErrorOrClose(ctx, unauthIdrConn, 3000);
      ctx.assert.ok(
        unauthResp2.type === 'error' || Boolean(unauthResp2.error) || unauthResp2.type === 'ws_closed',
        `Unauthenticated request_idr must be rejected with error or close, got ${JSON.stringify(unauthResp2)}`
      );
      ctx.assert.equal(unauthIdrConn.packetQueue.length, 0, 'Unauthenticated request_idr socket must not receive media frames');

      const badJsonConn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => badJsonConn.close());
      badJsonConn.ws.send('{bad_json');
      const badJsonResp = await awaitJsonErrorOrClose(ctx, badJsonConn, 3000);
      ctx.assert.ok(
        badJsonResp.type === 'error' || Boolean(badJsonResp.error) || badJsonResp.type === 'ws_closed',
        `Malformed JSON must be rejected with error or close, got ${JSON.stringify(badJsonResp)}`
      );
      ctx.assert.equal(badJsonConn.packetQueue.length, 0, 'Unauthenticated malformed JSON socket must not receive media frames');

      const conn2 = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn2.close());
      ctx.proto.sendJson(conn2, { type: 'auth', pin });
      const ok = await ctx.proto.recvJson(conn2, { type: 'auth_ok', timeoutMs: 6000 });
      ctx.assert.ok(ok.sessionToken);
    },
  },

  {
    id: 'T2-F1.12-05',
    tier: 2,
    features: ['F1.12'],
    title: 'Queue-depth=1 stale-frame drop prevents unbounded backlog under backpressure',
    description:
      'Connects to M3 transport/ Host Daemon, negotiates high-bitrate preset when available, runs clockSync, pauses socket reads >= 900 ms to induce backpressure, clears pre-resume queue before resuming, drains over a short window, and verifies fresh frames arrive with strictly bounded stale backlog and dropped frames.',
    timeoutMs: 25000,
    async run(ctx) {
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      const authOk = await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });

      const availablePresetIds = Array.isArray(authOk.presets)
        ? authOk.presets.map((p) => (typeof p === 'string' ? p : p?.presetId || p?.id)).filter(Boolean)
        : [];
      const preferredPreset = availablePresetIds.includes('max')
        ? 'max'
        : availablePresetIds.includes('ultra')
          ? 'ultra'
          : 'max';
      ctx.proto.sendJson(conn, { type: 'set_preset', presetId: preferredPreset });
      const presetReply = await ctx.proto
        .recvJson(conn, {
          predicate: (m) => m?.type !== 'clock_pong',
          timeoutMs: 150,
        })
        .catch((err) =>
          err?.code === ERROR_CODES.TIMEOUT || err?.code === 'TIMEOUT' ? null : Promise.reject(err)
        );
      if ((presetReply?.type === 'error' || presetReply?.error) && preferredPreset !== 'ultra') {
        ctx.proto.sendJson(conn, { type: 'set_preset', presetId: 'ultra' });
        await ctx.proto
          .recvJson(conn, {
            predicate: (m) => m?.type !== 'clock_pong',
            timeoutMs: 150,
          })
          .catch((err) =>
            err?.code === ERROR_CODES.TIMEOUT || err?.code === 'TIMEOUT' ? null : Promise.reject(err)
          );
      }

      const sync = await ctx.proto.clockSync(conn, { samples: 3 });
      conn.packetQueue.length = 0;
      const first = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: 8000 });

      conn.ws._socket?.pause();
      await new Promise((r) => setTimeout(r, 950));
      conn.packetQueue.length = 0;
      conn.ws._socket?.resume();

      const drainWindowMs = 150;
      const drainDeadline = Date.now() + drainWindowMs;
      const hardDeadline = Date.now() + 2000;
      const receivedAfterFirst = [];
      let hasFresh = false;
      let staleCount = 0;
      while (true) {
        const now = Date.now();
        if ((now >= drainDeadline && hasFresh) || staleCount > 15 || now >= hardDeadline) {
          break;
        }
        const waitMs =
          !hasFresh && staleCount <= 15
            ? Math.max(1, hardDeadline - now)
            : Math.max(1, drainDeadline - now);
        let pkt;
        try {
          pkt = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: waitMs });
        } catch (err) {
          if (err?.code === ERROR_CODES.TIMEOUT || err?.code === 'TIMEOUT') {
            break;
          }
          throw err;
        }
        const tRecvUs = ctx.proto.nowUs();
        const ageMs = Number(tRecvUs + sync.offsetUs - pkt.tCapUs) / 1000;
        ctx.assert.ok(
          Number.isFinite(ageMs) && ageMs >= -2,
          `Expected post-backpressure frame ageMs >= -2 ms, got ${ageMs}`
        );
        receivedAfterFirst.push({ pkt, tRecvUs, ageMs });
        if (ageMs >= -2 && ageMs <= 250) {
          hasFresh = true;
        } else if (ageMs > 250) {
          staleCount += 1;
        }
        const afterNow = Date.now();
        if ((afterNow >= drainDeadline && hasFresh) || staleCount > 15 || afterNow >= hardDeadline) {
          break;
        }
      }

      ctx.assert.ok(
        receivedAfterFirst.length > 0,
        'Expected at least one video frame after resuming backpressured socket'
      );
      const lastSeq = receivedAfterFirst[receivedAfterFirst.length - 1].pkt.seq;
      ctx.assert.ok(lastSeq > first.seq, `Resumed receiver must receive newer frame seq: ${first.seq} -> ${lastSeq}`);

      for (const frame of receivedAfterFirst) {
        ctx.assert.ok(
          Number.isFinite(frame.ageMs) && frame.ageMs >= -2,
          `Expected post-backpressure frame ageMs >= -2 ms, got ${frame.ageMs}`
        );
      }

      const freshFrames = receivedAfterFirst.filter((f) => f.ageMs >= -2 && f.ageMs <= 250);
      const staleFrames = receivedAfterFirst.filter((f) => f.ageMs > 250);

      ctx.assert.ok(
        freshFrames.length > 0,
        `Expected at least one fresh frame (ageMs <= 250 ms) after resume; received ${receivedAfterFirst.length} frames with minAgeMs=${Math.min(...receivedAfterFirst.map((f) => f.ageMs)).toFixed(2)}`
      );
      ctx.assert.ok(
        staleFrames.length <= 15,
        `Stale frame backlog exceeded bound under backpressure: staleFrames=${staleFrames.length} > 15 (received=${receivedAfterFirst.length})`
      );
      if (lastSeq - first.seq >= 20 || (lastSeq - first.seq >= 10 && staleFrames.length > 0)) {
        ctx.assert.ok(
          lastSeq - first.seq > receivedAfterFirst.length,
          `Expected queue-depth=1 drop under backpressure when seq advanced by ${lastSeq - first.seq}, but received all ${receivedAfterFirst.length} frames with 0 drops`
        );
      }
      const freshestAgeMs = Math.min(...freshFrames.map((f) => f.ageMs));
      ctx.assert.assertLatencyUnder(Math.max(0, freshestAgeMs), 250, 'Post-backpressure frame freshness');
      return {
        metrics: {
          firstSeq: first.seq,
          lastSeq,
          receivedCount: receivedAfterFirst.length,
          freshCount: freshFrames.length,
          staleCount: staleFrames.length,
          freshestAgeMs,
        },
      };
    },
  },

  {
    id: 'T2-F1.12-06',
    tier: 2,
    features: ['F1.12'],
    title: 'Invalid presetId, out-of-bounds bitrate, and invalid benchmark CLI flags rejected',
    description:
      'Sends nonexistent presetId and out-of-bounds bitrates (<500 / >250000 kbps) to Host Daemon and invalid flags to M3 benchmarks/ CLI, verifying error rejection while stream stays alive.',
    timeoutMs: 25000,
    async run(ctx) {
      const benchPath = resolveBenchmarkEntrypoint(ctx.workspaceRoot);
      const { wssUrl, pin } = await startTransportDaemon(ctx);
      const conn = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => conn.close());

      ctx.proto.sendJson(conn, { type: 'auth', pin });
      await ctx.proto.recvJson(conn, { type: 'auth_ok', timeoutMs: 6000 });

      ctx.proto.sendJson(conn, { type: 'set_preset', presetId: 'nonexistent_preset' });
      const errMsg1 = await ctx.proto.recvJson(conn, {
        predicate: (m) => m.type === 'error' || Boolean(m.error),
        timeoutMs: 4000,
      });
      ctx.assert.ok(errMsg1.error || errMsg1.code || errMsg1.message);

      ctx.proto.sendJson(conn, { type: 'set_preset', presetId: 'balanced', bitrateKbps: 100 });
      const errMsg2 = await ctx.proto.recvJson(conn, {
        predicate: (m) => m.type === 'error' || Boolean(m.error),
        timeoutMs: 4000,
      });
      ctx.assert.ok(errMsg2.error || errMsg2.code || errMsg2.message);

      ctx.proto.sendJson(conn, { type: 'set_preset', presetId: 'max', bitrateKbps: 999999 });
      const errMsg3 = await ctx.proto.recvJson(conn, {
        predicate: (m) => m.type === 'error' || Boolean(m.error),
        timeoutMs: 4000,
      });
      ctx.assert.ok(errMsg3.error || errMsg3.code || errMsg3.message);

      // Stream must still deliver frames after rejected preset changes
      const pkt = await ctx.proto.recvPacket(conn, { msgType: MSG_VIDEO, timeoutMs: 6000 });
      ctx.assert.ok(
        Number.isInteger(pkt.seq) && pkt.seq >= 0 && pkt.payload.length > 0,
        `Expected valid video frame after rejected preset changes, got seq=${pkt.seq}`
      );

      const benchOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-bench-'));
      ctx.onCleanup(() => fs.rmSync(benchOutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

      const benchBase = path.basename(benchPath).toLowerCase();
      const invalidFlagArgs = benchBase.includes('bandwidth')
        ? ['--out-dir', benchOutDir, '--bitrate-kbps', '-50']
        : benchBase.includes('latency')
          ? ['--out-dir', benchOutDir, '--duration-ms', '-50']
          : ['--out-dir', benchOutDir, '--max-bitrate-kbps', '-50'];

      const cliErr = await ctx.proc.runCli(
        process.execPath,
        [benchPath, ...invalidFlagArgs],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: benchPath,
          timeoutMs: 15000,
          parseJson: false,
        }
      );
      ctx.assert.notEqual(
        cliErr.exitCode,
        0,
        `Benchmark CLI (${benchBase}) must reject negative CLI flags (${invalidFlagArgs.join(' ')})`
      );
    },
  },
];
