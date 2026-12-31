package com.fdbase.mobile.push

import com.fdbase.mobile.BuildConfig
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.PushPayloadSanitizer
import com.fdbase.mobile.core.model.PushSanitizationResult
import java.util.concurrent.atomic.AtomicReference
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Pure open-source (`foss`) flavor push transport adapter implementing UnifiedPush wake-up
 * semantics with 100% zero Google Play Services (GMS) and zero Firebase dependencies.
 *
 * Persists validated HTTPS UnifiedPush distributor endpoints via [PushRegistrationStore]
 * and routes all incoming wake-up frames through [PushPayloadSanitizer] and
 * [ZeroLeakPushNotificationPresenter] so zero sensitive content ever leaks.
 */
@Singleton
class FossUnifiedPushTransport internal constructor(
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
    override val requiresGooglePlayServices: Boolean = false

    override fun initialize() {
        notificationPresenter?.ensureChannelsRegistered()
        val persisted = registrationStore.readRegistration()
        if (persisted != null && isValidUnifiedPushEndpoint(persisted.endpoint)) {
            endpointRef.set(persisted.endpoint)
            FdbLogger.i(TAG, "Hydrated persisted FOSS UnifiedPush registration (redacted)")
        }
    }

    override fun capabilities(): PushTransportCapabilities =
        PushTransportCapabilities(
            distributionChannel = distributionChannel,
            transportName = transportName,
            requiresGooglePlayServices = false,
            supportsBackgroundWakeup = true,
            zeroContentLeakEnforced = true,
        )

    override fun currentEndpoint(): String? {
        val cached = endpointRef.get()
        if (cached != null) return cached
        val persisted = registrationStore.readRegistration()?.endpoint
        if (persisted != null && isValidUnifiedPushEndpoint(persisted)) {
            endpointRef.compareAndSet(null, persisted)
            return persisted
        }
        return null
    }

    override fun currentRegistration(): PushRegistrationRecord? =
        registrationStore.readRegistration()

    override fun registerEndpoint(endpoint: String) {
        val normalized = endpoint.trim()
        if (!isValidUnifiedPushEndpoint(normalized)) {
            FdbLogger.w(TAG, "Rejected invalid or non-HTTPS UnifiedPush endpoint")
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
        FdbLogger.i(TAG, "Registered persisted FOSS UnifiedPush wake-up endpoint (redacted)")
    }

    override fun unregisterEndpoint() {
        endpointRef.set(null)
        registrationStore.clearRegistration()
        FdbLogger.i(TAG, "Cleared FOSS UnifiedPush wake-up endpoint")
    }

    override fun handleIncomingWakeup(rawData: Map<String, String?>): PushSanitizationResult? {
        val sanitized = PushPayloadSanitizer.sanitize(rawData) ?: return null
        notificationPresenter?.presentPayload(sanitized.payload)
        return sanitized
    }

    override fun handleWakeEvent(event: PushWakeEvent): PresentedPushNotification? =
        notificationPresenter?.presentWakeEvent(event)

    private fun isValidUnifiedPushEndpoint(endpoint: String): Boolean {
        if (!endpoint.startsWith("https://", ignoreCase = true)) return false
        if (endpoint.length <= "https://".length || endpoint.length > 2048) return false
        if (endpoint.any { it.code <= 0x20 || it.code == 0x7F }) return false
        return true
    }

    companion object {
        private const val TAG = "FossUnifiedPushTransport"
    }
}
