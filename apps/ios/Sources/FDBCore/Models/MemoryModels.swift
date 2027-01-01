import Foundation

/// Semantic category of a persisted Space memory entry (`MemoryHub`).
public enum MemoryKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case fact
    case preference
    case decision
    case procedure
    case episode

    public static func fromWire(_ raw: String?) -> MemoryKind {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "preference":
            return .preference
        case "decision":
            return .decision
        case "procedure":
            return .procedure
        case "episode":
            return .episode
        default:
            return .fact
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = MemoryKind.fromWire(raw)
    }

    public var displayLabel: String {
        switch self {
        case .fact: return "事实"
        case .preference: return "偏好"
        case .decision: return "决策"
        case .procedure: return "流程"
        case .episode: return "经历"
        }
    }
}

/// Storage and session-injection tier for a Space memory entry (ADR-0006).
public enum MemoryTier: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case hotIndex = "hot_index"
    case coldNote = "cold_note"

    public static func fromWire(_ raw: String?) -> MemoryTier {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "hot_index", "hot":
            return .hotIndex
        default:
            return .coldNote
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = MemoryTier.fromWire(raw)
    }

    public var displayLabel: String {
        switch self {
        case .hotIndex: return "热层核心记忆"
        case .coldNote: return "冷层主题笔记"
        }
    }
}

/// Origin/author classification for a Space memory entry (ADR-0006).
public enum MemoryAuthorKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case user
    case agentHitl = "agent_hitl"
    case dream
    case importSource = "import"
    case system

    public static func fromWire(_ raw: String?) -> MemoryAuthorKind {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "agent_hitl":
            return .agentHitl
        case "dream":
            return .dream
        case "import":
            return .importSource
        case "system":
            return .system
        default:
            return .user
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = MemoryAuthorKind.fromWire(raw)
    }

    public var displayLabel: String {
        switch self {
        case .user: return "手动写入"
        case .agentHitl: return "人工审批合入"
        case .dream: return "后台整理沉淀"
        case .importSource: return "外部导入"
        case .system: return "系统记录"
        }
    }
}

/// Active backing driver for a Space's `MemoryHub` binding.
public enum MemoryDriverKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case builtinSpace = "builtin.space"
    case mcp

    public static func fromWire(_ raw: String?) -> MemoryDriverKind {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "mcp":
            return .mcp
        default:
            return .builtinSpace
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = MemoryDriverKind.fromWire(raw)
    }
}

