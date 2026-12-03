import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createRootCaDownloadHandler,
  ensureLanCerts,
  generateLanLeafCert,
  generateRootCa,
  getCaTrustInstructions,
  getCertSha256,
  getRootCaDownloadPayload,
  parseCertSanIps,
} from '../../network/tls_ca.js';

describe('tls_ca', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-tls-ca-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('generates valid Root CA and LAN leaf cert with matching AKI/SKI chain', () => {
    const ca = generateRootCa();
    const x509Ca = new crypto.X509Certificate(ca.caCertPem);
    assert.equal(x509Ca.ca, true);

    const leaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['10.21.35.181', '10.21.161.63'],
    });
    const x509Leaf = new crypto.X509Certificate(leaf.certPem);
    assert.equal(x509Leaf.ca, false);
    assert.equal(x509Leaf.checkIssued(x509Ca), true);
    assert.equal(x509Leaf.verify(x509Ca.publicKey), true);

    assert.equal(x509Leaf.checkIP('10.21.35.181'), '10.21.35.181');
    assert.equal(x509Leaf.checkIP('10.21.161.63'), '10.21.161.63');
    assert.equal(x509Leaf.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(x509Leaf.checkIP('198.18.0.1'), undefined);
    assert.equal(x509Leaf.checkHost('localhost'), 'localhost');

    assert.deepEqual(parseCertSanIps(leaf.certPem), ['10.21.161.63', '10.21.35.181', '127.0.0.1']);
    assert.equal(getCertSha256(leaf.certPem).lower, leaf.certSha256);

    assert.throws(
      () =>
        generateLanLeafCert({
          caKeyPem: ca.caKeyPem,
          caCertPem: ca.caCertPem,
          ips: ['198.18.0.1'],
        }),
      (err) => err.code === 'ERR_DISALLOWED_SAN_IP'
    );
  });

  it('completes real https + wss:// handshakes when trusted and rejects untrusted/SAN-mismatch', async () => {
    const ca = generateRootCa();
    const leaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['10.21.35.181', '127.0.0.1'],
    });

    const server = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('HTTPS_TLS_OK');
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (msg) => ws.send(`ECHO:${msg}`));
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      // Trusted HTTPS
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          `https://127.0.0.1:${port}/`,
          { ca: ca.caCertPem, servername: 'localhost', checkServerIdentity: (_s, cert) => tls.checkServerIdentity('127.0.0.1', cert), agent: false },
          (res) => {
            let out = '';
            res.on('data', (d) => (out += d));
            res.on('end', () => resolve({ status: res.statusCode, out }));
          }
        );
        req.on('error', reject);
      });
      assert.deepEqual(body, { status: 200, out: 'HTTPS_TLS_OK' });

      // Untrusted HTTPS (no CA)
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const req = https.get(`https://127.0.0.1:${port}/`, { servername: 'localhost', agent: false }, resolve);
            req.on('error', reject);
          }),
        (err) => err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN'
      );

      // SAN mismatch check
      const x509Leaf = new crypto.X509Certificate(leaf.certPem);
      const sanErr = tls.checkServerIdentity('198.18.0.1', {
        subject: { CN: 'CampusStream LAN Host' },
        subjectaltname: x509Leaf.subjectAltName,
      });
      assert.equal(sanErr.code, 'ERR_TLS_CERT_ALTNAME_INVALID');

      // Trusted wss://
      const wsMsg = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${port}/`, {
          ca: ca.caCertPem,
          servername: 'localhost',
          checkServerIdentity: (_s, cert) => tls.checkServerIdentity('127.0.0.1', cert),
        });
        ws.on('open', () => ws.send('ping'));
        ws.on('message', (data) => {
          ws.close();
          resolve(data.toString('utf8'));
        });
        ws.on('error', reject);
      });
      assert.equal(wsMsg, 'ECHO:ping');
    } finally {
      wss.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });

  it('ensureLanCerts is idempotent and selectively regenerates leaf when SAN IPs change', () => {
    const certDir = path.join(tmpDir, 'certs');
    const first = ensureLanCerts(['10.21.35.181', '10.21.161.63'], certDir);
    assert.equal(first.caRegenerated, true);
    assert.equal(first.leafRegenerated, true);

    const second = ensureLanCerts(['10.21.161.63', '10.21.35.181'], certDir);
    assert.equal(second.caRegenerated, false);
    assert.equal(second.leafRegenerated, false);
    assert.equal(second.caCertPem, first.caCertPem);
    assert.equal(second.certPem, first.certPem);

    const third = ensureLanCerts(['10.21.35.181', '10.21.161.63', '10.21.35.199'], certDir);
    assert.equal(third.caRegenerated, false);
    assert.equal(third.leafRegenerated, true);
    assert.equal(third.caCertPem, first.caCertPem);
    assert.notEqual(third.certPem, first.certPem);
    assert.deepEqual(third.sanIps, ['10.21.161.63', '10.21.35.181', '10.21.35.199', '127.0.0.1']);

    const fourth = ensureLanCerts(['10.21.35.181', '10.21.161.63', '10.21.35.199'], certDir, {
      dnsNames: ['localhost', 'campus-host.local'],
    });
    assert.equal(fourth.caRegenerated, false);
    assert.equal(fourth.leafRegenerated, true);
    assert.equal(fourth.caCertPem, first.caCertPem);
    assert.deepEqual(fourth.sanDns, ['campus-host.local', 'localhost']);
  });

  it('serves Root CA .crt download payload and provides Windows/Android/iOS instructions', async () => {
    const ca = generateRootCa();
    const pemPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'pem' });
    assert.equal(pemPayload.contentType, 'application/x-x509-ca-cert');
    assert.ok(pemPayload.body.toString('utf8').includes('BEGIN CERTIFICATE'));

    const derPayload = getRootCaDownloadPayload(ca.caCertPem, { format: 'der' });
    assert.equal(derPayload.body[0], 0x30); // ASN.1 SEQUENCE

    const srv = http.createServer(createRootCaDownloadHandler(() => ca.caCertPem));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${srv.address().port}/ca.crt`, resolve).on('error', reject);
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'], 'application/x-x509-ca-cert');
      res.resume();
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }

    const guide = getCaTrustInstructions({ downloadUrl: 'https://10.21.35.181:48443/ca.crt', sha256: ca.fingerprint256Lower });
    assert.ok(guide.windows.some((s) => s.includes('certutil')));
    assert.ok(guide.android.length >= 2);
    assert.ok(guide.ios.some((s) => s.includes('Certificate Trust Settings')));
  });
});
