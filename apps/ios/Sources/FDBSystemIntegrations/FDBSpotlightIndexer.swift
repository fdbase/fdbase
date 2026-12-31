import FDBCore
import Foundation
#if canImport(CoreSpotlight)
import CoreSpotlight
#endif

/// Entity category indexed in device-local Spotlight search.
public enum FDBSpotlightEntityKind: String, Sendable, Codable, Equatable, Hashable {
    case conversation
    case space
}

/// Sanitized, zero-secret Spotlight index entry scoped strictly to a single `serverID` domain.
/// Never stores tokens, cookies, raw message bodies, server URLs, or local file paths.
public struct FDBSpotlightRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { uniqueIdentifier }
    public let uniqueIdentifier: String
    public let domainIdentifier: String
    public let serverID: String
    public let kind: FDBSpotlightEntityKind
    public let entityID: String
    public let title: String
    public let subtitle: String

    public init(
        uniqueIdentifier: String,
        domainIdentifier: String,
        serverID: String,
        kind: FDBSpotlightEntityKind,
        entityID: String,
        title: String,
        subtitle: String
    ) {
        self.uniqueIdentifier = uniqueIdentifier
        self.domainIdentifier = domainIdentifier
        self.serverID = serverID
        self.kind = kind
        self.entityID = entityID
        self.title = title
        self.subtitle = subtitle
    }
}

/// Resolved Spotlight continuation payload linking an `NSUserActivity` back to a workspace `serverID` and ``FDBDeepLink``.
public struct FDBSpotlightSelection: Sendable, Equatable, Hashable {
    public let serverID: String?
    public let deepLink: FDBDeepLink

    public init(serverID: String?, deepLink: FDBDeepLink) {
        self.serverID = serverID
        self.deepLink = deepLink
    }
}

/// Per-server CoreSpotlight indexing & atomic domain purge contract.
public protocol FDBSpotlightIndexing: Sendable {
    func indexWorkspaceContent(
        serverID: String,
        workspaceName: String,
        conversations: [ConversationSummary],
        spaces: [SpaceSummary]
    ) async throws

    /// Atomically purges every indexed item belonging to `com.fdbase.ios.server.<serverID>` on logout or session expiry.
    func purgeServer(serverID: String) async throws

    func purgeAll() async throws
}

/// Canonical identifier & sanitization helpers shared by ``SystemSpotlightIndexer`` and ``InMemorySpotlightIndexer``.
public enum FDBSpotlightCodec: Sendable {
    public static let domainPrefix = "com.fdbase.ios.server."
    public static let uniqueSchemePrefix = "fdb-spotlight://v1/"
    public static let searchableActivityType = "com.apple.corespotlightitem"
    public static let searchableIdentifierUserInfoKey = "kCSSearchableItemActivityIdentifier"

    public static func domainIdentifier(for serverID: String) -> String? {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeIdentifier(trimmed) else { return nil }
        return "\(domainPrefix)\(trimmed)"
    }

