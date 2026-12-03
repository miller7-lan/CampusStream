import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  IP_UNICAST_IF,
  createPinnedUdpSocket,
  ipInCidr,
  listValidCampusNics,
  verifyCrossSubnetEgress,
} from '../../network/index.js';
import { AuthManager } from '../../transport/auth.js';
import {
  UdpFrameReassembler,
  decodeUdpAck,
  encodeCrVideoPacket,
  encodeUdpHello,
} from '../../transport/protocol.js';
import { UdpMediaServer } from '../../transport/udp_media.js';
import { buildUdpProbePacket, parseUdpProbePacket } from '../../network/endpoint_racer.js';

describe('transport/udp_media (IP_UNICAST_IF=31, CRDP probe echo, CRUH/CRUA, >450KB 0%-loss pacing)', () => {
  it('verifies IP_UNICAST_IF=31, echoes CRDP probes, registers CRUH/CRUA, and delivers 450KB CR frames with 0% loss', async () => {
    assert.equal(IP_UNICAST_IF, 31);
    const physicalNics = listValidCampusNics();
    for (const nic of physicalNics) {
      const egress = verifyCrossSubnetEgress({
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        destIpv4: '10.21.40.20',
      });
      assert.equal(egress.pinnedBypassesMeta, true);
      assert.equal(ipInCidr(egress.pinned.srcIp, '198.18.0.0/15'), false);
    }

    const loopbackNic = {
      ifIndex: 1,
      name: 'Loopback',
      ipv4: '127.0.0.1',
      kind: 'loopback',
      linkSpeedMbps: 10000,
    };

    const auth = new AuthManager({ pin: '112233' });
    const login = auth.authenticatePin('112233', '127.0.0.1');
    assert.equal(login.ok, true);

    const server = new UdpMediaServer({
      nics: [loopbackNic],
      port: 0,
      authManager: auth,
      allowLoopback: true,
    });
    const clientSock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    const reassembler = new UdpFrameReassembler({ maxInFlight: 32, ttlMs: 150 });

    try {
      const endpoints = await server.start();
      assert.equal(endpoints.length, 1);
      assert.equal(endpoints[0].ifIndex, 1);
      const udpPort = endpoints[0].udpPort;

      // 1. CRDP probe echo on same UDP port
      const probeNonce = crypto.randomBytes(11);
      const probeReply = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('CRDP probe timeout')), 2000);
        const onMsg = (buf) => {
          const parsed = parseUdpProbePacket(buf);
          if (parsed) {
            clearTimeout(t);
            clientSock.off('message', onMsg);
            resolve(parsed);
          }
        };
        clientSock.on('message', onMsg);
        clientSock.send(buildUdpProbePacket(probeNonce), udpPort, '127.0.0.1');
      });
      assert.deepEqual(probeReply.nonce, probeNonce);

      // 2. CRUH / CRUA registration handshake
      const helloNonce = crypto.randomBytes(8);
      const ack = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('CRUH/CRUA timeout')), 2000);
        const onMsg = (buf) => {
          const parsed = decodeUdpAck(buf);
          if (parsed && parsed.clientNonce.equals(helloNonce)) {
            clearTimeout(t);
            clientSock.off('message', onMsg);
            resolve(parsed);
          }
        };
        clientSock.on('message', onMsg);
        clientSock.send(encodeUdpHello({ token: login.sessionToken, clientNonce: helloNonce }), udpPort, '127.0.0.1');
      });
      assert.equal(ack.hostIfIndex, 1);
      assert.equal(server.getPeers().length, 1);

      // 3. Deliver 450 KB keyframe + multiple small frames via 32-pkt micro-paced UDP
      const bigPayload = crypto.randomBytes(450 * 1024);
      const bigCr = encodeCrVideoPacket({
        seq: 1,
        width: 2560,
        height: 1440,
        fps: 60,
        presetId: 'max',
        isKeyframe: true,
        tCapUs: 10000n,
        tEncUs: 12000n,
        tSendUs: 12100n,
        payload: bigPayload,
      });

      const received = [];
      const donePromise = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`UDP media delivery timeout (got ${received.length}/4)`)), 5000);
        clientSock.on('message', (buf, rinfo) => {
          const res = reassembler.pushDatagram(buf, `${rinfo.address}:${rinfo.port}`);
          if (res && res.complete) {
            received.push(res.packet);
            if (received.length === 4) {
              clearTimeout(t);
              resolve();
            }
          }
        });
      });

      await Promise.all(server.broadcastCrPacket(bigCr, { isKeyframe: true, isAudio: false }));
      for (let seq = 2; seq <= 4; seq += 1) {
        const deltaCr = encodeCrVideoPacket({
          seq,
          width: 2560,
          height: 1440,
          fps: 60,
          presetId: 'max',
          isKeyframe: false,
          tCapUs: BigInt(seq * 16000),
          tEncUs: BigInt(seq * 16000 + 1000),
          tSendUs: BigInt(seq * 16000 + 1100),
          payload: Buffer.alloc(600, seq),
        });
        await Promise.all(server.broadcastCrPacket(deltaCr, { isKeyframe: false, isAudio: false }));
      }

      await donePromise;
      assert.equal(received.length, 4);
      assert.equal(received[0].seq, 1);
      assert.deepEqual(received[0].payload, bigPayload);
      assert.equal(reassembler.stats.incompleteFramesDropped, 0);
      assert.ok(server.stats.fecShardsSent >= 6);
      assert.equal(server.stats.fecFramesProtected, 1);

      // Per-peer fecPercent update & telemetry counters
      assert.equal(server.setPeerFecPercent(login.sessionToken, 25), 25);
      server.recordClientFecRecovery({
        sessionToken: login.sessionToken,
        fecRecoveredChunks: 3,
        fecRecoveredFrames: 1,
      });
      const tel = server.getTelemetry();
      assert.equal(tel.fecRecoveredChunks, 3);
      assert.equal(tel.fecRecoveredFrames, 1);
    } finally {
      await new Promise((r) => clientSock.close(r));
      await server.close();
    }
  });
});
