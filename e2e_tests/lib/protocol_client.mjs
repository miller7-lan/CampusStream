import dgram from 'node:dgram';
import WebSocket from 'ws';
import { assertLocalOrLanTarget } from './env_probes.mjs';
import { ERROR_CODES, HarnessError } from './report_writer.mjs';

export const MAGIC_0 = 0x43; // 'C'
export const MAGIC_1 = 0x52; // 'R'
export const MSG_VIDEO = 0x01;
export const MSG_AUDIO = 0x02;

function hasAnnexBStartCode(buf, offset) {
  if (offset + 3 <= buf.length && buf[offset] === 0 && buf[offset + 1] === 0 && buf[offset + 2] === 1) {
    return true;
  }
  if (
    offset + 4 <= buf.length &&
    buf[offset] === 0 &&
    buf[offset + 1] === 0 &&
    buf[offset + 2] === 0 &&
    buf[offset + 3] === 1
  ) {
    return true;
  }
  return false;
}

export function encodeVideoPacket(pkt, { headerSize } = {}) {
  const resolvedHeaderSize =
    headerSize === 32 || headerSize === 40
      ? headerSize
      : pkt.tSendUs !== undefined && pkt.tSendUs !== null
        ? 40
        : 32;

  const payload = Buffer.isBuffer(pkt.payload)
    ? pkt.payload
    : Buffer.from(pkt.payload ?? new Uint8Array(0));
  const buf = Buffer.allocUnsafe(resolvedHeaderSize + payload.length);

  buf[0] = MAGIC_0;
  buf[1] = MAGIC_1;
  buf[2] = MSG_VIDEO;

  const isKeyframe = Boolean(pkt.isKeyframe);
  const isHevc = pkt.codec === 'hevc' || Boolean(pkt.isHevc);
  buf[3] = (isKeyframe ? 0x01 : 0x00) | (isHevc ? 0x02 : 0x00);

  buf.writeUInt32LE((pkt.seq ?? 0) >>> 0, 4);
  buf.writeUInt16LE((pkt.width ?? 0) & 0xffff, 8);
  buf.writeUInt16LE((pkt.height ?? 0) & 0xffff, 10);
  buf[12] = (pkt.fps ?? 0) & 0xff;
  buf[13] = (pkt.presetIdx ?? 0) & 0xff;
  buf.writeUInt16LE((pkt.reserved ?? 0) & 0xffff, 14);
  buf.writeBigUInt64LE(BigInt(pkt.tCapUs ?? 0n), 16);
  buf.writeBigUInt64LE(BigInt(pkt.tEncUs ?? 0n), 24);

  if (resolvedHeaderSize === 40) {
    buf.writeBigUInt64LE(BigInt(pkt.tSendUs ?? 0n), 32);
  }

  payload.copy(buf, resolvedHeaderSize);
  return buf;
}

export function decodeVideoPacket(rawBuf, { headerSize = 'auto' } = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length < 32) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Video packet truncated: length ${buf.length} < minimum 32 bytes`
    );
  }
  if (buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1 || buf[2] !== MSG_VIDEO) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid video packet header magic/type: 0x${buf[0].toString(16)} 0x${buf[1].toString(16)} 0x${buf[2].toString(16)}`
    );
  }

  const flags = buf[3];
  const seq = buf.readUInt32LE(4);
  const width = buf.readUInt16LE(8);
  const height = buf.readUInt16LE(10);
  const fps = buf[12];
  const presetIdx = buf[13];
  const reserved = buf.readUInt16LE(14);
  const tCapUs = buf.readBigUInt64LE(16);
  const tEncUs = buf.readBigUInt64LE(24);

  let resolvedHeaderSize;
  if (headerSize === 32 || headerSize === 40) {
    if (buf.length < headerSize) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Video packet truncated for ${headerSize}-byte header: length ${buf.length}`
      );
    }
    resolvedHeaderSize = headerSize;
  } else if (headerSize === 'auto') {
    if (buf.length < 40) {
      resolvedHeaderSize = 32;
    } else {
      const annexBAt40 = hasAnnexBStartCode(buf, 40);
      const annexBAt32 = hasAnnexBStartCode(buf, 32);
      const candidateTSendUs = buf.readBigUInt64LE(32);
      const isPlausibleTSend =
        candidateTSendUs >= tEncUs && candidateTSendUs - tEncUs < 60_000_000n;

      if (annexBAt40 && (!annexBAt32 || isPlausibleTSend)) {
        resolvedHeaderSize = 40;
      } else if (!annexBAt32 && isPlausibleTSend) {
        resolvedHeaderSize = 40;
      } else {
        resolvedHeaderSize = 32;
      }
    }
  } else {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid headerSize option: ${String(headerSize)}`);
  }

  const tSendUs = resolvedHeaderSize === 40 ? buf.readBigUInt64LE(32) : null;
  const payload = buf.subarray(resolvedHeaderSize);

  return {
    msgType: MSG_VIDEO,
    headerBytes: resolvedHeaderSize,
    flags,
    isKeyframe: Boolean(flags & 0x01),
    isHevc: Boolean(flags & 0x02),
    codec: flags & 0x02 ? 'hevc' : 'h264',
    seq,
    width,
    height,
    fps,
    presetIdx,
    reserved,
    tCapUs,
    tEncUs,
    tSendUs,
    payload,
  };
}