    public static func uniqueIdentifier(
        serverID: String,
        kind: FDBSpotlightEntityKind,
        entityID: String
    ) -> String? {
        let cleanServer = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEntity = entityID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeIdentifier(cleanServer), isSafeIdentifier(cleanEntity) else {
            return nil
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/\\?#%")
        guard let encServer = cleanServer.addingPercentEncoding(withAllowedCharacters: allowed),
              let encEntity = cleanEntity.addingPercentEncoding(withAllowedCharacters: allowed) else {
            return nil
        }
        return "\(uniqueSchemePrefix)\(encServer)/\(kind.rawValue)/\(encEntity)"
    }

    /// Resolves a `CSSearchableItemActivityIdentifier` (or direct `fdb://` URI) back to a safe ``FDBSpotlightSelection``.
    public static func resolveSelection(fromUniqueIdentifier rawIdentifier: String) -> FDBSpotlightSelection? {
        let trimmed = rawIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 1024 else { return nil }

        if trimmed.lowercased().hasPrefix("fdb://") {
            guard let link = FDBDeepLinkParser.parse(trimmed) else { return nil }
            return FDBSpotlightSelection(serverID: nil, deepLink: link)
        }

        guard trimmed.hasPrefix(uniqueSchemePrefix) else { return nil }
        let tail = String(trimmed.dropFirst(uniqueSchemePrefix.count))
        let parts = tail.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3,
              let serverID = FDBDeepLinkParser.safePercentDecode(String(parts[0])),
              let kind = FDBSpotlightEntityKind(rawValue: String(parts[1])),
              let entityID = FDBDeepLinkParser.safePercentDecode(String(parts[2])),
              isSafeIdentifier(serverID),
              isSafeIdentifier(entityID) else {
            return nil
        }

        switch kind {
        case .conversation:
            guard let link = FDBDeepLinkParser.parse("fdb://chat/\(percentEncodePathSegment(entityID))") else {
                return nil
            }
            return FDBSpotlightSelection(serverID: serverID, deepLink: link)
        case .space:
            guard let uri = FDBSystemDeepLinkBridge.spaceURI(slug: entityID),
                  let link = FDBDeepLinkParser.parse(uri) else {
                return nil
            }
            return FDBSpotlightSelection(serverID: serverID, deepLink: link)
        }
    }

    /// Extracts a ``FDBSpotlightSelection`` from a Spotlight continuation `NSUserActivity`.
    public static func resolveSelection(from userActivity: NSUserActivity) -> FDBSpotlightSelection? {
        #if canImport(CoreSpotlight)
        let expectedType = CSSearchableItemActionType
        let idKey = CSSearchableItemActivityIdentifier
        #else
        let expectedType = searchableActivityType
        let idKey = searchableIdentifierUserInfoKey
        #endif

        guard userActivity.activityType == expectedType || userActivity.activityType == searchableActivityType else {
            return nil
        }
        if let identifier = userActivity.userInfo?[idKey] as? String {
            return resolveSelection(fromUniqueIdentifier: identifier)
        }
        if let fallback = userActivity.userInfo?[searchableIdentifierUserInfoKey] as? String {
            return resolveSelection(fromUniqueIdentifier: fallback)
        }
        return nil
    }

    /// Builds sanitized, secret-free ``FDBSpotlightRecord`` values for a workspace's cached conversations and spaces.
    public static func buildRecords(
        serverID: String,
        workspaceName: String,
        conversations: [ConversationSummary],
        spaces: [SpaceSummary]
    ) -> [FDBSpotlightRecord] {
        guard let domain = domainIdentifier(for: serverID) else { return [] }
        let safeWorkspace = sanitizeDisplayText(workspaceName, fallback: "工作区")
        var records: [FDBSpotlightRecord] = []
        records.reserveCapacity(spaces.count + conversations.count)

        for space in spaces {
            let key = space.slug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? space.id : space.slug
            guard let uid = uniqueIdentifier(serverID: serverID, kind: .space, entityID: key) else {
                continue
            }
            let title = sanitizeDisplayText(space.name, fallback: key)
            records.append(
                FDBSpotlightRecord(
                    uniqueIdentifier: uid,
                    domainIdentifier: domain,
                    serverID: serverID,
                    kind: .space,
                    entityID: key,
                    title: title,
                    subtitle: "工作区空间 · \(safeWorkspace)"
                )
            )
        }

        for conv in conversations {
            guard let uid = uniqueIdentifier(serverID: serverID, kind: .conversation, entityID: conv.id) else {
                continue
            }
            let title = sanitizeDisplayText(conv.title, fallback: "工作区对话")
            records.append(
                FDBSpotlightRecord(
                    uniqueIdentifier: uid,
                    domainIdentifier: domain,
                    serverID: serverID,
                    kind: .conversation,
                    entityID: conv.id,
                    title: title,
                    subtitle: "工作区对话 · \(safeWorkspace)"
                )
            )
        }

        return records
    }

    private static func sanitizeDisplayText(_ raw: String, fallback: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmed.isEmpty ? fallback : String(trimmed.prefix(160))
        return HumanErrorPresenter.redactDiagnostic(candidate)
    }

    private static func isSafeIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty,
              value.count <= 128,
              value != ".",
              value != "..",
              !value.contains("/"),
              !value.contains("\\"),
              !value.contains(".."),
              !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
            return false
        }
        return true
    }

    private static func percentEncodePathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/\\?#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

