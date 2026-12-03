import { utf8ByteLength } from './protocol_browser.js';

const MAX_CLIPBOARD_BYTES = 1024 * 1024; // 1 MiB UTF-8 limit

export class StatsHud {
  constructor(container, {
    mode = 'detailed',
    onPresetChange = null,
    onDisplayChange = null,
    onRequestIdr = null,
    onClipboardGet = null,
    onClipboardSet = null,
    onToggleCapture = null,
    onUnlockAudio = null,
    onModeChange = null,
  } = {}) {
    this.container = container;
    this.callbacks = {
      onPresetChange,
      onDisplayChange,
      onRequestIdr,
      onClipboardGet,
      onClipboardSet,
      onToggleCapture,
      onUnlockAudio,
      onModeChange,
    };
    this.mode = ['mini', 'detailed', 'hidden'].includes(mode) ? mode : 'detailed';
    this._lastVisibleMode = this.mode === 'hidden' ? 'detailed' : this.mode;
    this.visible = this.mode !== 'hidden';
    this.clipboardOpen = false;
    this._buildDom();
    this.setMode(this.mode, { silent: true });
  }

  _buildDom() {
    this.container.innerHTML = `
      <div class="cs-hud-card hud" data-testid="stats-hud" data-hud-mode="detailed">
        <div class="cs-hud-row cs-hud-top">
          <span class="cs-badge" data-testid="hud-transport">--</span>
          <span class="cs-hud-metric" data-testid="hud-res">--x--</span>
          <span class="cs-hud-metric" data-testid="hud-fps">0.0 fps</span>
          <span class="cs-hud-metric" data-testid="hud-mbps">0.00 Mbps</span>
          <span class="cs-hud-metric" data-testid="hud-e2e">E2E -- ms</span>
          <span class="cs-hud-metric cs-hud-fec" data-testid="hud-fec">FEC +0</span>
          <button type="button" class="cs-btn cs-hud-mode-btn" data-testid="btn-hud-mode" title="Toggle Mini / Detailed HUD">Mini</button>
        </div>
        <div class="cs-hud-row cs-hud-stages" data-testid="hud-stages">
          <span>S1 <b data-field="s1">--</b></span>
          <span>S2 <b data-field="s2">--</b></span>
          <span>S3 <b data-field="s3">--</b></span>
          <span>S4 <b data-field="s4">--</b></span>
          <span>RTT <b data-field="rtt">--</b></span>
          <span>Clk <b data-field="clk">--</b></span>
          <span>FEC <b data-field="fec">0</b></span>
          <span>Dec <b data-field="codec" data-testid="decoder-mode">--</b></span>
        </div>
        <div class="cs-hud-row cs-hud-controls" data-testid="hud-controls">
          <label class="cs-ctl">Preset
            <select data-testid="preset-select"></select>
          </label>
          <label class="cs-ctl">Display
            <select data-testid="display-select"></select>
          </label>
          <button type="button" class="cs-btn" data-testid="btn-idr">IDR</button>
          <button type="button" class="cs-btn" data-testid="btn-capture" aria-label="Remote Hotkey Capture" aria-pressed="false" data-active="false">Hotkey: OFF</button>
          <button type="button" class="cs-btn" data-testid="btn-audio">Audio</button>
          <button type="button" class="cs-btn" data-testid="btn-clipboard-toggle">Clipboard</button>
        </div>
        <div class="cs-hud-status" data-testid="hud-status-banner" role="status" hidden></div>
        <div class="cs-clipboard-drawer" data-testid="clipboard-drawer" hidden>
          <textarea name="clipboard" data-testid="clipboard-text" rows="3" placeholder="Remote clipboard text (max 1 MiB UTF-8)"></textarea>
          <div class="cs-hud-row">
            <button type="button" class="cs-btn" data-testid="btn-clip-pull">Pull Host</button>
            <button type="button" class="cs-btn cs-btn-primary" data-testid="btn-clip-push">Send Clipboard</button>
            <span class="cs-clip-msg" data-testid="clipboard-msg"></span>
          </div>
        </div>
      </div>
    `;

    this.el = {
      card: this.container.querySelector('[data-testid="stats-hud"]'),
      transport: this.container.querySelector('[data-testid="hud-transport"]'),
      res: this.container.querySelector('[data-testid="hud-res"]'),
      fps: this.container.querySelector('[data-testid="hud-fps"]'),
      mbps: this.container.querySelector('[data-testid="hud-mbps"]'),
      e2e: this.container.querySelector('[data-testid="hud-e2e"]'),
      fecTop: this.container.querySelector('[data-testid="hud-fec"]'),
      btnHudMode: this.container.querySelector('[data-testid="btn-hud-mode"]'),
      stagesRow: this.container.querySelector('[data-testid="hud-stages"]'),
      controlsRow: this.container.querySelector('[data-testid="hud-controls"]'),
      s1: this.container.querySelector('[data-field="s1"]'),
      s2: this.container.querySelector('[data-field="s2"]'),
      s3: this.container.querySelector('[data-field="s3"]'),
      s4: this.container.querySelector('[data-field="s4"]'),
      rtt: this.container.querySelector('[data-field="rtt"]'),
      clk: this.container.querySelector('[data-field="clk"]'),
      fecStage: this.container.querySelector('[data-field="fec"]'),
      codec: this.container.querySelector('[data-field="codec"]'),
      presetSelect: this.container.querySelector('[data-testid="preset-select"]'),
      displaySelect: this.container.querySelector('[data-testid="display-select"]'),
      btnIdr: this.container.querySelector('[data-testid="btn-idr"]'),
      btnCapture: this.container.querySelector('[data-testid="btn-capture"]'),
      btnAudio: this.container.querySelector('[data-testid="btn-audio"]'),
      btnClipToggle: this.container.querySelector('[data-testid="btn-clipboard-toggle"]'),
      statusBanner: this.container.querySelector('[data-testid="hud-status-banner"]'),
      clipDrawer: this.container.querySelector('[data-testid="clipboard-drawer"]'),
      clipText: this.container.querySelector('[data-testid="clipboard-text"]'),
      btnClipPull: this.container.querySelector('[data-testid="btn-clip-pull"]'),
      btnClipPush: this.container.querySelector('[data-testid="btn-clip-push"]'),
      clipMsg: this.container.querySelector('[data-testid="clipboard-msg"]'),
    };

    this.el.btnHudMode.addEventListener('click', () => {
      this.setMode(this.mode === 'mini' ? 'detailed' : 'mini');
    });
    this.el.presetSelect.addEventListener('change', () => {
      this.callbacks.onPresetChange?.(this.el.presetSelect.value);
    });
    this.el.displaySelect.addEventListener('change', () => {
      this.callbacks.onDisplayChange?.(this.el.displaySelect.value);
    });
    this.el.btnIdr.addEventListener('click', () => this.callbacks.onRequestIdr?.());
    this.el.btnCapture.addEventListener('click', () => this.callbacks.onToggleCapture?.());
    this.el.btnAudio.addEventListener('click', () => this.callbacks.onUnlockAudio?.());
    this.el.btnClipToggle.addEventListener('click', () => this.toggleClipboardDrawer());
    this.el.btnClipPull.addEventListener('click', () => this.callbacks.onClipboardGet?.());
    this.el.btnClipPush.addEventListener('click', () => {
      const text = this.el.clipText.value;
      if (!text || text.trim().length === 0) {
        this.setClipboardStatus('Clipboard text cannot be empty', true);
        return;
      }
      const bytes = utf8ByteLength(text);
      if (bytes > MAX_CLIPBOARD_BYTES) {
        this.setClipboardStatus(`Too large: ${bytes} > 1048576 bytes`, true);
        return;
      }
      this.callbacks.onClipboardSet?.(text);
    });
  }

