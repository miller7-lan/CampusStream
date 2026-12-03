import { clientNowUs, toBigIntUs } from './protocol_browser.js';
import {
  annexBToLengthPrefixed,
  buildAvcC,
  buildHvcC,
  classifyNalUnits,
  ensureParameterSetsInAnnexB,
  h264CodecStringFromSps,
  hevcCodecStringFromSps,
  scanAnnexBNals,
} from './annexb.js';

let canvas = null;
let ctx = null;
let decoder = null;
let state = 'UNCONFIGURED'; // 'UNCONFIGURED' | 'WAITING_IDR' | 'DECODING'

let cachedSps = null;
let cachedPps = null;
let cachedVps = null;
let activeConfigKey = '';
let useAvcc = false;
let lastCodec = '';
let lastWidth = 0;
let lastHeight = 0;
let lastPresetIdx = -1;
let lastNeedIdrPostMs = 0;

let syntheticTimestampUs = 0;
const pendingMeta = new Map();

const stats = {
  framesReceived: 0,
  framesDecoded: 0,
  framesRendered: 0,
  framesDroppedWaitIdr: 0,
  framesDroppedQueue: 0,
  decodeErrors: 0,
  codecString: '',
  mode: 'annexb',
};

function bytesToHex(bytes) {
  if (!bytes) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function postMsg(payload) {
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.postMessage(payload);
  } else if (typeof globalThis.postMessage === 'function') {
    globalThis.postMessage(payload);
  }
}

function postNeedIdr(reason) {
  const now = performance.now();
  if (now - lastNeedIdrPostMs < 400) return;
  lastNeedIdrPostMs = now;
  postMsg({ type: 'need_idr', reason });
}

function createDecoderInstance() {
  if (typeof VideoDecoder === 'undefined') {
    throw new Error('VideoDecoder API is unavailable in this browser context');
  }
  return new VideoDecoder({
    output(frame) {
      try {
        if (canvas && ctx) {
          const w = frame.displayWidth || frame.codedWidth || lastWidth || 1280;
          const h = frame.displayHeight || frame.codedHeight || lastHeight || 720;
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          ctx.drawImage(frame, 0, 0, w, h);
          const tRenUs = clientNowUs();
          stats.framesDecoded += 1;
          stats.framesRendered += 1;

          const meta = pendingMeta.get(frame.timestamp) || null;
          if (meta) {
            pendingMeta.delete(frame.timestamp);
          }
          // Prune stale metadata entries
          if (pendingMeta.size > 64) {
            const firstKey = pendingMeta.keys().next().value;
            pendingMeta.delete(firstKey);
          }

          postMsg({
            type: 'rendered',
            seq: meta ? meta.seq : 0,
            width: w,
            height: h,
            tCapUs: meta ? String(meta.tCapUs) : '0',
            tEncUs: meta ? String(meta.tEncUs) : '0',
            tSendUs: meta ? String(meta.tSendUs) : '0',
            tRecvUs: meta ? String(meta.tRecvUs) : String(tRenUs),
            tDecUs: String(tRenUs),
            tRenUs: String(tRenUs),
            codecString: stats.codecString,
            mode: stats.mode,
            framesRendered: stats.framesRendered,
            decodeErrors: stats.decodeErrors,
            decodeQueueSize: decoder ? decoder.decodeQueueSize : 0,
          });
        }
      } finally {
        frame.close();
      }
    },
    error(err) {
      stats.decodeErrors += 1;
      activeConfigKey = '';
      state = 'WAITING_IDR';
      pendingMeta.clear();
      try {
        decoder?.close();
      } catch {
        // ignore
      }
      try {
        decoder = createDecoderInstance();
      } catch {
        decoder = null;
      }
      postMsg({
        type: 'decoder_error',
        message: err?.message || String(err),
        decodeErrors: stats.decodeErrors,
      });
      postNeedIdr('decoder_error');
    },
  });
}

