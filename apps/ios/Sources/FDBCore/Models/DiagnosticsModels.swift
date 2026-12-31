import Foundation

/// Immutable snapshot of user-controlled diagnostics & telemetry preferences (ADR-0009).
public struct DiagnosticsPreferencesSnapshot: Sendable, Codable, Equatable, Hashable {
    public static let defaultIngestBaseURL = "https://ingest.fdbase.com"

    public let installID: String
    public let crashReportingEnabled: Bool
    public let telemetryEnabled: Bool
    public let ingestBaseURL: String
    public let lastTelemetrySentAtEpochMs: Int64?

    public init(
        installID: String,
        crashReportingEnabled: Bool = true,
        telemetryEnabled: Bool = true,
        ingestBaseURL: String = DiagnosticsPreferencesSnapshot.defaultIngestBaseURL,
        lastTelemetrySentAtEpochMs: Int64? = nil
    ) {
        self.installID = installID
        self.crashReportingEnabled = crashReportingEnabled
        self.telemetryEnabled = telemetryEnabled
        self.ingestBaseURL = ingestBaseURL
        self.lastTelemetrySentAtEpochMs = lastTelemetrySentAtEpochMs
    }
}

/// Redacted pending crash report persisted atomically on disk until sent or discarded.
public struct PendingCrashReport: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let occurredAtISO8601: String
    public let platform: String
    public let appVersion: String
    public let osVersion: String
    public let kind: String
    public let summary: String
    public let redactedPayloadJSON: String

    public init(
        id: String,
        occurredAtISO8601: String,
        platform: String,
        appVersion: String,
        osVersion: String,
        kind: String,
        summary: String,
        redactedPayloadJSON: String
    ) {
        self.id = id
        self.occurredAtISO8601 = occurredAtISO8601
        self.platform = platform
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.kind = kind
        self.summary = summary
        self.redactedPayloadJSON = redactedPayloadJSON
    }
}

/// L0 user feedback categories (<= 4 concise options).
public enum FeedbackCategory: String, Sendable, Codable, CaseIterable, Hashable {
    case bug
    case feature
    case performance
    case other

    public var displayName: String {
        switch self {
        case .bug: return "问题反馈"
        case .feature: return "功能建议"
        case .performance: return "体验卡顿"
        case .other: return "其他"
        }
    }
}

/// User-submitted help & feedback payload (L0 <= 4 fields).
public struct FeedbackSubmission: Sendable, Codable, Equatable, Hashable {
    public let category: FeedbackCategory
    public let description: String
    public let contact: String?
    public let includeDiagnostics: Bool
    public let diagnosticsSummary: String?

    public init(
        category: FeedbackCategory,
        description: String,
        contact: String? = nil,
        includeDiagnostics: Bool = true,
        diagnosticsSummary: String? = nil
    ) {
        self.category = category
        self.description = description
        self.contact = contact
        self.includeDiagnostics = includeDiagnostics
        self.diagnosticsSummary = diagnosticsSummary
    }
}

/// Server receipt returned by `POST /v1/feedback`.
public struct FeedbackTicketReceipt: Sendable, Codable, Equatable, Hashable {
    public let ticketCode: String
    public let receivedAt: String?

    public init(ticketCode: String, receivedAt: String? = nil) {
        self.ticketCode = ticketCode
        self.receivedAt = receivedAt
    }

    private enum CodingKeys: String, CodingKey {
        case ticketCode = "ticket_code"
        case receivedAt = "received_at"
    }
}

/// L2 Wire v1 crash ingest payload (`POST /v1/crashes`).
public struct DiagnosticsWireCrashPayload: Sendable, Codable, Equatable {
    public let schemaVersion: String
    public let installID: String
    public let reportID: String
    public let platform: String
    public let appVersion: String
    public let osVersion: String
    public let kind: String
    public let occurredAt: String
    public let summary: String
    public let payloadJSON: String
    public let userNote: String?

    public init(
        schemaVersion: String = "v1",
        installID: String,
        reportID: String,
        platform: String,
        appVersion: String,
        osVersion: String,
        kind: String,
        occurredAt: String,
        summary: String,
        payloadJSON: String,
        userNote: String? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.installID = installID
        self.reportID = reportID
        self.platform = platform
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.kind = kind
        self.occurredAt = occurredAt
        self.summary = summary
        self.payloadJSON = payloadJSON
        self.userNote = userNote
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case installID = "install_id"
        case reportID = "report_id"
        case platform
        case appVersion = "app_version"
        case osVersion = "os_version"
        case kind
        case occurredAt = "occurred_at"
        case summary
        case payloadJSON = "payload_json"
        case userNote = "user_note"
    }
}

/// L2 Wire v1 feedback ingest payload (`POST /v1/feedback`).
public struct DiagnosticsWireFeedbackPayload: Sendable, Codable, Equatable {
    public let schemaVersion: String
    public let installID: String
    public let platform: String
    public let appVersion: String
    public let osVersion: String
    public let category: String
    public let description: String
    public let contact: String?
    public let diagnosticsSummary: String?

    public init(
        schemaVersion: String = "v1",
        installID: String,
        platform: String,
        appVersion: String,
        osVersion: String,
        category: String,
        description: String,
        contact: String? = nil,
        diagnosticsSummary: String? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.installID = installID
        self.platform = platform
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.category = category
        self.description = description
        self.contact = contact
        self.diagnosticsSummary = diagnosticsSummary
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case installID = "install_id"
        case platform
        case appVersion = "app_version"
        case osVersion = "os_version"
        case category
        case description
        case contact
        case diagnosticsSummary = "diagnostics_summary"
    }
}

/// L2 Wire v1 anonymous telemetry heartbeat payload (`POST /v1/telemetry`, 24h throttled).
public struct DiagnosticsWireTelemetryPayload: Sendable, Codable, Equatable {
    public let schemaVersion: String
    public let installID: String
    public let platform: String
    public let appVersion: String
    public let osVersion: String
    public let sentAt: String

    public init(
        schemaVersion: String = "v1",
        installID: String,
        platform: String,
        appVersion: String,
        osVersion: String,
        sentAt: String
    ) {
        self.schemaVersion = schemaVersion
        self.installID = installID
        self.platform = platform
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.sentAt = sentAt
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case installID = "install_id"
        case platform
        case appVersion = "app_version"
        case osVersion = "os_version"
        case sentAt = "sent_at"
    }
}

/// Diagnostics, crash recovery, feedback, and transparent telemetry service protocol
/// consumed by Features without importing Layer 1 `FDBDiagnostics`.
public protocol DiagnosticsServiceProtocol: Sendable {
    func loadPreferences() async -> DiagnosticsPreferencesSnapshot
    func setCrashReportingEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot
    func setTelemetryEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot
    func setOnboardingConsent(enabled: Bool) async -> DiagnosticsPreferencesSnapshot
    func resetInstallID() async -> DiagnosticsPreferencesSnapshot
    func listPendingCrashes() async -> [PendingCrashReport]
    func sendPendingCrash(id: String, userNote: String?) async throws
    func discardPendingCrash(id: String) async
    func submitFeedback(_ submission: FeedbackSubmission) async throws -> FeedbackTicketReceipt
    func sendTelemetryIfDue(appVersion: String, osVersion: String) async -> Bool
}
