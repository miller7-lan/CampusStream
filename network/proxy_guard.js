import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { classifyIpv4Address, ipInCidr, isVirtualAdapterMetadata } from './nic_classifier.js';
import { connectPinnedTcp } from './unicast_pin.js';

const DEFAULT_CAMPUS_NO_PROXY = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.1',
  'localhost',
];

function parseRegQueryOutput(raw) {
  const result = {
    proxyEnable: false,
    proxyServer: '',
    proxyOverride: '',
    autoConfigUrl: '',
  };
  if (!raw || typeof raw !== 'string') return result;

  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/);
    if (!m) continue;
    const key = m[1];
    const val = (m[2] || '').trim();
    if (key === 'ProxyEnable') {
      const num = val.startsWith('0x') ? Number.parseInt(val, 16) : Number.parseInt(val, 10);
      result.proxyEnable = num === 1;
    } else if (key === 'ProxyServer') {
      result.proxyServer = val;
    } else if (key === 'ProxyOverride') {
      result.proxyOverride = val;
    } else if (key === 'AutoConfigURL') {
      result.autoConfigUrl = val;
    }
  }
  return result;
}

function checkProxyOverrideHasCampusCidrs(proxyOverride) {
  if (!proxyOverride) return false;
  const tokens = proxyOverride
    .split(/[;,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const has10 = tokens.some((t) => t === '10.*' || t === '10.0.0.0/8');
  const has192 = tokens.some((t) => t === '192.168.*' || t === '192.168.0.0/16');
  const has172 = tokens.some(
    (t) =>
      t === '172.16.*' ||
      t === '172.16.0.0/12' ||
      /^172\.(1[6-9]|2\d|3[01])\.(\*|\d{1,3}\.\*|\d{1,3}\.\d{1,3}(\/\d{1,2})?)$/.test(t)
  );
  const hasLocal = tokens.some((t) => t === 'localhost' || t === '127.*' || t === '127.0.0.1' || t === '<local>');
  return has10 && has192 && has172 && hasLocal;
}

export function inspectWinInetProxy({ regQueryFn } = {}) {
  if (typeof regQueryFn !== 'function' && process.platform !== 'win32') {
    return {
      supported: false,
      enabled: false,
      proxyServer: '',
      proxyOverride: '',
      autoConfigUrl: '',
      bypassesCampusCidrs: false,
      raw: '',
    };
  }

  let raw = '';
  try {
    raw =
      typeof regQueryFn === 'function'
        ? String(regQueryFn())
        : execFileSync(
            'reg',
            ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
            { encoding: 'utf8', timeout: 1500, windowsHide: true }
          );
  } catch (err) {
    return {
      supported: false,
      enabled: false,
      proxyServer: '',
      proxyOverride: '',
      autoConfigUrl: '',
      bypassesCampusCidrs: false,
      raw: '',
      error: err.message,
    };
  }

  const parsed = parseRegQueryOutput(raw);
  return {
    supported: true,
    enabled: parsed.proxyEnable,
    proxyServer: parsed.proxyServer,
    proxyOverride: parsed.proxyOverride,
    autoConfigUrl: parsed.autoConfigUrl,
    bypassesCampusCidrs: checkProxyOverrideHasCampusCidrs(parsed.proxyOverride),
    raw,
  };
}

export function inspectEnvProxy(env = process.env) {
  const httpProxy = env.HTTP_PROXY || env.http_proxy || '';
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy || '';
  const allProxy = env.ALL_PROXY || env.all_proxy || '';
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  const nodeUseEnvProxy = env.NODE_USE_ENV_PROXY || '';

  const activeVars = {};
  for (const k of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
    'NODE_USE_ENV_PROXY',
  ]) {
    if (env[k] !== undefined && env[k] !== '') {
      activeVars[k] = env[k];
    }
  }

  return {
    hasProxyVars: Boolean(httpProxy || httpsProxy || allProxy),
    httpProxy,
    httpsProxy,
    allProxy,
    noProxy,
    nodeUseEnvProxy,
    activeVars,
  };
}

export function inspectLocalProxyState({ env = process.env, regQueryFn } = {}) {
  const wininet = inspectWinInetProxy({ regQueryFn });
  const envProxy = inspectEnvProxy(env);
  const warnings = [];

  if (wininet.enabled && !wininet.bypassesCampusCidrs) {
    warnings.push({
      code: 'WININET_PROXY_ENABLED_MISSING_CAMPUS_OVERRIDE',
      message:
        'Windows WinINET proxy is enabled without full RFC 1918 campus bypass overrides (10.*, 172.16-31.*, 192.168.*, localhost).',
    });
  }
  if (envProxy.nodeUseEnvProxy === '1') {
    warnings.push({
      code: 'NODE_USE_ENV_PROXY_ACTIVE',
      message:
        'NODE_USE_ENV_PROXY=1 is set; Node global fetch/globalAgent ignores CIDR/wildcard NO_PROXY rules. Use directFetch or explicit Agents.',
    });
  }
  if (envProxy.hasProxyVars) {
    const noProxyTokens = envProxy.noProxy
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const hasCampusBypass = noProxyTokens.some((t) => t === '10.0.0.0/8' || t.startsWith('10.'));
    if (!hasCampusBypass) {
      warnings.push({
        code: 'ENV_PROXY_WITHOUT_CAMPUS_NO_PROXY',
        message: 'HTTP_PROXY/HTTPS_PROXY/ALL_PROXY is set without campus entries in NO_PROXY.',
      });
    }
  }

  return { wininet, envProxy, warnings };
}

export function buildSanitizedProxyEnv(baseEnv = process.env, campusTargets = [], options = {}) {
  const stripProxyVars =
    options.stripProxyVars !== undefined
      ? Boolean(options.stripProxyVars)
      : options.mode !== 'augment';

  const nextEnv = { ...baseEnv };
  const mergedNoProxy = new Set(DEFAULT_CAMPUS_NO_PROXY);

  for (const target of campusTargets || []) {
    if (typeof target === 'string' && target.trim()) {
      mergedNoProxy.add(target.trim());
    }
  }

  if (stripProxyVars) {
    for (const k of [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
    ]) {
      delete nextEnv[k];
    }
    nextEnv.NODE_USE_ENV_PROXY = '0';
  } else {
    const existing = [baseEnv.NO_PROXY, baseEnv.no_proxy]
      .filter(Boolean)
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
    for (const item of existing) {
      mergedNoProxy.add(item);
    }
  }

  const noProxyVal = Array.from(mergedNoProxy).join(',');
  nextEnv.NO_PROXY = noProxyVal;
  nextEnv.no_proxy = noProxyVal;
  return nextEnv;
}

export function createDirectHttpAgents({
  caPem,
  certSha256,
  ifIndex,
  localIpv4,
  connectPinnedTcpFn = connectPinnedTcp,
  keepAlive = false,
  timeoutMs = 3000,
  targetHostForSan,
  allowInsecure = false,
} = {}) {
  const normalizedSha = certSha256 ? certSha256.replace(/:/g, '').trim().toLowerCase() : null;
  const isFingerprintOnly = Boolean(normalizedSha && !caPem);
  const rejectUnauthorized = allowInsecure ? false : (isFingerprintOnly ? false : true);

  const verifyPeer = (hostToCheck, cert) => {
    if (normalizedSha) {
      if (!cert || !cert.raw) {
        return new Error('Peer certificate missing raw DER bytes');
      }
      const actualSha = crypto.createHash('sha256').update(cert.raw).digest('hex').toLowerCase();
      if (actualSha !== normalizedSha) {
        const err = new Error(`TLS certificate SHA-256 mismatch: expected ${normalizedSha}, got ${actualSha}`);
        err.code = 'CERT_MISMATCH';
        return err;
      }
    }
    return tls.checkServerIdentity(hostToCheck, cert);
  };

  const pendingResources = new Set();
  let destroyed = false;

  const swallowError = () => {};

  const attachFingerprintCheck = (tlsSocket, hostToCheck, handshakeTimeoutMs, callback) => {
    let settled = false;
    let handshakeTimer = null;

    const cleanup = (keepErrorSwallow) => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (keepErrorSwallow) {
        tlsSocket.on('error', swallowError);
      }
      tlsSocket.off('secureConnect', onSecureConnect);
      tlsSocket.off('error', onError);
      tlsSocket.off('timeout', onTimeout);
      tlsSocket.off('close', onClose);
    };

    const finishConn = (err, sock) => {
      if (settled) return;
      settled = true;
      cleanup(Boolean(err));
      if (err) callback(err);
      else callback(null, sock);
    };

    const onTimeout = () => {
      const err = new Error(`TLS handshake timed out after ${handshakeTimeoutMs}ms`);
      err.code = 'ERR_TIMEOUT';
      tlsSocket.on('error', swallowError);
      tlsSocket.destroy(err);
      finishConn(err);
    };

    const onSecureConnect = () => {
      if (handshakeTimeoutMs > 0 && typeof tlsSocket.setTimeout === 'function') {
        tlsSocket.setTimeout(0);
      }
      const peerCert = tlsSocket.getPeerCertificate(true);
      const err = verifyPeer(hostToCheck, peerCert);
      if (err) {
        tlsSocket.on('error', swallowError);
        tlsSocket.destroy(err);
        finishConn(err);
        return;
      }
      finishConn(null, tlsSocket);
    };

    const onError = (err) => {
      finishConn(err);
    };

    const onClose = () => {
      const err = new Error('TLS socket closed before handshake completed');
      err.code = 'ERR_TLS_HANDSHAKE_CLOSED';
      finishConn(err);
    };

    tlsSocket.once('secureConnect', onSecureConnect);
    tlsSocket.once('error', onError);
    tlsSocket.once('timeout', onTimeout);
    tlsSocket.once('close', onClose);

    if (handshakeTimeoutMs > 0) {
      if (typeof tlsSocket.setTimeout === 'function') {
        tlsSocket.setTimeout(handshakeTimeoutMs);
      }
      handshakeTimer = setTimeout(onTimeout, handshakeTimeoutMs);
      if (typeof handshakeTimer.unref === 'function') {
        handshakeTimer.unref();
      }
    }
  };

  const httpAgent = new http.Agent({ keepAlive });
  const httpsAgent = new https.Agent({
    keepAlive,
    ca: caPem || undefined,
    rejectUnauthorized,
    checkServerIdentity: (servername, cert) => {
      const effectiveHost = targetHostForSan || servername;
      return verifyPeer(effectiveHost, cert);
    },
  });

  const makeInFlightTracker = (callback) => {
    const item = { aborted: false, stream: null, tlsSocket: null, cancel: null };
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      pendingResources.delete(item);
      if (err) callback(err);
      else callback(null, sock);
    };
    item.cancel = (err) => {
      item.aborted = true;
      if (item.tlsSocket) {
        try {
          item.tlsSocket.on('error', swallowError);
          item.tlsSocket.destroy(err);
        } catch {
          // ignore
        }
      }
      if (item.stream) {
        try {
          item.stream.on('error', swallowError);
          item.stream.destroy(err);
        } catch {
          // ignore
        }
      }
      done(err);
    };
    if (destroyed) {
      const err = new Error('HTTP agent destroyed');
      err.code = 'ERR_AGENT_DESTROYED';
      done(err);
      return { item, done, alreadyDestroyed: true };
    }
    pendingResources.add(item);
    return { item, done, alreadyDestroyed: false };
  };

  if (ifIndex && localIpv4) {
    httpAgent.createConnection = (options, callback) => {
      const { item, done, alreadyDestroyed } = makeInFlightTracker(callback);
      if (alreadyDestroyed) return;
      const host = options.host || options.hostname;
      const port = Number(options.port);
      const effectiveTimeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : timeoutMs;
      connectPinnedTcpFn({ ifIndex, localIpv4, host, port, timeoutMs: effectiveTimeoutMs })
        .then((stream) => {
          if (destroyed || item.aborted) {
            stream.on('error', swallowError);
            stream.destroy();
            return;
          }
          item.stream = stream;
          done(null, stream);
        })
        .catch((err) => done(err));
    };

    httpsAgent.createConnection = (options, callback) => {
      const { item, done, alreadyDestroyed } = makeInFlightTracker(callback);
      if (alreadyDestroyed) return;
      const host = options.host || options.hostname;
      const port = Number(options.port);
      const effectiveTimeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : timeoutMs;
      connectPinnedTcpFn({ ifIndex, localIpv4, host, port, timeoutMs: effectiveTimeoutMs })
        .then((stream) => {
          if (destroyed || item.aborted) {
            stream.on('error', swallowError);
            stream.destroy();
            return;
          }
          item.stream = stream;
          const hostToCheck = targetHostForSan || host || options.servername;
          const tlsSocket = tls.connect({
            socket: stream,
            servername: net.isIP(host) ? 'localhost' : (options.servername || host),
            ca: caPem || undefined,
            rejectUnauthorized,
            checkServerIdentity: (servername, cert) => verifyPeer(targetHostForSan || host || servername, cert),
          });
          item.tlsSocket = tlsSocket;
          if (isFingerprintOnly) {
            attachFingerprintCheck(tlsSocket, hostToCheck, effectiveTimeoutMs, done);
          } else {
            done(null, tlsSocket);
          }
        })
        .catch((err) => done(err));
    };
  } else if (isFingerprintOnly) {
    // When pinning by certSha256 without caPem, Node skips checkServerIdentity if rejectUnauthorized=false;
    // explicitly verify exact leaf SHA-256 + SAN on 'secureConnect' before handing the socket to https.Agent.
    httpsAgent.createConnection = (options, callback) => {
      const { item, done, alreadyDestroyed } = makeInFlightTracker(callback);
      if (alreadyDestroyed) return;
      const host = options.host || options.hostname;
      const port = Number(options.port || 443);
      const hostToCheck = targetHostForSan || host || options.servername;
      const effectiveTimeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : timeoutMs;
      const tlsSocket = tls.connect({
        host,
        port,
        servername: net.isIP(host) ? 'localhost' : (options.servername || host),
        rejectUnauthorized: false,
        timeout: effectiveTimeoutMs,
      });
      item.tlsSocket = tlsSocket;
      attachFingerprintCheck(tlsSocket, hostToCheck, effectiveTimeoutMs, done);
    };
  }

  return {
    httpAgent,
    httpsAgent,
    destroy(err) {
      if (destroyed) return;
      destroyed = true;
      const abortErr = err || Object.assign(new Error('HTTP agent destroyed'), { code: 'ERR_AGENT_DESTROYED' });
      for (const item of Array.from(pendingResources)) {
        item.cancel(abortErr);
      }
      pendingResources.clear();
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

function extractIpv4FromIpv6(rawHost) {
  const clean = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const zoneIdx = clean.indexOf('%');
  const addr = zoneIdx >= 0 ? clean.slice(0, zoneIdx) : clean;
  if (!net.isIPv6(addr)) return null;

  const dotted = addr.match(/^(?:(?:0*:)+ffff:|::ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (dotted && net.isIPv4(dotted[1])) return dotted[1];

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => Number.parseInt(p, 16));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;

  const isMapped =
    nums[0] === 0 &&
    nums[1] === 0 &&
    nums[2] === 0 &&
    nums[3] === 0 &&
    nums[4] === 0 &&
    nums[5] === 0xffff;
  if (!isMapped) return null;
  return `${(nums[6] >>> 8) & 0xff}.${nums[6] & 0xff}.${(nums[7] >>> 8) & 0xff}.${nums[7] & 0xff}`;
}

function parseIpv6Hextets(hostname) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  const zoneIdx = clean.indexOf('%');
  const addr = zoneIdx >= 0 ? clean.slice(0, zoneIdx) : clean;
  if (!net.isIPv6(addr)) return null;
  if (addr.includes('.')) return null;

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (parts.length !== 8) return null;
  const nums = parts.map((p) => Number.parseInt(p, 16));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

function validateDirectTargetHost(hostname, options = {}) {
  const lower = hostname.toLowerCase();
  const v6Nums = parseIpv6Hextets(hostname);
  const isV6Unspecified = Boolean(v6Nums && v6Nums.every((n) => n === 0));
  if (isV6Unspecified) {
    const err = new Error(`Disallowed route target ${hostname} (RESERVED_CIDR)`);
    err.code = 'ERR_DISALLOWED_ROUTE';
    err.reason = 'RESERVED_CIDR';
    throw err;
  }

  const isV6Loopback = Boolean(
    v6Nums &&
      v6Nums[0] === 0 &&
      v6Nums[1] === 0 &&
      v6Nums[2] === 0 &&
      v6Nums[3] === 0 &&
      v6Nums[4] === 0 &&
      v6Nums[5] === 0 &&
      v6Nums[6] === 0 &&
      v6Nums[7] === 1
  );
  if (lower === 'localhost' || lower === '::1' || lower === '[::1]' || isV6Loopback) {
    if (options.allowLoopback === false) {
      const err = new Error(`Loopback target disallowed: ${hostname}`);
      err.code = 'ERR_DISALLOWED_ROUTE';
      throw err;
    }
    return;
  }

  const mappedIpv4 = extractIpv4FromIpv6(hostname);
  const ipToClassify = mappedIpv4 || (net.isIPv4(hostname) ? hostname : null);

  if (!ipToClassify) {
    if (!options.allowWan) {
      const err = new Error(`Non-campus hostname blocked by ProxyAndRouteGuard: ${hostname}`);
      err.code = 'ERR_DISALLOWED_ROUTE';
      throw err;
    }
    return;
  }

  const cls = classifyIpv4Address(ipToClassify, {
    allowLoopback: options.allowLoopback !== false,
    allowCgnat: Boolean(options.allowCgnat),
    allowWan: Boolean(options.allowWan),
  });
  if (!cls.allowed) {
    const err = new Error(`Disallowed route target ${hostname} (${cls.reason})`);
    err.code = 'ERR_DISALLOWED_ROUTE';
    err.reason = cls.reason;
    throw err;
  }
}

export async function directFetch(urlInput, options = {}) {
  const url = urlInput instanceof URL ? urlInput : new URL(String(urlInput));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    const err = new Error(`Unsupported protocol for directFetch: ${url.protocol}`);
    err.code = 'ERR_DISALLOWED_ROUTE';
    throw err;
  }

  validateDirectTargetHost(url.hostname, options);

  if (options.signal?.aborted) {
    const err = new Error('directFetch aborted');
    err.name = 'AbortError';
    throw err;
  }

  const timeoutMs = options.timeoutMs ?? 3000;
  const agents = createDirectHttpAgents({
    caPem: options.caPem,
    certSha256: options.certSha256,
    ifIndex: options.ifIndex,
    localIpv4: options.localIpv4,
    connectPinnedTcpFn: options.connectPinnedTcpFn,
    keepAlive: false,
    timeoutMs,
    targetHostForSan: url.hostname,
    allowInsecure: Boolean(options.allowInsecure),
  });

  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;

  const reqOpts = {
    protocol: url.protocol,
    hostname: url.hostname,
    port,
    path: `${url.pathname}${url.search}`,
    method: options.method || 'GET',
    headers: options.headers || {},
    agent: isHttps ? agents.httpsAgent : agents.httpAgent,
    timeout: timeoutMs,
  };
  if (isHttps && net.isIP(url.hostname)) {
    // Avoid Node 24 DEP0123 warning when SNI hostname is an IP literal;
    // checkServerIdentity inside agents still verifies targetHostForSan IP SAN.
    reqOpts.servername = 'localhost';
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      agents.destroy(err);
      if (err) reject(err);
      else resolve(val);
    };

    const req = client.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        finish(null, {
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          status: res.statusCode ?? 0,
          headers: res.headers,
          buffer: () => buf,
          text: async () => buf.toString('utf8'),
          json: async () => JSON.parse(buf.toString('utf8')),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        });
      });
      res.on('error', (err) => finish(err));
    });

    const onAbort = () => {
      const err = new Error('directFetch aborted');
      err.name = 'AbortError';
      req.destroy(err);
      finish(err);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        return onAbort();
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      const err = new Error(`directFetch timed out after ${timeoutMs}ms`);
      err.code = 'ERR_TIMEOUT';
      req.destroy(err);
      finish(err);
    });
    req.on('error', (err) => finish(err));

    try {
      if (options.body !== undefined && options.body !== null) {
        req.write(options.body);
      }
      req.end();
    } catch (err) {
      req.destroy(err);
      finish(err);
    }
  });
}

