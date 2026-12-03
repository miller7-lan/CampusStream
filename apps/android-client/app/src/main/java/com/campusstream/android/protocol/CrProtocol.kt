package com.campusstream.android.protocol

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import kotlin.math.ceil

object CrConstants {
    const val CR_HEADER_BYTES = 40
    const val CR_MSG_VIDEO = 0x01
    const val CR_MSG_AUDIO = 0x02

    const val CR_FLAG_KEYFRAME = 0x01
    const val CR_FLAG_HEVC = 0x02
    const val CR_FLAG_PCM = 0x04

    const val CRCK_HEADER_BYTES = 16
    const val CRCK_FLAG_KEYFRAME = 0x01
    const val CRCK_FLAG_AUDIO = 0x02

    const val CRCF_HEADER_BYTES = 18
    const val MAX_FEC_GROUPS = 6

    const val MAX_UDP_DATAGRAM_BYTES = 1400
    const val MAX_CHUNK_PAYLOAD = MAX_UDP_DATAGRAM_BYTES - CRCK_HEADER_BYTES

    val PRESET_IDX_TO_ID = mapOf(
        0 to "smooth",
        1 to "balanced",
        2 to "ultra",
        3 to "max",
        255 to "custom",
    )

    fun presetIdToIndex(presetId: String): Int = when (presetId.trim().lowercase()) {
        "smooth" -> 0
        "balanced" -> 1
        "ultra" -> 2
        "max" -> 3
        else -> 255
    }
}

sealed class CrPacket {
    abstract val seq: Long
    abstract val tCapUs: Long
    abstract val tEncUs: Long
    abstract val tSendUs: Long
    abstract val payload: ByteArray
    abstract val wireBytes: Int

    data class Video(
        override val seq: Long,
        val width: Int,
        val height: Int,
        val fps: Int,
        val presetIdx: Int,
        val presetId: String,
        val isKeyframe: Boolean,
        val codec: String,
        override val tCapUs: Long,
        override val tEncUs: Long,
        override val tSendUs: Long,
        override val payload: ByteArray,
        override val wireBytes: Int,
    ) : CrPacket()

    data class Audio(
        override val seq: Long,
        val sampleRate: Int,
        val channels: Int,
        val frameMs: Int,
        val codec: String,
        override val tCapUs: Long,
        override val tEncUs: Long,
        override val tSendUs: Long,
        override val payload: ByteArray,
        override val wireBytes: Int,
    ) : CrPacket()
}

data class CrckChunk(
    val frameId: Long,
    val chunkIdx: Int,
    val totalChunks: Int,
    val chunkPayloadLen: Int,
    val chunkFlags: Int,
    val isKeyframe: Boolean,
    val isAudio: Boolean,
    val payload: ByteArray,
)

data class CrcfShard(
    val frameId: Long,
    val groupIdx: Int,
    val numGroups: Int,
    val totalDataChunks: Int,
    val payloadLen: Int,
    val xorChunkLen: Int,
    val xorPayload: ByteArray,
)

data class UdpAck(
    val clientNonce: ByteArray,
    val hostIfIndex: Long,
)

data class ReassembledFrame(
    val complete: Boolean,
    val frameId: Long?,
    val packet: CrPacket? = null,
    val rawPacket: ByteArray? = null,
)

object CrProtocol {

