import Foundation

public struct SpaceSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let slug: String
    public let name: String
    public let description: String?
    public let icon: String?
    public let role: String?
    public let fileCount: Int
    public let updatedAt: String?

    public init(
        id: String,
        slug: String,
        name: String,
        description: String? = nil,
        icon: String? = nil,
        role: String? = nil,
        fileCount: Int = 0,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.slug = slug
        self.name = name
        self.description = description
        self.icon = icon
        self.role = role
        self.fileCount = fileCount
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case slug
        case name
        case description
        case icon
        case role
        case fileCount = "file_count"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        slug = try container.decodeIfPresent(String.self, forKey: .slug) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? slug
        description = try container.decodeIfPresent(String.self, forKey: .description)
        icon = try container.decodeIfPresent(String.self, forKey: .icon)
        role = try container.decodeIfPresent(String.self, forKey: .role)
        fileCount = try container.decodeIfPresent(Int.self, forKey: .fileCount) ?? 0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public enum FileTreeNodeKind: String, Sendable, Codable, Equatable, Hashable {
    case file
    case directory
}

public struct FileTreeNode: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { path }
    public let path: String
    public let name: String
    public let kind: FileTreeNodeKind
    public let sizeBytes: Int64
    public let mimeType: String?
    public let updatedAt: String?
    public let children: [FileTreeNode]

    public init(
        path: String,
        name: String,
        kind: FileTreeNodeKind = .file,
        sizeBytes: Int64 = 0,
        mimeType: String? = nil,
        updatedAt: String? = nil,
        children: [FileTreeNode] = []
    ) {
        self.path = path
        self.name = name
        self.kind = kind
        self.sizeBytes = sizeBytes
        self.mimeType = mimeType
        self.updatedAt = updatedAt
        self.children = children
    }

    enum CodingKeys: String, CodingKey {
        case path
        case relPath = "rel_path"
        case name
        case kind
        case isDir = "is_dir"
        case sizeBytes = "size_bytes"
        case mimeType = "mime_type"
        case updatedAt = "updated_at"
        case children
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedPath = try ResilientDecode.firstNonBlank(from: container, keys: [.path, .relPath]) ?? ""
        path = resolvedPath
        let fallbackName = resolvedPath.split(separator: "/").last.map(String.init) ?? resolvedPath
        name = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .name)) ?? fallbackName
        let isDir = try container.decodeIfPresent(Bool.self, forKey: .isDir) ?? false
        let rawKind = (try container.decodeIfPresent(String.self, forKey: .kind))?.lowercased()
        if isDir || rawKind == "directory" || rawKind == "dir" || rawKind == "folder" {
            kind = .directory
        } else {
            kind = .file
        }
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        children = try container.decodeIfPresent([FileTreeNode].self, forKey: .children) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(name, forKey: .name)
        try container.encode(kind, forKey: .kind)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encodeIfPresent(mimeType, forKey: .mimeType)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try container.encode(children, forKey: .children)
    }
}

public struct FileContent: Sendable, Codable, Equatable, Hashable {
    public let path: String
    public let name: String?
    public let content: String
    public let mimeType: String?
    public let sizeBytes: Int64
    public let etag: String?
    public let updatedAt: String?

    public init(
        path: String = "",
        name: String? = nil,
        content: String = "",
        mimeType: String? = nil,
        sizeBytes: Int64 = 0,
        etag: String? = nil,
        updatedAt: String? = nil
    ) {
        self.path = path
        self.name = name
        self.content = content
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.etag = etag
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case path
        case relPath = "rel_path"
        case name
        case content
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case etag
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedPath = try ResilientDecode.firstNonBlank(from: container, keys: [.path, .relPath]) ?? ""
        path = resolvedPath
        let fallbackName = resolvedPath.split(separator: "/").last.map(String.init)
        name = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .name)) ?? fallbackName
        content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType)
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        etag = try container.decodeIfPresent(String.self, forKey: .etag)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encodeIfPresent(name, forKey: .name)
        try container.encode(content, forKey: .content)
        try container.encodeIfPresent(mimeType, forKey: .mimeType)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encodeIfPresent(etag, forKey: .etag)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

public struct SearchHit: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let spaceSlug: String
    public let path: String?
    public let title: String
    public let snippet: String
    public let resourceURI: String?
    public let routeHint: String?
    public let score: Double
    public let updatedAt: String?

    public init(
        id: String,
        spaceSlug: String,
        path: String? = nil,
        title: String,
        snippet: String = "",
        resourceURI: String? = nil,
        routeHint: String? = nil,
        score: Double = 0.0,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.spaceSlug = spaceSlug
        self.path = path
        self.title = title
        self.snippet = snippet
        self.resourceURI = resourceURI
        self.routeHint = routeHint
        self.score = score
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case spaceSlug = "space_slug"
        case path
        case title
        case snippet
        case resourceURI = "resource_uri"
        case uri
        case routeHint = "route_hint"
        case meta
        case score
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        snippet = try container.decodeIfPresent(String.self, forKey: .snippet) ?? ""
        routeHint = try container.decodeIfPresent(String.self, forKey: .routeHint)
        resourceURI = try ResilientDecode.firstNonBlank(from: container, keys: [.resourceURI, .uri])
        let meta = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .meta)
        let metaRelPath = ResilientDecode.nonBlank(meta?["rel_path"]?.stringValue)
        let routeHintPath = SearchHit.extractFilePath(fromRouteHint: routeHint)
        path = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .path))
            ?? metaRelPath
            ?? routeHintPath
        score = try container.decodeIfPresent(Double.self, forKey: .score) ?? 0.0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(spaceSlug, forKey: .spaceSlug)
        try container.encodeIfPresent(path, forKey: .path)
        try container.encode(title, forKey: .title)
        try container.encode(snippet, forKey: .snippet)
        try container.encodeIfPresent(resourceURI, forKey: .resourceURI)
        try container.encodeIfPresent(routeHint, forKey: .routeHint)
        try container.encode(score, forKey: .score)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }

    private static func extractFilePath(fromRouteHint hint: String?) -> String? {
        guard let hint, let range = hint.range(of: "file=") else { return nil }
        let suffix = hint[range.upperBound...]
        let raw = suffix.split(separator: "&", maxSplits: 1).first.map(String.init) ?? ""
        return ResilientDecode.nonBlank(raw.removingPercentEncoding ?? raw)
    }
}

