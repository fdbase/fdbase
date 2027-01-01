import Foundation

// MARK: - Logging & Biometrics & SPKI Supporting Types

public enum SafeLogLevel: String, Sendable, Equatable, Hashable {
    case debug
    case info
    case notice
    case warning
    case error
}

public enum BiometricCapability: String, Sendable, Equatable, Hashable {
    case none
    case faceID
    case touchID
    case opticID
}

public struct OIDCAuthResult: Sendable, Equatable, Hashable, CustomStringConvertible {
    public let code: String
    public let state: String?
    public let codeVerifier: String

    public init(code: String, state: String? = nil, codeVerifier: String) {
        self.code = code
        self.state = state
        self.codeVerifier = codeVerifier
    }

    public var description: String {
        "OIDCAuthResult(code=[REDACTED], state=\(state == nil ? "nil" : "[PRESENT]"), codeVerifier=[REDACTED])"
    }
}

public struct SPKIPinRecord: Sendable, Codable, Equatable, Hashable {
    public let serverID: String
    public let host: String
    public let sha256Pins: Set<String>

    public init(serverID: String, host: String, sha256Pins: Set<String>) {
        self.serverID = serverID
        self.host = host
        self.sha256Pins = sha256Pins
    }
}

// MARK: - Layer 1 Abstraction Protocols (Consumed by Features without Infrastructure Imports)

/// Hardware-backed per-server credential storage (`FDBSecurity.KeychainStore`).
public protocol CredentialVaultProtocol: Sendable {
    func saveCredentials(_ credentials: ServerCredentials, for serverID: String) async throws
    func readCredentials(for serverID: String) async throws -> ServerCredentials?
    func saveBearerToken(_ token: String, for serverID: String) async throws
    func readBearerToken(for serverID: String) async throws -> String?
    func saveSessionCookie(_ cookie: String, for serverID: String) async throws
    func readSessionCookie(for serverID: String) async throws -> String?
    func saveSPKIPins(_ pins: Set<String>, for serverID: String) async throws
    func readSPKIPins(for serverID: String) async throws -> Set<String>
    func clearServer(_ serverID: String) async throws
}

/// Composed full FDBase L2 HTTP API client contract (`FDBNetworking`).
/// Individual features and unit tests can depend on any of the 6 narrow ISP domain protocols
/// defined in `DomainServiceProtocols.swift` while existing full-client consumers remain 100% compatible.
public protocol FDBAPIClientProtocol:
    AuthSessionClientProtocol,
    WorkspaceBootstrapClientProtocol,
    HubChatClientProtocol,
    ApprovalsClientProtocol,
    SpacesClientProtocol,
    WorkspaceCreateClientProtocol,
    KBClientProtocol,
    PluginsToneIRClientProtocol,
    TablesClientProtocol,
    CalendarClientProtocol,
    BotsClientProtocol,
    GatewayModelsClientProtocol,
    MemoryAPI {}

/// Native chunked `URLSession` SSE streaming client contract (`FDBNetworking`).
public protocol FDBSSEClientProtocol: Sendable {
    func streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        runID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error>

    func streamConversationMessage(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: StreamMessageRequest
    ) -> AsyncThrowingStream<SSEFrame, any Error>

    func streamSystemEvents(
        endpoint: ServerEndpoint,
        sinceRev: Int64?,
        spaceID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error>

    func streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runID: String,
        lastEventID: String?,
        afterSeq: Int64?
    ) -> AsyncThrowingStream<SSEFrame, any Error>

    func streamAuthEvents(
        endpoint: ServerEndpoint,
        lastEventID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error>
}

public extension FDBSSEClientProtocol {
    func streamConversationMessage(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: StreamMessageRequest
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, conversationID, request)
        return AsyncThrowingStream { continuation in
            continuation.finish(throwing: FDBAppError.httpStatus(404, rawBody: "conversation_message_stream_not_implemented"))
        }
    }

    func streamSystemEvents(
        endpoint: ServerEndpoint,
        sinceRev: Int64?,
        spaceID: String?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, sinceRev, spaceID)
        return AsyncThrowingStream { continuation in
            continuation.finish(throwing: FDBAppError.httpStatus(404, rawBody: "events_stream_not_implemented"))
        }
    }

    func streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runID: String,
        lastEventID: String?,
        afterSeq: Int64?
    ) -> AsyncThrowingStream<SSEFrame, any Error> {
        _ = (endpoint, runID, lastEventID, afterSeq)
        return AsyncThrowingStream { continuation in
            continuation.finish(throwing: FDBAppError.httpStatus(404, rawBody: "agent_run_events_not_implemented"))
        }
    }
}

/// Per-server offline read snapshot cache and guarded draft outbox (`FDBPersistence`).
public protocol OfflineCacheStoreProtocol: Sendable {
    func clearServerCache(serverID: String) async throws

