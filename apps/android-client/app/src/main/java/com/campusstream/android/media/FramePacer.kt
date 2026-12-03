package com.campusstream.android.media

import kotlin.math.ceil

enum class PacingMode(val maxQueueDepth: Int, val catchupRatio: Double) {
    SMOOTH(4, 0.58),
    BALANCED(2, 0.55),
    IMMEDIATE(1, 0.0);

    companion object {
        fun fromString(raw: String?): PacingMode = when (raw?.trim()?.uppercase()) {
            "BALANCED" -> BALANCED
            "IMMEDIATE" -> IMMEDIATE
            else -> SMOOTH
        }
    }
}

/**
 * Pure-Kotlin VSync frame pacer for remote desktop streams.
 *
 * Prevents Wi-Fi/UDP/TCP burst arrivals (2–4 frames decoded within 1–2ms) from being released
 * simultaneously into the display surface during a single display VSync — which otherwise silently
 * overwrites intermediate frames on the GPU consumer while inflating naive decoder FPS counters.
 *
 * Supports Moonlight-style [PacingMode] profiles:
 * - [PacingMode.SMOOTH]: depth 4, catchupRatio 0.58 (zero drops on 3–4 frame Wi-Fi bursts)
 * - [PacingMode.BALANCED]: depth 2, catchupRatio 0.55
 * - [PacingMode.IMMEDIATE]: depth 1, catchupRatio 0.0 (minimum latency)
 */
class FramePacer(
    maxQueueDepth: Int = PacingMode.SMOOTH.maxQueueDepth,
    mode: PacingMode? = null,
) {
    data class QueuedFrame(
        val bufferIndex: Int,
        val decodedAtNs: Long,
    )

    private val queue = ArrayDeque<QueuedFrame>()
    private var lastPresentedVsyncNs: Long = Long.MIN_VALUE

    var pacingMode: PacingMode = mode ?: when (maxQueueDepth) {
        PacingMode.BALANCED.maxQueueDepth -> PacingMode.BALANCED
        PacingMode.IMMEDIATE.maxQueueDepth -> PacingMode.IMMEDIATE
        else -> PacingMode.SMOOTH
    }
        private set

    var maxQueueDepth: Int = (mode?.maxQueueDepth ?: maxQueueDepth).coerceAtLeast(1)
        private set

    var catchupRatio: Double = mode?.catchupRatio ?: pacingMode.catchupRatio
        private set

    var targetFps: Int = 60
        set(value) {
            field = value.coerceIn(15, 120)
        }

    var pacingEnabled: Boolean = true

    var pacingDroppedCount: Long = 0L
        private set

    var releasedCount: Long = 0L
        private set

    val pendingCount: Int
        get() = queue.size

    val targetIntervalNs: Long
        get() = 1_000_000_000L / targetFps.coerceIn(15, 120)

    fun setMode(newMode: PacingMode) {
        pacingMode = newMode
        maxQueueDepth = newMode.maxQueueDepth.coerceAtLeast(1)
        catchupRatio = newMode.catchupRatio
    }

    fun trimToMaxDepth(onDrop: (Int) -> Unit) {
        val cap = maxQueueDepth.coerceAtLeast(1)
        while (queue.size > cap) {
            val dropped = queue.removeFirst()
            pacingDroppedCount++
            onDrop(dropped.bufferIndex)
        }
    }

    fun onDecodedBuffer(
        index: Int,
        nowNs: Long,
        onRender: (Int) -> Unit,
        onDrop: (Int) -> Unit,
    ) {
        if (!pacingEnabled) {
            releasedCount++
            lastPresentedVsyncNs = nowNs
            onRender(index)
            return
        }
        queue.addLast(QueuedFrame(index, nowNs))
        trimToMaxDepth(onDrop)
    }

    fun onVsync(vsyncTimeNs: Long, onRender: (Int) -> Unit): Boolean {
        if (!pacingEnabled || queue.isEmpty()) return false

        val intervalNs = targetIntervalNs
        if (lastPresentedVsyncNs != Long.MIN_VALUE) {
            val elapsed = vsyncTimeNs - lastPresentedVsyncNs
            val ratio = if (queue.size >= maxQueueDepth) catchupRatio else 0.72
            val minElapsed = (intervalNs * ratio).toLong()
            if (elapsed in 0L until minElapsed) {
                return false
            }
        }

        val frame = queue.removeFirst()
        lastPresentedVsyncNs = vsyncTimeNs
        releasedCount++
        onRender(frame.bufferIndex)
        return true
    }

    fun drainImmediate(nowNs: Long, onRender: (Int) -> Unit, onDrop: (Int) -> Unit) {
        if (queue.isEmpty()) return
        while (queue.size > 1) {
            val stale = queue.removeFirst()
            pacingDroppedCount++
            onDrop(stale.bufferIndex)
        }
        val latest = queue.removeFirst()
        lastPresentedVsyncNs = nowNs
        releasedCount++
        onRender(latest.bufferIndex)
    }

    fun clear(onDrop: (Int) -> Unit) {
        while (queue.isNotEmpty()) {
            onDrop(queue.removeFirst().bufferIndex)
        }
        lastPresentedVsyncNs = Long.MIN_VALUE
    }

    fun resetStats() {
        pacingDroppedCount = 0L
        releasedCount = 0L
        lastPresentedVsyncNs = Long.MIN_VALUE
    }
}

/**
 * Thread-safe display draw tracker fed strictly from actual compositor updates
 * (`TextureView.SurfaceTextureListener.onSurfaceTextureUpdated`), guaranteeing honest display FPS
 * and p95/max inter-frame interval reporting.
 */
class SurfaceDrawMetrics {
    data class DrawSnapshot(
        val displayedCount: Int,
        val p95IntervalMs: Float,
        val maxIntervalMs: Float,
    )

    private val lock = Any()
    private var lastDrawNs: Long = 0L
    private var windowDrawCount: Int = 0
    private val windowIntervalsMs = ArrayList<Float>(128)

    fun onFrameDrawn(nowNs: Long = System.nanoTime()) {
        synchronized(lock) {
            windowDrawCount++
            if (lastDrawNs > 0L && nowNs > lastDrawNs) {
                val dtMs = (nowNs - lastDrawNs) / 1_000_000f
                if (dtMs in 0.5f..2000f) {
                    windowIntervalsMs.add(dtMs)
                }
            }
            lastDrawNs = nowNs
        }
    }

    fun consumeWindowSnapshot(): DrawSnapshot {
        val count: Int
        val samples: FloatArray
        synchronized(lock) {
            count = windowDrawCount
            windowDrawCount = 0
            samples = windowIntervalsMs.toFloatArray()
            windowIntervalsMs.clear()
        }
        if (samples.isEmpty()) {
            return DrawSnapshot(displayedCount = count, p95IntervalMs = 0f, maxIntervalMs = 0f)
        }
        samples.sort()
        val p95Idx = (ceil(samples.size * 0.95).toInt() - 1).coerceIn(0, samples.lastIndex)
        return DrawSnapshot(
            displayedCount = count,
            p95IntervalMs = samples[p95Idx],
            maxIntervalMs = samples[samples.lastIndex],
        )
    }

    fun reset() {
        synchronized(lock) {
            lastDrawNs = 0L
            windowDrawCount = 0
            windowIntervalsMs.clear()
        }
    }
}
