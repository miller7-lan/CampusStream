import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CrpcStreamParser,
  CRPC_FRAME_RPC_RESPONSE,
  CRPC_FRAME_STATUS_EVENT,
  CRPC_FRAME_VIDEO_FRAME,
  CRPC_FRAME_AUDIO_FRAME,
} from './protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export function resolvePythonLaunch(repoRoot, ipcMode, tcpPort = 0, platform = process.platform) {
  const agentScript = path.join(repoRoot, 'host-agent', 'agent.py');
  const ipcArgs =
    ipcMode === 'tcp'
      ? [agentScript, '--ipc-mode', 'tcp', '--tcp-port', String(tcpPort)]
      : [agentScript, '--ipc-mode', 'stdio'];

  const bundledCandidates = platform === 'win32'
    ? [path.join(repoRoot, 'vendor', 'python', 'python.exe')]
    : [
        path.join(repoRoot, 'vendor', 'python', 'bin', 'python3'),
        path.join(repoRoot, 'vendor', 'python', 'bin', 'python'),
      ];
  for (const candidate of bundledCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, args: ipcArgs, usesUv: false, isBundled: true };
    }
  }

  const venvCandidates = platform === 'win32'
    ? [path.join(repoRoot, '.venv', 'Scripts', 'python.exe')]
    : [
        path.join(repoRoot, '.venv', 'bin', 'python3'),
        path.join(repoRoot, '.venv', 'bin', 'python'),
      ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, args: ipcArgs, usesUv: false, isBundled: false };
    }
  }

  return { command: 'uv', args: ['run', '--no-sync', 'python', ...ipcArgs], usesUv: true, isBundled: false };
}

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

export class HostAgentBridge extends EventEmitter {
  constructor({
    repoRoot = DEFAULT_REPO_ROOT,
    ipcMode = 'stdio',
    tcpPort = 0,
    env = process.env,
    commandOverride = null,
    argsOverride = null,
    startupTimeoutMs = 10_000,
    rpcTimeoutMs = 10_000,
    heartbeatIntervalMs = 300,
  } = {}) {
    super();
    this.repoRoot = repoRoot;
    this.ipcMode = ipcMode === 'tcp' ? 'tcp' : 'stdio';
    this.tcpPort = tcpPort;
    this.env = env;
    this.commandOverride = commandOverride;
    this.argsOverride = argsOverride;
    this.startupTimeoutMs = startupTimeoutMs;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;

    this._proc = null;
    this._tcpSocket = null;
    this._writeStream = null;
    this._stdinWritable = false;
    this._parser = new CrpcStreamParser((frame) => this._handleCrpcFrame(frame));
    this._pending = new Map();
    this._nextRpcId = 1;
    this._stderrLines = [];
    this._started = false;
    this._closing = false;
    this._closed = false;
    this._heartbeatTimer = null;
    this._lastStreamOptions = {};
    this._exitPromise = null;
  }

  get pid() {
    return this._proc ? this._proc.pid : null;
  }

  get stderrLog() {
    return [...this._stderrLines];
  }

  get isRunning() {
    return (
      this._started &&
      !this._closed &&
      this._proc !== null &&
      this._proc.exitCode === null &&
      this._proc.signalCode === null
    );
  }