    // Server profiles
    func upsertServerProfile(_ profile: ServerProfile) async throws
    func listServerProfiles() async throws -> [ServerProfile]
    func getActiveServerProfile() async throws -> ServerProfile?
    func setActiveServer(serverID: String) async throws
    func removeServerProfile(serverID: String) async throws

    // Spaces
    func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws
    func readSpaces(for serverID: String) async throws -> [SpaceSummary]

    // Conversations & Messages
    func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws
    func readConversations(for serverID: String) async throws -> [ConversationSummary]
    func cacheMessages(_ messages: [ChatMessage], conversationID: String, for serverID: String) async throws
    func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage]

    // Approvals
    func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws
    func readApprovals(for serverID: String) async throws -> [ApprovalItem]

    // Brand
    func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws
    func readBrand(for serverID: String) async throws -> BrandConfig?

    // Guarded draft outbox (never high-risk HITL approvals)
    func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws
    func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation]
    func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws
    func removeOutboxMutation(idempotencyKey: String) async throws
}

/// System browser OIDC PKCE launcher (`ASWebAuthenticationSession` in `FDBSecurity`).
public protocol OIDCAuthLauncherProtocol: Sendable {
    func authenticate(
        baseURL: String,
        providerSlug: String,
        callbackScheme: String
    ) async throws -> OIDCAuthResult

    func authenticate(
        authorizationURL: URL,
        expectedState: String,
        callbackScheme: String,
        redirectURI: String
    ) async throws -> OIDCAuthResult
}

public extension OIDCAuthLauncherProtocol {
    func authenticate(
        authorizationURL: URL,
        expectedState: String,
        callbackScheme: String,
        redirectURI: String
    ) async throws -> OIDCAuthResult {
        _ = (expectedState, redirectURI)
        let origin = authorizationURL.scheme.flatMap { scheme in
            authorizationURL.host.map { host in
                let port = authorizationURL.port.map { ":\($0)" } ?? ""
                return "\(scheme)://\(host)\(port)"
            }
        } ?? authorizationURL.absoluteString
        return try await authenticate(
            baseURL: origin,
            providerSlug: "oidc",
            callbackScheme: callbackScheme
        )
    }
}

/// Face ID / Touch ID local authentication guard (`LAContext` in `FDBSecurity`).
public protocol BiometricAuthProtocol: Sendable {
    func capability() async -> BiometricCapability
    func authenticate(reason: String) async throws -> Bool
}

/// Redacted OSLog logger abstraction (`FDBSecurity`).
public protocol SafeLoggerProtocol: Sendable {
    func log(_ level: SafeLogLevel, category: String, message: String)
}

/// Maps a host's last recorded TLS/SPKI challenge rejection into a domain `FDBAppError`
/// without requiring consumers (such as `FDBVoiceCapture`) to import `FDBSecurity`.
public typealias TLSErrorResolver = @Sendable (_ host: String) -> FDBAppError?

/// TLS SPKI SHA-256 pin registrar for private-LAN self-signed servers (`FDBSecurity`).
public protocol SPKIPinRegistrarProtocol: Sendable {
    func registerPins(_ pins: Set<String>, for serverID: String, host: String) async throws
    func registerPins(_ pins: Set<String>, for serverID: String, host: String, port: Int?) async throws
    func registerPin(host: String, port: Int?, spkiSHA256: String) async throws
    func pins(for serverID: String) async throws -> Set<String>
    func clearPins(for serverID: String) async throws
}

public extension SPKIPinRegistrarProtocol {
    func registerPins(
        _ pins: Set<String>,
        for serverID: String,
        host: String,
        port: Int?
    ) async throws {
        _ = port
        try await registerPins(pins, for: serverID, host: host)
    }

    func registerPin(
        host: String,
        port: Int?,
        spkiSHA256: String
    ) async throws {
        let canonical = FDBDeepLinkParser.canonicalizeHost(host)
        let serverKey: String
        if let port, port > 0 {
            serverKey = "\(canonical):\(port)"
        } else {
            serverKey = canonical
        }
        var existing = (try? await pins(for: serverKey)) ?? []
        existing.insert(spkiSHA256)
        try await registerPins(existing, for: serverKey, host: canonical, port: port)
    }
}

/// Zero-FOUC non-sensitive appearance preference store (light/dark/system + cached brand summary).
public protocol ThemePreferenceStoreProtocol: Sendable {
    func loadThemeMode() async -> ThemeMode
    func saveThemeMode(_ mode: ThemeMode) async
    func loadThemeModeSync() -> ThemeMode
    func loadCachedBrandSync(for serverID: String?) -> BrandConfig?
    func saveCachedBrandSync(_ brand: BrandConfig?, for serverID: String?)
}

public extension ThemePreferenceStoreProtocol {
    func loadThemeModeSync() -> ThemeMode {
        .system
    }

    func loadCachedBrandSync(for serverID: String?) -> BrandConfig? {
        _ = serverID
        return nil
    }

    func saveCachedBrandSync(_ brand: BrandConfig?, for serverID: String?) {
        _ = (brand, serverID)
    }
}
