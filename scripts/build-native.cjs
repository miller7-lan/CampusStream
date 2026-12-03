const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const options = { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' };
if (process.platform === 'darwin') {
  const include = process.env.NODE_INCLUDE_DIR ||
    path.resolve(path.dirname(fs.realpathSync(process.execPath)), '../include/node');
  execFileSync('xcrun', ['clang', '-std=c11', '-O2', '-Wall', '-Wextra', '-bundle',
    '-undefined', 'dynamic_lookup', '-I', include, 'network/native/darwin_net.c',
    '-o', 'network/native/darwin_net.node'], options);
} else if (process.platform === 'win32') {
  execFileSync('C:\\mingw64\\bin\\g++.exe', ['-shared', '-O2', '-D_WIN32_WINNT=0x0601',
    'network/native/win_net_native.cpp', '-lws2_32', '-liphlpapi', '-lole32', '-loleaut32',
    '-o', 'network/native/win_net_native.node'], options);
} else {
  throw new Error('Native network backends require macOS or Windows.');
}
