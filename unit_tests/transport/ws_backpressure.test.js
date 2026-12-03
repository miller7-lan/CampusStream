import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { AuthManager } from '../../transport/auth.js';
import { WssClientSession, WssMediaHub } from '../../transport/ws_media.js';
import { encodeCrVideoPacket, decodeCrPacket } from '../../transport/protocol.js';

describe('transport/ws_media & auth (TCP_NODELAY, queue-depth=1 stale-frame drop, PIN auth)', () => {
  it('enforces queue-depth=1 stale-delta drop while preserving pending keyframes', () => {
    const sentBuffers = [];
    let pendingSendCb = null;
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on() {},
      once() {},
      send(buf, opts, cb) {
        sentBuffers.push(buf);
        if (typeof cb === 'function') {
          pendingSendCb = cb;
        }
      },
      close() {},
    };

    let idrRequests = 0;
    const session = new WssClientSession({
      ws: fakeWs,
      req: {},
      remoteIp: '127.0.0.1',
      authTimeoutMs: 0,
      highWatermarkBytes: 1024,
      idrCooldownMs: 50,
      onNeedsIdr: () => {
        idrRequests += 1;
      },
    });
    session.markAuthenticated({ token: 'tok', clientId: 'c1' }, 'wss');

    const mkFrame = (seq, isKeyframe) =>
      encodeCrVideoPacket({
        seq,
        width: 1280,
        height: 720,
        fps: 30,
        presetId: 'smooth',
        isKeyframe,
        tCapUs: BigInt(seq * 1000),
        tEncUs: BigInt(seq * 1000 + 500),
        payload: Buffer.alloc(32, seq),
      });

    // Frame 1 sends immediately -> _sendBusy = true
    assert.equal(session.enqueueVideo(mkFrame(1, true), { isKeyframe: true }), true);
    assert.equal(sentBuffers.length, 1);

    // Frame 2 (delta), Frame 3 (delta) -> Frame 2 dropped, Frame 3 pending
    assert.equal(session.enqueueVideo(mkFrame(2, false), { isKeyframe: false }), false);
    assert.equal(session.enqueueVideo(mkFrame(3, false), { isKeyframe: false }), false);
    assert.equal(session.stats.droppedStaleFrames, 1);

    // Frame 4 (keyframe) -> replaces delta Frame 3
    assert.equal(session.enqueueVideo(mkFrame(4, true), { isKeyframe: true }), false);
    assert.equal(session.stats.droppedStaleFrames, 2);

    // Frame 5 (delta) arrives while Frame 4 keyframe is pending -> Frame 5 dropped, keyframe preserved!
    assert.equal(session.enqueueVideo(mkFrame(5, false), { isKeyframe: false }), false);
    assert.equal(session.stats.droppedDeltaForKeyframe, 1);

    // Drain Frame 1 -> Frame 4 keyframe must be sent next!
    const cb = pendingSendCb;
    pendingSendCb = null;
    cb();
    assert.equal(sentBuffers.length, 2);
    const secondSent = decodeCrPacket(sentBuffers[1]);
    assert.equal(secondSent.seq, 4);
    assert.equal(secondSent.isKeyframe, true);
    assert.ok(idrRequests >= 1);

    session.dispose();
  });

  it('drops orphan delta frames after backpressure loss until a fresh keyframe arrives', () => {
    const sentBuffers = [];
    let pendingSendCb = null;
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on() {},
      once() {},
      send(buf, opts, cb) {
        sentBuffers.push(buf);
        if (typeof cb === 'function') pendingSendCb = cb;
      },
      close() {},
    };

    const session = new WssClientSession({
      ws: fakeWs,
      req: {},
      remoteIp: '127.0.0.1',
      authTimeoutMs: 0,
      highWatermarkBytes: 1024,
    });
    session.markAuthenticated({ token: 'tok', clientId: 'c1-orphan' }, 'wss');

    const mkFrame = (seq, isKeyframe) =>
      encodeCrVideoPacket({
        seq,
        width: 1280,
        height: 720,
        fps: 60,
        presetId: 'balanced',
        isKeyframe,
        tCapUs: BigInt(seq * 1000),
        tEncUs: BigInt(seq * 1000 + 200),
        payload: Buffer.alloc(32, seq),
      });

    assert.equal(session.enqueueVideo(mkFrame(1, true), { isKeyframe: true }), true);
    assert.equal(session.enqueueVideo(mkFrame(2, false), { isKeyframe: false }), false);
    assert.equal(session.enqueueVideo(mkFrame(3, false), { isKeyframe: false }), false);

    // Drain Frame 1 -> orphan Frame 3 must NOT be emitted
    const cb1 = pendingSendCb;
    pendingSendCb = null;
    cb1();
    assert.equal(sentBuffers.length, 1);

    // Next delta Frame 4 (even without backpressure) must ALSO be held back until IDR
    assert.equal(session.enqueueVideo(mkFrame(4, false), { isKeyframe: false }), false);
    assert.equal(sentBuffers.length, 1);

    // Fresh IDR Frame 5 heals the GOP and resumes normal delta streaming
    assert.equal(session.enqueueVideo(mkFrame(5, true), { isKeyframe: true }), true);
    assert.equal(decodeCrPacket(sentBuffers[1]).seq, 5);
    const cb2 = pendingSendCb;
    pendingSendCb = null;
    cb2();
    assert.equal(session.enqueueVideo(mkFrame(6, false), { isKeyframe: false }), true);
    assert.equal(decodeCrPacket(sentBuffers[2]).seq, 6);

    session.dispose();
  });

  it('delivers all 60fps video frames interleaved with 100fps audio with 0 drops and 0 IDR storms (maxVideoQueue=6)', () => {
    const sentVideoSeqs = [];
    const callbacks = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on() {},
      once() {},
      send(buf, opts, cb) {
        if (buf.length >= 40 && buf[0] === 0x43 && buf[1] === 0x52 && buf[2] === 0x01) {
          sentVideoSeqs.push(decodeCrPacket(buf).seq);
        }
        if (typeof cb === 'function') callbacks.push(cb);
      },
      close() {},
    };

    let idrRequests = 0;
    const session = new WssClientSession({
      ws: fakeWs,
      req: {},
      remoteIp: '127.0.0.1',
      authTimeoutMs: 0,
      highWatermarkBytes: 2 * 1024 * 1024,
      maxVideoQueue: 6,
      idrCooldownMs: 50,
      onNeedsIdr: () => {
        idrRequests += 1;
      },
    });
    session.markAuthenticated({ token: 'tok', clientId: 'c-60fps' }, 'wss');

    const mkVideo = (seq, isKeyframe) =>
      encodeCrVideoPacket({
        seq,
        width: 1920,
        height: 1080,
        fps: 60,
        presetId: 'balanced',
        isKeyframe,
        tCapUs: BigInt(seq * 16667),
        tEncUs: BigInt(seq * 16667 + 1000),
        payload: Buffer.alloc(64, seq & 0xff),
      });
    const mkAudio = (seq) => Buffer.concat([Buffer.from([0x43, 0x52, 0x02, 0x00]), Buffer.alloc(60, seq & 0xff)]);

    // Simulate an in-flight audio send so initial video queues behind audio, then interleaved 60fps video + 100fps audio
    for (let i = 1; i <= 60; i += 1) {
      session.enqueueAudio(mkAudio(i));
      session.enqueueAudio(mkAudio(i + 100));
      session.enqueueVideo(mkVideo(i, i === 1), { isKeyframe: i === 1 });
      // Drain completed socket sends before the micro-queue exceeds 6
      while (callbacks.length > 0) {
        callbacks.shift()();
      }
    }

    assert.equal(idrRequests, 0);
    assert.equal(session.stats.droppedStaleFrames, 0);
    assert.equal(session.stats.droppedDeltaForKeyframe, 0);
    assert.equal(sentVideoSeqs.length, 60);
    assert.deepEqual(
      sentVideoSeqs,
      Array.from({ length: 60 }, (_, idx) => idx + 1)
    );
    session.dispose();
  });

  it('arms _drainTimer when bufferedAmount exceeds highWatermarkBytes while !_sendBusy', async () => {
    const sentBuffers = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 4096,
      on() {},
      once() {},
      send(buf, opts, cb) {
        sentBuffers.push(buf);
        if (typeof cb === 'function') cb();
      },
      close() {},
    };

    const session = new WssClientSession({
      ws: fakeWs,
      req: {},
      remoteIp: '127.0.0.1',
      authTimeoutMs: 0,
      highWatermarkBytes: 1024,
    });
    session.markAuthenticated({ token: 'tok', clientId: 'c2' }, 'wss');

    const pkt = encodeCrVideoPacket({
      seq: 10,
      width: 1280,
      height: 720,
      fps: 30,
      presetId: 'smooth',
      isKeyframe: true,
      tCapUs: 1000n,
      tEncUs: 1500n,
      payload: Buffer.alloc(32, 7),
    });

    assert.equal(session.enqueueVideo(pkt, { isKeyframe: true }), false);
    assert.ok(session._drainTimer, 'Expected _drainTimer to be armed when bufferedAmount > highWatermarkBytes');
    assert.equal(sentBuffers.length, 0);

    // Drop bufferedAmount below watermark and wait for drain timer to flush
    fakeWs.bufferedAmount = 0;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sentBuffers.length, 1);
    assert.equal(decodeCrPacket(sentBuffers[0]).seq, 10);

    session.dispose();
  });

  it('rate-limits bad PIN attempts and enforces WS authentication before control RPCs', async () => {
    const auth = new AuthManager({
      pin: '654321',
      maxFailures: 3,
      lockDurationMs: 5000,
    });

    const r1 = auth.authenticatePin('000000', '10.21.35.99');
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'ERR_INVALID_PIN');
    assert.equal(r1.remainingAttempts, 2);

    auth.authenticatePin('111111', '10.21.35.99');
    const r3 = auth.authenticatePin('222222', '10.21.35.99');
    assert.equal(r3.ok, false);
    assert.equal(r3.statusCode, 429);
    assert.equal(r3.error, 'ERR_AUTH_LOCKED');

    // Different IP succeeds
    const okRes = auth.authenticatePin('654321', '10.21.35.100');
    assert.equal(okRes.ok, true);
    assert.ok(auth.validateToken(okRes.sessionToken));

    // Real WS server auth check
    const srv = http.createServer();
    const hub = new WssMediaHub({ authTimeoutMs: 2000 });
    hub.attachHttpServer(srv);
    hub.on('clientConnected', (client) => {
      client.on('controlMessage', (msg) => {
        if (msg.type === 'auth') {
          const res = auth.authenticatePin(msg.pin, client.remoteIp);
          if (!res.ok) {
            client.sendJson({ type: 'auth_error', code: res.error });
            return;
          }
          client.markAuthenticated(res.session, 'wss');
          client.sendJson({ type: 'auth_ok', sessionToken: res.sessionToken });
        } else if (!client.authenticated) {
          client.sendJson({ type: 'error', code: 'ERR_UNAUTHENTICATED' });
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: false });

    try {
      await new Promise((r) => ws.once('open', r));
      const messages = [];
      ws.on('message', (d) => messages.push(JSON.parse(d.toString('utf8'))));
      const waitForMessages = async (count, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (messages.length < count && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      ws.send(JSON.stringify({ type: 'set_preset', presetId: 'max' }));
      await waitForMessages(1);
      assert.equal(messages[0]?.code, 'ERR_UNAUTHENTICATED');

      ws.send(JSON.stringify({ type: 'auth', pin: '654321' }));
      await waitForMessages(2);
      assert.equal(messages[1]?.type, 'auth_ok');
    } finally {
      ws.close();
      await hub.close();
      await new Promise((r) => srv.close(r));
    }
  });

  it('enforces AuthManager pinTtlMs expiry while preserving existing sessionTokens', () => {
    let now = 10_000;
    const auth = new AuthManager({
      pin: '135790',
      pinTtlMs: 500,
      nowFn: () => now,
    });

    assert.throws(() => new AuthManager({ pin: '135790', pinTtlMs: -1 }), /Invalid pinTtlMs/);
    assert.throws(() => new AuthManager({ pin: '135790', pinTtlMs: Number.NaN }), /Invalid pinTtlMs/);

    const beforeExpiry = auth.authenticatePin('135790', '10.21.35.5');
    assert.equal(beforeExpiry.ok, true);
    assert.ok(auth.validateToken(beforeExpiry.sessionToken));

    now += 500;
    const afterExpiry = auth.authenticatePin('135790', '10.21.35.6');
    assert.equal(afterExpiry.ok, false);
    assert.equal(afterExpiry.statusCode, 401);
    assert.equal(afterExpiry.error, 'ERR_PIN_EXPIRED');

    // Existing sessionToken issued prior to PIN expiry remains valid
    assert.ok(auth.validateToken(beforeExpiry.sessionToken));

    // Default null/0 disables PIN expiry
    const noExpiryAuth = new AuthManager({ pin: '135790', pinTtlMs: 0, nowFn: () => now });
    now += 999_999_999;
    assert.equal(noExpiryAuth.verifyPin('135790', '10.21.35.6').ok, true);
  });

  it('rejects oversized inbound WSS binary frames and maxPayload frames without unhandled error crash', async () => {
    const srv = http.createServer();
    const hub = new WssMediaHub({
      authTimeoutMs: 2000,
      maxPayloadBytes: 256 * 1024,
      maxInboundBinaryBytes: 64 * 1024,
    });
    hub.attachHttpServer(srv);
    hub.on('clientConnected', (client) => {
      client.on('error', () => {});
      client.on('controlMessage', (msg) => {
        if (msg.type === 'ping') {
          client.sendJson({ type: 'pong' });
        }
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    let ws1 = null;
    let ws2 = null;
    let ws3 = null;

    try {
      ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: false });
      ws1.on('error', () => {});
      await new Promise((r) => ws1.once('open', r));
      const ws1Events = [];
      const ws1Closed = new Promise((r) => ws1.once('close', (code) => r(code)));
      ws1.on('message', (d) => ws1Events.push(JSON.parse(d.toString('utf8'))));
      ws1.send(Buffer.alloc(70 * 1024, 0xaa));
      const code1 = await ws1Closed;
      assert.equal(code1, 1009);
      assert.equal(ws1Events[0]?.code, 'ERR_PAYLOAD_TOO_LARGE');

      // Exceed maxPayloadBytes (triggers ws 'error' RangeError internally) -> must not crash hub
      ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: false });
      ws2.on('error', () => {});
      await new Promise((r) => ws2.once('open', r));
      const ws2Closed = new Promise((r) => ws2.once('close', (code) => r(code)));
      ws2.send(Buffer.alloc(300 * 1024, 0xbb));
      const code2 = await ws2Closed;
      assert.equal(code2, 1009);

      // Healthy third client still works
      ws3 = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: false });
      ws3.on('error', () => {});
      await new Promise((r) => ws3.once('open', r));
      const pongPromise = new Promise((r) => ws3.once('message', (d) => r(JSON.parse(d.toString('utf8')))));
      ws3.send(JSON.stringify({ type: 'ping' }));
      const pong = await pongPromise;
      assert.equal(pong.type, 'pong');
    } finally {
      ws1?.close();
      ws2?.close();
      ws3?.close();
      await hub.close();
      await new Promise((r) => srv.close(r));
    }
  });

  it('defaults WssMediaHub to maxVideoQueue=12 and highWatermarkBytes=4MiB while preserving explicit overrides', async () => {
    const defaultHub = new WssMediaHub({ authTimeoutMs: 0 });
    assert.equal(defaultHub.maxVideoQueue, 12);
    assert.equal(defaultHub.highWatermarkBytes, 4 * 1024 * 1024);
    await defaultHub.close();

    const customHub = new WssMediaHub({
      authTimeoutMs: 0,
      maxVideoQueue: 3,
      highWatermarkBytes: 16 * 1024,
    });
    assert.equal(customHub.maxVideoQueue, 3);
    assert.equal(customHub.highWatermarkBytes, 16 * 1024);
    await customHub.close();
  });
});
