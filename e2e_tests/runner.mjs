import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserDriver } from './lib/browser_driver.mjs';
import { checkWorkspaceBaseline, createAssertHelpers } from './lib/env_probes.mjs';
import { createProcessManager } from './lib/process_manager.mjs';
import { createProtocolClient } from './lib/protocol_client.mjs';
import {
  buildSummary,
  classifyError,
  ERROR_CODES,
  HarnessError,
  serializeError,
  writeReports,
} from './lib/report_writer.mjs';
import {
  checkCoverageGate,
  DEFAULT_TIMEOUT_MS,
  discoverTests,
  MAX_TIMEOUT_MS,
  VALID_FEATURE_SET,
} from './lib/test_registry.mjs';
import { runSelfCheck } from './self_check/harness_selftest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const E2E_ROOT = __dirname;
export const WORKSPACE_ROOT = path.resolve(E2E_ROOT, '..');
export const PARENT_WORKSPACE_ROOT = path.resolve(WORKSPACE_ROOT, '..');
export const TIERS_DIR = path.join(E2E_ROOT, 'tiers');

function printUsage() {
  console.log(`CampusStream E2E Test Runner

Usage:
  node e2e_tests/runner.mjs --tier <1|2|3|4|all> [options]
  node e2e_tests/runner.mjs --list [--tier <...>] [--feature <F-ID>] [--filter <regex>]
  node e2e_tests/runner.mjs --self-check [--require-full-coverage] [--out <dir>] [--format <json|md|both>]

Options:
  --tier <1|2|3|4|all>     Target test tier (required unless --list, --self-check, or --help)
  --feature <F-ID>         Filter by PROJECT.md feature ID (e.g. F2.1, F1.11a)
  --filter <regex>         Filter by regex matched against "<test.id> <test.title>"
  --format <json|md|both>  Report output format (default: both)
  --out <dir>              Report output directory (default: e2e_tests/reports)
  --timeout-ms <ms>        Override per-test timeout (positive integer)
  --list                   List discovered tests grouped by tier & feature
  --self-check             Run harness self-validation suite
  --require-full-coverage  Enforce full 19-feature Tiers 1-4 coverage matrix gate
  -h, --help               Show this help message
`);
}

function parseCliArgs(argv) {
  const opts = {
    tier: null,
    feature: null,
    filter: null,
    filterRegex: null,
    format: 'both',
    outDir: path.join(E2E_ROOT, 'reports'),
    outDirExplicit: false,
    timeoutMs: null,
    list: false,
    selfCheck: false,
    requireFullCoverage: false,
    help: false,
  };

  const valueFlags = new Set(['--tier', '--feature', '--filter', '--format', '--out', '--timeout-ms']);

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--list') {
      opts.list = true;
      continue;
    }
    if (raw === '--self-check') {
      opts.selfCheck = true;
      continue;
    }
    if (raw === '--require-full-coverage') {
      opts.requireFullCoverage = true;
      continue;
    }

    let flag = raw;
    let val = null;
    const eqIdx = raw.indexOf('=');
    if (eqIdx !== -1) {
      flag = raw.slice(0, eqIdx);
      val = raw.slice(eqIdx + 1);
    }

    if (!valueFlags.has(flag)) {
      return { error: `Unknown argument: ${raw}` };
    }

    if (val === null) {
      if (i + 1 >= argv.length) {
        return { error: `Missing value for flag ${flag}` };
      }
      val = argv[i + 1];
      i += 1;
    }

    if (flag === '--tier') {
      const normalized = String(val).toLowerCase();
      if (!['1', '2', '3', '4', 'all'].includes(normalized)) {
        return { error: `Invalid --tier "${val}". Expected 1, 2, 3, 4, or all.` };
      }
      opts.tier = normalized === 'all' ? 'all' : Number(normalized);
    } else if (flag === '--feature') {
      if (!VALID_FEATURE_SET.has(val)) {
        return { error: `Unknown --feature "${val}". Must be one of the 19 PROJECT.md feature IDs.` };
      }
      opts.feature = val;
    } else if (flag === '--filter') {
      try {
        opts.filterRegex = new RegExp(val, 'i');
        opts.filter = val;
      } catch (err) {
        return { error: `Invalid --filter regex "${val}": ${err.message}` };
      }
    } else if (flag === '--format') {
      const fmt = String(val).toLowerCase();
      if (!['json', 'md', 'both'].includes(fmt)) {
        return { error: `Invalid --format "${val}". Expected json, md, or both.` };
      }
      opts.format = fmt;
    } else if (flag === '--out') {
      if (!val.trim()) {
        return { error: '--out directory cannot be empty' };
      }
      opts.outDir = path.resolve(val);
      opts.outDirExplicit = true;
    } else if (flag === '--timeout-ms') {
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
        return { error: `Invalid --timeout-ms "${val}". Expected a positive integer <= ${MAX_TIMEOUT_MS}.` };
      }
      opts.timeoutMs = parsed;
    }
  }

  if (!opts.help && !opts.list && !opts.selfCheck && opts.tier === null) {
    return { error: 'Missing required --tier <1|2|3|4|all> (or pass --list / --self-check / --help).' };
  }

  return { opts };
}

