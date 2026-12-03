// WebAudio player supporting WebCodecs Opus AudioDecoder and s16le PCM
// via AudioWorkletNode (with AudioBufferSourceNode / ScriptProcessorNode fallback).

export class AudioPlayer {
  constructor({ workletUrl = '/shared/pcm_worklet.js', onStateChange = null } = {}) {
    this.workletUrl = workletUrl;
    this.onStateChange = typeof onStateChange === 'function' ? onStateChange : null;

    this.ctx = null;
    this.gainNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.opusDecoder = null;
    this.opusConfigured = false;
    this.usingFallback = false;

    this.muted = false;
    this.volume = 1.0;
    this.destroyed = false;
    this.initPromise = null;
    this.nextScheduledTime = 0;
    this._gestureBound = false;
    this._gestureHandler = null;

    this.stats = {
      packetsReceived: 0,
      opusPackets: 0,
      pcmPackets: 0,
      decodedChunks: 0,
      decodeErrors: 0,
      state: 'uninitialized',
    };
  }

  async init() {
    if (this.destroyed) return false;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioCtx) {
        this.stats.state = 'unsupported';
        return false;
      }

      try {
        this.ctx = new AudioCtx({
          sampleRate: 48000,
          latencyHint: 'interactive',
        });
      } catch {
        try {
          this.ctx = new AudioCtx({ latencyHint: 'interactive' });
        } catch {
          this.ctx = new AudioCtx();
        }
      }
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);

      if (this.ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          await this.ctx.audioWorklet.addModule(this.workletUrl);
          if (this.destroyed || !this.ctx) {
            this._unbindUserGestureUnlock();
            return false;
          }
          this.workletNode = new AudioWorkletNode(this.ctx, 'campus-pcm-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          this.workletNode.connect(this.gainNode);
          this.usingFallback = false;
        } catch {
          if (this.destroyed || !this.ctx) {
            this._unbindUserGestureUnlock();
            return false;
          }
          this.usingFallback = true;
        }
      } else {
        this.usingFallback = true;
      }

      if (this.destroyed || !this.ctx) {
        this._unbindUserGestureUnlock();
        return false;
      }

      this._bindUserGestureUnlock();
      this.ctx.onstatechange = () => {
        this.stats.state = this.ctx ? this.ctx.state : 'closed';
        if (this.onStateChange) this.onStateChange(this.getStats());
      };

      this.stats.state = this.ctx.state;
      if (this.onStateChange) this.onStateChange(this.getStats());
      return true;
    })();

    return this.initPromise;
  }

  _bindUserGestureUnlock() {
    if (this._gestureBound || typeof window === 'undefined') return;
    this._gestureBound = true;
    const handler = (ev) => {
      if (ev?.target?.closest?.('[data-testid="btn-audio"], [data-testid="tb-audio"]')) {
        return;
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      if (this.ctx && this.ctx.state === 'running') {
        this._unbindUserGestureUnlock();
      }
    };
    this._gestureHandler = handler;
    window.addEventListener('pointerdown', handler, { capture: true, passive: true });
    window.addEventListener('keydown', handler, { capture: true, passive: true });
    window.addEventListener('touchend', handler, { capture: true, passive: true });
  }

  _unbindUserGestureUnlock() {
    if (!this._gestureHandler || typeof window === 'undefined') return;
    window.removeEventListener('pointerdown', this._gestureHandler, true);
    window.removeEventListener('keydown', this._gestureHandler, true);
    window.removeEventListener('touchend', this._gestureHandler, true);
    this._gestureHandler = null;
    this._gestureBound = false;
  }

  async unlock() {
    await this.init();
    if (this.destroyed || !this.ctx) {
      this._unbindUserGestureUnlock();
      return false;
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    if (this.destroyed || !this.ctx) {
      this._unbindUserGestureUnlock();
      return false;
    }
    if (this.ctx.state === 'running') {
      this._unbindUserGestureUnlock();
    }
    this.stats.state = this.ctx ? this.ctx.state : 'unavailable';
    if (this.onStateChange) this.onStateChange(this.getStats());
    return this.stats.state === 'running';
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
    }
    if (this.onStateChange) this.onStateChange(this.getStats());
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol)));
    if (this.gainNode && this.ctx && !this.muted) {
      this.gainNode.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
  }

  _pushPlanar(left, right, sampleRate = 48000) {
    if (this.destroyed || !this.ctx) return;
    this.stats.decodedChunks += 1;

    if (this.workletNode && !this.usingFallback) {
      let outL = left;
      let outR = right;
      const targetSr = Number(this.ctx.sampleRate || 0);
      const srcSr = Number(sampleRate || 48000);
      if (targetSr > 0 && srcSr > 0 && targetSr !== srcSr) {
        const resampled = resamplePlanar(left, right, srcSr, targetSr);
        outL = resampled.left;
        outR = resampled.right;
      }
      this.workletNode.port.postMessage(
        { type: 'samples', left: outL, right: outR },
        [outL.buffer, outR.buffer]
      );
      return;
    }

    // Fallback: AudioBufferSourceNode scheduled with bounded 80ms lookahead
    if (this.ctx.state !== 'running') return;
    const len = Math.min(left.length, right.length);
    if (len === 0) return;
    const buf = this.ctx.createBuffer(2, len, sampleRate || 48000);
    buf.copyToChannel(left, 0);
    buf.copyToChannel(right, 1);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainNode);

    const now = this.ctx.currentTime;
    if (this.nextScheduledTime < now || this.nextScheduledTime > now + 0.08) {
      this.nextScheduledTime = now + 0.02;
    }
    src.start(this.nextScheduledTime);
    this.nextScheduledTime += len / (sampleRate || 48000);
  }

  _ensureOpusDecoder(sampleRate, channels) {
    if (this.destroyed) return null;
    if (typeof AudioDecoder === 'undefined') return null;
    if (this.opusDecoder && this.opusDecoder.state === 'configured' && this.opusConfigured) {
      return this.opusDecoder;
    }
    if (this.opusDecoder) {
      try {
        this.opusDecoder.close();
      } catch {
        // ignore
      }
    }

    this.opusDecoder = new AudioDecoder({
      output: (audioData) => {
        try {
          const frames = audioData.numberOfFrames;
          const chCount = audioData.numberOfChannels;
          const sr = audioData.sampleRate || 48000;
          const left = new Float32Array(frames);
          const right = new Float32Array(frames);
          const fmt = String(audioData.format || 'f32-planar');

          if (fmt === 'f32-planar') {
            audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
            if (chCount > 1) {
              audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
            } else {
              right.set(left);
            }
          } else {
            // Convert interleaved or other formats using f32-planar copy if supported, else interleaved f32
            try {
              audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
              if (chCount > 1) {
                audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
              } else {
                right.set(left);
              }
            } catch {
              const interleaved = new Float32Array(frames * chCount);
              audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
              for (let i = 0; i < frames; i += 1) {
                left[i] = interleaved[i * chCount];
                right[i] = chCount > 1 ? interleaved[i * chCount + 1] : left[i];
              }
            }
          }

          this._pushPlanar(left, right, sr);
        } finally {
          audioData.close();
        }
      },
      error: () => {
        this.stats.decodeErrors += 1;
        this.opusConfigured = false;
      },
    });

    this.opusDecoder.configure({
      codec: 'opus',
      sampleRate: sampleRate || 48000,
      numberOfChannels: channels || 2,
    });
    this.opusConfigured = true;
    return this.opusDecoder;
  }

  async pushAudioPacket(pkt) {
    if (this.destroyed || !pkt) return;
    if (!this.ctx) {
      await this.init();
    }
    if (this.destroyed || !this.ctx) return;
    this.stats.packetsReceived += 1;

    const payload = pkt.payload instanceof Uint8Array ? pkt.payload : new Uint8Array(pkt.payload);
    const sampleRate = pkt.sampleRate || 48000;
    const channels = Math.max(1, pkt.channels || 2);

    if (pkt.codec === 'pcm' || (pkt.flags & 0x04) !== 0) {
      this.stats.pcmPackets += 1;
      const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const totalSamples = Math.floor(payload.byteLength / (2 * channels));
      const left = new Float32Array(totalSamples);
      const right = new Float32Array(totalSamples);
      for (let i = 0; i < totalSamples; i += 1) {
        const base = i * 2 * channels;
        left[i] = dv.getInt16(base, true) / 32768;
        right[i] = channels > 1 ? dv.getInt16(base + 2, true) / 32768 : left[i];
      }
      this._pushPlanar(left, right, sampleRate);
      return;
    }

    this.stats.opusPackets += 1;
    const dec = this._ensureOpusDecoder(sampleRate, channels);
    if (!dec) return;
    try {
      const frameMs = pkt.frameMs || 10;
      const ts = Number(pkt.seq || 0) * frameMs * 1000;
      dec.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: ts,
          data: payload,
        })
      );
    } catch {
      this.stats.decodeErrors += 1;
    }
  }

  getStats() {
    return {
      ...this.stats,
      muted: this.muted,
      volume: this.volume,
      usingFallback: this.usingFallback,
    };
  }

  destroy() {
    this.destroyed = true;
    this._unbindUserGestureUnlock();
    try {
      this.workletNode?.port?.postMessage({ type: 'clear' });
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      if (this.opusDecoder && this.opusDecoder.state !== 'closed') {
        this.opusDecoder.close();
      }
    } catch {
      // ignore
    }
    try {
      this.ctx?.close();
    } catch {
      // ignore
    }
    this.ctx = null;
    this.workletNode = null;
    this.opusDecoder = null;
  }
}

export function resamplePlanar(left, right, srcRate, dstRate) {
  const inLen = Math.min(left.length, right.length);
  if (inLen === 0 || !srcRate || !dstRate || srcRate === dstRate) {
    return { left, right };
  }
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round((inLen * dstRate) / srcRate));
  const outL = new Float32Array(outLen);
  const outR = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const idx0 = Math.min(inLen - 1, Math.floor(srcPos));
    const idx1 = Math.min(inLen - 1, idx0 + 1);
    const frac = srcPos - idx0;
    outL[i] = left[idx0] + (left[idx1] - left[idx0]) * frac;
    outR[i] = right[idx0] + (right[idx1] - right[idx0]) * frac;
  }
  return { left: outL, right: outR };
}
