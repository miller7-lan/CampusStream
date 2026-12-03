const { app, BrowserWindow, clipboard, ipcMain, Menu, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { resolveCorePaths } = require('./core_paths.cjs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const isSmokeTest =
  process.argv.includes('--smoke-test') || process.env.CAMPUS_DESKTOP_SMOKE === '1';

if (!isSmokeTest) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

const paths = resolveCorePaths();
let coreCache = null;

async function loadCore() {
  if (coreCache) return coreCache;
  const importCore = (rel) => import(pathToFileURL(path.join(paths.coreRoot, rel)).href);
  const [network, daemonMod, ipcBridgeMod, winClientMod, qrcodeMod] = await Promise.all([
    importCore('network/index.js'),
    importCore('transport/host_daemon.js'),
    importCore('transport/ipc_bridge.js'),
    importCore('client-win/win_client.js'),
    importCore('node_modules/qrcode/lib/index.js'),
  ]);
  const QRCode = qrcodeMod.default || qrcodeMod;
  coreCache = { network, daemonMod, ipcBridgeMod, winClientMod, QRCode };
  return coreCache;
}

let launcherWindow = null;
let viewerWindow = null;
let hostDaemon = null;
let hostQrDataUrl = '';
let hostStateSnapshot = {
  running: false,
  starting: false,
  info: null,
  status: null,
  permissions: null,
  qrDataUrl: '',
  error: null,
};
let activeWinClient = null;
let activeClientMeta = null;
let isQuitting = false;
const hostLogs = [];
const openedPrivacySettingsKeys = new Set();

function attachDarwinEditShortcuts(win) {
  if (process.platform !== 'darwin' || !win || win.isDestroyed()) return;
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.meta || input.control || input.alt) return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'c') {
      event.preventDefault();
      win.webContents.copy();
    } else if (key === 'v') {
      event.preventDefault();
      win.webContents.paste();
    } else if (key === 'x') {
      event.preventDefault();
      win.webContents.cut();
    } else if (key === 'a') {
      event.preventDefault();
      win.webContents.selectAll();
    } else if (key === 'z') {
      event.preventDefault();
      if (input.shift) win.webContents.redo();
      else win.webContents.undo();
    } else if (key === 'w' && !input.shift) {
      event.preventDefault();
      win.close();
    } else if (key === 'q' && !input.shift) {
      event.preventDefault();
      app.quit();
    }
  });
}

async function openPrivacySettingsUrl(urlOrUrls) {
  const candidates = (Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]).filter(
    (u) => typeof u === 'string' && u.startsWith('x-apple.systempreferences:')
  );
  if (candidates.length === 0) {
    return { ok: false, error: 'Invalid macOS System Settings URL' };
  }
  let lastErr = null;
  for (const url of candidates) {
    try {
      await shell.openExternal(url);
      return { ok: true, url };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr?.message || 'Failed to open System Settings' };
}

function handleDarwinTccStatus(detail, { autoOpen = false } = {}) {
  if (!detail || typeof detail !== 'object') return;
  hostStateSnapshot.permissions = detail;
  const missing = Array.isArray(detail.missingPermissions) ? detail.missingPermissions : [];
  const denied = Array.isArray(detail.deniedBinaries) ? detail.deniedBinaries : [];
  if (detail.messageZh) {
    pushHostLog('warn', detail.messageZh);
  }
  for (const item of denied) {
    if (item?.path) {
      pushHostLog(
        'warn',
        `受限可执行文件 (${item.permission || 'screenCapture'}): ${item.path}${item.reason ? ` | ${item.reason}` : ''}`
      );
    }
  }
  if (autoOpen && process.platform === 'darwin' && !isSmokeTest) {
    for (const key of missing) {
      if (openedPrivacySettingsKeys.has(key)) continue;
      const urls = detail.settingsUrls?.[key];
      if (urls && urls.length > 0) {
        openedPrivacySettingsKeys.add(key);
        openPrivacySettingsUrl(urls).catch(() => {});
      }
    }
  }
  emitHostState();
}

function pushHostLog(level, message) {
  const entry = {
    ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    message: String(message),
  };
  hostLogs.push(entry);
  if (hostLogs.length > 160) hostLogs.shift();
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('host:log', entry);
  }
}

function emitHostState() {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('host:stateChanged', {
      ...hostStateSnapshot,
      logs: [...hostLogs],
    });
  }
}

