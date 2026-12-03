const fs = require('node:fs');
const path = require('node:path');
const pkg = require('./package.json');

const repoRoot = path.resolve(__dirname, '../..');

function firstExisting(candidates) {
  for (const rel of candidates) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      return rel;
    }
  }
  return candidates[0];
}

const darwinNetFrom = `../../${firstExisting([
  'vendor/mac-native/darwin_net.node',
  'network/native/darwin_net.node',
])}`;

const systemAudioFrom = `../../${firstExisting([
  'vendor/mac-native/system_audio',
  'host-agent/native/system_audio',
])}`;

const extraResources = [
  {
    from: '../../network',
    to: 'core/network',
    filter: [
      '**/*',
      '!native/win_net_native.*',
      '!native/darwin_net.node',
    ],
  },
  {
    from: path.dirname(darwinNetFrom),
    to: 'core/network/native',
    filter: [path.basename(darwinNetFrom)],
  },
  {
    from: '../../transport',
    to: 'core/transport',
    filter: ['**/*'],
  },
  {
    from: '../../host-agent',
    to: 'core/host-agent',
    filter: [
      '**/*',
      '!**/__pycache__/**',
      '!**/*.pyc',
      '!native/system_audio',
    ],
  },
  {
    from: path.dirname(systemAudioFrom),
    to: 'core/host-agent/native',
    filter: [path.basename(systemAudioFrom)],
  },
  {
    from: '../../client-win',
    to: 'core/client-win',
    filter: ['**/*'],
  },
  {
    from: '../../client-shared',
    to: 'core/client-shared',
    filter: ['**/*'],
  },
  {
    from: '../../super-screen',
    to: 'core/super-screen',
    filter: ['**/*', '!reports/**'],
  },
  {
    from: '../../vendor/ffmpeg-darwin/bin',
    to: 'core/vendor/ffmpeg/bin',
    filter: ['ffmpeg', 'ffprobe'],
  },
  {
    from: '../../vendor/python-darwin',
    to: 'core/vendor/python',
    filter: ['**/*', '!**/__pycache__/**', '!**/*.pyc'],
  },
  {
    from: '../../node_modules/node-forge',
    to: 'core/node_modules/node-forge',
  },
  {
    from: '../../node_modules/qrcode',
    to: 'core/node_modules/qrcode',
  },
  {
    from: '../../node_modules/ws',
    to: 'core/node_modules/ws',
  },
  {
    from: '../../node_modules/pngjs',
    to: 'core/node_modules/pngjs',
  },
  {
    from: '../../node_modules/dijkstrajs',
    to: 'core/node_modules/dijkstrajs',
  },
  {
    from: '../../package.json',
    to: 'core/package.json',
  },
  {
    from: '../../pyproject.toml',
    to: 'core/pyproject.toml',
  },
  {
    from: '../../uv.lock',
    to: 'core/uv.lock',
  },
];

const ffmpegLibDir = path.join(repoRoot, 'vendor', 'ffmpeg-darwin', 'lib');
if (fs.existsSync(ffmpegLibDir) && fs.readdirSync(ffmpegLibDir).length > 0) {
  extraResources.push({
    from: '../../vendor/ffmpeg-darwin/lib',
    to: 'core/vendor/ffmpeg/lib',
    filter: ['**/*'],
  });
}

module.exports = {
  ...pkg.build,
  directories: {
    output: '../../dist/mac',
  },
  afterPack: './build/after-pack-mac.cjs',
  extraResources,
};
