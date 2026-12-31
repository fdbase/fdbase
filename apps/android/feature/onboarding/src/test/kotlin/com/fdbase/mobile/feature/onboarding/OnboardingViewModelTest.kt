package com.fdbase.mobile.feature.onboarding

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.diagnostics.DiagnosticsPreferencesSnapshot
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.diagnostics.DiagnosticsService
import com.fdbase.mobile.core.diagnostics.FeedbackSubmission
import com.fdbase.mobile.core.diagnostics.FeedbackTicketReceipt
import com.fdbase.mobile.core.diagnostics.PendingCrashReport
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.OrgSummary
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.PairCodeRedeemResult
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.UserProfile
import com.fdbase.mobile.core.model.VersionSkewState
import com.fdbase.mobile.core.network.ActiveAuthSession
import com.fdbase.mobile.core.network.ApprovalCountSummary
import com.fdbase.mobile.core.network.CachedResponse
import com.fdbase.mobile.core.network.CancelAgentRunResult
import com.fdbase.mobile.core.network.ConversationUnreadSummary
import com.fdbase.mobile.core.network.CreateAgentRunRequest
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.DecideApprovalResponse
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.PairCodeRedeemResponse
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.SendMessageResult
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ServerHealthResponse
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.OidcPkceSession
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class OnboardingViewModelTest {
    private val testDispatcher = StandardTestDispatcher()

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `capabilities version skew evaluates Compatible, Warn, and HardBlock`() = runTest {
        val api = FakeOnboardingApiClient()
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            clientVersion = "0.2.0",
        )

        // 1. Compatible
        api.capabilitiesResult = AppResult.Success(
            ServerCapabilities(
                serverVersion = "0.5.0",
                minDesktopVersion = "0.1.0",
                hardBlockBelow = "0.0.5",
                passwordLoginEnabled = true,
            ),
        )
        vm.onServerUrlChanged("http://127.0.0.1:18080")
        vm.probeServer()
        advanceUntilIdle()
        assertEquals(VersionSkewState.Compatible, vm.uiState.value.versionSkew)
        assertTrue(vm.uiState.value.isServerReady)

        // 2. Warn (dismissible)
        api.capabilitiesResult = AppResult.Success(
            ServerCapabilities(
                serverVersion = "0.6.0",
                minDesktopVersion = "0.3.0",
                hardBlockBelow = "0.1.0",
                passwordLoginEnabled = true,
            ),
        )
        vm.probeServer()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.versionSkew is VersionSkewState.Warn)
        assertFalse(vm.uiState.value.skewWarningDismissed)
        vm.dismissSkewWarning()
        assertTrue(vm.uiState.value.skewWarningDismissed)
        assertTrue(vm.uiState.value.isServerReady)

        // 3. HardBlock stops login
        api.capabilitiesResult = AppResult.Success(
            ServerCapabilities(
                serverVersion = "1.0.0",
                minDesktopVersion = "0.9.0",
                hardBlockBelow = "0.5.0",
                passwordLoginEnabled = true,
            ),
        )
        vm.probeServer()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.versionSkew is VersionSkewState.HardBlock)
        assertTrue(vm.uiState.value.isHardBlocked)
        assertFalse(vm.uiState.value.isServerReady)
    }

    @Test
    fun `password login succeeds, persists vault credentials and emits Authenticated effect`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.4.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Success(
                LoginResponse(
                    sessionId = "sess_1",
                    desktopToken = "fdb_secret_token_value",
                    user = UserProfile(id = "u1", username = "alice", displayName = "Alice"),
                    org = OrgSummary(id = "o1", name = "星核工作区"),
                ),
            )
        }
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()
        val vm = OnboardingViewModel(api, vault, cache)

        vm.onServerUrlChanged("https://workspace.example.com")
        vm.probeServer()
        advanceUntilIdle()

        vm.effects.test {
            vm.onUsernameChanged("alice")
            vm.onPasswordChanged("correct-horse-battery")
            vm.submitPasswordLogin()
            advanceUntilIdle()

            val effect = awaitItem()
            assertTrue(effect is OnboardingEffect.Authenticated)
            val profile = (effect as OnboardingEffect.Authenticated).serverProfile
            assertEquals("星核工作区", profile.name)
            assertEquals("https://workspace.example.com", profile.baseUrl)
            assertEquals("fdb_secret_token_value", vault.readBearerToken(profile.id))
            assertEquals(profile.id, cache.getActiveServerProfile()?.id)
            assertEquals("", vm.uiState.value.passwordInput)
        }
    }

    @Test
    fun `password login RFC 9457 error maps to calm HumanError`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.4.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Failure(
                HumanErrorPresenter.present(
                    ErrorCause.Problem(
                        ProblemError(
                            status = 401,
                            code = "auth.invalid_credentials",
                            detail = "bcrypt mismatch in auth handler",
                        ),
                    ),
                ),
            )
        }
        val vm = OnboardingViewModel(api, FakeCredentialVault(), FakeOfflineCacheStore())
        vm.onServerUrlChanged("https://workspace.example.com")
        vm.probeServer()
        advanceUntilIdle()

        vm.onUsernameChanged("alice")
        vm.onPasswordChanged("wrong")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        val error = vm.uiState.value.error
        assertNotNull(error)
        assertEquals("账号或密码不正确", error?.title)
        assertFalse(error?.message.orEmpty().contains("bcrypt"))
        assertEquals(ErrorRecoveryAction.FIX_INPUT, error?.recoveryAction)
    }

    @Test
    fun `two-step pair flow previews first and only redeems with enrollNode false after confirm`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            pairPreviewResult = AppResult.Success(
                PairCodePreview(
                    orgName = "星核协作",
                    origin = "https://team.example.com",
                    username = "bob",
                    displayName = "Bob",
                    expiresAt = "2026-12-25T12:00:00Z",
                ),
            )
            pairRedeemResult = AppResult.Success(
                PairCodeRedeemResponse(
                    result = PairCodeRedeemResult(
                        desktopToken = "fdb_paired_token",
                        sessionId = "sess_pair",
                        user = UserProfile(id = "u2", username = "bob", displayName = "Bob"),
                        org = OrgSummary(id = "o2", name = "星核协作"),
                    ),
                ),
            )
        }
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            deviceIdProvider = { "device-123" },
        )

        // Step 1: deep link triggers ONLY non-consuming preview
        vm.handlePairDeepLink(origin = "https://team.example.com", code = "PAIR-CODE-9988")
        advanceUntilIdle()

        assertEquals(1, api.previewCalls)
        assertEquals(0, api.redeemCalls)
        assertNotNull(vm.uiState.value.pairConfirmation)
        assertEquals("星核协作", vm.uiState.value.pairConfirmation?.preview?.orgName)

        // Step 2: explicit tap on confirm calls redeem with enrollNode = false
        vm.effects.test {
            vm.confirmPairRedeem()
            advanceUntilIdle()

            assertEquals(1, api.redeemCalls)
            assertEquals(false, api.lastRedeemRequest?.enrollNode)
            assertEquals("device-123", api.lastRedeemRequest?.deviceId)

            val effect = awaitItem() as OnboardingEffect.Authenticated
            assertEquals("fdb_paired_token", vault.readBearerToken(effect.serverProfile.id))
            assertNull(vm.uiState.value.pairConfirmation)
        }
    }

    @Test
    fun `TOFU untrusted cert prompts fingerprint and saves SPKI pin on confirmation`() = runTest {
        val samplePin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        val api = FakeOnboardingApiClient()
        var approvedHost: String? = null
        var approvedPin: String? = null
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()

        api.capabilitiesResult = AppResult.Failure(
            HumanErrorPresenter.present(
                ErrorCause.TlsError(
                    rawDetail = "host=lan.local subject=CN=lan.local spki=$samplePin",
                ),
            ),
        )

        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            onSpkiPinApproved = { h, p, _ ->
                approvedHost = h
                approvedPin = p
                api.capabilitiesResult = AppResult.Success(ServerCapabilities(serverVersion = "0.5.0"))
            },
        )

        vm.onServerUrlChanged("https://lan.local")
        vm.probeServer()
        advanceUntilIdle()

        val prompt = vm.uiState.value.untrustedCertificate
        assertNotNull(prompt)
        assertEquals("lan.local", prompt?.host)
        assertEquals(samplePin, prompt?.spkiSha256)

        vm.confirmTrustCertificate()
        advanceUntilIdle()

        assertEquals("https://lan.local", approvedHost)
        assertEquals(samplePin, approvedPin)
        assertNull(vm.uiState.value.untrustedCertificate)
        assertTrue(vm.uiState.value.isServerReady)
        val serverId = requireNotNull(vm.uiState.value.serverId)
        assertTrue(vault.readSpkiPins(serverId).contains(samplePin))
    }

    @Test
    fun `SPKI pin_mismatch prompts NEW actual fingerprint and replaces OLD pin on confirmation`() = runTest {
        val oldPin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        val newPin = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="
        val origin = "https://rotated.lan"
        val serverId = OnboardingViewModel.deriveServerId(origin)
        val vault = FakeCredentialVault().apply {
            saveSpkiPins(serverId, setOf(oldPin))
        }
        val cache = FakeOfflineCacheStore()
        var approvedPin: String? = null
        var wasReplace: Boolean? = null

        val api = FakeOnboardingApiClient()
        api.capabilitiesResult = AppResult.Failure(
            HumanErrorPresenter.present(
                ErrorCause.SpkiPinMismatch(
                    expectedFingerprint = oldPin,
                    actualFingerprint = newPin,
                ),
            ),
        )

        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            onSpkiPinApproved = { _, pin, replace ->
                approvedPin = pin
                wasReplace = replace
                api.capabilitiesResult = AppResult.Success(ServerCapabilities(serverVersion = "0.6.0"))
            },
        )

        vm.onServerUrlChanged(origin)
        vm.probeServer()
        advanceUntilIdle()

        val prompt = vm.uiState.value.untrustedCertificate
        assertNotNull(prompt)
        assertTrue(prompt?.isPinMismatch == true)
        assertEquals(newPin, prompt?.spkiSha256)

        vm.confirmTrustCertificate()
        advanceUntilIdle()

        assertEquals(newPin, approvedPin)
        assertEquals(true, wasReplace)
        assertEquals(setOf(newPin), vault.readSpkiPins(serverId))
        assertNull(vm.uiState.value.untrustedCertificate)
        assertTrue(vm.uiState.value.isServerReady)
    }

    @Test
    fun `OIDC PKCE launches Custom Tab, rejects state mismatch, and exchanges verified callback`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = false, oidcEnabled = true),
            )
            oidcProviders = listOf(OidcProvider(slug = "corp-sso", displayName = "企业 SSO"))
            loginResult = AppResult.Success(
                LoginResponse(
                    desktopToken = "fdb_oidc_token",
                    sessionId = "sess_oidc",
                    user = UserProfile(id = "u3", username = "carol", displayName = "Carol"),
                    org = OrgSummary(id = "o3", name = "企业工作区"),
                ),
            )
        }
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()
        val vm = OnboardingViewModel(api, vault, cache)

        vm.onServerUrlChanged("https://sso.example.com")
        vm.probeServer()
        advanceUntilIdle()
        assertEquals(1, vm.uiState.value.oidcProviders.size)

        vm.effects.test {
            vm.startOidcLogin(vm.uiState.value.oidcProviders.single())
            advanceUntilIdle()

            val launchEffect = awaitItem() as OnboardingEffect.LaunchCustomTab
            val url = launchEffect.authorizationUrl
            assertTrue(url.contains("/api/v1/auth/oidc/corp-sso/login"))
            assertTrue(url.contains("code_challenge_method=S256"))

            // Extract generated state parameter from authorization URL
            val stateParam = Regex("""state=([^&]+)""").find(url)?.groupValues?.get(1)
            assertNotNull(stateParam)

            // Valid callback succeeds
            vm.handleOidcCallback("fdb://auth/callback?code=auth_code_77&state=$stateParam")
            advanceUntilIdle()

            val authed = awaitItem() as OnboardingEffect.Authenticated
            assertEquals("企业工作区", authed.serverProfile.name)
            assertEquals("fdb_oidc_token", vault.readBearerToken(authed.serverProfile.id))
        }

        // Mismatched state is rejected cleanly
        vm.effects.test {
            vm.startOidcLogin(OidcProvider(slug = "corp-sso", displayName = "企业 SSO"))
            advanceUntilIdle()
            awaitItem() // LaunchCustomTab

            vm.handleOidcCallback("fdb://auth/callback?code=evil_code&state=tampered_state")
            advanceUntilIdle()

            assertNotNull(vm.uiState.value.error)
            assertEquals("安全校验未通过", vm.uiState.value.error?.title)
        }
    }

    @Test
    fun `first install login persists onboarding diagnostics consent with consentConfirmed true`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Success(
                LoginResponse(
                    sessionId = "sess_first",
                    desktopToken = "fdb_first_token",
                    user = UserProfile(id = "u1", username = "alice", displayName = "Alice"),
                    org = OrgSummary(id = "o1", name = "首装工作区"),
                ),
            )
        }
        val diagnostics = FakeDiagnosticsService(
            initial = DiagnosticsPreferencesSnapshot(
                installId = "install-1",
                crashReportingEnabled = false,
                telemetryEnabled = false,
                consentConfirmed = false,
                route = DiagnosticsRoute.WORKSPACE_SERVER,
            ),
        )
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = FakeCredentialVault(),
            offlineCacheStore = FakeOfflineCacheStore(),
            diagnosticsService = diagnostics,
        )
        advanceUntilIdle()

        vm.onServerUrlChanged("https://first.example.com")
        vm.probeServer()
        advanceUntilIdle()

        vm.onUsernameChanged("alice")
        vm.onPasswordChanged("secret")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        assertEquals(1, diagnostics.setOnboardingConsentCalls)
        assertTrue(diagnostics.snapshot.consentConfirmed)
        assertFalse(diagnostics.snapshot.crashReportingEnabled)
        assertFalse(diagnostics.snapshot.telemetryEnabled)
    }

    @Test
    fun `adding server or re-login preserves existing 3B diagnostics preferences when checkbox untouched`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Success(
                LoginResponse(
                    sessionId = "sess_second",
                    desktopToken = "fdb_second_token",
                    user = UserProfile(id = "u2", username = "bob", displayName = "Bob"),
                    org = OrgSummary(id = "o2", name = "第二工作区"),
                ),
            )
        }
        val existing = DiagnosticsPreferencesSnapshot(
            installId = "install-2",
            crashReportingEnabled = true,
            telemetryEnabled = false,
            consentConfirmed = true,
            route = DiagnosticsRoute.PUBLIC_CLOUD,
        )
        val diagnostics = FakeDiagnosticsService(initial = existing)
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = FakeCredentialVault(),
            offlineCacheStore = FakeOfflineCacheStore(),
            diagnosticsService = diagnostics,
        )
        advanceUntilIdle()

        // Synced checkbox reflects existing enabled diagnostics without writing back
        assertTrue(vm.uiState.value.diagnosticsConsentEnabled)
        assertEquals(0, diagnostics.setOnboardingConsentCalls)

        // Also verify after resetForm() (simulating session expiry / re-login)
        vm.resetForm()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.diagnosticsConsentEnabled)

        vm.onServerUrlChanged("https://second.example.com")
        vm.probeServer()
        advanceUntilIdle()

        vm.onUsernameChanged("bob")
        vm.onPasswordChanged("secret")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        assertEquals(0, diagnostics.setOnboardingConsentCalls)
        assertEquals(existing, diagnostics.snapshot)
    }

    @Test
    fun `explicitly toggling onboarding diagnostics checkbox updates existing 3B preferences`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Success(
                LoginResponse(
                    sessionId = "sess_toggle",
                    desktopToken = "fdb_toggle_token",
                    user = UserProfile(id = "u3", username = "carol", displayName = "Carol"),
                    org = OrgSummary(id = "o3", name = "切换工作区"),
                ),
            )
        }
        val diagnostics = FakeDiagnosticsService(
            initial = DiagnosticsPreferencesSnapshot(
                installId = "install-3",
                crashReportingEnabled = true,
                telemetryEnabled = true,
                consentConfirmed = true,
                route = DiagnosticsRoute.WORKSPACE_SERVER,
            ),
        )
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = FakeCredentialVault(),
            offlineCacheStore = FakeOfflineCacheStore(),
            diagnosticsService = diagnostics,
        )
        advanceUntilIdle()

        vm.onDiagnosticsConsentChanged(false)
        advanceUntilIdle()

        vm.onServerUrlChanged("https://toggle.example.com")
        vm.probeServer()
        advanceUntilIdle()
        vm.onUsernameChanged("carol")
        vm.onPasswordChanged("secret")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        assertTrue(diagnostics.setOnboardingConsentCalls >= 1)
        assertTrue(diagnostics.snapshot.consentConfirmed)
        assertFalse(diagnostics.snapshot.crashReportingEnabled)
        assertFalse(diagnostics.snapshot.telemetryEnabled)
    }

    @Test
    fun `single instance onboarding preserves settings 3B preferences across first login and add server`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = true),
            )
            loginResult = AppResult.Success(
                LoginResponse(
                    sessionId = "sess_a",
                    desktopToken = "fdb_token_a",
                    user = UserProfile(id = "u1", username = "alice", displayName = "Alice"),
                    org = OrgSummary(id = "o1", name = "工作区 A"),
                ),
            )
        }
        val vault = FakeCredentialVault()
        val cache = FakeOfflineCacheStore()
        val diagnostics = FakeDiagnosticsService(
            initial = DiagnosticsPreferencesSnapshot(
                installId = "install-single-instance",
                crashReportingEnabled = false,
                telemetryEnabled = false,
                consentConfirmed = false,
                route = DiagnosticsRoute.WORKSPACE_SERVER,
            ),
        )
        val vm = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            diagnosticsService = diagnostics,
        )
        advanceUntilIdle()

        // 1. First install: user explicitly enables diagnostics consent and logs into Server A
        vm.onDiagnosticsConsentChanged(true)
        vm.onServerUrlChanged("https://server-a.example.com")
        vm.probeServer()
        advanceUntilIdle()
        vm.onUsernameChanged("alice")
        vm.onPasswordChanged("secret-a")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        val consentCallsAfterServerA = diagnostics.setOnboardingConsentCalls
        assertTrue(consentCallsAfterServerA >= 1)
        assertTrue(diagnostics.snapshot.consentConfirmed)
        assertTrue(diagnostics.snapshot.crashReportingEnabled)
        assertTrue(diagnostics.snapshot.telemetryEnabled)

        // 2. Simulate Settings screen updating 3B toggles (crash=true, telemetry=false, route=PUBLIC_CLOUD)
        diagnostics.setCrashReportingEnabled(true)
        diagnostics.setTelemetryEnabled(false)
        diagnostics.setRoute(DiagnosticsRoute.PUBLIC_CLOUD)

        // 3. Simulate tapping "Add Workspace" on the SAME OnboardingViewModel instance
        vm.resetForm()
        vm.refreshDiagnosticsPreferencesIfUnmodified()
        advanceUntilIdle()

        // Assert form is cleared and checkbox reflects latest diagnostics state
        assertEquals("", vm.uiState.value.serverUrlInput)
        assertEquals("", vm.uiState.value.usernameInput)
        assertEquals("", vm.uiState.value.passwordInput)
        assertTrue(vm.uiState.value.diagnosticsConsentEnabled)

        // 4. Login to Server B without touching the diagnostics checkbox
        api.loginResult = AppResult.Success(
            LoginResponse(
                sessionId = "sess_b",
                desktopToken = "fdb_token_b",
                user = UserProfile(id = "u2", username = "bob", displayName = "Bob"),
                org = OrgSummary(id = "o2", name = "工作区 B"),
            ),
        )
        vm.onServerUrlChanged("https://server-b.example.com")
        vm.probeServer()
        advanceUntilIdle()
        vm.onUsernameChanged("bob")
        vm.onPasswordChanged("secret-b")
        vm.submitPasswordLogin()
        advanceUntilIdle()

        // Assert Server B login did NOT overwrite Settings 3B preferences or re-invoke setOnboardingConsent
        assertTrue(diagnostics.snapshot.crashReportingEnabled)
        assertFalse(diagnostics.snapshot.telemetryEnabled)
        assertEquals(DiagnosticsRoute.PUBLIC_CLOUD, diagnostics.snapshot.route)
        assertEquals(consentCallsAfterServerA, diagnostics.setOnboardingConsentCalls)

        // Bonus check: if Settings later turns both off, refreshDiagnosticsPreferencesIfUnmodified updates UI checkbox
        diagnostics.setCrashReportingEnabled(false)
        vm.refreshDiagnosticsPreferencesIfUnmodified()
        advanceUntilIdle()
        assertFalse(vm.uiState.value.diagnosticsConsentEnabled)
    }

    @Test
    fun `OIDC callback after process death hydrates saved SPKI pin before token exchange`() = runTest {
        val origin = "https://private-sso.lan"
        val serverId = OnboardingViewModel.deriveServerId(origin)
        val savedPin = "sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="
        val events = mutableListOf<String>()

        val vault = FakeCredentialVault().apply {
            saveSpkiPins(serverId, setOf(savedPin))
        }
        val cache = FakeOfflineCacheStore()
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.6.0", passwordLoginEnabled = false, oidcEnabled = true),
            )
            oidcProviders = listOf(OidcProvider(slug = "corp-sso", displayName = "企业 SSO"))
            onExchangeDesktopOidcCode = { events.add("exchange") }
            loginResult = AppResult.Success(
                LoginResponse(
                    desktopToken = "fdb_restored_oidc_token",
                    sessionId = "sess_restored",
                    user = UserProfile(id = "u4", username = "dave", displayName = "Dave"),
                    org = OrgSummary(id = "o4", name = "私有工作区"),
                ),
            )
        }

        // Process 1 starts OIDC login and persists pending session into vault
        val vmBeforeDeath = OnboardingViewModel(api, vault, cache)
        vmBeforeDeath.onServerUrlChanged(origin)
        vmBeforeDeath.probeServer()
        advanceUntilIdle()

        var stateParam: String? = null
        vmBeforeDeath.effects.test {
            vmBeforeDeath.startOidcLogin(vmBeforeDeath.uiState.value.oidcProviders.single())
            advanceUntilIdle()
            val url = (awaitItem() as OnboardingEffect.LaunchCustomTab).authorizationUrl
            stateParam = Regex("""state=([^&]+)""").find(url)?.groupValues?.get(1)
        }
        assertNotNull(stateParam)

        // Process 2 cold-starts with fresh ViewModel & empty in-memory pin map
        val vmAfterRestart = OnboardingViewModel(
            apiClient = api,
            credentialVault = vault,
            offlineCacheStore = cache,
            onSpkiPinApproved = { approvedOrigin, pin, replace ->
                events.add("pin:$approvedOrigin:$pin:$replace")
            },
        )
        assertTrue(vmAfterRestart.hasRestorableOidcSession())

        vmAfterRestart.effects.test {
            vmAfterRestart.handleOidcCallback("fdb://auth/callback?code=code_after_kill&state=$stateParam")
            advanceUntilIdle()

            val authed = awaitItem() as OnboardingEffect.Authenticated
            assertEquals(origin, authed.serverProfile.baseUrl)
        }

        assertEquals(listOf("pin:$origin:$savedPin:false", "exchange"), events)
    }

    @Test
    fun `editing serverUrlInput clears stale capabilities and normalizedServerUrl`() = runTest {
        val api = FakeOnboardingApiClient().apply {
            capabilitiesResult = AppResult.Success(
                ServerCapabilities(serverVersion = "0.5.0", passwordLoginEnabled = true),
            )
        }
        val vm = OnboardingViewModel(api, FakeCredentialVault(), FakeOfflineCacheStore())

        vm.onServerUrlChanged("workspace-a.local")
        vm.probeServer()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isServerReady)
        assertNotNull(vm.uiState.value.normalizedServerUrl)

        // Editing server URL must immediately clear stale probe state
        vm.onServerUrlChanged("workspace-b.local")
        assertFalse(vm.uiState.value.isServerReady)
        assertNull(vm.uiState.value.capabilities)
        assertNull(vm.uiState.value.normalizedServerUrl)
        assertNull(vm.uiState.value.serverId)
    }
}

