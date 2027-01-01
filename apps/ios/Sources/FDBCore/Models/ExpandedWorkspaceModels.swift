import Foundation

// MARK: - KB Governance

/// File governance metadata returned by `GET /api/v1/spaces/{slug}/files/governance?path=...`.
public struct KBFileGovernance: Sendable, Codable, Equatable, Hashable {
    public let path: String
    public let status: String
    public let ownerID: String?
    public let ownerName: String?
    public let reviewCycleDays: Int?
    public let nextReviewAt: String?
    public let tags: [String]
    public let summary: String?
    public let updatedAt: String?

    public init(
        path: String = "",
        status: String = "draft",
        ownerID: String? = nil,
        ownerName: String? = nil,
        reviewCycleDays: Int? = nil,
        nextReviewAt: String? = nil,
        tags: [String] = [],
        summary: String? = nil,
        updatedAt: String? = nil
    ) {
        self.path = path
        self.status = status
        self.ownerID = ownerID
        self.ownerName = ownerName
        self.reviewCycleDays = reviewCycleDays
        self.nextReviewAt = nextReviewAt
        self.tags = tags
        self.summary = summary
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case path
        case relPath = "rel_path"
        case status
        case lifecycleStatus = "lifecycle_status"
        case ownerID = "owner_id"
        case ownerName = "owner_name"
        case reviewCycleDays = "review_cycle_days"
        case nextReviewAt = "next_review_at"
        case tags
        case summary
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try ResilientDecode.firstNonBlank(from: container, keys: [.path, .relPath]) ?? ""
        status = try ResilientDecode.firstNonBlank(from: container, keys: [.status, .lifecycleStatus]) ?? "draft"
        ownerID = try container.decodeIfPresent(String.self, forKey: .ownerID)
        ownerName = try container.decodeIfPresent(String.self, forKey: .ownerName)
        reviewCycleDays = try container.decodeIfPresent(Int.self, forKey: .reviewCycleDays)
        nextReviewAt = try container.decodeIfPresent(String.self, forKey: .nextReviewAt)
        tags = try container.decodeIfPresent([String].self, forKey: .tags) ?? []
        summary = try container.decodeIfPresent(String.self, forKey: .summary)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(ownerID, forKey: .ownerID)
        try container.encodeIfPresent(ownerName, forKey: .ownerName)
        try container.encodeIfPresent(reviewCycleDays, forKey: .reviewCycleDays)
        try container.encodeIfPresent(nextReviewAt, forKey: .nextReviewAt)
        try container.encode(tags, forKey: .tags)
        try container.encodeIfPresent(summary, forKey: .summary)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

// MARK: - Native fdbase Knowledge Base (/api/v1/kb/*) & Core Plugin State (/api/v1/plugins)

public struct KBFolder: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let parentID: String?
    public let name: String
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        parentID: String? = nil,
        name: String,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.parentID = parentID
        self.name = name
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case parentID = "parent_id"
        case name
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        parentID = try container.decodeIfPresent(String.self, forKey: .parentID)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct KBDocumentSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let folderID: String?
    public let title: String
    public let kind: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let version: Int
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        folderID: String? = nil,
        title: String,
        kind: String = "markdown",
        mimeType: String = "text/markdown",
        sizeBytes: Int64 = 0,
        version: Int = 1,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.folderID = folderID
        self.title = title
        self.kind = kind
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.version = version
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case folderID = "folder_id"
        case title
        case kind
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case version
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        folderID = try container.decodeIfPresent(String.self, forKey: .folderID)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "markdown"
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType) ?? "text/markdown"
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct KBDocumentDetail: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let folderID: String?
    public let title: String
    public let kind: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let contentMD: String
    public let blobKey: String?
    public let version: Int
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        folderID: String? = nil,
        title: String,
        kind: String = "markdown",
        mimeType: String = "text/markdown",
        sizeBytes: Int64 = 0,
        contentMD: String = "",
        blobKey: String? = nil,
        version: Int = 1,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.folderID = folderID
        self.title = title
        self.kind = kind
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.contentMD = contentMD
        self.blobKey = blobKey
        self.version = version
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case folderID = "folder_id"
        case title
        case kind
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case contentMD = "content_md"
        case content
        case blobKey = "blob_key"
        case version
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        folderID = try container.decodeIfPresent(String.self, forKey: .folderID)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "markdown"
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType) ?? "text/markdown"
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        contentMD = try container.decodeIfPresent(String.self, forKey: .contentMD)
            ?? container.decodeIfPresent(String.self, forKey: .content)
            ?? ""
        blobKey = try container.decodeIfPresent(String.self, forKey: .blobKey)
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(orgID, forKey: .orgID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encodeIfPresent(folderID, forKey: .folderID)
        try container.encode(title, forKey: .title)
        try container.encode(kind, forKey: .kind)
        try container.encode(mimeType, forKey: .mimeType)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encode(contentMD, forKey: .contentMD)
        try container.encodeIfPresent(blobKey, forKey: .blobKey)
        try container.encode(version, forKey: .version)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

public struct CreateKBDocumentRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let title: String
    public let folderID: String?
    public let contentMD: String?

    public init(
        spaceID: String,
        title: String,
        folderID: String? = nil,
        contentMD: String? = nil
    ) {
        self.spaceID = spaceID
        self.title = title
        self.folderID = folderID
        self.contentMD = contentMD
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case folderID = "folder_id"
        case contentMD = "content_md"
    }
}