  setPresets(presets = [], activePresetId = 'balanced') {
    this.el.presetSelect.innerHTML = '';
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.id} (${p.width}x${p.height}@${p.fps})`;
      if (p.id === activePresetId) opt.selected = true;
      this.el.presetSelect.appendChild(opt);
    }
  }

  setDisplays(displays = [], activeDisplayId = null) {
    this.el.displaySelect.innerHTML = '';
    for (const d of displays) {
      const opt = document.createElement('option');
      opt.value = d.id;
      const w = d.rect?.width || 0;
      const h = d.rect?.height || 0;
      opt.textContent = `${d.name || d.id} (${w}x${h}@${d.hz || 60}Hz)`;
      if (d.id === activeDisplayId) opt.selected = true;
      this.el.displaySelect.appendChild(opt);
    }
  }

  setCaptureActive(active) {
    const on = Boolean(active);
    this.el.btnCapture.textContent = on ? 'Hotkey: ON' : 'Hotkey: OFF';
    this.el.btnCapture.setAttribute('aria-pressed', String(on));
    this.el.btnCapture.setAttribute('data-active', String(on));
    this.el.btnCapture.classList.toggle('cs-btn-active', on);
  }

  setAudioState(audioStats) {
    if (!audioStats) return;
    const label = audioStats.muted
      ? 'Audio: Muted'
      : audioStats.state === 'running'
        ? 'Audio: ON'
        : 'Enable Audio';
    this.el.btnAudio.textContent = label;
    this.el.btnAudio.classList.toggle('cs-btn-active', !audioStats.muted && audioStats.state === 'running');
  }

  toggleClipboardDrawer(force) {
    this.clipboardOpen = typeof force === 'boolean' ? force : !this.clipboardOpen;
    this.el.clipDrawer.hidden = !this.clipboardOpen;
  }

  setClipboardText(text, msg = '') {
    this.el.clipText.value = String(text ?? '');
    if (msg) this.setClipboardStatus(msg, false);
  }

  setClipboardStatus(msg, isError = false) {
    this.el.clipMsg.textContent = msg;
    this.el.clipMsg.classList.toggle('cs-text-err', Boolean(isError));
  }

  showStatus(text, level = 'warn') {
    if (!text) {
      this.el.statusBanner.hidden = true;
      this.el.statusBanner.textContent = '';
      return;
    }
    this.el.statusBanner.hidden = false;
    this.el.statusBanner.textContent = text;
    this.el.statusBanner.dataset.level = level;
  }

  getMode() {
    return this.mode;
  }

  setMode(mode, { silent = false } = {}) {
    const normalized = ['mini', 'detailed', 'hidden'].includes(mode) ? mode : 'detailed';
    this.mode = normalized;
    if (normalized !== 'hidden') {
      this._lastVisibleMode = normalized;
    }
    this.visible = normalized !== 'hidden';
    this.el.card.hidden = !this.visible;
    this.el.card.dataset.hudMode = normalized;
    this.el.card.classList.toggle('cs-hud-mini', normalized === 'mini');
    if (this.el.stagesRow) this.el.stagesRow.hidden = normalized !== 'detailed';
    if (this.el.controlsRow) this.el.controlsRow.hidden = normalized !== 'detailed';
    if (normalized !== 'detailed' && this.el.clipDrawer) {
      this.clipboardOpen = false;
      this.el.clipDrawer.hidden = true;
    }
    if (this.el.btnHudMode) {
      this.el.btnHudMode.textContent = normalized === 'mini' ? 'Full' : 'Mini';
    }
    if (!silent) {
      this.callbacks.onModeChange?.(normalized);
    }
  }

  setVisible(vis) {
    const v = Boolean(vis);
    if (!v) {
      this.setMode('hidden');
    } else {
      this.setMode(this._lastVisibleMode || 'detailed');
    }
  }

  updateStats(data) {
    if (!data) return;
    const fmt = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : '--');
    const fecFrames = Number.isFinite(Number(data.fecRecoveredFrames)) ? Math.max(0, Math.trunc(Number(data.fecRecoveredFrames))) : 0;
    this.el.transport.textContent = data.transportLabel || (data.transport || '--').toUpperCase();
    this.el.transport.dataset.mode = String(data.transport || 'wss').toLowerCase();
    this.el.res.textContent = data.width && data.height ? `${data.width}x${data.height}` : '--x--';
    this.el.fps.textContent = `${fmt(data.fps, 1)} fps`;
    this.el.mbps.textContent = `${fmt(data.mbps, 2)} Mbps`;
    this.el.e2e.textContent = `E2E ${fmt(data.e2eMs, 1)} ms`;
    if (this.el.fecTop) {
      this.el.fecTop.textContent = `FEC +${fecFrames}`;
      this.el.fecTop.dataset.active = String(fecFrames > 0);
    }

    this.el.s1.textContent = fmt(data.s1Ms, 1);
    this.el.s2.textContent = fmt(data.s2Ms, 1);
    this.el.s3.textContent = fmt(data.s3Ms, 1);
    this.el.s4.textContent = fmt(data.s4Ms, 1);
    this.el.rtt.textContent = fmt(data.rttMs, 1);
    this.el.clk.textContent = `${fmt(data.clockOffsetMs, 2)}ms`;
    if (this.el.fecStage) {
      this.el.fecStage.textContent = String(fecFrames);
    }
    this.el.codec.textContent =
      data.decoderMode === 'fallback'
        ? 'Fallback (WebCodecs unavailable)'
        : (data.codecString || data.codec || '--');
  }
}