public struct ConversationSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let spaceSlug: String?
    public let lastMessagePreview: String?
    public let unreadCount: Int
    public let updatedAt: String?
    public let isPinned: Bool
    public let lastSeq: Int64?

    public init(
        id: String,
        title: String,
        spaceSlug: String? = nil,
        lastMessagePreview: String? = nil,
        unreadCount: Int = 0,
        updatedAt: String? = nil,
        isPinned: Bool = false,
        lastSeq: Int64? = nil
    ) {
        self.id = id
        self.title = title
        self.spaceSlug = spaceSlug
        self.lastMessagePreview = lastMessagePreview
        self.unreadCount = unreadCount
        self.updatedAt = updatedAt
        self.isPinned = isPinned
        self.lastSeq = lastSeq
    }

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case spaceSlug = "space_slug"
        case lastMessagePreview = "last_message_preview"
        case unreadCount = "unread_count"
        case updatedAt = "updated_at"
        case pinned
        case isPinned = "is_pinned"
        case lastSeq = "last_seq"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug)
        lastMessagePreview = try container.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        unreadCount = try container.decodeIfPresent(Int.self, forKey: .unreadCount) ?? 0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        if let rawPinned = try container.decodeIfPresent(Bool.self, forKey: .pinned) {
            isPinned = rawPinned
        } else {
            isPinned = try container.decodeIfPresent(Bool.self, forKey: .isPinned) ?? false
        }
        lastSeq = try container.decodeIfPresent(Int64.self, forKey: .lastSeq)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(title, forKey: .title)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encodeIfPresent(lastMessagePreview, forKey: .lastMessagePreview)
        try container.encode(unreadCount, forKey: .unreadCount)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try container.encode(isPinned, forKey: .pinned)
        try container.encodeIfPresent(lastSeq, forKey: .lastSeq)
    }
}

public struct CreateConversationRequest: Sendable, Codable, Equatable, Hashable {
    public let title: String?
    public let spaceSlug: String?
    public let kind: String?
    public let mode: String?
    public let visibility: String?
    public let topic: String?

    public init(
        title: String? = nil,
        spaceSlug: String? = nil,
        kind: String? = nil,
        mode: String? = nil,
        visibility: String? = nil,
        topic: String? = nil
    ) {
        self.title = title
        self.spaceSlug = spaceSlug
        self.kind = kind
        self.mode = mode
        self.visibility = visibility
        self.topic = topic
    }

    enum CodingKeys: String, CodingKey {
        case title
        case spaceSlug = "space_slug"
        case kind
        case mode
        case visibility
        case topic
    }
}

public struct ConversationUnreadItem: Sendable, Codable, Equatable, Hashable {
    public let conversationID: String
    public let unreadCount: Int
    public let unreadMentionsCount: Int

    public init(
        conversationID: String,
        unreadCount: Int = 0,
        unreadMentionsCount: Int = 0
    ) {
        self.conversationID = conversationID
        self.unreadCount = unreadCount
        self.unreadMentionsCount = unreadMentionsCount
    }

    enum CodingKeys: String, CodingKey {
        case conversationID = "conversation_id"
        case unreadCount = "unread_count"
        case unreadMentionsCount = "unread_mentions_count"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        conversationID = try container.decode(String.self, forKey: .conversationID)
        unreadCount = try container.decodeIfPresent(Int.self, forKey: .unreadCount) ?? 0
        unreadMentionsCount = try container.decodeIfPresent(Int.self, forKey: .unreadMentionsCount) ?? 0
    }
}

public struct ConversationUnreadSummary: Sendable, Codable, Equatable, Hashable {
    public let totalUnread: Int
    public let totalUnreadMentions: Int
    public let items: [ConversationUnreadItem]

    public init(
        totalUnread: Int = 0,
        totalUnreadMentions: Int = 0,
        items: [ConversationUnreadItem] = []
    ) {
        self.totalUnread = totalUnread
        self.totalUnreadMentions = totalUnreadMentions
        self.items = items
    }

    enum CodingKeys: String, CodingKey {
        case totalUnread = "total_unread"
        case totalUnreadMentions = "total_unread_mentions"
        case items
        case conversations
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalUnread = try container.decodeIfPresent(Int.self, forKey: .totalUnread) ?? 0
        totalUnreadMentions = try container.decodeIfPresent(Int.self, forKey: .totalUnreadMentions) ?? 0
        if let convItems = try container.decodeIfPresent([ConversationUnreadItem].self, forKey: .conversations) {
            items = convItems
        } else {
            items = try container.decodeIfPresent([ConversationUnreadItem].self, forKey: .items) ?? []
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(totalUnread, forKey: .totalUnread)
        try container.encode(totalUnreadMentions, forKey: .totalUnreadMentions)
        try container.encode(items, forKey: .items)
    }
}

/// Request payload for `POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages`.
/// Always encodes `content_md` to satisfy the `workspace-hub-chat` strict anti-impersonation DTO.
public struct SendMessageRequest: Sendable, Codable, Equatable, Hashable {
    public let content: String
    public let message: String?
    public let mentions: [String]
    public let modelAlias: String?
    public let mode: String?
    public let parentMessageID: Int64?
    public let broadcastToChannel: Bool?
    public let messageKind: String?

