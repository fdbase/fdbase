import Foundation

// MARK: - Named Bots & Group-Chat Channel DTOs (/api/v1/spaces/{space_id}/bots*)

/// Summary of a named bot within a workspace space.
public struct BotSummary: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let slug: String
    public let name: String
    public let description: String
    public let avatarEmoji: String?
    public let systemPrompt: String
    public let harnessEngine: String
    public let model: String?
    public let enabled: Bool
    public let createdBy: String
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        slug: String,
        name: String,
        description: String = "",
        avatarEmoji: String? = nil,
        systemPrompt: String = "",
        harnessEngine: String = "native",
        model: String? = nil,
        enabled: Bool = true,
        createdBy: String = "",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.slug = slug
        self.name = name
        self.description = description
        self.avatarEmoji = avatarEmoji
        self.systemPrompt = systemPrompt
        self.harnessEngine = harnessEngine
        self.model = model
        self.enabled = enabled
        self.createdBy = createdBy
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case slug
        case name
        case description
        case avatarEmoji = "avatar_emoji"
        case systemPrompt = "system_prompt"
        case harnessEngine = "harness_engine"
        case model
        case enabled
        case createdBy = "created_by"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.orgID = (try? c.decode(String.self, forKey: .orgID)) ?? ""
        self.spaceID = (try? c.decode(String.self, forKey: .spaceID)) ?? ""
        self.slug = (try? c.decode(String.self, forKey: .slug)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? self.slug
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.avatarEmoji = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .avatarEmoji))
        self.systemPrompt = (try? c.decode(String.self, forKey: .systemPrompt)) ?? ""
        self.harnessEngine = (try? c.decode(String.self, forKey: .harnessEngine)) ?? "native"
        self.model = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .model))
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? true
        self.createdBy = (try? c.decode(String.self, forKey: .createdBy)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

/// Persistent multi-bot collaboration channel thread.
public struct BotThreadSummary: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let title: String
    public let participantBotIDs: [String]
    public let summarizerBotID: String?
    public let rev: Int64
    public let createdBy: String
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        title: String,
        participantBotIDs: [String] = [],
        summarizerBotID: String? = nil,
        rev: Int64 = 0,
        createdBy: String = "",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.title = title
        self.participantBotIDs = participantBotIDs
        self.summarizerBotID = summarizerBotID
        self.rev = rev
        self.createdBy = createdBy
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case title
        case participantBotIDs = "participant_bot_ids"
        case summarizerBotID = "summarizer_bot_id"
        case rev
        case createdBy = "created_by"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.orgID = (try? c.decode(String.self, forKey: .orgID)) ?? ""
        self.spaceID = (try? c.decode(String.self, forKey: .spaceID)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.participantBotIDs = (try? c.decode([String].self, forKey: .participantBotIDs)) ?? []
        self.summarizerBotID = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .summarizerBotID))
        self.rev = (try? c.decode(Int64.self, forKey: .rev)) ?? 0
        self.createdBy = (try? c.decode(String.self, forKey: .createdBy)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

/// Request to create a persistent multi-bot collaboration thread.
public struct CreateBotThreadRequest: Sendable, Codable, Equatable, Hashable {
    public let title: String
    public let participantBotIDs: [String]
    public let summarizerBotID: String?

    public init(
        title: String,
        participantBotIDs: [String] = [],
        summarizerBotID: String? = nil
    ) {
        self.title = title
        self.participantBotIDs = participantBotIDs
        self.summarizerBotID = summarizerBotID
    }

    enum CodingKeys: String, CodingKey {
        case title
        case participantBotIDs = "participant_bot_ids"
        case summarizerBotID = "summarizer_bot_id"
    }
}

/// Persisted message inside a bot collaboration thread, ordered by monotonic `rev`.
public struct BotThreadMessage: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let orgID: String
    public let threadID: String
    public let senderType: String
    public let senderUserID: String?
    public let senderBotID: String?
    public let content: String
    public let mentionedBotSlugs: [String]
    public let isSummary: Bool
    public let rev: Int64
    public let createdAt: String

    public init(
        id: String,
        orgID: String = "",
        threadID: String,
        senderType: String,
        senderUserID: String? = nil,
        senderBotID: String? = nil,
        content: String,
        mentionedBotSlugs: [String] = [],
        isSummary: Bool = false,
        rev: Int64 = 0,
        createdAt: String = ""
    ) {
        self.id = id
        self.orgID = orgID
        self.threadID = threadID
        self.senderType = senderType
        self.senderUserID = senderUserID
        self.senderBotID = senderBotID
        self.content = content
        self.mentionedBotSlugs = mentionedBotSlugs
        self.isSummary = isSummary
        self.rev = rev
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case threadID = "thread_id"
        case senderType = "sender_type"
        case senderUserID = "sender_user_id"
        case senderBotID = "sender_bot_id"
        case content
        case mentionedBotSlugs = "mentioned_bot_slugs"
        case isSummary = "is_summary"
        case rev
        case createdAt = "created_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.orgID = (try? c.decode(String.self, forKey: .orgID)) ?? ""
        self.threadID = (try? c.decode(String.self, forKey: .threadID)) ?? ""
        self.senderType = (try? c.decode(String.self, forKey: .senderType)) ?? "bot"
        self.senderUserID = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .senderUserID))
        self.senderBotID = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .senderBotID))
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.mentionedBotSlugs = (try? c.decode([String].self, forKey: .mentionedBotSlugs)) ?? []
        self.isSummary = (try? c.decode(Bool.self, forKey: .isSummary)) ?? false
        self.rev = (try? c.decode(Int64.self, forKey: .rev)) ?? 0
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }

    public var isFromUser: Bool {
        senderType.lowercased() == "user"
    }
}

