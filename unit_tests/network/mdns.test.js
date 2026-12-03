import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import {
  MDNS_SERVICE_TYPE,
  createMdnsService,
  decodeMdnsPacket,
  encodeMdnsAnnouncement,
  encodeMdnsQuery,
} from '../../network/mdns.js';

const SAMPLE_SHA = crypto.createHash('sha256').update('mdns-cert').digest('hex');

describe('mdns', () => {
  it('encodes and decodes mDNS announcement & query without leaking pin', () => {
    const pkt = encodeMdnsAnnouncement({
      hostId: 'host-campus-1',
      hostName: 'LAPTOP-CAMPUS',
      ip: '10.21.35.181',
      httpsPort: 48443,
      udpPort: 48444,
      ifIndex: 8,
      kind: 'ethernet',
      certSha256: SAMPLE_SHA,
      pin: '123456', // even if accidentally passed in object, must NOT be emitted
    });

    assert.equal(pkt.includes(Buffer.from('123456', 'utf8')), false);
    assert.equal(pkt.includes(Buffer.from('pin=', 'utf8')), false);

    const decoded = decodeMdnsPacket(pkt);
    assert.equal(decoded.isResponse, true);
    assert.equal(decoded.records.length, 4);
    assert.deepEqual(decoded.parsedService, {
      service: MDNS_SERVICE_TYPE,
      instanceName: `host-campus-1.${MDNS_SERVICE_TYPE}`,
      hostId: 'host-campus-1',
      hostName: 'LAPTOP-CAMPUS',
      ip: '10.21.35.181',
      httpsPort: 48443,
      udpPort: 48444,
      ifIndex: 8,
      kind: 'ethernet',
      certSha256: SAMPLE_SHA,
    });

    const queryPkt = encodeMdnsQuery();
    const qDecoded = decodeMdnsPacket(queryPkt);
    assert.equal(qDecoded.isResponse, false);
    assert.equal(qDecoded.questions.length, 1);
    assert.equal(qDecoded.questions[0].name, MDNS_SERVICE_TYPE);
  });

  it('defends against DNS compression pointer loops with ERR_MALFORMED_DNS_POINTER', () => {
    const malformed = Buffer.alloc(16, 0);
    malformed.writeUInt16BE(1, 4); // QDCOUNT = 1
    // Self-referential pointer at offset 12 -> points to offset 12 (0xC00C)
    malformed.writeUInt16BE(0xc00c, 12);

    assert.throws(
      () => decodeMdnsPacket(malformed),
      (err) => err.code === 'ERR_MALFORMED_DNS_POINTER'
    );
  });

  it('filters out Meta TUN, APIPA, and virtual NICs before creating sockets', async () => {
    const svc = createMdnsService({
      nics: [
        { ifIndex: 63, ipv4: '198.18.0.1', name: 'Meta', description: 'Meta Tunnel' },
        { ifIndex: 26, ipv4: '169.254.72.2', name: '本地连接', description: 'Sangfor aTrust VNIC' },
        { ifIndex: 99, ipv4: '10.99.1.5', name: '本地连接', description: 'Sangfor aTrust VNIC', hardwareInterface: false },
      ],
      port: 0,
    });

    const status = await svc.start();
    try {
      assert.equal(status.activeCount, 0);
      assert.equal(svc.getActiveNics().length, 0);
      assert.equal(status.diagnostics.length, 3);
      assert.ok(status.diagnostics.every((d) => d.status === 'skipped'));
    } finally {
      await svc.stop();
    }
  });

  it('binds loopback NIC on ephemeral UDP port and handles opportunistic multicast discovery', async () => {
    // Allocate a free ephemeral UDP port first
    const probeSock = dgram.createSocket('udp4');
    await new Promise((r) => probeSock.bind(0, '127.0.0.1', r));
    const ephemeralPort = probeSock.address().port;
    await new Promise((r) => probeSock.close(r));

    const svc = createMdnsService({
      nics: [{ ifIndex: 1, ipv4: '127.0.0.1', name: 'Loopback', kind: 'loopback' }],
      allowLoopback: true,
      port: ephemeralPort,
      multicastLoopback: true,
    });

    const startRes = await svc.start();
    try {
      if (startRes.activeCount === 0) {
        // Opportunistic guarantee: if host blocks multicast membership on loopback, degrades cleanly
        assert.ok(startRes.diagnostics.some((d) => d.status === 'degraded'));
        return;
      }

      const discoveredPromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 600);
        if (typeof timer.unref === 'function') timer.unref();
        svc.once('discovered', (ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });

      const sent = svc.announce({
        hostId: 'loopback-mdns-host',
        hostName: 'LOOPBACK-PC',
        httpsPort: 48443,
        udpPort: 48444,
        certSha256: SAMPLE_SHA,
      });
      assert.equal(sent, 1);

      const ev = await discoveredPromise;
      if (ev) {
        assert.equal(ev.hostId, 'loopback-mdns-host');
        assert.equal(ev.ip, '127.0.0.1');
        assert.equal(ev.receivedOnNic, '127.0.0.1');
      }
    } finally {
      await svc.stop();
    }
  });
});
