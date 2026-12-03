package com.campusstream.android.media

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoStreamHelperTest {

    @Test
    fun extractsH264SpsAndPpsFromAnnexBKeyframe() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val sc3 = byteArrayOf(0x00, 0x00, 0x01)
        val sps = byteArrayOf(0x67, 0x64, 0x00, 0x2A, 0xAC.toByte())
        val pps = byteArrayOf(0x68, 0xEE.toByte(), 0x3C, 0x80.toByte())
        val idr = byteArrayOf(0x65, 0x88.toByte(), 0x84.toByte(), 0x21)

        val au = sc4 + sps + sc3 + pps + sc4 + idr
        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(au, isHevc = false)

        assertNotNull(csd0)
        assertNotNull(csd1)
        assertArrayEquals(sc4 + sps, csd0)
        assertArrayEquals(sc4 + pps, csd1)
    }

    @Test
    fun extractsHevcVpsSpsPpsCombinedInCsd0() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val vps = byteArrayOf((32 shl 1).toByte(), 0x01, 0x0C)
        val sps = byteArrayOf((33 shl 1).toByte(), 0x01, 0x01)
        val pps = byteArrayOf((34 shl 1).toByte(), 0x01, 0xC0.toByte())
        val idr = byteArrayOf((19 shl 1).toByte(), 0x01, 0x55)

        val au = sc4 + pps + sc4 + vps + sc4 + sps + sc4 + idr
        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(au, isHevc = true)

        assertNotNull(csd0)
        assertNull(csd1)
        // Normalized VPS -> SPS -> PPS order
        assertArrayEquals(sc4 + vps + sc4 + sps + sc4 + pps, csd0)
    }

    @Test
    fun continuityGuardDropsOrphanDeltasAndHealsOnNextKeyframe() {
        val guard = FrameContinuityGuard()

        // Delta arriving before first keyframe must be rejected
        assertEquals(ContinuityDecision.DROP_NEED_IDR, guard.accept(seq = 1L, isKeyframe = false))
        assertTrue(guard.waitingForKeyframe)
        assertEquals(0L, guard.discontinuityCount)

        // Keyframe initializes GOP, sequential deltas proceed cleanly
        assertEquals(ContinuityDecision.ACCEPT_KEYFRAME, guard.accept(seq = 10L, isKeyframe = true))
        assertFalse(guard.waitingForKeyframe)
        assertEquals(ContinuityDecision.ACCEPT_DELTA, guard.accept(seq = 11L, isKeyframe = false))
        assertEquals(ContinuityDecision.ACCEPT_DELTA, guard.accept(seq = 12L, isKeyframe = false))

        // Frame 13 missing -> Frame 14 AND subsequent Frame 15 must both be dropped (no artifacts!)
        assertEquals(ContinuityDecision.DROP_NEED_IDR, guard.accept(seq = 14L, isKeyframe = false))
        assertTrue(guard.waitingForKeyframe)
        assertEquals(1L, guard.discontinuityCount)

        assertEquals(ContinuityDecision.DROP_NEED_IDR, guard.accept(seq = 15L, isKeyframe = false))
        assertEquals(1L, guard.discontinuityCount)

        // Fresh keyframe Frame 16 heals GOP cleanly
        assertEquals(ContinuityDecision.ACCEPT_KEYFRAME, guard.accept(seq = 16L, isKeyframe = true))
        assertFalse(guard.waitingForKeyframe)
        assertEquals(ContinuityDecision.ACCEPT_DELTA, guard.accept(seq = 17L, isKeyframe = false))
    }
}
