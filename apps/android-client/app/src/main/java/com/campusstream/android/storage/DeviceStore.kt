package com.campusstream.android.storage

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class SavedHostDevice(
    val id: String,
    val name: String,
    val host: String,
    val httpsPort: Int,
    val udpPort: Int,
    val pin: String,
    val certSha256: String,
    val preferUdp: Boolean,
    val lastConnectedMs: Long,
)

class DeviceStore(context: Context) {
    private val prefs = context.getSharedPreferences("campus_devices", Context.MODE_PRIVATE)

    fun list(): List<SavedHostDevice> {
        val raw = prefs.getString("devices_json", "[]") ?: "[]"
        val arr = try {
            JSONArray(raw)
        } catch (_: Exception) {
            JSONArray()
        }
        val out = mutableListOf<SavedHostDevice>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val host = o.optString("host", "")
            if (host.isEmpty()) continue
            out.add(
                SavedHostDevice(
                    id = o.optString("id", UUID.randomUUID().toString()),
                    name = o.optString("name", host),
                    host = host,
                    httpsPort = o.optInt("httpsPort", 48443),
                    udpPort = o.optInt("udpPort", 48444),
                    pin = o.optString("pin", ""),
                    certSha256 = o.optString("certSha256", ""),
                    preferUdp = o.optBoolean("preferUdp", true),
                    lastConnectedMs = o.optLong("lastConnectedMs", 0L),
                )
            )
        }
        return out
    }

    fun upsert(device: SavedHostDevice): List<SavedHostDevice> {
        val existing = list().toMutableList()
        existing.removeAll { it.id == device.id || (it.host == device.host && it.httpsPort == device.httpsPort) }
        existing.add(0, device)
        val trimmed = existing.take(20)
        saveAll(trimmed)
        return trimmed
    }

    fun delete(id: String): List<SavedHostDevice> {
        val remaining = list().filterNot { it.id == id }
        saveAll(remaining)
        return remaining
    }

    private fun saveAll(list: List<SavedHostDevice>) {
        val arr = JSONArray()
        for (d in list) {
            arr.put(
                JSONObject()
                    .put("id", d.id)
                    .put("name", d.name)
                    .put("host", d.host)
                    .put("httpsPort", d.httpsPort)
                    .put("udpPort", d.udpPort)
                    .put("pin", d.pin)
                    .put("certSha256", d.certSha256)
                    .put("preferUdp", d.preferUdp)
                    .put("lastConnectedMs", d.lastConnectedMs)
            )
        }
        prefs.edit().putString("devices_json", arr.toString()).apply()
    }
}