private class FakeDiagnosticsService(
    initial: DiagnosticsPreferencesSnapshot,
) : DiagnosticsService {
    var snapshot: DiagnosticsPreferencesSnapshot = initial
    var setOnboardingConsentCalls: Int = 0

    override suspend fun loadPreferences(): DiagnosticsPreferencesSnapshot = snapshot

    override suspend fun setCrashReportingEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot {
        snapshot = snapshot.copy(crashReportingEnabled = enabled, consentConfirmed = true)
        return snapshot
    }

    override suspend fun setTelemetryEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot {
        snapshot = snapshot.copy(telemetryEnabled = enabled, consentConfirmed = true)
        return snapshot
    }

    override suspend fun setOnboardingConsent(enabled: Boolean): DiagnosticsPreferencesSnapshot {
        setOnboardingConsentCalls++
        snapshot = snapshot.copy(
            crashReportingEnabled = enabled,
            telemetryEnabled = enabled,
            consentConfirmed = true,
        )
        return snapshot
    }

    override suspend fun setRoute(route: DiagnosticsRoute): DiagnosticsPreferencesSnapshot {
        snapshot = snapshot.copy(route = route)
        return snapshot
    }

    override suspend fun resetInstallId(): DiagnosticsPreferencesSnapshot = snapshot
    override suspend fun listPendingCrashes(): List<PendingCrashReport> = emptyList()
    override suspend fun sendPendingCrash(id: String, userNote: String?): AppResult<Unit> = AppResult.Success(Unit)
    override suspend fun discardPendingCrash(id: String) = Unit
    override suspend fun submitFeedback(submission: FeedbackSubmission): AppResult<FeedbackTicketReceipt> =
        AppResult.Success(FeedbackTicketReceipt())
    override suspend fun sendTelemetryIfDue(appVersion: String, osVersion: String): Boolean = false
}

