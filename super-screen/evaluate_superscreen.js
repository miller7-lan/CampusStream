import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuperScreenCli } from './cli.js';
import { resolvePythonRunner } from './display_topology.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

function killProcessTreeWindows(pid) {
  return new Promise((resolve) => {
    if (!pid || process.platform !== 'win32') {
      resolve(false);
      return;
    }
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      (err) => resolve(!err)
    );
  });
}

export function listRunningFfmpegPids() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve([]);
      return;
    }
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        '@(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id) | ConvertTo-Json -Compress',
      ],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? parsed.map(Number) : [Number(parsed)]);
        } catch {
          resolve([]);
        }
      }
    );
  });
}

export async function runSuperScreenEvaluation(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const scriptPath = path.join(repoRoot, 'super-screen', 'evaluate_superscreen.py');
  const outputJson =
    options.outputJson || path.join(repoRoot, 'super-screen', 'reports', 'superscreen_eval_latest.json');
  const outputMd = options.outputMd || path.join(repoRoot, 'docs', 'SUPER_SCREEN_EVALUATION.md');
  const duration = options.duration ?? 2.0;
  const testpatternSec = options.testpatternSec ?? 1.0;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid --duration '${duration}': must be a finite positive number`);
  }
  if (!Number.isFinite(testpatternSec) || testpatternSec <= 0) {
    throw new Error(`Invalid --testpattern-sec '${testpatternSec}': must be a finite positive number`);
  }
  const skipTestpattern = Boolean(options.skipTestpattern);
  const timeoutMs = options.timeoutMs ?? 90000;

  const { command, baseArgs } = resolvePythonRunner(repoRoot);
  const pyArgs = [
    ...baseArgs,
    scriptPath,
    '--duration',
    String(duration),
    '--testpattern-sec',
    String(testpatternSec),
    '--output-json',
    outputJson,
    '--output-md',
    outputMd,
  ];
  if (skipTestpattern) {
    pyArgs.push('--skip-testpattern');
  }

  const prePids = await listRunningFfmpegPids();

  const summary = await new Promise((resolve, reject) => {
    const child = spawn(command, pyArgs, {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      await killProcessTreeWindows(child.pid);
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      reject(new Error(`evaluate_superscreen.py timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`evaluate_superscreen.py exited ${code}: ${stderr || stdout}`));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  const report = JSON.parse(fs.readFileSync(outputJson, 'utf8'));
  const postPids = await listRunningFfmpegPids();
  const ownSpawned = new Set(report.processAudit?.spawnedFfmpegPids || []);
  const ownLeaked = new Set(report.processAudit?.leakedFfmpegPids || []);
  const leakedPids = Array.from(
    new Set([
      ...ownLeaked,
      ...postPids.filter((pid) => ownSpawned.has(pid)),
    ])
  ).sort((a, b) => a - b);
  if (leakedPids.length > 0) {
    throw new Error(`Leaked own ffmpeg.exe processes detected after evaluation: ${leakedPids.join(', ')}`);
  }

  return { report, summary, outputJson, outputMd, leakedPids, prePids };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--action')) {
    try {
      const cliRes = await runSuperScreenCli(argv);
      console.log(JSON.stringify(cliRes, null, 2));
      if (cliRes && cliRes.ok === false && cliRes.supported === undefined) {
        process.exitCode = 1;
      }
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: err.message }));
      process.exitCode = 1;
    }
  } else {
    const opts = {};
    try {
      for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        const next = (flag) => {
          if (i + 1 >= argv.length) {
            throw new Error(`Missing value for CLI option: ${flag}`);
          }
          i += 1;
          return argv[i];
        };
        const nextPosNum = (flag) => {
          const raw = next(flag);
          const trimmed = String(raw).trim();
          const val = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
          if (!Number.isFinite(val) || val <= 0) {
            throw new Error(`Invalid ${flag} value '${raw}': must be a finite positive number`);
          }
          return val;
        };
        if (a === '--duration') opts.duration = nextPosNum(a);
        else if (a === '--testpattern-sec') opts.testpatternSec = nextPosNum(a);
        else if (a === '--skip-testpattern') opts.skipTestpattern = true;
        else if (a === '--output-json') opts.outputJson = path.resolve(next(a));
        else if (a === '--output-md') opts.outputMd = path.resolve(next(a));
        else throw new Error(`Unknown CLI option: ${a}`);
      }
      const res = await runSuperScreenEvaluation(opts);
      console.log(
        JSON.stringify(
          {
            ok: true,
            decision: res.report.decision.virtualDisplayDriver,
            win32MultiMonitorControl: res.report.decision.win32MultiMonitorControl,
            blockingFailedGates: res.report.decision.blockingFailedGates,
            leakedFfmpegCount: res.report.processAudit.leakedFfmpegCount,
            outputJson: res.outputJson,
            outputMd: res.outputMd,
          },
          null,
          2
        )
      );
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: err.message }));
      process.exitCode = 1;
    }
  }
}
