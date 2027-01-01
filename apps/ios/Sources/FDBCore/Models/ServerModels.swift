import Foundation

public struct ServerProfile: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let baseURL: String
    public let spkiPinSHA256: String?
    public let addedAtEpochMs: Int64
    public let lastConnectedAtEpochMs: Int64?
    public let serverVersion: String?
    public let isActive: Bool

    public init(
        id: String,
        name: String,
        baseURL: String,
        spkiPinSHA256: String? = nil,
        addedAtEpochMs: Int64 = 0,
        lastConnectedAtEpochMs: Int64? = nil,
        serverVersion: String? = nil,
        isActive: Bool = false
    ) {
        self.id = id
        self.name = name
        self.baseURL = baseURL
        self.spkiPinSHA256 = spkiPinSHA256
        self.addedAtEpochMs = addedAtEpochMs
        self.lastConnectedAtEpochMs = lastConnectedAtEpochMs
        self.serverVersion = serverVersion
        self.isActive = isActive
    }

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case baseURL = "base_url"
        case spkiPinSHA256 = "spki_pin_sha256"
        case addedAtEpochMs = "added_at_epoch_ms"
        case lastConnectedAtEpochMs = "last_connected_at_epoch_ms"
        case serverVersion = "server_version"
        case isActive = "is_active"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        baseURL = try container.decode(String.self, forKey: .baseURL)
        spkiPinSHA256 = try container.decodeIfPresent(String.self, forKey: .spkiPinSHA256)
        addedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .addedAtEpochMs) ?? 0
        lastConnectedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .lastConnectedAtEpochMs)
        serverVersion = try container.decodeIfPresent(String.self, forKey: .serverVersion)
        isActive = try container.decodeIfPresent(Bool.self, forKey: .isActive) ?? false
    }
}

public struct ServerEndpoint: Sendable, Codable, Equatable, Hashable {
    public let serverID: String
    public let baseURL: String

    public init(serverID: String, baseURL: String) {
        self.serverID = serverID
        self.baseURL = baseURL
    }

    enum CodingKeys: String, CodingKey {
        case serverID = "server_id"
        case baseURL = "base_url"
    }
}

public struct ServerHealthResponse: Sendable, Codable, Equatable, Hashable {
    public let status: String
    public let service: String?
    public let version: String?
    public let timestamp: String?

    public init(
        status: String = "ok",
        service: String? = nil,
        version: String? = nil,
        timestamp: String? = nil
    ) {
        self.status = status
        self.service = service
        self.version = version
        self.timestamp = timestamp
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "ok"
        service = try container.decodeIfPresent(String.self, forKey: .service)
        version = try container.decodeIfPresent(String.self, forKey: .version)
        timestamp = try container.decodeIfPresent(String.self, forKey: .timestamp)
    }
}

public struct CachedResponse<T: Sendable & Equatable & Hashable>: Sendable, Equatable, Hashable {
    public let value: T?
    public let etag: String?
    public let notModified: Bool

    public init(value: T?, etag: String?, notModified: Bool) {
        self.value = value
        self.etag = etag
        self.notModified = notModified
    }
}

/// Per-platform minimum client version thresholds advertised by `fdbase` `GET /api/v1/capabilities`.
public struct MinClientVersion: Sendable, Codable, Equatable, Hashable {
    public let desktop: String?
    public let ios: String?
    public let android: String?

    public init(
        desktop: String? = nil,
        ios: String? = nil,
        android: String? = nil
    ) {
        self.desktop = desktop
        self.ios = ios
        self.android = android
    }
}

public struct ServerCapabilities: Sendable, Codable, Equatable, Hashable {
    public let serverVersion: String
    public let apiVersion: String
    public let wsProtocolVersion: Int
    public let minDesktopVersion: String?
    public let minMobileVersion: String?
    public let minClientVersion: MinClientVersion?
    public let hardBlockBelow: String?
    public let setupRequired: Bool
    public let setupTokenRequired: Bool
    public let passwordLoginEnabled: Bool
    public let oidcEnabled: Bool
    public let enabledPlugins: [String]
    public let features: [String]

    public init(
        serverVersion: String = "0.0.0",
        apiVersion: String = "v1",
        wsProtocolVersion: Int = 1,
        minDesktopVersion: String? = nil,
        minMobileVersion: String? = nil,
        minClientVersion: MinClientVersion? = nil,
        hardBlockBelow: String? = nil,
        setupRequired: Bool = false,
        setupTokenRequired: Bool = false,
        passwordLoginEnabled: Bool = true,
        oidcEnabled: Bool = false,
        enabledPlugins: [String] = [],
        features: [String] = []
    ) {
        self.serverVersion = serverVersion
        self.apiVersion = apiVersion
        self.wsProtocolVersion = wsProtocolVersion
        self.minClientVersion = minClientVersion
        self.minDesktopVersion = ResilientDecode.nonBlank(minDesktopVersion) ?? ResilientDecode.nonBlank(minClientVersion?.desktop)
        self.minMobileVersion = ResilientDecode.nonBlank(minMobileVersion) ?? ResilientDecode.nonBlank(minClientVersion?.ios)
        self.hardBlockBelow = hardBlockBelow
        self.setupRequired = setupRequired
        self.setupTokenRequired = setupTokenRequired
        self.passwordLoginEnabled = passwordLoginEnabled
        self.oidcEnabled = oidcEnabled
        self.enabledPlugins = enabledPlugins
        self.features = features
    }

