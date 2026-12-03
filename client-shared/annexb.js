// Pure-browser Annex-B NAL unit scanner, SPS/PPS/VPS parser, and AVCC/HVCC builder.

export function scanAnnexBNals(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const n = arr.length;
  const spans = [];
  let i = 0;
  let nalStart = -1;
  let sawStartCode = false;

  while (i < n - 2) {
    if (arr[i] === 0 && arr[i + 1] === 0) {
      let scLen = 0;
      if (arr[i + 2] === 1) {
        scLen = 3;
      } else if (i + 3 < n && arr[i + 2] === 0 && arr[i + 3] === 1) {
        scLen = 4;
      }
      if (scLen > 0) {
        sawStartCode = true;
        if (nalStart >= 0 && i > nalStart) {
          spans.push(arr.subarray(nalStart, i));
        }
        i += scLen;
        nalStart = i;
        continue;
      }
    }
    i += 1;
  }

  if (nalStart >= 0 && nalStart < n) {
    spans.push(arr.subarray(nalStart, n));
  } else if (!sawStartCode && spans.length === 0 && n > 0) {
    spans.push(arr);
  }
  return spans;
}

export function classifyNalUnits(nals, codec = 'h264') {
  const isHevc = String(codec).toLowerCase().includes('hevc') || String(codec).includes('265');
  let sps = null;
  let pps = null;
  let vps = null;
  let hasIdr = false;
  let hasVcl = false;
  const types = [];

  for (const nal of nals) {
    if (!nal || nal.length === 0) continue;
    const t = isHevc ? (nal[0] >> 1) & 0x3f : nal[0] & 0x1f;
    types.push(t);
    if (isHevc) {
      if (t === 32) vps = nal;
      else if (t === 33) sps = nal;
      else if (t === 34) pps = nal;
      else if (t === 19 || t === 20 || t === 21) {
        hasIdr = true;
        hasVcl = true;
      } else if (t <= 31) {
        hasVcl = true;
      }
    } else {
      if (t === 7) sps = nal;
      else if (t === 8) pps = nal;
      else if (t === 5) {
        hasIdr = true;
        hasVcl = true;
      } else if (t >= 1 && t <= 4) {
        hasVcl = true;
      }
    }
  }

  return { isHevc, vps, sps, pps, hasIdr, hasVcl, types };
}

function removeEmulationPreventionBytes(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i += 1) {
    if (i >= 2 && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
      continue;
    }
    out.push(nal[i]);
  }
  return new Uint8Array(out);
}

export function h264CodecStringFromSps(sps) {
  if (!sps || sps.length < 4) return 'avc1.64002a';
  const hex = (b) => b.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

function reverseBits32(val) {
  let out = 0;
  for (let i = 0; i < 32; i += 1) {
    out = (out << 1) | ((val >>> i) & 1);
  }
  return out >>> 0;
}

export function hevcCodecStringFromSps(sps) {
  if (!sps || sps.length < 15) return 'hev1.1.6.L120.90';
  try {
    const rbsp = removeEmulationPreventionBytes(sps.subarray(2));
    if (rbsp.length < 13) return 'hev1.1.6.L120.90';
    // rbsp[0]: sps_video_parameter_set_id(4) | sps_max_sub_layers_minus1(3) | sps_temporal_id_nesting_flag(1)
    // profile_tier_level starts at rbsp[1]
    const b0 = rbsp[1];
    const profileSpace = (b0 >> 6) & 0x03;
    const tierFlag = (b0 >> 5) & 0x01;
    const profileIdc = b0 & 0x1f;
    const compatBe =
      ((rbsp[2] << 24) | (rbsp[3] << 16) | (rbsp[4] << 8) | rbsp[5]) >>> 0;
    const compatHex = reverseBits32(compatBe).toString(16);
    const levelIdc = rbsp[12];
    const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] || '';
    const tierChar = tierFlag ? 'H' : 'L';
    return `hev1.${spacePrefix}${profileIdc}.${compatHex}.${tierChar}${levelIdc}.B0`;
  } catch {
    return 'hev1.1.6.L120.90';
  }
}

