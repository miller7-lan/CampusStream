// KeyboardEvent.code -> Win32 PS/2 Set 1 scancode + extended + VK mapper
// and hidden 16px <textarea> IME bridge for CJK / mobile soft keyboards.

export const CODE_TO_WIN32 = Object.freeze({
  Escape: { scancode: 0x01, extended: false, vk: 0x1b },
  Digit1: { scancode: 0x02, extended: false, vk: 0x31 },
  Digit2: { scancode: 0x03, extended: false, vk: 0x32 },
  Digit3: { scancode: 0x04, extended: false, vk: 0x33 },
  Digit4: { scancode: 0x05, extended: false, vk: 0x34 },
  Digit5: { scancode: 0x06, extended: false, vk: 0x35 },
  Digit6: { scancode: 0x07, extended: false, vk: 0x36 },
  Digit7: { scancode: 0x08, extended: false, vk: 0x37 },
  Digit8: { scancode: 0x09, extended: false, vk: 0x38 },
  Digit9: { scancode: 0x0a, extended: false, vk: 0x39 },
  Digit0: { scancode: 0x0b, extended: false, vk: 0x30 },
  Minus: { scancode: 0x0c, extended: false, vk: 0xbd },
  Equal: { scancode: 0x0d, extended: false, vk: 0xbb },
  Backspace: { scancode: 0x0e, extended: false, vk: 0x08 },
  Tab: { scancode: 0x0f, extended: false, vk: 0x09 },

  KeyQ: { scancode: 0x10, extended: false, vk: 0x51 },
  KeyW: { scancode: 0x11, extended: false, vk: 0x57 },
  KeyE: { scancode: 0x12, extended: false, vk: 0x45 },
  KeyR: { scancode: 0x13, extended: false, vk: 0x52 },
  KeyT: { scancode: 0x14, extended: false, vk: 0x54 },
  KeyY: { scancode: 0x15, extended: false, vk: 0x59 },
  KeyU: { scancode: 0x16, extended: false, vk: 0x55 },
  KeyI: { scancode: 0x17, extended: false, vk: 0x49 },
  KeyO: { scancode: 0x18, extended: false, vk: 0x4f },
  KeyP: { scancode: 0x19, extended: false, vk: 0x50 },
  BracketLeft: { scancode: 0x1a, extended: false, vk: 0xdb },
  BracketRight: { scancode: 0x1b, extended: false, vk: 0xdd },
  Enter: { scancode: 0x1c, extended: false, vk: 0x0d },
  ControlLeft: { scancode: 0x1d, extended: false, vk: 0xa2 },

  KeyA: { scancode: 0x1e, extended: false, vk: 0x41 },
  KeyS: { scancode: 0x1f, extended: false, vk: 0x53 },
  KeyD: { scancode: 0x20, extended: false, vk: 0x44 },
  KeyF: { scancode: 0x21, extended: false, vk: 0x46 },
  KeyG: { scancode: 0x22, extended: false, vk: 0x47 },
  KeyH: { scancode: 0x23, extended: false, vk: 0x48 },
  KeyJ: { scancode: 0x24, extended: false, vk: 0x4a },
  KeyK: { scancode: 0x25, extended: false, vk: 0x4b },
  KeyL: { scancode: 0x26, extended: false, vk: 0x4c },
  Semicolon: { scancode: 0x27, extended: false, vk: 0xba },
  Quote: { scancode: 0x28, extended: false, vk: 0xde },
  Backquote: { scancode: 0x29, extended: false, vk: 0xc0 },
  ShiftLeft: { scancode: 0x2a, extended: false, vk: 0xa0 },
  Backslash: { scancode: 0x2b, extended: false, vk: 0xdc },

  KeyZ: { scancode: 0x2c, extended: false, vk: 0x5a },
  KeyX: { scancode: 0x2d, extended: false, vk: 0x58 },
  KeyC: { scancode: 0x2e, extended: false, vk: 0x43 },
  KeyV: { scancode: 0x2f, extended: false, vk: 0x56 },
  KeyB: { scancode: 0x30, extended: false, vk: 0x42 },
  KeyN: { scancode: 0x31, extended: false, vk: 0x4e },
  KeyM: { scancode: 0x32, extended: false, vk: 0x4d },
  Comma: { scancode: 0x33, extended: false, vk: 0xbc },
  Period: { scancode: 0x34, extended: false, vk: 0xbe },
  Slash: { scancode: 0x35, extended: false, vk: 0xbf },
  ShiftRight: { scancode: 0x36, extended: false, vk: 0xa1 },
  NumpadMultiply: { scancode: 0x37, extended: false, vk: 0x6a },
  AltLeft: { scancode: 0x38, extended: false, vk: 0xa4 },
  Space: { scancode: 0x39, extended: false, vk: 0x20 },
  CapsLock: { scancode: 0x3a, extended: false, vk: 0x14 },

  F1: { scancode: 0x3b, extended: false, vk: 0x70 },
  F2: { scancode: 0x3c, extended: false, vk: 0x71 },
  F3: { scancode: 0x3d, extended: false, vk: 0x72 },
  F4: { scancode: 0x3e, extended: false, vk: 0x73 },
  F5: { scancode: 0x3f, extended: false, vk: 0x74 },
  F6: { scancode: 0x40, extended: false, vk: 0x75 },
  F7: { scancode: 0x41, extended: false, vk: 0x76 },
  F8: { scancode: 0x42, extended: false, vk: 0x77 },
  F9: { scancode: 0x43, extended: false, vk: 0x78 },
  F10: { scancode: 0x44, extended: false, vk: 0x79 },
  NumLock: { scancode: 0x45, extended: true, vk: 0x90 },
  ScrollLock: { scancode: 0x46, extended: false, vk: 0x91 },
  Numpad7: { scancode: 0x47, extended: false, vk: 0x67 },
  Numpad8: { scancode: 0x48, extended: false, vk: 0x68 },
  Numpad9: { scancode: 0x49, extended: false, vk: 0x69 },
  NumpadSubtract: { scancode: 0x4a, extended: false, vk: 0x6d },
  Numpad4: { scancode: 0x4b, extended: false, vk: 0x64 },
  Numpad5: { scancode: 0x4c, extended: false, vk: 0x65 },
  Numpad6: { scancode: 0x4d, extended: false, vk: 0x66 },
  NumpadAdd: { scancode: 0x4e, extended: false, vk: 0x6b },
  Numpad1: { scancode: 0x4f, extended: false, vk: 0x61 },
  Numpad2: { scancode: 0x50, extended: false, vk: 0x62 },
  Numpad3: { scancode: 0x51, extended: false, vk: 0x63 },
  Numpad0: { scancode: 0x52, extended: false, vk: 0x60 },
  NumpadDecimal: { scancode: 0x53, extended: false, vk: 0x6e },
  F11: { scancode: 0x57, extended: false, vk: 0x7a },
  F12: { scancode: 0x58, extended: false, vk: 0x7b },

  NumpadEnter: { scancode: 0x1c, extended: true, vk: 0x0d },
  ControlRight: { scancode: 0x1d, extended: true, vk: 0xa3 },
  NumpadDivide: { scancode: 0x35, extended: true, vk: 0x6f },
  PrintScreen: { scancode: 0x37, extended: true, vk: 0x2c },
  AltRight: { scancode: 0x38, extended: true, vk: 0xa5 },
  Home: { scancode: 0x47, extended: true, vk: 0x24 },
  ArrowUp: { scancode: 0x48, extended: true, vk: 0x26 },
  PageUp: { scancode: 0x49, extended: true, vk: 0x21 },
  ArrowLeft: { scancode: 0x4b, extended: true, vk: 0x25 },
  ArrowRight: { scancode: 0x4d, extended: true, vk: 0x27 },
  End: { scancode: 0x4f, extended: true, vk: 0x23 },
  ArrowDown: { scancode: 0x50, extended: true, vk: 0x28 },
  PageDown: { scancode: 0x51, extended: true, vk: 0x22 },
  Insert: { scancode: 0x52, extended: true, vk: 0x2d },
  Delete: { scancode: 0x53, extended: true, vk: 0x2e },
  MetaLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
  MetaRight: { scancode: 0x5c, extended: true, vk: 0x5c },
  OSLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
  OSRight: { scancode: 0x5c, extended: true, vk: 0x5c },
  IntlBackslash: { scancode: 0x56, extended: false, vk: 0xe2 },
  NumpadEqual: { scancode: 0x59, extended: false, vk: 0x92 },
  ContextMenu: { scancode: 0x5d, extended: true, vk: 0x5d },
  Pause: { scancode: 0x45, extended: false, vk: 0x13 },
});

