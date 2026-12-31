package com.fdbase.mobile

import androidx.navigation3.runtime.NavKey
import com.fdbase.mobile.core.model.DynamicPluginEntry
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.security.BiometricAuthResult
import com.fdbase.mobile.core.security.BiometricCapability
import com.fdbase.mobile.navigation.FdbNavKey
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FdbShellSecurityAndUxTest {

    @Test
    fun `biometric approval mapper fails closed whenever credentials are missing or unavailable`() {
        assertTrue(mapBiometricAuthResultToApproval(BiometricAuthResult.Succeeded))
        assertFalse(
            mapBiometricAuthResultToApproval(
                BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NOT_ENROLLED),
            ),
        )
        assertFalse(
            mapBiometricAuthResultToApproval(
                BiometricAuthResult.Unavailable(BiometricCapability.NOT_ENROLLED),
            ),
        )
        assertFalse(
            mapBiometricAuthResultToApproval(
                BiometricAuthResult.Unavailable(BiometricCapability.NO_HARDWARE),
            ),
        )
        assertFalse(mapBiometricAuthResultToApproval(BiometricAuthResult.Cancelled))
        assertFalse(mapBiometricAuthResultToApproval(BiometricAuthResult.HardwareUnavailable(1)))
        assertFalse(mapBiometricAuthResultToApproval(BiometricAuthResult.Failed(7)))
    }

    @Test
    fun `resolveExternalUrl rejects path traversal, userinfo, and unlisted origins`() {
        val serverBase = "https://workspace.example.invalid"

        // Relative path traversal & protocol-relative rejections
        assertNull(resolveExternalUrl(serverBase, "/apps/../admin"))
        assertNull(resolveExternalUrl(serverBase, "/apps/./hidden"))
        assertNull(resolveExternalUrl(serverBase, "/apps/%2e%2e/secret"))
        assertNull(resolveExternalUrl(serverBase, "//evil.example.invalid/phish"))
        assertNull(resolveExternalUrl(serverBase, "/apps/foo\\bar"))

        // Valid relative path resolves against serverBaseUrl
        assertEquals(
            "https://workspace.example.invalid/apps/crm/home",
            resolveExternalUrl(serverBase, "/apps/crm/home"),
        )

        // Absolute URL traversal & userinfo rejections
        assertNull(resolveExternalUrl(serverBase, "https://workspace.example.invalid/apps/../secret"))
        assertNull(resolveExternalUrl(serverBase, "https://attacker@workspace.example.invalid/apps/crm"))
        assertNull(resolveExternalUrl(serverBase, "javascript:alert(1)"))

        // allowed_entry_origins enforcement
        val allowlist = listOf("https://trusted-ext.example.invalid:8443")
        assertEquals(
            "https://trusted-ext.example.invalid:8443/view",
            resolveExternalUrl(
                serverBaseUrl = serverBase,
                candidate = "https://trusted-ext.example.invalid:8443/view",
                allowedEntryOrigins = allowlist,
            ),
        )
        assertEquals(
            "https://workspace.example.invalid/docs",
            resolveExternalUrl(
                serverBaseUrl = serverBase,
                candidate = "https://workspace.example.invalid/docs",
                allowedEntryOrigins = allowlist,
            ),
        )
        assertNull(
            resolveExternalUrl(
                serverBaseUrl = serverBase,
                candidate = "https://unlisted.example.invalid/view",
                allowedEntryOrigins = allowlist,
            ),
        )

        // Non-loopback HTTP always rejected; loopback HTTP allowed only when allowDebugLoopbackHttp = true
        val loopback = listOf("127", "0", "0", "1").joinToString(".")
        assertNull(resolveExternalUrl(serverBase, "http://insecure.example.invalid/app", allowDebugLoopbackHttp = true))
        assertNull(resolveExternalUrl(serverBase, "http://$loopback:18080/app", allowDebugLoopbackHttp = false))
        assertEquals(
            "http://$loopback:18080/app",
            resolveExternalUrl(serverBase, "http://$loopback:18080/app", allowDebugLoopbackHttp = true),
        )
    }

    @Test
    fun `resetBackStackTo preserves existing single root tab without clearing`() {
        var clearCalls = 0
        val trackedStack = object : ArrayList<NavKey>(listOf(FdbNavKey.Hub)) {
            override fun clear() {
                clearCalls++
                super.clear()
            }
        }

        // Tapping the already-active root tab must be a no-op to preserve scroll position
        resetBackStackTo(trackedStack, FdbNavKey.Hub)
        assertEquals(0, clearCalls)
        assertEquals(listOf<NavKey>(FdbNavKey.Hub), trackedStack)

        // Switching to another tab resets the stack
        resetBackStackTo(trackedStack, FdbNavKey.Spaces)
        assertEquals(1, clearCalls)
        assertEquals(listOf<NavKey>(FdbNavKey.Spaces), trackedStack)

        // Tapping the same root tab when a detail screen is stacked on top pops back to root
        trackedStack.add(FdbNavKey.SpaceDetail("eng"))
        resetBackStackTo(trackedStack, FdbNavKey.Spaces)
        assertEquals(2, clearCalls)
        assertEquals(listOf<NavKey>(FdbNavKey.Spaces), trackedStack)
    }

    @Test
    fun `isMeetingsPluginInstalled detects workspace-meetings extension accurately`() {
        val crmSlot = UiManifestSlot(id = "crm-home", extension = "workspace-crm", slot = "nav.workspace", title = "CRM")
        val meetingsSlot = UiManifestSlot(id = "meetings-home", extension = "workspace-meetings", slot = "nav.workspace", title = "Meetings")

        assertFalse(isMeetingsPluginInstalled(emptyList()))
        assertFalse(
            isMeetingsPluginInstalled(
                listOf(
                    DynamicPluginEntry(
                        slug = "workspace-crm",
                        title = "CRM",
                        primarySlot = crmSlot,
                        slots = listOf(crmSlot),
                    ),
                ),
            ),
        )
        assertTrue(
            isMeetingsPluginInstalled(
                listOf(
                    DynamicPluginEntry(
                        slug = "workspace-meetings",
                        title = "Meetings",
                        primarySlot = meetingsSlot,
                        slots = listOf(meetingsSlot),
                    ),
                ),
            ),
        )
    }
}
