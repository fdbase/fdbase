package com.fdbase.mobile.core.security

import kotlinx.coroutines.flow.Flow

/**
 * Callback bridge allowing onboarding certificate TOFU approval to register pins in the active
 * per-origin HTTP registry without coupling `:feature:onboarding` to `:app`.
 */
fun interface SpkiPinApprovalHandler {
    fun onSpkiPinApproved(originOrHost: String, spkiSha256: String, replace: Boolean)
}

/**
 * Persists user preference for requiring device biometric / screen-lock confirmation on approvals.
 * Lives in `:core:security` so `:feature:settings` and `:feature:approvals` share it with zero
 * cross-feature coupling.
 */
interface BiometricPreferenceStore {
    val requireBiometricConfirmation: Flow<Boolean>
    suspend fun setRequireBiometricConfirmation(enabled: Boolean)
}