/// Request to post a user message into a bot thread (triggering `@mention` / `@all` routing).
public struct PostBotThreadMessageRequest: Sendable, Codable, Equatable, Hashable {
    public let content: String
    public let reasoningEffort: String?
    public let model: String?

    public init(
        content: String,
        reasoningEffort: String? = nil,
        model: String? = nil
    ) {
        self.content = content
        self.reasoningEffort = reasoningEffort
        self.model = model
    }

    enum CodingKeys: String, CodingKey {
        case content
        case reasoningEffort = "reasoning_effort"
        case model
    }
}

/// Response returned after posting a message to a bot thread.
public struct PostBotThreadMessageResponse: Sendable, Codable, Equatable, Hashable {
    public let userMessage: BotThreadMessage
    public let dispatchedBotReplies: [BotThreadMessage]
    public let summaryMessage: BotThreadMessage?
    public let rev: Int64

    public init(
        userMessage: BotThreadMessage,
        dispatchedBotReplies: [BotThreadMessage] = [],
        summaryMessage: BotThreadMessage? = nil,
        rev: Int64 = 0
    ) {
        self.userMessage = userMessage
        self.dispatchedBotReplies = dispatchedBotReplies
        self.summaryMessage = summaryMessage
        self.rev = rev
    }

    enum CodingKeys: String, CodingKey {
        case userMessage = "user_message"
        case dispatchedBotReplies = "dispatched_bot_replies"
        case summaryMessage = "summary_message"
        case rev
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.userMessage = try c.decode(BotThreadMessage.self, forKey: .userMessage)
        self.dispatchedBotReplies = (try? c.decode([BotThreadMessage].self, forKey: .dispatchedBotReplies)) ?? []
        self.summaryMessage = try? c.decodeIfPresent(BotThreadMessage.self, forKey: .summaryMessage)
        self.rev = (try? c.decode(Int64.self, forKey: .rev)) ?? self.userMessage.rev
    }
}

/// Autonomous duty trigger attached to a named bot (cron schedule, domain event, or manual run).
public struct BotTriggerSummary: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let botID: String
    public let threadID: String?
    public let name: String
    public let kind: String
    public let cronExpr: String?
    public let eventType: String?
    public let promptTemplate: String
    public let enabled: Bool
    public let requireHITL: Bool
    public let lastRunAt: String?
    public let nextRunAt: String?
    public let lastStatus: String
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        botID: String,
        threadID: String? = nil,
        name: String,
        kind: String = "cron",
        cronExpr: String? = nil,
        eventType: String? = nil,
        promptTemplate: String = "",
        enabled: Bool = true,
        requireHITL: Bool = false,
        lastRunAt: String? = nil,
        nextRunAt: String? = nil,
        lastStatus: String = "idle",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.botID = botID
        self.threadID = threadID
        self.name = name
        self.kind = kind
        self.cronExpr = cronExpr
        self.eventType = eventType
        self.promptTemplate = promptTemplate
        self.enabled = enabled
        self.requireHITL = requireHITL
        self.lastRunAt = lastRunAt
        self.nextRunAt = nextRunAt
        self.lastStatus = lastStatus
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case botID = "bot_id"
        case threadID = "thread_id"
        case name
        case kind
        case cronExpr = "cron_expr"
        case eventType = "event_type"
        case promptTemplate = "prompt_template"
        case enabled
        case requireHITL = "require_hitl"
        case lastRunAt = "last_run_at"
        case nextRunAt = "next_run_at"
        case lastStatus = "last_status"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.orgID = (try? c.decode(String.self, forKey: .orgID)) ?? ""
        self.spaceID = (try? c.decode(String.self, forKey: .spaceID)) ?? ""
        self.botID = (try? c.decode(String.self, forKey: .botID)) ?? ""
        self.threadID = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .threadID))
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "cron"
        self.cronExpr = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .cronExpr))
        self.eventType = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .eventType))
        self.promptTemplate = (try? c.decode(String.self, forKey: .promptTemplate)) ?? ""
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? true
        self.requireHITL = (try? c.decode(Bool.self, forKey: .requireHITL)) ?? false
        self.lastRunAt = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .lastRunAt))
        self.nextRunAt = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .nextRunAt))
        self.lastStatus = (try? c.decode(String.self, forKey: .lastStatus)) ?? "idle"
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

