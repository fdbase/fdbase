package com.fdbase.mobile.core.voicecapture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.fdbase.mobile.core.common.FdbLogger
import java.util.concurrent.atomic.AtomicLong

data class ForegroundCaptureNotification(
    val title: String,
    val detail: String,
    val isInterrupted: Boolean = false,
    val pendingSegments: Int = 0,
)

/**
 * Layer 1 abstraction over Android `FOREGROUND_SERVICE_MICROPHONE` lifecycle.
 */
interface MicrophoneForegroundController {
    val isRunning: Boolean
    fun startForegroundCapture(notification: ForegroundCaptureNotification): Boolean
    fun updateNotification(notification: ForegroundCaptureNotification)
    fun stopForegroundCapture()
}

class AndroidMicrophoneForegroundController(
    private val context: Context,
) : MicrophoneForegroundController {
    @Volatile
    private var running: Boolean = false

    override val isRunning: Boolean
        get() = running

    override fun startForegroundCapture(notification: ForegroundCaptureNotification): Boolean {
        val token = AndroidMicrophoneForegroundService.nextActiveToken()
        val intent = Intent(context.applicationContext, AndroidMicrophoneForegroundService::class.java).apply {
            action = AndroidMicrophoneForegroundService.ACTION_START
            putExtra(AndroidMicrophoneForegroundService.EXTRA_TITLE, notification.title)
            putExtra(AndroidMicrophoneForegroundService.EXTRA_DETAIL, notification.detail)
            putExtra(AndroidMicrophoneForegroundService.EXTRA_SESSION_TOKEN, token)
        }
        val started = runCatching {
            context.applicationContext.startForegroundService(intent)
            true
        }.getOrElse { ex ->
            AndroidMicrophoneForegroundService.invalidateActiveToken()
            FdbLogger.w(TAG, "Failed to start microphone foreground service", ex)
            false
        }
        running = started
        return started
    }

    override fun updateNotification(notification: ForegroundCaptureNotification) {
        if (!running) return
        val token = AndroidMicrophoneForegroundService.currentActiveToken()
        val intent = Intent(context.applicationContext, AndroidMicrophoneForegroundService::class.java).apply {
            action = AndroidMicrophoneForegroundService.ACTION_UPDATE
            putExtra(AndroidMicrophoneForegroundService.EXTRA_TITLE, notification.title)
            putExtra(AndroidMicrophoneForegroundService.EXTRA_DETAIL, notification.detail)
            putExtra(AndroidMicrophoneForegroundService.EXTRA_SESSION_TOKEN, token)
        }
        runCatching { context.applicationContext.startService(intent) }
    }

    override fun stopForegroundCapture() {
        // Invalidate token first so an in-flight startForegroundService(ACTION_START) still promotes
        // to foreground safely (avoiding Android 14–16 ForegroundServiceDidNotStartInTimeException)
        // and immediately tears itself down cleanly.
        AndroidMicrophoneForegroundService.invalidateActiveToken()
        if (!running) return
        running = false
        val intent = Intent(context.applicationContext, AndroidMicrophoneForegroundService::class.java).apply {
            action = AndroidMicrophoneForegroundService.ACTION_STOP
        }
        runCatching { context.applicationContext.stopService(intent) }
    }

    companion object {
        private const val TAG = "MicForegroundCtrl"
    }
}

/**
 * Pure-native Android `FOREGROUND_SERVICE_MICROPHONE` service keeping audio capture alive
 * when the screen locks or the user switches apps.
 */
class AndroidMicrophoneForegroundService : Service() {

    @Volatile
    private var inForeground: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        val intentToken = intent?.getLongExtra(EXTRA_SESSION_TOKEN, NO_TOKEN) ?: NO_TOKEN
        val currentToken = activeSessionToken.get()