/// Immutable read view of a Space-scoped memory entry.
/// Sensitive memory content is strictly held in volatile memory only and never persisted locally.
public struct MemoryEntry: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let providerID: String
    public let strategySkillSlug: String
    public let kind: MemoryKind
    public let tier: MemoryTier
    public let topicPath: String
    public let summaryLine: String
    public let contentFingerprint: String
    public let authorKind: MemoryAuthorKind
    public let tokenEstimate: Int
    public let redactionCount: Int
    public let versionRev: Int64
    public let content: String
    public let sourceURI: String
    public let sourceLabel: String
    public let tags: [String]
    public let isStale: Bool
    public let staleReason: String?
    public let createdBy: String?
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        providerID: String = "builtin.space",
        strategySkillSlug: String = "",
        kind: MemoryKind = .fact,
        tier: MemoryTier = .coldNote,
        topicPath: String = "",
        summaryLine: String = "",
        contentFingerprint: String = "",
        authorKind: MemoryAuthorKind = .user,
        tokenEstimate: Int = 0,
        redactionCount: Int = 0,
        versionRev: Int64 = 1,
        content: String,
        sourceURI: String = "",
        sourceLabel: String = "",
        tags: [String] = [],
        isStale: Bool = false,
        staleReason: String? = nil,
        createdBy: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.providerID = providerID
        self.strategySkillSlug = strategySkillSlug
        self.kind = kind
        self.tier = tier
        self.topicPath = topicPath
        self.summaryLine = summaryLine
        self.contentFingerprint = contentFingerprint
        self.authorKind = authorKind
        self.tokenEstimate = tokenEstimate
        self.redactionCount = redactionCount
        self.versionRev = versionRev
        self.content = content
        self.sourceURI = sourceURI
        self.sourceLabel = sourceLabel
        self.tags = tags
        self.isStale = isStale
        self.staleReason = staleReason
        self.createdBy = createdBy
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var displayTitle: String {
        let summary = summaryLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if !summary.isEmpty {
            return summary
        }
        let body = content.trimmingCharacters(in: .whitespacesAndNewlines)
        if body.count <= 80 {
            return body
        }
        return String(body.prefix(80)) + "…"
    }

    public var hasFDBSourceURI: Bool {
        sourceURI.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("fdb://")
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case providerID = "provider_id"
        case strategySkillSlug = "strategy_skill_slug"
        case kind
        case tier
        case topicPath = "topic_path"
        case summaryLine = "summary_line"
        case contentFingerprint = "content_fingerprint"
        case authorKind = "author_kind"
        case tokenEstimate = "token_estimate"
        case redactionCount = "redaction_count"
        case versionRev = "version_rev"
        case content
        case sourceURI = "source_uri"
        case sourceLabel = "source_label"
        case tags
        case stale
        case isStale = "is_stale"
        case staleReason = "stale_reason"
        case createdBy = "created_by"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = ResilientDecode.stringOrInt(from: container, forKey: .orgID) ?? ""
        spaceID = ResilientDecode.stringOrInt(from: container, forKey: .spaceID) ?? ""
        providerID = try container.decodeIfPresent(String.self, forKey: .providerID) ?? "builtin.space"
        strategySkillSlug = try container.decodeIfPresent(String.self, forKey: .strategySkillSlug) ?? ""
        kind = try container.decodeIfPresent(MemoryKind.self, forKey: .kind) ?? .fact
        tier = try container.decodeIfPresent(MemoryTier.self, forKey: .tier) ?? .coldNote
        topicPath = try container.decodeIfPresent(String.self, forKey: .topicPath) ?? ""
        summaryLine = try container.decodeIfPresent(String.self, forKey: .summaryLine) ?? ""
        contentFingerprint = try container.decodeIfPresent(String.self, forKey: .contentFingerprint) ?? ""
        authorKind = try container.decodeIfPresent(MemoryAuthorKind.self, forKey: .authorKind) ?? .user
        tokenEstimate = try container.decodeIfPresent(Int.self, forKey: .tokenEstimate) ?? 0
        redactionCount = try container.decodeIfPresent(Int.self, forKey: .redactionCount) ?? 0
        versionRev = try container.decodeIfPresent(Int64.self, forKey: .versionRev) ?? 1
        content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
        sourceURI = try container.decodeIfPresent(String.self, forKey: .sourceURI) ?? ""
        sourceLabel = try container.decodeIfPresent(String.self, forKey: .sourceLabel) ?? ""
        let decodedTags = try container.decodeIfPresent([String].self, forKey: .tags) ?? []
        tags = decodedTags
        let explicitStale = try container.decodeIfPresent(Bool.self, forKey: .stale)
            ?? container.decodeIfPresent(Bool.self, forKey: .isStale)
        let hasStaleTag = decodedTags.contains {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "stale"
        }
        isStale = explicitStale ?? hasStaleTag
        staleReason = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .staleReason))
        createdBy = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .createdBy))
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt) ?? createdAt
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(orgID, forKey: .orgID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encode(providerID, forKey: .providerID)
        try container.encode(strategySkillSlug, forKey: .strategySkillSlug)
        try container.encode(kind, forKey: .kind)
        try container.encode(tier, forKey: .tier)
        try container.encode(topicPath, forKey: .topicPath)
        try container.encode(summaryLine, forKey: .summaryLine)
        try container.encode(contentFingerprint, forKey: .contentFingerprint)
        try container.encode(authorKind, forKey: .authorKind)
        try container.encode(tokenEstimate, forKey: .tokenEstimate)
        try container.encode(redactionCount, forKey: .redactionCount)
        try container.encode(versionRev, forKey: .versionRev)
        try container.encode(content, forKey: .content)
        try container.encode(sourceURI, forKey: .sourceURI)
        try container.encode(sourceLabel, forKey: .sourceLabel)
        try container.encode(tags, forKey: .tags)
        try container.encode(isStale, forKey: .stale)
        try container.encodeIfPresent(staleReason, forKey: .staleReason)
        try container.encodeIfPresent(createdBy, forKey: .createdBy)
        try container.encode(createdAt, forKey: .createdAt)
        try container.encode(updatedAt, forKey: .updatedAt)
    }
}

/// Snapshot or `?since=rev` incremental sync response from `GET /api/v1/spaces/{space_id}/memory`.
public struct MemorySyncPage: Sendable, Codable, Equatable, Hashable {
    public let entries: [MemoryEntry]
    public let removedIDs: [String]
    public let latestRev: Int64?
    public let isIncremental: Bool

    public init(
        entries: [MemoryEntry],
        removedIDs: [String] = [],
        latestRev: Int64? = nil,
        isIncremental: Bool = false
    ) {
        self.entries = entries
        self.removedIDs = removedIDs
        self.latestRev = latestRev ?? entries.map(\.versionRev).max()
        self.isIncremental = isIncremental
    }

    enum CodingKeys: String, CodingKey {
        case entries
        case items
        case removedIDs = "removed_ids"
        case deletedIDs = "deleted_ids"
        case forgottenIDs = "forgotten_ids"
        case latestRev = "latest_rev"
        case memoryRev = "memory_rev"
        case rev
        case incremental
    }