    enum CodingKeys: String, CodingKey {
        case serverVersion = "server_version"
        case apiVersion = "api_version"
        case wsProtocolVersion = "ws_protocol_version"
        case minDesktopVersion = "min_desktop_version"
        case minMobileVersion = "min_mobile_version"
        case minClientVersion = "min_client_version"
        case hardBlockBelow = "hard_block_below"
        case setupRequired = "setup_required"
        case setupTokenRequired = "setup_token_required"
        case passwordLoginEnabled = "password_login_enabled"
        case oidcEnabled = "oidc_enabled"
        case enabledPlugins = "enabled_plugins"
        case features
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        serverVersion = try container.decodeIfPresent(String.self, forKey: .serverVersion) ?? "0.0.0"
        apiVersion = try container.decodeIfPresent(String.self, forKey: .apiVersion) ?? "v1"
        wsProtocolVersion = try container.decodeIfPresent(Int.self, forKey: .wsProtocolVersion) ?? 1
        let decodedMinClient = try container.decodeIfPresent(MinClientVersion.self, forKey: .minClientVersion)
        minClientVersion = decodedMinClient
        let rawMinDesktop = try container.decodeIfPresent(String.self, forKey: .minDesktopVersion)
        let rawMinMobile = try container.decodeIfPresent(String.self, forKey: .minMobileVersion)
        minDesktopVersion = ResilientDecode.nonBlank(rawMinDesktop) ?? ResilientDecode.nonBlank(decodedMinClient?.desktop)
        minMobileVersion = ResilientDecode.nonBlank(rawMinMobile) ?? ResilientDecode.nonBlank(decodedMinClient?.ios)
        hardBlockBelow = try container.decodeIfPresent(String.self, forKey: .hardBlockBelow)
        setupRequired = try container.decodeIfPresent(Bool.self, forKey: .setupRequired) ?? false
        setupTokenRequired = try container.decodeIfPresent(Bool.self, forKey: .setupTokenRequired) ?? false
        passwordLoginEnabled = try container.decodeIfPresent(Bool.self, forKey: .passwordLoginEnabled) ?? true
        oidcEnabled = try container.decodeIfPresent(Bool.self, forKey: .oidcEnabled) ?? false
        enabledPlugins = try container.decodeIfPresent([String].self, forKey: .enabledPlugins) ?? []
        features = try container.decodeIfPresent([String].self, forKey: .features) ?? []
    }

    /// Canonical alias mapping between `fdbase` Core Plugin IDs (`core.*`) and legacy workspace slugs.
    public static func canonicalPluginAliases(for pluginID: String) -> Set<String> {
        let normalized = pluginID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return [] }
        let aliasGroups: [Set<String>] = [
            ["core.chat", "chat", "workspace-hub-chat", "fdbase.workspace-hub-chat"],
            ["core.kb", "kb", "knowledge-base"],
            ["core.tables", "tables"],
            ["core.calendar", "calendar", "workspace-calendar", "fdbase.workspace-calendar"],
            ["core.meetings", "meetings", "workspace-meetings", "fdbase.workspace-meetings"],
            ["core.ontology", "ontology"],
            ["core.approvals", "approvals"],
            ["core.projects", "projects"],
            ["core.workflows", "workflows"],
            ["core.rag", "rag"],
            ["core.gitkb", "gitkb"],
            ["core.refinery", "refinery"],
            ["core.collab", "collab"],
            ["core.connectors", "connectors"],
            ["core.channels", "channels"],
        ]
        for group in aliasGroups where group.contains(normalized) {
            return group
        }
        return [normalized]
    }

    /// Normalized set of enabled plugin IDs advertised by `/api/v1/capabilities`.
    public func effectiveEnabledPlugins() -> Set<String> {
        Set(enabledPlugins.compactMap { ResilientDecode.nonBlank($0)?.lowercased() })
    }

    /// Evaluates whether a plugin or Core Plugin is dynamically enabled by server capabilities.
    public func isPluginEnabled(_ pluginID: String) -> Bool {
        let aliases = Self.canonicalPluginAliases(for: pluginID)
        guard !aliases.isEmpty else { return false }
        let activePlugins = effectiveEnabledPlugins()
        if !activePlugins.isEmpty {
            return !activePlugins.isDisjoint(with: aliases)
        }
        let featureSet = Set(features.compactMap { ResilientDecode.nonBlank($0)?.lowercased() })
        return !featureSet.isDisjoint(with: aliases)
    }
}

