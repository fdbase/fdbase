import CryptoKit
import FDBCore
import Foundation
import os
import Security

#if canImport(AuthenticationServices)
import AuthenticationServices
#endif

#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Ephemeral RFC 7636 S256 PKCE + CSRF state session for enterprise OIDC login.
public struct OIDCPKCESession: Sendable, Equatable, Hashable, CustomStringConvertible {
    public let providerSlug: String
    public let state: String
    public let codeVerifier: String
    public let codeChallenge: String
    public let codeChallengeMethod: String
    public let createdAt: Date

    public init(
        providerSlug: String,
        state: String,
        codeVerifier: String,
        codeChallenge: String,
        codeChallengeMethod: String = "S256",
        createdAt: Date = Date()
    ) {
        self.providerSlug = providerSlug
        self.state = state
        self.codeVerifier = codeVerifier
        self.codeChallenge = codeChallenge
        self.codeChallengeMethod = codeChallengeMethod
        self.createdAt = createdAt
    }

    public var description: String {
        "OIDCPKCESession(providerSlug=\(providerSlug), state=[REDACTED], codeVerifier=[REDACTED], method=\(codeChallengeMethod))"
    }
}

public enum OIDCCallbackVerification: Sendable, Equatable, Hashable {
    case verified(OIDCAuthResult)
    case stateMismatch
    case sessionExpired
    case missingAuthorizationCode
    case malformedCallback
    case providerError(error: String, description: String?)
}

public enum OIDCAuthenticatorError: Error, Sendable, Equatable, Hashable {
    case invalidEntropyLength
    case randomGenerationFailed(Int32)
    case invalidCodeVerifier
    case invalidProviderSlug
    case invalidOrigin(PairURIRejectionReason)
    case invalidCallbackScheme
    case malformedAuthorizationURL
    case userCancelled
    case sessionFailed(String)
    case verificationFailed(OIDCCallbackVerification)
}

/// Pure RFC 7636 S256 PKCE generator, authorization URL builder, and strict CSRF callback
/// verifier. Rejects malformed percent-encoding (`%ZZ`), mismatched callback scheme/host/path,
/// mismatched state, and expired sessions.
public struct OIDCPKCECoordinator: Sendable {
    public static let defaultVerifierEntropyBytes = 64
    public static let defaultStateEntropyBytes = 32
    public static let defaultMaxSessionAgeSeconds: TimeInterval = 600
    public static let defaultRedirectURI = "fdb://auth/callback"

    public init() {}

    public func generateCodeVerifier(entropyBytes: Int = defaultVerifierEntropyBytes) throws -> String {
        guard (32...96).contains(entropyBytes) else {
            throw OIDCAuthenticatorError.invalidEntropyLength
        }
        let bytes = try Self.randomBytes(count: entropyBytes)
        return Self.base64URLEncodeNoPadding(bytes)
    }

    public func generateState(entropyBytes: Int = defaultStateEntropyBytes) throws -> String {
        guard entropyBytes >= 16 else {
            throw OIDCAuthenticatorError.invalidEntropyLength
        }
        let bytes = try Self.randomBytes(count: entropyBytes)
        return Self.base64URLEncodeNoPadding(bytes)
    }

    public func computeS256CodeChallenge(codeVerifier: String) throws -> String {
        guard (43...128).contains(codeVerifier.count),
              let asciiData = codeVerifier.data(using: .ascii) else {
            throw OIDCAuthenticatorError.invalidCodeVerifier
        }
        let digest = SHA256.hash(data: asciiData)
        return Self.base64URLEncodeNoPadding(Data(digest))
    }

    public func createSession(providerSlug: String, now: Date = Date()) throws -> OIDCPKCESession {
        let cleaned = providerSlug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isSafeSlug(cleaned) else {
            throw OIDCAuthenticatorError.invalidProviderSlug
        }
        let verifier = try generateCodeVerifier()
        let challenge = try computeS256CodeChallenge(codeVerifier: verifier)
        let state = try generateState()
        return OIDCPKCESession(
            providerSlug: cleaned,
            state: state,
            codeVerifier: verifier,
            codeChallenge: challenge,
            codeChallengeMethod: "S256",
            createdAt: now
        )
    }

