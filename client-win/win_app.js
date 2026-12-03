import { StatsHud } from '/shared/hud.js';
import { mapCodeToWin32 } from '/shared/ime_bridge.js';
import { parsePairingInputBrowser } from '/shared/protocol_browser.js';
import { StreamClient } from '/shared/stream_client.js';
import { createDarwinWheelAccumulator } from '/shared/wheel_delta.js';

const SETTINGS_STORAGE_KEY = 'campusstream.win.settings.v1';

const DEFAULT_SETTINGS = Object.freeze({
  presetId: 'balanced',
  fps: 60,
  bitrateMbps: 25,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
  transport: 'auto',
  hudMode: 'detailed',
  topbarPinned: false,
  userCustomized: false,
});

const PRESET_BASELINE = Object.freeze({
  smooth: { fps: 30, bitrateMbps: 4, rc: 'vbr' },
  balanced: { fps: 60, bitrateMbps: 12, rc: 'vbr' },
  ultra: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
  max: { fps: 60, bitrateMbps: 120, rc: 'cbr' },
  native: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
});

function loadStoredSettings() {
  try {
    const raw = window.localStorage?.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_SETTINGS };
    }
    const presetId = ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(parsed.presetId)
      ? parsed.presetId
      : DEFAULT_SETTINGS.presetId;
    const fps = [30, 60, 90, 120].includes(Number(parsed.fps))
      ? Number(parsed.fps)
      : DEFAULT_SETTINGS.fps;
    const bitrateMbps = Number.isFinite(Number(parsed.bitrateMbps))
      ? Math.max(4, Math.min(150, Math.round(Number(parsed.bitrateMbps))))
      : DEFAULT_SETTINGS.bitrateMbps;
    const codec = ['h264', 'hevc'].includes(String(parsed.codec))
      ? String(parsed.codec)
      : DEFAULT_SETTINGS.codec;
    const rc = ['vbr', 'cbr'].includes(String(parsed.rc))
      ? String(parsed.rc)
      : DEFAULT_SETTINGS.rc;
    const gopSeconds = [1, 3, 5].includes(Number(parsed.gopSeconds))
      ? Number(parsed.gopSeconds)
      : DEFAULT_SETTINGS.gopSeconds;
    const fecPercent = [0, 15, 25].includes(Number(parsed.fecPercent))
      ? Number(parsed.fecPercent)
      : DEFAULT_SETTINGS.fecPercent;
    const transport = ['auto', 'udp', 'wss'].includes(String(parsed.transport))
      ? String(parsed.transport)
      : DEFAULT_SETTINGS.transport;
    const hudMode = ['mini', 'detailed', 'hidden'].includes(String(parsed.hudMode))
      ? String(parsed.hudMode)
      : DEFAULT_SETTINGS.hudMode;
    return {
      presetId,
      fps,
      bitrateMbps,
      codec,
      rc,
      gopSeconds,
      fecPercent,
      transport,
      hudMode,
      topbarPinned: Boolean(parsed.topbarPinned),
      userCustomized: Boolean(parsed.userCustomized),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveStoredSettings(settings) {
  try {
    window.localStorage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

const canvas = document.getElementById('remote-canvas');
const hudRoot = document.getElementById('hud-root');
const topbarEl = document.querySelector('[data-testid="win-topbar"]');
const topbarHotzone = document.querySelector('[data-testid="win-topbar-hotzone"]');
const pullTabBtn = document.querySelector('[data-testid="win-pull-tab"]');
const pullTabDot = document.querySelector('[data-testid="pull-tab-dot"]');
const pullTabLabel = document.querySelector('[data-testid="pull-tab-label"]');
const btnTopbarPin = document.querySelector('[data-testid="btn-topbar-pin"]');

const connDot = document.querySelector('[data-testid="conn-dot"]');
const transportPill = document.querySelector('[data-testid="transport-pill"]');
const unicastPill = document.querySelector('[data-testid="unicast-pill"]');
const nicSelect = document.querySelector('[data-testid="nic-select"]');
const rejectedPill = document.querySelector('[data-testid="rejected-nics-pill"]');
const btnPointerLock = document.querySelector('[data-testid="btn-pointer-lock"]');
const btnFullscreen = document.querySelector('[data-testid="btn-fullscreen"]');
const btnHudToggle = document.querySelector('[data-testid="btn-hud-toggle"]');
const btnDrawerToggle = document.querySelector('[data-testid="btn-drawer-toggle"]');
const btnConnectModal = document.querySelector('[data-testid="btn-connect-modal"]');
const btnReconnect = document.querySelector('[data-testid="reconnect-btn"]');
const btnDisconnect = document.querySelector('[data-testid="btn-disconnect"]');
const toastEl = document.querySelector('[data-testid="win-toast"]');

const connectDialog = document.querySelector('[data-testid="connect-dialog"]');
const connectForm = document.querySelector('[data-testid="connect-form"]');
const modalErrEl = document.querySelector('[data-testid="modal-error"]');
const btnModalCancel = document.querySelector('[data-testid="btn-modal-cancel"]');
const btnMdnsScan = document.querySelector('[data-testid="btn-mdns-scan"]');

// Slide-Over Right Drawer elements
const drawerEl = document.querySelector('[data-testid="control-drawer"]');
const drawerBackdrop = document.querySelector('[data-testid="drawer-backdrop"]');
const btnDrawerClose = document.querySelector('[data-testid="btn-drawer-close"]');
const drawerSessionSummary = document.querySelector('[data-testid="drawer-session-summary"]');
const drawerBtnPointerLock = document.querySelector('[data-testid="drawer-btn-pointer-lock"]');
const drawerBtnFullscreen = document.querySelector('[data-testid="drawer-btn-fullscreen"]');
const drawerBtnCapture = document.querySelector('[data-testid="drawer-btn-capture"]');
const drawerBtnIdr = document.querySelector('[data-testid="drawer-btn-idr"]');
const drawerBtnAudio = document.querySelector('[data-testid="drawer-btn-audio"]');
const drawerBtnDisconnect = document.querySelector('[data-testid="drawer-btn-disconnect"]');
const drawerDisplaySelect = document.querySelector('[data-testid="drawer-display-select"]');
const drawerClipboardText = document.querySelector('[data-testid="drawer-clipboard-text"]');
const drawerBtnClipPull = document.querySelector('[data-testid="drawer-btn-clip-pull"]');
const drawerBtnClipPush = document.querySelector('[data-testid="drawer-btn-clip-push"]');
const drawerClipboardMsg = document.querySelector('[data-testid="drawer-clipboard-msg"]');

const settingPresetSel = document.querySelector('[data-testid="setting-preset"]');
const settingFpsSel = document.querySelector('[data-testid="setting-fps"]');
const settingBitrateInput = document.querySelector('[data-testid="setting-bitrate"]');
const settingBitrateVal = document.querySelector('[data-testid="setting-bitrate-val"]');
const settingCodecSel = document.querySelector('[data-testid="setting-codec"]');
const settingRcSel = document.querySelector('[data-testid="setting-rc"]');
const settingGopSel = document.querySelector('[data-testid="setting-gop"]');
const settingFecSel = document.querySelector('[data-testid="setting-fec"]');
const settingTransportSel = document.querySelector('[data-testid="setting-transport"]');
const settingHudModeSel = document.querySelector('[data-testid="setting-hud-mode"]');
const btnApplyStreamSettings = document.querySelector('[data-testid="btn-apply-stream-settings"]');
const btnResetStreamSettings = document.querySelector('[data-testid="btn-reset-stream-settings"]');

let settings = loadStoredSettings();
let hotkeyCaptureEnabled = true;
let pointerLocked = false;
let currentButtonsMask = 0;
let bridgeStatus = null;
let lastConnectOptions = null;
let manualDisconnect = false;
let hasConnectedOnce = false;
let isBridgeMode = false;
let directConnectInFlight = false;
let directConnectCanceled = false;
let drawerOpen = false;
let drawerCloseTimer = null;
let topbarCollapsed = false;
let topbarHovered = false;
let topbarTimer = null;
let lastHoverExpandMs = 0;
let bitrateApplyTimer = null;
const pressedCodes = new Set();
let toastTimer = null;
const darwinWheelAccumulator = createDarwinWheelAccumulator();

const MODIFIER_CODES = new Set([
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
]);

function isDarwinPlatform() {
  if (bridgeStatus?.platform) {
    return bridgeStatus.platform === 'darwin';
  }
  const uaPlat = navigator.userAgentData?.platform || '';
  if (uaPlat) return /mac/i.test(uaPlat);
  return /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || '');
}

function syncTextToLocalClipboard(text) {
  if (!text || typeof navigator === 'undefined') return;
  try {
    navigator.clipboard?.writeText?.(String(text))?.catch?.(() => {});
  } catch {
    // ignore permission or focus errors
  }
}

function computeWheelDeltas(ev) {
  return darwinWheelAccumulator.compute(ev, isDarwinPlatform());
}

function handleDarwinInputEditShortcut(ev) {
  if (!isDarwinPlatform() || !ev.metaKey || ev.ctrlKey || ev.altKey) return false;
  const active = document.activeElement;
  if (!active || !['INPUT', 'TEXTAREA'].includes(active.tagName)) return false;
  const code = String(ev.code || '');
  if (code === 'KeyA') {
    ev.preventDefault();
    active.select?.();
    return true;
  }
  if (code === 'KeyC' || code === 'KeyX') {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    const selected = String(active.value || '').slice(start, end);
    if (selected) {
      syncTextToLocalClipboard(selected);
      if (code === 'KeyX' && !active.readOnly && !active.disabled) {
        ev.preventDefault();
        active.setRangeText?.('', start, end, 'start');
        active.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    return true;
  }
  if (code === 'KeyV' && !active.readOnly && !active.disabled && navigator.clipboard?.readText) {
    ev.preventDefault();
    navigator.clipboard
      .readText()
      .then((text) => {
        if (typeof text !== 'string') return;
        const start = active.selectionStart ?? active.value.length;
        const end = active.selectionEnd ?? active.value.length;
        active.setRangeText?.(text, start, end, 'end');
        active.dispatchEvent(new Event('input', { bubbles: true }));
      })
      .catch(() => {});
    return true;
  }
  return false;
}

function showToast(msg, durationMs = 2600) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, durationMs);
}

function setTopbarCollapsed(collapsed) {
  topbarCollapsed = Boolean(collapsed);
  if (topbarEl) {
    topbarEl.dataset.collapsed = String(topbarCollapsed);
  }
}

function scheduleTopbarAutoHide(delayMs = 2200) {
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  if (
    settings.topbarPinned ||
    !streamClient.authenticated ||
    topbarHovered ||
    drawerOpen ||
    connectDialog.open
  ) {
    return;
  }
  topbarTimer = setTimeout(() => {
    topbarTimer = null;
    if (
      !settings.topbarPinned &&
      streamClient.authenticated &&
      !topbarHovered &&
      !drawerOpen &&
      !connectDialog.open
    ) {
      setTopbarCollapsed(true);
    }
  }, delayMs);
}

function expandTopbar(autoHideDelayMs = 2600) {
  setTopbarCollapsed(false);
  scheduleTopbarAutoHide(autoHideDelayMs);
}

function setTopbarPinned(pinned, persist = true) {
  settings.topbarPinned = Boolean(pinned);
  if (topbarEl) topbarEl.dataset.pinned = String(settings.topbarPinned);
  if (btnTopbarPin) {
    btnTopbarPin.setAttribute('aria-pressed', String(settings.topbarPinned));
    btnTopbarPin.textContent = settings.topbarPinned ? 'Pinned' : 'Pin';
  }
  if (persist) saveStoredSettings(settings);
  if (settings.topbarPinned) {
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    setTopbarCollapsed(false);
  } else if (streamClient.authenticated) {
    scheduleTopbarAutoHide(1800);
  }
}

function syncSettingsControlsFromModel() {
  if (settingPresetSel) settingPresetSel.value = settings.presetId;
  if (settingFpsSel) settingFpsSel.value = String(settings.fps);
  if (settingBitrateInput) settingBitrateInput.value = String(settings.bitrateMbps);
  if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
  if (settingCodecSel) settingCodecSel.value = settings.codec;
  if (settingRcSel) settingRcSel.value = settings.rc;
  if (settingGopSel) settingGopSel.value = String(settings.gopSeconds);
  if (settingFecSel) settingFecSel.value = String(settings.fecPercent);
  if (settingTransportSel) settingTransportSel.value = settings.transport;
  if (settingHudModeSel) settingHudModeSel.value = settings.hudMode;
  if (connectForm?.elements?.transport && !isBridgeMode) {
    connectForm.elements.transport.value = settings.transport;
  }
}

function syncModelFromPresetPayload(preset) {
  if (!preset || typeof preset !== 'object') return;
  if (['smooth', 'balanced', 'ultra', 'max', 'native'].includes(preset.id)) {
    settings.presetId = preset.id;
  }
  if ([30, 60, 90, 120].includes(Number(preset.fps))) {
    settings.fps = Number(preset.fps);
  }
  if (Number.isFinite(Number(preset.bitrateKbps))) {
    settings.bitrateMbps = Math.max(4, Math.min(150, Math.round(Number(preset.bitrateKbps) / 1000)));
  }
  if (preset.codec) {
    const c = String(preset.codec).toLowerCase();
    settings.codec = c.includes('hevc') || c.includes('265') ? 'hevc' : 'h264';
  }
  if (['vbr', 'cbr'].includes(String(preset.rc || '').toLowerCase())) {
    settings.rc = String(preset.rc).toLowerCase();
  }
  if ([1, 3, 5].includes(Number(preset.gopSeconds))) {
    settings.gopSeconds = Number(preset.gopSeconds);
  }
  if ([0, 15, 25].includes(Number(preset.fecPercent))) {
    settings.fecPercent = Number(preset.fecPercent);
  }
  syncSettingsControlsFromModel();
}

function updateDrawerAudioAndDisplayState() {
  const audioStats = streamClient.audioPlayer.getStats();
  if (drawerBtnAudio && audioStats) {
    const label = audioStats.muted
      ? '声音: 已静音'
      : audioStats.state === 'running'
        ? '声音: 开启中'
        : '启用声音';
    drawerBtnAudio.textContent = label;
    drawerBtnAudio.classList.toggle('cs-btn-active', !audioStats.muted && audioStats.state === 'running');
  }
  if (drawerBtnCapture) {
    drawerBtnCapture.textContent = hotkeyCaptureEnabled ? '热键接管: ON' : '热键接管: OFF';
    drawerBtnCapture.classList.toggle('cs-btn-active', hotkeyCaptureEnabled);
  }
  if (drawerBtnPointerLock) {
    drawerBtnPointerLock.textContent = pointerLocked ? '取消鼠标锁定 (F9)' : '鼠标锁定 (F9)';
    drawerBtnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
  }
  const fs = Boolean(document.fullscreenElement);
  if (btnFullscreen) {
    btnFullscreen.classList.toggle('cs-btn-active', fs);
    btnFullscreen.textContent = fs ? 'Exit Full' : 'Fullscreen';
  }
  if (drawerBtnFullscreen) {
    drawerBtnFullscreen.classList.toggle('cs-btn-active', fs);
    drawerBtnFullscreen.textContent = fs ? '退出全屏 (F11)' : '全屏切换 (F11)';
  }
  if (drawerBtnDisconnect) {
    drawerBtnDisconnect.disabled = !streamClient.authenticated;
  }
  if (drawerDisplaySelect) {
    drawerDisplaySelect.innerHTML = '';
    for (const d of streamClient.displays || []) {
      const opt = document.createElement('option');
      opt.value = d.id;
      const w = d.rect?.width || 0;
      const h = d.rect?.height || 0;
      opt.textContent = `${d.name || d.id} (${w}x${h}@${d.hz || 60}Hz)`;
      if (d.id === streamClient.activeDisplay) opt.selected = true;
      drawerDisplaySelect.appendChild(opt);
    }
  }
  if (drawerSessionSummary) {
    if (streamClient.authenticated) {
      const m = streamClient.metrics;
      const t = (streamClient.activeTransport || 'wss').toUpperCase();
      const res = m.width && m.height ? `${m.width}x${m.height}` : '--';
      drawerSessionSummary.textContent = `${t} · ${res} · ${Number(m.fps || 0).toFixed(0)}fps · FEC +${m.fecRecoveredFrames || 0}`;
    } else {
      drawerSessionSummary.textContent = '未连接到远程主机';
    }
  }
}

function setDrawerOpen(open) {
  const next = Boolean(open);
  drawerOpen = next;
  if (drawerCloseTimer) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = null;
  }
  if (next) {
    releaseAllHeldKeys();
    if (document.pointerLockElement === canvas) {
      try {
        document.exitPointerLock();
      } catch {
        // ignore
      }
    }
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    updateDrawerAudioAndDisplayState();
    if (drawerBackdrop) drawerBackdrop.hidden = false;
    if (drawerEl) {
      drawerEl.hidden = false;
      drawerEl.setAttribute('aria-hidden', 'false');
      drawerEl.classList.add('is-open');
    }
  } else {
    if (drawerBackdrop) drawerBackdrop.hidden = true;
    if (drawerEl) {
      drawerEl.classList.remove('is-open');
      drawerEl.setAttribute('aria-hidden', 'true');
      drawerCloseTimer = setTimeout(() => {
        if (!drawerOpen && drawerEl) {
          drawerEl.hidden = true;
        }
      }, 220);
    }
    if (streamClient.authenticated && !settings.topbarPinned) {
      scheduleTopbarAutoHide(1800);
    }
  }
}

const hud = new StatsHud(hudRoot, {
  mode: settings.hudMode,
  onPresetChange: async (presetId) => {
    try {
      await streamClient.setPreset(presetId);
    } catch (err) {
      hud.showStatus(`Preset switch failed: ${err.message}`, 'err');
    }
  },
  onDisplayChange: async (displayId) => {
    try {
      await streamClient.selectDisplay(displayId);
    } catch (err) {
      hud.showStatus(`Display switch failed: ${err.message}`, 'err');
    }
  },
  onRequestIdr: () => {
    streamClient.requestIdr(false);
  },
  onClipboardGet: async () => {
    try {
      const res = await streamClient.getClipboard();
      const text = res.text || '';
      const msg = `Pulled ${res.byteLength ?? 0} B`;
      hud.setClipboardText(text, msg);
      if (drawerClipboardText) drawerClipboardText.value = text;
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
      syncTextToLocalClipboard(text);
    } catch (err) {
      hud.setClipboardStatus(`Pull failed: ${err.message}`, true);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = `拉取失败: ${err.message}`;
    }
  },
  onClipboardSet: async (text) => {
    try {
      const res = await streamClient.setClipboard(text);
      const msg = `Pushed ${res.byteLength ?? 0} B`;
      hud.setClipboardStatus(msg);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
    } catch (err) {
      hud.setClipboardStatus(`Push failed: ${err.message}`, true);
      if (drawerClipboardMsg) drawerClipboardMsg.textContent = `发送失败: ${err.message}`;
    }
  },
  onToggleCapture: () => {
    setHotkeyCapture(!hotkeyCaptureEnabled);
  },
  onUnlockAudio: async () => {
    await toggleAudioPlayback();
  },
  onModeChange: (nextMode) => {
    settings.hudMode = nextMode;
    saveStoredSettings(settings);
    if (settingHudModeSel) settingHudModeSel.value = nextMode;
  },
});
hud.setCaptureActive(hotkeyCaptureEnabled);

async function toggleAudioPlayback() {
  const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
  await streamClient.audioPlayer.unlock();
  if (!wasRunning) {
    streamClient.audioPlayer.setMuted(false);
  } else {
    streamClient.audioPlayer.setMuted(!streamClient.audioPlayer.muted);
  }
  hud.setAudioState(streamClient.audioPlayer.getStats());
  updateDrawerAudioAndDisplayState();
}

const streamClient = new StreamClient({
  canvas,
  workerUrl: '/shared/video_worker.js',
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  onAuthOk: async (authOk) => {
    hasConnectedOnce = true;
    manualDisconnect = false;
    if (btnReconnect) btnReconnect.hidden = true;
    hud.setPresets(authOk.presets || [], authOk.activePreset?.id || 'balanced');
    hud.setDisplays(authOk.displays || [], authOk.activeDisplay || null);
    hud.setAudioState(streamClient.audioPlayer.getStats());
    updateTransportBadge(authOk.mediaTransport || streamClient.activeTransport || 'wss', authOk.localIfIndex);

    if (settings.userCustomized) {
      // Apply user's persisted stream quality & FEC settings automatically on connect
      applyStreamSettingsLive({ quiet: true }).catch(() => {});
    } else if (authOk.activePreset) {
      syncModelFromPresetPayload(authOk.activePreset);
    }

    hud.updateStats({
      ...streamClient.getHudSnapshot(),
      transportLabel: formatTransportLabel(
        authOk.mediaTransport || streamClient.activeTransport || 'wss',
        authOk.localIfIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex
      ),
    });
    updateDrawerAudioAndDisplayState();
    scheduleTopbarAutoHide(5000);
  },
  onPresetChanged: (msg) => {
    if (msg.preset) {
      hud.setPresets(streamClient.presets, msg.preset.id);
      if (!settings.userCustomized) {
        syncModelFromPresetPayload(msg.preset);
      }
    }
    updateDrawerAudioAndDisplayState();
  },
  onDisplayChanged: (msg) => {
    if (msg.displayId) hud.setDisplays(streamClient.displays, msg.displayId);
    updateDrawerAudioAndDisplayState();
  },
  onClipboardData: (msg) => {
    const text = msg.text || '';
    const label = `Clipboard (${msg.byteLength ?? 0} B)`;
    hud.setClipboardText(text, label);
    if (drawerClipboardText) drawerClipboardText.value = text;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = label;
    syncTextToLocalClipboard(text);
  },
  onStatus: (msg) => {
    const code = msg.statusType || 'STATUS';
    const detail = msg.detail ? JSON.stringify(msg.detail) : '';
    if (isBridgeMode && code === 'HOST_DISCONNECTED') {
      handleBridgeHostDisconnected('Host disconnected — click Reconnect to resume');
      return;
    }
    hud.showStatus(`${code}: ${detail}`);
    if (isBridgeMode && code === 'HOST_WS_ERROR') {
      refreshClientStatus()
        .then((st) => {
          if (!st?.connected && streamClient.authenticated) {
            handleBridgeHostDisconnected(`Host disconnected (${msg.detail?.message || 'WS error'}) — click Reconnect to resume`);
          }
        })
        .catch(() => {});
    }
  },
  onHudUpdate: (snap) => {
    hud.updateStats({
      ...snap,
      transportLabel: formatTransportLabel(snap.transport, bridgeStatus?.selectedLocalNic?.ifIndex),
    });
    hud.setAudioState(snap.audio);
    if (drawerOpen) updateDrawerAudioAndDisplayState();
  },
  onError: (err) => {
    hud.showStatus(err.message || String(err), 'err');
  },
  onClose: () => {
    releaseAllHeldKeys();
    updateTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce) {
      hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
      if (btnReconnect && (lastConnectOptions || isBridgeMode)) {
        btnReconnect.hidden = false;
      }
    }
  },
});