export function buildAvcC(sps, pps) {
  if (!sps || !pps || sps.length < 4) {
    throw new Error('buildAvcC requires valid SPS and PPS');
  }
  const out = new Uint8Array(11 + sps.length + pps.length);
  out[0] = 1; // configurationVersion
  out[1] = sps[1];
  out[2] = sps[2];
  out[3] = sps[3];
  out[4] = 0xff; // 4-byte NAL length prefix (lengthSizeMinusOne = 3)
  out[5] = 0xe1; // numOfSequenceParameterSets = 1
  out[6] = (sps.length >> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  const pOff = 8 + sps.length;
  out[pOff] = 1; // numOfPictureParameterSets = 1
  out[pOff + 1] = (pps.length >> 8) & 0xff;
  out[pOff + 2] = pps.length & 0xff;
  out.set(pps, pOff + 3);
  return out;
}

export function buildHvcC(vps, sps, pps) {
  if (!vps || !sps || !pps || sps.length < 15) {
    throw new Error('buildHvcC requires valid VPS, SPS, and PPS');
  }
  const rbsp = removeEmulationPreventionBytes(sps.subarray(2));
  const arrays = [
    { type: 32, nal: vps },
    { type: 33, nal: sps },
    { type: 34, nal: pps },
  ];
  let total = 23;
  for (const a of arrays) {
    total += 3 + 2 + a.nal.length;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = 1; // configurationVersion
  out[1] = rbsp[1] || 0x01; // general_profile_space/tier/profile_idc
  out.set(rbsp.subarray(2, 6), 2); // general_profile_compatibility_flags
  out.set(rbsp.subarray(6, 12), 6); // general_constraint_indicator_flags
  out[12] = rbsp[12] || 120; // general_level_idc
  dv.setUint16(13, 0xf000, false); // min_spatial_segmentation_idc
  out[15] = 0xfc; // parallelismType
  out[16] = 0xfd; // chromaFormat (1 = 4:2:0)
  out[17] = 0xf8; // bitDepthLumaMinus8
  out[18] = 0xf8; // bitDepthChromaMinus8
  dv.setUint16(19, 0, false); // avgFrameRate
  out[21] = 0x0f; // constantFrameRate(0), numTemporalLayers(1), temporalIdNested(1), lengthSizeMinusOne(3)
  out[22] = arrays.length;
  let off = 23;
  for (const a of arrays) {
    out[off] = 0x80 | (a.type & 0x3f); // array_completeness=1
    dv.setUint16(off + 1, 1, false); // numNalus=1
    dv.setUint16(off + 3, a.nal.length, false);
    out.set(a.nal, off + 5);
    off += 5 + a.nal.length;
  }
  return out;
}

export function annexBToLengthPrefixed(nals) {
  let total = 0;
  for (const nal of nals) {
    total += 4 + nal.length;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const nal of nals) {
    dv.setUint32(off, nal.length, false);
    out.set(nal, off + 4);
    off += 4 + nal.length;
  }
  return out;
}

export function ensureParameterSetsInAnnexB(payloadBytes, nals, info, cache) {
  const needVps = info.isHevc && !info.vps && cache.vps;
  const needSps = !info.sps && cache.sps;
  const needPps = !info.pps && cache.pps;
  if (!needVps && !needSps && !needPps) {
    return payloadBytes;
  }

  const prepend = [];
  if (needVps) prepend.push(cache.vps);
  if (needSps) prepend.push(cache.sps);
  if (needPps) prepend.push(cache.pps);

  const allNals = [...prepend, ...nals];
  let total = 0;
  for (const nal of allNals) total += 4 + nal.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const nal of allNals) {
    out[off] = 0x00;
    out[off + 1] = 0x00;
    out[off + 2] = 0x00;
    out[off + 3] = 0x01;
    out.set(nal, off + 4);
    off += 4 + nal.length;
  }
  return out;
}
