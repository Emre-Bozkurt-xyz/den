package com.emsplace.den

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps a call alive while Den is in the background (docs/NATIVE_APPS.md §4.2).
 *
 * The call itself (WebRTC, LiveKit, noise suppression) runs in the WebView, as
 * on the web. This service only holds what a browser tab can't: foreground
 * priority for the process (so Android doesn't freeze or kill the WebView),
 * mic and camera access while not visible (the `microphone`/`camera` service
 * types), a partial wake lock and a low-latency Wi-Fi lock for screen-off
 * calls, and an ongoing-call notification with a hang-up button.
 */
class CallService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_HANGUP) {
            CallBus.hangup()
            return START_NOT_STICKY
        }
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: getString(R.string.app_name)
        val video = intent?.getBooleanExtra(EXTRA_VIDEO, false) ?: false
        startForegroundWith(buildNotification(title, video), video)
        acquireLocks()
        // A restarted service would have no call behind it.
        return START_NOT_STICKY
    }

    private fun startForegroundWith(notification: Notification, video: Boolean) {
        var types = 0
        if (granted(Manifest.permission.RECORD_AUDIO)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (video && granted(Manifest.permission.CAMERA)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, types)
        } catch (e: RuntimeException) {
            // Android refuses the camera type unless the app is visible right
            // now. Keep the call's audio alive rather than lose the service.
            Log.w(TAG, "startForeground(types=$types) refused; retrying microphone only", e)
            try {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } catch (e2: RuntimeException) {
                Log.e(TAG, "startForeground refused", e2)
                stopSelf()
            }
        }
    }

    private fun buildNotification(title: String, video: Boolean): Notification {
        ensureChannel()
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val hangup = PendingIntent.getService(
            this, 1,
            Intent(this, CallService::class.java).setAction(ACTION_HANGUP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val caller = Person.Builder().setName(title).setImportant(true).build()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle(title)
            .setContentText(getString(if (video) R.string.call_ongoing_video else R.string.call_ongoing_voice))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, hangup))
            .build()
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, getString(R.string.channel_calls), NotificationManager.IMPORTANCE_LOW).apply {
                setShowBadge(false)
            },
        )
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "den:call")
                .apply { setReferenceCounted(false); acquire(MAX_CALL_MS) }
        }
        if (wifiLock == null) {
            val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else @Suppress("DEPRECATION") WifiManager.WIFI_MODE_FULL_HIGH_PERF
            wifiLock = getSystemService(WifiManager::class.java)
                .createWifiLock(mode, "den:call")
                .apply { setReferenceCounted(false); acquire() }
        }
    }

    override fun onDestroy() {
        wakeLock?.takeIf { it.isHeld }?.release()
        wifiLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
        wifiLock = null
        super.onDestroy()
    }

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    companion object {
        private const val TAG = "DenCall"
        private const val CHANNEL_ID = "calls_ongoing"
        private const val NOTIFICATION_ID = 1001
        private const val ACTION_HANGUP = "com.emsplace.den.HANGUP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_VIDEO = "video"
        /** Safety net for a lock nobody released: no call runs 12 hours. */
        private const val MAX_CALL_MS = 12 * 60 * 60 * 1000L

        /** Start, or update, the service. Call while the app is visible. */
        fun start(context: Context, title: String, video: Boolean): Boolean = try {
            ContextCompat.startForegroundService(
                context,
                Intent(context, CallService::class.java).putExtra(EXTRA_TITLE, title).putExtra(EXTRA_VIDEO, video),
            )
            true
        } catch (e: RuntimeException) {
            // Starting from the background is refused on Android 12+.
            Log.w(TAG, "could not start the call service", e)
            false
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, CallService::class.java))
        }
    }
}

/** The notification's hang-up button → the page, through MainActivity's bridge. */
object CallBus {
    @Volatile var onHangup: (() -> Unit)? = null
    fun hangup() {
        onHangup?.invoke()
    }
}
