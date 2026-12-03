import crypto from 'node:crypto';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import {
  authenticateWss,
  createTempDir,
  createUdpCrReceiver,
  decodeCr40AudioStrict,
  fetchDaemonPairing,
  getPhysicalNicsLocal,
  recvCr40VideoFrames,
  startHostDaemon,
  startRendezvousDaemon,
  startWinClientBridge,
} from './_t3_t4_helpers.mjs';
import { ipInCidr } from '../../../network/nic_classifier.js';
import { createPinnedUdpSocket, verifyCrossSubnetEgress } from '../../../network/unicast_pin.js';
import { parseBundleInput } from '../../../network/bundle.js';
import { probeAndSelectBestEndpoint } from '../../../network/endpoint_racer.js';
import { registerHost, resolveHost } from '../../../network/rendezvous.js';
import { generateLanLeafCert, generateRootCa } from '../../../network/tls_ca.js';
import { checkRouteSafety, directFetch } from '../../../network/proxy_guard.js';

function startLocalTrapProxy(ctx) {
  let proxyHits = 0;
  const server = http.createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(418, { 'Content-Type': 'text/plain' });
    res.end('TRAP_PROXY_HIT');
  });
  server.on('connect', (_req, socket) => {
    proxyHits += 1;
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      ctx.onCleanup(
        () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          })
      );
      resolve({
        url: `http://127.0.0.1:${port}`,
        getHits: () => proxyHits,
      });
    });
  });
}

