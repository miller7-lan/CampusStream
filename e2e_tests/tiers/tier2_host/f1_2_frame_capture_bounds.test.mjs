import fs from 'node:fs';
import path from 'node:path';
import {
  connectAgentTcp,
  getChildFfmpegPids,
  resolveHostAgentEntrypoints,
  runPythonProbe,
} from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.2-01',
    tier: 2,
    features: ['F1.2'],
    title: 'Missing portable FFmpeg binary detection via ffmpeg_setup.py',
    description:
      'Runs ffmpeg_setup.py --check against an empty project root inside artifactsDir and verifies non-zero exit with "Portable FFmpeg binaries missing".',
    timeoutMs: 15000,
    async run(ctx) {
      const { pythonCmd, ffmpegSetupPath } = resolveHostAgentEntrypoints(ctx);
      ctx.assert.assertTargetExists(ffmpegSetupPath, `Missing ffmpeg_setup.py: ${ffmpegSetupPath}`);
      const emptyRoot = path.join(ctx.artifactsDir, 'empty_proj');
      fs.mkdirSync(emptyRoot, { recursive: true });

      const res = await ctx.proc.runCli(
        pythonCmd,
        [ffmpegSetupPath, '--check', '--project-root', emptyRoot],
        { cwd: ctx.workspaceRoot, checkExistsPath: ffmpegSetupPath, timeoutMs: 10000 }
      );
      ctx.assert.notEqual(res.exitCode, 0, 'Expected non-zero exit when vendor/ffmpeg binaries are missing');
      ctx.assert.match(`${res.stdout}\n${res.stderr}`, /Portable FFmpeg binaries missing/i);
      return { metrics: { exitCode: res.exitCode } };
    },
  },
  {
    id: 'T2-F1.2-02',
    tier: 2,
    features: ['F1.2'],
    title: 'Corrupt FFmpeg archive SHA-256 mismatch rejection',
    description:
      'Invokes ffmpeg_setup.py --zip-path with a dummy archive and mismatched SHA-256 digest and verifies non-zero failure and no binary extracted.',
    timeoutMs: 15000,
    async run(ctx) {
      const { pythonCmd, ffmpegSetupPath } = resolveHostAgentEntrypoints(ctx);
      ctx.assert.assertTargetExists(ffmpegSetupPath);
      const tmpRoot = path.join(ctx.artifactsDir, 'bad_zip_proj');
      fs.mkdirSync(tmpRoot, { recursive: true });
      const tmpZip = path.join(ctx.artifactsDir, 'dummy_ffmpeg.zip');

      await runPythonProbe(
        ctx,
        `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as zf:
    zf.writestr('ffmpeg/bin/ffmpeg.exe', b'not-a-real-binary')
print(json.dumps({'ok': True}))`,
        [tmpZip]
      );

      const badSha = '0'.repeat(64);
      const res = await ctx.proc.runCli(
        pythonCmd,
        [ffmpegSetupPath, '--zip-path', tmpZip, '--project-root', tmpRoot, '--sha256', badSha, '--no-winget-fallback'],
        { cwd: ctx.workspaceRoot, checkExistsPath: ffmpegSetupPath, timeoutMs: 10000 }
      );
      ctx.assert.notEqual(res.exitCode, 0, 'Expected non-zero exit on SHA-256 mismatch');
      ctx.assert.match(`${res.stdout}\n${res.stderr}`, /SHA-256 mismatch/i);
      ctx.assert.equal(fs.existsSync(path.join(tmpRoot, 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe')), false);
      return { metrics: { exitCode: res.exitCode } };
    },
  },
  {
    id: 'T2-F1.2-03',
    tier: 2,
    features: ['F1.2'],
    title: 'Invalid capture source rejected cleanly',
    description:
      'Passes unsupported source="bad_source" to start_stream and asserts ValueError rejection while agent remains alive.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const err = await client.rpcErr(
        'start_stream',
        { source: 'bad_source', presetId: 'smooth', audioEnabled: false },
        'ValueError'
      );
      ctx.assert.match(err.message, /Unsupported capture source/i);
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.2-04',
    tier: 2,
    features: ['F1.2'],
    title: 'Zero and out-of-range FPS boundaries (0, 9, 241) rejected',
    description:
      'Rejects fps=0, fps=9, and fps=241 with ValueError and confirms zero child ffmpeg.exe processes are spawned.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      for (const badFps of [0, 9, 241]) {
        await client.rpcErr(
          'start_stream',
          { source: 'testpattern', presetId: 'smooth', fps: badFps, audioEnabled: false },
          'ValueError'
        );
      }
      const childPids = await getChildFfmpegPids(ctx, client.pid);
      ctx.assert.equal(childPids.length, 0, 'Rejected FPS must not leave child ffmpeg.exe');
      return { metrics: { rejectedFps: [0, 9, 241] } };
    },
  },
  {
    id: 'T2-F1.2-05',
    tier: 2,
    features: ['F1.2'],
    title: 'Odd and sub-minimum capture resolutions rejected',
    description:
      'Verifies width=127 (sub-minimum) and height=721 (odd) are rejected with ValueError.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', width: 127, height: 720, audioEnabled: false },
        'ValueError'
      );
      await client.rpcErr(
        'start_stream',
        { source: 'testpattern', presetId: 'smooth', width: 1280, height: 721, audioEnabled: false },
        'ValueError'
      );
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { rejectedDimensions: ['127x720', '1280x721'] } };
    },
  },
];
