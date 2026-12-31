import FDBCore
import Foundation
import os
#if canImport(Network)
import Network
#endif

#if canImport(Network)
// safety-audit: NWPathMonitor runs on a dedicated serial DispatchQueue; latest online snapshot is protected by OSAllocatedUnfairLock.
private final class DiagnosticsNetworkReachability: @unchecked Sendable {
    private let monitor: NWPathMonitor
    private let queue: DispatchQueue
    private let online = OSAllocatedUnfairLock<Bool>(initialState: true)

    init() {
        self.monitor = NWPathMonitor()
        self.queue = DispatchQueue(label: "com.fdbase.diagnostics.reachability", qos: .utility)
        let lockRef = self.online
        monitor.pathUpdateHandler = { path in
            let satisfied = (path.status == .satisfied)
            lockRef.withLock { $0 = satisfied }
        }
        monitor.start(queue: queue)
    }

    deinit {
        stop()
    }

    var isOnline: Bool {
        online.withLock { $0 }
    }

    func stop() {
        monitor.cancel()
    }
}
#endif

/// Native isolated-`URLSession`-backed L2 Wire v1 diagnostics, feedback, and transparent telemetry client
/// with a real `NWPathMonitor` offline circuit-breaker and strict server receipt validation (`ADR-0009`).
public final class DiagnosticsClient: DiagnosticsServiceProtocol, Sendable {
    // safety-audit: ISO8601DateFormatter is exclusively accessed while holding isoLock.
    private struct LockedISOFormatter: @unchecked Sendable {
        let formatter: ISO8601DateFormatter
    }

    private static let isoFormatter = OSAllocatedUnfairLock<LockedISOFormatter>(
        initialState: LockedISOFormatter(formatter: ISO8601DateFormatter())
    )

    private let store: DiagnosticsStore
    private let session: URLSession
    private let ownsSession: Bool
    private let isOnlineProvider: @Sendable () -> Bool
    #if canImport(Network)
    private let ownedReachability: DiagnosticsNetworkReachability?
    #endif
    private let appVersion: String
    private let osVersion: String
    private let clockDate: @Sendable () -> Date

    public init(
        store: DiagnosticsStore,
        session: URLSession? = nil,
        isOnlineProvider: (@Sendable () -> Bool)? = nil,
        appVersion: String = "0.1.0",
        osVersion: String = ProcessInfo.processInfo.operatingSystemVersionString,
        clockDate: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.store = store
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.httpCookieStorage = nil
            config.urlCache = nil
            config.timeoutIntervalForRequest = 8
            config.timeoutIntervalForResource = 15
            self.session = URLSession(configuration: config)
            self.ownsSession = true
        }

        #if canImport(Network)
        if let isOnlineProvider {
            self.ownedReachability = nil
            self.isOnlineProvider = isOnlineProvider
        } else if session == nil {
            let reachability = DiagnosticsNetworkReachability()
            self.ownedReachability = reachability
            self.isOnlineProvider = { reachability.isOnline }
        } else {
            self.ownedReachability = nil
            self.isOnlineProvider = { true }
        }
        #else
        self.isOnlineProvider = isOnlineProvider ?? { true }
        #endif

