package com.campusstream.android.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.SystemClock
import android.util.AttributeSet
import android.view.View

/**
 * Lightweight hardware-accelerated overlay rendering the visible virtual mouse cursor
 * and brief left/right click ripples in screen space without altering the video stream.
 */
class VirtualCursorOverlayView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0,
) : View(context, attrs, defStyleAttr) {

    init {
        isClickable = false
        isFocusable = false
    }

    private val density = resources.displayMetrics.density

    private var cursorX = -1f
    private var cursorY = -1f
    private var cursorVisible = false
    private var leftHeld = false

    private var pulseStartMs = 0L
    private var pulseColor = Color.parseColor("#38BDF8")
    private val pulseDurationMs = 190L

    private val arrowPath = Path()

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#0F172A")
        style = Paint.Style.STROKE
        strokeWidth = 2.0f * density
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
    }

    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        style = Paint.Style.FILL
    }

    private val holdRingPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#38BDF8")
        style = Paint.Style.STROKE
        strokeWidth = 2.2f * density
    }

    private val pulsePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2.0f * density
    }

    fun updateCursor(viewX: Float, viewY: Float, visible: Boolean, held: Boolean) {
        cursorX = viewX
        cursorY = viewY
        cursorVisible = visible
        leftHeld = held
        invalidate()
    }

    fun triggerClickPulse(isRight: Boolean) {
        pulseStartMs = SystemClock.uptimeMillis()
        pulseColor = Color.parseColor(if (isRight) "#FBBF24" else "#38BDF8")
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (!cursorVisible || cursorX < -50f || cursorY < -50f) return

        val now = SystemClock.uptimeMillis()
        val elapsed = now - pulseStartMs
        if (pulseStartMs > 0L && elapsed in 0..pulseDurationMs) {
            val t = elapsed.toFloat() / pulseDurationMs.toFloat()
            val radius = (6f + 18f * t) * density
            pulsePaint.color = pulseColor
            pulsePaint.alpha = ((1f - t) * 230f).toInt().coerceIn(0, 255)
            canvas.drawCircle(cursorX, cursorY, radius, pulsePaint)
            postInvalidateOnAnimation()
        }

        if (leftHeld) {
            canvas.drawCircle(cursorX, cursorY, 10f * density, holdRingPaint)
        }

        val s = 18f * density
        arrowPath.reset()
        arrowPath.moveTo(cursorX, cursorY)
        arrowPath.lineTo(cursorX, cursorY + s)
        arrowPath.lineTo(cursorX + s * 0.28f, cursorY + s * 0.72f)
        arrowPath.lineTo(cursorX + s * 0.46f, cursorY + s * 1.06f)
        arrowPath.lineTo(cursorX + s * 0.60f, cursorY + s * 0.99f)
        arrowPath.lineTo(cursorX + s * 0.42f, cursorY + s * 0.65f)
        arrowPath.lineTo(cursorX + s * 0.74f, cursorY + s * 0.65f)
        arrowPath.close()

        canvas.drawPath(arrowPath, fillPaint)
        canvas.drawPath(arrowPath, strokePaint)
    }
}
