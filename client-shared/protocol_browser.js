// Pure-browser ES module for CampusStream CR binary framing, clock sync, and pairing URI parsing.

export const CR_HEADER_BYTES = 40;
export const CR_MSG_VIDEO = 0x01;
export const CR_MSG_AUDIO = 0x02;

export const CR_FLAG_KEYFRAME = 0x01;
export const CR_FLAG_HEVC = 0x02;
export const CR_FLAG_PCM = 0x04;

export const PRESET_IDX_TO_ID = Object.freeze({
  0: 'smooth',
  1: 'balanced',
  2: 'ultra',
  3: 'max',
  255: 'custom',
});

export function presetIndexToId(presetIdx) {
  const idx = Number(presetIdx);
  return Object.prototype.hasOwnProperty.call(PRESET_IDX_TO_ID, idx)
    ? PRESET_IDX_TO_ID[idx]
    : 'custom';
}

/**
 * Monotonic microsecond clock anchored to performance.timeOrigin so main thread
 * and Web Workers share the exact same timebase.
 */
export function clientNowUs() {
  const originMs = typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
    ? performance.timeOrigin
    : Date.now() - (typeof performance !== 'undefined' ? performance.now() : 0);
  const nowMs = typeof performance !== 'undefined' ? performance.now() : 0;
  return BigInt(Math.round((originMs + nowMs) * 1000));
}

export function toBigIntUs(value, fallback = 0n) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return fallback;
}

function parseStrictBigIntUs(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return null;
}

export function utf8ByteLength(str) {
  return new TextEncoder().encode(String(str ?? '')).length;
}

/**
 * Decode a 40-byte little-endian CR media packet from ArrayBuffer or Uint8Array.
 * Matches transport/protocol.js encodeCrVideoPacket / encodeCrAudioPacket.
 */
export function decodeCrPacket(input) {
  let viewBytes;
  if (input instanceof ArrayBuffer) {
    viewBytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    viewBytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new Error('CR packet must be an ArrayBuffer or TypedArray');
  }

  if (viewBytes.byteLength < CR_HEADER_BYTES) {
    throw new Error(`CR packet too short (${viewBytes.byteLength} bytes)`);
  }

  // ASCII "CR" = 0x43, 0x52
  if (viewBytes[0] !== 0x43 || viewBytes[1] !== 0x52) {
    throw new Error('Invalid CR packet magic');
  }

  const dv = new DataView(viewBytes.buffer, viewBytes.byteOffset, viewBytes.byteLength);
  const msgType = viewBytes[2];
  if (msgType !== CR_MSG_VIDEO && msgType !== CR_MSG_AUDIO) {
    throw new Error(`Unknown CR msgType: 0x${msgType.toString(16)}`);
  }

  const flags = viewBytes[3];
  const seq = dv.getUint32(4, true);
  const field8 = dv.getUint16(8, true);
  const field10 = dv.getUint16(10, true);
  const field12 = viewBytes[12];
  const field13 = viewBytes[13];
  const reserved = dv.getUint16(14, true);
  const tCapUs = dv.getBigUint64(16, true);
  const tEncUs = dv.getBigUint64(24, true);
  const tSendUs = dv.getBigUint64(32, true);
  const payload = viewBytes.subarray(CR_HEADER_BYTES);

  if (msgType === CR_MSG_VIDEO) {
    return {
      msgType,
      kind: 'video',
      flags,
      isKeyframe: (flags & CR_FLAG_KEYFRAME) !== 0,
      codec: (flags & CR_FLAG_HEVC) !== 0 ? 'hevc' : 'h264',
      seq,
      width: field8,
      height: field10,
      fps: field12,
      presetIdx: field13,
      presetId: presetIndexToId(field13),
      reserved,
      tCapUs,
      tEncUs,
      tSendUs,
      payload,
      wireBytes: viewBytes.byteLength,
    };
  }

  return {
    msgType,
    kind: 'audio',
    flags,
    codec: (flags & CR_FLAG_PCM) !== 0 ? 'pcm' : 'opus',
    seq,
    sampleRate: field8,
    channels: field10,
    frameMs: field12,
    reserved,
    tCapUs,
    tEncUs,
    tSendUs,
    payload,
    wireBytes: viewBytes.byteLength,
  };
}

/**
 * NTP-style 4-timestamp clock offset estimator matching transport/clock_sync.js.
 * Retains lowest-RTT 50% of samples and computes median offset.
 */
export class ClockSyncClient {
  constructor({ maxSamples = 16 } = {}) {
    this.maxSamples = Math.max(3, Number(maxSamples) || 16);
    this._samples = [];
    this._seq = 0;
  }

  createPing(nowUs = clientNowUs()) {
    this._seq += 1;
    return {
      type: 'clock_ping',
      seq: this._seq,
      clientSendUs: String(toBigIntUs(nowUs)),
    };
  }

