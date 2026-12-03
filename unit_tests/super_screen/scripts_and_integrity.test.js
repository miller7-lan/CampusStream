import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function runExec(cmd, args, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
      });
    });
  });
}

const BASELINE_DIRS = [
  'chat bot in wechat',
  'manim视频',
  'projects',
  '病例10_宫颈鳞癌放化疗后MHT多学科协同',
  '病例11_围绝经期子宫腺肌症芬悦宁管理',
  '病例3_早发子宫内膜癌术后低剂量MHT管理',
  '病例4_POI伴经期头痛MHT阶梯换药管理',
  '病例5_全宫切除伴偏头痛改用经皮雌二醇',
  '病例6_MHT停药致异常出血与宫内光团',
  '病例7_长期MHT合并GSM联合普罗雌烯管理',
  '病例8_内膜癌放疗后拒绝全身HRT局用管理',
  '病例9_围绝经期内膜增厚撤退后序贯MHT',
];

const BASELINE_FILES = [
  'c65c12a52a58510d747660317bb957f7.png',
  '病例1_例练经典平台填报速贴版.md',
  '病例1_年轻未成熟畸胎瘤术后MHT规范管理.docx',
  '病例2_例练经典平台填报速贴版.md',
  '病例2_早发性卵巢功能不全50岁MHT减量管理.docx',
  '病例大赛投稿计划书.md',
];

test('All PowerShell scripts in scripts/ pass PS 5.1 AST syntax parsing', async () => {
  const scriptsDir = path.join(REPO_ROOT, 'scripts');
  const ps1Files = fs.readdirSync(scriptsDir).filter((f) => f.endsWith('.ps1'));
  assert.ok(ps1Files.length >= 4);

  for (const file of ps1Files) {
    const fullPath = path.join(scriptsDir, file);
    const psCmd =
      `$tokens = $null; $errors = $null; ` +
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${fullPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); ` +
      `if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
    const res = await runExec('powershell.exe', ['-NoProfile', '-Command', psCmd]);
    assert.equal(res.code, 0, `ParseFile failed for ${file}: ${res.stderr}`);
  }
});

test('start-host.{ps1,bat} and start-client.{ps1,bat} support --help and --dry-run with arg passthrough', async () => {
  const hostHelp = await runExec('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'scripts/start-host.ps1',
    '--help',
  ]);
  assert.equal(hostHelp.code, 0);
  assert.match(hostHelp.stdout, /host_daemon\.js/);

  const hostDry = await runExec('cmd.exe', [
    '/c',
    'scripts\\start-host.bat',
    '--dry-run',
    '--allow-loopback',
    '--nic',
    'WLAN 4',
    '--pin',
    '123456',
  ]);
  assert.equal(hostDry.code, 0, hostDry.stderr);
  assert.match(hostDry.stdout, /DRY RUN/);
  assert.match(hostDry.stdout, /--allow-loopback/);
  assert.match(hostDry.stdout, /--nic WLAN 4/);
  assert.match(hostDry.stdout, /--pin 123456/);

  const clientHelp = await runExec('cmd.exe', ['/c', 'scripts\\start-client.bat', '--help']);
  assert.equal(clientHelp.code, 0, clientHelp.stderr);
  assert.match(clientHelp.stdout, /win_client\.js/);
  assert.match(clientHelp.stdout, /--uri/);

  const clientDry = await runExec('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'scripts/start-client.ps1',
    '--dry-run',
    '--allow-loopback',
    '--nic',
    'WLAN 4',
    '--pin',
    '654321',
  ]);
  assert.equal(clientDry.code, 0, clientDry.stderr);
  assert.match(clientDry.stdout, /DRY RUN/);
  assert.match(clientDry.stdout, /--allow-loopback/);
  assert.match(clientDry.stdout, /--nic WLAN 4/);
  assert.match(clientDry.stdout, /--pin 654321/);
});

test('check-network.ps1 runs strictly locally and rejects Meta TUN and APIPA', async () => {
  const res = await runExec('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'scripts/check-network.ps1',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.valid));
  assert.ok(Array.isArray(parsed.rejected));
  for (const nic of parsed.valid) {
    assert.ok(!nic.ipv4.startsWith('198.18.') && !nic.ipv4.startsWith('198.19.'), 'Meta TUN leaked into valid');
    assert.ok(!nic.ipv4.startsWith('169.254.'), 'APIPA leaked into valid');
  }
});

test('check-workspace-integrity.ps1 passes on real workspace and detects missing, extra, or .agents violations', async () => {
  const realRes = await runExec('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'scripts/check-workspace-integrity.ps1',
    '--json',
  ]);
  assert.equal(realRes.code, 0, realRes.stdout + realRes.stderr);
  const realJson = JSON.parse(realRes.stdout);
  assert.equal(realJson.ok, true);
  assert.equal(realJson.actualTopLevelCount, 19);
  assert.equal(realJson.agentsMatchesInProject.length, 0);

  // Fixture tests in temp dir
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs_integrity_'));
  try {
    for (const d of BASELINE_DIRS) fs.mkdirSync(path.join(tmpRoot, d));
    for (const f of BASELINE_FILES) fs.writeFileSync(path.join(tmpRoot, f), 'ok');
    fs.mkdirSync(path.join(tmpRoot, 'campus_remote_desktop'));

    const okMock = await runExec('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'scripts/check-workspace-integrity.ps1',
      '--json',
      '--workspace-root',
      tmpRoot,
    ]);
    assert.equal(okMock.code, 0, okMock.stdout);

    // Case (a): missing Chinese file
    const missingPath = path.join(tmpRoot, BASELINE_FILES[1]);
    fs.unlinkSync(missingPath);
    const missMock = await runExec('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'scripts/check-workspace-integrity.ps1',
      '--json',
      '--workspace-root',
      tmpRoot,
    ]);
    assert.notEqual(missMock.code, 0);
    assert.equal(JSON.parse(missMock.stdout).missingFiles.length, 1);
    fs.writeFileSync(missingPath, 'ok');

    // Case (b): extra unexpected file
    const extraPath = path.join(tmpRoot, 'unexpected.txt');
    fs.writeFileSync(extraPath, 'bad');
    const extraMock = await runExec('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'scripts/check-workspace-integrity.ps1',
      '--json',
      '--workspace-root',
      tmpRoot,
    ]);
    assert.notEqual(extraMock.code, 0);
    assert.deepEqual(JSON.parse(extraMock.stdout).unexpectedEntries, ['unexpected.txt']);
    fs.unlinkSync(extraPath);

    // Case (c): .agents inside mock campus_remote_desktop
    fs.mkdirSync(path.join(tmpRoot, 'campus_remote_desktop', '.agents'));
    const agentsMock = await runExec('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'scripts/check-workspace-integrity.ps1',
      '--json',
      '--workspace-root',
      tmpRoot,
    ]);
    assert.notEqual(agentsMock.code, 0);
    assert.equal(JSON.parse(agentsMock.stdout).agentsMatchesInProject.length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