    public init(
        content: String,
        message: String? = nil,
        mentions: [String] = [],
        modelAlias: String? = nil,
        mode: String? = nil,
        parentMessageID: Int64? = nil,
        broadcastToChannel: Bool? = nil,
        messageKind: String? = nil
    ) {
        self.content = content
        self.message = message
        self.mentions = mentions
        self.modelAlias = modelAlias
        self.mode = mode
        self.parentMessageID = parentMessageID
        self.broadcastToChannel = broadcastToChannel
        self.messageKind = messageKind
    }

    enum CodingKeys: String, CodingKey {
        case contentMd = "content_md"
        case content
        case message
        case mentions
        case modelAlias = "model_alias"
        case mode
        case parentMessageID = "parent_message_id"
        case broadcastToChannel = "broadcast_to_channel"
        case messageKind = "message_kind"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedContent = try container.decodeIfPresent(String.self, forKey: .contentMd)
            ?? container.decodeIfPresent(String.self, forKey: .content)
            ?? container.decodeIfPresent(String.self, forKey: .message)
            ?? ""
        content = resolvedContent
        message = try container.decodeIfPresent(String.self, forKey: .message)
        mentions = try container.decodeIfPresent([String].self, forKey: .mentions) ?? []
        modelAlias = try container.decodeIfPresent(String.self, forKey: .modelAlias)
        mode = try container.decodeIfPresent(String.self, forKey: .mode)
        parentMessageID = try container.decodeIfPresent(Int64.self, forKey: .parentMessageID)
        broadcastToChannel = try container.decodeIfPresent(Bool.self, forKey: .broadcastToChannel)
        messageKind = try container.decodeIfPresent(String.self, forKey: .messageKind)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(content, forKey: .contentMd)
        try container.encode(mentions, forKey: .mentions)
        try container.encodeIfPresent(messageKind, forKey: .messageKind)
        try container.encodeIfPresent(parentMessageID, forKey: .parentMessageID)
        try container.encodeIfPresent(broadcastToChannel, forKey: .broadcastToChannel)
    }
}

public struct AgentRunSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let status: String
    public let startedAt: String?
    public let summary: String?
    public let output: String?
    public let error: String?

    public init(
        id: String,
        status: String = "running",
        startedAt: String? = nil,
        summary: String? = nil,
        output: String? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.status = status
        self.startedAt = startedAt
        self.summary = summary
        self.output = output
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case id
        case runID = "run_id"
        case status
        case startedAt = "started_at"
        case summary
        case output
        case error
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .runID))
            ?? ""
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "running"
        startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt)
        summary = try container.decodeIfPresent(String.self, forKey: .summary)
        output = try container.decodeIfPresent(String.self, forKey: .output)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(startedAt, forKey: .startedAt)
        try container.encodeIfPresent(summary, forKey: .summary)
        try container.encodeIfPresent(output, forKey: .output)
        try container.encodeIfPresent(error, forKey: .error)
    }
}

public struct SendMessageResult: Sendable, Codable, Equatable, Hashable {
    public let conversation: ConversationSummary?
    public let run: AgentRunSummary?
    public let userMessage: ChatMessage?
    public let lastSeq: Int64?

    public init(
        conversation: ConversationSummary? = nil,
        run: AgentRunSummary? = nil,
        userMessage: ChatMessage? = nil,
        lastSeq: Int64? = nil
    ) {
        self.conversation = conversation
        self.run = run
        self.userMessage = userMessage
        self.lastSeq = lastSeq
    }

    enum CodingKeys: String, CodingKey {
        case conversation
        case run
        case userMessage = "user_message"
        case lastSeq = "last_seq"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedConv = try container.decodeIfPresent(ConversationSummary.self, forKey: .conversation)
        let decodedRun = try container.decodeIfPresent(AgentRunSummary.self, forKey: .run)
        var decodedUserMsg = try container.decodeIfPresent(ChatMessage.self, forKey: .userMessage)
        let decodedLastSeq = try container.decodeIfPresent(Int64.self, forKey: .lastSeq)

        // workspace-hub-chat POST /conversations/{id}/messages returns a flat Message object directly.
        if decodedConv == nil, decodedRun == nil, decodedUserMsg == nil,
           let flatMessage = try? ChatMessage(from: decoder),
           !flatMessage.id.isEmpty || !flatMessage.content.isEmpty || flatMessage.seq != nil {
            decodedUserMsg = flatMessage
        }

        conversation = decodedConv
        run = decodedRun
        userMessage = decodedUserMsg
        lastSeq = decodedLastSeq
            ?? decodedUserMsg?.seq
            ?? decodedConv?.lastSeq
    }
}

/// Request body for `POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run`.
public struct TriggerAgentRunRequest: Sendable, Codable, Equatable, Hashable {
    public let agentSlug: String?
    public let prompt: String

    public init(agentSlug: String? = nil, prompt: String) {
        self.agentSlug = agentSlug
        self.prompt = prompt
    }

    enum CodingKeys: String, CodingKey {
        case agentSlug = "agent_slug"
        case prompt
    }
}

/// DECISIONS #20 visibility guard snapshot returned by `workspace-hub-chat`.
public struct ConversationVisibilityScope: Sendable, Codable, Equatable, Hashable {
    public let conversationVisibility: String
    public let guardPolicy: String
    public let effectivePrincipals: [String]
    public let strippedPrivateACL: Bool

    public init(
        conversationVisibility: String = "private",
        guardPolicy: String = "",
        effectivePrincipals: [String] = [],
        strippedPrivateACL: Bool = false
    ) {
        self.conversationVisibility = conversationVisibility
        self.guardPolicy = guardPolicy
        self.effectivePrincipals = effectivePrincipals
        self.strippedPrivateACL = strippedPrivateACL
    }

    enum CodingKeys: String, CodingKey {
        case conversationVisibility = "conversation_visibility"
        case guardPolicy = "guard_policy"
        case effectivePrincipals = "effective_principals"
        case strippedPrivateACL = "stripped_private_acl"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        conversationVisibility = try container.decodeIfPresent(String.self, forKey: .conversationVisibility) ?? "private"
        guardPolicy = try container.decodeIfPresent(String.self, forKey: .guardPolicy) ?? ""
        effectivePrincipals = try container.decodeIfPresent([String].self, forKey: .effectivePrincipals) ?? []
        strippedPrivateACL = try container.decodeIfPresent(Bool.self, forKey: .strippedPrivateACL) ?? false
    }
}

