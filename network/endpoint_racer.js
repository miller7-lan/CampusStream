import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import { classifyIpv4Address } from './nic_classifier.js';
import { connectPinnedTcp, createPinnedUdpSocket } from './unicast_pin.js';

export const UDP_PROBE_MAGIC = Buffer.from('CRDP', 'ascii');
export const UDP_PROBE_REQ_TYPE = 0x01;
export const UDP_PROBE_RES_TYPE = 0x02;

export function buildUdpProbePacket(nonce = crypto.randomBytes(11), type = UDP_PROBE_REQ_TYPE) {
  const nonceBuf = Buffer.isBuffer(nonce) ? nonce : Buffer.from(nonce);
  if (nonceBuf.length !== 11) {
    throw new Error(`UDP probe nonce must be 11 bytes, got ${nonceBuf.length}`);
  }
  const pkt = Buffer.allocUnsafe(16);
  UDP_PROBE_MAGIC.copy(pkt, 0);
  pkt.writeUInt8(type, 4);
  nonceBuf.copy(pkt, 5);
  return pkt;
}

export function parseUdpProbePacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (!buf.subarray(0, 4).equals(UDP_PROBE_MAGIC)) return null;
  const type = buf.readUInt8(4);
  if (type !== UDP_PROBE_REQ_TYPE && type !== UDP_PROBE_RES_TYPE) return null;
  return {
    type,
    nonce: Buffer.from(buf.subarray(5, 16)),
  };
}

export function createUdpProbeEchoHandler(socket) {
  const onMessage = (msg, rinfo) => {
    const parsed = parseUdpProbePacket(msg);
    if (!parsed || parsed.type !== UDP_PROBE_REQ_TYPE) return;
    if (!rinfo || typeof rinfo.address !== 'string' || !rinfo.address.trim() || !isValidPort(rinfo.port)) {
      return;
    }
    const reply = buildUdpProbePacket(parsed.nonce, UDP_PROBE_RES_TYPE);
    try {
      socket.send(reply, rinfo.port, rinfo.address, () => {});
    } catch {
      // Ignore synchronous send errors (e.g. ERR_SOCKET_CLOSED, ERR_INVALID_PORT, ERR_WSA_SENDTO)
    }
  };
  socket.on('message', onMessage);
  return () => socket.off('message', onMessage);
}

function resolveEndpointIp(ep) {
  const raw = ep?.ip ?? ep?.ipv4;
  return typeof raw === 'string' ? raw.trim() : '';
}