function filterTests(tests, opts) {
  return tests.filter((tc) => {
    if (opts.tier !== null && opts.tier !== 'all' && tc.tier !== opts.tier) {
      return false;
    }
    if (opts.feature !== null && !tc.features.includes(opts.feature)) {
      return false;
    }
    if (opts.filterRegex !== null && !opts.filterRegex.test(`${tc.id} ${tc.title}`)) {
      return false;
    }
    return true;
  });
}

function printTestList(tests, coverage, opts) {
  console.log(`Discovered tests: ${tests.length} (total across 19 features: ${coverage.totalTests})`);
  if (tests.length === 0) {
    console.log('  (no test modules found in e2e_tests/tiers/ yet)');
    return;
  }

  for (const tier of [1, 2, 3, 4]) {
    const tierTests = tests.filter((t) => t.tier === tier);
    if (tierTests.length === 0) continue;
    console.log(`\nTier ${tier} (${tierTests.length}):`);
    const byFeat = new Map();
    for (const t of tierTests) {
      const key = t.features.join(', ');
      if (!byFeat.has(key)) byFeat.set(key, []);
      byFeat.get(key).push(t);
    }
    for (const [featKey, list] of byFeat.entries()) {
      console.log(`  [${featKey}] (${list.length})`);
      for (const tc of list) {
        console.log(`    - ${tc.id}: ${tc.title} (${tc.timeoutMs}ms)`);
      }
    }
  }
  if (opts.requireFullCoverage) {
    const gate = checkCoverageGate(coverage);
    console.log(`\nCoverage gate: ${gate.ok ? 'PASS' : `FAIL (${gate.violations.length} violations)`}`);
  }
}

