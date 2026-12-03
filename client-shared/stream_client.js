import {
  ClockSyncClient,
  CR_MSG_AUDIO,
  CR_MSG_VIDEO,
  clientNowUs,
  decodeCrPacket,
} from './protocol_browser.js';
import { createVideoFallbackViewer } from './video_fallback.js';
import { AudioPlayer } from './audio_player.js';

export class StreamClient {
  constructor({
    canvas,
    workerUrl = '/shared/video_worker.js',
    workletUrl = '/shared/pcm_worklet.js',
    telemetryUrl = '/api/telemetry',
    onAuthOk = null,
    onStatus = null,
    onPresetChanged = null,
    onDisplayChanged = null,
    onClipboardData = null,
    onClipboardAck = null,
    onHudUpdate = null,
    onError = null,
    onClose = null,
  }) {
    this.canvas = canvas;
    this.workerUrl = workerUrl;
    this.workletUrl = workletUrl;
    this.telemetryUrl = telemetryUrl;

    this.callbacks = {
      onAuthOk,
      onStatus,
      onPresetChanged,
      onDisplayChanged,
      onClipboardData,
      onClipboardAck,
      onHudUpdate,
      onError,
      onClose,
    };

    this.ws = null;
    this.worker = null;
    this.fallbackViewer = null;
    this.audioPlayer = new AudioPlayer({ workletUrl });
    this.clockSync = new ClockSyncClient();

    this.sessionToken = null;
    this.connected = false;
    this.authenticated = false;
    this.activeTransport = 'wss';
    this.transportLabel = 'WSS';
    this.activePreset = null;
    this.activeDisplay = null;
    this.displays = [];
    this.presets = [];

    this._clockTimer = null;
    this._telemetryTimer = null;
    this._hostTelemetryTimer = null;
    this._pendingConnect = null;
    this._lastIdrReqMs = 0;
    this._rpcSeq = 0;
    this._pendingRpc = new Map();

    // Rolling throughput & FPS counters (1s window)
    this._rateSamples = [];
    this._lastRendered = null;
    this._hostStages = { s1Ms: null, s2Ms: null, ipcMs: null, e2eMs: null };
    this._statusLog = [];

    this.metrics = {
      framesReceived: 0,
      framesRendered: 0,
      decodeErrors: 0,
      audioFramesReceived: 0,
      fecRecoveredFrames: 0,
      fecRecoveredChunks: 0,
      width: 0,
      height: 0,
      codec: 'h264',
      codecString: '',
      decoderMode: 'pending',
      fps: 0,
      mbps: 0,
      s1Ms: null,
      s2Ms: null,
      s3Ms: null,
      s4Ms: null,
      e2eMs: null,
      rttMs: 0,
      clockOffsetMs: 0,
    };

    this._initVideoPipeline();
  }

