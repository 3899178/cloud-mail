package top.m3899178.cloudmail

import android.app.NotificationManager
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.work.WorkManager
import org.json.JSONObject
import java.io.IOException
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEY_ALIAS = "cloud-mail-notification-storage-v1"
internal const val DEVICE_PREFERENCES = "cloud_mail_encrypted_device"
internal const val DEVICE_RECORD = "binding"

private class DeviceVault(context: Context) {
    private val preferences = context.getSharedPreferences(DEVICE_PREFERENCES, Context.MODE_PRIVATE)

    fun read(): DeviceBinding? {
        val stored = preferences.getString(DEVICE_RECORD, null) ?: return null
        // A key invalidation or unreadable ciphertext requires a fresh binding.
        return runCatching {
            val (iv, ciphertext) = stored.split('.').map { Base64.getDecoder().decode(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, iv))
            val json = JSONObject(String(cipher.doFinal(ciphertext), Charsets.UTF_8))
            DeviceBinding(json.getString("id"), json.getString("token"), json.getLong("expiresAt"), json.mailCursor())
        }.getOrNull()
    }

    fun write(device: DeviceBinding) {
        val json = JSONObject().put("id", device.id).put("token", device.token)
            .put("expiresAt", device.expiresAt).put("cursor", device.cursor.toJson())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        val encoder = Base64.getEncoder()
        val iv = encoder.encodeToString(cipher.iv)
        val encrypted = encoder.encodeToString(cipher.doFinal(json.toString().toByteArray(Charsets.UTF_8)))
        if (!preferences.edit().putString(DEVICE_RECORD, "$iv.$encrypted").commit()) throw IOException("Device storage unavailable")
    }

    fun clear() {
        if (!preferences.edit().remove(DEVICE_RECORD).commit()) throw IOException("Device storage unavailable")
    }

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        if (!create) throw IOException("Device key unavailable")
        val spec = KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }
}

internal object DeviceState {
    private var generation = 0L
    private var invalidated = false

    @Synchronized fun currentGeneration() = generation

    @Synchronized fun binding(context: Context): DeviceBinding? =
        if (invalidated) null else DeviceVault(context).read()

    @Synchronized fun install(context: Context, expectedGeneration: Long, binding: DeviceBinding): Boolean {
        if (generation != expectedGeneration) return false
        DeviceVault(context).write(binding)
        generation++
        invalidated = false
        return true
    }

    @Synchronized fun invalidate(context: Context, expectedId: String? = null) {
        if (expectedId != null && binding(context)?.id != expectedId) return
        generation++
        invalidated = true
        try {
            DeviceVault(context).clear()
        } finally {
            WorkManager.getInstance(context).cancelUniqueWork(MailNotificationWorker.WORK_NAME)
            context.getSystemService(NotificationManager::class.java).cancel(MailNotificationWorker.NOTIFICATION_ID)
        }
    }

    @Synchronized fun advanceIfCurrent(context: Context, previous: DeviceBinding, update: MailUpdate, deliver: (Int) -> Unit) {
        if (binding(context) != previous || !update.cursor.advances(previous.cursor)) return
        DeviceVault(context).write(previous.copy(cursor = update.cursor))
        if (update.unread > 0) deliver(update.unread)
    }
}