/// Optional request body when manually executing a bot duty trigger.
public struct RunBotTriggerRequest: Sendable, Codable, Equatable, Hashable {
    public let inputContext: String?
    public let source: String?

    public init(inputContext: String? = nil, source: String? = "ios_manual") {
        self.inputContext = inputContext
        self.source = source
    }

    enum CodingKeys: String, CodingKey {
        case inputContext = "input_context"
        case source
    }
}

/// Execution history record for a bot trigger invocation.
public struct BotTriggerRun: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let triggerID: String
    public let botID: String
    public let threadID: String?
    public let status: String
    public let triggerSource: String
    public let summary: String
    public let errorMessage: String?
    public let startedAt: String
    public let finishedAt: String?

    public init(
        id: String,
        triggerID: String,
        botID: String,
        threadID: String? = nil,
        status: String = "succeeded",
        triggerSource: String = "manual",
        summary: String = "",
        errorMessage: String? = nil,
        startedAt: String = "",
        finishedAt: String? = nil
    ) {
        self.id = id
        self.triggerID = triggerID
        self.botID = botID
        self.threadID = threadID
        self.status = status
        self.triggerSource = triggerSource
        self.summary = summary
        self.errorMessage = errorMessage
        self.startedAt = startedAt
        self.finishedAt = finishedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case triggerID = "trigger_id"
        case botID = "bot_id"
        case threadID = "thread_id"
        case status
        case triggerSource = "trigger_source"
        case summary
        case errorMessage = "error_message"
        case startedAt = "started_at"
        case finishedAt = "finished_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.triggerID = (try? c.decode(String.self, forKey: .triggerID)) ?? ""
        self.botID = (try? c.decode(String.self, forKey: .botID)) ?? ""
        self.threadID = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .threadID))
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "succeeded"
        self.triggerSource = (try? c.decode(String.self, forKey: .triggerSource)) ?? "manual"
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.errorMessage = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .errorMessage))
        self.startedAt = (try? c.decode(String.self, forKey: .startedAt)) ?? ""
        self.finishedAt = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .finishedAt))
    }
}

/// Response returned after executing a bot duty trigger.
public struct RunBotTriggerResponse: Sendable, Codable, Equatable, Hashable {
    public let trigger: BotTriggerSummary
    public let run: BotTriggerRun
    public let postedMessages: [BotThreadMessage]

    public init(
        trigger: BotTriggerSummary,
        run: BotTriggerRun,
        postedMessages: [BotThreadMessage] = []
    ) {
        self.trigger = trigger
        self.run = run
        self.postedMessages = postedMessages
    }

    enum CodingKeys: String, CodingKey {
        case trigger
        case run
        case postedMessages = "posted_messages"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.trigger = try c.decode(BotTriggerSummary.self, forKey: .trigger)
        self.run = try c.decode(BotTriggerRun.self, forKey: .run)
        self.postedMessages = (try? c.decode([BotThreadMessage].self, forKey: .postedMessages)) ?? []
    }
}

// MARK: - Gateway Model Capability Catalog (GET /api/v1/gateway/models)

/// Model capability flags returned by the AI Gateway model catalog.
public struct GatewayModelCapabilities: Sendable, Codable, Equatable, Hashable {
    public let thinking: Bool
    public let vision: Bool
    public let toolUse: Bool

