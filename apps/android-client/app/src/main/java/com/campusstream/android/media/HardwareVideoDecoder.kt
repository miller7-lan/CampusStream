package com.campusstream.android.media

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.view.Choreographer
import android.view.Surface
import com.campusstream.android.protocol.CrPacket
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Asynchronous MediaCodec H.264/HEVC decoder running on a dedicated high-priority HandlerThread
 * paired with Choreographer VSync frame pacing and strict frame-continuity protection.
 */
class HardwareVideoDecoder(
    private val onNeedIdr: () -> Unit,
    private val onVideoSizeChanged: (width: Int, height: Int) -> Unit,
    private val onContinuityBreak: (() -> Unit)? = null,
    private val onFrameRendered: ((renderTimeNs: Long) -> Unit)? = null,
) {
    private val alive = AtomicBoolean(true)
    private val continuityGuard = FrameContinuityGuard()
    private val decodedWindowCounter = AtomicInteger(0)
    private val presentedWindowCounter = AtomicInteger(0)
    private val totalRenderedCounter = AtomicLong(0L)
    private val framePacer = FramePacer(mode = PacingMode.SMOOTH)

    @Volatile
    var currentCodec: String = "h264"
        private set

    @Volatile
    var pacingEnabled: Boolean = true
        private set

    @Volatile
    var pacingMode: PacingMode = PacingMode.SMOOTH
        private set

    private val codecThread = HandlerThread("CampusVideoCodec", Process.THREAD_PRIORITY_URGENT_DISPLAY).apply {
        start()
    }
    private val codecHandler = Handler(codecThread.looper)

    // Accessed strictly on codecHandler thread
    private var surface: Surface? = null
    private var codec: MediaCodec? = null
    private var codecChoreographer: Choreographer? = null
    private var vsyncScheduled = false
    private var configuredMime: String? = null
    private var configuredWidth = 0
    private var configuredHeight = 0
    private var configuredFps = 0
    private var flushBeforeNextKeyframe = false
    private var queueOverflowed = false
    private var lastPtsUs = 0L
    private val availableInputIndices = ArrayDeque<Int>()
    private val pendingPackets = ArrayDeque<CrPacket.Video>()

    private val vsyncCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNs: Long) {
            vsyncScheduled = false
            val mc = codec
            if (!alive.get() || mc == null || surface == null || !framePacer.pacingEnabled) {
                return
            }
            framePacer.onVsync(frameTimeNs) { idx ->
                releaseBufferNow(mc, idx, render = true)
            }
            if (alive.get() && codec != null && surface != null && framePacer.pacingEnabled) {
                ensureVsyncScheduled()
            }
        }
    }

    val droppedFrames: Long
        get() = continuityGuard.discontinuityCount

    val pacingDroppedFrames: Long
        get() = framePacer.pacingDroppedCount

    val totalRenderedFrames: Long
        get() = totalRenderedCounter.get()

    fun consumeDecodedFrames(): Int = decodedWindowCounter.getAndSet(0)

    fun consumeRenderedFrames(): Int = presentedWindowCounter.getAndSet(0)

    fun setPacingMode(mode: PacingMode) {
        pacingMode = mode
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            framePacer.setMode(mode)
            val mc = codec
            if (mc != null) {
                framePacer.trimToMaxDepth { idx -> releaseBufferNow(mc, idx, render = false) }
            }
            if (framePacer.pacingEnabled && mc != null && surface != null) {
                ensureVsyncScheduled()
            }
        }
    }

    fun setPacingEnabled(enabled: Boolean) {
        pacingEnabled = enabled
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            framePacer.pacingEnabled = enabled
            if (!enabled) {
                stopVsyncLocked()
                val mc = codec
                if (mc != null) {
                    framePacer.drainImmediate(
                        nowNs = System.nanoTime(),
                        onRender = { idx -> releaseBufferNow(mc, idx, render = true) },
                        onDrop = { idx -> releaseBufferNow(mc, idx, render = false) },
                    )
                } else {
                    framePacer.clear {}
                }
            } else if (codec != null && surface != null) {
                ensureVsyncScheduled()
            }
        }
    }

    fun setSurface(newSurface: Surface?) {
        if (!alive.get()) return
        runOnCodecThreadSync {
            if (surface === newSurface) return@runOnCodecThreadSync
            surface = newSurface
            releaseCodecOnly()
            continuityGuard.markBroken()
            flushBeforeNextKeyframe = true
            if (newSurface != null && pendingPackets.isNotEmpty()) {
                drainPendingInputs()
            } else if (newSurface != null) {
                onNeedIdr()
            }
        }
    }

    fun enqueue(pkt: CrPacket.Video) {
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            onPacketOnCodecThread(pkt)
        }
    }

    private fun releaseBufferNow(mc: MediaCodec, index: Int, render: Boolean) {
        try {
            mc.releaseOutputBuffer(index, render)
            if (render) {
                presentedWindowCounter.incrementAndGet()
                totalRenderedCounter.incrementAndGet()
            }
        } catch (_: Exception) {
        }
    }

    private fun ensureVsyncScheduled() {
        if (vsyncScheduled || !alive.get() || codec == null || surface == null || !framePacer.pacingEnabled) {
            return
        }
        val ch = try {
            codecChoreographer ?: Choreographer.getInstance().also { codecChoreographer = it }
        } catch (_: Exception) {
            null
        } ?: return
        vsyncScheduled = true
        ch.postFrameCallback(vsyncCallback)
    }

    private fun stopVsyncLocked() {
        vsyncScheduled = false
        try {
            codecChoreographer?.removeFrameCallback(vsyncCallback)
        } catch (_: Exception) {
        }
    }

    private fun clearPacedBuffers(mc: MediaCodec?) {
        stopVsyncLocked()
        framePacer.clear { idx ->
            if (mc != null) {
                releaseBufferNow(mc, idx, render = false)
            }
        }
    }

    private fun onPacketOnCodecThread(pkt: CrPacket.Video) {
        if (surface == null) return

        if (pkt.isKeyframe) {
            val iter = pendingPackets.iterator()
            while (iter.hasNext()) {
                if (!iter.next().isKeyframe) iter.remove()
            }
            queueOverflowed = false
            pendingPackets.addLast(pkt)
            drainPendingInputs()
            return
        }

        if (queueOverflowed) return

        if (pendingPackets.size >= MAX_PENDING_PACKETS) {
            pendingPackets.clear()
            queueOverflowed = true
            markBreakAndFlush()
            onNeedIdr()
            return
        }

        pendingPackets.addLast(pkt)
        drainPendingInputs()
    }

    private fun drainPendingInputs() {
        while (pendingPackets.isNotEmpty()) {
            val targetSurface = surface
            if (targetSurface == null || !targetSurface.isValid) return

            val pkt = pendingPackets.first()
            val isHevc = pkt.codec == "hevc"
            val mime = if (isHevc) MediaFormat.MIMETYPE_VIDEO_HEVC else MediaFormat.MIMETYPE_VIDEO_AVC
            val w = pkt.width.coerceAtLeast(64)
            val h = pkt.height.coerceAtLeast(64)
            val fps = pkt.fps.coerceIn(30, 120)
            currentCodec = pkt.codec

            val needsConfigure =
                codec == null || mime != configuredMime || w != configuredWidth || h != configuredHeight

            if (needsConfigure) {
                if (!pkt.isKeyframe) {
                    pendingPackets.removeFirst()
                    if (continuityGuard.accept(pkt.seq, false) == ContinuityDecision.DROP_NEED_IDR) {
                        onContinuityBreak?.invoke()
                    }
                    onNeedIdr()
                    continue
                }
                if (!configureCodecAsync(mime, w, h, fps, targetSurface, pkt.payload, isHevc)) {
                    pendingPackets.removeFirst()
                    markBreakAndFlush()
                    onNeedIdr()
                    continue
                }
                flushBeforeNextKeyframe = false
                if (availableInputIndices.isEmpty()) return
            } else if (flushBeforeNextKeyframe) {
                if (!pkt.isKeyframe) {
                    pendingPackets.removeFirst()
                    continuityGuard.markBroken()
                    onNeedIdr()
                    continue
                }
                if (!flushAndRestartCodec(mime, w, h, fps, targetSurface, pkt.payload, isHevc)) {
                    pendingPackets.removeFirst()
                    markBreakAndFlush()
                    onNeedIdr()
                    continue
                }
                flushBeforeNextKeyframe = false
            }

            if (availableInputIndices.isEmpty()) return

            val nextPkt = pendingPackets.removeFirst()
            val decision = continuityGuard.accept(nextPkt.seq, nextPkt.isKeyframe)
            if (decision == ContinuityDecision.DROP_NEED_IDR) {
                markBreakAndFlush()
                onNeedIdr()
                continue
            }

            val mc = codec ?: return
            if (nextPkt.fps > 0 && nextPkt.fps != configuredFps) {
                configuredFps = nextPkt.fps
                framePacer.targetFps = nextPkt.fps
                applySurfaceFrameRate(targetSurface, nextPkt.fps)
            }

            val inIdx = availableInputIndices.removeFirst()
            try {
                val buf = mc.getInputBuffer(inIdx)
                if (buf == null || buf.capacity() < nextPkt.payload.size) {
                    try { mc.queueInputBuffer(inIdx, 0, 0, 0L, 0) } catch (_: Exception) {}
                    markBreakAndFlush()
                    onNeedIdr()
                    continue
                }
                buf.clear()
                buf.put(nextPkt.payload)
                val flags = if (nextPkt.isKeyframe) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                val rawPtsUs = if (nextPkt.tCapUs > 0L) nextPkt.tCapUs else (System.nanoTime() / 1000L)
                val ptsUs = maxOf(lastPtsUs + 1L, rawPtsUs)
                lastPtsUs = ptsUs
                mc.queueInputBuffer(inIdx, 0, nextPkt.payload.size, ptsUs, flags)
            } catch (_: Exception) {
                releaseCodecOnly()
                continuityGuard.markBroken()
                flushBeforeNextKeyframe = true
                onContinuityBreak?.invoke()
                onNeedIdr()
            }
        }
    }

    private fun markBreakAndFlush() {
        val wasWaiting = continuityGuard.waitingForKeyframe
        continuityGuard.markBroken()
        flushBeforeNextKeyframe = true
        val mc = codec
        if (mc != null) {
            clearPacedBuffers(mc)
            availableInputIndices.clear()
            try {
                mc.flush()
                mc.start()
                if (framePacer.pacingEnabled) ensureVsyncScheduled()
            } catch (_: Exception) {
                releaseCodecOnly()
            }
        }
        if (!wasWaiting) {
            onContinuityBreak?.invoke()
        }
    }

    private fun flushAndRestartCodec(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): Boolean {
        val mc = codec ?: return configureCodecAsync(mime, width, height, fps, targetSurface, keyframePayload, isHevc)
        clearPacedBuffers(mc)
        availableInputIndices.clear()
        return try {
            mc.flush()
            mc.start()
            if (framePacer.pacingEnabled) ensureVsyncScheduled()
            true
        } catch (_: Exception) {
            configureCodecAsync(mime, width, height, fps, targetSurface, keyframePayload, isHevc)
        }
    }

    private fun buildDecoderFormat(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        keyframePayload: ByteArray,
        isHevc: Boolean,
        aggressiveLowLatency: Boolean,
    ): MediaFormat {
        val format = MediaFormat.createVideoFormat(mime, width, height)
        format.setInteger(MediaFormat.KEY_PRIORITY, 0)
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps)
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, maxOf(width * height, 4 * 1024 * 1024))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
        }
        if (aggressiveLowLatency) {
            format.setInteger(MediaFormat.KEY_OPERATING_RATE, maxOf(fps * 2, 120))
            // Qualcomm / MediaTek / HiSilicon / generic SoC zero-reorder decode hints
            format.setInteger("vendor.qti-ext-dec-low-latency.enable", 1)
            format.setInteger("vendor.rtc-ext-dec-low-latency.enable", 1)
            format.setInteger("vendor.low-latency.enable", 1)
            format.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req", 1)
        }
        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(keyframePayload, isHevc)
        if (csd0 != null) {
            format.setByteBuffer("csd-0", ByteBuffer.wrap(csd0))
        }
        if (csd1 != null) {
            format.setByteBuffer("csd-1", ByteBuffer.wrap(csd1))
        }
        return format
    }

    private fun configureSingleAttempt(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
        aggressiveLowLatency: Boolean,
    ): Boolean {
        var mc: MediaCodec? = null
        return try {
            mc = MediaCodec.createDecoderByType(mime)
            val format = buildDecoderFormat(
                mime = mime,
                width = width,
                height = height,
                fps = fps,
                keyframePayload = keyframePayload,
                isHevc = isHevc,
                aggressiveLowLatency = aggressiveLowLatency,
            )
            mc.setCallback(
                object : MediaCodec.Callback() {
                    override fun onInputBufferAvailable(cbCodec: MediaCodec, index: Int) {
                        if (!alive.get() || cbCodec !== codec) return
                        availableInputIndices.addLast(index)
                        drainPendingInputs()
                    }

                    override fun onOutputBufferAvailable(
                        cbCodec: MediaCodec,
                        index: Int,
                        info: MediaCodec.BufferInfo,
                    ) {
                        if (!alive.get() || cbCodec !== codec) return
                        decodedWindowCounter.incrementAndGet()
                        framePacer.targetFps = configuredFps.coerceIn(30, 120)
                        framePacer.onDecodedBuffer(
                            index = index,
                            nowNs = System.nanoTime(),
                            onRender = { idx -> releaseBufferNow(cbCodec, idx, render = true) },
                            onDrop = { idx -> releaseBufferNow(cbCodec, idx, render = false) },
                        )
                        if (framePacer.pacingEnabled) {
                            ensureVsyncScheduled()
                        }
                    }

                    override fun onError(cbCodec: MediaCodec, e: MediaCodec.CodecException) {
                        if (!alive.get() || cbCodec !== codec) return
                        releaseCodecOnly()
                        continuityGuard.markBroken()
                        flushBeforeNextKeyframe = true
                        onContinuityBreak?.invoke()
                        onNeedIdr()
                    }

                    override fun onOutputFormatChanged(cbCodec: MediaCodec, formatOut: MediaFormat) {
                        if (!alive.get() || cbCodec !== codec) return
                        try {
                            val cw = formatOut.getInteger(MediaFormat.KEY_WIDTH)
                            val ch = formatOut.getInteger(MediaFormat.KEY_HEIGHT)
                            if (cw > 0 && ch > 0 && (cw != configuredWidth || ch != configuredHeight)) {
                                configuredWidth = cw
                                configuredHeight = ch
                                onVideoSizeChanged(cw, ch)
                            }
                        } catch (_: Exception) {
                        }
                    }
                },
                codecHandler,
            )
            mc.configure(format, targetSurface, null, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && onFrameRendered != null) {
                try {
                    mc.setOnFrameRenderedListener(
                        { cbCodec, _, nanoTime ->
                            if (!alive.get() || cbCodec !== codec) return@setOnFrameRenderedListener
                            val tsNs = if (nanoTime > 0L) nanoTime else System.nanoTime()
                            onFrameRendered.invoke(tsNs)
                        },
                        codecHandler,
                    )
                } catch (_: Throwable) {
                }
            }
            applySurfaceFrameRate(targetSurface, fps)
            codec = mc
            configuredMime = mime
            configuredWidth = width
            configuredHeight = height
            configuredFps = fps
            framePacer.targetFps = fps
            lastPtsUs = 0L
            mc.start()
            if (framePacer.pacingEnabled) {
                ensureVsyncScheduled()
            }
            onVideoSizeChanged(width, height)
            true
        } catch (_: Exception) {
            if (codec === mc) {
                codec = null
            }
            try { mc?.stop() } catch (_: Exception) {}
            try { mc?.release() } catch (_: Exception) {}
            false
        }
    }

    private fun configureCodecAsync(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): Boolean {
        releaseCodecOnly()
        if (configureSingleAttempt(mime, width, height, fps, targetSurface, keyframePayload, isHevc, true)) {
            return true
        }
        return configureSingleAttempt(mime, width, height, fps, targetSurface, keyframePayload, isHevc, false)
    }

    private fun applySurfaceFrameRate(targetSurface: Surface, fps: Int) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && targetSurface.isValid) {
            try {
                targetSurface.setFrameRate(
                    fps.toFloat().coerceIn(30f, 120f),
                    Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                )
            } catch (_: Exception) {
            }
        }
    }

    private fun releaseCodecOnly() {
        val mc = codec
        clearPacedBuffers(mc)
        codec = null
        configuredMime = null
        configuredWidth = 0
        configuredHeight = 0
        configuredFps = 0
        availableInputIndices.clear()
        try { mc?.stop() } catch (_: Exception) {}
        try { mc?.release() } catch (_: Exception) {}
    }

    private fun runOnCodecThreadSync(action: () -> Unit) {
        if (Thread.currentThread() === codecThread) {
            action()
            return
        }
        if (!codecThread.isAlive) return
        val latch = CountDownLatch(1)
        val posted = codecHandler.post {
            try {
                action()
            } finally {
                latch.countDown()
            }
        }
        if (posted) {
            try {
                latch.await(1500, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
            }
        }
    }

    fun release() {
        if (!alive.getAndSet(false)) return
        runOnCodecThreadSync {
            surface = null
            pendingPackets.clear()
            continuityGuard.reset()
            releaseCodecOnly()
        }
        codecThread.quitSafely()
    }

    companion object {
        private const val MAX_PENDING_PACKETS = 32
    }
}
