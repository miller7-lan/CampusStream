import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  checkRouteSafety,
  directFetch,
  filterTransportCandidates,
  inspectLocalProxyState,
} from '../../../network/proxy_guard.js';
import {
  ensureLanCerts,
  generateLanLeafCert,
  generateRootCa,
  parseCertSanIps,
} from '../../../network/tls_ca.js';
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
    id: 'T2-F2.4-01',
    tier: 2,
    features: ['F2.4'],
    title: 'Untrusted CA, wrong certSha256, and strict TLS handshake failures rejected',
    description:
      'Verifies inspectTlsCert, fetchHttps, connectWss, and directFetch reject an untrusted leaf cert or mismatched SHA-256 fingerprint.',
    timeoutMs: 15000,
    async run(ctx) {
      const caA = generateRootCa({ commonName: 'CA-A' });
      const caB = generateRootCa({ commonName: 'CA-B' });
      const leafA = generateLanLeafCert({
        caKeyPem: caA.caKeyPem,
        caCertPem: caA.caCertPem,
        ips: ['127.0.0.1'],
      });

      const srv = https.createServer({ key: leafA.keyPem, cert: leafA.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      ctx.onCleanup(() => new Promise((r) => srv.close(() => r())));

      await new Promise((r, j) => {
        srv.once('error', j);
        srv.listen(0, '127.0.0.1', r);
      });
      const { port } = srv.address();

      const inspected = await ctx.env.inspectTlsCert('127.0.0.1', port, {
        ca: caB.caCertPem,
        rejectUnauthorized: false,
      });
      ctx.assert.equal(inspected.authorized, false);

      await ctx.assert.rejects(() =>
        ctx.env.fetchHttps(`https://127.0.0.1:${port}/`, {
          ca: caB.caCertPem,
          rejectUnauthorized: true,
        })
      );

      await ctx.assert.rejects(() =>
        ctx.proto.connectWss(`wss://127.0.0.1:${port}`, {
          ca: caB.caCertPem,
          rejectUnauthorized: true,
        })
      );

      await ctx.assert.rejects(
        () =>
          directFetch(`https://127.0.0.1:${port}/`, {
            certSha256: '0'.repeat(64),
          }),
        (err) => err.code === 'CERT_MISMATCH'
      );
    },
  },

  {
    id: 'T2-F2.4-02',
    tier: 2,
    features: ['F2.4'],
    title: 'Wrong-SAN cert fails ALTNAME check and TUN/APIPA SANs rejected at generation',
    description:
      'Issues a cert for 10.21.35.181 without 127.0.0.1 SAN and asserts ERR_TLS_CERT_ALTNAME_INVALID on 127.0.0.1; asserts generateLanLeafCert rejects 198.18.0.1 and 169.254.1.1.',
    timeoutMs: 15000,
    async run(ctx) {
      const ca = generateRootCa();
      const wrongSanLeaf = generateLanLeafCert({
        caKeyPem: ca.caKeyPem,
        caCertPem: ca.caCertPem,
        ips: ['10.21.35.181'],
        dnsNames: [],
        includeLoopback: false,
      });

      const srv = https.createServer({ key: wrongSanLeaf.keyPem, cert: wrongSanLeaf.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      ctx.onCleanup(() => new Promise((r) => srv.close(() => r())));

      await new Promise((r, j) => {
        srv.once('error', j);
        srv.listen(0, '127.0.0.1', r);
      });
      const { port } = srv.address();

      await ctx.assert.rejects(
        () =>
          directFetch(`https://127.0.0.1:${port}/`, {
            caPem: ca.caCertPem,
            certSha256: wrongSanLeaf.certSha256,
          }),
        (err) => err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      );

      for (const badIp of ['198.18.0.1', '169.254.1.1']) {
        ctx.assert.throws(
          () =>
            generateLanLeafCert({
              caKeyPem: ca.caKeyPem,
              caCertPem: ca.caCertPem,
              ips: [badIp],
              includeLoopback: false,
            }),
          (err) => err.code === 'ERR_DISALLOWED_SAN_IP'
        );
      }
    },
  },

  {
    id: 'T2-F2.4-03',
    tier: 2,
    features: ['F2.4'],
    title: 'directFetch blocks Meta TUN, APIPA, external WAN IPs, hostnames, and non-HTTP schemes',
    description:
      'Verifies directFetch immediately throws ERR_DISALLOWED_ROUTE for 198.18.0.1, 169.254.1.1, 8.8.8.8, example.com, and ftp://127.0.0.1 without making external connections.',
    timeoutMs: 10000,
    async run(ctx) {
      const blockedTargets = [
        'http://198.18.0.1:48443/',
        'http://169.254.1.1:48443/',
        'http://8.8.8.8:80/',
        'https://example.com/',
        'ftp://127.0.0.1:21/',
      ];

      for (const target of blockedTargets) {
        await ctx.assert.rejects(
          () => directFetch(target),
          (err) => err.code === 'ERR_DISALLOWED_ROUTE',
          `Expected ERR_DISALLOWED_ROUTE for ${target}`
        );
      }
    },
  },

  {
    id: 'T2-F2.4-04',
    tier: 2,
    features: ['F2.4'],
    title: 'Proxy & route guard rejects WAN relays, TUN/CGNAT/virtuals and flags unsafe proxy env',
    description:
      'Tests filterTransportCandidates, checkRouteSafety, and inspectLocalProxyState for WAN_RELAY_BLOCKED, DISALLOWED_TARGET_IP, and WinINET/ENV proxy misconfiguration warnings.',
    timeoutMs: 10000,
    async run(ctx) {
      const filtered = filterTransportCandidates([
        { ip: '10.21.35.181', type: 'relay' },
        { ip: '198.18.0.1' },
        { ip: '169.254.10.20' },
        { ip: '100.64.0.5' },
        { ip: '10.99.1.5', description: 'Sangfor aTrust VNIC', isVirtual: true },
        { ip: '1.1.1.1' },
      ]);
      ctx.assert.equal(filtered.accepted.length, 0);
      ctx.assert.deepEqual(
        filtered.rejected.map((r) => r.reason),
        ['WAN_RELAY_BLOCKED', 'META_TUN_CIDR', 'APIPA_CIDR', 'CGNAT', 'VIRTUAL_ADAPTER', 'NON_CAMPUS_IP']
      );

      const badRoute = checkRouteSafety('198.18.0.2');
      ctx.assert.equal(badRoute.safe, false);
      ctx.assert.equal(badRoute.blocked, true);
      ctx.assert.equal(badRoute.reason, 'DISALLOWED_TARGET_IP');

      const state = inspectLocalProxyState({
        env: {
          HTTP_PROXY: 'http://127.0.0.1:7890',
          NODE_USE_ENV_PROXY: '1',
        },
        regQueryFn: () =>
          [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x1',
            '    ProxyServer    REG_SZ    127.0.0.1:7890',
            '    ProxyOverride    REG_SZ    <local>',
          ].join('\r\n'),
      });
      const codes = state.warnings.map((w) => w.code);
      ctx.assert.ok(codes.includes('WININET_PROXY_ENABLED_MISSING_CAMPUS_OVERRIDE'));
      ctx.assert.ok(codes.includes('NODE_USE_ENV_PROXY_ACTIVE'));
      ctx.assert.ok(codes.includes('ENV_PROXY_WITHOUT_CAMPUS_NO_PROXY'));
    },
  },

  {
    id: 'T2-F2.4-05',
    tier: 2,
    features: ['F2.4'],
    title: 'ensureLanCerts regenerates leaf cert on SAN change or near-expiry while keeping Root CA',
    description:
      'Verifies ensureLanCerts preserves caCertPem while rotating leafCert when SAN IP list changes or simulated clock enters leafRenewBeforeDays.',
    timeoutMs: 15000,
    async run(ctx) {
      const dir = path.join(ctx.artifactsDir, 'renew_certs');
      const t0 = new Date('2026-01-01T00:00:00Z');
      const res1 = ensureLanCerts(['10.21.35.181'], dir, { now: t0, leafValidityDays: 90, leafRenewBeforeDays: 14 });

      const resSanChange = ensureLanCerts(['10.21.35.181', '10.21.161.63'], dir, {
        now: t0,
        leafValidityDays: 90,
        leafRenewBeforeDays: 14,
      });
      ctx.assert.equal(resSanChange.caRegenerated, false);
      ctx.assert.equal(resSanChange.leafRegenerated, true);
      ctx.assert.equal(resSanChange.caCertPem, res1.caCertPem);
      ctx.assert.deepEqual(parseCertSanIps(resSanChange.certPem), ['10.21.161.63', '10.21.35.181', '127.0.0.1']);

      const nearExpiry = new Date('2026-03-25T00:00:00Z');
      const resRenew = ensureLanCerts(['10.21.35.181', '10.21.161.63'], dir, {
        now: nearExpiry,
        leafValidityDays: 90,
        leafRenewBeforeDays: 14,
      });
      ctx.assert.equal(resRenew.caRegenerated, false);
      ctx.assert.equal(resRenew.leafRegenerated, true);
      ctx.assert.notEqual(resRenew.certSha256, resSanChange.certSha256);
    },
  },

  {
    id: 'T2-F2.4-06',
    tier: 2,
    features: ['F2.4'],
    title: 'Host Daemon /ca.crt HTTP/HTTPS endpoint serves valid Root CA and rejects bad paths',
    description:
      'Starts the M3 transport/ Host Daemon, fetches /ca.crt validating X.509 CA certificate payload & Content-Type, and asserts unknown cert endpoints return 404.',
    timeoutMs: 25000,
    async run(ctx) {
      const { httpsUrl } = await startTransportDaemon(ctx, {
        pin: '123456',
        source: 'testpattern',
        audioSource: 'off',
      });

      const caRes = await ctx.env.fetchHttps(`${httpsUrl}/ca.crt`, {
        rejectUnauthorized: false,
      });
      ctx.assert.equal(caRes.statusCode, 200);
      ctx.assert.equal(caRes.headers['content-type'], 'application/x-x509-ca-cert');
      const x509 = new crypto.X509Certificate(caRes.bodyText);
      ctx.assert.equal(x509.ca, true);

      const missingRes = await ctx.env.fetchHttps(`${httpsUrl}/ca-key.pem`, {
        rejectUnauthorized: false,
      });
      ctx.assert.equal(missingRes.statusCode, 404);
    },
  },
];