export function filterTransportCandidates(
  candidates,
  { allowWanRelay = false, allowLoopback = false, allowCgnat = false } = {}
) {
  const accepted = [];
  const rejected = [];

  for (const candidate of candidates || []) {
    const ip = typeof candidate === 'string' ? candidate : (candidate?.ip ?? candidate?.ipv4 ?? '');
    if (typeof candidate === 'object' && candidate !== null) {
      if ((candidate.type === 'relay' || candidate.isRelay === true) && !allowWanRelay) {
        rejected.push({ candidate, reason: 'WAN_RELAY_BLOCKED' });
        continue;
      }
    }

    const cls = classifyIpv4Address(ip, {
      allowLoopback,
      allowCgnat,
      allowWan: allowWanRelay,
    });
    if (!cls.allowed) {
      const reason = cls.reason === 'NON_PRIVATE_CIDR' ? 'NON_CAMPUS_IP' : cls.reason;
      rejected.push({ candidate, reason });
      continue;
    }

    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      !(allowLoopback && cls.category === 'loopback') &&
      isVirtualAdapterMetadata(candidate)
    ) {
      rejected.push({ candidate, reason: 'VIRTUAL_ADAPTER' });
      continue;
    }

    accepted.push(candidate);
  }

  return { accepted, rejected };
}

