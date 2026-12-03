package com.campusstream.android.ui

import android.graphics.Color
import android.view.View
import android.widget.SeekBar
import android.widget.TextView
import com.campusstream.android.R
import com.campusstream.android.storage.StreamSettings
import com.google.android.material.materialswitch.MaterialSwitch
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Shared binder for [R.layout.view_stream_settings], reused across both the Home modal
 * and the RemoteSessionActivity right drawer Tab 3 without duplicating widget logic.
 */
class StreamSettingsBinder(private val root: View) {

    private var draft = StreamSettings()

    private val resOptions = mapOf(
        "720p" to root.findViewById<TextView>(R.id.opt_res_720p),
        "1080p" to root.findViewById<TextView>(R.id.opt_res_1080p),
        "1440p" to root.findViewById<TextView>(R.id.opt_res_1440p),
        "native" to root.findViewById<TextView>(R.id.opt_res_native),
    )
    private val fpsOptions = mapOf(
        30 to root.findViewById<TextView>(R.id.opt_fps_30),
        60 to root.findViewById<TextView>(R.id.opt_fps_60),
        90 to root.findViewById<TextView>(R.id.opt_fps_90),
        120 to root.findViewById<TextView>(R.id.opt_fps_120),
    )
    private val codecOptions = mapOf(
        "h264" to root.findViewById<TextView>(R.id.opt_codec_h264),
        "hevc" to root.findViewById<TextView>(R.id.opt_codec_hevc),
    )
    private val rcOptions = mapOf(
        "vbr" to root.findViewById<TextView>(R.id.opt_rc_vbr),
        "cbr" to root.findViewById<TextView>(R.id.opt_rc_cbr),
    )
    private val gopOptions = mapOf(
        1 to root.findViewById<TextView>(R.id.opt_gop_1),
        3 to root.findViewById<TextView>(R.id.opt_gop_3),
        5 to root.findViewById<TextView>(R.id.opt_gop_5),
    )
    private val fecOptions = mapOf(
        0 to root.findViewById<TextView>(R.id.opt_fec_0),
        15 to root.findViewById<TextView>(R.id.opt_fec_15),
        25 to root.findViewById<TextView>(R.id.opt_fec_25),
    )
    private val transportOptions = mapOf(
        true to root.findViewById<TextView>(R.id.opt_transport_udp),
        false to root.findViewById<TextView>(R.id.opt_transport_wss),
    )
    private val pacingOptions = mapOf(
        "SMOOTH" to root.findViewById<TextView>(R.id.opt_pacing_smooth),
        "BALANCED" to root.findViewById<TextView>(R.id.opt_pacing_balanced),
        "IMMEDIATE" to root.findViewById<TextView>(R.id.opt_pacing_immediate),
    )
    private val rendererOptions = mapOf(
        "surface" to root.findViewById<TextView>(R.id.opt_renderer_surface),
        "texture" to root.findViewById<TextView>(R.id.opt_renderer_texture),
    )
    private val hudOptions = mapOf(
        "mini" to root.findViewById<TextView>(R.id.opt_hud_mini),
        "detailed" to root.findViewById<TextView>(R.id.opt_hud_detailed),
        "hidden" to root.findViewById<TextView>(R.id.opt_hud_hidden),
    )

    private val txtBitrate = root.findViewById<TextView>(R.id.txt_bitrate_value)
    private val seekBitrate = root.findViewById<SeekBar>(R.id.seek_bitrate)
    private val txtMouseSens = root.findViewById<TextView>(R.id.txt_mouse_sens_value)
    private val seekMouseSens = root.findViewById<SeekBar>(R.id.seek_mouse_sens)
    private val txtScrollSens = root.findViewById<TextView>(R.id.txt_scroll_sens_value)
    private val seekScrollSens = root.findViewById<SeekBar>(R.id.seek_scroll_sens)

    private val swAutoReconnect = root.findViewById<MaterialSwitch>(R.id.switch_setting_auto_reconnect)
    private val swMouseBar = root.findViewById<MaterialSwitch>(R.id.switch_setting_mouse_bar)
    private val swAutoFollow = root.findViewById<MaterialSwitch>(R.id.switch_setting_auto_follow)
    private val swHaptic = root.findViewById<MaterialSwitch>(R.id.switch_setting_haptic)