    public func buildStartEndpointURL(
        baseURL: String,
        providerSlug: String,
        allowDebugLoopbackHTTP: Bool = false
    ) throws -> URL {
        let normalizedOrigin: String
        switch PairCodeURIValidator.validateOrigin(baseURL, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP) {
        case let .valid(origin):
            normalizedOrigin = origin
        case let .invalid(reason):
            throw OIDCAuthenticatorError.invalidOrigin(reason)
        }

        let cleanedSlug = providerSlug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isSafeSlug(cleanedSlug) else {
            throw OIDCAuthenticatorError.invalidProviderSlug
        }

        guard let url = URL(string: "\(normalizedOrigin)/api/v1/auth/oidc/\(cleanedSlug)/start") else {
            throw OIDCAuthenticatorError.malformedAuthorizationURL
        }
        return url
    }

    public func validateAuthorizationURL(
        _ rawURL: String,
        allowDebugLoopbackHTTP: Bool = false
    ) throws -> URL {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }),
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host,
              !host.isEmpty else {
            throw OIDCAuthenticatorError.malformedAuthorizationURL
        }
        if url.user != nil || url.password != nil {
            throw OIDCAuthenticatorError.invalidOrigin(.userinfoNotAllowed)
        }
        if scheme == "https" {
            return url
        }
        if scheme == "http", allowDebugLoopbackHTTP {
            let lowerHost = host.lowercased()
            if lowerHost == "localhost" || lowerHost == "127.0.0.1" || lowerHost == "::1" || lowerHost == "[::1]" {
                return url
            }
        }
        throw OIDCAuthenticatorError.invalidOrigin(.insecureOriginScheme)
    }

    public func buildAuthorizationURL(
        baseURL: String,
        redirectURI: String,
        session: OIDCPKCESession,
        allowDebugLoopbackHTTP: Bool = false
    ) throws -> URL {
        let startURL = try buildStartEndpointURL(
            baseURL: baseURL,
            providerSlug: session.providerSlug,
            allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
        )
        var components = URLComponents(url: startURL, resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "state", value: session.state),
            URLQueryItem(name: "code_challenge", value: session.codeChallenge),
            URLQueryItem(name: "code_challenge_method", value: session.codeChallengeMethod),
        ]
        guard let url = components?.url else {
            throw OIDCAuthenticatorError.malformedAuthorizationURL
        }
        return url
    }

    public func verifyCallback(
        expectedState: String,
        createdAt: Date = Date(),
        callbackURL: String,
        expectedRedirectURI: String = defaultRedirectURI,
        codeVerifier: String = "",
        now: Date = Date(),
        maxSessionAgeSeconds: TimeInterval = defaultMaxSessionAgeSeconds
    ) -> OIDCCallbackVerification {
        let syntheticSession = OIDCPKCESession(
            providerSlug: "oidc",
            state: expectedState,
            codeVerifier: codeVerifier,
            codeChallenge: "",
            createdAt: createdAt
        )
        return verifyCallback(
            expectedSession: syntheticSession,
            callbackURL: callbackURL,
            expectedRedirectURI: expectedRedirectURI,
            now: now,
            maxSessionAgeSeconds: maxSessionAgeSeconds
        )
    }

    public func verifyCallback(
        expectedSession: OIDCPKCESession,
        callbackURL: String,
        expectedRedirectURI: String = defaultRedirectURI,
        now: Date = Date(),
        maxSessionAgeSeconds: TimeInterval = defaultMaxSessionAgeSeconds
    ) -> OIDCCallbackVerification {
        if now.timeIntervalSince(expectedSession.createdAt) > maxSessionAgeSeconds {
            return .sessionExpired
        }

        let trimmed = callbackURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let expectedTarget = Self.parseCallbackTarget(expectedRedirectURI),
              let actualTarget = Self.parseCallbackTarget(trimmed),
              actualTarget.scheme == expectedTarget.scheme,
              actualTarget.host == expectedTarget.host,
              actualTarget.path == expectedTarget.path else {
            return .malformedCallback
        }

        guard let params = Self.parseStrictQuery(actualTarget.rawQuery) else {
            return .malformedCallback
        }

        guard let returnedState = params["state"],
              Self.constantTimeEquals(expectedSession.state, returnedState) else {
            return .stateMismatch
        }

        if let error = params["error"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !error.isEmpty {
            return .providerError(error: error, description: params["error_description"])
        }

        guard let code = params["code"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !code.isEmpty else {
            return .missingAuthorizationCode
        }

        return .verified(
            OIDCAuthResult(
                code: code,
                state: returnedState,
                codeVerifier: expectedSession.codeVerifier
            )
        )
    }

    private struct ParsedCallbackTarget {
        let scheme: String
        let host: String
        let path: String
        let rawQuery: String?
    }

    private static func parseCallbackTarget(_ rawURL: String) -> ParsedCallbackTarget? {
        guard !rawURL.isEmpty,
              !rawURL.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }),
              let schemeRange = rawURL.range(of: "://") else {
            return nil
        }
        let scheme = rawURL[..<schemeRange.lowerBound].lowercased()
        guard !scheme.isEmpty else { return nil }

        let afterScheme = String(rawURL[schemeRange.upperBound...])
        let withoutFragment = afterScheme
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
            .first
            .map(String.init) ?? afterScheme
        let queryParts = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let authorityAndPath = String(queryParts[0])
        if authorityAndPath.contains("@") || authorityAndPath.contains("\\") {
            return nil
        }

        let slashIndex = authorityAndPath.firstIndex(of: "/")
        let rawAuthority = slashIndex.map { String(authorityAndPath[..<$0]) } ?? authorityAndPath
        let rawPath = slashIndex.map { String(authorityAndPath[$0...]) } ?? ""

        guard let decodedAuthority = FDBDeepLinkParser.safePercentDecode(rawAuthority)?.lowercased(),
              !decodedAuthority.isEmpty,
              let decodedPath = FDBDeepLinkParser.safePercentDecode(rawPath) else {
            return nil
        }

        var normalizedPath = decodedPath
        while normalizedPath.count > 1 && normalizedPath.hasSuffix("/") {
            normalizedPath.removeLast()
        }
        if normalizedPath.contains("..") {
            return nil
        }

        let rawQuery: String? = queryParts.count > 1 ? String(queryParts[1]) : nil
        return ParsedCallbackTarget(
            scheme: scheme,
            host: decodedAuthority,
            path: normalizedPath,
            rawQuery: rawQuery
        )
    }

    private static func randomBytes(count: Int) throws -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        guard status == errSecSuccess else {
            throw OIDCAuthenticatorError.randomGenerationFailed(status)
        }
        return Data(bytes)
    }

    private static func base64URLEncodeNoPadding(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func parseStrictQuery(_ rawQuery: String?) -> [String: String]? {
        guard let rawQuery, !rawQuery.isEmpty else { return [:] }
        var map: [String: String] = [:]
        for pair in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let key = FDBDeepLinkParser.safePercentDecode(String(parts[0])) else {
                return nil
            }
            let rawValue = parts.count > 1 ? String(parts[1]) : ""
            guard let value = FDBDeepLinkParser.safePercentDecode(rawValue) else {
                return nil
            }
            map[key] = value
        }
        return map
    }

    private static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for idx in 0..<a.count {
            diff |= a[idx] ^ b[idx]
        }
        return diff == 0
    }

    private static func isSafeSlug(_ slug: String) -> Bool {
        guard (1...64).contains(slug.count) else { return false }
        for (idx, scalar) in slug.unicodeScalars.enumerated() {
            let v = scalar.value
            let isAlnum = (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) || (0x30...0x39).contains(v)
            let isSep = v == 0x2D || v == 0x5F // - _
            if idx == 0 {
                if !isAlnum { return false }
            } else if !(isAlnum || isSep) {
                return false
            }
        }
        return true
    }
}