function emitClientState(extra = {}) {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('client:stateChanged', {
      connected: Boolean(activeWinClient),
      meta: activeClientMeta,
      ...extra,
    });
  }
}

function devicesFilePath() {
  return path.join(app.getPath('userData'), 'devices.json');
}

function readDevices() {
  try {
    const file = devicesFilePath();
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeDevices(list) {
  const file = devicesFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  return list;
}

function upsertDevice(device) {
  const list = readDevices();
  const host = String(device.host || '').trim();
  const port = Number(device.port || 48443);
  const key = `${host}:${port}`;
  const existingIdx = list.findIndex((d) => `${d.host}:${d.port}` === key || (device.id && d.id === device.id));
  const record = {
    id: device.id || (existingIdx >= 0 ? list[existingIdx].id : crypto.randomUUID()),
    name: String(device.name || (existingIdx >= 0 ? list[existingIdx].name : '') || host || 'Campus Host'),
    host,
    port,
    udpPort: Number(device.udpPort || 48444),
    pin: String(device.pin || ''),
    certSha256: String(device.certSha256 || (existingIdx >= 0 ? list[existingIdx].certSha256 : '') || ''),
    transport: String(device.transport || 'auto'),
    nic: String(device.nic || 'auto'),
    lastConnectedAt: new Date().toISOString(),
  };
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
  }
  list.unshift(record);
  writeDevices(list.slice(0, 30));
  return record;
}

async function stopHostDaemonInternal() {
  if (!hostDaemon) {
    hostStateSnapshot = {
      running: false,
      starting: false,
      info: null,
      status: null,
      permissions: hostStateSnapshot.permissions,
      qrDataUrl: '',
      error: null,
    };
    emitHostState();
    return { ok: true };
  }
  const daemon = hostDaemon;
  hostDaemon = null;
  hostQrDataUrl = '';
  try {
    await daemon.stop();
    pushHostLog('info', '已停止本机远程共享服务。');
  } catch (err) {
    pushHostLog('warn', `停止共享时出现提示: ${err.message}`);
  }
  hostStateSnapshot = {
    running: false,
    starting: false,
    info: null,
    status: null,
    permissions: hostStateSnapshot.permissions,
    qrDataUrl: '',
    error: null,
  };
  emitHostState();
  return { ok: true };
}

async function startHostDaemonInternal(opts = {}) {
  await stopHostDaemonInternal();
  const { daemonMod, QRCode } = await loadCore();

  hostStateSnapshot = {
    running: false,
    starting: true,
    info: null,
    status: null,
    permissions: hostStateSnapshot.permissions,
    qrDataUrl: '',
    error: null,
  };
  emitHostState();

  const certDir = path.join(app.getPath('userData'), 'host-certs');
  fs.mkdirSync(certDir, { recursive: true });

  const resolvedPresetId = opts.presetId === 'native' ? 'ultra' : (opts.presetId || 'balanced');
  const resolvedBitrateKbps = Number.isFinite(Number(opts.bitrateKbps))
    ? Number(opts.bitrateKbps)
    : (Number.isFinite(Number(opts.bitrateMbps)) ? Number(opts.bitrateMbps) * 1000 : undefined);
  const resolvedFps = Number.isFinite(Number(opts.fps)) ? Number(opts.fps) : undefined;
  const resolvedWidth = Number.isFinite(Number(opts.width)) ? Number(opts.width) : undefined;
  const resolvedHeight = Number.isFinite(Number(opts.height)) ? Number(opts.height) : undefined;
  const resolvedGop = Number.isFinite(Number(opts.gopSeconds)) ? Number(opts.gopSeconds) : undefined;
  const resolvedFec = Number.isFinite(Number(opts.fecPercent)) ? Number(opts.fecPercent) : undefined;

  const daemon = daemonMod.createHostDaemon({
    repoRoot: paths.hostRepoRoot,
    defaultStaticRoot: paths.coreRoot,
    nic: opts.nic || 'auto',
    presetId: resolvedPresetId,
    width: resolvedWidth,
    height: resolvedHeight,
    fps: resolvedFps,
    bitrateKbps: resolvedBitrateKbps,
    codec: opts.codec || undefined,
    rc: opts.rc || undefined,
    gopSeconds: resolvedGop,
    nvencPreset: opts.nvencPreset || undefined,
    fecPercent: resolvedFec,
    httpsPort: opts.httpsPort !== undefined ? Number(opts.httpsPort) : 48443,
    udpPort: opts.udpPort !== undefined ? Number(opts.udpPort) : 48444,
    pin: opts.pin || undefined,
    source: opts.source,
    encoderMode: opts.encoderMode || 'auto',
    audioSource: opts.audioSource,
    allowLoopback: Boolean(opts.allowLoopback),
    certDir,
    enableMdns: opts.enableMdns !== false,
    requestPermissions: process.platform === 'darwin' && !isSmokeTest,
    onAgentError: (err) => {
      pushHostLog('error', `被控采集进程提示: ${err?.message || String(err)}`);
    },
    onAgentStatus: (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.statusType === 'TCC_PERMISSIONS') {
        handleDarwinTccStatus(ev.detail, { autoOpen: !isSmokeTest });
      } else if (ev.statusType === 'AUDIO_DEVICE_UNAVAILABLE') {
        pushHostLog('warn', `系统音频采集不可用: ${ev.detail?.reason || '未知原因'}`);
      } else if (ev.statusType === 'CAPTURE_ERROR') {
        pushHostLog('error', `屏幕采集失败: ${ev.detail?.reason || '未知错误'}`);
      } else if (ev.statusType === 'ENCODER_FALLBACK_CPU') {
        pushHostLog('warn', `硬件编码已回退到 CPU (libx264): ${ev.detail?.reason || ''}`);
      }
    },
  });

  try {
    const streamDesc = [
      `网卡=${opts.nic || 'auto'}`,
      `画质=${opts.presetId || 'balanced'}`,
      resolvedFps ? `${resolvedFps}fps` : null,
      resolvedBitrateKbps ? `${Math.round(resolvedBitrateKbps / 1000)}Mbps` : null,
      opts.codec ? String(opts.codec).toUpperCase() : null,
      opts.rc ? String(opts.rc).toUpperCase() : null,
      resolvedGop ? `GOP=${resolvedGop}s` : null,
      resolvedFec !== undefined ? `FEC=${resolvedFec}%` : null,
    ].filter(Boolean).join(', ');
    pushHostLog('info', `正在启动共享服务 (${streamDesc})...`);
    const info = await daemon.start();
    const status = daemon.getStatus();
    hostDaemon = daemon;
    hostQrDataUrl = info.uri
      ? await QRCode.toDataURL(info.uri, {
          width: 300,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' },
        })
      : '';

    hostStateSnapshot = {
      running: true,
      starting: false,
      info,
      status,
      permissions: info.permissions || hostStateSnapshot.permissions,
      qrDataUrl: hostQrDataUrl,
      error: null,
    };
    const epSummary = (info.endpoints || []).map((e) => `${e.ip}:${e.httpsPort}`).join(', ');
    pushHostLog('info', `共享已就绪！监听地址: ${epSummary} | 连接码 PIN: ${info.pin}`);
    emitHostState();
    return { ...hostStateSnapshot, logs: [...hostLogs] };
  } catch (err) {
    await daemon.stop().catch(() => {});
    hostDaemon = null;
    hostQrDataUrl = '';
    hostStateSnapshot = {
      running: false,
      starting: false,
      info: null,
      status: null,
      permissions: hostStateSnapshot.permissions,
      qrDataUrl: '',
      error: err?.message || String(err),
    };
    pushHostLog('error', `启动共享失败: ${err?.message || String(err)}`);
    emitHostState();
    throw err;
  }
}

