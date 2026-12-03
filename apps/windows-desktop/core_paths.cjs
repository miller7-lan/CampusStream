const fs = require('node:fs');
const path = require('node:path');

function hasHostRuntime(dir) {
  if (!dir) return false;
  return (
    fs.existsSync(path.join(dir, 'host-agent', 'agent.py')) &&
    (process.platform === 'darwin' || fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe')))
  );
}

function findPythonExecutable(dir, platform = process.platform) {
  if (!dir) return null;
  const candidates = platform === 'win32'
    ? [
        path.join(dir, 'vendor', 'python', 'python.exe'),
        path.join(dir, '.venv', 'Scripts', 'python.exe'),
      ]
    : [
        path.join(dir, 'vendor', 'python', 'bin', 'python3'),
        path.join(dir, 'vendor', 'python', 'bin', 'python'),
        path.join(dir, '.venv', 'bin', 'python3'),
        path.join(dir, '.venv', 'bin', 'python'),
      ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function hasVenvPython(dir, platform = process.platform) {
  return Boolean(findPythonExecutable(dir, platform));
}

function hasBundledFfmpeg(dir, platform = process.platform) {
  if (!dir) return false;
  const bin = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (fs.existsSync(path.join(dir, 'vendor', 'ffmpeg', 'bin', bin))) {
    return true;
  }
  if (platform === 'darwin') {
    return fs.existsSync(path.join(dir, 'vendor', 'ffmpeg-darwin', 'bin', bin));
  }
  return false;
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
  const pickFirst = (pred) => candidates.find((cand) => pred(cand));
  const best =
    pickFirst((c) => hasHostRuntime(c) && hasVenvPython(c) && hasBundledFfmpeg(c)) ||
    pickFirst((c) => hasHostRuntime(c) && hasVenvPython(c)) ||
    pickFirst((c) => hasHostRuntime(c));
  if (best) {
    hostRepoRoot = best;
  }

  return {
    isPackaged,
    coreRoot,
    hostRepoRoot,
    hasVenv: hasVenvPython(hostRepoRoot),
    pythonExecutable: findPythonExecutable(hostRepoRoot),
    hasBundledFfmpeg: hasBundledFfmpeg(hostRepoRoot),
  };
}

module.exports = {
  resolveCorePaths,
  findPythonExecutable,
  hasBundledFfmpeg,
};
