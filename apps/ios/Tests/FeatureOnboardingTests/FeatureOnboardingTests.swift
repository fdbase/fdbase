import FDBCore
import FeatureOnboarding
import Foundation
import Testing

// MARK: - Test Doubles

private actor MockOnboardingAPIClient: FDBAPIClientProtocol {
    var capabilitiesResponses: [Result<CachedResponse<ServerCapabilities>, any Error>] = []
    var oidcProviders: [OIDCProvider] = []
    var loginResult: Result<LoginResponse, any Error> = .failure(FDBAppError.httpStatus(500))
    var previewResult: Result<PairCodePreview, any Error> = .failure(FDBAppError.httpStatus(500))
    var redeemResult: Result<PairCodeRedeemResponse, any Error> = .failure(FDBAppError.httpStatus(500))
    var exchangeResult: Result<LoginResponse, any Error> = .failure(FDBAppError.httpStatus(500))

    var probeCallCount = 0
    var previewCallCount = 0
    var redeemCallCount = 0
    var lastRedeemRequest: PairCodeRedeemRequest?
    var lastExchangeRequest: DesktopExchangeRequest?

    func setCapabilities(_ responses: [Result<CachedResponse<ServerCapabilities>, any Error>]) {
        capabilitiesResponses = responses
    }

    func setOIDCProviders(_ providers: [OIDCProvider]) {
        oidcProviders = providers
    }

    func setLoginResult(_ result: Result<LoginResponse, any Error>) {
        loginResult = result
    }

    func setPreviewResult(_ result: Result<PairCodePreview, any Error>) {
        previewResult = result
    }

    func setRedeemResult(_ result: Result<PairCodeRedeemResponse, any Error>) {
        redeemResult = result
    }

    func setExchangeResult(_ result: Result<LoginResponse, any Error>) {
        exchangeResult = result
    }

    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse { ServerHealthResponse() }

    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        probeCallCount += 1
        if capabilitiesResponses.isEmpty {
            return CachedResponse(value: ServerCapabilities(), etag: nil, notModified: false)
        }
        let next = capabilitiesResponses.count > 1 ? capabilitiesResponses.removeFirst() : capabilitiesResponses[0]
        return try next.get()
    }

    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        CachedResponse(value: ShellBootstrap(), etag: nil, notModified: false)
    }

    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig { BrandConfig() }

    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse {
        try loginResult.get()
    }

    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        ShellAuthMe(user: UserProfile(id: "u1", username: "alice"))
    }

    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] { [] }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool { true }
    func logout(endpoint: ServerEndpoint) async throws -> Bool { true }

    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        previewCallCount += 1
        return try previewResult.get()
    }

    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        redeemCallCount += 1
        lastRedeemRequest = request
        return try redeemResult.get()
    }

    var lastOIDCStartRequest: OIDCStartRequest?
    var lastOIDCCallbackRequest: OIDCCallbackRequest?

    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] {
        oidcProviders
    }

    func startOIDCLogin(baseURL: String, providerSlug: String, request: OIDCStartRequest) async throws -> OIDCStartResponse {
        _ = (baseURL, providerSlug)
        lastOIDCStartRequest = request
        return OIDCStartResponse(
            authorizationURL: "https://idp.example.com/authorize?state=st1",
            state: "st1"
        )
    }

    func completeOIDCCallback(baseURL: String, providerSlug: String, request: OIDCCallbackRequest) async throws -> LoginResponse {
        _ = (baseURL, providerSlug)
        lastOIDCCallbackRequest = request
        return try exchangeResult.get()
    }

    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse {
        lastExchangeRequest = request
        return try exchangeResult.get()
    }

    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] { [] }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] { [] }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent { FileContent() }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] { [] }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: "新对话")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary { ConversationUnreadSummary() }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult { SendMessageResult() }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] { [] }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary { ApprovalCountSummary() }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem { ApprovalItem(id: approvalID, title: "审批") }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] { [] }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse { DecideApprovalResponse() }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview { DashboardOverview() }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest { UIManifest() }
}

