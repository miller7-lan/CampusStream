package com.campusstream.android.media

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import com.campusstream.android.protocol.CrPacket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class NativeAudioPlayer {
    private val queue = LinkedBlockingQueue<CrPacket.Audio>(24)
    private val running = AtomicBoolean(true)
    @Volatile var muted: Boolean = false

    private var track: AudioTrack? = null
    private var opusCodec: MediaCodec? = null
    private var opusFailed = false
    private var activeRate = 0
    private var activeChannels = 0

    private val worker = Thread({ loop() }, "CampusAudioPlay").apply {
        isDaemon = true
        start()
    }

    fun enqueue(pkt: CrPacket.Audio) {
        if (!running.get() || muted) return
        if (!queue.offer(pkt)) {
            queue.poll()
            queue.offer(pkt)
        }
    }

    private fun loop() {
        val info = MediaCodec.BufferInfo()
        while (running.get()) {
            val pkt = try {
                queue.poll(100, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                break
            } ?: continue
            if (muted || pkt.payload.isEmpty()) continue

            val sr = pkt.sampleRate.coerceIn(8000, 96000)
            val ch = pkt.channels.coerceIn(1, 2)
            ensureTrack(sr, ch)

            if (pkt.codec == "pcm") {
                track?.write(pkt.payload, 0, pkt.payload.size)
            } else {
                decodeAndPlayOpus(pkt, sr, ch, info)
            }
        }
        releaseInternal()
    }

    private fun ensureTrack(sampleRate: Int, channels: Int) {
        if (track != null && activeRate == sampleRate && activeChannels == channels) return
        releaseTrackOnly()
        val chMask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
        val minBuf = AudioTrack.getMinBufferSize(sampleRate, chMask, AudioFormat.ENCODING_PCM_16BIT)
            .coerceAtLeast(sampleRate / 10)
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
            .build()
        val fmt = AudioFormat.Builder()
            .setSampleRate(sampleRate)
            .setChannelMask(chMask)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build()
        track = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(minBuf)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
            .build().also { it.play() }
        activeRate = sampleRate
        activeChannels = channels
    }

    private fun decodeAndPlayOpus(
        pkt: CrPacket.Audio,
        sampleRate: Int,
        channels: Int,
        info: MediaCodec.BufferInfo,
    ) {
        if (opusFailed) return
        if (opusCodec == null) {
            try {
                val mc = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
                val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, sampleRate, channels)
                format.setByteBuffer("csd-0", buildOpusHead(sampleRate, channels))
                format.setByteBuffer("csd-1", longLeBuffer(6_500_000L))
                format.setByteBuffer("csd-2", longLeBuffer(80_000_000L))
                mc.configure(format, null, null, 0)
                mc.start()
                opusCodec = mc
            } catch (_: Exception) {
                opusFailed = true
                return
            }
        }

        val mc = opusCodec ?: return
        try {
            val inIdx = mc.dequeueInputBuffer(5000L)
            if (inIdx >= 0) {
                val buf = mc.getInputBuffer(inIdx)
                if (buf != null) {
                    buf.clear()
                    buf.put(pkt.payload)
                    mc.queueInputBuffer(inIdx, 0, pkt.payload.size, pkt.tCapUs, 0)
                }
            }
            var outIdx = mc.dequeueOutputBuffer(info, 0L)
            while (outIdx >= 0) {
                val outBuf = mc.getOutputBuffer(outIdx)
                if (outBuf != null && info.size > 0) {
                    val pcm = ByteArray(info.size)
                    outBuf.position(info.offset)
                    outBuf.get(pcm, 0, info.size)
                    track?.write(pcm, 0, pcm.size)
                }
                mc.releaseOutputBuffer(outIdx, false)
                outIdx = mc.dequeueOutputBuffer(info, 0L)
            }
        } catch (_: Exception) {
            try { mc.stop() } catch (_: Exception) {}
            try { mc.release() } catch (_: Exception) {}
            opusCodec = null
        }
    }

    private fun buildOpusHead(sampleRate: Int, channels: Int): ByteBuffer {
        val bb = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN)
        bb.put("OpusHead".toByteArray(Charsets.US_ASCII))
        bb.put(1) // version
        bb.put(channels.toByte())
        bb.putShort(312) // pre-skip
        bb.putInt(sampleRate)
        bb.putShort(0) // output gain
        bb.put(0) // mapping family 0
        bb.flip()
        return bb
    }

    private fun longLeBuffer(v: Long): ByteBuffer =
        ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).apply { flip() }

    private fun releaseTrackOnly() {
        try { track?.stop() } catch (_: Exception) {}
        try { track?.release() } catch (_: Exception) {}
        track = null
    }

    private fun releaseInternal() {
        releaseTrackOnly()
        try { opusCodec?.stop() } catch (_: Exception) {}
        try { opusCodec?.release() } catch (_: Exception) {}
        opusCodec = null
    }

    fun release() {
        running.set(false)
        worker.interrupt()
        queue.clear()
    }
}
