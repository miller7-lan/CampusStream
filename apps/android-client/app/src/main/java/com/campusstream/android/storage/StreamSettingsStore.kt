package com.campusstream.android.storage

import android.content.Context
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.media.PacingMode
import org.json.JSONObject

data class StreamSettings(
    val resolution: String = "native",
    val fps: Int = 60,
    val bitrateMbps: Int = 25,
    val codec: String = "h264",
    val rc: String = "vbr",
    val preferUdp: Boolean = true,
    val fecPercent: Int = 15,
    val gopSeconds: Int = 3,
    val pacingMode: String = "SMOOTH",
    val rendererMode: String = "surface",
    val hudMode: String = "mini",
    val touchMode: String = "VIRTUAL_MOUSE",
    val mouseSensitivity: Float = 1.0f,
    val scrollSensitivity: Float = 1.0f,
    val showFloatingMouseBar: Boolean = true,
    val hapticEnabled: Boolean = true,
    val autoReconnect: Boolean = true,
    val cursorAutoFollowZoom: Boolean = true,
) {
    fun normalized(): StreamSettings = StreamSettings(
        resolution = when (resolution.trim().lowercase()) {
            "720p", "1080p", "1440p", "native" -> resolution.trim().lowercase()
            else -> "native"
        },
        fps = if (fps in ALLOWED_FPS) fps else 60,
        bitrateMbps = bitrateMbps.coerceIn(MIN_BITRATE_MBPS, MAX_BITRATE_MBPS),
        codec = if (codec.trim().lowercase().let { it == "hevc" || it.contains("265") }) "hevc" else "h264",
        rc = if (rc.trim().lowercase() == "cbr") "cbr" else "vbr",
        preferUdp = preferUdp,
        fecPercent = when {
            fecPercent <= 0 -> 0
            fecPercent <= 15 -> 15
            else -> 25
        },
        gopSeconds = if (gopSeconds in ALLOWED_GOP_SECONDS) gopSeconds else 3,
        pacingMode = PacingMode.fromString(pacingMode).name,
        rendererMode = if (rendererMode.trim().lowercase() == "texture") "texture" else "surface",
        hudMode = when (hudMode.trim().lowercase()) {
            "detailed", "hidden", "mini" -> hudMode.trim().lowercase()
            else -> "mini"
        },
        touchMode = when (touchMode.trim().uppercase()) {
            "DIRECT" -> "DIRECT"
            "TRACKPAD" -> "TRACKPAD"
            else -> "VIRTUAL_MOUSE"
        },
        mouseSensitivity = mouseSensitivity.coerceIn(MIN_SENSITIVITY, MAX_SENSITIVITY),
        scrollSensitivity = scrollSensitivity.coerceIn(MIN_SENSITIVITY, MAX_SENSITIVITY),
        showFloatingMouseBar = showFloatingMouseBar,
        hapticEnabled = hapticEnabled,
        autoReconnect = autoReconnect,
        cursorAutoFollowZoom = cursorAutoFollowZoom,
    )

    fun resolvedPresetId(): String = when (resolution) {
        "720p" -> "smooth"
        "1080p" -> "balanced"
        "1440p" -> if (rc == "cbr") "max" else "ultra"
        else -> "ultra"
    }

    fun resolvedDimensions(): Pair<Int?, Int?> = when (resolution) {
        "720p" -> 1280 to 720
        "1080p" -> 1920 to 1080
        "1440p" -> 2560 to 1440
        else -> null to null
    }

    fun resolvedServerCodec(): String = if (codec == "hevc") "hevc_nvenc" else "h264_nvenc"

    fun resolvedBitrateKbps(): Int = bitrateMbps.coerceIn(MIN_BITRATE_MBPS, MAX_BITRATE_MBPS) * 1000

    fun resolvedPacingMode(): PacingMode = PacingMode.fromString(pacingMode)

    fun resolvedTouchMode(): TouchInputHandler.Mode = when (touchMode.uppercase()) {
        "DIRECT" -> TouchInputHandler.Mode.DIRECT
        "TRACKPAD" -> TouchInputHandler.Mode.TRACKPAD
        else -> TouchInputHandler.Mode.VIRTUAL_MOUSE
    }

    fun toJson(): JSONObject = JSONObject()
        .put("resolution", resolution)
        .put("fps", fps)
        .put("bitrateMbps", bitrateMbps)
        .put("codec", codec)
        .put("rc", rc)
        .put("preferUdp", preferUdp)
        .put("fecPercent", fecPercent)
        .put("gopSeconds", gopSeconds)
        .put("pacingMode", pacingMode)
        .put("rendererMode", rendererMode)
        .put("hudMode", hudMode)
        .put("touchMode", touchMode)
        .put("mouseSensitivity", mouseSensitivity.toDouble())
        .put("scrollSensitivity", scrollSensitivity.toDouble())
        .put("showFloatingMouseBar", showFloatingMouseBar)
        .put("hapticEnabled", hapticEnabled)
        .put("autoReconnect", autoReconnect)
        .put("cursorAutoFollowZoom", cursorAutoFollowZoom)

    companion object {
        const val MIN_BITRATE_MBPS = 4
        const val MAX_BITRATE_MBPS = 150
        const val MIN_SENSITIVITY = 0.5f
        const val MAX_SENSITIVITY = 2.5f
        val ALLOWED_FPS = setOf(30, 60, 90, 120)
        val ALLOWED_FEC = setOf(0, 15, 25)
        val ALLOWED_GOP_SECONDS = setOf(1, 3, 5)

        fun fromJson(obj: JSONObject): StreamSettings = StreamSettings(
            resolution = obj.optString("resolution", "native"),
            fps = obj.optInt("fps", 60),
            bitrateMbps = obj.optInt("bitrateMbps", 25),
            codec = obj.optString("codec", "h264"),
            rc = obj.optString("rc", "vbr"),
            preferUdp = obj.optBoolean("preferUdp", true),
            fecPercent = obj.optInt("fecPercent", 15),
            gopSeconds = obj.optInt("gopSeconds", 3),
            pacingMode = obj.optString("pacingMode", "SMOOTH"),
            rendererMode = obj.optString("rendererMode", "surface"),
            hudMode = obj.optString("hudMode", "mini"),
            touchMode = obj.optString("touchMode", "VIRTUAL_MOUSE"),
            mouseSensitivity = obj.optDouble("mouseSensitivity", 1.0).toFloat(),
            scrollSensitivity = obj.optDouble("scrollSensitivity", 1.0).toFloat(),
            showFloatingMouseBar = obj.optBoolean("showFloatingMouseBar", true),
            hapticEnabled = obj.optBoolean("hapticEnabled", true),
            autoReconnect = obj.optBoolean("autoReconnect", true),
            cursorAutoFollowZoom = obj.optBoolean("cursorAutoFollowZoom", true),
        ).normalized()
    }
}

class StreamSettingsStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): StreamSettings {
        val raw = prefs.getString(KEY_SETTINGS_JSON, null) ?: return StreamSettings()
        return try {
            StreamSettings.fromJson(JSONObject(raw))
        } catch (_: Exception) {
            StreamSettings()
        }
    }

    fun save(settings: StreamSettings): StreamSettings {
        val clean = settings.normalized()
        prefs.edit().putString(KEY_SETTINGS_JSON, clean.toJson().toString()).apply()
        return clean
    }

    fun update(transform: (StreamSettings) -> StreamSettings): StreamSettings {
        return save(transform(load()))
    }

    companion object {
        private const val PREFS_NAME = "campus_stream_settings"
        private const val KEY_SETTINGS_JSON = "stream_settings_v1"
    }
}
