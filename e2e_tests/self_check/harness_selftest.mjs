import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { createBrowserDriver } from '../lib/browser_driver.mjs';
import {
  assertLocalOrLanTarget,
  checkWorkspaceBaseline,
  createAssertHelpers,
  fetchHttps,
  getDefaultIpv4Routes,
  getWindowsAdapters,
  inspectTlsCert,
  parsePairingUri,
} from '../lib/env_probes.mjs';
import { createProcessManager, isPidAlive } from '../lib/process_manager.mjs';
import {
  createProtocolClient,
  decodeAudioPacket,
  decodeMediaPacket,
  decodeVideoPacket,
  encodeAudioPacket,
  encodeVideoPacket,
} from '../lib/protocol_client.mjs';
import {
  buildSummary,
  classifyError,
  ERROR_CODES,
  HarnessError,
  writeReports,
} from '../lib/report_writer.mjs';
import {
  checkCoverageGate,
  computeCoverageReport,
  discoverTests,
  VALID_FEATURES,
} from '../lib/test_registry.mjs';

async function runGroup(name, fn) {
  const started = Date.now();
  try {
    const details = await fn();
    const durationMs = Date.now() - started;
    console.log(`[SELF-CHECK PASS] ${name} (${durationMs}ms)`);
    return { name, ok: true, durationMs, details: details ?? null };
  } catch (err) {
    const durationMs = Date.now() - started;
    console.error(`[SELF-CHECK FAIL] ${name} (${durationMs}ms): ${err.message}`);
    return {
      name,
      ok: false,
      durationMs,
      error: err.message,
      errorName: err?.name || 'Error',
      errorCode: classifyError(err),
      stack: err.stack,
    };
  }
}

