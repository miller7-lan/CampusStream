import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const VIRTUAL_DISPLAY_RE =
  /(virtual|indirect|gameviewer|sudovda|iddcx|oray|sunlogin|parsec|usbmmidd|spacedesk)/i;
export const THIRD_PARTY_PROTECTED_RE = /(gameviewer|oray|sunlogin|parsec)/i;
export const VALID_TOPOLOGY_MODES = new Set(['internal', 'clone', 'extend', 'external']);

export function resolvePythonRunner(repoRoot = DEFAULT_REPO_ROOT) {
  const venvPython = path.join(repoRoot, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvPython)) {
    return { command: venvPython, baseArgs: [], usesUv: false };
  }
  return { command: 'uv', baseArgs: ['run', '--no-sync', 'python'], usesUv: true };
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

function defaultPythonRunner({ repoRoot, scriptPath, cmd, argsObj, timeoutMs = 15000 }) {
  const { command, baseArgs } = resolvePythonRunner(repoRoot);
  const fullArgs = [
    ...baseArgs,
    scriptPath,
    '--cmd',
    cmd,
    '--args',
    JSON.stringify(argsObj ?? {}),
    '--json',
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(command, fullArgs, {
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
      reject(new Error(`display_topology.py --cmd ${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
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
        reject(new Error(`display_topology.py --cmd ${cmd} exited ${code}: ${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(new Error(`Failed to parse display_topology.py JSON: ${err.message}\nRaw: ${stdout}`));
      }
    });
  });
}

export class Win32DisplayTopologyProvider {
  /**
   * @param {object} [options]
   * @param {string} [options.repoRoot]
   * @param {Function} [options.pythonRunner]
   * @param {number} [options.timeoutMs]
   * @param {Array} [options.displaysOverride]
   * @param {object} [options.metricsOverride]
   */
  constructor(options = {}) {
    this.repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
    this.scriptPath = path.join(this.repoRoot, 'super-screen', 'display_topology.py');
    this.pythonRunner = options.pythonRunner || defaultPythonRunner;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.displaysOverride = options.displaysOverride ?? null;
    this.metricsOverride = options.metricsOverride ?? null;
  }

  async _invoke(cmd, argsObj = {}) {
    return this.pythonRunner({
      repoRoot: this.repoRoot,
      scriptPath: this.scriptPath,
      cmd,
      argsObj,
      timeoutMs: this.timeoutMs,
    });
  }

  async listDisplays(options = {}) {
    const includeDetached = Boolean(options.includeDetached);
    if (this.displaysOverride !== null) {
      const list = this.displaysOverride.map((d) => ({ ...d }));
      return includeDetached ? list : list.filter((d) => d.isAttached ?? d.attached ?? true);
    }
    return this._invoke('list_displays', { includeDetached });
  }

  async getHostMetrics() {
    if (this.metricsOverride !== null) {
      return structuredClone(this.metricsOverride);
    }
    return this._invoke('get_host_metrics', {});
  }

  async attachVirtualDisplay(width, height, hz, options = {}) {
    if (typeof width === 'boolean' || typeof height === 'boolean' || typeof hz === 'boolean') {
      throw new RangeError(`Invalid virtual display parameters (${width}x${height}@${hz}): boolean not allowed`);
    }
    const w = Number(width);
    const h = Number(height);
    const r = Number(hz);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 640 || h < 480 || w % 2 !== 0 || h % 2 !== 0) {
      throw new RangeError(`Invalid virtual display resolution ${width}x${height}`);
    }
    if (!Number.isInteger(r) || r < 30 || r > 240) {
      throw new RangeError(`Invalid virtual display refresh rate ${hz}`);
    }

    if (this.metricsOverride !== null) {
      const metrics = await this.getHostMetrics();
      const minFreeRamGiB = options.minFreeRamGiB ?? 2.5;
      const minFreeVramMiB = options.minFreeVramMiB ?? 1536;
      const failedGates = [];
      const reasons = [];

      if (!metrics.isAdminElevated) {
        failedGates.push('ADMIN_ELEVATION');
        reasons.push('ADMIN_ELEVATION (IsAdminElevated=false)');
      }
      const rawAvailRam = metrics.ram?.availableGiB;
      const availRam =
        typeof rawAvailRam === 'boolean' || rawAvailRam === null || rawAvailRam === undefined
          ? Number.NaN
          : Number(rawAvailRam);
      if (!Number.isFinite(availRam) || availRam < minFreeRamGiB) {
        failedGates.push('FREE_RAM');
        reasons.push(
          Number.isFinite(availRam)
            ? `FREE_RAM (${availRam.toFixed(3)} GiB < ${minFreeRamGiB.toFixed(2)} GiB)`
            : `FREE_RAM (${String(rawAvailRam)} GiB < ${minFreeRamGiB.toFixed(2)} GiB)`
        );
      }
      const rawFreeVram = metrics.gpu?.present ? metrics.gpu?.memoryFreeMiB : 0;
      const freeVram =
        typeof rawFreeVram === 'boolean' || rawFreeVram === null || rawFreeVram === undefined
          ? Number.NaN
          : Number(rawFreeVram);
      if (!metrics.gpu?.present || !Number.isFinite(freeVram) || freeVram < minFreeVramMiB) {
        failedGates.push('FREE_VRAM');
        reasons.push(`FREE_VRAM (${freeVram} MiB < ${minFreeVramMiB} MiB)`);
      }
      if (!metrics.campusVddDriver?.installed) {
        failedGates.push('DRIVER_AVAILABILITY');
        reasons.push(
          'DRIVER_AVAILABILITY (no CampusStream MIT IddCx driver installed; third-party oem165.inf untouched)'
        );
      }

      return {
        supported: false,
        decision: 'DEFER',
        action: 'attachVirtualDisplay',
        dryRun: Boolean(options.dryRun),
        requested: { width: w, height: h, hz: r },
        reason:
          failedGates.length > 0
            ? `Go-gates failed: ${reasons.join(', ')}`
            : 'All host resource gates passed, but automated kernel/UMDF driver provisioning is deferred in M5.',
        failedGates,
        metrics,
      };
    }

    return this._invoke('attach_virtual_display', {
      width: w,
      height: h,
      hz: r,
      dryRun: Boolean(options.dryRun),
      minFreeRamGiB: options.minFreeRamGiB ?? 2.5,
      minFreeVramMiB: options.minFreeVramMiB ?? 1536,
    });
  }

  async detachVirtualDisplay(id, options = {}) {
    const targetId = String(id ?? '').trim();
    if (this.displaysOverride !== null || this.metricsOverride !== null) {
      const metrics = await this.getHostMetrics();
      const allDisplays = await this.listDisplays({ includeDetached: true });
      const matched = allDisplays.find((d) => String(d.id).toLowerCase() === targetId.toLowerCase());
      if (matched && (matched.isThirdPartyProtected || THIRD_PARTY_PROTECTED_RE.test(String(matched.adapterName ?? '')))) {
        return {
          ok: false,
          supported: false,
          decision: 'DEFER',
          action: 'detachVirtualDisplay',
          dryRun: Boolean(options.dryRun),
          id: matched.id,
          reason: 'THIRD_PARTY_DRIVER_PROTECTED: oem165.inf / third-party virtual display is read-only',
          failedGates: ['THIRD_PARTY_DRIVER_PROTECTED'],
          metrics,
        };
      }
      return {
        ok: false,
        supported: false,
        decision: 'DEFER',
        action: 'detachVirtualDisplay',
        dryRun: Boolean(options.dryRun),
        id: targetId,
        reason: 'NO_CAMPUS_VIRTUAL_DISPLAY_ATTACHED',
        failedGates: ['DRIVER_AVAILABILITY'],
        metrics,
      };
    }

    return this._invoke('detach_virtual_display', {
      id: targetId,
      dryRun: Boolean(options.dryRun),
    });
  }

  async setActiveStreamDisplay(id = null, options = {}) {
    if (this.displaysOverride !== null) {
      const attached = await this.listDisplays({ includeDetached: false });
      if (attached.length === 0) {
        return {
          ok: false,
          error: 'ERR_NO_ATTACHED_DISPLAYS',
          displayId: id,
          availableDisplays: [],
        };
      }
      let disp;
      if (id === null || id === undefined) {
        disp = attached.find((d) => d.isPrimary) || attached[0];
      } else {
        const needle = String(id).trim().toLowerCase();
        if (!needle) {
          return {
            ok: false,
            error: 'ERR_INVALID_DISPLAY_ID',
            displayId: id,
            availableDisplays: attached.map((d) => d.id),
          };
        }
        disp = attached.find((d) => String(d.id).toLowerCase() === needle);
      }
      if (!disp) {
        return {
          ok: false,
          error: 'ERR_DISPLAY_NOT_ATTACHED',
          displayId: id,
          availableDisplays: attached.map((d) => d.id),
        };
      }
      const selectorResult =
        typeof options.streamSelector === 'function' ? await options.streamSelector(disp.id) : null;
      return {
        ok: true,
        displayId: disp.id,
        display: disp,
        ddagrabOutputIdx: disp.ddagrabOutputIdx ?? 0,
        bounds: disp.bounds ?? disp.rect,
        selectorResult,
      };
    }

    const res = await this._invoke('set_active_stream_display', { id });
    if (res.ok && typeof options.streamSelector === 'function') {
      res.selectorResult = await options.streamSelector(res.displayId);
    }
    return res;
  }

  async switchTopology(mode, options = {}) {
    const normMode = String(mode ?? '').trim().toLowerCase();
    if (!VALID_TOPOLOGY_MODES.has(normMode)) {
      throw new Error(
        `Unsupported topology mode '${mode}'; expected one of ${Array.from(VALID_TOPOLOGY_MODES).join(', ')}`
      );
    }
    return this._invoke('switch_topology', {
      mode: normMode,
      dryRun: options.dryRun ?? true,
    });
  }
}