/// System browser OIDC PKCE authenticator using Apple's `ASWebAuthenticationSession`
/// (zero `WKWebView` credential interception) with single-flight concurrency guard.
public final class OIDCAuthenticator: OIDCAuthLauncherProtocol, Sendable {
    public typealias WebAuthSessionLauncher = @Sendable (URL, String) async throws -> URL

    private let coordinator: OIDCPKCECoordinator
    private let allowDebugLoopbackHTTP: Bool
    private let maxSessionAgeSeconds: TimeInterval
    private let prefersEphemeralSession: Bool
    private let launcher: WebAuthSessionLauncher?
    private let inFlightLock = OSAllocatedUnfairLock<Bool>(initialState: false)

    public init(
        coordinator: OIDCPKCECoordinator = OIDCPKCECoordinator(),
        allowDebugLoopbackHTTP: Bool = false,
        maxSessionAgeSeconds: TimeInterval = OIDCPKCECoordinator.defaultMaxSessionAgeSeconds,
        prefersEphemeralSession: Bool = false,
        launcher: WebAuthSessionLauncher? = nil
    ) {
        self.coordinator = coordinator
        self.allowDebugLoopbackHTTP = allowDebugLoopbackHTTP
        self.maxSessionAgeSeconds = maxSessionAgeSeconds
        self.prefersEphemeralSession = prefersEphemeralSession
        self.launcher = launcher
    }

