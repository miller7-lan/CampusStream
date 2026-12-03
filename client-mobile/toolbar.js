import { mapCodeToWin32 } from '/shared/ime_bridge.js';

const MODIFIERS = [
  { id: 'ControlLeft', label: 'Ctrl' },
  { id: 'AltLeft', label: 'Alt' },
  { id: 'ShiftLeft', label: 'Shift' },
  { id: 'MetaLeft', label: 'Win' },
];

const QUICK_KEYS = [
  { code: 'Escape', label: 'Esc' },
  { code: 'Tab', label: 'Tab' },
  { code: 'Enter', label: 'Enter' },
  { code: 'Backspace', label: 'Bksp' },
  { code: 'Delete', label: 'Del' },
  { code: 'ArrowUp', label: '↑' },
  { code: 'ArrowDown', label: '↓' },
  { code: 'ArrowLeft', label: '←' },
  { code: 'ArrowRight', label: '→' },
  { code: 'F1', label: 'F1' },
  { code: 'F2', label: 'F2' },
  { code: 'F3', label: 'F3' },
  { code: 'F4', label: 'F4' },
  { code: 'F5', label: 'F5' },
  { code: 'F6', label: 'F6' },
  { code: 'F7', label: 'F7' },
  { code: 'F8', label: 'F8' },
  { code: 'F9', label: 'F9' },
  { code: 'F10', label: 'F10' },
  { code: 'F11', label: 'F11' },
  { code: 'F12', label: 'F12' },
];

export class MobileToolbar {
  constructor(container, {
    onToggleTouchMode = () => {},
    onSetTouchMode = null,
    onResetZoom = () => {},
    onToggleKeyboard = () => {},
    onToggleHud = () => {},
    onToggleClipboard = () => {},
    onToggleAudio = () => {},
    onSendKey = () => {},
    onAllUp = () => {},
  } = {}) {
    this.container = container;
    this.callbacks = {
      onToggleTouchMode,
      onSetTouchMode,
      onResetZoom,
      onToggleKeyboard,
      onToggleHud,
      onToggleClipboard,
      onToggleAudio,
      onSendKey,
      onAllUp,
    };
    this.collapsed = false;
    this.stickyMods = new Set();
    this._render();
  }