/// Deterministic in-memory Spotlight indexer for unit tests and `--uitest-hermetic` mode.
public actor InMemorySpotlightIndexer: FDBSpotlightIndexing {
    private var domains: [String: [FDBSpotlightRecord]] = [:]
    private var purgeHistory: [String] = []

    public init() {}

    public func indexWorkspaceContent(
        serverID: String,
        workspaceName: String,
        conversations: [ConversationSummary],
        spaces: [SpaceSummary]
    ) async throws {
        guard let domain = FDBSpotlightCodec.domainIdentifier(for: serverID) else { return }
        let built = FDBSpotlightCodec.buildRecords(
            serverID: serverID,
            workspaceName: workspaceName,
            conversations: conversations,
            spaces: spaces
        )
        domains[domain] = built
    }

    public func purgeServer(serverID: String) async throws {
        guard let domain = FDBSpotlightCodec.domainIdentifier(for: serverID) else { return }
        domains.removeValue(forKey: domain)
        purgeHistory.append(domain)
    }

    public func purgeAll() async throws {
        domains.removeAll()
    }

    public func records(forServerID serverID: String) -> [FDBSpotlightRecord] {
        guard let domain = FDBSpotlightCodec.domainIdentifier(for: serverID) else { return [] }
        return domains[domain] ?? []
    }

    public func allRecords() -> [FDBSpotlightRecord] {
        domains.values.flatMap { $0 }
    }

    public func purgedDomains() -> [String] {
        purgeHistory
    }
}

/// Production CoreSpotlight indexer backed by `CSSearchableIndex`.
public actor SystemSpotlightIndexer: FDBSpotlightIndexing {
    public init() {}

    public func indexWorkspaceContent(
        serverID: String,
        workspaceName: String,
        conversations: [ConversationSummary],
        spaces: [SpaceSummary]
    ) async throws {
        #if canImport(CoreSpotlight)
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        let records = FDBSpotlightCodec.buildRecords(
            serverID: serverID,
            workspaceName: workspaceName,
            conversations: conversations,
            spaces: spaces
        )
        guard let domain = FDBSpotlightCodec.domainIdentifier(for: serverID) else { return }
        let index = CSSearchableIndex.default()
        try await index.deleteSearchableItems(withDomainIdentifiers: [domain])
        guard !records.isEmpty else { return }

        let items: [CSSearchableItem] = records.map { record in
            let attrs = CSSearchableItemAttributeSet(contentType: .content)
            attrs.title = record.title
            attrs.contentDescription = record.subtitle
            return CSSearchableItem(
                uniqueIdentifier: record.uniqueIdentifier,
                domainIdentifier: record.domainIdentifier,
                attributeSet: attrs
            )
        }
        try await index.indexSearchableItems(items)
        #else
        _ = (serverID, workspaceName, conversations, spaces)
        #endif
    }

    public func purgeServer(serverID: String) async throws {
        #if canImport(CoreSpotlight)
        guard CSSearchableIndex.isIndexingAvailable(),
              let domain = FDBSpotlightCodec.domainIdentifier(for: serverID) else {
            return
        }
        try await CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: [domain])
        #else
        _ = serverID
        #endif
    }

    public func purgeAll() async throws {
        #if canImport(CoreSpotlight)
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        try await CSSearchableIndex.default().deleteAllSearchableItems()
        #endif
    }
}
