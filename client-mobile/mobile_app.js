import { StatsHud } from '/shared/hud.js';
import { ImeBridge } from '/shared/ime_bridge.js';
import { StreamClient } from '/shared/stream_client.js';
import { PairingUI } from '/mobile/pairing_ui.js';
import { MobileToolbar } from '/mobile/toolbar.js';
import { TouchController } from '/mobile/touch_controller.js';

const stageEl = document.getElementById('viewport-stage');
const canvas = document.getElementById('remote-canvas');
const cursorEl = document.getElementById('virtual-cursor');
const rippleEl = document.getElementById('touch-ripple');
const hudRoot = document.getElementById('hud-root');
const toolbarRoot = document.getElementById('toolbar-root');
const pairingOverlay = document.getElementById('pairing-overlay');
const imeInput = document.getElementById('ime-input');

// Register PWA Service Worker scoped at '/' (skip under automated webdriver with untrusted test CA)
if ('serviceWorker' in navigator && !navigator.webdriver) {
  navigator.serviceWorker.register('/mobile/sw.js', { scope: '/' }).catch(() => {});
}

let hudVisible = false;
let keyboardOpen = false;
let rippleTimer = null;
let lastConnectOpts = null;
let pendingConnectOpts = null;
let connectInFlight = false;
let lastConnectAuthError = '';
let hasConnectedOnce = false;

const hud = new StatsHud(hudRoot, {
  onPresetChange: async (presetId) => {
    try {
      await streamClient.setPreset(presetId);
    } catch (err) {
      hud.showStatus(`Preset failed: ${err.message}`, 'err');
    }
  },
  onDisplayChange: async (displayId) => {
    try {
      await streamClient.selectDisplay(displayId);
    } catch (err) {
      hud.showStatus(`Display failed: ${err.message}`, 'err');
    }
  },
  onRequestIdr: () => streamClient.requestIdr(false),
  onClipboardGet: async () => {
    try {
      const res = await streamClient.getClipboard();
      hud.setClipboardText(res.text || '', `Pulled ${res.byteLength ?? 0} B`);
    } catch (err) {
      hud.setClipboardStatus(`Pull failed: ${err.message}`, true);
    }
  },
  onClipboardSet: async (text) => {
    try {
      const res = await streamClient.setClipboard(text);
      hud.setClipboardStatus(`Pushed ${res.byteLength ?? 0} B`);
    } catch (err) {
      hud.setClipboardStatus(`Push failed: ${err.message}`, true);
    }
  },
  onToggleCapture: () => {},
  onUnlockAudio: async () => {
    const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
    await streamClient.audioPlayer.unlock();
    if (!wasRunning) {
      streamClient.audioPlayer.setMuted(false);
    } else {
      streamClient.audioPlayer.setMuted(!streamClient.audioPlayer.muted);
    }
    hud.setAudioState(streamClient.audioPlayer.getStats());
  },
});
hud.setVisible(hudVisible);
hudRoot.hidden = !hudVisible;

const streamClient = new StreamClient({
  canvas,
  workerUrl: '/shared/video_worker.js',
  workletUrl: '/shared/pcm_worklet.js',
  telemetryUrl: '/api/telemetry',
  onAuthOk: (authOk) => {
    if (pendingConnectOpts) {
      lastConnectOpts = pendingConnectOpts;
      pendingConnectOpts = null;
    }
    connectInFlight = false;
    lastConnectAuthError = '';
    hasConnectedOnce = true;
    pairingUi.setError('');
    pairingUi.setReconnectVisible(false);
    pairingUi.setVisible(false);
    hud.setPresets(authOk.presets || [], authOk.activePreset?.id || 'balanced');
    hud.setDisplays(authOk.displays || [], authOk.activeDisplay || null);
    hud.setAudioState(streamClient.audioPlayer.getStats());
  },
  onPresetChanged: (msg) => {
    if (msg.preset) hud.setPresets(streamClient.presets, msg.preset.id);
  },
  onDisplayChanged: (msg) => {
    if (msg.displayId) hud.setDisplays(streamClient.displays, msg.displayId);
  },
  onClipboardData: (msg) => {
    hud.setClipboardText(msg.text || '', `Clipboard (${msg.byteLength ?? 0} B)`);
  },
  onStatus: (msg) => {
    hud.showStatus(`${msg.statusType}: ${JSON.stringify(msg.detail || {})}`);
  },
  onHudUpdate: (snap) => {
    hud.updateStats({ ...snap, transportLabel: 'WSS TLS' });
    hud.setAudioState(snap.audio);
  },
  onError: (err) => {
    if (connectInFlight && err?.code) {
      lastConnectAuthError = err.message || String(err);
    }
    hud.showStatus(err.message || String(err), 'err');
  },
  onClose: (ev) => {
    toolbar.releaseAllModifiers();
    if (hasConnectedOnce) {
      pairingUi.setReconnectVisible(Boolean(lastConnectOpts));
      if (lastConnectAuthError) {
        pairingUi.setError(lastConnectAuthError);
      } else if (!connectInFlight) {
        pairingUi.setError(`Disconnected (code=${ev?.code ?? 1006}) — tap Reconnect or Connect to resume`);
      }
      pairingUi.setVisible(true);
    }
  },
});

