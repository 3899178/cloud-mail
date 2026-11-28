package top.m3899178.cloudmail

import org.json.JSONObject
import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal data class DeviceBinding(val id: String, val token: String, val expiresAt: Long, val cursor: MailCursor)
internal data class MailUpdate(val unread: Int, val cursor: MailCursor)

internal class MailHttpStatus(val status: Int) : IOException()

internal fun MailCursor.toJson(): JSONObject = JSONObject().put("local", local).put("external", external)
internal fun JSONObject.mailCursor(): MailCursor =
    getJSONObject("cursor").let { MailCursor(it.getLong("local"), it.getLong("external")) }

internal class NativeMailApi(private val origin: MailOrigin) {
    fun exchange(code: String, verifier: String): DeviceBinding {
        val data = post("/api/devices/exchange", JSONObject().put("code", code).put("verifier", verifier))
        val id = data.getString("id")
        val token = data.getString("token")
        val expires = data.getLong("expiresAt")
        if (!id.matches(Regex("[A-Za-z0-9_-]{1,128}")) || token.length !in 1..2048 ||
            token.any { it.isWhitespace() } || expires <= System.currentTimeMillis()
        ) throw IOException("Invalid enrollment response")
        return DeviceBinding(id, token, expires, data.mailCursor())
    }

    fun notifications(binding: DeviceBinding): MailUpdate {
        val data = post("/api/devices/notifications", JSONObject().put("cursor", binding.cursor.toJson()), binding.token)
        val count = data.getLong("unread")
        if (count < 0) throw IOException("Invalid notification count")
        return MailUpdate(count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(), data.mailCursor())
    }

    fun streamDownload(url: String, cookie: String?, consume: (java.io.InputStream) -> Unit) {
        check(origin.acceptsDownload(url))
        val connection = connect(url)
        try {
            if (!cookie.isNullOrBlank()) connection.setRequestProperty("Cookie", cookie)
            val status = connection.responseCode
            if (status != 200) throw MailHttpStatus(status)
            connection.inputStream.use(consume)
        } finally {
            connection.disconnect()
        }
    }

    private fun post(path: String, body: JSONObject, token: String? = null): JSONObject {
        val connection = connect(origin.url + path)
        try {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setRequestProperty("Accept", "application/json")
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            val bytes = body.toString().toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
            val status = connection.responseCode
            if (status != 200 && status != 201) throw MailHttpStatus(status)
            val response = connection.inputStream.use { stream ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val size = stream.read(buffer)
                    if (size < 0) break
                    if (output.size() + size > 65_536) throw IOException("Response exceeds limit")
                    output.write(buffer, 0, size)
                }
                JSONObject(output.toString(Charsets.UTF_8.name()))
            }
            if (response.optInt("code") != 200) throw IOException("Invalid API response")
            return response.getJSONObject("data")
        } finally {
            connection.disconnect()
        }
    }

    private fun connect(url: String): HttpsURLConnection {
        check(origin.accepts(url))
        return (URL(url).openConnection() as HttpsURLConnection).apply {
            instanceFollowRedirects = false
            useCaches = false
            connectTimeout = 12_000
            readTimeout = 20_000
        }
    }
}
