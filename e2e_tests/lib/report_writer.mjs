import fs from 'node:fs';
import path from 'node:path';

export const ERROR_CODES = Object.freeze({
  MISSING_ENTRYPOINT: 'MISSING_ENTRYPOINT',
  TARGET_UNAVAILABLE: 'TARGET_UNAVAILABLE',
  ASSERTION_FAILED: 'ASSERTION_FAILED',
  TIMEOUT: 'TIMEOUT',
});

export const CANONICAL_ERROR_CODE_SET = new Set(Object.values(ERROR_CODES));

export class HarnessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HarnessError';
    this.originalCode = code;
    this.code = CANONICAL_ERROR_CODE_SET.has(code) ? code : ERROR_CODES.ASSERTION_FAILED;
    this.details = details && typeof details === 'object' ? details : { rawDetails: details };
  }
}

export function classifyError(err) {
  if (!err) return ERROR_CODES.ASSERTION_FAILED;
  if (err instanceof HarnessError && CANONICAL_ERROR_CODE_SET.has(err.code)) {
    return err.code;
  }
  const code = typeof err.code === 'string' ? err.code : '';
  const name = typeof err.name === 'string' ? err.name : '';

  if (CANONICAL_ERROR_CODE_SET.has(code)) {
    return code;
  }
  if (code === 'ENOENT' || code === 'ERR_MODULE_NOT_FOUND') {
    return ERROR_CODES.MISSING_ENTRYPOINT;
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ENETUNREACH'
  ) {
    return ERROR_CODES.TARGET_UNAVAILABLE;
  }
  if (code === 'ETIMEDOUT' || name === 'AbortError' || name === 'TimeoutError') {
    return ERROR_CODES.TIMEOUT;
  }
  if (name === 'AssertionError' || code === 'ERR_ASSERTION') {
    return ERROR_CODES.ASSERTION_FAILED;
  }
  return ERROR_CODES.ASSERTION_FAILED;
}

export function createJsonReplacer() {
  const ancestors = [];
  return function jsonReplacerImpl(_key, value) {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (value !== null && typeof value === 'object') {
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(value)) {
        return '[Circular]';
      }
      if (value instanceof Error) {
        const errObj = {
          name: value.name,
          message: value.message,
          code: value.code ?? null,
          stack: value.stack ?? null,
        };
        ancestors.push(errObj);
        return errObj;
      }
      ancestors.push(value);
    }
    return value;
  };
}

export const jsonReplacer = createJsonReplacer();

export function serializeError(err) {
  if (!err) return null;
  const errorCode = classifyError(err);
  return {
    name: err.name || 'Error',
    message: err.message || String(err),
    code: errorCode,
    originalErrorCode: err.originalCode ?? err.code ?? null,
    details: err.details ?? null,
    stack: typeof err.stack === 'string' ? err.stack : null,
  };
}

export function buildSummary(results, coverage) {
  const byTier = {
    1: { total: 0, passed: 0, failed: 0 },
    2: { total: 0, passed: 0, failed: 0 },
    3: { total: 0, passed: 0, failed: 0 },
    4: { total: 0, passed: 0, failed: 0 },
  };
  const byErrorCode = {
    [ERROR_CODES.MISSING_ENTRYPOINT]: 0,
    [ERROR_CODES.TARGET_UNAVAILABLE]: 0,
    [ERROR_CODES.ASSERTION_FAILED]: 0,
    [ERROR_CODES.TIMEOUT]: 0,
  };

  let passed = 0;
  let failed = 0;

  for (const r of results) {
    const tierBucket = byTier[r.tier] ?? (byTier[r.tier] = { total: 0, passed: 0, failed: 0 });
    tierBucket.total += 1;
    if (r.status === 'passed') {
      passed += 1;
      tierBucket.passed += 1;
    } else {
      failed += 1;
      tierBucket.failed += 1;
      const code = CANONICAL_ERROR_CODE_SET.has(r.errorCode) ? r.errorCode : ERROR_CODES.ASSERTION_FAILED;
      byErrorCode[code] = (byErrorCode[code] ?? 0) + 1;
    }
  }

  const total = results.length;
  const passRate = total > 0 ? Number((passed / total).toFixed(4)) : 0;

  return {
    total,
    passed,
    failed,
    passRate,
    byTier,
    byErrorCode,
    coverage: coverage ?? null,
  };
}

function escapeMdCell(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

function sanitizeMdLine(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function longestBacktickRun(text) {
  let max = 0;
  const matches = String(text ?? '').match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > max) max = m.length;
    }
  }
  return max;
}

function makeBacktickFence(text, minLen = 3) {
  return '`'.repeat(Math.max(minLen, longestBacktickRun(text) + 1));
}

function formatInlineCodeSpan(text) {
  const s = sanitizeMdLine(text);
  const delim = '`'.repeat(longestBacktickRun(s) + 1);
  const needsPad = s.startsWith('`') || s.endsWith('`');
  return needsPad ? `${delim} ${s} ${delim}` : `${delim}${s}${delim}`;
}

