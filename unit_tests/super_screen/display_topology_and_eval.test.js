import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { THIRD_PARTY_PROTECTED_RE, Win32DisplayTopologyProvider } from '../../super-screen/display_topology.js';
import { listRunningFfmpegPids, runSuperScreenEvaluation } from '../../super-screen/evaluate_superscreen.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForFile(filePath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text) return JSON.parse(text);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('Win32DisplayTopologyProvider lists live displays and enforces DEFER gates without touching oem165.inf', async () => {
  const provider = new Win32DisplayTopologyProvider({ repoRoot: REPO_ROOT });

  const active = await provider.listDisplays({ includeDetached: false });
  assert.ok(Array.isArray(active) && active.length >= 1, 'Expected at least 1 active display');
  const primary = active.find((d) => d.isPrimary) || active[0];
  assert.match(primary.id, /^\\\\\.\\DISPLAY\d+/i);
  assert.ok(primary.width > 0 && primary.height > 0);
  assert.ok(primary.refreshHz > 0);
  assert.ok(primary.bounds && primary.bounds.width > 0 && primary.bounds.height > 0);
  assert.equal(typeof primary.isThirdPartyProtected, 'boolean');
  assert.equal(typeof primary.isVirtual, 'boolean');

  const allDisplays = await provider.listDisplays({ includeDetached: true });
  assert.ok(allDisplays.length >= active.length);
  const protectedDisplays = allDisplays.filter((d) =>
    THIRD_PARTY_PROTECTED_RE.test(`${d.adapterName ?? ''} ${d.deviceString ?? ''} ${d.name ?? ''}`)
  );
  for (const d of protectedDisplays) {
    assert.equal(d.isThirdPartyProtected, true);
    assert.equal(d.isVirtual, true);
  }

  const metrics = await provider.getHostMetrics();
  assert.equal(typeof metrics.isAdminElevated, 'boolean');
  assert.ok(metrics.ram.totalGiB > 0);
  assert.equal(metrics.iddCx.exists, true);
  assert.equal(metrics.campusVddDriver.installed, false);

  const attachRes = await provider.attachVirtualDisplay(3840, 2160, 120);
  assert.equal(attachRes.supported, false);
  assert.equal(attachRes.decision, 'DEFER');
  assert.ok(attachRes.failedGates.includes('DRIVER_AVAILABILITY'));

  const detachRes = await provider.detachVirtualDisplay('\\\\.\\DISPLAY5');
  assert.equal(detachRes.ok, false);
  assert.equal(detachRes.supported, false);
  assert.equal(detachRes.decision, 'DEFER');
  if (allDisplays.some((d) => d.id.toLowerCase() === '\\\\.\\display5' && d.isThirdPartyProtected)) {
    assert.ok(detachRes.failedGates.includes('THIRD_PARTY_DRIVER_PROTECTED'));
  }

  // Deterministic override: non-protected physical primary + protected virtual display
  const overrideProvider = new Win32DisplayTopologyProvider({
    displaysOverride: [
      {
        id: '\\\\.\\DISPLAY1',
        name: '27M2',
        adapterName: 'NVIDIA GeForce RTX 4060 Laptop GPU',
        width: 2560,
        height: 1440,
        refreshHz: 60,
        isPrimary: true,
        isVirtual: false,
        isThirdPartyProtected: false,
        isAttached: true,
        bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      },
      {
        id: '\\\\.\\DISPLAY5',
        name: 'S2719DGF',
        adapterName: 'GameViewer Virtual Display Adapter',
        width: 2800,
        height: 1840,
        refreshHz: 144,
        isPrimary: false,
        isVirtual: true,
        isThirdPartyProtected: true,
        isAttached: false,
        bounds: { x: 2560, y: 0, width: 2800, height: 1840 },
      },
    ],
    metricsOverride: {
      isAdminElevated: false,
      ram: { totalGiB: 15.8, availableGiB: 6.0, usedPct: 62.0 },
      gpu: { present: true, memoryFreeMiB: 5000 },
      campusVddDriver: { installed: false, driverName: null },
    },
  });
  const overrideActive = await overrideProvider.listDisplays({ includeDetached: false });
  assert.equal(overrideActive.length, 1);
  assert.equal(overrideActive[0].isThirdPartyProtected, false);
  const overrideDetach = await overrideProvider.detachVirtualDisplay('\\\\.\\DISPLAY5');
  assert.equal(overrideDetach.decision, 'DEFER');
  assert.deepEqual(overrideDetach.failedGates, ['THIRD_PARTY_DRIVER_PROTECTED']);

  const selOk = await provider.setActiveStreamDisplay(null);
  assert.equal(selOk.ok, true);
  assert.equal(selOk.displayId, primary.id);

  const selBad = await provider.setActiveStreamDisplay('\\\\.\\DISPLAY99');
  assert.equal(selBad.ok, false);
  assert.equal(selBad.error, 'ERR_DISPLAY_NOT_ATTACHED');

  const selEmpty = await provider.setActiveStreamDisplay('');
  assert.equal(selEmpty.ok, false);
  assert.equal(selEmpty.error, 'ERR_INVALID_DISPLAY_ID');
  const selWs = await provider.setActiveStreamDisplay('   ');
  assert.equal(selWs.ok, false);
  assert.equal(selWs.error, 'ERR_INVALID_DISPLAY_ID');

  const topoRes = await provider.switchTopology('internal', { dryRun: true });
  assert.equal(topoRes.mode, 'internal');
  assert.equal(topoRes.applied, false);
});