private class FakeCredentialVault : CredentialVault {
    private val map = linkedMapOf<String, ServerCredentials>()
    private var pendingOidcSession: OidcPkceSession? = null

    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) {
        map[serverId] = credentials
    }

    override suspend fun readCredentials(serverId: String): ServerCredentials? = map[serverId]

    override suspend fun saveBearerToken(serverId: String, token: String) {
        val current = map[serverId] ?: ServerCredentials()
        map[serverId] = current.copy(bearerToken = token)
    }

    override suspend fun readBearerToken(serverId: String): String? = map[serverId]?.bearerToken

    override suspend fun saveSessionCookie(serverId: String, cookie: String) {
        val current = map[serverId] ?: ServerCredentials()
        map[serverId] = current.copy(sessionCookie = cookie)
    }

    override suspend fun readSessionCookie(serverId: String): String? = map[serverId]?.sessionCookie

    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) {
        val current = map[serverId] ?: ServerCredentials()
        map[serverId] = current.copy(spkiPins = pins)
    }

    override suspend fun readSpkiPins(serverId: String): Set<String> = map[serverId]?.spkiPins.orEmpty()

    override suspend fun clearServer(serverId: String) {
        map.remove(serverId)
    }

    override suspend fun savePendingOidcSession(session: OidcPkceSession) {
        pendingOidcSession = session
    }

    override suspend fun readPendingOidcSession(): OidcPkceSession? = pendingOidcSession

    override suspend fun clearPendingOidcSession() {
        pendingOidcSession = null
    }
}