public enum VersionSkewState: Sendable, Codable, Equatable, Hashable {
    case compatible
    case warn(clientVersion: String, recommendedMinVersion: String)
    case hardBlock(clientVersion: String, hardBlockBelow: String)
}

public enum VersionSkewEvaluator: Sendable {
    public static let supportedAPIVersion = "v1"

    public static func evaluate(
        clientVersion: String,
        capabilities: ServerCapabilities
    ) -> VersionSkewState {
        let normalizedAPI = capabilities.apiVersion
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if normalizedAPI != supportedAPIVersion {
            let reportedAPI = normalizedAPI.isEmpty ? "unknown" : normalizedAPI
            return .hardBlock(clientVersion: clientVersion, hardBlockBelow: "api:\(reportedAPI)")
        }
        if let hardBlock = ResilientDecode.nonBlank(capabilities.hardBlockBelow),
           compareSemver(clientVersion, hardBlock) < 0 {
            return .hardBlock(clientVersion: clientVersion, hardBlockBelow: hardBlock)
        }
        let recommended = ResilientDecode.nonBlank(capabilities.minMobileVersion)
            ?? ResilientDecode.nonBlank(capabilities.minDesktopVersion)
        if let minRecommended = recommended,
           compareSemver(clientVersion, minRecommended) < 0 {
            return .warn(clientVersion: clientVersion, recommendedMinVersion: minRecommended)
        }
        return .compatible
    }

    public static func compareSemver(_ lhs: String, _ rhs: String) -> Int {
        let a = parseSemverCore(lhs)
        let b = parseSemverCore(rhs)
        for index in 0..<3 {
            if a[index] != b[index] {
                return a[index] < b[index] ? -1 : 1
            }
        }
        return 0
    }

    private static func parseSemverCore(_ raw: String) -> [Int] {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("v") || cleaned.hasPrefix("V") {
            cleaned.removeFirst()
        }
        if let dash = cleaned.firstIndex(of: "-") {
            cleaned = String(cleaned[..<dash])
        }
        if let plus = cleaned.firstIndex(of: "+") {
            cleaned = String(cleaned[..<plus])
        }
        let parts = cleaned.split(separator: ".")
        return (0..<3).map { idx in
            guard idx < parts.count else { return 0 }
            return Int(parts[idx]) ?? 0
        }
    }
}

public enum ThemeMode: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case system
    case light
    case dark
}

public enum AuthMethod: String, Sendable, Codable, Equatable, Hashable {
    case bearer
    case cookie
    case none

    public static func fromWire(_ raw: String?) -> AuthMethod {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "bearer":
            return .bearer
        case "cookie":
            return .cookie
        case "none":
            return .none
        default:
            return .none
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = AuthMethod.fromWire(raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct UserProfile: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let username: String
    public let displayName: String
    public let email: String?
    public let avatarURL: String?
    public let roles: [String]

    public init(
        id: String,
        username: String,
        displayName: String? = nil,
        email: String? = nil,
        avatarURL: String? = nil,
        roles: [String] = []
    ) {
        self.id = id
        self.username = username
        self.displayName = ResilientDecode.nonBlank(displayName) ?? username
        self.email = email
        self.avatarURL = avatarURL
        self.roles = roles
    }

    enum CodingKeys: String, CodingKey {
        case id
        case username
        case displayName = "display_name"
        case email
        case avatarURL = "avatar_url"
        case roles
        case role
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        let rawEmail = try container.decodeIfPresent(String.self, forKey: .email)
        email = rawEmail
        let rawUsername = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .username))
            ?? ResilientDecode.nonBlank(rawEmail)
            ?? ""
        username = rawUsername
        let rawDisplay = try container.decodeIfPresent(String.self, forKey: .displayName)
        displayName = ResilientDecode.nonBlank(rawDisplay) ?? rawUsername
        avatarURL = try container.decodeIfPresent(String.self, forKey: .avatarURL)
        var parsedRoles = try container.decodeIfPresent([String].self, forKey: .roles) ?? []
        if let singleRole = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .role)),
           !parsedRoles.contains(singleRole) {
            parsedRoles.append(singleRole)
        }
        roles = parsedRoles
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(username, forKey: .username)
        try container.encode(displayName, forKey: .displayName)
        try container.encodeIfPresent(email, forKey: .email)
        try container.encodeIfPresent(avatarURL, forKey: .avatarURL)
        try container.encode(roles, forKey: .roles)
    }
}

public struct OrgSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let slug: String
    public let mode: String?

    public init(id: String, name: String, slug: String = "", mode: String? = nil) {
        self.id = id
        self.name = name
        self.slug = slug
        self.mode = mode
    }

    public var isPersonalMode: Bool {
        mode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "opc"
    }

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case slug
        case mode
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        slug = try container.decodeIfPresent(String.self, forKey: .slug) ?? ""
        mode = try container.decodeIfPresent(String.self, forKey: .mode)
    }
}

