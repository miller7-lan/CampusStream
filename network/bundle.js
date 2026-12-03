import crypto from 'node:crypto';
import net from 'node:net';
import QRCode from 'qrcode';
import { classifyIpv4Address, isVirtualAdapterMetadata } from './nic_classifier.js';

function normalizeCertSha256(certSha256) {
  if (typeof certSha256 !== 'string') {
    const err = new Error('certSha256 must be a 64-character hex string');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  const normalized = certSha256.replace(/:/g, '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    const err = new Error(`Invalid certSha256 format: ${certSha256}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  return normalized;
}

function normalizeEndpoint(ep, defaultHttpsPort, defaultUdpPort, options) {
  if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
    return { ok: false, reason: 'INVALID_ENDPOINT' };
  }
  const ip = ep.ip ?? ep.ipv4;
  if (!net.isIPv4(ip)) {
    return { ok: false, reason: 'INVALID_IPV4' };
  }
  if (isVirtualAdapterMetadata(ep)) {
    return { ok: false, reason: 'VIRTUAL_ADAPTER' };
  }
  const cls = classifyIpv4Address(ip, options);
  if (!cls.allowed) {
    return { ok: false, reason: cls.reason };
  }
  const httpsPort = Number(ep.httpsPort ?? defaultHttpsPort);
  const udpPort = Number(ep.udpPort ?? defaultUdpPort);
  if (!Number.isInteger(httpsPort) || httpsPort <= 0 || httpsPort > 65535) {
    const err = new Error(`Invalid httpsPort: ${httpsPort}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (!Number.isInteger(udpPort) || udpPort <= 0 || udpPort > 65535) {
    const err = new Error(`Invalid udpPort: ${udpPort}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  const kind =
    ep.kind ??
    (cls.category === 'loopback'
      ? 'loopback'
      : ep.isWireless
        ? 'wifi'
        : 'ethernet');

  return {
    ok: true,
    endpoint: {
      ip,
      httpsPort,
      udpPort,
      ifIndex: Number(ep.ifIndex ?? 0),
      linkSpeedMbps: Math.round(Number(ep.linkSpeedMbps ?? 0)),
      kind,
    },
  };
}

export function generatePin(digits = 6) {
  if (!Number.isInteger(digits) || digits < 4 || digits > 12) {
    throw new Error(`digits must be an integer between 4 and 12, got ${digits}`);
  }
  return crypto.randomInt(0, 10 ** digits).toString().padStart(digits, '0');
}

export function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto
    .scryptSync(String(pin), salt, 32, { N: 4096, r: 8, p: 1 })
    .toString('hex');
  return { salt, hash };
}

export function verifyPinConstantTime(candidatePin, expectedPin) {
  if (typeof candidatePin !== 'string' && !(typeof candidatePin === 'number' && Number.isFinite(candidatePin))) return false;
  if (typeof expectedPin !== 'string' && !(typeof expectedPin === 'number' && Number.isFinite(expectedPin))) return false;
  const key = crypto.randomBytes(32);
  const a = crypto.createHmac('sha256', key).update(String(candidatePin), 'utf8').digest();
  const b = crypto.createHmac('sha256', key).update(String(expectedPin), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function verifyPinHash(candidatePin, stored) {
  if (typeof candidatePin !== 'string' && !(typeof candidatePin === 'number' && Number.isFinite(candidatePin))) return false;
  if (!stored || typeof stored !== 'object') return false;
  const { salt, hash } = stored;
  if (!salt || !hash || typeof salt !== 'string' || typeof hash !== 'string') return false;
  const derived = crypto.scryptSync(String(candidatePin), salt, 32, { N: 4096, r: 8, p: 1 });
  const expected = Buffer.from(hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function createPairingBundle({
  hostId,
  hostName,
  nics = [],
  httpsPort = 48443,
  udpPort = 48444,
  pin,
  certSha256,
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
}) {
  if (!hostId || typeof hostId !== 'string') {
    const err = new Error('hostId is required');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (!hostName || typeof hostName !== 'string') {
    const err = new Error('hostName is required');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  if (!Array.isArray(nics)) {
    const err = new Error('nics must be an array');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  const normalizedSha = normalizeCertSha256(certSha256);
  const addrOpts = { allowLoopback, allowCgnat, allowWan };
  const endpoints = [];
  const rejected = [];

  for (const nic of nics) {
    if (!nic || typeof nic !== 'object' || Array.isArray(nic)) {
      rejected.push({ ip: null, reason: 'INVALID_ENDPOINT' });
      continue;
    }
    const res = normalizeEndpoint(nic, httpsPort, udpPort, addrOpts);
    if (res.ok) {
      endpoints.push(res.endpoint);
    } else {
      rejected.push({ ip: nic.ip ?? nic.ipv4 ?? null, reason: res.reason });
    }
  }

  if (endpoints.length === 0) {
    const err = new Error('No valid campus endpoints available for pairing bundle');
    err.code = 'ERR_NO_VALID_ENDPOINTS';
    err.rejected = rejected;
    throw err;
  }

  const finalPin = pin !== undefined && pin !== null ? String(pin) : generatePin(6);
  if (finalPin.length < 4) {
    const err = new Error('pin must be at least 4 characters');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  return {
    v: 1,
    hostId,
    hostName,
    endpoints,
    pin: finalPin,
    certSha256: normalizedSha,
  };
}

function validateAndNormalizeBundleObject(obj, options = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('Bundle payload must be a JSON object');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (obj.v !== 1) {
    const err = new Error(`Unsupported bundle version: ${obj.v}`);
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (typeof obj.hostId !== 'string' || !obj.hostId) {
    const err = new Error('Bundle missing hostId');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (typeof obj.hostName !== 'string' || !obj.hostName) {
    const err = new Error('Bundle missing hostName');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (typeof obj.pin !== 'string' || obj.pin.length < 4) {
    const err = new Error('Bundle missing valid pin');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }
  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0) {
    const err = new Error('Bundle must include at least one endpoint');
    err.code = 'ERR_INVALID_BUNDLE';
    throw err;
  }

  const certSha256 = normalizeCertSha256(obj.certSha256);
  const endpoints = [];
  for (const ep of obj.endpoints) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
      const err = new Error('Bundle endpoint entry must be an object');
      err.code = 'ERR_INVALID_BUNDLE';
      throw err;
    }
    const res = normalizeEndpoint(ep, ep.httpsPort ?? 48443, ep.udpPort ?? 48444, options);
    if (!res.ok) {
      const err = new Error(`Disallowed endpoint IP in bundle (${ep.ip ?? ep.ipv4}): ${res.reason}`);
      err.code = 'ERR_DISALLOWED_ENDPOINT_IP';
      err.reason = res.reason;
      err.ip = ep.ip ?? ep.ipv4;
      throw err;
    }
    endpoints.push(res.endpoint);
  }

  return {
    v: 1,
    hostId: obj.hostId,
    hostName: obj.hostName,
    endpoints,
    pin: obj.pin,
    certSha256,
  };
}

export function serializeBundleUri(bundle) {
  const canonical = validateAndNormalizeBundleObject(bundle, {
    allowLoopback: true,
    allowCgnat: true,
    allowWan: true,
  });
  const encoded = Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url');
  return `campusrdp://v1/${encoded}`;
}

export function parseBundleInput(raw, options = {}) {
  let obj;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('campusrdp://')) {
      let b64 = null;
      if (trimmed.startsWith('campusrdp://v1/connect?')) {
        const u = new URL(trimmed);
        b64 = u.searchParams.get('d');
      } else if (trimmed.startsWith('campusrdp://v1/')) {
        b64 = trimmed.slice('campusrdp://v1/'.length);
      }
      if (!b64) {
        const err = new Error('Malformed campusrdp://v1 URI');
        err.code = 'ERR_INVALID_URI';
        throw err;
      }
      try {
        const jsonStr = Buffer.from(b64, 'base64url').toString('utf8');
        obj = JSON.parse(jsonStr);
      } catch (cause) {
        const err = new Error(`Failed to decode campusrdp:// URI payload: ${cause.message}`);
        err.code = 'ERR_INVALID_URI';
        err.cause = cause;
        throw err;
      }
    } else if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch (cause) {
        const err = new Error(`Invalid bundle JSON: ${cause.message}`);
        err.code = 'ERR_INVALID_BUNDLE';
        err.cause = cause;
        throw err;
      }
    } else {
      const err = new Error('Unrecognized bundle string format (expected campusrdp://v1/... or JSON)');
      err.code = 'ERR_INVALID_URI';
      throw err;
    }
  } else {
    obj = raw;
  }

  return validateAndNormalizeBundleObject(obj, options);
}

export async function generateBundleQr(bundleOrUri, { format = 'all', payloadType = 'uri' } = {}) {
  let payload;
  if (typeof bundleOrUri === 'string' && bundleOrUri.startsWith('campusrdp://')) {
    payload = bundleOrUri;
  } else {
    const bundle =
      typeof bundleOrUri === 'string'
        ? parseBundleInput(bundleOrUri, { allowLoopback: true, allowCgnat: true, allowWan: true })
        : bundleOrUri;
    payload = payloadType === 'json' ? JSON.stringify(bundle) : serializeBundleUri(bundle);
  }

  const out = { payload };
  if (format === 'all' || format === 'terminal') {
    out.terminal = await QRCode.toString(payload, { type: 'terminal', small: true });
  }
  if (format === 'all' || format === 'svg') {
    out.svg = await QRCode.toString(payload, { type: 'svg', margin: 2 });
  }
  if (format === 'all' || format === 'pngDataUrl') {
    out.pngDataUrl = await QRCode.toDataURL(payload, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
    });
  }
  return out;
}
