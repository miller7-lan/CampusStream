import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createPairingBundle,
  generateBundleQr,
  generatePin,
  hashPin,
  parseBundleInput,
  serializeBundleUri,
  verifyPinConstantTime,
  verifyPinHash,
} from '../../network/bundle.js';

const SAMPLE_SHA = crypto.createHash('sha256').update('campus-cert').digest('hex');

describe('bundle', () => {
  it('createPairingBundle matches PROJECT.md schema and filters Meta/APIPA/virtual IPs', () => {
    const bundle = createPairingBundle({
      hostId: 'host-laptop-1',
      hostName: 'LAPTOP-CAMPUS',
      nics: [
        { ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100, isWireless: false },
        { ifIndex: 9, ipv4: '10.21.161.63', linkSpeedMbps: 258, isWireless: true },
        { ifIndex: 63, ipv4: '198.18.0.1', linkSpeedMbps: 100000, description: 'Meta Tunnel' },
        { ifIndex: 26, ipv4: '169.254.72.2', linkSpeedMbps: 1000, description: 'Sangfor aTrust VNIC' },
        { ifIndex: 1, ipv4: '127.0.0.1', linkSpeedMbps: 1000 },
      ],
      certSha256: SAMPLE_SHA.toUpperCase().match(/.{2}/g).join(':'),
    });

    assert.equal(bundle.v, 1);
    assert.equal(bundle.hostId, 'host-laptop-1');
    assert.equal(bundle.hostName, 'LAPTOP-CAMPUS');
    assert.match(bundle.pin, /^\d{6}$/);
    assert.equal(bundle.certSha256, SAMPLE_SHA);
    assert.equal(bundle.endpoints.length, 2);
    assert.deepEqual(bundle.endpoints[0], {
      ip: '10.21.35.181',
      httpsPort: 48443,
      udpPort: 48444,
      ifIndex: 8,
      linkSpeedMbps: 100,
      kind: 'ethernet',
    });
    assert.equal(bundle.endpoints[1].kind, 'wifi');
  });

  it('throws ERR_NO_VALID_ENDPOINTS when only Meta/APIPA/loopback NICs exist', () => {
    assert.throws(
      () =>
        createPairingBundle({
          hostId: 'h1',
          hostName: 'H1',
          nics: [
            { ifIndex: 63, ipv4: '198.18.0.1' },
            { ifIndex: 26, ipv4: '169.254.72.2' },
            { ifIndex: 1, ipv4: '127.0.0.1' },
          ],
          certSha256: SAMPLE_SHA,
        }),
      (err) => err.code === 'ERR_NO_VALID_ENDPOINTS'
    );
  });

  it('serializes and parses campusrdp://v1/... URI and rejects disallowed IPs', () => {
    const bundle = createPairingBundle({
      hostId: 'h1',
      hostName: 'CampusHost',
      nics: [{ ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100, isWireless: false }],
      pin: '123456',
      certSha256: SAMPLE_SHA,
    });
    const uri = serializeBundleUri(bundle);
    assert.ok(uri.startsWith('campusrdp://v1/'));

    const parsedFromUri = parseBundleInput(uri);
    assert.deepEqual(parsedFromUri, bundle);

    const parsedFromJson = parseBundleInput(JSON.stringify(bundle));
    assert.deepEqual(parsedFromJson, bundle);

    assert.throws(() => parseBundleInput('campusrdp://v1/not-valid-base64!!!'), (e) => e.code === 'ERR_INVALID_URI');

    const evilBundle = {
      ...bundle,
      endpoints: [{ ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, linkSpeedMbps: 1000, kind: 'ethernet' }],
    };
    assert.throws(() => parseBundleInput(evilBundle), (e) => e.code === 'ERR_DISALLOWED_ENDPOINT_IP');
  });

  it('PIN generation, scrypt hashing, and constant-time verification work across lengths', () => {
    const pin = generatePin(6);
    assert.match(pin, /^\d{6}$/);
    assert.equal(verifyPinConstantTime(pin, pin), true);
    assert.equal(verifyPinConstantTime('000000', '999999'), false);
    assert.equal(verifyPinConstantTime('123', '123456'), false);

    const hashed = hashPin(pin);
    assert.equal(verifyPinHash(pin, hashed), true);
    assert.equal(verifyPinHash('000000', hashed), false);
  });

  it('generateBundleQr produces terminal ASCII, SVG, and valid PNG data URL', async () => {
    const bundle = createPairingBundle({
      hostId: 'h1',
      hostName: 'CampusHost',
      nics: [{ ifIndex: 8, ipv4: '10.21.35.181', linkSpeedMbps: 100, isWireless: false }],
      pin: '654321',
      certSha256: SAMPLE_SHA,
    });
    const qr = await generateBundleQr(bundle, { format: 'all' });
    assert.ok(qr.terminal.length > 20);
    assert.ok(qr.svg.includes('<svg'));
    assert.ok(qr.pngDataUrl.startsWith('data:image/png;base64,'));
    const pngBytes = Buffer.from(qr.pngDataUrl.split(',')[1], 'base64');
    assert.deepEqual(pngBytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('rejects null/non-object endpoints with ERR_INVALID_BUNDLE and verifyPinHash handles null safely', () => {
    assert.throws(
      () =>
        parseBundleInput({
          v: 1,
          hostId: 'h1',
          hostName: 'CampusHost',
          pin: '123456',
          certSha256: SAMPLE_SHA,
          endpoints: [null],
        }),
      (err) => err.code === 'ERR_INVALID_BUNDLE'
    );
    assert.equal(verifyPinHash('123456', null), false);
    assert.equal(verifyPinHash('123456', undefined), false);
    assert.equal(verifyPinHash('123456', {}), false);
  });

  it('verifyPinHash rejects non-string/non-number candidatePin without coercion', () => {
    assert.equal(verifyPinHash(null, hashPin('null')), false);
    assert.equal(verifyPinHash(undefined, hashPin('undefined')), false);
    assert.equal(verifyPinHash({}, hashPin('[object Object]')), false);
    assert.equal(verifyPinHash(NaN, hashPin('NaN')), false);
    assert.equal(verifyPinHash(Infinity, hashPin('Infinity')), false);
    assert.equal(verifyPinConstantTime(NaN, 'NaN'), false);
    assert.equal(verifyPinConstantTime('NaN', NaN), false);
    assert.equal(verifyPinConstantTime(Infinity, 'Infinity'), false);
  });

  it('createPairingBundle throws ERR_INVALID_BUNDLE when nics is non-array', () => {
    for (const badNics of [null, {}, 123, '10.21.35.181']) {
      assert.throws(
        () =>
          createPairingBundle({
            hostId: 'h1',
            hostName: 'H',
            nics: badNics,
            certSha256: 'a'.repeat(64),
          }),
        (err) => err instanceof Error && err.code === 'ERR_INVALID_BUNDLE'
      );
    }
  });
});
