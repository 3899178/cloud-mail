package top.m3899178.cloudmail

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.Settings
import android.view.Gravity
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import androidx.webkit.URLUtilCompat
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private val origin = MailOrigin(BuildConfig.MAIL_ORIGIN)
    private val api = NativeMailApi(origin)
    private val enrollmentExecutor = Executors.newSingleThreadExecutor()
    private val downloadExecutor = Executors.newSingleThreadExecutor()
    private lateinit var web: WebView
    private lateinit var noticeButton: Button
    private var pendingEnrollment: Enrollment? = null
    private var pendingDownload: Download? = null
    private var fileChooser: FileSelection? = null
    private var bridgeAvailable = false

    private data class Enrollment(val id: String, val verifier: String, val generation: Long, val deadline: Long)
    private data class Download(val url: String, val cookie: String?, val generation: Long)
    private data class FileSelection(val callback: ValueCallback<Array<Uri>>, val generation: Long)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        configureWeb()
        val top = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(12), 0)
            setBackgroundColor(Color.WHITE)
        }
        top.addView(TextView(this).apply {
            setText(R.string.app_name)
            setTextColor(Color.rgb(27, 39, 66))
            textSize = 17f
        }, LinearLayout.LayoutParams(0, -2, 1f))
        noticeButton = Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            setText(R.string.notification_settings)
            setOnClickListener { notificationSettings() }
        }
        top.addView(noticeButton, LinearLayout.LayoutParams(-2, -2))
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.WHITE)
            addView(top, LinearLayout.LayoutParams(-1, dp(48)))
            addView(web, LinearLayout.LayoutParams(-1, 0, 1f))
            setOnApplyWindowInsetsListener { view, insets ->
                if (Build.VERSION.SDK_INT >= 30) {
                    val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                    view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                } else {
                    @Suppress("DEPRECATION")
                    view.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
                }
                insets
            }
        })
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::navigateBack,
            )
        }
        web.loadUrl("${origin.url}/unified")
        if (DeviceState.binding(this) != null) MailNotificationWorker.schedule(this)
    }

    @SuppressLint("SetJavaScriptEnabled") // The HTTPS Cloud Mail frontend requires JavaScript.
    private fun configureWeb() {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            safeBrowsingEnabled = true
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(web, false)
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (origin.accepts(request.url.toString())) return false
                if (request.isForMainFrame && request.hasGesture() && request.url.scheme in setOf("https", "http", "mailto")) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    catch (_: ActivityNotFoundException) { }
                }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
            ): Boolean {
                if (!origin.accepts(view.url.orEmpty())) return false
                fileChooser?.callback?.onReceiveValue(null)
                fileChooser = FileSelection(callback, DeviceState.currentGeneration())
                try { startActivityForResult(params.createIntent(), SELECT_ATTACHMENT) }
                catch (_: ActivityNotFoundException) {
                    fileChooser = null
                    callback.onReceiveValue(null)
                }
                return true
            }
        }
        web.setDownloadListener { url, _, disposition, mime, _ -> chooseDownload(url, disposition, mime) }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            bridgeAvailable = true
            WebViewCompat.addWebMessageListener(web, "CloudMailDevice", setOf(origin.url)) { _, message, source, mainFrame, _ ->
                if (origin.acceptsMessage(source.toString(), mainFrame) && origin.accepts(web.url.orEmpty()) &&
                    message.type == WebMessageCompat.TYPE_STRING
                ) handleWebMessage(message.data)
            }
        }
    }

    private fun notificationSettings() {
        if (!bridgeAvailable) return show(R.string.notifications_unavailable)
        if (DeviceState.binding(this)?.expiresAt?.let { it > System.currentTimeMillis() } == true) {
            requestNotifications(openSettings = true)
            return
        }
        if (!origin.accepts(web.url.orEmpty())) return show(R.string.login_first)
        val enrollment = Enrollment(UUID.randomUUID().toString(), Pkce.createVerifier(), DeviceState.currentGeneration(), SystemClock.elapsedRealtime() + 300_000L)
        pendingEnrollment = enrollment
        val challenge = JSONObject().put("type", "challenge").put("id", enrollment.id)
            .put("challenge", Pkce.challenge(enrollment.verifier))
        web.postWebMessage(WebMessage(challenge.toString()), Uri.parse(origin.url))
        noticeButton.isEnabled = false
        web.postDelayed({
            if (pendingEnrollment === enrollment) {
                pendingEnrollment = null
                noticeButton.isEnabled = true
                show(R.string.bind_failed)
            }
        }, 25_000)
    }

    private fun handleWebMessage(raw: String?) {
        if (raw == null || raw.length > 4096) return
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        if (message.optString("type") == "invalidate") {
            pendingEnrollment = null
            noticeButton.isEnabled = true
            runCatching { DeviceState.invalidate(this) }
            return
        }
        val enrollment = pendingEnrollment ?: return
        if (message.optString("id") != enrollment.id || SystemClock.elapsedRealtime() >= enrollment.deadline) return
        when (message.optString("type")) {
            "reject" -> {
                pendingEnrollment = null
                noticeButton.isEnabled = true
                show(if (message.optString("error") == "LOGIN_REQUIRED") R.string.login_first else R.string.bind_failed)
            }
            "exchange" -> {
                val code = message.optString("code")
                if (code.isEmpty() || code.length > 2048) return
                pendingEnrollment = null
                enrollmentExecutor.execute {
                    val response = runCatching { api.exchange(code, enrollment.verifier) }
                    runOnUiThread {
                        if (isDestroyed || isFinishing || DeviceState.currentGeneration() != enrollment.generation) return@runOnUiThread
                        noticeButton.isEnabled = true
                        val device = response.getOrNull()
                        if (device == null || !runCatching { DeviceState.install(this, enrollment.generation, device) }.getOrDefault(false)) {
                            show(R.string.bind_failed)
                        } else {
                            MailNotificationWorker.schedule(this)
                            requestNotifications(openSettings = false)
                        }
                    }
                }
            }
        }
    }

    private fun requestNotifications(openSettings: Boolean) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION)
        } else if (MailNotificationWorker.canNotify(this)) {
            show(R.string.notifications_enabled)
        } else if (openSettings) {
            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        } else {
            show(R.string.notifications_denied)
        }
    }

    private fun chooseDownload(url: String, disposition: String?, mime: String?) {
        if (!origin.accepts(web.url.orEmpty()) || !origin.acceptsDownload(url)) return
        if (pendingDownload != null) return
        val filename = attachmentSaveName(url, disposition, mime)
        pendingDownload = Download(url, CookieManager.getInstance().getCookie(url), DeviceState.currentGeneration())
        try {
            startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mime?.substringBefore(';')?.takeIf { '/' in it } ?: "application/octet-stream"
                putExtra(Intent.EXTRA_TITLE, filename)
            }, SAVE_ATTACHMENT)
        } catch (_: ActivityNotFoundException) {
            pendingDownload = null
            show(R.string.download_failed)
        }
    }

    @Deprecated("Activity result callback for WebView file selection and document creation")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == SELECT_ATTACHMENT) {
            fileChooser?.let { picker ->
                val files = if (DeviceState.currentGeneration() == picker.generation && origin.accepts(web.url.orEmpty())) {
                    WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                        ?.filter { it.scheme == "content" }?.takeIf { it.isNotEmpty() }?.toTypedArray()
                } else null
                picker.callback.onReceiveValue(files)
            }
            fileChooser = null
        } else if (requestCode == SAVE_ATTACHMENT) {
            val download = pendingDownload
            pendingDownload = null
            val target = data?.data
            if (resultCode == RESULT_OK && target != null && download != null) saveDownload(download, target)
        }
    }

    private fun saveDownload(download: Download, target: Uri) {
        downloadExecutor.execute {
            val saved = runCatching {
                checkDownload(download)
                api.streamDownload(download.url, download.cookie) { input, expectedBytes ->
                    val output = contentResolver.openOutputStream(target) ?: throw IOException("Download destination unavailable")
                    output.use { copyAttachment(input, it, expectedBytes) { checkDownload(download) } }
                }
            }.isSuccess
            if (!saved) runCatching { DocumentsContract.deleteDocument(contentResolver, target) }
            runOnUiThread { if (!isDestroyed) show(if (saved) R.string.download_complete else R.string.download_failed) }
        }
    }

    private fun checkDownload(download: Download) {
        if (Thread.currentThread().isInterrupted || DeviceState.currentGeneration() != download.generation) {
            throw IOException("Download interrupted")
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == NOTIFICATION_PERMISSION) {
            show(if (MailNotificationWorker.canNotify(this)) R.string.notifications_enabled else R.string.notifications_denied)
        }
    }

    @SuppressLint("GestureBackNavigation") // API 33+ uses the platform dispatcher registered in onCreate.
    @Deprecated("Fallback for Android 8 through Android 12")
    override fun onBackPressed() {
        if (Build.VERSION.SDK_INT < 33) navigateBack()
    }

    private fun navigateBack() {
        if (web.canGoBack()) web.goBack() else finish()
    }

    override fun onDestroy() {
        pendingEnrollment = null
        fileChooser?.callback?.onReceiveValue(null)
        enrollmentExecutor.shutdownNow()
        downloadExecutor.shutdownNow()
        (web.parent as? LinearLayout)?.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    private fun show(message: Int) { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }

    private companion object {
        const val SELECT_ATTACHMENT = 201
        const val SAVE_ATTACHMENT = 202
        const val NOTIFICATION_PERMISSION = 203
    }
}

internal fun attachmentSaveName(url: String, disposition: String?, mime: String?): String {
    val statedName = disposition?.let(URLUtilCompat::getFilenameFromContentDisposition)
        ?.takeIf { it.isNotBlank() && it != "." && it != ".." }
    val filename = statedName ?: URLUtil.guessFileName(url, disposition, mime)
    return filename.map {
        if (it == '/' || it == '\\' || it.isISOControl()) '_' else it
    }.joinToString("")
}