public struct AuthSession: Sendable, Codable, Equatable, Hashable {
    public let serverID: String
    public let sessionID: String?
    public let tokenID: String?
    public let expiresAt: String?
    public let scopes: [String]
    public let authMethod: AuthMethod
    public let user: UserProfile
    public let org: OrgSummary?

    public init(
        serverID: String,
        sessionID: String? = nil,
        tokenID: String? = nil,
        expiresAt: String? = nil,
        scopes: [String] = [],
        authMethod: AuthMethod = .bearer,
        user: UserProfile,
        org: OrgSummary? = nil
    ) {
        self.serverID = serverID
        self.sessionID = sessionID
        self.tokenID = tokenID
        self.expiresAt = expiresAt
        self.scopes = scopes
        self.authMethod = authMethod
        self.user = user
        self.org = org
    }

    enum CodingKeys: String, CodingKey {
        case serverID = "server_id"
        case sessionID = "session_id"
        case tokenID = "token_id"
        case expiresAt = "expires_at"
        case scopes
        case authMethod = "auth_method"
        case user
        case org
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        serverID = try container.decode(String.self, forKey: .serverID)
        sessionID = try container.decodeIfPresent(String.self, forKey: .sessionID)
        tokenID = try container.decodeIfPresent(String.self, forKey: .tokenID)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt)
        scopes = try container.decodeIfPresent([String].self, forKey: .scopes) ?? []
        authMethod = try container.decodeIfPresent(AuthMethod.self, forKey: .authMethod) ?? .bearer
        user = try container.decode(UserProfile.self, forKey: .user)
        org = try container.decodeIfPresent(OrgSummary.self, forKey: .org)
    }
}

/// Active authenticated device session returned by `GET /api/v1/auth/sessions`.
/// Decodes resiliently across both live `fdbased` keys (`client_label`, `client_kind`,
/// `ip_addr`, `current`) and legacy/alias keys (`device_name`, `client_type`, `ip_address`, `is_current`).
public struct SessionInfo: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let clientLabel: String?
    public let clientKind: String?
    public let ipAddr: String?
    public let userAgent: String?
    public let createdAt: String?
    public let lastSeenAt: String?
    public let expiresAt: String?
    public let current: Bool

    public init(
        id: String,
        clientLabel: String? = nil,
        clientKind: String? = nil,
        ipAddr: String? = nil,
        userAgent: String? = nil,
        createdAt: String? = nil,
        lastSeenAt: String? = nil,
        expiresAt: String? = nil,
        current: Bool = false
    ) {
        self.id = id
        self.clientLabel = clientLabel
        self.clientKind = clientKind
        self.ipAddr = ipAddr
        self.userAgent = userAgent
        self.createdAt = createdAt
        self.lastSeenAt = lastSeenAt
        self.expiresAt = expiresAt
        self.current = current
    }

    enum CodingKeys: String, CodingKey {
        case id
        case clientLabel = "client_label"
        case deviceName = "device_name"
        case clientKind = "client_kind"
        case clientType = "client_type"
        case ipAddr = "ip_addr"
        case ipAddress = "ip_address"
        case userAgent = "user_agent"
        case createdAt = "created_at"
        case lastSeenAt = "last_seen_at"
        case expiresAt = "expires_at"
        case current
        case isCurrent = "is_current"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        clientLabel = try ResilientDecode.firstNonBlank(from: container, keys: [.clientLabel, .deviceName])
        clientKind = try ResilientDecode.firstNonBlank(from: container, keys: [.clientKind, .clientType])
        ipAddr = try ResilientDecode.firstNonBlank(from: container, keys: [.ipAddr, .ipAddress])
        userAgent = try container.decodeIfPresent(String.self, forKey: .userAgent)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        lastSeenAt = try container.decodeIfPresent(String.self, forKey: .lastSeenAt)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt)
        if let cur = try container.decodeIfPresent(Bool.self, forKey: .current) {
            current = cur
        } else {
            current = try container.decodeIfPresent(Bool.self, forKey: .isCurrent) ?? false
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encodeIfPresent(clientLabel, forKey: .clientLabel)
        try container.encodeIfPresent(clientKind, forKey: .clientKind)
        try container.encodeIfPresent(ipAddr, forKey: .ipAddr)
        try container.encodeIfPresent(userAgent, forKey: .userAgent)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(lastSeenAt, forKey: .lastSeenAt)
        try container.encodeIfPresent(expiresAt, forKey: .expiresAt)
        try container.encode(current, forKey: .current)
    }

    /// Calm, human-readable device identity preferring explicit client labels while rescuing
    /// unrecognized native `FDBase-iOS` / `FDBase-Android` / `FDBase-Desktop` User-Agent strings
    /// from generic server fallbacks such as `Browser · Unknown OS` or `Mobile · iOS`.
    public var displayClientLabel: String {
        let trimmedLabel = ResilientDecode.nonBlank(clientLabel)
        let isGenericFallback = trimmedLabel.map { label in
            let lower = label.lowercased()
            return lower.contains("unknown os")
                || lower == "browser"
                || lower == "unknown"
                || lower == "unknown client"
                || lower == "mobile · ios"
                || lower == "mobile · android"
                || lower == "mobile · unknown os"
        } ?? true

        if !isGenericFallback, let trimmedLabel {
            return trimmedLabel
        }

        if let ua = ResilientDecode.nonBlank(userAgent) {
            if ua.range(of: "FDBase-iOS", options: .caseInsensitive) != nil {
                return "FDBase-iOS"
            }
            if ua.range(of: "FDBase-Android", options: .caseInsensitive) != nil {
                return "FDBase-Android"
            }
            if ua.range(of: "FDBase-Desktop", options: .caseInsensitive) != nil
                || ua.range(of: "FDBaseDesktop", options: .caseInsensitive) != nil {
                return "FDBase-Desktop"
            }
        }

        return trimmedLabel ?? ResilientDecode.nonBlank(clientKind) ?? "已登录设备"
    }
}

