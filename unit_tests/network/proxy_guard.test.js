import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { generateLanLeafCert, generateRootCa } from '../../network/tls_ca.js';
import {
  buildSanitizedProxyEnv,
  checkRouteSafety,
  createProxyAndRouteGuard,
  directFetch,
  filterTransportCandidates,
  inspectEnvProxy,
  inspectLocalProxyState,
  inspectWinInetProxy,
} from '../../network/proxy_guard.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_GUARD_URL = pathToFileURL(path.resolve(__dirname, '../../network/proxy_guard.js')).href;

describe('proxy_guard', () => {
  it('inspectWinInetProxy and inspectLocalProxyState detect missing campus overrides cleanly', () => {
    const okReg = () => [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7897',
      '    ProxyOverride    REG_SZ    localhost;127.*;192.168.*;10.*;172.16.*;<local>',
    ].join('\r\n');

    const ok = inspectWinInetProxy({ regQueryFn: okReg });
    assert.equal(ok.supported, true);
    assert.equal(ok.enabled, true);
    assert.equal(ok.proxyServer, '127.0.0.1:7897');
    assert.equal(ok.bypassesCampusCidrs, true);

    const badReg = () => [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7897',
      '    ProxyOverride    REG_SZ    localhost',
    ].join('\r\n');

    const state = inspectLocalProxyState({
      regQueryFn: badReg,
      env: { HTTP_PROXY: 'http://127.0.0.1:7897', NODE_USE_ENV_PROXY: '1' },
    });
    const codes = state.warnings.map((w) => w.code);
    assert.ok(codes.includes('WININET_PROXY_ENABLED_MISSING_CAMPUS_OVERRIDE'));
    assert.ok(codes.includes('NODE_USE_ENV_PROXY_ACTIVE'));
    assert.ok(codes.includes('ENV_PROXY_WITHOUT_CAMPUS_NO_PROXY'));
  });

  it('buildSanitizedProxyEnv supports strip and augment modes with exact campus targets', () => {
    const base = {
      PATH: 'C:\\Windows',
      HTTP_PROXY: 'http://127.0.0.1:7897',
      http_proxy: 'http://127.0.0.1:7897',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      ALL_PROXY: 'socks5://127.0.0.1:7897',
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: 'corp.internal',
    };

    const stripped = buildSanitizedProxyEnv(base, ['10.21.35.181', '10.21.161.63']);
    assert.equal(stripped.HTTP_PROXY, undefined);
    assert.equal(stripped.http_proxy, undefined);
    assert.equal(stripped.HTTPS_PROXY, undefined);
    assert.equal(stripped.ALL_PROXY, undefined);
    assert.equal(stripped.NODE_USE_ENV_PROXY, '0');
    assert.ok(stripped.NO_PROXY.includes('10.21.35.181'));
    assert.ok(stripped.NO_PROXY.includes('10.0.0.0/8'));
    assert.equal(stripped.no_proxy, stripped.NO_PROXY);

    const augmented = buildSanitizedProxyEnv(base, ['10.21.35.181'], { mode: 'augment' });
    assert.equal(augmented.HTTP_PROXY, 'http://127.0.0.1:7897');
    assert.ok(augmented.NO_PROXY.includes('corp.internal'));
    assert.ok(augmented.NO_PROXY.includes('10.21.35.181'));
    assert.equal(inspectEnvProxy(base).hasProxyVars, true);
  });

  it('directFetch bypasses NODE_USE_ENV_PROXY=1 + HTTP_PROXY and blocks TUN/APIPA/public targets', async () => {
    let proxyHits = 0;
    const proxySrv = http.createServer((req, res) => {
      proxyHits += 1;
      res.writeHead(502);
      res.end('PROXY_SHOULD_NOT_BE_HIT');
    });
    const targetSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });

    await Promise.all([
      new Promise((r) => proxySrv.listen(0, '127.0.0.1', r)),
      new Promise((r) => targetSrv.listen(0, '127.0.0.1', r)),
    ]);

    try {
      const targetUrl = `http://127.0.0.1:${targetSrv.address().port}/ping`;
      const proxyUrl = `http://127.0.0.1:${proxySrv.address().port}`;

      // Run in fresh child process with NODE_USE_ENV_PROXY=1 & HTTP_PROXY set before boot
      const script = `
        import { directFetch } from ${JSON.stringify(PROXY_GUARD_URL)};
        const r = await directFetch(${JSON.stringify(targetUrl)});
        console.log(JSON.stringify(await r.json()));
      `;
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          NO_PROXY: '',
        },
        timeout: 4000,
      });
      assert.deepEqual(JSON.parse(stdout.trim()), { direct: true });
      assert.equal(proxyHits, 0);

      for (const badUrl of ['http://198.18.0.1:48443/', 'http://169.254.1.1:48443/', 'http://8.8.8.8/']) {
        await assert.rejects(() => directFetch(badUrl), (err) => err.code === 'ERR_DISALLOWED_ROUTE');
      }
    } finally {
      proxySrv.closeAllConnections?.();
      targetSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => proxySrv.close(r)),
        new Promise((r) => targetSrv.close(r)),
      ]);
    }
  });

  it('filterTransportCandidates rejects Meta, APIPA, CGNAT, virtual adapters, and WAN relays by default', () => {
    const res = filterTransportCandidates([
      { ip: '10.21.35.181', kind: 'ethernet' },
      { ip: '10.21.161.63', kind: 'wifi' },
      { ip: '198.18.0.1', kind: 'ethernet' },
      { ip: '169.254.72.2', kind: 'ethernet' },
      { ip: '100.64.1.1', kind: 'ethernet' },
      { ip: '127.0.0.1', kind: 'loopback' },
      { ip: '10.99.1.5', description: 'Sangfor aTrust VNIC', hardwareInterface: false },
      { ip: '203.0.113.5', type: 'relay', isRelay: true },
    ]);

    assert.equal(res.accepted.length, 2);
    assert.deepEqual(
      res.rejected.map((r) => r.reason),
      ['META_TUN_CIDR', 'APIPA_CIDR', 'CGNAT', 'LOOPBACK', 'VIRTUAL_ADAPTER', 'WAN_RELAY_BLOCKED']
    );
  });

  it('checkRouteSafety distinguishes on-link physical vs cross-subnet Meta TUN hijack and pinned resolution', () => {
    const validNics = [
      { ifIndex: 8, name: '以太网', ipv4: '10.21.35.181', prefixLen: 24, subnet: '10.21.35.0/24', gateway: '10.21.35.254' },
      { ifIndex: 9, name: 'WLAN 4', ipv4: '10.21.161.63', prefixLen: 21, subnet: '10.21.160.0/21', gateway: '10.21.167.254' },
    ];

    const mockBestRoute = (_dest, ifIdx) => {
      if (ifIdx === 0) {
        return { status: 0, ifIndex: 63, srcIp: '198.18.0.1', nextHop: '198.18.0.2', metric: 0 };
      }
      return { status: 0, ifIndex: 8, srcIp: '10.21.35.181', nextHop: '10.21.35.254', metric: 0 };
    };

    const guard = createProxyAndRouteGuard({ validNics });

    const onLink = guard.checkRouteSafety('10.21.35.99');
    assert.equal(onLink.safe, true);
    assert.equal(onLink.mode, 'ON_LINK_PHYSICAL');
    assert.equal(onLink.requiresUnicastPin, false);

    const cross = checkRouteSafety('10.21.40.10', { validNics, bestRouteFn: mockBestRoute });
    assert.equal(cross.safe, false);
    assert.equal(cross.hijackedByTun, true);
    assert.equal(cross.requiresUnicastPin, true);
    assert.equal(cross.recommendedNic.ifIndex, 8);
    assert.equal(cross.pinnedResolvesPhysical, true);

    const blocked = guard.checkRouteSafety('198.18.0.1');
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.reason, 'DISALLOWED_TARGET_IP');
  });

  it('enforces TLS verification by default and supports certSha256-only pinning + Hyper-V filtering', async () => {
    const ca = generateRootCa();
    const leaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
    const otherLeaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });
    const wrongSanLeaf = generateLanLeafCert({
      caKeyPem: ca.caKeyPem,
      caCertPem: ca.caCertPem,
      ips: ['10.21.35.181'],
      includeLoopback: false,
    });

    const srv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
      res.writeHead(200);
      res.end('PINNED_OK');
    });
    const wrongSanSrv = https.createServer({ key: wrongSanLeaf.keyPem, cert: wrongSanLeaf.certPem }, (_req, res) => {
      res.writeHead(200);
      res.end('BAD_SAN');
    });

    await Promise.all([
      new Promise((r) => srv.listen(0, '127.0.0.1', r)),
      new Promise((r) => wrongSanSrv.listen(0, '127.0.0.1', r)),
    ]);

    try {
      const url = `https://127.0.0.1:${srv.address().port}/`;
      const wrongSanUrl = `https://127.0.0.1:${wrongSanSrv.address().port}/`;

      // Default without caPem/certSha256 MUST reject untrusted cert
      await assert.rejects(
        () => directFetch(url),
        (err) => err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN'
      );

      // Explicit allowInsecure: true opt-in succeeds
      const insecureRes = await directFetch(url, { allowInsecure: true });
      assert.equal(await insecureRes.text(), 'PINNED_OK');

      // certSha256-only (no caPem) succeeds on matching cert + SAN (unpinned and ifIndex-pinned)
      const shaRes = await directFetch(url, { certSha256: leaf.certSha256 });
      assert.equal(await shaRes.text(), 'PINNED_OK');
      const shaPinnedRes = await directFetch(url, { certSha256: leaf.certSha256, ifIndex: 1, localIpv4: '127.0.0.1' });
      assert.equal(await shaPinnedRes.text(), 'PINNED_OK');

      // certSha256 mismatch rejects with CERT_MISMATCH
      await assert.rejects(
        () => directFetch(url, { certSha256: otherLeaf.certSha256 }),
        (err) => err.code === 'CERT_MISMATCH'
      );
      await assert.rejects(
        () => directFetch(url, { certSha256: otherLeaf.certSha256, ifIndex: 1, localIpv4: '127.0.0.1' }),
        (err) => err.code === 'CERT_MISMATCH'
      );

      // certSha256 match with SAN mismatch rejects with ERR_TLS_CERT_ALTNAME_INVALID
      await assert.rejects(
        () => directFetch(wrongSanUrl, { certSha256: wrongSanLeaf.certSha256 }),
        (err) => err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      );
    } finally {
      srv.closeAllConnections?.();
      wrongSanSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => srv.close(r)),
        new Promise((r) => wrongSanSrv.close(r)),
      ]);
    }

    const fc = filterTransportCandidates([
      { ip: '10.21.35.181', description: 'Realtek PCIe GbE Family Controller' },
      { ip: '172.20.10.1', description: 'Hyper-V Virtual Ethernet Adapter' },
      { ip: '192.168.56.1', name: 'VirtualBox Host-Only Ethernet Adapter' },
      { ip: '192.168.100.1', description: 'VMware Virtual Ethernet Adapter' },
    ]);
    assert.equal(fc.accepted.length, 1);
    assert.deepEqual(
      fc.rejected.map((r) => r.reason),
      ['VIRTUAL_ADAPTER', 'VIRTUAL_ADAPTER', 'VIRTUAL_ADAPTER']
    );
  });

  it('directFetch with certSha256-only pinning rejects stalled TLS handshake with ERR_TIMEOUT or AbortError (unpinned & pinned)', async () => {
    const sockets = new Set();
    const stalledSrv = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise((r) => stalledSrv.listen(0, '127.0.0.1', r));

    const stalledUrl = `https://127.0.0.1:${stalledSrv.address().port}/ping`;
    const fakeSha = 'ab'.repeat(32);

    try {
      // Unpinned certSha256-only stalled TLS handshake must fail fast with ERR_TIMEOUT
      const t0 = Date.now();
      await assert.rejects(
        () => directFetch(stalledUrl, { certSha256: fakeSha, timeoutMs: 100 }),
        (err) => err.code === 'ERR_TIMEOUT'
      );
      assert.ok(Date.now() - t0 < 500, 'unpinned stalled TLS timeout took too long');

      // Pinned certSha256-only stalled TLS handshake must fail fast with ERR_TIMEOUT
      const t1 = Date.now();
      await assert.rejects(
        () => directFetch(stalledUrl, { certSha256: fakeSha, ifIndex: 1, localIpv4: '127.0.0.1', timeoutMs: 100 }),
        (err) => err.code === 'ERR_TIMEOUT'
      );
      assert.ok(Date.now() - t1 < 500, 'pinned stalled TLS timeout took too long');

      // AbortController abort during stalled TLS handshake (unpinned and pinned)
      for (const extraOpts of [{}, { ifIndex: 1, localIpv4: '127.0.0.1' }]) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 40);
        const tAbort = Date.now();
        try {
          await assert.rejects(
            () => directFetch(stalledUrl, { certSha256: fakeSha, timeoutMs: 5000, signal: ac.signal, ...extraOpts }),
            (err) => err.name === 'AbortError'
          );
          assert.ok(Date.now() - tAbort < 500, 'aborted stalled TLS took too long');
        } finally {
          clearTimeout(timer);
        }
      }

      // AbortController abort while connectPinnedTcpFn is still in-flight destroys late-resolved stream
      let lateStreamDestroyed = false;
      let resolveConnect;
      const pendingConnect = () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        });
      const acPending = new AbortController();
      setTimeout(() => acPending.abort(), 30);
      await assert.rejects(
        () =>
          directFetch(stalledUrl, {
            certSha256: fakeSha,
            ifIndex: 1,
            localIpv4: '127.0.0.1',
            timeoutMs: 5000,
            signal: acPending.signal,
            connectPinnedTcpFn: pendingConnect,
          }),
        (err) => err.name === 'AbortError'
      );
      resolveConnect({
        on() {},
        destroy() {
          lateStreamDestroyed = true;
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(lateStreamDestroyed, true);
    } finally {
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise((r) => stalledSrv.close(r));
    }
  });
});