function preFilterEndpoint(ep, options) {
  const ip = resolveEndpointIp(ep);
  const cls = classifyIpv4Address(ip, {
    allowLoopback: Boolean(options.allowLoopback),
    allowCgnat: Boolean(options.allowCgnat),
    allowWan: Boolean(options.allowWan),
  });
  if (!cls.allowed) {
    const mapReason = {
      META_TUN_CIDR: 'REJECTED_META_TUN',
      APIPA_CIDR: 'REJECTED_APIPA',
      CGNAT: 'REJECTED_CGNAT',
      LOOPBACK: 'REJECTED_LOOPBACK',
      NON_PRIVATE_CIDR: 'REJECTED_NON_CAMPUS_IP',
    };
    return { allowed: false, reason: mapReason[cls.reason] || cls.reason };
  }
  return { allowed: true };
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function probeTcpOrTls(ep, options, abortSignal) {
  const targetIp = resolveEndpointIp(ep);
  if (!targetIp) {
    return Promise.resolve({ ok: false, rttMs: null, errorCode: 'INVALID_IP', certMismatch: false });
  }
  const useTls = options.probeProtocol !== 'tcp' && options.useTls !== false;
  const expectedSha = options.expectedCertSha256
    ? options.expectedCertSha256.replace(/:/g, '').trim().toLowerCase()
    : null;
  const timeoutMs = options.timeoutMs ?? 1500;
  const rawPort = ep.httpsPort ?? ep.tcpPort;
  const port = typeof rawPort === 'boolean' ? Number.NaN : Number(rawPort);
  if (!isValidPort(port)) {
    return Promise.resolve({ ok: false, rttMs: null, errorCode: 'INVALID_PORT', certMismatch: false });
  }
  const localBinding = options.localAddressByIfIndex?.[ep.ifIndex] || null;

  return new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    let sock = null;
    let timer = null;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (sock) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const onAbort = () => finish({ ok: false, rttMs: null, errorCode: 'ABORTED', certMismatch: false });
    if (abortSignal) {
      if (abortSignal.aborted) return onAbort();
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finish({ ok: false, rttMs: null, errorCode: 'TIMEOUT', certMismatch: false });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const startTlsOrFinish = (underlyingSocket) => {
      if (!useTls) {
        return finish({
          ok: true,
          rttMs: Number((performance.now() - start).toFixed(2)),
          errorCode: null,
          certMismatch: false,
        });
      }

      const tlsSock = tls.connect(
        {
          socket: underlyingSocket,
          servername: 'localhost',
          rejectUnauthorized: false,
        },
        () => {
          const rttMs = Number((performance.now() - start).toFixed(2));
          if (expectedSha) {
            const peerCert = tlsSock.getPeerCertificate(true);
            const raw = peerCert?.raw;
            const actualSha = raw
              ? crypto.createHash('sha256').update(raw).digest('hex').toLowerCase()
              : '';
            if (actualSha !== expectedSha) {
              return finish({
                ok: false,
                rttMs,
                errorCode: 'CERT_MISMATCH',
                certMismatch: true,
                actualCertSha256: actualSha,
              });
            }
          }
          finish({ ok: true, rttMs, errorCode: null, certMismatch: false });
        }
      );
      sock = tlsSock;
      tlsSock.on('error', (err) => {
        finish({
          ok: false,
          rttMs: null,
          errorCode: err.code || 'TLS_ERROR',
          certMismatch: false,
        });
      });
    };

    if (options.pinByIfIndex && localBinding?.ifIndex && localBinding?.ipv4) {
      connectPinnedTcp({
        ifIndex: localBinding.ifIndex,
        localIpv4: localBinding.ipv4,
        host: targetIp,
        port,
        timeoutMs,
      })
        .then((pinnedStream) => {
          if (done) {
            pinnedStream.destroy();
            return;
          }
          sock = pinnedStream;
          startTlsOrFinish(pinnedStream);
        })
        .catch((err) => {
          finish({
            ok: false,
            rttMs: null,
            errorCode: err.code || 'TCP_ERROR',
            certMismatch: false,
          });
        });
      return;
    }

    const netOpts = { host: targetIp, port };
    if (localBinding?.ipv4) netOpts.localAddress = localBinding.ipv4;

    let tcpSock;
    try {
      tcpSock = net.connect(netOpts, () => {
        startTlsOrFinish(tcpSock);
      });
    } catch (err) {
      finish({
        ok: false,
        rttMs: null,
        errorCode: err.code || 'TCP_ERROR',
        certMismatch: false,
      });
      return;
    }
    sock = tcpSock;
    tcpSock.on('error', (err) => {
      finish({
        ok: false,
        rttMs: null,
        errorCode: err.code || 'TCP_ERROR',
        certMismatch: false,
      });
    });
  });
}

