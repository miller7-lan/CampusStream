package com.campusstream.android.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.ceil

class FramePacerTest {

    private data class SimResult(
        val releasedCount: Int,
        val droppedCount: Int,
        val effectiveVsyncFps: Double,
        val p95IntervalMs: Double,
    )

    private fun buildWifiJitterArrivalsNs(totalFrames: Int = 300): LongArray {
        // Deterministic 5-second @ 60fps Wi-Fi TCP arrival trace (15 frames per 250ms):
        // Models realistic campus Wi-Fi stalls (34–51ms air-time waits) followed by 2–3 frame ACK bursts.
        val baseCycleOffsetsMs = longArrayOf(
            0L, 17L, 51L, 52L, 67L,
            118L, 119L, 120L, 134L, 168L,
            169L, 184L, 218L, 219L, 234L,
        )
        val out = LongArray(totalFrames)
        for (i in 0 until totalFrames) {
            val cycle = i / baseCycleOffsetsMs.size
            val slot = i % baseCycleOffsetsMs.size
            val tMs = cycle * 250L + baseCycleOffsetsMs[slot]
            out[i] = tMs * 1_000_000L + (i % 3) * 200_000L
        }
        return out
    }

    private fun simulateDisplay(arrivalsNs: LongArray, displayHz: Int, paced: Boolean): SimResult {
        val pacer = FramePacer(maxQueueDepth = 2).apply {
            targetFps = 60
            pacingEnabled = paced
        }
        val vsyncStepNs = (1_000_000_000.0 / displayHz).toLong()
        val endTimeNs = arrivalsNs.last() + 50_000_000L

        var frameIdx = 0
        var vsyncIdx = 0L
        val presentedVsyncIndices = HashSet<Long>()
        val displayedTimesNs = ArrayList<Long>(arrivalsNs.size)
        val releasedBuffers = HashSet<Int>()
        val droppedBuffers = HashSet<Int>()

        while (true) {
            val nextArrivalNs = if (frameIdx < arrivalsNs.size) arrivalsNs[frameIdx] else Long.MAX_VALUE
            val nextVsyncNs = vsyncIdx * vsyncStepNs
            if (frameIdx >= arrivalsNs.size && (pacer.pendingCount == 0 || nextVsyncNs > endTimeNs)) {
                break
            }

            if (nextArrivalNs <= nextVsyncNs) {
                val bufId = frameIdx
                pacer.onDecodedBuffer(
                    index = bufId,
                    nowNs = nextArrivalNs,
                    onRender = { idx ->
                        releasedBuffers.add(idx)
                        // Immediate unpaced release lands in the upcoming display VSync bucket (nextVsyncIdx)
                        val bucket = nextArrivalNs / vsyncStepNs + 1L
                        if (presentedVsyncIndices.add(bucket)) {
                            displayedTimesNs.add(bucket * vsyncStepNs)
                        }
                    },
                    onDrop = { idx -> droppedBuffers.add(idx) },
                )
                frameIdx++
            } else {
                pacer.onVsync(nextVsyncNs) { idx ->
                    releasedBuffers.add(idx)
                    if (presentedVsyncIndices.add(vsyncIdx)) {
                        displayedTimesNs.add(nextVsyncNs)
                    }
                }
                vsyncIdx++
            }
        }

        // Verify no buffer leaked
        assertEquals(0, pacer.pendingCount)
        assertEquals(arrivalsNs.size, releasedBuffers.size + droppedBuffers.size)

        val durationSec = (arrivalsNs.last() - arrivalsNs.first()) / 1_000_000_000.0
        val effectiveFps = displayedTimesNs.size / durationSec
        val intervalsMs = (1 until displayedTimesNs.size)
            .map { (displayedTimesNs[it] - displayedTimesNs[it - 1]) / 1_000_000.0 }
            .sorted()
        val p95 = intervalsMs[(ceil(intervalsMs.size * 0.95).toInt() - 1).coerceIn(0, intervalsMs.lastIndex)]
        return SimResult(
            releasedCount = releasedBuffers.size,
            droppedCount = droppedBuffers.size,
            effectiveVsyncFps = effectiveFps,
            p95IntervalMs = p95,
        )
    }

