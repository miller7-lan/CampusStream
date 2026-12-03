import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  createRendezvousServer,
  registerHost,
  resolveHost,
  unregisterHost,
} from '../../network/rendezvous.js';
import { directFetch } from '../../network/proxy_guard.js';

const SAMPLE_SHA = crypto.createHash('sha256').update('rv-cert').digest('hex');

describe('rendezvous', () => {
  let nowMs = 1_700_000_000_000;
  let srv;
  let baseUrl;

  before(async () => {
    srv = createRendezvousServer({
      host: '127.0.0.1',
      port: 0,
      defaultTtlSec: 60,
      sweepIntervalMs: 0,
      allowLoopback: false,
      nowFn: () => nowMs,
    });
    const info = await srv.start();
    baseUrl = info.url;
  });

  after(async () => {
    await srv.close();
  });

  it('registers host, strips pin, sanitizes Meta/APIPA endpoints, and resolves by hostId or roomCode', async () => {
    const reg = await registerHost(baseUrl, {
      hostId: 'campus-host-01',
      hostName: 'LAPTOP-CAMPUS',
      pin: '998877',
      certSha256: SAMPLE_SHA,
      endpoints: [
        { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444, ifIndex: 63, linkSpeedMbps: 100000, kind: 'ethernet' },
        { ip: '169.254.72.2', httpsPort: 48443, udpPort: 48444, ifIndex: 26, linkSpeedMbps: 1000, kind: 'ethernet' },
        { ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444, ifIndex: 8, linkSpeedMbps: 100, kind: 'ethernet' },
        { ip: '10.21.161.63', httpsPort: 48443, udpPort: 48444, ifIndex: 9, linkSpeedMbps: 258, kind: 'wifi' },
      ],
    });

    assert.equal(reg.ok, true);
    assert.equal(reg.hostId, 'campus-host-01');
    assert.match(reg.roomCode, /^[A-Z0-9]{6}$/);
    assert.equal(reg.endpoints.length, 2);
    assert.equal(reg.mediaRelay, false);
    assert.equal('pin' in reg, false);

    const byHost = await resolveHost(baseUrl, 'campus-host-01');
    assert.equal(byHost.hostName, 'LAPTOP-CAMPUS');
    assert.equal(byHost.endpoints.length, 2);
    assert.equal('pin' in byHost, false);
    assert.equal(byHost.mediaRelay, false);

    const byCode = await resolveHost(baseUrl, reg.roomCode.toLowerCase());
    assert.equal(byCode.hostId, 'campus-host-01');

    const healthRes = await directFetch(`${baseUrl}/api/v1/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.mediaRelay, false);
    assert.equal(health.activeHosts, 1);
  });

  it('rejects registration when only Meta/APIPA/loopback endpoints are provided', async () => {
    await assert.rejects(
      () =>
        registerHost(baseUrl, {
          hostId: 'bad-host',
          hostName: 'BAD',
          certSha256: SAMPLE_SHA,
          endpoints: [
            { ip: '198.18.0.1', httpsPort: 48443, udpPort: 48444 },
            { ip: '169.254.1.2', httpsPort: 48443, udpPort: 48444 },
            { ip: '127.0.0.1', httpsPort: 48443, udpPort: 48444 },
          ],
        }),
      (err) => err.code === 'ERR_NO_VALID_CAMPUS_ENDPOINTS' && err.status === 400
    );
  });

  it('expires records cleanly via deterministic TTL clock and supports unregisterHost', async () => {
    await registerHost(baseUrl, {
      hostId: 'ttl-host',
      hostName: 'TTL-HOST',
      certSha256: SAMPLE_SHA,
      ttlSec: 30,
      endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
    });

    assert.ok(await resolveHost(baseUrl, 'ttl-host'));
    nowMs += 31_000;
    assert.equal(await resolveHost(baseUrl, 'ttl-host'), null);

    await registerHost(baseUrl, {
      hostId: 'del-host',
      hostName: 'DEL-HOST',
      certSha256: SAMPLE_SHA,
      endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
    });
    const del = await unregisterHost(baseUrl, 'del-host');
    assert.equal(del.deleted, true);
    assert.equal(await resolveHost(baseUrl, 'del-host'), null);
  });

  it('bypasses HTTP_PROXY env var when communicating with campus rendezvous', async () => {
    const prevHttpProxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://198.18.0.2:7890';
    try {
      const reg = await registerHost(baseUrl, {
        hostId: 'proxy-bypass-host',
        hostName: 'BYPASS',
        certSha256: SAMPLE_SHA,
        endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
      });
      assert.equal(reg.ok, true);
      const got = await resolveHost(baseUrl, 'proxy-bypass-host');
      assert.equal(got.hostId, 'proxy-bypass-host');
    } finally {
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
    }
  });

  it('returns 413 on >16 KiB body without ECONNRESET, 400 on null/array/%ZZ, and 409 on active roomCode conflict', async () => {
    const bigBody = JSON.stringify({ pad: 'x'.repeat(20 * 1024) });
    const resCl = await fetch(`${baseUrl}/api/v1/hosts/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigBody,
    });
    assert.equal(resCl.status, 413);

    const statusChunked = await new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}/api/v1/hosts/register`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.write(bigBody.slice(0, 10000));
      req.end(bigBody.slice(10000));
    });
    assert.equal(statusChunked, 413);

    const resNull = await fetch(`${baseUrl}/api/v1/hosts/register`, { method: 'POST', body: 'null' });
    assert.equal(resNull.status, 400);

    const resArr = await fetch(`${baseUrl}/api/v1/hosts/register`, { method: 'POST', body: '[]' });
    assert.equal(resArr.status, 400);

    const resBadUri = await fetch(`${baseUrl}/api/v1/hosts/%ZZ`);
    assert.equal(resBadUri.status, 400);

    const regA = await registerHost(baseUrl, {
      hostId: 'room-owner-a',
      hostName: 'HostA',
      roomCode: 'ROOM42',
      certSha256: SAMPLE_SHA,
      endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
    });
    assert.equal(regA.roomCode, 'ROOM42');

    // Same hostId re-registering its own roomCode succeeds
    const reRegA = await registerHost(baseUrl, {
      hostId: 'room-owner-a',
      hostName: 'HostA',
      roomCode: 'ROOM42',
      certSha256: SAMPLE_SHA,
      endpoints: [{ ip: '10.21.35.181', httpsPort: 48443, udpPort: 48444 }],
    });
    assert.equal(reRegA.roomCode, 'ROOM42');

    // Different hostId trying to steal active roomCode gets 409
    await assert.rejects(
      () =>
        registerHost(baseUrl, {
          hostId: 'room-hijack-b',
          hostName: 'HostB',
          roomCode: 'ROOM42',
          certSha256: SAMPLE_SHA,
          endpoints: [{ ip: '10.21.161.63', httpsPort: 48443, udpPort: 48444 }],
        }),
      (err) => err.status === 409 && err.code === 'ERR_ROOM_CODE_IN_USE'
    );
  });

  it('returns 400 promptly on syntactically invalid JSON without hanging', async () => {
    const startMs = Date.now();
    const res = await fetch(`${baseUrl}/api/v1/hosts/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json',
      signal: AbortSignal.timeout(1000),
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(res.status, 400);
    assert.ok(elapsedMs < 500, `Expected < 500ms response time, got ${elapsedMs}ms`);
    const payload = await res.json();
    assert.equal(typeof payload.error, 'string');
    assert.match(payload.error, /Invalid JSON body/i);
  });

  it('returns 400 ERR_INVALID_ENDPOINTS (never 500) when endpoints is non-array', async () => {
    for (const endpoints of [{}, 123, null, '10.21.35.181']) {
      const res = await fetch(`${baseUrl}/api/v1/hosts/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostId: 'bad-ep-host',
          hostName: 'BAD-EP',
          certSha256: SAMPLE_SHA,
          endpoints,
        }),
        signal: AbortSignal.timeout(1000),
      });
      assert.equal(res.status, 400);
      const payload = await res.json();
      assert.equal(payload.error, 'ERR_INVALID_ENDPOINTS');
    }
  });
});
