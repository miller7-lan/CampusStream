import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { createHostDaemon } from '../../transport/host_daemon.js';
import { HostAgentBridge } from '../../transport/ipc_bridge.js';
import { BenchmarkMediaClient, httpsRequestJson } from '../../benchmarks/lib/client_harness.js';

const execFileAsync = promisify(execFile);

describe('transport/host_daemon hardening regressions (Iter 2)', () => {
  it('blocks %5c backslash dotfile bypasses on static mounts with 403 ERR_FORBIDDEN_PATH and initializes activeDisplay when autoStartStream=false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-static-'));
    const certDir = path.join(tmpDir, 'certs');
    const staticDir = path.join(tmpDir, 'static');
    const subDir = path.join(staticDir, 'sub');
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html>ok</html>', 'utf8');
    fs.writeFileSync(path.join(staticDir, '.secret'), 'DOTFILE_ROOT', 'utf8');
    fs.writeFileSync(path.join(subDir, '.secret'), 'DOTFILE_SUB', 'utf8');
    fs.writeFileSync(path.join(subDir, 'app.js'), 'console.log(1);', 'utf8');

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '112233',
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
      staticMounts: [{ prefix: '/static', dir: staticDir, indexFile: 'index.html' }],
    });

    let client = null;
    try {
      const info = await daemon.start();
      assert.equal(info.ready, true);

      // activeDisplay must be populated from primary.id even when autoStartStream=false
      const status = daemon.getStatus();
      assert.ok(
        status.transport.activeDisplay,
        `Expected activeDisplay to be non-null, got ${status.transport.activeDisplay}`
      );
      assert.equal(status.transport.streaming, false);

      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      // Normal static files succeed
      const okRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/static/sub/app.js',
        caPem,
      });
      assert.equal(okRes.statusCode, 200);

      // Backslash (%5c) dotfile bypass attempts MUST be rejected with 403 ERR_FORBIDDEN_PATH
      for (const badPath of [
        '/static/sub%5c.secret',
        '/static/sub%5c..%5c.secret',
        '/static/%5c.secret',
        '/static/.secret',
        '/static/sub/.secret',
      ]) {
        const res = await httpsRequestJson({
          host: '127.0.0.1',
          port: info.httpsPort,
          pathname: badPath,
          caPem,
        });
        assert.equal(res.statusCode, 403, `Expected 403 for ${badPath}, got ${res.statusCode}`);
        assert.equal(res.json?.error, 'ERR_FORBIDDEN_PATH');
      }

      // auth_ok also reports non-null activeDisplay when autoStartStream=false
      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '112233',
        transport: 'wss',
        caPem,
      });
      const authOk = await client.connect();
      assert.ok(authOk.activeDisplay, 'Expected auth_ok.activeDisplay to be populated');
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not carry over stale setPreset override keys to a subsequent selectDisplay()', async () => {
    const mockScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      function writeCrpc(meta) {
        const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
        const hdr = Buffer.alloc(16);
        hdr.write('CRPC', 0, 'ascii');
        hdr.writeUInt8(1, 4);
        hdr.writeUInt8(1, 5);
        hdr.writeUInt16LE(0, 6);
        hdr.writeUInt32LE(metaBuf.length, 8);
        hdr.writeUInt32LE(0, 12);
        process.stdout.write(Buffer.concat([hdr, metaBuf]));
      }
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        let result = {};
        if (req.cmd === 'ping') result = { pong: true };
        else if (req.cmd === 'start_stream') result = { video: { ok: true, displayId: req.displayId, preset: { id: req.presetId, bitrateKbps: req.bitrateKbps ?? 4000 } } };
        else if (req.cmd === 'set_preset') result = { ok: true, preset: { id: req.presetId || 'smooth', width: 1280, height: 720, fps: 30, bitrateKbps: req.bitrateKbps ?? 4000, codec: req.codec || 'h264_nvenc' } };
        else if (req.cmd === 'stop_stream') result = { ok: true };
        else if (req.cmd === 'shutdown') { writeCrpc({ id: req.id, cmd: req.cmd, ok: true, result: { shutdown: true } }); process.exit(0); return; }
        writeCrpc({ id: req.id, cmd: req.cmd, ok: true, result: { ...result, echoReq: req } });
      });
    `;

    const bridge = new HostAgentBridge({
      commandOverride: process.execPath,
      argsOverride: ['--input-type=commonjs', '-e', mockScript],
      startupTimeoutMs: 5000,
      rpcTimeoutMs: 5000,
    });

    try {
      await bridge.start();
      await bridge.startStream({
        displayId: '\\\\.\\DISPLAY1',
        presetId: 'max',
        bitrateKbps: 160000,
        width: 2560,
        height: 1440,
        fps: 60,
        codec: 'hevc_nvenc',
      });

      await bridge.setPreset({ presetId: 'smooth' });
      const selectRes = await bridge.selectDisplay('\\\\.\\DISPLAY2');

      assert.equal(selectRes.echoReq.displayId, '\\\\.\\DISPLAY2');
      assert.equal(selectRes.echoReq.presetId, 'smooth');
      assert.equal('bitrateKbps' in selectRes.echoReq, false, 'Stale bitrateKbps override should be cleared');
      assert.equal('width' in selectRes.echoReq, false, 'Stale width override should be cleared');
      assert.equal('height' in selectRes.echoReq, false, 'Stale height override should be cleared');
      assert.equal('fps' in selectRes.echoReq, false, 'Stale fps override should be cleared');
      assert.equal('codec' in selectRes.echoReq, false, 'Stale codec override should be cleared');
    } finally {
      await bridge.close();
    }
  });

  it('rejects expired PIN on WSS & HTTP /api/auth/login when pinTtlMs elapses and rejects invalid CLI args synchronously', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-hardening-pinttl-'));
    const certDir = path.join(tmpDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });

    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '889900',
      pinTtlMs: 250,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      certDir,
    });

    let ws = null;
    try {
      const info = await daemon.start();
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      const caPem = caRes.raw.toString('utf8');

      await new Promise((r) => setTimeout(r, 350));

      const httpRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/auth/login',
        method: 'POST',
        body: { pin: '889900' },
        caPem,
      });
      assert.equal(httpRes.statusCode, 401);
      assert.equal(httpRes.json?.error, 'ERR_PIN_EXPIRED');

      ws = new WebSocket(`wss://127.0.0.1:${info.httpsPort}/ws`, { ca: caPem, rejectUnauthorized: true });
      await new Promise((r) => ws.once('open', r));
      const reply = await new Promise((resolve) => {
        ws.once('message', (d) => resolve(JSON.parse(d.toString('utf8'))));
        ws.send(JSON.stringify({ type: 'auth', pin: '889900' }));
      });
      assert.equal(reply.type, 'auth_error');
      assert.equal(reply.code, 'ERR_PIN_EXPIRED');
    } finally {
      if (ws) ws.close();
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Synchronous CLI validation checks (fast exit non-zero)
    const cliCases = [
      ['transport/host_daemon.js', '--unknown-flag-xyz'],
      ['benchmarks/bench_presets.js', '--max-bitrate-kbps', '-50'],
      ['benchmarks/bench_bandwidth.js', '--bitrate-kbps', '-50'],
      ['benchmarks/bench_latency.js', '--duration-ms', '-50'],
    ];
    for (const args of cliCases) {
      let failed = false;
      try {
        await execFileAsync(process.execPath, args, { timeout: 3000 });
      } catch (err) {
        failed = err.code !== 0;
      }
      assert.equal(failed, true, `Expected non-zero exit for: ${args.join(' ')}`);
    }
  });
});