/// Response from `POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run` (`202 Accepted`).
public struct TriggerAgentRunResult: Sendable, Codable, Equatable, Hashable {
    public let run: AgentRunSummary
    public let visibilityScope: ConversationVisibilityScope?
    public let message: ChatMessage?

    public init(
        run: AgentRunSummary,
        visibilityScope: ConversationVisibilityScope? = nil,
        message: ChatMessage? = nil
    ) {
        self.run = run
        self.visibilityScope = visibilityScope
        self.message = message
    }

    enum CodingKeys: String, CodingKey {
        case run
        case visibilityScope = "visibility_scope"
        case message
    }
}

/// Request payload for Layer 1/2 Headless Agent Run API (`POST /api/v1/agent/runs`).
public struct CreateAgentRunRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let spaceSlug: String?
    public let conversationID: String?
    public let prompt: String
    public let engine: String?
    public let modelAlias: String?
    public let mode: String?
    public let executionLocality: String?
    public let billingMode: String?
    public let computeNodeID: String?
    public let computeNodeSlug: String?
    public let agentProfileID: String?
    public let approvalMode: String?
    public let locale: String?
    public let wait: Bool?
    public let timeoutSeconds: Int?

    public init(
        spaceID: String? = nil,
        spaceSlug: String? = nil,
        conversationID: String? = nil,
        prompt: String,
        engine: String? = nil,
        modelAlias: String? = nil,
        mode: String? = nil,
        executionLocality: String? = nil,
        billingMode: String? = nil,
        computeNodeID: String? = nil,
        computeNodeSlug: String? = nil,
        agentProfileID: String? = nil,
        approvalMode: String? = nil,
        locale: String? = nil,
        wait: Bool? = nil,
        timeoutSeconds: Int? = nil
    ) {
        self.spaceID = spaceID
        self.spaceSlug = spaceSlug
        self.conversationID = conversationID
        self.prompt = prompt
        self.engine = engine
        self.modelAlias = modelAlias
        self.mode = mode
        self.executionLocality = executionLocality
        self.billingMode = billingMode
        self.computeNodeID = computeNodeID
        self.computeNodeSlug = computeNodeSlug
        self.agentProfileID = agentProfileID
        self.approvalMode = approvalMode
        self.locale = locale
        self.wait = wait
        self.timeoutSeconds = timeoutSeconds
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case spaceSlug = "space_slug"
        case conversationID = "conversation_id"
        case prompt
        case engine
        case modelAlias = "model_alias"
        case mode
        case executionLocality = "execution_locality"
        case billingMode = "billing_mode"
        case computeNodeID = "compute_node_id"
        case computeNodeSlug = "compute_node_slug"
        case agentProfileID = "agent_profile_id"
        case approvalMode = "approval_mode"
        case locale
        case wait
        case timeoutSeconds = "timeout_seconds"
    }
}

/// Core `AgentRun` model matching `fdbase/fdbase` `GET|POST /api/v1/agent/runs` OpenAPI 3.1 schema.
public struct HeadlessAgentRun: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let conversationID: String?
    public let ownerNode: String?
    public let engine: String
    public let modelAlias: String
    public let mode: String
    public let status: String
    public let executionLocality: String?
    public let billingMode: String?
    public let error: String?
    public let startedAt: String?
    public let finishedAt: String?
    public let triggeredByUserID: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        conversationID: String? = nil,
        ownerNode: String? = nil,
        engine: String = "",
        modelAlias: String = "",
        mode: String = "execute",
        status: String = "running",
        executionLocality: String? = nil,
        billingMode: String? = nil,
        error: String? = nil,
        startedAt: String? = nil,
        finishedAt: String? = nil,
        triggeredByUserID: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.conversationID = conversationID
        self.ownerNode = ownerNode
        self.engine = engine
        self.modelAlias = modelAlias
        self.mode = mode
        self.status = status
        self.executionLocality = executionLocality
        self.billingMode = billingMode
        self.error = error
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.triggeredByUserID = triggeredByUserID
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case conversationID = "conversation_id"
        case ownerNode = "owner_node"
        case engine
        case modelAlias = "model_alias"
        case mode
        case status
        case executionLocality = "execution_locality"
        case billingMode = "billing_mode"
        case error
        case startedAt = "started_at"
        case finishedAt = "finished_at"
        case triggeredByUserID = "triggered_by_user_id"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        conversationID = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .conversationID))
        ownerNode = try container.decodeIfPresent(String.self, forKey: .ownerNode)
        engine = try container.decodeIfPresent(String.self, forKey: .engine) ?? ""
        modelAlias = try container.decodeIfPresent(String.self, forKey: .modelAlias) ?? ""
        mode = try container.decodeIfPresent(String.self, forKey: .mode) ?? "execute"
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "running"
        executionLocality = try container.decodeIfPresent(String.self, forKey: .executionLocality)
        billingMode = try container.decodeIfPresent(String.self, forKey: .billingMode)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt)
        finishedAt = try container.decodeIfPresent(String.self, forKey: .finishedAt)
        triggeredByUserID = try container.decodeIfPresent(String.self, forKey: .triggeredByUserID)
    }
}

/// Response from `POST /api/v1/agent/runs` (`StartRunResult`).
public struct StartAgentRunResult: Sendable, Codable, Equatable, Hashable {
    public let run: HeadlessAgentRun
    public let output: String?
    public let timedOut: Bool
    public let leaseEpoch: Int64?

    public init(
        run: HeadlessAgentRun,
        output: String? = nil,
        timedOut: Bool = false,
        leaseEpoch: Int64? = nil
    ) {
        self.run = run
        self.output = output
        self.timedOut = timedOut
        self.leaseEpoch = leaseEpoch
    }