public struct UpdateKBDocumentRequest: Sendable, Codable, Equatable, Hashable {
    public let title: String?
    public let folderID: String?
    public let contentMD: String?

    public init(
        title: String? = nil,
        folderID: String? = nil,
        contentMD: String? = nil
    ) {
        self.title = title
        self.folderID = folderID
        self.contentMD = contentMD
    }

    enum CodingKeys: String, CodingKey {
        case title
        case folderID = "folder_id"
        case contentMD = "content_md"
    }
}

public struct CreateKBFolderRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let name: String
    public let parentID: String?

    public init(
        spaceID: String,
        name: String,
        parentID: String? = nil
    ) {
        self.spaceID = spaceID
        self.name = name
        self.parentID = parentID
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case name
        case parentID = "parent_id"
    }
}

public struct KBSearchHit: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { documentID }
    public let documentID: String
    public let spaceID: String
    public let title: String
    public let excerpt: String
    public let score: Double
    public let updatedAt: String?

    public init(
        documentID: String,
        spaceID: String = "",
        title: String,
        excerpt: String = "",
        score: Double = 0.0,
        updatedAt: String? = nil
    ) {
        self.documentID = documentID
        self.spaceID = spaceID
        self.title = title
        self.excerpt = excerpt
        self.score = score
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case documentID = "document_id"
        case id
        case spaceID = "space_id"
        case title
        case excerpt
        case snippet
        case score
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        documentID = try ResilientDecode.firstNonBlank(from: container, keys: [.documentID, .id]) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        excerpt = try ResilientDecode.firstNonBlank(from: container, keys: [.excerpt, .snippet]) ?? ""
        score = try container.decodeIfPresent(Double.self, forKey: .score) ?? 0.0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(documentID, forKey: .documentID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encode(title, forKey: .title)
        try container.encode(excerpt, forKey: .excerpt)
        try container.encode(score, forKey: .score)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

/// Core/community plugin runtime state returned by `GET /api/v1/plugins`.
public struct PluginStateInfo: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { pluginID }
    public let pluginID: String
    public let name: String
    public let enabled: Bool
    public let spaceOverride: Bool?

    public init(
        pluginID: String,
        name: String = "",
        enabled: Bool = true,
        spaceOverride: Bool? = nil
    ) {
        self.pluginID = pluginID
        self.name = name.isEmpty ? pluginID : name
        self.enabled = enabled
        self.spaceOverride = spaceOverride
    }

    enum CodingKeys: String, CodingKey {
        case pluginID = "plugin_id"
        case id
        case name
        case enabled
        case effectiveEnabled = "effective_enabled"
        case spaceOverride = "space_override"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedID = try ResilientDecode.firstNonBlank(from: container, keys: [.pluginID, .id]) ?? ""
        pluginID = resolvedID
        name = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .name)) ?? resolvedID
        if let eff = try container.decodeIfPresent(Bool.self, forKey: .effectiveEnabled) {
            enabled = eff
        } else {
            enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        }
        spaceOverride = try container.decodeIfPresent(Bool.self, forKey: .spaceOverride)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(pluginID, forKey: .pluginID)
        try container.encode(name, forKey: .name)
        try container.encode(enabled, forKey: .enabled)
        try container.encodeIfPresent(spaceOverride, forKey: .spaceOverride)
    }
}