async function selectSupportedConfig(codec, sps, pps, vps) {
  const isHevc = String(codec).toLowerCase().includes('hevc') || String(codec).includes('265');
  const candidates = [];
  if (isHevc) {
    if (sps) candidates.push(hevcCodecStringFromSps(sps));
    candidates.push('hev1.1.6.L153.B0', 'hev1.1.6.L120.90', 'hvc1.1.6.L120.90');
  } else {
    if (sps) candidates.push(h264CodecStringFromSps(sps));
    candidates.push('avc1.640033', 'avc1.64002a', 'avc1.4d002a', 'avc1.42001f');
  }

  const seen = new Set();
  const unique = candidates.filter((c) => {
    if (!c || seen.has(c)) return false;
    seen.add(c);
    return true;
  });

  // Primary path: Annex-B mode (no description)
  for (const codecStr of unique) {
    for (const hw of ['prefer-hardware', 'no-preference']) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec: codecStr,
          optimizeForLatency: true,
          hardwareAcceleration: hw,
        });
        if (res?.supported) {
          return { config: res.config, codecString: codecStr, useAvcc: false };
        }
      } catch {
        // try next
      }
    }
  }

  // Fallback path: AVCC/HVCC length-prefixed with description
  const hasValidParams = isHevc
    ? Boolean(vps && sps && pps && sps.length >= 15)
    : Boolean(sps && pps && sps.length >= 4);
  if (hasValidParams) {
    let desc = null;
    try {
      desc = isHevc ? buildHvcC(vps, sps, pps) : buildAvcC(sps, pps);
    } catch {
      desc = null;
    }
    if (desc) {
      const descCandidates = isHevc
        ? Array.from(
            new Set(
              unique.flatMap((c) => (c.startsWith('hev1.') ? [c, c.replace(/^hev1\./, 'hvc1.')] : [c]))
            )
          )
        : unique;
      for (const codecStr of descCandidates) {
        for (const hw of ['prefer-hardware', 'no-preference']) {
          try {
            const res = await VideoDecoder.isConfigSupported({
              codec: codecStr,
              description: desc,
              optimizeForLatency: true,
              hardwareAcceleration: hw,
            });
            if (res?.supported) {
              return { config: res.config, codecString: codecStr, useAvcc: true };
            }
          } catch {
            // try next
          }
        }
      }
    }
  }

  return null;
}

let decodeChain = Promise.resolve();
let resetGeneration = 0;

async function handleVideoFrame(msg, gen = resetGeneration) {
  if (gen !== resetGeneration) return;
  stats.framesReceived += 1;
  const payload = msg.payload instanceof Uint8Array
    ? msg.payload
    : new Uint8Array(msg.payload);

  const codec = msg.codec || 'h264';
  const width = Number(msg.width || 0);
  const height = Number(msg.height || 0);
  const presetIdx = Number(msg.presetIdx ?? -1);

  const paramsChanged =
    (lastCodec !== '' && codec !== lastCodec) ||
    (lastWidth > 0 && width !== lastWidth) ||
    (lastHeight > 0 && height !== lastHeight) ||
    (lastPresetIdx >= 0 && presetIdx !== lastPresetIdx);

  const nals = scanAnnexBNals(payload);
  const nalInfo = classifyNalUnits(nals, codec);
  const isKey = Boolean(msg.isKeyframe) || nalInfo.hasIdr;

  if (nalInfo.vps && !bytesEqual(nalInfo.vps, cachedVps)) {
    cachedVps = new Uint8Array(nalInfo.vps);
  }
  if (nalInfo.sps && !bytesEqual(nalInfo.sps, cachedSps)) {
    cachedSps = new Uint8Array(nalInfo.sps);
  }
  if (nalInfo.pps && !bytesEqual(nalInfo.pps, cachedPps)) {
    cachedPps = new Uint8Array(nalInfo.pps);
  }

  if (paramsChanged && !isKey) {
    state = 'WAITING_IDR';
    stats.framesDroppedWaitIdr += 1;
    postNeedIdr('stream_params_changed');
    return;
  }

  if (state !== 'DECODING' && !isKey) {
    stats.framesDroppedWaitIdr += 1;
    postNeedIdr('waiting_initial_idr');
    return;
  }

  if (!decoder || decoder.state === 'closed') {
    decoder = createDecoderInstance();
    activeConfigKey = '';
  }

  if (decoder.decodeQueueSize > 2 && !isKey) {
    state = 'WAITING_IDR';
    stats.framesDroppedQueue += 1;
    postNeedIdr('decode_queue_backpressure');
    return;
  }

  lastCodec = codec;
  lastWidth = width;
  lastHeight = height;
  lastPresetIdx = presetIdx;

  const isHevc = nalInfo.isHevc;
  const spsHex = bytesToHex(cachedSps);
  const ppsHex = bytesToHex(cachedPps);
  const vpsHex = bytesToHex(cachedVps);
  const desiredKey = `${codec}|${width}x${height}|${vpsHex}|${spsHex}|${ppsHex}`;

  if (desiredKey !== activeConfigKey || decoder.state !== 'configured') {
    if (!isKey) {
      state = 'WAITING_IDR';
      stats.framesDroppedWaitIdr += 1;
      postNeedIdr('reconfigure_needs_idr');
      return;
    }
    if (!cachedSps || !cachedPps || (isHevc && !cachedVps)) {
      state = 'WAITING_IDR';
      stats.framesDroppedWaitIdr += 1;
      postNeedIdr('missing_parameter_sets');
      return;
    }

    const chosen = await selectSupportedConfig(codec, cachedSps, cachedPps, cachedVps);
    if (gen !== resetGeneration) {
      return;
    }
    if (!chosen) {
      stats.decodeErrors += 1;
      postMsg({
        type: 'decoder_error',
        message: `Unsupported WebCodecs config for ${codec} (${width}x${height})`,
        decodeErrors: stats.decodeErrors,
      });
      return;
    }

    if (decoder.state === 'configured') {
      try {
        decoder.reset();
      } catch {
        decoder = createDecoderInstance();
      }
    }
    decoder.configure(chosen.config);
    useAvcc = chosen.useAvcc;
    activeConfigKey = desiredKey;
    stats.codecString = chosen.codecString;
    stats.mode = useAvcc ? 'avcc' : 'annexb';
  }

  state = 'DECODING';

  let chunkBytes;
  if (useAvcc) {
    const chunkNals = isKey
      ? [
          ...(isHevc && !nalInfo.vps && cachedVps ? [cachedVps] : []),
          ...(!nalInfo.sps && cachedSps ? [cachedSps] : []),
          ...(!nalInfo.pps && cachedPps ? [cachedPps] : []),
          ...nals,
        ]
      : nals;
    chunkBytes = annexBToLengthPrefixed(chunkNals);
  } else {
    chunkBytes = isKey
      ? ensureParameterSetsInAnnexB(payload, nals, nalInfo, {
          vps: cachedVps,
          sps: cachedSps,
          pps: cachedPps,
        })
      : payload;
  }

  syntheticTimestampUs += Math.max(1000, Math.round(1_000_000 / Math.max(1, Number(msg.fps || 60))));
  const ts = syntheticTimestampUs;
  pendingMeta.set(ts, {
    seq: Number(msg.seq >>> 0),
    tCapUs: toBigIntUs(msg.tCapUs),
    tEncUs: toBigIntUs(msg.tEncUs),
    tSendUs: toBigIntUs(msg.tSendUs),
    tRecvUs: toBigIntUs(msg.tRecvUs),
  });

  const chunk = new EncodedVideoChunk({
    type: isKey ? 'key' : 'delta',
    timestamp: ts,
    data: chunkBytes,
  });
  decoder.decode(chunk);
}