export function encodeAudioPacket(pkt, { prefixed = true } = {}) {
  const codecNum = pkt.codec === 'opus' || pkt.codec === 1 ? 1 : pkt.codec === 'pcm' || pkt.codec === 2 ? 2 : 0;
  if (codecNum !== 1 && codecNum !== 2) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid audio codec: ${String(pkt.codec)}`);
  }

  const payload = Buffer.isBuffer(pkt.payload)
    ? pkt.payload
    : Buffer.from(pkt.payload ?? new Uint8Array(0));
  const headerBytes = prefixed ? 16 : 13;
  const buf = Buffer.allocUnsafe(headerBytes + payload.length);

  let offset = 0;
  if (prefixed) {
    buf[0] = MAGIC_0;
    buf[1] = MAGIC_1;
    buf[2] = MSG_AUDIO;
    offset = 3;
  }

  buf.writeUInt32LE((pkt.seq ?? 0) >>> 0, offset);
  buf[offset + 4] = codecNum;
  buf.writeBigUInt64LE(BigInt(pkt.tCapUs ?? 0n), offset + 5);
  payload.copy(buf, headerBytes);
  return buf;
}

export function decodeAudioPacket(rawBuf, { prefixed = 'auto' } = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);

  let isPrefixed;
  if (prefixed === true || prefixed === false) {
    isPrefixed = prefixed;
  } else if (prefixed === 'auto') {
    isPrefixed = buf.length >= 3 && buf[0] === MAGIC_0 && buf[1] === MAGIC_1 && buf[2] === MSG_AUDIO;
  } else {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid prefixed option: ${String(prefixed)}`);
  }

  const headerBytes = isPrefixed ? 16 : 13;
  if (buf.length < headerBytes) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Audio packet truncated: length ${buf.length} < required ${headerBytes} bytes`
    );
  }

  let offset = 0;
  if (isPrefixed) {
    if (buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1 || buf[2] !== MSG_AUDIO) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Invalid prefixed audio packet magic/type: 0x${buf[0].toString(16)} 0x${buf[1].toString(16)} 0x${buf[2].toString(16)}`
      );
    }
    offset = 3;
  }

  const seq = buf.readUInt32LE(offset);
  const codec = buf[offset + 4];
  if (codec !== 1 && codec !== 2) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid audio codec id: ${codec}`);
  }
  const tCapUs = buf.readBigUInt64LE(offset + 5);
  const payload = buf.subarray(headerBytes);

  return {
    msgType: MSG_AUDIO,
    prefixed: isPrefixed,
    headerBytes,
    seq,
    codec,
    codecName: codec === 1 ? 'opus' : 'pcm',
    tCapUs,
    payload,
  };
}

export function decodeMediaPacket(rawBuf, opts = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length >= 3 && buf[0] === MAGIC_0 && buf[1] === MAGIC_1) {
    if (buf[2] === MSG_VIDEO) {
      return decodeVideoPacket(buf, opts);
    }
    if (buf[2] === MSG_AUDIO) {
      return decodeAudioPacket(buf, { ...opts, prefixed: true });
    }
  }
  if (opts.allowUnprefixedAudio) {
    return decodeAudioPacket(buf, { ...opts, prefixed: false });
  }
  throw new HarnessError(
    ERROR_CODES.ASSERTION_FAILED,
    `Unrecognized binary media packet (length=${buf.length}, prefix=${buf.subarray(0, 4).toString('hex')})`
  );
}

export function nowUs() {
  return process.hrtime.bigint() / 1000n;
}

function parseBigIntUsOrNull(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return BigInt(Math.trunc(val));
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

export function createProtocolClient() {
  const activeConnections = new Set();

  function connectWss(
    url,
    { rejectUnauthorized = false, ca, localAddress, headers, timeoutMs = 5000 } = {}
  ) {
    try {
      assertLocalOrLanTarget(url);
    } catch (err) {
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      let opened = false;
      const jsonQueue = [];
      const packetQueue = [];
      const jsonWaiters = [];
      const packetWaiters = [];

      const wsOpts = {
        rejectUnauthorized,
        handshakeTimeout: timeoutMs,
        ...(ca ? { ca } : {}),
        ...(localAddress ? { localAddress } : {}),
        ...(headers ? { headers } : {}),
      };

      const ws = new WebSocket(url, wsOpts);
      ws.binaryType = 'nodebuffer';

      const conn = {
        url,
        ws,
        closed: false,
        closeCode: null,
        closeReason: null,
        jsonQueue,
        packetQueue,
        async close() {
          activeConnections.delete(conn);
          if (ws.readyState === WebSocket.CLOSED) return;
          await new Promise((res) => {
            const t = setTimeout(() => {
              try {
                ws.terminate();
              } catch {
                // ignore
              }
              res();
            }, 800);
            ws.once('close', () => {
              clearTimeout(t);
              res();
            });
            try {
              ws.close();
            } catch {
              clearTimeout(t);
              res();
            }
          });
        },
      };

      conn._failAllWaiters = (err) => {
        while (jsonWaiters.length > 0) {
          const w = jsonWaiters.shift();
          w.reject(err);
        }
        while (packetWaiters.length > 0) {
          const w = packetWaiters.shift();
          w.reject(err);
        }
      };

      conn._dispatchJson = (msg) => {
        const snapshot = [...jsonWaiters];
        for (const w of snapshot) {
          const idx = jsonWaiters.indexOf(w);
          if (idx === -1) continue;
          let matched = false;
          try {
            matched = Boolean(w.match(msg));
          } catch (err) {
            jsonWaiters.splice(idx, 1);
            w.reject(err);
            return;
          }
          if (matched) {
            jsonWaiters.splice(idx, 1);
            w.resolve(msg);
            return;
          }
        }
        jsonQueue.push(msg);
      };

      conn._dispatchPacket = (buf) => {
        const snapshot = [...packetWaiters];
        for (const w of snapshot) {
          const idx = packetWaiters.indexOf(w);
          if (idx === -1) continue;
          let outcome;
          try {
            outcome = w.tryConsume(buf);
          } catch (err) {
            outcome = { status: 'rejected', error: err };
          }
          if (outcome.status === 'matched') {
            packetWaiters.splice(idx, 1);
            w.resolve(outcome.value);
            return;
          }
          if (outcome.status === 'rejected') {
            packetWaiters.splice(idx, 1);
            w.reject(outcome.error);
            return;
          }
        }
        packetQueue.push(buf);
      };

      conn._jsonWaiters = jsonWaiters;
      conn._packetWaiters = packetWaiters;

      const connectTimer = setTimeout(() => {
        if (opened) return;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `WebSocket connection timed out after ${timeoutMs}ms: ${url}`));
      }, timeoutMs);

      // Attach message listener immediately on construction so zero post-open frames are lost
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
          try {
            const parsed = JSON.parse(text);
            conn._dispatchJson(parsed);
          } catch {
            conn._dispatchJson({ _rawText: text });
          }
        } else {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          conn._dispatchPacket(buf);
        }
      });

      ws.on('open', () => {
        opened = true;
        clearTimeout(connectTimer);
        activeConnections.add(conn);
        resolve(conn);
      });

      ws.on('close', (code, reasonBuf) => {
        conn.closed = true;
        conn.closeCode = code;
        conn.closeReason = reasonBuf ? reasonBuf.toString('utf8') : '';
        activeConnections.delete(conn);
        conn._failAllWaiters(
          new HarnessError(
            ERROR_CODES.TARGET_UNAVAILABLE,
            `WebSocket closed (code=${code}) while waiting for message`
          )
        );
      });

      ws.on('error', (err) => {
        clearTimeout(connectTimer);
        const mapped =
          err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ENOTFOUND'
            ? ERROR_CODES.TARGET_UNAVAILABLE
            : ERROR_CODES.ASSERTION_FAILED;
        const hErr = new HarnessError(mapped, `WebSocket error (${url}): ${err.message}`, { code: err.code });
        if (!opened) {
          reject(hErr);
        } else {
          conn._failAllWaiters(hErr);
        }
      });
    });
  }

  function sendJson(conn, obj) {
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
      throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'Cannot send JSON: WebSocket is not open');
    }
    const serialized = JSON.stringify(obj, (_k, v) => {
      if (typeof v === 'bigint') {
        return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(v)
          : v.toString();
      }
      return v;
    });
    conn.ws.send(serialized);
  }

  async function recvJson(conn, { type = null, predicate = null, timeoutMs = 5000 } = {}) {
    const match = (msg) => {
      if (type !== null && msg?.type !== type) return false;
      if (predicate && !predicate(msg)) return false;
      return true;
    };

    for (let i = 0; i < conn.jsonQueue.length; i += 1) {
      let matched = false;
      try {
        matched = Boolean(match(conn.jsonQueue[i]));
      } catch (err) {
        conn.jsonQueue.splice(i, 1);
        throw err;
      }
      if (matched) {
        const [found] = conn.jsonQueue.splice(i, 1);
        return found;
      }
    }

    if (conn.closed) {
      throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'WebSocket already closed before receiving JSON');
    }

    return await new Promise((resolve, reject) => {
      const entry = {
        match,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const wIdx = conn._jsonWaiters.indexOf(entry);
        if (wIdx !== -1) conn._jsonWaiters.splice(wIdx, 1);
        reject(
          new HarnessError(
            ERROR_CODES.TIMEOUT,
            `Timed out after ${timeoutMs}ms waiting for JSON message${type ? ` (type=${type})` : ''}`
          )
        );
      }, timeoutMs);

      conn._jsonWaiters.push(entry);
    });
  }

  async function recvPacket(
    conn,
    { msgType = null, predicate = null, timeoutMs = 5000, headerSize = 'auto', audioPrefixed = 'auto', allowUnprefixedAudio = false } = {}
  ) {
    for (let i = 0; i < conn.packetQueue.length; i += 1) {
      let pkt;
      try {
        pkt = decodeMediaPacket(conn.packetQueue[i], { headerSize, prefixed: audioPrefixed, allowUnprefixedAudio });
      } catch (decodeErr) {
        if (msgType === null && !predicate) {
          conn.packetQueue.splice(i, 1);
          throw decodeErr;
        }
        continue;
      }

      if (msgType !== null && pkt.msgType !== msgType) {
        continue;
      }

      if (predicate) {
        let matched = false;
        try {
          matched = Boolean(predicate(pkt));
        } catch (predErr) {
          conn.packetQueue.splice(i, 1);
          throw predErr;
        }
        if (!matched) {
          continue;
        }
      }

      conn.packetQueue.splice(i, 1);
      return pkt;
    }

    if (conn.closed) {
      throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'WebSocket already closed before receiving binary packet');
    }

    return await new Promise((resolve, reject) => {
      const entry = {
        tryConsume(rawBuf) {
          let pkt;
          try {
            pkt = decodeMediaPacket(rawBuf, { headerSize, prefixed: audioPrefixed, allowUnprefixedAudio });
          } catch (decodeErr) {
            if (msgType === null && !predicate) {
              return { status: 'rejected', error: decodeErr };
            }
            return { status: 'skip' };
          }

          if (msgType !== null && pkt.msgType !== msgType) {
            return { status: 'skip' };
          }

          if (predicate) {
            try {
              if (!predicate(pkt)) {
                return { status: 'skip' };
              }
            } catch (predErr) {
              return { status: 'rejected', error: predErr };
            }
          }

          return { status: 'matched', value: pkt };
        },
        resolve: (decoded) => {
          clearTimeout(timer);
          resolve(decoded);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      const timer = setTimeout(() => {
        const wIdx = conn._packetWaiters.indexOf(entry);
        if (wIdx !== -1) conn._packetWaiters.splice(wIdx, 1);
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `Timed out after ${timeoutMs}ms waiting for binary packet`));
      }, timeoutMs);

      conn._packetWaiters.push(entry);
    });
  }

  async function clockSync(conn, { samples = 5, timeoutMs = 5000 } = {}) {
    if (!Number.isInteger(samples) || samples < 1) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `clockSync requires positive integer samples >= 1, got ${String(samples)}`
      );
    }

    const sampleResults = [];
    for (let i = 0; i < samples; i += 1) {
      const t1 = nowUs();
      sendJson(conn, { type: 'clock_ping', clientSendUs: t1 });
      const pong = await recvJson(conn, {
        type: 'clock_pong',
        predicate: (m) => {
          if (m?.clientSendUs === undefined || m?.clientSendUs === null) return true;
          const parsed = parseBigIntUsOrNull(m.clientSendUs);
          return parsed !== null && parsed === t1;
        },
        timeoutMs,
      });
      const t4 = nowUs();
      const t2 = parseBigIntUsOrNull(pong.hostRecvUs);
      const t3 = parseBigIntUsOrNull(pong.hostSendUs);
      if (t2 === null || t3 === null) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Invalid clock_pong timestamps: hostRecvUs=${String(pong.hostRecvUs)}, hostSendUs=${String(pong.hostSendUs)}`
        );
      }
      const rttUs = t4 - t1 - (t3 - t2);
      const offsetUs = (t2 - t1 + (t3 - t4)) / 2n;
      sampleResults.push({ t1, t2, t3, t4, rttUs, offsetUs });
    }

    const sortedByRtt = [...sampleResults].sort((a, b) => (a.rttUs < b.rttUs ? -1 : a.rttUs > b.rttUs ? 1 : 0));
    const minSample = sortedByRtt[0];
    const medianSample = sortedByRtt[Math.floor(sortedByRtt.length / 2)];

    return {
      samples: sampleResults,
      minRttUs: minSample.rttUs,
      medianRttUs: medianSample.rttUs,
      offsetUs: minSample.offsetUs,
    };
  }

  async function udpProbe({
    targetIp,
    targetPort,
    localAddress = '0.0.0.0',
    payload = Buffer.from('CR_UDP_PROBE'),
    waitForReply = false,
    timeoutMs = 2000,
  }) {
    assertLocalOrLanTarget(targetIp);

    const sock = dgram.createSocket('udp4');
    const dataBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    let replyTimer = null;
    let cleanupReplyListeners = null;
    let replyPromise = null;

    try {
      await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(0, localAddress, () => {
          sock.removeListener('error', reject);
          resolve();
        });
      });

      const localEndpoint = sock.address();
      const startNs = process.hrtime.bigint();

      if (waitForReply) {
        replyPromise = new Promise((resolve, reject) => {
          const onMessage = (msg, rinfo) => {
            cleanupReplyListeners?.();
            const rttMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
            resolve({ reply: msg, rinfo, rttMs });
          };
          const onError = (err) => {
            cleanupReplyListeners?.();
            reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `UDP socket error: ${err.message}`));
          };
          cleanupReplyListeners = () => {
            if (replyTimer !== null) {
              clearTimeout(replyTimer);
              replyTimer = null;
            }
            sock.removeListener('message', onMessage);
            sock.removeListener('error', onError);
          };

          replyTimer = setTimeout(() => {
            cleanupReplyListeners?.();
            reject(new HarnessError(ERROR_CODES.TIMEOUT, `UDP probe reply timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          sock.once('message', onMessage);
          sock.once('error', onError);
        });
        // Prevent UnhandledPromiseRejection if sock.send fails before replyPromise is awaited
        replyPromise.catch(() => {});
      }

      await new Promise((resolve, reject) => {
        sock.send(dataBuf, targetPort, targetIp, (err) => {
          if (err) {
            reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `UDP send failed: ${err.message}`));
          } else {
            resolve();
          }
        });
      });

      if (replyPromise) {
        const res = await replyPromise;
        return { localEndpoint, bytesSent: dataBuf.length, ...res };
      }

      return { localEndpoint, bytesSent: dataBuf.length, reply: null, rinfo: null, rttMs: null };
    } finally {
      cleanupReplyListeners?.();
      if (replyTimer !== null) {
        clearTimeout(replyTimer);
        replyTimer = null;
      }
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
  }

  async function closeAll() {
    const conns = Array.from(activeConnections);
    await Promise.allSettled(conns.map((c) => c.close()));
  }

  return {
    nowUs,
    connectWss,
    sendJson,
    recvJson,
    recvPacket,
    clockSync,
    udpProbe,
    closeAll,
    encodeVideoPacket,
    decodeVideoPacket,
    encodeAudioPacket,
    decodeAudioPacket,
    decodeMediaPacket,
  };
}