    public var isAuthenticationInFlight: Bool {
        inFlightLock.withLock { $0 }
    }

    public func authenticate(
        authorizationURL: URL,
        expectedState: String,
        callbackScheme: String,
        redirectURI: String = OIDCPKCECoordinator.defaultRedirectURI
    ) async throws -> OIDCAuthResult {
        let cleanScheme = callbackScheme.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanScheme.isEmpty,
              !cleanScheme.contains(":"),
              !cleanScheme.contains("/") else {
            throw OIDCAuthenticatorError.invalidCallbackScheme
        }

        let validatedURL = try coordinator.validateAuthorizationURL(
            authorizationURL.absoluteString,
            allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
        )

        let acquired = inFlightLock.withLock { active -> Bool in
            if active {
                return false
            }
            active = true
            return true
        }
        guard acquired else {
            throw OIDCAuthenticatorError.sessionFailed("oidc_session_already_in_progress")
        }
        defer {
            inFlightLock.withLock { $0 = false }
        }

        let startedAt = Date()
        let callbackURL: URL
        if let launcher {
            callbackURL = try await launcher(validatedURL, cleanScheme)
        } else {
            callbackURL = try await launchSystemSession(url: validatedURL, callbackScheme: cleanScheme)
        }

        let verification = coordinator.verifyCallback(
            expectedState: expectedState,
            createdAt: startedAt,
            callbackURL: callbackURL.absoluteString,
            expectedRedirectURI: redirectURI,
            maxSessionAgeSeconds: maxSessionAgeSeconds
        )

        switch verification {
        case let .verified(result):
            return result
        default:
            throw OIDCAuthenticatorError.verificationFailed(verification)
        }
    }

    public func authenticate(
        baseURL: String,
        providerSlug: String,
        callbackScheme: String
    ) async throws -> OIDCAuthResult {
        let cleanScheme = callbackScheme.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanScheme.isEmpty,
              !cleanScheme.contains(":"),
              !cleanScheme.contains("/") else {
            throw OIDCAuthenticatorError.invalidCallbackScheme
        }

        let acquired = inFlightLock.withLock { active -> Bool in
            if active {
                return false
            }
            active = true
            return true
        }
        guard acquired else {
            throw OIDCAuthenticatorError.sessionFailed("oidc_session_already_in_progress")
        }
        defer {
            inFlightLock.withLock { $0 = false }
        }

        let session = try coordinator.createSession(providerSlug: providerSlug)
        let redirectURI = "\(cleanScheme)://auth/callback"
        let authURL = try coordinator.buildAuthorizationURL(
            baseURL: baseURL,
            redirectURI: redirectURI,
            session: session,
            allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
        )

        let callbackURL: URL
        if let launcher {
            callbackURL = try await launcher(authURL, cleanScheme)
        } else {
            callbackURL = try await launchSystemSession(url: authURL, callbackScheme: cleanScheme)
        }

        let verification = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: callbackURL.absoluteString,
            expectedRedirectURI: redirectURI,
            maxSessionAgeSeconds: maxSessionAgeSeconds
        )

        switch verification {
        case let .verified(result):
            return result
        default:
            throw OIDCAuthenticatorError.verificationFailed(verification)
        }
    }

    private func launchSystemSession(url: URL, callbackScheme: String) async throws -> URL {
        #if canImport(AuthenticationServices)
        return try await launchOnMainActor(
            url: url,
            callbackScheme: callbackScheme,
            prefersEphemeralSession: prefersEphemeralSession
        )
        #else
        throw OIDCAuthenticatorError.sessionFailed("AuthenticationServices unavailable on this platform")
        #endif
    }

    #if canImport(AuthenticationServices)
    @MainActor
    private func launchOnMainActor(
        url: URL,
        callbackScheme: String,
        prefersEphemeralSession: Bool
    ) async throws -> URL {
        if Task.isCancelled {
            throw OIDCAuthenticatorError.userCancelled
        }
        let holder = ActiveWebAuthSessionHolder()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                holder.start(
                    url: url,
                    callbackScheme: callbackScheme,
                    prefersEphemeralSession: prefersEphemeralSession,
                    continuation: continuation
                )
            }
        } onCancel: {
            Task { @MainActor in
                holder.cancel()
            }
        }
    }
    #endif
}

#if canImport(AuthenticationServices)
@MainActor
private final class ActiveWebAuthSessionHolder {
    private var session: ASWebAuthenticationSession?
    private var anchorProvider: DefaultPresentationAnchorProvider?
    private var continuation: CheckedContinuation<URL, any Error>?
    private var hasResumed = false

