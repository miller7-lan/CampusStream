import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { resolvePythonLaunch } from '../../transport/ipc_bridge.js';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const DESKTOP_DIR = path.join(REPO_ROOT, 'apps', 'windows-desktop');

describe('macOS arm64 DMG packaging and bundled runtime resolution', () => {
  it('electron-builder macOS config targets arm64 dmg with ad-hoc signing and TCC Info.plist keys', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
    const macCfg = require(path.join(DESKTOP_DIR, 'electron-builder.mac.js'));

    assert.equal(pkg.scripts['build:mac'].includes('electron-builder.mac.js'), true);
    assert.equal(macCfg.directories.output, '../../dist/mac');
    assert.equal(macCfg.mac.identity, null);
    assert.equal(macCfg.mac.hardenedRuntime, false);
    assert.equal(macCfg.mac.gatekeeperAssess, false);
    assert.deepEqual(macCfg.mac.target, [{ target: 'dmg', arch: ['arm64'] }]);
    assert.equal(macCfg.dmg.format, 'UDZO');
    assert.equal(macCfg.afterPack, './build/after-pack-mac.cjs');

    const info = macCfg.mac.extendInfo;
    assert.ok(info.NSScreenCaptureUsageDescription?.length > 10);
    assert.ok(info.NSMicrophoneUsageDescription?.length > 10);
    assert.ok(info.NSAccessibilityUsageDescription?.length > 10);
    assert.ok(info.NSLocalNetworkUsageDescription?.length > 10);
    assert.ok(Array.isArray(info.NSBonjourServices));
    assert.ok(info.NSBonjourServices.includes('_campusrdp._udp'));

    const extraTargets = macCfg.extraResources.map((entry) => entry.to);
    assert.ok(extraTargets.includes('core/network/native'));
    assert.ok(extraTargets.includes('core/host-agent/native'));
    assert.ok(extraTargets.includes('core/vendor/ffmpeg/bin'));
    assert.ok(extraTargets.includes('core/vendor/python'));
    const ffmpegEntry = macCfg.extraResources.find((entry) => entry.to === 'core/vendor/ffmpeg/bin');
    assert.equal(ffmpegEntry.from, '../../vendor/ffmpeg-darwin/bin');

    const entitlements = fs.readFileSync(
      path.join(DESKTOP_DIR, 'build', 'entitlements.mac.plist'),
      'utf8'
    );
    assert.match(entitlements, /com\.apple\.security\.cs\.allow-jit/);
    assert.match(entitlements, /com\.apple\.security\.cs\.disable-library-validation/);
    assert.match(entitlements, /com\.apple\.security\.device\.audio-input/);
  });

  it('resolvePythonLaunch prefers bundled vendor/python over .venv and uv', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-py-launch-'));
    try {
      const venvPy = path.join(tmp, '.venv', 'bin', 'python');
      fs.mkdirSync(path.dirname(venvPy), { recursive: true });
      fs.writeFileSync(venvPy, '');

      const venvLaunch = resolvePythonLaunch(tmp, 'stdio', 0, 'darwin');
      assert.equal(venvLaunch.command, venvPy);
      assert.equal(venvLaunch.usesUv, false);
      assert.equal(venvLaunch.isBundled, false);

      const bundledPy = path.join(tmp, 'vendor', 'python', 'bin', 'python3');
      fs.mkdirSync(path.dirname(bundledPy), { recursive: true });
      fs.writeFileSync(bundledPy, '');

      const bundledLaunch = resolvePythonLaunch(tmp, 'tcp', 49000, 'darwin');
      assert.equal(bundledLaunch.command, bundledPy);
      assert.equal(bundledLaunch.usesUv, false);
      assert.equal(bundledLaunch.isBundled, true);
      assert.ok(bundledLaunch.args.includes('--tcp-port'));
      assert.ok(bundledLaunch.args.includes('49000'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('core_paths detects bundled vendor/python and vendor/ffmpeg', () => {
    const { findPythonExecutable, hasBundledFfmpeg } = require(path.join(DESKTOP_DIR, 'core_paths.cjs'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-core-paths-'));
    try {
      assert.equal(findPythonExecutable(tmp, 'darwin'), null);
      assert.equal(hasBundledFfmpeg(tmp, 'darwin'), false);

      const py = path.join(tmp, 'vendor', 'python', 'bin', 'python3');
      const ff = path.join(tmp, 'vendor', 'ffmpeg', 'bin', 'ffmpeg');
      fs.mkdirSync(path.dirname(py), { recursive: true });
      fs.mkdirSync(path.dirname(ff), { recursive: true });
      fs.writeFileSync(py, '');
      fs.writeFileSync(ff, '');

      assert.equal(findPythonExecutable(tmp, 'darwin'), py);
      assert.equal(hasBundledFfmpeg(tmp, 'darwin'), true);

      fs.rmSync(path.join(tmp, 'vendor', 'ffmpeg'), { recursive: true, force: true });
      assert.equal(hasBundledFfmpeg(tmp, 'darwin'), false);
      const ffDarwin = path.join(tmp, 'vendor', 'ffmpeg-darwin', 'bin', 'ffmpeg');
      fs.mkdirSync(path.dirname(ffDarwin), { recursive: true });
      fs.writeFileSync(ffDarwin, '');
      assert.equal(hasBundledFfmpeg(tmp, 'darwin'), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('.gitignore ignores dmg, dist, vendor, SHA256SUMS.txt, and native outputs', () => {
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    for (const pattern of [
      'dist/',
      'vendor/',
      '*.dmg',
      'SHA256SUMS.txt',
      'network/native/darwin_net.node',
      'network/native/win_net_native.node',
      'host-agent/native/system_audio',
    ]) {
      assert.ok(gitignore.includes(pattern), `Missing .gitignore pattern: ${pattern}`);
    }
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'build-mac.sh')));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'bundle-mac-ffmpeg.py')));
  });
});