    enum CodingKeys: String, CodingKey {
        case run
        case output
        case timedOut = "timed_out"
        case leaseEpoch = "lease_epoch"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        run = try container.decode(HeadlessAgentRun.self, forKey: .run)
        output = try container.decodeIfPresent(String.self, forKey: .output)
        timedOut = try container.decodeIfPresent(Bool.self, forKey: .timedOut) ?? false
        leaseEpoch = try container.decodeIfPresent(Int64.self, forKey: .leaseEpoch)
    }
}

/// Response from `GET /api/v1/agent/runs/{run_id}` (`GetAgentRunOutputBody`).
public struct AgentRunDetail: Sendable, Codable, Equatable, Hashable {
    public let run: HeadlessAgentRun
    public let output: String?

    public init(run: HeadlessAgentRun, output: String? = nil) {
        self.run = run
        self.output = output
    }
}

/// Response from `POST /api/v1/agent/runs/{run_id}/cancel` (`CancelAgentRunOutputBody`).
public struct CancelAgentRunResult: Sendable, Codable, Equatable, Hashable {
    public let run: HeadlessAgentRun
    public let canceled: Bool

    public init(run: HeadlessAgentRun, canceled: Bool = true) {
        self.run = run
        self.canceled = canceled
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        run = try container.decode(HeadlessAgentRun.self, forKey: .run)
        canceled = try container.decodeIfPresent(Bool.self, forKey: .canceled) ?? true
    }
}

public enum ChatMessageRole: String, Sendable, Codable, Equatable, Hashable {
    case user
    case assistant
    case system
    case tool

    public static func fromWire(_ raw: String?) -> ChatMessageRole {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "assistant", "agent":
            return .assistant
        case "system":
            return .system
        case "tool":
            return .tool
        default:
            return .user
        }
    }
}

public enum ChatToolCallStatus: String, Sendable, Codable, Equatable, Hashable {
    case running
    case completed
    case failed

    public static func fromWire(_ raw: String?) -> ChatToolCallStatus {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "failed", "error":
            return .failed
        case "running", "pending":
            return .running
        default:
            return .completed
        }
    }
}

public struct ChatToolCall: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let toolName: String
    public let humanSummary: String
    public let status: ChatToolCallStatus
    public let durationMs: Int64?
    public let inputPreview: String?
    public let outputPreview: String?

    public init(
        id: String,
        toolName: String,
        humanSummary: String,
        status: ChatToolCallStatus = .completed,
        durationMs: Int64? = nil,
        inputPreview: String? = nil,
        outputPreview: String? = nil
    ) {
        self.id = id
        self.toolName = toolName
        self.humanSummary = humanSummary
        self.status = status
        self.durationMs = durationMs
        self.inputPreview = inputPreview
        self.outputPreview = outputPreview
    }

    enum CodingKeys: String, CodingKey {
        case id
        case toolCallID = "tool_call_id"
        case toolName = "tool_name"
        case humanSummary = "human_summary"
        case summary
        case status
        case durationMs = "duration_ms"
        case inputPreview = "input_preview"
        case outputPreview = "output_preview"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .toolCallID))
            ?? "tool_call"
        toolName = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .toolName)) ?? "tool"
        humanSummary = try ResilientDecode.firstNonBlank(from: container, keys: [.humanSummary, .summary])
            ?? "查阅工作区资料"
        status = ChatToolCallStatus.fromWire(try container.decodeIfPresent(String.self, forKey: .status))
        durationMs = try container.decodeIfPresent(Int64.self, forKey: .durationMs)
        inputPreview = try container.decodeIfPresent(String.self, forKey: .inputPreview)
        outputPreview = try container.decodeIfPresent(String.self, forKey: .outputPreview)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(toolName, forKey: .toolName)
        try container.encode(humanSummary, forKey: .humanSummary)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(durationMs, forKey: .durationMs)
        try container.encodeIfPresent(inputPreview, forKey: .inputPreview)
        try container.encodeIfPresent(outputPreview, forKey: .outputPreview)
    }
}

