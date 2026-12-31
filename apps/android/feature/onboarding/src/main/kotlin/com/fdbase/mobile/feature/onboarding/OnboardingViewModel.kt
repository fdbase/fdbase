package com.fdbase.mobile.feature.onboarding

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.diagnostics.DiagnosticsService
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.VersionSkewEvaluator
import com.fdbase.mobile.core.model.VersionSkewState
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.OidcCallbackVerification
import com.fdbase.mobile.core.security.OidcPkceCoordinator
import com.fdbase.mobile.core.security.OidcPkceSession
import com.fdbase.mobile.core.security.OriginValidationResult
import com.fdbase.mobile.core.security.PairCodeUriValidator
import com.fdbase.mobile.core.security.PairUriRejectionReason
import com.fdbase.mobile.core.security.ServerCredentials
import com.fdbase.mobile.core.security.SpkiPinApprovalHandler
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toImmutableList
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.net.URI
import java.security.MessageDigest
import java.util.UUID
import javax.inject.Inject

@HiltViewModel
class OnboardingViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val apiClient: FdbaseApiClient,
    private val credentialVault: CredentialVault,
    private val offlineCacheStore: OfflineCacheStore,
    private val oidcCoordinator: OidcPkceCoordinator,
    private val clientVersion: String,
    private val allowDebugLoopbackHttp: Boolean,
    private val deviceName: String,
    private val deviceIdProvider: () -> String,
    private val onSpkiPinApproved: (originOrHost: String, spkiSha256: String, replace: Boolean) -> Unit,
    private val diagnosticsService: DiagnosticsService?,
    private val clockEpochMs: () -> Long,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        apiClient: FdbaseApiClient,
        credentialVault: CredentialVault,
        offlineCacheStore: OfflineCacheStore,
        oidcCoordinator: OidcPkceCoordinator,
        diagnosticsService: DiagnosticsService,
        runtimeConfig: AppRuntimeConfig,
        spkiPinApprovalHandler: SpkiPinApprovalHandler,
    ) : this(
        savedStateHandle,
        apiClient,
        credentialVault,
        offlineCacheStore,
        oidcCoordinator,
        runtimeConfig.clientVersion,
        runtimeConfig.allowDebugLoopbackHttp,
        runtimeConfig.deviceName,
        runtimeConfig::deviceId,
        { originOrHost: String, pin: String, replace: Boolean ->
            spkiPinApprovalHandler.onSpkiPinApproved(originOrHost, pin, replace)
        },
        diagnosticsService,
        { System.currentTimeMillis() },
    )

    constructor(
        apiClient: FdbaseApiClient,
        credentialVault: CredentialVault,
        offlineCacheStore: OfflineCacheStore,
        oidcCoordinator: OidcPkceCoordinator = OidcPkceCoordinator(),
        clientVersion: String = DEFAULT_CLIENT_VERSION,
        allowDebugLoopbackHttp: Boolean = true,
        deviceName: String = DEFAULT_DEVICE_NAME,
        deviceIdProvider: () -> String = { UUID.randomUUID().toString() },
        onSpkiPinApproved: (host: String, spkiSha256: String, replace: Boolean) -> Unit = { _, _, _ -> },
        diagnosticsService: DiagnosticsService? = null,
        clockEpochMs: () -> Long = { System.currentTimeMillis() },
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        apiClient,
        credentialVault,
        offlineCacheStore,
        oidcCoordinator,
        clientVersion,
        allowDebugLoopbackHttp,
        deviceName,
        deviceIdProvider,
        onSpkiPinApproved,
        diagnosticsService,
        clockEpochMs,
    )

    private val _uiState = MutableStateFlow(
        OnboardingUiState(
            serverUrlInput = savedStateHandle[KEY_SERVER_URL] ?: "",
            usernameInput = savedStateHandle[KEY_USERNAME] ?: "",
            pairCodeInput = savedStateHandle[KEY_PAIR_CODE] ?: "",
            diagnosticsConsentEnabled = savedStateHandle[KEY_DIAG_CONSENT] ?: false,
        ),
    )
    val uiState: StateFlow<OnboardingUiState> = _uiState.asStateFlow()

    private val _effects = Channel<OnboardingEffect>(Channel.BUFFERED)
    val effects: Flow<OnboardingEffect> = _effects.receiveAsFlow()

    private var pendingOidcSession: OidcPkceSession? = null
    private var pendingOidcOrigin: String? = savedStateHandle[KEY_OIDC_ORIGIN]
    private var pendingOidcServerId: String? = savedStateHandle[KEY_OIDC_SERVER_ID]
    private var existingConsentConfirmed: Boolean = false
    private var userModifiedDiagnosticsConsent: Boolean = savedStateHandle[KEY_DIAG_CONSENT_MODIFIED] ?: false

    val hasPendingOidcSession: Boolean
        get() = pendingOidcSession != null || pendingOidcOrigin != null

    internal val allowDebugLoopbackHttpEnabled: Boolean
        get() = allowDebugLoopbackHttp

    init {
        viewModelScope.launch {
            val restoredSession = runCatching { credentialVault.readPendingOidcSession() }.getOrNull()
            if (restoredSession != null && pendingOidcSession == null) {
                pendingOidcSession = restoredSession
                if (pendingOidcOrigin.isNullOrBlank()) {
                    pendingOidcOrigin = restoredSession.serverOrigin
                    savedStateHandle[KEY_OIDC_ORIGIN] = pendingOidcOrigin
                }
                if (pendingOidcServerId.isNullOrBlank() && !pendingOidcOrigin.isNullOrBlank()) {
                    pendingOidcServerId = deriveServerId(pendingOidcOrigin.orEmpty())
                    savedStateHandle[KEY_OIDC_SERVER_ID] = pendingOidcServerId
                }
            }
            syncDiagnosticsPreferences()
        }
    }

    private suspend fun syncDiagnosticsPreferences() {
        val prefs = runCatching { diagnosticsService?.loadPreferences() }.getOrNull() ?: return
        existingConsentConfirmed = prefs.consentConfirmed
        if (!userModifiedDiagnosticsConsent) {
            val syncedEnabled = prefs.consentConfirmed && (prefs.crashReportingEnabled || prefs.telemetryEnabled)
            savedStateHandle[KEY_DIAG_CONSENT] = syncedEnabled
            _uiState.update { it.copy(diagnosticsConsentEnabled = syncedEnabled) }
        }
    }

    fun refreshDiagnosticsPreferencesIfUnmodified() {
        if (userModifiedDiagnosticsConsent) return
        viewModelScope.launch {
            syncDiagnosticsPreferences()
        }
    }

    suspend fun hasRestorableOidcSession(): Boolean {
        if (pendingOidcSession != null) return true
        val persisted = runCatching { credentialVault.readPendingOidcSession() }.getOrNull()
        if (persisted != null) {
            pendingOidcSession = persisted
            if (pendingOidcOrigin.isNullOrBlank()) {
                pendingOidcOrigin = persisted.serverOrigin
                savedStateHandle[KEY_OIDC_ORIGIN] = pendingOidcOrigin
            }
            if (pendingOidcServerId.isNullOrBlank() && !pendingOidcOrigin.isNullOrBlank()) {
                pendingOidcServerId = deriveServerId(pendingOidcOrigin.orEmpty())
                savedStateHandle[KEY_OIDC_SERVER_ID] = pendingOidcServerId
            }
            return true
        }
        return false
    }

    fun resetForm() {
        pendingOidcSession = null
        pendingOidcOrigin = null
        pendingOidcServerId = null
        userModifiedDiagnosticsConsent = false
        savedStateHandle.remove<String>(KEY_SERVER_URL)
        savedStateHandle.remove<String>(KEY_USERNAME)
        savedStateHandle.remove<String>(KEY_PAIR_CODE)
        savedStateHandle.remove<String>(KEY_OIDC_ORIGIN)
        savedStateHandle.remove<String>(KEY_OIDC_SERVER_ID)
        savedStateHandle.remove<Boolean>(KEY_DIAG_CONSENT_MODIFIED)
        _uiState.update { current ->
            OnboardingUiState(diagnosticsConsentEnabled = current.diagnosticsConsentEnabled)
        }
        viewModelScope.launch {
            runCatching { credentialVault.clearPendingOidcSession() }
            syncDiagnosticsPreferences()
        }
    }

    fun onServerUrlChanged(value: String) {
        savedStateHandle[KEY_SERVER_URL] = value
        _uiState.update { current ->
            if (value == current.serverUrlInput) {
                current.copy(error = null)
            } else {
                current.copy(
                    serverUrlInput = value,
                    normalizedServerUrl = null,
                    serverId = null,
                    capabilities = null,
                    versionSkew = null,
                    skewWarningDismissed = false,
                    oidcProviders = persistentListOf(),
                    untrustedCertificate = null,
                    pairConfirmation = null,
                    error = null,
                )
            }
        }
    }

    fun onUsernameChanged(value: String) {
        savedStateHandle[KEY_USERNAME] = value
        _uiState.update { it.copy(usernameInput = value, error = null) }
    }

    fun onPasswordChanged(value: String) {
        _uiState.update { it.copy(passwordInput = value, error = null) }
    }

    fun onPairCodeChanged(value: String) {
        savedStateHandle[KEY_PAIR_CODE] = value
        _uiState.update { it.copy(pairCodeInput = value, error = null) }
    }

    fun dismissSkewWarning() {
        _uiState.update { it.copy(skewWarningDismissed = true) }
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }

    fun onDiagnosticsConsentChanged(enabled: Boolean) {
        userModifiedDiagnosticsConsent = true
        savedStateHandle[KEY_DIAG_CONSENT_MODIFIED] = true
        savedStateHandle[KEY_DIAG_CONSENT] = enabled
        _uiState.update { it.copy(diagnosticsConsentEnabled = enabled) }
        viewModelScope.launch {
            diagnosticsService?.setOnboardingConsent(enabled)
            existingConsentConfirmed = true
        }
    }

    fun probeServer() {
        val rawInput = _uiState.value.serverUrlInput.trim()
        val normalized = validateAndNormalizeOrigin(rawInput) ?: return
        val serverId = deriveServerId(normalized)

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isProbing = true,
                    normalizedServerUrl = normalized,
                    serverId = serverId,
                    capabilities = null,
                    versionSkew = null,
                    skewWarningDismissed = false,
                    oidcProviders = persistentListOf(),
                    untrustedCertificate = null,
                    error = null,
                )
            }

            when (val result = apiClient.fetchCapabilities(normalized)) {
                is AppResult.Success -> {
                    val capabilities = result.value
                    val skew = VersionSkewEvaluator.evaluate(
                        clientVersion = clientVersion,
                        capabilities = capabilities,
                    )
                    val providers = if (capabilities.oidcEnabled && skew !is VersionSkewState.HardBlock) {
                        apiClient.listOidcProviders(normalized).getOrNull().orEmpty()
                    } else {
                        emptyList()
                    }
                    _uiState.update {
                        it.copy(
                            isProbing = false,
                            capabilities = capabilities,
                            versionSkew = skew,
                            oidcProviders = providers.toImmutableList(),
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val certPrompt = extractUntrustedCertPrompt(result.error, normalized)
                    _uiState.update {
                        it.copy(
                            isProbing = false,
                            untrustedCertificate = certPrompt,
                            error = if (certPrompt == null) result.error else null,
                        )
                    }
                }
            }
        }
    }

    fun confirmTrustCertificate() {
        val prompt = _uiState.value.untrustedCertificate ?: return
        val serverId = _uiState.value.serverId ?: return
        val originKey = _uiState.value.normalizedServerUrl ?: prompt.host
        val pin = prompt.spkiSha256.trim()
        if (pin.isEmpty()) {
            _uiState.update { it.copy(untrustedCertificate = null) }
            return
        }

        viewModelScope.launch {
            val updatedPins = if (prompt.isPinMismatch) {
                setOf(pin)
            } else {
                credentialVault.readSpkiPins(serverId) + pin
            }
            credentialVault.saveSpkiPins(serverId, updatedPins)
            onSpkiPinApproved(originKey, pin, prompt.isPinMismatch)
            _uiState.update { it.copy(untrustedCertificate = null, error = null) }
            probeServer()
        }
    }

    fun dismissTrustCertificate() {
        _uiState.update { it.copy(untrustedCertificate = null) }
    }

    fun submitPasswordLogin() {
        val state = _uiState.value
        val origin = state.normalizedServerUrl
        val serverId = state.serverId
        if (origin == null || serverId == null || state.isHardBlocked) {
            return
        }
        val username = state.usernameInput.trim()
        val password = state.passwordInput
        if (username.isEmpty() || password.isEmpty()) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "请完善登录信息",
                        message = "请输入账号和密码后再试。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                    ),
                )
            }
            return
        }

        viewModelScope.launch {
            _uiState.update { it.copy(isAuthenticating = true, error = null) }
            val endpoint = ServerEndpoint(serverId = serverId, baseUrl = origin)
            val request = LoginRequest(
                username = username,
                password = password,
                deviceName = deviceName,
                issueDesktopToken = true,
            )
            when (val result = apiClient.login(endpoint, request)) {
                is AppResult.Success -> {
                    val response = result.value
                    val existingPins = credentialVault.readSpkiPins(serverId)
                    credentialVault.saveCredentials(
                        serverId = serverId,
                        credentials = ServerCredentials(
                            bearerToken = response.desktopToken,
                            sessionCookie = response.sessionCookie,
                            sessionId = response.sessionId,
                            tokenExpiresAt = response.desktopTokenExpiresAt ?: response.expiresAt,
                            spkiPins = existingPins,
                        ),
                    )
                    val profile = persistAuthenticatedServer(
                        serverId = serverId,
                        origin = origin,
                        displayName = response.org?.name ?: hostLabel(origin),
                        serverVersion = state.capabilities?.serverVersion,
                        spkiPin = existingPins.firstOrNull(),
                    )
                    _uiState.update {
                        it.copy(
                            isAuthenticating = false,
                            passwordInput = "",
                            error = null,
                        )
                    }
                    _effects.send(OnboardingEffect.Authenticated(profile))
                }

                is AppResult.Failure -> {
                    _uiState.update {
                        it.copy(
                            isAuthenticating = false,
                            error = result.error,
                        )
                    }
                }
            }
        }
    }

    fun startOidcLogin(
        provider: OidcProvider,
        redirectUri: String = DEFAULT_OIDC_REDIRECT_URI,
    ) {
        val state = _uiState.value
        val origin = state.normalizedServerUrl ?: return
        val serverId = state.serverId ?: return
        if (state.isHardBlocked) return

        viewModelScope.launch {
            val session = runCatching {
                oidcCoordinator.createSession(
                    providerSlug = provider.slug,
                    serverOrigin = origin,
                    allowDebugLoopbackHttp = allowDebugLoopbackHttp,
                )
            }.getOrNull()
            if (session == null) {
                _uiState.update {
                    it.copy(
                        error = HumanError(
                            title = "无法发起企业单点登录",
                            message = "该登录方式暂不可用，请选择其他登录方式或联系管理员。",
                            recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
                        ),
                    )
                }
                return@launch
            }
            val authUrl = runCatching {
                oidcCoordinator.buildAuthorizationUrl(
                    serverOrigin = origin,
                    redirectUri = redirectUri,
                    session = session,
                    allowDebugLoopbackHttp = allowDebugLoopbackHttp,
                )
            }.getOrNull()
            if (authUrl == null) {
                _uiState.update {
                    it.copy(
                        error = HumanError(
                            title = "无法打开安全登录页",
                            message = "请核对工作区地址后重试。",
                            recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                        ),
                    )
                }
                return@launch
            }
            pendingOidcSession = session
            pendingOidcOrigin = origin
            pendingOidcServerId = serverId
            savedStateHandle[KEY_OIDC_ORIGIN] = origin
            savedStateHandle[KEY_OIDC_SERVER_ID] = serverId
            runCatching { credentialVault.savePendingOidcSession(session) }
            _effects.send(OnboardingEffect.LaunchCustomTab(authUrl))
        }
    }

    fun handleOidcCallback(callbackUri: String) {
        viewModelScope.launch {
            val session = pendingOidcSession
                ?: runCatching { credentialVault.readPendingOidcSession() }.getOrNull()
            val origin = pendingOidcOrigin ?: session?.serverOrigin
            val serverId = pendingOidcServerId ?: origin?.let(::deriveServerId)
            if (session == null || origin == null || serverId == null) {
                _uiState.update {
                    it.copy(
                        error = HumanError(
                            title = "登录回跳已失效",
                            message = "请重新点击企业单点登录发起认证。",
                            recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                        ),
                    )
                }
                return@launch
            }

            val verification = oidcCoordinator.verifyCallback(
                expectedSession = session,
                callbackUri = callbackUri,
                allowDebugLoopbackHttp = allowDebugLoopbackHttp,
            )
            pendingOidcSession = null
            pendingOidcOrigin = null
            pendingOidcServerId = null
            savedStateHandle.remove<String>(KEY_OIDC_ORIGIN)
            savedStateHandle.remove<String>(KEY_OIDC_SERVER_ID)
            runCatching { credentialVault.clearPendingOidcSession() }

            when (verification) {
                is OidcCallbackVerification.Verified -> {
                    _uiState.update { it.copy(isAuthenticating = true, error = null) }
                    // Hydrate saved SPKI pins before code exchange in case process died during Custom Tab flow
                    val savedPins = runCatching { credentialVault.readSpkiPins(serverId) }.getOrDefault(emptySet())
                    savedPins.forEach { pin ->
                        onSpkiPinApproved(origin, pin, false)
                    }
                    val request = DesktopExchangeRequest(
                        code = verification.code,
                        codeVerifier = verification.codeVerifier,
                        deviceName = deviceName,
                    )
                    when (val result = apiClient.exchangeDesktopOidcCode(origin, request)) {
                        is AppResult.Success -> {
                            val response = result.value
                            val existingPins = credentialVault.readSpkiPins(serverId)
                            credentialVault.saveCredentials(
                                serverId = serverId,
                                credentials = ServerCredentials(
                                    bearerToken = response.desktopToken,
                                    sessionCookie = response.sessionCookie,
                                    sessionId = response.sessionId,
                                    tokenExpiresAt = response.desktopTokenExpiresAt ?: response.expiresAt,
                                    spkiPins = existingPins,
                                ),
                            )
                            val profile = persistAuthenticatedServer(
                                serverId = serverId,
                                origin = origin,
                                displayName = response.org?.name ?: hostLabel(origin),
                                serverVersion = _uiState.value.capabilities?.serverVersion,
                                spkiPin = existingPins.firstOrNull(),
                            )
                            _uiState.update { it.copy(isAuthenticating = false, error = null) }
                            _effects.send(OnboardingEffect.Authenticated(profile))
                        }

                        is AppResult.Failure -> {
                            _uiState.update { it.copy(isAuthenticating = false, error = result.error) }
                        }
                    }
                }

                is OidcCallbackVerification.SessionExpired -> {
                    _uiState.update {
                        it.copy(
                            error = HumanError(
                                title = "登录会话已超时",
                                message = "为保障安全，请重新发起单点登录。",
                                recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                            ),
                        )
                    }
                }

                is OidcCallbackVerification.StateMismatch,
                is OidcCallbackVerification.MissingAuthorizationCode,
                is OidcCallbackVerification.ProviderError -> {
                    FdbLogger.w(TAG, "OIDC callback verification failed")
                    _uiState.update {
                        it.copy(
                            error = HumanError(
                                title = "安全校验未通过",
                                message = "登录回调校验失败，已自动取消本次登录，请重试。",
                                recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                            ),
                        )
                    }
                }
            }
        }
    }

    /**
     * Handles an incoming `fdb://pair` deep link strictly via two-step anti-CSRF flow:
     * validates origin & code, calls non-consuming preview ONLY, and waits for explicit
     * user tap on「确认连接」before calling redeem.
     */
    fun handlePairDeepLink(origin: String, code: String) {
        val normalized = validateAndNormalizeOrigin(origin) ?: return
        val cleanCode = code.trim()
        if (cleanCode.isEmpty()) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "配对链接不完整",
                        message = "缺少有效的配对码，请在电脑端重新生成二维码。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                    ),
                )
            }
            return
        }
        val serverId = deriveServerId(normalized)
        savedStateHandle[KEY_SERVER_URL] = normalized
        savedStateHandle[KEY_PAIR_CODE] = cleanCode
        _uiState.update {
            it.copy(
                serverUrlInput = normalized,
                normalizedServerUrl = normalized,
                serverId = serverId,
                pairCodeInput = cleanCode,
                error = null,
            )
        }
        previewPairCode(overrideOrigin = normalized, overrideCode = cleanCode)
    }

    /**
     * Step 1 of two-step anti-CSRF pairing: calls non-consuming `POST /api/v1/auth/pair-codes/preview`.
     * NEVER redeems the code automatically.
     */
    fun previewPairCode(
        overrideOrigin: String? = null,
        overrideCode: String? = null,
    ) {
        val state = _uiState.value
        val rawOrigin = overrideOrigin ?: state.normalizedServerUrl ?: state.serverUrlInput.trim()
        val origin = validateAndNormalizeOrigin(rawOrigin) ?: return
        val code = (overrideCode ?: state.pairCodeInput).trim()
        if (code.isEmpty()) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "请输入配对码",
                        message = "请先在电脑端生成配对码后再输入。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                    ),
                )
            }
            return
        }
        if (state.isHardBlocked) return

        val serverId = deriveServerId(origin)
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    normalizedServerUrl = origin,
                    serverId = serverId,
                    isPreviewingPair = true,
                    error = null,
                )
            }
            when (val result = apiClient.previewPairCode(origin, code)) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            isPreviewingPair = false,
                            pairConfirmation = PairConfirmationState(
                                origin = origin,
                                code = code,
                                preview = result.value,
                                isRedeeming = false,
                            ),
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val certPrompt = extractUntrustedCertPrompt(result.error, origin)
                    _uiState.update {
                        it.copy(
                            isPreviewingPair = false,
                            untrustedCertificate = certPrompt,
                            error = if (certPrompt == null) result.error else null,
                        )
                    }
                }
            }
        }
    }

    /**
     * Step 2 of two-step anti-CSRF pairing: invoked ONLY after explicit tap on primary CTA「确认连接」.
     * Enforces `enrollNode = false` for mobile clients.
     */
    fun confirmPairRedeem() {
        val confirmation = _uiState.value.pairConfirmation ?: return
        if (confirmation.isRedeeming) return
        val serverId = deriveServerId(confirmation.origin)

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    pairConfirmation = confirmation.copy(isRedeeming = true),
                    error = null,
                )
            }
            val request = PairCodeRedeemRequest(
                code = confirmation.code,
                deviceId = deviceIdProvider(),
                deviceName = deviceName,
                enrollNode = false,
            )
            when (val result = apiClient.redeemPairCode(confirmation.origin, request)) {
                is AppResult.Success -> {
                    val redeemed = result.value
                    val existingPins = credentialVault.readSpkiPins(serverId)
                    credentialVault.saveCredentials(
                        serverId = serverId,
                        credentials = ServerCredentials(
                            bearerToken = redeemed.result.desktopToken,
                            sessionCookie = redeemed.sessionCookie,
                            sessionId = redeemed.result.sessionId,
                            tokenExpiresAt = redeemed.result.desktopTokenExpiresAt,
                            spkiPins = existingPins,
                        ),
                    )
                    val profile = persistAuthenticatedServer(
                        serverId = serverId,
                        origin = confirmation.origin,
                        displayName = redeemed.result.org?.name
                            ?: confirmation.preview.orgName.ifBlank { hostLabel(confirmation.origin) },
                        serverVersion = _uiState.value.capabilities?.serverVersion,
                        spkiPin = existingPins.firstOrNull(),
                    )
                    savedStateHandle.remove<String>(KEY_PAIR_CODE)
                    _uiState.update {
                        it.copy(
                            pairConfirmation = null,
                            pairCodeInput = "",
                            error = null,
                        )
                    }
                    _effects.send(OnboardingEffect.Authenticated(profile))
                }

                is AppResult.Failure -> {
                    _uiState.update {
                        it.copy(
                            pairConfirmation = null,
                            error = result.error,
                        )
                    }
                }
            }
        }
    }

    fun cancelPairConfirmation() {
        _uiState.update { it.copy(pairConfirmation = null) }
    }

    private suspend fun persistAuthenticatedServer(
        serverId: String,
        origin: String,
        displayName: String,
        serverVersion: String?,
        spkiPin: String?,
    ): ServerProfile {
        val now = clockEpochMs()
        val profile = ServerProfile(
            id = serverId,
            name = displayName.ifBlank { hostLabel(origin) },
            baseUrl = origin,
            spkiPinSha256 = spkiPin,
            addedAtEpochMs = now,
            lastConnectedAtEpochMs = now,
            serverVersion = serverVersion,
            isActive = true,
        )
        offlineCacheStore.upsertServerProfile(profile)
        offlineCacheStore.setActiveServer(serverId)
        val service = diagnosticsService
        if (service != null) {
            if (!userModifiedDiagnosticsConsent) {
                val persisted = runCatching { service.loadPreferences() }.getOrNull()
                if (persisted != null) {
                    existingConsentConfirmed = persisted.consentConfirmed
                }
            }
            if (!existingConsentConfirmed || userModifiedDiagnosticsConsent) {
                service.setOnboardingConsent(_uiState.value.diagnosticsConsentEnabled)
                existingConsentConfirmed = true
            }
        }
        userModifiedDiagnosticsConsent = false
        savedStateHandle[KEY_DIAG_CONSENT_MODIFIED] = false
        existingConsentConfirmed = true
        return profile
    }

    private fun validateAndNormalizeOrigin(rawInput: String): String? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "请输入工作区地址",
                        message = "填写团队提供的工作区网址后再试。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                    ),
                )
            }
            return null
        }
        val candidate = if (!trimmed.contains("://")) "https://$trimmed" else trimmed
        return when (val check = PairCodeUriValidator.validateOrigin(candidate, allowDebugLoopbackHttp)) {
            is OriginValidationResult.Valid -> check.normalizedOrigin
            is OriginValidationResult.Invalid -> {
                val msg = when (check.reason) {
                    PairUriRejectionReason.INSECURE_ORIGIN_SCHEME ->
                        "请使用加密连接地址，确保账号与资料传输安全。"
                    PairUriRejectionReason.USERINFO_NOT_ALLOWED ->
                        "地址格式包含不支持的身份前缀，请核对后重新输入。"
                    PairUriRejectionReason.ORIGIN_HAS_PATH_OR_QUERY ->
                        "只需输入工作区根地址，无需附加多余路径或参数。"
                    else ->
                        "无法识别该工作区地址，请核对拼写后重试。"
                }
                _uiState.update {
                    it.copy(
                        error = HumanError(
                            title = "工作区地址格式不正确",
                            message = msg,
                            recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                        ),
                    )
                }
                null
            }
        }
    }

    private fun extractUntrustedCertPrompt(
        error: HumanError,
        origin: String,
    ): UntrustedCertificatePrompt? {
        if (error.recoveryAction != ErrorRecoveryAction.TRUST_CERTIFICATE) return null
        val diag = error.diagnostic.orEmpty()
        val isMismatch = diag.startsWith("pin_mismatch")
        val resolvedPin = if (isMismatch) {
            ACTUAL_SPKI_PATTERN.find(diag)?.groupValues?.getOrNull(1)
        } else {
            SPKI_PATTERN.find(diag)?.value
        } ?: return null
        val host = HOST_PATTERN.find(diag)?.groupValues?.getOrNull(1)
            ?: hostLabel(origin)
        val subject = SUBJECT_PATTERN.find(diag)?.groupValues?.getOrNull(1)?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: host
        return UntrustedCertificatePrompt(
            host = host,
            subjectDn = subject,
            spkiSha256 = resolvedPin,
            isPinMismatch = isMismatch,
        )
    }

    private fun hostLabel(origin: String): String =
        runCatching { URI(origin).host }.getOrNull()?.takeIf { it.isNotBlank() } ?: origin

    companion object {
        private const val TAG = "OnboardingViewModel"
        const val DEFAULT_CLIENT_VERSION = "0.1.0"
        const val DEFAULT_DEVICE_NAME = "Android"
        const val DEFAULT_OIDC_REDIRECT_URI = OidcPkceCoordinator.DEFAULT_REDIRECT_URI

        private const val KEY_SERVER_URL = "onboarding_server_url"
        private const val KEY_USERNAME = "onboarding_username"
        private const val KEY_PAIR_CODE = "onboarding_pair_code"
        private const val KEY_DIAG_CONSENT = "onboarding_diag_consent"
        private const val KEY_DIAG_CONSENT_MODIFIED = "onboarding_diag_consent_modified"
        private const val KEY_OIDC_ORIGIN = "onboarding_oidc_origin"
        private const val KEY_OIDC_SERVER_ID = "onboarding_oidc_server_id"

        private val SPKI_PATTERN = Regex("""sha256/[A-Za-z0-9+/=]{20,64}""")
        private val ACTUAL_SPKI_PATTERN = Regex("""actual=(sha256/[A-Za-z0-9+/=]{20,64})""")
        private val HOST_PATTERN = Regex("""host=([^\s]+)""")
        private val SUBJECT_PATTERN = Regex("""subject=(.+?)\s+spki=""")

        fun deriveServerId(normalizedOrigin: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(normalizedOrigin.lowercase().encodeToByteArray())
                .joinToString("") { b -> "%02x".format(b) }
            return "srv_${digest.take(16)}"
        }
    }
}
