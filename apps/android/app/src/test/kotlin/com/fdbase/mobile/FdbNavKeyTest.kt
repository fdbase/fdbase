package com.fdbase.mobile

import com.fdbase.mobile.core.model.FdbRoute
import com.fdbase.mobile.navigation.FdbNavKey
import com.fdbase.mobile.navigation.toShellNavKey
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class FdbNavKeyTest {

    private val json = Json

    @Test
    fun `toShellNavKey maps all authenticated shell routes including VoiceCapture and ExtensionView`() {
        assertEquals(FdbNavKey.Hub, FdbRoute.Hub.toShellNavKey())
        assertEquals(FdbNavKey.Chat(null), FdbRoute.Chat(null).toShellNavKey())
        assertEquals(FdbNavKey.Chat("conv_42"), FdbRoute.Chat("conv_42").toShellNavKey())
        assertEquals(FdbNavKey.Approvals, FdbRoute.Approvals.toShellNavKey())
        assertEquals(FdbNavKey.ApprovalDetail("apr_7"), FdbRoute.ApprovalDetail("apr_7").toShellNavKey())
        assertEquals(FdbNavKey.Spaces, FdbRoute.Spaces.toShellNavKey())
        assertEquals(FdbNavKey.SpaceDetail("ops"), FdbRoute.SpaceDetail("ops").toShellNavKey())
        assertEquals(FdbNavKey.Settings, FdbRoute.Settings.toShellNavKey())
        assertEquals(FdbNavKey.VoiceCapture, FdbRoute.VoiceCapture.toShellNavKey())
        assertEquals(
            FdbNavKey.ExtensionView(pluginSlug = "crm", slotId = "home"),
            FdbRoute.ExtensionView(pluginSlug = "crm", slotId = "home").toShellNavKey(),
        )
    }

    @Test
    fun `toShellNavKey returns null for pre-auth routes`() {
        assertNull(FdbRoute.Onboarding.toShellNavKey())
        assertNull(FdbRoute.PairConfirm(origin = "https://a.example", code = "123456").toShellNavKey())
        assertNull(
            FdbRoute.AuthCallback(
                rawUri = "fdb://auth/callback?code=abc&state=xyz",
                code = "abc",
                state = "xyz",
            ).toShellNavKey(),
        )
    }

    @Test
    fun `FdbNavKey polymorphic serialization round-trips cleanly for Navigation 3 state restoration`() {
        val keys: List<FdbNavKey> = listOf(
            FdbNavKey.Hub,
            FdbNavKey.Chat("conv_1"),
            FdbNavKey.Approvals,
            FdbNavKey.ApprovalDetail("apr_1"),
            FdbNavKey.Spaces,
            FdbNavKey.SpaceDetail("eng"),
            FdbNavKey.Settings,
            FdbNavKey.VoiceCapture,
            FdbNavKey.ExtensionView("analytics", "overview"),
        )
        for (key in keys) {
            val encoded = json.encodeToString<FdbNavKey>(key)
            val decoded = json.decodeFromString<FdbNavKey>(encoded)
            assertEquals(key, decoded)
        }
    }
}
