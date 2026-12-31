package com.fdbase.mobile.push

import com.fdbase.mobile.BuildConfig
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.PushPayloadSanitizer
import com.fdbase.mobile.core.model.PushSanitizationResult
import java.util.concurrent.atomic.AtomicReference
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Google Play (`play`) flavor push transport adapter for FCM wake-up signals.
 *
 * Persists registered FCM wake-up tokens via [PushRegistrationStore] without bundling
 * proprietary Firebase SDK credentials into offline/CI builds, and routes all incoming
 * wake payloads strictly through [PushPayloadSanitizer] and [ZeroLeakPushNotificationPresenter].
 */
@Singleton
class PlayPushTransport internal constructor(
    private val registrationStore: PushRegistrationStore,
    private val notificationPresenter: ZeroLeakPushNotificationPresenter?,
    private val clockEpochMs: () -> Long,
) : PushTransport {

    @Inject
    constructor(
        registrationStore: PushRegistrationStore,
        notificationPresenter: ZeroLeakPushNotificationPresenter,
    ) : this(
        registrationStore = registrationStore,
        notificationPresenter = notificationPresenter,
        clockEpochMs = { System.currentTimeMillis() },
    )

    /** No-arg fallback constructor for reflection-based flavor invariant tests. */
    constructor() : this(
        registrationStore = InMemoryPushRegistrationStore(),
        notificationPresenter = null,
        clockEpochMs = { System.currentTimeMillis() },
    )

    private val endpointRef = AtomicReference<String?>(null)

    override val distributionChannel: String = BuildConfig.DISTRIBUTION_CHANNEL
    override val transportName: String = BuildConfig.PUSH_TRANSPORT
    override val requiresGooglePlayServices: Boolean = true

    override fun initialize() {
        notificationPresenter?.ensureChannelsRegistered()
        val persisted = registrationStore.readRegistration()
        if (persisted != null && isValidFcmToken(persisted.endpoint)) {
            endpointRef.set(persisted.endpoint)
            FdbLogger.i(TAG, "Hydrated persisted Play FCM registration (redacted)")
        }
    }

    override fun capabilities(): PushTransportCapabilities =
        PushTransportCapabilities(
            distributionChannel = distributionChannel,
            transportName = transportName,
            requiresGooglePlayServices = true,
            supportsBackgroundWakeup = true,
            zeroContentLeakEnforced = true,
        )

    override fun currentEndpoint(): String? {
        val cached = endpointRef.get()
        if (cached != null) return cached
        val persisted = registrationStore.readRegistration()?.endpoint
        if (persisted != null && isValidFcmToken(persisted)) {
            endpointRef.compareAndSet(null, persisted)
            return persisted
        }
        return null
    }

    override fun currentRegistration(): PushRegistrationRecord? =
        registrationStore.readRegistration()

    override fun registerEndpoint(endpoint: String) {
        val normalized = endpoint.trim()
        if (!isValidFcmToken(normalized)) {
            FdbLogger.w(TAG, "Rejected blank or malformed Play FCM wake-up token")
            return
        }
        val record = PushRegistrationRecord(
            endpoint = normalized,
            distributionChannel = distributionChannel,
            transportName = transportName,
            registeredAtEpochMs = clockEpochMs(),
        )
        registrationStore.saveRegistration(record)
        endpointRef.set(normalized)
        FdbLogger.i(TAG, "Registered persisted Play FCM wake-up token (redacted)")
    }

    override fun unregisterEndpoint() {
        endpointRef.set(null)
        registrationStore.clearRegistration()
        FdbLogger.i(TAG, "Cleared Play FCM wake-up token")
    }

    override fun handleIncomingWakeup(rawData: Map<String, String?>): PushSanitizationResult? {
        val sanitized = PushPayloadSanitizer.sanitize(rawData) ?: return null
        notificationPresenter?.presentPayload(sanitized.payload)
        return sanitized
    }

    override fun handleWakeEvent(event: PushWakeEvent): PresentedPushNotification? =
        notificationPresenter?.presentWakeEvent(event)

    private fun isValidFcmToken(token: String): Boolean {
        if (token.isEmpty() || token.length > 4096) return false
        if (token.any { it.code <= 0x20 || it.code == 0x7F }) return false
        return true
    }

    companion object {
        private const val TAG = "PlayPushTransport"
    }
}
