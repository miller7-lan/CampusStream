package com.campusstream.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ViewportTransformTest {

    @Test
    fun portraitPhoneFits16By9VideoCenteredAndMapsExactNormCoords() {
        val vp = ViewportTransform()
        vp.setViewSize(1080, 2400)
        vp.setVideoSize(1920, 1080)

        assertFalse(vp.isZoomed)
        assertEquals(1080f, vp.scaledWidth, 0.01f)
        assertEquals(607.5f, vp.scaledHeight, 0.01f)
        assertEquals(0f, vp.drawLeft, 0.01f)
        assertEquals(896.25f, vp.drawTop, 0.01f)

        val (cx, cy) = vp.mapViewToNorm(540f, 1200f)
        assertEquals(0.5f, cx, 0.001f)
        assertEquals(0.5f, cy, 0.001f)

        val (tx, ty) = vp.mapViewToNorm(0f, 896.25f)
        assertEquals(0f, tx, 0.001f)
        assertEquals(0f, ty, 0.001f)

        // Clamping inside letterbox bars
        val (bx, by) = vp.mapViewToNorm(540f, 200f)
        assertEquals(0.5f, bx, 0.001f)
        assertEquals(0f, by, 0.001f)
    }

    @Test
    fun zoomPreservesFocalPointAndClampsPanAndTouchMapping() {
        val vp = ViewportTransform()
        vp.setViewSize(1080, 2400)
        vp.setVideoSize(1920, 1080)

        val focusX = 270f // 0.25 across horizontally
        val focusY = 1200f // 0.50 vertically (middle of centered video)
        val before = vp.mapViewToNorm(focusX, focusY)
        assertEquals(0.25f, before.first, 0.001f)
        assertEquals(0.50f, before.second, 0.001f)

        vp.zoomAndPan(scaleFactor = 3.0f, focusX = focusX, focusY = focusY, panDx = 0f, panDy = 0f)
        assertTrue(vp.isZoomed)
        assertEquals(3.0f, vp.zoomScale, 0.001f)

        val after = vp.mapViewToNorm(focusX, focusY)
        assertEquals(before.first, after.first, 0.002f)
        assertEquals(before.second, after.second, 0.002f)

        // Pan aggressively to top-left corner -> should clamp cleanly without overscroll
        vp.zoomAndPan(scaleFactor = 1.0f, focusX = 540f, focusY = 1200f, panDx = 99999f, panDy = 99999f)
        assertEquals(0f, vp.drawLeft, 0.01f)
        assertEquals(0f, vp.maxPanY, 0.01f) // 1822.5 < 2400 -> vertical stays centered

        val (tlX, tlY) = vp.mapViewToNorm(0f, vp.drawTop)
        assertEquals(0f, tlX, 0.001f)
        assertEquals(0f, tlY, 0.001f)

        // Pan aggressively bottom-right
        vp.zoomAndPan(scaleFactor = 1.0f, focusX = 540f, focusY = 1200f, panDx = -99999f, panDy = -99999f)
        assertEquals(1080f, vp.drawLeft + vp.scaledWidth, 0.01f)
        val (brX, brY) = vp.mapViewToNorm(1080f, vp.drawTop + vp.scaledHeight)
        assertEquals(1f, brX, 0.001f)
        assertEquals(1f, brY, 0.001f)
    }

    @Test
    fun landscapeZoom5xPanAllFourCornersAndSnapReset() {
        val vp = ViewportTransform()
        vp.setViewSize(2400, 1080)
        vp.setVideoSize(1920, 1080)

        // Fit-height 16:9 inside wider 2400x1080 landscape view
        assertEquals(1920f, vp.scaledWidth, 0.01f)
        assertEquals(1080f, vp.scaledHeight, 0.01f)

        vp.zoomAndPan(scaleFactor = 8.0f, focusX = 1200f, focusY = 540f)
        assertEquals(5.0f, vp.zoomScale, 0.001f)
        assertEquals(9600f, vp.scaledWidth, 0.01f)
        assertEquals(5400f, vp.scaledHeight, 0.01f)

        val tex = vp.textureTransformValues()
        assertEquals(4, tex.size)
        assertEquals(9600f / 2400f, tex[0], 0.001f)
        assertEquals(5400f / 1080f, tex[1], 0.001f)

        vp.zoomAndPan(scaleFactor = 0.205f, focusX = 1200f, focusY = 540f)
        assertTrue(vp.zoomScale < 1.04f)
        vp.snapIfNearOne()
        assertFalse(vp.isZoomed)
        assertEquals(1.0f, vp.zoomScale, 0.001f)
        assertEquals(0f, vp.panX, 0.001f)
        assertEquals(0f, vp.panY, 0.001f)
    }

    @Test
    fun mapNormToViewRoundTripsAt1xAndZoomedStates() {
        val vp = ViewportTransform()
        vp.setViewSize(1080, 2400)
        vp.setVideoSize(1920, 1080)

        val (vx1, vy1) = vp.mapNormToView(0.25f, 0.75f)
        val (nx1, ny1) = vp.mapViewToNorm(vx1, vy1)
        assertEquals(0.25f, nx1, 0.001f)
        assertEquals(0.75f, ny1, 0.001f)

        vp.zoomAndPan(scaleFactor = 3.5f, focusX = 320f, focusY = 1200f, panDx = -90f, panDy = 45f)
        val (vx2, vy2) = vp.mapNormToView(0.42f, 0.63f)
        val (nx2, ny2) = vp.mapViewToNorm(vx2, vy2)
        assertEquals(0.42f, nx2, 0.001f)
        assertEquals(0.63f, ny2, 0.001f)
    }

    @Test
    fun setZoomAroundPointAndAutoFollowPanKeepCursorVisible() {
        val vp = ViewportTransform()
        vp.setViewSize(1920, 1080)
        vp.setVideoSize(1920, 1080)

        vp.setZoomAroundPoint(2.5f, 960f, 540f)
        assertEquals(2.5f, vp.zoomScale, 0.001f)

        // Move target point near far-right corner (0.98, 0.95) -> auto-follow should pan to reveal it
        assertTrue(vp.panToKeepPointVisible(0.98f, 0.95f, marginRatio = 0.08f))
        val (vx, vy) = vp.mapNormToView(0.98f, 0.95f)
        assertTrue("Expected vx inside viewport, got $vx", vx in 0f..1920f)
        assertTrue("Expected vy inside viewport, got $vy", vy in 0f..1080f)
    }
}
