const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...opts });
}

function listFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function isMachO(filePath) {
  try {
    const out = run('file', ['-b', filePath]);
    return out.includes('Mach-O');
  } catch {
    return false;
  }
}

function assertArm64MachO(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required macOS binary (${label}): ${filePath}`);
  }
  const info = run('file', ['-b', filePath]).trim();
  if (!info.includes('Mach-O') || !info.includes('arm64')) {
    throw new Error(`Expected arm64 Mach-O for ${label} (${filePath}), got: ${info}`);
  }
}

function signAdHoc(targetPath, entitlementsPath = null) {
  const args = ['--force', '--sign', '-', '--timestamp=none'];
  if (entitlementsPath && fs.existsSync(entitlementsPath)) {
    args.push('--entitlements', entitlementsPath);
  }
  args.push(targetPath);
  execFileSync('codesign', args, { stdio: 'inherit' });
}

function signAppInsideOut(appPath, entitlementsPath) {
  try {
    execFileSync('xattr', ['-cr', appPath], { stdio: 'inherit' });
  } catch {
    // ignore if xattr has nothing to clear
  }

  const coreDir = path.join(appPath, 'Contents', 'Resources', 'core');
  const coreFiles = listFilesRecursive(coreDir);
  const coreMachOs = coreFiles.filter((f) => isMachO(f));
  const coreLibs = coreMachOs.filter((f) => /\.(dylib|so|node)$/i.test(f));
  const coreBins = coreMachOs.filter((f) => !/\.(dylib|so|node)$/i.test(f));

  for (const lib of coreLibs) {
    signAdHoc(lib);
  }
  for (const bin of coreBins) {
    signAdHoc(bin);
  }

  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');
  if (fs.existsSync(frameworksDir)) {
    const fwEntries = fs.readdirSync(frameworksDir, { withFileTypes: true });
    for (const entry of fwEntries) {
      const full = path.join(frameworksDir, entry.name);
      if (entry.name.endsWith('.framework')) {
        const innerFiles = listFilesRecursive(full).filter((f) => isMachO(f));
        const innerLibs = innerFiles.filter((f) => /\.(dylib|so)$/i.test(f));
        const innerOthers = innerFiles.filter((f) => !/\.(dylib|so)$/i.test(f));
        for (const lib of innerLibs) signAdHoc(lib);
        for (const bin of innerOthers) signAdHoc(bin);
        const versionA = path.join(full, 'Versions', 'A');
        signAdHoc(fs.existsSync(versionA) ? versionA : full);
      }
    }
    for (const entry of fwEntries) {
      const full = path.join(frameworksDir, entry.name);
      if (entry.name.endsWith('.app')) {
        const innerFiles = listFilesRecursive(full).filter((f) => isMachO(f));
        for (const bin of innerFiles) {
          signAdHoc(bin, entitlementsPath);
        }
        signAdHoc(full, entitlementsPath);
      }
    }
  }

  const mainExe = path.join(appPath, 'Contents', 'MacOS', 'CampusStream');
  if (fs.existsSync(mainExe)) {
    signAdHoc(mainExe, entitlementsPath);
  }
  signAdHoc(appPath, entitlementsPath);

  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  });
}

function verifyInfoPlist(appPath) {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) {
    throw new Error(`Missing Info.plist: ${plistPath}`);
  }
  const requiredKeys = [
    'NSScreenCaptureUsageDescription',
    'NSMicrophoneUsageDescription',
    'NSAccessibilityUsageDescription',
    'NSLocalNetworkUsageDescription',
  ];
  for (const key of requiredKeys) {
    const val = run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath]).trim();
    if (!val) {
      throw new Error(`Empty Info.plist key: ${key}`);
    }
  }
  const bonjour = run('/usr/libexec/PlistBuddy', ['-c', 'Print :NSBonjourServices', plistPath]).trim();
  if (!bonjour.includes('_campusrdp._udp')) {
    throw new Error(`Info.plist NSBonjourServices missing _campusrdp._udp: ${bonjour}`);
  }
}

function ensureExecutableModes(coreDir) {
  const execTargets = [
    path.join(coreDir, 'network', 'native', 'darwin_net.node'),
    path.join(coreDir, 'host-agent', 'native', 'system_audio'),
    path.join(coreDir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg'),
    path.join(coreDir, 'vendor', 'ffmpeg', 'bin', 'ffprobe'),
    path.join(coreDir, 'vendor', 'python', 'bin', 'python3'),
  ];
  for (const target of execTargets) {
    if (fs.existsSync(target) && !fs.lstatSync(target).isSymbolicLink()) {
      fs.chmodSync(target, 0o755);
    }
  }
}

module.exports = async function afterPackMac(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  const entitlementsPath = path.resolve(__dirname, 'entitlements.mac.plist');
  const coreDir = path.join(appPath, 'Contents', 'Resources', 'core');

  verifyInfoPlist(appPath);
  ensureExecutableModes(coreDir);

  if (process.env.CAMPUS_SKIP_RUNTIME_VERIFY !== '1') {
    assertArm64MachO(path.join(coreDir, 'network', 'native', 'darwin_net.node'), 'darwin_net.node');
    assertArm64MachO(path.join(coreDir, 'host-agent', 'native', 'system_audio'), 'system_audio');
    assertArm64MachO(path.join(coreDir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg'), 'ffmpeg');
    assertArm64MachO(path.join(coreDir, 'vendor', 'ffmpeg', 'bin', 'ffprobe'), 'ffprobe');
    assertArm64MachO(path.join(coreDir, 'vendor', 'python', 'bin', 'python3'), 'bundled python3');
  }

  signAppInsideOut(appPath, entitlementsPath);
};
