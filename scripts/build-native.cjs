const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const options = { cwd: root, stdio: 'inherit' };

function resolveNodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR,
    path.resolve(path.dirname(fs.realpathSync(process.execPath)), '../include/node'),
    '/opt/homebrew/include/node',
    '/usr/local/include/node',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'node_api.h'))) {
      return dir;
    }
  }
  return candidates[0];
}

if (process.platform === 'darwin') {
  const arch = process.env.DARWIN_ARCH || 'arm64';
  const include = resolveNodeIncludeDir();
  const netOut = path.resolve(root, process.env.DARWIN_NET_OUT || 'network/native/darwin_net.node');
  const audioOut = path.resolve(root, process.env.DARWIN_AUDIO_OUT || 'host-agent/native/system_audio');
  fs.mkdirSync(path.dirname(netOut), { recursive: true });
  fs.mkdirSync(path.dirname(audioOut), { recursive: true });
  execFileSync('xcrun', [
    'clang', '-arch', arch, '-mmacosx-version-min=13.0',
    '-std=c11', '-O2', '-Wall', '-Wextra', '-bundle',
    '-undefined', 'dynamic_lookup', '-I', include,
    'network/native/darwin_net.c', '-o', netOut,
  ], options);
  execFileSync('xcrun', [
    'swiftc', '-target', `${arch}-apple-macos13.0`,
    '-O', '-parse-as-library',
    'host-agent/native/system_audio.swift', '-o', audioOut,
  ], options);
} else if (process.platform === 'win32') {
  execFileSync('C:\\mingw64\\bin\\g++.exe', ['-shared', '-O2', '-D_WIN32_WINNT=0x0601',
    'network/native/win_net_native.cpp', '-lws2_32', '-liphlpapi', '-lole32', '-loleaut32',
    '-o', 'network/native/win_net_native.node'], options);
} else {
  throw new Error('Native network backends require macOS or Windows.');
}