    public init(from decoder: any Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let directArray = try? single.decode([MemoryEntry].self) {
            self.entries = directArray
            self.removedIDs = []
            self.latestRev = directArray.map(\.versionRev).max()
            self.isIncremental = false
            return
        }

        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedEntries = try container.decodeIfPresent([MemoryEntry].self, forKey: .entries)
            ?? container.decodeIfPresent([MemoryEntry].self, forKey: .items)
            ?? []
        let decodedRemoved = try container.decodeIfPresent([String].self, forKey: .removedIDs)
            ?? container.decodeIfPresent([String].self, forKey: .deletedIDs)
            ?? container.decodeIfPresent([String].self, forKey: .forgottenIDs)
            ?? []
        let explicitRev = try container.decodeIfPresent(Int64.self, forKey: .latestRev)
            ?? container.decodeIfPresent(Int64.self, forKey: .memoryRev)
            ?? container.decodeIfPresent(Int64.self, forKey: .rev)
        let explicitIncremental = try container.decodeIfPresent(Bool.self, forKey: .incremental)

        self.entries = decodedEntries
        self.removedIDs = decodedRemoved
        self.latestRev = explicitRev ?? decodedEntries.map(\.versionRev).max()
        self.isIncremental = explicitIncremental ?? !decodedRemoved.isEmpty
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(entries, forKey: .entries)
        try container.encode(removedIDs, forKey: .removedIDs)
        try container.encodeIfPresent(latestRev, forKey: .latestRev)
        try container.encode(isIncremental, forKey: .incremental)
    }
}

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/recall`.
public struct MemoryRecallRequest: Sendable, Codable, Equatable, Hashable {
    public let query: String
    public let limit: Int?
    public let kind: MemoryKind?
    public let includeExternalMCP: Bool?

    public init(
        query: String,
        limit: Int? = 20,
        kind: MemoryKind? = nil,
        includeExternalMCP: Bool? = nil
    ) {
        self.query = query
        self.limit = limit
        self.kind = kind
        self.includeExternalMCP = includeExternalMCP
    }

    enum CodingKeys: String, CodingKey {
        case query
        case limit
        case kind
        case includeExternalMCP = "include_external_mcp"
    }
}

/// Ranked memory recall hit with relevance score and match channel metadata.
public struct MemoryRecallHit: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { entry.id }
    public let entry: MemoryEntry
    public let score: Double
    public let matchedVia: String

    public init(
        entry: MemoryEntry,
        score: Double = 0.0,
        matchedVia: String = "fts"
    ) {
        self.entry = entry
        self.score = score
        self.matchedVia = matchedVia
    }

    enum CodingKeys: String, CodingKey {
        case entry
        case score
        case matchedVia = "matched_via"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        entry = try container.decode(MemoryEntry.self, forKey: .entry)
        score = try container.decodeIfPresent(Double.self, forKey: .score) ?? 0.0
        matchedVia = try container.decodeIfPresent(String.self, forKey: .matchedVia) ?? "fts"
    }
}

/// Response returned by `POST /api/v1/spaces/{space_id}/memory/recall`.
public struct MemoryRecallResponse: Sendable, Codable, Equatable, Hashable {
    public let hits: [MemoryRecallHit]
    public let activeDriver: MemoryDriverKind
    public let externalFallbackNotice: String?

    public init(
        hits: [MemoryRecallHit] = [],
        activeDriver: MemoryDriverKind = .builtinSpace,
        externalFallbackNotice: String? = nil
    ) {
        self.hits = hits
        self.activeDriver = activeDriver
        self.externalFallbackNotice = externalFallbackNotice
    }

    enum CodingKeys: String, CodingKey {
        case hits
        case activeDriver = "active_driver"
        case externalFallbackNotice = "external_fallback_notice"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        hits = try container.decodeIfPresent([MemoryRecallHit].self, forKey: .hits) ?? []
        activeDriver = try container.decodeIfPresent(MemoryDriverKind.self, forKey: .activeDriver) ?? .builtinSpace
        externalFallbackNotice = ResilientDecode.nonBlank(
            try container.decodeIfPresent(String.self, forKey: .externalFallbackNotice)
        )
    }
}

/// Confirmation payload returned by `DELETE /api/v1/spaces/{space_id}/memory/{entry_id}`.
public struct MemoryForgetResponse: Sendable, Codable, Equatable, Hashable {
    public let forgotten: Bool
    public let entryID: String
    public let providerID: String
    public let memoryRev: Int64?

    public init(
        forgotten: Bool = true,
        entryID: String,
        providerID: String = "builtin.space",
        memoryRev: Int64? = nil
    ) {
        self.forgotten = forgotten
        self.entryID = entryID
        self.providerID = providerID
        self.memoryRev = memoryRev
    }

    enum CodingKeys: String, CodingKey {
        case forgotten
        case entryID = "entry_id"
        case providerID = "provider_id"
        case memoryRev = "memory_rev"
        case rev
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        forgotten = try container.decodeIfPresent(Bool.self, forKey: .forgotten) ?? true
        entryID = ResilientDecode.stringOrInt(from: container, forKey: .entryID) ?? ""
        providerID = try container.decodeIfPresent(String.self, forKey: .providerID) ?? "builtin.space"
        memoryRev = try container.decodeIfPresent(Int64.self, forKey: .memoryRev)
            ?? container.decodeIfPresent(Int64.self, forKey: .rev)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(forgotten, forKey: .forgotten)
        try container.encode(entryID, forKey: .entryID)
        try container.encode(providerID, forKey: .providerID)
        try container.encodeIfPresent(memoryRev, forKey: .memoryRev)
    }
}