/// Conversation message supporting live `fdbased` wire keys (`sender_type: "user"|"agent"|"system"`,
/// `content_md`, `tool_meta.tool_calls`) alongside canonical `role`, `content`, `tool_steps`.
public struct ChatMessage: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let conversationID: String
    public let role: ChatMessageRole
    public let content: String
    public let thinking: String?
    public let toolCalls: [ChatToolCall]
    public let createdAt: String?
    public let runID: String?
    public let isStreaming: Bool
    public let seq: Int64?

    public init(
        id: String,
        conversationID: String,
        role: ChatMessageRole,
        content: String,
        thinking: String? = nil,
        toolCalls: [ChatToolCall] = [],
        createdAt: String? = nil,
        runID: String? = nil,
        isStreaming: Bool = false,
        seq: Int64? = nil
    ) {
        self.id = id
        self.conversationID = conversationID
        self.role = role
        self.content = content
        self.thinking = thinking
        self.toolCalls = toolCalls
        self.createdAt = createdAt
        self.runID = runID
        self.isStreaming = isStreaming
        self.seq = seq
    }

    enum CodingKeys: String, CodingKey {
        case id
        case conversationID = "conversation_id"
        case role
        case senderType = "sender_type"
        case content
        case contentMd = "content_md"
        case thinking
        case toolCalls = "tool_calls"
        case toolSteps = "tool_steps"
        case toolMeta = "tool_meta"
        case createdAt = "created_at"
        case sentAt = "sent_at"
        case runID = "run_id"
        case isStreaming = "is_streaming"
        case status
        case seq
    }

    private struct ToolMetaEnvelope: Codable {
        let toolCalls: [ChatToolCall]?

        enum CodingKeys: String, CodingKey {
            case toolCalls = "tool_calls"
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        conversationID = try container.decodeIfPresent(String.self, forKey: .conversationID) ?? ""
        let rawRole = try container.decodeIfPresent(String.self, forKey: .role)
            ?? container.decodeIfPresent(String.self, forKey: .senderType)
        role = ChatMessageRole.fromWire(rawRole)
        content = try container.decodeIfPresent(String.self, forKey: .content)
            ?? container.decodeIfPresent(String.self, forKey: .contentMd)
            ?? ""
        thinking = try container.decodeIfPresent(String.self, forKey: .thinking)
        if let direct = try container.decodeIfPresent([ChatToolCall].self, forKey: .toolCalls), !direct.isEmpty {
            toolCalls = direct
        } else if let steps = try container.decodeIfPresent([ChatToolCall].self, forKey: .toolSteps), !steps.isEmpty {
            toolCalls = steps
        } else if let meta = try container.decodeIfPresent(ToolMetaEnvelope.self, forKey: .toolMeta),
                  let metaCalls = meta.toolCalls {
            toolCalls = metaCalls
        } else {
            toolCalls = []
        }
        createdAt = try ResilientDecode.firstNonBlank(from: container, keys: [.createdAt, .sentAt])
        runID = try container.decodeIfPresent(String.self, forKey: .runID)
        if let explicitStreaming = try container.decodeIfPresent(Bool.self, forKey: .isStreaming) {
            isStreaming = explicitStreaming
        } else {
            let status = (try container.decodeIfPresent(String.self, forKey: .status))?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            isStreaming = status == "streaming"
        }
        seq = try container.decodeIfPresent(Int64.self, forKey: .seq)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(conversationID, forKey: .conversationID)
        try container.encode(role, forKey: .role)
        try container.encode(content, forKey: .content)
        try container.encodeIfPresent(thinking, forKey: .thinking)
        try container.encode(toolCalls, forKey: .toolCalls)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(runID, forKey: .runID)
        try container.encode(isStreaming, forKey: .isStreaming)
        try container.encodeIfPresent(seq, forKey: .seq)
    }
}

public struct SSEFrame: Sendable, Codable, Equatable, Hashable {
    public let id: String?
    public let event: String
    public let data: String
    public let retryMs: Int64?
    public let seq: Int64?

    public init(
        id: String? = nil,
        event: String = "message",
        data: String = "",
        retryMs: Int64? = nil,
        seq: Int64? = nil
    ) {
        self.id = id
        self.event = event
        self.data = data
        self.retryMs = retryMs
        self.seq = seq
    }

    enum CodingKeys: String, CodingKey {
        case id
        case event
        case data
        case retryMs = "retry_ms"
        case seq
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id)
        event = try container.decodeIfPresent(String.self, forKey: .event) ?? "message"
        data = try container.decodeIfPresent(String.self, forKey: .data) ?? ""
        retryMs = try container.decodeIfPresent(Int64.self, forKey: .retryMs)
        seq = try container.decodeIfPresent(Int64.self, forKey: .seq)
    }
}

/// Risk level supporting both canonical `L0`..`L3` and live case-insensitive `low`/`medium`/`high`/`critical`.
public enum ApprovalRiskLevel: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case l0 = "L0"
    case l1 = "L1"
    case l2 = "L2"
    case l3 = "L3"

    public static func fromWire(_ raw: String?) -> ApprovalRiskLevel {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "l0", "low":
            return .l0
        case "l1":
            return .l1
        case "l2", "medium", "moderate":
            return .l2
        case "l3", "high", "critical":
            return .l3
        default:
            return .l2
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = ApprovalRiskLevel.fromWire(raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum ApprovalStatus: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case pending
    case approved
    case rejected
    case cancelled
    case expired

    public static func fromWire(_ raw: String?) -> ApprovalStatus? {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "pending":
            return .pending
        case "approved":
            return .approved
        case "rejected":
            return .rejected
        case "cancelled", "canceled":
            return .cancelled
        case "expired":
            return .expired
        default:
            return nil
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = ApprovalStatus.fromWire(raw) ?? .pending
    }
}

public struct ApprovalItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let contextSummary: String
    public let riskLevel: ApprovalRiskLevel
    public let status: ApprovalStatus
    public let requestedByName: String?
    public let spaceSlug: String?
    public let actionURI: String?
    public let scope: [String]
    public let parameters: [String: String]
    public let payload: [String: AnyJSONValue]?
    public let createdAt: String?
    public let expiresAt: String?

    public init(
        id: String,
        title: String,
        contextSummary: String = "",
        riskLevel: ApprovalRiskLevel = .l2,
        status: ApprovalStatus = .pending,
        requestedByName: String? = nil,
        spaceSlug: String? = nil,
        actionURI: String? = nil,
        scope: [String] = [],
        parameters: [String: String] = [:],
        payload: [String: AnyJSONValue]? = nil,
        createdAt: String? = nil,
        expiresAt: String? = nil
    ) {
        self.id = id
        self.title = title
        self.contextSummary = contextSummary
        self.riskLevel = riskLevel
        self.status = status
        self.requestedByName = requestedByName
        self.spaceSlug = spaceSlug
        self.actionURI = actionURI
        self.scope = scope
        self.parameters = parameters
        self.payload = payload
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case action
        case contextSummary = "context_summary"
        case riskLevel = "risk_level"
        case status
        case requestedByName = "requested_by_name"
        case spaceSlug = "space_slug"
        case actionURI = "action_uri"
        case scope
        case parameters
        case payload
        case createdAt = "created_at"
        case expiresAt = "expires_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        let rawContext = try container.decodeIfPresent(AnyJSONValue.self, forKey: .contextSummary)
        let contextObj = rawContext?.objectValue
        let directTitle = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .title))
        let actionFallback = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .action))
        let resolvedTitle = directTitle
            ?? ResilientDecode.nonBlank(contextObj?["title"]?.stringValue)
            ?? actionFallback
            ?? "待处理审批"
        title = resolvedTitle
        contextSummary = ApprovalItem.extractContextSummary(from: rawContext, title: resolvedTitle)
        riskLevel = ApprovalRiskLevel.fromWire(try container.decodeIfPresent(String.self, forKey: .riskLevel))
        status = ApprovalStatus.fromWire(try container.decodeIfPresent(String.self, forKey: .status)) ?? .pending
        requestedByName = try container.decodeIfPresent(String.self, forKey: .requestedByName)
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug)
        actionURI = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .actionURI))
            ?? ResilientDecode.nonBlank(contextObj?["action"]?.stringValue)
        scope = try container.decodeIfPresent([String].self, forKey: .scope) ?? []
        let decodedPayload = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .payload)
        payload = decodedPayload
        let rawParams = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .parameters)
        if let rawParams, !rawParams.isEmpty {
            parameters = ApprovalItem.flattenToStringMap(rawParams)
        } else if let decodedPayload, !decodedPayload.isEmpty {
            parameters = ApprovalItem.flattenToStringMap(decodedPayload)
        } else {
            parameters = [:]
        }
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(title, forKey: .title)
        try container.encode(contextSummary, forKey: .contextSummary)
        try container.encode(riskLevel, forKey: .riskLevel)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(requestedByName, forKey: .requestedByName)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encodeIfPresent(actionURI, forKey: .actionURI)
        try container.encode(scope, forKey: .scope)
        try container.encode(parameters, forKey: .parameters)
        try container.encodeIfPresent(payload, forKey: .payload)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(expiresAt, forKey: .expiresAt)
    }

    private static func extractContextSummary(from value: AnyJSONValue?, title: String) -> String {
        guard let value else { return "" }
        switch value {
        case let .string(text):
            return text
        case let .object(dict):
            if let summary = ResilientDecode.nonBlank(dict["summary"]?.stringValue), summary != title {
                return summary
            }
            if let description = ResilientDecode.nonBlank(dict["description"]?.stringValue), description != title {
                return description
            }
            let extras = dict.keys.sorted().compactMap { key -> String? in
                guard key != "title", key != "summary", key != "action" else { return nil }
                guard let val = dict[key] else { return nil }
                switch val {
                case .string, .int, .double, .bool:
                    let text = val.displayString.trimmingCharacters(in: .whitespacesAndNewlines)
                    return text.isEmpty ? nil : "\(key): \(text)"
                case .null, .array, .object:
                    return nil
                }
            }
            if !extras.isEmpty {
                return HumanFormat.joinCalm(extras)
            }
            if let summary = ResilientDecode.nonBlank(dict["summary"]?.stringValue), summary != title {
                return summary
            }
            return ""
        default:
            return value.displayString
        }
    }

    private static func flattenToStringMap(_ source: [String: AnyJSONValue]) -> [String: String] {
        var result: [String: String] = [:]
        for (key, value) in source {
            let text = value.displayString.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                result[key] = text
            }
        }
        return result
    }
}

