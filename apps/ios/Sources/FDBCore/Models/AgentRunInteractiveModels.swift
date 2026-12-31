import Foundation

// MARK: - ADR-0017 Agent Run Interactive Models (/events, /steer, /clarify, What-If Approval Preview)

/// Request body for `POST /api/v1/agent/runs/{run_id}/steer`.
public struct SteerRunRequest: Sendable, Codable, Equatable, Hashable {
    public let content: String
    public let clientSendKey: String
    public let mode: String?

    public init(
        content: String,
        clientSendKey: String,
        mode: String? = nil
    ) {
        self.content = content
        self.clientSendKey = clientSendKey
        self.mode = mode
    }

    enum CodingKeys: String, CodingKey {
        case content
        case message
        case clientSendKey = "client_send_key"
        case mode
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        content = try container.decodeIfPresent(String.self, forKey: .content)
            ?? container.decodeIfPresent(String.self, forKey: .message)
            ?? ""
        clientSendKey = try container.decodeIfPresent(String.self, forKey: .clientSendKey) ?? ""
        mode = try container.decodeIfPresent(String.self, forKey: .mode)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(content, forKey: .content)
        try container.encode(clientSendKey, forKey: .clientSendKey)
        try container.encodeIfPresent(mode, forKey: .mode)
    }
}

/// Response body for `POST /api/v1/agent/runs/{run_id}/steer`.
public struct SteerRunResponse: Sendable, Codable, Equatable, Hashable {
    public let runID: String
    public let steerID: String?
    public let status: String
    public let clientSendKey: String?
    public let seq: Int64?

    public init(
        runID: String,
        steerID: String? = nil,
        status: String = "queued",
        clientSendKey: String? = nil,
        seq: Int64? = nil
    ) {
        self.runID = runID
        self.steerID = steerID
        self.status = status
        self.clientSendKey = clientSendKey
        self.seq = seq
    }

    enum CodingKeys: String, CodingKey {
        case runID = "run_id"
        case steerID = "steer_id"
        case id
        case status
        case clientSendKey = "client_send_key"
        case seq
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        runID = ResilientDecode.stringOrInt(from: container, forKey: .runID) ?? ""
        steerID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .steerID))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "queued"
        clientSendKey = try container.decodeIfPresent(String.self, forKey: .clientSendKey)
        seq = try container.decodeIfPresent(Int64.self, forKey: .seq)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(runID, forKey: .runID)
        try container.encodeIfPresent(steerID, forKey: .steerID)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(clientSendKey, forKey: .clientSendKey)
        try container.encodeIfPresent(seq, forKey: .seq)
    }
}

/// Lifecycle state for an in-flight steer instruction queued against an active run.
public enum SteerQueueStatus: String, Sendable, Codable, Equatable, Hashable {
    case queued
    case folded
    case fallbackSent = "fallback_sent"
}

/// Observable steer item displayed while an active run is steering mid-flight.
public struct SteerQueueItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { clientSendKey }
    public let clientSendKey: String
    public let steerID: String?
    public let content: String
    public let status: SteerQueueStatus

    public init(
        clientSendKey: String,
        steerID: String? = nil,
        content: String,
        status: SteerQueueStatus = .queued
    ) {
        self.clientSendKey = clientSendKey
        self.steerID = steerID
        self.content = content
        self.status = status
    }
}

/// Single option in an interactive agent clarification question (`clarification.requested`).
public struct ClarificationOption: Sendable, Codable, Equatable, Hashable, Identifiable {
    private static let recommendedSuffixes: [String] = [
        "(Recommended)",
        "(recommended)",
        "（推荐）",
        "(推荐)",
    ]

    public let id: String
    public let label: String
    /// Raw server value submitted verbatim on `POST /clarify/{question_id}`.
    public let value: String
    public let description: String?
    public let isRecommended: Bool

    public init(
        id: String? = nil,
        label: String,
        value: String? = nil,
        description: String? = nil,
        isRecommended: Bool? = nil
    ) {
        let resolvedValue = value ?? label
        self.id = id ?? resolvedValue
        self.label = label
        self.value = resolvedValue
        self.description = description
        if let explicit = isRecommended {
            self.isRecommended = explicit
        } else {
            self.isRecommended = Self.detectRecommendedSuffix(in: label)
        }
    }