    public init(thinking: Bool = false, vision: Bool = false, toolUse: Bool = true) {
        self.thinking = thinking
        self.vision = vision
        self.toolUse = toolUse
    }

    enum CodingKeys: String, CodingKey {
        case thinking
        case vision
        case toolUse = "tool_use"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.thinking = (try? c.decode(Bool.self, forKey: .thinking)) ?? false
        self.vision = (try? c.decode(Bool.self, forKey: .vision)) ?? false
        self.toolUse = (try? c.decode(Bool.self, forKey: .toolUse)) ?? true
    }
}

/// Entry in the gateway model catalog (`GET /api/v1/gateway/models`).
public struct GatewayModelEntry: Identifiable, Sendable, Codable, Equatable, Hashable {
    public let id: String
    public let displayName: String
    public let providerID: String
    public let providerName: String
    public let providerKind: String
    public let capabilities: GatewayModelCapabilities
    public let contextWindow: Int
    public let supportedEffortLevels: [String]
    public let defaultEffort: String?
    public let isDefault: Bool

    public init(
        id: String,
        displayName: String,
        providerID: String = "",
        providerName: String = "",
        providerKind: String = "",
        capabilities: GatewayModelCapabilities = GatewayModelCapabilities(),
        contextWindow: Int = 128_000,
        supportedEffortLevels: [String] = [],
        defaultEffort: String? = nil,
        isDefault: Bool = false
    ) {
        self.id = id
        self.displayName = displayName
        self.providerID = providerID
        self.providerName = providerName
        self.providerKind = providerKind
        self.capabilities = capabilities
        self.contextWindow = contextWindow
        self.supportedEffortLevels = supportedEffortLevels
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
    }

    enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
        case providerID = "provider_id"
        case providerName = "provider_name"
        case providerKind = "provider_kind"
        case capabilities
        case contextWindow = "context_window"
        case supportedEffortLevels = "supported_effort_levels"
        case defaultEffort = "default_effort"
        case isDefault = "is_default"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? self.id
        self.providerID = (try? c.decode(String.self, forKey: .providerID)) ?? ""
        self.providerName = (try? c.decode(String.self, forKey: .providerName)) ?? ""
        self.providerKind = (try? c.decode(String.self, forKey: .providerKind)) ?? ""
        self.capabilities = (try? c.decode(GatewayModelCapabilities.self, forKey: .capabilities)) ?? GatewayModelCapabilities()
        self.contextWindow = (try? c.decode(Int.self, forKey: .contextWindow)) ?? 128_000
        self.supportedEffortLevels = (try? c.decode([String].self, forKey: .supportedEffortLevels)) ?? []
        self.defaultEffort = ResilientDecode.nonBlank(try? c.decodeIfPresent(String.self, forKey: .defaultEffort))
        self.isDefault = (try? c.decode(Bool.self, forKey: .isDefault)) ?? false
    }
}

/// Response envelope for `GET /api/v1/gateway/models`.
public struct GatewayModelsResponse: Sendable, Codable, Equatable, Hashable {
    public let models: [GatewayModelEntry]

    public init(models: [GatewayModelEntry] = []) {
        self.models = models
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.models = (try? c.decode([GatewayModelEntry].self, forKey: .models)) ?? []
    }
}

/// Reasoning / thinking effort level selectable for thinking-capable models.
public enum BotReasoningEffort: String, Sendable, Codable, Equatable, Hashable, CaseIterable, Identifiable {
    case low
    case medium
    case high
    case max

    public var id: String { rawValue }

    public var localizedLabel: String {
        switch self {
        case .low: return "轻量"
        case .medium: return "均衡"
        case .high: return "深度"
        case .max: return "极致"
        }
    }

    public static func fromWire(_ raw: String?) -> BotReasoningEffort? {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty else {
            return nil
        }
        return BotReasoningEffort(rawValue: normalized)
    }
}

/// Attention indicator priority for bot channels (`unread < failed < pendingApproval`).
public enum BotAttentionLevel: Int, Sendable, Codable, Equatable, Hashable, Comparable {
    case none = 0
    case unread = 1
    case failed = 2
    case pendingApproval = 3

    public static func < (lhs: BotAttentionLevel, rhs: BotAttentionLevel) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    public static func fromWire(_ raw: String?) -> BotAttentionLevel {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "pending_approval", "approval_required":
            return .pendingApproval
        case "failed", "error":
            return .failed
        case "unread", "new_message":
            return .unread
        default:
            return .none
        }
    }
}
