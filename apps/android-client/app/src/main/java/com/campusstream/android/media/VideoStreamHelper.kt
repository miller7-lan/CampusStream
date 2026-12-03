package com.campusstream.android.media

import java.io.ByteArrayOutputStream

enum class ContinuityDecision {
    ACCEPT_KEYFRAME,
    ACCEPT_DELTA,
    DROP_NEED_IDR,
}

/**
 * Pure-Kotlin state machine enforcing strict GOP frame sequence continuity.
 * Once a delta frame is missing or rejected, all subsequent delta frames are dropped
 * until a fresh keyframe arrives so hardware MediaCodec never decodes against missing reference frames.
 */
class FrameContinuityGuard {
    var lastAcceptedSeq: Long = -1L
        private set
    var waitingForKeyframe: Boolean = true
        private set
    var discontinuityCount: Long = 0L
        private set

    @Synchronized
    fun accept(seq: Long, isKeyframe: Boolean): ContinuityDecision {
        if (isKeyframe) {
            waitingForKeyframe = false
            lastAcceptedSeq = seq
            return ContinuityDecision.ACCEPT_KEYFRAME
        }
        val expectedNext = if (lastAcceptedSeq >= 0L) ((lastAcceptedSeq + 1L) and 0xFFFF_FFFFL) else -1L
        if (!waitingForKeyframe && lastAcceptedSeq >= 0L && seq == expectedNext) {
            lastAcceptedSeq = seq
            return ContinuityDecision.ACCEPT_DELTA
        }
        if (!waitingForKeyframe) {
            discontinuityCount++
        }
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
        return ContinuityDecision.DROP_NEED_IDR
    }

    @Synchronized
    fun markBroken() {
        if (!waitingForKeyframe) {
            discontinuityCount++
        }
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
    }

    @Synchronized
    fun reset() {
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
        discontinuityCount = 0L
    }
}

object VideoStreamHelper {

    private val ANNEXB_START_CODE = byteArrayOf(0x00, 0x00, 0x00, 0x01)

    fun splitAnnexBNals(annexB: ByteArray): List<ByteArray> {
        if (annexB.isEmpty()) return emptyList()
        val starts = mutableListOf<Pair<Int, Int>>() // (startCodeOffset, nalStartOffset)
        var i = 0
        while (i <= annexB.size - 3) {
            if (annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte()) {
                if (i + 3 < annexB.size && annexB[i + 2] == 0.toByte() && annexB[i + 3] == 1.toByte()) {
                    starts.add(i to (i + 4))
                    i += 4
                    continue
                }
                if (annexB[i + 2] == 1.toByte()) {
                    starts.add(i to (i + 3))
                    i += 3
                    continue
                }
            }
            i++
        }
        if (starts.isEmpty()) return emptyList()
        val out = ArrayList<ByteArray>(starts.size)
        for (idx in starts.indices) {
            val nalStart = starts[idx].second
            val nalEnd = if (idx + 1 < starts.size) starts[idx + 1].first else annexB.size
            if (nalEnd > nalStart) {
                out.add(annexB.copyOfRange(nalStart, nalEnd))
            }
        }
        return out
    }

    /**
     * Extract MediaCodec csd-0 / csd-1 buffers (with 4-byte Annex-B start codes) from a keyframe payload.
     * H.264: Pair(SPS, PPS). HEVC: Pair(VPS + SPS + PPS concatenated in csd-0, null).
     */
    fun extractCsdBuffers(annexB: ByteArray, isHevc: Boolean): Pair<ByteArray?, ByteArray?> {
        val nals = splitAnnexBNals(annexB)
        if (nals.isEmpty()) return null to null

        if (!isHevc) {
            val spsBuf = ByteArrayOutputStream()
            val ppsBuf = ByteArrayOutputStream()
            for (nal in nals) {
                val nalType = nal[0].toInt() and 0x1F
                when (nalType) {
                    7 -> {
                        spsBuf.write(ANNEXB_START_CODE)
                        spsBuf.write(nal)
                    }
                    8 -> {
                        ppsBuf.write(ANNEXB_START_CODE)
                        ppsBuf.write(nal)
                    }
                }
            }
            val csd0 = spsBuf.toByteArray().takeIf { it.isNotEmpty() }
            val csd1 = ppsBuf.toByteArray().takeIf { it.isNotEmpty() }
            return csd0 to csd1
        }

        val vpsList = mutableListOf<ByteArray>()
        val spsList = mutableListOf<ByteArray>()
        val ppsList = mutableListOf<ByteArray>()
        for (nal in nals) {
            val nalType = (nal[0].toInt() ushr 1) and 0x3F
            when (nalType) {
                32 -> vpsList.add(nal)
                33 -> spsList.add(nal)
                34 -> ppsList.add(nal)
            }
        }
        if (vpsList.isEmpty() && spsList.isEmpty() && ppsList.isEmpty()) {
            return null to null
        }
        val combined = ByteArrayOutputStream()
        for (nal in vpsList) {
            combined.write(ANNEXB_START_CODE)
            combined.write(nal)
        }
        for (nal in spsList) {
            combined.write(ANNEXB_START_CODE)
            combined.write(nal)
        }
        for (nal in ppsList) {
            combined.write(ANNEXB_START_CODE)
            combined.write(nal)
        }
        return combined.toByteArray().takeIf { it.isNotEmpty() } to null
    }
}