test('Win32DisplayTopologyProvider Go/Defer gate logic handles simulated pass & fail snapshots and rejects NaN/non-int inputs', async () => {
  const failProvider = new Win32DisplayTopologyProvider({
    metricsOverride: {
      isAdminElevated: false,
      ram: { totalGiB: 15.8, availableGiB: 2.1, usedPct: 86.7 },
      gpu: { present: true, memoryFreeMiB: 1024 },
      campusVddDriver: { installed: false, driverName: null },
    },
  });
  const failRes = await failProvider.attachVirtualDisplay(2560, 1440, 60);
  assert.equal(failRes.decision, 'DEFER');
  assert.deepEqual(failRes.failedGates, [
    'ADMIN_ELEVATION',
    'FREE_RAM',
    'FREE_VRAM',
    'DRIVER_AVAILABILITY',
  ]);

  const nanProvider = new Win32DisplayTopologyProvider({
    metricsOverride: {
      isAdminElevated: true,
      ram: { totalGiB: 15.8, availableGiB: Number.NaN, usedPct: 50.0 },
      gpu: { present: true, memoryFreeMiB: Number.POSITIVE_INFINITY },
      campusVddDriver: { installed: true, driverName: 'Virtual-Display-Driver' },
    },
  });
  const nanRes = await nanProvider.attachVirtualDisplay(2560, 1440, 60, { dryRun: true });
  assert.equal(nanRes.decision, 'DEFER');
  assert.ok(nanRes.failedGates.includes('FREE_RAM'));
  assert.ok(nanRes.failedGates.includes('FREE_VRAM'));

  await assert.rejects(() => failProvider.attachVirtualDisplay(1920.5, 1080, 60), RangeError);
  await assert.rejects(() => failProvider.attachVirtualDisplay(1920, 1080, 60.5), RangeError);
  await assert.rejects(() => failProvider.attachVirtualDisplay(true, 1080, 60), RangeError);

  const passProvider = new Win32DisplayTopologyProvider({
    metricsOverride: {
      isAdminElevated: true,
      ram: { totalGiB: 15.8, availableGiB: 6.5, usedPct: 58.8 },
      gpu: { present: true, memoryFreeMiB: 5500 },
      campusVddDriver: { installed: true, driverName: 'Virtual-Display-Driver' },
    },
  });
  const passRes = await passProvider.attachVirtualDisplay(2560, 1440, 60, { dryRun: true });
  assert.deepEqual(passRes.failedGates, []);
  assert.equal(passRes.decision, 'DEFER');
});

