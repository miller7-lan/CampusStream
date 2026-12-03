package com.campusstream.android.net

import android.os.Build
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.protocol.CrProtocol
import com.campusstream.android.protocol.UdpFrameReassembler
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class RemoteDisplayInfo(
    val id: String,
    val name: String,
    val width: Int,
    val height: Int,
    val isPrimary: Boolean,
)

data class RemotePresetInfo(
    val id: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val bitrateKbps: Int,
    val codec: String = "h264",
    val rc: String = "vbr",
    val gopSeconds: Int = 3,
    val fecPercent: Int = 15,
)

data class HudStats(
    val transport: String,
    val codec: String,
    val width: Int,
    val height: Int,
    val fps: Float,
    val decodedFps: Float,
    val displayedFps: Float,
    val renderedFps: Float,
    val p95FrameMs: Float,
    val maxFrameMs: Float,
    val pacingEnabled: Boolean,
    val mbps: Float,
    val rttMs: Float,
    val framesReceived: Long,
    val activePresetId: String,
    val droppedFrames: Long = 0L,
    val fecRecoveredFrames: Long = 0L,
    val fecRecoveredChunks: Long = 0L,
    val fecPercent: Int = 15,
)

class CampusStreamClient(
    private val host: String,
    private val httpsPort: Int,
    private val udpPortHint: Int,
    private val pin: String,
    private val expectedCertSha256: String?,
    private val preferUdp: Boolean = true,
    initialFecPercent: Int = 15,
    autoReconnect: Boolean = true,
    private val decodedFrameCounter: (() -> Int)? = null,
    private val renderedFrameCounter: (() -> Int)? = null,
    private val surfaceDrawSnapshotProvider: (() -> SurfaceDrawMetrics.DrawSnapshot)? = null,
    private val pacingEnabledProvider: (() -> Boolean)? = null,
    private val currentCodecProvider: (() -> String)? = null,
    private val listener: Listener,
) {
    interface Listener {
        fun onAuthOk(
            hostName: String,
            transport: String,
            observedCertSha256: String?,
            displays: List<RemoteDisplayInfo>,
            presets: List<RemotePresetInfo>,
            activeDisplayId: String?,
            activePresetId: String,
        )
        fun onVideoPacket(packet: CrPacket.Video)
        fun onAudioPacket(packet: CrPacket.Audio)
        fun onPresetChanged(presetId: String)
        fun onPresetDetailsChanged(
            presetId: String,
            width: Int,
            height: Int,
            fps: Int,
            bitrateKbps: Int,
            codec: String,
            rc: String,
            gopSeconds: Int,
            fecPercent: Int,
        ) {}
        fun onDisplayChanged(displayId: String, presetId: String?)
        fun onClipboardText(text: String)
        fun onHudStats(stats: HudStats)
        fun onTransportChanged(transport: String, autoFallback: Boolean) {}
        fun onReconnecting(attempt: Int, maxAttempts: Int, delayMs: Long) {}
        fun onReconnected() {}
        fun onStatus(message: String)
        fun onError(message: String)
        fun onDisconnected(reason: String)
    }

    private val closed = AtomicBoolean(false)
    private val authenticated = AtomicBoolean(false)
    private val authRejected = AtomicBoolean(false)
    private val autoFallbackTriggered = AtomicBoolean(false)
    private val reconnecting = AtomicBoolean(false)
    private val reconnectAttempt = AtomicInteger(0)
    private val seqCounter = AtomicInteger(1)
    private val pingSeq = AtomicInteger(1)

    @Volatile var autoReconnectEnabled: Boolean = autoReconnect
    @Volatile var activeFecPercent: Int = initialFecPercent.coerceIn(0, 30)
        private set

    @Volatile private var desiredUseUdp: Boolean = preferUdp
    @Volatile private var httpClient: OkHttpClient? = null
    @Volatile private var ws: WebSocket? = null
    @Volatile private var udpSocket: DatagramSocket? = null
    @Volatile private var udpRecvThread: Thread? = null
    @Volatile private var scheduler: ScheduledExecutorService? = null

    private val reconnectLock = Any()
    private var reconnectTask: ScheduledFuture<*>? = null
    private val reconnectScheduler: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "CampusReconnect").apply { isDaemon = true }
        }

    @Volatile private var sessionToken: String = ""
    @Volatile private var resolvedUdpPort: Int = udpPortHint
    @Volatile private var activeTransport: String = if (preferUdp) "udp" else "wss"
    @Volatile private var observedCertSha256: String? = expectedCertSha256
    @Volatile private var activePresetId: String = "balanced"
    @Volatile private var activeCodec: String = "h264"
    @Volatile private var lastWidth: Int = 0
    @Volatile private var lastHeight: Int = 0
    @Volatile private var lastRttMs: Float = 0f

    private val frameCountTotal = AtomicLong(0)
    private val droppedCountTotal = AtomicLong(0)
    private val fecRecoveredFramesTotal = AtomicLong(0)
    private val fecRecoveredChunksTotal = AtomicLong(0)
    private val windowFrames = AtomicInteger(0)
    private val windowBytes = AtomicLong(0)
    @Volatile private var windowStartNs = System.nanoTime()
    @Volatile private var lastIdrReqMs = 0L

    private val lossWindowLock = Any()
    private val udpLossTimestampsMs = ArrayDeque<Long>()
    private val decoderLossTimestampsMs = ArrayDeque<Long>()

    private val udpExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "CampusUdpSend").apply { isDaemon = true }
    }

    fun connect() {
        desiredUseUdp = preferUdp
        startConnection(useUdp = preferUdp)
    }

    fun switchTransport(useUdp: Boolean) {
        if (closed.get()) return
        val target = if (useUdp) "udp" else "wss"
        desiredUseUdp = useUdp
        if (activeTransport == target && authenticated.get()) return
        autoFallbackTriggered.set(false)
        clearLossWindows()
        cancelPendingReconnect()
        listener.onStatus(if (useUdp) "正在切换为 UDP + FEC 极速通道..." else "正在切换为 WSS 稳定通道...")
        startConnection(useUdp = useUdp)
    }

    fun reportVideoDiscontinuity() {
        if (closed.get()) return
        droppedCountTotal.incrementAndGet()
        if (activeTransport != "udp" || autoFallbackTriggered.get()) return
        val now = System.currentTimeMillis()
        val shouldFallback = synchronized(lossWindowLock) {
            pruneOld(decoderLossTimestampsMs, now, UDP_FALLBACK_WINDOW_MS)
            decoderLossTimestampsMs.addLast(now)
            decoderLossTimestampsMs.size >= UDP_FALLBACK_DROP_THRESHOLD
        }
        if (shouldFallback) {
            triggerAutoWssFallback("检测到 Wi-Fi UDP 连续丢帧，已自动切换 WSS 零花屏通道")
        }
    }

    private fun recordUdpReassemblyDrops(newDrops: Int) {
        if (newDrops <= 0 || closed.get()) return
        droppedCountTotal.addAndGet(newDrops.toLong())
        if (activeTransport != "udp" || autoFallbackTriggered.get()) return
        val now = System.currentTimeMillis()
        val shouldFallback = synchronized(lossWindowLock) {
            pruneOld(udpLossTimestampsMs, now, UDP_FALLBACK_WINDOW_MS)
            repeat(newDrops.coerceAtMost(8)) { udpLossTimestampsMs.addLast(now) }
            udpLossTimestampsMs.size >= UDP_FALLBACK_DROP_THRESHOLD
        }
        if (shouldFallback) {
            triggerAutoWssFallback("检测到 Wi-Fi UDP 后向纠错不可恢复丢包，已自动切换 WSS 通道")
        }
    }

    private fun triggerAutoWssFallback(reason: String) {
        if (!autoFallbackTriggered.compareAndSet(false, true)) return
        desiredUseUdp = false
        clearLossWindows()
        listener.onStatus(reason)
        listener.onTransportChanged("wss", true)
        startConnection(useUdp = false)
    }

    private fun clearLossWindows() {
        synchronized(lossWindowLock) {
            udpLossTimestampsMs.clear()
            decoderLossTimestampsMs.clear()
        }
    }

    private fun cancelPendingReconnect() {
        synchronized(reconnectLock) {
            reconnectTask?.cancel(false)
            reconnectTask = null
        }
    }

    private fun pruneOld(deque: ArrayDeque<Long>, nowMs: Long, windowMs: Long) {
        while (deque.isNotEmpty() && nowMs - deque.first() > windowMs) {
            deque.removeFirst()
        }
    }

    private fun startConnection(useUdp: Boolean) {
        if (closed.get()) return
        cancelPendingReconnect()
        cleanupSocketsOnly()
        authenticated.set(false)
        activeTransport = if (useUdp) "udp" else "wss"

        val client = TlsPinning.buildPinnedClient(expectedCertSha256) { sha ->
            observedCertSha256 = sha
        }
        httpClient = client

        val req = Request.Builder()
            .url("wss://$host:$httpsPort/ws")
            .build()

        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (closed.get() || ws !== webSocket) return
                val fecPct = activeFecPercent.coerceIn(0, 30)
                val auth = JSONObject()
                    .put("type", "auth")
                    .put("pin", pin)
                    .put("clientType", "android")
                    .put("clientName", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
                    .put("mediaTransport", if (useUdp) "udp" else "wss")
                    .put("fecPercent", fecPct)
                    .put("mediaFecPercent", fecPct)
                webSocket.send(auth.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (closed.get() || ws !== webSocket) return
                handleTextMessage(webSocket, text, useUdp)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (closed.get() || ws !== webSocket) return
                handleBinaryPacket(bytes.toByteArray())
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handleTransientSocketLoss(webSocket, t.message ?: "网络异常", isExplicitError = true)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                val msg = reason.ifEmpty { "会话已断开 ($code)" }
                handleTransientSocketLoss(webSocket, msg, isExplicitError = false)
            }
        })
    }

    private fun handleTransientSocketLoss(webSocket: WebSocket, reason: String, isExplicitError: Boolean) {
        if (closed.get()) return
        synchronized(reconnectLock) {
            if (ws !== webSocket) return
            ws = null
        }
        cleanupSocketsOnly()

        if (authRejected.get() || !autoReconnectEnabled) {
            if (isExplicitError) listener.onError("连接失败: $reason")
            listener.onDisconnected(reason)
            return
        }

        val attempt = reconnectAttempt.incrementAndGet()
        if (attempt > MAX_RECONNECT_ATTEMPTS) {
            reconnecting.set(false)
            if (isExplicitError) listener.onError("连接失败: $reason")
            listener.onDisconnected("重连 ${MAX_RECONNECT_ATTEMPTS} 次未恢复: $reason")
            return
        }

        val delayMs = reconnectBackoffMs(attempt)
        reconnecting.set(true)
        listener.onReconnecting(attempt, MAX_RECONNECT_ATTEMPTS, delayMs)
        listener.onStatus(String.format("%.1fs 后自动重连 (%d/%d)...", delayMs / 1000f, attempt, MAX_RECONNECT_ATTEMPTS))

        synchronized(reconnectLock) {
            reconnectTask?.cancel(false)
            if (!closed.get()) {
                try {
                    reconnectTask = reconnectScheduler.schedule({
                        if (closed.get() || authRejected.get()) return@schedule
                        startConnection(useUdp = desiredUseUdp)
                    }, delayMs, TimeUnit.MILLISECONDS)
                } catch (_: RejectedExecutionException) {
                }
            }
        }
    }

    private fun handleTextMessage(webSocket: WebSocket, text: String, requestedUdp: Boolean) {
        val obj = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (obj.optString("type")) {
            "auth_ok" -> {
                authenticated.set(true)
                val wasReconnecting = reconnecting.getAndSet(false) || reconnectAttempt.getAndSet(0) > 0
                sessionToken = obj.optString("sessionToken", "")
                resolvedUdpPort = obj.optInt("hostUdpPort", obj.optInt("udpPort", udpPortHint))
                val hostName = obj.optString("hostName", host)
                val activeDisp = obj.optString("activeDisplay", "").takeIf { it.isNotEmpty() }
                val activePresetObj = obj.optJSONObject("activePreset")
                activePresetId = activePresetObj?.optString("id", "balanced") ?: "balanced"
                val rawCodec = activePresetObj?.optString("codec", "") ?: ""
                if (rawCodec.contains("hevc", ignoreCase = true) || rawCodec.contains("265")) {
                    activeCodec = "hevc"
                } else if (rawCodec.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (activePresetObj != null && activePresetObj.has("fecPercent")) {
                    activeFecPercent = activePresetObj.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
                }

                val displays = parseDisplays(obj.optJSONArray("displays"))
                val presets = parsePresets(obj.optJSONArray("presets"))

                startLoops()
                if (wasReconnecting) {
                    listener.onReconnected()
                }

                if (requestedUdp && resolvedUdpPort in 1..65535) {
                    startUdpPath(hostName, displays, presets, activeDisp)
                } else {
                    activeTransport = "wss"
                    listener.onAuthOk(
                        hostName,
                        "wss",
                        observedCertSha256,
                        displays,
                        presets,
                        activeDisp,
                        activePresetId,
                    )
                    if (activePresetObj != null) {
                        notifyPresetDetails(activePresetObj)
                    }
                    requestIdr(force = true)
                }
            }

            "auth_error" -> {
                authRejected.set(true)
                val msg = obj.optString("message", obj.optString("code", "认证失败"))
                listener.onError("认证失败: $msg")
                disconnect()
                listener.onDisconnected(msg)
            }

            "clock_pong" -> {
                val t0 = obj.optLong("clientSendUs", 0L)
                if (t0 > 0L) {
                    val nowUs = System.nanoTime() / 1000L
                    lastRttMs = ((nowUs - t0).coerceAtLeast(0L)) / 1000f
                }
            }

            "udp_registered" -> {
                activeTransport = "udp"
                listener.onStatus("UDP + FEC 高速通道已建立")
            }

            "preset_changed" -> {
                val p = obj.optJSONObject("preset")
                val id = p?.optString("id", "") ?: ""
                val c = p?.optString("codec", "") ?: ""
                if (c.contains("hevc", ignoreCase = true) || c.contains("265")) {
                    activeCodec = "hevc"
                } else if (c.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (p != null && p.has("fecPercent")) {
                    activeFecPercent = p.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
                }
                if (id.isNotEmpty()) {
                    activePresetId = id
                    listener.onPresetChanged(id)
                }
                if (p != null) {
                    notifyPresetDetails(p)
                }
            }

            "display_changed" -> {
                val dispId = obj.optString("displayId", "")
                val pObj = obj.optJSONObject("preset")
                val presetId = pObj?.optString("id", "")?.takeIf { it.isNotEmpty() }
                val c = pObj?.optString("codec", "") ?: ""
                if (c.contains("hevc", ignoreCase = true) || c.contains("265")) {
                    activeCodec = "hevc"
                } else if (c.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (presetId != null) activePresetId = presetId
                if (dispId.isNotEmpty()) {
                    listener.onDisplayChanged(dispId, presetId)
                }
                if (pObj != null) {
                    notifyPresetDetails(pObj)
                }
            }

            "clipboard_data" -> {
                listener.onClipboardText(obj.optString("text", ""))
            }

            "status" -> {
                val st = obj.optString("statusType", "STATUS")
                listener.onStatus(st)
            }

            "error" -> {
                val msg = obj.optString("message", obj.optString("code", "服务端错误"))
                listener.onError(msg)
            }
        }
    }

    private fun startUdpPath(
        hostName: String,
        displays: List<RemoteDisplayInfo>,
        presets: List<RemotePresetInfo>,
        activeDisp: String?,
    ) {
        val sock = DatagramSocket()
        sock.receiveBufferSize = 4 * 1024 * 1024
        sock.soTimeout = 500
        udpSocket = sock

        val nonce = ByteArray(8).also { SecureRandom().nextBytes(it) }
        val hello = CrProtocol.encodeUdpHello(sessionToken, nonce)
        val reassembler = UdpFrameReassembler(maxInFlight = 48, ttlMs = 250L)
        var prevUdpDrops = 0L
        var prevFecFrames = 0L
        var prevFecChunks = 0L

        fun syncReassemblerCounters() {
            val curFecFrames = reassembler.fecRecoveredFrames
            if (curFecFrames > prevFecFrames) {
                fecRecoveredFramesTotal.addAndGet(curFecFrames - prevFecFrames)
                prevFecFrames = curFecFrames
            }
            val curFecChunks = reassembler.fecRecoveredChunks
            if (curFecChunks > prevFecChunks) {
                fecRecoveredChunksTotal.addAndGet(curFecChunks - prevFecChunks)
                prevFecChunks = curFecChunks
            }
            val curDrops = reassembler.droppedCount
            if (curDrops > prevUdpDrops) {
                val delta = (curDrops - prevUdpDrops).toInt()
                prevUdpDrops = curDrops
                requestIdr(force = false)
                recordUdpReassemblyDrops(delta)
            }
        }

        udpRecvThread = Thread({
            try {
                val hostAddr = InetAddress.getByName(host)
                var acked = false
                val buf = ByteArray(2048)
                val pkt = DatagramPacket(buf, buf.size)
                var attempts = 0
                val startMs = System.currentTimeMillis()

                while (!closed.get() && !acked && attempts < 4) {
                    sock.send(DatagramPacket(hello, hello.size, hostAddr, resolvedUdpPort))
                    attempts++
                    val deadline = System.currentTimeMillis() + 400
                    while (!closed.get() && System.currentTimeMillis() < deadline) {
                        try {
                            sock.receive(pkt)
                            val ack = CrProtocol.decodeUdpAck(pkt.data, pkt.length)
                            if (ack != null && ack.clientNonce.contentEquals(nonce)) {
                                acked = true
                                break
                            }
                        } catch (_: java.net.SocketTimeoutException) {
                            break
                        }
                    }
                    if (System.currentTimeMillis() - startMs > 1800) break
                }

                if (closed.get()) return@Thread

                if (!acked) {
                    // UDP blocked by AP/firewall -> seamlessly fall back to WSS
                    try { sock.close() } catch (_: Exception) {}
                    if (udpSocket === sock) udpSocket = null
                    triggerAutoWssFallback("UDP 握手超时，自动切换为 WSS 稳定通道")
                    return@Thread
                }

                activeTransport = "udp"
                listener.onAuthOk(
                    hostName,
                    "udp",
                    observedCertSha256,
                    displays,
                    presets,
                    activeDisp,
                    activePresetId,
                )
                requestIdr(force = true)

                sock.soTimeout = 1000
                while (!closed.get() && udpSocket === sock) {
                    try {
                        sock.receive(pkt)
                        val res = reassembler.pushDatagram(pkt.data, pkt.length)
                        syncReassemblerCounters()
                        if (activeTransport != "udp") break
                        if (res != null && res.complete && res.packet != null) {
                            dispatchPacket(res.packet)
                        }
                    } catch (_: java.net.SocketTimeoutException) {
                        syncReassemblerCounters()
                        if (activeTransport != "udp") break
                    }
                }
            } catch (e: Exception) {
                if (!closed.get() && udpSocket === sock) {
                    triggerAutoWssFallback("UDP 通道异常，已切换 WSS: ${e.message}")
                }
            }
        }, "CampusUdpRecv").apply {
            isDaemon = true
            start()
        }
    }

    private fun handleBinaryPacket(raw: ByteArray) {
        val pkt = try {
            CrProtocol.decodeCrPacket(raw)
        } catch (_: Exception) {
            return
        }
        dispatchPacket(pkt)
    }

    private fun dispatchPacket(pkt: CrPacket) {
        when (pkt) {
            is CrPacket.Video -> {
                lastWidth = pkt.width
                lastHeight = pkt.height
                activeCodec = pkt.codec
                frameCountTotal.incrementAndGet()
                windowFrames.incrementAndGet()
                windowBytes.addAndGet(pkt.wireBytes.toLong())
                listener.onVideoPacket(pkt)
            }

            is CrPacket.Audio -> {
                windowBytes.addAndGet(pkt.wireBytes.toLong())
                listener.onAudioPacket(pkt)
            }
        }
    }

    private fun startLoops() {
        scheduler?.shutdownNow()
        val sched = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "CampusClientLoop").apply { isDaemon = true }
        }
        scheduler = sched
        windowStartNs = System.nanoTime()

        sched.scheduleAtFixedRate({
            if (closed.get() || !authenticated.get()) return@scheduleAtFixedRate
            val nowUs = System.nanoTime() / 1000L
            ws?.send(
                JSONObject()
                    .put("type", "clock_ping")
                    .put("seq", pingSeq.getAndIncrement())
                    .put("clientSendUs", nowUs)
                    .toString()
            )
            if (activeTransport == "udp" && sessionToken.isNotEmpty()) {
                val sock = udpSocket
                if (sock != null && !sock.isClosed) {
                    udpExecutor.execute {
                        try {
                            val ka = CrProtocol.encodeUdpKeepalive(sessionToken)
                            sock.send(DatagramPacket(ka, ka.size, InetAddress.getByName(host), resolvedUdpPort))
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }, 500, 2000, TimeUnit.MILLISECONDS)

        sched.scheduleAtFixedRate({
            if (closed.get() || !authenticated.get()) return@scheduleAtFixedRate
            val nowNs = System.nanoTime()
            val spanSec = ((nowNs - windowStartNs).coerceAtLeast(100_000_000L)) / 1_000_000_000f
            val frames = windowFrames.getAndSet(0)
            val rendered = renderedFrameCounter?.invoke() ?: frames
            val decoded = decodedFrameCounter?.invoke() ?: rendered
            val drawSnap = surfaceDrawSnapshotProvider?.invoke()
                ?: SurfaceDrawMetrics.DrawSnapshot(displayedCount = rendered, p95IntervalMs = 0f, maxIntervalMs = 0f)
            val displayedFps = drawSnap.displayedCount / spanSec
            val bytes = windowBytes.getAndSet(0L)
            windowStartNs = nowNs

            listener.onHudStats(
                HudStats(
                    transport = activeTransport.uppercase(),
                    codec = (currentCodecProvider?.invoke() ?: activeCodec).uppercase(),
                    width = lastWidth,
                    height = lastHeight,
                    fps = frames / spanSec,
                    decodedFps = decoded / spanSec,
                    displayedFps = displayedFps,
                    renderedFps = displayedFps,
                    p95FrameMs = drawSnap.p95IntervalMs,
                    maxFrameMs = drawSnap.maxIntervalMs,
                    pacingEnabled = pacingEnabledProvider?.invoke() ?: true,
                    mbps = (bytes * 8f) / spanSec / 1_000_000f,
                    rttMs = lastRttMs,
                    framesReceived = frameCountTotal.get(),
                    activePresetId = activePresetId,
                    droppedFrames = droppedCountTotal.get(),
                    fecRecoveredFrames = fecRecoveredFramesTotal.get(),
                    fecRecoveredChunks = fecRecoveredChunksTotal.get(),
                    fecPercent = activeFecPercent,
                )
            )
        }, 1000, 1000, TimeUnit.MILLISECONDS)
    }

    fun requestIdr(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastIdrReqMs < 1200) return
        lastIdrReqMs = now
        ws?.send(
            JSONObject()
                .put("type", "request_idr")
                .put("id", "idr_${seqCounter.getAndIncrement()}")
                .toString()
        )
    }

    fun setPreset(
        presetId: String? = null,
        width: Int? = null,
        height: Int? = null,
        fps: Int? = null,
        bitrateKbps: Int? = null,
        codec: String? = null,
        rc: String? = null,
        gopSeconds: Int? = null,
        fecPercent: Int? = null,
    ) {
        val obj = JSONObject()
            .put("type", "set_preset")
            .put("id", "preset_${seqCounter.getAndIncrement()}")
        if (!presetId.isNullOrBlank()) obj.put("presetId", presetId)
        if (width != null && width > 0) obj.put("width", width)
        if (height != null && height > 0) obj.put("height", height)
        if (fps != null && fps > 0) obj.put("fps", fps)
        if (bitrateKbps != null && bitrateKbps > 0) obj.put("bitrateKbps", bitrateKbps)
        if (!codec.isNullOrBlank()) obj.put("codec", codec)
        if (!rc.isNullOrBlank()) obj.put("rc", rc)
        if (gopSeconds != null && gopSeconds > 0) obj.put("gopSeconds", gopSeconds)
        if (fecPercent != null) {
            val clampedFec = fecPercent.coerceIn(0, 30)
            activeFecPercent = clampedFec
            obj.put("fecPercent", clampedFec)
        }
        ws?.send(obj.toString())
    }

    fun selectDisplay(displayId: String) {
        ws?.send(
            JSONObject()
                .put("type", "select_display")
                .put("id", "disp_${seqCounter.getAndIncrement()}")
                .put("displayId", displayId)
                .toString()
        )
    }

    fun requestClipboard() {
        ws?.send(
            JSONObject()
                .put("type", "clipboard_get")
                .put("id", "clip_get_${seqCounter.getAndIncrement()}")
                .toString()
        )
    }

    fun pushClipboard(text: String) {
        ws?.send(
            JSONObject()
                .put("type", "clipboard_set")
                .put("id", "clip_set_${seqCounter.getAndIncrement()}")
                .put("text", text)
                .toString()
        )
    }

    fun sendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int = 0) {
        val obj = JSONObject()
            .put("type", "input_mouse")
            .put("mode", "abs")
            .put("xNorm", xNorm.coerceIn(0f, 1f).toDouble())
            .put("yNorm", yNorm.coerceIn(0f, 1f).toDouble())
            .put("buttons", buttons)
        if (wheelY != 0) obj.put("wheelY", wheelY)
        sendInputPayload(obj)
    }

    fun sendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int = 0) {
        val obj = JSONObject()
            .put("type", "input_mouse")
            .put("mode", "rel")
            .put("dx", dx)
            .put("dy", dy)
            .put("buttons", buttons)
        if (wheelY != 0) obj.put("wheelY", wheelY)
        sendInputPayload(obj)
    }

    fun sendKey(scancode: Int, vk: Int, extended: Boolean, down: Boolean) {
        val obj = JSONObject()
            .put("type", "input_key")
            .put("scancode", scancode)
            .put("vk", vk)
            .put("extended", extended)
            .put("down", down)
        sendInputPayload(obj)
    }

    fun sendKeyCombo(keys: List<Triple<Int, Int, Boolean>>) {
        for ((sc, vk, ext) in keys) sendKey(sc, vk, ext, true)
        for ((sc, vk, ext) in keys.asReversed()) sendKey(sc, vk, ext, false)
    }

    fun sendTextUtf8(text: String) {
        if (text.isEmpty()) return
        val obj = JSONObject()
            .put("type", "input_key")
            .put("textUtf8", text)
        sendInputPayload(obj)
    }

    private fun sendInputPayload(obj: JSONObject) {
        if (closed.get() || !authenticated.get()) return
        val jsonStr = obj.toString()
        val sock = udpSocket
        if (activeTransport == "udp" && sock != null && !sock.isClosed && sessionToken.isNotEmpty()) {
            udpExecutor.execute {
                try {
                    val pkt = CrProtocol.encodeUdpInput(sessionToken, jsonStr)
                    sock.send(DatagramPacket(pkt, pkt.size, InetAddress.getByName(host), resolvedUdpPort))
                } catch (_: Exception) {
                    ws?.send(jsonStr)
                }
            }
        } else {
            ws?.send(jsonStr)
        }
    }

    private fun parseDisplays(arr: JSONArray?): List<RemoteDisplayInfo> {
        if (arr == null) return emptyList()
        val out = mutableListOf<RemoteDisplayInfo>()
        for (i in 0 until arr.length()) {
            val d = arr.optJSONObject(i) ?: continue
            val id = d.optString("displayId", d.optString("id", ""))
            if (id.isEmpty()) continue
            out.add(
                RemoteDisplayInfo(
                    id = id,
                    name = d.optString("name", id),
                    width = d.optInt("width", 1920),
                    height = d.optInt("height", 1080),
                    isPrimary = d.optBoolean("isPrimary", false),
                )
            )
        }
        return out
    }

    private fun notifyPresetDetails(p: JSONObject) {
        val id = p.optString("id", activePresetId)
        val w = p.optInt("width", lastWidth)
        val h = p.optInt("height", lastHeight)
        val fps = p.optInt("fps", 60)
        val kbps = p.optInt("bitrateKbps", 25000)
        val rawC = p.optString("codec", activeCodec)
        val wireC = if (rawC.contains("hevc", ignoreCase = true) || rawC.contains("265")) "hevc" else "h264"
        val rc = p.optString("rc", "vbr")
        val gop = p.optInt("gopSeconds", 3)
        val fec = p.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
        listener.onPresetDetailsChanged(id, w, h, fps, kbps, wireC, rc, gop, fec)
    }

    private fun parsePresets(arr: JSONArray?): List<RemotePresetInfo> {
        if (arr == null) return emptyList()
        val out = mutableListOf<RemotePresetInfo>()
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id", "")
            if (id.isEmpty()) continue
            out.add(
                RemotePresetInfo(
                    id = id,
                    width = p.optInt("width", 1920),
                    height = p.optInt("height", 1080),
                    fps = p.optInt("fps", 60),
                    bitrateKbps = p.optInt("bitrateKbps", 20000),
                    codec = p.optString("codec", "h264"),
                    rc = p.optString("rc", "vbr"),
                    gopSeconds = p.optInt("gopSeconds", 3),
                    fecPercent = p.optInt("fecPercent", 15),
                )
            )
        }
        return out
    }

    private fun cleanupSocketsOnly() {
        val prevWs = ws
        ws = null
        try { prevWs?.close(1000, "reconnect") } catch (_: Exception) {}
        val prevUdp = udpSocket
        udpSocket = null
        try { prevUdp?.close() } catch (_: Exception) {}
        udpRecvThread?.interrupt()
        udpRecvThread = null
        scheduler?.shutdownNow()
        scheduler = null
    }

    fun disconnect() {
        if (closed.getAndSet(true)) return
        cancelPendingReconnect()
        reconnectScheduler.shutdownNow()
        cleanupSocketsOnly()
        httpClient?.dispatcher?.executorService?.shutdown()
        httpClient?.connectionPool?.evictAll()
        httpClient = null
        udpExecutor.shutdownNow()
    }

    companion object {
        const val MAX_RECONNECT_ATTEMPTS = 5
        const val UDP_FALLBACK_WINDOW_MS = 5_000L
        const val UDP_FALLBACK_DROP_THRESHOLD = 5

        fun reconnectBackoffMs(attempt: Int): Long = when (attempt.coerceAtLeast(1)) {
            1 -> 1500L
            2 -> 1800L
            3 -> 2200L
            4 -> 2600L
            else -> 3000L
        }
    }
}