        return when (resolveStartDisposition(action)) {
            MicServiceStartDisposition.STOP_SELF -> {
                if (action == ACTION_STOP) {
                    if (!inForeground) {
                        // Guard against ForegroundServiceDidNotStartInTimeException when stop arrives
                        // right after startForegroundService() before initial promotion completed.
                        promoteToForegroundSafely(DEFAULT_TITLE, DEFAULT_DETAIL)
                    }
                    demoteForegroundSafely()
                }
                stopSelf(startId)
                SERVICE_START_MODE
            }

            MicServiceStartDisposition.START_FOREGROUND -> {
                val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }
                    ?: DEFAULT_TITLE
                val detail = intent?.getStringExtra(EXTRA_DETAIL)?.takeIf { it.isNotBlank() }
                    ?: DEFAULT_DETAIL

                val promoted = promoteToForegroundSafely(title, detail)
                if (!promoted) {
                    stopSelf(startId)
                    return SERVICE_START_MODE
                }

                if (shouldStopImmediatelyAfterPromotion(intentToken, currentToken)) {
                    FdbLogger.i(TAG, "Foreground service stop requested during startup; stopping cleanly after promotion")
                    demoteForegroundSafely()
                    stopSelf(startId)
                    return SERVICE_START_MODE
                }

                FdbLogger.i(TAG, "Microphone foreground service active")
                SERVICE_START_MODE
            }
        }
    }

    override fun onDestroy() {
        demoteForegroundSafely()
        super.onDestroy()
    }

    private fun promoteToForegroundSafely(title: String, detail: String): Boolean {
        ensureNotificationChannel()
        val notification = buildNotification(title, detail)
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            0
        }
        return runCatching {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, serviceType)
            inForeground = true
            true
        }.getOrElse { ex ->
            FdbLogger.w(TAG, "Unable to promote microphone service to foreground", ex)
            false
        }
    }

    private fun demoteForegroundSafely() {
        if (!inForeground) return
        inForeground = false
        runCatching {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        }
    }

    private fun ensureNotificationChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
                setSound(null, null)
            }
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(title: String, detail: String): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(detail)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

    internal enum class MicServiceStartDisposition {
        START_FOREGROUND,
        STOP_SELF,
    }

    companion object {
        private const val TAG = "MicForegroundService"
        internal const val SERVICE_START_MODE: Int = START_NOT_STICKY
        const val CHANNEL_ID = "fdbase_voice_capture"
        const val CHANNEL_NAME = "会议收音"
        const val NOTIFICATION_ID = 4102
        const val ACTION_START = "com.fdbase.mobile.voicecapture.ACTION_START"
        const val ACTION_UPDATE = "com.fdbase.mobile.voicecapture.ACTION_UPDATE"
        const val ACTION_STOP = "com.fdbase.mobile.voicecapture.ACTION_STOP"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_DETAIL = "extra_detail"
        const val EXTRA_SESSION_TOKEN = "extra_session_token"
        private const val NO_TOKEN = -1L
        internal const val DEFAULT_TITLE = "正在进行会议收音"
        internal const val DEFAULT_DETAIL = "音频分片正在安全保存至本地"

        private val activeSessionToken = AtomicLong(0L)

        internal fun nextActiveToken(): Long = activeSessionToken.incrementAndGet()

        internal fun currentActiveToken(): Long = activeSessionToken.get()

        internal fun invalidateActiveToken(): Long = activeSessionToken.incrementAndGet()

        /**
         * Determines whether `onStartCommand` may call `startForeground(FOREGROUND_SERVICE_TYPE_MICROPHONE)`.
         * Null-intent OS restarts and unknown actions MUST stop immediately rather than
         * starting a microphone foreground service from the background (Android 14+ SecurityException).
         */
        internal fun resolveStartDisposition(action: String?): MicServiceStartDisposition =
            when (action) {
                ACTION_START, ACTION_UPDATE -> MicServiceStartDisposition.START_FOREGROUND
                else -> MicServiceStartDisposition.STOP_SELF
            }

        /**
         * Returns true when a stop occurred between `startForegroundService()` and `onStartCommand()`.
         * The service MUST still call `startForeground()` first to satisfy Android 14–16 FGS timing
         * contracts, then immediately stop itself.
         */
        internal fun shouldStopImmediatelyAfterPromotion(
            intentToken: Long,
            currentToken: Long,
        ): Boolean = intentToken != NO_TOKEN && intentToken != currentToken
    }
}
