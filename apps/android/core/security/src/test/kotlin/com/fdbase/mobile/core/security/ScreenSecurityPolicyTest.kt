package com.fdbase.mobile.core.security

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ScreenSecurityPolicyTest {

    @Test
    fun `defaults to false during normal browsing so debug and E2E workflows remain unaffected`() {
        val policy = ScreenSecurityPolicy()
        assertFalse(policy.shouldSecureWindow.value)
        assertEquals(ScreenSensitivity.STANDARD, policy.sensitivity.value)

        // Even navigating to a sensitive screen stays false unless tenant or user enables policy
        policy.onScreenSensitivityChanged(ScreenSensitivity.SENSITIVE_APPROVAL)
        assertFalse(policy.shouldSecureWindow.value)
    }

    @Test
    fun `toggles FLAG_SECURE only on sensitive screens when tenant enables sensitive-screen policy`() {
        val policy = ScreenSecurityPolicy()
        policy.updateTenantPolicy(
            enforceFlagSecureAlways = false,
            enforceFlagSecureOnSensitiveScreens = true,
        )
        assertFalse(policy.shouldSecureWindow.value)

        policy.onScreenSensitivityChanged(ScreenSensitivity.SENSITIVE_APPROVAL)
        assertTrue(policy.shouldSecureWindow.value)

        policy.onScreenSensitivityChanged(ScreenSensitivity.SENSITIVE_CREDENTIALS)
        assertTrue(policy.shouldSecureWindow.value)

        policy.onScreenSensitivityChanged(ScreenSensitivity.SENSITIVE_DIAGNOSTICS)
        assertTrue(policy.shouldSecureWindow.value)

        policy.onScreenSensitivityChanged(ScreenSensitivity.STANDARD)
        assertFalse(policy.shouldSecureWindow.value)
    }

    @Test
    fun `tenant enforceFlagSecureAlways overrides user override and standard screen sensitivity`() {
        val policy = ScreenSecurityPolicy()
        policy.setUserOverride(false)
        policy.updateTenantPolicy(
            enforceFlagSecureAlways = true,
            enforceFlagSecureOnSensitiveScreens = false,
        )
        assertTrue(policy.shouldSecureWindow.value)

        policy.onScreenSensitivityChanged(ScreenSensitivity.STANDARD)
        assertTrue(policy.shouldSecureWindow.value)
    }

    @Test
    fun `user override applies when tenant always-secure is disabled and reset clears policy`() {
        val policy = ScreenSecurityPolicy()
        policy.setUserOverride(true)
        assertTrue(policy.shouldSecureWindow.value)

        policy.setUserOverride(false)
        policy.updateTenantPolicy(enforceFlagSecureOnSensitiveScreens = true)
        policy.onScreenSensitivityChanged(ScreenSensitivity.SENSITIVE_APPROVAL)
        assertFalse(policy.shouldSecureWindow.value)

        policy.setUserOverride(null)
        assertTrue(policy.shouldSecureWindow.value)

        policy.reset()
        assertFalse(policy.shouldSecureWindow.value)
        assertEquals(ScreenSensitivity.STANDARD, policy.sensitivity.value)
        assertEquals(TenantScreenSecurityConfig(), policy.config.value)
    }
}