public enum ApprovalDecisionAction: String, Sendable, Codable, Equatable, Hashable {
    case approve
    case reject
}

/// Wire body for `POST /api/v1/approvals/{id}/decide`.
/// Deliberately omits `idempotency_key` from the JSON body because `fdbased`'s Huma
/// schema rejects unknown body fields; `Idempotency-Key` is sent strictly as an HTTP header.
public struct ApprovalDecision: Sendable, Codable, Equatable, Hashable {
    public let decision: ApprovalDecisionAction
    public let note: String?
    public let reason: String?

    public init(
        decision: ApprovalDecisionAction,
        note: String? = nil,
        reason: String? = nil
    ) {
        self.decision = decision
        self.note = note
        self.reason = reason
    }
}

public struct ApprovalTimelineEntry: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let approvalID: String
    public let actorName: String
    public let action: String
    public let humanAction: String
    public let note: String?
    public let createdAt: String

    public init(
        id: String,
        approvalID: String = "",
        actorName: String = "系统",
        action: String,
        humanAction: String? = nil,
        note: String? = nil,
        createdAt: String = ""
    ) {
        self.id = id
        self.approvalID = approvalID
        self.actorName = actorName
        self.action = action
        self.humanAction = humanAction ?? HumanFormat.approvalAction(action)
        self.note = note
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case approvalID = "approval_id"
        case actorName = "actor_name"
        case actorType = "actor_type"
        case action
        case event
        case note
        case detail
        case createdAt = "created_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        approvalID = ResilientDecode.stringOrInt(from: container, forKey: .approvalID) ?? ""
        actorName = try ResilientDecode.firstNonBlank(from: container, keys: [.actorName, .actorType]) ?? "系统"
        let rawAction = try ResilientDecode.firstNonBlank(from: container, keys: [.action, .event]) ?? "updated"
        action = rawAction
        humanAction = HumanFormat.approvalAction(rawAction)
        let detailObj = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .detail)
        note = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .note))
            ?? ResilientDecode.nonBlank(detailObj?["note"]?.stringValue)
            ?? ResilientDecode.nonBlank(detailObj?["decision_note"]?.stringValue)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(approvalID, forKey: .approvalID)
        try container.encode(actorName, forKey: .actorName)
        try container.encode(action, forKey: .action)
        try container.encodeIfPresent(note, forKey: .note)
        try container.encode(createdAt, forKey: .createdAt)
    }
}

public struct ApprovalCountSummary: Sendable, Codable, Equatable, Hashable {
    public let count: Int
    public let pending: Int
    public let approved: Int
    public let rejected: Int
    public let cancelled: Int
    public let expired: Int
    public let total: Int