  handlePong(msg, clientRecvUs = clientNowUs()) {
    if (!msg || msg.type !== 'clock_pong') return this.getEstimate();
    const t1 = parseStrictBigIntUs(msg.clientSendUs);
    const t2 = parseStrictBigIntUs(msg.hostRecvUs);
    const t3 = parseStrictBigIntUs(msg.hostSendUs);
    const t4 = parseStrictBigIntUs(clientRecvUs);

    if (t1 === null || t2 === null || t3 === null || t4 === null) {
      return this.getEstimate();
    }
    if (t1 < 0n || t2 < 0n || t3 < 0n || t4 < 0n) {
      return this.getEstimate();
    }
    if (t4 < t1 || t3 < t2) {
      return this.getEstimate();
    }

    const rttUs = (t4 - t1) - (t3 - t2);
    if (rttUs < 0n) {
      return this.getEstimate();
    }
    const offsetUs = ((t2 - t1) + (t3 - t4)) / 2n;

    this._samples.push({ t1, t2, t3, t4, rttUs, offsetUs });
    while (this._samples.length > this.maxSamples) {
      this._samples.shift();
    }
    return this.getEstimate();
  }

  getEstimate() {
    if (this._samples.length === 0) {
      return {
        sampleCount: 0,
        usedCount: 0,
        offsetUs: 0n,
        offsetMs: 0,
        rttUs: 0n,
        rttMs: 0,
        minRttMs: 0,
      };
    }

    const byRtt = [...this._samples].sort((a, b) => (a.rttUs < b.rttUs ? -1 : a.rttUs > b.rttUs ? 1 : 0));
    const keepCount = Math.max(1, Math.ceil(byRtt.length / 2));
    const lowestHalf = byRtt.slice(0, keepCount);

    const byOffset = [...lowestHalf].sort((a, b) =>
      a.offsetUs < b.offsetUs ? -1 : a.offsetUs > b.offsetUs ? 1 : 0
    );
    const mid = Math.floor(byOffset.length / 2);
    let offsetUs;
    if (byOffset.length % 2 === 1) {
      offsetUs = byOffset[mid].offsetUs;
    } else {
      offsetUs = (byOffset[mid - 1].offsetUs + byOffset[mid].offsetUs) / 2n;
    }

    const rttMid = Math.floor(lowestHalf.length / 2);
    const medianRttUs = lowestHalf[rttMid].rttUs;

    return {
      sampleCount: this._samples.length,
      usedCount: lowestHalf.length,
      offsetUs,
      offsetMs: Number(offsetUs) / 1000,
      rttUs: medianRttUs,
      rttMs: Number(medianRttUs) / 1000,
      minRttMs: Number(byRtt[0].rttUs) / 1000,
    };
  }

  computeS3Ms(tRecvClientUs, tSendHostUs) {
    const est = this.getEstimate();
    if (est.sampleCount === 0) return null;
    const recv = toBigIntUs(tRecvClientUs);
    const send = toBigIntUs(tSendHostUs);
    const rawUs = (recv + est.offsetUs) - send;
    return Number(rawUs < 0n ? 0n : rawUs) / 1000;
  }

  reset() {
    this._samples = [];
  }
}

function decodeBase64UrlToUtf8(b64url) {
  try {
    const norm = b64url.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (norm.length % 4)) % 4;
    const padded = norm + '='.repeat(padLen);
    const binStr = atob(padded);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Invalid or malformed campusrdp://v1 URI payload');
  }
}

function validatePairingBundle(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Invalid pairing bundle object');
  }
  if (obj.v !== 1 || !Array.isArray(obj.endpoints) || obj.endpoints.length === 0) {
    throw new Error('Invalid pairing bundle: missing version or endpoints');
  }
  for (let i = 0; i < obj.endpoints.length; i += 1) {
    const ep = obj.endpoints[i];
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
      throw new Error(`Invalid pairing endpoint at index ${i}`);
    }
    if (typeof ep.ip !== 'string' || ep.ip.trim().length === 0) {
      throw new Error(`Invalid pairing endpoint ip at index ${i}`);
    }
    if (!Number.isInteger(ep.httpsPort) || ep.httpsPort < 1 || ep.httpsPort > 65535) {
      throw new Error(`Invalid pairing endpoint httpsPort at index ${i}`);
    }
  }
  return obj;
}

/**
 * Pure-browser parser for pairing input:
 * - campusrdp://v1/<base64url> or campusrdp://v1/connect?d=<base64url>
 * - JSON bundle string or object
 * - 4..16 char PIN string
 */
export function parsePairingInputBrowser(raw) {
  if (raw && typeof raw === 'object') {
    validatePairingBundle(raw);
    return { kind: 'bundle', bundle: raw };
  }

  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty pairing input');
  }

  if (trimmed.startsWith('campusrdp://')) {
    let b64 = null;
    if (trimmed.startsWith('campusrdp://v1/connect?')) {
      let u;
      try {
        u = new URL(trimmed);
      } catch {
        throw new Error('Invalid or malformed campusrdp://v1 URI');
      }
      b64 = u.searchParams.get('d');
    } else if (trimmed.startsWith('campusrdp://v1/')) {
      b64 = trimmed.slice('campusrdp://v1/'.length);
    }
    if (!b64) {
      throw new Error('Invalid or malformed campusrdp://v1 URI');
    }
    let obj;
    try {
      obj = JSON.parse(decodeBase64UrlToUtf8(b64));
    } catch {
      throw new Error('Invalid or malformed campusrdp://v1 URI payload');
    }
    validatePairingBundle(obj);
    return { kind: 'bundle', bundle: obj };
  }

  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed);
    validatePairingBundle(obj);
    return { kind: 'bundle', bundle: obj };
  }

  if (/^[A-Za-z0-9]{4,16}$/.test(trimmed)) {
    return { kind: 'pin', pin: trimmed };
  }

  throw new Error('Unrecognized pairing input (expected PIN, campusrdp://v1/... URI, or JSON bundle)');
}
