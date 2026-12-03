package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.campusstream.android.R
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.input.TouchInputHandler.StickyModifier
import com.campusstream.android.media.HardwareVideoDecoder
import com.campusstream.android.media.NativeAudioPlayer
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.net.CampusStreamClient
import com.campusstream.android.net.HudStats
import com.campusstream.android.net.RemoteDisplayInfo
import com.campusstream.android.net.RemotePresetInfo
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.storage.StreamSettingsStore
import com.google.android.material.button.MaterialButton
import com.google.android.material.materialswitch.MaterialSwitch
import java.util.Locale
import java.util.UUID
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

class RemoteSessionActivity :
    AppCompatActivity(),
    TextureView.SurfaceTextureListener,
    SurfaceHolder.Callback,
    CampusStreamClient.Listener {

    companion object {
        const val EXTRA_HOST = "host"
        const val EXTRA_HTTPS_PORT = "https_port"
        const val EXTRA_UDP_PORT = "udp_port"
        const val EXTRA_PIN = "pin"
        const val EXTRA_CERT_SHA256 = "cert_sha256"
        const val EXTRA_NAME = "name"
        const val EXTRA_PREFER_UDP = "prefer_udp"

        private const val IDLE_FADE_DELAY_MS = 3000L
        private const val BALL_IDLE_ALPHA = 0.35f
        private const val BAR_IDLE_ALPHA = 0.40f
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var videoContainer: FrameLayout
    private lateinit var surfaceView: SurfaceView
    private lateinit var textureView: TextureView
    private lateinit var cursorOverlay: VirtualCursorOverlayView

    private lateinit var hudContainer: LinearLayout
    private lateinit var txtHudMini: TextView
    private lateinit var txtHudDetailed: TextView

    private lateinit var virtualMouseBar: LinearLayout
    private lateinit var btnVmLeft: Button
    private lateinit var btnVmRight: Button
    private lateinit var btnVmDragLock: Button

    private lateinit var floatingBall: FrameLayout
    private lateinit var drawerScrim: View
    private lateinit var sideDrawer: LinearLayout
    private lateinit var txtDrawerHost: TextView
    private lateinit var txtDrawerConnBadge: TextView

    private lateinit var tabBtnControl: TextView
    private lateinit var tabBtnHotkeys: TextView
    private lateinit var tabBtnSettings: TextView
    private lateinit var tabControl: View
    private lateinit var tabHotkeys: View
    private lateinit var tabSettings: View

    private lateinit var cardModeVirtual: LinearLayout
    private lateinit var cardModeDirect: LinearLayout
    private lateinit var cardModeTrackpad: LinearLayout
    private lateinit var zoomPills: Map<Float, TextView>
    private lateinit var switchCtrlMouseBar: MaterialSwitch
    private lateinit var switchCtrlAutoFollow: MaterialSwitch
    private lateinit var switchCtrlHaptic: MaterialSwitch
    private lateinit var btnDrawerAudio: TextView

    private lateinit var modifierButtons: Map<StickyModifier, TextView>
    private lateinit var settingsBinder: StreamSettingsBinder

    private var textureDecoderSurface: Surface? = null
    private var surfaceHolderReady: Boolean = false
    private var hasMediaCodecFrameRendered: Boolean = false
    private var client: CampusStreamClient? = null
    private lateinit var videoDecoder: HardwareVideoDecoder
    private val surfaceDrawMetrics = SurfaceDrawMetrics()
    private lateinit var audioPlayer: NativeAudioPlayer
    private lateinit var touchHandler: TouchInputHandler
    private lateinit var store: DeviceStore
    private lateinit var settingsStore: StreamSettingsStore

    private lateinit var currentSettings: StreamSettings
    private var host: String = ""
    private var httpsPort: Int = 48443
    private var udpPort: Int = 48444
    private var pin: String = ""
    private var certSha256: String = ""
    private var deviceName: String = ""
    private var preferUdp: Boolean = true
    private var activeTransportName: String = "udp"
    private var activeCodecName: String = "h264"
    private var activeTabIndex: Int = 0
    private var drawerOpen: Boolean = false
    private var suppressDrawerSwitchEvents: Boolean = false
    private var userDisconnecting: Boolean = false
    private var pendingPresetPushAfterConnect: Boolean = false
    private var initialProfileSyncedOnce: Boolean = false

    private var displays: List<RemoteDisplayInfo> = emptyList()
    private var presets: List<RemotePresetInfo> = emptyList()
    private var activePresetId: String = "ultra"

    private val uiHandler = Handler(Looper.getMainLooper())
    private val fadeBallRunnable = Runnable {
        if (!drawerOpen) {
            floatingBall.animate().alpha(BALL_IDLE_ALPHA).setDuration(300L).start()
        }
    }
    private val fadeMouseBarRunnable = Runnable {
        if (virtualMouseBar.visibility == View.VISIBLE) {
            virtualMouseBar.animate().alpha(BAR_IDLE_ALPHA).setDuration(300L).start()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_remote_session)
        hideSystemBars()

        host = intent.getStringExtra(EXTRA_HOST).orEmpty()
        httpsPort = intent.getIntExtra(EXTRA_HTTPS_PORT, 48443)
        udpPort = intent.getIntExtra(EXTRA_UDP_PORT, 48444)
        pin = intent.getStringExtra(EXTRA_PIN).orEmpty()
        certSha256 = intent.getStringExtra(EXTRA_CERT_SHA256).orEmpty()
        deviceName = intent.getStringExtra(EXTRA_NAME).orEmpty().ifEmpty { host }
        if (host.isEmpty() || pin.isEmpty()) {
            finish()
            return
        }

        store = DeviceStore(this)
        settingsStore = StreamSettingsStore(this)
        currentSettings = settingsStore.load()
        preferUdp = if (intent.hasExtra(EXTRA_PREFER_UDP)) {
            intent.getBooleanExtra(EXTRA_PREFER_UDP, currentSettings.preferUdp)
        } else {
            currentSettings.preferUdp
        }
        currentSettings = currentSettings.copy(preferUdp = preferUdp).normalized()
        activeTransportName = if (preferUdp) "udp" else "wss"
        activeCodecName = currentSettings.codec

        requestHighRefreshRateWindow(currentSettings.fps)
        bindViews()

        audioPlayer = NativeAudioPlayer()
        videoDecoder = HardwareVideoDecoder(
            onNeedIdr = { client?.requestIdr(force = false) },
            onVideoSizeChanged = { w, h ->
                runOnUiThread {
                    touchHandler.viewport.setVideoSize(w, h)
                    applyViewportTransform()
                }
            },
            onContinuityBreak = {
                client?.reportVideoDiscontinuity()
            },
            onFrameRendered = { renderTimeNs ->
                hasMediaCodecFrameRendered = true
                surfaceDrawMetrics.onFrameDrawn(renderTimeNs)
            },
        )
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())

        touchHandler = TouchInputHandler(
            onMouseAbs = { xn, yn, btn, wheel -> client?.sendMouseAbs(xn, yn, btn, wheel) },
            onMouseRel = { dx, dy, btn, wheel -> client?.sendMouseRel(dx, dy, btn, wheel) },
            onViewportChanged = { applyViewportTransform() },
            onCursorChanged = { xn, yn, _ ->
                if (currentSettings.cursorAutoFollowZoom &&
                    touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE &&
                    touchHandler.viewport.panToKeepPointVisible(xn, yn)
                ) {
                    applyViewportTransform()
                } else {
                    syncCursorOverlay()
                }
            },
            onCursorClick = { isRight -> cursorOverlay.triggerClickPulse(isRight) },
            onKeyEvent = { sc, vk, ext, down -> client?.sendKey(sc, vk, ext, down) },
            onModifiersChanged = { updateModifierUi() },
        )

        applyLocalSettings(currentSettings, initial = true)
        wireVideoContainer()
        wireHudPill()
        wireFloatingMouseBar()
        wireFloatingBall()
        wireDrawer()
        setupBackNavigation()

        floatingBall.post {
            positionFloatingBallDefault()
            scheduleFloatingBallFade()
        }

        client = CampusStreamClient(
            host = host,
            httpsPort = httpsPort,
            udpPortHint = udpPort,
            pin = pin,
            expectedCertSha256 = certSha256.takeIf { it.isNotEmpty() },
            preferUdp = preferUdp,
            initialFecPercent = currentSettings.fecPercent,
            autoReconnect = currentSettings.autoReconnect,
            decodedFrameCounter = { videoDecoder.consumeDecodedFrames() },
            renderedFrameCounter = { videoDecoder.consumeRenderedFrames() },
            surfaceDrawSnapshotProvider = { surfaceDrawMetrics.consumeWindowSnapshot() },
            pacingEnabledProvider = { videoDecoder.pacingEnabled },
            currentCodecProvider = { videoDecoder.currentCodec },
            listener = this,
        ).also { it.connect() }
    }

    private fun bindViews() {
        rootContainer = findViewById(R.id.session_root)
        videoContainer = findViewById(R.id.video_container)
        surfaceView = findViewById(R.id.remote_surface)
        textureView = findViewById(R.id.remote_texture)
        cursorOverlay = findViewById(R.id.virtual_cursor_overlay)

        hudContainer = findViewById(R.id.hud_container)
        txtHudMini = findViewById(R.id.txt_hud_mini)
        txtHudDetailed = findViewById(R.id.txt_hud_detailed)

        virtualMouseBar = findViewById(R.id.virtual_mouse_bar)
        btnVmLeft = findViewById(R.id.btn_vm_left)
        btnVmRight = findViewById(R.id.btn_vm_right)
        btnVmDragLock = findViewById(R.id.btn_vm_drag_lock)

        floatingBall = findViewById(R.id.floating_ball)
        drawerScrim = findViewById(R.id.drawer_scrim)
        sideDrawer = findViewById(R.id.side_drawer)
        txtDrawerHost = findViewById(R.id.txt_drawer_host)
        txtDrawerConnBadge = findViewById(R.id.txt_drawer_conn_badge)
        txtDrawerHost.text = deviceName

        tabBtnControl = findViewById(R.id.tab_btn_control)
        tabBtnHotkeys = findViewById(R.id.tab_btn_hotkeys)
        tabBtnSettings = findViewById(R.id.tab_btn_settings)
        tabControl = findViewById(R.id.tab_control)
        tabHotkeys = findViewById(R.id.tab_hotkeys)
        tabSettings = findViewById(R.id.tab_settings)

        cardModeVirtual = findViewById(R.id.card_mode_virtual)
        cardModeDirect = findViewById(R.id.card_mode_direct)
        cardModeTrackpad = findViewById(R.id.card_mode_trackpad)
        zoomPills = mapOf(
            1.0f to findViewById(R.id.btn_zoom_1x),
            1.5f to findViewById(R.id.btn_zoom_1_5x),
            2.0f to findViewById(R.id.btn_zoom_2x),
            3.0f to findViewById(R.id.btn_zoom_3x),
        )
        switchCtrlMouseBar = findViewById(R.id.switch_ctrl_mouse_bar)
        switchCtrlAutoFollow = findViewById(R.id.switch_ctrl_auto_follow)
        switchCtrlHaptic = findViewById(R.id.switch_ctrl_haptic)
        btnDrawerAudio = findViewById(R.id.btn_drawer_audio)

        modifierButtons = mapOf(
            StickyModifier.CTRL to findViewById(R.id.btn_mod_ctrl),
            StickyModifier.ALT to findViewById(R.id.btn_mod_alt),
            StickyModifier.SHIFT to findViewById(R.id.btn_mod_shift),
            StickyModifier.WIN to findViewById(R.id.btn_mod_win),
        )

        settingsBinder = StreamSettingsBinder(findViewById(R.id.drawer_settings_include))
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (drawerOpen) {
                    closeDrawer()
                } else {
                    userDisconnectAndFinish()
                }
            }
        })
    }

    private fun wireVideoContainer() {
        surfaceView.holder.addCallback(this)
        textureView.isOpaque = true
        textureView.surfaceTextureListener = this

        videoContainer.setOnTouchListener { _, ev ->
            if (drawerOpen) return@setOnTouchListener false
            touchHandler.onTouchEvent(ev)
        }
        videoContainer.addOnLayoutChangeListener { _, l, t, r, b, _, _, _, _ ->
            val w = (r - l).coerceAtLeast(1)
            val h = (b - t).coerceAtLeast(1)
            touchHandler.viewport.setViewSize(w, h)
            applyViewportTransform()
        }
    }

    private fun wireHudPill() {
        hudContainer.setOnClickListener {
            performHapticTap(it)
            val nextMode = when (currentSettings.hudMode) {
                "mini" -> "detailed"
                "detailed" -> "hidden"
                else -> "mini"
            }
            currentSettings = settingsStore.update { s -> s.copy(hudMode = nextMode) }
            applyHudMode(nextMode)
            if (drawerOpen) settingsBinder.bind(currentSettings)
            if (nextMode == "hidden") {
                Toast.makeText(this, "HUD 已隐藏，可在悬浮球「画质与设置」恢复", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun applyHudMode(mode: String) {
        when (mode) {
            "hidden" -> hudContainer.visibility = View.GONE
            "detailed" -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.GONE
                txtHudDetailed.visibility = View.VISIBLE
            }
            else -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.VISIBLE
                txtHudDetailed.visibility = View.GONE
            }
        }
    }

    private fun applyRendererMode(rendererMode: String) {
        val wantSurface = rendererMode != "texture"
        hasMediaCodecFrameRendered = false
        surfaceDrawMetrics.reset()
        if (wantSurface) {
            textureView.visibility = View.GONE
            surfaceView.visibility = View.VISIBLE
            applyViewportTransform()
            val surf = surfaceView.holder.surface
            if (surfaceHolderReady && surf != null && surf.isValid) {
                videoDecoder.setSurface(surf)
            }
        } else {
            surfaceView.visibility = View.GONE
            textureView.visibility = View.VISIBLE
            applyViewportTransform()
            if (textureView.isAvailable && textureView.surfaceTexture != null) {
                if (textureDecoderSurface == null || textureDecoderSurface?.isValid != true) {
                    textureDecoderSurface?.release()
                    textureDecoderSurface = Surface(textureView.surfaceTexture)
                }
                videoDecoder.setSurface(textureDecoderSurface)
            }
        }
    }

    private fun applyLocalSettings(settings: StreamSettings, initial: Boolean = false) {
        val prevRenderer = if (initial) "" else currentSettings.rendererMode
        currentSettings = settings.normalized()
        touchHandler.mode = currentSettings.resolvedTouchMode()
        touchHandler.mouseSensitivity = currentSettings.mouseSensitivity
        touchHandler.scrollSensitivity = currentSettings.scrollSensitivity
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())
        client?.autoReconnectEnabled = currentSettings.autoReconnect
        requestHighRefreshRateWindow(currentSettings.fps)
        applyHudMode(currentSettings.hudMode)
        updateModeUi()
        if (initial || prevRenderer != currentSettings.rendererMode) {
            applyRendererMode(currentSettings.rendererMode)
        }
    }

    private fun requestHighRefreshRateWindow(targetFps: Int = 60) {
        try {
            @Suppress("DEPRECATION")
            val modes = windowManager.defaultDisplay?.supportedModes ?: return
            val desired = targetFps.coerceIn(30, 120).toFloat()
            val isHarmonic: (Float) -> Boolean = { rate ->
                val mod = rate % desired
                rate >= desired - 0.5f && (mod < 1.5f || desired - mod < 1.5f)
            }
            val best = modes
                .filter { isHarmonic(it.refreshRate) }
                .maxByOrNull { it.refreshRate }
                ?: modes.filter { it.refreshRate >= 59.5f }.maxByOrNull { it.refreshRate }
                ?: return
            val lp = window.attributes
            lp.preferredDisplayModeId = best.modeId
            lp.preferredRefreshRate = best.refreshRate
            window.attributes = lp
        } catch (_: Exception) {
        }
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    private fun applyViewportTransform() {
        val vp = touchHandler.viewport
        if (currentSettings.rendererMode != "texture") {
            val fittedW = (vp.videoWidth * vp.baseScale).roundToInt().coerceAtLeast(1)
            val fittedH = (vp.videoHeight * vp.baseScale).roundToInt().coerceAtLeast(1)
            val lp = surfaceView.layoutParams as? FrameLayout.LayoutParams
            if (lp != null && (lp.width != fittedW || lp.height != fittedH || lp.gravity != Gravity.CENTER)) {
                lp.width = fittedW
                lp.height = fittedH
                lp.gravity = Gravity.CENTER
                surfaceView.layoutParams = lp
            }
            surfaceView.pivotX = fittedW / 2f
            surfaceView.pivotY = fittedH / 2f
            surfaceView.scaleX = vp.zoomScale
            surfaceView.scaleY = vp.zoomScale
            surfaceView.translationX = vp.panX
            surfaceView.translationY = vp.panY
        } else {
            val vals = vp.textureTransformValues()
            val matrix = Matrix().apply {
                setScale(vals[0], vals[1])
                postTranslate(vals[2], vals[3])
            }
            textureView.setTransform(matrix)
        }
        syncCursorOverlay()
        updateZoomPillsUi()
    }

    private fun syncCursorOverlay() {
        val visible = touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE
        if (!visible) {
            cursorOverlay.updateCursor(-100f, -100f, false, false)
            return
        }
        val (vx, vy) = touchHandler.viewport.mapNormToView(
            touchHandler.cursorXNorm,
            touchHandler.cursorYNorm,
        )
        val held = touchHandler.virtualLeftPressed || touchHandler.dragLocked
        cursorOverlay.updateCursor(vx, vy, true, held)
        btnVmDragLock.setTextColor(Color.parseColor(if (touchHandler.dragLocked) "#38BDF8" else "#CBD5E1"))
        btnVmDragLock.text = if (touchHandler.dragLocked) "拖选中" else "拖选"
    }

    private fun updateModeUi() {
        val mode = touchHandler.mode
        cardModeVirtual.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeDirect.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.DIRECT) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeTrackpad.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.TRACKPAD) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        val showBar = mode == TouchInputHandler.Mode.VIRTUAL_MOUSE && currentSettings.showFloatingMouseBar
        virtualMouseBar.visibility = if (showBar) View.VISIBLE else View.GONE
        if (showBar) {
            wakeFloatingMouseBar()
        }
        syncCursorOverlay()
    }

    private fun updateZoomPillsUi() {
        val cur = touchHandler.viewport.zoomScale
        val activeTarget = when {
            cur < 1.25f -> 1.0f
            cur < 1.75f -> 1.5f
            cur < 2.5f -> 2.0f
            else -> 3.0f
        }
        for ((zoom, view) in zoomPills) {
            val active = zoom == activeTarget
            view.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
            view.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#CBD5E1"))
        }
    }

    private fun updateModifierUi() {
        for ((mod, btn) in modifierButtons) {
            val active = touchHandler.isModifierActive(mod)
            btn.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
            btn.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#E2E8F0"))
        }
    }

    private fun performHapticTap(view: View) {
        if (currentSettings.hapticEnabled) {
            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        }
    }

    private fun scheduleFloatingBallFade() {
        uiHandler.removeCallbacks(fadeBallRunnable)
        uiHandler.postDelayed(fadeBallRunnable, IDLE_FADE_DELAY_MS)
    }

    private fun wakeFloatingBall() {
        uiHandler.removeCallbacks(fadeBallRunnable)
        floatingBall.animate().cancel()
        floatingBall.alpha = 1.0f
        scheduleFloatingBallFade()
    }

    private fun positionFloatingBallDefault() {
        val parentW = rootContainer.width.takeIf { it > 0 } ?: return
        val parentH = rootContainer.height.takeIf { it > 0 } ?: return
        val marginPx = 12f * resources.displayMetrics.density
        floatingBall.translationX = (parentW - floatingBall.width - marginPx).coerceAtLeast(marginPx)
        floatingBall.translationY = ((parentH - floatingBall.height) * 0.42f).coerceAtLeast(marginPx)
    }

    private fun wireFloatingBall() {
        var downRawX = 0f
        var downRawY = 0f
        var startTx = 0f
        var startTy = 0f
        var dragged = false
        val touchSlopPx = 10f * resources.displayMetrics.density

        floatingBall.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    startTx = floatingBall.translationX
                    startTy = floatingBall.translationY
                    dragged = false
                    wakeFloatingBall()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    if (!dragged && hypot(dx, dy) > touchSlopPx) {
                        dragged = true
                    }
                    if (dragged) {
                        val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                        val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                        val maxX = (parentW - floatingBall.width).coerceAtLeast(0f)
                        val maxY = (parentH - floatingBall.height).coerceAtLeast(0f)
                        floatingBall.translationX = (startTx + dx).coerceIn(0f, maxX)
                        floatingBall.translationY = (startTy + dy).coerceIn(0f, maxY)
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (!dragged && ev.actionMasked == MotionEvent.ACTION_UP) {
                        performHapticTap(v)
                        openDrawer()
                    } else {
                        val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                        val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                        val marginPx = 10f * resources.displayMetrics.density
                        val ballW = floatingBall.width.toFloat()
                        val ballH = floatingBall.height.toFloat()
                        val centerX = floatingBall.translationX + ballW / 2f
                        val targetX = if (centerX < parentW / 2f) {
                            marginPx
                        } else {
                            (parentW - ballW - marginPx).coerceAtLeast(marginPx)
                        }
                        val targetY = floatingBall.translationY.coerceIn(
                            marginPx,
                            (parentH - ballH - marginPx).coerceAtLeast(marginPx),
                        )
                        floatingBall.animate()
                            .translationX(targetX)
                            .translationY(targetY)
                            .setDuration(180L)
                            .start()
                        scheduleFloatingBallFade()
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun wakeFloatingMouseBar() {
        uiHandler.removeCallbacks(fadeMouseBarRunnable)
        virtualMouseBar.animate().cancel()
        virtualMouseBar.alpha = 1.0f
        uiHandler.postDelayed(fadeMouseBarRunnable, IDLE_FADE_DELAY_MS)
    }

    private fun wireFloatingMouseBar() {
        var barDownRawX = 0f
        var barDownRawY = 0f
        var startTransX = 0f
        var startTransY = 0f
        findViewById<TextView>(R.id.handle_mouse_bar).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    barDownRawX = ev.rawX
                    barDownRawY = ev.rawY
                    startTransX = virtualMouseBar.translationX
                    startTransY = virtualMouseBar.translationY
                    wakeFloatingMouseBar()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                    val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                    val minTx = -virtualMouseBar.left.toFloat()
                    val maxTx = (parentW - virtualMouseBar.right.toFloat()).coerceAtLeast(minTx)
                    val minTy = -virtualMouseBar.top.toFloat()
                    val maxTy = (parentH - virtualMouseBar.bottom.toFloat()).coerceAtLeast(minTy)
                    virtualMouseBar.translationX = (startTransX + (ev.rawX - barDownRawX)).coerceIn(minTx, maxTx)
                    virtualMouseBar.translationY = (startTransY + (ev.rawY - barDownRawY)).coerceIn(minTy, maxTy)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    wakeFloatingMouseBar()
                    true
                }
                else -> true
            }
        }

        btnVmLeft.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    wakeFloatingMouseBar()
                    performHapticTap(v)
                    btnVmLeft.setTextColor(Color.parseColor("#38BDF8"))
                    touchHandler.setVirtualLeftPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmLeft.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualLeftPressed(false)
                    wakeFloatingMouseBar()
                    true
                }
                else -> false
            }
        }

        btnVmRight.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    wakeFloatingMouseBar()
                    performHapticTap(v)
                    btnVmRight.setTextColor(Color.parseColor("#FBBF24"))
                    touchHandler.setVirtualRightPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmRight.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualRightPressed(false)
                    wakeFloatingMouseBar()
                    true
                }
                else -> false
            }
        }

        var scrollLastY = 0f
        findViewById<Button>(R.id.btn_vm_scroll).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    scrollLastY = ev.rawY
                    wakeFloatingMouseBar()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - scrollLastY
                    if (abs(dy) >= 6f) {
                        val wheel = touchHandler.computeWheelDelta(dy, baseScale = 3.2f)
                        if (wheel != 0) {
                            touchHandler.sendWheel(wheel)
                        }
                        scrollLastY = ev.rawY
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    wakeFloatingMouseBar()
                    true
                }
                else -> true
            }
        }

        btnVmDragLock.setOnClickListener { v ->
            wakeFloatingMouseBar()
            performHapticTap(v)
            touchHandler.toggleDragLock()
            syncCursorOverlay()
        }
    }

    private fun openDrawer() {
        if (drawerOpen) return
        drawerOpen = true
        uiHandler.removeCallbacks(fadeBallRunnable)
        floatingBall.visibility = View.GONE
        syncDrawerFromState()
        drawerScrim.alpha = 0f
        drawerScrim.visibility = View.VISIBLE
        drawerScrim.animate().alpha(1f).setDuration(180L).start()

        val widthPx = (320f * resources.displayMetrics.density)
        sideDrawer.translationX = widthPx
        sideDrawer.visibility = View.VISIBLE
        sideDrawer.animate().translationX(0f).setDuration(210L).start()
    }

    private fun closeDrawer() {
        if (!drawerOpen) return
        drawerOpen = false
        val widthPx = sideDrawer.width.takeIf { it > 0 }?.toFloat()
            ?: (320f * resources.displayMetrics.density)
        drawerScrim.animate().alpha(0f).setDuration(160L).withEndAction {
            if (!drawerOpen) drawerScrim.visibility = View.GONE
        }.start()
        sideDrawer.animate().translationX(widthPx).setDuration(190L).withEndAction {
            if (!drawerOpen) {
                sideDrawer.visibility = View.GONE
                floatingBall.visibility = View.VISIBLE
                wakeFloatingBall()
            }
        }.start()
    }

    private fun selectDrawerTab(index: Int) {
        activeTabIndex = index
        val tabs = listOf(tabBtnControl, tabBtnHotkeys, tabBtnSettings)
        val bodies = listOf(tabControl, tabHotkeys, tabSettings)
        for (i in tabs.indices) {
            val active = i == index
            tabs[i].setBackgroundResource(if (active) R.drawable.bg_chip_active else 0)
            tabs[i].setTextColor(Color.parseColor(if (active) "#38BDF8" else "#94A3B8"))
            bodies[i].visibility = if (active) View.VISIBLE else View.GONE
        }
    }

    private fun syncDrawerFromState() {
        suppressDrawerSwitchEvents = true
        switchCtrlMouseBar.isChecked = currentSettings.showFloatingMouseBar
        switchCtrlAutoFollow.isChecked = currentSettings.cursorAutoFollowZoom
        switchCtrlHaptic.isChecked = currentSettings.hapticEnabled
        suppressDrawerSwitchEvents = false

        btnDrawerAudio.text = if (audioPlayer.muted) "声音: 静音" else "声音: 开启"
        btnDrawerAudio.setTextColor(Color.parseColor(if (audioPlayer.muted) "#FBBF24" else "#34D399"))
        updateModeUi()
        updateZoomPillsUi()
        updateModifierUi()
        settingsBinder.bind(currentSettings)
        selectDrawerTab(activeTabIndex)
    }

    private fun wireDrawer() {
        drawerScrim.setOnClickListener { closeDrawer() }
        findViewById<View>(R.id.btn_drawer_close).setOnClickListener { closeDrawer() }

        tabBtnControl.setOnClickListener { selectDrawerTab(0) }
        tabBtnHotkeys.setOnClickListener { selectDrawerTab(1) }
        tabBtnSettings.setOnClickListener { selectDrawerTab(2) }

        val selectTouchMode: (TouchInputHandler.Mode) -> Unit = { mode ->
            touchHandler.mode = mode
            currentSettings = settingsStore.update { it.copy(touchMode = mode.name) }
            updateModeUi()
        }
        cardModeVirtual.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.VIRTUAL_MOUSE)
        }
        cardModeDirect.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.DIRECT)
        }
        cardModeTrackpad.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.TRACKPAD)
        }

        for ((zoom, pill) in zoomPills) {
            pill.setOnClickListener { v ->
                performHapticTap(v)
                if (zoom <= 1.01f) {
                    touchHandler.viewport.reset()
                } else {
                    val (fx, fy) = if (touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) {
                        touchHandler.viewport.mapNormToView(touchHandler.cursorXNorm, touchHandler.cursorYNorm)
                    } else {
                        (touchHandler.viewport.viewWidth / 2f) to (touchHandler.viewport.viewHeight / 2f)
                    }
                    touchHandler.viewport.setZoomAroundPoint(zoom, fx, fy)
                }
                applyViewportTransform()
            }
        }

        switchCtrlMouseBar.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(showFloatingMouseBar = checked) }
            updateModeUi()
            settingsBinder.bind(currentSettings)
        }
        switchCtrlAutoFollow.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(cursorAutoFollowZoom = checked) }
            settingsBinder.bind(currentSettings)
        }
        switchCtrlHaptic.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(hapticEnabled = checked) }
            settingsBinder.bind(currentSettings)
        }

        findViewById<View>(R.id.btn_drawer_keyboard).setOnClickListener {
            closeDrawer()
            showTextInputDialog()
        }
        findViewById<View>(R.id.btn_drawer_clipboard).setOnClickListener {
            closeDrawer()
            showClipboardDialog()
        }
        findViewById<View>(R.id.btn_drawer_display).setOnClickListener {
            showDisplayDialog()
        }
        btnDrawerAudio.setOnClickListener { v ->
            performHapticTap(v)
            audioPlayer.muted = !audioPlayer.muted
            btnDrawerAudio.text = if (audioPlayer.muted) "声音: 静音" else "声音: 开启"
            btnDrawerAudio.setTextColor(Color.parseColor(if (audioPlayer.muted) "#FBBF24" else "#34D399"))
        }
        findViewById<View>(R.id.btn_drawer_idr).setOnClickListener { v ->
            performHapticTap(v)
            client?.requestIdr(force = true)
            Toast.makeText(this, "已请求刷新关键帧", Toast.LENGTH_SHORT).show()
        }
        findViewById<View>(R.id.btn_drawer_disconnect).setOnClickListener {
            userDisconnectAndFinish()
        }

        // Tab 2: Sticky modifiers + hotkey grid
        for ((mod, btn) in modifierButtons) {
            btn.setOnClickListener { v ->
                performHapticTap(v)
                touchHandler.toggleStickyModifier(mod)
            }
        }
        findViewById<View>(R.id.btn_mod_clear).setOnClickListener { v ->
            performHapticTap(v)
            touchHandler.clearStickyModifiers()
        }

        wireHotkey(R.id.btn_hk_esc, 0x01, 0x1B, false)
        wireHotkey(R.id.btn_hk_tab, 0x0F, 0x09, false)
        wireHotkey(R.id.btn_hk_enter, 0x1C, 0x0D, false)
        wireHotkey(R.id.btn_hk_backspace, 0x0E, 0x08, false)
        wireHotkey(R.id.btn_hk_win, 0x5B, 0x5B, true)
        wireHotkey(R.id.btn_hk_f11, 0x57, 0x7A, false)
        wireHotkey(R.id.btn_hk_left, 0x4B, 0x25, true)
        wireHotkey(R.id.btn_hk_up, 0x48, 0x26, true)
        wireHotkey(R.id.btn_hk_down, 0x50, 0x28, true)
        wireHotkey(R.id.btn_hk_right, 0x4D, 0x27, true)

        wireHotkeyCombo(R.id.btn_hk_alt_tab, listOf(Triple(0x38, 0xA4, false), Triple(0x0F, 0x09, false)))
        wireHotkeyCombo(R.id.btn_hk_win_d, listOf(Triple(0x5B, 0x5B, true), Triple(0x20, 0x44, false)))
        wireHotkeyCombo(R.id.btn_hk_ctrl_c, listOf(Triple(0x1D, 0xA2, false), Triple(0x2E, 0x43, false)))
        wireHotkeyCombo(R.id.btn_hk_ctrl_v, listOf(Triple(0x1D, 0xA2, false), Triple(0x2F, 0x56, false)))
        wireHotkeyCombo(R.id.btn_hk_ctrl_z, listOf(Triple(0x1D, 0xA2, false), Triple(0x2C, 0x5A, false)))
        wireHotkeyCombo(R.id.btn_hk_ctrl_a, listOf(Triple(0x1D, 0xA2, false), Triple(0x1E, 0x41, false)))
        wireHotkeyCombo(R.id.btn_hk_ctrl_s, listOf(Triple(0x1D, 0xA2, false), Triple(0x1F, 0x53, false)))
        wireHotkeyCombo(
            R.id.btn_hk_taskmgr,
            listOf(Triple(0x1D, 0xA2, false), Triple(0x2A, 0xA0, false), Triple(0x01, 0x1B, false)),
        )

        // Tab 3: Apply Moonlight / Sunshine settings live
        findViewById<MaterialButton>(R.id.btn_apply_stream_settings).setOnClickListener { v ->
            performHapticTap(v)
            val prevTransportUdp = activeTransportName == "udp"
            val saved = settingsStore.save(
                settingsBinder.readSettings().copy(touchMode = touchHandler.mode.name)
            )
            applyLocalSettings(saved)
            preferUdp = saved.preferUdp
            persistDevicePreference(saved.preferUdp)

            if (saved.preferUdp != prevTransportUdp) {
                pendingPresetPushAfterConnect = true
                client?.switchTransport(saved.preferUdp)
            } else {
                pushPresetToHost(saved)
            }
            Toast.makeText(this, "已应用串流设置", Toast.LENGTH_SHORT).show()
            closeDrawer()
        }
    }

    private fun wireHotkey(viewId: Int, scancode: Int, vk: Int, extended: Boolean) {
        findViewById<View>(viewId).setOnClickListener { v ->
            performHapticTap(v)
            touchHandler.tapKeyRespectingModifiers(scancode, vk, extended)
        }
    }

    private fun wireHotkeyCombo(viewId: Int, keys: List<Triple<Int, Int, Boolean>>) {
        findViewById<View>(viewId).setOnClickListener { v ->
            performHapticTap(v)
            touchHandler.sendKeyComboRespectingModifiers(keys)
        }
    }

    private fun pushPresetToHost(settings: StreamSettings) {
        val (w, h) = settings.resolvedDimensions()
        client?.setPreset(
            presetId = settings.resolvedPresetId(),
            width = w,
            height = h,
            fps = settings.fps,
            bitrateKbps = settings.resolvedBitrateKbps(),
            codec = settings.resolvedServerCodec(),
            rc = settings.rc,
            gopSeconds = settings.gopSeconds,
            fecPercent = settings.fecPercent,
        )
    }

    private fun persistDevicePreference(useUdp: Boolean) {
        store.upsert(
            SavedHostDevice(
                id = UUID.randomUUID().toString(),
                name = deviceName.ifEmpty { host },
                host = host,
                httpsPort = httpsPort,
                udpPort = udpPort,
                pin = pin,
                certSha256 = certSha256,
                preferUdp = useUdp,
                lastConnectedMs = System.currentTimeMillis(),
            )
        )
    }

    private fun showDisplayDialog() {
        if (displays.isEmpty()) {
            Toast.makeText(this, "当前主机仅有一个可用显示器", Toast.LENGTH_SHORT).show()
            return
        }
        val labels = displays.map { "${it.name} (${it.width}x${it.height})" }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("切换远控屏幕")
            .setItems(labels) { _, idx ->
                client?.selectDisplay(displays[idx].id)
                closeDrawer()
            }
            .show()
    }

    private fun showTextInputDialog() {
        val et = EditText(this).apply {
            hint = "输入中文或英文发送至 Windows"
        }
        AlertDialog.Builder(this)
            .setTitle("发送文字到 Windows")
            .setView(et)
            .setPositiveButton("发送") { _, _ ->
                val txt = et.text?.toString().orEmpty()
                if (txt.isNotEmpty()) {
                    client?.sendTextUtf8(txt)
                }
            }
            .setNeutralButton("发送+回车") { _, _ ->
                val txt = et.text?.toString().orEmpty()
                if (txt.isNotEmpty()) {
                    client?.sendTextUtf8(txt)
                }
                touchHandler.tapKeyRespectingModifiers(0x1C, 0x0D, false)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showClipboardDialog() {
        AlertDialog.Builder(this)
            .setTitle("剪贴板同步")
            .setItems(arrayOf("从 Windows 读取剪贴板到手机", "把手机剪贴板发送到 Windows")) { _, which ->
                if (which == 0) {
                    client?.requestClipboard()
                } else {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    val txt = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
                    if (txt.isEmpty()) {
                        Toast.makeText(this, "手机剪贴板为空", Toast.LENGTH_SHORT).show()
                    } else {
                        client?.pushClipboard(txt)
                        Toast.makeText(this, "已发送到 Windows (${txt.length} 字符)", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .show()
    }

    private fun userDisconnectAndFinish() {
        userDisconnecting = true
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
        client?.disconnect()
        finish()
    }

    // SurfaceHolder.Callback (SurfaceView primary zero-compositor renderer)
    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceHolderReady = true
        if (currentSettings.rendererMode != "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(holder.surface)
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        // Aspect sizing handled via videoContainer layout & viewport transform
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceHolderReady = false
        if (currentSettings.rendererMode != "texture") {
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(null)
        }
    }

    // TextureView.SurfaceTextureListener (fallback/optional transform renderer)
    override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        textureDecoderSurface?.release()
        val surf = Surface(surfaceTexture)
        textureDecoderSurface = surf
        if (currentSettings.rendererMode == "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            applyViewportTransform()
            videoDecoder.setSurface(surf)
        }
    }

    override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        if (currentSettings.rendererMode == "texture") {
            applyViewportTransform()
        }
    }

    override fun onSurfaceTextureDestroyed(surfaceTexture: SurfaceTexture): Boolean {
        if (currentSettings.rendererMode == "texture") {
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(null)
        }
        textureDecoderSurface?.release()
        textureDecoderSurface = null
        return true
    }

    override fun onSurfaceTextureUpdated(surfaceTexture: SurfaceTexture) {
        if (!hasMediaCodecFrameRendered && currentSettings.rendererMode == "texture") {
            surfaceDrawMetrics.onFrameDrawn(System.nanoTime())
        }
    }

    // CampusStreamClient.Listener
    override fun onAuthOk(
        hostName: String,
        transport: String,
        observedCertSha256: String?,
        displays: List<RemoteDisplayInfo>,
        presets: List<RemotePresetInfo>,
        activeDisplayId: String?,
        activePresetId: String,
    ) {
        this.displays = displays
        this.presets = presets
        this.activePresetId = activePresetId
        this.activeTransportName = transport.lowercase()
        this.preferUdp = activeTransportName == "udp"
        if (!observedCertSha256.isNullOrEmpty()) {
            this.certSha256 = observedCertSha256
        }
        persistDevicePreference(this.preferUdp)

        val shouldPushProfile = pendingPresetPushAfterConnect || !initialProfileSyncedOnce
        pendingPresetPushAfterConnect = false
        initialProfileSyncedOnce = true
        if (shouldPushProfile) {
            val activeInfo = presets.find { it.id == activePresetId }
            val desiredId = currentSettings.resolvedPresetId()
            val desiredKbps = currentSettings.resolvedBitrateKbps()
            val matchesActive = activeInfo != null &&
                activePresetId == desiredId &&
                activeInfo.fps == currentSettings.fps &&
                activeInfo.bitrateKbps == desiredKbps &&
                activeInfo.codec.contains(currentSettings.codec, ignoreCase = true) &&
                activeInfo.rc.equals(currentSettings.rc, ignoreCase = true) &&
                activeInfo.gopSeconds == currentSettings.gopSeconds &&
                activeInfo.fecPercent == currentSettings.fecPercent
            if (!matchesActive) {
                pushPresetToHost(currentSettings)
            }
        }
        runOnUiThread {
            touchHandler.reassertStickyModifiers()
            txtDrawerHost.text = hostName
            val badge = "${transport.uppercase()} · 已连接"
            txtDrawerConnBadge.text = badge
            txtHudMini.text = "${transport.uppercase()} · 已连接 $hostName"
            txtHudDetailed.text = "${transport.uppercase()} · 已连接 $hostName"
        }
    }

    override fun onTransportChanged(transport: String, autoFallback: Boolean) {
        val nextLower = transport.lowercase()
        activeTransportName = nextLower
        preferUdp = nextLower == "udp"
        persistDevicePreference(preferUdp)
        runOnUiThread {
            txtDrawerConnBadge.text = "${transport.uppercase()} · 已切换"
        }
    }

    override fun onReconnecting(attempt: Int, maxAttempts: Int, delayMs: Long) {
        runOnUiThread {
            val msg = "重连中 ($attempt/$maxAttempts)..."
            txtHudMini.text = msg
            txtHudDetailed.text = msg
            txtDrawerConnBadge.text = msg
        }
    }

    override fun onReconnected() {
        runOnUiThread {
            Toast.makeText(this, "网络已恢复连接", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onVideoPacket(packet: CrPacket.Video) {
        if (activeCodecName != packet.codec) {
            activeCodecName = packet.codec
        }
        videoDecoder.enqueue(packet)
    }

    override fun onAudioPacket(packet: CrPacket.Audio) {
        audioPlayer.enqueue(packet)
    }

    override fun onPresetChanged(presetId: String) {
        activePresetId = presetId
    }

    override fun onDisplayChanged(displayId: String, presetId: String?) {
        if (presetId != null) activePresetId = presetId
        runOnUiThread {
            Toast.makeText(this, "已切换显示器: $displayId", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onClipboardText(text: String) {
        runOnUiThread {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("CampusStream", text))
            Toast.makeText(this, "已复制到手机剪贴板 (${text.length} 字符)", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onHudStats(stats: HudStats) {
        runOnUiThread {
            val transportPart = if (stats.transport == "UDP") {
                if (stats.fecRecoveredFrames > 0L) "UDP FEC+${stats.fecRecoveredFrames}" else "UDP FEC"
            } else {
                "WSS"
            }
            val fpsVal = if (stats.displayedFps > 0.5f) stats.displayedFps else stats.decodedFps
            val zoomPart = if (touchHandler.viewport.isZoomed) {
                String.format(Locale.US, " · %.1fx", touchHandler.viewport.zoomScale)
            } else {
                ""
            }
            val dropPart = if (stats.droppedFrames > 0L) " · 丢${stats.droppedFrames}" else ""

            txtHudMini.text = String.format(
                Locale.US,
                "%s · %.0ffps · %.0fms%s%s",
                transportPart,
                fpsVal,
                stats.rttMs,
                zoomPart,
                dropPart,
            )

            val res = if (stats.width > 0) "${stats.width}x${stats.height}" else "--"
            val rendererLabel = if (currentSettings.rendererMode == "surface") "Surface" else "Texture"
            txtHudDetailed.text = String.format(
                Locale.US,
                "%s · %s · %s · %s\n显%.0f/解%.0f/收%.0ffps · p95 %.0fms\n%.1fMbps · RTT %.1fms · %s\nFEC恢复 %d · 丢帧 %d",
                stats.transport,
                stats.codec,
                res,
                rendererLabel,
                stats.displayedFps,
                stats.decodedFps,
                stats.fps,
                stats.p95FrameMs,
                stats.mbps,
                stats.rttMs,
                videoDecoder.pacingMode.name,
                stats.fecRecoveredFrames,
                stats.droppedFrames,
            )

            txtDrawerConnBadge.text = String.format(
                Locale.US,
                "%s · %s · %.0ffps · %.0fms",
                stats.transport,
                stats.codec,
                fpsVal,
                stats.rttMs,
            )
        }
    }

    override fun onStatus(message: String) {
        runOnUiThread {
            Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onError(message: String) {
        runOnUiThread {
            txtHudMini.text = "异常: $message"
            txtHudDetailed.text = "异常: $message"
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    override fun onDisconnected(reason: String) {
        if (userDisconnecting) return
        runOnUiThread {
            Toast.makeText(this, "连接已断开: $reason", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    override fun onPause() {
        super.onPause()
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
    }

    override fun onDestroy() {
        super.onDestroy()
        uiHandler.removeCallbacksAndMessages(null)
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
        client?.disconnect()
        videoDecoder.release()
        audioPlayer.release()
        textureDecoderSurface?.release()
        textureDecoderSurface = null
    }
}
