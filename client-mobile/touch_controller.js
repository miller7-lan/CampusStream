// Multi-touch controller supporting Direct Touch (abs) and Virtual Trackpad (rel),
// 1-finger tap/long-press/drag, 2-finger tap right-click, 2-finger scroll, and 2-finger pinch zoom/pan.

export function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function mapClientToNorm({
  clientX,
  clientY,
  stageRect,
  videoWidth,
  videoHeight,
  zoomScale = 1,
  panX = 0,
  panY = 0,
}) {
  const rawCx = Number(clientX);
  const rawCy = Number(clientY);
  if (!Number.isFinite(rawCx) || !Number.isFinite(rawCy)) {
    return { xNorm: 0.5, yNorm: 0.5 };
  }
  const cw = Math.max(1, Number.isFinite(Number(stageRect?.width)) ? Number(stageRect.width) : 1);
  const ch = Math.max(1, Number.isFinite(Number(stageRect?.height)) ? Number(stageRect.height) : 1);
  const vw = Math.max(1, Number.isFinite(Number(videoWidth)) ? Number(videoWidth) : cw);
  const vh = Math.max(1, Number.isFinite(Number(videoHeight)) ? Number(videoHeight) : ch);
  const z = Number.isFinite(Number(zoomScale)) ? Math.max(0.01, Number(zoomScale)) : 1;
  const px = Number.isFinite(Number(panX)) ? Number(panX) : 0;
  const py = Number.isFinite(Number(panY)) ? Number(panY) : 0;
  const left = Number.isFinite(Number(stageRect?.left)) ? Number(stageRect.left) : 0;
  const top = Number.isFinite(Number(stageRect?.top)) ? Number(stageRect.top) : 0;

  const fitScale = Math.min(cw / vw, ch / vh);
  const drawW = vw * fitScale;
  const drawH = vh * fitScale;
  const offX = (cw - drawW) / 2;
  const offY = (ch - drawH) / 2;

  const sx = rawCx - left;
  const sy = rawCy - top;
  const ux = (sx - px) / z;
  const uy = (sy - py) / z;

  return {
    xNorm: clamp((ux - offX) / Math.max(1, drawW), 0, 1),
    yNorm: clamp((uy - offY) / Math.max(1, drawH), 0, 1),
  };
}

export class TouchController {
  constructor({
    stageEl = null,
    getStageRect = null,
    getVideoDims = () => ({ width: 1920, height: 1080 }),
    onMouse = () => {},
    onZoomChange = () => {},
    onCursorChange = () => {},
    onRipple = () => {},
    nowFn = () => performance.now(),
  } = {}) {
    this.stageEl = stageEl;
    this.getStageRect = getStageRect || (() => this.stageEl.getBoundingClientRect());
    this.getVideoDims = getVideoDims;
    this.onMouse = onMouse;
    this.onZoomChange = onZoomChange;
    this.onCursorChange = onCursorChange;
    this.onRipple = onRipple;
    this.nowFn = nowFn;

    this.mode = 'direct'; // 'direct' | 'trackpad'
    this.zoomScale = 1;
    this.panX = 0;
    this.panY = 0;
    this.cursorXNorm = 0.5;
    this.cursorYNorm = 0.5;
    this.trackpadGain = 1.65;

    this._pointers = new Map();
    this._gesture = null;
    this._longPressTimer = null;
    this._lastTrackpadTapUpMs = 0;
    this._pinchCooldownUntilMs = 0;

    this._boundDown = (ev) => this.handlePointerDown(ev);
    this._boundMove = (ev) => this.handlePointerMove(ev);
    this._boundUp = (ev) => this.handlePointerUp(ev);
    this._boundCancel = (ev) => this.handlePointerCancel(ev);

    if (this.stageEl) {
      this.stageEl.addEventListener('pointerdown', this._boundDown);
      this.stageEl.addEventListener('pointermove', this._boundMove);
      this.stageEl.addEventListener('pointerup', this._boundUp);
      this.stageEl.addEventListener('pointercancel', this._boundCancel);
    }
  }

