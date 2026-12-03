package com.campusstream.android.input

import kotlin.math.max
import kotlin.math.min

/**
 * Pure-Kotlin viewport transformation holding 1x-5x zoom scale, pan offsets,
 * aspect-ratio letterbox centering, and view-to-normalized-desktop coordinate mapping.
 */
class ViewportTransform(
    val minZoom: Float = 1.0f,
    val maxZoom: Float = 5.0f,
) {
    var viewWidth: Int = 1920
        private set
    var viewHeight: Int = 1080
        private set
    var videoWidth: Int = 1920
        private set
    var videoHeight: Int = 1080
        private set

    var zoomScale: Float = 1.0f
        private set
    var panX: Float = 0.0f
        private set
    var panY: Float = 0.0f
        private set

    val isZoomed: Boolean
        get() = zoomScale > 1.02f

    val baseScale: Float
        get() {
            val cw = viewWidth.coerceAtLeast(1).toFloat()
            val ch = viewHeight.coerceAtLeast(1).toFloat()
            val vw = videoWidth.coerceAtLeast(1).toFloat()
            val vh = videoHeight.coerceAtLeast(1).toFloat()
            return min(cw / vw, ch / vh)
        }

    val scaledWidth: Float
        get() = videoWidth.coerceAtLeast(1).toFloat() * baseScale * zoomScale

    val scaledHeight: Float
        get() = videoHeight.coerceAtLeast(1).toFloat() * baseScale * zoomScale

    val drawLeft: Float
        get() = viewWidth.coerceAtLeast(1).toFloat() / 2f + panX - scaledWidth / 2f

    val drawTop: Float
        get() = viewHeight.coerceAtLeast(1).toFloat() / 2f + panY - scaledHeight / 2f

    val maxPanX: Float
        get() = max(0f, (scaledWidth - viewWidth.coerceAtLeast(1).toFloat()) / 2f)

    val maxPanY: Float
        get() = max(0f, (scaledHeight - viewHeight.coerceAtLeast(1).toFloat()) / 2f)

    fun setViewSize(width: Int, height: Int) {
        viewWidth = width.coerceAtLeast(1)
        viewHeight = height.coerceAtLeast(1)
        clamp()
    }

    fun setVideoSize(width: Int, height: Int) {
        videoWidth = width.coerceAtLeast(1)
        videoHeight = height.coerceAtLeast(1)
        clamp()
    }

    fun zoomAndPan(
        scaleFactor: Float,
        focusX: Float,
        focusY: Float,
        panDx: Float = 0f,
        panDy: Float = 0f,
    ) {
        val oldW = scaledWidth.coerceAtLeast(1f)
        val oldH = scaledHeight.coerceAtLeast(1f)
        val vxNorm = (focusX - drawLeft) / oldW
        val vyNorm = (focusY - drawTop) / oldH

        val safeFactor = if (scaleFactor.isFinite() && scaleFactor > 0f) scaleFactor else 1f
        zoomScale = (zoomScale * safeFactor).coerceIn(minZoom, maxZoom)

        val newW = scaledWidth.coerceAtLeast(1f)
        val newH = scaledHeight.coerceAtLeast(1f)
        val cw = viewWidth.coerceAtLeast(1).toFloat()
        val ch = viewHeight.coerceAtLeast(1).toFloat()

        val newLeft = focusX + panDx - vxNorm * newW
        val newTop = focusY + panDy - vyNorm * newH
        panX = newLeft + newW / 2f - cw / 2f
        panY = newTop + newH / 2f - ch / 2f
        clamp()
    }

    fun setZoomAroundPoint(targetZoom: Float, focusX: Float, focusY: Float) {
        val clampedTarget = targetZoom.coerceIn(minZoom, maxZoom)
        if (clampedTarget <= 1.01f) {
            reset()
            return
        }
        val factor = clampedTarget / zoomScale.coerceAtLeast(0.01f)
        zoomAndPan(scaleFactor = factor, focusX = focusX, focusY = focusY)
    }

    fun panToKeepPointVisible(xNorm: Float, yNorm: Float, marginRatio: Float = 0.08f): Boolean {
        if (!isZoomed) return false
        val cw = viewWidth.coerceAtLeast(1).toFloat()
        val ch = viewHeight.coerceAtLeast(1).toFloat()
        val (vx, vy) = mapNormToView(xNorm, yNorm)
        val marginX = cw * marginRatio.coerceIn(0f, 0.3f)
        val marginY = ch * marginRatio.coerceIn(0f, 0.3f)
        val shiftX = when {
            vx < marginX -> marginX - vx
            vx > cw - marginX -> (cw - marginX) - vx
            else -> 0f
        }
        val shiftY = when {
            vy < marginY -> marginY - vy
            vy > ch - marginY -> (ch - marginY) - vy
            else -> 0f
        }
        if (shiftX == 0f && shiftY == 0f) return false
        val oldPanX = panX
        val oldPanY = panY
        panX += shiftX
        panY += shiftY
        clamp()
        return panX != oldPanX || panY != oldPanY
    }

    fun snapIfNearOne() {
        if (zoomScale < 1.04f) {
            reset()
        }
    }

    fun reset() {
        zoomScale = minZoom
        panX = 0f
        panY = 0f
    }

    fun clamp() {
        zoomScale = zoomScale.coerceIn(minZoom, maxZoom)
        val mx = maxPanX
        val my = maxPanY
        panX = panX.coerceIn(-mx, mx)
        panY = panY.coerceIn(-my, my)
    }

    fun mapViewToNorm(x: Float, y: Float): Pair<Float, Float> {
        val sw = scaledWidth.coerceAtLeast(1f)
        val sh = scaledHeight.coerceAtLeast(1f)
        val xn = ((x - drawLeft) / sw).coerceIn(0f, 1f)
        val yn = ((y - drawTop) / sh).coerceIn(0f, 1f)
        return xn to yn
    }

    fun mapNormToView(xNorm: Float, yNorm: Float): Pair<Float, Float> {
        val vx = drawLeft + xNorm.coerceIn(0f, 1f) * scaledWidth
        val vy = drawTop + yNorm.coerceIn(0f, 1f) * scaledHeight
        return vx to vy
    }

    /**
     * Returns [scaleX, scaleY, translateX, translateY] for android.graphics.Matrix
     * mapping a TextureView (0..viewWidth, 0..viewHeight) to the scaled/panned video rect.
     */
    fun textureTransformValues(): FloatArray {
        val cw = viewWidth.coerceAtLeast(1).toFloat()
        val ch = viewHeight.coerceAtLeast(1).toFloat()
        return floatArrayOf(
            scaledWidth / cw,
            scaledHeight / ch,
            drawLeft,
            drawTop,
        )
    }
}
