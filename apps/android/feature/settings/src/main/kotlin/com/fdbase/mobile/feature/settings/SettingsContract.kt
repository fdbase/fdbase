package com.fdbase.mobile.feature.settings

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.diagnostics.FeedbackCategory
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.network.ActiveAuthSession
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

@Immutable
data class SettingsUiState(
    val activeServer: ServerProfile? = null,
    val servers: ImmutableList<ServerProfile> = persistentListOf(),
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val requireBiometricConfirmation: Boolean = false,
    val sessions: ImmutableList<ActiveAuthSession> = persistentListOf(),
    val isLoadingSessions: Boolean = false,
    val isLoggingOut: Boolean = false,
    val appVersion: String = "0.1.0",
    val serverVersion: String = "",
    val apiVersion: String = "v1",
    val diagnosticSummary: String = "",
    val crashReportingEnabled: Boolean = false,
    val telemetryEnabled: Boolean = false,
    val diagnosticsRoute: DiagnosticsRoute = DiagnosticsRoute.WORKSPACE_SERVER,
    val installIdPreview: String = "",
    val feedbackCategory: FeedbackCategory = FeedbackCategory.BUG,
    val feedbackDescription: String = "",
    val feedbackContact: String = "",
    val feedbackIncludeDiagnostics: Boolean = true,
    val isSubmittingFeedback: Boolean = false,
    val lastFeedbackTicketCode: String? = null,
    val feedbackMessage: String? = null,
    val error: HumanError? = null,
)

sealed interface SettingsEffect {
    data object LoggedOut : SettingsEffect
    data object SessionExpired : SettingsEffect
    data class ServerSwitched(val server: ServerProfile) : SettingsEffect
    data object AddServerRequested : SettingsEffect
    data class CopyDiagnostic(val summary: String) : SettingsEffect
}
