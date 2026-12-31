package com.fdbase.mobile.feature.onboarding

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.VersionSkewState
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

@Immutable
data class UntrustedCertificatePrompt(
    val host: String,
    val subjectDn: String,
    val spkiSha256: String,
    val isPinMismatch: Boolean = false,
)

@Immutable
data class PairConfirmationState(
    val origin: String,
    val code: String,
    val preview: PairCodePreview,
    val isRedeeming: Boolean = false,
)

@Immutable
data class OnboardingUiState(
    val serverUrlInput: String = "",
    val normalizedServerUrl: String? = null,
    val serverId: String? = null,
    val isProbing: Boolean = false,
    val capabilities: ServerCapabilities? = null,
    val versionSkew: VersionSkewState? = null,
    val skewWarningDismissed: Boolean = false,
    val oidcProviders: ImmutableList<OidcProvider> = persistentListOf(),
    val usernameInput: String = "",
    val passwordInput: String = "",
    val pairCodeInput: String = "",
    val isAuthenticating: Boolean = false,
    val isPreviewingPair: Boolean = false,
    val pairConfirmation: PairConfirmationState? = null,
    val untrustedCertificate: UntrustedCertificatePrompt? = null,
    val diagnosticsConsentEnabled: Boolean = false,
    val error: HumanError? = null,
) {
    val isHardBlocked: Boolean
        get() = versionSkew is VersionSkewState.HardBlock

    val isServerReady: Boolean
        get() = capabilities != null && normalizedServerUrl != null && !isHardBlocked

    val canSubmitPasswordLogin: Boolean
        get() = isServerReady &&
            capabilities?.passwordLoginEnabled == true &&
            usernameInput.isNotBlank() &&
            passwordInput.isNotEmpty() &&
            !isAuthenticating

    val canPreviewPairCode: Boolean
        get() = (normalizedServerUrl != null || serverUrlInput.isNotBlank()) &&
            !isHardBlocked &&
            pairCodeInput.isNotBlank() &&
            !isPreviewingPair &&
            !isAuthenticating
}

sealed interface OnboardingEffect {
    data class Authenticated(val serverProfile: ServerProfile) : OnboardingEffect
    data class LaunchCustomTab(val authorizationUrl: String) : OnboardingEffect
}
