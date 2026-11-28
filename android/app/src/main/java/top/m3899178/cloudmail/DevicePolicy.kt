package top.m3899178.cloudmail

import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

internal class MailOrigin(val url: String) {
    private val origin = URI(url)
    private val attachment = Regex("^/api/unified/messages/[A-Za-z0-9_-]+/attachments/[A-Za-z0-9_-]+$")
    private val encodedPathControl = Regex("(?i)%2[ef]|%5c")

    fun accepts(value: String): Boolean {
        val parsed = runCatching { URI(value) }.getOrNull() ?: return false
        return parsed.scheme.equals("https", true) && parsed.host.equals(origin.host, true) &&
            parsed.rawUserInfo == null && effectivePort(parsed) == effectivePort(origin)
    }

    private fun effectivePort(uri: URI) = if (uri.port == -1) 443 else uri.port

    fun acceptsMessage(source: String, mainFrame: Boolean) = mainFrame && accepts(source)

    fun acceptsDownload(value: String): Boolean {
        if (!accepts(value)) return false
        // Use the normalized URL path to keep download scope separate from other API operations.
        val parsed = URI(value)
        val path = parsed.rawPath
        if (encodedPathControl.containsMatchIn(path) || parsed.normalize().rawPath != path) return false
        return attachment.matches(path) || listOf("/attachments/", "/oss/").any {
            path.startsWith(it) && path.length > it.length
        }
    }
}

internal object Pkce {
    private val random = SecureRandom()
    private val base64 = Base64.getUrlEncoder().withoutPadding()
    fun createVerifier(): String = base64.encodeToString(ByteArray(32).also(random::nextBytes))
    fun challenge(verifier: String): String = base64.encodeToString(
        MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(StandardCharsets.US_ASCII)),
    )
}

internal data class MailCursor(val local: Long, val external: Long) {
    init { require(local >= 0 && external >= 0) }

    fun advances(old: MailCursor) =
        local >= old.local && external >= old.external && this != old
}
