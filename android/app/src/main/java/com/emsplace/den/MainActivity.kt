package com.emsplace.den

import android.Manifest
import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.Rational
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

/**
 * Den for Android (docs/NATIVE_APPS.md §4): one WebView on the live site.
 *
 * The page is the whole app. This activity adds only what the OS gates:
 * runtime camera/mic permission for the Den origin, the call foreground
 * service (CallService), Picture-in-Picture for video calls, and a narrow
 * bridge (`window.denNative`, Den origin only — app/src/lib/native/bridge.ts).
 */
class MainActivity : ComponentActivity() {

    private lateinit var web: WebView
    private lateinit var origin: Uri
    private var port: JavaScriptReplyProxy? = null

    private var inCall = false
    private var callVideo = false
    private var callTitle = ""
    private var serviceRunning = false

    private var pendingPermission: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { finishPermissionRequest() }

    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* optional; the call works without it */ }

    private val needsNotificationPermission
        get() = Build.VERSION.SDK_INT >= 33 && !granted(Manifest.permission.POST_NOTIFICATIONS)

    private val fileLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val data = result.data
            val uris: Array<Uri>? = when {
                result.resultCode != RESULT_OK -> null
                data?.clipData != null -> Array(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
                else -> WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
            }
            fileCallback?.onReceiveValue(uris)
            fileCallback = null
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        val debuggable = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        WebView.setWebContentsDebuggingEnabled(debuggable)
        origin = Uri.parse(originFor(debuggable))

        val root = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.den_bg)) }
        web = WebView(this)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        // Edge-to-edge is enforced from Android 15; keep the page clear of the
        // bars, the cutout and the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // Ringtones and remote call audio start without a fresh tap.
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            userAgentString = "$userAgentString DenAndroid/${packageManager.getPackageInfo(packageName, 0).versionName}"
        }
        CookieManager.getInstance().setAcceptCookie(true)

        installBridge()
        web.webViewClient = DenWebViewClient()
        web.webChromeClient = DenChromeClient()

        CallBus.onHangup = { runOnUiThread { send(JSONObject().put("type", "call.hangup")) } }

        onBackPressedDispatcher.addCallback(this) {
            // Den keeps its own back stack in history (sheets, chat → list).
            // At the root, go to the background instead of finishing: finishing
            // would destroy the WebView and with it any running call.
            if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
        }

        if (savedInstanceState == null) web.loadUrl(origin.toString()) else web.restoreState(savedInstanceState)
    }

    /**
     * Release builds always load the Den origin. Debug builds take another one
     * from the launch intent (`adb shell am start -n com.emsplace.den.dev/com.emsplace.den.MainActivity
     * -e origin http://localhost:5173`, with `adb reverse tcp:5173 tcp:5173` so
     * it is a secure context) and remember it; `-e origin prod` resets it.
     */
    private fun originFor(debuggable: Boolean): String {
        if (!debuggable) return ORIGIN
        val prefs = getSharedPreferences("debug", MODE_PRIVATE)
        intent?.getStringExtra("origin")?.let { o ->
            prefs.edit().putString("origin", if (o == "prod") null else o.trimEnd('/')).apply()
        }
        return prefs.getString("origin", null) ?: ORIGIN
    }

    private fun originString(): String = origin.toString().trimEnd('/')

    // ── bridge ──────────────────────────────────────────────────────────────

    private fun installBridge() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Log.w(TAG, "WebView too old for the bridge; calls stop when the app is left")
            return
        }
        WebViewCompat.addWebMessageListener(web, "denNative", setOf(originString())) { _, message, _, isMainFrame, replyProxy ->
            if (!isMainFrame) return@addWebMessageListener
            port = replyProxy
            val data = message.data ?: return@addWebMessageListener
            val msg = try { JSONObject(data) } catch (e: Exception) { return@addWebMessageListener }
            when (msg.optString("type")) {
                "call.active" -> onCallActive(msg.optString("title", getString(R.string.app_name)), msg.optBoolean("video"))
                "call.ended" -> onCallEnded()
            }
        }
    }

    private fun send(msg: JSONObject) {
        try {
            port?.postMessage(msg.toString())
        } catch (e: IllegalStateException) {
            Log.w(TAG, "bridge send failed", e)
        }
    }

    // ── calls ───────────────────────────────────────────────────────────────

    private fun onCallActive(title: String, video: Boolean) {
        val changed = !inCall || !serviceRunning || title != callTitle || video != callVideo
        inCall = true
        callTitle = title
        callVideo = video
        // The page stays a high-priority renderer even while not visible.
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        if (changed) startCallService()
        // Ask for notifications now only if the mic is already allowed; else
        // it rides along with the mic prompt (two prompts at once collide).
        if (needsNotificationPermission && granted(Manifest.permission.RECORD_AUDIO) && pendingPermission == null) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        updatePictureInPicture()
    }

    /**
     * `call.active` arrives as the page starts joining, BEFORE its getUserMedia
     * asks for the mic. Android 14+ refuses a microphone foreground service
     * without RECORD_AUDIO, so wait for it: finishPermissionRequest() calls
     * this again once the user has answered (and again when the camera is
     * allowed, to add the camera type).
     */
    private fun startCallService() {
        if (!inCall || !granted(Manifest.permission.RECORD_AUDIO)) return
        serviceRunning = CallService.start(this, callTitle, callVideo)
    }

    private fun onCallEnded() {
        if (!inCall) return
        inCall = false
        callVideo = false
        serviceRunning = false
        CallService.stop(this)
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
        updatePictureInPicture()
    }

    private fun pipParams(): PictureInPictureParams {
        val b = PictureInPictureParams.Builder().setAspectRatio(Rational(9, 16))
        if (Build.VERSION.SDK_INT >= 31) {
            b.setAutoEnterEnabled(inCall && callVideo)
            b.setSeamlessResizeEnabled(false)
        }
        return b.build()
    }

    private fun updatePictureInPicture() {
        if (packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) setPictureInPictureParams(pipParams())
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Android 12+ enters PiP by itself (setAutoEnterEnabled); before that, here.
        if (Build.VERSION.SDK_INT < 31 && inCall && callVideo &&
            packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        ) {
            enterPictureInPictureMode(pipParams())
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        send(JSONObject().put("type", "pip").put("active", isInPictureInPictureMode))
    }

    // ── permissions ─────────────────────────────────────────────────────────

    private fun androidPermissionFor(resource: String): String? = when (resource) {
        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
        else -> null
    }

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun finishPermissionRequest() {
        val req = pendingPermission ?: return
        pendingPermission = null
        val ok = req.resources.filter { r -> androidPermissionFor(r)?.let(::granted) == true }
        if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
        startCallService()
    }

    private inner class DenChromeClient : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            // Camera and mic, for the Den origin only; nothing else, ever.
            if (request.origin.toString().trimEnd('/') != originString()) {
                request.deny()
                return
            }
            val wanted = request.resources.mapNotNull(::androidPermissionFor)
            if (wanted.isEmpty()) {
                request.deny()
                return
            }
            pendingPermission?.deny()
            pendingPermission = request
            val missing = wanted.filterNot(::granted).toMutableList()
            if (missing.isEmpty()) {
                finishPermissionRequest()
                return
            }
            // One system prompt for everything a call needs.
            if (needsNotificationPermission) missing += Manifest.permission.POST_NOTIFICATIONS
            permissionLauncher.launch(missing.toTypedArray())
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            if (pendingPermission == request) pendingPermission = null
        }

        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = filePathCallback
            return try {
                val intent = fileChooserParams.createIntent()
                if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                fileLauncher.launch(intent)
                true
            } catch (e: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }
    }

    // ── navigation ──────────────────────────────────────────────────────────

    private inner class DenWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port) return false
            // Everything else opens outside the app: the bridge is Den-only,
            // and Den's pages are the only ones this window should show.
            try {
                startActivity(Intent(Intent.ACTION_VIEW, url))
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "no app for $url")
            }
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // The page's process died (OOM kill or crash): any call is gone
            // with it. Start over rather than let the app crash.
            Log.w(TAG, "renderer gone (crash=${detail.didCrash()})")
            onCallEnded()
            recreate()
            return true
        }
    }

    // ── lifecycle ───────────────────────────────────────────────────────────

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        CallBus.onHangup = null
        if (inCall) CallService.stop(this)
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "Den"
        const val HOST = "den.ems-place.com"
        const val ORIGIN = "https://$HOST"
    }
}
