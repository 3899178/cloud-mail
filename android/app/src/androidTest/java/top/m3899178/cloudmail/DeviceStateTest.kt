package top.m3899178.cloudmail

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.webkit.URLUtil
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.NetworkType
import androidx.work.ListenableWorker.Result
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DeviceStateTest {
    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun clearBefore() = DeviceState.invalidate(context)
    @After fun clearAfter() = DeviceState.invalidate(context)

    @Test fun storesCiphertextAndRejectsAReplayedResultOrAResultFromThePreviousOwner() {
        val old = DeviceBinding("old-device", "notification-test-token", Long.MAX_VALUE, MailCursor(0, 0))
        val generation = DeviceState.currentGeneration()
        assertTrue(DeviceState.install(context, generation, old))
        val stored = context.getSharedPreferences(DEVICE_PREFERENCES, Context.MODE_PRIVATE)
            .getString(DEVICE_RECORD, null)
        assertNotNull(stored)
        assertFalse(stored!!.contains(old.token))
        assertEquals(old, DeviceState.binding(context))

        val delivered = mutableListOf<Int>()
        val update = MailUpdate(2, MailCursor(1, 1))
        DeviceState.advanceIfCurrent(context, old, update) { delivered.add(it) }
        DeviceState.advanceIfCurrent(context, old, update) { delivered.add(it) }
        assertEquals(listOf(2), delivered)

        val beforeLogout = DeviceState.currentGeneration()
        DeviceState.invalidate(context)
        assertNull(DeviceState.binding(context))
        assertFalse(DeviceState.install(context, beforeLogout, old))
        val next = old.copy(id = "new-device", token = "new-owner-token")
        assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), next))
        DeviceState.advanceIfCurrent(context, old, MailUpdate(3, MailCursor(2, 2))) { delivered.add(it) }
        DeviceState.invalidate(context, old.id)
        assertEquals(next, DeviceState.binding(context))
        assertEquals(listOf(2), delivered)
    }

    @Test fun notificationProgressSurvivesCancellationAndPermissionDenial() {
        val device = DeviceBinding("pending", "test-only", Long.MAX_VALUE, MailCursor(1, 2))
        assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), device))
        val arrival = MailUpdate(1, MailCursor(2, 2))
        DeviceState.advanceIfCurrent(context, device, arrival) { false }
        assertEquals(device, DeviceState.binding(context))
        try {
            DeviceState.advanceIfCurrent(context, device, arrival) { throw SecurityException() }
            fail("Expected notification to be denied")
        } catch (_: SecurityException) {
            assertEquals(device, DeviceState.binding(context))
        }
        val delivered = mutableListOf<Int>()
        repeat(2) {
            DeviceState.advanceIfCurrent(context, device, arrival) {
                assertEquals(device, DeviceState.binding(context))
                delivered.add(it)
            }
        }
        assertEquals(listOf(1), delivered)
        assertEquals(device.copy(cursor = arrival.cursor), DeviceState.binding(context))
    }

    @Test fun schedulesOnePeriodicCheckAndClearsTheJobAndNotificationOnUnbind() {
        val workManager = WorkManager.getInstance(context)
        fun activeJobs() = workManager.getWorkInfosForUniqueWork(MailNotificationWorker.WORK_NAME)
            .get(5, TimeUnit.SECONDS).filterNot { it.state.isFinished }

        MailNotificationWorker.schedule(context)
        awaitCondition("Periodic notification check should be scheduled") { activeJobs().size == 1 }
        val check = activeJobs().single()
        assertEquals(TimeUnit.MINUTES.toMillis(15), requireNotNull(check.periodicityInfo).repeatIntervalMillis)
        assertEquals(NetworkType.CONNECTED, check.constraints.requiredNetworkType)
        MailNotificationWorker.schedule(context)
        assertEquals(listOf(check.id), activeJobs().map { it.id })

        if (Build.VERSION.SDK_INT >= 33) {
            if (!context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) {
                assertFalse(MailNotificationWorker.canNotify(context))
            }
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName, Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        assertTrue(MailNotificationWorker.canNotify(context))
        val notifications = context.getSystemService(NotificationManager::class.java)
        val channel = notifications.notificationChannels.single { it.name == context.getString(R.string.notification_channel) }
        val notification = Notification.Builder(context, channel.id).setSmallIcon(R.drawable.ic_mail)
            .setContentText(context.getString(R.string.new_mail_count, 2)).build()
        notifications.notify(MailNotificationWorker.NOTIFICATION_ID, notification)
        awaitCondition("Test notification should be visible to the app") {
            notifications.activeNotifications.any { it.id == MailNotificationWorker.NOTIFICATION_ID }
        }

        DeviceState.invalidate(context)
        awaitCondition("Invalidating the device should cancel its job") { activeJobs().isEmpty() }
        awaitCondition("Invalidating the device should remove its visible notification") {
            notifications.activeNotifications.none { it.id == MailNotificationWorker.NOTIFICATION_ID }
        }
    }

    @Test fun usesTheOriginalAttachmentNameFromTheGateway() {
        val url = "https://mail.3899178.top/api/unified/messages/ref/attachments/1"
        val mime = "application/octet-stream"
        val unicode = "attachment; filename=\"attachment\"; filename*=UTF-8''%E8%AF%B4%E6%98%8E%E4%B9%A6"
        assertEquals("说明书", attachmentSaveName(url, unicode, mime))
        val delimited = "attachment; filename=\"attachment\"; filename*=UTF-8''a%2Fb%5Cc%0D%0A%2B%25.txt"
        assertEquals("a_b_c__+%.txt", attachmentSaveName(url, delimited, mime))
        assertEquals("report.txt", attachmentSaveName(url, "attachment; filename=\"report.txt\"", mime))
        assertEquals(URLUtil.guessFileName(url, null, mime), attachmentSaveName(url, null, mime))
    }

    @Test fun pollRetriesThenPostsOnlyTheCountAndClearsOnServerRevocation() {
        val notifications = context.getSystemService(NotificationManager::class.java)
        MailNotificationWorker.createChannel(context)
        val device = DeviceBinding("poll-device", "local-fixture", Long.MAX_VALUE, MailCursor(8, 4))
        assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), device))
        fun poll(fetch: (DeviceBinding) -> MailUpdate) =
            MailNotificationWorker.poll(context, { false }, fetch)
        fun current() = notifications.activeNotifications
            .firstOrNull { it.id == MailNotificationWorker.NOTIFICATION_ID }?.notification
        if (Build.VERSION.SDK_INT >= 33 && !notifications.areNotificationsEnabled()) {
            assertEquals(Result.success(), poll { error("Poll with denied permission") })
            assertEquals(device, DeviceState.binding(context))
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName, Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        assertTrue(MailNotificationWorker.canNotify(context))
        assertEquals(Result.retry(), poll { throw java.io.IOException("offline") })
        assertEquals(Result.retry(), poll { throw MailHttpStatus(503) })
        assertEquals(device, DeviceState.binding(context))
        assertNull(current())
        val update = MailUpdate(3, MailCursor(9, 6))
        var stopped = false
        MailNotificationWorker.poll(context, { stopped }) { stopped = true; update }
        assertEquals(device, DeviceState.binding(context))
        assertNull(current())
        assertEquals(Result.success(), poll { assertEquals(device, it); update })
        awaitCondition("Production count notification should be posted") { current() != null }
        val notice = requireNotNull(current())
        assertEquals(context.getString(R.string.app_name), notice.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals(context.getString(R.string.new_mail_count, 3), notice.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        assertEquals(Notification.VISIBILITY_PRIVATE, notice.visibility)
        assertTrue(notice.flags and Notification.FLAG_AUTO_CANCEL != 0)
        assertNotNull(notice.contentIntent)
        assertEquals(device.copy(cursor = update.cursor), DeviceState.binding(context))
        assertEquals(Result.success(), poll { throw MailHttpStatus(401) })
        awaitCondition("Revocation should clear the posted count") { current() == null }
        assertNull(DeviceState.binding(context))
        assertEquals(Result.success(), poll { error("Poll after revocation") })
    }

    @Test fun oldPollCannotDeliverToOrUnbindAReplacementDevice() {
        MailNotificationWorker.createChannel(context)
        if (Build.VERSION.SDK_INT >= 33) {
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName, Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        val old = DeviceBinding("old", "old-fixture", Long.MAX_VALUE, MailCursor(1, 1))
        val next = old.copy(id = "new", token = "new-fixture")
        for (revoked in listOf(false, true)) {
            assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), old))
            MailNotificationWorker.poll(context, { false }) {
                DeviceState.invalidate(context)
                assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), next))
                if (revoked) throw MailHttpStatus(401)
                MailUpdate(4, MailCursor(2, 4))
            }
            assertEquals(next, DeviceState.binding(context))
            assertTrue(context.getSystemService(NotificationManager::class.java).activeNotifications
                .none { it.id == MailNotificationWorker.NOTIFICATION_ID })
        }
    }

    private fun awaitCondition(failure: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(100)
        }
        assertTrue(failure, condition())
    }

    @Test fun closesAndRemovesOnlyTheInterruptedAttachmentOnSessionChange() {
        val bytes = ByteArray(65_547) { it.toByte() }
        val kept = java.io.File.createTempFile("kept", ".bin", context.cacheDir)
        val partial = java.io.File.createTempFile("partial", ".bin", context.cacheDir)
        val generation = DeviceState.currentGeneration()
        fun save(file: java.io.File, cancel: Boolean) = saveAttachment(
            check = { check(DeviceState.currentGeneration() == generation) },
            transfer = { consume -> consume(bytes.inputStream(), bytes.size.toLong()) },
            open = {
                object : java.io.FileOutputStream(file) {
                    override fun write(buffer: ByteArray, offset: Int, count: Int) {
                        super.write(buffer, offset, count)
                        if (cancel) DeviceState.invalidate(context)
                    }
                }
            },
            delete = { file.delete() },
        )
        try {
            assertEquals(DownloadResult.SAVED, save(kept, false))
            assertEquals(DownloadResult.FAILED, save(partial, true))
            assertFalse(partial.exists())
            assertArrayEquals(bytes, kept.readBytes())
        } finally {
            kept.delete()
            partial.delete()
        }
    }
}