    fun isCrDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
        if (length < CrConstants.CR_HEADER_BYTES || buf.size < length) return false
        if (buf[0] != 'C'.code.toByte() || buf[1] != 'R'.code.toByte()) return false
        val t = buf[2].toInt() and 0xFF
        return t == CrConstants.CR_MSG_VIDEO || t == CrConstants.CR_MSG_AUDIO
    }

    fun isCrckDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
        if (length < CrConstants.CRCK_HEADER_BYTES || buf.size < length) return false
        return buf[0] == 'C'.code.toByte() &&
            buf[1] == 'R'.code.toByte() &&
            buf[2] == 'C'.code.toByte() &&
            buf[3] == 'K'.code.toByte()
    }

    fun isCrcfDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
        if (length < CrConstants.CRCF_HEADER_BYTES || buf.size < length) return false
        return buf[0] == 'C'.code.toByte() &&
            buf[1] == 'R'.code.toByte() &&
            buf[2] == 'C'.code.toByte() &&
            buf[3] == 'F'.code.toByte()
    }

    fun decodeCrPacket(buf: ByteArray, length: Int = buf.size): CrPacket {
        require(length >= CrConstants.CR_HEADER_BYTES && buf.size >= length) {
            "CR packet too short ($length bytes)"
        }
        require(buf[0] == 'C'.code.toByte() && buf[1] == 'R'.code.toByte()) {
            "Invalid CR magic"
        }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val msgType = bb.get(2).toInt() and 0xFF
        val flags = bb.get(3).toInt() and 0xFF
        val seq = bb.getInt(4).toLong() and 0xFFFF_FFFFL
        val field8 = bb.getShort(8).toInt() and 0xFFFF
        val field10 = bb.getShort(10).toInt() and 0xFFFF
        val field12 = bb.get(12).toInt() and 0xFF
        val field13 = bb.get(13).toInt() and 0xFF
        val tCapUs = bb.getLong(16)
        val tEncUs = bb.getLong(24)
        val tSendUs = bb.getLong(32)
        val payload = buf.copyOfRange(CrConstants.CR_HEADER_BYTES, length)

        return when (msgType) {
            CrConstants.CR_MSG_VIDEO -> CrPacket.Video(
                seq = seq,
                width = field8,
                height = field10,
                fps = field12,
                presetIdx = field13,
                presetId = CrConstants.PRESET_IDX_TO_ID[field13] ?: "custom",
                isKeyframe = (flags and CrConstants.CR_FLAG_KEYFRAME) != 0,
                codec = if ((flags and CrConstants.CR_FLAG_HEVC) != 0) "hevc" else "h264",
                tCapUs = tCapUs,
                tEncUs = tEncUs,
                tSendUs = tSendUs,
                payload = payload,
                wireBytes = length,
            )

            CrConstants.CR_MSG_AUDIO -> CrPacket.Audio(
                seq = seq,
                sampleRate = field8,
                channels = field10,
                frameMs = field12,
                codec = if ((flags and CrConstants.CR_FLAG_PCM) != 0) "pcm" else "opus",
                tCapUs = tCapUs,
                tEncUs = tEncUs,
                tSendUs = tSendUs,
                payload = payload,
                wireBytes = length,
            )

            else -> throw IllegalArgumentException("Unknown CR msgType: 0x${msgType.toString(16)}")
        }
    }

    fun encodeCrVideoPacket(
        seq: Long = 0L,
        width: Int = 1920,
        height: Int = 1080,
        fps: Int = 60,
        presetId: String = "balanced",
        isKeyframe: Boolean = false,
        codec: String = "h264",
        tCapUs: Long = 0L,
        tEncUs: Long = 0L,
        tSendUs: Long = 0L,
        payload: ByteArray,
    ): ByteArray {
        val isHevc = codec.lowercase().contains("hevc") || codec.lowercase().contains("265")
        val flags = (if (isKeyframe) CrConstants.CR_FLAG_KEYFRAME else 0) or
            (if (isHevc) CrConstants.CR_FLAG_HEVC else 0)
        val out = ByteArray(CrConstants.CR_HEADER_BYTES + payload.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, CrConstants.CR_MSG_VIDEO.toByte())
        bb.put(3, flags.toByte())
        bb.putInt(4, seq.toInt())
        bb.putShort(8, width.coerceIn(0, 65535).toShort())
        bb.putShort(10, height.coerceIn(0, 65535).toShort())
        bb.put(12, fps.coerceIn(0, 255).toByte())
        bb.put(13, CrConstants.presetIdToIndex(presetId).toByte())
        bb.putShort(14, 0)
        bb.putLong(16, tCapUs)
        bb.putLong(24, tEncUs)
        bb.putLong(32, tSendUs)
        System.arraycopy(payload, 0, out, CrConstants.CR_HEADER_BYTES, payload.size)
        return out
    }

    fun encodeCrAudioPacket(
        seq: Long = 0L,
        sampleRate: Int = 48000,
        channels: Int = 2,
        frameMs: Int = 10,
        codec: String = "opus",
        tCapUs: Long = 0L,
        tEncUs: Long = tCapUs,
        tSendUs: Long = 0L,
        payload: ByteArray,
    ): ByteArray {
        val isPcm = codec.equals("pcm", ignoreCase = true) || codec.equals("s16le", ignoreCase = true)
        val flags = if (isPcm) CrConstants.CR_FLAG_PCM else 0
        val out = ByteArray(CrConstants.CR_HEADER_BYTES + payload.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, CrConstants.CR_MSG_AUDIO.toByte())
        bb.put(3, flags.toByte())
        bb.putInt(4, seq.toInt())
        bb.putShort(8, sampleRate.coerceIn(0, 65535).toShort())
        bb.putShort(10, channels.coerceIn(0, 65535).toShort())
        bb.put(12, frameMs.coerceIn(0, 255).toByte())
        bb.put(13, 0)
        bb.putShort(14, 0)
        bb.putLong(16, tCapUs)
        bb.putLong(24, tEncUs)
        bb.putLong(32, tSendUs)
        System.arraycopy(payload, 0, out, CrConstants.CR_HEADER_BYTES, payload.size)
        return out
    }

    fun decodeCrckChunk(buf: ByteArray, length: Int = buf.size): CrckChunk {
        require(length >= CrConstants.CRCK_HEADER_BYTES && buf.size >= length) {
            "CRCK datagram too short"
        }
        require(isCrckDatagram(buf, length)) { "Invalid CRCK magic" }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val frameId = bb.getInt(4).toLong() and 0xFFFF_FFFFL
        val chunkIdx = bb.getShort(8).toInt() and 0xFFFF
        val totalChunks = bb.getShort(10).toInt() and 0xFFFF
        val chunkPayloadLen = bb.getShort(12).toInt() and 0xFFFF
        val chunkFlags = bb.getShort(14).toInt() and 0xFFFF
        require(totalChunks >= 1 && chunkIdx < totalChunks) {
            "Invalid CRCK chunk index $chunkIdx/$totalChunks"
        }
        require(length >= CrConstants.CRCK_HEADER_BYTES + chunkPayloadLen) {
            "Truncated CRCK payload"
        }
        val payload = buf.copyOfRange(
            CrConstants.CRCK_HEADER_BYTES,
            CrConstants.CRCK_HEADER_BYTES + chunkPayloadLen
        )
        return CrckChunk(
            frameId = frameId,
            chunkIdx = chunkIdx,
            totalChunks = totalChunks,
            chunkPayloadLen = chunkPayloadLen,
            chunkFlags = chunkFlags,
            isKeyframe = (chunkFlags and CrConstants.CRCK_FLAG_KEYFRAME) != 0,
            isAudio = (chunkFlags and CrConstants.CRCK_FLAG_AUDIO) != 0,
            payload = payload,
        )
    }

    fun fragmentCrPacketForUdp(
        crPacket: ByteArray,
        frameId: Long,
        isKeyframe: Boolean = false,
        isAudio: Boolean = false,
        maxDatagramBytes: Int = CrConstants.MAX_UDP_DATAGRAM_BYTES,
    ): List<ByteArray> {
        if (crPacket.size <= maxDatagramBytes) {
            return listOf(crPacket)
        }
        val maxPayload = maxDatagramBytes - CrConstants.CRCK_HEADER_BYTES
        require(maxPayload > 0) { "maxDatagramBytes too small" }
        val totalChunks = (crPacket.size + maxPayload - 1) / maxPayload
        require(totalChunks <= 65535) { "Too many chunks: $totalChunks" }
        val flags = (if (isKeyframe) CrConstants.CRCK_FLAG_KEYFRAME else 0) or
            (if (isAudio) CrConstants.CRCK_FLAG_AUDIO else 0)

        return (0 until totalChunks).map { idx ->
            val start = idx * maxPayload
            val end = minOf(crPacket.size, start + maxPayload)
            val sliceLen = end - start
            val dgram = ByteArray(CrConstants.CRCK_HEADER_BYTES + sliceLen)
            val bb = ByteBuffer.wrap(dgram).order(ByteOrder.LITTLE_ENDIAN)
            bb.put(0, 'C'.code.toByte())
            bb.put(1, 'R'.code.toByte())
            bb.put(2, 'C'.code.toByte())
            bb.put(3, 'K'.code.toByte())
            bb.putInt(4, frameId.toInt())
            bb.putShort(8, idx.toShort())
            bb.putShort(10, totalChunks.toShort())
            bb.putShort(12, sliceLen.toShort())
            bb.putShort(14, flags.toShort())
            System.arraycopy(crPacket, start, dgram, CrConstants.CRCK_HEADER_BYTES, sliceLen)
            dgram
        }
    }

    fun computeFecGroupCount(totalDataChunks: Int, fecPercent: Int): Int {
        if (totalDataChunks < 2 || fecPercent <= 0) return 0
        val raw = ceil(totalDataChunks * fecPercent / 100.0).toInt()
        return raw.coerceIn(1, minOf(CrConstants.MAX_FEC_GROUPS, totalDataChunks))
    }

    fun decodeCrcfShard(buf: ByteArray, length: Int = buf.size): CrcfShard {
        require(length >= CrConstants.CRCF_HEADER_BYTES && buf.size >= length) {
            "CRCF datagram too short"
        }
        require(isCrcfDatagram(buf, length)) { "Invalid CRCF magic" }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val frameId = bb.getInt(4).toLong() and 0xFFFF_FFFFL
        val groupIdx = bb.getShort(8).toInt() and 0xFFFF
        val numGroups = bb.getShort(10).toInt() and 0xFFFF
        val totalDataChunks = bb.getShort(12).toInt() and 0xFFFF
        val payloadLen = bb.getShort(14).toInt() and 0xFFFF
        val xorChunkLen = bb.getShort(16).toInt() and 0xFFFF
        require(totalDataChunks >= 1 && numGroups >= 1 && groupIdx < numGroups && numGroups <= totalDataChunks) {
            "Invalid CRCF metadata ($groupIdx/$numGroups, chunks=$totalDataChunks)"
        }
        require(length >= CrConstants.CRCF_HEADER_BYTES + payloadLen) {
            "Truncated CRCF payload"
        }
        val xorPayload = buf.copyOfRange(
            CrConstants.CRCF_HEADER_BYTES,
            CrConstants.CRCF_HEADER_BYTES + payloadLen,
        )
        return CrcfShard(
            frameId = frameId,
            groupIdx = groupIdx,
            numGroups = numGroups,
            totalDataChunks = totalDataChunks,
            payloadLen = payloadLen,
            xorChunkLen = xorChunkLen,
            xorPayload = xorPayload,
        )
    }

    fun encodeCrcfShards(
        dataDatagrams: List<ByteArray>,
        frameId: Long,
        fecPercent: Int,
    ): List<ByteArray> {
        val totalDataChunks = dataDatagrams.size
        val numGroups = computeFecGroupCount(totalDataChunks, fecPercent)
        if (numGroups <= 0) return emptyList()
        val payloads = dataDatagrams.map { dgram ->
            decodeCrckChunk(dgram).payload
        }
        val shards = ArrayList<ByteArray>(numGroups)
        for (g in 0 until numGroups) {
            var maxLen = 0
            var xorChunkLen = 0
            var idx = g
            while (idx < totalDataChunks) {
                val p = payloads[idx]
                if (p.size > maxLen) maxLen = p.size
                xorChunkLen = xorChunkLen xor p.size
                idx += numGroups
            }
            val shard = ByteArray(CrConstants.CRCF_HEADER_BYTES + maxLen)
            val bb = ByteBuffer.wrap(shard).order(ByteOrder.LITTLE_ENDIAN)
            bb.put(0, 'C'.code.toByte())
            bb.put(1, 'R'.code.toByte())
            bb.put(2, 'C'.code.toByte())
            bb.put(3, 'F'.code.toByte())
            bb.putInt(4, frameId.toInt())
            bb.putShort(8, g.toShort())
            bb.putShort(10, numGroups.toShort())
            bb.putShort(12, totalDataChunks.toShort())
            bb.putShort(14, maxLen.toShort())
            bb.putShort(16, xorChunkLen.toShort())

            idx = g
            while (idx < totalDataChunks) {
                val p = payloads[idx]
                for (b in p.indices) {
                    shard[CrConstants.CRCF_HEADER_BYTES + b] =
                        (shard[CrConstants.CRCF_HEADER_BYTES + b].toInt() xor p[b].toInt()).toByte()
                }
                idx += numGroups
            }
            shards.add(shard)
        }
        return shards
    }

    fun encodeUdpHello(token: String, clientNonce: ByteArray): ByteArray {
        require(clientNonce.size == 8) { "clientNonce must be 8 bytes" }
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(14 + tokenBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'H'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        System.arraycopy(clientNonce, 0, out, 6, 8)
        System.arraycopy(tokenBytes, 0, out, 14, tokenBytes.size)
        return out
    }

    fun decodeUdpAck(buf: ByteArray, length: Int = buf.size): UdpAck? {
        if (length < 16 || buf.size < length) return null
        if (buf[0] != 'C'.code.toByte() ||
            buf[1] != 'R'.code.toByte() ||
            buf[2] != 'U'.code.toByte() ||
            buf[3] != 'A'.code.toByte()
        ) {
            return null
        }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val nonce = buf.copyOfRange(4, 12)
        val ifIdx = bb.getInt(12).toLong() and 0xFFFF_FFFFL
        return UdpAck(clientNonce = nonce, hostIfIndex = ifIdx)
    }

    fun encodeUdpKeepalive(token: String): ByteArray {
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(6 + tokenBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'K'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        System.arraycopy(tokenBytes, 0, out, 6, tokenBytes.size)
        return out
    }

    fun encodeUdpInput(token: String, jsonPayload: String): ByteArray {
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val jsonBytes = jsonPayload.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(8 + tokenBytes.size + jsonBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'I'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        bb.putShort(6, jsonBytes.size.toShort())
        System.arraycopy(tokenBytes, 0, out, 8, tokenBytes.size)
        System.arraycopy(jsonBytes, 0, out, 8 + tokenBytes.size, jsonBytes.size)
        return out
    }
}

class UdpFrameReassembler(
    private val maxInFlight: Int = 32,
    private val ttlMs: Long = 150L,
    private val maxTotalChunks: Int = 2048,
    private val nowMsProvider: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    private class PendingFrame(
        val frameId: Long,
        val totalChunks: Int,
        var isKeyframe: Boolean,
        var isAudio: Boolean,
        val createdAtMs: Long,
    ) {
        val chunks = arrayOfNulls<ByteArray>(totalChunks)
        var receivedCount = 0
        var numGroups = 0
        var fecShards: Array<CrcfShard?>? = null
        var recoveredViaFec = false
    }

    private val pending = LinkedHashMap<Long, PendingFrame>()
    private val recentlyCompleted = LinkedHashMap<Long, Long>()

    var droppedCount: Long = 0L
        private set
    var completedCount: Long = 0L
        private set
    var fecRecoveredChunks: Long = 0L
        private set
    var fecRecoveredFrames: Long = 0L
        private set

    fun sweep(nowMs: Long = nowMsProvider()) {
        val it = pending.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next().value
            if (nowMs - entry.createdAtMs > ttlMs) {
                it.remove()
                droppedCount++
            }
        }
        val recentTtl = maxOf(ttlMs * 4L, 1000L)
        val recIt = recentlyCompleted.entries.iterator()
        while (recIt.hasNext()) {
            val completedAt = recIt.next().value
            if (nowMs - completedAt > recentTtl) {
                recIt.remove()
            } else {
                break
            }
        }
    }

    private fun evictOlderVideoFrames(thresholdMs: Long) {
        val it = pending.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next().value
            if (!entry.isAudio && entry.createdAtMs < thresholdMs) {
                it.remove()
                droppedCount++
            }
        }
    }

    private fun getOrCreatePending(
        frameId: Long,
        totalChunks: Int,
        isKeyframe: Boolean,
        isAudio: Boolean,
        nowMs: Long,
    ): PendingFrame? {
        var entry = pending[frameId]
        if (entry == null) {
            while (pending.size >= maxInFlight) {
                val oldestKey = pending.keys.first()
                pending.remove(oldestKey)
                droppedCount++
            }
            entry = PendingFrame(
                frameId = frameId,
                totalChunks = totalChunks,
                isKeyframe = isKeyframe,
                isAudio = isAudio,
                createdAtMs = nowMs,
            )
            pending[frameId] = entry
        } else if (entry.totalChunks != totalChunks) {
            return null
        } else {
            if (isKeyframe) entry.isKeyframe = true
            if (isAudio) entry.isAudio = true
        }
        return entry
    }

    private fun tryRecoverGroup(entry: PendingFrame, groupIdx: Int): Boolean {
        val shards = entry.fecShards ?: return false
        if (groupIdx < 0 || groupIdx >= shards.size) return false
        val shard = shards[groupIdx] ?: return false
        val numGroups = entry.numGroups
        if (numGroups <= 0) return false

        var missingIdx = -1
        var missingCount = 0
        var idx = groupIdx
        while (idx < entry.totalChunks) {
            if (entry.chunks[idx] == null) {
                missingIdx = idx
                missingCount++
                if (missingCount > 1) return false
            }
            idx += numGroups
        }
        if (missingCount != 1 || missingIdx < 0) return false

        var recoveredLen = shard.xorChunkLen
        idx = groupIdx
        while (idx < entry.totalChunks) {
            if (idx != missingIdx) {
                val part = entry.chunks[idx] ?: return false
                recoveredLen = recoveredLen xor part.size
            }
            idx += numGroups
        }
        if (recoveredLen < 0 || recoveredLen > shard.xorPayload.size) {
            return false
        }

        val recovered = ByteArray(recoveredLen)
        if (recoveredLen > 0) {
            System.arraycopy(shard.xorPayload, 0, recovered, 0, recoveredLen)
            idx = groupIdx
            while (idx < entry.totalChunks) {
                if (idx != missingIdx) {
                    val part = entry.chunks[idx]!!
                    val n = minOf(recoveredLen, part.size)
                    for (b in 0 until n) {
                        recovered[b] = (recovered[b].toInt() xor part[b].toInt()).toByte()
                    }
                }
                idx += numGroups
            }
        }

        entry.chunks[missingIdx] = recovered
        entry.receivedCount++
        entry.recoveredViaFec = true
        fecRecoveredChunks++
        return true
    }

    private fun finalizeFrame(entry: PendingFrame, nowMs: Long): ReassembledFrame? {
        pending.remove(entry.frameId)
        recentlyCompleted[entry.frameId] = nowMs
        while (recentlyCompleted.size > 256) {
            val oldest = recentlyCompleted.keys.first()
            recentlyCompleted.remove(oldest)
        }

        var totalBytes = 0
        for (part in entry.chunks) {
            totalBytes += part?.size ?: return null
        }
        val full = ByteArray(totalBytes)
        var offset = 0
        for (part in entry.chunks) {
            val p = part!!
            System.arraycopy(p, 0, full, offset, p.size)
            offset += p.size
        }

        val pkt = try {
            CrProtocol.decodeCrPacket(full)
        } catch (_: Exception) {
            return null
        }

        completedCount++
        if (entry.recoveredViaFec) {
            fecRecoveredFrames++
        }
        if (pkt is CrPacket.Video && pkt.isKeyframe) {
            evictOlderVideoFrames(entry.createdAtMs)
        }
        return ReassembledFrame(complete = true, frameId = entry.frameId, packet = pkt, rawPacket = full)
    }

    fun pushDatagram(buf: ByteArray, length: Int = buf.size): ReassembledFrame? {
        val nowMs = nowMsProvider()
        sweep(nowMs)

        if (CrProtocol.isCrDatagram(buf, length)) {
            return try {
                val pkt = CrProtocol.decodeCrPacket(buf, length)
                completedCount++
                if (pkt is CrPacket.Video && pkt.isKeyframe) {
                    evictOlderVideoFrames(nowMs)
                }
                ReassembledFrame(
                    complete = true,
                    frameId = null,
                    packet = pkt,
                    rawPacket = if (length == buf.size) buf else buf.copyOf(length),
                )
            } catch (_: Exception) {
                null
            }
        }

        if (CrProtocol.isCrcfDatagram(buf, length)) {
            val shard = try {
                CrProtocol.decodeCrcfShard(buf, length)
            } catch (_: Exception) {
                return null
            }
            if (shard.totalDataChunks > maxTotalChunks) {
                return null
            }
            if (recentlyCompleted.containsKey(shard.frameId)) {
                return ReassembledFrame(complete = false, frameId = shard.frameId)
            }
            val entry = getOrCreatePending(
                frameId = shard.frameId,
                totalChunks = shard.totalDataChunks,
                isKeyframe = false,
                isAudio = false,
                nowMs = nowMs,
            ) ?: return null

            if (entry.numGroups == 0) {
                entry.numGroups = shard.numGroups
                entry.fecShards = arrayOfNulls(shard.numGroups)
            } else if (entry.numGroups != shard.numGroups) {
                return null
            }
            val shards = entry.fecShards ?: return null
            if (shards[shard.groupIdx] != null) {
                return ReassembledFrame(complete = false, frameId = shard.frameId)
            }
            shards[shard.groupIdx] = shard
            tryRecoverGroup(entry, shard.groupIdx)

            return if (entry.receivedCount >= entry.totalChunks) {
                finalizeFrame(entry, nowMs)
            } else {
                ReassembledFrame(complete = false, frameId = shard.frameId)
            }
        }

        if (!CrProtocol.isCrckDatagram(buf, length)) {
            return null
        }

        val chunk = try {
            CrProtocol.decodeCrckChunk(buf, length)
        } catch (_: Exception) {
            return null
        }

        if (chunk.totalChunks > maxTotalChunks) {
            return null
        }
        if (recentlyCompleted.containsKey(chunk.frameId)) {
            return ReassembledFrame(complete = false, frameId = chunk.frameId)
        }

        val entry = getOrCreatePending(
            frameId = chunk.frameId,
            totalChunks = chunk.totalChunks,
            isKeyframe = chunk.isKeyframe,
            isAudio = chunk.isAudio,
            nowMs = nowMs,
        ) ?: return null

        if (entry.chunks[chunk.chunkIdx] != null) {
            return ReassembledFrame(complete = false, frameId = chunk.frameId)
        }

        entry.chunks[chunk.chunkIdx] = chunk.payload
        entry.receivedCount++

        if (entry.receivedCount < entry.totalChunks && entry.numGroups > 0) {
            tryRecoverGroup(entry, chunk.chunkIdx % entry.numGroups)
        }

        if (entry.receivedCount < entry.totalChunks) {
            return ReassembledFrame(complete = false, frameId = chunk.frameId)
        }

        return finalizeFrame(entry, nowMs)
    }

    fun clear() {
        pending.clear()
        recentlyCompleted.clear()
    }
}
