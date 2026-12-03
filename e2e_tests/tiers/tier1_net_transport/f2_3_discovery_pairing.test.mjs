import dgram from 'node:dgram';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import {
  createPairingBundle,
  generateBundleQr,
  generatePin,
  parseBundleInput,
  serializeBundleUri,
} from '../../../network/bundle.js';
import {
  createUdpProbeEchoHandler,
  probeAndSelectBestEndpoint,
} from '../../../network/endpoint_racer.js';
import {
  createMdnsService,
  decodeMdnsPacket,
  encodeMdnsAnnouncement,
} from '../../../network/mdns.js';
import {
  registerHost,
  resolveHost,
  unregisterHost,
} from '../../../network/rendezvous.js';
import { ensureLanCerts } from '../../../network/tls_ca.js';

async function getFreePort(protocol = 'tcp') {
  if (protocol === 'udp') {
    const sock = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(0, '127.0.0.1', resolve);
    });
    const { port } = sock.address();
    await new Promise((resolve) => sock.close(resolve));
    return port;
  }
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

export const tests = [
  {
    id: 'T1-F2.3-01',
    tier: 1,
    features: ['F2.3'],
    title: 'Multi-NIC pairing bundle URI/JSON roundtrip and virtual NIC filtering',
    description:
      'Creates a pairing bundle with valid campus NICs plus Meta/APIPA/virtual NICs, serializes to campusrdp://v1/, and verifies both parseBundleInput and ctx.env.parsePairingUri.',
    timeoutMs: 10000,
    async run(ctx) {
      const sha = 'a'.repeat(64);
      const pin = generatePin(6);
      ctx.assert.match(pin, /^\d{6}$/);

      const bundle = createPairingBundle({
        hostId: 'host-campus-01',
        hostName: 'Dorm-Win11',
        httpsPort: 48443,
        udpPort: 48444,
        pin,
        certSha256: sha,
        nics: [
          { ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100, isWireless: false },
          { ifIndex: 9, ipv4: '10.21.161.63', linkSpeedMbps: 229, isWireless: true },
          { ifIndex: 63, ipv4: '198.18.0.1', name: 'Meta', isVirtual: true },
          { ifIndex: 26, ipv4: '169.254.72.2', name: '本地连接', description: 'Sangfor aTrust VNIC' },
        ],
      });

      ctx.assert.equal(bundle.v, 1);
      ctx.assert.equal(bundle.endpoints.length, 2);
      ctx.assert.deepEqual(
        bundle.endpoints.map((e) => e.ip),
        ['10.21.35.181', '10.21.161.63']
      );

      const uri = serializeBundleUri(bundle);
      ctx.assert.ok(uri.startsWith('campusrdp://v1/'));

      const parsedByNetwork = parseBundleInput(uri);
      const parsedByHarness = ctx.env.parsePairingUri(uri);
      ctx.assert.deepEqual(parsedByNetwork, bundle);
      ctx.assert.deepEqual(parsedByHarness, bundle);
    },
  },

  {
    id: 'T1-F2.3-02',
    tier: 1,
    features: ['F2.3'],
    title: 'QR code generation produces terminal, SVG, and valid PNG encoding URI',
    description:
      'Generates QR code outputs for a campusrdp://v1/ bundle and validates SVG markup and PNG signature bytes.',
    timeoutMs: 10000,
    async run(ctx) {
      const bundle = createPairingBundle({
        hostId: 'host-qr-01',
        hostName: 'Lab-PC',
        pin: '123456',
        certSha256: 'b'.repeat(64),
        nics: [{ ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100, isWireless: false }],
      });
      const expectedUri = serializeBundleUri(bundle);

      const qr = await generateBundleQr(bundle, { format: 'all', payloadType: 'uri' });
      ctx.assert.equal(qr.payload, expectedUri);
      ctx.assert.ok(typeof qr.terminal === 'string' && qr.terminal.length > 20);
      ctx.assert.ok(typeof qr.svg === 'string' && qr.svg.includes('<svg') && qr.svg.includes('</svg>'));
      ctx.assert.ok(
        typeof qr.pngDataUrl === 'string' && qr.pngDataUrl.startsWith('data:image/png;base64,')
      );

      const pngBuf = Buffer.from(qr.pngDataUrl.split(',')[1], 'base64');
      ctx.assert.deepEqual([...pngBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const qrJson = await generateBundleQr(bundle, { format: 'all', payloadType: 'json' });
      ctx.assert.deepEqual(parseBundleInput(qrJson.payload), bundle);
      ctx.assert.ok(typeof qrJson.terminal === 'string' && qrJson.terminal.length > 20);
      ctx.assert.ok(typeof qrJson.svg === 'string' && qrJson.svg.includes('<svg') && qrJson.svg.includes('</svg>'));
      ctx.assert.ok(
        typeof qrJson.pngDataUrl === 'string' && qrJson.pngDataUrl.startsWith('data:image/png;base64,')
      );
      const jsonPngBuf = Buffer.from(qrJson.pngDataUrl.split(',')[1], 'base64');
      ctx.assert.deepEqual([...jsonPngBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    },
  },

  {
    id: 'T1-F2.3-03',
    tier: 1,
    features: ['F2.3'],
    title: 'Parallel endpoint racer prefers udp+wss over wss_only and pre-rejects TUN/APIPA',
    description:
      'Starts local TLS+UDP echo and TLS-only endpoints on 127.0.0.1, races them alongside Meta/APIPA/unreachable endpoints, and verifies selection & rejection diagnostics.',
    timeoutMs: 15000,
    async run(ctx) {
      const certs = ensureLanCerts([], ctx.artifactsDir, { includeLoopback: true });

      const tlsFullSrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      const tlsOnlySrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      const udpSrv = dgram.createSocket('udp4');
      const deadPort = await getFreePort('tcp');

      ctx.onCleanup(() => new Promise((r) => tlsFullSrv.close(() => r())));
      ctx.onCleanup(() => new Promise((r) => tlsOnlySrv.close(() => r())));
      ctx.onCleanup(() => new Promise((r) => udpSrv.close(() => r())));

      await Promise.all([
        new Promise((r, j) => {
          tlsFullSrv.once('error', j);
          tlsFullSrv.listen(0, '127.0.0.1', r);
        }),
        new Promise((r, j) => {
          tlsOnlySrv.once('error', j);
          tlsOnlySrv.listen(0, '127.0.0.1', r);
        }),
        new Promise((r, j) => {
          udpSrv.once('error', j);
          udpSrv.bind(0, '127.0.0.1', r);
        }),
      ]);

      const detachEcho = createUdpProbeEchoHandler(udpSrv);
      ctx.onCleanup(detachEcho);

      const fullHttpsPort = tlsFullSrv.address().port;
      const fullUdpPort = udpSrv.address().port;
      const wssOnlyPort = tlsOnlySrv.address().port;

      const race = await probeAndSelectBestEndpoint(
        [
          { ip: '198.18.0.1', httpsPort: fullHttpsPort, udpPort: fullUdpPort, ifIndex: 63, kind: 'meta' },
          { ip: '169.254.1.2', httpsPort: fullHttpsPort, udpPort: fullUdpPort, ifIndex: 26, kind: 'apipa' },
          { ip: '127.0.0.1', httpsPort: wssOnlyPort, udpPort: deadPort, ifIndex: 1, linkSpeedMbps: 1000, kind: 'wifi' },
          { ip: '127.0.0.1', httpsPort: fullHttpsPort, udpPort: fullUdpPort, ifIndex: 1, linkSpeedMbps: 100, kind: 'ethernet' },
          { ip: '127.0.0.1', httpsPort: deadPort, udpPort: deadPort, ifIndex: 1, linkSpeedMbps: 1000, kind: 'ethernet' },
        ],
        {
          allowLoopback: true,
          expectedCertSha256: certs.certSha256,
          timeoutMs: 1200,
          udpTimeoutMs: 400,
          staggerMs: 10,
          settleWindowMs: 400,
        }
      );

      ctx.assert.ok(race.selected, 'Expected a reachable selected endpoint');
      ctx.assert.equal(race.selected.transportMode, 'udp+wss');
      ctx.assert.equal(race.selected.endpoint.httpsPort, fullHttpsPort);
      ctx.assert.equal(race.rejected.length, 2);
      ctx.assert.deepEqual(
        race.rejected.map((r) => r.reason),
        ['REJECTED_META_TUN', 'REJECTED_APIPA']
      );
      ctx.assert.equal(race.diagnostics.hasReachable, true);
    },
  },

  {
    id: 'T1-F2.3-04',
    tier: 1,
    features: ['F2.3'],
    title: 'Live rendezvous.js subprocess registers, resolves by hostId/roomCode, and strips PIN',
    description:
      'Spawns node network/rendezvous.js on an ephemeral port, verifies /api/v1/health, registers a host with a PIN (ensuring PIN is stripped), resolves by hostId & roomCode, and unregisters.',
    timeoutMs: 15000,
    async run(ctx) {
      const cliPath = path.join(ctx.workspaceRoot, 'network', 'rendezvous.js');
      const port = await getFreePort('tcp');
      const baseUrl = `http://127.0.0.1:${port}`;

      const handle = await ctx.proc.spawnManaged(process.execPath, [cliPath], {
        cwd: ctx.workspaceRoot,
        checkExistsPath: cliPath,
        env: {
          RENDEZVOUS_HOST: '127.0.0.1',
          RENDEZVOUS_PORT: String(port),
        },
        readyPattern: /listening on http:\/\/127\.0\.0\.1:\d+/i,
        readyTimeoutMs: 8000,
      });
      ctx.onCleanup(() => handle.stop());

      const health = await ctx.env.fetchHttps(`${baseUrl}/api/v1/health`);
      ctx.assert.equal(health.statusCode, 200);
      ctx.assert.equal(health.bodyJson.ok, true);
      ctx.assert.equal(health.bodyJson.mediaRelay, false);

      const reg = await registerHost(baseUrl, {
        hostId: 'campus-host-01',
        hostName: 'Dorm-Desktop',
        pin: '998877',
        certSha256: 'c'.repeat(64),
        endpoints: [
          { ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444, ifIndex: 8, linkSpeedMbps: 100, kind: 'ethernet' },
          { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, kind: 'meta' },
        ],
        ttlSec: 60,
      });

      ctx.assert.equal(reg.ok, true);
      ctx.assert.equal(reg.mediaRelay, false);
      ctx.assert.equal(reg.endpoints.length, 1);
      ctx.assert.equal(reg.endpoints[0].ip, '10.21.35.181');
      ctx.assert.equal('pin' in reg, false, 'Rendezvous must never return or store pin');
      ctx.assert.ok(typeof reg.roomCode === 'string' && reg.roomCode.length >= 4);

      const byHostId = await resolveHost(baseUrl, 'campus-host-01');
      const byRoomLower = await resolveHost(baseUrl, reg.roomCode.toLowerCase());
      ctx.assert.equal(byHostId.hostId, 'campus-host-01');
      ctx.assert.equal(byRoomLower.roomCode, reg.roomCode);
      ctx.assert.equal('pin' in byRoomLower, false);

      const del = await unregisterHost(baseUrl, 'campus-host-01');
      ctx.assert.equal(del.ok, true);
      ctx.assert.equal(del.deleted, true);

      const afterDel = await resolveHost(baseUrl, reg.roomCode);
      ctx.assert.equal(afterDel, null);
    },
  },

  {
    id: 'T1-F2.3-05',
    tier: 1,
    features: ['F2.3'],
    title: 'Opportunistic mDNS announcement/decoding works on same-subnet without leaking PIN',
    description:
      'Verifies encodeMdnsAnnouncement/decodeMdnsPacket roundtrip and live createMdnsService discovery over loopback ephemeral port without emitting PIN in TXT records.',
    timeoutMs: 15000,
    async run(ctx) {
      const sha = 'd'.repeat(64);
      const rawPkt = encodeMdnsAnnouncement({
        hostId: 'mdns-host-01',
        hostName: 'Campus-PC',
        ip: '10.21.35.181',
        httpsPort: 48443,
        udpPort: 48444,
        ifIndex: 8,
        kind: 'ethernet',
        certSha256: sha,
        pin: '654321',
      });
      ctx.assert.equal(rawPkt.includes('654321'), false, 'mDNS packet must never include PIN');
      ctx.assert.equal(rawPkt.includes('pin='), false, 'mDNS TXT must never include pin= key');

      const decoded = decodeMdnsPacket(rawPkt);
      ctx.assert.equal(decoded.isResponse, true);
      ctx.assert.equal(decoded.parsedService.hostId, 'mdns-host-01');
      ctx.assert.equal(decoded.parsedService.ip, '10.21.35.181');
      ctx.assert.equal(decoded.parsedService.httpsPort, 48443);
      ctx.assert.equal(decoded.parsedService.udpPort, 48444);
      ctx.assert.equal(decoded.parsedService.certSha256, sha);

      const mdnsPort = await getFreePort('udp');
      const svc = createMdnsService({
        nics: [
          { ifIndex: 1, ipv4: '127.0.0.1', kind: 'loopback' },
          { ifIndex: 63, ipv4: '198.18.0.1', isVirtual: true },
        ],
        allowLoopback: true,
        port: mdnsPort,
        multicastLoopback: true,
      });
      ctx.onCleanup(() => svc.stop());

      const startInfo = await svc.start();
      ctx.assert.equal(startInfo.activeCount, 1);
      ctx.assert.equal(svc.getActiveNics()[0].ipv4, '127.0.0.1');

      const discoveredPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mDNS discovery timed out')), 3000);
        svc.once('discovered', (info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });

      const sent = svc.announce({
        hostId: 'mdns-live-01',
        hostName: 'Loopback-Host',
        httpsPort: 48443,
        udpPort: 48444,
        certSha256: sha,
      });
      ctx.assert.equal(sent, 1);

      const discovered = await discoveredPromise;
      ctx.assert.equal(discovered.hostId, 'mdns-live-01');
      ctx.assert.equal(discovered.httpsPort, 48443);
    },
  },
];
