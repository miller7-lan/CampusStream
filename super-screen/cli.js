import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Win32DisplayTopologyProvider } from './display_topology.js';

const __filename = fileURLToPath(import.meta.url);

export function parseSuperScreenCliArgs(argv) {
  const opts = {
    action: 'list-displays',
    width: undefined,
    height: undefined,
    hz: undefined,
    id: undefined,
    displayId: undefined,
    mode: undefined,
    includeDetached: false,
    dryRun: true,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (flag) => {
      if (i + 1 >= argv.length) {
        const err = new Error(`Missing value for CLI option: ${flag}`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      i += 1;
      return argv[i];
    };
    const nextNum = (flag) => {
      const raw = next(flag);
      const trimmed = String(raw).trim();
      const val = /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
      if (!Number.isFinite(val)) {
        const err = new Error(`Invalid numeric value for ${flag}: ${raw}`);
        err.code = 'ERR_INVALID_ARG';
        throw err;
      }
      return val;
    };
    if (a === '--action') opts.action = String(next(a)).trim();
    else if (a === '--width') opts.width = nextNum(a);
    else if (a === '--height') opts.height = nextNum(a);
    else if (a === '--hz') opts.hz = nextNum(a);
    else if (a === '--id') opts.id = next(a);
    else if (a === '--display-id') opts.displayId = next(a);
    else if (a === '--mode') opts.mode = next(a);
    else if (a === '--include-detached') opts.includeDetached = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-dry-run') opts.dryRun = false;
    else if (a === '--json') opts.json = true;
    else {
      const err = new Error(`Unknown CLI option: ${a}`);
      err.code = 'ERR_UNKNOWN_ARG';
      throw err;
    }
  }
  return opts;
}

export async function runSuperScreenCli(argv, { provider = new Win32DisplayTopologyProvider() } = {}) {
  const opts = parseSuperScreenCliArgs(argv);
  const action = opts.action.toLowerCase();
  const targetId = opts.id ?? opts.displayId ?? null;

  let result;
  if (action === 'list-displays' || action === 'list_displays' || action === 'listdisplays') {
    const displays = await provider.listDisplays({ includeDetached: opts.includeDetached });
    result = { ok: true, displays };
  } else if (action === 'get-host-metrics' || action === 'get_host_metrics') {
    result = await provider.getHostMetrics();
  } else if (action === 'attach-virtual' || action === 'attach_virtual_display' || action === 'attachvirtualdisplay') {
    result = await provider.attachVirtualDisplay(
      opts.width ?? 1920,
      opts.height ?? 1080,
      opts.hz ?? 60,
      { dryRun: opts.dryRun }
    );
  } else if (action === 'detach-virtual' || action === 'detach_virtual_display' || action === 'detachvirtualdisplay') {
    result = await provider.detachVirtualDisplay(targetId ?? '', { dryRun: opts.dryRun });
  } else if (action === 'set-active' || action === 'set_active_stream_display' || action === 'setactivestreamdisplay') {
    const res = await provider.setActiveStreamDisplay(targetId);
    result = {
      ...res,
      activeDisplayId: res?.ok ? (res.displayId ?? res.activeDisplayId ?? null) : null,
    };
  } else if (action === 'switch-topology' || action === 'switch_topology') {
    result = await provider.switchTopology(opts.mode ?? 'internal', { dryRun: opts.dryRun });
  } else {
    throw new Error(`Unsupported super-screen action '${opts.action}'`);
  }

  return result;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  try {
    const result = await runSuperScreenCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result && result.ok === false && result.supported === undefined) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  }
}
