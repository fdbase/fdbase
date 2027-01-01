import FDBCore
import FDBSecurity
import Foundation
import os

/// Wire response returned by `POST /api/v1/auth/api-tokens/{id}/rotate`.
public struct RotatedAPITokenResponse: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let token: String
    public let tokenID: String?
    public let expiresAt: String?
    public let scopes: [String]

    public init(
        token: String,
        tokenID: String? = nil,
        expiresAt: String? = nil,
        scopes: [String] = []
    ) {
        self.token = token
        self.tokenID = tokenID
        self.expiresAt = expiresAt
        self.scopes = scopes
    }

    enum CodingKeys: String, CodingKey {
        case token
        case apiToken = "api_token"
        case desktopToken = "desktop_token"
        case id
        case tokenID = "token_id"
        case desktopTokenID = "desktop_token_id"
        case expiresAt = "expires_at"
        case desktopTokenExpiresAt = "desktop_token_expires_at"
        case scopes
        case desktopTokenScopes = "desktop_token_scopes"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedToken = try container.decodeIfPresent(String.self, forKey: .token)
            ?? container.decodeIfPresent(String.self, forKey: .apiToken)
            ?? container.decodeIfPresent(String.self, forKey: .desktopToken)
            ?? ""
        token = resolvedToken
        tokenID = try container.decodeIfPresent(String.self, forKey: .tokenID)
            ?? container.decodeIfPresent(String.self, forKey: .desktopTokenID)
            ?? container.decodeIfPresent(String.self, forKey: .id)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt)
            ?? container.decodeIfPresent(String.self, forKey: .desktopTokenExpiresAt)
        scopes = try container.decodeIfPresent([String].self, forKey: .scopes)
            ?? container.decodeIfPresent([String].self, forKey: .desktopTokenScopes)
            ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(token, forKey: .token)
        try container.encodeIfPresent(tokenID, forKey: .tokenID)
        try container.encodeIfPresent(expiresAt, forKey: .expiresAt)
        try container.encode(scopes, forKey: .scopes)
    }

    public var description: String {
        "RotatedAPITokenResponse(token=[REDACTED], tokenID=\(tokenID ?? "nil"), expiresAt=\(expiresAt ?? "nil"))"
    }
}

/// Thread-safe reusable pool of `JSONEncoder` and `JSONDecoder` instances eliminating
/// per-request heap allocations while avoiding concurrent mutation of Foundation codecs.
final class JSONCodecPool: Sendable {
    // safety-audit: Encoders/decoders are exclusively checked out & returned under OSAllocatedUnfairLock; never shared concurrently across threads.
    private struct Storage: @unchecked Sendable {
        var decoders: [JSONDecoder] = []
        var encoders: [JSONEncoder] = []
    }

    private static let maxPooled = 8
    private let storage = OSAllocatedUnfairLock<Storage>(initialState: Storage())

    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let decoder: JSONDecoder = storage.withLock { s in
            s.decoders.popLast() ?? JSONDecoder()
        }
        defer {
            storage.withLock { s in
                if s.decoders.count < Self.maxPooled {
                    s.decoders.append(decoder)
                }
            }
        }
        return try decoder.decode(type, from: data)
    }

    func encode<T: Encodable>(_ value: T) throws -> Data {
        let encoder: JSONEncoder = storage.withLock { s in
            if let reused = s.encoders.popLast() {
                return reused
            }
            let created = JSONEncoder()
            created.outputFormatting = [.sortedKeys]
            return created
        }
        defer {
            storage.withLock { s in
                if s.encoders.count < Self.maxPooled {
                    s.encoders.append(encoder)
                }
            }
        }
        return try encoder.encode(value)
    }
}

/// Zero-dependency native `URLSession` implementation of ``FDBAPIClientProtocol``
/// with full live `fdbased` wire-parity:
/// - Explicit `User-Agent: FDBase-iOS/<clientVersion> (iPhone; iOS; Mobile; Apple)` on every request.
/// - Session cookie preference on `/api/v1/auth/sessions*`, `/api/v1/auth/api-tokens/*/rotate`, and `/api/v1/auth/logout`.
/// - `Set-Cookie: fdbase_session=...` capture on login, pair-code redeem, and desktop exchange.
/// - Header-only `Idempotency-Key` on `POST /api/v1/approvals/{id}/decide`.
/// - `ETag` / `If-None-Match` (`304 Not Modified`) caching on `/capabilities` & `/shell/bootstrap`.
/// - Automatic `404`/`405` parallel fallback for `/api/v1/shell/bootstrap`.
/// - Bounded streaming binary downloads (`session.bytes(for:)`) preventing OOM on oversized files.
/// - `429 Retry-After` + idempotent `GET` transient retry with jittered backoff.
/// - Single-flight 401 gate & API token rotation via ``UnauthorizedCoordinator``.
public final class URLSessionFDBAPIClient: FDBAPIClientProtocol, Sendable {
    public typealias SleepClosure = @Sendable (UInt64) async throws -> Void

    public static let defaultClientVersion = FDBVersion.current
    public static let defaultUserAgent = FDBClientUserAgent.defaultIOS
    public static let sessionCookieName = "fdbase_session"

