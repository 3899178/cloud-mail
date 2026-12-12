package top.m3899178.cloudmail

import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.URL
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

internal data class DeviceBinding(val id: String, val token: String, val expiresAt: Long, val cursor: MailCursor)
internal data class MailUpdate(val unread: Int, val cursor: MailCursor) {
    fun applyTo(previous: MailCursor, deliver: (Int) -> Boolean, save: (MailCursor) -> Unit) {
        if (!cursor.advances(previous)) return
        // A stopped worker or a denied post must leave this batch available next time.
        if (unread > 0 && !deliver(unread)) return
        save(cursor)
    }
}

internal class MailHttpStatus(val status: Int) : IOException()

internal class AttachmentQueue {
    private val executor = Executors.newSingleThreadExecutor()

    fun submit(task: (checkActive: () -> Unit) -> Unit) {
        executor.execute {
            task {
                if (executor.isShutdown || Thread.currentThread().isInterrupted) throw IOException("Download interrupted")
            }
        }
    }

    // The picker may already have created an empty document for each queued
    // task. Let them run their cancellation cleanup without starting any I/O
    // against the mail server.
    fun close() = executor.shutdown()
}

internal enum class DownloadResult { SAVED, FAILED, CLEANUP_FAILED }

internal fun saveAttachment(
    check: () -> Unit,
    transfer: ((InputStream, Long?) -> Unit) -> Unit,
    open: () -> OutputStream,
    delete: () -> Boolean,
): DownloadResult {
    val saved = runCatching {
        var copied = false
        check()
        transfer { input, expected ->
            check()
            open().use { copyAttachment(input, it, expected, check) }
            copied = true
        }
        // Both document providers and network streams can block during close.
        check()
        if (!copied) throw IOException("Missing attachment response")
    }.isSuccess
    if (saved) return DownloadResult.SAVED
    return if (runCatching { delete() }.getOrDefault(false)) DownloadResult.FAILED
    else DownloadResult.CLEANUP_FAILED
}

internal fun copyAttachment(input: InputStream, output: OutputStream, expectedBytes: Long?, check: () -> Unit) {
    val buffer = ByteArray(32_768)
    var written = 0L
    check()
    while (true) {
        val count = input.read(buffer)
        check()
        if (count == -1) break
        written += count
        if (expectedBytes != null && written > expectedBytes) throw IOException("Attachment exceeds its expected size")
        output.write(buffer, 0, count)
    }
    if (expectedBytes != null && written != expectedBytes) throw IOException("Attachment ended before its expected size")
}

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

    fun streamDownload(url: String, cookie: String?, consume: (InputStream, Long?) -> Unit) {
        check(origin.acceptsDownload(url))
        val connection = connect(url)
        try {
            if (!cookie.isNullOrBlank()) connection.setRequestProperty("Cookie", cookie)
            val status = connection.responseCode
            if (status != 200) throw MailHttpStatus(status)
            val size = connection.getHeaderField("X-Cloud-Mail-Attachment-Size")
            val expectedBytes = if (size == null) {
                connection.contentLengthLong.takeIf { it >= 0 }
            } else {
                size.toLongOrNull()?.takeIf { it >= 0 } ?: throw IOException("Invalid attachment size")
            }
            connection.inputStream.use { consume(it, expectedBytes) }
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