export function createDisplayTopologyProvider(options = {}) {
  return new Win32DisplayTopologyProvider(options);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  try {
    const args = process.argv.slice(2);
    let cmd = 'list_displays';
    let parsedArgs = {};
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      const next = (flag) => {
        if (i + 1 >= args.length) {
          throw new Error(`Missing value for CLI option: ${flag}`);
        }
        i += 1;
        return args[i];
      };
      if (a === '--cmd') {
        cmd = String(next(a)).trim();
      } else if (a === '--args') {
        const rawJson = next(a);
        parsedArgs = JSON.parse(rawJson);
        if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
          throw new Error('--args must be a JSON object');
        }
      } else if (a === '--json') {
        // default output is JSON
      } else {
        throw new Error(`Unknown CLI option: ${a}`);
      }
    }

    const provider = new Win32DisplayTopologyProvider();
    let result;
    if (cmd === 'list_displays' || cmd === 'listDisplays') {
      result = await provider.listDisplays(parsedArgs);
    } else if (cmd === 'get_host_metrics' || cmd === 'getHostMetrics') {
      result = await provider.getHostMetrics();
    } else if (cmd === 'attach_virtual_display' || cmd === 'attachVirtualDisplay') {
      result = await provider.attachVirtualDisplay(
        parsedArgs.width ?? 3840,
        parsedArgs.height ?? 2160,
        parsedArgs.hz ?? 120,
        parsedArgs
      );
    } else if (cmd === 'detach_virtual_display' || cmd === 'detachVirtualDisplay') {
      result = await provider.detachVirtualDisplay(parsedArgs.id ?? '', parsedArgs);
    } else if (cmd === 'set_active_stream_display' || cmd === 'setActiveStreamDisplay') {
      result = await provider.setActiveStreamDisplay(parsedArgs.id ?? null, parsedArgs);
    } else if (cmd === 'switch_topology' || cmd === 'switchTopology') {
      result = await provider.switchTopology(parsedArgs.mode ?? 'internal', parsedArgs);
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 1;
  }
}