export function formatMarkdownReport(reportData) {
  const {
    runId,
    startedAt,
    finishedAt,
    durationMs,
    workspaceRoot,
    filters,
    summary,
    results,
  } = reportData;

  const pct = (summary.passRate * 100).toFixed(1);
  const lines = [];
  lines.push(`# CampusStream E2E Test Report (${sanitizeMdLine(runId)})`);
  lines.push('');
  lines.push('## Summary KPIs');
  lines.push(`- **Started At**: ${formatInlineCodeSpan(startedAt)}`);
  lines.push(`- **Finished At**: ${formatInlineCodeSpan(finishedAt)}`);
  lines.push(`- **Duration**: \`${durationMs} ms\``);
  lines.push(`- **Workspace Root**: ${formatInlineCodeSpan(workspaceRoot)}`);
  lines.push(`- **Filters**: ${formatInlineCodeSpan(JSON.stringify(filters ?? {}, createJsonReplacer()))}`);
  lines.push(`- **Total**: **${summary.total}** | **Passed**: **${summary.passed}** | **Failed**: **${summary.failed}** | **Pass Rate**: **${pct}%**`);
  lines.push('');

  lines.push('## Tier Breakdown');
  lines.push('| Tier | Total | Passed | Failed |');
  lines.push('|------|------:|-------:|-------:|');
  for (const t of [1, 2, 3, 4]) {
    const b = summary.byTier?.[t] ?? { total: 0, passed: 0, failed: 0 };
    lines.push(`| Tier ${t} | ${b.total} | ${b.passed} | ${b.failed} |`);
  }
  lines.push('');

  lines.push('## Error Code Breakdown');
  lines.push('| Error Code | Count |');
  lines.push('|------------|------:|');
  for (const code of Object.values(ERROR_CODES)) {
    lines.push(`| \`${code}\` | ${summary.byErrorCode?.[code] ?? 0} |`);
  }
  lines.push('');

  if (summary.coverage && summary.coverage.byFeature) {
    lines.push('## Feature Coverage Matrix');
    lines.push('| Feature | Tier 1 | Tier 2 | Tier 3 | Tier 4 | Total |');
    lines.push('|---------|-------:|-------:|-------:|-------:|------:|');
    for (const [feat, counts] of Object.entries(summary.coverage.byFeature)) {
      lines.push(`| ${escapeMdCell(feat)} | ${counts.tier1} | ${counts.tier2} | ${counts.tier3} | ${counts.tier4} | ${counts.total} |`);
    }
    lines.push('');
  }

  lines.push('## Test Results');
  lines.push('| ID | Tier | Features | Status | Error Code | Duration (ms) | Title |');
  lines.push('|----|-----:|----------|--------|------------|--------------:|-------|');
  for (const r of results) {
    lines.push(
      `| ${formatInlineCodeSpan(escapeMdCell(r.id))} | ${r.tier} | ${escapeMdCell((r.features || []).join(', '))} | ${escapeMdCell(r.status)} | ${r.errorCode ? formatInlineCodeSpan(escapeMdCell(r.errorCode)) : '-'} | ${r.durationMs} | ${escapeMdCell(r.title)} |`
    );
  }
  lines.push('');

  const failures = results.filter((r) => r.status !== 'passed');
  lines.push('## Failures & Diagnostics');
  if (failures.length === 0) {
    lines.push('None — all executed tests passed.');
  } else {
    for (const f of failures) {
      lines.push(`### ${formatInlineCodeSpan(f.id)} — ${sanitizeMdLine(f.title)}`);
      lines.push(`- **Error Code**: ${formatInlineCodeSpan(f.errorCode)}`);
      lines.push(`- **Message**: ${sanitizeMdLine(f.error?.message ?? 'Unknown failure')}`);
      if (f.error?.originalErrorCode && f.error.originalErrorCode !== f.errorCode) {
        lines.push(`- **Original Code**: ${formatInlineCodeSpan(f.error.originalErrorCode)}`);
      }
      if (f.error?.details !== undefined && f.error?.details !== null) {
        const detailsJson = JSON.stringify(f.error.details, createJsonReplacer());
        if (detailsJson !== undefined) {
          lines.push(`- **Details**: ${formatInlineCodeSpan(detailsJson)}`);
        }
      }
      if (f.error?.stack) {
        const normalizedStack = String(f.error.stack).replace(/\r\n?/g, '\n');
        const fence = makeBacktickFence(normalizedStack, 3);
        lines.push(`${fence}text`);
        lines.push(normalizedStack);
        lines.push(fence);
      }
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

export function writeReports({ outDir, format = 'both', reportData }) {
  if (!outDir) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, 'writeReports requires a non-empty outDir');
  }
  const normalizedFormat = String(format || 'both').toLowerCase();
  if (!['json', 'md', 'both'].includes(normalizedFormat)) {
    throw new HarnessError(ERROR_CODES.ASSERTION_FAILED, `Invalid report format: ${format}`);
  }

  fs.mkdirSync(outDir, { recursive: true });

  const payload = {
    schemaVersion: 1,
    ...reportData,
  };

  let jsonPath = null;
  let mdPath = null;

  if (normalizedFormat === 'json' || normalizedFormat === 'both') {
    jsonPath = path.join(outDir, 'results.json');
    fs.writeFileSync(jsonPath, JSON.stringify(payload, createJsonReplacer(), 2) + '\n', 'utf8');
  }

  if (normalizedFormat === 'md' || normalizedFormat === 'both') {
    mdPath = path.join(outDir, 'results.md');
    fs.writeFileSync(mdPath, formatMarkdownReport(payload), 'utf8');
  }

  return { jsonPath, mdPath, reportData: payload };
}
