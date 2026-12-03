import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  annexBToLengthPrefixed,
  buildAvcC,
  buildHvcC,
  classifyNalUnits,
  ensureParameterSetsInAnnexB,
  h264CodecStringFromSps,
  hevcCodecStringFromSps,
  scanAnnexBNals,
} from '../../client-shared/annexb.js';

describe('client-shared/annexb', () => {
  it('scans mixed 3-byte and 4-byte Annex-B start codes and classifies H.264 NALs', () => {
    const sps = [0x67, 0x64, 0x00, 0x1e, 0xac, 0xd9];
    const pps = [0x68, 0xeb, 0x8f, 0x2c];
    const idr = [0x65, 0x88, 0x84, 0x21];
    const stream = Uint8Array.from([
      0, 0, 0, 1, ...sps,
      0, 0, 1, ...pps,
      0, 0, 0, 1, ...idr,
    ]);

    const nals = scanAnnexBNals(stream);
    assert.equal(nals.length, 3);
    assert.deepEqual(Array.from(nals[0]), sps);
    assert.deepEqual(Array.from(nals[1]), pps);
    assert.deepEqual(Array.from(nals[2]), idr);

    const info = classifyNalUnits(nals, 'h264');
    assert.equal(info.isHevc, false);
    assert.equal(info.hasIdr, true);
    assert.equal(info.hasVcl, true);
    assert.deepEqual(info.types, [7, 8, 5]);
    assert.equal(h264CodecStringFromSps(info.sps), 'avc1.64001e');
  });

  it('builds AVCDecoderConfigurationRecord (avcC) and 4-byte length-prefixed chunks', () => {
    const sps = Uint8Array.from([0x67, 0x42, 0xc0, 0x1e, 0xd9]);
    const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
    const idr = Uint8Array.from([0x65, 0x01, 0x02]);

    const avcc = buildAvcC(sps, pps);
    assert.equal(avcc[0], 1);
    assert.equal(avcc[1], 0x42);
    assert.equal(avcc[2], 0xc0);
    assert.equal(avcc[3], 0x1e);
    assert.equal(avcc[5], 0xe1);
    assert.equal(avcc.length, 11 + sps.length + pps.length);

    const lp = annexBToLengthPrefixed([idr]);
    assert.equal(lp.length, 4 + idr.length);
    const dv = new DataView(lp.buffer);
    assert.equal(dv.getUint32(0, false), idr.length);
    assert.equal(lp[4], 0x65);
  });

  it('classifies HEVC VPS/SPS/PPS/IDR and extracts codec string + hvcC', () => {
    const vps = Uint8Array.from([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff]);
    const sps = Uint8Array.from([
      0x42, 0x01, // NAL header (type 33)
      0x01,       // sps_video_parameter_set_id / sub_layers
      0x01,       // profile_idc=1, tier=L
      0x60, 0x00, 0x00, 0x00, // compat flags
      0x90, 0x00, 0x00, 0x00, 0x00, 0x00, // constraint flags
      120,        // level 4.0 (120)
    ]);
    const pps = Uint8Array.from([0x44, 0x01, 0xc0, 0xf7]);
    const idr = Uint8Array.from([0x26, 0x01, 0xaf]); // type 19

    const info = classifyNalUnits([vps, sps, pps, idr], 'hevc');
    assert.equal(info.isHevc, true);
    assert.equal(info.hasIdr, true);
    assert.deepEqual(info.types, [32, 33, 34, 19]);

    const codecStr = hevcCodecStringFromSps(sps);
    assert.match(codecStr, /^hev1\.1\.[0-9a-f]+\.L120\.B0$/);

    const hvcc = buildHvcC(vps, sps, pps);
    assert.equal(hvcc[0], 1);
    assert.equal(hvcc[22], 3);
  });

  it('prepends cached SPS/PPS onto keyframes missing inline parameter sets', () => {
    const sps = Uint8Array.from([0x67, 0x64, 0x00, 0x1e]);
    const pps = Uint8Array.from([0x68, 0xeb, 0x8f, 0x2c]);
    const idrOnly = Uint8Array.from([0, 0, 0, 1, 0x65, 0x88, 0x84]);
    const nals = scanAnnexBNals(idrOnly);
    const info = classifyNalUnits(nals, 'h264');

    const repaired = ensureParameterSetsInAnnexB(idrOnly, nals, info, { sps, pps });
    const repNals = scanAnnexBNals(repaired);
    const repInfo = classifyNalUnits(repNals, 'h264');
    assert.deepEqual(repInfo.types, [7, 8, 5]);
  });

  it('returns empty array for start-code-only buffers with 0-length NALs', () => {
    assert.deepEqual(scanAnnexBNals(Uint8Array.from([])), []);
    assert.deepEqual(scanAnnexBNals(Uint8Array.from([0, 0, 0, 1])), []);
    assert.deepEqual(scanAnnexBNals(Uint8Array.from([0, 0, 1])), []);
    assert.deepEqual(scanAnnexBNals(Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 1])), []);
    const raw = scanAnnexBNals(Uint8Array.from([0x65, 0x88]));
    assert.equal(raw.length, 1);
    assert.deepEqual(Array.from(raw[0]), [0x65, 0x88]);
  });
});
