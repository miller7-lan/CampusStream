import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  createUdpProbeEchoHandler,
  probeAndSelectBestEndpoint,
} from '../../network/endpoint_racer.js';
import { generateLanLeafCert, generateRootCa } from '../../network/tls_ca.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINT_RACER_URL = pathToFileURL(path.resolve(__dirname, '../../network/endpoint_racer.js')).href;
const TLS_CA_URL = pathToFileURL(path.resolve(__dirname, '../../network/tls_ca.js')).href;

describe('endpoint_racer', () => {
  let ca;
  let leaf;
  let wrongLeaf;

  before(() => {
    ca = generateRootCa();
    leaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
    wrongLeaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
  });

  it('rejects Meta TUN and APIPA endpoints prior to probing', async () => {
    const res = await probeAndSelectBestEndpoint(
      [
        { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, linkSpeedMbps: 100000, kind: 'ethernet' },
        { ip: '169.254.72.2', httpsPort: 48443, udpPort: 48444, ifIndex: 26, linkSpeedMbps: 1000, kind: 'ethernet' },
      ],
      { allowLoopback: true }
    );
    assert.equal(res.selected, null);
    assert.equal(res.rejected.length, 2);
    assert.deepEqual(
      res.rejected.map((r) => r.reason),
      ['REJECTED_META_TUN', 'REJECTED_APIPA']
    );
  });

  it('races healthy endpoint vs blackhole and ranks throughput mode by linkSpeedMbps', async () => {
    const tlsSrv1 = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
    const tlsSrv2 = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
    const udpSrv1 = dgram.createSocket('udp4');
    const udpSrv2 = dgram.createSocket('udp4');
    const silentTcp = net.createServer(() => {}); // accepts TCP or stays stalled? Let's use unaccepted or blackhole port

    await Promise.all([
      new Promise((r) => tlsSrv1.listen(0, '127.0.0.1', r)),
      new Promise((r) => tlsSrv2.listen(0, '127.0.0.1', r)),
      new Promise((r) => udpSrv1.bind(0, '127.0.0.1', r)),
      new Promise((r) => udpSrv2.bind(0, '127.0.0.1', r)),
      new Promise((r) => silentTcp.listen(0, '127.0.0.1', r)),
    ]);

    createUdpProbeEchoHandler(udpSrv1);
    createUdpProbeEchoHandler(udpSrv2);

    try {
      const deadPort = silentTcp.address().port;
      await new Promise((r) => silentTcp.close(r)); // guaranteed ECONNREFUSED port

      const endpoints = [
        { ip: '127.0.0.1', httpsPort: deadPort, udpPort: deadPort, ifIndex: 99, linkSpeedMbps: 1000, kind: 'ethernet' },
        { ip: '127.0.0.1', httpsPort: tlsSrv1.address().port, udpPort: udpSrv1.address().port, ifIndex: 8, linkSpeedMbps: 100, kind: 'ethernet' },
        { ip: '127.0.0.1', httpsPort: tlsSrv2.address().port, udpPort: udpSrv2.address().port, ifIndex: 9, linkSpeedMbps: 258, kind: 'wifi' },
      ];

      const throughputRes = await probeAndSelectBestEndpoint(endpoints, {
        expectedCertSha256: leaf.certSha256,
        allowLoopback: true,
        mode: 'throughput',
        timeoutMs: 1000,
        udpTimeoutMs: 400,
        settleWindowMs: 250,
        staggerMs: 20,
      });

      assert.ok(throughputRes.selected);
      assert.equal(throughputRes.selected.endpoint.ifIndex, 9);
      assert.equal(throughputRes.selected.transportMode, 'udp+wss');
      assert.equal(throughputRes.selected.diagnosis, 'OK');
    } finally {
      tlsSrv1.closeAllConnections?.();
      tlsSrv2.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => tlsSrv1.close(r)),
        new Promise((r) => tlsSrv2.close(r)),
        new Promise((r) => udpSrv1.close(r)),
        new Promise((r) => udpSrv2.close(r)),
      ]);
    }
  });

  it('diagnoses TCP_REACHABLE_UDP_BLOCKED (wss_only) and prefers udp+wss over wss_only', async () => {
    const tlsOnlySrv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
    const tlsBothSrv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
    const udpBothSrv = dgram.createSocket('udp4');
    const udpSilentSrv = dgram.createSocket('udp4'); // binds UDP port but never replies (simulates UDP ACL drop)

    await Promise.all([
      new Promise((r) => tlsOnlySrv.listen(0, '127.0.0.1', r)),
      new Promise((r) => tlsBothSrv.listen(0, '127.0.0.1', r)),
      new Promise((r) => udpBothSrv.bind(0, '127.0.0.1', r)),
      new Promise((r) => udpSilentSrv.bind(0, '127.0.0.1', r)),
    ]);
    createUdpProbeEchoHandler(udpBothSrv);

    try {
      const resWssOnly = await probeAndSelectBestEndpoint(
        [{ ip: '127.0.0.1', httpsPort: tlsOnlySrv.address().port, udpPort: udpSilentSrv.address().port, ifIndex: 8, linkSpeedMbps: 1000, kind: 'ethernet' }],
        { expectedCertSha256: leaf.certSha256, allowLoopback: true, udpTimeoutMs: 120, settleWindowMs: 150 }
      );
      assert.equal(resWssOnly.selected.transportMode, 'wss_only');
      assert.equal(resWssOnly.selected.diagnosis, 'TCP_REACHABLE_UDP_BLOCKED');

      const resMixed = await probeAndSelectBestEndpoint(
        [
          { ip: '127.0.0.1', httpsPort: tlsOnlySrv.address().port, udpPort: udpSilentSrv.address().port, ifIndex: 8, linkSpeedMbps: 1000, kind: 'ethernet' },
          { ip: '127.0.0.1', httpsPort: tlsBothSrv.address().port, udpPort: udpBothSrv.address().port, ifIndex: 9, linkSpeedMbps: 100, kind: 'wifi' },
        ],
        { expectedCertSha256: leaf.certSha256, allowLoopback: true, udpTimeoutMs: 150, settleWindowMs: 250, staggerMs: 10 }
      );
      assert.equal(resMixed.selected.endpoint.ifIndex, 9);
      assert.equal(resMixed.selected.transportMode, 'udp+wss');
    } finally {
      tlsOnlySrv.closeAllConnections?.();
      tlsBothSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => tlsOnlySrv.close(r)),
        new Promise((r) => tlsBothSrv.close(r)),
        new Promise((r) => udpBothSrv.close(r)),
        new Promise((r) => udpSilentSrv.close(r)),
      ]);
    }
  });

  it('rejects endpoints with CERT_MISMATCH when TLS fingerprint differs', async () => {
    const tlsSrv = https.createServer({ key: wrongLeaf.keyPem, cert: wrongLeaf.certPem });
    const udpSilentSrv = dgram.createSocket('udp4');
    await Promise.all([
      new Promise((r) => tlsSrv.listen(0, '127.0.0.1', r)),
      new Promise((r) => udpSilentSrv.bind(0, '127.0.0.1', r)),
    ]);

    try {
      const res = await probeAndSelectBestEndpoint(
        [{ ip: '127.0.0.1', httpsPort: tlsSrv.address().port, udpPort: udpSilentSrv.address().port, ifIndex: 8, linkSpeedMbps: 100 }],
        { expectedCertSha256: leaf.certSha256, allowLoopback: true, udpTimeoutMs: 100 }
      );
      assert.equal(res.selected, null);
      assert.equal(res.diagnostics.hasCertMismatch, true);
      assert.equal(res.ranked[0].diagnosis, 'CERT_MISMATCH');
    } finally {
      tlsSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => tlsSrv.close(r)),
        new Promise((r) => udpSilentSrv.close(r)),
      ]);
    }
  });

  it('handles unpinned UDP bind EADDRNOTAVAIL cleanly without crashing Node', async () => {
    const res = await probeAndSelectBestEndpoint(
      [{ ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 77, linkSpeedMbps: 100 }],
      {
        allowLoopback: true,
        pinByIfIndex: false,
        localAddressByIfIndex: { 77: { ifIndex: 77, ipv4: '10.255.255.254' } },
        timeoutMs: 200,
        udpTimeoutMs: 200,
      }
    );
    assert.equal(res.selected, null);
    assert.equal(res.ranked[0].reachable, false);
    assert.equal(res.ranked[0].udp.ok, false);
    assert.equal(res.ranked[0].udp.errorCode, 'EADDRNOTAVAIL');
  });

  it('standalone child process with no keepalive resolves cleanly when endpoint 0 fails fast (CERT_MISMATCH or EADDRNOTAVAIL) and endpoint 1 is healthy', async () => {
    const certMismatchScript = `
      import https from 'node:https';
      import dgram from 'node:dgram';
      import { generateRootCa, generateLanLeafCert } from ${JSON.stringify(TLS_CA_URL)};
      import { createUdpProbeEchoHandler, probeAndSelectBestEndpoint } from ${JSON.stringify(ENDPOINT_RACER_URL)};
      const ca = generateRootCa();
      const leaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
      const wrong = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
      const wrongSrv = https.createServer({ key: wrong.keyPem, cert: wrong.certPem });
      const okSrv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
      const udpSrv = dgram.createSocket('udp4');
      await Promise.all([
        new Promise((r) => wrongSrv.listen(0, '127.0.0.1', r)),
        new Promise((r) => okSrv.listen(0, '127.0.0.1', r)),
        new Promise((r) => udpSrv.bind(0, '127.0.0.1', r)),
      ]);
      createUdpProbeEchoHandler(udpSrv);
      wrongSrv.unref();
      okSrv.unref();
      udpSrv.unref();
      const res = await probeAndSelectBestEndpoint([
        { ip: '127.0.0.1', httpsPort: wrongSrv.address().port, udpPort: 0, ifIndex: 8, linkSpeedMbps: 100 },
        { ip: '127.0.0.1', httpsPort: okSrv.address().port, udpPort: udpSrv.address().port, ifIndex: 9, linkSpeedMbps: 229 },
      ], { expectedCertSha256: leaf.certSha256, allowLoopback: true });
      console.log(JSON.stringify({ ifIndex: res.selected?.endpoint?.ifIndex, diagnosis: res.selected?.diagnosis }));
    `;

    const eaddrnotavailScript = `
      import https from 'node:https';
      import dgram from 'node:dgram';
      import { generateRootCa, generateLanLeafCert } from ${JSON.stringify(TLS_CA_URL)};
      import { createUdpProbeEchoHandler, probeAndSelectBestEndpoint } from ${JSON.stringify(ENDPOINT_RACER_URL)};
      const ca = generateRootCa();
      const leaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
      const okSrv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem });
      const udpSrv = dgram.createSocket('udp4');
      await Promise.all([
        new Promise((r) => okSrv.listen(0, '127.0.0.1', r)),
        new Promise((r) => udpSrv.bind(0, '127.0.0.1', r)),
      ]);
      createUdpProbeEchoHandler(udpSrv);
      okSrv.unref();
      udpSrv.unref();
      const res = await probeAndSelectBestEndpoint([
        { ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 8, linkSpeedMbps: 100 },
        { ip: '127.0.0.1', httpsPort: okSrv.address().port, udpPort: udpSrv.address().port, ifIndex: 9, linkSpeedMbps: 229 },
      ], {
        expectedCertSha256: leaf.certSha256,
        allowLoopback: true,
        pinByIfIndex: false,
        localAddressByIfIndex: {
          8: { ifIndex: 8, ipv4: '10.255.255.254' },
        },
        staggerMs: 40,
        timeoutMs: 250,
        udpTimeoutMs: 250,
      });
      console.log(JSON.stringify({ ifIndex: res.selected?.endpoint?.ifIndex, diagnosis: res.selected?.diagnosis }));
    `;

    for (const [label, script] of [
      ['CERT_MISMATCH', certMismatchScript],
      ['EADDRNOTAVAIL', eaddrnotavailScript],
    ]) {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', script],
        { timeout: 5000 }
      );
      assert.equal(stderr.includes('unsettled top-level await'), false, `${label} emitted unsettled top-level await warning`);
      const parsed = JSON.parse(stdout.trim());
      assert.equal(parsed.ifIndex, 9, `${label} failed to select endpoint 9`);
      assert.equal(parsed.diagnosis, 'OK', `${label} unexpected diagnosis`);
    }
  });
});
