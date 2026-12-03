import { EventEmitter } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { hostNowUs } from './clock_sync.js';
import { stampCrSendTime } from './protocol.js';

export class WssClientSession extends EventEmitter {
  constructor({
    ws,
    req,
    remoteIp,
    authTimeoutMs = 10_000,
    highWatermarkBytes = 2 * 1024 * 1024,
    maxVideoQueue = 1,
    maxAudioQueue = 5,
    idrCooldownMs = 500,
    maxInboundBinaryBytes = 64 * 1024,
    onNeedsIdr = null,
  }) {
    super();
    this.ws = ws;
    this.req = req;
    this.remoteIp = remoteIp;
    this.highWatermarkBytes = Math.max(1024, Number(highWatermarkBytes) || 2 * 1024 * 1024);
    this.maxVideoQueue = Math.max(1, Number(maxVideoQueue) || 1);
    this.maxAudioQueue = Math.max(1, Number(maxAudioQueue) || 5);
    this.idrCooldownMs = Math.max(50, Number(idrCooldownMs) || 500);
    this.maxInboundBinaryBytes = Math.max(1024, Number(maxInboundBinaryBytes) || 64 * 1024);
    this.onNeedsIdr = typeof onNeedsIdr === 'function' ? onNeedsIdr : null;

    this.authenticated = false;
    this.session = null;
    this.sessionToken = null;
    this.mediaTransport = 'wss'; // 'wss' or 'udp'
    this.udpInfo = null;

    this._sendBusy = false;
    this._videoQueue = [];
    this._audioQueue = [];
    this._needsIdr = false;
    this._awaitingKeyframeAfterDrop = false;
    this._lastIdrRequestMs = 0;
    this._drainTimer = null;
    this._closed = false;

    this.stats = {
      sentVideoFrames: 0,
      sentAudioFrames: 0,
      droppedStaleFrames: 0,
      droppedDeltaForKeyframe: 0,
      droppedAudioFrames: 0,
    };

    if (authTimeoutMs > 0) {
      this._authTimer = setTimeout(() => {
        if (!this.authenticated && !this._closed && this.ws.readyState === WebSocket.OPEN) {
          this.sendJson({ type: 'error', code: 'ERR_AUTH_TIMEOUT', message: 'Authentication timeout' });
          this.ws.close(4001, 'ERR_AUTH_TIMEOUT');
        }
      }, authTimeoutMs);
      if (typeof this._authTimer.unref === 'function') {
        this._authTimer.unref();
      }
    } else {
      this._authTimer = null;
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const byteLen = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
        if (byteLen > this.maxInboundBinaryBytes) {
          this.sendJson({
            type: 'error',
            code: 'ERR_PAYLOAD_TOO_LARGE',
            message: `Inbound binary frame (${byteLen} bytes) exceeds ${this.maxInboundBinaryBytes} byte limit`,
          });
          if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.close(1009, 'ERR_PAYLOAD_TOO_LARGE');
          }
        }
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        this.sendJson({ type: 'error', code: 'ERR_INVALID_JSON', message: 'Invalid JSON control frame' });
        return;
      }
      this.emit('controlMessage', msg);
    });

    ws.once('close', (code, reason) => {
      this.dispose();
      this.emit('close', { code, reason: reason?.toString('utf8') || '' });
    });

    ws.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    });
  }

  markAuthenticated(session, mediaTransport = 'wss', authManager = null) {
    this.authenticated = true;
    this.session = session;
    this.sessionToken = session?.token || null;
    this.mediaTransport = mediaTransport === 'udp' ? 'udp' : 'wss';
    if (authManager) {
      this._authManager = authManager;
    }
    if (this._authTimer) {
      clearTimeout(this._authTimer);
      this._authTimer = null;
    }
  }

  sendJson(obj) {
    if (this._closed || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _triggerRateLimitedIdr() {
    if (!this._needsIdr || !this.onNeedsIdr) return;
    const now = Date.now();
    if (now - this._lastIdrRequestMs >= this.idrCooldownMs) {
      this._needsIdr = false;
      this._lastIdrRequestMs = now;
      this.onNeedsIdr(this);
    }
  }

  enqueueVideo(packetOrBuffer, { isKeyframe = false, stampSend = true } = {}) {
    if (this._closed || this.ws.readyState !== WebSocket.OPEN) return false;

    if (isKeyframe) {
      this._awaitingKeyframeAfterDrop = false;
    } else if (this._awaitingKeyframeAfterDrop) {
      // Never emit orphan delta frames after any gap until a fresh IDR arrives
      this.stats.droppedStaleFrames += 1;
      this._needsIdr = true;
      this._triggerRateLimitedIdr();
      return false;
    }

    const isBackpressured = this._sendBusy || this.ws.bufferedAmount > this.highWatermarkBytes;
    if (!isBackpressured && this._videoQueue.length === 0) {
      const buf = typeof packetOrBuffer === 'function' ? packetOrBuffer() : Buffer.from(packetOrBuffer);
      if (stampSend && buf.length >= 40) {
        stampCrSendTime(buf, hostNowUs());
      }
      this._sendBinaryNow(buf, 'video');
      return true;
    }

    const item = { packetOrBuffer, isKeyframe: Boolean(isKeyframe), stampSend };
    if (isKeyframe) {
      // Fresh keyframe supersedes any stale queued frames without requesting another IDR
      if (this._videoQueue.length > 0) {
        this.stats.droppedStaleFrames += this._videoQueue.length;
      }
      this._videoQueue = [item];
      this._needsIdr = false;
      this._awaitingKeyframeAfterDrop = false;
    } else if (this._videoQueue.length < this.maxVideoQueue) {
      // Bounded micro-queue absorbs audio/video interleaving with 0 drops and 0 IDR resets
      this._videoQueue.push(item);
    } else if (this._videoQueue[this._videoQueue.length - 1]?.isKeyframe) {
      // Preserve pending keyframe; drop incoming post-keyframe delta and pause deltas until next IDR
      this.stats.droppedDeltaForKeyframe += 1;
      this._needsIdr = true;
      this._awaitingKeyframeAfterDrop = true;
      this._triggerRateLimitedIdr();
    } else {
      // Queue overflow -> drop oldest delta and hold orphan deltas until fresh IDR
      this.stats.droppedStaleFrames += 1;
      if (this.maxVideoQueue === 1) {
        this._videoQueue = [item];
      } else {
        this._videoQueue.shift();
        this._videoQueue.push(item);
      }
      this._needsIdr = true;
      this._awaitingKeyframeAfterDrop = true;
      this._triggerRateLimitedIdr();
    }

    if (!this._sendBusy && !this._drainTimer) {
      this._scheduleDrainTimer();
    }

    return false;
  }

  enqueueAudio(packetOrBuffer, { stampSend = true } = {}) {
    if (this._closed || this.ws.readyState !== WebSocket.OPEN) return false;

    const isBackpressured = this._sendBusy || this.ws.bufferedAmount > this.highWatermarkBytes;
    if (!isBackpressured) {
      const buf = typeof packetOrBuffer === 'function' ? packetOrBuffer() : Buffer.from(packetOrBuffer);
      if (stampSend && buf.length >= 40) {
        stampCrSendTime(buf, hostNowUs());
      }
      this._sendBinaryNow(buf, 'audio');
      return true;
    }

    while (this._audioQueue.length >= this.maxAudioQueue) {
      this._audioQueue.shift();
      this.stats.droppedAudioFrames += 1;
    }
    this._audioQueue.push({ packetOrBuffer, stampSend });
    if (!this._sendBusy && !this._drainTimer) {
      this._scheduleDrainTimer();
    }
    return false;
  }

  _scheduleDrainTimer() {
    if (this._closed || this._drainTimer) return;
    this._drainTimer = setTimeout(() => {
      this._drainTimer = null;
      this._flushPending();
    }, 2);
    if (typeof this._drainTimer.unref === 'function') {
      this._drainTimer.unref();
    }
  }

  _sendBinaryNow(buf, kind) {
    if (this._closed || this.ws.readyState !== WebSocket.OPEN) return;
    this._sendBusy = true;
    if (kind === 'video') this.stats.sentVideoFrames += 1;
    else this.stats.sentAudioFrames += 1;

    try {
      this.ws.send(buf, { binary: true }, () => {
        this._sendBusy = false;
        this._flushPending();
      });
    } catch {
      this._sendBusy = false;
    }
  }

  _flushPending() {
    if (this._closed || this._sendBusy || this.ws.readyState !== WebSocket.OPEN) return;

    if (this.ws.bufferedAmount > this.highWatermarkBytes) {
      this._scheduleDrainTimer();
      return;
    }

    if (this._audioQueue.length > 0) {
      const item = this._audioQueue.shift();
      const buf = typeof item.packetOrBuffer === 'function' ? item.packetOrBuffer() : Buffer.from(item.packetOrBuffer);
      if (item.stampSend && buf.length >= 40) {
        stampCrSendTime(buf, hostNowUs());
      }
      this._sendBinaryNow(buf, 'audio');
      return;
    }

    while (this._videoQueue.length > 0) {
      const item = this._videoQueue.shift();
      if (!item.isKeyframe && this._awaitingKeyframeAfterDrop) {
        this.stats.droppedStaleFrames += 1;
        this._needsIdr = true;
        this._triggerRateLimitedIdr();
        continue;
      }
      const buf = typeof item.packetOrBuffer === 'function' ? item.packetOrBuffer() : Buffer.from(item.packetOrBuffer);
      if (item.stampSend && buf.length >= 40) {
        stampCrSendTime(buf, hostNowUs());
      }
      this._sendBinaryNow(buf, 'video');
      if (this._needsIdr) {
        this._triggerRateLimitedIdr();
      }
      return;
    }
  }

  dispose() {
    this.authenticated = false;
    if (this._closed) return;
    this._closed = true;
    if (this._authTimer) {
      clearTimeout(this._authTimer);
      this._authTimer = null;
    }
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    this._videoQueue = [];
    this._audioQueue = [];
  }
}

export class WssMediaHub extends EventEmitter {
  constructor({
    authTimeoutMs = 10_000,
    highWatermarkBytes = 4 * 1024 * 1024,
    maxVideoQueue = 12,
    maxAudioQueue = 5,
    idrCooldownMs = 1200,
    maxPayloadBytes = 4 * 1024 * 1024,
    maxInboundBinaryBytes = 64 * 1024,
    onNeedsIdr = null,
    authManager = null,
  } = {}) {
    super();
    this.authTimeoutMs = authTimeoutMs;
    this.highWatermarkBytes = Math.max(1024, Number(highWatermarkBytes) || 4 * 1024 * 1024);
    this.maxVideoQueue = Math.max(1, Number(maxVideoQueue) || 12);
    this.maxAudioQueue = maxAudioQueue;
    this.idrCooldownMs = idrCooldownMs;
    this.maxPayloadBytes = Math.max(4096, Number(maxPayloadBytes) || 4 * 1024 * 1024);
    this.maxInboundBinaryBytes = Math.max(1024, Number(maxInboundBinaryBytes) || 64 * 1024);
    this.onNeedsIdr = onNeedsIdr;
    this.authManager = authManager || null;

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: this.maxPayloadBytes,
    });
    this._clients = new Set();

    this.wss.on('connection', (ws, req) => {
      if (req?.socket && typeof req.socket.setNoDelay === 'function') {
        req.socket.setNoDelay(true);
      }
      const remoteIp = req?.socket?.remoteAddress || '';
      const client = new WssClientSession({
        ws,
        req,
        remoteIp,
        authTimeoutMs: this.authTimeoutMs,
        highWatermarkBytes: this.highWatermarkBytes,
        maxVideoQueue: this.maxVideoQueue,
        maxAudioQueue: this.maxAudioQueue,
        idrCooldownMs: this.idrCooldownMs,
        maxInboundBinaryBytes: this.maxInboundBinaryBytes,
        onNeedsIdr: this.onNeedsIdr,
      });

      this._clients.add(client);
      client.once('close', () => {
        this._clients.delete(client);
        this.emit('clientClosed', client);
      });
      this.emit('clientConnected', client);
    });
  }

  get clients() {
    return Array.from(this._clients);
  }

  _isSessionValid(client) {
    if (!client.authenticated || client._closed) return false;
    const mgr = this.authManager || client._authManager;
    if (mgr && client.sessionToken) {
      const valid = mgr.validateToken(client.sessionToken);
      if (!valid) {
        this._expireClient(client);
        return false;
      }
      return true;
    }
    if (
      client.session &&
      typeof client.session.expiresAtMs === 'number' &&
      Number.isFinite(client.session.expiresAtMs) &&
      Date.now() >= client.session.expiresAtMs
    ) {
      this._expireClient(client);
      return false;
    }
    return true;
  }

  _expireClient(client) {
    try {
      client.sendJson({ type: 'error', code: 'ERR_SESSION_REVOKED', message: 'Session expired or revoked' });
    } catch {
      // ignore
    }
    try {
      if (client.ws && (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING)) {
        client.ws.close(4002, 'ERR_SESSION_REVOKED');
      }
    } catch {
      // ignore
    }
    client.dispose();
  }

  get authenticatedClients() {
    return this.clients.filter((c) => this._isSessionValid(c));
  }

  attachHttpServer(server) {
    server.on('connection', (socket) => {
      if (typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }
      if (typeof socket.setKeepAlive === 'function') {
        socket.setKeepAlive(true, 10_000);
      }
    });

    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {});
      if (typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }
      let pathname;
      try {
        pathname = new URL(req.url || '/', 'http://localhost').pathname;
      } catch {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          });
        } catch {
          socket.destroy();
        }
        return;
      }
      if (pathname !== '/ws' && pathname !== '/') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });
  }

  broadcastJson(obj, { authenticatedOnly = true } = {}) {
    for (const client of this._clients) {
      if (authenticatedOnly && !this._isSessionValid(client)) continue;
      client.sendJson(obj);
    }
  }

  broadcastVideo(packetOrBuffer, { isKeyframe = false, excludeUdpClients = true } = {}) {
    let sent = 0;
    for (const client of this._clients) {
      if (!this._isSessionValid(client)) continue;
      if (excludeUdpClients && client.mediaTransport === 'udp') continue;
      client.enqueueVideo(packetOrBuffer, { isKeyframe, stampSend: true });
      sent += 1;
    }
    return sent;
  }

  broadcastAudio(packetOrBuffer, { excludeUdpClients = true } = {}) {
    let sent = 0;
    for (const client of this._clients) {
      if (!this._isSessionValid(client)) continue;
      if (excludeUdpClients && client.mediaTransport === 'udp') continue;
      client.enqueueAudio(packetOrBuffer, { stampSend: true });
      sent += 1;
    }
    return sent;
  }

  getAggregateStats() {
    let droppedWss = 0;
    let sentVideo = 0;
    let sentAudio = 0;
    for (const c of this._clients) {
      droppedWss += c.stats.droppedStaleFrames + c.stats.droppedDeltaForKeyframe;
      sentVideo += c.stats.sentVideoFrames;
      sentAudio += c.stats.sentAudioFrames;
    }
    return {
      totalClients: this._clients.size,
      authenticatedClients: this.authenticatedClients.length,
      droppedWss,
      sentVideo,
      sentAudio,
    };
  }

  async close() {
    for (const client of this._clients) {
      try {
        client.dispose();
        if (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING) {
          client.ws.terminate();
        }
      } catch {
        // ignore
      }
    }
    this._clients.clear();

    await new Promise((resolve) => {
      try {
        this.wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
