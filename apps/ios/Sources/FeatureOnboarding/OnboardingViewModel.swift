import CryptoKit
import FDBCore
import Foundation

public enum PairURIValidationOutcome: Sendable, Equatable, Hashable {
    case valid(origin: String, code: String, spkiPin: String?)
    case invalid(reason: String)
}

public typealias PairURIValidatorHook = @Sendable (String, Bool) -> PairURIValidationOutcome

public struct PairConfirmationState: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { "\(origin)#\(code)" }
    public let origin: String
    public let code: String
    public let preview: PairCodePreview
    public let isRedeeming: Bool

    public init(
        origin: String,
        code: String,
        preview: PairCodePreview,
        isRedeeming: Bool = false
    ) {
        self.origin = origin
        self.code = code
        self.preview = preview
        self.isRedeeming = isRedeeming
    }
}

/// Cryptographic cross-check outcome comparing a TLS certificate fingerprint against an out-of-band QR pairing code fingerprint.
public enum QRFingerprintVerification: Sendable, Equatable, Hashable {
    case none
    case matched
    case mismatched(expected: String)
}

public struct UntrustedCertificatePrompt: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { "\(host)#\(actualFingerprint)" }
    public let host: String
    public let subject: String
    /// Always holds the NEW `actual` certificate SHA-256 fingerprint — never a stale expected pin.
    public let actualFingerprint: String
    public let isPinMismatch: Bool
    public let qrFingerprintVerification: QRFingerprintVerification

    public init(
        host: String,
        subject: String,
        actualFingerprint: String,
        isPinMismatch: Bool,
        qrFingerprintVerification: QRFingerprintVerification = .none
    ) {
        self.host = host
        self.subject = subject
        self.actualFingerprint = actualFingerprint
        self.isPinMismatch = isPinMismatch
        self.qrFingerprintVerification = qrFingerprintVerification
    }
}

/// Unified modal sheet presentation state eliminating UIKit chained `.sheet` races.
public enum OnboardingSheet: Identifiable, Sendable, Equatable, Hashable {
    case qrScanner
    case pairConfirmation(PairConfirmationState)
    case untrustedCertificate(UntrustedCertificatePrompt)

    public var id: String {
        switch self {
        case .qrScanner:
            return "qr_scanner"
        case let .pairConfirmation(state):
            return "pair_\(state.id)"
        case let .untrustedCertificate(prompt):
            return "cert_\(prompt.id)"
        }
    }
}

@Observable
@MainActor
public final class OnboardingViewModel {
    public static let defaultClientVersion = "0.1.0"
    public static let defaultDeviceName = "iOS"
    public static let defaultCallbackScheme = "fdb"
    #if DEBUG
    public static let defaultAllowLoopbackHTTP = true
    #else
    public static let defaultAllowLoopbackHTTP = false
    #endif

    public var serverURLInput: String = ""
    public var normalizedServerURL: String?
    public var serverID: String?
    public var capabilities: ServerCapabilities?
    public var versionSkew: VersionSkewState?
    public var skewWarningDismissed: Bool = false
    public var oidcProviders: [OIDCProvider] = []
    public var usernameInput: String = ""
    public var passwordInput: String = ""
    public var pairCodeInput: String = ""
    public var discoveredLANWorkspaces: [DiscoveredLANWorkspace] = []
    public private(set) var expectedPairSPKI: String?

    public var isProbing: Bool = false
    public var isAuthenticating: Bool = false
    public var isPreviewingPair: Bool = false
    public var isPresentingQRScanner: Bool = false
    public var qrScannerError: HumanError?
    public var hasPendingOIDCSession: Bool = false
    public var pairConfirmation: PairConfirmationState?
    public var untrustedCertificate: UntrustedCertificatePrompt?
    public var diagnosticsConsentEnabled: Bool = false
    public var error: HumanError?

    public var activeSheet: OnboardingSheet? {
        if let prompt = untrustedCertificate {
            return .untrustedCertificate(prompt)
        }
        if let confirmation = pairConfirmation {
            return .pairConfirmation(confirmation)
        }
        if isPresentingQRScanner {
            return .qrScanner
        }
        return nil
    }

    public var isHardBlocked: Bool {
        if case .hardBlock = versionSkew {
            return true
        }
        return false
    }

    public var authenticatedProfile: ServerProfile?

