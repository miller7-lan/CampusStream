import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ERROR_CODES, HarnessError } from './report_writer.mjs';

export const VALID_FEATURES = Object.freeze([
  'F2.1',
  'F2.2',
  'F2.3',
  'F2.4',
  'F1.1',
  'F1.2',
  'F1.3',
  'F1.4',
  'F1.5',
  'F1.6',
  'F1.7',
  'F1.8',
  'F1.9',
  'F1.10',
  'F1.11a',
  'F1.11b',
  'F1.12',
  'F1.13',
  'F3.1',
]);

export const VALID_FEATURE_SET = new Set(VALID_FEATURES);
export const ID_REGEX = /^T[1-4]-[A-Z0-9.]+-\d{2,}$/;
export const DEFAULT_TIMEOUT_MS = 20000;
export const MAX_TIMEOUT_MS = 2147483647;

export function validateTestCase(tc, filePath, seenIds = new Set()) {
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid test case entry in ${filePath}: expected plain object`
    );
  }

  if (!Number.isInteger(tc.tier) || tc.tier < 1 || tc.tier > 4) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid tier for test "${tc.id ?? '<unknown>'}" in ${filePath}: expected integer 1..4, got ${String(tc.tier)}`
    );
  }

  if (typeof tc.id !== 'string' || !ID_REGEX.test(tc.id)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Invalid test id "${String(tc.id)}" in ${filePath}: must match ${ID_REGEX}`
    );
  }

  const idTier = Number(tc.id[1]);
  if (idTier !== tc.tier) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Test id/tier mismatch for "${tc.id}" in ${filePath}: id prefix T${idTier} != tier ${tc.tier}`
    );
  }

  if (seenIds.has(tc.id)) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Duplicate test id "${tc.id}" found in ${filePath}`
    );
  }
  seenIds.add(tc.id);

  if (!Array.isArray(tc.features) || tc.features.length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Test "${tc.id}" in ${filePath} must specify a non-empty features array`
    );
  }

  const featSeen = new Set();
  for (const feat of tc.features) {
    if (typeof feat !== 'string' || !VALID_FEATURE_SET.has(feat)) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Test "${tc.id}" in ${filePath} references unknown feature "${String(feat)}"`
      );
    }
    if (featSeen.has(feat)) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Test "${tc.id}" in ${filePath} lists duplicate feature "${feat}"`
      );
    }
    featSeen.add(feat);
  }

  if (typeof tc.title !== 'string' || tc.title.trim().length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Test "${tc.id}" in ${filePath} must have a non-empty title`
    );
  }

  if (typeof tc.description !== 'string' || tc.description.trim().length === 0) {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Test "${tc.id}" in ${filePath} must have a non-empty description`
    );
  }

  if (tc.timeoutMs !== undefined) {
    if (!Number.isInteger(tc.timeoutMs) || tc.timeoutMs <= 0 || tc.timeoutMs > MAX_TIMEOUT_MS) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Test "${tc.id}" in ${filePath} has invalid timeoutMs (${String(tc.timeoutMs)}); expected positive integer <= ${MAX_TIMEOUT_MS}`
      );
    }
  }

  if (typeof tc.run !== 'function') {
    throw new HarnessError(
      ERROR_CODES.ASSERTION_FAILED,
      `Test "${tc.id}" in ${filePath} must export a run(ctx) function`
    );
  }

  return {
    id: tc.id,
    tier: tc.tier,
    features: [...tc.features],
    title: tc.title.trim(),
    description: tc.description.trim(),
    timeoutMs: tc.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    run: tc.run,
    filePath,
  };
}

function collectTestFiles(dir, rootDir, acc = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, rootDir, acc);
    } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      acc.push(fullPath);
    }
  }
  acc.sort((a, b) => {
    const ra = path.relative(rootDir, a).replace(/\\/g, '/');
    const rb = path.relative(rootDir, b).replace(/\\/g, '/');
    return ra.localeCompare(rb, 'en');
  });
  return acc;
}

export function computeCoverageReport(tests) {
  const byFeature = {};
  for (const feat of VALID_FEATURES) {
    byFeature[feat] = { tier1: 0, tier2: 0, tier3: 0, tier4: 0, total: 0 };
  }
  const tierTotals = { 1: 0, 2: 0, 3: 0, 4: 0 };

  for (const tc of tests) {
    tierTotals[tc.tier] = (tierTotals[tc.tier] ?? 0) + 1;
    const tierKey = `tier${tc.tier}`;
    for (const feat of tc.features) {
      if (byFeature[feat]) {
        byFeature[feat][tierKey] += 1;
        byFeature[feat].total += 1;
      }
    }
  }

  return {
    featureCount: VALID_FEATURES.length,
    totalTests: tests.length,
    tierTotals,
    byFeature,
  };
}

export function checkCoverageGate(coverage) {
  const violations = [];
  const advisories = [];

  for (const feat of VALID_FEATURES) {
    const c = coverage.byFeature[feat];
    if (!c) {
      violations.push(`Missing coverage record for feature ${feat}`);
      continue;
    }
    if (c.tier1 < 5) {
      violations.push(`${feat}: Tier 1 count ${c.tier1} < required 5`);
    }
    if (c.tier2 < 5) {
      violations.push(`${feat}: Tier 2 count ${c.tier2} < required 5`);
    }
    if (c.tier3 < 1) {
      violations.push(`${feat}: Tier 3 count ${c.tier3} < required 1`);
    }
    if (c.tier4 < 1) {
      violations.push(`${feat}: Tier 4 count ${c.tier4} < required 1`);
    }
  }

  const t3Total = coverage.tierTotals?.[3] ?? 0;
  if (t3Total < 19) {
    violations.push(`Tier 3 total count ${t3Total} < required 19`);
  } else if (t3Total < 22) {
    advisories.push(`Tier 3 total count ${t3Total} meets minimum 19 but is below TEST_INFRA target 22`);
  }

  const t4Total = coverage.tierTotals?.[4] ?? 0;
  if (t4Total < 10) {
    violations.push(`Tier 4 total count ${t4Total} < required 10`);
  }

  return {
    ok: violations.length === 0,
    violations,
    advisories,
    coverage,
  };
}

export async function discoverTests({ tiersDir, allowMissingTiersDir = false, cacheBust = false } = {}) {
  if (!tiersDir || !fs.existsSync(tiersDir)) {
    if (allowMissingTiersDir) {
      const empty = [];
      return { tests: empty, files: [], coverage: computeCoverageReport(empty) };
    }
    throw new HarnessError(
      ERROR_CODES.MISSING_ENTRYPOINT,
      `Test tiers directory does not exist: ${tiersDir}`
    );
  }

  const files = collectTestFiles(tiersDir, tiersDir);
  const seenIds = new Set();
  const allTests = [];

  for (const filePath of files) {
    const baseUrl = pathToFileURL(filePath).href;
    const importUrl = cacheBust
      ? `${baseUrl}?t=${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      : baseUrl;
    const mod = await import(importUrl);
    if (!Array.isArray(mod.tests)) {
      throw new HarnessError(
        ERROR_CODES.ASSERTION_FAILED,
        `Test module ${filePath} must export "export const tests = [...]"`
      );
    }
    for (const rawTc of mod.tests) {
      allTests.push(validateTestCase(rawTc, filePath, seenIds));
    }
  }

  allTests.sort((a, b) => (a.tier - b.tier) || a.id.localeCompare(b.id, 'en'));

  return {
    tests: allTests,
    files,
    coverage: computeCoverageReport(allTests),
  };
}
