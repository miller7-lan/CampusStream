import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

import {
  buildUdpProbePacket,
  classifyNics,
  connectPinnedTcp,
  createMdnsService,
  createPinnedUdpSocket,
  createProxyAndRouteGuard,
  createRendezvousServer,
  createUdpProbeEchoHandler,
  decodeMdnsPacket,
  directFetch,
  ensureLanCerts,
  pinSocketToInterface,
  probeAndSelectBestEndpoint,
  registerHost,
  unregisterHost,
} from '../../network/index.js';
import { AuthManager } from '../../transport/auth.js';
import { TelemetryTracker, parseOptionalBigIntUs } from '../../transport/clock_sync.js';
import { createHostDaemon } from '../../transport/host_daemon.js';
import { HostAgentBridge } from '../../transport/ipc_bridge.js';
import {
  CrpcStreamParser,
  UdpFrameReassembler,
  encodeCrAudioPacket,
  encodeCrVideoPacket,
  encodeUdpHello,
  encodeUdpInput,
  encodeUdpKeepalive,
  packCrpcFrame,
} from '../../transport/protocol.js';
import { UdpMediaServer } from '../../transport/udp_media.js';
import { WssClientSession, WssMediaHub } from '../../transport/ws_media.js';
import { consumeStdoutReadyLines } from '../../benchmarks/lib/client_harness.js';

const execFileAsync = promisify(execFile);
const SAMPLE_SHA = crypto.createHash('sha256').update('t5-cert').digest('hex');

function sendRawTlsHttp(host, port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      sock.write(rawRequest);
    });
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      data += chunk;
    });
    sock.on('end', () => resolve(data));
    sock.on('close', () => resolve(data));
    sock.on('error', (err) => {
      if (data) resolve(data);
      else reject(err);
    });
    setTimeout(() => {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(data);
    }, 3000);
  });
}

