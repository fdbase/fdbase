package com.fdbase.mobile.push

import com.fdbase.mobile.core.model.PushPayloadSanitizer
import com.fdbase.mobile.core.model.PushSanitizationResult
import com.fdbase.mobile.core.model.ZeroLeakPushPayload

/**
 * Capability metadata exposed by a [PushTransport] rail.
 */
data class PushTransportCapabilities(
    val distributionChannel: String,
    val transportName: String,
    val requiresGooglePlayServices: Boolean,
    val supportsBackgroundWakeup: Boolean = true,
    val zeroContentLeakEnforced: Boolean = true,
)

/**
 * Flavor-pluggable push wake-up transport abstraction.
 *
 * - `play` flavor binds [PlayPushTransport] (FCM transport rail).
 * - `foss` flavor binds [FossUnifiedPushTransport] (100% open-source UnifiedPush rail, zero GMS).
 */
interface PushTransport {
    /** Stable flavor distribution channel identifier (`"play"` or `"foss"`). */
    val distributionChannel: String

    /** Push transport protocol identifier (`"fcm"` or `"unifiedpush"`). */
    val transportName: String

    /** Whether this transport requires Google Play Services (always `false` on `foss`). */
    val requiresGooglePlayServices: Boolean

    /** Initializes notification channels and hydrates any persisted push registration. */
    fun initialize() {}

    /** Structured capability metadata for this push rail. */
    fun capabilities(): PushTransportCapabilities =
        PushTransportCapabilities(
            distributionChannel = distributionChannel,
            transportName = transportName,
            requiresGooglePlayServices = requiresGooglePlayServices,
        )

    /** Current registered push endpoint/token, if available. */
    fun currentEndpoint(): String?

    /** Full persisted registration record, if registered. */
    fun currentRegistration(): PushRegistrationRecord? =
        currentEndpoint()?.let { endpoint ->
            PushRegistrationRecord(
                endpoint = endpoint,
                distributionChannel = distributionChannel,
                transportName = transportName,
                registeredAtEpochMs = 0L,
            )
        }

    /** Registers or updates the transport wake-up endpoint for server delivery. */
    fun registerEndpoint(endpoint: String)

    /** Clears the registered wake-up endpoint on sign-out or server unbind. */
    fun unregisterEndpoint()

    /** Alias for clearing persisted push registration state on logout. */
    fun clearRegistration() {
        unregisterEndpoint()
    }

    /**
     * Parses and sanitizes an incoming push wake-up map through [PushPayloadSanitizer],
     * stripping all business content and credentials before emitting a [ZeroLeakPushPayload].
     */
    fun handleIncomingWakeup(rawData: Map<String, String?>): PushSanitizationResult? =
        PushPayloadSanitizer.sanitize(rawData)

    /**
     * Routes an opaque [PushWakeEvent] through the zero-leakage notification presenter,
     * returning the presented notification metadata when accepted or `null` if rejected.
     */
    fun handleWakeEvent(event: PushWakeEvent): PresentedPushNotification? = null
}