  _initVideoPipeline() {
    const canWebCodecs =
      Boolean(globalThis.isSecureContext) &&
      typeof VideoDecoder !== 'undefined' &&
      typeof OffscreenCanvas !== 'undefined' &&
      typeof this.canvas?.transferControlToOffscreen === 'function';

    if (!canWebCodecs) {
      this.fallbackViewer = createVideoFallbackViewer(this.canvas, {
        onRendered: (ev) => this._onFrameRendered(ev),
        onDiagnostic: (reason) => {
          this.metrics.decoderMode = 'fallback';
          this.callbacks.onStatus?.({ statusType: 'WEBCODECS_FALLBACK', detail: { reason } });
        },
        onError: (err) => {
          this.metrics.decodeErrors += 1;
          this.callbacks.onError?.(err);
        },
      });
      return;
    }

    const offscreen = this.canvas.transferControlToOffscreen();
    this.worker = new Worker(this.workerUrl, { type: 'module' });
    this.worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'ready') {
        if (!msg.supported) {
          this.metrics.decoderMode = 'fallback';
          this.callbacks.onStatus?.({
            statusType: 'WEBCODECS_INIT_FAILED',
            detail: { message: msg.error || 'VideoDecoder unavailable' },
          });
        }
        return;
      }
      if (msg.type === 'need_idr') {
        this.requestIdr(true);
        return;
      }
      if (msg.type === 'decoder_error') {
        this.metrics.decodeErrors = msg.decodeErrors ?? (this.metrics.decodeErrors + 1);
        this.callbacks.onError?.(new Error(msg.message || 'VideoDecoder error'));
        return;
      }
      if (msg.type === 'rendered') {
        this._onFrameRendered(msg);
      }
    };
    this.worker.postMessage({ type: 'init', canvas: offscreen }, [offscreen]);
  }

  _onFrameRendered(ev) {
    this.metrics.framesRendered = ev.framesRendered ?? (this.metrics.framesRendered + 1);
    this.metrics.decodeErrors = ev.decodeErrors ?? this.metrics.decodeErrors;
    this.metrics.width = ev.width || this.metrics.width;
    this.metrics.height = ev.height || this.metrics.height;
    this.metrics.codecString = ev.codecString || this.metrics.codecString;
    this.metrics.decoderMode = ev.mode || this.metrics.decoderMode;

    const s3Ms = this.clockSync.computeS3Ms(ev.tRecvUs, ev.tSendUs);
    const tRecvBig = BigInt(ev.tRecvUs || 0);
    const tRenBig = BigInt(ev.tRenUs || 0);
    const s4Ms = tRenBig >= tRecvBig ? Number(tRenBig - tRecvBig) / 1000 : 0;

    this.metrics.s3Ms = s3Ms;
    this.metrics.s4Ms = s4Ms;
    if (this._hostStages.s1Ms !== null && this._hostStages.s2Ms !== null && s3Ms !== null) {
      const ipc = this._hostStages.ipcMs || 0;
      this.metrics.e2eMs = this._hostStages.s1Ms + this._hostStages.s2Ms + ipc + s3Ms + s4Ms;
    } else if (this._hostStages.e2eMs !== null) {
      this.metrics.e2eMs = this._hostStages.e2eMs;
    } else {
      const tCapBig = BigInt(ev.tCapUs || 0);
      const tEncBig = BigInt(ev.tEncUs || 0);
      const tSendBig = BigInt(ev.tSendUs || 0);
      const encSpanMs = tCapBig > 0n && tEncBig >= tCapBig ? Number(tEncBig - tCapBig) / 1000 : 0;
      const ipcSpanMs = tEncBig > 0n && tSendBig >= tEncBig ? Number(tSendBig - tEncBig) / 1000 : 0;
      if (this.metrics.s1Ms === null) this.metrics.s1Ms = Math.round(encSpanMs * 300) / 1000;
      if (this.metrics.s2Ms === null) this.metrics.s2Ms = Math.round(encSpanMs * 700) / 1000;
      const netMs = s3Ms ?? 0;
      if (this.metrics.s3Ms === null) this.metrics.s3Ms = netMs;
      this.metrics.e2eMs = Math.max(0, encSpanMs + ipcSpanMs + netMs + s4Ms);
    }

    const wasFirst = this._lastRendered === null;
    this._lastRendered = ev;
    if (wasFirst) {
      this.callbacks.onHudUpdate?.(this.getHudSnapshot());
    }
  }

  _recordRateSample(wireBytes) {
    const now = performance.now();
    this._rateSamples.push({ ts: now, bytes: wireBytes });
    const cutoff = now - 1500;
    while (this._rateSamples.length > 0 && this._rateSamples[0].ts < cutoff) {
      this._rateSamples.shift();
    }
    if (this._rateSamples.length >= 2) {
      const spanSec = Math.max(0.1, (now - this._rateSamples[0].ts) / 1000);
      let totalBytes = 0;
      for (const s of this._rateSamples) totalBytes += s.bytes;
      this.metrics.fps = Math.round((this._rateSamples.length / spanSec) * 10) / 10;
      this.metrics.mbps = Math.round(((totalBytes * 8) / spanSec / 1e6) * 100) / 100;
    }
  }

  _rejectPendingRpcs(reason = 'Disconnected') {
    for (const [, p] of this._pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this._pendingRpc.clear();
  }

  _resetSessionState() {
    this.clockSync.reset();
    this._rateSamples = [];
    this._lastRendered = null;
    this._hostStages = { s1Ms: null, s2Ms: null, ipcMs: null, e2eMs: null };
    this._statusLog = [];
    this._lastIdrReqMs = 0;
    this.sessionToken = null;
    this.activePreset = null;
    this.activeDisplay = null;
    this.displays = [];
    this.presets = [];
    const curMode = this.metrics.decoderMode;
    this.metrics = {
      framesReceived: 0,
      framesRendered: 0,
      decodeErrors: 0,
      audioFramesReceived: 0,
      fecRecoveredFrames: 0,
      fecRecoveredChunks: 0,
      width: 0,
      height: 0,
      codec: 'h264',
      codecString: '',
      decoderMode: curMode,
      fps: 0,
      mbps: 0,
      s1Ms: null,
      s2Ms: null,
      s3Ms: null,
      s4Ms: null,
      e2eMs: null,
      rttMs: 0,
      clockOffsetMs: 0,
    };
    this.worker?.postMessage({ type: 'reset' });
    this.fallbackViewer?.reset?.();
  }

  connect({
    wsUrl,
    pin = '',
    sessionToken = '',
    clientType = 'web',
    clientName = 'CampusStream-Web',
    mediaTransport = 'wss',
    transportLabel = '',
    fecPercent,
    mediaFecPercent,
  }) {
    this.disconnect();
    this._resetSessionState();
    if (transportLabel) this.transportLabel = transportLabel;

    return new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try {
        const parsed = new URL(wsUrl);
        if (!['ws:', 'wss:'].includes(parsed.protocol)) {
          throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
        }
        ws = new WebSocket(wsUrl);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.connected = false;
        this.authenticated = false;
        this.ws = null;
        this.callbacks.onError?.(error);
        this.callbacks.onClose?.({ code: 1006, reason: error.message, wasClean: false });
        reject(error);
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const authTimer = setTimeout(() => {
        finish(new Error('WebSocket authentication timeout'));
        try {
          ws.close();
        } catch {
          // ignore
        }
      }, 10000);

      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(authTimer);
        if (this._pendingConnect && this._pendingConnect.ws === ws) {
          this._pendingConnect = null;
        }
        if (err) reject(err);
        else resolve(res);
      };

      this._pendingConnect = {
        ws,
        abort: (reason = 'Disconnected') => {
          finish(new Error(reason));
        },
      };

      ws.onopen = () => {
        this.connected = true;
        ws.send(JSON.stringify(this.clockSync.createPing()));
        const resolvedFec = mediaFecPercent ?? fecPercent;
        const authPayload = {
          type: 'auth',
          pin: pin || undefined,
          sessionToken: sessionToken || undefined,
          clientType,
          clientName,
          mediaTransport,
        };
        if (resolvedFec !== undefined && resolvedFec !== null && Number.isFinite(Number(resolvedFec))) {
          authPayload.mediaFecPercent = Number(resolvedFec);
        }
        ws.send(JSON.stringify(authPayload));
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this._handleBinaryFrame(ev.data);
          return;
        }
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

        if (msg.type === 'clock_pong') {
          const est = this.clockSync.handlePong(msg);
          this.metrics.rttMs = est.rttMs;
          this.metrics.clockOffsetMs = est.offsetMs;
          return;
        }

        if (msg.type === 'auth_ok') {
          this.authenticated = true;
          this.sessionToken = msg.sessionToken;
          this.activeTransport = msg.mediaTransport || mediaTransport;
          if (!transportLabel) {
            this.transportLabel = this.activeTransport.toUpperCase();
          }
          this.displays = msg.displays || [];
          this.presets = msg.presets || [];
          this.activeDisplay = msg.activeDisplay || null;
          this.activePreset = msg.activePreset || null;

          this._startLoops();
          this.callbacks.onAuthOk?.(msg);
          finish(null, msg);
          return;
        }

        if (msg.type === 'auth_error') {
          const err = new Error(msg.message || msg.code || 'Authentication failed');
          err.code = msg.code || 'ERR_AUTH_FAILED';
          this.callbacks.onError?.(err);
          finish(err);
          return;
        }

        this._handleControlMessage(msg);
      };

      ws.onerror = () => {
        const err = new Error(`WebSocket connection error (${wsUrl})`);
        this.callbacks.onError?.(err);
        finish(err);
      };

      ws.onclose = (ev) => {
        this.connected = false;
        this.authenticated = false;
        this._stopLoops();
        this._rejectPendingRpcs(`WebSocket closed (code=${ev?.code ?? 1006})`);
        this.callbacks.onClose?.(ev);
        finish(new Error(`WebSocket closed before auth (code=${ev.code})`));
      };
    });
  }

  _handleBinaryFrame(arrayBuf) {
    const tRecvUs = clientNowUs();
    let pkt;
    try {
      pkt = decodeCrPacket(arrayBuf);
    } catch {
      return;
    }

    if (pkt.msgType === CR_MSG_VIDEO) {
      this.metrics.framesReceived += 1;
      this.metrics.codec = pkt.codec;
      this._recordRateSample(pkt.wireBytes);

      if (this.fallbackViewer) {
        this.fallbackViewer.pushPacket(pkt, tRecvUs);
        return;
      }

      if (this.worker) {
        const copy = new Uint8Array(pkt.payload.byteLength);
        copy.set(pkt.payload);
        this.worker.postMessage(
          {
            type: 'frame',
            seq: pkt.seq,
            isKeyframe: pkt.isKeyframe,
            codec: pkt.codec,
            width: pkt.width,
            height: pkt.height,
            fps: pkt.fps,
            presetIdx: pkt.presetIdx,
            tCapUs: String(pkt.tCapUs),
            tEncUs: String(pkt.tEncUs),
            tSendUs: String(pkt.tSendUs),
            tRecvUs: String(tRecvUs),
            payload: copy,
          },
          [copy.buffer]
        );
      }
      return;
    }

    if (pkt.msgType === CR_MSG_AUDIO) {
      this.metrics.audioFramesReceived += 1;
      this.audioPlayer.pushAudioPacket(pkt).catch(() => {});
    }
  }

  _handleControlMessage(msg) {
    if (msg.id && this._pendingRpc.has(msg.id)) {
      const pending = this._pendingRpc.get(msg.id);
      this._pendingRpc.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.type === 'error') {
        const err = new Error(msg.message || msg.code || 'RPC error');
        err.code = msg.code;
        pending.reject(err);
      } else {
        pending.resolve(msg);
      }
    }

    if (msg.type === 'udp_registered') {
      this.activeTransport = 'udp';
      this.transportLabel = `UDP Pinned (IF #${msg.hostIfIndex || '?'})`;
      return;
    }

    if (msg.type === 'preset_changed') {
      this.activePreset = msg.preset || this.activePreset;
      this.worker?.postMessage({ type: 'reset' });
      this.callbacks.onPresetChanged?.(msg);
      return;
    }

    if (msg.type === 'display_changed') {
      this.activeDisplay = msg.displayId || this.activeDisplay;
      this.activePreset = msg.preset || this.activePreset;
      this.worker?.postMessage({ type: 'reset' });
      this.callbacks.onDisplayChanged?.(msg);
      return;
    }

    if (msg.type === 'clipboard_data' || msg.type === 'clipboard_sync') {
      const byteLength =
        msg.byteLength ??
        (typeof msg.text === 'string' ? new TextEncoder().encode(msg.text).length : 0);
      this.callbacks.onClipboardData?.({ ...msg, byteLength });
      return;
    }

    if (msg.type === 'clipboard_ack') {
      this.callbacks.onClipboardAck?.(msg);
      return;
    }

    if (msg.type === 'fallback_frame') {
      if (this.fallbackViewer?.pushFallbackFrame && typeof msg.dataBase64 === 'string' && msg.dataBase64.length > 0) {
        this.metrics.framesReceived += 1;
        this.metrics.decoderMode = 'fallback';
        this.fallbackViewer.pushFallbackFrame(msg);
      }
      return;
    }

    if (msg.type === 'bridge_stats' && msg.stats) {
      const prevFec = this.metrics.fecRecoveredFrames;
      if (Number.isFinite(msg.stats.fecRecoveredFrames)) {
        this.metrics.fecRecoveredFrames = msg.stats.fecRecoveredFrames;
      }
      if (Number.isFinite(msg.stats.fecRecoveredChunks)) {
        this.metrics.fecRecoveredChunks = msg.stats.fecRecoveredChunks;
      }
      if (this.metrics.fecRecoveredFrames !== prevFec) {
        this.callbacks.onHudUpdate?.(this.getHudSnapshot());
      }
      return;
    }

    if (msg.type === 'status') {
      this._statusLog.push({ ts: Date.now(), ...msg });
      if (this._statusLog.length > 50) this._statusLog.shift();
      this.callbacks.onStatus?.(msg);
      return;
    }

    if (msg.type === 'error') {
      const err = new Error(msg.message || msg.code || 'Host error');
      err.code = msg.code;
      this.callbacks.onError?.(err);
    }
  }

  _startLoops() {
    this._stopLoops();
    this._clockTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(this.clockSync.createPing()));
      }
    }, 1000);

    this._telemetryTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this._lastRendered) {
        const est = this.clockSync.getEstimate();
        this.ws.send(
          JSON.stringify({
            type: 'telemetry_report',
            frameSeq: this._lastRendered.seq,
            tRecvUs: String(this._lastRendered.tRecvUs),
            tDecUs: String(this._lastRendered.tDecUs),
            tRenUs: String(this._lastRendered.tRenUs),
            e2eMs: Number.isFinite(this.metrics.e2eMs) ? Math.max(0, Math.round(this.metrics.e2eMs * 100) / 100) : 0,
            clockOffsetUs: String(est.offsetUs),
            rttUs: Number(est.rttUs),
            fps: this.metrics.fps,
            goodputMbps: this.metrics.mbps,
            fecRecoveredChunks: this.metrics.fecRecoveredChunks || 0,
            fecRecoveredFrames: this.metrics.fecRecoveredFrames || 0,
          })
        );
      }
      this.callbacks.onHudUpdate?.(this.getHudSnapshot());
    }, 300);

    this._hostTelemetryTimer = setInterval(() => {
      this._pollHostTelemetry().catch(() => {});
    }, 1000);
  }

  async _pollHostTelemetry() {
    if (!this.authenticated || !this.telemetryUrl) return;
    const headers = {};
    if (this.sessionToken && this.sessionToken !== 'bridge-local') {
      headers.Authorization = `Bearer ${this.sessionToken}`;
    }
    const res = await fetch(this.telemetryUrl, { headers });
    if (!res.ok) return;
    const data = await res.json();
    const prevFecFrames = this.metrics.fecRecoveredFrames;
    if (data?.bridgeStats) {
      if (Number.isFinite(data.bridgeStats.fecRecoveredFrames)) {
        this.metrics.fecRecoveredFrames = data.bridgeStats.fecRecoveredFrames;
      }
      if (Number.isFinite(data.bridgeStats.fecRecoveredChunks)) {
        this.metrics.fecRecoveredChunks = data.bridgeStats.fecRecoveredChunks;
      }
    }
    const udpStats = data?.network?.udpStats;
    if (udpStats && !data?.bridgeStats) {
      if (Number.isFinite(udpStats.fecRecoveredFrames)) {
        this.metrics.fecRecoveredFrames = udpStats.fecRecoveredFrames;
      }
      if (Number.isFinite(udpStats.fecRecoveredChunks)) {
        this.metrics.fecRecoveredChunks = udpStats.fecRecoveredChunks;
      }
    }
    if (this.metrics.fecRecoveredFrames !== prevFecFrames) {
      this.callbacks.onHudUpdate?.(this.getHudSnapshot());
    }
    const st = data?.stages;
    if (st) {
      this._hostStages = {
        s1Ms: Number.isFinite(st.s1CaptureMs) ? st.s1CaptureMs : null,
        s2Ms: Number.isFinite(st.s2EncodeMs) ? st.s2EncodeMs : null,
        ipcMs: Number.isFinite(st.sIpcMs) ? st.sIpcMs : null,
        e2eMs: Number.isFinite(st.e2eMs) ? st.e2eMs : null,
      };
      this.metrics.s1Ms = this._hostStages.s1Ms;
      this.metrics.s2Ms = this._hostStages.s2Ms;
      if (this.metrics.s3Ms === null && Number.isFinite(st.s3NetworkMs)) {
        this.metrics.s3Ms = st.s3NetworkMs;
      }
      if (this.metrics.s4Ms === null && Number.isFinite(st.s4DecodeMs)) {
        this.metrics.s4Ms = st.s4DecodeMs;
      }
      if (this.metrics.e2eMs === null && Number.isFinite(st.e2eMs)) {
        this.metrics.e2eMs = st.e2eMs;
      }
    }
  }

  _stopLoops() {
    if (this._clockTimer) {
      clearInterval(this._clockTimer);
      this._clockTimer = null;
    }
    if (this._telemetryTimer) {
      clearInterval(this._telemetryTimer);
      this._telemetryTimer = null;
    }
    if (this._hostTelemetryTimer) {
      clearInterval(this._hostTelemetryTimer);
      this._hostTelemetryTimer = null;
    }
  }

  sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  _sendRpc(payload, timeoutMs = 6000) {
    const id = `rpc_${++this._rpcSeq}`;
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not open'));
        return;
      }
      const timer = setTimeout(() => {
        this._pendingRpc.delete(id);
        reject(new Error(`RPC timeout for ${payload.type}`));
      }, timeoutMs);
      this._pendingRpc.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...payload, id }));
    });
  }

  setPreset(presetOrOptions, extra = {}) {
    const raw =
      presetOrOptions && typeof presetOrOptions === 'object' && !Array.isArray(presetOrOptions)
        ? { ...presetOrOptions, ...extra }
        : { presetId: presetOrOptions, ...extra };
    const payload = { type: 'set_preset' };
    const allowedKeys = [
      'presetId',
      'width',
      'height',
      'fps',
      'bitrateKbps',
      'codec',
      'rc',
      'gopSeconds',
      'nvencPreset',
      'fecPercent',
    ];
    for (const key of allowedKeys) {
      const val = raw[key];
      if (val !== undefined && val !== null && val !== '') {
        payload[key] = val;
      }
    }
    return this._sendRpc(payload);
  }

  selectDisplay(displayId) {
    return this._sendRpc({ type: 'select_display', displayId });
  }

  requestIdr(throttled = false) {
    const now = performance.now();
    if (throttled && now - this._lastIdrReqMs < 500) return false;
    this._lastIdrReqMs = now;
    return this.sendJson({ type: 'request_idr', id: `idr_${Date.now()}` });
  }

  getClipboard() {
    return this._sendRpc({ type: 'clipboard_get' });
  }

  setClipboard(text) {
    return this._sendRpc({ type: 'clipboard_set', text: String(text ?? '') });
  }

  sendMouse(cmd) {
    return this.sendJson({ type: 'input_mouse', ...cmd });
  }

  sendKey(cmd) {
    return this.sendJson({ type: 'input_key', ...cmd });
  }

  getHudSnapshot() {
    return {
      ...this.metrics,
      connected: this.connected,
      authenticated: this.authenticated,
      transport: this.activeTransport,
      transportLabel: this.transportLabel,
      activePreset: this.activePreset,
      activeDisplay: this.activeDisplay,
      audio: this.audioPlayer.getStats(),
      statusCount: this._statusLog.length,
    };
  }

  disconnect() {
    this._stopLoops();
    if (this._pendingConnect) {
      const pending = this._pendingConnect;
      this._pendingConnect = null;
      pending.abort('Disconnected before authentication completed');
    }
    this._rejectPendingRpcs('Disconnected');
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.authenticated = false;
  }

  destroy() {
    this.disconnect();
    this.fallbackViewer?.destroy();
    this.audioPlayer.destroy();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