    static let codecPool = JSONCodecPool()
    private static let setCookieFallbackRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"(?i)\bfdbase_session=([^;\s,]+)"#
    )

    let session: URLSession
    private let ownsSession: Bool
    let credentialVault: any CredentialVaultProtocol
    let pinningDelegate: SPKIPinningDelegate?
    let unauthorizedCoordinator: UnauthorizedCoordinator
    let maxIdempotentRetries: Int
    let retrySleep: SleepClosure
    let clientVersion: String
    let userAgent: String
    let logger: any SafeLoggerProtocol

    public static func makeUserAgent(clientVersion: String) -> String {
        let cleaned = clientVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        let version = cleaned.isEmpty ? defaultClientVersion : cleaned
        return FDBClientUserAgent.iOS(version: version)
    }

    public init(
        session: URLSession? = nil,
        credentialVault: any CredentialVaultProtocol,
        pinningDelegate: SPKIPinningDelegate? = nil,
        unauthorizedCoordinator: UnauthorizedCoordinator = UnauthorizedCoordinator(),
        userAgent: String = URLSessionFDBAPIClient.defaultUserAgent,
        clientVersion: String? = nil,
        maxIdempotentRetries: Int = 2,
        retrySleep: @escaping SleepClosure = { try await Task.sleep(nanoseconds: $0) },
        logger: any SafeLoggerProtocol = SafeLogger()
    ) {
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.timeoutIntervalForRequest = 30
            config.timeoutIntervalForResource = 60
            self.session = URLSession(configuration: config, delegate: pinningDelegate, delegateQueue: nil)
            self.ownsSession = true
        }
        self.credentialVault = credentialVault
        self.pinningDelegate = pinningDelegate
        self.unauthorizedCoordinator = unauthorizedCoordinator
        self.maxIdempotentRetries = max(0, min(maxIdempotentRetries, 5))
        self.retrySleep = retrySleep
        let resolvedVersion = Self.nonBlank(clientVersion) ?? Self.defaultClientVersion
        self.clientVersion = resolvedVersion
        if let clientVersion, userAgent == URLSessionFDBAPIClient.defaultUserAgent {
            self.userAgent = Self.makeUserAgent(clientVersion: clientVersion)
        } else {
            self.userAgent = userAgent
        }
        self.logger = logger
    }

    /// Explicitly releases owned `URLSession` connections when tearing down a client instance.
    public func invalidate() {
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    // MARK: - Discovery & Shell

    public func fetchHealth(baseURL: String) async throws -> ServerHealthResponse {
        try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["healthz"],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(ServerHealthResponse.self, from: data)
        }
    }

    public func fetchCapabilities(
        baseURL: String,
        ifNoneMatch: String?
    ) async throws -> CachedResponse<ServerCapabilities> {
        let outcome = try await executeConditional(
            endpoint: nil,
            baseURL: baseURL,
            pathSegments: ["api", "v1", "capabilities"],
            queryItems: [],
            extraHeaders: clientCapabilityHeaders,
            ifNoneMatch: ifNoneMatch,
            type: ServerCapabilities.self
        )
        switch outcome {
        case let .success(cached):
            return cached
        case let .httpFailure(_, error):
            throw error
        }
    }

    /// Authenticated space-aware capabilities check (`GET /api/v1/capabilities?space_id=...`)
    /// carrying `X-Client-Platform: ios` and `X-Client-Version` for `fdbase` dynamic plugin gating.
    public func fetchCapabilities(
        endpoint: ServerEndpoint,
        spaceID: String?,
        ifNoneMatch: String?
    ) async throws -> CachedResponse<ServerCapabilities> {
        var query: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(spaceID) {
            query.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        let outcome = try await executeConditional(
            endpoint: endpoint,
            baseURL: endpoint.baseURL,
            pathSegments: ["api", "v1", "capabilities"],
            queryItems: query,
            extraHeaders: clientCapabilityHeaders,
            ifNoneMatch: ifNoneMatch,
            type: ServerCapabilities.self
        )
        switch outcome {
        case let .success(cached):
            return cached
        case let .httpFailure(_, error):
            throw error
        }
    }

    /// Evaluates whether a plugin (`core.chat`, `core.workspace`, `core.tables`, etc.) is dynamically
    /// enabled for the connected server (and optional `spaceID`) via `GET /api/v1/capabilities`.
    public func isPluginEnabled(
        _ pluginID: String,
        endpoint: ServerEndpoint,
        spaceID: String? = nil
    ) async throws -> Bool {
        let cached = try await fetchCapabilities(
            endpoint: endpoint,
            spaceID: spaceID,
            ifNoneMatch: nil
        )
        return cached.value?.isPluginEnabled(pluginID) ?? false
    }

    private var clientCapabilityHeaders: [String: String] {
        [
            "X-Client-Platform": "ios",
            "X-Client-Version": clientVersion,
        ]
    }

    /// Evaluates version skew AND `api_version` compatibility against `ServerCapabilities`,
    /// throwing `FDBAppError.versionHardBlocked` when incompatible.
    public func evaluateVersionSkew(
        clientVersion: String,
        capabilities: ServerCapabilities
    ) throws -> VersionSkewState {
        let apiVer = capabilities.apiVersion.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !apiVer.isEmpty && apiVer != "v1" {
            let required = Self.nonBlank(capabilities.minMobileVersion)
                ?? Self.nonBlank(capabilities.hardBlockBelow)
                ?? capabilities.serverVersion
            throw FDBAppError.versionHardBlocked(clientVersion: clientVersion, requiredVersion: required)
        }
        let state = VersionSkewEvaluator.evaluate(
            clientVersion: clientVersion,
            capabilities: capabilities
        )
        if case let .hardBlock(client, required) = state {
            throw FDBAppError.versionHardBlocked(clientVersion: client, requiredVersion: required)
        }
        return state
    }

    public func fetchShellBootstrap(
        endpoint: ServerEndpoint,
        ifNoneMatch: String?
    ) async throws -> CachedResponse<ShellBootstrap> {
        let outcome = try await executeConditional(
            endpoint: endpoint,
            baseURL: endpoint.baseURL,
            pathSegments: ["api", "v1", "shell", "bootstrap"],
            queryItems: [],
            extraHeaders: clientCapabilityHeaders,
            ifNoneMatch: ifNoneMatch,
            type: ShellBootstrap.self
        )
        switch outcome {
        case let .success(cached):
            return cached
        case let .httpFailure(status, error):
            if status == 404 || status == 405 {
                logger.log(.info, category: "FDBNetworking", message: "shell/bootstrap returned \(status); running parallel fallback")
                return try await fallbackShellBootstrap(endpoint: endpoint)
            }
            throw error
        }
    }

    public func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "settings"],
            method: "GET"
        ) { data, _ in
            if let direct = try? Self.codecPool.decode(BrandConfig.self, from: data) {
                return direct
            }
            return BrandConfig()
        }
    }

    // MARK: - Authentication, Token Rotation & Sessions

    public func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeUnauthenticated(
            baseURL: endpoint.baseURL,
            pathSegments: ["api", "v1", "auth", "login"],
            method: "POST",
            bodyData: bodyData,
            includeOriginHeader: true
        ) { data, response in
            let parsed = try Self.codecPool.decode(LoginResponse.self, from: data)
            let cookie = Self.extractSessionCookie(from: response)
            return parsed.withSessionCookie(cookie)
        }
    }

    public func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "me"],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(ShellAuthMe.self, from: data)
        }
    }

    public func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "sessions"],
            method: "GET",
            preferSessionCookie: true
        ) { data, _ in
            try Self.decodeListEnvelope(SessionInfo.self, from: data, envelopeKeys: ["items", "sessions"])
        }
    }

    public func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool {
        let safeSessionID = try Self.validateSinglePathSegment(sessionID, fieldName: "session_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "sessions", safeSessionID],
            method: "DELETE",
            preferSessionCookie: true
        ) { data, _ in
            Self.parseBooleanFlag(from: data, key: "deleted", defaultValue: true)
        }
    }

    public func revokeOtherAuthSessions(endpoint: ServerEndpoint) async throws -> Bool {
        let sessions = try await listAuthSessions(endpoint: endpoint)
        var allRevoked = true
        for session in sessions where !session.current {
            let deleted = try await revokeAuthSession(endpoint: endpoint, sessionID: session.id)
            if !deleted {
                allRevoked = false
            }
        }
        return allRevoked
    }

    /// Rotates a scoped API Bearer token via `POST /api/v1/auth/tokens/{id}/rotate`,
    /// preferring session-cookie authentication so expired Bearer tokens can be rotated seamlessly.
    public func rotateAPIToken(
        endpoint: ServerEndpoint,
        tokenID: String
    ) async throws -> RotatedAPITokenResponse {
        let safeTokenID = try Self.validateSinglePathSegment(tokenID, fieldName: "token_id")
        return try await executeTokenRotationRequest(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "tokens", safeTokenID, "rotate"]
        )
    }

    /// Attempts single-flight credential recovery for `endpoint` using stored `refreshHint` (token ID)
    /// and `sessionCookie`, updating `credentialVault` in-place when rotation succeeds.
    public func refreshCredentials(for endpoint: ServerEndpoint) async -> Bool {
        guard let existing = try? await credentialVault.readCredentials(for: endpoint.serverID) else {
            return false
        }
        guard let tokenID = Self.nonBlank(existing.refreshHint) else {
            return false
        }
        do {
            let rotated = try await rotateAPIToken(endpoint: endpoint, tokenID: tokenID)
            guard let newToken = Self.nonBlank(rotated.token) else {
                return false
            }
            let updated = ServerCredentials(
                bearerToken: newToken,
                sessionCookie: existing.sessionCookie,
                refreshHint: Self.nonBlank(rotated.tokenID) ?? tokenID,
                sessionID: existing.sessionID,
                tokenExpiresAt: Self.nonBlank(rotated.expiresAt) ?? existing.tokenExpiresAt,
                spkiPins: existing.spkiPins
            )
            try await credentialVault.saveCredentials(updated, for: endpoint.serverID)
            return true
        } catch {
            logger.log(.warning, category: "FDBNetworking", message: "Token rotation failed for server \(endpoint.serverID)")
            return false
        }
    }

    /// Convenience helper wiring `unauthorizedCoordinator` to automatically rotate API tokens for known endpoints.
    public func attachTokenRotationHandler(
        endpointResolver: @escaping @Sendable (String) async -> ServerEndpoint?
    ) async {
        await unauthorizedCoordinator.setHandler { [weak self] serverID in
            guard let self, let endpoint = await endpointResolver(serverID) else {
                return false
            }
            return await self.refreshCredentials(for: endpoint)
        }
    }

    public func logout(endpoint: ServerEndpoint) async throws -> Bool {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "auth", "logout"],
            method: "POST",
            bodyData: Data("{}".utf8),
            preferSessionCookie: true
        ) { data, _ in
            Self.parseBooleanFlag(from: data, key: "ok", defaultValue: true)
        }
    }

    public func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        let bodyData = try Self.codecPool.encode(PairCodePreviewRequest(code: code))
        return try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["api", "v1", "auth", "pair-codes", "preview"],
            method: "POST",
            bodyData: bodyData,
            includeOriginHeader: true
        ) { data, _ in
            try Self.codecPool.decode(PairCodePreview.self, from: data)
        }
    }

    public func redeemPairCode(
        baseURL: String,
        request: PairCodeRedeemRequest
    ) async throws -> PairCodeRedeemResponse {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["api", "v1", "auth", "pair-codes", "redeem"],
            method: "POST",
            bodyData: bodyData,
            includeOriginHeader: true
        ) { data, response in
            let result = try Self.codecPool.decode(PairCodeRedeemResult.self, from: data)
            let cookie = Self.extractSessionCookie(from: response)
            return PairCodeRedeemResponse(result: result, sessionCookie: cookie)
        }
    }

    public func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] {
        try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["api", "v1", "auth", "oidc", "providers"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(OIDCProvider.self, from: data, envelopeKeys: ["items", "providers"])
        }
    }

    public func startOIDCLogin(
        baseURL: String,
        providerSlug: String,
        request: OIDCStartRequest
    ) async throws -> OIDCStartResponse {
        let safeSlug = try Self.validateSinglePathSegment(providerSlug, fieldName: "slug")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["api", "v1", "auth", "oidc", safeSlug, "start"],
            method: "POST",
            bodyData: bodyData,
            includeOriginHeader: true
        ) { data, _ in
            try Self.codecPool.decode(OIDCStartResponse.self, from: data)
        }
    }

    public func completeOIDCCallback(
        baseURL: String,
        providerSlug: String,
        request: OIDCCallbackRequest
    ) async throws -> LoginResponse {
        let safeSlug = try Self.validateSinglePathSegment(providerSlug, fieldName: "slug")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeUnauthenticated(
            baseURL: baseURL,
            pathSegments: ["api", "v1", "auth", "oidc", safeSlug, "callback"],
            method: "POST",
            bodyData: bodyData,
            includeOriginHeader: true
        ) { data, response in
            let parsed = try Self.codecPool.decode(LoginResponse.self, from: data)
            let cookie = Self.extractSessionCookie(from: response)
            return parsed.withSessionCookie(cookie)
        }
    }

    // MARK: - Spaces, Files & Search

    public func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(SpaceSummary.self, from: data, envelopeKeys: ["items", "entries"])
        }
    }

    /// Lists workspace tree nodes via live `GET /api/v1/spaces/{space_id}/workspace/nodes`
    /// and adapts `WorkspaceNode` payloads into `FileTreeNode` items.
    public func fetchSpaceTree(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String?
    ) async throws -> [FileTreeNode] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        var query: [URLQueryItem] = []
        if let path, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query.append(URLQueryItem(name: "parent_id", value: path))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "workspace", "nodes"],
            method: "GET",
            queryItems: query
        ) { data, _ in
            if let decodedNodes = try? Self.decodeListEnvelope(
                WorkspaceTreeNodeWire.self,
                from: data,
                envelopeKeys: ["nodes", "items", "entries"]
            ),
               decodedNodes.contains(where: { $0.nodeKind != nil || $0.titleCache != nil || $0.targetURI != nil }) {
                return decodedNodes.map { node in
                    let resolvedPath = node.path ?? node.id ?? node.targetURI ?? ""
                    let resolvedName = node.name ?? node.titleCache ?? resolvedPath
                    let isDir = (node.nodeKind ?? "").lowercased() == "folder" || node.kind == "directory"
                    return FileTreeNode(
                        path: resolvedPath,
                        name: resolvedName,
                        kind: isDir ? .directory : .file,
                        sizeBytes: node.sizeBytes ?? 0,
                        mimeType: node.mimeType,
                        updatedAt: node.updatedAt
                    )
                }
            }
            return try Self.decodeListEnvelope(FileTreeNode.self, from: data, envelopeKeys: ["nodes", "entries", "items"])
        }
    }

    /// Reads a document via live `GET /api/v1/kb/documents/{id}` (adapting `KBDocumentDetail`
    /// or plain-text responses into `FileContent`).
    public func fetchSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> FileContent {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let candidateID = path.split(separator: "/").last.map(String.init) ?? path
        let safeDocID = try Self.validateSinglePathSegment(candidateID, fieldName: "document_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeDocID],
            method: "GET"
        ) { data, response in
            let contentType = response.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
            let rawText = String(data: data, encoding: .utf8) ?? ""
            let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if contentType.contains("json") || trimmed.hasPrefix("{") {
                if let kbDoc = try? Self.codecPool.decode(KBDocumentDetail.self, from: data),
                   !kbDoc.id.isEmpty {
                    let resolvedContent = kbDoc.contentMD
                    return FileContent(
                        path: path,
                        name: kbDoc.title.isEmpty ? safeDocID : kbDoc.title,
                        content: resolvedContent,
                        mimeType: kbDoc.mimeType.isEmpty ? "text/markdown" : kbDoc.mimeType,
                        sizeBytes: kbDoc.sizeBytes > 0 ? kbDoc.sizeBytes : Int64(resolvedContent.utf8.count),
                        etag: response.value(forHTTPHeaderField: "ETag"),
                        updatedAt: kbDoc.updatedAt
                    )
                }
                let decoded = try Self.codecPool.decode(FileContent.self, from: data)
                let resolvedPath = decoded.path.isEmpty ? path : decoded.path
                let resolvedName = decoded.name ?? resolvedPath.split(separator: "/").last.map(String.init)
                return FileContent(
                    path: resolvedPath,
                    name: resolvedName,
                    content: decoded.content,
                    mimeType: decoded.mimeType,
                    sizeBytes: decoded.sizeBytes,
                    etag: decoded.etag ?? response.value(forHTTPHeaderField: "ETag"),
                    updatedAt: decoded.updatedAt
                )
            }
            let mime = contentType.split(separator: ";").first.map(String.init)
                .flatMap { $0.isEmpty ? nil : $0 } ?? "text/plain"
            return FileContent(
                path: path,
                name: path.split(separator: "/").last.map(String.init),
                content: rawText,
                mimeType: mime,
                sizeBytes: Int64(data.count),
                etag: response.value(forHTTPHeaderField: "ETag"),
                updatedAt: nil
            )
        }
    }

    /// Streams binary file downloads via live `GET /api/v1/kb/documents/{id}/download`, rejecting
    /// upfront when `expectedContentLength` / `Content-Length` exceeds `maxBytes`.
    public func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        guard let normalizedPath = SpaceMediaSafetyPolicy.normalizeSpacePath(path) else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid file path",
                    detail: "unsafe_space_file_path"
                )
            )
        }
        let fileName = normalizedPath.split(separator: "/").last.map(String.init) ?? normalizedPath
        let safeDocID = try Self.validateSinglePathSegment(fileName, fieldName: "document_id")
        return try await downloadBinaryResource(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeDocID, "download"],
            queryItems: [],
            resolvedPath: normalizedPath,
            fileName: fileName,
            maxBytes: maxBytes
        )
    }

    func downloadBinaryResource(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        queryItems: [URLQueryItem],
        resolvedPath: String,
        fileName: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        let effectiveMaxBytes = max(1, maxBytes)
        let url = try buildURL(
            baseURL: endpoint.baseURL,
            pathSegments: pathSegments,
            queryItems: queryItems
        )
        let extraHeaders = ["Accept": "image/*, application/pdf, application/octet-stream, */*;q=0.1"]
        let oversizedError = FDBAppError.problem(
            ProblemDetail(
                code: "payload_too_large",
                status: 413,
                title: "File exceeds preview limit",
                detail: "binary_preview_size_limit_exceeded"
            )
        )

        var authAttempt = 0
        var retryIndex = 0
        while true {
            let generation = await unauthorizedCoordinator.currentGeneration(for: endpoint.serverID)
            let request = try await buildRequest(
                url: url,
                method: "GET",
                bodyData: nil,
                endpoint: endpoint,
                includeOriginHeader: true,
                extraHeaders: extraHeaders,
                preferSessionCookie: false
            )

            let asyncBytes: URLSession.AsyncBytes
            let httpResponse: HTTPURLResponse
            do {
                let (bytesStream, rawResponse) = try await session.bytes(for: request)
                guard let cast = rawResponse as? HTTPURLResponse else {
                    throw FDBAppError.unexpected(typeName: "NonHTTPURLResponse", detail: nil)
                }
                asyncBytes = bytesStream
                httpResponse = cast
            } catch {
                let mapped = FDBNetworkErrorMapper.mapTransportError(
                    error,
                    host: url.host,
                    pinningDelegate: pinningDelegate
                )
                if retryIndex < maxIdempotentRetries,
                   let urlError = error as? URLError,
                   Self.isTransientRetryableURLError(urlError, mapped: mapped) {
                    let waitNs = Self.transientBackoffNanoseconds(attempt: retryIndex)
                    retryIndex += 1
                    try await retrySleep(waitNs)
                    continue
                }
                throw mapped
            }

            let status = httpResponse.statusCode
            if status == 401, authAttempt == 0 {
                let recovered = await unauthorizedCoordinator.handleUnauthorized(
                    serverID: endpoint.serverID,
                    seenGeneration: generation
                )
                if recovered {
                    authAttempt += 1
                    continue
                }
            }

            if retryIndex < maxIdempotentRetries,
               (status == 429 || status == 502 || status == 503 || status == 504) {
                let waitNs = FDBNetworkErrorMapper.parseRetryAfterNanoseconds(
                    httpResponse.value(forHTTPHeaderField: "Retry-After")
                ) ?? Self.transientBackoffNanoseconds(attempt: retryIndex)
                retryIndex += 1
                try await retrySleep(waitNs)
                continue
            }

            guard (200...299).contains(status) else {
                var errorBody = Data()
                do {
                    for try await byte in asyncBytes {
                        if errorBody.count >= 16_384 {
                            break
                        }
                        errorBody.append(byte)
                    }
                } catch {
                    // Preserve HTTP error status mapping if error body stream fails mid-read
                }
                throw FDBNetworkErrorMapper.mapHTTPFailure(
                    status: status,
                    contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                    bodyData: errorBody
                )
            }

            if httpResponse.expectedContentLength > Int64(effectiveMaxBytes) {
                throw oversizedError
            }
            if let headerLenRaw = httpResponse.value(forHTTPHeaderField: "Content-Length")?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               let headerLen = Int64(headerLenRaw),
               headerLen > Int64(effectiveMaxBytes) {
                throw oversizedError
            }

            var buffer = Data()
            if httpResponse.expectedContentLength > 0 {
                buffer.reserveCapacity(min(Int(httpResponse.expectedContentLength), effectiveMaxBytes))
            }

            do {
                for try await byte in asyncBytes {
                    if buffer.count >= effectiveMaxBytes {
                        throw oversizedError
                    }
                    buffer.append(byte)
                }
            } catch let appError as FDBAppError {
                throw appError
            } catch {
                throw FDBNetworkErrorMapper.mapTransportError(
                    error,
                    host: url.host,
                    pinningDelegate: pinningDelegate
                )
            }

            let mime = SpaceMediaSafetyPolicy.normalizedMimeType(
                httpResponse.value(forHTTPHeaderField: "Content-Type")
            ) ?? "application/octet-stream"
            return SpaceBinaryFile(
                path: resolvedPath,
                name: fileName,
                data: buffer,
                mimeType: mime,
                sizeBytes: Int64(buffer.count),
                etag: httpResponse.value(forHTTPHeaderField: "ETag")
            )
        }
    }

    public func fetchFileGovernance(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> KBFileGovernance? {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let candidateID = path.split(separator: "/").last.map(String.init) ?? path
        let safeDocID = try Self.validateSinglePathSegment(candidateID, fieldName: "document_id")
        do {
            return try await executeAuthenticated(
                endpoint: endpoint,
                pathSegments: ["api", "v1", "kb", "documents", safeDocID],
                method: "GET"
            ) { data, _ in
                guard !data.isEmpty else { return nil }
                return try? Self.codecPool.decode(KBFileGovernance.self, from: data)
            }
        } catch let appError as FDBAppError {
            if case let .httpStatus(status, _) = appError, status == 404 {
                return nil
            }
            if case let .problem(problem) = appError, problem.status == 404 {
                return nil
            }
            throw appError
        }
    }

    public func search(
        endpoint: ServerEndpoint,
        query: String,
        spaceSlug: String?,
        limit: Int?
    ) async throws -> [SearchHit] {
        var items = [URLQueryItem(name: "q", value: query)]
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space", value: spaceSlug))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "search"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(SearchHit.self, from: data, envelopeKeys: ["items", "entries"])
        }
    }

    // MARK: - Shell Bootstrap Parallel Fallback

    private func fallbackShellBootstrap(endpoint: ServerEndpoint) async throws -> CachedResponse<ShellBootstrap> {
        async let brandTask: BrandConfig? = try? fetchBrand(endpoint: endpoint)
        async let meTask: ShellAuthMe = fetchAuthMe(endpoint: endpoint)
        async let spacesTask: [SpaceSummary]? = try? listSpaces(endpoint: endpoint)
        async let approvalsCountTask: ApprovalCountSummary? = try? fetchApprovalCount(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: nil
        )
        async let manifestTask: UIManifest? = try? fetchUIManifest(endpoint: endpoint)

        let me = try await meTask
        let brand = await brandTask ?? BrandConfig()
        let spaces = await spacesTask ?? []
        let approvalsCount = await approvalsCountTask
        let pendingCount = approvalsCount.map { $0.pending > 0 ? $0.pending : $0.count } ?? 0
        let uiManifest = await manifestTask ?? UIManifest()

        return CachedResponse(
            value: ShellBootstrap(
                brand: brand,
                me: me,
                spaces: spaces,
                pendingApprovalsCount: pendingCount,
                uiManifest: uiManifest
            ),
            etag: nil,
            notModified: false
        )
    }

    // MARK: - Core Execution Engine (401 Single-Flight + 429 Retry-After + Idempotent GET Retry)

    enum ConditionalOutcome<T: Sendable & Equatable & Hashable> {
        case success(CachedResponse<T>)
        case httpFailure(Int, FDBAppError)
    }

    private func executeTokenRotationRequest(
        endpoint: ServerEndpoint,
        pathSegments: [String]
    ) async throws -> RotatedAPITokenResponse {
        let url = try buildURL(baseURL: endpoint.baseURL, pathSegments: pathSegments, queryItems: [])
        let request = try await buildRequest(
            url: url,
            method: "POST",
            bodyData: Data("{}".utf8),
            endpoint: endpoint,
            includeOriginHeader: true,
            extraHeaders: [:],
            preferSessionCookie: true
        )
        let (data, httpResponse) = try await performDataRequestWithRetry(
            request,
            host: url.host,
            isRetrySafe: false
        )
        guard (200...299).contains(httpResponse.statusCode) else {
            throw FDBNetworkErrorMapper.mapHTTPFailure(
                status: httpResponse.statusCode,
                contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                bodyData: data
            )
        }
        let parsed = try Self.codecPool.decode(RotatedAPITokenResponse.self, from: data)
        guard Self.nonBlank(parsed.token) != nil else {
            throw FDBAppError.decodingFailed(detail: "rotated_api_token_missing")
        }
        return parsed
    }

    func executeConditional<T: Decodable & Sendable & Equatable & Hashable>(
        endpoint: ServerEndpoint?,
        baseURL: String,
        pathSegments: [String],
        queryItems: [URLQueryItem] = [],
        extraHeaders baseHeaders: [String: String] = [:],
        ifNoneMatch: String?,
        type: T.Type
    ) async throws -> ConditionalOutcome<T> {
        let url = try buildURL(baseURL: baseURL, pathSegments: pathSegments, queryItems: queryItems)
        var extraHeaders = baseHeaders
        if let etag = ifNoneMatch?.trimmingCharacters(in: .whitespacesAndNewlines), !etag.isEmpty {
            extraHeaders["If-None-Match"] = etag
        }

        var authAttempt = 0
        while true {
            let generation: UInt64
            if let endpoint {
                generation = await unauthorizedCoordinator.currentGeneration(for: endpoint.serverID)
            } else {
                generation = 0
            }

            let request = try await buildRequest(
                url: url,
                method: "GET",
                bodyData: nil,
                endpoint: endpoint,
                includeOriginHeader: endpoint != nil,
                extraHeaders: extraHeaders,
                preferSessionCookie: false
            )

            let (data, httpResponse) = try await performDataRequestWithRetry(
                request,
                host: url.host,
                isRetrySafe: true
            )
            let status = httpResponse.statusCode
            let responseETag = httpResponse.value(forHTTPHeaderField: "ETag")

            if status == 304 {
                return .success(
                    CachedResponse(
                        value: nil,
                        etag: responseETag ?? ifNoneMatch,
                        notModified: true
                    )
                )
            }

            if status == 401, let endpoint, authAttempt == 0 {
                let recovered = await unauthorizedCoordinator.handleUnauthorized(
                    serverID: endpoint.serverID,
                    seenGeneration: generation
                )
                if recovered {
                    authAttempt += 1
                    continue
                }
            }

            if (200...299).contains(status) {
                do {
                    let parsed = try Self.codecPool.decode(type, from: data)
                    return .success(CachedResponse(value: parsed, etag: responseETag, notModified: false))
                } catch {
                    throw FDBNetworkErrorMapper.mapTransportError(error, host: url.host, pinningDelegate: pinningDelegate)
                }
            }

            let mapped = FDBNetworkErrorMapper.mapHTTPFailure(
                status: status,
                contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                bodyData: data
            )
            return .httpFailure(status, mapped)
        }
    }

    func executeUnauthenticated<T: Sendable>(
        baseURL: String,
        pathSegments: [String],
        method: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        includeOriginHeader: Bool = false,
        extraHeaders: [String: String] = [:],
        parser: (Data, HTTPURLResponse) throws -> T
    ) async throws -> T {
        let url = try buildURL(baseURL: baseURL, pathSegments: pathSegments, queryItems: queryItems)
        let request = try await buildRequest(
            url: url,
            method: method,
            bodyData: bodyData,
            endpoint: nil,
            includeOriginHeader: includeOriginHeader,
            extraHeaders: extraHeaders,
            preferSessionCookie: false
        )
        let isRetrySafe = Self.isRequestRetrySafe(method: method, extraHeaders: extraHeaders)
        let (data, httpResponse) = try await performDataRequestWithRetry(
            request,
            host: url.host,
            isRetrySafe: isRetrySafe
        )
        let status = httpResponse.statusCode
        guard (200...299).contains(status) else {
            throw FDBNetworkErrorMapper.mapHTTPFailure(
                status: status,
                contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                bodyData: data
            )
        }
        do {
            return try parser(data, httpResponse)
        } catch {
            throw FDBNetworkErrorMapper.mapTransportError(error, host: url.host, pinningDelegate: pinningDelegate)
        }
    }

    func executeAuthenticated<T: Sendable>(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        extraHeaders: [String: String] = [:],
        preferSessionCookie: Bool = false,
        parser: (Data, HTTPURLResponse) throws -> T
    ) async throws -> T {
        let url = try buildURL(baseURL: endpoint.baseURL, pathSegments: pathSegments, queryItems: queryItems)
        let isRetrySafe = Self.isRequestRetrySafe(method: method, extraHeaders: extraHeaders)
        var authAttempt = 0

        while true {
            let generation = await unauthorizedCoordinator.currentGeneration(for: endpoint.serverID)
            let request = try await buildRequest(
                url: url,
                method: method,
                bodyData: bodyData,
                endpoint: endpoint,
                includeOriginHeader: true,
                extraHeaders: extraHeaders,
                preferSessionCookie: preferSessionCookie
            )

            let (data, httpResponse) = try await performDataRequestWithRetry(
                request,
                host: url.host,
                isRetrySafe: isRetrySafe
            )
            let status = httpResponse.statusCode

            if status == 401, authAttempt == 0 {
                let recovered = await unauthorizedCoordinator.handleUnauthorized(
                    serverID: endpoint.serverID,
                    seenGeneration: generation
                )
                if recovered {
                    authAttempt += 1
                    continue
                }
            }

            guard (200...299).contains(status) else {
                throw FDBNetworkErrorMapper.mapHTTPFailure(
                    status: status,
                    contentType: httpResponse.value(forHTTPHeaderField: "Content-Type"),
                    bodyData: data
                )
            }

            do {
                return try parser(data, httpResponse)
            } catch {
                throw FDBNetworkErrorMapper.mapTransportError(error, host: url.host, pinningDelegate: pinningDelegate)
            }
        }
    }

    private func performDataRequestWithRetry(
        _ request: URLRequest,
        host: String?,
        isRetrySafe: Bool
    ) async throws -> (Data, HTTPURLResponse) {
        var retryIndex = 0
        while true {
            do {
                let (data, response) = try await session.data(for: request)
                guard let httpResponse = response as? HTTPURLResponse else {
                    throw FDBAppError.unexpected(typeName: "NonHTTPURLResponse", detail: nil)
                }

                let status = httpResponse.statusCode
                if retryIndex < maxIdempotentRetries {
                    if status == 429 && (isRetrySafe || httpResponse.value(forHTTPHeaderField: "Retry-After") != nil) {
                        let waitNs = FDBNetworkErrorMapper.parseRetryAfterNanoseconds(
                            httpResponse.value(forHTTPHeaderField: "Retry-After")
                        ) ?? Self.transientBackoffNanoseconds(attempt: retryIndex)
                        retryIndex += 1
                        try await retrySleep(waitNs)
                        continue
                    }
                    if isRetrySafe && (status == 502 || status == 503 || status == 504) {
                        let waitNs = FDBNetworkErrorMapper.parseRetryAfterNanoseconds(
                            httpResponse.value(forHTTPHeaderField: "Retry-After")
                        ) ?? Self.transientBackoffNanoseconds(attempt: retryIndex)
                        retryIndex += 1
                        try await retrySleep(waitNs)
                        continue
                    }
                }
                return (data, httpResponse)
            } catch {
                let mapped = FDBNetworkErrorMapper.mapTransportError(
                    error,
                    host: host,
                    pinningDelegate: pinningDelegate
                )
                if isRetrySafe,
                   retryIndex < maxIdempotentRetries,
                   let urlError = error as? URLError,
                   Self.isTransientRetryableURLError(urlError, mapped: mapped) {
                    let waitNs = Self.transientBackoffNanoseconds(attempt: retryIndex)
                    retryIndex += 1
                    try await retrySleep(waitNs)
                    continue
                }
                throw mapped
            }
        }
    }

    private static func isRequestRetrySafe(method: String, extraHeaders: [String: String]) -> Bool {
        let upper = method.uppercased()
        if upper == "GET" || upper == "HEAD" {
            return true
        }
        return extraHeaders.keys.contains { $0.lowercased() == "idempotency-key" }
    }

    static func isTransientRetryableURLError(_ urlError: URLError, mapped: FDBAppError) -> Bool {
        switch mapped {
        case .spkiPinMismatch, .tlsError, .cancelled:
            return false
        default:
            break
        }
        switch urlError.code {
        case .networkConnectionLost, .timedOut:
            return true
        default:
            return false
        }
    }

    static func transientBackoffNanoseconds(attempt: Int) -> UInt64 {
        let baseMs = UInt64(150) << UInt64(min(max(attempt, 0), 4))
        let jitteredMs = UInt64(Double(baseMs) * Double.random(in: 0.6...1.0))
        return max(UInt64(25), jitteredMs) * 1_000_000
    }

    private func buildRequest(
        url: URL,
        method: String,
        bodyData: Data?,
        endpoint: ServerEndpoint?,
        includeOriginHeader: Bool,
        extraHeaders: [String: String],
        preferSessionCookie: Bool
    ) async throws -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json, application/problem+json", forHTTPHeaderField: "Accept")

        if includeOriginHeader, let origin = Self.extractOrigin(from: url) {
            request.setValue(origin, forHTTPHeaderField: "Origin")
        }

        if let endpoint {
            let creds = try? await credentialVault.readCredentials(for: endpoint.serverID)
            let bearer = Self.nonBlank(creds?.bearerToken)
            let cookie = Self.nonBlank(creds?.sessionCookie)

            if preferSessionCookie, let cookie {
                request.setValue(Self.formatSessionCookieHeader(cookie), forHTTPHeaderField: "Cookie")
            } else if let bearer {
                request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            } else if let cookie {
                request.setValue(Self.formatSessionCookieHeader(cookie), forHTTPHeaderField: "Cookie")
            }
        }

        for (header, value) in extraHeaders {
            request.setValue(value, forHTTPHeaderField: header)
        }

        if let bodyData {
            request.httpBody = bodyData
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }

        return request
    }

    private func buildURL(
        baseURL: String,
        pathSegments: [String],
        queryItems: [URLQueryItem]
    ) throws -> URL {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var components = URLComponents(string: trimmed) else {
            throw FDBAppError.unexpected(typeName: "InvalidBaseURL", detail: "Malformed base URL")
        }
        var basePath = components.path
        while basePath.hasSuffix("/") {
            basePath.removeLast()
        }
        let encodedSegments = pathSegments.map { segment -> String in
            segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? segment
        }
        components.percentEncodedPath = basePath + "/" + encodedSegments.joined(separator: "/")
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw FDBAppError.unexpected(typeName: "InvalidRequestURL", detail: "Unable to construct URL")
        }
        return url
    }

    // MARK: - Helpers

    private static func extractOrigin(from url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              let rawHost = url.host, !rawHost.isEmpty else {
            return nil
        }
        let bareHost = PairCodeURIValidator.canonicalHost(rawHost)
        guard !bareHost.isEmpty else { return nil }
        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        if let port = url.port {
            let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            return isDefault ? "\(scheme)://\(formattedHost)" : "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func formatSessionCookieHeader(_ raw: String) -> String {
        raw.contains("=") ? raw : "\(sessionCookieName)=\(raw)"
    }

    static func extractSessionCookie(from response: HTTPURLResponse) -> String? {
        if let url = response.url {
            var stringHeaders: [String: String] = [:]
            for (k, v) in response.allHeaderFields {
                if let ks = k as? String, let vs = v as? String {
                    stringHeaders[ks] = vs
                }
            }
            let cookies = HTTPCookie.cookies(withResponseHeaderFields: stringHeaders, for: url)
            if let match = cookies.first(where: { $0.name.lowercased() == sessionCookieName }),
               !match.value.isEmpty {
                return match.value
            }
        }

        if let rawSetCookie = response.value(forHTTPHeaderField: "Set-Cookie"),
           let regex = setCookieFallbackRegex,
           let match = regex.firstMatch(in: rawSetCookie, range: NSRange(rawSetCookie.startIndex..<rawSetCookie.endIndex, in: rawSetCookie)),
           let valueRange = Range(match.range(at: 1), in: rawSetCookie) {
            let val = String(rawSetCookie[valueRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !val.isEmpty {
                return val
            }
        }
        return nil
    }

    static func decodeListEnvelope<T: Decodable>(
        _ type: T.Type,
        from data: Data,
        envelopeKeys: [String]
    ) throws -> [T] {
        guard !data.isEmpty else { return [] }
        if let direct = try? codecPool.decode([T].self, from: data) {
            return direct
        }
        let wrapper = try codecPool.decode(DynamicListEnvelope<T>.self, from: data)
        for key in envelopeKeys {
            if let list = wrapper.lists[key] {
                return list
            }
        }
        return []
    }

    func executeExtensionCollection<T: Sendable>(
        slug: String,
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        parser: (Data, HTTPURLResponse) throws -> T
    ) async throws -> T {
        do {
            return try await executeAuthenticated(
                endpoint: endpoint,
                pathSegments: pathSegments,
                method: method,
                queryItems: queryItems,
                bodyData: bodyData,
                parser: parser
            )
        } catch let appError as FDBAppError {
            if Self.isCollectionPluginUnavailable(appError) {
                throw FDBAppError.pluginUnavailable(
                    slug: slug,
                    detail: "route_unavailable"
                )
            }
            throw appError
        }
    }

    func executeHubChatCollection<T: Sendable>(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        parser: (Data, HTTPURLResponse) throws -> T
    ) async throws -> T {
        try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceHubChat,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: method,
            queryItems: queryItems,
            bodyData: bodyData,
            parser: parser
        )
    }

    func executeHubChatItem<T: Sendable>(
        endpoint: ServerEndpoint,
        pathSegments: [String],
        method: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        parser: (Data, HTTPURLResponse) throws -> T
    ) async throws -> T {
        do {
            return try await executeAuthenticated(
                endpoint: endpoint,
                pathSegments: pathSegments,
                method: method,
                queryItems: queryItems,
                bodyData: bodyData,
                parser: parser
            )
        } catch let appError as FDBAppError {
            if Self.isUnmountedExtensionRoute(appError) {
                throw FDBAppError.pluginUnavailable(
                    slug: FDBExtensionSlugs.workspaceHubChat,
                    detail: "route_unavailable"
                )
            }
            throw appError
        }
    }

    private static func isCollectionPluginUnavailable(_ error: FDBAppError) -> Bool {
        switch error {
        case let .httpStatus(status, _):
            return status == 404 || status == 501
        case let .problem(problem):
            return problem.status == 404 || problem.status == 501
        default:
            return false
        }
    }

    private static func isUnmountedExtensionRoute(_ error: FDBAppError) -> Bool {
        switch error {
        case let .httpStatus(status, rawBody):
            if status == 501 {
                return true
            }
            if status == 404 {
                let trimmed = rawBody?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return !trimmed.hasPrefix("{")
            }
            return false
        case let .problem(problem):
            return problem.status == 501
        default:
            return false
        }
    }

    static func parseBooleanFlag(from data: Data, key: String, defaultValue: Bool) -> Bool {
        parseAnyBooleanFlag(from: data, keys: [key], defaultValue: defaultValue)
    }

    static func parseAnyBooleanFlag(from data: Data, keys: [String], defaultValue: Bool) -> Bool {
        guard !data.isEmpty,
              let json = try? codecPool.decode([String: AnyJSONValue].self, from: data) else {
            return defaultValue
        }
        for key in keys {
            if let flag = json[key]?.boolValue {
                return flag
            }
        }
        return defaultValue
    }
}

private struct WorkspaceTreeNodeWire: Decodable {
    let id: String?
    let path: String?
    let name: String?
    let kind: String?
    let nodeKind: String?
    let titleCache: String?
    let targetURI: String?
    let sizeBytes: Int64?
    let mimeType: String?
    let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case path
        case name
        case kind
        case nodeKind = "node_kind"
        case titleCache = "title_cache"
        case targetURI = "target_uri"
        case sizeBytes = "size_bytes"
        case mimeType = "mime_type"
        case updatedAt = "updated_at"
    }
}

private struct DynamicListEnvelope<T: Decodable>: Decodable {
    let lists: [String: [T]]

    private struct DynamicKey: CodingKey {
        let stringValue: String
        let intValue: Int?

        init?(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }

        init?(intValue: Int) {
            self.stringValue = String(intValue)
            self.intValue = intValue
        }
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicKey.self)
        var parsed: [String: [T]] = [:]
        for key in container.allKeys {
            if let array = try? container.decode([T].self, forKey: key) {
                parsed[key.stringValue] = array
            }
        }
        self.lists = parsed
    }
}