/// Canonical Mobile `User-Agent` builder ensuring parity with both current and upgraded
/// upstream `fdbased` `/api/v1/auth/sessions` User-Agent parsers:
/// - Prefix `FDBase-iOS/<version>` matches native upstream `FDBase-iOS/...` parsing.
/// - Platform tokens `(iPhone; iOS; Mobile; Apple)` ensure legacy `fdbased` builds classify
///   the session as `mobile` (`Mobile · iOS`) instead of `browser` (`Browser · Unknown OS`).
public enum FDBClientUserAgent: Sendable {
    public static let defaultVersion = FDBVersion.current

    public static var defaultIOS: String {
        iOS(version: defaultVersion)
    }

    public static func iOS(version: String = defaultVersion, deviceFamily: String = "iPhone") -> String {
        let cleanVersion = ResilientDecode.nonBlank(version) ?? defaultVersion
        let cleanFamily = ResilientDecode.nonBlank(deviceFamily) ?? "iPhone"
        return "FDBase-iOS/\(cleanVersion) (\(cleanFamily); iOS; Mobile; Apple)"
    }
}

public struct PairCodePreview: Sendable, Codable, Equatable, Hashable {
    public let orgName: String
    public let origin: String
    public let username: String
    public let displayName: String
    public let expiresAt: String

    public init(
        orgName: String,
        origin: String,
        username: String,
        displayName: String,
        expiresAt: String
    ) {
        self.orgName = orgName
        self.origin = origin
        self.username = username
        self.displayName = displayName
        self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey {
        case orgName = "org_name"
        case origin
        case username
        case displayName = "display_name"
        case expiresAt = "expires_at"
    }
}

public struct PairCodeRedeemResult: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let desktopToken: String
    public let desktopTokenID: String?
    public let desktopTokenExpiresAt: String?
    public let desktopTokenScopes: [String]
    public let sessionID: String?
    public let user: UserProfile
    public let org: OrgSummary?

    public init(
        desktopToken: String,
        desktopTokenID: String? = nil,
        desktopTokenExpiresAt: String? = nil,
        desktopTokenScopes: [String] = [],
        sessionID: String? = nil,
        user: UserProfile,
        org: OrgSummary? = nil
    ) {
        self.desktopToken = desktopToken
        self.desktopTokenID = desktopTokenID
        self.desktopTokenExpiresAt = desktopTokenExpiresAt
        self.desktopTokenScopes = desktopTokenScopes
        self.sessionID = sessionID
        self.user = user
        self.org = org
    }

    public var token: String { desktopToken }

    enum CodingKeys: String, CodingKey {
        case token
        case expiresAt = "expires_at"
        case desktopToken = "desktop_token"
        case desktopTokenID = "desktop_token_id"
        case desktopTokenExpiresAt = "desktop_token_expires_at"
        case desktopTokenScopes = "desktop_token_scopes"
        case sessionID = "session_id"
        case user
        case org
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let canonical = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .token)) {
            desktopToken = canonical
        } else {
            desktopToken = try container.decode(String.self, forKey: .desktopToken)
        }
        desktopTokenID = try container.decodeIfPresent(String.self, forKey: .desktopTokenID)
        desktopTokenExpiresAt = try ResilientDecode.firstNonBlank(
            from: container,
            keys: [.expiresAt, .desktopTokenExpiresAt]
        )
        desktopTokenScopes = try container.decodeIfPresent([String].self, forKey: .desktopTokenScopes) ?? []
        sessionID = try container.decodeIfPresent(String.self, forKey: .sessionID)
        user = try container.decode(UserProfile.self, forKey: .user)
        org = try container.decodeIfPresent(OrgSummary.self, forKey: .org)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(desktopToken, forKey: .token)
        try container.encodeIfPresent(desktopTokenID, forKey: .desktopTokenID)
        try container.encodeIfPresent(desktopTokenExpiresAt, forKey: .expiresAt)
        try container.encode(desktopTokenScopes, forKey: .desktopTokenScopes)
        try container.encodeIfPresent(sessionID, forKey: .sessionID)
        try container.encode(user, forKey: .user)
        try container.encodeIfPresent(org, forKey: .org)
    }

    public var description: String {
        "PairCodeRedeemResult(desktopToken=[REDACTED], desktopTokenID=\(desktopTokenID ?? "nil"), sessionID=\(sessionID == nil ? "nil" : "[REDACTED]"), user=\(user.username), org=\(org?.name ?? "nil"))"
    }
}

