import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyIpv4Address, isVirtualAdapterMetadata } from './nic_classifier.js';
import { directFetch } from './proxy_guard.js';

const MAX_BODY_BYTES = 16 * 1024;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(len = 6) {
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += ROOM_ALPHABET[crypto.randomInt(0, ROOM_ALPHABET.length)];
  }
  return out;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (statusCode === 413 && !headers.Connection) {
    headers.Connection = 'close';
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes`);
      err.statusCode = 413;
      req.resume();
      fail(err);
      return;
    }

    req.on('data', (chunk) => {
      total += chunk.length;
      if (settled) return;
      if (total > maxBytes) {
        const err = new Error(`Request body exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        chunks.length = 0;
        // Drain/discard remaining request bytes instead of req.destroy() so 413 flushes cleanly without ECONNRESET.
        req.resume();
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        settled = true;
        resolve(parsed);
      } catch (cause) {
        const err = new Error(`Invalid JSON body: ${cause.message}`);
        err.statusCode = 400;
        fail(err);
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function parsePort(raw, defaultPort) {
  if (raw === undefined || raw === null) return defaultPort;
  if (typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest();
}

function verifySecretHash(candidate, expectedHash) {
  if (typeof candidate !== 'string' || !candidate || !expectedHash) return false;
  const actual = hashSecret(candidate);
  return actual.length === expectedHash.length && crypto.timingSafeEqual(actual, expectedHash);
}

function sanitizeEndpoints(endpoints, addrOptions) {
  const clean = [];
  if (!Array.isArray(endpoints)) return clean;
  for (const ep of endpoints) {
    if (!ep || typeof ep !== 'object') continue;
    const ip = ep.ip ?? ep.ipv4;
    if (!net.isIPv4(ip)) continue;
    if (isVirtualAdapterMetadata(ep)) continue;
    const cls = classifyIpv4Address(ip, addrOptions);
    if (!cls.allowed) continue;

    const httpsPort = parsePort(ep.httpsPort, 48443);
    const udpPort = parsePort(ep.udpPort, 48444);
    if (httpsPort === null || udpPort === null) continue;

    const rawIf = ep.ifIndex ?? 0;
    const ifIndex = typeof rawIf === 'boolean' ? 0 : Number(rawIf);
    const rawSpeed = ep.linkSpeedMbps ?? 0;
    const linkSpeedMbps = typeof rawSpeed === 'boolean' ? 0 : Math.round(Number(rawSpeed));

    clean.push({
      ip,
      httpsPort,
      udpPort,
      ifIndex: Number.isFinite(ifIndex) ? ifIndex : 0,
      linkSpeedMbps: Number.isFinite(linkSpeedMbps) ? linkSpeedMbps : 0,
      kind: String(ep.kind ?? '').trim() || (cls.category === 'loopback' ? 'loopback' : 'ethernet'),
    });
  }
  return clean;
}

export function createRendezvousServer({
  host = '127.0.0.1',
  port = 0,
  tlsOptions = null,
  defaultTtlSec = 60,
  maxTtlSec = 300,
  maxHosts = 1000,
  sweepIntervalMs = 15000,
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  nowFn = () => Date.now(),
} = {}) {
  const recordsByHostId = new Map();
  const hostIdByRoomCode = new Map();
  const addrOptions = { allowLoopback, allowCgnat, allowWan };

  const purgeExpired = () => {
    const now = nowFn();
    for (const [hostId, rec] of recordsByHostId.entries()) {
      if (now >= rec.expiresAtMs) {
        recordsByHostId.delete(hostId);
        hostIdByRoomCode.delete(rec.roomCode.toUpperCase());
      }
    }
  };

  const handler = async (req, res) => {
    try {
      let reqUrl;
      try {
        reqUrl = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'ERR_BAD_URL' });
      }
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/api/v1/health') {
        purgeExpired();
        return sendJson(res, 200, {
          ok: true,
          activeHosts: recordsByHostId.size,
          mediaRelay: false,
        });
      }

      if (req.method === 'POST' && pathname === '/api/v1/hosts/register') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'ERR_INVALID_BODY' });
        }
        if (typeof body.hostId !== 'string' || !body.hostId.trim()) {
          return sendJson(res, 400, { error: 'ERR_MISSING_HOST_ID' });
        }
        if (typeof body.hostName !== 'string' || !body.hostName.trim()) {
          return sendJson(res, 400, { error: 'ERR_MISSING_HOST_NAME' });
        }
        const hostId = body.hostId.trim();
        const hostName = body.hostName.trim();
        if (!body.certSha256 || typeof body.certSha256 !== 'string') {
          return sendJson(res, 400, { error: 'ERR_MISSING_CERT_SHA256' });
        }
        const certSha256 = body.certSha256.replace(/:/g, '').trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(certSha256)) {
          return sendJson(res, 400, { error: 'ERR_INVALID_CERT_SHA256' });
        }

        if (body.endpoints !== undefined && !Array.isArray(body.endpoints)) {
          return sendJson(res, 400, { error: 'ERR_INVALID_ENDPOINTS' });
        }

        const endpoints = sanitizeEndpoints(body.endpoints, addrOptions);
        if (endpoints.length === 0) {
          return sendJson(res, 400, { error: 'ERR_NO_VALID_CAMPUS_ENDPOINTS' });
        }

        const rawTtl = Number(body.ttlSec ?? defaultTtlSec);
        const ttlSec = Math.max(10, Math.min(maxTtlSec, Number.isFinite(rawTtl) ? rawTtl : defaultTtlSec));
        const now = nowFn();

        purgeExpired();
        const prev = recordsByHostId.get(hostId);

        const providedSecret =
          typeof req.headers['x-host-secret'] === 'string' && req.headers['x-host-secret'].length > 0
            ? req.headers['x-host-secret']
            : (typeof body.hostSecret === 'string' && body.hostSecret.length > 0 ? body.hostSecret : null);

        if (prev?.hostSecretHash && !verifySecretHash(providedSecret, prev.hostSecretHash)) {
          return sendJson(res, 403, { error: 'ERR_FORBIDDEN' });
        }

        if (!prev && recordsByHostId.size >= Math.max(1, Number(maxHosts) || 1000)) {
          return sendJson(res, 503, { error: 'ERR_MAX_HOSTS_REACHED' });
        }

        const roomOwnerForHostId = hostIdByRoomCode.get(hostId.toUpperCase());
        if (roomOwnerForHostId && roomOwnerForHostId !== hostId) {
          return sendJson(res, 409, { error: 'ERR_ROOM_CODE_IN_USE' });
        }

        const hasHostIdCollision = (codeUpper, selfHostId) => {
          for (const existingHostId of recordsByHostId.keys()) {
            if (existingHostId !== selfHostId && existingHostId.toUpperCase() === codeUpper) {
              return true;
            }
          }
          return false;
        };

        let roomCode;
        if (typeof body.roomCode === 'string' && body.roomCode.trim().length >= 4) {
          roomCode = body.roomCode.trim().toUpperCase();
          const ownerHostId = hostIdByRoomCode.get(roomCode);
          if ((ownerHostId && ownerHostId !== hostId) || hasHostIdCollision(roomCode, hostId)) {
            return sendJson(res, 409, { error: 'ERR_ROOM_CODE_IN_USE' });
          }
        } else if (prev?.roomCode && !hasHostIdCollision(prev.roomCode.toUpperCase(), hostId)) {
          roomCode = prev.roomCode;
        } else {
          do {
            roomCode = generateRoomCode(6);
          } while (hostIdByRoomCode.has(roomCode) || hasHostIdCollision(roomCode, hostId));
        }

        if (prev && prev.roomCode.toUpperCase() !== roomCode) {
          hostIdByRoomCode.delete(prev.roomCode.toUpperCase());
        }

        const record = {
          hostId,
          hostName,
          roomCode,
          endpoints,
          certSha256,
          ttlSec,
          expiresAtMs: now + ttlSec * 1000,
          hostSecretHash: providedSecret ? hashSecret(providedSecret) : (prev?.hostSecretHash ?? null),
          // Intentionally never store `pin` in rendezvous directory
        };
        recordsByHostId.set(record.hostId, record);
        hostIdByRoomCode.set(roomCode, record.hostId);

        return sendJson(res, 200, {
          ok: true,
          hostId: record.hostId,
          roomCode: record.roomCode,
          endpoints: record.endpoints,
          certSha256: record.certSha256,
          ttlSec: record.ttlSec,
          expiresAtMs: record.expiresAtMs,
          mediaRelay: false,
        });
      }

      if (req.method === 'GET' && pathname.startsWith('/api/v1/hosts/')) {
        let key;
        try {
          key = decodeURIComponent(pathname.slice('/api/v1/hosts/'.length)).trim();
        } catch {
          return sendJson(res, 400, { error: 'ERR_INVALID_HOST_KEY' });
        }
        if (!key) return sendJson(res, 400, { error: 'ERR_EMPTY_KEY' });

        let record = recordsByHostId.get(key);
        if (!record) {
          const mappedHostId = hostIdByRoomCode.get(key.toUpperCase());
          if (mappedHostId) record = recordsByHostId.get(mappedHostId);
        }

        if (!record) {
          return sendJson(res, 404, { error: 'NOT_FOUND_OR_EXPIRED' });
        }

        const now = nowFn();
        if (now >= record.expiresAtMs) {
          recordsByHostId.delete(record.hostId);
          hostIdByRoomCode.delete(record.roomCode.toUpperCase());
          return sendJson(res, 404, { error: 'NOT_FOUND_OR_EXPIRED' });
        }

        const ttlRemainingSec = Math.max(0, Math.ceil((record.expiresAtMs - now) / 1000));
        return sendJson(res, 200, {
          hostId: record.hostId,
          hostName: record.hostName,
          roomCode: record.roomCode,
          endpoints: record.endpoints,
          certSha256: record.certSha256,
          ttlRemainingSec,
          mediaRelay: false,
        });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/v1/hosts/')) {
        let key;
        try {
          key = decodeURIComponent(pathname.slice('/api/v1/hosts/'.length)).trim();
        } catch {
          return sendJson(res, 400, { error: 'ERR_INVALID_HOST_KEY' });
        }
        if (!key) return sendJson(res, 400, { error: 'ERR_EMPTY_KEY' });
        const rec = recordsByHostId.get(key);
        if (rec) {
          if (rec.hostSecretHash) {
            const providedSecret =
              typeof req.headers['x-host-secret'] === 'string'
                ? req.headers['x-host-secret']
                : reqUrl.searchParams.get('secret');
            if (!verifySecretHash(providedSecret, rec.hostSecretHash)) {
              return sendJson(res, 403, { error: 'ERR_FORBIDDEN' });
            }
          }
          recordsByHostId.delete(key);
          hostIdByRoomCode.delete(rec.roomCode.toUpperCase());
        }
        return sendJson(res, 200, { ok: true, deleted: Boolean(rec) });
      }

      return sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message });
    }
  };

  const server = tlsOptions
    ? https.createServer(tlsOptions, handler)
    : http.createServer(handler);

  let sweepTimer = null;

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const protocol = tlsOptions ? 'https' : 'http';
          if (sweepIntervalMs > 0) {
            sweepTimer = setInterval(purgeExpired, sweepIntervalMs);
            if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
          }
          resolve({
            host: addr.address,
            port: addr.port,
            protocol,
            url: `${protocol}://${addr.address}:${addr.port}`,
          });
        });
      });
    },
    close() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      return new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      });
    },
    purgeExpired,
  };
}

