package com.campusstream.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VirtualCursorTest {

    @Test
    fun velocityAdaptiveAccelerationAndClampingWork() {
        val events = mutableListOf<Triple<Float, Float, Int>>()
        var cursorUpdates = 0
        val handler = TouchInputHandler(
            onMouseAbs = { x, y, btn, _ -> events.add(Triple(x, y, btn)) },
            onMouseRel = { _, _, _, _ -> },
            onCursorChanged = { _, _, _ -> cursorUpdates++ },
        )
        handler.viewport.setViewSize(1080, 2400)
        handler.viewport.setVideoSize(1920, 1080)
        handler.setCursorNorm(0.5f, 0.5f)

        // Slow precision drag (speed = 10px / 50ms = 0.2 px/ms -> 0.80x gain)
        val (x1, y1) = handler.moveVirtualCursorByPixels(10f, 0f, dtMs = 50L)
        assertEquals(0.5f + 8f / 1080f, x1, 0.0005f)
        assertEquals(0.5f, y1, 0.0001f)

        // Fast swipe (speed = 200px / 10ms = 20 px/ms -> capped 2.25x gain)
        val (x2, _) = handler.moveVirtualCursorByPixels(200f, 0f, dtMs = 10L)
        assertEquals((0.5f + 8f / 1080f + 450f / 1080f).coerceIn(0f, 1f), x2, 0.0005f)

        // Boundary clamp
        val (xMax, yMax) = handler.moveVirtualCursorByPixels(5000f, 5000f, dtMs = 10L)
        assertEquals(1.0f, xMax, 0.0001f)
        assertEquals(1.0f, yMax, 0.0001f)

        val (xMin, yMin) = handler.moveVirtualCursorByPixels(-5000f, -5000f, dtMs = 10L)
        assertEquals(0.0f, xMin, 0.0001f)
        assertEquals(0.0f, yMin, 0.0001f)
        assertTrue(cursorUpdates >= 4)
    }

    @Test
    fun zoomAutomaticallyScalesDownCursorStepForPixelPrecision() {
        val handler = TouchInputHandler(
            onMouseAbs = { _, _, _, _ -> },
            onMouseRel = { _, _, _, _ -> },
        )
        handler.viewport.setViewSize(1080, 2400)
        handler.viewport.setVideoSize(1920, 1080)

        handler.setCursorNorm(0.5f, 0.5f)
        val (dx1, _) = handler.moveVirtualCursorByPixels(30f, 0f, dtMs = 50L)
        val deltaAt1x = dx1 - 0.5f

        handler.viewport.zoomAndPan(scaleFactor = 3.0f, focusX = 540f, focusY = 1200f)
        handler.setCursorNorm(0.5f, 0.5f)
        val (dx3, _) = handler.moveVirtualCursorByPixels(30f, 0f, dtMs = 50L)
        val deltaAt3x = dx3 - 0.5f

        assertEquals(deltaAt1x / 3.0f, deltaAt3x, 0.0002f)
    }

    @Test
    fun dragLockAndButtonStateReleaseCleanly() {
        val sentButtons = mutableListOf<Int>()
        val handler = TouchInputHandler(
            onMouseAbs = { _, _, btn, _ -> sentButtons.add(btn) },
            onMouseRel = { _, _, _, _ -> },
        )
        assertEquals(TouchInputHandler.Mode.VIRTUAL_MOUSE, handler.mode)
        assertFalse(handler.dragLocked)

        assertTrue(handler.toggleDragLock())
        assertEquals(1, handler.activeButtons)

        handler.setVirtualRightPressed(true)
        assertEquals(3, handler.activeButtons)

        handler.releaseAllVirtualButtons()
        assertFalse(handler.dragLocked)
        assertFalse(handler.virtualLeftPressed)
        assertFalse(handler.virtualRightPressed)
        assertEquals(0, handler.activeButtons)
        assertEquals(listOf(1, 3, 0), sentButtons)
    }

    @Test
    fun mouseAndScrollSensitivityAndStickyModifiersWorkCorrectly() {
        val relEvents = mutableListOf<Pair<Int, Int>>()
        val keyEvents = mutableListOf<Triple<Int, Boolean, Boolean>>() // (scancode, extended, down)
        val handler = TouchInputHandler(
            onMouseAbs = { _, _, _, _ -> },
            onMouseRel = { dx, dy, _, _ -> relEvents.add(dx to dy) },
            onKeyEvent = { sc, _, ext, down -> keyEvents.add(Triple(sc, ext, down)) },
        )
        handler.viewport.setViewSize(1080, 2400)
        handler.viewport.setVideoSize(1920, 1080)

        handler.mouseSensitivity = 2.0f
        handler.setCursorNorm(0.5f, 0.5f)
        val (x2, _) = handler.moveVirtualCursorByPixels(10f, 0f, dtMs = 50L)
        assertEquals(0.5f + (8f * 2.0f) / 1080f, x2, 0.0005f)

        handler.scrollSensitivity = 2.5f
        assertEquals(80, handler.computeWheelDelta(10f, baseScale = 3.2f))
        handler.scrollSensitivity = 0.5f
        assertEquals(16, handler.computeWheelDelta(10f, baseScale = 3.2f))

        // Sticky Ctrl toggled ON -> emits key down
        assertTrue(handler.toggleStickyModifier(TouchInputHandler.StickyModifier.CTRL))
        assertTrue(handler.isModifierActive(TouchInputHandler.StickyModifier.CTRL))
        assertEquals(listOf(Triple(0x1D, false, true)), keyEvents)

        // Combo Ctrl+C while Ctrl is sticky -> does NOT prematurely release Ctrl!
        handler.sendKeyComboRespectingModifiers(
            listOf(Triple(0x1D, 0xA2, false), Triple(0x2E, 0x43, false))
        )
        assertEquals(
            listOf(
                Triple(0x1D, false, true),
                Triple(0x2E, false, true),
                Triple(0x2E, false, false),
            ),
            keyEvents,
        )
        assertTrue(handler.isModifierActive(TouchInputHandler.StickyModifier.CTRL))

        // Clear sticky modifiers -> releases Ctrl cleanly
        handler.clearStickyModifiers()
        assertFalse(handler.isModifierActive(TouchInputHandler.StickyModifier.CTRL))
        assertEquals(Triple(0x1D, false, false), keyEvents.last())
        assertTrue(relEvents.isEmpty())
    }
}
