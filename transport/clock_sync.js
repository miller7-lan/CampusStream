export function hostNowUs() {
  return process.hrtime.bigint() / 1000n;
}

export function toBigIntUs(value, fallback = 0n) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return fallback;
}

export function parseOptionalBigIntUs(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^-?\d+$/.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

export function computeClockSyncSample({ clientSendUs, hostRecvUs, hostSendUs, clientRecvUs }) {
  const t1 = toBigIntUs(clientSendUs);
  const t2 = toBigIntUs(hostRecvUs);
  const t3 = toBigIntUs(hostSendUs);
  const t4 = toBigIntUs(clientRecvUs);

  const rttUs = (t4 - t1) - (t3 - t2);
  const offsetUs = ((t2 - t1) + (t3 - t4)) / 2n;

  return {
    t1,
    t2,
    t3,
    t4,
    rttUs,
    offsetUs,
    rttMs: Number(rttUs) / 1000,
    offsetMs: Number(offsetUs) / 1000,
  };
}

export class ClockSyncEstimator {
  constructor({ maxSamples = 16 } = {}) {
    this.maxSamples = Math.max(3, Number(maxSamples) || 16);
    this._samples = [];
  }

  addSample(sampleInput) {
    const sample =
      sampleInput && typeof sampleInput.rttUs === 'bigint' && typeof sampleInput.offsetUs === 'bigint'
        ? sampleInput
        : computeClockSyncSample(sampleInput);

    this._samples.push(sample);
    while (this._samples.length > this.maxSamples) {
      this._samples.shift();
    }
    return this.getEstimate();
  }

  getSampleCount() {
    return this._samples.length;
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

  computeOneWayTransitUs(tRecvClientUs, tSendHostUs) {
    const est = this.getEstimate();
    const recv = toBigIntUs(tRecvClientUs);
    const send = toBigIntUs(tSendHostUs);
    const rawUs = (recv + est.offsetUs) - send;
    return {
      rawUs,
      clampedUs: rawUs < 0n ? 0n : rawUs,
      offsetUs: est.offsetUs,
    };
  }

  reset() {
    this._samples = [];
  }
}

export function summarizeMs(valuesMs) {
  if (!Array.isArray(valuesMs) || valuesMs.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = valuesMs
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);

  if (sorted.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }

  const pct = (p) => {
    if (sorted.length === 1) return sorted[0];
    const rank = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    if (lo === hi) return sorted[lo];
    const frac = rank - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
  };

  let sum = 0;
  for (const v of sorted) sum += v;

  const round3 = (n) => Math.round(n * 1000) / 1000;
  return {
    count: sorted.length,
    min: round3(sorted[0]),
    p50: round3(pct(50)),
    p95: round3(pct(95)),
    p99: round3(pct(99)),
    max: round3(sorted[sorted.length - 1]),
    mean: round3(sum / sorted.length),
  };
}

function parseStrictFrameSeq(val) {
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (typeof val === 'string' && /^\d+$/.test(val)) {
    const n = Number(val);
    return Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
  }
  return null;
}

function parseOptionalFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export class TelemetryTracker {
  constructor({ capacity = 1024, exposeLimit = 512, windowMs = 2000 } = {}) {
    this.capacity = Math.max(64, Number(capacity) || 1024);
    this.exposeLimit = Math.max(16, Number(exposeLimit) || 512);
    this.windowMs = Math.max(200, Number(windowMs) || 2000);

    this._framesBySeq = new Map();
    this._reports = [];
    this._rateSamples = [];

    this._counts = {
      videoFramesSent: 0,
      audioFramesSent: 0,
      droppedWss: 0,
      droppedAgent: 0,
      udpSendErrors: 0,
    };
    this._lastVideoMeta = {
      width: 0,
      height: 0,
      fps: 0,
      presetId: 'balanced',
      codec: 'h264',
    };
    this._lastAudioMeta = {
      codec: 'opus',
      sampleRate: 48000,
      channels: 2,
    };
  }

  recordHostFrame(meta, tSendUs, wireBytes, nowMs = Date.now()) {
    const seq = Number(meta.seq >>> 0);
    const tCapUs = toBigIntUs(meta.tCapUs);
    const tEncStartUs = toBigIntUs(meta.tEncStartUs, tCapUs);
    const tEncEndUs = toBigIntUs(meta.tEncEndUs, tEncStartUs);
    const sendUs = toBigIntUs(tSendUs, tEncEndUs);

    const s1Us = Number(tEncStartUs >= tCapUs ? tEncStartUs - tCapUs : 0n);
    const s2Us = Number(tEncEndUs >= tEncStartUs ? tEncEndUs - tEncStartUs : 0n);
    const ipcUs = Number(sendUs >= tEncEndUs ? sendUs - tEncEndUs : 0n);
    const payloadBytes = Number(meta.payloadBytes ?? 0);

    const entry = {
      seq,
      presetId: meta.presetId ?? 'custom',
      codec: meta.codec ?? 'h264',
      width: Number(meta.width ?? 0),
      height: Number(meta.height ?? 0),
      isKeyframe: Boolean(meta.isKeyframe),
      payloadBytes,
      wireBytes: Number(wireBytes ?? payloadBytes + 40),
      tCapUs: tCapUs.toString(),
      tEncStartUs: tEncStartUs.toString(),
      tEncEndUs: tEncEndUs.toString(),
      tSendUs: sendUs.toString(),
      s1Us,
      s2Us,
      ipcUs,
      recordedAtMs: nowMs,
    };

    if (this._framesBySeq.has(seq)) {
      this._framesBySeq.delete(seq);
    }
    this._framesBySeq.set(seq, entry);
    while (this._framesBySeq.size > this.capacity) {
      const oldestKey = this._framesBySeq.keys().next().value;
      this._framesBySeq.delete(oldestKey);
    }

    this._counts.videoFramesSent += 1;
    this._lastVideoMeta = {
      width: entry.width,
      height: entry.height,
      fps: Number(meta.fps ?? this._lastVideoMeta.fps ?? 0),
      presetId: entry.presetId,
      codec: entry.codec,
    };

    this._rateSamples.push({
      tsMs: nowMs,
      payloadBytes,
      wireBytes: entry.wireBytes,
    });
    this._pruneRateSamples(nowMs);
    return entry;
  }

  recordAudioFrame(meta) {
    this._counts.audioFramesSent += 1;
    this._lastAudioMeta = {
      codec: meta.codec ?? this._lastAudioMeta.codec,
      sampleRate: Number(meta.sampleRate ?? this._lastAudioMeta.sampleRate),
      channels: Number(meta.channels ?? this._lastAudioMeta.channels),
    };
  }

  recordDrop({ wss = 0, agent = 0, udpSendErrors = 0 } = {}) {
    this._counts.droppedWss += wss;
    this._counts.droppedAgent += agent;
    this._counts.udpSendErrors += udpSendErrors;
  }

  _pruneRateSamples(nowMs) {
    const cutoff = nowMs - this.windowMs;
    while (this._rateSamples.length > 0 && this._rateSamples[0].tsMs < cutoff) {
      this._rateSamples.shift();
    }
  }

  getFrameTiming(seq) {
    return this._framesBySeq.get(Number(seq >>> 0)) || null;
  }

  ingestClientReport(report, nowMs = Date.now()) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
    const seq = parseStrictFrameSeq(report.frameSeq);
    const hostFrame = seq !== null ? this._framesBySeq.get(seq) || null : null;

    let s1Ms = hostFrame ? hostFrame.s1Us / 1000 : null;
    let s2Ms = hostFrame ? hostFrame.s2Us / 1000 : null;
    let ipcMs = hostFrame ? hostFrame.ipcUs / 1000 : null;
    let s3Ms = parseOptionalFiniteNumber(report.s3Ms);
    let s4Ms = parseOptionalFiniteNumber(report.s4Ms);
    let e2eMs = parseOptionalFiniteNumber(report.e2eMs);
    const rawRttUs = parseOptionalFiniteNumber(report.rttUs);
    const rttMs = rawRttUs !== null ? rawRttUs / 1000 : null;
    const parsedClockOffsetUs = parseOptionalBigIntUs(report.clockOffsetUs);

    if (hostFrame) {
      const tRecvUs = parseOptionalBigIntUs(report.tRecvUs);
      const tSendUs = parseOptionalBigIntUs(hostFrame.tSendUs);
      const offsetUs = parsedClockOffsetUs ?? 0n;

      if (tRecvUs !== null && tSendUs !== null) {
        if (s3Ms === null) {
          const rawS3Us = (tRecvUs + offsetUs) - tSendUs;
          s3Ms = Number(rawS3Us < 0n ? 0n : rawS3Us) / 1000;
        }
        if (s4Ms === null) {
          const endClientUs = parseOptionalBigIntUs(report.tRenUs) ?? parseOptionalBigIntUs(report.tDecUs);
          if (endClientUs !== null && endClientUs >= tRecvUs) {
            s4Ms = Number(endClientUs - tRecvUs) / 1000;
          }
        }
        if (e2eMs === null && s3Ms !== null && s4Ms !== null && s1Ms !== null && s2Ms !== null && ipcMs !== null) {
          e2eMs = s1Ms + s2Ms + ipcMs + s3Ms + s4Ms;
        }
      }
    }

    const joined = {
      frameSeq: seq,
      tsMs: nowMs,
      s1Ms,
      s2Ms,
      ipcMs,
      s3Ms,
      s4Ms,
      e2eMs,
      rttMs,
      clockOffsetUs: parsedClockOffsetUs !== null ? parsedClockOffsetUs.toString() : null,
      fps: parseOptionalFiniteNumber(report.fps),
      goodputMbps: parseOptionalFiniteNumber(report.goodputMbps),
    };

    this._reports.push(joined);
    while (this._reports.length > this.capacity) {
      this._reports.shift();
    }
    return joined;
  }

  getSummary(nowMs = Date.now()) {
    this._pruneRateSamples(nowMs);
    let sumPayload = 0;
    let sumWire = 0;
    for (const s of this._rateSamples) {
      sumPayload += s.payloadBytes;
      sumWire += s.wireBytes;
    }

    let windowSec = this.windowMs / 1000;
    if (this._rateSamples.length >= 2) {
      const spanMs = nowMs - this._rateSamples[0].tsMs;
      if (spanMs > 100) windowSec = spanMs / 1000;
    }

    const fps = this._rateSamples.length > 0 ? Math.round((this._rateSamples.length / windowSec) * 100) / 100 : 0;
    const vclMbps = Math.round(((sumPayload * 8) / windowSec / 1e6) * 1000) / 1000;
    const wireMbps = Math.round(((sumWire * 8) / windowSec / 1e6) * 1000) / 1000;

    const recentFrames = Array.from(this._framesBySeq.values()).slice(-this.exposeLimit);
    const s1Arr = recentFrames.map((f) => f.s1Us / 1000);
    const s2Arr = recentFrames.map((f) => f.s2Us / 1000);
    const ipcArr = recentFrames.map((f) => f.ipcUs / 1000);
    const s3Arr = this._reports.map((r) => r.s3Ms).filter((v) => v !== null);
    const s4Arr = this._reports.map((r) => r.s4Ms).filter((v) => v !== null);
    const e2eArr = this._reports.map((r) => r.e2eMs).filter((v) => v !== null);
    const rttArr = this._reports.map((r) => r.rttMs).filter((v) => v !== null);

    const s1 = summarizeMs(s1Arr);
    const s2 = summarizeMs(s2Arr);
    const ipc = summarizeMs(ipcArr);
    const s3 = summarizeMs(s3Arr);
    const s4 = summarizeMs(s4Arr);
    const e2e = summarizeMs(e2eArr);
    const rtt = summarizeMs(rttArr);

    const latestReport = this._reports.length > 0 ? this._reports[this._reports.length - 1] : null;

    return {
      timestampUs: hostNowUs().toString(),
      stages: {
        s1CaptureMs: s1.p50,
        s2EncodeMs: s2.p50,
        sIpcMs: ipc.p50,
        s3NetworkMs: s3.p50,
        s4DecodeMs: s4.p50,
        e2eMs: e2e.p50,
        inputRttMs: rtt.p50,
        clockOffsetUs: latestReport?.clockOffsetUs ?? '0',
        percentiles: { s1, s2, ipc, s3, s4, e2e, rtt },
      },
      video: {
        ...this._lastVideoMeta,
        fps: fps || this._lastVideoMeta.fps,
        vclMbps,
        wireMbps,
        bitrateMbps: wireMbps,
        framesSent: this._counts.videoFramesSent,
        droppedWss: this._counts.droppedWss,
        droppedAgent: this._counts.droppedAgent,
        udpSendErrors: this._counts.udpSendErrors,
      },
      audio: {
        ...this._lastAudioMeta,
        framesSent: this._counts.audioFramesSent,
      },
      frameTimings: recentFrames,
    };
  }
}
