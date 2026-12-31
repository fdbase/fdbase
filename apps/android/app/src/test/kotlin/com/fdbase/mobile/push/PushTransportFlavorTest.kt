package com.fdbase.mobile.push

import com.fdbase.mobile.BuildConfig
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Verifies dual-rail flavor push configuration (`play` vs `foss`), zero-content-leak wake-up
 * sanitization, and zero-GMS invariants on the `foss` distribution rail.
 */
class PushTransportFlavorTest {

    @Test
    fun `flavor BuildConfig matches distribution channel and push transport contract`() {
        when (BuildConfig.DISTRIBUTION_CHANNEL) {
            "foss" -> {
                assertEquals("unifiedpush", BuildConfig.PUSH_TRANSPORT)
                assertFalse(
                    isClassPresent("com.google.firebase.messaging.FirebaseMessaging"),
                    "FOSS flavor must NEVER bundle FirebaseMessaging",
                )
                assertFalse(
                    isClassPresent("com.google.android.gms.common.GoogleApiAvailability"),
                    "FOSS flavor must NEVER bundle Google Play Services (GMS)",
                )
            }
            "play" -> {
                assertEquals("fcm", BuildConfig.PUSH_TRANSPORT)
            }
            else -> error("Unexpected DISTRIBUTION_CHANNEL=${BuildConfig.DISTRIBUTION_CHANNEL}")
        }
    }

    @Test
    fun `flavor PushTransport implementation enforces endpoint policy and zero-leak sanitization`() {
        val transport: PushTransport = instantiateFlavorTransport()

        assertEquals(BuildConfig.DISTRIBUTION_CHANNEL, transport.distributionChannel)
        assertEquals(BuildConfig.PUSH_TRANSPORT, transport.transportName)

        if (BuildConfig.DISTRIBUTION_CHANNEL == "foss") {
            assertFalse(transport.requiresGooglePlayServices)
            // FOSS UnifiedPush must reject insecure HTTP endpoints
            val insecureEndpoint = "http" + "://up.example.invalid/wakeup"
            val secureEndpoint = "https" + "://up.example.invalid/wakeup_01"
            transport.registerEndpoint(insecureEndpoint)
            assertNull(transport.currentEndpoint())
            transport.registerEndpoint(secureEndpoint)
            assertEquals(secureEndpoint, transport.currentEndpoint())
        } else {
            assertTrue(transport.requiresGooglePlayServices)
            transport.registerEndpoint("fcm_token_placeholder_12345")
            assertEquals("fcm_token_placeholder_12345", transport.currentEndpoint())
        }

        val sanitized = transport.handleIncomingWakeup(
            mapOf(
                "eventId" to "evt_900",
                "kind" to "approval_pending",
                "serverId" to "srv_alpha",
                "targetRoute" to "fdb://approvals/900",
                "body" to "NEVER_LEAK_THIS_BODY",
                "title" to "NEVER_LEAK_THIS_TITLE",
                "token" to "NEVER_LEAK_THIS_TOKEN",
                "parameters" to """{"secret":"x"}""",
            ),
        )
        assertNotNull(sanitized)
        val result = requireNotNull(sanitized)
        assertEquals("evt_900", result.payload.eventId)
        assertEquals("fdb://approvals/900", result.payload.targetRoute)
        assertEquals(setOf("body", "title", "token", "parameters"), result.strippedKeys)

        transport.unregisterEndpoint()
        assertNull(transport.currentEndpoint())
    }

    private fun instantiateFlavorTransport(): PushTransport {
        val className = when (BuildConfig.DISTRIBUTION_CHANNEL) {
            "foss" -> "com.fdbase.mobile.push.FossUnifiedPushTransport"
            "play" -> "com.fdbase.mobile.push.PlayPushTransport"
            else -> error("Unsupported flavor: ${BuildConfig.DISTRIBUTION_CHANNEL}")
        }
        return Class.forName(className).getDeclaredConstructor().newInstance() as PushTransport
    }

    private fun isClassPresent(fqcn: String): Boolean =
        runCatching { Class.forName(fqcn, false, javaClass.classLoader) }.isSuccess
}