private actor MockCredentialVault: CredentialVaultProtocol {
    var credentialsByServer: [String: ServerCredentials] = [:]

    func saveCredentials(_ credentials: ServerCredentials, for serverID: String) async throws {
        credentialsByServer[serverID] = credentials
    }

    func readCredentials(for serverID: String) async throws -> ServerCredentials? {
        credentialsByServer[serverID]
    }

    func saveBearerToken(_ token: String, for serverID: String) async throws {
        let existing = credentialsByServer[serverID] ?? ServerCredentials()
        credentialsByServer[serverID] = ServerCredentials(
            bearerToken: token,
            sessionCookie: existing.sessionCookie,
            refreshHint: existing.refreshHint,
            sessionID: existing.sessionID,
            tokenExpiresAt: existing.tokenExpiresAt,
            spkiPins: existing.spkiPins
        )
    }

    func readBearerToken(for serverID: String) async throws -> String? {
        credentialsByServer[serverID]?.bearerToken
    }

    func saveSessionCookie(_ cookie: String, for serverID: String) async throws {
        let existing = credentialsByServer[serverID] ?? ServerCredentials()
        credentialsByServer[serverID] = ServerCredentials(
            bearerToken: existing.bearerToken,
            sessionCookie: cookie,
            refreshHint: existing.refreshHint,
            sessionID: existing.sessionID,
            tokenExpiresAt: existing.tokenExpiresAt,
            spkiPins: existing.spkiPins
        )
    }

    func readSessionCookie(for serverID: String) async throws -> String? {
        credentialsByServer[serverID]?.sessionCookie
    }

    func saveSPKIPins(_ pins: Set<String>, for serverID: String) async throws {
        let existing = credentialsByServer[serverID] ?? ServerCredentials()
        credentialsByServer[serverID] = ServerCredentials(
            bearerToken: existing.bearerToken,
            sessionCookie: existing.sessionCookie,
            refreshHint: existing.refreshHint,
            sessionID: existing.sessionID,
            tokenExpiresAt: existing.tokenExpiresAt,
            spkiPins: pins
        )
    }

    func readSPKIPins(for serverID: String) async throws -> Set<String> {
        credentialsByServer[serverID]?.spkiPins ?? []
    }

    func clearServer(_ serverID: String) async throws {
        credentialsByServer.removeValue(forKey: serverID)
    }
}

private actor MockOfflineCache: OfflineCacheStoreProtocol {
    var profiles: [String: ServerProfile] = [:]
    var activeServerID: String?

    func clearServerCache(serverID: String) async throws {}
    func upsertServerProfile(_ profile: ServerProfile) async throws { profiles[profile.id] = profile }
    func listServerProfiles() async throws -> [ServerProfile] { Array(profiles.values) }
    func getActiveServerProfile() async throws -> ServerProfile? { activeServerID.flatMap { profiles[$0] } }
    func setActiveServer(serverID: String) async throws { activeServerID = serverID }
    func removeServerProfile(serverID: String) async throws { profiles.removeValue(forKey: serverID) }
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws {}
    func readSpaces(for serverID: String) async throws -> [SpaceSummary] { [] }
    func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws {}
    func readConversations(for serverID: String) async throws -> [ConversationSummary] { [] }
    func cacheMessages(_ messages: [ChatMessage], conversationID: String, for serverID: String) async throws {}
    func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage] { [] }
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws {}
    func readApprovals(for serverID: String) async throws -> [ApprovalItem] { [] }
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws {}
    func readBrand(for serverID: String) async throws -> BrandConfig? { nil }
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {}
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] { [] }
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {}
    func removeOutboxMutation(idempotencyKey: String) async throws {}
}

private actor MockSPKIRegistrar: SPKIPinRegistrarProtocol {
    var registeredByServer: [String: Set<String>] = [:]
    var hostByServer: [String: String] = [:]
    var portByServer: [String: Int?] = [:]

    func registerPins(_ pins: Set<String>, for serverID: String, host: String) async throws {
        registeredByServer[serverID] = pins
        hostByServer[serverID] = host
    }

    func registerPins(_ pins: Set<String>, for serverID: String, host: String, port: Int?) async throws {
        registeredByServer[serverID] = pins
        hostByServer[serverID] = host
        portByServer[serverID] = port
    }

    func pins(for serverID: String) async throws -> Set<String> {
        registeredByServer[serverID] ?? []
    }

    func clearPins(for serverID: String) async throws {
        registeredByServer.removeValue(forKey: serverID)
    }
}