    @Test
    fun wifiBurstSimulation_60Hz_and_120Hz_provesPacerFixesCollapse() {
        val arrivals = buildWifiJitterArrivalsNs(300)

        val unpaced60 = simulateDisplay(arrivals, displayHz = 60, paced = false)
        val paced60 = simulateDisplay(arrivals, displayHz = 60, paced = true)
        val paced120 = simulateDisplay(arrivals, displayHz = 120, paced = true)

        println(
            "SIM_METRICS unpaced60_fps=${"%.2f".format(unpaced60.effectiveVsyncFps)} p95=${"%.2f".format(unpaced60.p95IntervalMs)}ms " +
                "paced60_fps=${"%.2f".format(paced60.effectiveVsyncFps)} p95=${"%.2f".format(paced60.p95IntervalMs)}ms " +
                "paced120_fps=${"%.2f".format(paced120.effectiveVsyncFps)} p95=${"%.2f".format(paced120.p95IntervalMs)}ms"
        )

        // All 300 frames arrived and were decoded (60fps "decoded"), YET unpaced SurfaceTexture
        // collapses burst frames on the same VSync down to <= 41fps visible!
        assertEquals(300, unpaced60.releasedCount)
        assertTrue(
            "Expected unpaced Wi-Fi bursts to collapse < 45fps visible, got ${unpaced60.effectiveVsyncFps}",
            unpaced60.effectiveVsyncFps < 45.0,
        )

        // With FramePacer, burst frames spread into distinct VSyncs (>= 54fps visible, bounded drops)
        assertTrue(
            "Expected paced 60Hz effective FPS >= 54, got ${paced60.effectiveVsyncFps}",
            paced60.effectiveVsyncFps >= 54.0,
        )
        assertTrue(
            "Expected paced 120Hz effective FPS >= 54, got ${paced120.effectiveVsyncFps}",
            paced120.effectiveVsyncFps >= 54.0,
        )
        assertTrue(
            "Expected paced p95 (${paced60.p95IntervalMs}ms) <= unpaced p95 (${unpaced60.p95IntervalMs}ms)",
            paced60.p95IntervalMs <= unpaced60.p95IntervalMs,
        )
    }

    @Test
    fun highRefresh120Hz_halfTickGuardPrevents8ms25msJudder() {
        val pacer = FramePacer(maxQueueDepth = 2).apply { targetFps = 60 }
        val rendered = mutableListOf<Int>()
        val dropped = mutableListOf<Int>()

        pacer.onDecodedBuffer(0, 0L, { rendered.add(it) }, { dropped.add(it) })
        pacer.onDecodedBuffer(1, 1_000_000L, { rendered.add(it) }, { dropped.add(it) })

        // Note: queue.size == 2 on frame 0 -> renders at 0ms; now queue.size == 1 -> half-tick at 8.33ms MUST wait!
        assertTrue(pacer.onVsync(0L) { rendered.add(it) })
        assertFalse(pacer.onVsync(8_333_333L) { rendered.add(it) })
        assertTrue(pacer.onVsync(16_666_666L) { rendered.add(it) })
        assertFalse(pacer.onVsync(25_000_000L) { rendered.add(it) })

        assertEquals(listOf(0, 1), rendered)
        assertTrue(dropped.isEmpty())
    }

    @Test
    fun maxQueueDepthCapsLatencyAndFlushReleasesAll() {
        val pacer = FramePacer(maxQueueDepth = 2)
        val rendered = mutableListOf<Int>()
        val dropped = mutableListOf<Int>()

        for (i in 0 until 6) {
            pacer.onDecodedBuffer(i, i * 1_000_000L, { rendered.add(it) }, { dropped.add(it) })
        }
        assertTrue(rendered.isEmpty())
        assertEquals(listOf(0, 1, 2, 3), dropped)
        assertEquals(2, pacer.pendingCount)
        assertEquals(4L, pacer.pacingDroppedCount)

        pacer.clear { dropped.add(it) }
        assertEquals(listOf(0, 1, 2, 3, 4, 5), dropped)
        assertEquals(0, pacer.pendingCount)
    }

