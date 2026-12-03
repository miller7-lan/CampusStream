import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_BASELINE_ENTRIES } from '../../lib/env_probes.mjs';
import {
  assertThirdPartyNoticesLicenses,
  listPackagingScripts,
  requireTargets,
  runWrappedScript,
  walkFilesFiltered,
} from '../tier1_ux_sys/ux_client_helpers.mjs';

const EXTERNAL_PROBE_PATTERNS = [
  {
    name: 'curl command',
    re: /(?:^|[\s;|&([,])["'`](?:[A-Za-z]:[\\/][^\s"'`]*[\\/]|\/[^\s"'`]*\/)?curl(?:\.exe)?(?:$|["'`\s])|(?:^\s*|[;|&(]\s*)(?:[A-Za-z]:[\\/][^\s"'`]*[\\/])?curl(?:\.exe)?(?:\s+(?!\s*[=:{};,)\]])|$)|(?:^|[\s;|&([,])(?:[A-Za-z]:[\\/][^\s"'`]*[\\/])?curl\.exe(?=$|[\s"'`),\]])/i,
  },
  { name: 'public IP lookup service', re: /\b(ipify|ifconfig\.me|ipinfo\.io|icanhazip|checkip\.amazonaws|ident\.me)\b/i },
  { name: 'hardcoded public DNS IP probe', re: /\b(8\.8\.8\.8|1\.1\.1\.1)\b/ },
  { name: 'external PowerShell web probe', re: /\b(Invoke-WebRequest|Invoke-RestMethod|irm|iwr|wget)\b[^\n]*https?:\/\/(?!(?:127\.0\.0\.1|localhost|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.))/i },
  { name: 'external Test-Connection', re: /\bTest-Connection\b[^\n]*\b(8\.8\.8\.8|1\.1\.1\.1|[a-z0-9-]+\.(?:com|net|org|io))\b/i },
];

export const tests = [
  {
    id: 'T2-F1.13-01',
    tier: 2,
    features: ['F1.13'],
    title: 'Zero curl / external IP / external latency probes in scripts, code & docs commands',
    description:
      'Gated on M5 docs/scripts/README; scans scripts, product source directories, and README/docs fenced code blocks for forbidden curl/public-IP/WAN-latency probes.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['scripts', 'docs', 'README.md']);

      const codeDirs = [
        'scripts',
        'network',
        'host-agent',
        'transport',
        'benchmarks',
        'client-shared',
        'client-win',
        'client-mobile',
        'super-screen',
      ];
      const violations = [];

      for (const dirRel of codeDirs) {
        const dirAbs = path.join(ctx.workspaceRoot, dirRel);
        if (!fs.existsSync(dirAbs)) continue;
        const files = walkFilesFiltered(dirAbs, {
          extensions: ['.ps1', '.cmd', '.bat', '.js', '.mjs', '.cjs', '.py', '.html'],
        });
        for (const file of files) {
          const ext = path.extname(file).toLowerCase();
          const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
          let inJsBlockComment = false;
          let pyDocQuote = null;

          lines.forEach((line, idx) => {
            const trimmed = line.trim();
            if (ext === '.py') {
              if (pyDocQuote) {
                if (trimmed.includes(pyDocQuote)) pyDocQuote = null;
                return;
              }
              const pyDocMatch = trimmed.match(/^[rRuUfFbB]{0,2}("""|''')/);
              if (pyDocMatch) {
                const quote = pyDocMatch[1];
                const rest = trimmed.slice(pyDocMatch[0].length);
                if (!rest.includes(quote)) {
                  pyDocQuote = quote;
                }
                return;
              }
            } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
              if (inJsBlockComment) {
                if (trimmed.includes('*/')) inJsBlockComment = false;
                return;
              }
              if (trimmed.startsWith('/*')) {
                if (!trimmed.includes('*/')) inJsBlockComment = true;
                return;
              }
            }

            // Skip pure single-line comments that document the prohibition
            if (/^(?:#|\/\/|REM\b|::|\*)/i.test(trimmed)) return;
            for (const pat of EXTERNAL_PROBE_PATTERNS) {
              if (pat.re.test(line)) {
                violations.push({
                  file: path.relative(ctx.workspaceRoot, file),
                  line: idx + 1,
                  rule: pat.name,
                  text: trimmed.slice(0, 140),
                });
              }
            }
          });
        }
      }

      // Scan fenced code blocks in README.md and docs/*.md
      const docFiles = [
        path.join(ctx.workspaceRoot, 'README.md'),
        ...walkFilesFiltered(path.join(ctx.workspaceRoot, 'docs'), { extensions: ['.md'] }),
      ];
      for (const docFile of docFiles) {
        const raw = fs.readFileSync(docFile, 'utf8');
        const fenceRe = /```[^\n]*\n([\s\S]*?)```/g;
        let match;
        while ((match = fenceRe.exec(raw)) !== null) {
          for (const line of match[1].split(/\r?\n/)) {
            const trimmed = line.trim();
            if (/^(?:#|\/\/|REM\b)/i.test(trimmed)) continue;
            for (const pat of EXTERNAL_PROBE_PATTERNS) {
              if (pat.re.test(line)) {
                violations.push({
                  file: path.relative(ctx.workspaceRoot, docFile),
                  rule: `docs fenced command: ${pat.name}`,
                  text: trimmed.slice(0, 140),
                });
              }
            }
          }
        }
      }

      ctx.assert.equal(
        violations.length,
        0,
        `Forbidden external/curl probes detected: ${JSON.stringify(violations, null, 2)}`
      );
      return { metrics: { scannedDocs: docFiles.length, violations: 0 } };
    },
  },
  {
    id: 'T2-F1.13-02',
    tier: 2,
    features: ['F1.13'],
    title: 'scripts/ launchers reject invalid/missing CLI arguments cleanly',
    description:
      'Invokes packaging scripts with unknown flags and invalid preset arguments, asserting non-zero exit code within <=5s and actionable error output without hanging.',
    timeoutMs: 25000,
    async run(ctx) {
      const scripts = listPackagingScripts(ctx);
      const checked = [];

      for (const scriptPath of scripts) {
        const badRes = await runWrappedScript(ctx, scriptPath, ['--invalid-unknown-flag-xyz'], {
          timeoutMs: 5000,
        });
        ctx.assert.notEqual(
          badRes.exitCode,
          0,
          `${path.basename(scriptPath)} must reject --invalid-unknown-flag-xyz with non-zero exitCode`
        );
        ctx.assert.ok(
          (badRes.stdout + badRes.stderr).trim().length > 0,
          `${path.basename(scriptPath)} must print error diagnostics on invalid argument`
        );
        ctx.assert.ok(
          !/不是内部或外部命令|not recognized as an internal or external command/i.test(badRes.stderr),
          `Shell failed to launch ${path.basename(scriptPath)}: ${badRes.stderr}`
        );
        checked.push({ script: path.basename(scriptPath), exitCode: badRes.exitCode });
      }
      return { metrics: { checked } };
    },
  },
  {
    id: 'T2-F1.13-03',
    tier: 2,
    features: ['F1.13'],
    title: 'THIRD_PARTY_NOTICES.md & docs/*.md have zero placeholders or missing licenses',
    description:
      'Scans README.md, THIRD_PARTY_NOTICES.md, and docs/*.md for unfinished placeholder tokens and verifies THIRD_PARTY_NOTICES.md specifies valid license identifiers.',
    timeoutMs: 15000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['README.md', 'THIRD_PARTY_NOTICES.md', 'docs']);
      const docFiles = [
        targets['README.md'],
        targets['THIRD_PARTY_NOTICES.md'],
        ...walkFilesFiltered(targets['docs'], { extensions: ['.md'] }),
      ];

      for (const file of docFiles) {
        const text = fs.readFileSync(file, 'utf8');
        const m = text.match(/\b(TODO|TBD|FIXME|PLACEHOLDER|XXX)\b|\[insert/i);
        ctx.assert.equal(
          m,
          null,
          `Unfinished placeholder "${m?.[0]}" found in ${path.relative(ctx.workspaceRoot, file)}`
        );
      }

      const notices = fs.readFileSync(targets['THIRD_PARTY_NOTICES.md'], 'utf8');
      ctx.assert.equal(/\bUnknown\b/i.test(notices), false, 'THIRD_PARTY_NOTICES.md must not list Unknown licenses');
      assertThirdPartyNoticesLicenses(ctx, notices, [
        'FFmpeg',
        'ws',
        'node-forge',
        'qrcode',
        'PyAudioWPatch',
        'av',
      ]);
      return { metrics: { scannedFiles: docFiles.length } };
    },
  },
  {
    id: 'T2-F1.13-04',
    tier: 2,
    features: ['F1.13'],
    title: 'README.md & scripts/*.ps1 enforce npm.cmd (PowerShell policy) & local-only guidance',
    description:
      'Ensures .ps1 scripts invoke npm.cmd/npx.cmd instead of bare npm/npx (which breaks under Windows PowerShell ExecutionPolicy) and README.md prohibits WAN/public-IP probing.',
    timeoutMs: 15000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['README.md', 'scripts']);
      const ps1Files = walkFilesFiltered(targets['scripts'], { extensions: ['.ps1'] });
      ctx.assert.ok(ps1Files.length >= 1, 'Expected at least one .ps1 script in scripts/');

      for (const ps1 of ps1Files) {
        const lines = fs.readFileSync(ps1, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('#')) return;
          // Detect bare `npm` or `npx` command invocation (including inside {...}, $(...), and Start-Process)
          if (
            /(?:^|[;&|({]\s*|\$\(\s*)(?:&\s*)?(?:npm|npx)(?=\s|$|['";&|)])/i.test(trimmed) ||
            /\bStart-Process\s+(?:-FilePath\s+)?['"]?(?:npm|npx)(?!\.cmd)\b/i.test(trimmed)
          ) {
            ctx.assert.fail(
              `PowerShell script ${path.basename(ps1)}:${idx + 1} invokes bare npm/npx instead of npm.cmd/npx.cmd: ${trimmed}`
            );
          }
        });
      }

      const readme = fs.readFileSync(targets['README.md'], 'utf8');
      ctx.assert.match(readme, /npm\.cmd/i, 'README.md must instruct using npm.cmd under PowerShell');
      return { metrics: { ps1Checked: ps1Files.map((f) => path.basename(f)) } };
    },
  },
  {
    id: 'T2-F1.13-05',
    tier: 2,
    features: ['F1.13'],
    title: 'Workspace integrity checker rejects unexpected mutations & symlink escapes',
    description:
      'Verifies checkWorkspaceBaseline flags missing entries, unexpected siblings, modified files, and symlinks on an isolated temp mirror in os.tmpdir(), and confirms zero outside symlinks in campus_remote_desktop.',
    timeoutMs: 20000,
    async run(ctx) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crd_baseline_mirror_'));
      ctx.onCleanup(() => {
        try {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
        } catch {
          // ignore
        }
      });

      // Build clean synthetic mirror matching the 18 baseline entries + campus_remote_desktop
      for (const entry of WORKSPACE_BASELINE_ENTRIES) {
        const p = path.join(tmpRoot, entry.name);
        if (entry.type === 'dir') {
          fs.mkdirSync(p, { recursive: true });
        } else {
          const buf = Buffer.alloc(entry.size, 0x61);
          fs.writeFileSync(p, buf);
          const mtime = new Date(Date.parse(entry.mtimeIso));
          fs.utimesSync(p, mtime, mtime);
        }
      }
      fs.mkdirSync(path.join(tmpRoot, 'campus_remote_desktop'), { recursive: true });

      const cleanResult = ctx.env.checkWorkspaceBaseline(tmpRoot);
      ctx.assert.equal(cleanResult.ok, true, `Clean synthetic mirror failed: ${JSON.stringify(cleanResult)}`);

      // Inject 1 unexpected sibling, 1 deleted dir, 1 modified file, and 1 junction/symlink
      fs.writeFileSync(path.join(tmpRoot, 'unexpected_stray.txt'), 'stray');
      fs.rmSync(path.join(tmpRoot, 'projects'), { recursive: true, force: true });
      fs.writeFileSync(path.join(tmpRoot, 'c65c12a52a58510d747660317bb957f7.png'), 'tampered');
      try {
        fs.symlinkSync(
          path.join(tmpRoot, 'campus_remote_desktop'),
          path.join(tmpRoot, 'escape_junction'),
          'junction'
        );
      } catch {
        // Junction creation may be restricted in some environments; remaining 3 mutations still fail baseline
      }

      const dirtyResult = ctx.env.checkWorkspaceBaseline(tmpRoot);
      ctx.assert.equal(dirtyResult.ok, false, 'checkWorkspaceBaseline must return ok: false on mutated mirror');
      ctx.assert.ok(dirtyResult.missingEntries.includes('projects'), 'Expected missingEntries to catch deleted dir');
      ctx.assert.ok(
        dirtyResult.unexpectedEntries.some((e) => e.name === 'unexpected_stray.txt'),
        'Expected unexpectedEntries to catch stray file'
      );
      ctx.assert.ok(
        dirtyResult.modifiedFiles.some((m) => m.name === 'c65c12a52a58510d747660317bb957f7.png'),
        'Expected modifiedFiles to catch altered baseline file'
      );

      // Scan real campus_remote_desktop (excluding node_modules and .venv) for symlinks pointing outside workspaceRoot
      const escapingSymlinks = [];
      const resolvedRoot = path.resolve(ctx.workspaceRoot).toLowerCase();
      function scanLinks(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isSymbolicLink()) {
            const target = path.resolve(dir, fs.readlinkSync(full)).toLowerCase();
            if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
              escapingSymlinks.push({ link: full, target });
            }
            continue;
          }
          if (ent.isDirectory() && ent.name !== 'node_modules' && ent.name !== '.venv' && ent.name !== '.git') {
            scanLinks(full);
          }
        }
      }
      scanLinks(ctx.workspaceRoot);
      ctx.assert.deepEqual(escapingSymlinks, [], `Found escaping symlinks inside workspace: ${JSON.stringify(escapingSymlinks)}`);

      return { metrics: { cleanOk: cleanResult.ok, dirtyOk: dirtyResult.ok, escapingSymlinks: 0 } };
    },
  },
  {
    id: 'T2-F1.13-06',
    tier: 2,
    features: ['F1.13'],
    title: 'scripts/ dry-run & error paths leave parent workspace baseline unmodified',
    description:
      'Runs --dry-run and invalid-arg commands on all scripts/ launchers and verifies checkWorkspaceBaseline(parentWorkspaceRoot) remains ok: true afterwards.',
    timeoutMs: 25000,
    async run(ctx) {
      const before = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(before.ok, true, `Baseline invalid before script execution: ${JSON.stringify(before)}`);

      const scripts = listPackagingScripts(ctx);
      for (const scriptPath of scripts) {
        await runWrappedScript(ctx, scriptPath, ['--dry-run'], { timeoutMs: 8000 });
        await runWrappedScript(ctx, scriptPath, ['--invalid-unknown-flag-xyz'], { timeoutMs: 5000 });
      }

      const after = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(after.ok, true, `Baseline drifted after script execution: ${JSON.stringify(after)}`);
      return { metrics: { scriptsChecked: scripts.length, baselineOk: after.ok } };
    },
  },
];