function formatTransportLabel(mode, ifIndex) {
  if (!mode) return 'Disconnected';
  const m = String(mode).toUpperCase();
  return ifIndex ? `${m} Pinned (IF #${ifIndex})` : `${m} Pinned`;
}

function handleBridgeHostDisconnected(statusMessage) {
  releaseAllHeldKeys();
  streamClient.disconnect();
  if (bridgeStatus) {
    bridgeStatus = { ...bridgeStatus, connected: false, activeTransport: null };
  }
  updateTransportBadge(null, null);
  hud.showStatus(statusMessage || 'Disconnected — click Reconnect to resume', 'warn');
  if (!manualDisconnect && btnReconnect) {
    btnReconnect.hidden = false;
  }
}

function updateTransportBadge(mode, ifIndex) {
  const connected = Boolean(streamClient.authenticated);
  const m = mode ? String(mode).toLowerCase() : (connected ? String(streamClient.activeTransport || 'wss').toLowerCase() : '');
  connDot.dataset.connected = String(connected);
  connDot.dataset.status = connected ? 'connected' : 'disconnected';
  transportPill.dataset.mode = m;
  const label = connected
    ? formatTransportLabel(m, ifIndex ?? bridgeStatus?.selectedLocalNic?.ifIndex)
    : 'Disconnected';
  transportPill.textContent = connected ? `Connected — ${label}` : 'Disconnected';
  btnDisconnect.hidden = !connected;

  if (pullTabDot) pullTabDot.dataset.connected = String(connected);
  if (pullTabLabel) {
    if (connected) {
      const mUpper = (m || 'WSS').toUpperCase();
      pullTabLabel.textContent = `${mUpper} · 控制 ▾`;
    } else {
      pullTabLabel.textContent = 'CampusStream ▾';
    }
  }
  if (!connected) {
    if (topbarTimer) {
      clearTimeout(topbarTimer);
      topbarTimer = null;
    }
    setTopbarCollapsed(false);
  }
  updateDrawerAudioAndDisplayState();
}

