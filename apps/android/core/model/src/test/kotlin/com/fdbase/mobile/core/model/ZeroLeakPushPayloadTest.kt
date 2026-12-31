package com.fdbase.mobile.core.model

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ZeroLeakPushPayloadTest {

    @Test
    fun `sanitize retains only allowlisted wake-up keys and strips business body and credentials`() {
        val raw = mapOf(
            "eventId" to "evt_2026_001",
            "kind" to "approval_requested",
            "serverId" to "srv_prod_01",
            "targetRoute" to "fdb://approvals/apr_42",
            "body" to "Approve $500,000 wire transfer immediately",
            "message" to "Confidential message body",
            "content" to "Secret contract terms",
            "title" to "Sensitive Approval Title",
            "token" to "eyJhbGciOiJSUzI1NiJ9.secret",
            "secret" to "top-secret-value",
            "parameters" to """{"amount":500000}""",
            "extra_unknown" to "ignored",
        )

        val result = PushPayloadSanitizer.sanitize(raw)
        assertNotNull(result)
        val sanitized = requireNotNull(result)
        assertEquals(
            ZeroLeakPushPayload(
                eventId = "evt_2026_001",
                kind = "approval_requested",
                serverId = "srv_prod_01",
                targetRoute = "fdb://approvals/apr_42",
            ),
            sanitized.payload,
        )
        assertEquals(
            setOf("body", "message", "content", "title", "token", "secret", "parameters", "extra_unknown"),
            sanitized.strippedKeys,
        )

        val encoded = Json.encodeToString(sanitized.payload)
        assertTrue(!encoded.contains("wire transfer"))
        assertTrue(!encoded.contains("eyJhbGciOiJSUzI1NiJ9"))
        assertTrue(!encoded.contains("top-secret-value"))
    }

    @Test
    fun `sanitize accepts snake_case wire keys and rejects non-fdb target routes`() {
        val validSnake = PushPayloadSanitizer.sanitize(
            mapOf(
                "event_id" to "evt_snake_1",
                "kind" to "chat_wakeup",
                "server_id" to "srv_main",
                "target_route" to "fdb://chat/thread_9",
            ),
        )
        assertNotNull(validSnake)
        assertTrue(requireNotNull(validSnake).strippedKeys.isEmpty())

        val invalidRoute = PushPayloadSanitizer.sanitize(
            mapOf(
                "eventId" to "evt_bad_route",
                "kind" to "chat_wakeup",
                "serverId" to "srv_main",
                "targetRoute" to "https://evil.example/phish",
            ),
        )
        assertNull(invalidRoute)
    }

    @Test
    fun `requireZeroLeak rejects any payload containing forbidden content or credential fields`() {
        val leaky = mapOf(
            "eventId" to "evt_1",
            "kind" to "approval",
            "serverId" to "srv_1",
            "targetRoute" to "fdb://approvals",
            "body" to "leaked body",
        )
        assertThrows(IllegalArgumentException::class.java) {
            PushPayloadSanitizer.requireZeroLeak(leaky)
        }

        val clean = PushPayloadSanitizer.requireZeroLeak(
            mapOf(
                "eventId" to "evt_1",
                "kind" to "approval",
                "serverId" to "srv_1",
                "targetRoute" to "fdb://approvals",
            ),
        )
        assertEquals("evt_1", clean.eventId)
    }

    @Test
    fun `sanitize rejects path traversal, javascript scheme, pair or auth deep links, and dual-key smuggling`() {
        val maliciousRoutes = listOf(
            "fdb://approvals/../../settings",
            "fdb://kb/%2e%2e/secret",
            "fdb://chat/javascript:alert(1)",
            "fdb://pair/?origin=https://evil.example&code=1",
            "fdb://auth/callback?code=1",
        )
        for (route in maliciousRoutes) {
            assertNull(
                PushPayloadSanitizer.sanitize(
                    mapOf(
                        "eventId" to "evt_redteam",
                        "kind" to "wakeup",
                        "serverId" to "srv_1",
                        "targetRoute" to route,
                    ),
                ),
                "Expected malicious route to be rejected: $route",
            )
        }

        val dualKeyConflict = PushPayloadSanitizer.sanitize(
            mapOf(
                "eventId" to "evt_dual",
                "kind" to "wakeup",
                "serverId" to "srv_1",
                "targetRoute" to "fdb://approvals/apr_1",
                "target_route" to "fdb://pair/?origin=https://evil.example&code=1",
            ),
        )
        assertNull(dualKeyConflict)
    }
}