    func start(
        url: URL,
        callbackScheme: String,
        prefersEphemeralSession: Bool,
        continuation: CheckedContinuation<URL, any Error>
    ) {
        if hasResumed || Task.isCancelled {
            hasResumed = true
            continuation.resume(throwing: OIDCAuthenticatorError.userCancelled)
            return
        }
        self.continuation = continuation
        let provider = DefaultPresentationAnchorProvider()
        self.anchorProvider = provider

        let authSession = ASWebAuthenticationSession(
            url: url,
            callbackURLScheme: callbackScheme
        ) { [weak self] callbackURL, error in
            Task { @MainActor [weak self] in
                self?.handleCompletion(callbackURL: callbackURL, error: error)
            }
        }
        authSession.presentationContextProvider = provider
        authSession.prefersEphemeralWebBrowserSession = prefersEphemeralSession
        self.session = authSession

        if !authSession.start() {
            finish(
                with: .failure(
                    OIDCAuthenticatorError.sessionFailed("ASWebAuthenticationSession.start returned false")
                )
            )
        }
    }

    func cancel() {
        session?.cancel()
        finish(with: .failure(OIDCAuthenticatorError.userCancelled))
    }

    private func handleCompletion(callbackURL: URL?, error: (any Error)?) {
        if let error {
            if let authError = error as? ASWebAuthenticationSessionError {
                if authError.code == .canceledLogin {
                    finish(with: .failure(OIDCAuthenticatorError.userCancelled))
                } else {
                    finish(
                        with: .failure(
                            OIDCAuthenticatorError.sessionFailed(
                                "ASWebAuthenticationSessionError(code=\(authError.code.rawValue))"
                            )
                        )
                    )
                }
            } else {
                let nsError = error as NSError
                finish(
                    with: .failure(
                        OIDCAuthenticatorError.sessionFailed(
                            "\(type(of: error))(domain=\(nsError.domain),code=\(nsError.code))"
                        )
                    )
                )
            }
            return
        }
        guard let callbackURL else {
            finish(with: .failure(OIDCAuthenticatorError.verificationFailed(.malformedCallback)))
            return
        }
        finish(with: .success(callbackURL))
    }

    private func finish(with result: Result<URL, any Error>) {
        guard !hasResumed else { return }
        hasResumed = true
        let activeContinuation = continuation
        continuation = nil
        session = nil
        anchorProvider = nil
        activeContinuation?.resume(with: result)
    }
}

@MainActor
private final class DefaultPresentationAnchorProvider: NSObject, ASWebAuthenticationPresentationContextProviding {
    #if canImport(UIKit)
    private var retainedFallbackWindow: UIWindow?
    #endif

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        #if canImport(UIKit)
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        // 1. Prefer foregroundActive key window or visible window
        let activeScenes = scenes.filter { $0.activationState == .foregroundActive }
        if let keyWin = activeScenes.flatMap(\.windows).first(where: { $0.isKeyWindow && !$0.isHidden }) {
            return keyWin
        }
        if let visibleActive = activeScenes.flatMap(\.windows).first(where: { !$0.isHidden }) {
            return visibleActive
        }
        // 2. Support iPad Split View / Stage Manager / modal transitions (.foregroundInactive)
        let inactiveScenes = scenes.filter { $0.activationState == .foregroundInactive }
        if let inactiveKey = inactiveScenes.flatMap(\.windows).first(where: { $0.isKeyWindow && !$0.isHidden }) {
            return inactiveKey
        }
        if let visibleInactive = inactiveScenes.flatMap(\.windows).first(where: { !$0.isHidden }) {
            return visibleInactive
        }
        // 3. Fallback to any existing window on a connected scene
        if let anyWindow = scenes.flatMap(\.windows).first {
            return anyWindow
        }
        // 4. Retain fallback scene-bound UIWindow for the lifetime of the session
        if let targetScene = activeScenes.first ?? inactiveScenes.first ?? scenes.first {
            if let existing = retainedFallbackWindow, existing.windowScene === targetScene {
                return existing
            }
            let created = UIWindow(windowScene: targetScene)
            retainedFallbackWindow = created
            return created
        }
        return ASPresentationAnchor()
        #elseif canImport(AppKit)
        return NSApplication.shared.keyWindow ?? NSApplication.shared.windows.first ?? ASPresentationAnchor()
        #else
        return ASPresentationAnchor()
        #endif
    }
}
#endif