        self.appVersion = appVersion
        self.osVersion = osVersion
        self.clockDate = clockDate
    }

    /// Explicitly invalidates owned ephemeral `URLSession` and `NWPathMonitor` resources during teardown.
    public func invalidate() {
        #if canImport(Network)
        ownedReachability?.stop()
        #endif
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func loadPreferences() async -> DiagnosticsPreferencesSnapshot {
        await store.loadPreferences()
    }

    public func setCrashReportingEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setCrashReportingEnabled(enabled)
    }

    public func setTelemetryEnabled(_ enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setTelemetryEnabled(enabled)
    }

    public func setOnboardingConsent(enabled: Bool) async -> DiagnosticsPreferencesSnapshot {
        await store.setOnboardingConsent(enabled: enabled)
    }

    public func resetInstallID() async -> DiagnosticsPreferencesSnapshot {
        await store.resetInstallID()
    }

    public func listPendingCrashes() async -> [PendingCrashReport] {
        await store.listPendingCrashes()
    }

    public func discardPendingCrash(id: String) async {
        await store.removePendingCrash(id: id)
    }

    public func sendPendingCrash(id: String, userNote: String?) async throws {
        guard isOnlineProvider() else {
            throw FDBAppError.networkUnavailable(detail: "offline")
        }
        guard let report = await store.readPendingCrash(id: id) else {
            return
        }
        let prefs = await store.loadPreferences()
        let cleanedNote = userNote?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .nonEmpty
            .map(DiagnosticsRedactor.redact)

        let wirePayload = DiagnosticsWireCrashPayload(
            installID: prefs.installID,
            reportID: report.id,
            platform: report.platform,
            appVersion: report.appVersion,
            osVersion: report.osVersion,
            kind: report.kind,
            occurredAt: report.occurredAtISO8601,
            summary: DiagnosticsRedactor.redact(report.summary),
            payloadJSON: DiagnosticsRedactor.redact(report.redactedPayloadJSON),
            userNote: cleanedNote
        )

        let request = try buildWireRequest(
            baseURL: prefs.ingestBaseURL,
            path: "/v1/crashes",
            body: wirePayload
        )
        _ = try await performRequest(request)
        await store.removePendingCrash(id: id)
    }

    public func submitFeedback(_ submission: FeedbackSubmission) async throws -> FeedbackTicketReceipt {
        guard isOnlineProvider() else {
            throw FDBAppError.networkUnavailable(detail: "offline")
        }
        let trimmedDescription = submission.description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedDescription.isEmpty else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    detail: "请填写问题描述",
                    errors: [FieldValidationError(location: "body.content", message: "required")]
                )
            )
        }

        let prefs = await store.loadPreferences()
        let wirePayload = DiagnosticsWireFeedbackPayload(
            installID: prefs.installID,
            platform: "ios",
            appVersion: appVersion,
            osVersion: DiagnosticsRedactor.redact(osVersion),
            category: submission.category.rawValue,
            description: DiagnosticsRedactor.redact(trimmedDescription),
            contact: submission.contact?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .nonEmpty
                .map(DiagnosticsRedactor.redact),
            diagnosticsSummary: submission.includeDiagnostics
                ? submission.diagnosticsSummary?.nonEmpty.map(DiagnosticsRedactor.redact)
                : nil
        )

        let request = try buildWireRequest(
            baseURL: prefs.ingestBaseURL,
            path: "/v1/feedback",
            body: wirePayload
        )
        let data = try await performRequest(request)
        let receipt: FeedbackTicketReceipt
        do {
            receipt = try JSONDecoder().decode(FeedbackTicketReceipt.self, from: data)
        } catch {
            throw FDBAppError.decodingFailed(detail: "invalid_feedback_receipt")
        }
        let cleanCode = receipt.ticketCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanCode.isEmpty else {
            throw FDBAppError.decodingFailed(detail: "empty_feedback_ticket_code")
        }
        return FeedbackTicketReceipt(ticketCode: cleanCode, receivedAt: receipt.receivedAt)
    }

    public func sendTelemetryIfDue(appVersion: String, osVersion: String) async -> Bool {
        guard isOnlineProvider() else {
            return false
        }
        guard await store.shouldSendTelemetryNow() else {
            return false
        }
        let prefs = await store.loadPreferences()
        guard prefs.telemetryEnabled else {
            return false
        }

        let now = clockDate()
        let sentAt = Self.formatISO8601(now)
        let wirePayload = DiagnosticsWireTelemetryPayload(
            installID: prefs.installID,
            platform: "ios",
            appVersion: appVersion,
            osVersion: DiagnosticsRedactor.redact(osVersion),
            sentAt: sentAt
        )

        guard let request = try? buildWireRequest(
            baseURL: prefs.ingestBaseURL,
            path: "/v1/telemetry",
            body: wirePayload
        ) else {
            return false
        }

        do {
            _ = try await performRequest(request)
            _ = await store.markTelemetrySent()
            return true
        } catch {
            return false
        }
    }

    // MARK: - Wire v1 Request Builder

    public func buildWireRequest<Body: Encodable>(
        baseURL: String,
        path: String,
        body: Body
    ) throws -> URLRequest {
        let trimmedBase = baseURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(trimmedBase)\(path)") else {
            throw FDBAppError.unexpected(typeName: "InvalidURL", detail: path)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 8
        request.httpShouldHandleCookies = false
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("v1", forHTTPHeaderField: "X-FDB-Wire-Version")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        request.httpBody = try encoder.encode(body)
        return request
    }

    static func formatISO8601(_ date: Date) -> String {
        isoFormatter.withLock { $0.formatter.string(from: date) }
    }

    private func performRequest(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw FDBAppError.networkUnavailable(detail: "non_http_response")
        }
        guard (200...299).contains(http.statusCode) else {
            throw FDBAppError.httpStatus(http.statusCode, rawBody: nil)
        }
        return data
    }
}

private extension String {
    var nonEmpty: String? {
        isEmpty ? nil : self
    }
}