export async function registerHost(serverUrl, payload, options = {}) {
  const sanitizedPayload = { ...payload };
  delete sanitizedPayload.pin;
  const target = new URL('/api/v1/hosts/register', serverUrl);
  const res = await directFetch(target, {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: JSON.stringify(sanitizedPayload),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`Rendezvous registerHost failed (${res.status}): ${data.error || 'unknown'}`);
    err.status = res.status;
    err.code = data.error || 'ERR_RENDEZVOUS_REGISTER';
    throw err;
  }
  return data;
}

export async function resolveHost(serverUrl, hostIdOrRoomCode, options = {}) {
  const target = new URL(`/api/v1/hosts/${encodeURIComponent(hostIdOrRoomCode)}`, serverUrl);
  const res = await directFetch(target, {
    ...options,
    method: 'GET',
  });
  if (res.status === 404) {
    return null;
  }
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`Rendezvous resolveHost failed (${res.status}): ${data.error || 'unknown'}`);
    err.status = res.status;
    err.code = data.error || 'ERR_RENDEZVOUS_RESOLVE';
    throw err;
  }
  return data;
}

export async function unregisterHost(serverUrl, hostId, options = {}) {
  const target = new URL(`/api/v1/hosts/${encodeURIComponent(hostId)}`, serverUrl);
  const headers = { ...(options.headers || {}) };
  if (options.hostSecret) {
    headers['x-host-secret'] = String(options.hostSecret);
  }
  const res = await directFetch(target, {
    ...options,
    headers,
    method: 'DELETE',
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`Rendezvous unregisterHost failed (${res.status}): ${data.error || 'unknown'}`);
    err.status = res.status;
    err.code = data.error || 'ERR_RENDEZVOUS_UNREGISTER';
    throw err;
  }
  return data;
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const host = process.env.RENDEZVOUS_HOST || '127.0.0.1';
  const port = Number(process.env.RENDEZVOUS_PORT || 48450);
  const srv = createRendezvousServer({ host, port });
  srv.start().then((info) => {
    console.log(`CampusStream Rendezvous listening on ${info.url} (metadata-only, mediaRelay=false)`);
  });
}
