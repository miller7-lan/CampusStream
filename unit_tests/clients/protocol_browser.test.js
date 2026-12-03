import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ClockSyncClient,
  CR_FLAG_HEVC,
  CR_FLAG_KEYFRAME,
  CR_FLAG_PCM,
  CR_MSG_AUDIO,
  CR_MSG_VIDEO,
  decodeCrPacket,
  parsePairingInputBrowser,
  utf8ByteLength,
} from '../../client-shared/protocol_browser.js';
import {
  encodeCrAudioPacket,
  encodeCrVideoPacket,
} from '../../transport/protocol.js';

describe('client-shared/protocol_browser', () => {
  it('decodes 40-byte CR video packets with BigInt microsecond timestamps and flags', () => {
    const nal = Uint8Array.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]);
    const buf = encodeCrVideoPacket({
      seq: 42,
      width: 1920,
      height: 1080,
      fps: 60,
      presetId: 'balanced',
      isKeyframe: true,
      codec: 'hevc',
      tCapUs: 1234567890123n,
      tEncUs: 1234567895000n,
      tSendUs: 1234567896500n,
      payload: nal,
    });

    const decoded = decodeCrPacket(new Uint8Array(buf));
    assert.equal(decoded.msgType, CR_MSG_VIDEO);
    assert.equal(decoded.kind, 'video');
    assert.equal(decoded.isKeyframe, true);
    assert.equal(decoded.flags, CR_FLAG_KEYFRAME | CR_FLAG_HEVC);
    assert.equal(decoded.codec, 'hevc');
    assert.equal(decoded.seq, 42);
    assert.equal(decoded.width, 1920);
    assert.equal(decoded.height, 1080);
    assert.equal(decoded.fps, 60);
    assert.equal(decoded.presetId, 'balanced');
    assert.equal(decoded.tCapUs, 1234567890123n);
    assert.equal(decoded.tEncUs, 1234567895000n);
    assert.equal(decoded.tSendUs, 1234567896500n);
    assert.deepEqual(Array.from(decoded.payload), Array.from(nal));
  });

  it('decodes 40-byte CR audio packets (Opus and s16le PCM)', () => {
    const pcmData = new Uint8Array([1, 2, 3, 4]);
    const buf = encodeCrAudioPacket({
      seq: 99,
      sampleRate: 48000,
      channels: 2,
      frameMs: 10,
      codec: 'pcm',
      tCapUs: 5000n,
      tSendUs: 6000n,
      payload: pcmData,
    });

    const decoded = decodeCrPacket(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    assert.equal(decoded.msgType, CR_MSG_AUDIO);
    assert.equal(decoded.kind, 'audio');
    assert.equal(decoded.codec, 'pcm');
    assert.equal(decoded.flags, CR_FLAG_PCM);
    assert.equal(decoded.seq, 99);
    assert.equal(decoded.sampleRate, 48000);
    assert.equal(decoded.channels, 2);
    assert.equal(decoded.frameMs, 10);
    assert.deepEqual(Array.from(decoded.payload), [1, 2, 3, 4]);
  });

  it('rejects short or invalid CR magic packets', () => {
    assert.throws(() => decodeCrPacket(new Uint8Array(10)), /too short/);
    const bad = new Uint8Array(40);
    bad[0] = 0x41;
    bad[1] = 0x42;
    assert.throws(() => decodeCrPacket(bad), /Invalid CR packet magic/);
  });

  it('computes lowest-RTT-50% median clock offset and S3 transit latency', () => {
    const clk = new ClockSyncClient({ maxSamples: 8 });
    // Host clock is +10,000 us ahead of client clock
    // Sample 1: RTT = 1000 us, offset = +10000 us
    clk.handlePong(
      { type: 'clock_pong', clientSendUs: '1000000', hostRecvUs: 1010500, hostSendUs: 1010500 },
      1001000n
    );
    // Sample 2: RTT = 2000 us, offset = +10000 us
    clk.handlePong(
      { type: 'clock_pong', clientSendUs: '2000000', hostRecvUs: 2011000, hostSendUs: 2011000 },
      2002000n
    );
    // Sample 3: High-RTT outlier RTT = 50000 us, skewed offset
    clk.handlePong(
      { type: 'clock_pong', clientSendUs: '3000000', hostRecvUs: 3055000, hostSendUs: 3055000 },
      3050000n
    );
    // Sample 4: RTT = 800 us, offset = +10000 us
    const est = clk.handlePong(
      { type: 'clock_pong', clientSendUs: '4000000', hostRecvUs: 4010400, hostSendUs: 4010400 },
      4000800n
    );

    assert.equal(est.sampleCount, 4);
    assert.equal(est.usedCount, 2);
    assert.equal(est.offsetUs, 10000n);
    assert.equal(est.offsetMs, 10);

    // Frame sent at hostUs=5010000, received at clientUs=5001500 => S3 = (5001500 + 10000 - 5010000) = 1500 us = 1.5 ms
    const s3 = clk.computeS3Ms(5001500n, 5010000n);
    assert.equal(s3, 1.5);
  });

  it('parses PIN, campusrdp://v1/ URIs, and JSON bundles cleanly', () => {
    const bundle = {
      v: 1,
      hostId: 'host-1',
      hostName: 'CampusPC',
      endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
      pin: '123456',
      certSha256: 'a'.repeat(64),
    };
    const b64 = Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64url');

    const p1 = parsePairingInputBrowser(`campusrdp://v1/${b64}`);
    assert.equal(p1.kind, 'bundle');
    assert.equal(p1.bundle.hostId, 'host-1');

    const p2 = parsePairingInputBrowser(`campusrdp://v1/connect?d=${b64}`);
    assert.equal(p2.kind, 'bundle');
    assert.equal(p2.bundle.pin, '123456');

    const p3 = parsePairingInputBrowser('654321');
    assert.equal(p3.kind, 'pin');
    assert.equal(p3.pin, '654321');

    assert.throws(() => parsePairingInputBrowser(''), /Empty/);
    assert.equal(utf8ByteLength('你好'), 6);
  });

  it('ignores malformed clock_pong timestamps and negative RTTs', () => {
    const clk = new ClockSyncClient({ maxSamples: 8 });
    clk.handlePong(
      { type: 'clock_pong', clientSendUs: '1000000', hostRecvUs: 1010500, hostSendUs: 1010500 },
      1001000n
    );
    assert.equal(clk.getEstimate().sampleCount, 1);

    // Missing fields, non-integer/NaN, t4 < t1, t3 < t2, negative RTT
    clk.handlePong({ type: 'clock_pong', clientSendUs: '2000000' }, 2001000n);
    clk.handlePong({ type: 'clock_pong', clientSendUs: 'bad', hostRecvUs: 2000, hostSendUs: 2000 }, 2001000n);
    clk.handlePong({ type: 'clock_pong', clientSendUs: 2000.5, hostRecvUs: 2000, hostSendUs: 2000 }, 2001000n);
    clk.handlePong({ type: 'clock_pong', clientSendUs: '2000000', hostRecvUs: '2000000', hostSendUs: '2005000' }, 2001000n);
    clk.handlePong({ type: 'clock_pong', clientSendUs: '2000000', hostRecvUs: '2005000', hostSendUs: '2001000' }, 2002000n);
    clk.handlePong({ type: 'clock_pong', clientSendUs: '2000000', hostRecvUs: '2000000', hostSendUs: '2000000' }, 1999000n);

    const est = clk.getEstimate();
    assert.equal(est.sampleCount, 1);
    assert.equal(est.offsetUs, 10000n);
  });

  it('validates endpoints[i].ip and httpsPort in parsePairingInputBrowser', () => {
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{}] }), /ip/i);
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{ ip: '', httpsPort: 48443 }] }), /ip/i);
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{ ip: '10.21.35.181' }] }), /httpsPort/i);
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{ ip: '10.21.35.181', httpsPort: 0 }] }), /httpsPort/i);
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{ ip: '10.21.35.181', httpsPort: 70000 }] }), /httpsPort/i);
    assert.throws(() => parsePairingInputBrowser({ v: 1, endpoints: [{ ip: '10.21.35.181', httpsPort: '48443' }] }), /httpsPort/i);

    const badJson = JSON.stringify({ v: 1, endpoints: [{}] });
    assert.throws(() => parsePairingInputBrowser(badJson), /ip/i);
    const badB64 = Buffer.from(badJson, 'utf8').toString('base64url');
    assert.throws(() => parsePairingInputBrowser(`campusrdp://v1/${badB64}`), /ip/i);
  });

  it('throws clear invalid/malformed errors for corrupt campusrdp:// URIs', () => {
    assert.throws(
      () => parsePairingInputBrowser('campusrdp://v1/!!!invalid'),
      /invalid|malformed/i
    );
    assert.throws(
      () => parsePairingInputBrowser('campusrdp://evil.com/v1'),
      /invalid|malformed/i
    );
  });
});