function populateNics(status) {
  bridgeStatus = status;
  if (unicastPill) {
    unicastPill.textContent = status.ifPinMode || (isDarwinPlatform() ? 'IP_BOUND_IF=25' : 'IP_UNICAST_IF=31');
  }
  const nics = status.localNics || [];
  const selectedIf = status.selectedLocalNic?.ifIndex ?? null;
  nicSelect.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = 'Auto (Recommended)';
  nicSelect.appendChild(autoOpt);

  for (const n of nics) {
    const opt = document.createElement('option');
    opt.value = String(n.ifIndex);
    opt.textContent = `${n.name} — ${n.linkSpeedMbps || 0} Mbps (${n.ipv4})`;
    if (selectedIf && n.ifIndex === selectedIf) {
      opt.selected = true;
    }
    nicSelect.appendChild(opt);
  }

  const rejCount = (status.rejectedNics || []).length;
  rejectedPill.textContent = `${rejCount} excluded`;
  const rejNames = (status.rejectedNics || []).map((r) => `${r.name} (${r.reason})`).join(', ');
  rejectedPill.title = rejNames || 'No virtual/TUN adapters excluded';
}

async function refreshClientStatus() {
  const res = await fetch('/api/client-status');
  const status = await res.json();
  populateNics(status);
  updateTransportBadge(status.activeTransport, status.selectedLocalNic?.ifIndex);
  return status;
}