    /// Clean display label with `(Recommended)` / `（推荐）` suffix stripped for native ToneBadge rendering.
    public var displayLabel: String {
        var trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        for suffix in Self.recommendedSuffixes {
            if trimmed.hasSuffix(suffix) {
                trimmed = String(trimmed.dropLast(suffix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        return trimmed.isEmpty ? label : trimmed
    }

    private static func detectRecommendedSuffix(in text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return recommendedSuffixes.contains { trimmed.hasSuffix($0) }
    }

    enum CodingKeys: String, CodingKey {
        case id
        case label
        case title
        case value
        case description
        case recommended
        case isRecommended = "is_recommended"
    }

    public init(from decoder: any Decoder) throws {
        if let singleString = try? decoder.singleValueContainer().decode(String.self) {
            self.init(label: singleString, value: singleString)
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedLabel = try ResilientDecode.firstNonBlank(from: container, keys: [.label, .title, .value]) ?? ""
        let resolvedValue = try ResilientDecode.firstNonBlank(from: container, keys: [.value, .id, .label, .title]) ?? resolvedLabel
        let resolvedID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id)) ?? resolvedValue
        let resolvedDesc = try container.decodeIfPresent(String.self, forKey: .description)
        let explicitRec = try container.decodeIfPresent(Bool.self, forKey: .isRecommended)
            ?? container.decodeIfPresent(Bool.self, forKey: .recommended)
        self.init(
            id: resolvedID,
            label: resolvedLabel,
            value: resolvedValue,
            description: resolvedDesc,
            isRecommended: explicitRec
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(label, forKey: .label)
        try container.encode(value, forKey: .value)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encode(isRecommended, forKey: .isRecommended)
    }
}

/// Interactive clarification prompt emitted via `clarification.requested` SSE event.
public struct ClarificationQuestion: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { questionID }
    public let questionID: String
    public let runID: String?
    public let prompt: String
    public let description: String?
    public let allowsMultiple: Bool
    public let allowsFreeText: Bool
    public let freeTextPlaceholder: String?
    public let options: [ClarificationOption]
    public let createdAt: String?

    public init(
        questionID: String,
        runID: String? = nil,
        prompt: String,
        description: String? = nil,
        allowsMultiple: Bool = false,
        allowsFreeText: Bool = true,
        freeTextPlaceholder: String? = nil,
        options: [ClarificationOption] = [],
        createdAt: String? = nil
    ) {
        self.questionID = questionID
        self.runID = runID
        self.prompt = prompt
        self.description = description
        self.allowsMultiple = allowsMultiple
        self.allowsFreeText = allowsFreeText
        self.freeTextPlaceholder = freeTextPlaceholder
        self.options = options
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case questionID = "question_id"
        case id
        case runID = "run_id"
        case prompt
        case question
        case title
        case description
        case multiSelect = "multi_select"
        case allowsMultiple = "allows_multiple"
        case selectionMode = "selection_mode"
        case allowFreeText = "allow_free_text"
        case allowsFreeText = "allows_free_text"
        case freeTextPlaceholder = "free_text_placeholder"
        case options
        case createdAt = "created_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        questionID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .questionID))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ""
        runID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .runID))
        prompt = try ResilientDecode.firstNonBlank(from: container, keys: [.prompt, .question, .title]) ?? ""
        description = try container.decodeIfPresent(String.self, forKey: .description)
        let explicitMulti = try container.decodeIfPresent(Bool.self, forKey: .multiSelect)
            ?? container.decodeIfPresent(Bool.self, forKey: .allowsMultiple)
        let mode = (try container.decodeIfPresent(String.self, forKey: .selectionMode))?.lowercased()
        allowsMultiple = explicitMulti ?? (mode == "multi" || mode == "multiple")
        allowsFreeText = try container.decodeIfPresent(Bool.self, forKey: .allowFreeText)
            ?? container.decodeIfPresent(Bool.self, forKey: .allowsFreeText)
            ?? true
        freeTextPlaceholder = try container.decodeIfPresent(String.self, forKey: .freeTextPlaceholder)
        options = try container.decodeIfPresent([ClarificationOption].self, forKey: .options) ?? []
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(questionID, forKey: .questionID)
        try container.encodeIfPresent(runID, forKey: .runID)
        try container.encode(prompt, forKey: .prompt)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encode(allowsMultiple, forKey: .multiSelect)
        try container.encode(allowsFreeText, forKey: .allowFreeText)
        try container.encodeIfPresent(freeTextPlaceholder, forKey: .freeTextPlaceholder)
        try container.encode(options, forKey: .options)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
    }
}

/// Request body for `POST /api/v1/agent/runs/{run_id}/clarify/{question_id}`.
public struct ClarifyAnswerRequest: Sendable, Codable, Equatable, Hashable {
    public let selectedValues: [String]
    public let freeText: String?
    public let clientSendKey: String?

