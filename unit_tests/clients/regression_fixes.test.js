import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';

import { ensureLanCerts } from '../../network/index.js';

import { AudioPlayer } from '../../client-shared/audio_player.js';
import { StreamClient } from '../../client-shared/stream_client.js';
import { CampusPcmProcessor } from '../../client-shared/pcm_worklet.js';
import {
  getWorkerStateForTest,
  handleWorkerMessage,
  selectSupportedConfig,
} from '../../client-shared/video_worker.js';
import { createWinClient } from '../../client-win/win_client.js';

describe('M4 Iteration 2 regression fixes', () => {
  it('AudioPlayer unlocks from suspended without muting and cleans up window listeners on destroy', async () => {
    const origAudioCtx = globalThis.AudioContext;
    const origWindow = globalThis.window;

    const added = new Map();
    const removed = [];
    globalThis.window = {
      addEventListener(type, fn, opts) {
        added.set(type, { fn, opts });
      },
      removeEventListener(type, fn, cap) {
        removed.push({ type, fn, cap });
        if (added.get(type)?.fn === fn) added.delete(type);
      },
    };

    class FakeAudioContext {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
        this.onstatechange = null;
      }
      createGain() {
        return {
          gain: { value: 1, setTargetAtTime(v) { this.value = v; } },
          connect() {},
        };
      }
      async resume() {
        this.state = 'running';
        this.onstatechange?.();
      }
      async close() {
        this.state = 'closed';
      }
    }
    globalThis.AudioContext = FakeAudioContext;

    try {
      // 1. Simulate win_app / mobile_app onUnlockAudio on a suspended player
      const player1 = new AudioPlayer();
      await player1.init();
      assert.equal(player1.ctx.state, 'suspended');
      assert.equal(player1.muted, false);
      assert.equal(added.size, 3);

      const wasRunningBeforeClick1 = player1.ctx?.state === 'running';
      await player1.unlock();
      if (!wasRunningBeforeClick1) {
        player1.setMuted(false);
      } else {
        player1.setMuted(!player1.muted);
      }
      assert.equal(player1.ctx.state, 'running');
      assert.equal(player1.muted, false);
      assert.equal(added.size, 0, 'unlock() removes gesture listeners once running');

      // Second click toggles mute -> true
      const wasRunningBeforeClick2 = player1.ctx?.state === 'running';
      await player1.unlock();
      if (!wasRunningBeforeClick2) {
        player1.setMuted(false);
      } else {
        player1.setMuted(!player1.muted);
      }
      assert.equal(player1.muted, true);
      player1.destroy();

      // 2. Destroying while still suspended cleans up all 3 window listeners
      const player2 = new AudioPlayer();
      await player2.init();
      assert.equal(player2.ctx.state, 'suspended');
      assert.equal(added.size, 3);
      player2.destroy();
      assert.equal(added.size, 0, 'destroy() must remove suspended gesture listeners');
      assert.ok(removed.some((r) => r.type === 'pointerdown'));
      assert.ok(removed.some((r) => r.type === 'keydown'));
      assert.ok(removed.some((r) => r.type === 'touchend'));
    } finally {
      globalThis.AudioContext = origAudioCtx;
      globalThis.window = origWindow;
    }
  });

  it('StreamClient.disconnect() settles pending connect() immediately without waiting 10s authTimer', async () => {
    const origWs = globalThis.WebSocket;
    let closedCalled = false;

    class HangingWebSocket {
      static OPEN = 1;
      constructor() {
        this.readyState = 0;
        this.binaryType = 'arraybuffer';
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
      }
      send() {}
      close() {
        closedCalled = true;
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = HangingWebSocket;

    try {
      const fakeCanvas = { width: 1280, height: 720, getContext: () => null };
      const client = new StreamClient({ canvas: fakeCanvas });
      const t0 = Date.now();
      const pending = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '123456' });
      client.disconnect();
      await assert.rejects(() => pending, /Disconnected/);
      const elapsedMs = Date.now() - t0;
      assert.equal(closedCalled, true);
      assert.ok(elapsedMs < 500, `Expected immediate settle, took ${elapsedMs}ms`);
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('CampusPcmProcessor clamps oversized chunks (len > capacity) so available <= capacity', () => {
    const proc = new CampusPcmProcessor();
    assert.equal(proc.capacity, 12000);

    // Push a normal chunk first, then an oversized 15000-sample chunk
    proc._push(new Float32Array(500).fill(0.1), new Float32Array(500).fill(0.1));
    const left = new Float32Array(15000);
    const right = new Float32Array(15000);
    for (let i = 0; i < 15000; i += 1) {
      left[i] = i;
      right[i] = -i;
    }
    proc._push(left, right);

    assert.equal(proc.available, 12000);
    assert.ok(proc.available <= proc.capacity);

    // First sample read should be sample 3000 (the trailing 12000 samples)
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    proc.process([], [[outL, outR]]);
    assert.equal(outL[0], 3000);
    assert.equal(outR[0], -3000);
  });

  it('video_worker handles truncated SPS in selectSupportedConfig, queue-drop WAITING_IDR, and reset race', async () => {
    const origVideoDecoder = globalThis.VideoDecoder;
    const origEncodedVideoChunk = globalThis.EncodedVideoChunk;
    const origPostMessage = globalThis.postMessage;

    const posted = [];
    globalThis.postMessage = (m) => posted.push(m);

    let isConfigDelayMs = 0;
    let fakeQueueSize = 0;
    const configuredCalls = [];

    class FakeEncodedVideoChunk {
      constructor(init) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }

    class FakeVideoDecoder {
      constructor() {
        this.state = 'unconfigured';
      }
      get decodeQueueSize() {
        return fakeQueueSize;
      }
      static async isConfigSupported(cfg) {
        if (isConfigDelayMs > 0) {
          await new Promise((r) => setTimeout(r, isConfigDelayMs));
        }
        // Only support avcc path to force buildAvcC/buildHvcC path during truncated SPS test
        if (!cfg.description) return { supported: false };
        return { supported: true, config: cfg };
      }
      configure(cfg) {
        this.state = 'configured';
        configuredCalls.push(cfg);
      }
      decode() {}
      reset() {
        this.state = 'unconfigured';
      }
      close() {
        this.state = 'closed';
      }
    }

    globalThis.VideoDecoder = FakeVideoDecoder;
    globalThis.EncodedVideoChunk = FakeEncodedVideoChunk;

    try {
      // 1. Truncated SPS (<4B H.264, <15B HEVC) must return null cleanly without throwing buildAvcC/buildHvcC
      const resH264 = await selectSupportedConfig(
        'h264',
        Uint8Array.from([0x67, 0x42]),
        Uint8Array.from([0x68, 0xce]),
        null
      );
      assert.equal(resH264, null);

      const resHevc = await selectSupportedConfig(
        'hevc',
        Uint8Array.from([0x42, 0x01, 0x01]),
        Uint8Array.from([0x44, 0x01]),
        Uint8Array.from([0x40, 0x01])
      );
      assert.equal(resHevc, null);

      // 2. Initialize worker with fake canvas
      handleWorkerMessage({
        type: 'init',
        canvas: { width: 1280, height: 720, getContext: () => ({ drawImage() {} }) },
      });

      // Override isConfigSupported to accept Annex-B for decoding tests
      FakeVideoDecoder.isConfigSupported = async (cfg) => {
        if (isConfigDelayMs > 0) {
          await new Promise((r) => setTimeout(r, isConfigDelayMs));
        }
        return { supported: true, config: cfg };
      };

      const validKeyPayload = Uint8Array.from([
        0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1e, 0xac,
        0, 0, 0, 1, 0x68, 0xeb, 0x8f, 0x2c,
        0, 0, 0, 1, 0x65, 0x88, 0x84,
      ]);
      const deltaPayload = Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x22]);

      await handleWorkerMessage({
        type: 'frame',
        seq: 1,
        isKeyframe: true,
        codec: 'h264',
        width: 1280,
        height: 720,
        fps: 60,
        presetIdx: 0,
        payload: validKeyPayload,
      });
      assert.equal(getWorkerStateForTest().state, 'DECODING');

      // 3. Queue-drop backpressure must transition state to WAITING_IDR
      fakeQueueSize = 3;
      await handleWorkerMessage({
        type: 'frame',
        seq: 2,
        isKeyframe: false,
        codec: 'h264',
        width: 1280,
        height: 720,
        fps: 60,
        presetIdx: 0,
        payload: deltaPayload,
      });
      assert.equal(getWorkerStateForTest().state, 'WAITING_IDR');
      assert.equal(getWorkerStateForTest().stats.framesDroppedQueue, 1);

      // 4. Reset queued while handleVideoFrame is awaiting selectSupportedConfig must not leave stale DECODING state
      fakeQueueSize = 0;
      await handleWorkerMessage({ type: 'reset' });
      configuredCalls.length = 0;
      isConfigDelayMs = 40;
      const framePromise = handleWorkerMessage({
        type: 'frame',
        seq: 3,
        isKeyframe: true,
        codec: 'h264',
        width: 1920,
        height: 1080,
        fps: 60,
        presetIdx: 1,
        payload: validKeyPayload,
      });
      const resetPromise = handleWorkerMessage({ type: 'reset' });
      await Promise.all([framePromise, resetPromise]);

      const st = getWorkerStateForTest();
      assert.equal(st.state, 'WAITING_IDR');
      assert.equal(st.hasCachedSps, false);
      assert.equal(configuredCalls.length, 0, 'Stale frame must not configure decoder after reset');
    } finally {
      globalThis.VideoDecoder = origVideoDecoder;
      globalThis.EncodedVideoChunk = origEncodedVideoChunk;
      globalThis.postMessage = origPostMessage;
    }
  });

  it('win_client.js handles malformed upgrade URLs, null/bad JSON without connecting wedge, and %ZZ URLs with HTTP 400', async () => {
    const winClient = createWinClient({
      allowLoopback: false,
      headless: true,
      localPort: 0,
    });

    try {
      const started = await winClient.start();
      const port = started.localPort;
      const base = `http://127.0.0.1:${port}`;

      // 1. Malformed WebSocket upgrade URL must return 400 and keep server alive
      const rawRes = await new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            'GET http://[invalid]/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        let data = '';
        sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('close', () => resolve(data));
        sock.on('error', reject);
      });
      assert.match(rawRes, /^HTTP\/1\.1 400 Bad Request/);

      // Server is still alive
      const statusRes = await fetch(`${base}/api/client-status`);
      assert.equal(statusRes.status, 200);

      // 2. Malformed static URL %ZZ returns 400 ERR_BAD_URL
      const badWinUrl = await fetch(`${base}/win/%ZZ`);
      assert.equal(badWinUrl.status, 400);
      assert.equal((await badWinUrl.json()).code, 'ERR_BAD_URL');

      const badSharedUrl = await fetch(`${base}/shared/%ZZ`);
      assert.equal(badSharedUrl.status, 400);
      assert.equal((await badSharedUrl.json()).code, 'ERR_BAD_URL');

      // 3. Malformed JSON body returns 400 ERR_INVALID_JSON
      const badJsonRes = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad',
      });
      assert.equal(badJsonRes.status, 400);
      assert.equal((await badJsonRes.json()).code, 'ERR_INVALID_JSON');

      // 4. POST /api/connect with null / array does NOT wedge connecting = true
      const nullConnect = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullConnect.status, 400);
      assert.equal((await nullConnect.json()).code, 'ERR_INVALID_BODY');

      const arrConnect = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      });
      assert.equal(arrConnect.status, 400);

      // Subsequent Meta TUN connect must return 400 ERR_DISALLOWED_ENDPOINT_IP (NOT 'Connection already in progress')
      const metaConnect = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: '198.18.0.1', port: 48443, pin: '123456' }),
      });
      assert.equal(metaConnect.status, 400);
      const metaJson = await metaConnect.json();
      assert.equal(metaJson.code, 'ERR_DISALLOWED_ENDPOINT_IP');

      // 5. Missing target / missing PIN / invalid URI -> 400 with exact codes
      const emptyConnect = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(emptyConnect.status, 400);
      assert.equal((await emptyConnect.json()).code, 'ERR_MISSING_TARGET');

      const badUriConnect = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uri: 'not-a-uri' }),
      });
      assert.equal(badUriConnect.status, 400);
      assert.equal((await badUriConnect.json()).code, 'ERR_INVALID_URI');

      const missingPin = await fetch(`${base}/api/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: '10.21.35.181', port: 48443 }),
      });
      assert.equal(missingPin.status, 400);
      assert.equal((await missingPin.json()).code, 'ERR_INVALID_PIN');

      // 6. POST /api/select-nic with null or unknown NIC -> 400
      const nullNic = await fetch(`${base}/api/select-nic`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullNic.status, 400);
      assert.equal((await nullNic.json()).code, 'ERR_INVALID_BODY');

      const badNic = await fetch(`${base}/api/select-nic`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nic: 'nonexistent-nic-999' }),
      });
      assert.equal(badNic.status, 400);
      assert.equal((await badNic.json()).code, 'ERR_NIC_NOT_FOUND');
    } finally {
      await winClient.stop().catch(() => {});
    }
  });

  it('win_client.js releases heldRemoteKeys when local browser WebSocket closes', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-win-keys-'));
    const certs = ensureLanCerts(['127.0.0.1'], certDir);
    const receivedOnRemote = [];
    let releaseSeenResolve;
    const releaseSeen = new Promise((r) => { releaseSeenResolve = r; });

    const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const remoteWss = new WebSocketServer({ server: httpsServer, path: '/ws' });
    remoteWss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString('utf8'));
        receivedOnRemote.push(msg);
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'auth_ok',
            sessionToken: 'tok-1',
            hostId: 'h1',
            hostName: 'MockHost',
            mediaTransport: 'wss',
            displays: [],
            presets: [],
          }));
        } else if (msg.type === 'input_key' && msg.down === false && msg.vk === 0x57) {
          releaseSeenResolve(msg);
        }
      });
    });

    await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    const httpsPort = httpsServer.address().port;

    const winClient = createWinClient({
      host: '127.0.0.1',
      port: httpsPort,
      pin: '123456',
      certSha256: certs.certSha256,
      caPem: certs.caCertPem,
      allowLoopback: true,
      headless: true,
      transport: 'wss',
      localPort: 0,
    });

    let localWs = null;
    try {
      const started = await winClient.start();
      localWs = new WebSocket(started.wsUrl);
      await new Promise((resolve, reject) => {
        localWs.once('open', () => localWs.send(JSON.stringify({ type: 'auth', pin: 'bridge-local' })));
        localWs.on('message', (data, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(data.toString('utf8'));
          if (m.type === 'auth_ok') resolve();
        });
        localWs.once('error', reject);
      });

      localWs.send(JSON.stringify({ type: 'input_key', scancode: 0x11, vk: 0x57, extended: false, down: true }));
      await new Promise((r) => setTimeout(r, 80));
      localWs.close();
      localWs = null;

      const relMsg = await Promise.race([
        releaseSeen,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for key release')), 3000)),
      ]);
      assert.equal(relMsg.type, 'input_key');
      assert.equal(relMsg.vk, 0x57);
      assert.equal(relMsg.down, false);
      assert.ok(receivedOnRemote.some((m) => m.type === 'input_key' && m.down === true && m.vk === 0x57));
    } finally {
      if (localWs) {
        try {
          localWs.close();
        } catch {
          // ignore
        }
      }
      await winClient.stop().catch(() => {});
      remoteWss.close();
      await new Promise((r) => httpsServer.close(() => r()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });
});