async function attachLocalWs() {
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws`;
  const opts = {
    wsUrl,
    pin: bridgeStatus?.bridgeToken || 'bridge-local',
    clientType: isDarwinPlatform() ? 'mac' : 'win',
    clientName: isDarwinPlatform() ? 'CampusStream-Mac-UI' : 'CampusStream-Win-UI',
    mediaTransport: bridgeStatus?.activeTransport || 'udp',
    fecPercent: Number(settings.fecPercent),
    transportLabel: formatTransportLabel(
      bridgeStatus?.activeTransport || 'wss',
      bridgeStatus?.selectedLocalNic?.ifIndex
    ),
  };
  lastConnectOptions = opts;
  manualDisconnect = false;
  await streamClient.connect(opts);
}

function buildPresetRpcPayload(s) {
  let targetPresetId = s.presetId;
  let explicitWidth;
  let explicitHeight;
  if (targetPresetId === 'native') {
    const hasNative = (streamClient.presets || []).some((p) => p.id === 'native');
    if (!hasNative) {
      targetPresetId = 'ultra';
      const activeDisp = (streamClient.displays || []).find((d) => d.id === streamClient.activeDisplay);
      if (activeDisp?.rect?.width && activeDisp?.rect?.height) {
        explicitWidth = activeDisp.rect.width;
        explicitHeight = activeDisp.rect.height;
      }
    }
  }
  const payload = {
    presetId: targetPresetId,
    fps: Number(s.fps),
    bitrateKbps: Number(s.bitrateMbps) * 1000,
    codec: s.codec,
    rc: s.rc,
    gopSeconds: Number(s.gopSeconds),
    fecPercent: Number(s.fecPercent),
  };
  if (explicitWidth && explicitHeight) {
    payload.width = explicitWidth;
    payload.height = explicitHeight;
  }
  return payload;
}

async function applyStreamSettingsLive({ quiet = false } = {}) {
  saveStoredSettings(settings);
  if (!streamClient.authenticated) {
    if (!quiet) showToast('已保存串流参数，将在下次连接时生效');
    return;
  }
  const rpcPayload = buildPresetRpcPayload(settings);
  try {
    await streamClient.setPreset(rpcPayload);
    if (!quiet) {
      showToast(`已应用 ${settings.presetId} · ${settings.fps}fps · ${settings.bitrateMbps}Mbps · ${settings.codec.toUpperCase()} (${settings.rc.toUpperCase()}, FEC ${settings.fecPercent}%)`);
    }
  } catch (err) {
    hud.showStatus(`Apply settings failed: ${err.message}`, 'err');
    if (!quiet) showToast(`参数应用失败: ${err.message}`);
  }
}

async function applyTransportSwitchLive(nextTransport) {
  settings.transport = nextTransport;
  settings.userCustomized = true;
  saveStoredSettings(settings);
  if (!streamClient.authenticated) {
    showToast(`传输偏好已保存: ${nextTransport.toUpperCase()}`);
    return;
  }
  try {
    if (isBridgeMode) {
      const recRes = await fetch('/api/reconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transport: nextTransport,
          fecPercent: Number(settings.fecPercent),
        }),
      });
      const recData = await recRes.json().catch(() => ({}));
      if (!recRes.ok) {
        throw new Error(recData.error || `Transport switch failed (HTTP ${recRes.status})`);
      }
      populateNics(recData);
      await attachLocalWs();
      showToast(`已切换传输通道: ${(recData.activeTransport || nextTransport).toUpperCase()}`);
    } else if (lastConnectOptions) {
      const nextOpts = {
        ...lastConnectOptions,
        mediaTransport: nextTransport === 'auto' ? 'udp' : nextTransport,
        fecPercent: Number(settings.fecPercent),
      };
      lastConnectOptions = nextOpts;
      await streamClient.connect(nextOpts);
      showToast(`已切换传输通道: ${nextTransport.toUpperCase()}`);
    }
  } catch (err) {
    showToast(`切换通道失败: ${err.message}`);
  }
}

async function sendHotkeyCombo(codes, label) {
  if (!streamClient.authenticated) {
    showToast('未连接主机，无法发送热键');
    return;
  }
  const mapped = codes.map((c) => mapCodeToWin32(c)).filter(Boolean);
  if (mapped.length === 0) return;
  try {
    for (const k of mapped) {
      streamClient.sendKey({ ...k, down: true });
    }
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    for (let i = mapped.length - 1; i >= 0; i -= 1) {
      streamClient.sendKey({ ...mapped[i], down: false });
    }
  }
  showToast(`已发送 ${label}`);
}

function releaseAllHeldKeys(reason = '') {
  if (pressedCodes.size > 0) {
    for (const code of Array.from(pressedCodes)) {
      const mapped = mapCodeToWin32(code);
      if (mapped && streamClient.authenticated) {
        streamClient.sendKey({ ...mapped, down: false });
      }
    }
    pressedCodes.clear();
  }
  if (currentButtonsMask !== 0 && streamClient.authenticated) {
    currentButtonsMask = 0;
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
  }
  if (reason) {
    showToast(reason);
  }
}

async function setHotkeyCapture(enabled) {
  hotkeyCaptureEnabled = Boolean(enabled);
  hud.setCaptureActive(hotkeyCaptureEnabled);
  updateDrawerAudioAndDisplayState();
  if (!hotkeyCaptureEnabled) {
    releaseAllHeldKeys('Input Released (Ctrl+Alt+Shift+Q) — Click Hotkey button to resume');
    if (document.pointerLockElement === canvas) {
      try {
        document.exitPointerLock();
      } catch {
        // ignore
      }
    }
    try {
      navigator.keyboard?.unlock?.();
    } catch {
      // ignore
    }
  } else {
    canvas.focus({ preventScroll: true });
    try {
      await navigator.keyboard?.lock?.([
        'AltLeft',
        'AltRight',
        'Tab',
        'Escape',
        'MetaLeft',
        'MetaRight',
        'ControlLeft',
        'ControlRight',
      ]);
    } catch {
      // Keyboard Lock may reject outside fullscreen; standard window key capture still works
    }
  }
}

async function togglePointerLock() {
  if (document.pointerLockElement === canvas) {
    document.exitPointerLock();
    return;
  }
  try {
    await canvas.requestPointerLock({ unadjustedMovement: true });
  } catch {
    try {
      await canvas.requestPointerLock();
    } catch {
      showToast('Pointer Lock unavailable in current context');
    }
  }
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    showToast('Fullscreen toggle unavailable (try F11)');
  }
}

function cycleHudMode() {
  const order = ['detailed', 'mini', 'hidden'];
  const idx = order.indexOf(hud.getMode());
  const next = order[(idx + 1) % order.length];
  hud.setMode(next);
  settings.hudMode = next;
  saveStoredSettings(settings);
  if (settingHudModeSel) settingHudModeSel.value = next;
  const labelMap = { detailed: '详细遥测', mini: '极简单行', hidden: '已隐藏' };
  showToast(`HUD 模式: ${labelMap[next] || next}`);
}

function computeNormCoords(ev) {
  const rect = canvas.getBoundingClientRect();
  const cw = Math.max(1, rect.width);
  const ch = Math.max(1, rect.height);
  const vw = streamClient.metrics.width || canvas.width || cw;
  const vh = streamClient.metrics.height || canvas.height || ch;

  const scale = Math.min(cw / vw, ch / vh);
  const drawW = vw * scale;
  const drawH = vh * scale;
  const offX = (cw - drawW) / 2;
  const offY = (ch - drawH) / 2;

  const xNorm = Math.min(1, Math.max(0, (ev.clientX - rect.left - offX) / Math.max(1, drawW)));
  const yNorm = Math.min(1, Math.max(0, (ev.clientY - rect.top - offY) / Math.max(1, drawH)));
  return { xNorm, yNorm };
}

function updateButtonsMaskFromEvent(ev) {
  if (typeof ev.buttons === 'number') {
    currentButtonsMask = ev.buttons & 0x1f;
  }
  return currentButtonsMask;
}

canvas.addEventListener('pointerdown', (ev) => {
  canvas.focus({ preventScroll: true });
  if (drawerOpen) setDrawerOpen(false);
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener('pointerup', (ev) => {
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: currentButtonsMask });
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener('pointermove', (ev) => {
  if (!streamClient.authenticated) return;
  updateButtonsMaskFromEvent(ev);
  if (pointerLocked) {
    const dx = Math.round(ev.movementX || 0);
    const dy = Math.round(ev.movementY || 0);
    if (dx !== 0 || dy !== 0) {
      streamClient.sendMouse({ mode: 'rel', dx, dy, buttons: currentButtonsMask });
    }
  } else {
    const { xNorm, yNorm } = computeNormCoords(ev);
    streamClient.sendMouse({ mode: 'abs', xNorm, yNorm, buttons: currentButtonsMask });
  }
});

canvas.addEventListener(
  'wheel',
  (ev) => {
    if (!streamClient.authenticated) return;
    ev.preventDefault();
    const { wheelY, wheelX } = computeWheelDeltas(ev);
    if (wheelY !== 0 || wheelX !== 0) {
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, wheelY, wheelX, buttons: currentButtonsMask });
    }
  },
  { passive: false }
);

canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === canvas;
  btnPointerLock.classList.toggle('cs-btn-active', pointerLocked);
  btnPointerLock.textContent = pointerLocked ? 'Pointer Locked' : 'Pointer Lock';
  updateDrawerAudioAndDisplayState();
});

document.addEventListener('fullscreenchange', () => {
  updateDrawerAudioAndDisplayState();
});

window.addEventListener('keydown', (ev) => {
  if (handleDarwinInputEditShortcut(ev)) return;
  if (connectDialog.open) return;

  if (drawerOpen && ev.code === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    setDrawerOpen(false);
    return;
  }

  // Escape hatch: Ctrl + Alt + Shift + Q releases capture, pointer lock, and all held keys
  if (ev.ctrlKey && ev.altKey && ev.shiftKey && ev.code === 'KeyQ') {
    ev.preventDefault();
    ev.stopPropagation();
    setHotkeyCapture(false);
    return;
  }

  if (ev.code === 'F9' && !ev.ctrlKey && !ev.altKey) {
    ev.preventDefault();
    togglePointerLock();
    return;
  }

  if (drawerOpen) return;
  if (!hotkeyCaptureEnabled || !streamClient.authenticated) return;
  if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
    return;
  }

  const mapped = mapCodeToWin32(ev.code);
  if (!mapped) return;
  ev.preventDefault();
  if (isDarwinPlatform() && ev.code === 'CapsLock') {
    streamClient.sendKey({ ...mapped, down: true });
    streamClient.sendKey({ ...mapped, down: false });
    return;
  }
  pressedCodes.add(ev.code);
  streamClient.sendKey({ ...mapped, down: true });
});

window.addEventListener('keyup', (ev) => {
  if (connectDialog.open) return;
  if (isDarwinPlatform() && ev.code === 'CapsLock') {
    const mappedCaps = mapCodeToWin32(ev.code);
    if (mappedCaps && hotkeyCaptureEnabled && streamClient.authenticated) {
      ev.preventDefault();
      streamClient.sendKey({ ...mappedCaps, down: true });
      streamClient.sendKey({ ...mappedCaps, down: false });
    }
    return;
  }
  const isMetaRelease = isDarwinPlatform() && (ev.code === 'MetaLeft' || ev.code === 'MetaRight');
  if (!pressedCodes.has(ev.code) && !hotkeyCaptureEnabled && !isMetaRelease) return;
  const mapped = mapCodeToWin32(ev.code);
  pressedCodes.delete(ev.code);
  if (mapped && streamClient.authenticated) {
    ev.preventDefault();
    streamClient.sendKey({ ...mapped, down: false });
  }
  if (isMetaRelease && streamClient.authenticated) {
    // macOS Cocoa suppresses keyup for non-modifier keys pressed while Command is held.
    for (const code of Array.from(pressedCodes)) {
      if (MODIFIER_CODES.has(code)) continue;
      pressedCodes.delete(code);
      const m = mapCodeToWin32(code);
      if (m) streamClient.sendKey({ ...m, down: false });
    }
  }
});

window.addEventListener('blur', () => releaseAllHeldKeys());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) releaseAllHeldKeys();
});

// Topbar auto-hide hover & click handlers
function handleTopbarHoverEnter(autoHideMs = 4000) {
  topbarHovered = true;
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  if (topbarCollapsed) {
    lastHoverExpandMs = Date.now();
    expandTopbar(autoHideMs);
  }
}

topbarHotzone?.addEventListener('mouseenter', () => {
  handleTopbarHoverEnter(4000);
});
topbarEl?.addEventListener('mouseenter', () => {
  handleTopbarHoverEnter(4000);
});
topbarEl?.addEventListener('mouseleave', () => {
  topbarHovered = false;
  scheduleTopbarAutoHide(1600);
});
topbarEl?.addEventListener('focusin', () => {
  if (topbarTimer) {
    clearTimeout(topbarTimer);
    topbarTimer = null;
  }
  setTopbarCollapsed(false);
});
pullTabBtn?.addEventListener('click', () => {
  if (topbarCollapsed) {
    expandTopbar(4000);
  } else if (Date.now() - lastHoverExpandMs < 400) {
    // Hover just expanded the pill during this click gesture; keep it open
    setTopbarCollapsed(false);
  } else if (!settings.topbarPinned && streamClient.authenticated) {
    setTopbarCollapsed(true);
  }
});
btnTopbarPin?.addEventListener('click', () => setTopbarPinned(!settings.topbarPinned));

btnPointerLock.addEventListener('click', () => togglePointerLock());
btnFullscreen?.addEventListener('click', () => toggleFullscreen());
btnHudToggle.addEventListener('click', () => cycleHudMode());
btnDrawerToggle?.addEventListener('click', () => setDrawerOpen(!drawerOpen));
btnDrawerClose?.addEventListener('click', () => setDrawerOpen(false));
drawerBackdrop?.addEventListener('click', () => setDrawerOpen(false));

btnConnectModal.addEventListener('click', () => {
  releaseAllHeldKeys();
  modalErrEl.hidden = true;
  connectDialog.showModal();
});

function cancelPendingDirectConnect() {
  if (!isBridgeMode && directConnectInFlight) {
    directConnectInFlight = false;
    directConnectCanceled = true;
    streamClient.disconnect();
    releaseAllHeldKeys();
    updateTransportBadge(null, null);
    if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
      hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
      btnReconnect.hidden = false;
    }
    modalErrEl.hidden = true;
  }
}

btnModalCancel.addEventListener('click', () => {
  cancelPendingDirectConnect();
  connectDialog.close();
});
connectDialog.addEventListener('cancel', () => {
  cancelPendingDirectConnect();
});

async function performDisconnect() {
  manualDisconnect = true;
  hasConnectedOnce = false;
  if (btnReconnect) btnReconnect.hidden = true;
  if (drawerOpen) setDrawerOpen(false);
  if (isBridgeMode) {
    await fetch('/api/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    streamClient.disconnect();
    await refreshClientStatus();
  } else {
    streamClient.disconnect();
    updateTransportBadge(null, null);
  }
}

btnDisconnect.addEventListener('click', () => {
  performDisconnect().catch(() => {});
});
drawerBtnDisconnect?.addEventListener('click', () => {
  performDisconnect().catch(() => {});
});

// Drawer Quick Actions & Hotkeys
drawerBtnPointerLock?.addEventListener('click', () => {
  setDrawerOpen(false);
  togglePointerLock();
});
drawerBtnFullscreen?.addEventListener('click', () => toggleFullscreen());
drawerBtnCapture?.addEventListener('click', () => setHotkeyCapture(!hotkeyCaptureEnabled));
drawerBtnIdr?.addEventListener('click', () => {
  streamClient.requestIdr(false);
  showToast('已请求强制关键帧 (IDR)');
});
drawerBtnAudio?.addEventListener('click', () => {
  toggleAudioPlayback().catch(() => {});
});
drawerDisplaySelect?.addEventListener('change', async () => {
  try {
    await streamClient.selectDisplay(drawerDisplaySelect.value);
    showToast('已切换被控显示器');
  } catch (err) {
    showToast(`切换显示器失败: ${err.message}`);
  }
});

document.querySelector('[data-testid="hotkey-esc"]')?.addEventListener('click', () => sendHotkeyCombo(['Escape'], 'Esc'));
document.querySelector('[data-testid="hotkey-win"]')?.addEventListener('click', () => sendHotkeyCombo(['MetaLeft'], 'Win'));
document.querySelector('[data-testid="hotkey-alt-tab"]')?.addEventListener('click', () => sendHotkeyCombo(['AltLeft', 'Tab'], 'Alt+Tab'));
document.querySelector('[data-testid="hotkey-win-d"]')?.addEventListener('click', () => sendHotkeyCombo(['MetaLeft', 'KeyD'], 'Win+D'));
document.querySelector('[data-testid="hotkey-taskmgr"]')?.addEventListener('click', () => sendHotkeyCombo(['ControlLeft', 'ShiftLeft', 'Escape'], 'Ctrl+Shift+Esc'));
document.querySelector('[data-testid="hotkey-cad"]')?.addEventListener('click', () => sendHotkeyCombo(['ControlLeft', 'AltLeft', 'Delete'], 'Ctrl+Alt+Del'));

drawerBtnClipPull?.addEventListener('click', async () => {
  try {
    const res = await streamClient.getClipboard();
    const text = res.text || '';
    if (drawerClipboardText) drawerClipboardText.value = text;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `已拉取 ${res.byteLength ?? 0} B`;
    hud.setClipboardText(text, `Pulled ${res.byteLength ?? 0} B`);
    syncTextToLocalClipboard(text);
  } catch (err) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `拉取失败: ${err.message}`;
  }
});

drawerBtnClipPush?.addEventListener('click', async () => {
  const text = drawerClipboardText?.value || '';
  if (!text.trim()) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = '请输入要发送的文本';
    return;
  }
  try {
    const res = await streamClient.setClipboard(text);
    const msg = `已发送 ${res.byteLength ?? 0} B`;
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = msg;
    hud.setClipboardText(text, `Pushed ${res.byteLength ?? 0} B`);
  } catch (err) {
    if (drawerClipboardMsg) drawerClipboardMsg.textContent = `发送失败: ${err.message}`;
  }
});

// Stream & Decoder Settings bindings (live-applied + persisted)
settingPresetSel?.addEventListener('change', () => {
  settings.presetId = settingPresetSel.value;
  const baseline = PRESET_BASELINE[settings.presetId];
  if (baseline) {
    settings.fps = baseline.fps;
    settings.bitrateMbps = baseline.bitrateMbps;
    settings.rc = baseline.rc;
  }
  settings.userCustomized = true;
  syncSettingsControlsFromModel();
  applyStreamSettingsLive();
});

settingFpsSel?.addEventListener('change', () => {
  settings.fps = Number(settingFpsSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingBitrateInput?.addEventListener('input', () => {
  const val = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 25)));
  settings.bitrateMbps = val;
  if (settingBitrateVal) settingBitrateVal.textContent = `${val} Mbps`;
  settings.userCustomized = true;
  if (bitrateApplyTimer) clearTimeout(bitrateApplyTimer);
  bitrateApplyTimer = setTimeout(() => {
    bitrateApplyTimer = null;
    applyStreamSettingsLive();
  }, 240);
});

settingBitrateInput?.addEventListener('change', () => {
  if (bitrateApplyTimer) {
    clearTimeout(bitrateApplyTimer);
    bitrateApplyTimer = null;
  }
  settings.bitrateMbps = Math.max(4, Math.min(150, Number(settingBitrateInput.value || 25)));
  if (settingBitrateVal) settingBitrateVal.textContent = `${settings.bitrateMbps} Mbps`;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingCodecSel?.addEventListener('change', () => {
  settings.codec = settingCodecSel.value;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingRcSel?.addEventListener('change', () => {
  settings.rc = settingRcSel.value;
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingGopSel?.addEventListener('change', () => {
  settings.gopSeconds = Number(settingGopSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingFecSel?.addEventListener('change', () => {
  settings.fecPercent = Number(settingFecSel.value);
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

settingTransportSel?.addEventListener('change', () => {
  applyTransportSwitchLive(settingTransportSel.value);
});

settingHudModeSel?.addEventListener('change', () => {
  const mode = settingHudModeSel.value;
  settings.hudMode = mode;
  saveStoredSettings(settings);
  hud.setMode(mode);
});

btnApplyStreamSettings?.addEventListener('click', () => {
  settings.userCustomized = true;
  applyStreamSettingsLive();
});

btnResetStreamSettings?.addEventListener('click', () => {
  const keepPinned = settings.topbarPinned;
  settings = { ...DEFAULT_SETTINGS, topbarPinned: keepPinned, userCustomized: true };
  syncSettingsControlsFromModel();
  hud.setMode(settings.hudMode);
  applyStreamSettingsLive();
});

btnReconnect?.addEventListener('click', async () => {
  btnReconnect.hidden = true;
  manualDisconnect = false;
  try {
    if (isBridgeMode) {
      const stRes = await fetch('/api/client-status', { cache: 'no-store' });
      const st = stRes.ok ? await stRes.json().catch(() => null) : null;
      if (!st?.connected) {
        const recRes = await fetch('/api/reconnect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const recData = await recRes.json().catch(() => ({}));
        if (!recRes.ok) {
          throw new Error(recData.error || `Reconnect failed (HTTP ${recRes.status})`);
        }
        populateNics(recData);
      } else {
        populateNics(st);
      }
      await attachLocalWs();
    } else if (lastConnectOptions) {
      await streamClient.connect(lastConnectOptions);
    } else {
      connectDialog.showModal();
      return;
    }
    hud.showStatus('');
  } catch (err) {
    hud.showStatus(`Reconnect failed: ${err.message}`, 'err');
    btnReconnect.hidden = false;
  }
});

nicSelect.addEventListener('change', async () => {
  if (!isBridgeMode) return;
  try {
    const res = await fetch('/api/select-nic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nic: nicSelect.value }),
    });
    const st = await res.json();
    if (!res.ok) {
      throw new Error(st.error || `NIC switch failed (HTTP ${res.status})`);
    }
    populateNics(st);
    if (st.connected) {
      await attachLocalWs();
    }
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) {
          handleBridgeHostDisconnected(`NIC switch failed: ${err.message}`);
        }
      } catch {
        // ignore
      }
    }
    hud.showStatus(`NIC switch failed: ${err.message}`, 'err');
  }
});

btnMdnsScan.addEventListener('click', async () => {
  if (!isBridgeMode) {
    modalErrEl.hidden = false;
    modalErrEl.textContent = 'mDNS scan requires the desktop local bridge; enter URI or host IP directly.';
    return;
  }
  modalErrEl.hidden = false;
  modalErrEl.textContent = 'Scanning LAN via mDNS...';
  try {
    const res = await fetch('/api/discover/mdns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json();
    if (data.hosts && data.hosts.length > 0) {
      const h = data.hosts[0];
      connectForm.elements.host.value = h.ip || '';
      connectForm.elements.port.value = String(h.httpsPort || 48443);
      modalErrEl.textContent = `Discovered ${h.hostName || h.ip} (${h.ip})`;
    } else {
      modalErrEl.textContent = 'No hosts found via mDNS; enter URI or IP directly.';
    }
  } catch (err) {
    modalErrEl.textContent = err.message;
  }
});

connectForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  modalErrEl.hidden = true;
  const fd = new FormData(connectForm);
  const rawPort = String(fd.get('port') ?? '').trim();
  const payload = {
    uri: String(fd.get('uri') || '').trim() || undefined,
    host: String(fd.get('host') || '').trim() || undefined,
    port: rawPort ? Number(rawPort) : 48443,
    pin: String(fd.get('pin') || '').trim() || undefined,
    transport: String(fd.get('transport') || settings.transport || 'auto'),
    nic: nicSelect.value,
    fecPercent: Number(settings.fecPercent),
  };
  try {
    if (isBridgeMode) {
      const res = await fetch('/api/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Connect failed');
      }
      populateNics(data);
      await attachLocalWs();
      connectDialog.close();
      return;
    }

    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let wsUrl = `${wsProto}//${window.location.host}/ws`;
    let pin = payload.pin || '';

    if (payload.uri) {
      const parsed = parsePairingInputBrowser(payload.uri);
      if (parsed.kind === 'bundle') {
        if (!pin) pin = parsed.bundle.pin || '';
        const sameHostEp = parsed.bundle.endpoints.find(
          (ep) => `${ep.ip}:${ep.httpsPort}` === window.location.host
        );
        const chosenEp = sameHostEp || parsed.bundle.endpoints[0];
        if (chosenEp) {
          const epPort = Number(chosenEp.httpsPort);
          if (!Number.isInteger(epPort) || epPort < 1 || epPort > 65535) {
            if (streamClient.authenticated) streamClient.disconnect();
            throw new Error(`Invalid port in pairing bundle: ${chosenEp.httpsPort}`);
          }
          wsUrl = `${wsProto}//${chosenEp.ip}:${epPort}/ws`;
        }
      } else if (parsed.kind === 'pin' && !pin) {
        pin = parsed.pin;
      }
    } else if (payload.host) {
      const port = rawPort ? payload.port : (Number(window.location.port) || 48443);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        if (streamClient.authenticated) streamClient.disconnect();
        throw new Error(`Invalid port: ${rawPort || port} (expected 1..65535)`);
      }
      wsUrl = `${wsProto}//${payload.host}:${port}/ws`;
    }

    try {
      const u = new URL(wsUrl);
      if (!['ws:', 'wss:'].includes(u.protocol)) {
        throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
      }
    } catch (urlErr) {
      if (streamClient.authenticated) streamClient.disconnect();
      throw new Error(`Invalid WebSocket URL (${wsUrl}): ${urlErr.message}`);
    }

    const connectOpts = {
      wsUrl,
      pin,
      clientType: isDarwinPlatform() ? 'mac' : 'win',
      clientName: isDarwinPlatform() ? 'CampusStream-Mac-UI' : 'CampusStream-Win-UI',
      mediaTransport: 'wss',
      transportLabel: 'WSS Pinned',
      fecPercent: Number(settings.fecPercent),
    };
    const prevManualDisconnect = manualDisconnect;
    manualDisconnect = false;
    directConnectInFlight = true;
    directConnectCanceled = false;
    try {
      const connectPromise = streamClient.connect(connectOpts);
      updateTransportBadge(null, null);
      await connectPromise;
      lastConnectOptions = connectOpts;
      directConnectInFlight = false;
      connectDialog.close();
    } catch (connectErr) {
      directConnectInFlight = false;
      manualDisconnect = prevManualDisconnect;
      throw connectErr;
    }
  } catch (err) {
    if (isBridgeMode) {
      try {
        const st = await refreshClientStatus();
        if (!st?.connected && streamClient.authenticated) {
          handleBridgeHostDisconnected(`Disconnected: ${err.message}`);
        }
      } catch {
        // ignore
      }
    } else if (!streamClient.authenticated) {
      releaseAllHeldKeys();
      updateTransportBadge(null, null);
      if (!manualDisconnect && hasConnectedOnce && lastConnectOptions && btnReconnect) {
        hud.showStatus('Disconnected — click Reconnect to resume', 'warn');
        btnReconnect.hidden = false;
      }
    }
    if (directConnectCanceled) {
      directConnectCanceled = false;
      modalErrEl.hidden = true;
    } else {
      modalErrEl.textContent = err.message;
      modalErrEl.hidden = false;
    }
  }
});

