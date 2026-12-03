import fs from 'node:fs';
import path from 'node:path';
import {
  assertThirdPartyNoticesLicenses,
  listPackagingScripts,
  readRootPackageJson,
  requireTargets,
  runWrappedScript,
} from './ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.13-01',
    tier: 1,
    features: ['F1.13'],
    title: 'README.md quickstart, pairing & campus-network guide completeness',
    description:
      'Verifies README.md exists and documents host/Windows/Mobile quickstart, campusrdp:// QR/PIN pairing, Meta TUN/aTrust/IP_UNICAST_IF campus notes, and npm.cmd PowerShell usage.',
    timeoutMs: 15000,
    async run(ctx) {
      const { 'README.md': readmePath } = requireTargets(ctx, ['README.md']);
      const text = fs.readFileSync(readmePath, 'utf8');
      ctx.assert.ok(text.trim().length >= 500, 'README.md must be substantive (>=500 chars)');

      ctx.assert.match(text, /Windows/i, 'README.md must cover Windows host & client setup');
      ctx.assert.match(text, /Mobile|PWA|Android|iOS|手机|平板/i, 'README.md must cover Mobile/Tablet PWA client');
      ctx.assert.match(text, /campusrdp:\/\/|QR|PIN/i, 'README.md must document pairing URI/QR/PIN workflow');
      ctx.assert.match(text, /Meta|TUN|aTrust|198\.18\.0\.0|IP_UNICAST_IF/i, 'README.md must document campus TUN/NIC isolation');
      ctx.assert.match(text, /npm\.cmd/i, 'README.md must document npm.cmd usage under PowerShell policy');
      return { metrics: { bytes: Buffer.byteLength(text, 'utf8') } };
    },
  },
  {
    id: 'T1-F1.13-02',
    tier: 1,
    features: ['F1.13'],
    title: 'THIRD_PARTY_NOTICES.md OSS projects, licenses & local improvements',
    description:
      'Verifies THIRD_PARTY_NOTICES.md lists upstream OSS components (FFmpeg, ws, node-forge, qrcode, PyAudioWPatch, av) with license IDs and local improvement notes.',
    timeoutMs: 15000,
    async run(ctx) {
      const { 'THIRD_PARTY_NOTICES.md': noticesPath } = requireTargets(ctx, ['THIRD_PARTY_NOTICES.md']);
      const text = fs.readFileSync(noticesPath, 'utf8');
      ctx.assert.ok(text.trim().length >= 300, 'THIRD_PARTY_NOTICES.md must be substantive');

      const requiredComponents = ['FFmpeg', 'ws', 'node-forge', 'qrcode', 'PyAudioWPatch', 'av'];
      assertThirdPartyNoticesLicenses(ctx, text, requiredComponents);
      return { metrics: { bytes: Buffer.byteLength(text, 'utf8'), verifiedComponents: requiredComponents } };
    },
  },
  {
    id: 'T1-F1.13-03',
    tier: 1,
    features: ['F1.13'],
    title: 'docs/OSS_EVALUATION.md & docs/CAMPUS_NETWORK.md completeness',
    description:
      'Verifies docs/OSS_EVALUATION.md and docs/CAMPUS_NETWORK.md exist (>=500 chars each) and cover OSS comparison plus dual-subnet 10.21.x.x / TUN exclusion / international-route isolation.',
    timeoutMs: 15000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['docs/OSS_EVALUATION.md', 'docs/CAMPUS_NETWORK.md']);
      const ossDoc = fs.readFileSync(targets['docs/OSS_EVALUATION.md'], 'utf8');
      const netDoc = fs.readFileSync(targets['docs/CAMPUS_NETWORK.md'], 'utf8');

      ctx.assert.ok(ossDoc.trim().length >= 500, 'docs/OSS_EVALUATION.md must be >= 500 chars');
      ctx.assert.ok(netDoc.trim().length >= 500, 'docs/CAMPUS_NETWORK.md must be >= 500 chars');

      ctx.assert.match(ossDoc, /Sunshine|Apollo|Moonlight|RustDesk|WebRTC/i, 'OSS_EVALUATION.md must compare OSS solutions');
      ctx.assert.match(netDoc, /10\.21\./, 'CAMPUS_NETWORK.md must document campus 10.21.x.x subnets');
      ctx.assert.match(netDoc, /198\.18\.0\.0\/15/, 'CAMPUS_NETWORK.md must document 198.18.0.0/15 exclusion');
      ctx.assert.match(netDoc, /169\.254\.0\.0\/16/, 'CAMPUS_NETWORK.md must document 169.254.0.0/16 exclusion');
      ctx.assert.match(netDoc, /IP_UNICAST_IF/i, 'CAMPUS_NETWORK.md must document IP_UNICAST_IF egress pinning');
      ctx.assert.match(netDoc, /international|海外|国际|proxy|代理/i, 'CAMPUS_NETWORK.md must address international-route/proxy isolation');

      return { metrics: { ossBytes: ossDoc.length, netBytes: netDoc.length } };
    },
  },
  {
    id: 'T1-F1.13-04',
    tier: 1,
    features: ['F1.13'],
    title: 'scripts/ one-click scripts syntax check & --help / --dry-run invocation',
    description:
      'Validates PowerShell AST syntax for all .ps1 scripts and executes each launcher in scripts/ with --help and --dry-run using shell wrappers, verifying exitCode === 0.',
    timeoutMs: 30000,
    async run(ctx) {
      const scripts = listPackagingScripts(ctx);
      const checked = [];

      for (const scriptPath of scripts) {
        const ext = path.extname(scriptPath).toLowerCase();
        if (ext === '.ps1') {
          const psCheck = await ctx.proc.runCli(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              "$errors = $null; $tokens = $null; [System.Management.Automation.Language.Parser]::ParseFile($env:TARGET_PS1, [ref]$tokens, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }",
            ],
            {
              cwd: ctx.workspaceRoot,
              env: { TARGET_PS1: scriptPath },
              timeoutMs: 10000,
            }
          );
          ctx.assert.equal(psCheck.exitCode, 0, `PowerShell syntax error in ${path.basename(scriptPath)}: ${psCheck.stdout} ${psCheck.stderr}`);
        }

        const helpRes = await runWrappedScript(ctx, scriptPath, ['--help'], { timeoutMs: 10000 });
        ctx.assert.equal(helpRes.exitCode, 0, `${path.basename(scriptPath)} --help exited with ${helpRes.exitCode}: ${helpRes.stderr}`);
        ctx.assert.ok((helpRes.stdout + helpRes.stderr).trim().length > 0, `${path.basename(scriptPath)} --help produced empty output`);

        const dryRes = await runWrappedScript(ctx, scriptPath, ['--dry-run'], { timeoutMs: 10000 });
        ctx.assert.equal(dryRes.exitCode, 0, `${path.basename(scriptPath)} --dry-run exited with ${dryRes.exitCode}: ${dryRes.stderr}`);
        checked.push(path.basename(scriptPath));
      }

      return { metrics: { scriptsVerified: checked } };
    },
  },
  {
    id: 'T1-F1.13-05',
    tier: 1,
    features: ['F1.13'],
    title: 'Parent workspace integrity baseline (18 pre-existing entries intact)',
    description:
      'Executes ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot) and asserts all 18 pre-existing files/folders outside campus_remote_desktop remain unmodified with zero symlinks or unexpected siblings.',
    timeoutMs: 15000,
    async run(ctx) {
      const baseline = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(
        baseline.ok,
        true,
        `Parent workspace integrity check failed: ${JSON.stringify(baseline)}`
      );
      ctx.assert.equal(baseline.baselineCount, 18);
      ctx.assert.equal(baseline.observedCount, 19);
      ctx.assert.equal(baseline.campusRemoteDesktopExists, true);
      ctx.assert.deepEqual(baseline.missingEntries, []);
      ctx.assert.deepEqual(baseline.unexpectedEntries, []);
      ctx.assert.deepEqual(baseline.typeMismatches, []);
      ctx.assert.deepEqual(baseline.modifiedFiles, []);
      ctx.assert.deepEqual(baseline.symlinkEntries, []);
      return { metrics: baseline };
    },
  },
  {
    id: 'T1-F1.13-06',
    tier: 1,
    features: ['F1.13'],
    title: 'Root manifest (package.json, pyproject.toml) & THIRD_PARTY_NOTICES.md alignment',
    description:
      'Verifies all runtime dependencies in package.json and pyproject.toml plus vendor/ffmpeg are acknowledged in THIRD_PARTY_NOTICES.md and package.json script targets exist.',
    timeoutMs: 15000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['THIRD_PARTY_NOTICES.md', 'pyproject.toml']);
      const pkg = readRootPackageJson(ctx);
      const notices = fs.readFileSync(targets['THIRD_PARTY_NOTICES.md'], 'utf8');
      const pyproj = fs.readFileSync(targets['pyproject.toml'], 'utf8');

      for (const dep of Object.keys(pkg.dependencies || {})) {
        ctx.assert.match(
          notices,
          new RegExp(dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
          `package.json dependency "${dep}" missing from THIRD_PARTY_NOTICES.md`
        );
      }

      for (const pyDep of ['PyAudioWPatch', 'av', 'numpy', 'pycaw', 'comtypes', 'psutil']) {
        ctx.assert.ok(pyproj.includes(pyDep), `Expected ${pyDep} in pyproject.toml`);
        ctx.assert.match(
          notices,
          new RegExp(pyDep, 'i'),
          `pyproject.toml dependency "${pyDep}" missing from THIRD_PARTY_NOTICES.md`
        );
      }

      ctx.assert.match(notices, /ffmpeg/i, 'vendor/ffmpeg must be attributed in THIRD_PARTY_NOTICES.md');

      // Check local file references in package.json scripts
      const resolvedScripts = [];
      const scriptDirs =
        '(?:network|host-agent|transport|benchmarks|client-win|client-mobile|client-shared|super-screen|scripts)';
      const scriptTargetRe = new RegExp(
        `(?:"(${scriptDirs}[\\\\/][^"]+)"|'(${scriptDirs}[\\\\/][^']+)'|(?:^|\\s)(${scriptDirs}[\\\\/][^\\s"']+))`,
        'g'
      );
      for (const [name, cmdLine] of Object.entries(pkg.scripts || {})) {
        for (const fileMatch of String(cmdLine).matchAll(scriptTargetRe)) {
          const targetRel = fileMatch[1] || fileMatch[2] || fileMatch[3];
          const targetPath = path.join(ctx.workspaceRoot, targetRel);
          ctx.assert.assertTargetExists(targetPath, `package.json script "${name}" target missing: ${targetRel}`);
          resolvedScripts.push({ name, target: targetRel });
        }
      }

      return { metrics: { resolvedScripts } };
    },
  },
];
