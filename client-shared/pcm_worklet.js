// AudioWorkletProcessor with bounded SPSC stereo Float32 ring buffer.
// 48 kHz: 250 ms capacity (12000 samples/ch), 20 ms target (960), 80 ms high-water trim (3840).

const BaseAudioWorkletProcessor = typeof AudioWorkletProcessor !== 'undefined'
  ? AudioWorkletProcessor
  : class {
      constructor() {
        this.port = { onmessage: null, postMessage() {} };
      }
    };

export class CampusPcmProcessor extends BaseAudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 12000;
    this.targetSamples = 960;
    this.maxSamples = 3840;
    this.leftBuf = new Float32Array(this.capacity);
    this.rightBuf = new Float32Array(this.capacity);
    this.readPtr = 0;
    this.writePtr = 0;
    this.available = 0;
    this.lastL = 0;
    this.lastR = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'clear') {
        this.readPtr = 0;
        this.writePtr = 0;
        this.available = 0;
        this.lastL = 0;
        this.lastR = 0;
        return;
      }
      if (msg.type === 'samples' && msg.left && msg.right) {
        this._push(msg.left, msg.right);
      }
    };
  }

  _push(left, right) {
    let len = Math.min(left.length, right.length);
    if (len <= 0) return;

    let srcOffset = 0;
    if (len > this.capacity) {
      srcOffset = len - this.capacity;
      len = this.capacity;
    }

    // Trim if ring would overflow or latency exceeds maxSamples
    if (this.available + len > this.capacity || this.available > this.maxSamples) {
      const keep = Math.min(this.available, this.targetSamples);
      const drop = this.available - keep;
      if (drop > 0) {
        this.readPtr = (this.readPtr + drop) % this.capacity;
        this.available -= drop;
      }
      if (this.available + len > this.capacity) {
        const extraDrop = this.available + len - this.capacity;
        this.readPtr = (this.readPtr + extraDrop) % this.capacity;
        this.available = Math.max(0, this.available - extraDrop);
      }
    }

    const cap = this.capacity;
    for (let i = 0; i < len; i += 1) {
      this.leftBuf[this.writePtr] = left[srcOffset + i];
      this.rightBuf[this.writePtr] = right[srcOffset + i];
      this.writePtr = (this.writePtr + 1) % cap;
    }
    this.available += len;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const frames = outL.length;

    if (this.available >= frames) {
      const cap = this.capacity;
      for (let i = 0; i < frames; i += 1) {
        outL[i] = this.leftBuf[this.readPtr];
        outR[i] = this.rightBuf[this.readPtr];
        this.readPtr = (this.readPtr + 1) % cap;
      }
      this.available -= frames;
      this.lastL = outL[frames - 1];
      this.lastR = outR[frames - 1];
    } else {
      const cap = this.capacity;
      let i = 0;
      while (i < this.available) {
        outL[i] = this.leftBuf[this.readPtr];
        outR[i] = this.rightBuf[this.readPtr];
        this.readPtr = (this.readPtr + 1) % cap;
        i += 1;
      }
      if (i > 0) {
        this.lastL = outL[i - 1];
        this.lastR = outR[i - 1];
      }
      this.available = 0;
      // Zero-click fade-out over remaining quantum samples
      const rem = frames - i;
      for (let j = 0; j < rem; j += 1) {
        const gain = 1 - (j + 1) / rem;
        outL[i + j] = this.lastL * gain;
        outR[i + j] = this.lastR * gain;
      }
      this.lastL = 0;
      this.lastR = 0;
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('campus-pcm-processor', CampusPcmProcessor);
}