async function disconnectClientInternal() {
  const win = viewerWindow;
  viewerWindow = null;
  if (win && !win.isDestroyed()) {
    try {
      win.close();
    } catch {
      // ignore
    }
  }
  const client = activeWinClient;
  activeWinClient = null;
  activeClientMeta = null;
  if (client) {
    await client.stop().catch(() => {});
  }
  emitClientState({ connected: false, meta: null });
  return { ok: true };
}

function isTargetLoopback(cfg, network) {
  if (cfg.allowLoopback) return true;
  if (cfg.host && (cfg.host === '127.0.0.1' || cfg.host === 'localhost' || cfg.host.startsWith('127.'))) {
    return true;
  }
  if (cfg.uri) {
    try {
      const parsed = network.parseBundleInput(cfg.uri, { allowLoopback: true, allowCgnat: true, allowWan: true });
      if ((parsed.endpoints || []).some((e) => String(e.ip || '').startsWith('127.'))) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

async function connectClientInternal(cfg = {}, { showWindow = true } = {}) {
  await disconnectClientInternal();
  const { network, winClientMod } = await loadCore();

  const allowLoopback = isTargetLoopback(cfg, network);
  const winClient = winClientMod.createWinClient({
    repoRoot: paths.coreRoot,
    headless: true,
    keepAlive: true,
    allowLoopback,
    nic: cfg.nic || 'auto',
    transport: cfg.transport || 'auto',
    uri: cfg.uri || undefined,
    host: cfg.host || undefined,
    port: cfg.port ? Number(cfg.port) : undefined,
    udpPort: cfg.udpPort ? Number(cfg.udpPort) : undefined,
    pin: cfg.pin || undefined,
    certSha256: cfg.certSha256 || undefined,
  });

  try {
    const status = await winClient.start();
    const localUrl = winClient.getLocalUrl();
    if (!localUrl) {
      throw new Error('本地直连桥接未能获取监听地址');
    }

    activeWinClient = winClient;
    const ep = status.selectedEndpoint || {};
    const hostInfo = status.host || {};
    activeClientMeta = {
      host: hostInfo.ip || ep.ip || cfg.host || '',
      port: hostInfo.httpsPort || ep.httpsPort || Number(cfg.port || 48443),
      udpPort: hostInfo.udpPort || ep.udpPort || Number(cfg.udpPort || 48444),
      transport: status.activeTransport || 'wss',
      localNic: status.selectedLocalNic || null,
      hostName: hostInfo.hostName || cfg.saveName || hostInfo.ip || ep.ip || 'Campus Host',
      certSha256: hostInfo.certSha256 || cfg.certSha256 || '',
    };

    if (cfg.save !== false && activeClientMeta.host) {
      upsertDevice({
        id: cfg.deviceId,
        name: cfg.saveName || activeClientMeta.hostName,
        host: activeClientMeta.host,
        port: activeClientMeta.port,
        udpPort: activeClientMeta.udpPort,
        pin: cfg.pin || '',
        certSha256: activeClientMeta.certSha256,
        transport: cfg.transport || 'auto',
        nic: cfg.nic || 'auto',
      });
    }

    const vWin = new BrowserWindow({
      width: 1360,
      height: 840,
      minWidth: 800,
      minHeight: 540,
      show: showWindow,
      backgroundColor: '#0b1120',
      autoHideMenuBar: true,
      title: `CampusStream 远程控制 — ${activeClientMeta.hostName} (${activeClientMeta.host})`,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    vWin.setMenuBarVisibility(false);

    vWin.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const isF11Toggle =
        input.key === 'F11' &&
        !input.control &&
        !input.alt &&
        !input.shift &&
        (process.platform !== 'darwin' || !input.meta);
      const isDarwinFullscreenToggle =
        process.platform === 'darwin' &&
        input.control &&
        input.meta &&
        !input.alt &&
        !input.shift &&
        String(input.key || '').toLowerCase() === 'f';
      if (isF11Toggle || isDarwinFullscreenToggle) {
        event.preventDefault();
        vWin.setFullScreen(!vWin.isFullScreen());
      }
    });

    viewerWindow = vWin;
    vWin.once('closed', () => {
      if (viewerWindow === vWin) {
        viewerWindow = null;
      }
      const c = activeWinClient;
      if (c === winClient) {
        activeWinClient = null;
        activeClientMeta = null;
        c.stop().catch(() => {});
        emitClientState({ connected: false, meta: null });
      }
    });

    await vWin.loadURL(localUrl);
    emitClientState({ connected: true, meta: activeClientMeta });
    return {
      ok: true,
      localUrl,
      meta: activeClientMeta,
    };
  } catch (err) {
    await winClient.stop().catch(() => {});
    activeWinClient = null;
    activeClientMeta = null;
    throw err;
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    hostname: os.hostname(),
    isPackaged: paths.isPackaged,
    coreRoot: paths.coreRoot,
    hostRepoRoot: paths.hostRepoRoot,
    hasVenv: paths.hasVenv,
    version: app.getVersion(),
  }));

  ipcMain.handle('app:copyText', (_ev, text) => {
    clipboard.writeText(String(text ?? ''));
    return { ok: true };
  });

  ipcMain.handle('app:openPrivacySettings', (_ev, urlOrUrls) => openPrivacySettingsUrl(urlOrUrls));

  ipcMain.handle('host:getPermissions', async (_ev, opts = {}) => {
    if (process.platform !== 'darwin') {
      return { supported: false, screenCapture: true, postEvent: true };
    }
    if (hostDaemon) {
      const perms = await hostDaemon.getPermissions({ request: Boolean(opts?.request) });
      if (perms) handleDarwinTccStatus(perms, { autoOpen: Boolean(opts?.autoOpen) });
      return perms;
    }
    const { ipcBridgeMod } = await loadCore();
    const bridge = new ipcBridgeMod.HostAgentBridge({ repoRoot: paths.hostRepoRoot });
    try {
      await bridge.start();
      const perms = await bridge.getPermissions({ request: Boolean(opts?.request) });
      if (perms) handleDarwinTccStatus(perms, { autoOpen: Boolean(opts?.autoOpen) });
      return perms;
    } finally {
      await bridge.close().catch(() => {});
    }
  });

  ipcMain.handle('net:listNics', async (_ev, opts = {}) => {
    const { network } = await loadCore();
    return network.classifyNics({
      allowLoopback: Boolean(opts.allowLoopback),
      allowCgnat: Boolean(opts.allowCgnat),
      allowWan: Boolean(opts.allowWan),
    });
  });

  ipcMain.handle('client:parseUri', async (_ev, rawUri) => {
    const { network } = await loadCore();
    return network.parseBundleInput(String(rawUri || '').trim(), {
      allowLoopback: true,
      allowCgnat: true,
      allowWan: true,
    });
  });

  ipcMain.handle('host:getState', () => {
    if (hostDaemon && hostStateSnapshot.running) {
      hostStateSnapshot.status = hostDaemon.getStatus();
    }
    return { ...hostStateSnapshot, logs: [...hostLogs] };
  });

  ipcMain.handle('host:start', async (_ev, opts) => startHostDaemonInternal(opts));
  ipcMain.handle('host:stop', async () => stopHostDaemonInternal());

  ipcMain.handle('devices:list', () => readDevices());
  ipcMain.handle('devices:save', (_ev, device) => {
    upsertDevice(device || {});
    return readDevices();
  });
  ipcMain.handle('devices:delete', (_ev, id) => {
    const filtered = readDevices().filter((d) => d.id !== id);
    return writeDevices(filtered);
  });

  ipcMain.handle('client:getState', () => ({
    connected: Boolean(activeWinClient),
    meta: activeClientMeta,
  }));

  ipcMain.handle('client:discoverMdns', async (_ev, opts = {}) => {
    const { winClientMod } = await loadCore();
    if (typeof winClientMod.discoverMdnsHosts !== 'function') {
      return { ok: true, hosts: [] };
    }
    const hosts = await winClientMod.discoverMdnsHosts({
      allowLoopback: Boolean(opts?.allowLoopback),
      timeoutMs: Number.isFinite(Number(opts?.timeoutMs)) ? Number(opts.timeoutMs) : 1200,
    });
    return { ok: true, hosts };
  });

  ipcMain.handle('client:connect', async (_ev, opts) => connectClientInternal(opts, { showWindow: true }));
  ipcMain.handle('client:disconnect', async () => disconnectClientInternal());
}

function createLauncherWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: '#090d16',
    autoHideMenuBar: true,
    title: 'CampusStream 校园极速远控',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  attachDarwinEditShortcuts(win);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => {
    if (launcherWindow === win) launcherWindow = null;
  });
  launcherWindow = win;
  return win;
}