    private let apiClient: any FDBAPIClientProtocol
    private let credentialVault: any CredentialVaultProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let oidcLauncher: (any OIDCAuthLauncherProtocol)?
    private let spkiPinRegistrar: (any SPKIPinRegistrarProtocol)?
    private let diagnosticsService: (any DiagnosticsServiceProtocol)?
    private let lanDiscoveryBrowser: (any LANDiscoveryBrowserProtocol)?
    private let pairURIValidator: PairURIValidatorHook?
    private let clientVersion: String
    private let allowLoopbackHTTP: Bool
    private let deviceName: String
    private let deviceIDProvider: @Sendable () -> String
    private let clockEpochMs: @Sendable () -> Int64
    private let onAuthenticated: (@MainActor (ServerProfile) -> Void)?

    @ObservationIgnored
    private var pendingRetryAfterTrust: PendingTrustRetry = .probe
    @ObservationIgnored
    private var lastRetryableAction: LastRetryableAction = .probe
    @ObservationIgnored
    private var lanDiscoveryTask: Task<Void, Never>?

    private enum PendingTrustRetry {
        case probe
        case pairPreview(origin: String, code: String)
    }

    private enum LastRetryableAction {
        case probe
        case pairPreview(origin: String?, code: String?)
    }

    public init(
        apiClient: any FDBAPIClientProtocol,
        credentialVault: any CredentialVaultProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        oidcLauncher: (any OIDCAuthLauncherProtocol)? = nil,
        spkiPinRegistrar: (any SPKIPinRegistrarProtocol)? = nil,
        diagnosticsService: (any DiagnosticsServiceProtocol)? = nil,
        lanDiscoveryBrowser: (any LANDiscoveryBrowserProtocol)? = nil,
        pairURIValidator: PairURIValidatorHook? = nil,
        clientVersion: String = OnboardingViewModel.defaultClientVersion,
        allowLoopbackHTTP: Bool = OnboardingViewModel.defaultAllowLoopbackHTTP,
        deviceName: String = OnboardingViewModel.defaultDeviceName,
        deviceIDProvider: @escaping @Sendable () -> String = { UUID().uuidString },
        clockEpochMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        onAuthenticated: (@MainActor (ServerProfile) -> Void)? = nil
    ) {
        self.apiClient = apiClient
        self.credentialVault = credentialVault
        self.offlineCacheStore = offlineCacheStore
        self.oidcLauncher = oidcLauncher
        self.spkiPinRegistrar = spkiPinRegistrar
        self.diagnosticsService = diagnosticsService
        self.lanDiscoveryBrowser = lanDiscoveryBrowser
        self.pairURIValidator = pairURIValidator
        self.clientVersion = clientVersion
        self.allowLoopbackHTTP = allowLoopbackHTTP
        self.deviceName = deviceName
        self.deviceIDProvider = deviceIDProvider
        self.clockEpochMs = clockEpochMs
        self.onAuthenticated = onAuthenticated
    }

    public func resetForNewServer() {
        serverURLInput = ""
        normalizedServerURL = nil
        serverID = nil
        capabilities = nil
        versionSkew = nil
        skewWarningDismissed = false
        oidcProviders = []
        usernameInput = ""
        passwordInput = ""
        pairCodeInput = ""
        expectedPairSPKI = nil
        pairConfirmation = nil
        untrustedCertificate = nil
        isPresentingQRScanner = false
        qrScannerError = nil
        error = nil
    }

    public func startLANDiscovery() {
        guard let lanDiscoveryBrowser, lanDiscoveryTask == nil else { return }
        let stream = lanDiscoveryBrowser.discoverWorkspaces()
        lanDiscoveryTask = Task { @MainActor [weak self] in
            for await workspaces in stream {
                if Task.isCancelled { break }
                self?.discoveredLANWorkspaces = workspaces
            }
        }
    }

    public func stopLANDiscovery() {
        lanDiscoveryTask?.cancel()
        lanDiscoveryTask = nil
    }

    public func selectDiscoveredWorkspace(_ workspace: DiscoveredLANWorkspace) async {
        serverURLInput = workspace.origin
        await probeServer()
    }

    public func presentQRScanner() {
        openQRScanner()
    }

