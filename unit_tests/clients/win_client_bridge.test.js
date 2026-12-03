import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';

import { createHostDaemon } from '../../transport/host_daemon.js';
import { IP_UNICAST_IF, ipInCidr } from '../../network/index.js';
import { CR_MSG_VIDEO, decodeCrPacket } from '../../transport/protocol.js';
import {
  createWinClient,
  parseCliArgs,
  selectLocalNicForTarget,
} from '../../client-win/win_client.js';

const execFileAsync = promisify(execFile);

async function countFfmpegProcesses() {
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

describe('client-win/win_client bridge (M1 pinned UDP+WSS & CERT_MISMATCH)', () => {
  it('selects local physical NICs properly and gates loopback', () => {
    const nics = [
      { ifIndex: 8, name: '以太网', ipv4: '10.21.35.181', subnet: '10.21.35.0/24', isLoopback: false },
      { ifIndex: 14, name: 'WLAN 4', ipv4: '10.21.161.63', subnet: '10.21.160.0/21', isLoopback: false },
    ];
    assert.equal(selectLocalNicForTarget('10.21.161.99', nics).ifIndex, 14);
    assert.equal(selectLocalNicForTarget('10.21.99.5', nics).ifIndex, 8);
    assert.equal(selectLocalNicForTarget('10.21.99.5', nics, 'WLAN 4').ifIndex, 14);
    assert.throws(() => selectLocalNicForTarget('127.0.0.1', nics, 'auto', { allowLoopback: false }), /allow-loopback/);
    assert.equal(selectLocalNicForTarget('127.0.0.1', nics, 'auto', { allowLoopback: true }).ipv4, '127.0.0.1');
  });

  it('rejects mismatched certSha256 with CERT_MISMATCH and connects pinned UDP+WSS cleanly', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-win-bridge-'));
    const daemon = createHostDaemon({
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      pin: '445566',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      presetId: 'smooth',
      certDir,
      enableMdns: false,
    });

    let badWinClient = null;
    let winClient = null;
    let localWs = null;

    try {
      const info = await daemon.start();

      // 1. Mismatched certSha256 must fail with CERT_MISMATCH
      badWinClient = createWinClient({
        host: '127.0.0.1',
        port: info.httpsPort,
        udpPort: info.udpPort,
        pin: '445566',
        certSha256: '0'.repeat(64),
        allowLoopback: true,
        headless: true,
        localPort: 0,
      });
      await assert.rejects(() => badWinClient.start(), (err) => {
        assert.equal(err.code, 'CERT_MISMATCH');
        return true;
      });
      await badWinClient.stop();
      badWinClient = null;

      // 2. Valid bundle URI connects pinned UDP (IP_UNICAST_IF=31) and serves local /ws + /api/client-status
      winClient = createWinClient({
        uri: info.uri,
        allowLoopback: true,
        headless: true,
        localPort: 0,
        transport: 'udp',
      });
      const started = await winClient.start();
      assert.equal(started.connected, true);
      assert.equal(started.activeTransport, 'udp');
      assert.equal(started.ipUnicastIf, IP_UNICAST_IF);

      const statusRes = await fetch(`http://127.0.0.1:${started.localPort}/api/client-status`);
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.localPort, started.localPort);
      assert.equal(statusJson.activeTransport, 'udp');
      assert.equal(statusJson.ipUnicastIf, 31);

      const healthRes = await fetch(`http://127.0.0.1:${started.localPort}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.localPort, started.localPort);
      for (const nic of statusJson.localNics) {
        assert.equal(ipInCidr(nic.ipv4, '198.18.0.0/15'), false);
        assert.equal(ipInCidr(nic.ipv4, '169.254.0.0/16'), false);
      }

      // 3. Local browser WS receives CR video packets over UDP bridge and sends CRUI input
      localWs = new WebSocket(started.wsUrl);
      const receivedVideo = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for CR video via local WS')), 8000);
        localWs.once('open', () => {
          localWs.send(JSON.stringify({ type: 'auth', pin: 'bridge-local' }));
        });
        localWs.on('message', (data, isBinary) => {
          if (!isBinary) {
            const msg = JSON.parse(data.toString('utf8'));
            if (msg.type === 'auth_ok') {
              assert.equal(msg.mediaTransport, 'udp');
              localWs.send(JSON.stringify({ type: 'input_mouse', mode: 'abs', xNorm: 0.5, yNorm: 0.5, buttons: 0 }));
            }
            return;
          }
          const pkt = decodeCrPacket(data);
          if (pkt.msgType === CR_MSG_VIDEO) {
            clearTimeout(timer);
            resolve(pkt);
          }
        });
        localWs.once('error', reject);
      });

      assert.equal(receivedVideo.width, 1280);
      assert.equal(receivedVideo.height, 720);
      assert.ok(receivedVideo.payload.length > 0);
    } finally {
      if (localWs) {
        try {
          localWs.close();
        } catch {
          // ignore
        }
      }
      if (badWinClient) await badWinClient.stop().catch(() => {});
      if (winClient) await winClient.stop().catch(() => {});
      await daemon.stop().catch(() => {});
      fs.rmSync(certDir, { recursive: true, force: true });
    }

    const leaked = await countFfmpegProcesses();
    assert.equal(leaked, 0, `Expected 0 leaked ffmpeg processes, found ${leaked}`);
  });

  it('rejects empty --bind "" with ERR_INVALID_BIND and rejects unknown CLI flags', () => {
    assert.throws(
      () => createWinClient({ bind: '' }),
      (err) => err.code === 'ERR_INVALID_BIND'
    );
    assert.throws(
      () => parseCliArgs(['--invalid-unknown-flag-xyz']),
      (err) => err.code === 'ERR_UNKNOWN_ARG'
    );
  });
});
