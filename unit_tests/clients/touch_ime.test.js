import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ImeBridge,
  encodeKeyboardEvent,
  mapCodeToWin32,
} from '../../client-shared/ime_bridge.js';
import {
  TouchController,
  mapClientToNorm,
} from '../../client-mobile/touch_controller.js';

function makeFakeTextarea() {
  const listeners = new Map();
  return {
    value: '',
    style: {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((f) => f !== fn));
    },
    emit(type, ev = {}) {
      for (const fn of listeners.get(type) || []) {
        fn({ preventDefault() {}, ...ev });
      }
    },
    setSelectionRange() {},
    focus() {},
    blur() {},
  };
}

describe('client-mobile/touch_controller & client-shared/ime_bridge', () => {
  it('maps client coordinates through letterbox + zoom/pan into clamped [0,1]', () => {
    // 1920x1080 video inside 390x844 portrait stage:
    // drawW = 390, drawH = 219.375, offY = (844 - 219.375) / 2 = 312.3125
    const center = mapClientToNorm({
      clientX: 195,
      clientY: 422,
      stageRect: { left: 0, top: 0, width: 390, height: 844 },
      videoWidth: 1920,
      videoHeight: 1080,
      zoomScale: 1,
      panX: 0,
      panY: 0,
    });
    assert.ok(Math.abs(center.xNorm - 0.5) < 0.01);
    assert.ok(Math.abs(center.yNorm - 0.5) < 0.01);

    // 2x zoom panned by (-195, -422) puts unzoomed center (195, 422) at screen (195, 422)
    const zoomed = mapClientToNorm({
      clientX: 195,
      clientY: 422,
      stageRect: { left: 0, top: 0, width: 390, height: 844 },
      videoWidth: 1920,
      videoHeight: 1080,
      zoomScale: 2,
      panX: -195,
      panY: -422,
    });
    assert.ok(Math.abs(zoomed.xNorm - 0.5) < 0.01);
    assert.ok(Math.abs(zoomed.yNorm - 0.5) < 0.01);
  });

  it('dispatches Direct tap, drag, Trackpad rel movement, 2-finger scroll, 2-finger tap, and pinch zoom', () => {
    let nowMs = 1000;
    const mouseEvents = [];
    let lastZoom = { scale: 1, panX: 0, panY: 0 };

    const tc = new TouchController({
      getStageRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
      getVideoDims: () => ({ width: 1920, height: 1080 }),
      onMouse: (cmd) => mouseEvents.push(cmd),
      onZoomChange: (z) => { lastZoom = z; },
      nowFn: () => nowMs,
    });

    // 1. Direct 1-finger tap
    tc.handlePointerDown({ pointerId: 1, clientX: 200, clientY: 400 });
    nowMs += 80;
    tc.handlePointerUp({ pointerId: 1, clientX: 201, clientY: 401 });
    assert.equal(mouseEvents.length, 2);
    assert.equal(mouseEvents[0].mode, 'abs');
    assert.equal(mouseEvents[0].buttons, 1);
    assert.equal(mouseEvents[1].buttons, 0);

    // 2. Virtual Trackpad relative drag
    mouseEvents.length = 0;
    tc.setMode('trackpad');
    nowMs += 300;
    tc.handlePointerDown({ pointerId: 1, clientX: 100, clientY: 200 });
    nowMs += 20;
    tc.handlePointerMove({ pointerId: 1, clientX: 130, clientY: 220 });
    nowMs += 20;
    tc.handlePointerUp({ pointerId: 1, clientX: 130, clientY: 220 });
    assert.ok(mouseEvents.some((e) => e.mode === 'rel' && e.dx > 0 && e.dy > 0));

    // 3. Two-finger tap -> right click (buttons: 2 -> 0)
    mouseEvents.length = 0;
    nowMs += 300;
    tc.handlePointerDown({ pointerId: 1, clientX: 100, clientY: 300 });
    tc.handlePointerDown({ pointerId: 2, clientX: 160, clientY: 300 });
    nowMs += 60;
    tc.handlePointerUp({ pointerId: 1, clientX: 101, clientY: 301 });
    tc.handlePointerUp({ pointerId: 2, clientX: 161, clientY: 301 });
    assert.ok(mouseEvents.some((e) => e.buttons === 2));

    // 4. Two-finger parallel drag -> wheelY
    mouseEvents.length = 0;
    nowMs += 300;
    tc.handlePointerDown({ pointerId: 1, clientX: 100, clientY: 300 });
    tc.handlePointerDown({ pointerId: 2, clientX: 160, clientY: 300 });
    nowMs += 20;
    tc.handlePointerMove({ pointerId: 1, clientX: 100, clientY: 340 });
    tc.handlePointerMove({ pointerId: 2, clientX: 160, clientY: 340 });
    tc.handlePointerUp({ pointerId: 1, clientX: 100, clientY: 340 });
    tc.handlePointerUp({ pointerId: 2, clientX: 160, clientY: 340 });
    assert.ok(mouseEvents.some((e) => Number(e.wheelY) < 0));

    // 5. Two-finger pinch -> zoom > 1.0
    nowMs += 300;
    tc.handlePointerDown({ pointerId: 1, clientX: 150, clientY: 400 });
    tc.handlePointerDown({ pointerId: 2, clientX: 250, clientY: 400 });
    nowMs += 20;
    tc.handlePointerMove({ pointerId: 1, clientX: 100, clientY: 400 });
    tc.handlePointerMove({ pointerId: 2, clientX: 300, clientY: 400 });
    tc.handlePointerUp({ pointerId: 1, clientX: 100, clientY: 400 });
    tc.handlePointerUp({ pointerId: 2, clientX: 300, clientY: 400 });
    assert.ok(lastZoom.scale >= 1.9);

    tc.destroy();
  });

  it('maps Win32 scancodes/extended flags and handles IME composition & Backspace', () => {
    const arrowLeft = mapCodeToWin32('ArrowLeft');
    assert.deepEqual(arrowLeft, { scancode: 0x4b, extended: true, vk: 0x25 });
    const keyA = encodeKeyboardEvent({ code: 'KeyA' }, true);
    assert.equal(keyA.scancode, 0x1e);
    assert.equal(keyA.extended, false);
    assert.equal(keyA.down, true);

    const ta = makeFakeTextarea();
    const sent = [];
    const ime = new ImeBridge({
      textarea: ta,
      getModifiers: () => ['ControlLeft'],
      onSendKey: (cmd) => sent.push(cmd),
    });

    assert.equal(ta.style.fontSize, '16px');
    assert.equal(ta.value, ' ');

    // CJK IME compositionend -> textUtf8
    ta.emit('compositionstart');
    ta.emit('compositionend', { data: '你好校园网' });
    assert.deepEqual(sent[0], { type: 'input_key', textUtf8: '你好校园网' });
    assert.equal(ta.value, ' ');

    // Soft-keyboard Backspace via deleteContentBackward
    sent.length = 0;
    ta.value = '';
    ta.emit('input', { inputType: 'deleteContentBackward' });
    // Wrapped with ControlLeft down -> Backspace down/up -> ControlLeft up
    assert.equal(sent.length, 4);
    assert.equal(sent[0].vk, 0xa2);
    assert.equal(sent[0].down, true);
    assert.equal(sent[1].vk, 0x08);
    assert.equal(sent[2].vk, 0x08);
    assert.equal(sent[3].vk, 0xa2);
    assert.equal(sent[3].down, false);

    ime.destroy();
  });

  it('releases mouse button (buttons=0) on pointercancel mid-drag in direct and trackpad modes', () => {
    let nowMs = 1000;
    const events = [];
    const tc = new TouchController({
      getStageRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
      getVideoDims: () => ({ width: 1920, height: 1080 }),
      onMouse: (cmd) => events.push(cmd),
      nowFn: () => nowMs,
    });

    // Direct mode drag -> pointercancel without coordinates
    tc.handlePointerDown({ pointerId: 1, clientX: 200, clientY: 400 });
    nowMs += 20;
    tc.handlePointerMove({ pointerId: 1, clientX: 230, clientY: 420 });
    assert.equal(events.at(-1).buttons, 1);
    tc.handlePointerCancel({ pointerId: 1 });
    assert.equal(events.at(-1).buttons, 0);
    assert.equal(Number.isFinite(events.at(-1).xNorm), true);
    assert.equal(Number.isFinite(events.at(-1).yNorm), true);

    // Trackpad tap-drag -> pointercancel
    events.length = 0;
    tc.setMode('trackpad');
    nowMs += 300;
    tc.handlePointerDown({ pointerId: 2, clientX: 100, clientY: 200 });
    nowMs += 50;
    tc.handlePointerUp({ pointerId: 2, clientX: 100, clientY: 200 });
    nowMs += 60;
    tc.handlePointerDown({ pointerId: 3, clientX: 100, clientY: 200 });
    assert.equal(events.at(-1).buttons, 1);
    tc.handlePointerCancel({ pointerId: 3, clientX: 120, clientY: 210 });
    assert.equal(events.at(-1).buttons, 0);

    tc.destroy();
  });

  it('preserves insertText ASCII after compositionend while deduplicating insertFromComposition', () => {
    const ta = makeFakeTextarea();
    const sent = [];
    const ime = new ImeBridge({
      textarea: ta,
      onSendKey: (cmd) => sent.push(cmd),
    });

    // Case 1: compositionend without trailing insertFromComposition, followed by insertText 'a'
    ta.emit('compositionstart');
    ta.emit('compositionend', { data: '中' });
    ta.value = ' a';
    ta.emit('input', { inputType: 'insertText', data: 'a' });
    assert.deepEqual(sent, [
      { type: 'input_key', textUtf8: '中' },
      { type: 'input_key', textUtf8: 'a' },
    ]);

    // Case 2: compositionend followed by insertFromComposition (must dedupe), then insertText 'b'
    sent.length = 0;
    ta.emit('compositionstart');
    ta.emit('compositionend', { data: '文' });
    ta.value = ' 文';
    ta.emit('input', { inputType: 'insertFromComposition', data: '文' });
    ta.value = ' b';
    ta.emit('input', { inputType: 'insertText', data: 'b' });
    assert.deepEqual(sent, [
      { type: 'input_key', textUtf8: '文' },
      { type: 'input_key', textUtf8: 'b' },
    ]);

    ime.destroy();
  });
});