async function runWithTimeoutAndCleanup(fn, timeoutMs, onTimeoutAbort) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeoutAbort();
          } catch {
            // ignore
          }
          reject(new HarnessError(ERROR_CODES.TIMEOUT, `Test exceeded timeout of ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function boundedCleanup(fn, timeoutMs = 5000) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function executeSuite(opts) {
  const startedDate = new Date();
  const runId = startedDate.toISOString().replace(/[:.]/g, '-');
  const artifactsRoot = path.join(opts.outDir, 'artifacts', runId);

  const discovered = await discoverTests({ tiersDir: TIERS_DIR, allowMissingTiersDir: false });
  if (opts.requireFullCoverage) {
    const gate = checkCoverageGate(discovered.coverage);
    if (!gate.ok) {
      console.error('Coverage gate failed:');
      for (const v of gate.violations) {
        console.error(`  - ${v}`);
      }
      process.exitCode = 1;
      return;
    }
  }

  const selected = filterTests(discovered.tests, opts);
  if (selected.length === 0) {
    console.error('NO_TESTS_SELECTED: Zero tests matched the specified filters.');
    process.exitCode = 1;
    return;
  }

  fs.mkdirSync(artifactsRoot, { recursive: true });

  const envHelpers = {
    checkWorkspaceBaseline,
  };
  const assertHelpers = createAssertHelpers();

  let activeCleanup = null;
  let interrupted = false;

  const handleSignal = async (sig, code) => {
    if (interrupted) return;
    interrupted = true;
    console.error(`\nReceived ${sig}, cleaning up active processes and browsers...`);
    if (activeCleanup) {
      await boundedCleanup(activeCleanup, 5000);
    }
    process.exit(code);
  };

  const onSigInt = () => handleSignal('SIGINT', 130);
  const onSigTerm = () => handleSignal('SIGTERM', 143);
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  const results = [];

  try {
    const envProbes = await import('./lib/env_probes.mjs');

    for (const tc of selected) {
      const testStart = Date.now();
      const testArtifactsDir = path.join(artifactsRoot, tc.id);
      fs.mkdirSync(testArtifactsDir, { recursive: true });

      const proc = createProcessManager();
      const proto = createProtocolClient();
      const browser = createBrowserDriver();
      const cleanups = [];
      const abortController = new AbortController();

      const cleanupTest = async () => {
        while (cleanups.length > 0) {
          const fn = cleanups.pop();
          try {
            await fn();
          } catch {
            // continue cleanup chain
          }
        }
        await Promise.allSettled([browser.closeAll(), proto.closeAll(), proc.stopAll()]);
      };
      activeCleanup = cleanupTest;

      const ctx = {
        workspaceRoot: WORKSPACE_ROOT,
        parentWorkspaceRoot: PARENT_WORKSPACE_ROOT,
        artifactsDir: testArtifactsDir,
        signal: abortController.signal,
        assert: assertHelpers,
        proc,
        proto,
        browser,
        env: {
          ...envHelpers,
          getWindowsAdapters: envProbes.getWindowsAdapters,
          getDefaultIpv4Routes: envProbes.getDefaultIpv4Routes,
          parsePairingUri: envProbes.parsePairingUri,
          inspectTlsCert: envProbes.inspectTlsCert,
          fetchHttps: envProbes.fetchHttps,
          assertLocalOrLanTarget: envProbes.assertLocalOrLanTarget,
          isLocalOrLanHost: envProbes.isLocalOrLanHost,
          isIpv4InCidr: envProbes.isIpv4InCidr,
          checkWorkspaceBaseline: envProbes.checkWorkspaceBaseline,
        },
        onCleanup(fn) {
          if (typeof fn === 'function') cleanups.push(fn);
        },
      };

      const effectiveTimeoutMs = opts.timeoutMs ?? tc.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let status = 'passed';
      let errorCode = null;
      let errorObj = null;
      let metrics = null;
      let notes = null;

      try {
        const ret = await runWithTimeoutAndCleanup(
          () => tc.run(ctx),
          effectiveTimeoutMs,
          () => abortController.abort()
        );
        if (ret && typeof ret === 'object') {
          metrics = ret.metrics ?? null;
          notes = ret.notes ?? null;
        }
      } catch (err) {
        status = 'failed';
        errorCode = classifyError(err);
        errorObj = serializeError(err);
      } finally {
        await boundedCleanup(cleanupTest, 5000);
        activeCleanup = null;
      }

      const durationMs = Date.now() - testStart;
      results.push({
        id: tc.id,
        tier: tc.tier,
        features: tc.features,
        title: tc.title,
        status,
        errorCode,
        durationMs,
        metrics,
        notes,
        error: errorObj,
      });

      const icon = status === 'passed' ? 'PASS' : `FAIL [${errorCode}]`;
      console.log(`[${icon}] ${tc.id} (${durationMs}ms) - ${tc.title}`);
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }

  const finishedDate = new Date();
  const summary = buildSummary(results, discovered.coverage);
  const reportData = {
    runId,
    startedAt: startedDate.toISOString(),
    finishedAt: finishedDate.toISOString(),
    durationMs: finishedDate.getTime() - startedDate.getTime(),
    workspaceRoot: WORKSPACE_ROOT,
    filters: {
      tier: opts.tier,
      feature: opts.feature,
      filter: opts.filter,
      timeoutMs: opts.timeoutMs,
      requireFullCoverage: opts.requireFullCoverage,
    },
    summary,
    results,
  };

  const written = writeReports({
    outDir: opts.outDir,
    format: opts.format,
    reportData,
  });

  console.log(
    `\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed` +
      (written.jsonPath ? ` | JSON: ${written.jsonPath}` : '') +
      (written.mdPath ? ` | MD: ${written.mdPath}` : '')
  );

  process.exitCode = summary.failed === 0 ? 0 : 1;
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`Argument error: ${parsed.error}`);
    console.error('Run with --help for usage.');
    process.exitCode = 2;
    return;
  }

  const { opts } = parsed;

  if (opts.help) {
    printUsage();
    process.exitCode = 0;
    return;
  }

  if (opts.selfCheck) {
    const res = await runSelfCheck({
      requireFullCoverage: opts.requireFullCoverage,
      workspaceRoot: WORKSPACE_ROOT,
      parentWorkspaceRoot: PARENT_WORKSPACE_ROOT,
      e2eRoot: E2E_ROOT,
      outDir: opts.outDirExplicit ? opts.outDir : null,
      format: opts.format,
    });
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (opts.list) {
    try {
      const discovered = await discoverTests({ tiersDir: TIERS_DIR, allowMissingTiersDir: true });
      const selected = filterTests(discovered.tests, opts);
      printTestList(selected, discovered.coverage, opts);
      process.exitCode = 0;
    } catch (err) {
      console.error(`Registry error: ${err.message}`);
      process.exitCode = 2;
    }
    return;
  }

  try {
    await executeSuite(opts);
  } catch (err) {
    const code = classifyError(err);
    console.error(`Runner error [${code}]: ${err.message}`);
    process.exitCode = 1;
  }
}

await main();