  setMode(mode) {
    this.mode = mode === 'trackpad' ? 'trackpad' : 'direct';
    this.onCursorChange({
      visible: this.mode === 'trackpad',
      xNorm: this.cursorXNorm,
      yNorm: this.cursorYNorm,
    });
  }

  resetZoom() {
    this.zoomScale = 1;
    this.panX = 0;
    this.panY = 0;
    this.onZoomChange({ scale: 1, panX: 0, panY: 0 });
  }

  _clearLongPress() {
    if (this._longPressTimer) {
      clearTimeout(this._longPressTimer);
      this._longPressTimer = null;
    }
  }

  _mapEvent(ev) {
    const stageRect = this.getStageRect();
    const dims = this.getVideoDims();
    return mapClientToNorm({
      clientX: ev.clientX,
      clientY: ev.clientY,
      stageRect,
      videoWidth: dims.width,
      videoHeight: dims.height,
      zoomScale: this.zoomScale,
      panX: this.panX,
      panY: this.panY,
    });
  }

  _emitClick(button, coords = null) {
    const bit = button === 'right' ? 2 : 1;
    if (this.mode === 'direct' && coords) {
      this.onMouse({ mode: 'abs', xNorm: coords.xNorm, yNorm: coords.yNorm, buttons: bit });
      this.onMouse({ mode: 'abs', xNorm: coords.xNorm, yNorm: coords.yNorm, buttons: 0 });
    } else {
      this.onMouse({ mode: 'rel', dx: 0, dy: 0, buttons: bit });
      this.onMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
    }
  }