export function mapCodeToWin32(code) {
  return CODE_TO_WIN32[String(code || '')] || null;
}

export function encodeKeyboardEvent(ev, down) {
  const mapped = mapCodeToWin32(ev?.code);
  if (mapped) {
    return {
      type: 'input_key',
      scancode: mapped.scancode,
      vk: mapped.vk,
      extended: mapped.extended,
      down: Boolean(down),
    };
  }
  const keyCode = Number(ev?.keyCode || 0);
  if (keyCode > 0) {
    return {
      type: 'input_key',
      vk: keyCode,
      down: Boolean(down),
    };
  }
  return null;
}

const SENTINEL = ' ';

/**
 * Hidden 16px <textarea> IME & soft-keyboard bridge for mobile/PWA and CJK input.
 */
export class ImeBridge {
  constructor({ textarea = null, onSendKey = null, getModifiers = null } = {}) {
    this.onSendKey = typeof onSendKey === 'function' ? onSendKey : () => {};
    this.getModifiers = typeof getModifiers === 'function' ? getModifiers : () => [];
    this.isComposing = false;
    this.justEndedComposition = false;
    this.textarea = textarea;

    this._onCompStart = () => {
      this.isComposing = true;
    };
    this._onCompEnd = (ev) => {
      this.isComposing = false;
      this.justEndedComposition = true;
      const text = String(ev?.data || '');
      if (text.length > 0) {
        this.onSendKey({ type: 'input_key', textUtf8: text });
      }
      this._resetSentinel();
    };
    this._onInput = (ev) => {
      if (this.isComposing || ev?.isComposing) return;
      const inputType = String(ev?.inputType || '');
      if (this.justEndedComposition) {
        this.justEndedComposition = false;
        if (inputType === 'insertFromComposition' || inputType === 'insertCompositionText') {
          this._resetSentinel();
          return;
        }
      }

      const val = this.textarea ? String(this.textarea.value || '') : '';
      if (inputType === 'deleteContentBackward' || val.length === 0) {
        this._sendMappedKeyWithMods('Backspace');
        this._resetSentinel();
        return;
      }

      let inserted = typeof ev?.data === 'string' && ev.data.length > 0 ? ev.data : '';
      if (!inserted) {
        inserted = val.startsWith(SENTINEL) ? val.slice(SENTINEL.length) : val;
      }
      if (inserted === '\n') {
        this._sendMappedKeyWithMods('Enter');
      } else if (inserted.length > 0) {
        const mods = this.getModifiers();
        if (mods.length > 0 && inserted.length === 1) {
          const code = charToCode(inserted);
          if (code) {
            this._sendMappedKeyWithMods(code);
          } else {
            this.onSendKey({ type: 'input_key', textUtf8: inserted });
          }
        } else {
          this.onSendKey({ type: 'input_key', textUtf8: inserted });
        }
      }
      this._resetSentinel();
    };
    this._onKeyDown = (ev) => {
      if (this.isComposing || ev?.isComposing || ev?.keyCode === 229 || ev?.key === 'Process') {
        return;
      }
      const code = String(ev?.code || '');
      if (
        code === 'Backspace' ||
        code === 'Enter' ||
        code === 'Tab' ||
        code === 'Escape' ||
        code === 'Delete' ||
        code.startsWith('Arrow')
      ) {
        ev.preventDefault?.();
        this._sendMappedKeyWithMods(code);
        this._resetSentinel();
      }
    };

    if (this.textarea) {
      this.attach(this.textarea);
    }
  }