public struct OIDCProvider: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { slug }
    public let slug: String
    public let displayName: String
    public let issuer: String?
    public let iconURL: String?

    public init(
        slug: String,
        displayName: String,
        issuer: String? = nil,
        iconURL: String? = nil
    ) {
        self.slug = slug
        self.displayName = displayName
        self.issuer = issuer
        self.iconURL = iconURL
    }

    enum CodingKeys: String, CodingKey {
        case slug
        case displayName = "display_name"
        case issuer
        case issuerURL = "issuer_url"
        case iconURL = "icon_url"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        slug = try container.decode(String.self, forKey: .slug)
        displayName = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .displayName)) ?? slug
        issuer = try ResilientDecode.firstNonBlank(from: container, keys: [.issuer, .issuerURL])
        iconURL = try container.decodeIfPresent(String.self, forKey: .iconURL)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(slug, forKey: .slug)
        try container.encode(displayName, forKey: .displayName)
        try container.encodeIfPresent(issuer, forKey: .issuer)
        try container.encodeIfPresent(iconURL, forKey: .iconURL)
    }
}

/// Per-server credentials stored strictly in Keychain Services (`AfterFirstUnlockThisDeviceOnly`).
public struct ServerCredentials: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let bearerToken: String?
    public let sessionCookie: String?
    public let refreshHint: String?
    public let sessionID: String?
    public let tokenExpiresAt: String?
    public let spkiPins: Set<String>

    public init(
        bearerToken: String? = nil,
        sessionCookie: String? = nil,
        refreshHint: String? = nil,
        sessionID: String? = nil,
        tokenExpiresAt: String? = nil,
        spkiPins: Set<String> = []
    ) {
        self.bearerToken = bearerToken
        self.sessionCookie = sessionCookie
        self.refreshHint = refreshHint
        self.sessionID = sessionID
        self.tokenExpiresAt = tokenExpiresAt
        self.spkiPins = spkiPins
    }

    public var hasAuthSecret: Bool {
        ResilientDecode.nonBlank(bearerToken) != nil || ResilientDecode.nonBlank(sessionCookie) != nil
    }

    enum CodingKeys: String, CodingKey {
        case bearerToken = "bearer_token"
        case sessionCookie = "session_cookie"
        case refreshHint = "refresh_hint"
        case sessionID = "session_id"
        case tokenExpiresAt = "token_expires_at"
        case spkiPins = "spki_pins"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        bearerToken = try container.decodeIfPresent(String.self, forKey: .bearerToken)
        sessionCookie = try container.decodeIfPresent(String.self, forKey: .sessionCookie)
        refreshHint = try container.decodeIfPresent(String.self, forKey: .refreshHint)
        sessionID = try container.decodeIfPresent(String.self, forKey: .sessionID)
        tokenExpiresAt = try container.decodeIfPresent(String.self, forKey: .tokenExpiresAt)
        spkiPins = try container.decodeIfPresent(Set<String>.self, forKey: .spkiPins) ?? []
    }

    public var description: String {
        "ServerCredentials("
            + "bearerToken=\(bearerToken == nil ? "nil" : "[REDACTED]"), "
            + "sessionCookie=\(sessionCookie == nil ? "nil" : "[REDACTED]"), "
            + "refreshHint=\(refreshHint == nil ? "nil" : "[REDACTED]"), "
            + "sessionID=\(sessionID == nil ? "nil" : "[REDACTED]"), "
            + "tokenExpiresAt=\(tokenExpiresAt ?? "nil"), "
            + "spkiPinsCount=\(spkiPins.count))"
    }
}

