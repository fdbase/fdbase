package com.fdbase.mobile.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.fdbase.mobile.core.common.FdbLogger
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.components.SingletonComponent
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Pure open-source (`foss`) UnifiedPush connector `BroadcastReceiver`.
 *
 * Handles the standard UnifiedPush intent contract (`NEW_ENDPOINT`, `REGISTRATION_FAILED`,
 * `UNREGISTERED`, `MESSAGE`) with zero Google Play Services or Firebase dependencies,
 * routing every incoming wake message strictly through [PushTransport.handleIncomingWakeup]
 * and [ZeroLeakPushNotificationPresenter].
 */
class FossUnifiedPushReceiver : BroadcastReceiver() {

    @EntryPoint
    @InstallIn(SingletonComponent::class)
    interface ReceiverEntryPoint {
        fun pushTransport(): PushTransport
        fun notificationPresenter(): ZeroLeakPushNotificationPresenter
    }

    /** Optional test injection hook so Robolectric unit tests can exercise receiver routing directly. */
    internal var transportOverride: PushTransport? = null
    internal var presenterOverride: ZeroLeakPushNotificationPresenter? = null

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val transport = resolveTransport(context) ?: return

        when (action) {
            ACTION_NEW_ENDPOINT -> {
                val endpoint = intent.getStringExtra(EXTRA_ENDPOINT)?.trim().orEmpty()
                if (endpoint.isNotEmpty()) {
                    transport.registerEndpoint(endpoint)
                }
            }
            ACTION_REGISTRATION_FAILED -> {
                FdbLogger.w(TAG, "UnifiedPush distributor reported registration failure")
            }
            ACTION_UNREGISTERED -> {
                transport.clearRegistration()
            }
            ACTION_MESSAGE -> {
                val rawBytes = intent.getByteArrayExtra(EXTRA_BYTES_MESSAGE)
                    ?: intent.getStringExtra(EXTRA_MESSAGE)?.encodeToByteArray()
                    ?: return
                val rawMap = parseOpaqueWakePayload(rawBytes) ?: return
                val sanitized = transport.handleIncomingWakeup(rawMap)
                if (sanitized != null && transportOverride != null) {
                    presenterOverride?.presentPayload(sanitized.payload)
                }
            }
            else -> {
                FdbLogger.d(TAG, "Ignored unknown UnifiedPush broadcast action")
            }
        }
    }

    private fun resolveTransport(context: Context): PushTransport? {
        transportOverride?.let { return it }
        return runCatching {
            val entryPoint = EntryPointAccessors.fromApplication(
                context.applicationContext,
                ReceiverEntryPoint::class.java,
            )
            entryPoint.pushTransport()
        }.onFailure { err ->
            FdbLogger.w(TAG, "Unable to resolve PushTransport from Hilt EntryPoint", err)
        }.getOrNull()
    }

    internal fun parseOpaqueWakePayload(rawBytes: ByteArray): Map<String, String?>? {
        if (rawBytes.isEmpty() || rawBytes.size > MAX_WAKE_PAYLOAD_BYTES) return null
        val text = runCatching { rawBytes.decodeToString() }.getOrNull() ?: return null
        val element = runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject
            ?: return null
        val map = linkedMapOf<String, String?>()
        for ((key, value) in element) {
            map[key] = (value as? JsonPrimitive)?.contentOrNull
        }
        return map
    }

    companion object {
        private const val TAG = "FossUnifiedPushReceiver"
        private const val MAX_WAKE_PAYLOAD_BYTES = 16 * 1024

        const val ACTION_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT"
        const val ACTION_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED"
        const val ACTION_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED"
        const val ACTION_MESSAGE = "org.unifiedpush.android.connector.MESSAGE"

        const val EXTRA_ENDPOINT = "endpoint"
        const val EXTRA_MESSAGE = "message"
        const val EXTRA_BYTES_MESSAGE = "bytesMessage"

        private val json = Json {
            ignoreUnknownKeys = true
        }
    }
}
