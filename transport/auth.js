import crypto from 'node:crypto';
import {
  generatePin,
  hashPin,
  verifyPinHash,
  verifyPinConstantTime,
} from '../network/index.js';

export function normalizeRemoteIp(remoteAddress) {
  if (!remoteAddress || typeof remoteAddress !== 'string') return '';
  let ip = remoteAddress.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

export function isLoopbackIp(remoteAddress) {
  const ip = normalizeRemoteIp(remoteAddress);
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

export class AuthManager {
  constructor({
    pin = null,
    pinDigits = 6,
    pinTtlMs = null,
    sessionTtlMs = 12 * 3600_000,
    maxFailures = 5,
    failureWindowMs = 60_000,
    lockDurationMs = 30_000,
    nowFn = () => Date.now(),
  } = {}) {
    this._nowFn = nowFn;
    this._sessionTtlMs = Math.max(1000, Number(sessionTtlMs) || 12 * 3600_000);
    this._maxFailures = Math.max(1, Number(maxFailures) || 5);
    this._failureWindowMs = Math.max(1000, Number(failureWindowMs) || 60_000);
    this._lockDurationMs = Math.max(1000, Number(lockDurationMs) || 30_000);

    let parsedPinTtlMs = null;
    if (pinTtlMs !== undefined && pinTtlMs !== null && pinTtlMs !== '') {
      const numPinTtl = Number(pinTtlMs);
      if (!Number.isFinite(numPinTtl) || numPinTtl < 0) {
        throw new Error(`Invalid pinTtlMs: ${pinTtlMs}`);
      }
      if (numPinTtl > 0) {
        parsedPinTtlMs = numPinTtl;
      }
    }
    this._pinTtlMs = parsedPinTtlMs;
    this._pinCreatedAtMs = this._nowFn();
    this._pinExpiresAtMs = parsedPinTtlMs !== null ? this._pinCreatedAtMs + parsedPinTtlMs : null;

    const resolvedPin =
      pin !== undefined && pin !== null && String(pin).trim().length > 0
        ? String(pin).trim()
        : generatePin(pinDigits);

    if (resolvedPin.length < 4) {
      throw new Error('PIN must be at least 4 characters');
    }

    this._pin = resolvedPin;
    this._pinHash = hashPin(resolvedPin);
    this._sessions = new Map();
    this._failuresByIp = new Map();
  }

  getPin() {
    return this._pin;
  }

  _pruneExpiredSessions(now = this._nowFn()) {
    for (const [token, sess] of this._sessions.entries()) {
      if (sess.expiresAtMs <= now) {
        this._sessions.delete(token);
      }
    }
  }

  _getIpFailureState(ip, now = this._nowFn()) {
    const key = normalizeRemoteIp(ip) || 'unknown';
    let state = this._failuresByIp.get(key);
    if (!state) {
      state = { count: 0, firstFailureAtMs: 0, lockedUntilMs: 0 };
      this._failuresByIp.set(key, state);
    }
    if (state.lockedUntilMs > 0 && now >= state.lockedUntilMs) {
      state.count = 0;
      state.firstFailureAtMs = 0;
      state.lockedUntilMs = 0;
    } else if (state.firstFailureAtMs > 0 && now - state.firstFailureAtMs > this._failureWindowMs && state.lockedUntilMs === 0) {
      state.count = 0;
      state.firstFailureAtMs = 0;
    }
    return { key, state };
  }

  verifyPin(candidatePin, remoteIp = 'unknown') {
    const now = this._nowFn();
    const { key, state } = this._getIpFailureState(remoteIp, now);

    if (state.lockedUntilMs > now) {
      return {
        ok: false,
        statusCode: 429,
        error: 'ERR_AUTH_LOCKED',
        retryAfterMs: state.lockedUntilMs - now,
        remainingAttempts: 0,
      };
    }

    if (this._pinExpiresAtMs !== null && now >= this._pinExpiresAtMs) {
      return {
        ok: false,
        statusCode: 401,
        error: 'ERR_PIN_EXPIRED',
        remainingAttempts: Math.max(0, this._maxFailures - state.count),
      };
    }

    const candidateStr =
      candidatePin !== undefined && candidatePin !== null ? String(candidatePin) : '';
    const matched =
      candidateStr.length > 0 &&
      verifyPinConstantTime(candidateStr, this._pin) &&
      verifyPinHash(candidateStr, this._pinHash);

    if (matched) {
      this._failuresByIp.delete(key);
      return { ok: true, statusCode: 200 };
    }

    if (state.count === 0) {
      state.firstFailureAtMs = now;
    }
    state.count += 1;

    if (state.count >= this._maxFailures) {
      state.lockedUntilMs = now + this._lockDurationMs;
      return {
        ok: false,
        statusCode: 429,
        error: 'ERR_AUTH_LOCKED',
        retryAfterMs: this._lockDurationMs,
        remainingAttempts: 0,
      };
    }

    return {
      ok: false,
      statusCode: 401,
      error: 'ERR_INVALID_PIN',
      remainingAttempts: Math.max(0, this._maxFailures - state.count),
    };
  }

  issueSession({ remoteIp = 'unknown', clientType = 'unknown', clientName = '' } = {}) {
    const now = this._nowFn();
    this._pruneExpiredSessions(now);
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const session = {
      token: sessionToken,
      clientId: crypto.randomUUID(),
      remoteIp: normalizeRemoteIp(remoteIp),
      clientType: String(clientType || 'unknown'),
      clientName: String(clientName || ''),
      createdAtMs: now,
      lastSeenMs: now,
      expiresAtMs: now + this._sessionTtlMs,
    };
    this._sessions.set(sessionToken, session);
    return session;
  }

  authenticatePin(candidatePin, remoteIp = 'unknown', meta = {}) {
    const res = this.verifyPin(candidatePin, remoteIp);
    if (!res.ok) return res;
    const session = this.issueSession({ remoteIp, ...meta });
    return {
      ok: true,
      statusCode: 200,
      sessionToken: session.token,
      expiresAtMs: session.expiresAtMs,
      session,
    };
  }

  validateToken(token) {
    if (!token || typeof token !== 'string') return null;
    const now = this._nowFn();
    const session = this._sessions.get(token);
    if (!session) return null;
    if (session.expiresAtMs <= now) {
      this._sessions.delete(token);
      return null;
    }
    session.lastSeenMs = now;
    return session;
  }

  revokeToken(token) {
    if (!token || typeof token !== 'string') return false;
    return this._sessions.delete(token);
  }

  extractBearerToken(req) {
    const authHeader = req?.headers?.authorization;
    if (typeof authHeader !== 'string') return null;
    const m = authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
    return m ? m[1] : null;
  }

  isRequestAuthorized(req, { allowLoopback = true } = {}) {
    if (allowLoopback && isLoopbackIp(req?.socket?.remoteAddress)) {
      return { authorized: true, via: 'loopback', session: null };
    }
    const token = this.extractBearerToken(req);
    const session = this.validateToken(token);
    if (session) {
      return { authorized: true, via: 'bearer', session };
    }
    return { authorized: false, via: null, session: null };
  }
}