    public init(
        count: Int = 0,
        pending: Int = 0,
        approved: Int = 0,
        rejected: Int = 0,
        cancelled: Int = 0,
        expired: Int = 0,
        total: Int = 0
    ) {
        self.count = count
        self.pending = pending
        self.approved = approved
        self.rejected = rejected
        self.cancelled = cancelled
        self.expired = expired
        self.total = total
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        count = try container.decodeIfPresent(Int.self, forKey: .count) ?? 0
        pending = try container.decodeIfPresent(Int.self, forKey: .pending) ?? 0
        approved = try container.decodeIfPresent(Int.self, forKey: .approved) ?? 0
        rejected = try container.decodeIfPresent(Int.self, forKey: .rejected) ?? 0
        cancelled = try container.decodeIfPresent(Int.self, forKey: .cancelled) ?? 0
        expired = try container.decodeIfPresent(Int.self, forKey: .expired) ?? 0
        total = try container.decodeIfPresent(Int.self, forKey: .total) ?? 0
    }
}

public struct DecideApprovalResponse: Sendable, Codable, Equatable, Hashable {
    public let id: String?
    public let status: ApprovalStatus?
    public let approval: ApprovalItem?

    public init(
        id: String? = nil,
        status: ApprovalStatus? = nil,
        approval: ApprovalItem? = nil
    ) {
        self.id = id
        self.status = status
        self.approval = approval
    }
}

public struct DashboardOverview: Sendable, Codable, Equatable, Hashable {
    public let pendingApprovalsCount: Int
    public let unreadConversationsCount: Int
    public let activeSpacesCount: Int
    public let recentSpaces: [SpaceSummary]
    public let recentApprovals: [ApprovalItem]

    public init(
        pendingApprovalsCount: Int = 0,
        unreadConversationsCount: Int = 0,
        activeSpacesCount: Int = 0,
        recentSpaces: [SpaceSummary] = [],
        recentApprovals: [ApprovalItem] = []
    ) {
        self.pendingApprovalsCount = pendingApprovalsCount
        self.unreadConversationsCount = unreadConversationsCount
        self.activeSpacesCount = activeSpacesCount
        self.recentSpaces = recentSpaces
        self.recentApprovals = recentApprovals
    }

    enum CodingKeys: String, CodingKey {
        case pendingApprovalsCount = "pending_approvals_count"
        case unreadConversationsCount = "unread_conversations_count"
        case activeSpacesCount = "active_spaces_count"
        case recentSpaces = "recent_spaces"
        case recentApprovals = "recent_approvals"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pendingApprovalsCount = try container.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount) ?? 0
        unreadConversationsCount = try container.decodeIfPresent(Int.self, forKey: .unreadConversationsCount) ?? 0
        activeSpacesCount = try container.decodeIfPresent(Int.self, forKey: .activeSpacesCount) ?? 0
        recentSpaces = try container.decodeIfPresent([SpaceSummary].self, forKey: .recentSpaces) ?? []
        recentApprovals = try container.decodeIfPresent([ApprovalItem].self, forKey: .recentApprovals) ?? []
    }
}

/// Allowed low-risk offline draft mutation types; high-risk HITL approvals & governance
/// mutations are strictly server-authoritative and never enqueued offline.
public enum OutboxMutationType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case chatMessageDraft = "chat_message_draft"
    case noteDraft = "note_draft"
    case commentDraft = "comment_draft"
    case meetingAudioChunk = "meeting_audio_chunk"
}

public struct OutboxMutation: Sendable, Codable, Equatable, Hashable {
    public let idempotencyKey: String
    public let serverID: String
    public let mutationType: OutboxMutationType
    public let payloadJSON: String
    public let createdAtEpochMs: Int64
    public let attemptCount: Int
    public let lastError: String?

    public init(
        idempotencyKey: String,
        serverID: String,
        mutationType: OutboxMutationType,
        payloadJSON: String,
        createdAtEpochMs: Int64,
        attemptCount: Int = 0,
        lastError: String? = nil
    ) {
        self.idempotencyKey = idempotencyKey
        self.serverID = serverID
        self.mutationType = mutationType
        self.payloadJSON = payloadJSON
        self.createdAtEpochMs = createdAtEpochMs
        self.attemptCount = attemptCount
        self.lastError = lastError
    }

    enum CodingKeys: String, CodingKey {
        case idempotencyKey = "idempotency_key"
        case serverID = "server_id"
        case mutationType = "mutation_type"
        case payloadJSON = "payload_json"
        case createdAtEpochMs = "created_at_epoch_ms"
        case attemptCount = "attempt_count"
        case lastError = "last_error"
    }
}

/// Request payload for `fdbase` native `POST /api/v1/conversations/{id}/messages/stream`.
public struct StreamMessageRequest: Sendable, Codable, Equatable, Hashable {
    public let content: String
    public let providerID: String?
    public let modelOverride: String?
    public let referencedDocIDs: [String]

    public init(
        content: String,
        providerID: String? = nil,
        modelOverride: String? = nil,
        referencedDocIDs: [String] = []
    ) {
        self.content = content
        self.providerID = providerID
        self.modelOverride = modelOverride
        self.referencedDocIDs = referencedDocIDs
    }

    enum CodingKeys: String, CodingKey {
        case content
        case providerID = "provider_id"
        case modelOverride = "model_override"
        case referencedDocIDs = "referenced_doc_ids"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
        providerID = try container.decodeIfPresent(String.self, forKey: .providerID)
        modelOverride = try container.decodeIfPresent(String.self, forKey: .modelOverride)
        referencedDocIDs = try container.decodeIfPresent([String].self, forKey: .referencedDocIDs) ?? []
    }
}

/// Request payload for `fdbase` native `POST /api/v1/conversations`.
public struct NativeCreateConversationRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let title: String?
    public let agentName: String?
    public let agentColor: String?
    public let providerID: String?
    public let modelOverride: String?

    public init(
        spaceID: String,
        title: String? = nil,
        agentName: String? = nil,
        agentColor: String? = nil,
        providerID: String? = nil,
        modelOverride: String? = nil
    ) {
        self.spaceID = spaceID
        self.title = title
        self.agentName = agentName
        self.agentColor = agentColor
        self.providerID = providerID
        self.modelOverride = modelOverride
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case agentName = "agent_name"
        case agentColor = "agent_color"
        case providerID = "provider_id"
        case modelOverride = "model_override"
    }
}