    @Test
    fun surfaceDrawMetrics_reportsHonestDisplayFpsAndP95() {
        val metrics = SurfaceDrawMetrics()
        // Feed 31 draws spaced 33.33ms apart (true 30fps) -> 30 draws in window after reset or 31 total with p95 ~33.33ms
        metrics.onFrameDrawn(0L)
        val afterFirst = metrics.consumeWindowSnapshot()
        assertEquals(1, afterFirst.displayedCount)

        for (i in 1..30) {
            metrics.onFrameDrawn(i * 33_333_333L)
        }
        val snap = metrics.consumeWindowSnapshot()
        assertEquals(30, snap.displayedCount)
        assertTrue("Expected p95 ~33.3ms, got ${snap.p95IntervalMs}", snap.p95IntervalMs in 32.5f..34.0f)
        assertTrue("Expected max ~33.3ms, got ${snap.maxIntervalMs}", snap.maxIntervalMs in 32.5f..34.0f)
    }

    @Test
    fun smoothMode_depth4_zeroDropsOnWifi3to4FrameBurstsAt60Fps() {
        assertEquals(4, PacingMode.SMOOTH.maxQueueDepth)
        assertEquals(0.58, PacingMode.SMOOTH.catchupRatio, 0.0001)
        assertEquals(2, PacingMode.BALANCED.maxQueueDepth)
        assertEquals(0.55, PacingMode.BALANCED.catchupRatio, 0.0001)
        assertEquals(1, PacingMode.IMMEDIATE.maxQueueDepth)
        assertEquals(0.0, PacingMode.IMMEDIATE.catchupRatio, 0.0001)

        // 120 frames across 2 seconds at 60fps: alternating 4-frame bursts in 1.5ms every 66.6ms
        val arrivals = LongArray(120) { i ->
            val burstIdx = i / 4
            val slot = i % 4
            burstIdx * 66_666_666L + slot * 400_000L
        }

        val pacer = FramePacer(mode = PacingMode.SMOOTH).apply { targetFps = 60 }
        val vsyncStepNs = 16_666_666L
        val endTimeNs = arrivals.last() + 100_000_000L
        var frameIdx = 0
        var vsyncIdx = 0L
        val released = mutableListOf<Int>()
        val dropped = mutableListOf<Int>()

        while (true) {
            val nextArrival = if (frameIdx < arrivals.size) arrivals[frameIdx] else Long.MAX_VALUE
            val nextVsync = vsyncIdx * vsyncStepNs
            if (frameIdx >= arrivals.size && (pacer.pendingCount == 0 || nextVsync > endTimeNs)) break
            if (nextArrival <= nextVsync) {
                pacer.onDecodedBuffer(frameIdx, nextArrival, { released.add(it) }, { dropped.add(it) })
                frameIdx++
            } else {
                pacer.onVsync(nextVsync) { released.add(it) }
                vsyncIdx++
            }
        }

        assertEquals("SMOOTH depth-4 must drop 0 frames on 4-frame bursts", 0, dropped.size)
        assertEquals(0L, pacer.pacingDroppedCount)
        assertEquals(120, released.size)
    }

    @Test
    fun immediateMode_releasesOnNextVsyncWithZeroCooldownAndLiveModeSwitchTrims() {
        val pacer = FramePacer(mode = PacingMode.SMOOTH).apply { targetFps = 60 }
        val rendered = mutableListOf<Int>()
        val dropped = mutableListOf<Int>()

        for (i in 0 until 4) {
            pacer.onDecodedBuffer(i, i * 500_000L, { rendered.add(it) }, { dropped.add(it) })
        }
        assertEquals(4, pacer.pendingCount)
        assertTrue(dropped.isEmpty())

        // Switch live from SMOOTH (4) -> BALANCED (2) -> drops oldest 2 frames cleanly
        pacer.setMode(PacingMode.BALANCED)
        pacer.trimToMaxDepth { dropped.add(it) }
        assertEquals(listOf(0, 1), dropped)
        assertEquals(2, pacer.pendingCount)

        // Switch to IMMEDIATE (1, 0.0) -> trims to 1, and releases immediately even 1ms after prev render
        pacer.setMode(PacingMode.IMMEDIATE)
        pacer.trimToMaxDepth { dropped.add(it) }
        assertEquals(listOf(0, 1, 2), dropped)
        assertEquals(1, pacer.pendingCount)

        assertTrue(pacer.onVsync(10_000_000L) { rendered.add(it) })
        pacer.onDecodedBuffer(4, 10_500_000L, { rendered.add(it) }, { dropped.add(it) })
        assertTrue(pacer.onVsync(11_000_000L) { rendered.add(it) })
        assertEquals(listOf(3, 4), rendered)
    }
}
