const fs = require('node:fs');
const path = require('node:path');

function hasHostRuntime(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'host-agent', 'agent.py')) &&
    (process.platform === 'darwin' || fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe')))
  );
}

function hasVenvPython(dir) {
  if (!dir) return false;
  const executable = process.platform === 'darwin' ? ['bin', 'python'] : ['Scripts', 'python.exe'];
  return fs.existsSync(path.join(dir, '.venv', ...executable));
}

function resolveCorePaths() {
  const packagedCore = process.resourcesPath
    ? path.join(process.resourcesPath, 'core')
    : null;
  const isPackaged = Boolean(
    packagedCore && fs.existsSync(path.join(packagedCore, 'package.json'))
  );
  const devRoot = path.resolve(__dirname, '..', '..');
  const coreRoot = isPackaged ? packagedCore : devRoot;

  const exeAncestorRoot = path.resolve(path.dirname(process.execPath), '..', '..', '..');
  const candidates = [
    coreRoot,
    exeAncestorRoot,
    devRoot,
  ];

  let hostRepoRoot = coreRoot;
  for (const cand of candidates) {
    if (hasHostRuntime(cand) && hasVenvPython(cand)) {
      hostRepoRoot = cand;
      break;
    }
  }
  if (!hasHostRuntime(hostRepoRoot)) {
    for (const cand of candidates) {
      if (hasHostRuntime(cand)) {
        hostRepoRoot = cand;
        break;
      }
    }
  }

  return {
    isPackaged,
    coreRoot,
    hostRepoRoot,
    hasVenv: hasVenvPython(hostRepoRoot),
  };
}

module.exports = { resolveCorePaths };