/// Shared App Group Keychain session snapshot synced by the main FDBase app for `FDBaseShare`,
/// carrying the active server origin, Bearer token, SPKI TLS pins, and default workspace/thread IDs.
public struct ShareExtensionSession: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public static let appGroupIdentifier = "group.com.fdbase.mobile"
    public static let keychainService = "com.fdbase.mobile.share.session"
    public static let keychainAccount = "active-session"
    public static let apnsKeyService = "com.fdbase.mobile.apns.sealed"

    public let serverID: String
    public let baseURL: URL
    public let bearerToken: String
    public let spkiPins: Set<String>
    public let defaultSpaceID: String?
    public let defaultBotThreadID: String?

    public init(
        serverID: String,
        baseURL: URL,
        bearerToken: String,
        spkiPins: Set<String> = [],
        defaultSpaceID: String? = nil,
        defaultBotThreadID: String? = nil
    ) {
        self.serverID = serverID
        self.baseURL = baseURL
        self.bearerToken = bearerToken
        self.spkiPins = spkiPins
        self.defaultSpaceID = defaultSpaceID
        self.defaultBotThreadID = defaultBotThreadID
    }

    enum CodingKeys: String, CodingKey {
        case serverID
        case baseURL
        case bearerToken
        case spkiPins
        case defaultSpaceID
        case defaultBotThreadID
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        serverID = try container.decode(String.self, forKey: .serverID)
        baseURL = try container.decode(URL.self, forKey: .baseURL)
        bearerToken = try container.decode(String.self, forKey: .bearerToken)
        spkiPins = try container.decodeIfPresent(Set<String>.self, forKey: .spkiPins) ?? []
        defaultSpaceID = try container.decodeIfPresent(String.self, forKey: .defaultSpaceID)
        defaultBotThreadID = try container.decodeIfPresent(String.self, forKey: .defaultBotThreadID)
    }

    public var description: String {
        "ShareExtensionSession(serverID=\(serverID), baseURL=\(baseURL.absoluteString), bearerToken=[REDACTED], spkiPinsCount=\(spkiPins.count), defaultSpaceID=\(defaultSpaceID ?? "nil"))"
    }
}

public struct LoginRequest: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let username: String
    public let password: String
    public let clientType: String
    public let deviceName: String?
    public let issueDesktopToken: Bool

    public var email: String { username }

    public init(
        username: String,
        password: String,
        clientType: String = "mobile",
        deviceName: String? = nil,
        issueDesktopToken: Bool = true
    ) {
        self.username = username
        self.password = password
        self.clientType = clientType
        self.deviceName = deviceName
        self.issueDesktopToken = issueDesktopToken
    }

    public init(
        email: String,
        password: String,
        clientType: String = "mobile",
        deviceName: String? = nil,
        issueDesktopToken: Bool = true
    ) {
        self.init(
            username: email,
            password: password,
            clientType: clientType,
            deviceName: deviceName,
            issueDesktopToken: issueDesktopToken
        )
    }

    enum CodingKeys: String, CodingKey {
        case email
        case legacyUsername = "username"
        case password
        case clientType = "client_type"
        case deviceName = "device_name"
        case issueDesktopToken = "issue_desktop_token"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let decodedEmail = try container.decodeIfPresent(String.self, forKey: .email) {
            username = decodedEmail
        } else {
            username = try container.decode(String.self, forKey: .legacyUsername)
        }
        password = try container.decode(String.self, forKey: .password)
        clientType = try container.decodeIfPresent(String.self, forKey: .clientType) ?? "mobile"
        deviceName = try container.decodeIfPresent(String.self, forKey: .deviceName)
        issueDesktopToken = try container.decodeIfPresent(Bool.self, forKey: .issueDesktopToken) ?? true
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(username, forKey: .email)
        try container.encode(password, forKey: .password)
        try container.encode(clientType, forKey: .clientType)
        try container.encodeIfPresent(deviceName, forKey: .deviceName)
        try container.encode(issueDesktopToken, forKey: .issueDesktopToken)
    }

    public var description: String {
        "LoginRequest(email=\(username), password=[REDACTED], clientType=\(clientType))"
    }
}

/// Request payload for `POST /api/v1/auth/oidc/{slug}/start`.
public struct OIDCStartRequest: Sendable, Codable, Equatable, Hashable {
    public let redirectURI: String

    public init(redirectURI: String) {
        self.redirectURI = redirectURI
    }

    enum CodingKeys: String, CodingKey {
        case redirectURI = "redirect_uri"
    }
}

/// Response payload from `POST /api/v1/auth/oidc/{slug}/start`.
public struct OIDCStartResponse: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let authorizationURL: String
    public let state: String

    public init(authorizationURL: String, state: String) {
        self.authorizationURL = authorizationURL
        self.state = state
    }

    enum CodingKeys: String, CodingKey {
        case authorizationURL = "authorization_url"
        case state
    }

    public var description: String {
        "OIDCStartResponse(authorizationURL=\(authorizationURL), state=[REDACTED])"
    }
}

/// Request payload for `POST /api/v1/auth/oidc/{slug}/callback`.
public struct OIDCCallbackRequest: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let code: String
    public let state: String

    public init(code: String, state: String) {
        self.code = code
        self.state = state
    }

    public var description: String {
        "OIDCCallbackRequest(code=[REDACTED], state=[REDACTED])"
    }
}