async function runSmokeTest() {
  const report = {
    startedAt: new Date().toISOString(),
    isPackaged: paths.isPackaged,
    coreRoot: paths.coreRoot,
    hostRepoRoot: paths.hostRepoRoot,
    steps: {},
  };

  try {
    const { network } = await loadCore();
    const nicReport = network.classifyNics({ allowLoopback: false });
    const rejectedIps = (nicReport.rejected || []).map((r) => r.ipv4);
    const leakedTun = (nicReport.valid || []).some((n) => n.ipv4.startsWith('198.18.') || n.ipv4.startsWith('198.19.'));
    if (leakedTun) {
      throw new Error('Meta TUN 198.18.0.0/15 leaked into valid NICs!');
    }
    report.steps.nicIsolation = {
      ok: true,
      ipUnicastIfConstant: network.IP_UNICAST_IF,
      validCount: nicReport.valid.length,
      validIps: nicReport.valid.map((n) => `${n.name}:${n.ipv4}`),
      rejectedCount: nicReport.rejected.length,
      rejectedSample: rejectedIps.slice(0, 6),
    };

    const launcher = createLauncherWindow();
    await new Promise((resolve) => {
      launcher.webContents.once('did-finish-load', resolve);
    });
    const uiCheck = await launcher.webContents.executeJavaScript(
      `({ title: document.title, hasApi: typeof window.campusDesktop === 'object', tabs: document.querySelectorAll('[data-tab]').length })`
    );
    if (!uiCheck.hasApi || uiCheck.tabs < 2) {
      throw new Error(`Launcher UI check failed: ${JSON.stringify(uiCheck)}`);
    }
    report.steps.launcherUi = { ok: true, ...uiCheck };

    const hostState = await startHostDaemonInternal({
      nic: 'auto',
      httpsPort: 0,
      udpPort: 0,
      presetId: 'balanced',
      source: 'testpattern',
      encoderMode: 'auto',
      audioSource: 'synthetic',
      allowLoopback: true,
      enableMdns: false,
    });
    if (!hostState.running || !hostState.info?.uri || !hostState.qrDataUrl?.startsWith('data:image/png;base64,')) {
      throw new Error('Host daemon failed to produce pairing URI and QR code');
    }
    report.steps.hostStart = {
      ok: true,
      pin: hostState.info.pin,
      httpsPort: hostState.info.httpsPort,
      udpPort: hostState.info.udpPort,
      qrBytes: hostState.qrDataUrl.length,
    };

    const connRes = await connectClientInternal(
      {
        uri: hostState.info.uri,
        allowLoopback: true,
        transport: 'udp',
        save: false,
      },
      { showWindow: false }
    );
    if (!viewerWindow || viewerWindow.isDestroyed()) {
      throw new Error('Viewer window was not created');
    }

    const deadline = Date.now() + 18_000;
    let viewerState = null;
    while (Date.now() < deadline) {
      viewerState = await viewerWindow.webContents.executeJavaScript(
        `window.__campusWinApp ? window.__campusWinApp.getState() : null`
      );
      if (viewerState?.authenticated && (viewerState?.metrics?.framesRendered || 0) >= 8) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!viewerState?.authenticated || (viewerState?.metrics?.framesRendered || 0) < 8) {
      throw new Error(`Viewer did not render enough frames in time: ${JSON.stringify(viewerState)}`);
    }

    const presetAndInputRes = await viewerWindow.webContents.executeJavaScript(`(async () => {
      const app = window.__campusWinApp;
      await app.streamClient.setPreset('smooth');
      const afterPreset = app.streamClient.activePreset?.id || null;
      app.streamClient.sendMouse({ mode: 'abs', xNorm: 0.5, yNorm: 0.5, buttons: 0 });
      app.streamClient.sendKey({ scancode: 0x1e, vk: 0x41, extended: false, down: true });
      app.streamClient.sendKey({ scancode: 0x1e, vk: 0x41, extended: false, down: false });
      return { afterPreset, state: app.getState() };
    })()`);

    report.steps.viewerStream = {
      ok: true,
      localUrl: connRes.localUrl,
      transport: viewerState.metrics?.transport,
      decoderMode: viewerState.metrics?.decoderMode,
      framesRendered: viewerState.metrics?.framesRendered,
      width: viewerState.metrics?.width,
      height: viewerState.metrics?.height,
      e2eMs: viewerState.metrics?.e2eMs,
      afterPreset: presetAndInputRes.afterPreset,
    };

    await disconnectClientInternal();
    await stopHostDaemonInternal();
    if (launcher && !launcher.isDestroyed()) launcher.close();

    report.ok = true;
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    app.exit(0);
  } catch (err) {
    report.ok = false;
    report.error = err?.message || String(err);
    await disconnectClientInternal().catch(() => {});
    await stopHostDaemonInternal().catch(() => {});
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    app.exit(1);
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  registerIpcHandlers();

  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }

  createLauncherWindow();

  app.on('second-instance', () => {
    if (launcherWindow) {
      if (launcherWindow.isMinimized()) launcherWindow.restore();
      launcherWindow.focus();
    }
  });

  app.on('activate', () => {
    if (process.platform === 'darwin' && !isSmokeTest && BrowserWindow.getAllWindows().length === 0) {
      createLauncherWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (!isSmokeTest) {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (isQuitting || isSmokeTest) return;
  isQuitting = true;
  event.preventDefault();
  Promise.race([
    Promise.all([
      disconnectClientInternal().catch(() => {}),
      stopHostDaemonInternal().catch(() => {}),
    ]),
    new Promise((resolve) => setTimeout(resolve, 4500)),
  ]).finally(() => {
    app.exit(0);
  });
});