const toolbar = new MobileToolbar(toolbarRoot, {
  onToggleTouchMode: () => {
    const next = touchController.mode === 'direct' ? 'trackpad' : 'direct';
    touchController.setMode(next);
    toolbar.setTouchModeLabel(next);
  },
  onSetTouchMode: (mode) => {
    const next = mode === 'trackpad' ? 'trackpad' : 'direct';
    touchController.setMode(next);
    toolbar.setTouchModeLabel(next);
  },
  onResetZoom: () => {
    touchController.resetZoom();
  },
  onToggleKeyboard: () => {
    keyboardOpen = !keyboardOpen;
    if (keyboardOpen) {
      imeBridge.focus();
    } else {
      imeBridge.blur();
    }
  },
  onToggleHud: () => {
    hudVisible = !hudVisible;
    hud.setVisible(hudVisible);
    hudRoot.hidden = !hudVisible;
  },
  onToggleClipboard: () => {
    if (!hudVisible) {
      hudVisible = true;
      hud.setVisible(true);
      hudRoot.hidden = false;
    }
    hud.toggleClipboardDrawer();
  },
  onToggleAudio: async () => {
    const wasRunning = streamClient.audioPlayer.ctx?.state === 'running';
    await streamClient.audioPlayer.unlock();
    if (!wasRunning) {
      streamClient.audioPlayer.setMuted(false);
    } else {
      streamClient.audioPlayer.setMuted(!streamClient.audioPlayer.muted);
    }
    hud.setAudioState(streamClient.audioPlayer.getStats());
  },
  onSendKey: (cmd) => {
    if (streamClient.authenticated) {
      streamClient.sendKey(cmd);
    }
  },
  onAllUp: () => {
    if (streamClient.authenticated) {
      streamClient.sendMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
    }
  },
});

const imeBridge = new ImeBridge({
  textarea: imeInput,
  getModifiers: () => toolbar.getStickyModifiers(),
  onSendKey: (cmd) => {
    if (streamClient.authenticated) {
      streamClient.sendKey(cmd);
    }
  },
});

const touchController = new TouchController({
  stageEl,
  getVideoDims: () => ({
    width: streamClient.metrics.width || canvas.width || 1920,
    height: streamClient.metrics.height || canvas.height || 1080,
  }),
  onMouse: (cmd) => {
    if (streamClient.authenticated) {
      streamClient.sendMouse(cmd);
    }
  },
  onZoomChange: ({ scale, panX, panY }) => {
    canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
    canvas.dataset.zoom = String(scale);
    toolbar.setZoomLabel(scale);
  },
  onCursorChange: ({ visible, xNorm, yNorm }) => {
    cursorEl.hidden = !visible;
    if (visible) {
      const rect = stageEl.getBoundingClientRect();
      cursorEl.style.left = `${xNorm * rect.width}px`;
      cursorEl.style.top = `${yNorm * rect.height}px`;
    }
  },
  onRipple: ({ clientX, clientY }) => {
    const rect = stageEl.getBoundingClientRect();
    rippleEl.style.left = `${clientX - rect.left}px`;
    rippleEl.style.top = `${clientY - rect.top}px`;
    rippleEl.hidden = false;
    if (rippleTimer) clearTimeout(rippleTimer);
    rippleTimer = setTimeout(() => {
      rippleEl.hidden = true;
    }, 350);
  },
});

const pairingUi = new PairingUI(pairingOverlay, {
  onConnect: async (parsed) => {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let wsUrl = `${wsProto}//${window.location.host}/ws`;
    let pin = '';

    if (parsed.kind === 'pin') {
      pin = parsed.pin;
    } else if (parsed.kind === 'bundle') {
      pin = parsed.bundle.pin;
      const sameHostEp = parsed.bundle.endpoints.find(
        (ep) => `${ep.ip}:${ep.httpsPort}` === window.location.host
      );
      const chosenEp = sameHostEp || parsed.bundle.endpoints[0];
      if (chosenEp && `${chosenEp.ip}:${chosenEp.httpsPort}` !== window.location.host) {
        wsUrl = `wss://${chosenEp.ip}:${chosenEp.httpsPort}/ws`;
      }
    }

    const nextOpts = {
      wsUrl,
      pin,
      clientType: 'mobile',
      clientName: navigator.userAgent.includes('Android') ? 'Android-PWA' : 'Mobile-PWA',
      mediaTransport: 'wss',
      transportLabel: 'WSS TLS',
    };
    pendingConnectOpts = nextOpts;
    connectInFlight = true;
    lastConnectAuthError = '';
    try {
      await streamClient.connect(nextOpts);
      lastConnectOpts = nextOpts;
    } finally {
      connectInFlight = false;
      pendingConnectOpts = null;
    }
  },
  onReconnect: async () => {
    if (!lastConnectOpts) {
      throw new Error('No previous session to reconnect');
    }
    pendingConnectOpts = lastConnectOpts;
    connectInFlight = true;
    lastConnectAuthError = '';
    try {
      await streamClient.connect(lastConnectOpts);
    } finally {
      connectInFlight = false;
      pendingConnectOpts = null;
    }
  },
});

window.__campusMobileApp = {
  streamClient,
  touchController,
  toolbar,
  imeBridge,
  pairingUi,
  hud,
  getState: () => ({
    connected: streamClient.connected,
    authenticated: streamClient.authenticated,
    touchMode: touchController.mode,
    zoomScale: touchController.zoomScale,
    metrics: streamClient.getHudSnapshot(),
  }),
};

pairingUi.loadHostMetadata();
