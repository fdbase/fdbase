package com.fdbase.mobile.core.voicecapture

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import com.fdbase.mobile.core.common.FdbLogger

/**
 * Layer 1 & 2 AudioFocus lifecycle events decoupled from Android framework constants for JVM tests.
 */
enum class AudioFocusEvent {
    GAIN,
    LOSS,
    LOSS_TRANSIENT,
    LOSS_TRANSIENT_CAN_DUCK,
}

interface AudioFocusController {
    fun requestFocus(listener: (AudioFocusEvent) -> Unit): Boolean
    fun abandonFocus()
}

interface PhoneCallStateObserver {
    fun startObserving(listener: (inCall: Boolean) -> Unit)
    fun stopObserving()
}

object NoOpPhoneCallStateObserver : PhoneCallStateObserver {
    override fun startObserving(listener: (inCall: Boolean) -> Unit) = Unit
    override fun stopObserving() = Unit
}

/**
 * Layer 2 phone call state observer using API 31+ `TelephonyCallback.CallStateListener` when
 * `READ_PHONE_STATE` is already granted, and gracefully degrading to `AUDIOFOCUS_LOSS_TRANSIENT`
 * detection without requiring high-sensitivity telephony permissions in the manifest.
 */
class AndroidPhoneCallStateObserver(
    context: Context,
) : PhoneCallStateObserver {
    private val appContext: Context = context.applicationContext
    private val telephonyManager: TelephonyManager? =
        appContext.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager

    @Volatile
    private var registeredCallback: Any? = null

    @Synchronized
    override fun startObserving(listener: (inCall: Boolean) -> Unit) {
        stopObserving()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            FdbLogger.i(TAG, "API < 31: relying on AUDIOFOCUS_LOSS_TRANSIENT for call interruption detection")
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.READ_PHONE_STATE,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            FdbLogger.i(TAG, "READ_PHONE_STATE not granted: gracefully degrading to AUDIOFOCUS_LOSS_TRANSIENT detection")
            return
        }
        val manager = telephonyManager ?: return
        registerApi31Callback(manager, listener)
    }

    @Synchronized
    override fun stopObserving() {
        val active = registeredCallback ?: return
        registeredCallback = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val manager = telephonyManager ?: return
            unregisterApi31Callback(manager, active)
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    @SuppressLint("MissingPermission")
    private fun registerApi31Callback(
        manager: TelephonyManager,
        listener: (inCall: Boolean) -> Unit,
    ) {
        val callback = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
            override fun onCallStateChanged(state: Int) {
                val inCall = mapCallStateToInCall(state)
                FdbLogger.i(TAG, "TelephonyCallback call state changed: state=$state inCall=$inCall")
                listener(inCall)
            }
        }
        runCatching {
            manager.registerTelephonyCallback(appContext.mainExecutor, callback)
            registeredCallback = callback
        }.onFailure { ex ->
            FdbLogger.w(TAG, "Failed to register TelephonyCallback; falling back to AudioFocus interruption detection", ex)
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun unregisterApi31Callback(
        manager: TelephonyManager,
        callback: Any,
    ) {
        val typed = callback as? TelephonyCallback ?: return
        runCatching { manager.unregisterTelephonyCallback(typed) }
    }

    companion object {
        private const val TAG = "PhoneCallObserver"

        fun mapCallStateToInCall(callState: Int): Boolean = when (callState) {
            TelephonyManager.CALL_STATE_RINGING,
            TelephonyManager.CALL_STATE_OFFHOOK -> true
            else -> false
        }
    }
}

/**
 * Production Android AudioFocus controller targeting API 26+ (`AudioFocusRequest`).
 */
class AndroidAudioFocusController(
    context: Context,
) : AudioFocusController {
    private val audioManager: AudioManager? =
        context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    @Volatile
    private var activeRequest: AudioFocusRequest? = null

    @Synchronized
    override fun requestFocus(listener: (AudioFocusEvent) -> Unit): Boolean {
        val manager = audioManager ?: return false
        // Abandon any stale focus request before issuing a fresh request (e.g., resuming after LOSS)
        activeRequest?.let { oldReq ->
            activeRequest = null
            runCatching { manager.abandonAudioFocusRequest(oldReq) }
        }

        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

        val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
            val mapped = mapAndroidFocusChange(change)
            if (mapped != null) {
                FdbLogger.i(TAG, "AudioFocus event received: $mapped")
                listener(mapped)
            }
        }

        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(attributes)
            .setAcceptsDelayedFocusGain(false)
            .setOnAudioFocusChangeListener(focusListener)
            .build()

        val granted = runCatching {
            manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }.getOrDefault(false)

        if (granted) {
            activeRequest = request
        }
        return granted
    }

    @Synchronized
    override fun abandonFocus() {
        val manager = audioManager ?: return
        val req = activeRequest ?: return
        activeRequest = null
        runCatching { manager.abandonAudioFocusRequest(req) }
    }

    companion object {
        private const val TAG = "AudioFocusController"

        fun mapAndroidFocusChange(focusChange: Int): AudioFocusEvent? = when (focusChange) {
            AudioManager.AUDIOFOCUS_GAIN,
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT,
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE,
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK -> AudioFocusEvent.GAIN
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> AudioFocusEvent.LOSS_TRANSIENT
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> AudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK
            AudioManager.AUDIOFOCUS_LOSS -> AudioFocusEvent.LOSS
            else -> null
        }
    }
}