function performReset() {
  pendingMeta.clear();
  activeConfigKey = '';
  cachedSps = null;
  cachedPps = null;
  cachedVps = null;
  state = 'WAITING_IDR';
  if (decoder && decoder.state === 'configured') {
    try {
      decoder.reset();
    } catch {
      // ignore
    }
  }
  postNeedIdr('client_reset');
}

export function handleWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    canvas = msg.canvas;
    ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    try {
      decoder = createDecoderInstance();
      state = 'WAITING_IDR';
      postMsg({ type: 'ready', supported: true });
    } catch (err) {
      postMsg({ type: 'ready', supported: false, error: err?.message || String(err) });
    }
    return;
  }

  if (msg.type === 'reset') {
    resetGeneration += 1;
    decodeChain = decodeChain.then(() => performReset()).catch(() => {});
    return decodeChain;
  }

  if (msg.type === 'stats') {
    postMsg({ type: 'stats', stats: { ...stats, state } });
    return;
  }

  if (msg.type === 'frame') {
    const gen = resetGeneration;
    decodeChain = decodeChain
      .then(() => handleVideoFrame(msg, gen))
      .catch((err) => {
        stats.decodeErrors += 1;
        activeConfigKey = '';
        pendingMeta.clear();
        state = 'WAITING_IDR';
        if (decoder) {
          try {
            if (decoder.state === 'configured') {
              decoder.reset();
            } else if (decoder.state !== 'closed') {
              decoder.close();
            }
          } catch {
            try {
              decoder.close();
            } catch {
              // ignore
            }
          }
          try {
            if (decoder.state === 'closed') {
              decoder = createDecoderInstance();
            }
          } catch {
            decoder = null;
          }
        }
        postMsg({
          type: 'decoder_error',
          message: err?.message || String(err),
          decodeErrors: stats.decodeErrors,
        });
        postNeedIdr('decode_exception');
      });
    return decodeChain;
  }
}

export { selectSupportedConfig };

export function getWorkerStateForTest() {
  return {
    state,
    activeConfigKey,
    hasCachedSps: Boolean(cachedSps),
    hasCachedPps: Boolean(cachedPps),
    hasCachedVps: Boolean(cachedVps),
    stats: { ...stats },
  };
}

if (typeof self !== 'undefined') {
  self.onmessage = (ev) => {
    handleWorkerMessage(ev.data);
  };
}