// Expose diagnostic handle for verification & testing
window.__campusWinApp = {
  streamClient,
  hud,
  getState: () => ({
    connected: streamClient.connected,
    authenticated: streamClient.authenticated,
    bridgeMode: isBridgeMode,
    hotkeyCaptureEnabled,
    pointerLocked,
    drawerOpen,
    topbarCollapsed,
    topbarPinned: settings.topbarPinned,
    settings: { ...settings },
    pressedCodes: Array.from(pressedCodes),
    metrics: streamClient.getHudSnapshot(),
    bridgeStatus,
  }),
};

// Initialize UI state from stored preferences before connecting
setTopbarPinned(settings.topbarPinned, false);
syncSettingsControlsFromModel();

(async () => {
  let statusPayload = null;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ct.includes('application/json')) {
      statusPayload = await res.json();
    }
  } catch {
    // Ignore transient / mock fetch failure; proceed in direct host mode.
  }

  if (
    statusPayload &&
    (statusPayload.bridgeMode === true || (typeof statusPayload.ok === 'boolean' && 'localPort' in statusPayload))
  ) {
    isBridgeMode = true;
    populateNics(statusPayload);
    updateTransportBadge(statusPayload.activeTransport, statusPayload.selectedLocalNic?.ifIndex);
    if (statusPayload.connected) {
      try {
        await attachLocalWs();
      } catch (err) {
        await refreshClientStatus().catch(() => {});
        hud.showStatus(`Bridge attach failed: ${err.message}`, 'warn');
        if (btnReconnect) btnReconnect.hidden = false;
      }
    } else {
      connectDialog.showModal();
    }
    return;
  }

  isBridgeMode = false;
  const nics = statusPayload?.network?.validNics || [];
  if (nics.length > 0) {
    populateNics({ localNics: nics, rejectedNics: [] });
  }
  updateTransportBadge(null, null);
  connectDialog.showModal();
})();