function probeUdp(ep, options, abortSignal) {
  const targetIp = resolveEndpointIp(ep);
  if (!targetIp) {
    return Promise.resolve({ ok: false, rttMs: null, errorCode: 'INVALID_IP' });
  }
  const udpTimeoutMs = options.udpTimeoutMs ?? 500;
  const rawPort = ep.udpPort;
  const port = typeof rawPort === 'boolean' ? Number.NaN : Number(rawPort);
  if (!isValidPort(port)) {
    return Promise.resolve({
      ok: false,
      rttMs: null,
      errorCode: rawPort === undefined || rawPort === null || rawPort === 0 ? 'NO_UDP_PORT' : 'INVALID_PORT',
    });
  }
  const localBinding = options.localAddressByIfIndex?.[ep.ifIndex] || null;

  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    let timer = null;
    const nonce = crypto.randomBytes(11);
    const reqPkt = buildUdpProbePacket(nonce, UDP_PROBE_REQ_TYPE);
    let start = 0;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (sock) {
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const onAbort = () => finish({ ok: false, rttMs: null, errorCode: 'ABORTED' });
    if (abortSignal) {
      if (abortSignal.aborted) return onAbort();
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finish({ ok: false, rttMs: null, errorCode: 'UDP_TIMEOUT' });
    }, udpTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const attachAndSend = (s) => {
      if (done) return;
      s.on('message', (msg) => {
        const parsed = parseUdpProbePacket(msg);
        if (parsed && parsed.type === UDP_PROBE_RES_TYPE && parsed.nonce.equals(nonce)) {
          finish({
            ok: true,
            rttMs: Number((performance.now() - start).toFixed(2)),
            errorCode: null,
          });
        }
      });
      start = performance.now();
      try {
        s.send(reqPkt, port, targetIp, (err) => {
          if (err) {
            finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_SEND_ERROR' });
          }
        });
      } catch (err) {
        finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_SEND_ERROR' });
      }
    };

    const onSocketError = (err) => {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_ERROR' });
    };

    try {
      if (options.pinByIfIndex && localBinding?.ifIndex && localBinding?.ipv4) {
        sock = createPinnedUdpSocket({
          ifIndex: localBinding.ifIndex,
          localIpv4: localBinding.ipv4,
          port: 0,
        });
        sock.on('error', onSocketError);
        attachAndSend(sock);
      } else {
        sock = dgram.createSocket('udp4');
        // Register error listener BEFORE bind() so EADDRNOTAVAIL / EADDRINUSE never crash the process.
        sock.on('error', onSocketError);
        sock.bind(0, localBinding?.ipv4 || undefined, () => {
          if (done) return;
          attachAndSend(sock);
        });
      }
    } catch (err) {
      finish({ ok: false, rttMs: null, errorCode: err.code || 'UDP_INIT_ERROR' });
    }
  });
}

function classifyOutcome(tcpRes, udpRes) {
  if (tcpRes.certMismatch) {
    return {
      reachable: false,
      transportMode: 'unreachable',
      diagnosis: 'CERT_MISMATCH',
      effectiveRttMs: null,
    };
  }
  if (tcpRes.ok && udpRes.ok) {
    return {
      reachable: true,
      transportMode: 'udp+wss',
      diagnosis: 'OK',
      effectiveRttMs: Math.min(tcpRes.rttMs, udpRes.rttMs),
    };
  }
  if (tcpRes.ok && !udpRes.ok) {
    return {
      reachable: true,
      transportMode: 'wss_only',
      diagnosis: 'TCP_REACHABLE_UDP_BLOCKED',
      effectiveRttMs: tcpRes.rttMs,
    };
  }
  if (!tcpRes.ok && udpRes.ok) {
    return {
      reachable: true,
      transportMode: 'udp_only',
      diagnosis: 'UDP_REACHABLE_TCP_BLOCKED',
      effectiveRttMs: udpRes.rttMs,
    };
  }
  return {
    reachable: false,
    transportMode: 'unreachable',
    diagnosis: tcpRes.errorCode || udpRes.errorCode || 'TIMEOUT',
    effectiveRttMs: null,
  };
}

function scoreCandidate(ep, outcome, mode) {
  if (!outcome.reachable) return -Infinity;
  const transportBonus = outcome.transportMode === 'udp+wss' ? 1000 : 400;
  const speed = Number(ep.linkSpeedMbps || 0);
  const rtt = Number(outcome.effectiveRttMs || 0);
  if (mode === 'throughput') {
    return Number((transportBonus + Math.min(speed, 2500) * 1.0 - rtt * 5).toFixed(2));
  }
  const wiredBonus = ep.kind === 'ethernet' ? 25 : 0;
  return Number((transportBonus + Math.min(speed, 1000) * 0.5 + wiredBonus - rtt * 10).toFixed(2));
}