    public init(
        selectedValues: [String],
        freeText: String? = nil,
        clientSendKey: String? = nil
    ) {
        self.selectedValues = selectedValues
        self.freeText = freeText
        self.clientSendKey = clientSendKey
    }

    enum CodingKeys: String, CodingKey {
        case selectedValues = "selected_values"
        case freeText = "free_text"
        case clientSendKey = "client_send_key"
    }
}

/// Response body for `POST /api/v1/agent/runs/{run_id}/clarify/{question_id}`.
public struct ClarifyAnswerResponse: Sendable, Codable, Equatable, Hashable {
    public let runID: String?
    public let questionID: String
    public let status: String

    public init(
        runID: String? = nil,
        questionID: String,
        status: String = "answered"
    ) {
        self.runID = runID
        self.questionID = questionID
        self.status = status
    }

    enum CodingKeys: String, CodingKey {
        case runID = "run_id"
        case questionID = "question_id"
        case status
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        runID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .runID))
        questionID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .questionID)) ?? ""
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "answered"
    }
}

/// Pending What-If impact preview card emitted during an agent run (`approval.requested`).
/// Automatically dismissed flicker-free when a cross-device `approval.decided` SSE frame arrives.
public struct ActionImpactPreview: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { approvalID }
    public let approvalID: String
    public let runID: String?
    public let title: String
    public let summary: String
    public let riskLevel: ApprovalRiskLevel
    public let affectedResources: [String]
    public let actionURI: String?
    public let createdAt: String?

    public init(
        approvalID: String,
        runID: String? = nil,
        title: String,
        summary: String = "",
        riskLevel: ApprovalRiskLevel = .l2,
        affectedResources: [String] = [],
        actionURI: String? = nil,
        createdAt: String? = nil
    ) {
        self.approvalID = approvalID
        self.runID = runID
        self.title = title
        self.summary = summary
        self.riskLevel = riskLevel
        self.affectedResources = affectedResources
        self.actionURI = actionURI
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case approvalID = "approval_id"
        case id
        case runID = "run_id"
        case title
        case summary
        case riskLevel = "risk_level"
        case affectedResources = "affected_resources"
        case actionURI = "action_uri"
        case createdAt = "created_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        approvalID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .approvalID))
            ?? ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .id))
            ?? ""
        runID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: container, forKey: .runID))
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? "待审批操作"
        summary = try container.decodeIfPresent(String.self, forKey: .summary) ?? ""
        riskLevel = ApprovalRiskLevel.fromWire(try container.decodeIfPresent(String.self, forKey: .riskLevel))
        affectedResources = try container.decodeIfPresent([String].self, forKey: .affectedResources) ?? []
        actionURI = try container.decodeIfPresent(String.self, forKey: .actionURI)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(approvalID, forKey: .approvalID)
        try container.encodeIfPresent(runID, forKey: .runID)
        try container.encode(title, forKey: .title)
        try container.encode(summary, forKey: .summary)
        try container.encode(riskLevel, forKey: .riskLevel)
        try container.encode(affectedResources, forKey: .affectedResources)
        try container.encodeIfPresent(actionURI, forKey: .actionURI)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
    }
}
