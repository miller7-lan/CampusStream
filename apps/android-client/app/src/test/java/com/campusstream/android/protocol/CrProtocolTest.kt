package com.campusstream.android.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CrProtocolTest {

    @Test
    fun roundTripVideoAndAudioCrPackets() {
        val sampleH264 = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x11)
        val pkt = CrProtocol.encodeCrVideoPacket(
            seq = 42L,
            width = 2560,
            height = 1440,
            fps = 120,
            presetId = "ultra",
            isKeyframe = true,
            codec = "h264",
            tCapUs = 1000001L,
            tEncUs = 1003501L,
            tSendUs = 1004001L,
            payload = sampleH264,
        )
        assertEquals(CrConstants.CR_HEADER_BYTES + sampleH264.size, pkt.size)
        val decoded = CrProtocol.decodeCrPacket(pkt) as CrPacket.Video
        assertEquals(42L, decoded.seq)
        assertEquals(2560, decoded.width)
        assertEquals(1440, decoded.height)
        assertEquals(120, decoded.fps)
        assertEquals("ultra", decoded.presetId)
        assertTrue(decoded.isKeyframe)
        assertEquals("h264", decoded.codec)
        assertEquals(1000001L, decoded.tCapUs)
        assertEquals(1003501L, decoded.tEncUs)
        assertEquals(1004001L, decoded.tSendUs)
        assertArrayEquals(sampleH264, decoded.payload)

        val pcm = ByteArray(1920) { (it and 0xff).toByte() }
        val audioPkt = CrProtocol.encodeCrAudioPacket(
            seq = 9L,
            sampleRate = 48000,
            channels = 2,
            frameMs = 10,
            codec = "pcm",
            tCapUs = 5555L,
            tSendUs = 6666L,
            payload = pcm,
        )
        val decAudio = CrProtocol.decodeCrPacket(audioPkt) as CrPacket.Audio
        assertEquals(9L, decAudio.seq)
        assertEquals(48000, decAudio.sampleRate)
        assertEquals(2, decAudio.channels)
        assertEquals(10, decAudio.frameMs)
        assertEquals("pcm", decAudio.codec)
        assertArrayEquals(pcm, decAudio.payload)
    }

    @Test
    fun fragmentAndReassembleOutOfOrderAndDuplicateChunks() {
        val bigPayload = ByteArray(12_500) { ((it * 7) and 0xff).toByte() }
        val cr = CrProtocol.encodeCrVideoPacket(
            seq = 777L,
            width = 1920,
            height = 1080,
            fps = 60,
            presetId = "balanced",
            isKeyframe = true,
            codec = "hevc",
            tCapUs = 12345L,
            tEncUs = 12500L,
            tSendUs = 12600L,
            payload = bigPayload,
        )

        val chunks = CrProtocol.fragmentCrPacketForUdp(cr, frameId = 99L, isKeyframe = true)
        assertTrue(chunks.size > 5)

        var now = 1000L
        val reassembler = UdpFrameReassembler(maxInFlight = 16, ttlMs = 150L, nowMsProvider = { now })

        // Feed chunks in reverse order + duplicate chunk
        for (i in chunks.indices.reversed()) {
            if (i == 0) break // hold last chunk
            val r = reassembler.pushDatagram(chunks[i])
            assertNotNull(r)
            assertEquals(false, r!!.complete)
        }
        val dup = reassembler.pushDatagram(chunks[1])
        assertNotNull(dup)
        assertEquals(false, dup!!.complete)

        val done = reassembler.pushDatagram(chunks[0])
        assertNotNull(done)
        assertTrue(done!!.complete)
        val video = done.packet as CrPacket.Video
        assertEquals(777L, video.seq)
        assertEquals("hevc", video.codec)
        assertArrayEquals(bigPayload, video.payload)
    }

    @Test
    fun keyframeEvictsOlderIncompleteVideoAndTtlExpires() {
        var now = 100L
        val reassembler = UdpFrameReassembler(maxInFlight = 8, ttlMs = 150L, nowMsProvider = { now })

        val frame1 = CrProtocol.encodeCrVideoPacket(seq = 1L, payload = ByteArray(4000) { 1 })
        val f1Chunks = CrProtocol.fragmentCrPacketForUdp(frame1, frameId = 1L, isKeyframe = false)
        // Push only first chunk of delta frame 1
        assertEquals(false, reassembler.pushDatagram(f1Chunks[0])!!.complete)

        now += 50L
        // Arrive complete keyframe 2 -> evicts stale frame 1
        val frame2 = CrProtocol.encodeCrVideoPacket(seq = 2L, isKeyframe = true, payload = ByteArray(200) { 2 })
        val res2 = reassembler.pushDatagram(frame2)
        assertTrue(res2!!.complete)
        assertEquals(1L, reassembler.droppedCount)

        // Push partial frame 3, advance past TTL, push frame 4 -> expired
        val frame3 = CrProtocol.encodeCrVideoPacket(seq = 3L, payload = ByteArray(4000) { 3 })
        val f3Chunks = CrProtocol.fragmentCrPacketForUdp(frame3, frameId = 3L, isKeyframe = false)
        reassembler.pushDatagram(f3Chunks[0])
        now += 200L
        reassembler.sweep(now)
        assertEquals(2L, reassembler.droppedCount)
    }

    @Test
    fun udpHandshakeKeepaliveAndInputPacketsMatchWireLayout() {
        val nonce = byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8)
        val hello = CrProtocol.encodeUdpHello("tok_abc", nonce)
        assertEquals("CRUH", String(hello, 0, 4, Charsets.US_ASCII))
        assertEquals(7, ByteBuffer.wrap(hello, 4, 2).order(ByteOrder.LITTLE_ENDIAN).short.toInt())
        assertArrayEquals(nonce, hello.copyOfRange(6, 14))
        assertEquals("tok_abc", String(hello, 14, 7, Charsets.US_ASCII))

        val ackBuf = ByteArray(16)
        ByteBuffer.wrap(ackBuf).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("CRUA".toByteArray(Charsets.US_ASCII))
            put(nonce)
            putInt(8)
        }
        val ack = CrProtocol.decodeUdpAck(ackBuf)
        assertNotNull(ack)
        assertArrayEquals(nonce, ack!!.clientNonce)
        assertEquals(8L, ack.hostIfIndex)
        assertNull(CrProtocol.decodeUdpAck(ByteArray(4)))

        val ka = CrProtocol.encodeUdpKeepalive("tok_abc")
        assertEquals("CRUK", String(ka, 0, 4, Charsets.US_ASCII))

        val inp = CrProtocol.encodeUdpInput("tok_abc", """{"type":"input_mouse","buttons":1}""")
        assertEquals("CRUI", String(inp, 0, 4, Charsets.US_ASCII))
    }

    @Test
    fun decodesNodeGeneratedPacketCrossWireVector() {
        val raw = java.util.Base64.getDecoder().decode(
            "Q1IBAXsAAACABzgEPAIAALFo3joAAAAAEHfeOgAAAAD4et46AAAAAAAAAAFnQgAfAAAAAWWI"
        )
        val decoded = CrProtocol.decodeCrPacket(raw) as CrPacket.Video
        assertEquals(123L, decoded.seq)
        assertEquals(1920, decoded.width)
        assertEquals(1080, decoded.height)
        assertEquals(60, decoded.fps)
        assertEquals("ultra", decoded.presetId)
        assertEquals("h264", decoded.codec)
        assertTrue(decoded.isKeyframe)
        val expectedHex = "000000016742001f000000016588"
        val actualHex = decoded.payload.joinToString("") { "%02x".format(it) }
        assertEquals(expectedHex, actualHex)
        assertEquals(14, decoded.payload.size)
    }

    @Test
    fun crcfRecoversSinglePacketLossAndIgnoresTrailingParityShards() {
        val payload = ByteArray(10_500) { ((it * 13 + 5) and 0xff).toByte() }
        val cr = CrProtocol.encodeCrVideoPacket(
            seq = 321L,
            width = 2560,
            height = 1440,
            fps = 60,
            presetId = "ultra",
            isKeyframe = true,
            codec = "h264",
            payload = payload,
        )
        val dataChunks = CrProtocol.fragmentCrPacketForUdp(cr, frameId = 500L, isKeyframe = true)
        assertTrue(dataChunks.size >= 8)
        val fecShards = CrProtocol.encodeCrcfShards(dataChunks, frameId = 500L, fecPercent = 15)
        assertEquals(2, fecShards.size)

        // Verify exact 18-byte LE CRCF header layout
        val bb0 = ByteBuffer.wrap(fecShards[0]).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("CRCF", String(fecShards[0], 0, 4, Charsets.US_ASCII))
        assertEquals(500L, bb0.getInt(4).toLong() and 0xFFFF_FFFFL)
        assertEquals(0, bb0.getShort(8).toInt() and 0xFFFF)
        assertEquals(2, bb0.getShort(10).toInt() and 0xFFFF)
        assertEquals(dataChunks.size, bb0.getShort(12).toInt() and 0xFFFF)

        var now = 1000L
        val reassembler = UdpFrameReassembler(maxInFlight = 16, ttlMs = 200L, nowMsProvider = { now })

        // Drop chunk 2 (belongs to group 0)
        for (i in dataChunks.indices) {
            if (i == 2) continue
            val r = reassembler.pushDatagram(dataChunks[i])
            assertNotNull(r)
            assertEquals(false, r!!.complete)
        }

        // Feed parity shard 0 -> immediately recovers chunk 2 and completes frame
        val completed = reassembler.pushDatagram(fecShards[0])
        assertNotNull(completed)
        assertTrue(completed!!.complete)
        val vid = completed.packet as CrPacket.Video
        assertEquals(321L, vid.seq)
        assertArrayEquals(payload, vid.payload)
        assertEquals(1L, reassembler.fecRecoveredChunks)
        assertEquals(1L, reassembler.fecRecoveredFrames)
        assertEquals(0L, reassembler.droppedCount)

        // Trailing shard 1 arrives after completion -> must NOT create ghost pending entry or drop
        val trailing = reassembler.pushDatagram(fecShards[1])
        assertNotNull(trailing)
        assertEquals(false, trailing!!.complete)
        now += 500L
        reassembler.sweep(now)
        assertEquals(0L, reassembler.droppedCount)
    }

    @Test
    fun crcfRecoversThreePacketConsecutiveBurstLoss() {
        val payload = ByteArray(16_000) { ((it * 29 + 3) and 0xff).toByte() }
        val cr = CrProtocol.encodeCrVideoPacket(
            seq = 888L,
            width = 1920,
            height = 1080,
            fps = 60,
            presetId = "balanced",
            isKeyframe = false,
            codec = "hevc",
            payload = payload,
        )
        val dataChunks = CrProtocol.fragmentCrPacketForUdp(cr, frameId = 701L, isKeyframe = false)
        assertEquals(12, dataChunks.size)
        val fecShards = CrProtocol.encodeCrcfShards(dataChunks, frameId = 701L, fecPercent = 25)
        assertEquals(3, fecShards.size) // ceil(12 * 0.25) = 3 interleaved groups

        val reassembler = UdpFrameReassembler(maxInFlight = 16, ttlMs = 250L)

        // Drop 3 consecutive packets: chunks 3, 4, 5 (one in each of groups 0, 1, 2)
        val droppedSet = setOf(3, 4, 5)
        for (i in dataChunks.indices) {
            if (i in droppedSet) continue
            val r = reassembler.pushDatagram(dataChunks[i])
            assertEquals(false, r!!.complete)
        }

        // Send CRCF shard 2 first, then 0, then 1 (even out of order)
        assertEquals(false, reassembler.pushDatagram(fecShards[2])!!.complete)
        assertEquals(false, reassembler.pushDatagram(fecShards[0])!!.complete)
        val done = reassembler.pushDatagram(fecShards[1])
        assertNotNull(done)
        assertTrue(done!!.complete)

        val vid = done.packet as CrPacket.Video
        assertEquals(888L, vid.seq)
        assertEquals("hevc", vid.codec)
        assertArrayEquals(payload, vid.payload)
        assertEquals(3L, reassembler.fecRecoveredChunks)
        assertEquals(1L, reassembler.fecRecoveredFrames)
        assertEquals(0L, reassembler.droppedCount)
    }

    @Test
    fun crcfRecoversShortFinalChunkWithExactLengthViaXorChunkLen() {
        // Choose payload so last chunk is tiny (e.g. 29 bytes vs 1384 bytes for earlier chunks)
        val crSize = CrConstants.MAX_CHUNK_PAYLOAD * 3 + 29
        val payloadSize = crSize - CrConstants.CR_HEADER_BYTES
        val payload = ByteArray(payloadSize) { ((it * 17 + 9) and 0xff).toByte() }
        val cr = CrProtocol.encodeCrVideoPacket(
            seq = 999L,
            width = 1920,
            height = 1080,
            fps = 60,
            presetId = "ultra",
            isKeyframe = false,
            codec = "h264",
            payload = payload,
        )
        assertEquals(crSize, cr.size)
        val dataChunks = CrProtocol.fragmentCrPacketForUdp(cr, frameId = 802L)
        assertEquals(4, dataChunks.size)
        assertEquals(29, CrProtocol.decodeCrckChunk(dataChunks.last()).chunkPayloadLen)

        val fecShards = CrProtocol.encodeCrcfShards(dataChunks, frameId = 802L, fecPercent = 25)
        assertEquals(1, fecShards.size)

        val reassembler = UdpFrameReassembler(maxInFlight = 16, ttlMs = 250L)

        // Even test CRCF shard arriving FIRST before data chunks 0, 1, 2 (chunk 3 lost!)
        assertEquals(false, reassembler.pushDatagram(fecShards[0])!!.complete)
        assertEquals(false, reassembler.pushDatagram(dataChunks[0])!!.complete)
        assertEquals(false, reassembler.pushDatagram(dataChunks[1])!!.complete)
        val done = reassembler.pushDatagram(dataChunks[2])
        assertNotNull(done)
        assertTrue(done!!.complete)

        val vid = done.packet as CrPacket.Video
        assertEquals(payloadSize, vid.payload.size)
        assertArrayEquals(payload, vid.payload)
        assertEquals(1L, reassembler.fecRecoveredChunks)
        assertEquals(1L, reassembler.fecRecoveredFrames)
        assertEquals(0L, reassembler.droppedCount)
    }

    @Test
    fun decodesAndRecoversNodeGeneratedCrcfCrossWireVector() {
        val dec = java.util.Base64.getDecoder()
        val d0 = dec.decode("Q1JDSwkDAAAAAAIAQAABAENSAQEqAAAAgAc4BDwCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo=")
        val f0 = dec.decode("Q1JDRgkDAAAAAAEAAgBAAGQAGQhbW3BaWlraXWJeZlhaWlpaWlpaWlpaWlpaWlpaWlpaWlpaAAAAAFpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWg==")

        val shard = CrProtocol.decodeCrcfShard(f0)
        assertEquals(777L, shard.frameId)
        assertEquals(0, shard.groupIdx)
        assertEquals(1, shard.numGroups)
        assertEquals(2, shard.totalDataChunks)
        assertEquals(64, shard.payloadLen)
        assertEquals(64 xor 36, shard.xorChunkLen)

        val reassembler = UdpFrameReassembler(maxInFlight = 8, ttlMs = 250L)
        assertEquals(false, reassembler.pushDatagram(d0)!!.complete)
        val res = reassembler.pushDatagram(f0)
        assertNotNull(res)
        assertTrue(res!!.complete)
        val vid = res.packet as CrPacket.Video
        assertEquals(42L, vid.seq)
        assertEquals(1920, vid.width)
        assertEquals(1080, vid.height)
        assertEquals(60, vid.fps)
        assertEquals("ultra", vid.presetId)
        assertTrue(vid.isKeyframe)
        assertArrayEquals(ByteArray(60) { 0x5A.toByte() }, vid.payload)
        assertEquals(1L, reassembler.fecRecoveredChunks)
        assertEquals(1L, reassembler.fecRecoveredFrames)
        assertEquals(0L, reassembler.droppedCount)
    }
}