export const tests = [
  {
    id: 'T3-PAIR-01',
    tier: 3,
    features: ['F2.1', 'F2.2'],
    title: 'NIC classifier -> Winsock IP_UNICAST_IF=31 egress pinning & win_client NIC selection',
    description:
      'Enumerates real local physical campus NICs (excluding Meta 198.18/15, APIPA, aTrust), verifies IP_UNICAST_IF=31 cross-subnet bypass, and confirms win_client.js pins to the selected physical NIC.',
    timeoutMs: 35000,
    async run(ctx) {
      const { validNics, rejectedNics, physicalNics, hasMetaTun } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');
      ctx.assert.ok(physicalNics.length >= 1, 'Expected >= 1 Windows physical campus candidate');

      for (const n of validNics) {
        ctx.assert.equal(ipInCidr(n.ipv4, '198.18.0.0/15'), false, `TUN IP leaked into validNics: ${n.ipv4}`);
        ctx.assert.equal(ipInCidr(n.ipv4, '169.254.0.0/16'), false, `APIPA IP leaked into validNics: ${n.ipv4}`);
        ctx.assert.equal(ipInCidr(n.ipv4, '127.0.0.0/8'), false, `Loopback leaked into validNics: ${n.ipv4}`);
        const egress = verifyCrossSubnetEgress({
          ifIndex: n.ifIndex,
          localIpv4: n.ipv4,
          destIpv4: '10.21.40.10',
        });
        ctx.assert.equal(egress.pinnedBypassesMeta, true, `Pinned egress failed Meta bypass on ${n.ipv4}`);
        ctx.assert.equal(egress.pinned.ifIndex, n.ifIndex);

        const udp = createPinnedUdpSocket({ ifIndex: n.ifIndex, localIpv4: n.ipv4, port: 0 });
        try {
          ctx.assert.equal(udp.getPinnedIfIndex(), n.ifIndex, 'SO/IP_UNICAST_IF mismatch on pinned UDP socket');
        } finally {
          udp.close();
        }
      }

      const primaryNic = validNics[0];
      const daemon = await startHostDaemon(ctx, {
        nic: primaryNic.ipv4,
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const pairing = await fetchDaemonPairing(ctx, daemon, {
        ifIndex: primaryNic.ifIndex,
        localIpv4: primaryNic.ipv4,
      });

      const bridge = await startWinClientBridge(ctx, {
        uri: pairing.uri,
        caFile: daemon.caCertPath,
        nic: String(primaryNic.ifIndex),
        transport: 'udp',
        allowLoopback: false,
      });

      const statusRes = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
      ctx.assert.equal(statusRes.statusCode, 200);
      const st = statusRes.bodyJson;
      ctx.assert.equal(st.connected, true, `win_client failed to connect: ${JSON.stringify(st)}`);
      ctx.assert.equal(st.ipUnicastIf, 31);
      ctx.assert.equal(st.selectedLocalNic?.ifIndex, primaryNic.ifIndex);
      ctx.assert.equal(st.selectedLocalNic?.ipv4, primaryNic.ipv4);
      ctx.assert.equal(
        ipInCidr(st.selectedLocalNic?.ipv4, '198.18.0.0/15'),
        false,
        `selectedLocalNic must not be Meta TUN: ${st.selectedLocalNic?.ipv4}`
      );
      ctx.assert.equal(
        ipInCidr(st.selectedLocalNic?.ipv4, '169.254.0.0/16'),
        false,
        `selectedLocalNic must not be APIPA: ${st.selectedLocalNic?.ipv4}`
      );
      ctx.assert.equal(
        ipInCidr(st.selectedLocalNic?.ipv4, '127.0.0.0/8'),
        false,
        `selectedLocalNic must not be loopback: ${st.selectedLocalNic?.ipv4}`
      );
      for (const n of st.localNics || []) {
        ctx.assert.equal(ipInCidr(n.ipv4, '198.18.0.0/15'), false, `Meta TUN leaked into client localNics: ${n.ipv4}`);
        ctx.assert.equal(ipInCidr(n.ipv4, '169.254.0.0/16'), false, `APIPA leaked into client localNics: ${n.ipv4}`);
        ctx.assert.equal(ipInCidr(n.ipv4, '127.0.0.0/8'), false, `Loopback leaked into client localNics: ${n.ipv4}`);
      }
      const clientRejected = st.rejectedNics || [];
      if (hasMetaTun) {
        const metaRej = clientRejected.find(
          (r) =>
            ipInCidr(r.ipv4 || '', '198.18.0.0/15') ||
            /\bmeta\b|meta\s*tunnel/i.test(`${r.name || ''} ${r.description || ''}`)
        );
        ctx.assert.ok(metaRej, `Expected Meta adapter in win_client rejectedNics: ${JSON.stringify(clientRejected)}`);
      }
      for (const exp of rejectedNics.filter((r) => r.reason === 'META_TUN_CIDR' || r.reason === 'APIPA_CIDR')) {
        ctx.assert.ok(
          clientRejected.some((r) => r.ifIndex === exp.ifIndex && r.reason === exp.reason),
          `Missing rejected NIC ${exp.name} (${exp.ipv4}, ${exp.reason}) in win_client rejectedNics`
        );
      }

      return {
        metrics: {
          validNicCount: validNics.length,
          selectedIfIndex: primaryNic.ifIndex,
          selectedIpv4: primaryNic.ipv4,
          activeTransport: st.activeTransport,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-02',
    tier: 3,
    features: ['F2.1', 'F2.3'],
    title: 'NIC filtering -> campusrdp://v1/ bundle, rendezvous register/resolve & endpoint racer',
    description:
      'Verifies pairing bundles, rendezvous directory registration, and endpoint_racer pre-filter Meta TUN/APIPA endpoints while selecting reachable campus NIC udp+wss endpoints.',
    timeoutMs: 30000,
    async run(ctx) {
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');
      const primaryNic = validNics[0];

      const rv = await startRendezvousDaemon(ctx, { host: primaryNic.ipv4 });
      const roomCode = `T3P2${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      // Reject pure TUN/APIPA endpoints at rendezvous
      await ctx.assert.rejects(
        () =>
          registerHost(rv.baseUrl, {
            hostId: 'bad-tun-host',
            hostName: 'BadTunHost',
            roomCode: 'BADTUN',
            endpoints: [
              { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, kind: 'tun' },
              { ip: '169.254.72.2', httpsPort: 48443, udpPort: 48444, ifIndex: 26, kind: 'apipa' },
            ],
            certSha256: 'a'.repeat(64),
          }),
        (err) => err.code === 'ERR_NO_VALID_CAMPUS_ENDPOINTS'
      );

      const daemon = await startHostDaemon(ctx, {
        nic: 'auto',
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
        rendezvousUrl: rv.baseUrl,
        roomCode,
      });

      const pairing = await fetchDaemonPairing(ctx, daemon, {
        ifIndex: primaryNic.ifIndex,
        localIpv4: primaryNic.ipv4,
      });
      const parsed = parseBundleInput(pairing.uri);
      ctx.assert.ok(parsed.endpoints.length >= 1);
      for (const ep of parsed.endpoints) {
        ctx.assert.equal(ipInCidr(ep.ip, '198.18.0.0/15'), false);
        ctx.assert.equal(ipInCidr(ep.ip, '169.254.0.0/16'), false);
      }

      const resolved = await resolveHost(rv.baseUrl, roomCode);
      ctx.assert.ok(resolved, 'Host not found in rendezvous by roomCode');
      ctx.assert.equal(resolved.pin, undefined, 'Rendezvous must strip PIN');
      ctx.assert.equal(resolved.certSha256, daemon.certSha256);

      const candidatePool = [
        { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, kind: 'tun' },
        { ip: '169.254.1.2', httpsPort: 48443, udpPort: 48444, ifIndex: 26, kind: 'apipa' },
        ...parsed.endpoints,
      ];

      const raceResult = await probeAndSelectBestEndpoint(candidatePool, {
        expectedCertSha256: daemon.certSha256,
        timeoutMs: 2500,
      });

      ctx.assert.ok(raceResult.selected, `Endpoint racer found no reachable endpoint: ${JSON.stringify(raceResult)}`);
      ctx.assert.equal(ipInCidr(raceResult.selected.ip, '198.18.0.0/15'), false);
      ctx.assert.equal(ipInCidr(raceResult.selected.ip, '169.254.0.0/16'), false);

      const metaAttempt = (raceResult.rejected || []).find((a) => a.endpoint.ip === '198.18.0.1');
      const apipaAttempt = (raceResult.rejected || []).find((a) => a.endpoint.ip === '169.254.1.2');
      ctx.assert.equal(metaAttempt?.reason, 'REJECTED_META_TUN');
      ctx.assert.equal(apipaAttempt?.reason, 'REJECTED_APIPA');

      return {
        metrics: {
          selectedIp: raceResult.selected.ip,
          mode: raceResult.selected.transportMode,
          rankedCount: raceResult.ranked.length,
          rejectedCount: raceResult.rejected.length,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-03',
    tier: 3,
    features: ['F2.2', 'F2.4'],
    title: 'IP_UNICAST_IF=31 pinned sockets + directFetch proxy trap bypass + certSha256 pinning',
    description:
      'Verifies pinned directFetch and win_client.js bypass poisoned HTTP_PROXY/HTTPS_PROXY/NODE_USE_ENV_PROXY=1 trap proxy (0 hits) while enforcing exact leaf certSha256 pinning.',
    timeoutMs: 35000,
    async run(ctx) {
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');
      const nic = validNics[0];
      const trap = await startLocalTrapProxy(ctx);

      const poisonedEnv = {
        ...process.env,
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        ALL_PROXY: trap.url,
        NODE_USE_ENV_PROXY: '1',
      };

      const daemon = await startHostDaemon(ctx, {
        nic: nic.ipv4,
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
        env: poisonedEnv,
      });

      const okRes = await directFetch(`${daemon.httpsUrl}/api/status`, {
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        allowLoopback: false,
      });
      ctx.assert.equal(okRes.status, 200);
      const statusJson = await okRes.json();
      ctx.assert.equal(statusJson.transport.ipUnicastIf, 31);
      ctx.assert.equal(trap.getHits(), 0, 'directFetch hit local trap proxy!');

      // Wrong certSha256 must fail with CERT_MISMATCH
      await ctx.assert.rejects(
        () =>
          directFetch(`${daemon.httpsUrl}/api/status`, {
            ifIndex: nic.ifIndex,
            localIpv4: nic.ipv4,
            certSha256: '0'.repeat(64),
            allowLoopback: false,
          }),
        (err) => err.code === 'CERT_MISMATCH' || /CERT_MISMATCH|mismatch/i.test(err.message)
      );

      // win_client.js launched with poisoned proxy env must still connect directly without hitting trap proxy
      const bridge = await startWinClientBridge(ctx, {
        host: nic.ipv4,
        port: daemon.httpsPort,
        udpPort: daemon.udpPort,
        pin: daemon.pin,
        certSha256: daemon.certSha256,
        caFile: daemon.caCertPath,
        nic: String(nic.ifIndex),
        transport: 'udp',
        allowLoopback: false,
        env: poisonedEnv,
      });

      const clientStatus = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
      ctx.assert.equal(clientStatus.bodyJson.connected, true);
      ctx.assert.equal(trap.getHits(), 0, 'win_client.js hit trap proxy!');

      const routeSafety = checkRouteSafety(nic.ipv4, { validNics });
      ctx.assert.equal(routeSafety.blocked, false);
      ctx.assert.equal(routeSafety.safe, true);

      return { metrics: { proxyHits: trap.getHits(), activeTransport: clientStatus.bodyJson.activeTransport } };
    },
  },
  {
    id: 'T3-PAIR-04',
    tier: 3,
    features: ['F2.3', 'F2.4'],
    title: 'Rendezvous discovery + /ca.crt Root CA verification & wrong-PIN rejection',
    description:
      'Registers host_daemon in rendezvous.js, fetches /ca.crt Root CA, verifies wrong PIN rejection over WSS, and connects win_client.js via --rendezvous --room --cert-sha256.',
    timeoutMs: 35000,
    async run(ctx) {
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');
      const nic = validNics[0];

      const rv = await startRendezvousDaemon(ctx, { host: nic.ipv4 });
      const roomCode = `RV${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const daemon = await startHostDaemon(ctx, {
        nic: nic.ipv4,
        allowLoopback: false,
        pin: '654321',
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
        rendezvousUrl: rv.baseUrl,
        roomCode,
      });

      const caRes = await directFetch(`${daemon.httpsUrl}/ca.crt`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        allowLoopback: false,
      });
      ctx.assert.equal(caRes.status, 200);
      const caPem = await caRes.text();
      ctx.assert.match(caPem, /-----BEGIN CERTIFICATE-----/);
      const x509 = new crypto.X509Certificate(caPem);
      ctx.assert.equal(x509.ca, true, '/ca.crt must be a CA X.509 certificate');

      const resolved = await resolveHost(rv.baseUrl, roomCode);
      ctx.assert.ok(resolved);
      ctx.assert.equal(resolved.pin, undefined);
      ctx.assert.equal(resolved.certSha256, daemon.certSha256);

      // Wrong PIN over strict CA-verified WSS must fail with ERR_INVALID_PIN
      const badAuth = await authenticateWss(ctx, daemon.wssUrl, {
        pin: '000000',
        ca: caPem,
        rejectUnauthorized: true,
        expectError: true,
      });
      ctx.assert.equal(badAuth.authError.code, 'ERR_INVALID_PIN');

      const bridge = await startWinClientBridge(ctx, {
        rendezvous: rv.baseUrl,
        room: roomCode,
        pin: '654321',
        certSha256: daemon.certSha256,
        caFile: daemon.caCertPath,
        nic: String(nic.ifIndex),
        transport: 'wss',
        allowLoopback: false,
      });

      const statusRes = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
      ctx.assert.equal(statusRes.bodyJson.connected, true);
      ctx.assert.equal(statusRes.bodyJson.selectedEndpoint?.ip, nic.ipv4);

      return { metrics: { roomCode, caSubject: x509.subject } };
    },
  },
  {
    id: 'T3-PAIR-05',
    tier: 3,
    features: ['F2.2', 'F1.12'],
    title: 'IP_UNICAST_IF=31 pinned UDP (CRUH/CRUA/CRCK) + WSS 40B CR video/audio & NTP telemetry',
    description:
      'Verifies pinned UDP handshake (CRUH->CRUA hostIfIndex), CRCK reassembly of 40B CR 0x01/0x02 frames, NTP clock_ping/pong, telemetry_report ingestion, and WSS dual-channel framing.',
    timeoutMs: 35000,
    async run(ctx) {
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');
      const nic = validNics[0];

      const daemon = await startHostDaemon(ctx, {
        nic: nic.ipv4,
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'balanced',
      });

      // Leg 1: Pinned UDP channel
      const { conn: udpCtrlConn, authOk: udpAuth } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'udp',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });
      const clk = await ctx.proto.clockSync(udpCtrlConn, { samples: 5 });
      ctx.assert.ok(clk.minRttUs >= 0n);

      const udpRx = await createUdpCrReceiver(ctx, {
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        hostIp: nic.ipv4,
        hostUdpPort: daemon.udpPort,
        sessionToken: udpAuth.sessionToken,
      });
      ctx.assert.equal(udpRx.ack.hostIfIndex, nic.ifIndex, 'CRUA hostIfIndex mismatch');

      const udpVideo = await udpRx.waitForVideoFrames(5, 8000);
      const udpAudio = await udpRx.waitForAudioFrames(3, 8000);
      ctx.assert.ok(udpVideo.length >= 5);
      ctx.assert.ok(udpAudio.length >= 3);
      ctx.assert.equal(udpAudio[0].sampleRate, 48000);
      ctx.assert.equal(udpAudio[0].channels, 2);

      const sampleV = udpVideo[udpVideo.length - 1];
      const nowClientUs = Number(sampleV.tSendUs) + 500;
      ctx.proto.sendJson(udpCtrlConn, {
        type: 'telemetry_report',
        frameSeq: sampleV.seq,
        tRecvUs: String(nowClientUs),
        tDecUs: String(nowClientUs + 800),
        tRenUs: String(nowClientUs + 1000),
        clockOffsetUs: String(clk.offsetUs),
        rttUs: Number(clk.minRttUs),
      });

      await new Promise((r) => setTimeout(r, 150));
      const teleRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        headers: { Authorization: `Bearer ${udpAuth.sessionToken}` },
      });
      ctx.assert.equal(teleRes.status, 200);
      const tele = await teleRes.json();
      ctx.assert.ok(tele.network.udpStats.helloReceived >= 1);
      ctx.assert.ok(tele.network.udpStats.datagramsSent > 0);
      ctx.assert.ok(tele.stages.s1CaptureMs >= 0);

      await udpRx.close();
      await udpCtrlConn.close();

      // Leg 2: WSS fallback channel with 40B CR 0x01 + CR 0x02
      const { conn: wssConn } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });
      const wssVideo = await recvCr40VideoFrames(ctx, wssConn, { minCount: 3, timeoutMs: 8000 });
      ctx.assert.equal(wssVideo[0].headerBytes, 40);
      // Verify any CR 0x02 packet already queued or arriving next decodes strictly at 40B
      const rawAudioPkt = await new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const scan = () => {
          for (let i = 0; i < wssConn.packetQueue.length; i += 1) {
            const b = wssConn.packetQueue[i];
            if (b.length >= 3 && b[0] === 0x43 && b[1] === 0x52 && b[2] === 0x02) {
              wssConn.packetQueue.splice(i, 1);
              resolve(decodeCr40AudioStrict(b));
              return true;
            }
          }
          if (Date.now() >= deadline) {
            reject(new Error('Timed out waiting for WSS CR 0x02 packet'));
            return true;
          }
          return false;
        };
        if (scan()) return;
        const iv = setInterval(() => {
          if (scan()) clearInterval(iv);
        }, 30);
      });
      ctx.assert.equal(rawAudioPkt.format, 'cr40');
      ctx.assert.equal(rawAudioPkt.sampleRate, 48000);
      ctx.assert.equal(rawAudioPkt.channels, 2);

      return {
        metrics: {
          udpVideoCount: udpVideo.length,
          udpAudioCount: udpAudio.length,
          udpDatagramsSent: tele.network.udpStats.datagramsSent,
          wssVideoSeq: wssVideo[0].seq,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-24',
    tier: 3,
    features: ['F2.1', 'F2.4'],
    title: 'NIC classification -> TLS leaf SANs (10.21.x.x included, TUN/APIPA excluded) & proxy trap',
    description:
      'Verifies generateLanLeafCert rejects 198.18/15 and 169.254/16, host_daemon serves a leaf cert whose IP SANs cover valid physical campus NICs without TUN/APIPA, and directFetch ignores proxy traps.',
    timeoutMs: 30000,
    async run(ctx) {
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 valid physical campus NIC');

      const ca = generateRootCa();
      for (const badIp of ['198.18.0.1', '169.254.10.20']) {
        ctx.assert.throws(
          () => generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: [badIp] }),
          (err) => err.code === 'ERR_DISALLOWED_SAN_IP'
        );
      }

      const trap = await startLocalTrapProxy(ctx);
      const poisonedEnv = {
        ...process.env,
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        NODE_USE_ENV_PROXY: '1',
      };

      const daemon = await startHostDaemon(ctx, {
        nic: 'auto',
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
        env: poisonedEnv,
      });

      const statusRes = await directFetch(`${daemon.httpsUrl}/api/status`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
      });
      ctx.assert.equal(statusRes.status, 200);

      for (const ep of daemon.endpoints) {
        const certInfo = await ctx.env.inspectTlsCert(ep.ip, ep.httpsPort, {
          ca: daemon.caCertPem,
          rejectUnauthorized: true,
        });
        ctx.assert.equal(certInfo.authorized, true);
        ctx.assert.ok(certInfo.ipSans.includes(ep.ip), `Leaf cert missing SAN for ${ep.ip}`);
        for (const ip of certInfo.ipSans) {
          ctx.assert.equal(ipInCidr(ip, '198.18.0.0/15'), false, `TUN IP in TLS SAN: ${ip}`);
          ctx.assert.equal(ipInCidr(ip, '169.254.0.0/16'), false, `APIPA IP in TLS SAN: ${ip}`);
        }
      }

      await ctx.assert.rejects(
        () => directFetch('https://198.18.0.1:48443/api/status', { allowLoopback: false }),
        (err) => err.code === 'ERR_DISALLOWED_ROUTE'
      );
      ctx.assert.equal(trap.getHits(), 0);

      return { metrics: { endpointCount: daemon.endpoints.length, proxyHits: trap.getHits() } };
    },
  },
];
