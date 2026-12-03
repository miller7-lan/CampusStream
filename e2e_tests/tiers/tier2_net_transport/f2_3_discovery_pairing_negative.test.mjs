import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  createPairingBundle,
  hashPin,
  parseBundleInput,
  verifyPinConstantTime,
  verifyPinHash,
} from '../../../network/bundle.js';
import { probeAndSelectBestEndpoint } from '../../../network/endpoint_racer.js';
import { decodeMdnsPacket } from '../../../network/mdns.js';
import { createRendezvousServer } from '../../../network/rendezvous.js';
import { ensureLanCerts } from '../../../network/tls_ca.js';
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
  { pin = '123456', source = 'testpattern', audioSource = 'off', extraArgs = [] } = {}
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

export const tests = [
  {
    id: 'T2-F2.3-01',
    tier: 2,
    features: ['F2.3'],
    title: 'Malformed campusrdp:// URIs and invalid pairing bundle JSONs rejected',
    description:
      'Verifies parseBundleInput and ctx.env.parsePairingUri throw errors on empty strings, http:// URIs, truncated base64url, unsupported v:2, and missing required fields.',
    timeoutMs: 10000,
    async run(ctx) {
      for (const badUri of ['', 'http://10.21.35.181:48443', 'campusrdp://v1/', 'campusrdp://v1/!!!notbase64']) {
        ctx.assert.throws(() => parseBundleInput(badUri));
        ctx.assert.throws(() => ctx.env.parsePairingUri(badUri));
      }

      const badPayloads = [
        { v: 2, hostId: 'h', hostName: 'n', pin: '123456', certSha256: 'a'.repeat(64), endpoints: [{ ip: '10.21.35.181' }] },
        { v: 1, hostName: 'n', pin: '123456', certSha256: 'a'.repeat(64), endpoints: [{ ip: '10.21.35.181' }] },
        { v: 1, hostId: 'h', hostName: 'n', pin: '123456', certSha256: 'short', endpoints: [{ ip: '10.21.35.181' }] },
        { v: 1, hostId: 'h', hostName: 'n', pin: '12', certSha256: 'a'.repeat(64), endpoints: [{ ip: '10.21.35.181' }] },
      ];
      for (const payload of badPayloads) {
        ctx.assert.throws(() => parseBundleInput(payload));
        ctx.assert.throws(() => ctx.env.parsePairingUri(payload));
      }
    },
  },

  {
    id: 'T2-F2.3-02',
    tier: 2,
    features: ['F2.3'],
    title: 'Empty or TUN/APIPA-only endpoint lists rejected by bundle & rendezvous',
    description:
      'Verifies createPairingBundle throws ERR_NO_VALID_ENDPOINTS, parseBundleInput throws ERR_DISALLOWED_ENDPOINT_IP, and rendezvous returns 400 ERR_NO_VALID_CAMPUS_ENDPOINTS.',
    timeoutMs: 15000,
    async run(ctx) {
      ctx.assert.throws(
        () =>
          createPairingBundle({
            hostId: 'h1',
            hostName: 'PC',
            pin: '123456',
            certSha256: 'a'.repeat(64),
            nics: [
              { ifIndex: 63, ipv4: '198.18.0.1' },
              { ifIndex: 26, ipv4: '169.254.72.2' },
              { ifIndex: 1, ipv4: '127.0.0.1' },
            ],
          }),
        (err) => err.code === 'ERR_NO_VALID_ENDPOINTS'
      );

      ctx.assert.throws(
        () =>
          parseBundleInput({
            v: 1,
            hostId: 'h1',
            hostName: 'PC',
            pin: '123456',
            certSha256: 'a'.repeat(64),
            endpoints: [{ ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444 }],
          }),
        (err) => err.code === 'ERR_DISALLOWED_ENDPOINT_IP'
      );

      const srv = createRendezvousServer({ host: '127.0.0.1', port: 0 });
      ctx.onCleanup(() => srv.close());
      const info = await srv.start();

      const res = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          hostId: 'h1',
          hostName: 'PC',
          certSha256: 'a'.repeat(64),
          endpoints: [{ ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444 }],
        },
      });
      ctx.assert.equal(res.statusCode, 400);
      ctx.assert.equal(res.bodyJson.error, 'ERR_NO_VALID_CAMPUS_ENDPOINTS');
    },
  },

  {
    id: 'T2-F2.3-03',
    tier: 2,
    features: ['F2.3'],
    title: 'Rendezvous TTL expiry, >16KiB body cap, roomCode conflict & mDNS pointer loop',
    description:
      'Tests rendezvous server boundary errors (404 expired, 413 payload too large, 409 roomCode collision, 400 bad key) and mDNS DNS compression pointer loop rejection.',
    timeoutMs: 15000,
    async run(ctx) {
      let fakeNow = 1_700_000_000_000;
      const srv = createRendezvousServer({
        host: '127.0.0.1',
        port: 0,
        defaultTtlSec: 15,
        sweepIntervalMs: 0,
        nowFn: () => fakeNow,
      });
      ctx.onCleanup(() => srv.close());
      const info = await srv.start();

      const reg1 = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          hostId: 'host-a',
          hostName: 'HostA',
          roomCode: 'LAB123',
          certSha256: 'e'.repeat(64),
          endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
        },
      });
      ctx.assert.equal(reg1.statusCode, 200);

      const conflict = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          hostId: 'host-b',
          hostName: 'HostB',
          roomCode: 'LAB123',
          certSha256: 'f'.repeat(64),
          endpoints: [{ ip: '10.21.161.63', httpsPort: 48443, udpPort: 48444 }],
        },
      });
      ctx.assert.equal(conflict.statusCode, 409);
      ctx.assert.equal(conflict.bodyJson.error, 'ERR_ROOM_CODE_IN_USE');

      const oversized = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostId: 'x', padding: 'A'.repeat(20 * 1024) }),
      });
      ctx.assert.equal(oversized.statusCode, 413);

      const badKey = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/%ZZ`);
      ctx.assert.equal(badKey.statusCode, 400);

      fakeNow += 16_000;
      const expired = await ctx.env.fetchHttps(`${info.url}/api/v1/hosts/LAB123`);
      ctx.assert.equal(expired.statusCode, 404);
      ctx.assert.equal(expired.bodyJson.error, 'NOT_FOUND_OR_EXPIRED');

      // DNS compression pointer self-loop at offset 12 -> 0xC00C
      const loopPkt = Buffer.alloc(14, 0);
      loopPkt.writeUInt16BE(1, 4); // QDCOUNT = 1
      loopPkt[12] = 0xc0;
      loopPkt[13] = 0x0c;
      ctx.assert.throws(
        () => decodeMdnsPacket(loopPkt),
        (err) => err.code === 'ERR_MALFORMED_DNS_POINTER'
      );
    },
  },

  {
    id: 'T2-F2.3-04',
    tier: 2,
    features: ['F2.3'],
    title: 'Constant-time PIN and scrypt PIN hash reject mismatches and non-string inputs',
    description:
      'Verifies verifyPinConstantTime and verifyPinHash reject off-by-one PINs, wrong lengths, null/undefined/objects while accepting the exact PIN.',
    timeoutMs: 10000,
    async run(ctx) {
      const stored = hashPin('482910');
      ctx.assert.equal(verifyPinConstantTime('482910', '482910'), true);
      ctx.assert.equal(verifyPinConstantTime('482911', '482910'), false);
      ctx.assert.equal(verifyPinConstantTime('48291', '482910'), false);
      ctx.assert.equal(verifyPinConstantTime(null, '482910'), false);
      ctx.assert.equal(verifyPinConstantTime(undefined, '482910'), false);
      ctx.assert.equal(verifyPinConstantTime({}, '482910'), false);

      ctx.assert.equal(verifyPinHash('482910', stored), true);
      ctx.assert.equal(verifyPinHash('482911', stored), false);
      ctx.assert.equal(verifyPinHash('482910', null), false);
      ctx.assert.equal(verifyPinHash('482910', { salt: stored.salt }), false);
    },
  },

  {
    id: 'T2-F2.3-05',
    tier: 2,
    features: ['F2.3'],
    title: 'Endpoint racer detects CERT_MISMATCH and returns null when all endpoints fail',
    description:
      'Races against a TLS server whose certSha256 differs from expectedCertSha256 plus an unreachable dead port, asserting CERT_MISMATCH and selected === null.',
    timeoutMs: 15000,
    async run(ctx) {
      const certs = ensureLanCerts([], ctx.artifactsDir, { includeLoopback: true });
      const srv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      ctx.onCleanup(() => new Promise((r) => srv.close(() => r())));

      await new Promise((r, j) => {
        srv.once('error', j);
        srv.listen(0, '127.0.0.1', r);
      });
      const livePort = srv.address().port;

      const deadSrv = net.createServer();
      await new Promise((r, j) => {
        deadSrv.once('error', j);
        deadSrv.listen(0, '127.0.0.1', r);
      });
      const deadPort = deadSrv.address().port;
      await new Promise((r) => deadSrv.close(r));

      const race = await probeAndSelectBestEndpoint(
        [
          { ip: '127.0.0.1', httpsPort: livePort, udpPort: deadPort, ifIndex: 1, kind: 'loopback' },
          { ip: '127.0.0.1', httpsPort: deadPort, udpPort: deadPort, ifIndex: 1, kind: 'loopback' },
        ],
        {
          allowLoopback: true,
          expectedCertSha256: '0'.repeat(64),
          timeoutMs: 1200,
          udpTimeoutMs: 300,
        }
      );

      ctx.assert.equal(race.selected, null);
      ctx.assert.equal(race.diagnostics.hasReachable, false);
      ctx.assert.equal(race.diagnostics.hasCertMismatch, true);
    },
  },

  {
    id: 'T2-F2.3-06',
    tier: 2,
    features: ['F2.3'],
    title: 'Host Daemon wss:// auth rejects wrong and expired pairing PINs',
    description:
      'Verifies M3 transport/ Host Daemon rejects wrong PIN and expired pairing PIN during wss:// auth handshake without granting auth_ok.',
    timeoutMs: 25000,
    async run(ctx) {
      const pin = '739104';
      const { wssUrl } = await startTransportDaemon(ctx, {
        pin,
        source: 'testpattern',
        audioSource: 'off',
        extraArgs: ['--pin-ttl-ms', '500'],
      });

      const awaitAuthRejection = async (conn) => {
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
              .recvJson(conn, { timeoutMs: 4000 })
              .catch((err) =>
                err?.code === 'TARGET_UNAVAILABLE' || conn.closed
                  ? { type: 'ws_closed', code: conn.closeCode }
                  : Promise.reject(err)
              ),
            closePromise,
          ]);
        } finally {
          if (onClose && conn.ws) {
            conn.ws.off?.('close', onClose) ?? conn.ws.removeListener?.('close', onClose);
          }
        }
      };

      const isRejectedAuthOutcome = (outcome) =>
        outcome &&
        outcome.type !== 'auth_ok' &&
        (outcome.type === 'error' ||
          (outcome.type === 'auth_error' && typeof outcome.code === 'string' && outcome.code.length > 0) ||
          Boolean(outcome.error) ||
          outcome.type === 'ws_closed');

      const connWrong = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => connWrong.close());
      ctx.proto.sendJson(connWrong, { type: 'auth', pin: '000000' });

      const replyOrClose = await awaitAuthRejection(connWrong);
      ctx.assert.ok(
        isRejectedAuthOutcome(replyOrClose),
        `Wrong PIN must be rejected with error, auth_error, or socket close, got ${JSON.stringify(replyOrClose)}`
      );

      // Wait past --pin-ttl-ms 500 and verify the valid PIN is now expired and rejected
      await new Promise((r) => setTimeout(r, 650));

      const connExpired = await ctx.proto.connectWss(wssUrl, { rejectUnauthorized: false });
      ctx.onCleanup(() => connExpired.close());
      ctx.proto.sendJson(connExpired, { type: 'auth', pin });

      const expiredReplyOrClose = await awaitAuthRejection(connExpired);
      ctx.assert.ok(
        isRejectedAuthOutcome(expiredReplyOrClose),
        `Expired PIN must be rejected with error, auth_error, or socket close, got ${JSON.stringify(expiredReplyOrClose)}`
      );
    },
  },
];