    /// Accepts either a full `fdb://pair?...` URI (from camera QR scan or clipboard paste)
    /// or a plain one-time pair code.
    public func handleScannedOrPastedPairInput(_ rawInput: String) async {
        isPresentingQRScanner = false
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        if trimmed.lowercased().hasPrefix("fdb://") {
            guard case let .pair(origin, code, spki) = FDBDeepLinkParser.parse(trimmed) else {
                error = HumanError(
                    title: "配对链接格式不正确",
                    message: "请确认扫描或粘贴的是电脑端生成的完整工作区配对二维码。",
                    recoveryAction: .fixInput,
                    diagnostic: "invalid_pair_deep_link"
                )
                return
            }
            await handlePairDeepLink(origin: origin, code: code, spki: spki)
            return
        }

        pairCodeInput = trimmed
        await previewPairCode()
    }

    public func retryLastFailedAction() async {
        error = nil
        switch lastRetryableAction {
        case .probe:
            await probeServer()
        case let .pairPreview(origin, code):
            await previewPairCode(overrideOrigin: origin, overrideCode: code)
        }
    }

    public func dismissSkewWarning() {
        skewWarningDismissed = true
    }

    public func clearError() {
        error = nil
    }

    public func openQRScanner() {
        guard !isHardBlocked else { return }
        qrScannerError = nil
        isPresentingQRScanner = true
    }

    public func dismissQRScanner() {
        isPresentingQRScanner = false
        qrScannerError = nil
    }

    public func clearQRScannerError() {
        qrScannerError = nil
    }

    public func dismissActiveSheet(matchingID dismissedID: String) {
        guard activeSheet?.id == dismissedID else { return }
        if untrustedCertificate != nil {
            dismissTrustCertificate()
        } else if pairConfirmation != nil {
            cancelPairConfirmation()
        } else if isPresentingQRScanner {
            dismissQRScanner()
        }
    }

    /// Processes a raw QR code payload captured by the native in-app scanner:
    /// `FDBDeepLinkParser` -> `PairCodeURIValidator` -> non-consuming `/api/v1/auth/pair-codes/preview`
    /// confirmation sheet before any `/redeem` call.
    public func handleScannedQRPayload(_ rawPayload: String) async {
        guard !isHardBlocked else {
            isPresentingQRScanner = false
            return
        }

        let trimmed = rawPayload.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            qrScannerError = Self.humanErrorForRejectedQRPayload(reason: "malformedURI")
            return
        }

        // Step 1: Parse via FDBDeepLinkParser (must be a canonical `fdb://pair` link).
        guard case let .pair(parsedOrigin, parsedCode, parsedSPKI) = FDBDeepLinkParser.parse(trimmed) else {
            qrScannerError = Self.humanErrorForRejectedQRPayload(reason: "unsupportedScheme")
            return
        }

        // Step 2: Validate strictly via injected PairCodeURIValidator (or built-in parity fallback).
        let validation: PairURIValidationOutcome
        if let pairURIValidator {
            validation = pairURIValidator(trimmed, allowLoopbackHTTP)
        } else {
            validation = Self.defaultValidateScannedPairURI(trimmed, allowLoopbackHTTP: allowLoopbackHTTP)
        }