  handlePointerDown(ev) {
    if (
      ev?.target &&
      typeof ev.target.closest === 'function' &&
      ev.target.closest('.mob-pairing-overlay, .mob-toolbar-root, .mob-hud-root, button, input, select, textarea, a')
    ) {
      return;
    }
    if (!Number.isFinite(Number(ev?.clientX)) || !Number.isFinite(Number(ev?.clientY))) {
      return;
    }
    ev.preventDefault?.();
    try {
      this.stageEl?.setPointerCapture?.(ev.pointerId);
    } catch {
      // ignore
    }

    const now = this.nowFn();
    this._pointers.set(ev.pointerId, {
      id: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      x: ev.clientX,
      y: ev.clientY,
      startMs: now,
    });

    if (this._pointers.size === 1) {
      if (now < this._pinchCooldownUntilMs) {
        this._gesture = { kind: 'cooldown' };
        return;
      }

      const tapDrag =
        this.mode === 'trackpad' && now - this._lastTrackpadTapUpMs < 250;
      const p = this._pointers.get(ev.pointerId);
      const startNorm = this._mapEvent(ev);

      this._gesture = {
        kind: 'single',
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        startMs: now,
        moved: false,
        dragging: tapDrag,
        longPressed: false,
        startNorm,
      };

      if (tapDrag) {
        this.onMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 1 });
      } else {
        this._clearLongPress();
        this._longPressTimer = setTimeout(() => {
          this._longPressTimer = null;
          if (this._gesture?.kind === 'single' && !this._gesture.moved) {
            this._gesture.longPressed = true;
            this.onRipple({ clientX: this._gesture.startX, clientY: this._gesture.startY });
            this._emitClick('right', this._gesture.startNorm);
          }
        }, 450);
      }
      return;
    }

    if (this._pointers.size === 2) {
      this._clearLongPress();
      if (this._gesture?.kind === 'single' && this._gesture.dragging) {
        this.onMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
      }
      const pts = Array.from(this._pointers.values());
      const cx = (pts[0].x + pts[1].x) / 2;
      const cy = (pts[0].y + pts[1].y) / 2;
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      this._gesture = {
        kind: 'two',
        startMs: now,
        startCx: cx,
        startCy: cy,
        lastCx: cx,
        lastCy: cy,
        startDist: Math.max(1, dist),
        lastDist: Math.max(1, dist),
        startScale: this.zoomScale,
        startPanX: this.panX,
        startPanY: this.panY,
        subMode: 'pending', // 'pending' | 'scroll' | 'pinch'
        maxTravel: 0,
      };
    }
  }

  handlePointerMove(ev) {
    const pt = this._pointers.get(ev.pointerId);
    if (!pt) return;
    if (!Number.isFinite(Number(ev?.clientX)) || !Number.isFinite(Number(ev?.clientY))) {
      return;
    }
    pt.x = ev.clientX;
    pt.y = ev.clientY;

    if (!this._gesture || this._gesture.kind === 'cooldown') return;

    if (this._gesture.kind === 'single' && ev.pointerId === this._gesture.pointerId) {
      const totalDist = Math.hypot(ev.clientX - this._gesture.startX, ev.clientY - this._gesture.startY);
      if (!this._gesture.moved && totalDist >= 8) {
        this._gesture.moved = true;
        this._clearLongPress();
        if (this.mode === 'direct' && !this._gesture.longPressed) {
          this._gesture.dragging = true;
          const norm = this._mapEvent(ev);
          this.onMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: 1 });
        }
      }

      if (this._gesture.moved && !this._gesture.longPressed) {
        if (this.mode === 'direct') {
          const norm = this._mapEvent(ev);
          this.onMouse({
            mode: 'abs',
            xNorm: norm.xNorm,
            yNorm: norm.yNorm,
            buttons: this._gesture.dragging ? 1 : 0,
          });
        } else {
          const rawDx = ev.clientX - this._gesture.lastX;
          const rawDy = ev.clientY - this._gesture.lastY;
          const dx = Math.round(rawDx * this.trackpadGain);
          const dy = Math.round(rawDy * this.trackpadGain);
          if (dx !== 0 || dy !== 0) {
            const dims = this.getVideoDims();
            this.cursorXNorm = clamp(this.cursorXNorm + dx / Math.max(1, dims.width), 0, 1);
            this.cursorYNorm = clamp(this.cursorYNorm + dy / Math.max(1, dims.height), 0, 1);
            this.onCursorChange({
              visible: true,
              xNorm: this.cursorXNorm,
              yNorm: this.cursorYNorm,
            });
            this.onMouse({
              mode: 'rel',
              dx,
              dy,
              buttons: this._gesture.dragging ? 1 : 0,
            });
          }
        }
      }
      this._gesture.lastX = ev.clientX;
      this._gesture.lastY = ev.clientY;
      return;
    }

    if (this._gesture.kind === 'two' && this._pointers.size >= 2) {
      const pts = Array.from(this._pointers.values());
      const cx = (pts[0].x + pts[1].x) / 2;
      const cy = (pts[0].y + pts[1].y) / 2;
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);

      const distDelta = Math.abs(dist - this._gesture.startDist);
      const ratio = dist / this._gesture.startDist;
      const centroidTravel = Math.hypot(cx - this._gesture.startCx, cy - this._gesture.startCy);
      this._gesture.maxTravel = Math.max(this._gesture.maxTravel, centroidTravel, distDelta);

      if (this._gesture.subMode === 'pending') {
        if (distDelta >= 24 && Math.abs(ratio - 1) >= 0.2) {
          this._gesture.subMode = 'pinch';
        } else if (centroidTravel >= 12) {
          this._gesture.subMode = 'scroll';
        }
      }

      if (this._gesture.subMode === 'pinch') {
        const stageRect = this.getStageRect();
        const nextScale = clamp(this._gesture.startScale * ratio, 1.0, 4.0);
        const anchorX = this._gesture.startCx - (stageRect?.left || 0);
        const anchorY = this._gesture.startCy - (stageRect?.top || 0);
        const curAnchorX = cx - (stageRect?.left || 0);
        const curAnchorY = cy - (stageRect?.top || 0);

        const scaleFactor = nextScale / Math.max(0.01, this._gesture.startScale);
        let nextPanX = curAnchorX - (anchorX - this._gesture.startPanX) * scaleFactor;
        let nextPanY = curAnchorY - (anchorY - this._gesture.startPanY) * scaleFactor;

        const cw = stageRect?.width || 1000;
        const ch = stageRect?.height || 1000;
        nextPanX = clamp(nextPanX, cw * (1 - nextScale), 0);
        nextPanY = clamp(nextPanY, ch * (1 - nextScale), 0);
        if (nextScale <= 1.01) {
          nextPanX = 0;
          nextPanY = 0;
        }

        this.zoomScale = nextScale;
        this.panX = nextPanX;
        this.panY = nextPanY;
        this.onZoomChange({ scale: this.zoomScale, panX: this.panX, panY: this.panY });
      } else if (this._gesture.subMode === 'scroll') {
        const dCx = cx - this._gesture.lastCx;
        const dCy = cy - this._gesture.lastCy;
        const wheelY = Math.round(-dCy * 3);
        const wheelX = Math.round(dCx * 3);
        if (wheelY !== 0 || wheelX !== 0) {
          this.onMouse({ mode: 'rel', dx: 0, dy: 0, wheelY, wheelX, buttons: 0 });
        }
      }

      this._gesture.lastCx = cx;
      this._gesture.lastCy = cy;
      this._gesture.lastDist = dist;
    }
  }

  _finishPointer(ev, cancelled = false) {
    this._pointers.delete(ev.pointerId);
    const now = this.nowFn();

    if (this._gesture?.kind === 'single' && ev.pointerId === this._gesture.pointerId) {
      this._clearLongPress();
      const g = this._gesture;
      this._gesture = null;

      if (!g.longPressed) {
        if (g.dragging) {
          if (this.mode === 'direct') {
            const coordsEv =
              Number.isFinite(ev?.clientX) && Number.isFinite(ev?.clientY)
                ? ev
                : { clientX: g.lastX, clientY: g.lastY };
            const norm = this._mapEvent(coordsEv);
            this.onMouse({ mode: 'abs', xNorm: norm.xNorm, yNorm: norm.yNorm, buttons: 0 });
          } else {
            this.onMouse({ mode: 'rel', dx: 0, dy: 0, buttons: 0 });
          }
        } else if (!cancelled && !g.moved && now - g.startMs < 250) {
          this._emitClick('left', g.startNorm);
          if (this.mode === 'trackpad') {
            this._lastTrackpadTapUpMs = now;
          }
        }
      }
      return;
    }

    if (this._gesture?.kind === 'two') {
      const g = this._gesture;
      if (this._pointers.size < 2) {
        if (
          !cancelled &&
          g.subMode === 'pending' &&
          now - g.startMs < 250 &&
          g.maxTravel < 12
        ) {
          const coordsEv =
            Number.isFinite(Number(ev?.clientX)) && Number.isFinite(Number(ev?.clientY))
              ? ev
              : { clientX: g.lastCx, clientY: g.lastCy };
          const norm = this._mapEvent(coordsEv);
          this._emitClick('right', norm);
        }
        if (g.subMode === 'pinch') {
          this._pinchCooldownUntilMs = now + 120;
        }
        this._gesture = { kind: 'cooldown' };
        if (this._pointers.size === 0) {
          this._gesture = null;
        }
      }
    } else if (this._pointers.size === 0) {
      this._gesture = null;
    }
  }

  handlePointerUp(ev) {
    this._finishPointer(ev, false);
  }

  handlePointerCancel(ev) {
    this._finishPointer(ev, true);
  }

  destroy() {
    this._clearLongPress();
    if (this.stageEl) {
      this.stageEl.removeEventListener('pointerdown', this._boundDown);
      this.stageEl.removeEventListener('pointermove', this._boundMove);
      this.stageEl.removeEventListener('pointerup', this._boundUp);
      this.stageEl.removeEventListener('pointercancel', this._boundCancel);
    }
  }
}
