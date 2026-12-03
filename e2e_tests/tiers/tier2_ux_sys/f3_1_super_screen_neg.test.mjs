import fs from 'node:fs';
import path from 'node:path';
import {
  invokeSuperScreenAction,
  requireTargets,
  snapshotOem165State,
} from '../tier1_ux_sys/ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T2-F3.1-01',
    tier: 2,
    features: ['F3.1'],
    title: 'setActiveStreamDisplay rejects invalid, empty & detached display IDs',
    description:
      'Invokes setActiveStreamDisplay with nonexistent, empty, invalid, and detached GameViewer display IDs and verifies structured rejection without corrupting \\\\.\\DISPLAY1.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const badIds = ['\\\\.\\DISPLAY999', '', 'INVALID_MONITOR', '\\\\.\\DISPLAY5'];
      const results = [];

      for (const badId of badIds) {
        const res = await invokeSuperScreenAction(ctx, 'set-active', { id: badId });
        const rejected = res.exitCode !== 0 || (res.json && res.json.ok === false);
        ctx.assert.equal(
          rejected,
          true,
          `set-active should reject "${badId}", got exit=${res.exitCode} stdout=${res.stdout}`
        );
        ctx.assert.ok(
          res.json && (res.json.error || res.json.code || res.json.reason || res.stderr.trim()),
          `Expected structured error/reason for invalid display "${badId}"`
        );
        results.push({ badId, exitCode: res.exitCode, json: res.json });
      }

      const listRes = await invokeSuperScreenAction(ctx, 'list-displays');
      ctx.assert.equal(listRes.exitCode, 0);
      const displays = Array.isArray(listRes.json) ? listRes.json : listRes.json?.displays || [];
      ctx.assert.ok(
        displays.some((d) => String(d.id || d.deviceName || '').toUpperCase().includes('DISPLAY1')),
        '\\\\.\\DISPLAY1 must remain active/healthy after invalid set-active calls'
      );
      return { metrics: { testedBadIds: badIds.length, results } };
    },
  },
  {
    id: 'T2-F3.1-02',
    tier: 2,
    features: ['F3.1'],
    title: 'detachVirtualDisplay rejects invalid IDs and protects physical/GameViewer displays',
    description:
      'Attempts to detach nonexistent \\\\.\\DISPLAY999, physical primary \\\\.\\DISPLAY1, and third-party \\\\.\\DISPLAY5; verifies structured refusal and untouched oem165.inf.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const before = snapshotOem165State(ctx);
      const protectedIds = ['\\\\.\\DISPLAY999', '\\\\.\\DISPLAY1', '\\\\.\\DISPLAY5'];

      for (const id of protectedIds) {
        const res = await invokeSuperScreenAction(ctx, 'detach-virtual', { id });
        const refused = res.exitCode !== 0 || (res.json && res.json.ok === false);
        ctx.assert.equal(
          refused,
          true,
          `detach-virtual must refuse "${id}", got exit=${res.exitCode} stdout=${res.stdout}`
        );
        ctx.assert.ok(
          res.json && (res.json.error || res.json.code || res.json.reason || res.stderr.trim()),
          `Expected structured refusal reason for "${id}"`
        );
      }

      const after = snapshotOem165State(ctx);
      ctx.assert.equal(before.sha256, after.sha256, 'oem165.inf must remain untouched');
      return { metrics: { protectedIds } };
    },
  },
  {
    id: 'T2-F3.1-03',
    tier: 2,
    features: ['F3.1'],
    title: 'attachVirtualDisplay rejects out-of-range resolution & refresh boundaries',
    description:
      'Passes zero, negative, and extreme 16K@999Hz tuples to attachVirtualDisplay and verifies clean structured rejection without attempting driver creation.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const invalidModes = [
        { width: 0, height: 0, hz: 60 },
        { width: -1920, height: 1080, hz: 60 },
        { width: 15360, height: 8640, hz: 999 },
        { width: 1920, height: 1080, hz: 0 },
      ];

      for (const mode of invalidModes) {
        const res = await invokeSuperScreenAction(ctx, 'attach-virtual', mode);
        const rejected =
          res.exitCode !== 0 || (res.json && (res.json.ok === false || res.json.supported === false));
        ctx.assert.equal(
          rejected,
          true,
          `attach-virtual must reject invalid mode ${JSON.stringify(mode)}, got ${res.stdout}`
        );
        ctx.assert.ok(
          res.json && (res.json.error || res.json.code || res.json.reason || res.stderr.trim()),
          `Missing error/reason for invalid mode ${JSON.stringify(mode)}`
        );
      }
      return { metrics: { rejectedModesCount: invalidModes.length } };
    },
  },
  {
    id: 'T2-F3.1-04',
    tier: 2,
    features: ['F3.1'],
    title: 'detachVirtualDisplay double-detach / idempotent error handling',
    description:
      'Calls detachVirtualDisplay twice consecutively on a virtual display ID and verifies deterministic structured error/idempotency without hanging or crashing.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const first = await invokeSuperScreenAction(ctx, 'detach-virtual', { id: 'vdd-nonexistent' });
      const second = await invokeSuperScreenAction(ctx, 'detach-virtual', { id: 'vdd-nonexistent' });

      for (const res of [first, second]) {
        ctx.assert.ok(res.json && typeof res.json === 'object', `Expected structured JSON, got: ${res.stdout}`);
        ctx.assert.ok(
          res.json.ok === false || res.json.supported === false || res.json.alreadyDetached === true,
          `Expected structured non-attached status, got: ${JSON.stringify(res.json)}`
        );
        ctx.assert.ok(
          typeof (res.json.reason || res.json.error || res.json.code) === 'string',
          'Expected non-empty reason/error/code string'
        );
      }
      return { metrics: { first: first.json, second: second.json } };
    },
  },
  {
    id: 'T2-F3.1-05',
    tier: 2,
    features: ['F3.1'],
    title: 'Non-elevated (IsAdminElevated=False) privilege boundary without hang/crash',
    description:
      'Runs attachVirtualDisplay under current user token within <=10s without interactive UAC modal hang and asserts structured elevation/deferral or valid Go output.',
    timeoutMs: 15000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const started = Date.now();
      const res = await invokeSuperScreenAction(
        ctx,
        'attach-virtual',
        { width: 1920, height: 1080, hz: 60 },
        { timeoutMs: 10000 }
      );
      const elapsedMs = Date.now() - started;

      ctx.assert.ok(elapsedMs <= 10000, `attach-virtual exceeded 10s non-elevated timeout (${elapsedMs}ms)`);
      ctx.assert.ok(res.json && typeof res.json === 'object', `Expected JSON output, got:\n${res.stdout}`);
      if (res.json.supported === false) {
        ctx.assert.ok(
          typeof res.json.reason === 'string' && res.json.reason.length > 0,
          'Non-elevated deferral must include non-empty reason'
        );
      }
      return { metrics: { elapsedMs, response: res.json } };
    },
  },
  {
    id: 'T2-F3.1-06',
    tier: 2,
    features: ['F3.1'],
    title: 'docs/SUPER_SCREEN_EVALUATION.md contains measured numeric evidence (no placeholders)',
    description:
      'Scans docs/SUPER_SCREEN_EVALUATION.md to reject placeholder tokens (TODO/TBD/FIXME/<insert/XXX) and verify concrete numeric RAM/VRAM/Hz/ms/% measurements.',
    timeoutMs: 15000,
    async run(ctx) {
      const docPath = path.join(ctx.workspaceRoot, 'docs', 'SUPER_SCREEN_EVALUATION.md');
      ctx.assert.assertTargetExists(docPath, 'Missing docs/SUPER_SCREEN_EVALUATION.md (M5)');
      const content = fs.readFileSync(docPath, 'utf8');

      const placeholderMatch = content.match(/\b(TODO|TBD|FIXME|XXX)\b|\[placeholder\]|<insert/i);
      ctx.assert.equal(
        placeholderMatch,
        null,
        `Placeholder token found in SUPER_SCREEN_EVALUATION.md: ${placeholderMatch?.[0]}`
      );

      ctx.assert.match(content, /\d+(\.\d+)?\s*(MB|MiB|GB|GiB)/i, 'Missing measured RAM/VRAM numbers');
      ctx.assert.match(content, /\d{3,4}\s*x\s*\d{3,4}|\d+\s*Hz/i, 'Missing resolution/Hz measurements');
      ctx.assert.match(content, /\d+(\.\d+)?\s*(ms|%)/i, 'Missing latency (ms) or utilization (%) metrics');
      return { metrics: { placeholderFree: true } };
    },
  },
];