        switch validation {
        case let .invalid(reason):
            qrScannerError = Self.humanErrorForRejectedQRPayload(reason: reason)
            return

        case let .valid(validatedOrigin, validatedCode, validatedSPKI):
            guard validatedOrigin == parsedOrigin,
                  validatedCode == parsedCode,
                  validatedSPKI == parsedSPKI else {
                qrScannerError = Self.humanErrorForRejectedQRPayload(reason: "malformedURI")
                return
            }

            qrScannerError = nil
            isPresentingQRScanner = false

            // Step 3: Route into the two-step anti-CSRF flow (non-consuming /preview ONLY).
            await handlePairDeepLink(origin: validatedOrigin, code: validatedCode, spki: validatedSPKI)
        }
    }

    public func setDiagnosticsConsentEnabled(_ enabled: Bool) async {
        diagnosticsConsentEnabled = enabled
        _ = await diagnosticsService?.setOnboardingConsent(enabled: enabled)
    }

    public func probeServer() async {
        let trimmed = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("fdb://") {
            await handleScannedOrPastedPairInput(trimmed)
            return
        }

        lastRetryableAction = .probe
        guard let normalized = validateAndNormalizeOrigin(trimmed) else { return }
        let derivedID = Self.deriveServerID(normalized)

        isProbing = true
        normalizedServerURL = normalized
        serverID = derivedID
        capabilities = nil
        versionSkew = nil
        skewWarningDismissed = false
        oidcProviders = []
        untrustedCertificate = nil
        error = nil
        pendingRetryAfterTrust = .probe

        do {
            let response = try await apiClient.fetchCapabilities(baseURL: normalized, ifNoneMatch: nil)
            let caps = response.value ?? ServerCapabilities()
            let skew = VersionSkewEvaluator.evaluate(clientVersion: clientVersion, capabilities: caps)
            var providers: [OIDCProvider] = []
            if caps.oidcEnabled, case .hardBlock = skew {
                providers = []
            } else if caps.oidcEnabled {
                providers = (try? await apiClient.listOIDCProviders(baseURL: normalized)) ?? []
            }
            capabilities = caps
            versionSkew = skew
            oidcProviders = providers
            isProbing = false
            error = nil
        } catch {
            isProbing = false
            if let certPrompt = Self.extractUntrustedCertificatePrompt(
                from: error,
                origin: normalized,
                expectedPairSPKI: expectedPairSPKI
            ) {
                untrustedCertificate = certPrompt
                self.error = nil
            } else {
                self.error = HumanError.present(anyError: error)
            }
        }
    }

    public func confirmTrustCertificate() async {
        guard let prompt = untrustedCertificate, let currentServerID = serverID else { return }
        // Never allow trusting a TLS certificate that explicitly contradicts the signed QR pairing fingerprint.
        if case .mismatched = prompt.qrFingerprintVerification {
            untrustedCertificate = nil
            error = HumanError(
                title: "证书指纹与配对二维码不一致",
                message: "已阻止连接以保护账号安全，请联系管理员核实工作区证书。",
                recoveryAction: .contactAdmin,
                diagnostic: "qr_spki_mismatch_blocked"
            )
            return
        }

        let pin = prompt.actualFingerprint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pin.isEmpty else {
            untrustedCertificate = nil
            return
        }

        let updatedPins: Set<String>
        if prompt.isPinMismatch {
            // Pin rotation: replace stale pins cleanly with the newly confirmed fingerprint.
            updatedPins = [pin]
        } else {
            let existing = (try? await credentialVault.readSPKIPins(for: currentServerID)) ?? []
            updatedPins = existing.union([pin])
        }

        do {
            try await credentialVault.saveSPKIPins(updatedPins, for: currentServerID)
            if let spkiPinRegistrar {
                let explicitPort = normalizedServerURL.flatMap { URLComponents(string: $0)?.port }
                try await spkiPinRegistrar.registerPins(
                    updatedPins,
                    for: currentServerID,
                    host: prompt.host,
                    port: explicitPort
                )
            }
        } catch {
            self.error = HumanError.present(anyError: error)
            return
        }

        untrustedCertificate = nil
        error = nil

        switch pendingRetryAfterTrust {
        case .probe:
            await probeServer()
        case let .pairPreview(origin, code):
            await previewPairCode(overrideOrigin: origin, overrideCode: code)
        }
    }

    public func dismissTrustCertificate() {
        untrustedCertificate = nil
    }

    public func submitPasswordLogin() async {
        guard let origin = normalizedServerURL, let currentServerID = serverID, !isHardBlocked else {
            return
        }
        let username = usernameInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let password = passwordInput
        if username.isEmpty || password.isEmpty {
            error = HumanError(
                title: "请完善登录信息",
                message: "请输入账号和密码后再试。",
                recoveryAction: .fixInput,
                diagnostic: "empty_credentials"
            )
            return
        }

        isAuthenticating = true
        error = nil

        let endpoint = ServerEndpoint(serverID: currentServerID, baseURL: origin)
        let request = LoginRequest(
            username: username,
            password: password,
            deviceName: deviceName,
            issueDesktopToken: true
        )

        do {
            let response = try await apiClient.login(endpoint: endpoint, request: request)
            let existingPins = (try? await credentialVault.readSPKIPins(for: currentServerID)) ?? []
            try await credentialVault.saveCredentials(
                ServerCredentials(
                    bearerToken: response.desktopToken,
                    sessionCookie: response.sessionCookie,
                    sessionID: response.sessionID,
                    tokenExpiresAt: response.desktopTokenExpiresAt ?? response.expiresAt,
                    spkiPins: existingPins
                ),
                for: currentServerID
            )
            let profile = try await persistAuthenticatedServer(
                serverID: currentServerID,
                origin: origin,
                displayName: response.org?.name ?? Self.hostLabel(from: origin),
                serverVersion: capabilities?.serverVersion,
                spkiPin: existingPins.first
            )
            isAuthenticating = false
            passwordInput = ""
            error = nil
            authenticatedProfile = profile
            onAuthenticated?(profile)
        } catch {
            isAuthenticating = false
            self.error = HumanError.present(anyError: error)
        }
    }

    public func startOIDCLogin(provider: OIDCProvider) async {
        guard let origin = normalizedServerURL, let currentServerID = serverID, !isHardBlocked else {
            return
        }
        guard let oidcLauncher else {
            error = HumanError(
                title: "暂无法发起企业单点登录",
                message: "当前环境未启用系统浏览器认证，请改用账号密码或配对码登录。",
                recoveryAction: .contactAdmin,
                diagnostic: "oidc_launcher_missing"
            )
            return
        }

        isAuthenticating = true
        hasPendingOIDCSession = true
        error = nil
        defer {
            hasPendingOIDCSession = false
            isAuthenticating = false
        }

        do {
            let redirectURI = "\(Self.defaultCallbackScheme)://auth/callback"
            let startResponse = try await apiClient.startOIDCLogin(
                baseURL: origin,
                providerSlug: provider.slug,
                request: OIDCStartRequest(redirectURI: redirectURI)
            )
            guard let authorizationURL = URL(string: startResponse.authorizationURL) else {
                throw FDBAppError.unexpected(typeName: "InvalidOIDCAuthorizationURL", detail: "malformed_authorization_url")
            }
            let authResult = try await oidcLauncher.authenticate(
                authorizationURL: authorizationURL,
                expectedState: startResponse.state,
                callbackScheme: Self.defaultCallbackScheme,
                redirectURI: redirectURI
            )
            let callbackRequest = OIDCCallbackRequest(
                code: authResult.code,
                state: authResult.state ?? startResponse.state
            )
            let response = try await apiClient.completeOIDCCallback(
                baseURL: origin,
                providerSlug: provider.slug,
                request: callbackRequest
            )
            let existingPins = (try? await credentialVault.readSPKIPins(for: currentServerID)) ?? []
            try await credentialVault.saveCredentials(
                ServerCredentials(
                    bearerToken: response.desktopToken,
                    sessionCookie: response.sessionCookie,
                    sessionID: response.sessionID,
                    tokenExpiresAt: response.desktopTokenExpiresAt ?? response.expiresAt,
                    spkiPins: existingPins
                ),
                for: currentServerID
            )
            let profile = try await persistAuthenticatedServer(
                serverID: currentServerID,
                origin: origin,
                displayName: response.org?.name ?? Self.hostLabel(from: origin),
                serverVersion: capabilities?.serverVersion,
                spkiPin: existingPins.first
            )
            error = nil
            authenticatedProfile = profile
            onAuthenticated?(profile)
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction != .dismiss {
                self.error = presented
            }
        }
    }

    /// Handles an incoming `fdb://pair` deep link strictly via two-step anti-CSRF flow:
    /// validates origin & code, records out-of-band `spki` fingerprint for TOFU cross-verification
    /// (without blindly trusting it before TLS handshake), checks version skew, and calls non-consuming preview ONLY.
    public func handlePairDeepLink(origin: String, code: String, spki: String? = nil) async {
        guard let normalized = validateAndNormalizeOrigin(origin) else { return }
        let cleanCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanCode.isEmpty else {
            error = HumanError(
                title: "配对链接不完整",
                message: "缺少有效的配对码，请在电脑端重新生成二维码。",
                recoveryAction: .fixInput,
                diagnostic: "empty_pair_code"
            )
            return
        }

        let derivedID = Self.deriveServerID(normalized)
        serverURLInput = normalized
        normalizedServerURL = normalized
        serverID = derivedID
        pairCodeInput = cleanCode
        expectedPairSPKI = Self.normalizeSPKIFingerprint(spki)
        error = nil

        await previewPairCode(overrideOrigin: normalized, overrideCode: cleanCode)
    }

    /// Step 1 of two-step anti-CSRF pairing: verifies capabilities / version skew and calls
    /// non-consuming `POST /api/v1/auth/pair-codes/preview`. NEVER redeems automatically.
    public func previewPairCode(
        overrideOrigin: String? = nil,
        overrideCode: String? = nil
    ) async {
        let rawCodeCandidate = (overrideCode ?? pairCodeInput).trimmingCharacters(in: .whitespacesAndNewlines)
        if overrideCode == nil && rawCodeCandidate.lowercased().hasPrefix("fdb://") {
            await handleScannedOrPastedPairInput(rawCodeCandidate)
            return
        }

        let rawOrigin = overrideOrigin ?? normalizedServerURL ?? serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if overrideOrigin == nil && rawOrigin.lowercased().hasPrefix("fdb://") {
            await handleScannedOrPastedPairInput(rawOrigin)
            return
        }

        guard let origin = validateAndNormalizeOrigin(rawOrigin) else { return }
        let code = rawCodeCandidate
        guard !code.isEmpty else {
            error = HumanError(
                title: "请输入配对码",
                message: "请先在电脑端生成配对码或直接扫描配对二维码。",
                recoveryAction: .fixInput,
                diagnostic: "empty_pair_code"
            )
            return
        }
        if normalizedServerURL == origin && isHardBlocked {
            return
        }

        let derivedID = Self.deriveServerID(origin)
        let originChanged = normalizedServerURL != origin
        normalizedServerURL = origin
        serverID = derivedID
        if originChanged && overrideOrigin == nil {
            expectedPairSPKI = nil
        }
        isPreviewingPair = true
        error = nil
        lastRetryableAction = .pairPreview(origin: origin, code: code)
        pendingRetryAfterTrust = .pairPreview(origin: origin, code: code)

        do {
            // Check server capabilities & version skew before presenting pair confirmation so
            // `hardBlockBelow` and `serverVersion` are always enforced on direct QR / pair flows.
            if capabilities == nil || originChanged {
                do {
                    let capResp = try await apiClient.fetchCapabilities(baseURL: origin, ifNoneMatch: nil)
                    let caps = capResp.value ?? ServerCapabilities()
                    let skew = VersionSkewEvaluator.evaluate(clientVersion: clientVersion, capabilities: caps)
                    capabilities = caps
                    versionSkew = skew
                    if case .hardBlock = skew {
                        isPreviewingPair = false
                        pairConfirmation = nil
                        return
                    }
                } catch {
                    if Self.extractUntrustedCertificatePrompt(
                        from: error,
                        origin: origin,
                        expectedPairSPKI: expectedPairSPKI
                    ) != nil {
                        throw error
                    }
                }
            }

            let preview = try await apiClient.previewPairCode(baseURL: origin, code: code)
            isPreviewingPair = false
            pairConfirmation = PairConfirmationState(
                origin: origin,
                code: code,
                preview: preview,
                isRedeeming: false
            )
            error = nil
        } catch {
            isPreviewingPair = false
            if let certPrompt = Self.extractUntrustedCertificatePrompt(
                from: error,
                origin: origin,
                expectedPairSPKI: expectedPairSPKI
            ) {
                untrustedCertificate = certPrompt
                self.error = nil
            } else {
                self.error = HumanError.present(anyError: error)
            }
        }
    }

    /// Step 2 of two-step anti-CSRF pairing: invoked ONLY after explicit user tap on「确认连接」.
    /// Enforces `enrollNode = false` for mobile clients.
    public func confirmPairRedeem() async {
        guard let confirmation = pairConfirmation, !confirmation.isRedeeming else { return }
        let targetServerID = Self.deriveServerID(confirmation.origin)
        pairConfirmation = PairConfirmationState(
            origin: confirmation.origin,
            code: confirmation.code,
            preview: confirmation.preview,
            isRedeeming: true
        )
        error = nil

        let request = PairCodeRedeemRequest(
            code: confirmation.code,
            deviceID: deviceIDProvider(),
            deviceName: deviceName,
            enrollNode: false
        )

        do {
            let redeemed = try await apiClient.redeemPairCode(baseURL: confirmation.origin, request: request)
            let existingPins = (try? await credentialVault.readSPKIPins(for: targetServerID)) ?? []
            try await credentialVault.saveCredentials(
                ServerCredentials(
                    bearerToken: redeemed.result.desktopToken,
                    sessionCookie: redeemed.sessionCookie,
                    sessionID: redeemed.result.sessionID,
                    tokenExpiresAt: redeemed.result.desktopTokenExpiresAt,
                    spkiPins: existingPins
                ),
                for: targetServerID
            )
            let fallbackOrg = confirmation.preview.orgName.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = redeemed.result.org?.name
                ?? (fallbackOrg.isEmpty ? Self.hostLabel(from: confirmation.origin) : fallbackOrg)
            let profile = try await persistAuthenticatedServer(
                serverID: targetServerID,
                origin: confirmation.origin,
                displayName: resolvedName,
                serverVersion: capabilities?.serverVersion,
                spkiPin: existingPins.first
            )
            pairConfirmation = nil
            pairCodeInput = ""
            expectedPairSPKI = nil
            error = nil
            authenticatedProfile = profile
            onAuthenticated?(profile)
        } catch {
            pairConfirmation = nil
            self.error = HumanError.present(anyError: error)
        }
    }

    public func cancelPairConfirmation() {
        pairConfirmation = nil
    }

    public static func deriveServerID(_ normalizedOrigin: String) -> String {
        let digest = SHA256.hash(data: Data(normalizedOrigin.lowercased().utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "srv_\(hex.prefix(16))"
    }

    public static func normalizeSPKIFingerprint(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        if trimmed.lowercased().hasPrefix("sha256/") {
            let body = String(trimmed.dropFirst(7))
            return body.isEmpty ? nil : "sha256/\(body)"
        }
        return "sha256/\(trimmed)"
    }

    public static func extractUntrustedCertificatePrompt(
        from error: any Error,
        origin: String,
        expectedPairSPKI: String? = nil
    ) -> UntrustedCertificatePrompt? {
        let normalizedExpected = normalizeSPKIFingerprint(expectedPairSPKI)
        func verificationState(for actualPin: String) -> QRFingerprintVerification {
            guard let normalizedExpected else { return .none }
            return normalizedExpected == actualPin
                ? .matched
                : .mismatched(expected: normalizedExpected)
        }

        if let appError = error as? FDBAppError {
            switch appError {
            case let .spkiPinMismatch(_, actual):
                guard let actualPin = actual?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !actualPin.isEmpty else {
                    return nil
                }
                let host = hostLabel(from: origin)
                return UntrustedCertificatePrompt(
                    host: host,
                    subject: host,
                    actualFingerprint: actualPin,
                    isPinMismatch: true,
                    qrFingerprintVerification: verificationState(for: actualPin)
                )

            case let .tlsError(detail):
                // Only prompt TOFU for genuinely untrusted certificates; expired/not-yet-valid
                // (`certificate_validity_window`), empty chain, or invalid DER MUST fail closed.
                guard let detail, detail.hasPrefix("untrusted_certificate ") else { return nil }
                guard let extractedPin = extractRegexGroup(
                    in: detail,
                    pattern: #"sha256/[A-Za-z0-9+/=]{20,64}"#,
                    groupIndex: 0
                ) else {
                    return nil
                }
                let host = extractRegexGroup(in: detail, pattern: #"host=([^\s]+)"#, groupIndex: 1)
                    ?? hostLabel(from: origin)
                let subject = extractRegexGroup(in: detail, pattern: #"subject=(.+?)\s+spki="#, groupIndex: 1)
                    ?? host
                return UntrustedCertificatePrompt(
                    host: host,
                    subject: subject,
                    actualFingerprint: extractedPin,
                    isPinMismatch: false,
                    qrFingerprintVerification: verificationState(for: extractedPin)
                )

            default:
                return nil
            }
        }
        return nil
    }

    // MARK: - Private Helpers

    private func persistAuthenticatedServer(
        serverID: String,
        origin: String,
        displayName: String,
        serverVersion: String?,
        spkiPin: String?
    ) async throws -> ServerProfile {
        let now = clockEpochMs()
        let trimmedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let profile = ServerProfile(
            id: serverID,
            name: trimmedName.isEmpty ? Self.hostLabel(from: origin) : trimmedName,
            baseURL: origin,
            spkiPinSHA256: spkiPin,
            addedAtEpochMs: now,
            lastConnectedAtEpochMs: now,
            serverVersion: serverVersion,
            isActive: true
        )
        try await offlineCacheStore.upsertServerProfile(profile)
        try await offlineCacheStore.setActiveServer(serverID: serverID)
        _ = await diagnosticsService?.setOnboardingConsent(enabled: diagnosticsConsentEnabled)
        return profile
    }

    private func validateAndNormalizeOrigin(_ rawInput: String) -> String? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            error = HumanError(
                title: "请输入工作区地址",
                message: "填写团队提供的工作区网址后再试。",
                recoveryAction: .fixInput,
                diagnostic: "empty_origin"
            )
            return nil
        }

        let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let normalized = FDBDeepLinkParser.normalizePairOrigin(candidate) else {
            let message: String
            if candidate.lowercased().hasPrefix("http://") {
                message = "请使用加密连接地址，确保账号与资料传输安全。"
            } else if candidate.contains("@") {
                message = "地址格式包含不支持的身份前缀，请核对后重新输入。"
            } else {
                message = "无法识别该工作区地址，请核对拼写后重试。"
            }
            error = HumanError(
                title: "工作区地址格式不正确",
                message: message,
                recoveryAction: .fixInput,
                diagnostic: "invalid_origin"
            )
            return nil
        }

        if !allowLoopbackHTTP && normalized.lowercased().hasPrefix("http://") {
            error = HumanError(
                title: "工作区地址格式不正确",
                message: "请使用加密连接地址，确保账号与资料传输安全。",
                recoveryAction: .fixInput,
                diagnostic: "http_not_allowed"
            )
            return nil
        }

        return normalized
    }

    private static func hostOnly(from origin: String) -> String? {
        URLComponents(string: origin)?.host?.lowercased()
    }

    private static func hostLabel(from origin: String) -> String {
        if let host = hostOnly(from: origin), !host.isEmpty {
            return host
        }
        return origin
    }

    private static func defaultValidateScannedPairURI(
        _ rawURI: String,
        allowLoopbackHTTP: Bool
    ) -> PairURIValidationOutcome {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 4096,
              !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return .invalid(reason: "malformedURI")
        }

        guard let schemeRange = trimmed.range(of: "://") else {
            return .invalid(reason: "malformedURI")
        }
        let scheme = trimmed[..<schemeRange.lowerBound].lowercased()
        guard scheme == "fdb" else {
            return .invalid(reason: "unsupportedScheme")
        }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let withoutFragment = afterScheme.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? afterScheme
        let queryParts = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let authorityAndPath = String(queryParts[0])
        if authorityAndPath.contains("@") {
            return .invalid(reason: "userinfoNotAllowed")
        }

        guard case let .pair(origin, code, spki) = FDBDeepLinkParser.parse(trimmed) else {
            return .invalid(reason: "malformedURI")
        }

        if !allowLoopbackHTTP && origin.lowercased().hasPrefix("http://") {
            return .invalid(reason: "insecureOriginScheme")
        }

        guard isValidPairCodeFormat(code) else {
            return .invalid(reason: "invalidCodeFormat")
        }

        if let spki {
            guard isValidSPKIPinFormat(spki) else {
                return .invalid(reason: "invalidSPKIPin")
            }
        }

        return .valid(origin: origin, code: code, spkiPin: spki)
    }

    private static func isValidPairCodeFormat(_ code: String) -> Bool {
        guard (6...256).contains(code.count) else { return false }
        for scalar in code.unicodeScalars {
            let v = scalar.value
            let isUpper = (0x41...0x5A).contains(v)
            let isLower = (0x61...0x7A).contains(v)
            let isDigit = (0x30...0x39).contains(v)
            let isAllowedPunct = v == 0x2E || v == 0x5F || v == 0x7E || v == 0x2D
            if !(isUpper || isLower || isDigit || isAllowedPunct) {
                return false
            }
        }
        return true
    }

    private static func isValidSPKIPinFormat(_ pin: String) -> Bool {
        let trimmed = pin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("sha256/") else { return false }
        let b64 = String(trimmed.dropFirst("sha256/".count))
        guard b64.count == 44, b64.hasSuffix("=") else { return false }
        guard let decoded = Data(base64Encoded: b64), decoded.count == 32 else { return false }
        return true
    }

    private static func humanErrorForRejectedQRPayload(reason: String) -> HumanError {
        let message: String
        switch reason {
        case "insecureOriginScheme":
            message = "该配对二维码使用了不安全的连接方式，请在电脑端通过加密地址重新生成。"
        case "userinfoNotAllowed", "originHasPathOrQuery", "invalidOriginHost", "invalidOriginPort":
            message = "配对二维码中的工作区地址格式无效，请确认来源后重新生成。"
        case "missingCode", "invalidCodeFormat":
            message = "配对二维码缺少有效的一次性配对码，请在电脑端刷新二维码后再试。"
        case "invalidSPKIPin":
            message = "配对二维码中的安全证书指纹格式无效，请在电脑端重新生成。"
        default:
            message = "请扫描电脑端 FDBase 显示的工作区配对二维码。"
        }
        return HumanError(
            title: "无法识别该配对二维码",
            message: message,
            recoveryAction: .retry,
            diagnostic: "qr_pair_uri_rejected:\(reason)",
            isRetryable: true
        )
    }

    private static func extractRegexGroup(in text: String, pattern: String, groupIndex: Int) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, range: range),
              groupIndex < match.numberOfRanges,
              let swiftRange = Range(match.range(at: groupIndex), in: text) else {
            return nil
        }
        let value = String(text[swiftRange]).trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