    init {
        wireOptionGroup(resOptions) { draft = draft.copy(resolution = it) }
        wireOptionGroup(fpsOptions) { draft = draft.copy(fps = it) }
        wireOptionGroup(codecOptions) { draft = draft.copy(codec = it) }
        wireOptionGroup(rcOptions) { draft = draft.copy(rc = it) }
        wireOptionGroup(gopOptions) { draft = draft.copy(gopSeconds = it) }
        wireOptionGroup(fecOptions) { draft = draft.copy(fecPercent = it) }
        wireOptionGroup(transportOptions) { draft = draft.copy(preferUdp = it) }
        wireOptionGroup(pacingOptions) { draft = draft.copy(pacingMode = it) }
        wireOptionGroup(rendererOptions) { draft = draft.copy(rendererMode = it) }
        wireOptionGroup(hudOptions) { draft = draft.copy(hudMode = it) }

        seekBitrate.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                val mbps = (StreamSettings.MIN_BITRATE_MBPS + progress)
                    .coerceIn(StreamSettings.MIN_BITRATE_MBPS, StreamSettings.MAX_BITRATE_MBPS)
                draft = draft.copy(bitrateMbps = mbps)
                txtBitrate.text = "$mbps Mbps"
            }

            override fun onStartTrackingTouch(sb: SeekBar?) = Unit
            override fun onStopTrackingTouch(sb: SeekBar?) = Unit
        })

        wireSensitivitySeek(seekMouseSens, txtMouseSens) { sens ->
            draft = draft.copy(mouseSensitivity = sens)
        }
        wireSensitivitySeek(seekScrollSens, txtScrollSens) { sens ->
            draft = draft.copy(scrollSensitivity = sens)
        }

        swAutoReconnect.setOnCheckedChangeListener { _, checked ->
            draft = draft.copy(autoReconnect = checked)
        }
        swMouseBar.setOnCheckedChangeListener { _, checked ->
            draft = draft.copy(showFloatingMouseBar = checked)
        }
        swAutoFollow.setOnCheckedChangeListener { _, checked ->
            draft = draft.copy(cursorAutoFollowZoom = checked)
        }
        swHaptic.setOnCheckedChangeListener { _, checked ->
            draft = draft.copy(hapticEnabled = checked)
        }
    }

    private fun <T> wireOptionGroup(group: Map<T, TextView>, onSelect: (T) -> Unit) {
        for ((key, view) in group) {
            view.setOnClickListener {
                onSelect(key)
                updateChipGroup(group, key)
            }
        }
    }

    private fun wireSensitivitySeek(seekBar: SeekBar, label: TextView, onChanged: (Float) -> Unit) {
        seekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                val sens = (0.5f + progress * 0.1f).coerceIn(
                    StreamSettings.MIN_SENSITIVITY,
                    StreamSettings.MAX_SENSITIVITY,
                )
                onChanged(sens)
                label.text = String.format(Locale.US, "%.1fx", sens)
            }

            override fun onStartTrackingTouch(sb: SeekBar?) = Unit
            override fun onStopTrackingTouch(sb: SeekBar?) = Unit
        })
    }

    private fun <T> updateChipGroup(group: Map<T, TextView>, activeKey: T) {
        for ((key, view) in group) {
            val active = key == activeKey
            view.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
            view.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#CBD5E1"))
        }
    }

    fun bind(settings: StreamSettings) {
        val clean = settings.normalized()
        draft = clean

        updateChipGroup(resOptions, clean.resolution)
        updateChipGroup(fpsOptions, clean.fps)
        updateChipGroup(codecOptions, clean.codec)
        updateChipGroup(rcOptions, clean.rc)
        updateChipGroup(gopOptions, clean.gopSeconds)
        updateChipGroup(fecOptions, clean.fecPercent)
        updateChipGroup(transportOptions, clean.preferUdp)
        updateChipGroup(pacingOptions, clean.pacingMode)
        updateChipGroup(rendererOptions, clean.rendererMode)
        updateChipGroup(hudOptions, clean.hudMode)

        seekBitrate.progress = (clean.bitrateMbps - StreamSettings.MIN_BITRATE_MBPS).coerceIn(0, 146)
        txtBitrate.text = "${clean.bitrateMbps} Mbps"

        val mouseProg = ((clean.mouseSensitivity - 0.5f) * 10f).roundToInt().coerceIn(0, 20)
        seekMouseSens.progress = mouseProg
        txtMouseSens.text = String.format(Locale.US, "%.1fx", clean.mouseSensitivity)

        val scrollProg = ((clean.scrollSensitivity - 0.5f) * 10f).roundToInt().coerceIn(0, 20)
        seekScrollSens.progress = scrollProg
        txtScrollSens.text = String.format(Locale.US, "%.1fx", clean.scrollSensitivity)

        swAutoReconnect.isChecked = clean.autoReconnect
        swMouseBar.isChecked = clean.showFloatingMouseBar
        swAutoFollow.isChecked = clean.cursorAutoFollowZoom
        swHaptic.isChecked = clean.hapticEnabled
    }

    fun readSettings(): StreamSettings = draft.normalized()
}