  attach(el) {
    this.textarea = el;
    el.style.fontSize = '16px';
    el.value = SENTINEL;
    el.addEventListener('compositionstart', this._onCompStart);
    el.addEventListener('compositionend', this._onCompEnd);
    el.addEventListener('input', this._onInput);
    el.addEventListener('keydown', this._onKeyDown);
  }

  _resetSentinel() {
    if (!this.textarea) return;
    this.textarea.value = SENTINEL;
    try {
      this.textarea.setSelectionRange(SENTINEL.length, SENTINEL.length);
    } catch {
      // ignore
    }
  }

  _sendMappedKeyWithMods(code) {
    const mapped = mapCodeToWin32(code);
    if (!mapped) return;
    const mods = this.getModifiers();
    for (const mCode of mods) {
      const m = mapCodeToWin32(mCode);
      if (m) this.onSendKey({ type: 'input_key', ...m, down: true });
    }
    this.onSendKey({ type: 'input_key', ...mapped, down: true });
    this.onSendKey({ type: 'input_key', ...mapped, down: false });
    for (let i = mods.length - 1; i >= 0; i -= 1) {
      const m = mapCodeToWin32(mods[i]);
      if (m) this.onSendKey({ type: 'input_key', ...m, down: false });
    }
  }

  focus() {
    if (!this.textarea) return;
    this._resetSentinel();
    this.textarea.focus({ preventScroll: true });
  }

  blur() {
    this.textarea?.blur();
  }

  destroy() {
    if (!this.textarea) return;
    this.textarea.removeEventListener('compositionstart', this._onCompStart);
    this.textarea.removeEventListener('compositionend', this._onCompEnd);
    this.textarea.removeEventListener('input', this._onInput);
    this.textarea.removeEventListener('keydown', this._onKeyDown);
    this.textarea = null;
  }
}

function charToCode(ch) {
  const c = ch.toUpperCase();
  if (c >= 'A' && c <= 'Z') return `Key${c}`;
  if (c >= '0' && c <= '9') return `Digit${c}`;
  if (ch === ' ') return 'Space';
  return null;
}