export async function runSelfCheck({
  requireFullCoverage = false,
  workspaceRoot,
  parentWorkspaceRoot,
  e2eRoot,
  outDir = null,
  format = 'both',
} = {}) {
  const startedDate = new Date();
  const runnerPath = path.join(e2eRoot, 'runner.mjs');
  const tiersDir = path.join(e2eRoot, 'tiers');
  const checks = [];

  // 1. CLI Contract Probe
  checks.push(
    await runGroup('1. CLI Contract Probe', async () => {
      const proc = createProcessManager();
      try {
        const helpRes = await proc.runCli(process.execPath, [runnerPath, '--help'], { cwd: e2eRoot });
        assert.equal(helpRes.exitCode, 0, '--help must exit 0');
        assert.match(helpRes.stdout, /CampusStream E2E Test Runner/);

        const listRes = await proc.runCli(process.execPath, [runnerPath, '--list'], { cwd: e2eRoot });
        assert.equal(listRes.exitCode, 0, '--list must exit 0');

        const noTierRes = await proc.runCli(process.execPath, [runnerPath], { cwd: e2eRoot });
        assert.equal(noTierRes.exitCode, 2, 'missing --tier must exit 2');

        const badTierRes = await proc.runCli(process.execPath, [runnerPath, '--tier', 'bogus'], { cwd: e2eRoot });
        assert.equal(badTierRes.exitCode, 2, '--tier bogus must exit 2');

        const unknownFlagRes = await proc.runCli(process.execPath, [runnerPath, '--unknown-flag'], { cwd: e2eRoot });
        assert.equal(unknownFlagRes.exitCode, 2, 'unknown flag must exit 2');

        const badFeatureRes = await proc.runCli(
          process.execPath,
          [runnerPath, '--tier', '1', '--feature', 'F9.9'],
          { cwd: e2eRoot }
        );
        assert.equal(badFeatureRes.exitCode, 2, 'unknown feature must exit 2');

        const badTimeoutRes = await proc.runCli(
          process.execPath,
          [runnerPath, '--tier', '1', '--timeout-ms', '-10'],
          { cwd: e2eRoot }
        );
        assert.equal(badTimeoutRes.exitCode, 2, 'non-positive timeout-ms must exit 2');

        const overflowTimeoutRes = await proc.runCli(
          process.execPath,
          [runnerPath, '--tier', '1', '--timeout-ms', '3000000000'],
          { cwd: e2eRoot }
        );
        assert.equal(overflowTimeoutRes.exitCode, 2, 'timeout-ms > 2147483647 must exit 2');

        return { verifiedFlags: ['--help', '--list', 'no-args', '--tier', '--unknown-flag', '--feature', '--timeout-ms'] };
      } finally {
        await proc.stopAll();
      }
    })
  );

  // 2. Schema & Registry Probe
  checks.push(
    await runGroup('2. Schema & Registry Probe', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-reg-'));
      try {
        const validDir = path.join(tmpRoot, 'valid');
        fs.mkdirSync(validDir, { recursive: true });
        fs.writeFileSync(
          path.join(validDir, 'b.test.mjs'),
          `export const tests = [{ id: 'T2-F2.1-02', tier: 2, features: ['F2.1'], title: 'Second', description: 'Desc', run: async () => {} }];\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(validDir, 'a.test.mjs'),
          `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 'First', description: 'Desc', timeoutMs: 5000, run: async () => {} }];\n`,
          'utf8'
        );

        const okDiscovered = await discoverTests({ tiersDir: validDir, cacheBust: true });
        assert.deepEqual(
          okDiscovered.tests.map((t) => t.id),
          ['T1-F2.1-01', 'T2-F2.1-02'],
          'Tests must sort deterministically by (tier, id)'
        );
        assert.equal(okDiscovered.coverage.byFeature['F2.1'].tier1, 1);
        assert.equal(okDiscovered.coverage.byFeature['F2.1'].tier2, 1);

        const emptyGate = checkCoverageGate(okDiscovered.coverage);
        assert.equal(emptyGate.ok, false, 'Coverage gate must fail when counts < minimum');

        // Synthetic full coverage check
        const synthetic = [];
        for (const f of VALID_FEATURES) {
          for (let i = 1; i <= 5; i += 1) {
            synthetic.push({ tier: 1, features: [f] });
            synthetic.push({ tier: 2, features: [f] });
          }
          synthetic.push({ tier: 3, features: [f] });
        }
        for (let i = 0; i < 10; i += 1) {
          const slice = i === 9 ? VALID_FEATURES.slice(18) : VALID_FEATURES.slice(i * 2, i * 2 + 2);
          synthetic.push({ tier: 4, features: slice });
        }
        const fullGate = checkCoverageGate(computeCoverageReport(synthetic));
        assert.equal(fullGate.ok, true, 'Synthetic full coverage matrix must pass gate');

        const badCases = [
          {
            name: 'bad-id-regex',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'BAD-01', tier: 1, features: ['F2.1'], title: 't', description: 'd', run: () => {} }];`,
            },
          },
          {
            name: 'tier-prefix-mismatch',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T2-F2.1-01', tier: 1, features: ['F2.1'], title: 't', description: 'd', run: () => {} }];`,
            },
          },
          {
            name: 'duplicate-id',
            files: {
              'x1.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 't1', description: 'd', run: () => {} }];`,
              'x2.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 't2', description: 'd', run: () => {} }];`,
            },
          },
          {
            name: 'invalid-tier',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 5, features: ['F2.1'], title: 't', description: 'd', run: () => {} }];`,
            },
          },
          {
            name: 'unknown-feature',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T1-F1.11-01', tier: 1, features: ['F1.11'], title: 't', description: 'd', run: () => {} }];`,
            },
          },
          {
            name: 'non-positive-timeout',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 't', description: 'd', timeoutMs: 0, run: () => {} }];`,
            },
          },
          {
            name: 'overflow-timeout',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 't', description: 'd', timeoutMs: 2147483648, run: () => {} }];`,
            },
          },
          {
            name: 'non-function-run',
            files: {
              'x.test.mjs': `export const tests = [{ id: 'T1-F2.1-01', tier: 1, features: ['F2.1'], title: 't', description: 'd', run: 'nope' }];`,
            },
          },
        ];

        for (const bc of badCases) {
          const dir = path.join(tmpRoot, bc.name);
          fs.mkdirSync(dir, { recursive: true });
          for (const [fn, code] of Object.entries(bc.files)) {
            fs.writeFileSync(path.join(dir, fn), code, 'utf8');
          }
          await assert.rejects(
            () => discoverTests({ tiersDir: dir, cacheBust: true }),
            (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED,
            `Expected schema rejection for ${bc.name}`
          );
        }

        return { rejectedBadSchemas: badCases.length };
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    })
  );

  // 3. Report Writer Probe
  checks.push(
    await runGroup('3. Report Writer Probe', async () => {
      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-rep-'));
      try {
        const mockResults = [
          {
            id: 'T1-F2.1-01',
            tier: 1,
            features: ['F2.1'],
            title: 'Sample pass',
            status: 'passed',
            errorCode: null,
            durationMs: 12,
            metrics: { rttUs: 450n },
            notes: 'ok',
            error: null,
          },
          {
            id: 'T1-F2.2-01',
            tier: 1,
            features: ['F2.2'],
            title: 'Missing entrypoint',
            status: 'failed',
            errorCode: ERROR_CODES.MISSING_ENTRYPOINT,
            durationMs: 3,
            metrics: null,
            notes: null,
            error: { name: 'HarnessError', message: 'missing file', code: ERROR_CODES.MISSING_ENTRYPOINT },
          },
          {
            id: 'T2-F2.3-01',
            tier: 2,
            features: ['F2.3'],
            title: 'Unavailable target',
            status: 'failed',
            errorCode: ERROR_CODES.TARGET_UNAVAILABLE,
            durationMs: 5,
            metrics: null,
            notes: null,
            error: { name: 'HarnessError', message: 'ECONNREFUSED', code: ERROR_CODES.TARGET_UNAVAILABLE },
          },
          {
            id: 'T3-F1.5-01',
            tier: 3,
            features: ['F1.5'],
            title: 'Assertion fail',
            status: 'failed',
            errorCode: ERROR_CODES.ASSERTION_FAILED,
            durationMs: 7,
            metrics: null,
            notes: null,
            error: { name: 'AssertionError', message: 'mismatch', code: ERROR_CODES.ASSERTION_FAILED },
          },
          {
            id: 'T4-F1.12-01',
            tier: 4,
            features: ['F1.12'],
            title: 'Timeout fail',
            status: 'failed',
            errorCode: ERROR_CODES.TIMEOUT,
            durationMs: 100,
            metrics: null,
            notes: null,
            error: { name: 'HarnessError', message: 'timed out', code: ERROR_CODES.TIMEOUT },
          },
          {
            id: 'T1-F2.1-02',
            tier: 1,
            features: ['F2.1'],
            title: 'CR\rHere and \\|Pipe\n## BadTitle',
            status: 'failed',
            errorCode: ERROR_CODES.ASSERTION_FAILED,
            durationMs: 4,
            metrics: null,
            notes: null,
            error: {
              name: 'HarnessError',
              message: 'Boom\r\n## Injected Heading',
              code: ERROR_CODES.ASSERTION_FAILED,
              details: { x: '`break`' },
              stack: 'Error: boom\n```\n## InsideFence\n```',
            },
          },
        ];

        const coverage = computeCoverageReport(mockResults);
        const summary = buildSummary(mockResults, coverage);
        const { jsonPath, mdPath } = writeReports({
          outDir: tmpOut,
          format: 'both',
          reportData: {
            runId: 'selftest-run',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 127,
            workspaceRoot,
            filters: { tier: 'all' },
            summary,
            results: mockResults,
          },
        });

        assert.ok(fs.existsSync(jsonPath), 'results.json must be written');
        assert.ok(fs.existsSync(mdPath), 'results.md must be written');

        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        assert.equal(parsed.schemaVersion, 1);
        assert.equal(parsed.summary.total, 6);
        assert.equal(parsed.summary.passed, 1);
        assert.equal(parsed.summary.failed, 5);
        assert.equal(parsed.summary.byErrorCode[ERROR_CODES.MISSING_ENTRYPOINT], 1);
        assert.equal(parsed.summary.byErrorCode[ERROR_CODES.TARGET_UNAVAILABLE], 1);
        assert.equal(parsed.summary.byErrorCode[ERROR_CODES.ASSERTION_FAILED], 2);
        assert.equal(parsed.summary.byErrorCode[ERROR_CODES.TIMEOUT], 1);
        assert.equal(parsed.results[0].metrics.rttUs, '450', 'BigInt metric must serialize cleanly');
        assert.equal(parsed.results[5].title, 'CR\rHere and \\|Pipe\n## BadTitle');

        const mdText = fs.readFileSync(mdPath, 'utf8');
        assert.match(mdText, /## Summary KPIs/);
        assert.match(mdText, /## Tier Breakdown/);
        assert.match(mdText, /## Error Code Breakdown/);
        assert.match(mdText, /## Failures & Diagnostics/);
        assert.equal(mdText.includes('\r'), false, 'Markdown report must normalize lone CR');
        assert.equal(/^## Injected Heading/m.test(mdText), false, 'Injected heading must be sanitized');
        assert.equal(/^## BadTitle/m.test(mdText), false, 'Injected title heading must be sanitized');
        assert.ok(mdText.includes('CR Here and \\\\\\|Pipe ## BadTitle'), 'Backslash-pipe must be safely escaped');
        assert.ok(mdText.includes('````text\nError: boom\n```\n## InsideFence\n```\n````'), 'Dynamic 4-backtick fence must wrap triple-backtick stack');
        assert.ok(mdText.includes('``{"x":"`break`"}``'), 'Inline code span must safely wrap backticks in details');

        // Circular metrics/details & undefined-stringifying details must serialize cleanly
        const circMetrics = { shared: { ok: true } };
        circMetrics.dup = circMetrics.shared;
        circMetrics.self = circMetrics;
        const circDetails = { note: 'loop' };
        circDetails.self = circDetails;
        const circResults = [
          {
            id: 'T1-F2.1-03',
            tier: 1,
            features: ['F2.1'],
            title: 'Circular metrics',
            status: 'passed',
            errorCode: null,
            durationMs: 1,
            metrics: circMetrics,
            notes: null,
            error: null,
          },
          {
            id: 'T1-F2.1-04',
            tier: 1,
            features: ['F2.1'],
            title: 'Circular details',
            status: 'failed',
            errorCode: ERROR_CODES.ASSERTION_FAILED,
            durationMs: 1,
            metrics: null,
            notes: null,
            error: { name: 'HarnessError', message: 'circ', code: ERROR_CODES.ASSERTION_FAILED, details: circDetails },
          },
          {
            id: 'T1-F2.1-05',
            tier: 1,
            features: ['F2.1'],
            title: 'Undefined details JSON',
            status: 'failed',
            errorCode: ERROR_CODES.ASSERTION_FAILED,
            durationMs: 1,
            metrics: null,
            notes: null,
            error: { name: 'HarnessError', message: 'undef details', code: ERROR_CODES.ASSERTION_FAILED, details: () => {} },
          },
        ];
        const circOut = path.join(tmpOut, 'circ');
        const circWritten = writeReports({
          outDir: circOut,
          format: 'both',
          reportData: {
            runId: 'selftest-circ',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 5,
            workspaceRoot,
            filters: { tier: 'all' },
            summary: buildSummary(circResults, computeCoverageReport(circResults)),
            results: circResults,
          },
        });
        const circParsed = JSON.parse(fs.readFileSync(circWritten.jsonPath, 'utf8'));
        assert.equal(circParsed.results[0].metrics.self, '[Circular]');
        assert.deepEqual(circParsed.results[0].metrics.dup, { ok: true }, 'Shared non-circular ref must not be marked [Circular]');
        assert.equal(circParsed.results[1].error.details.self, '[Circular]');
        const circMd = fs.readFileSync(circWritten.mdPath, 'utf8');
        assert.ok(circMd.includes('"self":"[Circular]"'));
        assert.equal(circMd.includes('- **Details**: ``'), false, 'Undefined-stringifying details must not emit empty Details span');

        return { total: parsed.summary.total, failed: parsed.summary.failed };
      } finally {
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
    })
  );

  // 4. Process Manager Timeout & Tree-Kill Probe
  checks.push(
    await runGroup('4. Process Manager Timeout & Tree-Kill Probe', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crd-e2e-proc-'));
      const proc = createProcessManager();
      let pm2 = null;
      try {
        await assert.rejects(
          () => proc.runCli(process.execPath, ['-e', 'process.exit(0)'], { checkExistsPath: path.join(tmpDir, 'missing.js') }),
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.MISSING_ENTRYPOINT
        );

        const spawnerScript = path.join(tmpDir, 'tree_spawner.mjs');
        fs.writeFileSync(
          spawnerScript,
          `import { spawn } from 'node:child_process';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
console.log('READY:' + grand.pid);
setTimeout(() => {}, 60000);
`,
          'utf8'
        );

        const handle = await proc.spawnManaged(process.execPath, [spawnerScript], {
          cwd: tmpDir,
          checkExistsPath: spawnerScript,
          readyPattern: /READY:(\d+)/,
          readyTimeoutMs: 5000,
        });
        const match = /READY:(\d+)/.exec(handle.getStdout());
        assert.ok(match, 'Managed process must emit READY:<grandchildPid>');
        const childPid = handle.pid;
        const grandchildPid = Number(match[1]);
        assert.ok(isPidAlive(childPid), 'Child process must be alive prior to stop');
        assert.ok(isPidAlive(grandchildPid), 'Grandchild process must be alive prior to stop');

        await proc.stopManaged(handle, 200);
        assert.equal(isPidAlive(childPid), false, 'Child process must be dead after stopManaged');
        assert.equal(isPidAlive(grandchildPid), false, 'Grandchild process must be dead after stopManaged');

        // Also test runCli timeout kills child & grandchild
        const pidFile = path.join(tmpDir, 'grandchild.pid');
        const timeoutScript = path.join(tmpDir, 'timeout_spawner.mjs');
        fs.writeFileSync(
          timeoutScript,
          `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
setTimeout(() => {}, 60000);
`,
          'utf8'
        );

        await assert.rejects(
          () => proc.runCli(process.execPath, [timeoutScript], { cwd: tmpDir, timeoutMs: 350 }),
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.TIMEOUT
        );

        if (fs.existsSync(pidFile)) {
          const gPid2 = Number(fs.readFileSync(pidFile, 'utf8').trim());
          assert.equal(isPidAlive(gPid2), false, 'Grandchild from timed-out runCli must be terminated');
        }

        // Fast-exit write EOF stdin safety (runCli + spawnManaged.sendStdin)
        const fastCliRes = await proc.runCli(process.execPath, ['-e', 'process.exit(0)'], {
          input: 'X'.repeat(4 * 1024 * 1024),
          timeoutMs: 3000,
        });
        assert.equal(fastCliRes.exitCode, 0, 'runCli fast-exit with large stdin must not crash runner');

        const fastManaged = await proc.spawnManaged(process.execPath, ['-e', 'process.exit(0)']);
        fastManaged.sendStdin('Y'.repeat(2 * 1024 * 1024));
        await new Promise((r) => setTimeout(r, 100));
        await proc.stopManaged(fastManaged, 100);

        // spawnManaged ENOENT without checkExistsPath -> MISSING_ENTRYPOINT
        await assert.rejects(
          () => proc.spawnManaged('nonexistent_binary_selftest_99999.exe', []),
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.MISSING_ENTRYPOINT
        );
        await assert.rejects(
          () =>
            proc.spawnManaged('nonexistent_binary_selftest_99999.exe', [], {
              readyPattern: /READY/,
              readyTimeoutMs: 1000,
            }),
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.MISSING_ENTRYPOINT
        );

        // waitForOutput with /g regex must not suffer from stateful lastIndex
        const gHandle = await proc.spawnManaged(
          process.execPath,
          ['-e', 'console.log("HELLO_1"); setTimeout(() => console.log("HELLO_2"), 50); setTimeout(() => {}, 5000);']
        );
        const gRegex = /HELLO_\d/g;
        const m1 = await gHandle.waitForOutput(gRegex, 2000);
        const m2 = await gHandle.waitForOutput(gRegex, 2000);
        assert.equal(m1[0], 'HELLO_1');
        assert.equal(m2[0], 'HELLO_1');
        await proc.stopManaged(gHandle, 100);

        // runCli cleanup on proc.stopAll() (simulating outer runner test timeout)
        const stopAllPidsFile = path.join(tmpDir, 'stopall_pids.json');
        const stopAllScript = path.join(tmpDir, 'stopall_sleeper.mjs');
        fs.writeFileSync(
          stopAllScript,
          `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(stopAllPidsFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
setInterval(() => {}, 1000);
`,
          'utf8'
        );
        pm2 = createProcessManager();
        const cliPromise = pm2.runCli(process.execPath, [stopAllScript], { cwd: tmpDir, timeoutMs: 15000 }).catch((e) => e);
        const pidDeadline = Date.now() + 4000;
        while (!fs.existsSync(stopAllPidsFile) && Date.now() < pidDeadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.ok(fs.existsSync(stopAllPidsFile), 'Expected runCli sleeper to record PIDs');
        const { childPid: runChildPid, grandPid: runGrandPid } = JSON.parse(fs.readFileSync(stopAllPidsFile, 'utf8'));
        assert.ok(isPidAlive(runChildPid), 'runCli child must be alive before stopAll');
        assert.ok(isPidAlive(runGrandPid), 'runCli grandchild must be alive before stopAll');
        await pm2.stopAll();
        const settledErr = await cliPromise;
        assert.ok(settledErr instanceof HarnessError && settledErr.code === ERROR_CODES.TIMEOUT);
        assert.equal(isPidAlive(runChildPid), false, 'runCli child must be killed by stopAll');
        assert.equal(isPidAlive(runGrandPid), false, 'runCli grandchild must be killed by stopAll');

        return { childPid, grandchildPid };
      } finally {
        if (pm2) {
          await pm2.stopAll();
        }
        await proc.stopAll();
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    })
  );

  // 5. Browser Driver Real Launch Probe
  checks.push(
    await runGroup('5. Browser Driver Real Launch Probe', async () => {
      const driver = createBrowserDriver();
      const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;touch-action:none;">
  <div id="pad" style="width:390px;height:600px;background:#112233;"></div>
  <textarea id="ime-box" style="width:200px;height:40px;"></textarea>
  <script>
    window.__events = { taps: 0, swipes: 0, maxTouches: 0, pinchEvents: 0, imeEvents: [], value: '' };
    const pad = document.getElementById('pad');
    pad.addEventListener('touchstart', (e) => {
      window.__events.maxTouches = Math.max(window.__events.maxTouches, e.touches.length);
      if (e.touches.length === 1) window.__events.taps += 1;
      if (e.touches.length === 2) window.__events.pinchEvents += 1;
    }, { passive: true });
    pad.addEventListener('touchmove', (e) => {
      window.__events.maxTouches = Math.max(window.__events.maxTouches, e.touches.length);
      if (e.touches.length === 1) window.__events.swipes += 1;
      if (e.touches.length === 2) window.__events.pinchEvents += 1;
    }, { passive: true });
    const box = document.getElementById('ime-box');
    for (const evName of ['compositionstart', 'compositionupdate', 'compositionend', 'input']) {
      box.addEventListener(evName, () => {
        window.__events.imeEvents.push(evName);
        window.__events.value = box.value;
      });
    }
  </script>
</body>
</html>`;

      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/`;

      try {
        const desktop = await driver.openDesktopClient(url);
        const desktopInfo = await desktop.page.evaluate(async () => {
          const hasWebCodecs = typeof VideoDecoder !== 'undefined';
          let h264Supported = false;
          if (hasWebCodecs) {
            try {
              const res = await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01E' });
              h264Supported = Boolean(res?.supported);
            } catch {
              h264Supported = false;
            }
          }
          return {
            hasWebCodecs,
            h264Supported,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
          };
        });
        assert.equal(desktopInfo.innerWidth, 1280);
        assert.equal(desktopInfo.hasWebCodecs, true, 'WebCodecs VideoDecoder must exist in localhost secure context');
        assert.equal(desktop.errors.length, 0, 'Desktop client pageerror list must be empty');
        await desktop.close();

        const mobile = await driver.openMobilePwa(url);
        await driver.touchTap(mobile, 100, 120);
        await driver.touchSwipe(mobile, 80, 200, 260, 220, 6);
        await driver.pinchZoom(mobile, 195, 300, 60, 160, 6);
        await mobile.page.click('#ime-box');
        await driver.typeText(mobile, 'Hello', { useIme: false });
        await driver.typeText(mobile, '校园', { useIme: true });

        const ev = await mobile.page.evaluate(() => ({
          events: window.__events,
          boxValue: document.getElementById('ime-box').value,
          innerWidth: window.innerWidth,
        }));

        assert.equal(ev.innerWidth, 390);
        assert.ok(ev.events.taps >= 1, 'Expected touchTap to trigger touchstart');
        assert.ok(ev.events.swipes >= 1, 'Expected touchSwipe to trigger touchmove');
        assert.equal(ev.events.maxTouches, 2, 'Expected 2-finger pinchZoom to report touches.length === 2');
        assert.ok(ev.events.pinchEvents >= 2, 'Expected multiple 2-finger pinch events');
        assert.ok(ev.boxValue.includes('Hello'), `Expected typed ASCII in box, got "${ev.boxValue}"`);
        assert.ok(ev.boxValue.includes('校园'), `Expected IME text in box, got "${ev.boxValue}"`);
        assert.equal(mobile.errors.length, 0, 'Mobile PWA pageerror list must be empty');
        await mobile.close();

        // Failed post-launch init (e.g. deviceScaleFactor: -1) must close spawned browser and leave 0 orphaned processes
        const leakMarker = `--crd-selftest-leak-${Date.now()}-${process.pid}`;
        await assert.rejects(
          () =>
            driver.launchEdgeOrChrome({
              preferred: 'auto',
              headless: true,
              deviceScaleFactor: -1,
              extraArgs: [leakMarker],
            }),
          (err) => Boolean(err)
        );
        await driver.closeAll();

        if (process.platform === 'win32') {
          const psScript =
            '$m = $env:CRD_LEAK_MARKER; ' +
            '$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($m) } | Select-Object -ExpandProperty ProcessId); ' +
            '$procs | ConvertTo-Json -Compress';
          const rawPids = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', psScript],
            {
              windowsHide: true,
              encoding: 'utf8',
              timeout: 8000,
              env: { ...process.env, CRD_LEAK_MARKER: leakMarker },
            }
          ).trim();
          const parsedPids = !rawPids ? [] : JSON.parse(rawPids);
          const leakedPids = Array.isArray(parsedPids) ? parsedPids : [parsedPids];
          for (const pid of leakedPids) {
            try {
              execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
                timeout: 3000,
              });
            } catch {
              // ignore
            }
          }
          assert.equal(
            leakedPids.length,
            0,
            `Failed launchEdgeOrChrome leaked browser processes: ${JSON.stringify(leakedPids)}`
          );
        }

        return {
          browserChannel: mobile.browserInfo.channel,
          executablePath: mobile.browserInfo.executablePath,
          hasWebCodecs: desktopInfo.hasWebCodecs,
          h264Supported: desktopInfo.h264Supported,
          maxTouchesObserved: ev.events.maxTouches,
        };
      } finally {
        await driver.closeAll();
        await new Promise((resolve) => server.close(resolve));
      }
    })
  );

  // 6. Protocol Client Codec & Loopback Transport Probe
  checks.push(
    await runGroup('6. Protocol Client Codec & Loopback Transport Probe', async () => {
      const proto = createProtocolClient();
      const nal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
      const tCap = 0x1_0000_0000n + 123456n; // > 2^32
      const tEnc = tCap + 1500n;
      const tSend = tEnc + 200n;

      // 32-byte H.264 video packet
      const v32Buf = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 42,
          width: 1920,
          height: 1080,
          fps: 60,
          presetIdx: 1,
          tCapUs: tCap,
          tEncUs: tEnc,
          payload: nal,
        },
        { headerSize: 32 }
      );
      assert.equal(v32Buf.length, 32 + nal.length);
      const v32Dec = decodeVideoPacket(v32Buf, { headerSize: 'auto' });
      assert.equal(v32Dec.headerBytes, 32);
      assert.equal(v32Dec.isKeyframe, true);
      assert.equal(v32Dec.codec, 'h264');
      assert.equal(v32Dec.seq, 42);
      assert.equal(v32Dec.tCapUs, tCap);
      assert.equal(v32Dec.tEncUs, tEnc);
      assert.equal(v32Dec.tSendUs, null);
      assert.deepEqual(v32Dec.payload, nal);

      // 40-byte HEVC video packet
      const v40Buf = encodeVideoPacket(
        {
          isKeyframe: false,
          codec: 'hevc',
          seq: 43,
          width: 2560,
          height: 1440,
          fps: 120,
          presetIdx: 3,
          tCapUs: tCap,
          tEncUs: tEnc,
          tSendUs: tSend,
          payload: nal,
        },
        { headerSize: 40 }
      );
      assert.equal(v40Buf.length, 40 + nal.length);
      const v40Dec = decodeVideoPacket(v40Buf, { headerSize: 'auto' });
      assert.equal(v40Dec.headerBytes, 40);
      assert.equal(v40Dec.isKeyframe, false);
      assert.equal(v40Dec.codec, 'hevc');
      assert.equal(v40Dec.tSendUs, tSend);
      assert.deepEqual(v40Dec.payload, nal);

      // Prefixed & Unprefixed Audio Packets
      const pcmSample = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
      const aPrefBuf = encodeAudioPacket({ seq: 7, codec: 'opus', tCapUs: tCap, payload: pcmSample }, { prefixed: true });
      const aPrefDec = decodeAudioPacket(aPrefBuf, { prefixed: 'auto' });
      assert.equal(aPrefDec.prefixed, true);
      assert.equal(aPrefDec.headerBytes, 16);
      assert.equal(aPrefDec.codecName, 'opus');
      assert.equal(aPrefDec.tCapUs, tCap);
      assert.deepEqual(aPrefDec.payload, pcmSample);

      const aRawBuf = encodeAudioPacket({ seq: 8, codec: 'pcm', tCapUs: tCap, payload: pcmSample }, { prefixed: false });
      const aRawDec = decodeAudioPacket(aRawBuf, { prefixed: 'auto' });
      assert.equal(aRawDec.prefixed, false);
      assert.equal(aRawDec.headerBytes, 13);
      assert.equal(aRawDec.codecName, 'pcm');
      assert.deepEqual(aRawDec.payload, pcmSample);

      // Truncated / bad magic rejection
      assert.throws(() => decodeVideoPacket(Buffer.alloc(10)), HarnessError);
      assert.throws(() => decodeMediaPacket(Buffer.from('BAD!')), HarnessError);

      // CR\x02 codec=99 must be rejected under prefixed: 'auto' (not fall back to unprefixed)
      const badPrefixedAudio = encodeAudioPacket(
        { seq: 256, codec: 1, tCapUs: 12345n, payload: Buffer.from([9, 8, 7]) },
        { prefixed: true }
      );
      badPrefixedAudio[7] = 99;
      assert.throws(
        () => decodeAudioPacket(badPrefixedAudio, { prefixed: 'auto' }),
        (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED && /Invalid audio codec id: 99/.test(err.message)
      );

      // decodeVideoPacket 'auto' with tSendUs=16_777_216n (starts with 00 00 00 01) + Annex-B payload -> 40B
      const ambig40Buf = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 88,
          width: 1280,
          height: 720,
          fps: 60,
          presetIdx: 0,
          tCapUs: 16_775_000n,
          tEncUs: 16_776_000n,
          tSendUs: 16_777_216n,
          payload: nal,
        },
        { headerSize: 40 }
      );
      const ambig40Dec = decodeVideoPacket(ambig40Buf, { headerSize: 'auto' });
      assert.equal(ambig40Dec.headerBytes, 40);
      assert.equal(ambig40Dec.tSendUs, 16_777_216n);

      // decodeVideoPacket 'auto' with non-Annex-B payload + plausible non-Annex-B tSendUs -> 40B
      const nonAnnex40Buf = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 881,
          width: 1280,
          height: 720,
          fps: 60,
          presetIdx: 0,
          tCapUs: 16_775_000n,
          tEncUs: 16_776_000n,
          tSendUs: 16_777_000n,
          payload: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
        },
        { headerSize: 40 }
      );
      const nonAnnex40Dec = decodeVideoPacket(nonAnnex40Buf, { headerSize: 'auto' });
      assert.equal(nonAnnex40Dec.headerBytes, 40);
      assert.equal(nonAnnex40Dec.tSendUs, 16_777_000n);

      // decodeVideoPacket 'auto' 32B Annex-B@32 (absent@40) with payload bytes 32..39 in [tEncUs, tEncUs+60s) -> must stay 32B
      const annexB32LowUpPayload = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0x65, 0x88]);
      const annexB32LowUpBuf = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 882,
          width: 1280,
          height: 720,
          fps: 60,
          presetIdx: 0,
          tCapUs: 16_775_000n,
          tEncUs: 16_776_000n,
          payload: annexB32LowUpPayload,
        },
        { headerSize: 32 }
      );
      const annexB32LowUpDec = decodeVideoPacket(annexB32LowUpBuf, { headerSize: 'auto' });
      assert.equal(annexB32LowUpDec.headerBytes, 32);
      assert.equal(annexB32LowUpDec.tSendUs, null);
      assert.deepEqual(annexB32LowUpDec.payload, annexB32LowUpPayload);

      // decodeVideoPacket 'auto' with tSendUs=0n + Annex-B payload
      const zeroSend40Buf = encodeVideoPacket(
        {
          isKeyframe: true,
          codec: 'h264',
          seq: 89,
          width: 1280,
          height: 720,
          fps: 60,
          presetIdx: 0,
          tCapUs: 1000n,
          tEncUs: 1500n,
          tSendUs: 0n,
          payload: nal,
        },
        { headerSize: 40 }
      );
      const zeroSend40Dec = decodeVideoPacket(zeroSend40Buf, { headerSize: 'auto' });
      assert.equal(zeroSend40Dec.headerBytes, 40);
      assert.equal(zeroSend40Dec.tSendUs, 0n);

      // External probe rejection (sync + Promise-consistent async)
      assert.throws(() => assertLocalOrLanTarget('https://8.8.8.8/'), HarnessError);
      assert.throws(() => assertLocalOrLanTarget('https://example.com/'), HarnessError);
      const wssRejectPromise = proto.connectWss('wss://1.1.1.1:443');
      assert.ok(wssRejectPromise && typeof wssRejectPromise.then === 'function', 'connectWss must return Promise on local/LAN rejection');
      await assert.rejects(
        wssRejectPromise,
        (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED
      );
      await assert.rejects(
        proto.udpProbe({ targetIp: '8.8.8.8', targetPort: 9999 }),
        (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED
      );

      // Ephemeral WSS + UDP loopback servers
      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await new Promise((resolve) => wss.once('listening', resolve));
      const wsPort = wss.address().port;

      wss.on('connection', (sock) => {
        sock.send(JSON.stringify({ type: 'welcome', early: true }));
        sock.on('message', (msg, isBinary) => {
          if (isBinary) return;
          const req = JSON.parse(msg.toString('utf8'));
          if (req.type === 'clock_ping') {
            const hostNow = proto.nowUs();
            // Inject one malformed clock_pong with non-numeric clientSendUs before valid reply
            sock.send(JSON.stringify({ type: 'clock_pong', clientSendUs: 'abc', hostRecvUs: 1, hostSendUs: 2 }));
            sock.send(
              JSON.stringify({
                type: 'clock_pong',
                clientSendUs: req.clientSendUs,
                hostRecvUs: Number(hostNow),
                hostSendUs: Number(hostNow + 5n),
              })
            );
          } else if (req.type === 'send_media') {
            sock.send(v40Buf, { binary: true });
            sock.send(aPrefBuf, { binary: true });
          } else if (req.type === 'send_bad_then_good') {
            const v77 = encodeVideoPacket(
              { isKeyframe: true, codec: 'h264', seq: 77, width: 1280, height: 720, fps: 60, presetIdx: 0, tCapUs: tCap, tEncUs: tEnc, tSendUs: tSend, payload: nal },
              { headerSize: 40 }
            );
            sock.send(Buffer.from([0xff, 0xff, 0xff, 0xff]), { binary: true });
            sock.send(v77, { binary: true });
          } else if (req.type === 'send_bad_then_good_json') {
            sock.send('{not-json');
            sock.send(JSON.stringify({ type: 'pong', seq: 77 }));
          } else if (req.type === 'send_video_seqs') {
            for (const seqVal of req.seqs || []) {
              const pktBuf = encodeVideoPacket(
                { isKeyframe: true, codec: 'h264', seq: seqVal, width: 1280, height: 720, fps: 60, presetIdx: 0, tCapUs: tCap, tEncUs: tEnc, tSendUs: tSend, payload: nal },
                { headerSize: 40 }
              );
              sock.send(pktBuf, { binary: true });
            }
          }
        });
      });

      const udpServer = dgram.createSocket('udp4');
      await new Promise((resolve) => udpServer.bind(0, '127.0.0.1', resolve));
      const udpPort = udpServer.address().port;
      udpServer.on('message', (msg, rinfo) => {
        udpServer.send(msg, rinfo.port, rinfo.address);
      });

      try {
        const conn = await proto.connectWss(`ws://127.0.0.1:${wsPort}`);
        const welcome = await proto.recvJson(conn, { type: 'welcome' });
        assert.equal(welcome.early, true, 'Buffered early JSON message must not be lost');

        await assert.rejects(
          () => proto.clockSync(conn, { samples: 0 }),
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED
        );

        const sync = await proto.clockSync(conn, { samples: 3 });
        assert.equal(sync.samples.length, 3);
        assert.ok(sync.minRttUs >= 0n);

        proto.sendJson(conn, { type: 'send_media' });
        const rxVid = await proto.recvPacket(conn, { msgType: 0x01 });
        assert.equal(rxVid.seq, 43);
        assert.equal(rxVid.codec, 'hevc');
        const rxAud = await proto.recvPacket(conn, { msgType: 0x02 });
        assert.equal(rxAud.seq, 7);
        assert.equal(rxAud.codecName, 'opus');

        // Unfiltered waiter rejecting on malformed packet must not leave it in packetQueue or skip next waiter
        const waitBad = proto.recvPacket(conn);
        const waitGood = proto.recvPacket(conn, { msgType: 0x01, predicate: (p) => p.seq === 77 });
        proto.sendJson(conn, { type: 'send_bad_then_good' });
        await assert.rejects(
          () => waitBad,
          (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED
        );
        const goodPkt = await waitGood;
        assert.equal(goodPkt.seq, 77);
        assert.equal(conn.packetQueue.length, 0, 'Malformed packet rejected by unfiltered waiter must not remain in packetQueue');

        // Pre-queued JSON predicate throw in recvJson must return rejected Promise & dequeue offending message
        const conn2 = await proto.connectWss(`ws://127.0.0.1:${wsPort}`);
        const welcome2 = await proto.recvJson(conn2, { type: 'welcome' });
        assert.equal(welcome2.early, true);
        assert.equal(conn2.jsonQueue.length, 0);

        proto.sendJson(conn2, { type: 'send_bad_then_good_json' });
        const queueDeadline = Date.now() + 2000;
        while (conn2.jsonQueue.length < 2 && Date.now() < queueDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(conn2.jsonQueue.length >= 2, 'Expected bad raw JSON + pong to be pre-queued in jsonQueue');
        const badJsonPromise = proto.recvJson(conn2, {
          predicate: (m) => {
            if (m._rawText !== undefined) throw new Error('bad json in queue');
            return true;
          },
        });
        assert.ok(
          badJsonPromise && typeof badJsonPromise.then === 'function',
          'recvJson must return a Promise (not throw synchronously) when pre-queued predicate throws'
        );
        await assert.rejects(badJsonPromise, /bad json in queue/);
        const queuedPong = await proto.recvJson(conn2, { type: 'pong' });
        assert.equal(queuedPong.seq, 77);
        assert.equal(conn2.jsonQueue.length, 0, 'Pre-queued throwing item must not remain stuck in jsonQueue');

        const udpRes = await proto.udpProbe({
          targetIp: '127.0.0.1',
          targetPort: udpPort,
          payload: Buffer.from('PING_UDP'),
          waitForReply: true,
        });
        assert.equal(udpRes.reply.toString('utf8'), 'PING_UDP');
        assert.ok(udpRes.rttMs >= 0);

        // Regression (a): udpProbe with waitForReply: true and invalid port (99999, 0) must not leak timer / UnhandledPromiseRejection
        let unhandledRejectionCount = 0;
        const onUnhandledRejection = () => {
          unhandledRejectionCount += 1;
        };
        process.on('unhandledRejection', onUnhandledRejection);
        try {
          for (const badPort of [99999, 0]) {
            await assert.rejects(
              () =>
                proto.udpProbe({
                  targetIp: '127.0.0.1',
                  targetPort: badPort,
                  waitForReply: true,
                  timeoutMs: 120,
                }),
              (err) => err instanceof Error
            );
          }
          await new Promise((r) => setTimeout(r, 200));
          assert.equal(
            unhandledRejectionCount,
            0,
            'udpProbe with waitForReply: true and send failure must emit 0 unhandledRejection events'
          );
        } finally {
          process.removeListener('unhandledRejection', onUnhandledRejection);
        }

        // Regression (b): recvPacket throwing predicate(pkt) on live-waiter & pre-queued video packets
        assert.equal(conn.packetQueue.length, 0);
        const livePredWait = proto.recvPacket(conn, {
          msgType: 0x01,
          predicate: (p) => {
            if (p.seq === 78) throw new Error('live packet predicate boom');
            return false;
          },
          timeoutMs: 1000,
        });
        proto.sendJson(conn, { type: 'send_video_seqs', seqs: [78] });
        await assert.rejects(livePredWait, /live packet predicate boom/);
        assert.equal(conn.packetQueue.length, 0, 'Live packet rejected by predicate must not remain in packetQueue');
        assert.equal(conn._packetWaiters.length, 0, 'Live packet waiter rejected by predicate must be detached');

        proto.sendJson(conn, { type: 'send_video_seqs', seqs: [79] });
        const postLivePkt = await proto.recvPacket(conn, { msgType: 0x01, timeoutMs: 1000 });
        assert.equal(postLivePkt.seq, 79);

        proto.sendJson(conn, { type: 'send_video_seqs', seqs: [80, 81] });
        const pktQueueDeadline = Date.now() + 2000;
        while (conn.packetQueue.length < 2 && Date.now() < pktQueueDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(conn.packetQueue.length >= 2, 'Expected seqs 80 and 81 to be pre-queued in packetQueue');
        const queuedPredPromise = proto.recvPacket(conn, {
          msgType: 0x01,
          predicate: (p) => {
            if (p.seq === 80) throw new Error('queued packet predicate boom');
            return true;
          },
          timeoutMs: 1000,
        });
        assert.ok(
          queuedPredPromise && typeof queuedPredPromise.then === 'function',
          'recvPacket must return a Promise (not throw synchronously) when pre-queued predicate throws'
        );
        await assert.rejects(queuedPredPromise, /queued packet predicate boom/);
        assert.equal(conn.packetQueue.length, 1, 'Offending pre-queued packet must be removed from packetQueue');
        const postQueuedPkt = await proto.recvPacket(conn, { msgType: 0x01, timeoutMs: 1000 });
        assert.equal(postQueuedPkt.seq, 81);
        assert.equal(conn.packetQueue.length, 0, 'Pre-queued throwing packet must not block subsequent packets');

        return { wsPort, udpPort, minRttUs: sync.minRttUs.toString(), udpRttMs: Number(udpRes.rttMs.toFixed(3)) };
      } finally {
        await proto.closeAll();
        await new Promise((resolve) => wss.close(resolve));
        await new Promise((resolve) => udpServer.close(resolve));
      }
    })
  );

  // 7. Env Probes Local-Only & Baseline Probe
  checks.push(
    await runGroup('7. Env Probes Local-Only & Workspace Baseline Probe', async () => {
      const adapters = getWindowsAdapters();
      assert.ok(adapters.length > 0, 'Expected non-empty Windows adapter list');

      const meta = adapters.find((a) => a.ipv4 && a.ipv4.startsWith('198.18.'));
      assert.ok(meta, 'Expected Meta TUN 198.18.x.x adapter to be detected');
      assert.equal(meta.isMetaTun, true);
      assert.equal(meta.isPhysicalCampusCandidate, false, 'Meta TUN must be excluded from campus candidates');

      const campusPhysical = adapters.filter((a) => a.isPhysicalCampusCandidate && a.ipv4?.startsWith('10.21.'));
      assert.ok(
        campusPhysical.length >= 1,
        'Expected at least one physical 10.21.x.x campus NIC candidate'
      );

      const routes = getDefaultIpv4Routes();
      assert.ok(routes.length >= 1, 'Expected default IPv4 routes');

      const bundle = {
        v: 1,
        hostId: 'host-01',
        hostName: 'LEGION-WIN11',
        endpoints: [
          {
            ip: campusPhysical[0].ipv4,
            httpsPort: 48443,
            udpPort: 48444,
            ifIndex: campusPhysical[0].ifIndex,
            linkSpeedMbps: campusPhysical[0].linkSpeedMbps,
            kind: campusPhysical[0].isWireless ? 'wifi' : 'ethernet',
          },
        ],
        pin: '123456',
        certSha256: 'deadbeef'.repeat(8),
      };
      const b64u = Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64url');
      const parsedUri = parsePairingUri(`campusrdp://v1/${b64u}`);
      assert.equal(parsedUri.hostId, 'host-01');
      assert.equal(parsedUri.endpoints[0].ip, campusPhysical[0].ipv4);
      assert.throws(() => parsePairingUri('http://invalid-scheme'), HarnessError);

      // parsePairingUri round-trip with omitted udpPort (null) & evil hostname rejection
      const noUdpBundle = {
        v: 1,
        hostId: 'h1',
        hostName: 'PC',
        endpoints: [{ ip: campusPhysical[0].ipv4, httpsPort: 48443 }],
        pin: '654321',
        certSha256: 'abcd'.repeat(16),
      };
      const parsedNoUdp = parsePairingUri(noUdpBundle);
      assert.equal(parsedNoUdp.endpoints[0].udpPort, null);
      assert.deepEqual(parsePairingUri(parsedNoUdp), parsedNoUdp, 'parsePairingUri must round-trip udpPort: null');

      const noUdpB64 = Buffer.from(JSON.stringify(noUdpBundle), 'utf8').toString('base64url');
      assert.equal(parsePairingUri(`campusrdp:///v1?data=${noUdpB64}`).hostId, 'h1');
      assert.throws(() => parsePairingUri(`campusrdp://evil.com/v1?data=${noUdpB64}`), HarnessError);

      // Promise-consistent rejection for fetchHttps and inspectTlsCert on external targets
      const fetchRej = fetchHttps('https://1.1.1.1/');
      assert.ok(fetchRej && typeof fetchRej.then === 'function', 'fetchHttps must return rejected Promise');
      await assert.rejects(fetchRej, (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED);

      const tlsRej = inspectTlsCert('1.1.1.1', 443);
      assert.ok(tlsRej && typeof tlsRej.then === 'function', 'inspectTlsCert must return rejected Promise');
      await assert.rejects(tlsRej, (err) => err instanceof HarnessError && err.code === ERROR_CODES.ASSERTION_FAILED);

      const baseline = checkWorkspaceBaseline(parentWorkspaceRoot);
      assert.equal(
        baseline.ok,
        true,
        `Workspace baseline integrity violation: ${JSON.stringify(baseline)}`
      );
      assert.equal(baseline.baselineCount, 18);

      const assertHelpers = createAssertHelpers();
      assertHelpers.assertTargetExists(path.join(e2eRoot, 'runner.mjs'));
      assert.throws(
        () => assertHelpers.assertTargetExists(path.join(e2eRoot, '__nonexistent__')),
        (err) => err instanceof HarnessError && err.code === ERROR_CODES.MISSING_ENTRYPOINT
      );
      assertHelpers.assertLatencyUnder(12.5, 30, 'LAN E2E');
      assert.throws(() => assertHelpers.assertLatencyUnder(35, 30, 'LAN E2E'), HarnessError);
      assertHelpers.assertRatioAtLeast(0.85, 0.8, 'bandwidth');
      assert.throws(() => assertHelpers.assertRatioAtLeast(0.5, 0.8, 'bandwidth'), HarnessError);

      return {
        adapterCount: adapters.length,
        campusPhysicalNics: campusPhysical.map((a) => `${a.name}:${a.ipv4}`),
        baselineOk: baseline.ok,
      };
    })
  );

  // 8. Optional Full Coverage Gate
  const discovered = await discoverTests({ tiersDir, allowMissingTiersDir: true });
  if (requireFullCoverage) {
    checks.push(
      await runGroup('8. Full Coverage Gate (--require-full-coverage)', async () => {
        const gate = checkCoverageGate(discovered.coverage);
        if (!gate.ok) {
          throw new HarnessError(
            ERROR_CODES.ASSERTION_FAILED,
            `Full coverage gate failed (${gate.violations.length} violations): ${gate.violations.slice(0, 5).join('; ')}`
          );
        }
        return {
          totalTests: discovered.coverage.totalTests,
          tierTotals: discovered.coverage.tierTotals,
        };
      })
    );
  } else {
    console.log(
      `[SELF-CHECK INFO] Full coverage gate skipped (enable with --require-full-coverage). Discovered tests: ${discovered.coverage.totalTests}`
    );
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  console.log(`\nSelf-Check Summary: ${passed}/${checks.length} groups passed, ${failed} failed.`);

  if (outDir) {
    const finishedDate = new Date();
    const runId = `self-check-${startedDate.toISOString().replace(/[:.]/g, '-')}`;
    const results = checks.map((c, idx) => ({
      id: `T1-SELF-${String(idx + 1).padStart(2, '0')}`,
      tier: 1,
      features: ['SELF-CHECK'],
      title: c.name,
      status: c.ok ? 'passed' : 'failed',
      errorCode: c.ok ? null : (c.errorCode ?? ERROR_CODES.ASSERTION_FAILED),
      durationMs: c.durationMs,
      metrics: c.details ?? null,
      notes: null,
      error: c.ok
        ? null
        : {
            name: c.errorName ?? 'Error',
            message: c.error ?? 'Self-check group failed',
            code: c.errorCode ?? ERROR_CODES.ASSERTION_FAILED,
            stack: c.stack ?? null,
          },
    }));
    const summary = buildSummary(results, discovered.coverage);
    const written = writeReports({
      outDir,
      format,
      reportData: {
        runId,
        startedAt: startedDate.toISOString(),
        finishedAt: finishedDate.toISOString(),
        durationMs: finishedDate.getTime() - startedDate.getTime(),
        workspaceRoot,
        filters: { selfCheck: true, requireFullCoverage },
        summary,
        results,
      },
    });
    console.log(
      `Self-Check Report:` +
        (written.jsonPath ? ` JSON: ${written.jsonPath}` : '') +
        (written.mdPath ? ` MD: ${written.mdPath}` : '')
    );
  }

  return { ok: failed === 0, checks };
}