describe('Tier 5 Adversarial Hardening: Network, Transport, Benchmarks, Super-Screen', () => {
  it('T5-01 (GAP-01, GAP-14): host_daemon survives malformed HTTP & WS upgrade URLs with HTTP 400', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-daemon-url-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    try {
      const info = await daemon.start();

      // 1. Malformed normal HTTP request URL -> 400 ERR_BAD_URL (never 500)
      const badHttp = await sendRawTlsHttp(
        '127.0.0.1',
        info.httpsPort,
        'GET http://[bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
      );
      assert.match(badHttp, /^HTTP\/1\.1 400 /);
      assert.match(badHttp, /ERR_BAD_URL/);

      // 2. Malformed WebSocket upgrade URL -> 400 without crashing daemon
      const badUpgrade = await sendRawTlsHttp(
        '127.0.0.1',
        info.httpsPort,
        'GET http://[bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
      assert.match(badUpgrade, /^HTTP\/1\.1 400 Bad Request/);

      // 3. Subsequent /healthz still returns 200 { ok: true }
      const healthRes = await directFetch(`https://127.0.0.1:${info.httpsPort}/healthz`, {
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(healthRes.status, 200);
      assert.deepEqual((await healthRes.json()).ok, true);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-02 (GAP-02): static mount blocks NTFS junction escapes and ::$DATA ADS with 403 ERR_FORBIDDEN_PATH', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-static-'));
    const certDir = path.join(tmpDir, 'certs');
    const staticDir = path.join(tmpDir, 'static');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(staticDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>ok</html>', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_JUNCTION', 'utf8');
    fs.symlinkSync(outsideDir, path.join(staticDir, 'escape_dir'), 'junction');

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
      staticMounts: [{ prefix: '/static', dir: staticDir, indexFile: 'index.html' }],
    });

    try {
      const info = await daemon.start();
      const base = `https://127.0.0.1:${info.httpsPort}`;

      const okRes = await directFetch(`${base}/static/index.html`, { allowLoopback: true, allowInsecure: true });
      assert.equal(okRes.status, 200);

      const symRes = await directFetch(`${base}/static/escape_dir/secret.txt`, {
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(symRes.status, 403);
      assert.equal((await symRes.json()).error, 'ERR_FORBIDDEN_PATH');

      const adsRes = await directFetch(`${base}/static/index.html::$DATA`, {
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(adsRes.status, 403);
      assert.equal((await adsRes.json()).error, 'ERR_FORBIDDEN_PATH');
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('T5-03 (GAP-07): host_daemon returns HTTP 413 cleanly without ECONNRESET on >1 MiB bodies (Content-Length & chunked)', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-daemon-413-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    try {
      const info = await daemon.start();
      const bigBody = JSON.stringify({ pin: '112233', pad: 'x'.repeat(1.2 * 1024 * 1024) });

      // 1. With Content-Length header
      const clRes = await directFetch(`https://127.0.0.1:${info.httpsPort}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigBody,
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(clRes.status, 413);
      const clJson = await clRes.json();
      assert.equal(clJson.ok, false);

      // 2. Chunked Transfer-Encoding (no Content-Length)
      const chunkedRes = await new Promise((resolve, reject) => {
        const req = https.request(
          {
            host: '127.0.0.1',
            port: info.httpsPort,
            path: '/api/auth/login',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
          }
        );
        req.on('error', reject);
        req.write(bigBody.slice(0, 512 * 1024));
        req.end(bigBody.slice(512 * 1024));
      });
      assert.equal(chunkedRes.status, 413);
      assert.equal(JSON.parse(chunkedRes.body).ok, false);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-04 (GAP-04): revoked and expired sessions stop receiving UDP & WSS media immediately', async () => {
    let nowMs = 1_000_000;
    const auth = new AuthManager({ pin: '123456', sessionTtlMs: 1000, nowFn: () => nowMs });
    const login1 = auth.authenticatePin('123456', '127.0.0.1');
    const login2 = auth.authenticatePin('123456', '127.0.0.1');
    assert.equal(login1.ok, true);
    assert.equal(login2.ok, true);

    const loopbackNic = { ifIndex: 1, name: 'Loopback', ipv4: '127.0.0.1', kind: 'loopback', linkSpeedMbps: 10000 };
    const udpServer = new UdpMediaServer({
      nics: [loopbackNic],
      port: 0,
      authManager: auth,
      allowLoopback: true,
    });
    const wssHub = new WssMediaHub({ authManager: auth, authTimeoutMs: 0 });
    const httpSrv = http.createServer();
    wssHub.attachHttpServer(httpSrv);

    let wsClient1;
    let wsClient2;
    try {
      await udpServer.start();
      await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
      const port = httpSrv.address().port;

      const connectAndMark = (session) =>
        new Promise((resolve, reject) => {
          wssHub.once('clientConnected', (c) => {
            c.markAuthenticated(session, 'wss');
            resolve(c);
          });
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          ws.on('error', () => {});
          ws.once('error', reject);
        });

      const sessObj1 = await connectAndMark(login1.session);
      wsClient1 = sessObj1.ws;

      // Register UDP peer for token 1 via _onDatagram
      const entry = udpServer.sockets[0];
      udpServer._onDatagram(
        entry,
        encodeUdpHello({ token: login1.sessionToken, clientNonce: crypto.randomBytes(8) }),
        { address: '127.0.0.1', port: 49999 }
      );
      assert.equal(udpServer.getPeers().length, 1);
      assert.equal(wssHub.authenticatedClients.length, 1);

      const pkt = encodeCrVideoPacket({
        seq: 1,
        width: 1280,
        height: 720,
        fps: 30,
        presetId: 'smooth',
        isKeyframe: true,
        payload: Buffer.alloc(64, 1),
      });

      // Revoke token 1 -> UDP peers and WSS clients immediately drop to 0
      auth.revokeToken(login1.sessionToken);
      assert.equal(udpServer.getPeers().length, 0);
      assert.deepEqual(udpServer.broadcastCrPacket(pkt, { isKeyframe: true }), []);
      assert.equal(wssHub.broadcastVideo(pkt, { isKeyframe: true }), 0);
      assert.equal(wssHub.authenticatedClients.length, 0);

      // Token 2 expires via TTL clock advance -> stopped cleanly as well
      const sessObj2 = await connectAndMark(login2.session);
      wsClient2 = sessObj2.ws;
      udpServer._onDatagram(
        entry,
        encodeUdpHello({ token: login2.sessionToken, clientNonce: crypto.randomBytes(8) }),
        { address: '127.0.0.1', port: 50000 }
      );
      assert.equal(udpServer.getPeers().length, 1);
      assert.equal(wssHub.authenticatedClients.length, 1);

      nowMs += 1500;
      assert.equal(udpServer.getPeers().length, 0);
      assert.deepEqual(udpServer.broadcastCrPacket(pkt, { isKeyframe: true }), []);
      assert.equal(wssHub.broadcastVideo(pkt, { isKeyframe: true }), 0);
      assert.equal(wssHub.authenticatedClients.length, 0);
    } finally {
      wsClient1?.close();
      wsClient2?.close();
      await wssHub.close().catch(() => {});
      await new Promise((r) => httpSrv.close(r));
      await udpServer.close().catch(() => {});
    }
  });

  it('T5-05 (GAP-05): UdpMediaServer rejects CRUH and CRUK from Meta TUN & APIPA IPs', async () => {
    const auth = new AuthManager({ pin: '123456' });
    const login = auth.authenticatePin('123456', '10.21.35.10');
    const proxyGuard = createProxyAndRouteGuard({ allowLoopback: true });
    const nic = { ifIndex: 1, name: 'Loopback', ipv4: '127.0.0.1', kind: 'loopback', linkSpeedMbps: 10000 };
    const udpServer = new UdpMediaServer({
      nics: [nic],
      port: 0,
      authManager: auth,
      proxyGuard,
      allowLoopback: true,
    });

    const rejected = [];
    udpServer.on('peerRejected', (ev) => rejected.push(ev));

    try {
      await udpServer.start();
      const entry = udpServer.sockets[0];
      let ackSent = 0;
      const origSend = entry.sock.send.bind(entry.sock);
      entry.sock.send = (...args) => {
        ackSent += 1;
        return origSend(...args);
      };

      for (const badIp of ['198.18.0.1', '169.254.1.2']) {
        udpServer._onDatagram(
          entry,
          encodeUdpHello({ token: login.sessionToken, clientNonce: crypto.randomBytes(8) }),
          { address: badIp, port: 48444 }
        );
        udpServer._onDatagram(
          entry,
          encodeUdpKeepalive({ token: login.sessionToken }),
          { address: badIp, port: 48444 }
        );
      }

      assert.equal(udpServer.getPeers().length, 0);
      assert.equal(ackSent, 0);
      assert.equal(rejected.length, 4);
      assert.ok(rejected.every((r) => r.routeSafety?.blocked === true));
    } finally {
      await udpServer.close().catch(() => {});
    }
  });

  it('T5-06 (GAP-06, GAP-08): CrpcStreamParser recovers after corrupt JSON and UdpFrameReassembler caps totalChunks amplification', () => {
    // 1. CrpcStreamParser recovery
    const parser = new CrpcStreamParser();
    const badJson = Buffer.from('{bad-json!', 'utf8');
    const badFrame = Buffer.alloc(16 + badJson.length);
    badFrame.write('CRPC', 0, 'ascii');
    badFrame.writeUInt8(1, 4);
    badFrame.writeUInt8(1, 5);
    badFrame.writeUInt32LE(badJson.length, 8);
    badFrame.writeUInt32LE(0, 12);
    badJson.copy(badFrame, 16);

    assert.throws(() => parser.push(badFrame), SyntaxError);
    const goodFrame = packCrpcFrame(1, { id: 2, ok: true }, Buffer.from('hi'));
    const parsed = parser.push(goodFrame);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].meta.id, 2);
    assert.equal(parsed[0].meta.ok, true);

    // 2. UdpFrameReassembler amplification cap
    const drops = [];
    const reassembler = new UdpFrameReassembler({
      maxInFlight: 8,
      maxTotalChunks: 1024,
      onDrop: (d) => drops.push(d),
    });
    const evilCrck = Buffer.alloc(16);
    evilCrck.write('CRCK', 0, 'ascii');
    evilCrck.writeUInt32LE(99, 4);
    evilCrck.writeUInt16LE(0, 8);
    evilCrck.writeUInt16LE(65535, 10);
    evilCrck.writeUInt16LE(0, 12);
    evilCrck.writeUInt16LE(0, 14);

    assert.equal(reassembler.pushDatagram(evilCrck), null);
    assert.equal(reassembler.stats.malformedDatagrams, 1);
    assert.equal(drops.length, 0);

    // Legitimate audio CR packet still reassembles
    const audioPkt = encodeCrAudioPacket({ seq: 1, payload: Buffer.alloc(32, 7) });
    const ok = reassembler.pushDatagram(audioPkt);
    assert.equal(ok.complete, true);
  });

  it('T5-07 (GAP-03): endpoint_racer rejects out-of-range ports gracefully without throwing', async () => {
    const res = await probeAndSelectBestEndpoint(
      [{ ip: '127.0.0.1', httpsPort: 70000, udpPort: 70000, ifIndex: 1, linkSpeedMbps: 100 }],
      { allowLoopback: true, pinByIfIndex: false, timeoutMs: 200, udpTimeoutMs: 200 }
    );
    assert.equal(res.selected, null);
    assert.equal(res.diagnostics.hasReachable, false);
    assert.equal(res.ranked[0].reachable, false);
    assert.equal(res.ranked[0].tcp.errorCode, 'INVALID_PORT');
    assert.equal(res.ranked[0].udp.errorCode, 'INVALID_PORT');
  });

  it('T5-08 (GAP-09, GAP-10, GAP-11): Rendezvous validation, mDNS spoof filter, tunnelType, and ProxyGuard IPv4-mapped IPv6', async () => {
    // 1. Rendezvous: invalid ports, hostId/roomCode collision, maxHosts cap
    const srv = createRendezvousServer({ host: '127.0.0.1', port: 0, maxHosts: 2, sweepIntervalMs: 0 });
    const rvInfo = await srv.start();
    try {
      await assert.rejects(
        () =>
          registerHost(rvInfo.url, {
            hostId: 'bad-port-host',
            hostName: 'BADPORT',
            certSha256: SAMPLE_SHA,
            endpoints: [{ ip: '10.21.35.181', httpsPort: -5, udpPort: 'bad' }],
          }),
        (err) => err.status === 400 && err.code === 'ERR_NO_VALID_CAMPUS_ENDPOINTS'
      );

      await registerHost(rvInfo.url, {
        hostId: 'ROOM01',
        hostName: 'HostOne',
        certSha256: SAMPLE_SHA,
        endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
      });

      await assert.rejects(
        () =>
          registerHost(rvInfo.url, {
            hostId: 'host-two',
            hostName: 'HostTwo',
            roomCode: 'ROOM01',
            certSha256: SAMPLE_SHA,
            endpoints: [{ ip: '10.21.35.182', httpsPort: 48443, udpPort: 48444 }],
          }),
        (err) => err.status === 409 && err.code === 'ERR_ROOM_CODE_IN_USE'
      );

      await registerHost(rvInfo.url, {
        hostId: 'host-two',
        hostName: 'HostTwo',
        roomCode: 'ROOM02',
        certSha256: SAMPLE_SHA,
        endpoints: [{ ip: '10.21.35.182', httpsPort: 48443, udpPort: 48444 }],
      });

      await assert.rejects(
        () =>
          registerHost(rvInfo.url, {
            hostId: 'host-three',
            hostName: 'HostThree',
            certSha256: SAMPLE_SHA,
            endpoints: [{ ip: '10.21.35.183', httpsPort: 48443, udpPort: 48444 }],
          }),
        (err) => err.status === 503 && err.code === 'ERR_MAX_HOSTS_REACHED'
      );

      await unregisterHost(rvInfo.url, 'host-two');
    } finally {
      await srv.close();
    }

    // 2. mDNS: non-numeric httpsPort=abcde yields null (never NaN) & Meta/APIPA discovered packets suppressed
    const encodeDns = (s) => Buffer.concat([...s.split('.').map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])), Buffer.from([0])]);
    const encRec = (n, t, rd) => {
      const nb = encodeDns(n);
      const m = Buffer.alloc(10);
      m.writeUInt16BE(t, 0);
      m.writeUInt16BE(1, 2);
      m.writeUInt32BE(120, 4);
      m.writeUInt16BE(rd.length, 8);
      return Buffer.concat([nb, m, rd]);
    };
    const buildSpoofMdns = (ipBytes, portText) => {
      const hdr = Buffer.alloc(12, 0);
      hdr.writeUInt16BE(0x8400, 2);
      hdr.writeUInt16BE(4, 6);
      const inst = 'spoof._campusrdp._udp.local';
      const target = 'spoof.local';
      const ptr = encRec('_campusrdp._udp.local', 12, encodeDns(inst));
      const srvHead = Buffer.alloc(6, 0);
      const srvRec = encRec(inst, 33, Buffer.concat([srvHead, encodeDns(target)]));
      const txtItems = ['v=1', 'hostId=spoof', `httpsPort=${portText}`].map((e) =>
        Buffer.concat([Buffer.from([Buffer.byteLength(e)]), Buffer.from(e)])
      );
      const txtRec = encRec(inst, 16, Buffer.concat(txtItems));
      const aRec = encRec(target, 1, Buffer.from(ipBytes));
      return Buffer.concat([hdr, ptr, srvRec, txtRec, aRec]);
    };

    const badPortDecoded = decodeMdnsPacket(buildSpoofMdns([10, 21, 35, 181], 'abcde'));
    assert.equal(badPortDecoded.parsedService.httpsPort, null);
    assert.equal(Number.isNaN(badPortDecoded.parsedService.httpsPort), false);

    // 3. nic_classifier tunnelType != 0 rejected as VIRTUAL_ADAPTER
    const nicRes = classifyNics({
      adapters: [
        {
          ifIndex: 77,
          name: 'SneakyTun',
          description: 'Generic Adapter',
          ifType: 6,
          tunnelType: 15,
          operStatus: 1,
          hardwareInterface: true,
          connectorPresent: true,
          unicastAddresses: [{ ip: '10.21.35.99', prefixLen: 24, dadState: 4, skipAsSource: false }],
        },
      ],
    });
    assert.equal(nicRes.valid.length, 0);
    assert.equal(nicRes.rejected[0].reason, 'VIRTUAL_ADAPTER');

    // 4. proxy_guard: 172.0.0.1 does not satisfy 172.16.0.0/12 override, and [::ffff:198.18.0.1] blocked even with allowWan: true
    const guard = createProxyAndRouteGuard();
    const proxyState = guard.inspectLocalProxyState({
      regQueryFn: () =>
        [
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
          '    ProxyEnable    REG_DWORD    0x1',
          '    ProxyServer    REG_SZ    127.0.0.1:7897',
          '    ProxyOverride    REG_SZ    10.*;192.168.*;172.0.0.1;localhost',
        ].join('\r\n'),
      env: {},
    });
    assert.ok(proxyState.warnings.some((w) => w.code === 'WININET_PROXY_ENABLED_MISSING_CAMPUS_OVERRIDE'));

    await assert.rejects(
      () => directFetch('http://[::ffff:198.18.0.1]:1/', { allowWan: true }),
      (err) => err.code === 'ERR_DISALLOWED_ROUTE'
    );

    // 5. createMdnsService suppresses Meta TUN / APIPA discovery events over live loopback UDP
    const mdnsSvc = createMdnsService({
      nics: [{ ifIndex: 1, ipv4: '127.0.0.1', name: 'Loopback', kind: 'loopback' }],
      allowLoopback: true,
      port: 0,
    });
    assert.ok(mdnsSvc);
    const pktMeta = buildSpoofMdns([198, 18, 0, 1], '48443');
    const pktApipa = buildSpoofMdns([169, 254, 1, 2], '48443');
    const pktLoopback = buildSpoofMdns([127, 0, 0, 1], '48443');
    assert.equal(decodeMdnsPacket(pktMeta).parsedService.ip, '198.18.0.1');

    const discovered = [];
    mdnsSvc.on('discovered', (ev) => discovered.push(ev));
    const sender = dgram.createSocket('udp4');
    try {
      const startRes = await mdnsSvc.start();
      const boundPort = startRes.diagnostics.find((d) => d.status === 'active')?.boundPort;
      assert.ok(boundPort > 0, 'Expected active mDNS boundPort');
      await new Promise((r) => sender.bind(0, '127.0.0.1', r));
      for (const pkt of [pktMeta, pktApipa, pktLoopback]) {
        await new Promise((resolve, reject) =>
          sender.send(pkt, boundPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()))
        );
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].ip, '127.0.0.1');
    } finally {
      await new Promise((r) => sender.close(() => r()));
      await mdnsSvc.stop().catch(() => {});
    }
  });

  it('T5-09 (GAP-12, GAP-13): synchronous CLI validation & client_harness multi-line stdout readiness', async () => {
    const cliFailureCases = [
      ['transport/host_daemon.js', '--source', 'bogus'],
      ['transport/host_daemon.js', '--encoder-mode', 'bogus'],
      ['transport/host_daemon.js', '--https-port', '70000'],
      ['transport/host_daemon.js', '--pin', '12'],
      ['benchmarks/bench_latency.js', '--preset', 'bogus'],
      ['benchmarks/bench_latency.js', '--encoder', 'bogus'],
      ['super-screen/cli.js', '--action', 'list-displays', '--bogus-flag'],
      ['super-screen/display_topology.js', '--cmd', 'list_displays', '--args'],
    ];

    for (const args of cliFailureCases) {
      let failed = false;
      let errOut = '';
      try {
        await execFileAsync(process.execPath, args, { timeout: 4000 });
      } catch (err) {
        failed = err.code !== 0;
        errOut = `${err.stderr || ''}${err.stdout || ''}`;
      }
      assert.equal(failed, true, `Expected non-zero exit for: ${args.join(' ')}`);
      assert.equal(errOut.includes('at Object.<anonymous>'), false, `Unexpected raw stack trace for ${args.join(' ')}`);
    }

    // client_harness multi-line readiness parser skips non-JSON preamble
    let buf = 'INFO starting daemon...\n{"ready":true,"httpsPort":48443}\n';
    const parsed = consumeStdoutReadyLines(buf);
    assert.equal(parsed.readyInfo?.ready, true);
    assert.equal(parsed.readyInfo?.httpsPort, 48443);
    assert.equal(parsed.remaining, '');
  });

  it('T5-10 (R2-GAP-01): revoked and TTL-expired WSS sessions cannot execute control RPCs', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-daemon-rpc-rev-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      sessionTtlMs: 1000,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    const openAuthWs = (httpsPort) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${httpsPort}/ws`, { rejectUnauthorized: false });
        const messages = [];
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          messages.push(JSON.parse(data.toString('utf8')));
        });
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', pin: '112233', mediaTransport: 'wss' }));
        });
        ws.once('error', reject);
        const waitAuth = setInterval(() => {
          const okMsg = messages.find((m) => m.type === 'auth_ok');
          if (okMsg) {
            clearInterval(waitAuth);
            resolve({ ws, authOk: okMsg, messages });
          }
        }, 10);
      });

    try {
      const info = await daemon.start();
      const authMgr = daemon.getAuthManager();

      // 1. Revoked token
      const c1 = await openAuthWs(info.httpsPort);
      authMgr.revokeToken(c1.authOk.sessionToken);
      const closed1 = new Promise((resolve) => c1.ws.once('close', (code) => resolve(code)));
      c1.ws.send(JSON.stringify({ type: 'clipboard_get', id: 'rev-1' }));
      const code1 = await closed1;
      assert.equal(code1, 4002);
      assert.ok(c1.messages.some((m) => m.type === 'error' && m.code === 'ERR_SESSION_REVOKED'));
      assert.equal(c1.messages.some((m) => m.type === 'clipboard_data'), false);

      // 2. TTL-expired token
      const c2 = await openAuthWs(info.httpsPort);
      await new Promise((r) => setTimeout(r, 1150));
      const closed2 = new Promise((resolve) => c2.ws.once('close', (code) => resolve(code)));
      c2.ws.send(JSON.stringify({ type: 'request_idr', id: 'exp-1' }));
      const code2 = await closed2;
      assert.equal(code2, 4002);
      assert.ok(c2.messages.some((m) => m.type === 'error' && m.code === 'ERR_SESSION_REVOKED'));
      assert.equal(c2.messages.some((m) => m.type === 'rpc_result'), false);
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-11 (R2-GAP-02): UdpMediaServer rejects CRUI (udpInput) from Meta TUN, APIPA, and disallowed loopback', async () => {
    const auth = new AuthManager({ pin: '123456' });
    const login = auth.authenticatePin('123456', '10.21.35.10');
    const proxyGuard = createProxyAndRouteGuard({ allowLoopback: false });
    const nic = { ifIndex: 1, name: 'Loopback', ipv4: '127.0.0.1', kind: 'loopback', linkSpeedMbps: 10000 };
    const udpServer = new UdpMediaServer({
      nics: [nic],
      port: 0,
      authManager: auth,
      proxyGuard,
      allowLoopback: false,
    });

    const inputs = [];
    const rejected = [];
    udpServer.on('udpInput', (ev) => inputs.push(ev));
    udpServer.on('peerRejected', (ev) => rejected.push(ev));

    try {
      await udpServer.start();
      const entry = udpServer.sockets[0];
      const pkt = encodeUdpInput({
        token: login.sessionToken,
        input: { type: 'input_mouse', mode: 'rel', dx: 10, dy: -5 },
      });

      for (const badIp of ['198.18.0.1', '169.254.1.2', '127.0.0.1']) {
        udpServer._onDatagram(entry, pkt, { address: badIp, port: 48444 });
      }

      assert.equal(inputs.length, 0);
      assert.equal(rejected.length, 3);
      assert.ok(rejected.every((r) => r.routeSafety?.blocked === true));
    } finally {
      await udpServer.close().catch(() => {});
    }
  });

  it('T5-12 (R2-GAP-03, R2-GAP-05): unicast_pin validates UDP/TCP ports and ProxyGuard blocks [::] unspecified IPv6', async () => {
    for (const badPort of [70000, -1, 1.5, '80', Number.NaN]) {
      assert.throws(
        () => createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: badPort }),
        /port/i
      );
    }

    for (const badTcpPort of [0, -1, 70000, 1.5, '80']) {
      await assert.rejects(
        () => connectPinnedTcp({ ifIndex: 1, localIpv4: '127.0.0.1', host: '127.0.0.1', port: badTcpPort }),
        /port/i
      );
    }

    await assert.rejects(
      () => directFetch('http://[::]:1/', { allowLoopback: false, allowWan: true }),
      (err) => err.code === 'ERR_DISALLOWED_ROUTE'
    );
    await assert.rejects(
      () => directFetch('http://[0:0:0:0:0:0:0:0]:1/', { allowLoopback: true, allowWan: true }),
      (err) => err.code === 'ERR_DISALLOWED_ROUTE'
    );
    await assert.rejects(
      () => directFetch('http://[0:0:0:0:0:0:0:1]:1/', { allowLoopback: false, allowWan: true }),
      (err) => err.code === 'ERR_DISALLOWED_ROUTE'
    );
  });

  it('T5-13 (R2-GAP-04): blank, NaN, and non-positive numeric CLI flags fail synchronously', async () => {
    const jsCases = [
      ['transport/host_daemon.js', '--https-port', ''],
      ['transport/host_daemon.js', '--pin-ttl-ms', ''],
      ['benchmarks/bench_latency.js', '--warmup-ms', ''],
      ['benchmarks/bench_latency.js', '--input-pings', ''],
      ['benchmarks/bench_bandwidth.js', '--bitrate-kbps', ''],
      ['benchmarks/bench_presets.js', '--hold-ms', ''],
      ['super-screen/cli.js', '--action', 'attach-virtual', '--width', ''],
      ['super-screen/evaluate_superscreen.js', '--duration', 'NaN'],
      ['super-screen/evaluate_superscreen.js', '--duration', '-5'],
      ['super-screen/evaluate_superscreen.js', '--testpattern-sec', ''],
    ];

    for (const args of jsCases) {
      let exitCode = 0;
      try {
        await execFileAsync(process.execPath, args, { timeout: 3000 });
      } catch (err) {
        exitCode = err.code ?? 1;
      }
      assert.notEqual(exitCode, 0, `Expected non-zero exit for: ${args.join(' ')}`);
    }

    const pyExe = path.join(process.cwd(), '.venv', 'Scripts', 'python.exe');
    if (fs.existsSync(pyExe)) {
      for (const pyArgs of [
        ['super-screen/evaluate_superscreen.py', '--duration', 'NaN'],
        ['super-screen/evaluate_superscreen.py', '--duration', '-5'],
        ['super-screen/evaluate_superscreen.py', '--testpattern-sec', '0'],
      ]) {
        let exitCode = 0;
        try {
          await execFileAsync(pyExe, pyArgs, { timeout: 3000 });
        } catch (err) {
          exitCode = err.code ?? 1;
        }
        assert.notEqual(exitCode, 0, `Expected non-zero exit for: ${pyArgs.join(' ')}`);
      }
    }
  });

  it('T5-14 (R3-GAP-01): POST /api/telemetry requires valid Bearer token even on loopback while GET allows loopback', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-daemon-telem-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    try {
      const info = await daemon.start();
      const base = `https://127.0.0.1:${info.httpsPort}`;

      // 1. GET /api/telemetry on loopback without Bearer -> 200
      const getRes = await directFetch(`${base}/api/telemetry`, { allowLoopback: true, allowInsecure: true });
      assert.equal(getRes.status, 200);

      // 2. POST /api/telemetry on loopback without Bearer -> 401
      const unauthPost = await directFetch(`${base}/api/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frameSeq: 1, tRecvUs: 100, tDecUs: 120, tRenUs: 130, e2eMs: 1.5 }),
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(unauthPost.status, 401);
      assert.equal((await unauthPost.json()).error, 'ERR_UNAUTHORIZED');

      // 3. Login for Bearer token -> POST /api/telemetry on loopback -> 200 { ok: true }
      const loginRes = await directFetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '112233', clientType: 'win', clientName: 't5-telem' }),
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(loginRes.status, 200);
      const { sessionToken } = await loginRes.json();
      assert.ok(sessionToken);

      const authPost = await directFetch(`${base}/api/telemetry`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ frameSeq: 1, tRecvUs: 100, tDecUs: 120, tRenUs: 130, e2eMs: 1.5 }),
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(authPost.status, 200);
      assert.equal((await authPost.json()).ok, true);

      // 4. Revoked Bearer token -> POST /api/telemetry -> 401
      daemon.getAuthManager().revokeToken(sessionToken);
      const revokedPost = await directFetch(`${base}/api/telemetry`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ frameSeq: 2, tRecvUs: 200, tDecUs: 220, tRenUs: 230, e2eMs: 1.5 }),
        allowLoopback: true,
        allowInsecure: true,
      });
      assert.equal(revokedPost.status, 401);
      assert.equal((await revokedPost.json()).error, 'ERR_UNAUTHORIZED');
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-15 (R3-GAP-02): unicast_pin & native win_net_native reject uint32-overflowing ifIndex and bad UdpSend ports', async () => {
    const require = createRequire(import.meta.url);
    const native = require('../../network/native/win_net_native.node');
    const sock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });

    try {
      // 1. PinnedUdpSocket.send rejects overflow/float/out-of-range ports (sync & callback)
      for (const badPort of [4294967297, 80.5, 0, -1, 65536, Number.NaN, Number.POSITIVE_INFINITY, '80']) {
        assert.throws(() => sock.send(Buffer.from('hi'), badPort, '127.0.0.1'), /port/i);
        await new Promise((resolve) => {
          sock.send(Buffer.from('hi'), badPort, '127.0.0.1', (err) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /port/i);
            resolve();
          });
        });
        assert.throws(() => native.udpSend(sock._handle, Buffer.from('hi'), badPort, '127.0.0.1'), /port/i);
      }

      // 2. ifIndex uint32 overflow (4294967297) & float (1.5) rejected across JS and native helpers
      for (const badIfIndex of [4294967297, 0x1_0000_0000, 1.5, 0, -1, Number.NaN]) {
        assert.throws(() => pinSocketToInterface(sock, badIfIndex), /ifIndex/i);
        assert.throws(
          () => createPinnedUdpSocket({ ifIndex: badIfIndex, localIpv4: '127.0.0.1', port: 0 }),
          /ifIndex/i
        );
        await assert.rejects(
          () => connectPinnedTcp({ ifIndex: badIfIndex, localIpv4: '127.0.0.1', host: '127.0.0.1', port: 48443 }),
          /ifIndex/i
        );
        assert.throws(() => native.pinSocketHandle(sock.socketHandle, badIfIndex), /ifIndex/i);
        assert.throws(
          () => native.createPinnedUdpSocket({ ifIndex: badIfIndex, localIp: '127.0.0.1', port: 0 }),
          /ifIndex/i
        );
      }
    } finally {
      sock.close();
    }
  });

  it('T5-16 (R3-GAP-03): display_topology.py --args rejects invalid/non-object JSON cleanly without Python traceback', async () => {
    const pyExe = path.join(process.cwd(), '.venv', 'Scripts', 'python.exe');
    assert.equal(fs.existsSync(pyExe), true, 'Expected .venv Python executable');

    for (const badArgs of ['null', '[1,2]', '{bad', '"str"', '123']) {
      let exitCode = 0;
      let combined = '';
      try {
        await execFileAsync(pyExe, ['super-screen/display_topology.py', '--cmd', 'list_displays', '--args', badArgs], {
          timeout: 4000,
        });
      } catch (err) {
        exitCode = err.code ?? 1;
        combined = `${err.stderr || ''}${err.stdout || ''}`;
      }
      assert.notEqual(exitCode, 0, `Expected non-zero exit for --args ${badArgs}`);
      assert.equal(combined.includes('Traceback'), false, `Unexpected traceback for --args ${badArgs}: ${combined}`);
    }
  });

  it('T5-17 (R4-GAP-01): rendezvous rejects malformed URLs with 400 and rejects/normalizes whitespace hostId/hostName/key', async () => {
    const srv = createRendezvousServer({
      host: '127.0.0.1',
      port: 0,
      allowLoopback: true,
      sweepIntervalMs: 0,
    });
    const info = await srv.start();

    try {
      // 1. Raw malformed HTTP request URL -> 400 ERR_BAD_URL (never 500)
      const rawRes = await new Promise((resolve, reject) => {
        const sock = net.connect(info.port, '127.0.0.1', () => {
          sock.write('GET http://[bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          data += chunk;
        });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      assert.match(rawRes, /^HTTP\/1\.1 400 /);
      const bodyStr = rawRes.split('\r\n\r\n')[1] || '{}';
      assert.equal(JSON.parse(bodyStr).error, 'ERR_BAD_URL');

      // 2. Whitespace-only hostId & hostName rejected with 400
      const wsHostIdRes = await directFetch(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostId: '   ',
          hostName: 'ValidName',
          certSha256: SAMPLE_SHA,
          endpoints: [{ ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444 }],
        }),
        allowLoopback: true,
      });
      assert.equal(wsHostIdRes.status, 400);
      assert.equal((await wsHostIdRes.json()).error, 'ERR_MISSING_HOST_ID');

      const wsHostNameRes = await directFetch(`${info.url}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostId: 'valid-host-id',
          hostName: ' \t\n ',
          certSha256: SAMPLE_SHA,
          endpoints: [{ ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444 }],
        }),
        allowLoopback: true,
      });
      assert.equal(wsHostNameRes.status, 400);
      assert.equal((await wsHostNameRes.json()).error, 'ERR_MISSING_HOST_NAME');

      // 3. DELETE whitespace key -> 400 ERR_EMPTY_KEY
      const delEmptyRes = await directFetch(`${info.url}/api/v1/hosts/%20%20%20`, {
        method: 'DELETE',
        allowLoopback: true,
      });
      assert.equal(delEmptyRes.status, 400);
      assert.equal((await delEmptyRes.json()).error, 'ERR_EMPTY_KEY');

      // 4. Padded hostId/hostName trims cleanly and resolves via GET
      const paddedReg = await registerHost(
        info.url,
        {
          hostId: '  padded-host  ',
          hostName: '  PaddedName  ',
          certSha256: SAMPLE_SHA,
          endpoints: [{ ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444 }],
        },
        { allowLoopback: true }
      );
      assert.equal(paddedReg.hostId, 'padded-host');
      const getTrimmed = await directFetch(`${info.url}/api/v1/hosts/padded-host`, { allowLoopback: true });
      assert.equal(getTrimmed.status, 200);
      assert.equal((await getTrimmed.json()).hostName, 'PaddedName');
    } finally {
      await srv.close().catch(() => {});
    }
  });

  it('T5-18 (R4-GAP-02): display_topology.py exits cleanly non-zero without Traceback on invalid field values', async () => {
    const pyExe = path.join(process.cwd(), '.venv', 'Scripts', 'python.exe');
    assert.equal(fs.existsSync(pyExe), true, 'Expected .venv Python executable');

    const cases = [
      ['attach_virtual_display', '{"width":"abc"}'],
      ['attach_virtual_display', '{"width":null}'],
      ['attach_virtual_display', '{"minFreeRamGiB":"bad"}'],
      ['switch_topology', '{"mode":"bogus"}'],
      ['test_display_mode', '{"width":"abc"}'],
    ];

    for (const [cmd, argsJson] of cases) {
      let exitCode = 0;
      let stdout = '';
      let stderr = '';
      try {
        const res = await execFileAsync(
          pyExe,
          ['super-screen/display_topology.py', '--cmd', cmd, '--args', argsJson, '--json'],
          { timeout: 5000 }
        );
        stdout = res.stdout || '';
        stderr = res.stderr || '';
      } catch (err) {
        exitCode = err.code ?? 1;
        stdout = err.stdout || '';
        stderr = err.stderr || '';
      }
      assert.notEqual(exitCode, 0, `Expected non-zero exit for --cmd ${cmd} --args ${argsJson}`);
      assert.equal(`${stderr}${stdout}`.includes('Traceback'), false, `Unexpected Traceback for ${cmd} ${argsJson}: ${stderr}`);
      const parsedErr = JSON.parse(stderr.trim());
      assert.equal(parsedErr.ok, false);
      assert.ok(typeof parsedErr.error === 'string' && parsedErr.error.length > 0);
    }
  });

  it('T5-19 (R5-GAP-01): endpoint_racer resolves ep.ipv4 consistently without falling back to 127.0.0.1 in unpinned or pinned mode', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-racer-ipv4-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);

    const tlsSrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const udpSrv = dgram.createSocket('udp4');
    udpSrv.on('message', (msg, rinfo) => {
      if (msg.length === 16 && msg.subarray(0, 4).toString('ascii') === 'CRDP' && msg.readUInt8(4) === 0x01) {
        const reply = Buffer.from(msg);
        reply.writeUInt8(0x02, 4);
        udpSrv.send(reply, rinfo.port, rinfo.address);
      }
    });

    try {
      await Promise.all([
        new Promise((r) => tlsSrv.listen(0, '127.0.0.1', r)),
        new Promise((r) => udpSrv.bind(0, '127.0.0.1', r)),
      ]);
      const httpsPort = tlsSrv.address().port;
      const udpPort = udpSrv.address().port;

      // 1. Unpinned probe of unreachable { ipv4: '10.255.255.1' } must NOT fall back to 127.0.0.1 listener
      const unpinnedRes = await probeAndSelectBestEndpoint(
        [{ ipv4: '10.255.255.1', httpsPort, udpPort, ifIndex: 99, linkSpeedMbps: 1000 }],
        {
          allowLoopback: true,
          pinByIfIndex: false,
          expectedCertSha256: certs.certSha256,
          timeoutMs: 250,
          udpTimeoutMs: 200,
        }
      );
      assert.equal(unpinnedRes.selected, null);
      assert.equal(unpinnedRes.ranked[0].reachable, false);
      assert.equal(unpinnedRes.ranked[0].endpoint.ipv4, '10.255.255.1');
      assert.equal(unpinnedRes.ranked[0].endpoint.ip, '10.255.255.1');

      // 2. Pinned probe of { ipv4: '127.0.0.1' } succeeds with pinByIfIndex: true
      const pinnedRes = await probeAndSelectBestEndpoint(
        [{ ipv4: '127.0.0.1', httpsPort, udpPort, ifIndex: 1, linkSpeedMbps: 1000 }],
        {
          allowLoopback: true,
          pinByIfIndex: true,
          localAddressByIfIndex: { 1: { ifIndex: 1, ipv4: '127.0.0.1' } },
          expectedCertSha256: certs.certSha256,
          timeoutMs: 1000,
          udpTimeoutMs: 500,
        }
      );
      assert.ok(pinnedRes.selected, `Expected pinned { ipv4: '127.0.0.1' } to succeed, got ${JSON.stringify(pinnedRes)}`);
      assert.equal(pinnedRes.selected.reachable, true);
      assert.equal(pinnedRes.selected.transportMode, 'udp+wss');
      assert.equal(pinnedRes.selected.endpoint.ipv4, '127.0.0.1');
      assert.equal(pinnedRes.selected.endpoint.ip, '127.0.0.1');
    } finally {
      tlsSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => tlsSrv.close(() => r())),
        new Promise((r) => udpSrv.close(() => r())),
      ]);
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-20 (R5-GAP-02): TelemetryTracker.ingestClientReport parses frameSeq strictly and does not coerce invalid values to 0', () => {
    const tt = new TelemetryTracker({ capacity: 16, exposeLimit: 16 });
    tt.recordHostFrame(
      {
        seq: 0,
        tCapUs: 100n,
        tEncStartUs: 110n,
        tEncEndUs: 120n,
        payloadBytes: 64,
      },
      130n,
      104,
      1000
    );

    for (const badSeq of [null, undefined, '', 'abc', -1, 1.5, true, false, 0x1_0000_0000, '1.5', '-1', '1e2']) {
      const joined = tt.ingestClientReport({ frameSeq: badSeq, tRecvUs: '150', tRenUs: '180' }, 1005);
      assert.equal(joined.frameSeq, null, `Expected frameSeq=null for ${String(badSeq)}`);
      assert.equal(joined.s1Ms, null);
      assert.equal(joined.s2Ms, null);
      assert.equal(joined.ipcMs, null);
      assert.equal(joined.s3Ms, null);
      assert.equal(joined.s4Ms, null);
      assert.equal(joined.e2eMs, null);
    }

    // Valid integer and canonical decimal string frameSeq: 0 / "0" still join cleanly
    for (const goodSeq of [0, '0']) {
      const joined = tt.ingestClientReport({ frameSeq: goodSeq, tRecvUs: '150', tRenUs: '180' }, 1010);
      assert.equal(joined.frameSeq, 0);
      assert.equal(joined.s1Ms, 0.01);
      assert.equal(joined.s2Ms, 0.01);
      assert.equal(joined.ipcMs, 0.01);
      assert.equal(joined.s3Ms, 0.02);
      assert.equal(joined.s4Ms, 0.03);
      assert.equal(joined.e2eMs, 0.08);
    }
  });

  it('T5-21 (R7-GAP-01): host_daemon stops stream when last client disconnects while startStream() is in flight', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-daemon-auth-close-race-'));
    const origStart = HostAgentBridge.prototype.start;
    const origListDisplays = HostAgentBridge.prototype.listDisplays;
    const origStartStream = HostAgentBridge.prototype.startStream;
    const origStopStream = HostAgentBridge.prototype.stopStream;
    const origReleaseAll = HostAgentBridge.prototype.releaseAllKeys;
    const origClose = HostAgentBridge.prototype.close;

    let startStreamCalls = 0;
    let stopStreamCalls = 0;
    let resolveStartStream;

    HostAgentBridge.prototype.start = async function patchedStart() {
      this._started = true;
      this._closed = false;
      this._proc = { pid: 999991, exitCode: null, signalCode: null };
    };
    HostAgentBridge.prototype.listDisplays = async function patchedListDisplays() {
      return {
        displays: [{ id: '\\\\.\\DISPLAY1', width: 1280, height: 720, isPrimary: true }],
        presets: [{ id: 'balanced', fps: 60, codec: 'h264' }],
      };
    };
    HostAgentBridge.prototype.startStream = async function patchedStartStream() {
      startStreamCalls += 1;
      await new Promise((resolve) => {
        resolveStartStream = resolve;
      });
      return { video: { displayId: '\\\\.\\DISPLAY1', preset: { id: 'balanced', fps: 60 } } };
    };
    HostAgentBridge.prototype.stopStream = async function patchedStopStream() {
      stopStreamCalls += 1;
      return { ok: true };
    };
    HostAgentBridge.prototype.releaseAllKeys = async function patchedRelease() {
      return { ok: true };
    };
    HostAgentBridge.prototype.close = async function patchedClose() {
      this._closed = true;
      this._proc = null;
    };

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: true,
      stopOnLastDisconnect: true,
      enableMdns: false,
      certDir,
    });

    try {
      const info = await daemon.start();
      const ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { rejectUnauthorized: false });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      ws.send(JSON.stringify({ type: 'auth', pin: '112233', mediaTransport: 'wss' }));
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (startStreamCalls === 1) {
            clearInterval(check);
            resolve();
          }
        }, 5);
      });

      // Disconnect client BEFORE startStream resolves
      const closedPromise = new Promise((resolve) => ws.once('close', resolve));
      ws.close();
      await closedPromise;
      await new Promise((r) => setTimeout(r, 25));

      // Now let startStream resolve
      resolveStartStream();
      await new Promise((r) => setTimeout(r, 40));

      const status = daemon.getStatus();
      assert.equal(startStreamCalls, 1);
      assert.equal(stopStreamCalls, 1);
      assert.equal(status.transport.activeClients, 0);
      assert.equal(status.transport.streaming, false);
    } finally {
      HostAgentBridge.prototype.start = origStart;
      HostAgentBridge.prototype.listDisplays = origListDisplays;
      HostAgentBridge.prototype.startStream = origStartStream;
      HostAgentBridge.prototype.stopStream = origStopStream;
      HostAgentBridge.prototype.releaseAllKeys = origReleaseAll;
      HostAgentBridge.prototype.close = origClose;
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-22 (R7-GAP-02): createUdpProbeEchoHandler never throws synchronously on invalid rinfo.port or closed socket', async () => {
    const reqPkt = buildUdpProbePacket(Buffer.alloc(11, 0x42), 0x01);

    // 1. PinnedUdpSocket: port=0, port=65536, closed socket
    const pinnedSock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    const unsubPinned = createUdpProbeEchoHandler(pinnedSock);
    try {
      assert.doesNotThrow(() => pinnedSock.emit('message', reqPkt, { address: '127.0.0.1', port: 0 }));
      assert.doesNotThrow(() => pinnedSock.emit('message', reqPkt, { address: '127.0.0.1', port: 65536 }));
      assert.doesNotThrow(() => pinnedSock.emit('message', reqPkt, null));
      pinnedSock.close();
      assert.doesNotThrow(() => pinnedSock.emit('message', reqPkt, { address: '127.0.0.1', port: 48444 }));
    } finally {
      unsubPinned();
      pinnedSock.close();
    }

    // 2. UdpMediaServer with attached createUdpProbeEchoHandler
    const auth = new AuthManager({ pin: '123456' });
    const proxyGuard = createProxyAndRouteGuard({ allowLoopback: true });
    const nic = { ifIndex: 1, name: 'Loopback', ipv4: '127.0.0.1', kind: 'loopback', linkSpeedMbps: 10000 };
    const udpServer = new UdpMediaServer({
      nics: [nic],
      port: 0,
      authManager: auth,
      proxyGuard,
      allowLoopback: true,
    });
    try {
      await udpServer.start();
      const sock = udpServer.sockets[0].sock;
      assert.doesNotThrow(() => sock.emit('message', reqPkt, { address: '127.0.0.1', port: 0 }));
      sock.close();
      assert.doesNotThrow(() => sock.emit('message', reqPkt, { address: '127.0.0.1', port: 48444 }));
    } finally {
      await udpServer.close().catch(() => {});
    }
  });

  it('T5-23 (R7-GAP-03): TelemetryTracker.ingestClientReport rejects arrays and does not coerce null/empty/bool/array to 0', () => {
    const tt = new TelemetryTracker({ capacity: 16, exposeLimit: 16 });
    tt.recordHostFrame(
      {
        seq: 1,
        tCapUs: 1000n,
        tEncStartUs: 2000n,
        tEncEndUs: 3000n,
        payloadBytes: 128,
      },
      4000n,
      168,
      1000
    );

    // Array report rejected
    assert.equal(tt.ingestClientReport([], 1005), null);

    // Explicit null / empty / boolean / array fields preserve null & still compute s3/s4/e2e from timestamps
    const joinedNull = tt.ingestClientReport(
      {
        frameSeq: 1,
        tRecvUs: '9000',
        tRenUs: '12000',
        clockOffsetUs: '0',
        s3Ms: null,
        s4Ms: null,
        e2eMs: null,
        rttUs: null,
        fps: null,
        goodputMbps: null,
      },
      1010
    );
    assert.equal(joinedNull.s3Ms, 5);
    assert.equal(joinedNull.s4Ms, 3);
    assert.equal(joinedNull.e2eMs, 11);
    assert.equal(joinedNull.rttMs, null);
    assert.equal(joinedNull.fps, null);
    assert.equal(joinedNull.goodputMbps, null);

    const joinedWeird = tt.ingestClientReport(
      {
        frameSeq: 1,
        tRecvUs: '9000',
        tRenUs: '12000',
        clockOffsetUs: '0',
        s3Ms: '',
        s4Ms: '   ',
        e2eMs: false,
        rttUs: [],
        fps: {},
        goodputMbps: true,
      },
      1020
    );
    assert.equal(joinedWeird.s3Ms, 5);
    assert.equal(joinedWeird.s4Ms, 3);
    assert.equal(joinedWeird.e2eMs, 11);
    assert.equal(joinedWeird.rttMs, null);
    assert.equal(joinedWeird.fps, null);
    assert.equal(joinedWeird.goodputMbps, null);

    const summary = tt.getSummary(1020);
    assert.equal(summary.stages.s3NetworkMs, 5);
    assert.equal(summary.stages.s4DecodeMs, 3);
    assert.equal(summary.stages.e2eMs, 11);
    assert.equal(summary.stages.inputRttMs, 0);
    assert.equal(summary.stages.percentiles.rtt.count, 0);
  });

  it('T5-24 (R8-GAP-01): host_daemon coordinates select_display + early WS close for autoStartStream false/true and Client 2 reconnect', async () => {
    for (const autoStartStream of [false, true]) {
      const certDir = fs.mkdtempSync(path.join(os.tmpdir(), `t5-select-race-${autoStartStream}-`));
      const origStart = HostAgentBridge.prototype.start;
      const origListDisplays = HostAgentBridge.prototype.listDisplays;
      const origStartStream = HostAgentBridge.prototype.startStream;
      const origSelectDisplay = HostAgentBridge.prototype.selectDisplay;
      const origStopStream = HostAgentBridge.prototype.stopStream;
      const origReleaseAll = HostAgentBridge.prototype.releaseAllKeys;
      const origClose = HostAgentBridge.prototype.close;

      let startStreamCalls = 0;
      let selectDisplayCalls = 0;
      let stopStreamCalls = 0;
      let agentActuallyStreaming = false;
      let resolveSelectDisplay = null;
      const events = [];

      HostAgentBridge.prototype.start = async function patchedStart() {
        this._started = true;
        this._closed = false;
        this._proc = { pid: 999992, exitCode: null, signalCode: null };
      };
      HostAgentBridge.prototype.listDisplays = async function patchedListDisplays() {
        return {
          displays: [
            { id: '\\\\.\\DISPLAY1', width: 1280, height: 720, isPrimary: true },
            { id: '\\\\.\\DISPLAY2', width: 1920, height: 1080, isPrimary: false },
          ],
          presets: [{ id: 'balanced', fps: 60, codec: 'h264' }],
        };
      };
      HostAgentBridge.prototype.startStream = async function patchedStartStream(opts = {}) {
        startStreamCalls += 1;
        agentActuallyStreaming = true;
        events.push({ ev: 'startStream', displayId: opts.displayId || '\\\\.\\DISPLAY1' });
        return { video: { displayId: opts.displayId || '\\\\.\\DISPLAY1', preset: { id: 'balanced', fps: 60 } } };
      };
      HostAgentBridge.prototype.selectDisplay = async function patchedSelectDisplay(displayId) {
        selectDisplayCalls += 1;
        events.push({ ev: 'selectDisplay_begin', displayId });
        await new Promise((resolve) => {
          resolveSelectDisplay = resolve;
        });
        agentActuallyStreaming = true;
        events.push({ ev: 'selectDisplay_end', displayId });
        return { video: { displayId, preset: { id: 'balanced', fps: 60 } } };
      };
      HostAgentBridge.prototype.stopStream = async function patchedStopStream() {
        stopStreamCalls += 1;
        agentActuallyStreaming = false;
        events.push({ ev: 'stopStream' });
        return { ok: true };
      };
      HostAgentBridge.prototype.releaseAllKeys = async function patchedRelease() {
        return { ok: true };
      };
      HostAgentBridge.prototype.close = async function patchedClose() {
        this._closed = true;
        this._proc = null;
      };

      const daemon = createHostDaemon({
        allowLoopback: true,
        httpsPort: 0,
        udpPort: 0,
        pin: '112233',
        source: 'testpattern',
        audioSource: 'off',
        autoStartStream,
        stopOnLastDisconnect: true,
        enableMdns: false,
        certDir,
      });

      const openAndAuth = async (httpsPort) => {
        const ws = new WebSocket(`wss://127.0.0.1:${httpsPort}/ws`, { rejectUnauthorized: false });
        const messages = [];
        ws.on('message', (data, isBinary) => {
          if (!isBinary) messages.push(JSON.parse(data.toString('utf8')));
        });
        await new Promise((resolve, reject) => {
          ws.once('open', () => {
            ws.send(JSON.stringify({ type: 'auth', pin: '112233', mediaTransport: 'wss' }));
          });
          ws.once('error', reject);
          const check = setInterval(() => {
            const authOk = messages.find((m) => m.type === 'auth_ok');
            if (authOk) {
              clearInterval(check);
              resolve(authOk);
            }
          }, 5);
        });
        return { ws, messages };
      };

      try {
        const info = await daemon.start();
        const c1 = await openAndAuth(info.httpsPort);
        assert.equal(startStreamCalls, autoStartStream ? 1 : 0);

        c1.ws.send(JSON.stringify({ type: 'select_display', id: 'sel-1', displayId: '\\\\.\\DISPLAY2' }));
        await new Promise((resolve) => {
          const check = setInterval(() => {
            if (selectDisplayCalls === 1 && typeof resolveSelectDisplay === 'function') {
              clearInterval(check);
              resolve();
            }
          }, 5);
        });

        // Disconnect Client 1 while selectDisplay() is still in flight
        const closedP = new Promise((resolve) => c1.ws.once('close', resolve));
        c1.ws.close();
        await closedP;
        await new Promise((r) => setTimeout(r, 25));

        // Let selectDisplay resolve after client disconnected
        resolveSelectDisplay();
        await new Promise((r) => setTimeout(r, 40));

        const midStatus = daemon.getStatus();
        assert.equal(midStatus.transport.activeClients, 0);
        assert.equal(midStatus.transport.streaming, false);
        assert.equal(agentActuallyStreaming, false);
        assert.equal(stopStreamCalls, 1);

        // Client 2 connects afterwards -> autoStartStream=true must call startStream cleanly
        const c2 = await openAndAuth(info.httpsPort);
        if (autoStartStream) {
          assert.equal(startStreamCalls, 2);
          assert.equal(daemon.getStatus().transport.streaming, true);
          assert.equal(agentActuallyStreaming, true);
        } else {
          assert.equal(startStreamCalls, 0);
          assert.equal(daemon.getStatus().transport.streaming, false);
        }
        const c2Closed = new Promise((resolve) => c2.ws.once('close', resolve));
        c2.ws.close();
        await c2Closed;
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(daemon.getStatus().transport.streaming, false);
      } finally {
        HostAgentBridge.prototype.start = origStart;
        HostAgentBridge.prototype.listDisplays = origListDisplays;
        HostAgentBridge.prototype.startStream = origStartStream;
        HostAgentBridge.prototype.selectDisplay = origSelectDisplay;
        HostAgentBridge.prototype.stopStream = origStopStream;
        HostAgentBridge.prototype.releaseAllKeys = origReleaseAll;
        HostAgentBridge.prototype.close = origClose;
        await daemon.stop().catch(() => {});
        fs.rmSync(certDir, { recursive: true, force: true });
      }
    }
  });

  it('T5-25 (R8-GAP-02): TelemetryTracker.ingestClientReport strictly rejects invalid timestamps without coercing to 0n', () => {
    for (const invalid of [null, undefined, '', '   ', 'abc', '12.5', true, false, Number.NaN, Number.POSITIVE_INFINITY, [], {}, { x: 1 }]) {
      assert.equal(parseOptionalBigIntUs(invalid), null, `Expected null for ${String(invalid)}`);
    }
    assert.equal(parseOptionalBigIntUs(' 15000 '), 15000n);
    assert.equal(parseOptionalBigIntUs(-250), -250n);

    const tt = new TelemetryTracker({ capacity: 16, exposeLimit: 16 });
    tt.recordHostFrame(
      {
        seq: 1,
        tCapUs: 1000n,
        tEncStartUs: 2000n,
        tEncEndUs: 3000n,
        payloadBytes: 128,
      },
      4000n,
      168,
      1000
    );

    const invalidTimestampValues = ['', '   ', 'abc', false, true, Number.NaN, Number.POSITIVE_INFINITY, [], {}];

    // 1. Invalid tRecvUs must NOT coerce to 0n and fabricate s3Ms/s4Ms/e2eMs
    for (const badRecv of invalidTimestampValues) {
      const joined = tt.ingestClientReport(
        { frameSeq: 1, tRecvUs: badRecv, tRenUs: 15000, clockOffsetUs: 0 },
        1010
      );
      assert.equal(joined.s3Ms, null, `Expected s3Ms=null for tRecvUs=${JSON.stringify(badRecv)}`);
      assert.equal(joined.s4Ms, null, `Expected s4Ms=null for tRecvUs=${JSON.stringify(badRecv)}`);
      assert.equal(joined.e2eMs, null, `Expected e2eMs=null for tRecvUs=${JSON.stringify(badRecv)}`);
    }

    // 2. Valid tRecvUs with invalid tRenUs & tDecUs must NOT coerce endClientUs to 0n
    for (const badEnd of invalidTimestampValues) {
      const joined = tt.ingestClientReport(
        { frameSeq: 1, tRecvUs: 9000, tRenUs: badEnd, tDecUs: badEnd, clockOffsetUs: badEnd },
        1020
      );
      assert.equal(joined.s3Ms, 5);
      assert.equal(joined.s4Ms, null, `Expected s4Ms=null for tRenUs/tDecUs=${JSON.stringify(badEnd)}`);
      assert.equal(joined.e2eMs, null, `Expected e2eMs=null for tRenUs/tDecUs=${JSON.stringify(badEnd)}`);
      assert.equal(joined.clockOffsetUs, null);
    }

    // 3. Valid report still joins accurately
    const valid = tt.ingestClientReport(
      { frameSeq: 1, tRecvUs: '9000', tDecUs: '11000', tRenUs: '12000', clockOffsetUs: '0' },
      1030
    );
    assert.equal(valid.s3Ms, 5);
    assert.equal(valid.s4Ms, 3);
    assert.equal(valid.e2eMs, 11);
    assert.equal(valid.clockOffsetUs, '0');
  });

  it('T5-26 (R9-GAP-01): sendCommand preserves authoritative id/cmd and WSS/UDP input_mouse/input_key strip smuggled fields against real agent.py', async () => {
    // 1. Unit check: HostAgentBridge.sendCommand never allows params.id or params.cmd to overwrite authoritative id/cmd
    {
      const writtenLines = [];
      const bridge = new HostAgentBridge();
      bridge._closed = false;
      bridge._stdinWritable = true;
      bridge._proc = { exitCode: null, signalCode: null };
      bridge._writeStream = {
        destroyed: false,
        writableEnded: false,
        writable: true,
        write(line, _enc, cb) {
          writtenLines.push(line);
          if (typeof cb === 'function') cb(null);
        },
      };
      const p = bridge.sendCommand('inject_mouse', {
        id: 999999,
        cmd: 'shutdown',
        type: 'input_mouse',
        mode: 'rel',
        dx: 3,
        dy: -2,
      });
      assert.equal(writtenLines.length, 1);
      const sentObj = JSON.parse(writtenLines[0]);
      assert.equal(sentObj.cmd, 'inject_mouse');
      assert.equal(sentObj.id, 1);
      assert.equal(sentObj.dx, 3);
      assert.equal(sentObj.dy, -2);
      bridge._rejectAllPending(new Error('cleanup'));
      await p.catch(() => {});
    }

    // 2. Integration check against real host-agent/agent.py (autoStartStream: false, no FFmpeg)
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-ipc-smuggle-'));
    const origInjectMouse = HostAgentBridge.prototype.injectMouse;
    const origInjectKey = HostAgentBridge.prototype.injectKey;
    const capturedMouseParams = [];
    const capturedKeyParams = [];

    HostAgentBridge.prototype.injectMouse = function wrappedInjectMouse(params) {
      capturedMouseParams.push(params);
      return origInjectMouse.call(this, params);
    };
    HostAgentBridge.prototype.injectKey = function wrappedInjectKey(params) {
      capturedKeyParams.push(params);
      return origInjectKey.call(this, params);
    };

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      stopOnLastDisconnect: true,
      enableMdns: false,
      certDir,
    });

    let ws = null;
    let udpClient = null;
    try {
      const info = await daemon.start();
      const wsMessages = [];
      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { rejectUnauthorized: false });
      ws.on('message', (data, isBinary) => {
        if (!isBinary) wsMessages.push(JSON.parse(data.toString('utf8')));
      });

      await new Promise((resolve, reject) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', pin: '112233', mediaTransport: 'wss' }));
        });
        ws.once('error', reject);
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'auth_ok')) {
            clearInterval(check);
            resolve();
          }
        }, 10);
      });

      const authOk = wsMessages.find((m) => m.type === 'auth_ok');
      assert.ok(authOk?.sessionToken);

      // Baseline clipboard before smuggled commands
      ws.send(JSON.stringify({ type: 'clipboard_set', id: 'cb-init', text: 'SAFE_CLIPBOARD_BASE' }));
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'clipboard_ack' && m.id === 'cb-init')) {
            clearInterval(check);
            resolve();
          }
        }, 10);
      });

      // WSS input_mouse smuggling cmd='shutdown' and id=999999
      ws.send(JSON.stringify({
        type: 'input_mouse',
        id: 999999,
        cmd: 'shutdown',
        mode: 'rel',
        dx: 0,
        dy: 0,
        seq: 1,
        ack: true,
        evilExtra: 'drop-me',
      }));
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'input_ack' && m.seq === 1)) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for WSS input_ack seq=1'));
          }
        }, 10);
      });

      const ack1 = wsMessages.find((m) => m.type === 'input_ack' && m.seq === 1);
      assert.equal(ack1.ok, true);
      assert.equal(ack1.result?.shutdown, undefined);

      // WSS input_key smuggling cmd='set_clipboard' and id=888888
      ws.send(JSON.stringify({
        type: 'input_key',
        id: 888888,
        cmd: 'set_clipboard',
        text: 'HIJACKED_BY_KEY',
        scancode: 0,
        down: false,
        seq: 2,
        ack: true,
        bogusKeyField: 123,
      }));
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'input_ack' && m.seq === 2)) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for WSS input_ack seq=2'));
          }
        }, 10);
      });

      // UDP CRUI input_mouse and input_key smuggling cmd='shutdown' and id=777777/666666
      udpClient = dgram.createSocket('udp4');
      await new Promise((r) => udpClient.bind(0, '127.0.0.1', r));
      const udpMousePkt = encodeUdpInput({
        token: authOk.sessionToken,
        input: {
          type: 'input_mouse',
          id: 777777,
          cmd: 'shutdown',
          mode: 'rel',
          dx: 0,
          dy: 0,
          seq: 3,
          unknownUdpField: true,
        },
      });
      const udpKeyPkt = encodeUdpInput({
        token: authOk.sessionToken,
        input: {
          type: 'input_key',
          id: 666666,
          cmd: 'shutdown',
          scancode: 0,
          down: false,
          seq: 4,
          unknownUdpKeyField: true,
        },
      });
      await Promise.all([
        new Promise((res, rej) => udpClient.send(udpMousePkt, info.udpPort, '127.0.0.1', (e) => (e ? rej(e) : res()))),
        new Promise((res, rej) => udpClient.send(udpKeyPkt, info.udpPort, '127.0.0.1', (e) => (e ? rej(e) : res()))),
      ]);
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const check = setInterval(() => {
          if (capturedMouseParams.length >= 2 && capturedKeyParams.length >= 2) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for UDP CRUI sanitized input forwarding'));
          }
        }, 10);
      });

      // Verify all forwarded mouse & key payloads stripped cmd, id, type, and unknown fields
      for (const mp of capturedMouseParams) {
        assert.equal(Object.hasOwn(mp, 'cmd'), false);
        assert.equal(Object.hasOwn(mp, 'id'), false);
        assert.equal(Object.hasOwn(mp, 'type'), false);
        assert.equal(Object.hasOwn(mp, 'evilExtra'), false);
        assert.equal(Object.hasOwn(mp, 'unknownUdpField'), false);
      }
      for (const kp of capturedKeyParams) {
        assert.equal(Object.hasOwn(kp, 'cmd'), false);
        assert.equal(Object.hasOwn(kp, 'id'), false);
        assert.equal(Object.hasOwn(kp, 'type'), false);
        assert.equal(Object.hasOwn(kp, 'bogusKeyField'), false);
        assert.equal(Object.hasOwn(kp, 'unknownUdpKeyField'), false);
      }

      // Verify real host-agent/agent.py is still alive and clipboard was not hijacked
      ws.send(JSON.stringify({ type: 'clipboard_get', id: 'cb-check' }));
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'clipboard_data' && m.id === 'cb-check')) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for post-smuggle clipboard_get'));
          }
        }, 10);
      });
      const cbData = wsMessages.find((m) => m.type === 'clipboard_data' && m.id === 'cb-check');
      assert.equal(cbData.text, 'SAFE_CLIPBOARD_BASE');
      assert.equal(wsMessages.some((m) => m.statusType === 'HOST_AGENT_EXITED'), false);
    } finally {
      HostAgentBridge.prototype.injectMouse = origInjectMouse;
      HostAgentBridge.prototype.injectKey = origInjectKey;
      if (udpClient) await new Promise((r) => udpClient.close(() => r()));
      if (ws && ws.readyState === WebSocket.OPEN) {
        const closedP = new Promise((r) => ws.once('close', r));
        ws.close();
        await closedP;
      }
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('T5-27 (R9-GAP-02): host_daemon serializes back-to-back set_preset + select_display and obeys R8-GAP-01 idle-stop', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 't5-preset-display-race-'));
    const origStart = HostAgentBridge.prototype.start;
    const origListDisplays = HostAgentBridge.prototype.listDisplays;
    const origStartStream = HostAgentBridge.prototype.startStream;
    const origSetPreset = HostAgentBridge.prototype.setPreset;
    const origSelectDisplay = HostAgentBridge.prototype.selectDisplay;
    const origStopStream = HostAgentBridge.prototype.stopStream;
    const origReleaseAll = HostAgentBridge.prototype.releaseAllKeys;
    const origClose = HostAgentBridge.prototype.close;

    const events = [];
    const startStreamCalls = [];
    let stopStreamCalls = 0;
    let resolveSetPreset = null;
    let setPresetCount = 0;

    HostAgentBridge.prototype.start = async function patchedStart() {
      this._started = true;
      this._closed = false;
      this._proc = { pid: 999993, exitCode: null, signalCode: null };
    };
    HostAgentBridge.prototype.listDisplays = async function patchedListDisplays() {
      return {
        displays: [
          { id: '\\\\.\\DISPLAY1', width: 1280, height: 720, isPrimary: true },
          { id: '\\\\.\\DISPLAY2', width: 2560, height: 1440, isPrimary: false },
        ],
        presets: [
          { id: 'balanced', width: 1920, height: 1080, fps: 60, codec: 'h264' },
          { id: 'ultra', width: 2560, height: 1440, fps: 60, codec: 'h264' },
        ],
      };
    };
    HostAgentBridge.prototype.startStream = async function patchedStartStream(opts = {}) {
      const cleanOpts = {};
      for (const [k, v] of Object.entries(opts)) {
        if (v !== undefined) cleanOpts[k] = v;
      }
      this._lastStreamOptions = { ...this._lastStreamOptions, ...cleanOpts };
      startStreamCalls.push({ ...this._lastStreamOptions });
      events.push({ ev: 'startStream', presetId: this._lastStreamOptions.presetId, displayId: this._lastStreamOptions.displayId });
      return {
        video: {
          displayId: this._lastStreamOptions.displayId || '\\\\.\\DISPLAY1',
          preset: {
            id: this._lastStreamOptions.presetId || 'balanced',
            width: this._lastStreamOptions.presetId === 'ultra' ? 2560 : 1920,
            height: this._lastStreamOptions.presetId === 'ultra' ? 1440 : 1080,
            fps: 60,
            codec: 'h264',
          },
        },
      };
    };
    HostAgentBridge.prototype.setPreset = async function patchedSetPreset(opts = {}) {
      setPresetCount += 1;
      events.push({ ev: 'setPreset_begin', presetId: opts.presetId, count: setPresetCount });
      await new Promise((resolve) => {
        resolveSetPreset = resolve;
      });
      this._lastStreamOptions = { ...this._lastStreamOptions, presetId: opts.presetId };
      events.push({ ev: 'setPreset_end', presetId: opts.presetId, count: setPresetCount });
      return {
        ok: true,
        preset: {
          id: opts.presetId,
          width: opts.presetId === 'ultra' ? 2560 : 1920,
          height: opts.presetId === 'ultra' ? 1440 : 1080,
          fps: 60,
          codec: 'h264',
        },
      };
    };
    HostAgentBridge.prototype.selectDisplay = async function patchedSelectDisplay(displayId) {
      events.push({ ev: 'selectDisplay_begin', displayId });
      return this.startStream({ ...this._lastStreamOptions, displayId });
    };
    HostAgentBridge.prototype.stopStream = async function patchedStopStream() {
      stopStreamCalls += 1;
      events.push({ ev: 'stopStream' });
      return { ok: true };
    };
    HostAgentBridge.prototype.releaseAllKeys = async function patchedRelease() {
      return { ok: true };
    };
    HostAgentBridge.prototype.close = async function patchedClose() {
      this._closed = true;
      this._proc = null;
    };

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: true,
      stopOnLastDisconnect: true,
      enableMdns: false,
      certDir,
    });

    try {
      const info = await daemon.start();
      const ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { rejectUnauthorized: false });
      const wsMessages = [];
      ws.on('message', (data, isBinary) => {
        if (!isBinary) wsMessages.push(JSON.parse(data.toString('utf8')));
      });
      await new Promise((resolve, reject) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'auth', pin: '112233', mediaTransport: 'wss' }));
        });
        ws.once('error', reject);
        const check = setInterval(() => {
          if (wsMessages.some((m) => m.type === 'auth_ok')) {
            clearInterval(check);
            resolve();
          }
        }, 5);
      });

      // Send set_preset('ultra') and select_display('\\\\.\\DISPLAY2') back-to-back
      ws.send(JSON.stringify({ type: 'set_preset', id: 'p-1', presetId: 'ultra' }));
      ws.send(JSON.stringify({ type: 'select_display', id: 'd-1', displayId: '\\\\.\\DISPLAY2' }));

      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (setPresetCount === 1 && typeof resolveSetPreset === 'function') {
            clearInterval(check);
            resolve();
          }
        }, 5);
      });

      // While setPreset is still in flight, selectDisplay must NOT have started yet
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(events.some((e) => e.ev === 'selectDisplay_begin'), false);
      assert.equal(startStreamCalls.length, 1);

      const finishFirstPreset = resolveSetPreset;
      resolveSetPreset = null;
      finishFirstPreset();

      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const check = setInterval(() => {
          const gotPreset = wsMessages.some((m) => m.type === 'preset_changed' && m.id === 'p-1');
          const gotDisplay = wsMessages.some((m) => m.type === 'display_changed' && m.id === 'd-1');
          if (gotPreset && gotDisplay) {
            clearInterval(check);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(check);
            reject(new Error('Timed out waiting for serialized preset_changed + display_changed'));
          }
        }, 5);
      });

      assert.equal(startStreamCalls.length, 2);
      assert.equal(startStreamCalls[1].presetId, 'ultra');
      assert.equal(startStreamCalls[1].displayId, '\\\\.\\DISPLAY2');
      const statusMid = daemon.getStatus();
      assert.equal(statusMid.transport.activePreset.id, 'ultra');
      assert.equal(statusMid.transport.activeDisplay, '\\\\.\\DISPLAY2');

      const idxPresetEnd = events.findIndex((e) => e.ev === 'setPreset_end' && e.count === 1);
      const idxSelectBegin = events.findIndex((e) => e.ev === 'selectDisplay_begin');
      assert.ok(idxPresetEnd >= 0 && idxSelectBegin > idxPresetEnd);

      // Now verify set_preset + immediate disconnect while in flight obeys R8-GAP-01 idle-stop
      ws.send(JSON.stringify({ type: 'set_preset', id: 'p-2', presetId: 'balanced' }));
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (setPresetCount === 2 && typeof resolveSetPreset === 'function') {
            clearInterval(check);
            resolve();
          }
        }, 5);
      });
      const closedP = new Promise((r) => ws.once('close', r));
      ws.close();
      await closedP;
      await new Promise((r) => setTimeout(r, 20));
      resolveSetPreset();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(stopStreamCalls, 1);
      assert.equal(daemon.getStatus().transport.streaming, false);
      assert.equal(daemon.getStatus().transport.activeClients, 0);
      assert.equal(daemon.getStatus().transport.activePreset.id, 'balanced');
    } finally {
      HostAgentBridge.prototype.start = origStart;
      HostAgentBridge.prototype.listDisplays = origListDisplays;
      HostAgentBridge.prototype.startStream = origStartStream;
      HostAgentBridge.prototype.setPreset = origSetPreset;
      HostAgentBridge.prototype.selectDisplay = origSelectDisplay;
      HostAgentBridge.prototype.stopStream = origStopStream;
      HostAgentBridge.prototype.releaseAllKeys = origReleaseAll;
      HostAgentBridge.prototype.close = origClose;
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });
});
