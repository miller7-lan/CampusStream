import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHostDaemon } from '../../transport/host_daemon.js';
import { BenchmarkMediaClient, httpsRequestJson } from '../../benchmarks/lib/client_harness.js';
import { ipInCidr } from '../../network/index.js';

const execFileAsync = promisify(execFile);

async function listDescendantPids(rootPid) {
  if (!rootPid || process.platform === 'win32') return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm='], { timeout: 4000 });
    const rows = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
        return m ? { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] } : null;
      })
      .filter(Boolean);
    const byParent = new Map();
    for (const row of rows) {
      if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
      byParent.get(row.ppid).push(row);
    }
    const descendants = [];
    const queue = [Number(rootPid)];
    const seen = new Set(queue);
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const child of byParent.get(cur) || []) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        queue.push(child.pid);
        descendants.push(child);
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 5000,
    });
    return;
  }
  const descendants = await listDescendantPids(pid);
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // process may have exited already
  }
  for (const child of descendants) {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // child may have exited already
    }
  }
}

async function countFfmpegProcesses(trackedPids = []) {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-Command', '(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Measure-Object).Count'],
        { windowsHide: true, timeout: 4000 }
      );
      return Number(stdout.trim()) || 0;
    } catch {
      return 0;
    }
  }
  if (!trackedPids.length) return 0;
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (trackedPids.every((pid) => !isPidAlive(pid))) {
      return 0;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return trackedPids.filter((pid) => isPidAlive(pid)).length;
}