export async function probeAndSelectBestEndpoint(endpoints, options = {}) {
  const mode = options.mode === 'throughput' ? 'throughput' : 'balanced';
  const staggerMs = options.staggerMs ?? 40;
  const settleWindowMs = options.settleWindowMs ?? 150;

  const eligible = [];
  const rejected = [];

  for (const ep of endpoints || []) {
    const pf = preFilterEndpoint(ep, options);
    if (!pf.allowed) {
      rejected.push({ endpoint: ep, reason: pf.reason });
    } else {
      const targetIp = resolveEndpointIp(ep);
      eligible.push(ep?.ip === targetIp ? ep : { ...ep, ip: targetIp });
    }
  }

  if (eligible.length === 0) {
    return {
      selected: null,
      ranked: [],
      rejected,
      diagnostics: {
        mode,
        totalInput: (endpoints || []).length,
        eligibleCount: 0,
        rejectedCount: rejected.length,
        hasReachable: false,
      },
    };
  }

  const settleAbort = new AbortController();
  let settleTimer = null;
  let firstSuccessSeen = false;

  const probePromises = eligible.map(
    (ep, idx) =>
      new Promise((resolve) => {
        const delayMs = idx * staggerMs;
        let delayTimer = null;

        const runProbe = async () => {
          delayTimer = null;
          if (settleAbort.signal.aborted) {
            return resolve({
              endpoint: ep,
              tcp: { ok: false, rttMs: null, errorCode: 'ABORTED', certMismatch: false },
              udp: { ok: false, rttMs: null, errorCode: 'ABORTED' },
              reachable: false,
              transportMode: 'unreachable',
              diagnosis: 'ABORTED',
              effectiveRttMs: null,
              score: -Infinity,
            });
          }

          const [tcpRes, udpRes] = await Promise.all([
            probeTcpOrTls(ep, options, settleAbort.signal),
            probeUdp(ep, options, settleAbort.signal),
          ]);

          const outcome = classifyOutcome(tcpRes, udpRes);
          if (outcome.reachable && !firstSuccessSeen) {
            firstSuccessSeen = true;
            settleTimer = setTimeout(() => {
              settleTimer = null;
              settleAbort.abort();
            }, settleWindowMs);
          }

          const score = scoreCandidate(ep, outcome, mode);
          resolve({
            endpoint: ep,
            tcp: tcpRes,
            udp: udpRes,
            ...outcome,
            score,
          });
        };

        if (delayMs > 0) {
          const onAbort = () => {
            if (delayTimer) {
              clearTimeout(delayTimer);
              delayTimer = null;
              runProbe();
            }
          };
          delayTimer = setTimeout(() => {
            settleAbort.signal.removeEventListener('abort', onAbort);
            runProbe();
          }, delayMs);
          settleAbort.signal.addEventListener('abort', onAbort, { once: true });
        } else {
          runProbe();
        }
      })
  );

  let results;
  try {
    results = await Promise.all(probePromises);
  } finally {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  const ranked = results
    .filter((r) => r.reachable)
    .sort((a, b) => b.score - a.score);

  const unreachable = results.filter((r) => !r.reachable);
  const selected = ranked[0] ?? null;

  return {
    selected,
    ranked: [...ranked, ...unreachable],
    rejected,
    diagnostics: {
      mode,
      totalInput: (endpoints || []).length,
      eligibleCount: eligible.length,
      rejectedCount: rejected.length,
      reachableCount: ranked.length,
      hasReachable: ranked.length > 0,
      hasCertMismatch: results.some((r) => r.diagnosis === 'CERT_MISMATCH'),
      hasUdpBlocked: results.some((r) => r.diagnosis === 'TCP_REACHABLE_UDP_BLOCKED'),
    },
  };
}