public struct LoginResponse: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let sessionID: String?
    public let expiresAt: String?
    public let desktopToken: String?
    public let desktopTokenID: String?
    public let desktopTokenExpiresAt: String?
    public let desktopTokenScopes: [String]
    public let user: UserProfile?
    public let org: OrgSummary?
    public let sessionCookie: String?

    public var token: String? { desktopToken }

    public init(
        sessionID: String? = nil,
        expiresAt: String? = nil,
        desktopToken: String? = nil,
        desktopTokenID: String? = nil,
        desktopTokenExpiresAt: String? = nil,
        desktopTokenScopes: [String] = [],
        user: UserProfile? = nil,
        org: OrgSummary? = nil,
        sessionCookie: String? = nil
    ) {
        self.sessionID = sessionID
        self.expiresAt = expiresAt
        self.desktopToken = desktopToken
        self.desktopTokenID = desktopTokenID
        self.desktopTokenExpiresAt = desktopTokenExpiresAt
        self.desktopTokenScopes = desktopTokenScopes
        self.user = user
        self.org = org
        self.sessionCookie = sessionCookie
    }

    enum CodingKeys: String, CodingKey {
        case token
        case sessionID = "session_id"
        case expiresAt = "expires_at"
        case desktopToken = "desktop_token"
        case desktopTokenID = "desktop_token_id"
        case desktopTokenExpiresAt = "desktop_token_expires_at"
        case desktopTokenScopes = "desktop_token_scopes"
        case user
        case org
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionID = try container.decodeIfPresent(String.self, forKey: .sessionID)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt)
        desktopToken = try ResilientDecode.firstNonBlank(from: container, keys: [.token, .desktopToken])
        desktopTokenID = try container.decodeIfPresent(String.self, forKey: .desktopTokenID)
        desktopTokenExpiresAt = try container.decodeIfPresent(String.self, forKey: .desktopTokenExpiresAt)
        desktopTokenScopes = try container.decodeIfPresent([String].self, forKey: .desktopTokenScopes) ?? []
        user = try container.decodeIfPresent(UserProfile.self, forKey: .user)
        org = try container.decodeIfPresent(OrgSummary.self, forKey: .org)
        sessionCookie = nil
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(desktopToken, forKey: .token)
        try container.encodeIfPresent(sessionID, forKey: .sessionID)
        try container.encodeIfPresent(expiresAt, forKey: .expiresAt)
        try container.encodeIfPresent(desktopTokenID, forKey: .desktopTokenID)
        try container.encodeIfPresent(desktopTokenExpiresAt, forKey: .desktopTokenExpiresAt)
        try container.encode(desktopTokenScopes, forKey: .desktopTokenScopes)
        try container.encodeIfPresent(user, forKey: .user)
        try container.encodeIfPresent(org, forKey: .org)
    }

    public func withSessionCookie(_ cookie: String?) -> LoginResponse {
        LoginResponse(
            sessionID: sessionID,
            expiresAt: expiresAt,
            desktopToken: desktopToken,
            desktopTokenID: desktopTokenID,
            desktopTokenExpiresAt: desktopTokenExpiresAt,
            desktopTokenScopes: desktopTokenScopes,
            user: user,
            org: org,
            sessionCookie: cookie
        )
    }

    public var description: String {
        "LoginResponse("
            + "sessionID=\(sessionID == nil ? "nil" : "[REDACTED]"), "
            + "desktopToken=\(desktopToken == nil ? "nil" : "[REDACTED]"), "
            + "sessionCookie=\(sessionCookie == nil ? "nil" : "[REDACTED]"), "
            + "user=\(user?.username ?? "nil"), org=\(org?.name ?? "nil"))"
    }
}

public struct PairCodePreviewRequest: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let code: String

    public init(code: String) {
        self.code = code
    }

    public var description: String {
        "PairCodePreviewRequest(code=[REDACTED])"
    }
}

public struct PairCodeRedeemRequest: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let code: String
    public let deviceID: String
    public let deviceName: String
    public let enrollNode: Bool

    public init(
        code: String,
        deviceID: String,
        deviceName: String,
        enrollNode: Bool = false
    ) {
        self.code = code
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.enrollNode = enrollNode
    }

    enum CodingKeys: String, CodingKey {
        case code
        case deviceID = "device_id"
        case deviceName = "device_name"
        case enrollNode = "enroll_node"
    }

    public var description: String {
        "PairCodeRedeemRequest(code=[REDACTED], deviceID=\(deviceID), deviceName=\(deviceName), enrollNode=\(enrollNode))"
    }
}

public struct PairCodeRedeemResponse: Sendable, Equatable, Hashable, CustomStringConvertible {
    public let result: PairCodeRedeemResult
    public let sessionCookie: String?

    public init(result: PairCodeRedeemResult, sessionCookie: String? = nil) {
        self.result = result
        self.sessionCookie = sessionCookie
    }

    public var description: String {
        "PairCodeRedeemResponse(result=\(result), sessionCookie=\(sessionCookie == nil ? "nil" : "[REDACTED]"))"
    }
}

public struct DesktopExchangeRequest: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    public let code: String
    public let codeVerifier: String
    public let deviceName: String?

    public init(code: String, codeVerifier: String, deviceName: String? = nil) {
        self.code = code
        self.codeVerifier = codeVerifier
        self.deviceName = deviceName
    }

    enum CodingKeys: String, CodingKey {
        case code
        case codeVerifier = "code_verifier"
        case deviceName = "device_name"
    }

    public var description: String {
        "DesktopExchangeRequest(code=[REDACTED], codeVerifier=[REDACTED], deviceName=\(deviceName ?? "nil"))"
    }
}
