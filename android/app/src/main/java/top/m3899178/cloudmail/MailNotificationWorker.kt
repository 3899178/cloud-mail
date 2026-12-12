package top.m3899178.cloudmail

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONException
import java.io.IOException
import java.util.concurrent.TimeUnit

class MailNotificationWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = poll(applicationContext, { isStopped }) { device ->
        NativeMailApi(MailOrigin(BuildConfig.MAIL_ORIGIN)).notifications(device)
    }

    companion object {
        internal const val WORK_NAME = "cloud-mail-notifications"
        internal const val NOTIFICATION_ID = 3108
        private const val CHANNEL_ID = "unread-mail"

        internal fun poll(
            context: Context,
            stopped: () -> Boolean,
            fetch: (DeviceBinding) -> MailUpdate,
        ): Result {
            if (stopped()) return Result.success()
            val device = DeviceState.binding(context) ?: return Result.success()
            return try {
                if (device.expiresAt <= System.currentTimeMillis()) {
                    DeviceState.invalidate(context, device.id)
                } else if (canNotify(context)) {
                    val update = fetch(device)
                    if (!stopped() && canNotify(context)) {
                        DeviceState.advanceIfCurrent(context, device, update) { unread ->
                            if (stopped() || !canNotify(context)) return@advanceIfCurrent false
                            showNotification(context, unread)
                            true
                        }
                    }
                }
                Result.success()
            } catch (error: MailHttpStatus) {
                when {
                    error.status == 401 -> {
                        runCatching { DeviceState.invalidate(context, device.id) }
                        Result.success()
                    }
                    error.status == 429 || error.status in 500..599 -> Result.retry()
                    else -> Result.failure()
                }
            } catch (_: IOException) {
                Result.retry()
            } catch (_: JSONException) {
                Result.failure()
            } catch (_: IllegalArgumentException) {
                Result.failure()
            } catch (_: SecurityException) {
                Result.success()
            }
        }

        private fun showNotification(context: Context, unread: Int) {
            val open = PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val notification = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_mail)
                .setContentTitle(context.getString(R.string.app_name))
                .setContentText(context.getString(R.string.new_mail_count, unread))
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setContentIntent(open)
                .build()
            context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification)
        }

        internal fun canNotify(context: Context): Boolean {
            val manager = context.getSystemService(NotificationManager::class.java)
            return (Build.VERSION.SDK_INT < 33 ||
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
                manager.areNotificationsEnabled() &&
                manager.getNotificationChannel(CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE
        }

        internal fun createChannel(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL_ID, context.getString(R.string.notification_channel), NotificationManager.IMPORTANCE_DEFAULT,
            ))
        }

        internal fun schedule(context: Context) {
            createChannel(context)
            val work = PeriodicWorkRequestBuilder<MailNotificationWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, work)
        }
    }
}