test('JS timeout handlers kill entire Windows process tree (child + grandchild) with zero orphans', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs_js_tree_kill_'));
  let pidsDisplay = null;
  let pidsEval = null;
  try {
    const scriptsDir = path.join(tmpRoot, '.venv', 'Scripts');
    const superDir = path.join(tmpRoot, 'super-screen');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(superDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(scriptsDir, 'python.exe'));

    const writeFakeScript = (scriptPath, pidFilePath) => {
      const code = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
  windowsHide: true,
  stdio: 'ignore',
});
fs.writeFileSync(${JSON.stringify(pidFilePath)}, JSON.stringify({ childPid: process.pid, grandChildPid: gc.pid }));
setTimeout(() => {}, 30000);
`;
      fs.writeFileSync(scriptPath, code, 'utf8');
    };

    const dispPidFile = path.join(tmpRoot, 'disp_pids.json');
    const evalPidFile = path.join(tmpRoot, 'eval_pids.json');
    writeFakeScript(path.join(superDir, 'display_topology.py'), dispPidFile);
    writeFakeScript(path.join(superDir, 'evaluate_superscreen.py'), evalPidFile);

    const provider = new Win32DisplayTopologyProvider({ repoRoot: tmpRoot, timeoutMs: 450 });
    const dispPromise = provider.listDisplays();
    pidsDisplay = await waitForFile(dispPidFile);
    await assert.rejects(() => dispPromise, /timed out after 450ms/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(pidsDisplay.childPid), false, 'display_topology childPid leaked');
    assert.equal(isPidAlive(pidsDisplay.grandChildPid), false, 'display_topology grandChildPid leaked');

    const evalPromise = runSuperScreenEvaluation({
      repoRoot: tmpRoot,
      timeoutMs: 450,
      outputJson: path.join(tmpRoot, 'out.json'),
      outputMd: path.join(tmpRoot, 'out.md'),
    });
    pidsEval = await waitForFile(evalPidFile);
    await assert.rejects(() => evalPromise, /timed out after 450ms/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(pidsEval.childPid), false, 'evaluate_superscreen childPid leaked');
    assert.equal(isPidAlive(pidsEval.grandChildPid), false, 'evaluate_superscreen grandChildPid leaked');
  } finally {
    for (const bundle of [pidsDisplay, pidsEval]) {
      if (!bundle) continue;
      for (const p of [bundle.grandChildPid, bundle.childPid]) {
        try {
          if (isPidAlive(p)) process.kill(p, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('superscreen_eval_latest.json and docs/SUPER_SCREEN_EVALUATION.md contain measured NVENC data and zero leaked ffmpeg', async () => {
  const jsonPath = path.join(REPO_ROOT, 'super-screen', 'reports', 'superscreen_eval_latest.json');
  const mdPath = path.join(REPO_ROOT, 'docs', 'SUPER_SCREEN_EVALUATION.md');
  assert.ok(fs.existsSync(jsonPath), 'Expected superscreen_eval_latest.json');
  assert.ok(fs.existsSync(mdPath), 'Expected docs/SUPER_SCREEN_EVALUATION.md');

  const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.decision.win32MultiMonitorControl, 'IMPLEMENT');
  assert.ok(['DEFER', 'GO'].includes(report.decision.virtualDisplayDriver));
  assert.equal(report.nvencBenchmarks.lavfiCases.length, 3);
  assert.deepEqual(
    report.nvencBenchmarks.lavfiCases.map((c) => c.id),
    ['1440p60', '4k60', '4k120']
  );
  for (const c of report.nvencBenchmarks.lavfiCases) {
    assert.equal(c.rc, 0);
    assert.ok(c.framesEncoded > 0);
    assert.ok(c.achievedFps > 0);
  }
  assert.equal(report.processAudit.leakedFfmpegCount, 0);
  assert.ok(Array.isArray(report.processAudit.spawnedFfmpegPids) && report.processAudit.spawnedFfmpegPids.length >= 6);
  assert.ok(Array.isArray(report.processAudit.externalBackgroundFfmpegPids));

  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /1440p60/);
  assert.match(md, /4k60/);
  assert.match(md, /4k120/);
  assert.match(md, /oem165\.inf/);

  // listRunningFfmpegPids() is verified as a callable probe returning an array of PIDs;
  // strict global 0-count is asserted serially in test_display_topology_and_eval.py and eval:superscreen
  // because `npm test` runs sibling M3/M4 FFmpeg suites in parallel workers.
  const activeFfmpeg = await listRunningFfmpegPids();
  assert.ok(Array.isArray(activeFfmpeg));
});
