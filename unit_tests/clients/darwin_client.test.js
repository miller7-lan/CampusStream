import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  createWinClient,
  discoverLocalBrowser,
  parseDnsSdAddrOutput,
  parseDnsSdBrowseOutput,
  parseDnsSdLookupOutput,
  selectLocalNicForTarget,
} from '../../client-win/win_client.js';
import { AudioPlayer, resamplePlanar } from '../../client-shared/audio_player.js';
import { mapCodeToWin32 } from '../../client-shared/ime_bridge.js';
import { selectSupportedConfig } from '../../client-shared/video_worker.js';
import { createDarwinWheelAccumulator } from '../../client-shared/wheel_delta.js';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('Darwin controller support (apps/windows-desktop, client-win, client-shared)', () => {
  it('discoverLocalBrowser resolves macOS Chrome/Edge bundles without altering Windows paths', () => {
    const home = os.homedir();
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const macUserChrome = path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome');

    assert.equal(
      discoverLocalBrowser('auto', {
        platform: 'darwin',
        existsSync: (p) => p === macChrome || p === macEdge,
      }),
      macChrome
    );
    assert.equal(
      discoverLocalBrowser('edge', {
        platform: 'darwin',
        existsSync: (p) => p === macChrome || p === macEdge,
      }),
      macEdge
    );
    assert.equal(
      discoverLocalBrowser('chrome', {
        platform: 'darwin',
        existsSync: (p) => p === macUserChrome,
      }),
      macUserChrome
    );
    assert.equal(
      discoverLocalBrowser('auto', {
        platform: 'darwin',
        existsSync: () => false,
      }),
      null
    );

    const winEdge = path.join(
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Microsoft',
      'Edge',
      'Application',
      'msedge.exe'
    );
    assert.equal(
      discoverLocalBrowser('auto', {
        platform: 'win32',
        existsSync: (p) => p === winEdge,
      }),
      winEdge
    );
  });

  it('parses macOS dns-sd browse, lookup, and IPv4 address output', () => {
    const browseRaw = [
      'Browsing for _campusrdp._udp.local.',
      ' 12:00:00.000  Add        2   4 local.               _campusrdp._udp.     Lab\\032Win',
      ' 12:00:00.001  Add        2   4 local.               _campusrdp._udp.     Studio-Mac',
      ' 12:00:00.002  Rmv        0   4 local.               _campusrdp._udp.     Old-Host',
    ].join('\n');
    assert.deepEqual(parseDnsSdBrowseOutput(browseRaw), ['Lab\\032Win', 'Studio-Mac']);

    const lookupRaw = [
      'Lookup Lab\\032Win._campusrdp._udp.local.',
      ' 12:00:00.015  Lab\\032Win._campusrdp._udp.local. can be reached at Lab-Win.local.:48443 (interface 4)',
      ' v=1 hostId=win-1 hostName=Lab\\032PC httpsPort=48443 udpPort=48444 ifIndex=4 kind=ethernet certSha256=deadbeef',
    ].join('\n');
    assert.deepEqual(parseDnsSdLookupOutput(lookupRaw), {
      targetHost: 'Lab-Win.local.',
      hostId: 'win-1',
      hostName: 'Lab PC',
      httpsPort: 48443,
      udpPort: 48444,
      ifIndex: 4,
      kind: 'ethernet',
      certSha256: 'deadbeef',
    });

    const addrRaw = [
      'DATE: ---Thu 03 Dec 2026---',
      ' 12:00:00.020  Add  40000002   4 Lab-Win.local.     10.21.35.181     120',
    ].join('\n');
    assert.equal(parseDnsSdAddrOutput(addrRaw), '10.21.35.181');
  });

  it('selectLocalNicForTarget keeps loopback gating and returns valid loopback record', () => {
    const lb = selectLocalNicForTarget('127.0.0.1', [], 'auto', { allowLoopback: true });
    assert.equal(lb.ipv4, '127.0.0.1');
    assert.equal(lb.isLoopback, true);
    assert.equal(lb.name, process.platform === 'darwin' ? 'lo0' : 'Loopback Pseudo-Interface 1');
  });

  it('createWinClient exposes platform/ifPinMode status without changing ipUnicastIf=31 contract', async () => {
    const mockAdapters = () => [
      {
        ifIndex: 14,
        name: 'en0',
        description: 'Wi-Fi',
        operStatus: 1,
        hardwareInterface: true,
        ifType: 71,
        gateway: '10.21.0.1',
        gateways: ['10.21.0.1'],
        linkSpeedMbps: 866,
        unicastAddresses: [{ ip: '10.21.35.50', prefixLen: 21 }],
      },
    ];
    const client = createWinClient({
      headless: true,
      localPort: 0,
      adapterProvider: mockAdapters,
    });
    try {
      const started = await client.start();
      assert.equal(started.ipUnicastIf, 31);
      assert.equal(started.platform, process.platform);
      assert.equal(
        started.ifPinMode,
        process.platform === 'darwin' ? 'IP_BOUND_IF=25' : 'IP_UNICAST_IF=31'
      );

      const res = await fetch(`http://127.0.0.1:${started.localPort}/api/status`);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.ipUnicastIf, 31);
      assert.equal(json.platform, process.platform);
      assert.equal(json.localNics[0].name, 'en0');

      const uiRes = await fetch(`http://127.0.0.1:${started.localPort}/win`);
      assert.equal(uiRes.status, 200);
      const uiHtml = await uiRes.text();
      assert.match(uiHtml, /remote-canvas/);
    } finally {
      await client.stop();
    }
  });

  it('ime_bridge maps Mac ISO/Apple codes while keeping Win32 mappings intact', () => {
    assert.deepEqual(mapCodeToWin32('OSLeft'), { scancode: 0x5b, extended: true, vk: 0x5b });
    assert.deepEqual(mapCodeToWin32('OSRight'), { scancode: 0x5c, extended: true, vk: 0x5c });
    assert.deepEqual(mapCodeToWin32('IntlBackslash'), { scancode: 0x56, extended: false, vk: 0xe2 });
    assert.deepEqual(mapCodeToWin32('NumpadEqual'), { scancode: 0x59, extended: false, vk: 0x92 });
    assert.deepEqual(mapCodeToWin32('KeyA'), { scancode: 0x1e, extended: false, vk: 0x41 });
  });

  it('AudioPlayer falls back when 48kHz AudioContext constraint throws and resamples to CoreAudio rate', async () => {
    const origAudioCtx = globalThis.AudioContext;
    const postedSamples = [];

    class CoreAudio44100Context {
      constructor(opts = {}) {
        if (opts.sampleRate === 48000) {
          throw new Error('48000 Hz sampleRate constraint not supported');
        }
        this.sampleRate = 44100;
        this.state = 'running';
        this.currentTime = 0;
        this.destination = {};
      }
      createGain() {
        return { gain: { value: 1, setTargetAtTime() {} }, connect() {} };
      }
    }
    globalThis.AudioContext = CoreAudio44100Context;

    try {
      const player = new AudioPlayer();
      const ok = await player.init();
      assert.equal(ok, true);
      assert.equal(player.ctx.sampleRate, 44100);

      player.usingFallback = false;
      player.workletNode = {
        port: {
          postMessage(msg) {
            postedSamples.push(msg);
          },
        },
      };

      const pcm = new Int16Array(480 * 2);
      for (let i = 0; i < 480; i += 1) {
        pcm[i * 2] = 16384;
        pcm[i * 2 + 1] = -16384;
      }
      await player.pushAudioPacket({
        codec: 'pcm',
        flags: 0x04,
        sampleRate: 48000,
        channels: 2,
        payload: new Uint8Array(pcm.buffer),
      });

      assert.equal(postedSamples.length, 1);
      assert.equal(postedSamples[0].left.length, 441);
      assert.equal(postedSamples[0].right.length, 441);
      assert.ok(Math.abs(postedSamples[0].left[0] - 0.5) < 0.01);
      assert.ok(Math.abs(postedSamples[0].right[0] + 0.5) < 0.01);

      const same = resamplePlanar(new Float32Array([1, 2]), new Float32Array([3, 4]), 48000, 48000);
      assert.equal(same.left.length, 2);

      player.destroy();
    } finally {
      globalThis.AudioContext = origAudioCtx;
    }
  });

  it('video_worker selectSupportedConfig tries hvc1 fallback for macOS VideoToolbox HEVC', async () => {
    const origVideoDecoder = globalThis.VideoDecoder;
    const probed = [];

    globalThis.VideoDecoder = {
      async isConfigSupported(cfg) {
        probed.push({ codec: cfg.codec, hasDesc: Boolean(cfg.description) });
        if (cfg.description && cfg.codec.startsWith('hvc1.')) {
          return { supported: true, config: cfg };
        }
        return { supported: false };
      },
    };

    try {
      const vps = Uint8Array.from([0x40, 0x01, 0x0c, 0x01, 0xff]);
      const sps = Uint8Array.from([
        0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03,
        0x00, 0xb0, 0x00, 0x00, 0x03, 0x00, 0x00, 0x78, 0xa0,
      ]);
      const pps = Uint8Array.from([0x44, 0x01, 0xc1, 0x72, 0xb4]);

      const chosen = await selectSupportedConfig('hevc', sps, pps, vps);
      assert.ok(chosen);
      assert.equal(chosen.useAvcc, true);
      assert.match(chosen.codecString, /^hvc1\./);
      assert.ok(probed.some((p) => p.hasDesc && p.codec.startsWith('hvc1.')));
    } finally {
      globalThis.VideoDecoder = origVideoDecoder;
    }
  });

  it('apps/windows-desktop core_paths and UI expose Darwin paths and mDNS discovery', () => {
    const { resolveCorePaths } = require(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'core_paths.cjs'));
    const resolved = resolveCorePaths();
    assert.equal(typeof resolved.coreRoot, 'string');
    assert.equal(typeof resolved.hostRepoRoot, 'string');

    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'preload.cjs'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'index.html'), 'utf8');
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'windows-desktop', 'renderer', 'app.js'), 'utf8');

    assert.match(mainSrc, /attachDarwinEditShortcuts/);
    assert.match(mainSrc, /client:discoverMdns/);
    assert.match(preloadSrc, /discoverMdns/);
    assert.match(htmlSrc, /id="btn-mdns-discover"/);
    assert.match(appSrc, /IP_BOUND_IF=25/);
  });

  it('wheel_delta keeps 120-unit wire multiples and accumulates macOS trackpad pixels on controller', () => {
    let now = 1000;
    const acc = createDarwinWheelAccumulator({ nowFn: () => now });

    // Non-Darwin controller emits +-120 per wheel event
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 3, deltaX: 0 }, false), { wheelY: -120, wheelX: 0 });
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: -40, deltaX: 5 }, false), { wheelY: 120, wheelX: 120 });

    // Darwin trackpad sub-detent deltas stay buffered on controller (emit 0)
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 20, deltaX: 0 }, true), { wheelY: 0, wheelX: 0 });
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 30, deltaX: 0 }, true), { wheelY: 0, wheelX: 0 });
    // Cumulative 80 * 1.5 = 120 -> emits -120
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 30, deltaX: 0 }, true), { wheelY: -120, wheelX: 0 });

    // Fast flick emits exact multiple of 120 and retains remainder
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: -200, deltaX: 0 }, true), { wheelY: 240, wheelX: 0 });
    // Remainder is 60; adding 40 * 1.5 = 60 -> 120
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: -40, deltaX: 0 }, true), { wheelY: -0 + 120, wheelX: 0 });

    // Idle >200ms resets residual accumulator
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 50, deltaX: 0 }, true), { wheelY: 0, wheelX: 0 });
    now += 300;
    assert.deepEqual(acc.compute({ deltaMode: 0, deltaY: 30, deltaX: 0 }, true), { wheelY: 0, wheelX: 0 });

    // Line mode always produces 120 multiples
    assert.deepEqual(acc.compute({ deltaMode: 1, deltaY: 0.4, deltaX: -2 }, true), { wheelY: -120, wheelX: -240 });
  });
});