private class FakeOfflineCacheStore : OfflineCacheStore {
    private val servers = linkedMapOf<String, ServerProfile>()
    private var activeId: String? = null

    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) {
        servers[profile.id] = profile
    }
    override suspend fun listServerProfiles(): List<ServerProfile> = servers.values.toList()
    override suspend fun getActiveServerProfile(): ServerProfile? = activeId?.let { servers[it] }
    override suspend fun setActiveServer(serverId: String) {
        activeId = serverId
    }
    override suspend fun removeServerProfile(serverId: String) {
        servers.remove(serverId)
        if (activeId == serverId) activeId = null
    }
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) = Unit
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = emptyList()
    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> = emptyFlow()
    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) = Unit
    override suspend fun readConversations(serverId: String): List<ConversationSummary> = emptyList()
    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> = emptyFlow()
    override suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) = Unit
    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> = emptyList()
    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> = emptyFlow()
    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) = Unit
    override suspend fun readApprovals(serverId: String): List<ApprovalItem> = emptyList()
    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> = emptyFlow()
    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) = Unit
    override suspend fun readBrand(serverId: String): BrandConfig? = null
    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) = Unit
    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> = emptyList()
    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) = Unit
    override suspend fun removeOutboxMutation(idempotencyKey: String) = Unit
}

