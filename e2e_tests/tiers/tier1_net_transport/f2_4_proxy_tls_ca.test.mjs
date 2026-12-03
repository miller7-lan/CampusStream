import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { listValidCampusNics } from '../../../network/nic_classifier.js';
import {
  buildSanitizedProxyEnv,
  checkRouteSafety,
  directFetch,
  filterTransportCandidates,
} from '../../../network/proxy_guard.js';
import {
  createRootCaDownloadHandler,
  ensureLanCerts,
  generateLanLeafCert,
  generateRootCa,
  getCaTrustInstructions,
  getRootCaDownloadPayload,
  parseCertSanIps,
} from '../../../network/tls_ca.js';
import { getBestRoute } from '../../../network/unicast_pin.js';

export const tests = [
  {
    id: 'T1-F2.4-01',
    tier: 1,
    features: ['F2.4'],
    title: 'Root CA + LAN leaf SAN cert generation and idempotent ensureLanCerts',
    description:
      'Generates Root CA and LAN leaf certs with campus NIC IP SANs in ctx.artifactsDir, verifies X.509 issuance chain, and confirms idempotent re-invocation.',
    timeoutMs: 15000,
    async run(ctx) {
      const ca = generateRootCa();
      const x509Ca = new crypto.X509Certificate(ca.caCertPem);
      ctx.assert.equal(x509Ca.ca, true);

      const leaf = generateLanLeafCert({
        caKeyPem: ca.caKeyPem,
        caCertPem: ca.caCertPem,
        ips: ['10.21.35.181', '10.21.161.63'],
        includeLoopback: true,
      });
      const x509Leaf = new crypto.X509Certificate(leaf.certPem);
      ctx.assert.equal(x509Leaf.ca, false);
      ctx.assert.equal(x509Leaf.checkIssued(x509Ca), true);
      ctx.assert.equal(x509Leaf.verify(x509Ca.publicKey), true);
      ctx.assert.deepEqual(parseCertSanIps(leaf.certPem), ['10.21.161.63', '10.21.35.181', '127.0.0.1']);

      const certDir = path.join(ctx.artifactsDir, 'certs');
      const first = ensureLanCerts(['10.21.35.181', '10.21.161.63'], certDir);
      ctx.assert.equal(first.caRegenerated, true);
      ctx.assert.equal(first.leafRegenerated, true);
      ctx.assert.equal(fs.existsSync(first.paths.caCrt), true);
      ctx.assert.equal(fs.existsSync(first.paths.metadata), true);

      const second = ensureLanCerts(['10.21.35.181', '10.21.161.63'], certDir);
      ctx.assert.equal(second.caRegenerated, false);
      ctx.assert.equal(second.leafRegenerated, false);
      ctx.assert.equal(second.certSha256, first.certSha256);
    },
  },

  {
    id: 'T1-F2.4-02',
    tier: 1,
    features: ['F2.4'],
    title: 'HTTPS and WSS TLS handshakes succeed when trusting generated Root CA',
    description:
      'Starts a local HTTPS + WSS server with generated LAN certs and verifies inspectTlsCert, fetchHttps, and connectWss succeed with rejectUnauthorized: true and matching fingerprint256.',
    timeoutMs: 15000,
    async run(ctx) {
      const certs = ensureLanCerts([], path.join(ctx.artifactsDir, 'tls'), { includeLoopback: true });
      const server = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ secureContext: true }));
      });
      const wss = new WebSocketServer({ server });
      wss.on('connection', (ws) => {
        ws.send(JSON.stringify({ type: 'hello', tls: 'ok' }));
      });

      ctx.onCleanup(() => new Promise((r) => wss.close(() => r())));
      ctx.onCleanup(() => new Promise((r) => server.close(() => r())));

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address();

      const inspected = await ctx.env.inspectTlsCert('127.0.0.1', port, {
        ca: certs.caCertPem,
        rejectUnauthorized: true,
      });
      ctx.assert.equal(inspected.authorized, true);
      ctx.assert.ok(inspected.ipSans.includes('127.0.0.1'));
      ctx.assert.equal(inspected.fingerprint256.replace(/:/g, '').toLowerCase(), certs.certSha256);

      const httpsRes = await ctx.env.fetchHttps(`https://127.0.0.1:${port}/status`, {
        ca: certs.caCertPem,
        rejectUnauthorized: true,
      });
      ctx.assert.equal(httpsRes.statusCode, 200);
      ctx.assert.equal(httpsRes.bodyJson.secureContext, true);

      const conn = await ctx.proto.connectWss(`wss://127.0.0.1:${port}`, {
        ca: certs.caCertPem,
        rejectUnauthorized: true,
      });
      ctx.onCleanup(() => conn.close());
      const msg = await ctx.proto.recvJson(conn, { type: 'hello' });
      ctx.assert.equal(msg.tls, 'ok');
    },
  },

  {
    id: 'T1-F2.4-03',
    tier: 1,
    features: ['F2.4'],
    title: 'Root CA download handler (PEM/DER) and multi-platform trust instructions',
    description:
      'Verifies getRootCaDownloadPayload (PEM/DER), HTTP download handler headers/body, and getCaTrustInstructions for Windows, Android, and iOS.',
    timeoutMs: 15000,
    async run(ctx) {
      const ca = generateRootCa();
      const pemPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'pem' });
      const derPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'der' });

      ctx.assert.equal(pemPayload.contentType, 'application/x-x509-ca-cert');
      ctx.assert.ok(pemPayload.body.toString('utf8').includes('BEGIN CERTIFICATE'));
      ctx.assert.equal(derPayload.body[0], 0x30); // ASN.1 SEQUENCE

      const srv = http.createServer(createRootCaDownloadHandler(() => ca.caCertPem));
      ctx.onCleanup(() => new Promise((r) => srv.close(() => r())));
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', resolve);
      });
      const { port } = srv.address();

      const resPem = await ctx.env.fetchHttps(`http://127.0.0.1:${port}/ca.crt`);
      ctx.assert.equal(resPem.statusCode, 200);
      ctx.assert.equal(resPem.headers['content-type'], 'application/x-x509-ca-cert');
      ctx.assert.ok(resPem.bodyText.includes('BEGIN CERTIFICATE'));

      const resDer = await ctx.env.fetchHttps(`http://127.0.0.1:${port}/ca.crt?format=der`);
      ctx.assert.equal(resDer.statusCode, 200);
      ctx.assert.equal(resDer.headers['content-type'], 'application/x-x509-ca-cert');

      const instructions = getCaTrustInstructions({
        downloadUrl: `http://10.21.35.181:${port}/ca.crt`,
        sha256: ca.fingerprint256Lower,
      });
      ctx.assert.ok(instructions.windows.length >= 2);
      ctx.assert.ok(instructions.android.length >= 2);
      ctx.assert.ok(instructions.ios.length >= 2);
    },
  },

  {
    id: 'T1-F2.4-04',
    tier: 1,
    features: ['F2.4'],
    title: 'buildSanitizedProxyEnv and directFetch bypass trap HTTP_PROXY / NODE_USE_ENV_PROXY=1',
    description:
      'Starts a trap proxy server and a target loopback server, runs directFetch inside a child process with HTTP_PROXY/HTTPS_PROXY/NODE_USE_ENV_PROXY=1, and confirms 0 proxy hits.',
    timeoutMs: 15000,
    async run(ctx) {
      let proxyHits = 0;
      const trapProxy = http.createServer((_req, res) => {
        proxyHits += 1;
        res.writeHead(502);
        res.end('proxy-intercepted');
      });
      const targetSrv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ direct: true }));
      });

      ctx.onCleanup(() => new Promise((r) => trapProxy.close(() => r())));
      ctx.onCleanup(() => new Promise((r) => targetSrv.close(() => r())));

      await Promise.all([
        new Promise((r, j) => {
          trapProxy.once('error', j);
          trapProxy.listen(0, '127.0.0.1', r);
        }),
        new Promise((r, j) => {
          targetSrv.once('error', j);
          targetSrv.listen(0, '127.0.0.1', r);
        }),
      ]);

      const proxyUrl = `http://127.0.0.1:${trapProxy.address().port}`;
      const targetUrl = `http://127.0.0.1:${targetSrv.address().port}/ping`;

      const stripped = buildSanitizedProxyEnv(
        { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NODE_USE_ENV_PROXY: '1' },
        ['10.21.35.181']
      );
      ctx.assert.equal(stripped.HTTP_PROXY, undefined);
      ctx.assert.equal(stripped.HTTPS_PROXY, undefined);
      ctx.assert.equal(stripped.ALL_PROXY, undefined);
      ctx.assert.equal(stripped.NODE_USE_ENV_PROXY, '0');
      ctx.assert.ok(stripped.NO_PROXY.includes('10.21.35.181'));
      ctx.assert.ok(stripped.NO_PROXY.includes('10.0.0.0/8'));

      const augmented = buildSanitizedProxyEnv(
        { HTTP_PROXY: proxyUrl, NO_PROXY: 'corp.local' },
        ['10.21.161.63'],
        { mode: 'augment' }
      );
      ctx.assert.equal(augmented.HTTP_PROXY, proxyUrl);
      ctx.assert.ok(augmented.NO_PROXY.includes('corp.local'));
      ctx.assert.ok(augmented.NO_PROXY.includes('10.21.161.63'));

      const proxyGuardUrl = pathToFileURL(path.join(ctx.workspaceRoot, 'network', 'proxy_guard.js')).href;
      const childScript = `
        import { directFetch } from ${JSON.stringify(proxyGuardUrl)};
        const res = await directFetch(${JSON.stringify(targetUrl)});
        const data = await res.json();
        console.log(JSON.stringify({ status: res.status, data }));
      `;

      const childRes = await ctx.proc.runCli(
        process.execPath,
        ['--input-type=module', '-e', childScript],
        {
          cwd: ctx.workspaceRoot,
          env: {
            HTTP_PROXY: proxyUrl,
            http_proxy: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            https_proxy: proxyUrl,
            NODE_USE_ENV_PROXY: '1',
          },
          parseJson: true,
        }
      );

      ctx.assert.equal(childRes.exitCode, 0, `Child directFetch failed: ${childRes.stderr}`);
      ctx.assert.equal(childRes.json.status, 200);
      ctx.assert.equal(childRes.json.data.direct, true);
      ctx.assert.equal(proxyHits, 0, 'Trap proxy must receive 0 requests from directFetch');
    },
  },

  {
    id: 'T1-F2.4-05',
    tier: 1,
    features: ['F2.4'],
    title: 'Zero external IP/latency probes in network/ and route safety classification',
    description:
      'Statically verifies network/ sources contain zero public IP or internet latency probe references, and checks checkRouteSafety + filterTransportCandidates against live local NICs.',
    timeoutMs: 15000,
    async run(ctx) {
      const networkDir = path.join(ctx.workspaceRoot, 'network');
      const filesToScan = [];
      for (const entry of fs.readdirSync(networkDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.(js|mjs|py)$/.test(entry.name)) {
          filesToScan.push(path.join(networkDir, entry.name));
        }
      }
      const cppPath = path.join(networkDir, 'native', 'win_net_native.cpp');
      if (fs.existsSync(cppPath)) filesToScan.push(cppPath);

      const forbiddenPattern =
        /(curl|ipify|icanhazip|ifconfig\.me|ipinfo\.io|checkip|8\.8\.8\.8|1\.1\.1\.1|223\.5\.5\.5)/i;
      for (const filePath of filesToScan) {
        const content = fs.readFileSync(filePath, 'utf8');
        ctx.assert.equal(
          forbiddenPattern.test(content),
          false,
          `Forbidden external probe pattern found in ${filePath}`
        );
      }

      const validNics = listValidCampusNics();
      ctx.assert.ok(validNics.length >= 1);
      const primary = validNics[0];

      const onLinkSafety = checkRouteSafety(primary.ipv4, {
        validNics,
        bestRouteFn: getBestRoute,
      });
      ctx.assert.equal(onLinkSafety.blocked, false);
      ctx.assert.equal(onLinkSafety.safe, true);
      ctx.assert.equal(onLinkSafety.requiresUnicastPin, false);

      const crossSubnetSafety = checkRouteSafety('10.21.40.10', {
        validNics,
        bestRouteFn: getBestRoute,
      });
      ctx.assert.equal(crossSubnetSafety.blocked, false);
      const hasMeta = (await ctx.env.getDefaultIpv4Routes()).some((r) =>
        ctx.env.isIpv4InCidr(r.nextHop, '198.18.0.0', 15)
      );
      if (hasMeta) {
        ctx.assert.equal(crossSubnetSafety.requiresUnicastPin, true);
        ctx.assert.equal(crossSubnetSafety.pinnedResolvesPhysical, true);
      }

      const filtered = filterTransportCandidates([
        { ip: primary.ipv4, kind: primary.kind },
        { ip: '198.18.0.1', kind: 'meta' },
        { ip: '169.254.1.10', kind: 'apipa' },
      ]);
      ctx.assert.equal(filtered.accepted.length, 1);
      ctx.assert.equal(filtered.accepted[0].ip, primary.ipv4);
      ctx.assert.equal(filtered.rejected.length, 2);
    },
  },
];
