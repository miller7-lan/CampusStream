package com.campusstream.android.input

import android.view.MotionEvent
import android.view.ViewConfiguration
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

class TouchInputHandler(
    private val onMouseAbs: (xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int) -> Unit,
    private val onMouseRel: (dx: Int, dy: Int, buttons: Int, wheelY: Int) -> Unit,
    private val onViewportChanged: () -> Unit = {},
    private val onCursorChanged: (xNorm: Float, yNorm: Float, leftHeld: Boolean) -> Unit = { _, _, _ -> },
    private val onCursorClick: (isRight: Boolean) -> Unit = {},
    private val onKeyEvent: (scancode: Int, vk: Int, extended: Boolean, down: Boolean) -> Unit = { _, _, _, _ -> },
    private val onModifiersChanged: (Set<StickyModifier>) -> Unit = {},
) {
    enum class Mode { VIRTUAL_MOUSE, DIRECT, TRACKPAD }

    enum class StickyModifier(
        val scancode: Int,
        val vk: Int,
        val extended: Boolean,
        val label: String,
    ) {
        CTRL(0x1D, 0xA2, false, "Ctrl"),
        ALT(0x38, 0xA4, false, "Alt"),
        SHIFT(0x2A, 0xA0, false, "Shift"),
        WIN(0x5B, 0x5B, true, "Win"),
    }

    private enum class TwoFingerMode { UNDECIDED, ZOOM_PAN, SCROLL }

    val viewport = ViewportTransform()
    var mode: Mode = Mode.VIRTUAL_MOUSE
        set(value) {
            field = value
            releaseAllVirtualButtons()
        }

    var mouseSensitivity: Float = 1.0f
        set(value) {
            field = value.coerceIn(0.5f, 2.5f)
        }

    var scrollSensitivity: Float = 1.0f
        set(value) {
            field = value.coerceIn(0.5f, 2.5f)
        }

    private val stickyModifiers = LinkedHashSet<StickyModifier>()

    val activeModifiers: Set<StickyModifier>
        get() = stickyModifiers.toSet()

    fun isModifierActive(modifier: StickyModifier): Boolean = stickyModifiers.contains(modifier)

    fun toggleStickyModifier(modifier: StickyModifier): Boolean {
        val next = !stickyModifiers.contains(modifier)
        setStickyModifier(modifier, next)
        return next
    }

    fun setStickyModifier(modifier: StickyModifier, active: Boolean) {
        val changed = if (active) stickyModifiers.add(modifier) else stickyModifiers.remove(modifier)
        if (changed) {
            onKeyEvent(modifier.scancode, modifier.vk, modifier.extended, active)
            onModifiersChanged(stickyModifiers.toSet())
        }
    }

    fun reassertStickyModifiers() {
        for (mod in stickyModifiers) {
            onKeyEvent(mod.scancode, mod.vk, mod.extended, true)
        }
    }

    fun clearStickyModifiers() {
        if (stickyModifiers.isEmpty()) return
        val snapshot = stickyModifiers.toList().asReversed()
        stickyModifiers.clear()
        for (mod in snapshot) {
            onKeyEvent(mod.scancode, mod.vk, mod.extended, false)
        }
        onModifiersChanged(emptySet())
    }

    fun tapKeyRespectingModifiers(scancode: Int, vk: Int, extended: Boolean) {
        val matchingMod = StickyModifier.entries.firstOrNull { it.scancode == scancode && it.extended == extended }
        if (matchingMod != null && stickyModifiers.contains(matchingMod)) {
            setStickyModifier(matchingMod, false)
            return
        }
        onKeyEvent(scancode, vk, extended, true)
        onKeyEvent(scancode, vk, extended, false)
    }

    fun sendKeyComboRespectingModifiers(keys: List<Triple<Int, Int, Boolean>>) {
        val pressedLocally = ArrayList<Triple<Int, Int, Boolean>>(keys.size)
        for (k in keys) {
            val heldBySticky = stickyModifiers.any { it.scancode == k.first && it.extended == k.third }
            if (!heldBySticky) {
                onKeyEvent(k.first, k.second, k.third, true)
                pressedLocally.add(k)
            }
        }
        for (k in pressedLocally.asReversed()) {
            onKeyEvent(k.first, k.second, k.third, false)
        }
    }

    fun computeWheelDelta(pixelDeltaY: Float, baseScale: Float = 3.2f): Int {
        return (pixelDeltaY * baseScale * scrollSensitivity).roundToInt()
    }

    var cursorXNorm: Float = 0.5f
        private set
    var cursorYNorm: Float = 0.5f
        private set
    var dragLocked: Boolean = false
        private set
    var virtualLeftPressed: Boolean = false
        private set
    var virtualRightPressed: Boolean = false
        private set

    val activeButtons: Int
        get() = (if (virtualLeftPressed || dragLocked) 1 else 0) or (if (virtualRightPressed) 2 else 0)

    private var downTimeMs = 0L
    private var lastEventTimeMs = 0L
    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var maxPointers = 0
    private var draggingDirect = false
    private var virtualMoved = false
    private var longPressTriggered = false
    private var movedDist = 0f

    private var twoFingerMode = TwoFingerMode.UNDECIDED
    private var twoFingerActionHandled = false
    private var startSpan = 0f
    private var lastSpan = 0f
    private var startMidX = 0f
    private var startMidY = 0f
    private var lastMidX = 0f
    private var lastMidY = 0f
    private var lastScrollY = 0f
    private val touchSlop = 14f

    fun setCursorNorm(xNorm: Float, yNorm: Float) {
        cursorXNorm = xNorm.coerceIn(0f, 1f)
        cursorYNorm = yNorm.coerceIn(0f, 1f)
        onCursorChanged(cursorXNorm, cursorYNorm, virtualLeftPressed || dragLocked)
    }

    /**
     * Converts finger displacement on the phone screen into normalized remote cursor movement
     * using a velocity-adaptive gain curve and automatic zoomed-scale precision reduction.
     */
    fun moveVirtualCursorByPixels(dx: Float, dy: Float, dtMs: Long): Pair<Float, Float> {
        val dt = dtMs.coerceIn(1L, 50L).toFloat()
        val speedPxPerMs = hypot(dx, dy) / dt
        val accel = when {
            speedPxPerMs <= 0.35f -> 0.80f
            speedPxPerMs <= 1.60f -> 0.80f + ((speedPxPerMs - 0.35f) / 1.25f) * 0.85f
            else -> (1.65f + (speedPxPerMs - 1.60f) * 0.35f).coerceAtMost(2.25f)
        }
        val sw = viewport.scaledWidth.coerceAtLeast(1f)
        val sh = viewport.scaledHeight.coerceAtLeast(1f)
        cursorXNorm = (cursorXNorm + (dx * accel * mouseSensitivity) / sw).coerceIn(0f, 1f)
        cursorYNorm = (cursorYNorm + (dy * accel * mouseSensitivity) / sh).coerceIn(0f, 1f)
        onCursorChanged(cursorXNorm, cursorYNorm, virtualLeftPressed || dragLocked)
        return cursorXNorm to cursorYNorm
    }

    fun setVirtualLeftPressed(down: Boolean) {
        virtualLeftPressed = down
        if (!down) dragLocked = false
        onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
        onCursorChanged(cursorXNorm, cursorYNorm, virtualLeftPressed || dragLocked)
        if (down) onCursorClick(false)
    }

    fun setVirtualRightPressed(down: Boolean) {
        virtualRightPressed = down
        onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
        if (down) onCursorClick(true)
    }

    fun toggleDragLock(): Boolean {
        dragLocked = !dragLocked
        onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
        onCursorChanged(cursorXNorm, cursorYNorm, virtualLeftPressed || dragLocked)
        return dragLocked
    }

    fun sendWheel(wheelY: Int) {
        if (wheelY == 0) return
        if (mode == Mode.TRACKPAD) {
            onMouseRel(0, 0, activeButtons, wheelY)
        } else {
            onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, wheelY)
        }
    }

    fun releaseAllVirtualButtons() {
        val hadAny = virtualLeftPressed || virtualRightPressed || dragLocked || draggingDirect
        virtualLeftPressed = false
        virtualRightPressed = false
        dragLocked = false
        draggingDirect = false
        if (hadAny) {
            onMouseAbs(cursorXNorm, cursorYNorm, 0, 0)
            onCursorChanged(cursorXNorm, cursorYNorm, false)
        }
    }

    private fun fingerSpan(ev: MotionEvent): Float {
        if (ev.pointerCount < 2) return 0f
        return hypot(ev.getX(1) - ev.getX(0), ev.getY(1) - ev.getY(0))
    }

    private fun fingerMid(ev: MotionEvent): Pair<Float, Float> {
        if (ev.pointerCount < 2) return ev.x to ev.y
        return ((ev.getX(0) + ev.getX(1)) / 2f) to ((ev.getY(0) + ev.getY(1)) / 2f)
    }

    fun onTouchEvent(ev: MotionEvent): Boolean {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downTimeMs = ev.eventTime
                lastEventTimeMs = ev.eventTime
                downX = ev.x
                downY = ev.y
                lastX = ev.x
                lastY = ev.y
                maxPointers = 1
                draggingDirect = false
                virtualMoved = false
                longPressTriggered = false
                movedDist = 0f
                twoFingerMode = TwoFingerMode.UNDECIDED
                twoFingerActionHandled = false
                return true
            }

            MotionEvent.ACTION_POINTER_DOWN -> {
                maxPointers = maxOf(maxPointers, ev.pointerCount)
                if (ev.pointerCount >= 2) {
                    val span = fingerSpan(ev)
                    val (mx, my) = fingerMid(ev)
                    startSpan = span
                    lastSpan = span
                    startMidX = mx
                    startMidY = my
                    lastMidX = mx
                    lastMidY = my
                    lastScrollY = my
                    twoFingerMode = TwoFingerMode.UNDECIDED
                    twoFingerActionHandled = false
                    if (draggingDirect) {
                        val (xn, yn) = viewport.mapViewToNorm(lastX, lastY)
                        onMouseAbs(xn, yn, 0, 0)
                        draggingDirect = false
                    }
                }
                return true
            }

            MotionEvent.ACTION_MOVE -> {
                if (ev.pointerCount >= 2) {
                    val span = fingerSpan(ev)
                    val (mx, my) = fingerMid(ev)

                    if (twoFingerMode == TwoFingerMode.UNDECIDED) {
                        val spanDelta = abs(span - startSpan)
                        val spanRatio = if (startSpan > 20f) span / startSpan else 1f
                        val panDist = hypot(mx - startMidX, my - startMidY)

                        if (viewport.isZoomed) {
                            if (spanDelta > 10f || panDist > 10f) {
                                twoFingerMode = TwoFingerMode.ZOOM_PAN
                            }
                        } else {
                            if (spanDelta > 16f || spanRatio > 1.06f || spanRatio < 0.94f) {
                                twoFingerMode = TwoFingerMode.ZOOM_PAN
                            } else if (abs(my - startMidY) > 18f) {
                                twoFingerMode = TwoFingerMode.SCROLL
                            }
                        }
                    } else if (twoFingerMode == TwoFingerMode.SCROLL) {
                        val spanDelta = abs(span - startSpan)
                        val spanRatio = if (startSpan > 20f) span / startSpan else 1f
                        if (spanDelta > 26f || spanRatio > 1.14f || spanRatio < 0.86f) {
                            twoFingerMode = TwoFingerMode.ZOOM_PAN
                        }
                    }

                    when (twoFingerMode) {
                        TwoFingerMode.ZOOM_PAN -> {
                            val factor = if (lastSpan > 10f && span > 10f) {
                                (span / lastSpan).coerceIn(0.8f, 1.25f)
                            } else {
                                1f
                            }
                            viewport.zoomAndPan(
                                scaleFactor = factor,
                                focusX = mx,
                                focusY = my,
                                panDx = mx - lastMidX,
                                panDy = my - lastMidY,
                            )
                            twoFingerActionHandled = true
                            onViewportChanged()
                        }

                        TwoFingerMode.SCROLL -> {
                            val dy = my - lastScrollY
                            if (abs(dy) >= 6f) {
                                twoFingerActionHandled = true
                                val wheel = computeWheelDelta(dy, baseScale = 3.5f)
                                if (wheel != 0) {
                                    sendWheel(wheel)
                                }
                                lastScrollY = my
                            }
                        }

                        TwoFingerMode.UNDECIDED -> Unit
                    }

                    lastSpan = span
                    lastMidX = mx
                    lastMidY = my
                    return true
                }

                if (maxPointers > 1) return true

                val dx = ev.x - lastX
                val dy = ev.y - lastY
                val dt = (ev.eventTime - lastEventTimeMs).coerceAtLeast(1L)
                movedDist += abs(dx) + abs(dy)
                lastX = ev.x
                lastY = ev.y
                lastEventTimeMs = ev.eventTime

                when (mode) {
                    Mode.VIRTUAL_MOUSE -> {
                        if (!virtualMoved && movedDist > touchSlop) {
                            virtualMoved = true
                        }
                        if (virtualMoved) {
                            moveVirtualCursorByPixels(dx, dy, dt)
                            onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
                        } else if (!longPressTriggered &&
                            (ev.eventTime - downTimeMs) >= ViewConfiguration.getLongPressTimeout()
                        ) {
                            longPressTriggered = true
                            onMouseAbs(cursorXNorm, cursorYNorm, 2, 0)
                            onMouseAbs(cursorXNorm, cursorYNorm, activeButtons and 2.inv(), 0)
                            onCursorClick(true)
                        }
                    }

                    Mode.TRACKPAD -> {
                        val gain = 1.6f * mouseSensitivity
                        val rdx = (dx * gain).roundToInt()
                        val rdy = (dy * gain).roundToInt()
                        if (rdx != 0 || rdy != 0) {
                            onMouseRel(rdx, rdy, activeButtons, 0)
                        }
                    }

                    Mode.DIRECT -> {
                        if (!draggingDirect && movedDist > touchSlop) {
                            draggingDirect = true
                            val (sx, sy) = viewport.mapViewToNorm(downX, downY)
                            cursorXNorm = sx
                            cursorYNorm = sy
                            onMouseAbs(sx, sy, 1, 0)
                        }
                        if (draggingDirect) {
                            val (xn, yn) = viewport.mapViewToNorm(ev.x, ev.y)
                            cursorXNorm = xn
                            cursorYNorm = yn
                            onMouseAbs(xn, yn, 1, 0)
                        } else if (!longPressTriggered &&
                            (ev.eventTime - downTimeMs) >= ViewConfiguration.getLongPressTimeout()
                        ) {
                            longPressTriggered = true
                            val (xn, yn) = viewport.mapViewToNorm(downX, downY)
                            onMouseAbs(xn, yn, 2, 0)
                            onMouseAbs(xn, yn, 0, 0)
                        }
                    }
                }
                return true
            }

            MotionEvent.ACTION_POINTER_UP -> {
                if (maxPointers == 2 &&
                    twoFingerMode == TwoFingerMode.UNDECIDED &&
                    !twoFingerActionHandled &&
                    (ev.eventTime - downTimeMs) < 350L
                ) {
                    when (mode) {
                        Mode.VIRTUAL_MOUSE -> {
                            onMouseAbs(cursorXNorm, cursorYNorm, 2, 0)
                            onMouseAbs(cursorXNorm, cursorYNorm, activeButtons and 2.inv(), 0)
                            onCursorClick(true)
                        }

                        Mode.DIRECT -> {
                            val (xn, yn) = viewport.mapViewToNorm(downX, downY)
                            onMouseAbs(xn, yn, 2, 0)
                            onMouseAbs(xn, yn, 0, 0)
                        }

                        Mode.TRACKPAD -> {
                            onMouseRel(0, 0, 2, 0)
                            onMouseRel(0, 0, 0, 0)
                        }
                    }
                    twoFingerActionHandled = true
                }
                if (twoFingerMode == TwoFingerMode.ZOOM_PAN) {
                    viewport.snapIfNearOne()
                    onViewportChanged()
                }
                return true
            }

            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (draggingDirect) {
                    val (xn, yn) = viewport.mapViewToNorm(ev.x, ev.y)
                    onMouseAbs(xn, yn, 0, 0)
                    draggingDirect = false
                } else if (maxPointers == 1 && !longPressTriggered && movedDist <= touchSlop && ev.actionMasked == MotionEvent.ACTION_UP) {
                    val dt = ev.eventTime - downTimeMs
                    val isLong = dt >= ViewConfiguration.getLongPressTimeout()
                    when (mode) {
                        Mode.VIRTUAL_MOUSE -> {
                            if (isLong) {
                                onMouseAbs(cursorXNorm, cursorYNorm, 2, 0)
                                onMouseAbs(cursorXNorm, cursorYNorm, activeButtons and 2.inv(), 0)
                                onCursorClick(true)
                            } else if (dragLocked) {
                                dragLocked = false
                                onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
                                onCursorChanged(cursorXNorm, cursorYNorm, virtualLeftPressed)
                                onCursorClick(false)
                            } else {
                                onMouseAbs(cursorXNorm, cursorYNorm, activeButtons or 1, 0)
                                onMouseAbs(cursorXNorm, cursorYNorm, activeButtons, 0)
                                onCursorClick(false)
                            }
                        }

                        Mode.DIRECT -> {
                            val (xn, yn) = viewport.mapViewToNorm(ev.x, ev.y)
                            val btn = if (isLong) 2 else 1
                            onMouseAbs(xn, yn, btn, 0)
                            onMouseAbs(xn, yn, 0, 0)
                        }

                        Mode.TRACKPAD -> {
                            val btn = if (isLong) 2 else 1
                            onMouseRel(0, 0, btn, 0)
                            onMouseRel(0, 0, 0, 0)
                        }
                    }
                }
                if (twoFingerMode == TwoFingerMode.ZOOM_PAN) {
                    viewport.snapIfNearOne()
                    onViewportChanged()
                }
                return true
            }
        }
        return false
    }
}