private class FakeOnboardingApiClient : FdbaseApiClient {
    var capabilitiesResult: AppResult<ServerCapabilities> = AppResult.Success(ServerCapabilities())
    var loginResult: AppResult<LoginResponse> = AppResult.Success(LoginResponse())
    var pairPreviewResult: AppResult<PairCodePreview> = AppResult.Failure(
        HumanErrorPresenter.present(ErrorCause.HttpStatus(404)),
    )
    var pairRedeemResult: AppResult<PairCodeRedeemResponse> = AppResult.Failure(
        HumanErrorPresenter.present(ErrorCause.HttpStatus(404)),
    )
    var oidcProviders: List<OidcProvider> = emptyList()
    var previewCalls: Int = 0
    var redeemCalls: Int = 0
    var lastRedeemRequest: PairCodeRedeemRequest? = null
    var onExchangeDesktopOidcCode: (() -> Unit)? = null

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> = capabilitiesResult
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> =
        AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(
        baseUrl: String,
        ifNoneMatch: String?,
    ): AppResult<CachedResponse<ServerCapabilities>> =
        when (val r = capabilitiesResult) {
            is AppResult.Success -> AppResult.Success(CachedResponse(r.value, null, false))
            is AppResult.Failure -> r
        }
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> = AppResult.Success(BrandConfig())
    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> = loginResult
    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> = AppResult.Success(emptyList())
    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> {
        previewCalls++
        return pairPreviewResult
    }
    override suspend fun redeemPairCode(baseUrl: String, request: PairCodeRedeemRequest): AppResult<PairCodeRedeemResponse> {
        redeemCalls++
        lastRedeemRequest = request
        return pairRedeemResult
    }
    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> = AppResult.Success(oidcProviders)
    override suspend fun exchangeDesktopOidcCode(baseUrl: String, request: DesktopExchangeRequest): AppResult<LoginResponse> {
        onExchangeDesktopOidcCode?.invoke()
        return loginResult
    }
    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> = AppResult.Success(emptyList())
    override suspend fun fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?): AppResult<List<FileTreeNode>> =
        AppResult.Success(emptyList())
    override suspend fun fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String): AppResult<SpaceFileContent> =
        AppResult.Success(SpaceFileContent())
    override suspend fun search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?): AppResult<List<SearchHit>> =
        AppResult.Success(emptyList())
    override suspend fun listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ConversationSummary>> =
        AppResult.Success(emptyList())
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> =
        AppResult.Success(ConversationSummary(id = "c1", title = request.title ?: "新对话"))
    override suspend fun fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<ConversationUnreadSummary> =
        AppResult.Success(ConversationUnreadSummary())
    override suspend fun listMessages(endpoint: ServerEndpoint, conversationId: String, afterSeq: Long?, limit: Int?): AppResult<List<ChatMessage>> =
        AppResult.Success(emptyList())
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest): AppResult<SendMessageResult> =
        AppResult.Success(SendMessageResult())
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest): AppResult<TriggerConversationRunResult> =
        AppResult.Success(TriggerConversationRunResult())
    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun markConversationRead(endpoint: ServerEndpoint, conversationId: String, lastReadSeq: Long): AppResult<Boolean> =
        AppResult.Success(true)
    override suspend fun createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest): AppResult<StartAgentRunResult> =
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "run_1", status = "queued")))
    override suspend fun listAgentRuns(endpoint: ServerEndpoint, spaceSlug: String?, conversationId: String?, status: String?, limit: Int?, offset: Int?): AppResult<List<HeadlessAgentRun>> =
        AppResult.Success(emptyList())
    override suspend fun getAgentRun(endpoint: ServerEndpoint, runId: String): AppResult<GetAgentRunResult> =
        AppResult.Success(GetAgentRunResult(run = HeadlessAgentRun(id = runId, status = "completed")))
    override suspend fun cancelAgentRun(endpoint: ServerEndpoint, runId: String, reason: String?): AppResult<CancelAgentRunResult> =
        AppResult.Success(CancelAgentRunResult(canceled = true))
    override suspend fun listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ApprovalItem>> =
        AppResult.Success(emptyList())
    override suspend fun fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?): AppResult<ApprovalCountSummary> =
        AppResult.Success(ApprovalCountSummary())
    override suspend fun fetchApproval(endpoint: ServerEndpoint, approvalId: String): AppResult<ApprovalItem> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun fetchApprovalTimeline(endpoint: ServerEndpoint, approvalId: String): AppResult<List<ApprovalTimelineEntry>> =
        AppResult.Success(emptyList())
    override suspend fun decideApproval(endpoint: ServerEndpoint, approvalId: String, decision: ApprovalDecision, idempotencyKey: String): AppResult<DecideApprovalResponse> =
        AppResult.Success(DecideApprovalResponse())
    override suspend fun fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?): AppResult<DashboardOverview> =
        AppResult.Success(DashboardOverview())
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(UiManifest())
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
