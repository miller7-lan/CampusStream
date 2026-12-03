package com.campusstream.android.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.util.Base64

class PairingUriParserTest {

    private fun makeUri(json: String, queryFormat: Boolean = false): String {
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(StandardCharsets.UTF_8))
        return if (queryFormat) "campusrdp://v1/connect?d=$b64" else "campusrdp://v1/$b64"
    }

    @Test
    fun parsesCampusUriAndFiltersMetaTunAndApipa() {
        val sha = "a".repeat(64)
        val json = """
            {
              "v": 1,
              "hostId": "campus-pc-1",
              "hostName": "LabPC",
              "pin": "482910",
              "certSha256": "$sha",
              "endpoints": [
                {"ip": "198.18.0.1", "httpsPort": 48443, "udpPort": 48444, "kind": "tun"},
                {"ip": "169.254.12.34", "httpsPort": 48443, "udpPort": 48444, "kind": "apipa"},
                {"ip": "10.21.35.181", "httpsPort": 48443, "udpPort": 48444, "ifIndex": 8, "linkSpeedMbps": 100, "kind": "ethernet"},
                {"ip": "10.21.161.63", "httpsPort": 48443, "udpPort": 48444, "ifIndex": 9, "linkSpeedMbps": 206, "kind": "wifi"}
              ]
            }
        """.trimIndent()

        val bundle1 = PairingUriParser.parse(makeUri(json, queryFormat = false))
        assertEquals("LabPC", bundle1.hostName)
        assertEquals("482910", bundle1.pin)
        assertEquals(sha, bundle1.certSha256)
        assertEquals(2, bundle1.endpoints.size)
        assertEquals("10.21.35.181", bundle1.endpoints[0].ip)
        assertEquals("10.21.161.63", bundle1.endpoints[1].ip)

        val bundle2 = PairingUriParser.parse(makeUri(json, queryFormat = true))
        assertEquals(2, bundle2.endpoints.size)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsBundleContainingOnlyVirtualTunEndpoints() {
        val sha = "b".repeat(64)
        val json = """
            {
              "v": 1,
              "hostId": "bad",
              "hostName": "bad",
              "pin": "123456",
              "certSha256": "$sha",
              "endpoints": [{"ip": "198.18.0.1", "httpsPort": 48443, "udpPort": 48444}]
            }
        """.trimIndent()
        PairingUriParser.parse(makeUri(json))
    }

    @Test
    fun disallowedIpHelperDetectsTunAndApipaCorrectly() {
        assertTrue(PairingUriParser.isDisallowedCampusIp("198.18.0.1"))
        assertTrue(PairingUriParser.isDisallowedCampusIp("198.19.255.2"))
        assertTrue(PairingUriParser.isDisallowedCampusIp("169.254.72.2"))
        assertFalse(PairingUriParser.isDisallowedCampusIp("10.21.35.181"))
        assertFalse(PairingUriParser.isDisallowedCampusIp("10.21.161.63"))
    }

    @Test
    fun parsesNodeGeneratedPairingUriCrossWireVector() {
        val uri = "campusrdp://v1/eyJ2IjoxLCJob3N0SWQiOiJ3aW4taG9zdCIsImhvc3ROYW1lIjoiTXlXaW5QQyIsImVuZHBvaW50cyI6W3siaXAiOiIxMC4yMS4zNS4xODEiLCJodHRwc1BvcnQiOjQ4NDQzLCJ1ZHBQb3J0Ijo0ODQ0NCwiaWZJbmRleCI6OCwibGlua1NwZWVkTWJwcyI6MTAwLCJraW5kIjoiZXRoZXJuZXQifV0sInBpbiI6IjY1NDMyMSIsImNlcnRTaGEyNTYiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmIn0"
        val bundle = PairingUriParser.parse(uri)
        assertEquals("MyWinPC", bundle.hostName)
        assertEquals("654321", bundle.pin)
        assertEquals("0123456789abcdef".repeat(4), bundle.certSha256)
        assertEquals(1, bundle.endpoints.size)
        assertEquals("10.21.35.181", bundle.endpoints[0].ip)
        assertEquals(48443, bundle.endpoints[0].httpsPort)
        assertEquals(48444, bundle.endpoints[0].udpPort)
    }
}