describe('transport/host_daemon integration (M1+M2+M3 full stack)', () => {
  it('serves /api/status, /ca.crt, /api/pairing, WSS/UDP media, live preset switch, input/IDR, and exits cleanly with 0 leaked ffmpeg', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-daemon-int-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '778899',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      certDir,
      enableMdns: false,
    });

    let client = null;
    const observedFfmpegPids = new Set();
    try {
      const info = await daemon.start();
      assert.equal(info.ready, true);
      assert.ok(info.httpsPort > 0);
      assert.ok(info.udpPort > 0);
      for (const child of await listDescendantPids(info.agentPid)) {
        if (path.basename(child.comm).toLowerCase().startsWith('ffmpeg')) {
          observedFfmpegPids.add(child.pid);
        }
      }

      // Ensure Meta TUN and APIPA are strictly excluded from endpoints
      for (const ep of info.endpoints) {
        assert.equal(ipInCidr(ep.ip, '198.18.0.0/15'), false);
        assert.equal(ipInCidr(ep.ip, '169.254.0.0/16'), false);
      }

      // 1. Fetch /ca.crt and /api/status
      const caRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/ca.crt',
        rejectUnauthorized: false,
      });
      assert.equal(caRes.statusCode, 200);
      assert.ok(caRes.raw.toString('utf8').includes('BEGIN CERTIFICATE'));
      const caPem = caRes.raw.toString('utf8');

      const statusRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/status',
        caPem,
      });
      assert.equal(statusRes.statusCode, 200);
      assert.equal(statusRes.json.ok, true);
      assert.equal(statusRes.json.transport.ipUnicastIf, 31);
      assert.equal(JSON.stringify(statusRes.json).includes('778899'), false); // PIN never leaked on /api/status

      // Loopback /api/pairing returns bundle & QR
      const pairRes = await httpsRequestJson({
        host: '127.0.0.1',
        port: info.httpsPort,
        pathname: '/api/pairing',
        caPem,
      });
      assert.equal(pairRes.statusCode, 200);
      assert.equal(pairRes.json.redacted, false);
      assert.equal(pairRes.json.bundle.pin, '778899');

      // 2. Connect BenchmarkMediaClient over TLS WSS + pinned UDP
      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '778899',
        transport: 'udp',
        localIp: '127.0.0.1',
        ifIndex: 1,
        caPem,
      });
      const authOk = await client.connect();
      assert.ok(authOk.sessionToken);
      assert.ok(authOk.displays.length >= 1);
      assert.ok(authOk.presets.length >= 4);
      assert.equal(authOk.activePreset.gopSeconds, 3);
      assert.equal(authOk.activePreset.rc, 'vbr');
      assert.equal(authOk.activePreset.nvencPreset, 'p2');
      assert.equal(authOk.activePreset.fecPercent, 15);
      const ultraPreset = authOk.presets.find((p) => p.id === 'ultra');
      assert.equal(ultraPreset?.bitrateKbps, 25000);
      assert.equal(ultraPreset?.gopSeconds, 3);
      assert.equal(ultraPreset?.rc, 'vbr');
      assert.equal(ultraPreset?.nvencPreset, 'p2');
      assert.equal(ultraPreset?.fecPercent, 15);

      const clockEst = await client.calibrateClock(5);
      assert.equal(clockEst.sampleCount, 5);

      const smoothFrames = [];
      const balancedFrames = [];
      let audioFrames = 0;
      let currentBucket = smoothFrames;

      client.on('crPacket', ({ packet }) => {
        if (packet.kind === 'audio') {
          audioFrames += 1;
        } else if (packet.kind === 'video') {
          currentBucket.push(packet);
        }
      });

      // Wait for smooth frames (1280x720)
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout waiting for smooth video+audio frames')), 15000);
        const iv = setInterval(() => {
          if (smoothFrames.length >= 5 && audioFrames >= 3) {
            clearTimeout(t);
            clearInterval(iv);
            resolve();
          }
        }, 50);
      });
      assert.equal(smoothFrames[0].width, 1280);
      assert.equal(smoothFrames[0].height, 720);
      assert.equal(smoothFrames[0].presetId, 'smooth');

      // 3. Live set_preset -> balanced (1920x1080) with dynamic rc/gopSeconds/nvencPreset/fecPercent without disconnect
      currentBucket = balancedFrames;
      const presetRes = await client.setPreset({
        presetId: 'balanced',
        rc: 'cbr',
        gopSeconds: 4,
        nvencPreset: 'p3',
        fecPercent: 25,
      });
      assert.equal(presetRes.ok, true);
      assert.equal(presetRes.preset.rc, 'cbr');
      assert.equal(presetRes.preset.gopSeconds, 4);
      assert.equal(presetRes.preset.nvencPreset, 'p3');
      assert.equal(presetRes.preset.fecPercent, 25);

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout waiting for balanced frames')), 15000);
        const iv = setInterval(() => {
          if (balancedFrames.some((f) => f.presetId === 'balanced' && f.width === 1920 && f.height === 1080)) {
            clearTimeout(t);
            clearInterval(iv);
            resolve();
          }
        }, 50);
      });

      const statusAfterPreset = daemon.getStatus();
      assert.equal(statusAfterPreset.transport.activePreset.rc, 'cbr');
      assert.equal(statusAfterPreset.transport.activePreset.gopSeconds, 4);
      assert.equal(statusAfterPreset.transport.activePreset.nvencPreset, 'p3');
      assert.equal(statusAfterPreset.transport.activePreset.fecPercent, 25);
      assert.equal(statusAfterPreset.transport.fecPercent, 25);

      // 4. request_idr & zero-delta input_mouse & /api/telemetry
      const idrRes = await client.requestIdr();
      assert.equal(idrRes.ok, true);

      const inputAck = await client.sendMousePing(1);
      assert.equal(inputAck.ok, true);

      const telemetry = await client.fetchTelemetry();
      assert.ok(telemetry.video.framesSent > 0);
      assert.ok(Array.isArray(telemetry.frameTimings));
      assert.ok(telemetry.frameTimings.length > 0);
      assert.ok(telemetry.network.udpStats.fecShardsSent > 0);
      assert.ok(telemetry.network.udpStats.fecFramesProtected > 0);
      assert.ok(daemon.getTelemetry().network.udpStats.fecShardsSent >= telemetry.network.udpStats.fecShardsSent);
      for (const child of await listDescendantPids(daemon.getStatus().agentPid)) {
        if (path.basename(child.comm).toLowerCase().startsWith('ffmpeg')) {
          observedFfmpegPids.add(child.pid);
        }
      }
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses([...observedFfmpegPids]);
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });

  it('survives unexpected agent.py kill mid-heartbeat without write EPIPE crash and cleans up cleanly', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-daemon-epipe-'));
    const observedAgentErrors = [];
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '445566',
      source: 'testpattern',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
      onAgentError: (err) => observedAgentErrors.push(err),
    });

    let client = null;
    const observedFfmpegPids = new Set();
    try {
      const info = await daemon.start();
      assert.ok(info.agentPid);
      for (const child of await listDescendantPids(info.agentPid)) {
        if (path.basename(child.comm).toLowerCase().startsWith('ffmpeg')) {
          observedFfmpegPids.add(child.pid);
        }
      }

      client = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '445566',
        transport: 'wss',
      });
      await client.connect();

      // Wait briefly so streaming + 300ms heartbeat interval are active
      await new Promise((r) => setTimeout(r, 400));

      // Kill agent.py externally; Node daemon must NOT crash with unhandled write EPIPE
      await killProcessTree(info.agentPid);

      // Wait past at least 1-2 heartbeat intervals for daemon to mark streaming false
      const stopDeadline = Date.now() + 3000;
      while (Date.now() < stopDeadline && daemon.getStatus().transport.streaming) {
        await new Promise((r) => setTimeout(r, 50));
      }

      const status = daemon.getStatus();
      assert.equal(status.transport.streaming, false);
    } finally {
      if (client) await client.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses([...observedFfmpegPids]);
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });

  it('requests an immediate IDR keyframe for a late-joining WSS client while already streaming', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-daemon-late-idr-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '334455',
      source: 'testpattern',
      audioSource: 'off',
      presetId: 'smooth',
      enableMdns: false,
      certDir,
    });

    let c1 = null;
    let c2 = null;
    const observedFfmpegPids = new Set();
    try {
      const info = await daemon.start();
      for (const child of await listDescendantPids(info.agentPid)) {
        if (path.basename(child.comm).toLowerCase().startsWith('ffmpeg')) {
          observedFfmpegPids.add(child.pid);
        }
      }
      c1 = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '334455',
        transport: 'wss',
      });
      await c1.connect();

      // Wait for at least one delta frame on Client 1 so we are past the initial GOP keyframe
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout waiting for delta frame on c1')), 10000);
        c1.on('crPacket', ({ packet }) => {
          if (packet.kind === 'video' && !packet.isKeyframe) {
            clearTimeout(t);
            resolve();
          }
        });
      });

      // Now connect late-joining WSS Client 2; should receive an IDR keyframe promptly (< 2500 ms, GOP is 3000 ms)
      c2 = new BenchmarkMediaClient({
        host: '127.0.0.1',
        httpsPort: info.httpsPort,
        pin: '334455',
        transport: 'wss',
      });
      const c2Keyframes = [];
      c2.on('crPacket', ({ packet }) => {
        if (packet.kind === 'video' && packet.isKeyframe) {
          c2Keyframes.push(packet);
        }
      });
      await c2.connect();

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Late-joining WSS client did not receive prompt IDR')), 2500);
        const iv = setInterval(() => {
          if (c2Keyframes.length >= 1) {
            clearTimeout(t);
            clearInterval(iv);
            resolve();
          }
        }, 25);
      });
      assert.ok(c2Keyframes.length >= 1);
      for (const child of await listDescendantPids(daemon.getStatus().agentPid)) {
        if (path.basename(child.comm).toLowerCase().startsWith('ffmpeg')) {
          observedFfmpegPids.add(child.pid);
        }
      }
    } finally {
      if (c2) await c2.close().catch(() => {});
      if (c1) await c1.close().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses([...observedFfmpegPids]);
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });
});