  _emitBridgeError(err) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }

  async start() {
    if (this._started) return;
    this._started = true;

    const launch = this.commandOverride
      ? { command: this.commandOverride, args: this.argsOverride || [], usesUv: false, isBundled: false }
      : resolvePythonLaunch(this.repoRoot, this.ipcMode, this.tcpPort);

    const childEnv = { ...this.env };
    if (launch.isBundled) {
      childEnv.CAMPUSSTREAM_BUNDLED_RUNTIME = '1';
      childEnv.PYTHONNOUSERSITE = childEnv.PYTHONNOUSERSITE || '1';
      childEnv.PYTHONDONTWRITEBYTECODE = childEnv.PYTHONDONTWRITEBYTECODE || '1';
    } else if (process.platform === 'darwin' && !launch.usesUv) {
      childEnv.PYTHONDONTWRITEBYTECODE = childEnv.PYTHONDONTWRITEBYTECODE || '1';
    }

    this._proc = spawn(launch.command, launch.args, {
      cwd: this.repoRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this._exitPromise = new Promise((resolve) => {
      this._proc.once('exit', (code, signal) => {
        this._stdinWritable = false;
        this.stopHeartbeat();
        this._rejectAllPending(new Error(`host-agent exited (code=${code}, signal=${signal})`));
        this.emit('exit', { code, signal });
        resolve({ code, signal });
      });
    });

    this._proc.on('error', (err) => {
      this._stdinWritable = false;
      this.stopHeartbeat();
      this._rejectAllPending(err);
      this._emitBridgeError(err);
    });

    this._proc.stdin.on('error', (err) => {
      this._stdinWritable = false;
      this.stopHeartbeat();
      this._rejectAllPending(err);
      this._emitBridgeError(err);
    });

    this._proc.stdin.on('close', () => {
      this._stdinWritable = false;
    });

    this._proc.stdout.on('error', (err) => {
      this._rejectAllPending(err);
      this._emitBridgeError(err);
    });

    this._proc.stderr.on('error', (err) => {
      this._emitBridgeError(err);
    });

    this._proc.stderr.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this._stderrLines.push(line);
        if (this._stderrLines.length > 200) this._stderrLines.shift();
        this.emit('stderr', line);
      }
    });

    if (this.ipcMode === 'stdio') {
      this._writeStream = this._proc.stdin;
      this._stdinWritable = true;
      this._proc.stdout.on('data', (chunk) => {
        try {
          this._parser.push(chunk);
        } catch (err) {
          this._emitBridgeError(err);
        }
      });
    } else {
      await this._connectTcpIpc();
    }

    const pingRes = await this.ping(this.startupTimeoutMs);
    this.emit('ready', pingRes);
    return pingRes;
  }

  _connectTcpIpc() {
    return new Promise((resolve, reject) => {
      let stdoutBuf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timed out waiting for agent TCP IPC listening line'));
        }
      }, this.startupTimeoutMs);

      const onData = (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const nl = stdoutBuf.indexOf('\n');
        if (nl < 0) return;
        const line = stdoutBuf.slice(0, nl).trim();
        this._proc.stdout.off('data', onData);
        try {
          const info = JSON.parse(line);
          const sock = net.createConnection({ host: info.listening || '127.0.0.1', port: info.port });
          sock.setNoDelay(true);
          sock.once('connect', () => {
            if (settled) {
              sock.destroy();
              return;
            }
            settled = true;
            clearTimeout(timer);
            this._tcpSocket = sock;
            this._writeStream = sock;
            this._stdinWritable = true;
            sock.on('data', (data) => {
              try {
                this._parser.push(data);
              } catch (err) {
                this._emitBridgeError(err);
              }
            });
            sock.on('close', () => {
              this._stdinWritable = false;
            });
            sock.on('error', (err) => {
              this._stdinWritable = false;
              this._rejectAllPending(err);
              this._emitBridgeError(err);
            });
            resolve();
          });
          sock.once('error', (err) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err);
            }
          });
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      };

      this._proc.stdout.on('data', onData);
    });
  }

  _handleCrpcFrame({ frameType, meta, payload }) {
    if (frameType === CRPC_FRAME_RPC_RESPONSE) {
      const id = meta?.id;
      const pending = id !== undefined && id !== null ? this._pending.get(id) : null;
      if (pending) {
        this._pending.delete(id);
        clearTimeout(pending.timer);
        if (meta.ok) {
          pending.resolve(meta.result);
        } else {
          const msg = meta.error?.message || `Agent RPC '${meta.cmd}' failed`;
          const err = new Error(msg);
          err.code = meta.error?.code || 'ERR_AGENT_RPC';
          pending.reject(err);
        }
      }
      return;
    }

    if (frameType === CRPC_FRAME_STATUS_EVENT) {
      this.emit('status', { statusType: meta?.type, detail: meta?.detail || {} });
      return;
    }

    if (frameType === CRPC_FRAME_VIDEO_FRAME) {
      this.emit('videoFrame', meta, payload);
      return;
    }

    if (frameType === CRPC_FRAME_AUDIO_FRAME) {
      this.emit('audioFrame', meta, payload);
    }
  }

  _rejectAllPending(err) {
    for (const [id, pending] of this._pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this._pending.delete(id);
    }
  }

  sendCommand(cmd, params = {}, timeoutMs = this.rpcTimeoutMs) {
    if (
      this._closed ||
      !this._proc ||
      this._proc.exitCode !== null ||
      this._proc.signalCode !== null ||
      !this._writeStream ||
      !this._stdinWritable ||
      this._writeStream.destroyed ||
      this._writeStream.writableEnded ||
      this._writeStream.writable === false
    ) {
      return Promise.reject(new Error(`Cannot send '${cmd}': bridge is closed or agent exited`));
    }
    const id = this._nextRpcId++;
    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    const line = JSON.stringify({ ...safeParams, id, cmd }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        const err = new Error(`HostAgent RPC '${cmd}' timed out after ${timeoutMs} ms`);
        err.code = 'ERR_RPC_TIMEOUT';
        reject(err);
      }, timeoutMs);

      this._pending.set(id, { resolve, reject, timer, cmd });
      try {
        this._writeStream.write(line, 'utf8', (err) => {
          if (err) {
            this._stdinWritable = false;
            if (this._pending.has(id)) {
              this._pending.delete(id);
              clearTimeout(timer);
              reject(err);
            }
          }
        });
      } catch (err) {
        this._stdinWritable = false;
        if (this._pending.has(id)) {
          this._pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

  ping(timeoutMs = this.rpcTimeoutMs) {
    return this.sendCommand('ping', {}, timeoutMs);
  }

  heartbeat() {
    if (!this.isRunning || this._closing || !this._stdinWritable) {
      return Promise.reject(new Error('Cannot send heartbeat: bridge is not running'));
    }
    return this.sendCommand('heartbeat', {}, 2000);
  }

  listDisplays(includeDetached = false) {
    return this.sendCommand('list_displays', { includeDetached: Boolean(includeDetached) });
  }

  getPermissions(opts = {}) {
    return this.sendCommand('get_permissions', { request: Boolean(opts?.request) });
  }

  async startStream(options = {}) {
    const cleanOpts = {};
    for (const [k, v] of Object.entries(options)) {
      if (v !== undefined) cleanOpts[k] = v;
    }
    this._lastStreamOptions = { ...this._lastStreamOptions, ...cleanOpts };
    return this.sendCommand('start_stream', this._lastStreamOptions);
  }

  async setPreset(options = {}) {
    const cleanOpts = {};
    for (const [k, v] of Object.entries(options)) {
      if (v !== undefined) cleanOpts[k] = v;
    }
    const res = await this.sendCommand('set_preset', cleanOpts);
    const nextStreamOpts = { ...this._lastStreamOptions };
    const overrideKeys = [
      'width',
      'height',
      'fps',
      'bitrateKbps',
      'codec',
      'rc',
      'gopSeconds',
      'nvencPreset',
      'fecPercent',
    ];
    if (cleanOpts.presetId !== undefined) {
      for (const key of overrideKeys) {
        delete nextStreamOpts[key];
      }
    }
    if (res?.preset && typeof res.preset === 'object') {
      if (res.preset.id) nextStreamOpts.presetId = res.preset.id;
      if (cleanOpts.width !== undefined) nextStreamOpts.width = res.preset.width ?? cleanOpts.width;
      if (cleanOpts.height !== undefined) nextStreamOpts.height = res.preset.height ?? cleanOpts.height;
      if (cleanOpts.fps !== undefined) nextStreamOpts.fps = res.preset.fps ?? cleanOpts.fps;
      if (cleanOpts.bitrateKbps !== undefined) {
        nextStreamOpts.bitrateKbps = res.preset.bitrateKbps ?? cleanOpts.bitrateKbps;
      }
      if (cleanOpts.codec !== undefined) nextStreamOpts.codec = res.preset.codec ?? cleanOpts.codec;
      if (cleanOpts.rc !== undefined) nextStreamOpts.rc = res.preset.rc ?? cleanOpts.rc;
      if (cleanOpts.gopSeconds !== undefined) {
        nextStreamOpts.gopSeconds = res.preset.gopSeconds ?? cleanOpts.gopSeconds;
      }
      if (cleanOpts.nvencPreset !== undefined) {
        nextStreamOpts.nvencPreset = res.preset.nvencPreset ?? cleanOpts.nvencPreset;
      }
      if (cleanOpts.fecPercent !== undefined) {
        nextStreamOpts.fecPercent = res.preset.fecPercent ?? cleanOpts.fecPercent;
      }
    } else {
      Object.assign(nextStreamOpts, cleanOpts);
    }
    if (cleanOpts.presetId !== undefined) {
      nextStreamOpts.presetId = cleanOpts.presetId;
    }
    this._lastStreamOptions = nextStreamOpts;
    return res;
  }

  async selectDisplay(displayId) {
    if (!displayId) {
      throw new Error('displayId is required');
    }
    return this.startStream({ ...this._lastStreamOptions, displayId });
  }

  requestIdr() {
    return this.sendCommand('request_idr', {});
  }

  stopStream() {
    return this.sendCommand('stop_stream', {});
  }

  injectMouse(params = {}) {
    return this.sendCommand('inject_mouse', params);
  }

  injectKey(params = {}) {
    return this.sendCommand('inject_key', params);
  }

  releaseAllKeys() {
    return this.sendCommand('release_all_keys', {});
  }

  getClipboard() {
    return this.sendCommand('get_clipboard', {});
  }

  setClipboard(text) {
    return this.sendCommand('set_clipboard', { text: String(text ?? '') });
  }

  startHeartbeat() {
    if (this._heartbeatTimer) return;
    this._heartbeatTimer = setInterval(() => {
      if (this.isRunning && !this._closing && this._stdinWritable) {
        this.heartbeat().catch(() => {});
      }
    }, this.heartbeatIntervalMs);
    if (typeof this._heartbeatTimer.unref === 'function') {
      this._heartbeatTimer.unref();
    }
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  async close({ timeoutMs = 2500 } = {}) {
    if (this._closed) return;
    this._closing = true;
    this.stopHeartbeat();

    if (this._proc && this._proc.exitCode === null && this._proc.signalCode === null) {
      if (
        this._stdinWritable &&
        this._writeStream &&
        !this._writeStream.destroyed &&
        !this._writeStream.writableEnded
      ) {
        try {
          await this.sendCommand('stop_stream', {}, 1000).catch(() => {});
          if (
            this._proc.exitCode === null &&
            this._proc.signalCode === null &&
            this._stdinWritable &&
            !this._writeStream.destroyed &&
            !this._writeStream.writableEnded
          ) {
            await this.sendCommand('shutdown', {}, 1000).catch(() => {});
          }
        } catch {
          // best effort
        }
      }
      this._stdinWritable = false;
      try {
        if (this._proc.stdin && !this._proc.stdin.destroyed && !this._proc.stdin.writableEnded) {
          this._proc.stdin.end();
        }
      } catch {
        // ignore
      }
      try {
        if (this._tcpSocket && !this._tcpSocket.destroyed && !this._tcpSocket.writableEnded) {
          this._tcpSocket.end();
        }
      } catch {
        // ignore
      }

      if (this._exitPromise) {
        const exitedCleanly = await Promise.race([
          this._exitPromise.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
        ]);

        if (!exitedCleanly && this._proc.exitCode === null && this._proc.pid) {
          await killProcessTreeWindows(this._proc.pid);
          try {
            this._proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          await Promise.race([
            this._exitPromise,
            new Promise((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      }
    }

    if (this._tcpSocket && !this._tcpSocket.destroyed) {
      this._tcpSocket.destroy();
    }
    this._closed = true;
    this._rejectAllPending(new Error('HostAgentBridge closed'));
  }
}