export function checkRouteSafety(
  targetIp,
  { validNics = [], bestRouteFn, allowLoopback = false, allowCgnat = false, allowWan = false } = {}
) {
  const cls = classifyIpv4Address(targetIp, { allowLoopback, allowCgnat, allowWan });
  if (!cls.allowed) {
    return {
      targetIp,
      safe: false,
      blocked: true,
      mode: 'DISALLOWED_IP',
      reason: 'DISALLOWED_TARGET_IP',
      ipReason: cls.reason,
      requiresUnicastPin: false,
    };
  }

  const onLinkNic =
    validNics.find((n) => n.subnet && ipInCidr(targetIp, n.subnet)) ||
    validNics.find((n) => n.ipv4 && ipInCidr(targetIp, `${n.ipv4}/${n.prefixLen ?? 24}`)) ||
    null;

  if (typeof bestRouteFn === 'function') {
    const unpinned = bestRouteFn(targetIp, 0);
    const hijackedByTun =
      ipInCidr(unpinned?.nextHop || '', '198.18.0.0/15') ||
      ipInCidr(unpinned?.srcIp || '', '198.18.0.0/15') ||
      (validNics.length > 0 && !validNics.some((n) => n.ifIndex === unpinned?.ifIndex) && !cls.category.includes('loopback'));

    const preferredNic = onLinkNic || validNics[0] || null;
    const pinned = preferredNic ? bestRouteFn(targetIp, preferredNic.ifIndex) : null;
    const pinnedResolvesPhysical = Boolean(
      pinned &&
        pinned.status === 0 &&
        preferredNic &&
        pinned.ifIndex === preferredNic.ifIndex &&
        !ipInCidr(pinned.nextHop || '', '198.18.0.0/15')
    );

    if (!hijackedByTun) {
      return {
        targetIp,
        safe: true,
        blocked: false,
        mode: onLinkNic ? 'ON_LINK_PHYSICAL' : 'DEFAULT_PHYSICAL',
        requiresUnicastPin: false,
        nic: onLinkNic || validNics.find((n) => n.ifIndex === unpinned?.ifIndex) || null,
        unpinned,
        pinned,
      };
    }

    return {
      targetIp,
      safe: false,
      blocked: false,
      mode: 'CROSS_SUBNET_TUN_HIJACK',
      reason: 'UNPINNED_ROUTE_HIJACKED_BY_TUN',
      requiresUnicastPin: true,
      hijackedByTun: true,
      recommendedNic: preferredNic,
      pinnedResolvesPhysical,
      unpinned,
      pinned,
    };
  }

  if (onLinkNic) {
    return {
      targetIp,
      safe: true,
      blocked: false,
      mode: 'ON_LINK_PHYSICAL',
      requiresUnicastPin: false,
      nic: onLinkNic,
    };
  }

  return {
    targetIp,
    safe: false,
    blocked: false,
    mode: 'CROSS_SUBNET_DEFAULT_ROUTE_RISK',
    reason: 'OUTSIDE_ON_LINK_SUBNETS_PIN_REQUIRED',
    requiresUnicastPin: true,
    recommendedNic: validNics[0] ?? null,
  };
}

export function createProxyAndRouteGuard(defaultOptions = {}) {
  return {
    inspectLocalProxyState: (opts = {}) =>
      inspectLocalProxyState({ ...defaultOptions, ...opts }),
    buildSanitizedProxyEnv: (baseEnv, campusTargets, opts = {}) =>
      buildSanitizedProxyEnv(baseEnv, campusTargets, { ...defaultOptions, ...opts }),
    createDirectHttpAgents: (opts = {}) =>
      createDirectHttpAgents({ ...defaultOptions, ...opts }),
    directFetch: (url, opts = {}) =>
      directFetch(url, { ...defaultOptions, ...opts }),
    filterTransportCandidates: (candidates, opts = {}) =>
      filterTransportCandidates(candidates, { ...defaultOptions, ...opts }),
    checkRouteSafety: (targetIp, opts = {}) =>
      checkRouteSafety(targetIp, { ...defaultOptions, ...opts }),
  };
}
