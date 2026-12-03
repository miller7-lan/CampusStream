package com.campusstream.android.storage

import com.campusstream.android.net.CampusStreamClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamSettingsTest {

    @Test
    fun defaultsMatchMoonlightAndSunshineSpec() {
        val s = StreamSettings()
        assertEquals("native", s.resolution)
        assertEquals(60, s.fps)
        assertEquals(25, s.bitrateMbps)
        assertEquals("h264", s.codec)
        assertEquals("vbr", s.rc)
        assertTrue(s.preferUdp)
        assertEquals(15, s.fecPercent)
        assertEquals(3, s.gopSeconds)
        assertEquals("SMOOTH", s.pacingMode)
        assertEquals("surface", s.rendererMode)
        assertEquals("mini", s.hudMode)
        assertEquals("VIRTUAL_MOUSE", s.touchMode)
        assertEquals(1.0f, s.mouseSensitivity, 0.001f)
        assertEquals(1.0f, s.scrollSensitivity, 0.001f)
        assertTrue(s.showFloatingMouseBar)
        assertTrue(s.hapticEnabled)
        assertTrue(s.autoReconnect)
        assertTrue(s.cursorAutoFollowZoom)
    }

    @Test
    fun jsonRoundTripAndNormalizationClampOutOfRangeValues() {
        val custom = StreamSettings(
            resolution = "1440p",
            fps = 120,
            bitrateMbps = 80,
            codec = "hevc",
            rc = "cbr",
            preferUdp = false,
            fecPercent = 25,
            gopSeconds = 5,
            pacingMode = "IMMEDIATE",
            rendererMode = "texture",
            hudMode = "detailed",
            touchMode = "TRACKPAD",
            mouseSensitivity = 1.8f,
            scrollSensitivity = 0.7f,
            showFloatingMouseBar = false,
            hapticEnabled = false,
            autoReconnect = false,
            cursorAutoFollowZoom = false,
        )
        val restored = StreamSettings.fromJson(custom.toJson())
        assertEquals(custom, restored)

        val invalid = StreamSettings.fromJson(
            JSONObject()
                .put("resolution", "8k")
                .put("fps", 75)
                .put("bitrateMbps", 999)
                .put("codec", "vp9")
                .put("rc", "abr")
                .put("fecPercent", 90)
                .put("gopSeconds", 10)
                .put("pacingMode", "BOGUS")
                .put("rendererMode", "opengl")
                .put("hudMode", "giant")
                .put("touchMode", "JOYSTICK")
                .put("mouseSensitivity", 9.0)
                .put("scrollSensitivity", 0.1)
        )
        assertEquals("native", invalid.resolution)
        assertEquals(60, invalid.fps)
        assertEquals(150, invalid.bitrateMbps)
        assertEquals("h264", invalid.codec)
        assertEquals("vbr", invalid.rc)
        assertEquals(25, invalid.fecPercent)
        assertEquals(3, invalid.gopSeconds)
        assertEquals("SMOOTH", invalid.pacingMode)
        assertEquals("surface", invalid.rendererMode)
        assertEquals("mini", invalid.hudMode)
        assertEquals("VIRTUAL_MOUSE", invalid.touchMode)
        assertEquals(2.5f, invalid.mouseSensitivity, 0.001f)
        assertEquals(0.5f, invalid.scrollSensitivity, 0.001f)
    }

    @Test
    fun reconnectBackoffAndUdpFallbackConstantsMatchContract() {
        assertEquals(5, CampusStreamClient.MAX_RECONNECT_ATTEMPTS)
        assertEquals(5, CampusStreamClient.UDP_FALLBACK_DROP_THRESHOLD)
        assertEquals(5_000L, CampusStreamClient.UDP_FALLBACK_WINDOW_MS)
        for (attempt in 1..5) {
            val ms = CampusStreamClient.reconnectBackoffMs(attempt)
            assertTrue("Expected 1500..3000ms for attempt $attempt, got $ms", ms in 1500L..3000L)
        }
    }
}
