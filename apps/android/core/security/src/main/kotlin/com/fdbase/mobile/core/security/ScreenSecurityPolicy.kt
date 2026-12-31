package com.fdbase.mobile.core.security

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Classification of the currently displayed screen for policy-driven `FLAG_SECURE` enforcement.
 */
enum class ScreenSensitivity {
    /** Normal workspace browsing (default). */
    STANDARD,

    /** High-risk HITL approval confirmation screens. */
    SENSITIVE_APPROVAL,

    /** Credential, pairing code, or SPKI pin verification screens. */
    SENSITIVE_CREDENTIALS,

    /** Diagnostics / token disclosure views. */
    SENSITIVE_DIAGNOSTICS,
}

/**
 * Tenant- and user-level configuration governing window screenshot / screen-recording protection.
 *
 * Defaults to all `false` so standard browsing and existing E2E/debug workflows remain unaffected
 * unless explicitly enabled by tenant policy or user preference.
 */
data class TenantScreenSecurityConfig(
    val enforceFlagSecureAlways: Boolean = false,
    val enforceFlagSecureOnSensitiveScreens: Boolean = false,
    val userOverrideEnabled: Boolean? = null,
)

/**
 * Policy engine controlling whether `WindowManager.LayoutParams.FLAG_SECURE` should be active
 * on the host `Activity` window.
 *
 * Precedence:
 * 1. Tenant hard lock (`enforceFlagSecureAlways = true`) always enforces `FLAG_SECURE`.
 * 2. Otherwise, an explicit user override (`userOverrideEnabled`) takes effect.
 * 3. Otherwise, `enforceFlagSecureOnSensitiveScreens = true` enforces `FLAG_SECURE` whenever
 *    the current screen sensitivity is non-[ScreenSensitivity.STANDARD].
 * 4. Otherwise, defaults to `false`.
 */
class ScreenSecurityPolicy(
    initialConfig: TenantScreenSecurityConfig = TenantScreenSecurityConfig(),
    initialSensitivity: ScreenSensitivity = ScreenSensitivity.STANDARD,
) {
    private val _config = MutableStateFlow(initialConfig)
    val config: StateFlow<TenantScreenSecurityConfig> = _config.asStateFlow()

    private val _sensitivity = MutableStateFlow(initialSensitivity)
    val sensitivity: StateFlow<ScreenSensitivity> = _sensitivity.asStateFlow()

    private val _shouldSecureWindow = MutableStateFlow(evaluate(initialConfig, initialSensitivity))
    val shouldSecureWindow: StateFlow<Boolean> = _shouldSecureWindow.asStateFlow()

    fun updateTenantPolicy(
        enforceFlagSecureAlways: Boolean = false,
        enforceFlagSecureOnSensitiveScreens: Boolean = false,
    ) {
        val next = _config.value.copy(
            enforceFlagSecureAlways = enforceFlagSecureAlways,
            enforceFlagSecureOnSensitiveScreens = enforceFlagSecureOnSensitiveScreens,
        )
        _config.value = next
        _shouldSecureWindow.value = evaluate(next, _sensitivity.value)
    }

    fun setUserOverride(enabled: Boolean?) {
        val next = _config.value.copy(userOverrideEnabled = enabled)
        _config.value = next
        _shouldSecureWindow.value = evaluate(next, _sensitivity.value)
    }

    fun onScreenSensitivityChanged(sensitivity: ScreenSensitivity) {
        _sensitivity.value = sensitivity
        _shouldSecureWindow.value = evaluate(_config.value, sensitivity)
    }

    fun reset() {
        val defaultConfig = TenantScreenSecurityConfig()
        _config.value = defaultConfig
        _sensitivity.value = ScreenSensitivity.STANDARD
        _shouldSecureWindow.value = false
    }

    companion object {
        fun evaluate(
            config: TenantScreenSecurityConfig,
            sensitivity: ScreenSensitivity,
        ): Boolean = when {
            config.enforceFlagSecureAlways -> true
            config.userOverrideEnabled != null -> config.userOverrideEnabled
            config.enforceFlagSecureOnSensitiveScreens -> sensitivity != ScreenSensitivity.STANDARD
            else -> false
        }
    }
}