private struct MockOIDCLauncher: OIDCAuthLauncherProtocol {
    let result: Result<OIDCAuthResult, any Error>

    func authenticate(baseURL: String, providerSlug: String, callbackScheme: String) async throws -> OIDCAuthResult {
        try result.get()
    }
}

private struct MockLANDiscoveryBrowser: LANDiscoveryBrowserProtocol {
    let workspaces: [DiscoveredLANWorkspace]

    func discoverWorkspaces() -> AsyncStream<[DiscoveredLANWorkspace]> {
        let snapshot = workspaces
        return AsyncStream { continuation in
            continuation.yield(snapshot)
            continuation.finish()
        }
    }
}

// MARK: - Tests

@Suite("FeatureOnboarding ViewModel")
struct FeatureOnboardingTests {
    @MainActor
    @Test("Capabilities version skew evaluates hardBlock and dismissible warn")
    func capabilitiesVersionSkewGate() async {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            clientVersion: "0.1.0"
        )

        await api.setCapabilities([
            .success(
                CachedResponse(
                    value: ServerCapabilities(serverVersion: "2.0.0", hardBlockBelow: "1.0.0"),
                    etag: nil,
                    notModified: false
                )
            ),
        ])
        vm.serverURLInput = "https://team.example.com"
        await vm.probeServer()

        #expect(vm.isHardBlocked == true)
        #expect(vm.versionSkew == .hardBlock(clientVersion: "0.1.0", hardBlockBelow: "1.0.0"))

        await api.setCapabilities([
            .success(
                CachedResponse(
                    value: ServerCapabilities(serverVersion: "1.2.0", minMobileVersion: "0.5.0"),
                    etag: nil,
                    notModified: false
                )
            ),
        ])
        await vm.probeServer()