  _render() {
    this.container.innerHTML = `
      <div class="mob-toolbar" data-testid="mobile-toolbar">
        <div class="mob-tb-row">
          <button type="button" class="mob-btn" data-testid="tb-collapse">▾</button>
          <button type="button" class="mob-btn mob-btn-active" data-testid="mode-direct">Direct</button>
          <button type="button" class="mob-btn" data-testid="mode-trackpad">Trackpad</button>
          <button type="button" class="mob-btn" data-testid="tb-touch-mode" title="Toggle Direct/Trackpad">Mode</button>
          <button type="button" class="mob-btn" data-testid="tb-zoom-reset">1.0x</button>
          <button type="button" class="mob-btn" data-testid="tb-keyboard">Keyboard</button>
          <button type="button" class="mob-btn" data-testid="tb-hud">HUD</button>
          <button type="button" class="mob-btn" data-testid="tb-clipboard">Clipboard</button>
          <button type="button" class="mob-btn" data-testid="tb-audio">Audio</button>
          <button type="button" class="mob-btn mob-btn-warn" data-testid="tb-all-up">All Up</button>
        </div>
        <div class="mob-tb-extra" data-testid="tb-extra">
          <div class="mob-tb-scroll" data-testid="tb-keys-row"></div>
        </div>
      </div>
    `;

    this.el = {
      collapse: this.container.querySelector('[data-testid="tb-collapse"]'),
      modeDirect: this.container.querySelector('[data-testid="mode-direct"]'),
      modeTrackpad: this.container.querySelector('[data-testid="mode-trackpad"]'),
      touchMode: this.container.querySelector('[data-testid="tb-touch-mode"]'),
      zoomReset: this.container.querySelector('[data-testid="tb-zoom-reset"]'),
      keyboard: this.container.querySelector('[data-testid="tb-keyboard"]'),
      hud: this.container.querySelector('[data-testid="tb-hud"]'),
      clipboard: this.container.querySelector('[data-testid="tb-clipboard"]'),
      audio: this.container.querySelector('[data-testid="tb-audio"]'),
      allUp: this.container.querySelector('[data-testid="tb-all-up"]'),
      extra: this.container.querySelector('[data-testid="tb-extra"]'),
      keysRow: this.container.querySelector('[data-testid="tb-keys-row"]'),
    };

    for (const m of MODIFIERS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mob-btn mob-key-btn';
      btn.dataset.mod = m.id;
      btn.dataset.testid = `tb-mod-${m.label.toLowerCase()}`;
      btn.textContent = m.label;
      btn.addEventListener('click', () => this._toggleStickyModifier(m.id, btn));
      this.el.keysRow.appendChild(btn);
    }

    for (const k of QUICK_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mob-btn mob-key-btn';
      btn.dataset.testid = `tb-key-${k.code.toLowerCase()}`;
      btn.textContent = k.label;
      btn.addEventListener('click', () => this._tapKey(k.code));
      this.el.keysRow.appendChild(btn);
    }

    this.el.collapse.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      this.el.extra.hidden = this.collapsed;
      this.el.collapse.textContent = this.collapsed ? '▸' : '▾';
    });
    this.el.modeDirect.addEventListener('click', () => {
      if (this.callbacks.onSetTouchMode) this.callbacks.onSetTouchMode('direct');
      else this.callbacks.onToggleTouchMode('direct');
    });
    this.el.modeTrackpad.addEventListener('click', () => {
      if (this.callbacks.onSetTouchMode) this.callbacks.onSetTouchMode('trackpad');
      else this.callbacks.onToggleTouchMode('trackpad');
    });
    this.el.touchMode.addEventListener('click', () => this.callbacks.onToggleTouchMode());
    this.el.zoomReset.addEventListener('click', () => this.callbacks.onResetZoom());
    this.el.keyboard.addEventListener('click', () => this.callbacks.onToggleKeyboard());
    this.el.hud.addEventListener('click', () => this.callbacks.onToggleHud());
    this.el.clipboard.addEventListener('click', () => this.callbacks.onToggleClipboard());
    this.el.audio.addEventListener('click', () => this.callbacks.onToggleAudio());
    this.el.allUp.addEventListener('click', () => this.releaseAllModifiers());
  }

  _toggleStickyModifier(code, btn) {
    const mapped = mapCodeToWin32(code);
    if (!mapped) return;
    if (this.stickyMods.has(code)) {
      this.stickyMods.delete(code);
      btn.classList.remove('mob-btn-active');
      this.callbacks.onSendKey({ ...mapped, down: false });
    } else {
      this.stickyMods.add(code);
      btn.classList.add('mob-btn-active');
      this.callbacks.onSendKey({ ...mapped, down: true });
    }
  }

  _tapKey(code) {
    const mapped = mapCodeToWin32(code);
    if (!mapped) return;
    this.callbacks.onSendKey({ ...mapped, down: true });
    this.callbacks.onSendKey({ ...mapped, down: false });
  }

  releaseAllModifiers() {
    for (const code of Array.from(this.stickyMods)) {
      const mapped = mapCodeToWin32(code);
      if (mapped) {
        this.callbacks.onSendKey({ ...mapped, down: false });
      }
    }
    this.stickyMods.clear();
    for (const btn of this.el.keysRow.querySelectorAll('[data-mod]')) {
      btn.classList.remove('mob-btn-active');
    }
    this.callbacks.onAllUp();
  }

  getStickyModifiers() {
    return Array.from(this.stickyMods);
  }

  setTouchModeLabel(mode) {
    const isTrackpad = mode === 'trackpad';
    this.el.modeDirect.classList.toggle('mob-btn-active', !isTrackpad);
    this.el.modeTrackpad.classList.toggle('mob-btn-active', isTrackpad);
    this.el.touchMode.textContent = isTrackpad ? 'Trackpad' : 'Direct';
  }

  setZoomLabel(scale) {
    this.el.zoomReset.textContent = `${Number(scale || 1).toFixed(1)}x`;
  }
}
