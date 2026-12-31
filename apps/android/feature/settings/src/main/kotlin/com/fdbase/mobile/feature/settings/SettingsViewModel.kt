package com.fdbase.mobile.feature.settings

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.diagnostics.DiagnosticsService
import com.fdbase.mobile.core.diagnostics.FeedbackCategory
import com.fdbase.mobile.core.diagnostics.FeedbackSubmission
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.security.BiometricPreferenceStore
import com.fdbase.mobile.core.security.CredentialVault
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.toImmutableList
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class SettingsViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: FdbaseApiClient,
    private val credentialVault: CredentialVault,
    private val offlineCacheStore: OfflineCacheStore,
    private val themePreferenceStore: ThemePreferenceStore,
    private val biometricPreferenceStore: BiometricPreferenceStore?,
    private val diagnosticsService: DiagnosticsService?,
    private val appVersion: String,
    private val apiVersion: String,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        apiClient: FdbaseApiClient,
        credentialVault: CredentialVault,
        offlineCacheStore: OfflineCacheStore,
        themePreferenceStore: ThemePreferenceStore,
        biometricPreferenceStore: BiometricPreferenceStore,
        diagnosticsService: DiagnosticsService,
        runtimeConfig: AppRuntimeConfig,
    ) : this(
        savedStateHandle,
        resolveEndpoint(savedStateHandle, activeServerProvider),
        apiClient,
        credentialVault,
        offlineCacheStore,
        themePreferenceStore,
        biometricPreferenceStore,
        diagnosticsService,
        runtimeConfig.clientVersion,
        runtimeConfig.apiVersion,
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: FdbaseApiClient,
        credentialVault: CredentialVault,
        offlineCacheStore: OfflineCacheStore,
        themePreferenceStore: ThemePreferenceStore,
        diagnosticsService: DiagnosticsService? = null,
        appVersion: String = "0.1.0",
        apiVersion: String = "v1",
        biometricPreferenceStore: BiometricPreferenceStore? = null,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        credentialVault,
        offlineCacheStore,
        themePreferenceStore,
        biometricPreferenceStore,
        diagnosticsService,
        appVersion,
        apiVersion,
    )

    private val _uiState = MutableStateFlow(
        SettingsUiState(
            appVersion = appVersion,
            apiVersion = apiVersion,
            feedbackDescription = savedStateHandle.get<String>(KEY_FEEDBACK_DESCRIPTION_DRAFT).orEmpty(),
        ),
    )
    val uiState: StateFlow<SettingsUiState> = _uiState.asStateFlow()

    private val _effects = Channel<SettingsEffect>(Channel.BUFFERED)
    val effects: Flow<SettingsEffect> = _effects.receiveAsFlow()

    init {
        viewModelScope.launch {
            themePreferenceStore.themeMode.collect { mode ->
                _uiState.update { it.copy(themeMode = mode) }
            }
        }
        if (biometricPreferenceStore != null) {
            viewModelScope.launch {
                biometricPreferenceStore.requireBiometricConfirmation.collect { enabled ->
                    _uiState.update { it.copy(requireBiometricConfirmation = enabled) }
                }
            }
        }
    }

    fun load() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingSessions = true, error = null) }
            val diagPrefs = diagnosticsService?.loadPreferences()
            val servers = offlineCacheStore.listServerProfiles()
            val active = servers.firstOrNull { it.id == endpoint.serverId }
                ?: offlineCacheStore.getActiveServerProfile()
                ?: ServerProfile(
                    id = endpoint.serverId,
                    name = endpoint.baseUrl,
                    baseUrl = endpoint.baseUrl,
                    addedAtEpochMs = 0L,
                    isActive = true,
                )

            val serverVersion = active.serverVersion.orEmpty().ifBlank {
                apiClient.fetchCapabilities(endpoint.baseUrl).getOrNull()?.serverVersion.orEmpty()
            }

            val summary = buildDiagnosticSummary(
                appVersion = appVersion,
                serverVersion = serverVersion,
                apiVersion = apiVersion,
                serverId = endpoint.serverId,
                baseUrl = endpoint.baseUrl,
            )

            _uiState.update {
                it.copy(
                    activeServer = active,
                    servers = servers.toImmutableList(),
                    serverVersion = serverVersion,
                    diagnosticSummary = summary,
                    crashReportingEnabled = diagPrefs?.crashReportingEnabled ?: it.crashReportingEnabled,
                    telemetryEnabled = diagPrefs?.telemetryEnabled ?: it.telemetryEnabled,
                    diagnosticsRoute = diagPrefs?.route ?: it.diagnosticsRoute,
                    installIdPreview = diagPrefs?.installId?.take(8) ?: it.installIdPreview,
                )
            }

            when (val sessionsResult = apiClient.listAuthSessions(endpoint)) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            sessions = sessionsResult.value.toImmutableList(),
                            isLoadingSessions = false,
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val err = sessionsResult.error
                    _uiState.update {
                        it.copy(
                            isLoadingSessions = false,
                            error = err,
                        )
                    }
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _effects.send(SettingsEffect.SessionExpired)
                    }
                }
            }
        }
    }

    fun selectThemeMode(mode: ThemeMode) {
        viewModelScope.launch {
            themePreferenceStore.setThemeMode(mode)
            _uiState.update { it.copy(themeMode = mode) }
        }
    }

    fun onBiometricConfirmationChanged(enabled: Boolean) {
        _uiState.update { it.copy(requireBiometricConfirmation = enabled) }
        viewModelScope.launch {
            biometricPreferenceStore?.setRequireBiometricConfirmation(enabled)
        }
    }

    fun switchServer(serverId: String) {
        if (serverId == endpoint.serverId) return
        viewModelScope.launch {
            offlineCacheStore.setActiveServer(serverId)
            val target = offlineCacheStore.listServerProfiles().firstOrNull { it.id == serverId }
            if (target != null) {
                _uiState.update { it.copy(activeServer = target) }
                _effects.send(SettingsEffect.ServerSwitched(target))
            }
        }
    }

    fun requestAddServer() {
        viewModelScope.launch {
            _effects.send(SettingsEffect.AddServerRequested)
        }
    }

    fun revokeSession(sessionId: String) {
        viewModelScope.launch {
            when (val result = apiClient.revokeAuthSession(endpoint, sessionId)) {
                is AppResult.Success -> {
                    _uiState.update { state ->
                        state.copy(
                            sessions = state.sessions.filterNot { it.id == sessionId }.toImmutableList(),
                            feedbackMessage = "已下线该登录设备",
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    _uiState.update { it.copy(error = result.error) }
                }
            }
        }
    }

    fun logout() {
        if (_uiState.value.isLoggingOut) return
        viewModelScope.launch {
            _uiState.update { it.copy(isLoggingOut = true, error = null) }
            // Best-effort remote logout; always wipe local credentials & offline cache cleanly
            runCatching { apiClient.logout(endpoint) }
            credentialVault.clearServer(endpoint.serverId)
            offlineCacheStore.wipeServer(endpoint.serverId)
            offlineCacheStore.removeServerProfile(endpoint.serverId)
            _uiState.update { it.copy(isLoggingOut = false) }
            _effects.send(SettingsEffect.LoggedOut)
        }
    }

    fun copyDiagnosticSummary() {
        val summary = _uiState.value.diagnosticSummary
        if (summary.isBlank()) return
        viewModelScope.launch {
            _effects.send(SettingsEffect.CopyDiagnostic(summary))
            _uiState.update { it.copy(feedbackMessage = "已复制诊断摘要") }
        }
    }

    fun handleErrorAction() {
        val err = _uiState.value.error
        _uiState.update { it.copy(error = null) }
        if (err?.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
            viewModelScope.launch {
                _effects.send(SettingsEffect.SessionExpired)
            }
        } else if (err?.recoveryAction == ErrorRecoveryAction.RETRY) {
            load()
        }
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }

    fun dismissFeedbackMessage() {
        _uiState.update { it.copy(feedbackMessage = null) }
    }

    fun onCrashReportingChanged(enabled: Boolean) {
        _uiState.update { it.copy(crashReportingEnabled = enabled) }
        viewModelScope.launch {
            diagnosticsService?.setCrashReportingEnabled(enabled)?.let { prefs ->
                _uiState.update {
                    it.copy(
                        crashReportingEnabled = prefs.crashReportingEnabled,
                        installIdPreview = prefs.installId.take(8),
                    )
                }
            }
        }
    }

    fun onTelemetryChanged(enabled: Boolean) {
        _uiState.update { it.copy(telemetryEnabled = enabled) }
        viewModelScope.launch {
            diagnosticsService?.setTelemetryEnabled(enabled)?.let { prefs ->
                _uiState.update {
                    it.copy(
                        telemetryEnabled = prefs.telemetryEnabled,
                        installIdPreview = prefs.installId.take(8),
                    )
                }
            }
        }
    }

    fun onDiagnosticsRouteSelected(route: DiagnosticsRoute) {
        _uiState.update { it.copy(diagnosticsRoute = route) }
        viewModelScope.launch {
            diagnosticsService?.setRoute(route)?.let { prefs ->
                _uiState.update {
                    it.copy(
                        diagnosticsRoute = prefs.route,
                        installIdPreview = prefs.installId.take(8),
                    )
                }
            }
        }
    }

    fun resetAnonymousInstallId() {
        viewModelScope.launch {
            val prefs = diagnosticsService?.resetInstallId() ?: return@launch
            _uiState.update {
                it.copy(
                    installIdPreview = prefs.installId.take(8),
                    feedbackMessage = "已重置匿名标识",
                )
            }
        }
    }

    fun onFeedbackCategorySelected(category: FeedbackCategory) {
        _uiState.update { it.copy(feedbackCategory = category, error = null) }
    }

    fun onFeedbackDescriptionChanged(value: String) {
        persistFeedbackDraft(value)
        _uiState.update { it.copy(feedbackDescription = value, error = null) }
    }

    fun onFeedbackContactChanged(value: String) {
        _uiState.update { it.copy(feedbackContact = value, error = null) }
    }

    fun onFeedbackIncludeDiagnosticsChanged(include: Boolean) {
        _uiState.update { it.copy(feedbackIncludeDiagnostics = include) }
    }

    fun submitFeedback() {
        val current = _uiState.value
        if (current.isSubmittingFeedback) return
        val trimmed = current.feedbackDescription.trim()
        if (trimmed.isEmpty()) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "请填写问题描述",
                        message = "简要描述您遇到的问题或建议后再提交。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                    ),
                )
            }
            return
        }
        val service = diagnosticsService ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(isSubmittingFeedback = true, error = null) }
            val submission = FeedbackSubmission(
                category = current.feedbackCategory,
                description = trimmed,
                contact = current.feedbackContact.trim().takeIf { it.isNotEmpty() },
                includeDiagnostics = current.feedbackIncludeDiagnostics,
                diagnosticsSummary = if (current.feedbackIncludeDiagnostics) current.diagnosticSummary else null,
            )
            when (val res = service.submitFeedback(submission)) {
                is AppResult.Success -> {
                    persistFeedbackDraft("")
                    _uiState.update {
                        it.copy(
                            isSubmittingFeedback = false,
                            feedbackDescription = "",
                            lastFeedbackTicketCode = res.value.ticketCode,
                            feedbackMessage = "反馈已收到，工单编号：${res.value.ticketCode}",
                            error = null,
                        )
                    }
                }
                is AppResult.Failure -> {
                    _uiState.update {
                        it.copy(
                            isSubmittingFeedback = false,
                            error = res.error,
                        )
                    }
                }
            }
        }
    }

    private fun buildDiagnosticSummary(
        appVersion: String,
        serverVersion: String,
        apiVersion: String,
        serverId: String,
        baseUrl: String,
    ): String = buildString {
        appendLine("FDBase Android Diagnostic")
        appendLine("app_version=$appVersion")
        appendLine("server_version=${serverVersion.ifBlank { "unknown" }}")
        appendLine("api_version=$apiVersion")
        appendLine("server_id=$serverId")
        append("server_origin=$baseUrl")
    }

    private fun persistFeedbackDraft(value: String) {
        if (value.isEmpty()) {
            savedStateHandle.remove<String>(KEY_FEEDBACK_DESCRIPTION_DRAFT)
        } else {
            savedStateHandle[KEY_FEEDBACK_DESCRIPTION_DRAFT] = value
        }
    }

    companion object {
        private const val KEY_SERVER_ID = "settings_server_id"
        private const val KEY_BASE_URL = "settings_base_url"
        private const val KEY_FEEDBACK_DESCRIPTION_DRAFT = "settings_feedback_description_draft"

        private fun resolveEndpoint(
            savedStateHandle: SavedStateHandle,
            activeServerProvider: ActiveServerSessionProvider,
        ): ServerEndpoint {
            val active = activeServerProvider.activeEndpoint
            if (active != null) {
                savedStateHandle[KEY_SERVER_ID] = active.serverId
                savedStateHandle[KEY_BASE_URL] = active.baseUrl
                return active
            }
            val savedId = savedStateHandle.get<String>(KEY_SERVER_ID).orEmpty()
            val savedUrl = savedStateHandle.get<String>(KEY_BASE_URL).orEmpty()
            return ServerEndpoint(serverId = savedId, baseUrl = savedUrl)
        }
    }
}