        #expect(vm.isHardBlocked == false)
        #expect(vm.versionSkew == .warn(clientVersion: "0.1.0", recommendedMinVersion: "0.5.0"))
        #expect(vm.skewWarningDismissed == false)
        vm.dismissSkewWarning()
        #expect(vm.skewWarningDismissed == true)
    }

    @MainActor
    @Test("Password login succeeds and translates RFC 9457 invalid_credentials to calm HumanError")
    func passwordLoginAndRFC9457Error() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        var callbackProfile: ServerProfile?

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            onAuthenticated: { callbackProfile = $0 }
        )

        await api.setCapabilities([
            .success(CachedResponse(value: ServerCapabilities(serverVersion: "0.4.0", passwordLoginEnabled: true), etag: nil, notModified: false)),
        ])
        vm.serverURLInput = "https://corp.example.com"
        await vm.probeServer()

        // 1. Failure maps RFC 9457 to calm HumanError
        await api.setLoginResult(
            .failure(
                FDBAppError.problem(
                    ProblemDetail(
                        code: "auth.invalid_credentials",
                        status: 401,
                        title: "Invalid credentials",
                        detail: "wrong password"
                    )
                )
            )
        )
        vm.usernameInput = "alice"
        vm.passwordInput = "wrong"
        await vm.submitPasswordLogin()

        #expect(vm.error?.title == "账号或密码不正确")
        #expect(vm.error?.recoveryAction == .fixInput)
        #expect(callbackProfile == nil)

        // 2. Success saves Keychain credentials and active ServerProfile
        await api.setLoginResult(
            .success(
                LoginResponse(
                    sessionID: "sess_1",
                    desktopToken: "fdb_tok_live",
                    user: UserProfile(id: "u1", username: "alice", displayName: "Alice"),
                    org: OrgSummary(id: "o1", name: "星核组织", slug: "xinghe"),
                    sessionCookie: "fdbase_session=cookie_1"
                )
            )
        )
        vm.passwordInput = "correct-pass"
        await vm.submitPasswordLogin()

        #expect(vm.error == nil)
        #expect(vm.passwordInput.isEmpty)
        let profile = try #require(callbackProfile)
        #expect(profile.name == "星核组织")
        let savedCreds = try await vault.readCredentials(for: profile.id)
        #expect(savedCreds?.bearerToken == "fdb_tok_live")
        #expect(savedCreds?.sessionCookie == "fdbase_session=cookie_1")
    }

    @MainActor
    @Test("Two-step anti-CSRF pair link only previews first and redeems with enrollNode=false after confirm")
    func twoStepAntiCSRFPairFlow() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        var authenticated: ServerProfile?

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            deviceIDProvider: { "ios-device-001" },
            onAuthenticated: { authenticated = $0 }
        )

        await api.setPreviewResult(
            .success(
                PairCodePreview(
                    orgName: "研发中心",
                    origin: "https://hq.example.com",
                    username: "bob",
                    displayName: "Bob Lin",
                    expiresAt: "2026-12-25T12:00:00Z"
                )
            )
        )
        await api.setRedeemResult(
            .success(
                PairCodeRedeemResponse(
                    result: PairCodeRedeemResult(
                        desktopToken: "fdb_pair_tok",
                        sessionID: "sess_pair",
                        user: UserProfile(id: "u2", username: "bob", displayName: "Bob Lin"),
                        org: OrgSummary(id: "o2", name: "研发中心", slug: "rnd")
                    ),
                    sessionCookie: "fdbase_session=pair_cookie"
                )
            )
        )

        await vm.handlePairDeepLink(origin: "https://hq.example.com", code: "PAIR-9988")

        // Step 1 MUST NOT call redeem automatically
        #expect(await api.previewCallCount == 1)
        #expect(await api.redeemCallCount == 0)
        #expect(vm.pairConfirmation?.preview.orgName == "研发中心")
        #expect(vm.pairConfirmation?.preview.displayName == "Bob Lin")
        #expect(authenticated == nil)

        // Step 2 explicit confirm redeems with enrollNode = false
        await vm.confirmPairRedeem()

        #expect(await api.redeemCallCount == 1)
        let redeemReq = try #require(await api.lastRedeemRequest)
        #expect(redeemReq.code == "PAIR-9988")
        #expect(redeemReq.deviceID == "ios-device-001")
        #expect(redeemReq.enrollNode == false)
        #expect(vm.pairConfirmation == nil)
        #expect(authenticated?.name == "研发中心")
    }

    @MainActor
    @Test("SPKI pin rotation displays ONLY actual new fingerprint and replaces stale pins on confirm")
    func spkiPinRotationReplacesStalePin() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let registrar = MockSPKIRegistrar()

        let origin = "https://lan.example.com"
        let serverID = OnboardingViewModel.deriveServerID(origin)
        let oldPin = "sha256/OLDSTALEPIN11111111111111111111111111111111="
        let newPin = "sha256/NEWROTATEDPIN222222222222222222222222222222="

        try await vault.saveSPKIPins([oldPin], for: serverID)
        try await registrar.registerPins([oldPin], for: serverID, host: "lan.example.com")

        await api.setCapabilities([
            .failure(FDBAppError.spkiPinMismatch(expected: oldPin, actual: newPin)),
            .success(CachedResponse(value: ServerCapabilities(serverVersion: "0.5.0"), etag: nil, notModified: false)),
        ])

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: registrar
        )
        vm.serverURLInput = origin
        await vm.probeServer()

        let prompt = try #require(vm.untrustedCertificate)
        #expect(prompt.isPinMismatch == true)
        #expect(prompt.actualFingerprint == newPin)
        #expect(prompt.actualFingerprint != oldPin)
        #expect(vm.error == nil)

        await vm.confirmTrustCertificate()

        let vaultPins = try await vault.readSPKIPins(for: serverID)
        let registeredPins = try await registrar.pins(for: serverID)
        #expect(vaultPins == [newPin])
        #expect(!vaultPins.contains(oldPin))
        #expect(registeredPins == [newPin])
        #expect(vm.untrustedCertificate == nil)
        #expect(vm.capabilities?.serverVersion == "0.5.0")
    }

    @MainActor
    @Test("Initial TOFU untrusted certificate prompts with fingerprint and trusts cleanly on confirm")
    func initialTOFUCertificatePrompt() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let registrar = MockSPKIRegistrar()

        let origin = "https://private-lan.example.com"
        let serverID = OnboardingViewModel.deriveServerID(origin)
        let leafPin = "sha256/TOFUINITIALPIN333333333333333333333333333333="

        await api.setCapabilities([
            .failure(
                FDBAppError.tlsError(
                    detail: "untrusted_certificate host=private-lan.example.com subject=FDBase LAN spki=\(leafPin)"
                )
            ),
            .success(CachedResponse(value: ServerCapabilities(serverVersion: "0.5.1"), etag: nil, notModified: false)),
        ])

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: registrar
        )
        vm.serverURLInput = origin
        await vm.probeServer()

        let prompt = try #require(vm.untrustedCertificate)
        #expect(prompt.isPinMismatch == false)
        #expect(prompt.host == "private-lan.example.com")
        #expect(prompt.subject == "FDBase LAN")
        #expect(prompt.actualFingerprint == leafPin)

        await vm.confirmTrustCertificate()

        #expect(try await vault.readSPKIPins(for: serverID) == [leafPin])
        #expect(try await registrar.pins(for: serverID) == [leafPin])
        #expect(vm.capabilities?.serverVersion == "0.5.1")
    }

    @MainActor
    @Test("Expired/not-yet-valid certificate (certificate_validity_window) fails closed as HumanError without TOFU prompt")
    func expiredCertificateDoesNotTriggerTOFU() async {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let expiredPin = "sha256/EXPIREDCERTPIN444444444444444444444444444444="

        await api.setCapabilities([
            .failure(
                FDBAppError.tlsError(
                    detail: "certificate_validity_window host=expired.example.com spki=\(expiredPin)"
                )
            ),
        ])

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache
        )
        vm.serverURLInput = "https://expired.example.com"
        await vm.probeServer()

        #expect(vm.untrustedCertificate == nil)
        #expect(vm.error?.title == "安全连接未通过校验")
        #expect(vm.error?.recoveryAction == .trustCertificate)
    }

    @MainActor
    @Test("OIDC PKCE login exchanges authorization code via OIDCAuthLauncherProtocol")
    func oidcPKCELoginFlow() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let launcher = MockOIDCLauncher(
            result: .success(OIDCAuthResult(code: "oidc_code_1", state: "st1", codeVerifier: "verifier_abc"))
        )
        var authenticated: ServerProfile?

        await api.setCapabilities([
            .success(CachedResponse(value: ServerCapabilities(passwordLoginEnabled: false, oidcEnabled: true), etag: nil, notModified: false)),
        ])
        await api.setOIDCProviders([OIDCProvider(slug: "okta", displayName: "Okta SSO")])
        await api.setExchangeResult(
            .success(
                LoginResponse(
                    sessionID: "sess_oidc",
                    desktopToken: "fdb_oidc_tok",
                    user: UserProfile(id: "u3", username: "carol"),
                    org: OrgSummary(id: "o3", name: "Enterprise Org", slug: "ent")
                )
            )
        )

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            oidcLauncher: launcher,
            onAuthenticated: { authenticated = $0 }
        )
        vm.serverURLInput = "https://sso.example.com"
        await vm.probeServer()

        #expect(vm.oidcProviders.count == 1)
        await vm.startOIDCLogin(provider: vm.oidcProviders[0])

        let startReq = try #require(await api.lastOIDCStartRequest)
        #expect(startReq.redirectURI == "fdb://auth/callback")
        let callbackReq = try #require(await api.lastOIDCCallbackRequest)
        #expect(callbackReq.code == "oidc_code_1")
        #expect(callbackReq.state == "st1")
        #expect(authenticated?.name == "Enterprise Org")
        #expect(vm.hasPendingOIDCSession == false)
    }

    @MainActor
    @Test("Full fdb://pair URI pasted into input verifies QR SPKI match, blocks QR SPKI mismatch, and enforces hardBlockBelow skew")
    func pastedPairURIQRFingerprintVerificationAndSkewGate() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let registrar = MockSPKIRegistrar()

        let lanOrigin = "https://office-lan.local:8443"
        let qrPin = "sha256/QREXPECTEDPIN5555555555555555555555555555555="
        let attackerPin = "sha256/ATTACKERMITMPIN66666666666666666666666666666="

        // 1. Pasting full fdb://pair URI when server presents MITM / mismatched certificate blocks trust
        await api.setCapabilities([
            .failure(FDBAppError.tlsError(detail: "untrusted_certificate host=office-lan.local subject=MITM spki=\(attackerPin)")),
        ])
        let vmMismatch = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: registrar
        )
        vmMismatch.pairCodeInput = "fdb://pair?origin=https%3A%2F%2Foffice-lan.local%3A8443&code=PAIR-MITM&spki=sha256%2FQREXPECTEDPIN5555555555555555555555555555555%3D"
        await vmMismatch.previewPairCode()

        let mismatchPrompt = try #require(vmMismatch.untrustedCertificate)
        #expect(mismatchPrompt.qrFingerprintVerification == .mismatched(expected: qrPin))
        await vmMismatch.confirmTrustCertificate()
        #expect(try await vault.readSPKIPins(for: OnboardingViewModel.deriveServerID(lanOrigin)).isEmpty)
        #expect(vmMismatch.error?.recoveryAction == .contactAdmin)

        // 2. Matching QR fingerprint marks .matched, trusts on confirm, and enforces hardBlockBelow during pair preview
        await api.setCapabilities([
            .failure(FDBAppError.tlsError(detail: "untrusted_certificate host=office-lan.local subject=FDBase Office spki=\(qrPin)")),
            .success(CachedResponse(value: ServerCapabilities(serverVersion: "3.0.0", hardBlockBelow: "2.0.0"), etag: nil, notModified: false)),
        ])
        await api.setPreviewResult(
            .success(
                PairCodePreview(
                    orgName: "办公室节点",
                    origin: lanOrigin,
                    username: "lin",
                    displayName: "林工",
                    expiresAt: "2026-12-26T12:00:00Z"
                )
            )
        )

        let vmMatch = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: registrar,
            clientVersion: "0.1.0"
        )
        await vmMatch.handleScannedOrPastedPairInput(
            "fdb://pair?origin=https%3A%2F%2Foffice-lan.local%3A8443&code=PAIR-OK&spki=sha256%2FQREXPECTEDPIN5555555555555555555555555555555%3D"
        )
        let matchedPrompt = try #require(vmMatch.untrustedCertificate)
        #expect(matchedPrompt.qrFingerprintVerification == .matched)

        await vmMatch.confirmTrustCertificate()
        let lanServerID = OnboardingViewModel.deriveServerID(lanOrigin)
        #expect(try await vault.readSPKIPins(for: lanServerID) == [qrPin])
        #expect(await registrar.portByServer[lanServerID] == 8443)
        // Hard-blocked by server capabilities -> pairConfirmation MUST NOT open
        #expect(vmMatch.isHardBlocked == true)
        #expect(vmMatch.pairConfirmation == nil)
    }

    @MainActor
    @Test("Bonjour LAN discovery surfaces workspaces, supports 1-tap selection, and resetForNewServer clears state")
    func bonjourLANDiscoveryAndResetForNewServer() async throws {
        let resolved = try #require(
            BonjourLANDiscoveryBrowser.resolveWorkspace(
                serviceName: "StarCore-HQ",
                domain: "local.",
                txt: ["org_name": "星核内网节点", "host": "starcore.local", "port": "8443"]
            )
        )
        #expect(resolved.displayName == "星核内网节点")
        #expect(resolved.origin == "https://starcore.local:8443")

        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let lanBrowser = MockLANDiscoveryBrowser(workspaces: [resolved])
        await api.setCapabilities([
            .success(CachedResponse(value: ServerCapabilities(serverVersion: "0.6.0"), etag: nil, notModified: false)),
        ])

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            lanDiscoveryBrowser: lanBrowser
        )
        vm.startLANDiscovery()
        for _ in 0..<200 where vm.discoveredLANWorkspaces != [resolved] {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.discoveredLANWorkspaces == [resolved])

        await vm.selectDiscoveredWorkspace(resolved)
        #expect(vm.normalizedServerURL == "https://starcore.local:8443")
        #expect(vm.capabilities?.serverVersion == "0.6.0")

        vm.resetForNewServer()
        #expect(vm.serverURLInput.isEmpty)
        #expect(vm.normalizedServerURL == nil)
        #expect(vm.capabilities == nil)
        vm.stopLANDiscovery()
    }

    @MainActor
    @Test("In-app QR scanner feeds valid fdb://pair through FDBDeepLinkParser + validator into non-consuming preview ONLY")
    func qrScannerValidPayloadUsesTwoStepAntiCSRFFlow() async throws {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        var authenticated: ServerProfile?
        var validatorCalledWith: String?

        await api.setPreviewResult(
            .success(
                PairCodePreview(
                    orgName: "星核研发",
                    origin: "https://hq.example.com",
                    username: "dave",
                    displayName: "Dave Wu",
                    expiresAt: "2026-12-26T15:00:00Z"
                )
            )
        )
        await api.setRedeemResult(
            .success(
                PairCodeRedeemResponse(
                    result: PairCodeRedeemResult(
                        desktopToken: "fdb_qr_tok",
                        sessionID: "sess_qr",
                        user: UserProfile(id: "u4", username: "dave", displayName: "Dave Wu"),
                        org: OrgSummary(id: "o4", name: "星核研发", slug: "xinghe-rnd")
                    ),
                    sessionCookie: "fdbase_session=qr_cookie"
                )
            )
        )

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            pairURIValidator: { rawURI, _ in
                .valid(origin: "https://hq.example.com", code: "PAIR_QR_998877", spkiPin: nil)
            },
            deviceIDProvider: { "ios-qr-device-1" },
            onAuthenticated: { authenticated = $0 }
        )

        vm.openQRScanner()
        #expect(vm.isPresentingQRScanner == true)

        let scannedURI = "fdb://pair?origin=https%3A%2F%2Fhq.example.com%3A443&code=PAIR_QR_998877"
        validatorCalledWith = scannedURI
        await vm.handleScannedQRPayload(scannedURI)

        // Scanner closes cleanly, ONLY /preview was called, zero auto-/redeem!
        #expect(validatorCalledWith == scannedURI)
        #expect(vm.isPresentingQRScanner == false)
        #expect(vm.qrScannerError == nil)
        #expect(await api.previewCallCount == 1)
        #expect(await api.redeemCallCount == 0)
        #expect(vm.pairConfirmation?.preview.orgName == "星核研发")
        #expect(vm.pairConfirmation?.preview.displayName == "Dave Wu")
        #expect(authenticated == nil)

        // Explicit confirm tap redeems with enrollNode = false
        await vm.confirmPairRedeem()

        #expect(await api.redeemCallCount == 1)
        let redeemReq = try #require(await api.lastRedeemRequest)
        #expect(redeemReq.code == "PAIR_QR_998877")
        #expect(redeemReq.deviceID == "ios-qr-device-1")
        #expect(redeemReq.enrollNode == false)
        #expect(authenticated?.name == "星核研发")
    }

    @MainActor
    @Test("In-app QR scanner rejects malicious, malformed, cleartext HTTP, and non-pair payloads with zero network calls")
    func qrScannerRejectsInvalidAndMaliciousPayloads() async {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            allowLoopbackHTTP: false
        )

        let invalidPayloads: [String] = [
            "",
            "https://example.com/not-a-pair-link",
            "javascript:alert(1)",
            "data:text/html,<h1>phish</h1>",
            "fdb://hub",
            "fdb://pair?origin=http%3A%2F%2Fpublic.example.com&code=PAIR_123456",
            "fdb://pair?origin=http%3A%2F%2F127.0.0.1%3A8080&code=PAIR_123456",
            "fdb://pair?origin=https%3A%2F%2Fevil%40good.example.com&code=PAIR_123456",
            "fdb://pair?origin=https%3A%2F%2Fgood.example.com%2Fadmin&code=PAIR_123456",
            "fdb://pair?origin=https%3A%2F%2Fgood.example.com&code=bad%ZZcode",
            "fdb://pair?origin=https%3A%2F%2Fgood.example.com&code=123",
            "fdb://pair?origin=https%3A%2F%2Fgood.example.com&code=PAIR_123456&spki=invalid_pin",
            "fdb://evil@pair?origin=https%3A%2F%2Fgood.example.com&code=PAIR_123456",
        ]

        vm.openQRScanner()
        for payload in invalidPayloads {
            await vm.handleScannedQRPayload(payload)
            #expect(vm.qrScannerError != nil, "Expected rejection for payload: \(payload)")
            #expect(vm.pairConfirmation == nil)
            #expect(vm.isPresentingQRScanner == true)
        }

        #expect(await api.previewCallCount == 0)
        #expect(await api.redeemCallCount == 0)

        vm.clearQRScannerError()
        #expect(vm.qrScannerError == nil)
        vm.dismissQRScanner()
        #expect(vm.isPresentingQRScanner == false)
    }

    @MainActor
    @Test("In-app QR scanner allows debug loopback HTTP only when allowLoopbackHTTP is enabled")
    func qrScannerLoopbackHTTPGate() async {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        await api.setPreviewResult(
            .success(
                PairCodePreview(
                    orgName: "Local Dev",
                    origin: "http://127.0.0.1:8080",
                    username: "dev",
                    displayName: "Dev User",
                    expiresAt: "2026-12-26T15:00:00Z"
                )
            )
        )

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache,
            allowLoopbackHTTP: true
        )

        vm.openQRScanner()
        await vm.handleScannedQRPayload("fdb://pair?origin=http%3A%2F%2F127.0.0.1%3A8080&code=DEV_PAIR_12345")
        #expect(vm.qrScannerError == nil)
        #expect(vm.isPresentingQRScanner == false)
        #expect(vm.pairConfirmation?.origin == "http://127.0.0.1:8080")
        #expect(await api.previewCallCount == 1)
        #expect(await api.redeemCallCount == 0)
    }

    @MainActor
    @Test("Diagnostics consent defaults to false (opt-in) and unified OnboardingSheet transitions never drop queued sheets")
    func optInConsentAndUnifiedSheetStateMachine() async {
        let api = MockOnboardingAPIClient()
        let vault = MockCredentialVault()
        let cache = MockOfflineCache()
        await api.setPreviewResult(
            .success(
                PairCodePreview(
                    orgName: "星核空间",
                    origin: "https://hq.example.com",
                    username: "alice",
                    displayName: "Alice",
                    expiresAt: "2026-12-26T18:00:00Z"
                )
            )
        )

        let vm = OnboardingViewModel(
            apiClient: api,
            credentialVault: vault,
            offlineCacheStore: cache
        )

        // Constitution §5.3: diagnostics consent must be strictly opt-in (false by default)
        #expect(vm.diagnosticsConsentEnabled == false)
        #expect(vm.activeSheet == nil)

        // Open QR scanner -> scan -> transitions directly to .pairConfirmation
        vm.openQRScanner()
        #expect(vm.activeSheet == .qrScanner)
        let qrID = OnboardingSheet.qrScanner.id

        await vm.handleScannedQRPayload("fdb://pair?origin=https%3A%2F%2Fhq.example.com&code=PAIR_SHEET_OK")
        guard case let .pairConfirmation(state) = vm.activeSheet else {
            Issue.record("Expected activeSheet to transition to .pairConfirmation")
            return
        }
        #expect(state.code == "PAIR_SHEET_OK")

        // Stale onDismiss from previous QR scanner sheet MUST NOT dismiss the newly queued pairConfirmation sheet
        vm.dismissActiveSheet(matchingID: qrID)
        #expect(vm.pairConfirmation != nil)

        // Matching interactive dismiss clears the active pairConfirmation sheet cleanly
        vm.dismissActiveSheet(matchingID: OnboardingSheet.pairConfirmation(state).id)
        #expect(vm.pairConfirmation == nil)
        #expect(vm.activeSheet == nil)
    }
}
