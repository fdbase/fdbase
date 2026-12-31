import FDBCore
import Foundation

/// Concurrency-safe `actor` managing privacy-by-default opt-in diagnostics preferences
/// (`install_id`, toggles defaulting to `false` until explicit onboarding consent, 24h telemetry throttle)
/// and the bounded atomic pending crash ring (`16 files × 256 KB × 30 days`) protected with
/// `FileProtectionType.completeUntilFirstUserAuthentication`.
public actor DiagnosticsStore {
    public static let telemetryThrottleIntervalMs: Int64 = 24 * 60 * 60 * 1_000
    public static let maxPendingCrashReports: Int = 16
    public static let maxCrashPayloadBytes: Int = 256 * 1_024
    public static let maxCrashAgeMs: Int64 = 30 * 24 * 60 * 60 * 1_000
    public static let truncatedPayloadMarker = "\n[TRUNCATED_AT_256KB]"

    private let baseDirectory: URL
    private let crashesDirectory: URL
    private let preferencesFileURL: URL
    private let clockEpochMs: @Sendable () -> Int64
    private let uuidGenerator: @Sendable () -> String
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private let isoParser: ISO8601DateFormatter
    private let isoFractionalParser: ISO8601DateFormatter

    private var cachedPreferences: DiagnosticsPreferencesSnapshot?

    public init(
        baseDirectory: URL = DiagnosticsStore.defaultBaseDirectory(),
        clockEpochMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000.0) },
        uuidGenerator: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.baseDirectory = baseDirectory
        self.crashesDirectory = baseDirectory.appendingPathComponent("fdb_crashes", isDirectory: true)
        self.preferencesFileURL = baseDirectory.appendingPathComponent("diagnostics-preferences.json", isDirectory: false)
        self.clockEpochMs = clockEpochMs
        self.uuidGenerator = uuidGenerator

        let jsonEncoder = JSONEncoder()
        jsonEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        self.encoder = jsonEncoder
        self.decoder = JSONDecoder()

        let standardISO = ISO8601DateFormatter()
        standardISO.formatOptions = [.withInternetDateTime]
        self.isoParser = standardISO

        let fractionalISO = ISO8601DateFormatter()
        fractionalISO.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.isoFractionalParser = fractionalISO
    }

    public static func defaultBaseDirectory() -> URL {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        return appSupport.appendingPathComponent("FDBaseDiagnostics", isDirectory: true)
    }

    // MARK: - Preferences (Privacy-by-Default Opt-In)

    public func loadPreferences() -> DiagnosticsPreferencesSnapshot {
        if let cachedPreferences {
            return cachedPreferences
        }
        if let data = try? Data(contentsOf: preferencesFileURL),
           let decoded = try? decoder.decode(DiagnosticsPreferencesSnapshot.self, from: data),
           !decoded.installID.isEmpty {
            cachedPreferences = decoded
            return decoded
        }
        // Fail-closed privacy-by-default: zero unconsented crash or telemetry transmissions until explicit opt-in.
        let fresh = DiagnosticsPreferencesSnapshot(
            installID: uuidGenerator(),
            crashReportingEnabled: false,
            telemetryEnabled: false,
            ingestBaseURL: DiagnosticsPreferencesSnapshot.defaultIngestBaseURL,
            lastTelemetrySentAtEpochMs: nil
        )
        persistPreferences(fresh)
        cachedPreferences = fresh
        return fresh
    }

    public func setCrashReportingEnabled(_ enabled: Bool) -> DiagnosticsPreferencesSnapshot {
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: current.installID,
            crashReportingEnabled: enabled,
            telemetryEnabled: current.telemetryEnabled,
            ingestBaseURL: current.ingestBaseURL,
            lastTelemetrySentAtEpochMs: current.lastTelemetrySentAtEpochMs
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    public func setTelemetryEnabled(_ enabled: Bool) -> DiagnosticsPreferencesSnapshot {
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: current.installID,
            crashReportingEnabled: current.crashReportingEnabled,
            telemetryEnabled: enabled,
            ingestBaseURL: current.ingestBaseURL,
            lastTelemetrySentAtEpochMs: current.lastTelemetrySentAtEpochMs
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    public func setOnboardingConsent(enabled: Bool) -> DiagnosticsPreferencesSnapshot {
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: current.installID,
            crashReportingEnabled: enabled,
            telemetryEnabled: enabled,
            ingestBaseURL: current.ingestBaseURL,
            lastTelemetrySentAtEpochMs: current.lastTelemetrySentAtEpochMs
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    public func setIngestBaseURL(_ baseURL: String) -> DiagnosticsPreferencesSnapshot {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: current.installID,
            crashReportingEnabled: current.crashReportingEnabled,
            telemetryEnabled: current.telemetryEnabled,
            ingestBaseURL: trimmed.isEmpty ? DiagnosticsPreferencesSnapshot.defaultIngestBaseURL : trimmed,
            lastTelemetrySentAtEpochMs: current.lastTelemetrySentAtEpochMs
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    public func resetInstallID() -> DiagnosticsPreferencesSnapshot {
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: uuidGenerator(),
            crashReportingEnabled: current.crashReportingEnabled,
            telemetryEnabled: current.telemetryEnabled,
            ingestBaseURL: current.ingestBaseURL,
            lastTelemetrySentAtEpochMs: nil
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    // MARK: - 24h Telemetry Throttle

    public func shouldSendTelemetryNow() -> Bool {
        let prefs = loadPreferences()
        guard prefs.telemetryEnabled else { return false }
        guard let lastSent = prefs.lastTelemetrySentAtEpochMs else { return true }
        return (clockEpochMs() - lastSent) >= Self.telemetryThrottleIntervalMs
    }

    public func markTelemetrySent() -> DiagnosticsPreferencesSnapshot {
        let current = loadPreferences()
        let updated = DiagnosticsPreferencesSnapshot(
            installID: current.installID,
            crashReportingEnabled: current.crashReportingEnabled,
            telemetryEnabled: current.telemetryEnabled,
            ingestBaseURL: current.ingestBaseURL,
            lastTelemetrySentAtEpochMs: clockEpochMs()
        )
        persistPreferences(updated)
        cachedPreferences = updated
        return updated
    }

    // MARK: - Pending Crash Ring Queue (16 × 256 KB × 30d + CompleteUntilFirstUserAuthentication)

    @discardableResult
    public func savePendingCrash(_ report: PendingCrashReport) throws -> PendingCrashReport {
        try ensureDirectory(crashesDirectory)
        let redactedPayload = DiagnosticsRedactor.redact(report.redactedPayloadJSON)
        let cappedPayload = Self.capUTF8Payload(
            redactedPayload,
            maxBytes: Self.maxCrashPayloadBytes,
            marker: Self.truncatedPayloadMarker
        )

        let sanitizedReport = PendingCrashReport(
            id: sanitizeFileComponent(report.id),
            occurredAtISO8601: report.occurredAtISO8601,
            platform: report.platform,
            appVersion: report.appVersion,
            osVersion: DiagnosticsRedactor.redact(report.osVersion),
            kind: DiagnosticsRedactor.redact(report.kind),
            summary: DiagnosticsRedactor.redact(report.summary),
            redactedPayloadJSON: cappedPayload
        )
        let targetURL = crashFileURL(for: sanitizedReport.id)
        let data = try encoder.encode(sanitizedReport)
        try writeProtectedAtomically(data: data, to: targetURL)
        _ = pruneAndLoadCrashRing()
        return sanitizedReport
    }

    public func listPendingCrashes() -> [PendingCrashReport] {
        pruneAndLoadCrashRing()
    }

    public func readPendingCrash(id: String) -> PendingCrashReport? {
        let url = crashFileURL(for: sanitizeFileComponent(id))
        guard let data = try? Data(contentsOf: url),
              let report = try? decoder.decode(PendingCrashReport.self, from: data) else {
            return nil
        }
        if isExpired(report: report) {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return report
    }

    public func removePendingCrash(id: String) {
        let url = crashFileURL(for: sanitizeFileComponent(id))
        try? FileManager.default.removeItem(at: url)
    }

    // MARK: - Private Helpers

    private func pruneAndLoadCrashRing() -> [PendingCrashReport] {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(
            at: crashesDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else {
            return []
        }

        var validEntries: [(url: URL, report: PendingCrashReport)] = []
        for url in urls where url.lastPathComponent.hasPrefix("pending-") && url.pathExtension == "json" {
            guard let data = try? Data(contentsOf: url),
                  let report = try? decoder.decode(PendingCrashReport.self, from: data) else {
                try? fm.removeItem(at: url)
                continue
            }
            if isExpired(report: report) {
                try? fm.removeItem(at: url)
                continue
            }
            validEntries.append((url: url, report: report))
        }

        validEntries.sort { lhs, rhs in
            if lhs.report.occurredAtISO8601 != rhs.report.occurredAtISO8601 {
                return lhs.report.occurredAtISO8601 > rhs.report.occurredAtISO8601
            }
            return lhs.report.id > rhs.report.id
        }

        if validEntries.count > Self.maxPendingCrashReports {
            for overflow in validEntries[Self.maxPendingCrashReports...] {
                try? fm.removeItem(at: overflow.url)
            }
            validEntries = Array(validEntries.prefix(Self.maxPendingCrashReports))
        }

        return validEntries.map(\.report)
    }

    private func isExpired(report: PendingCrashReport) -> Bool {
        guard let occurredDate = isoFractionalParser.date(from: report.occurredAtISO8601)
            ?? isoParser.date(from: report.occurredAtISO8601) else {
            return false
        }
        let occurredMs = Int64(occurredDate.timeIntervalSince1970 * 1_000.0)
        let nowMs = clockEpochMs()
        guard nowMs > occurredMs else { return false }
        return (nowMs - occurredMs) > Self.maxCrashAgeMs
    }

    private static func capUTF8Payload(_ text: String, maxBytes: Int, marker: String) -> String {
        guard text.utf8.count > maxBytes else { return text }
        let markerBytes = marker.utf8.count
        let targetBudget = max(0, maxBytes - markerBytes)
        var usedBytes = 0
        var endIdx = text.startIndex
        for idx in text.indices {
            let scalarLen = String(text[idx]).utf8.count
            if usedBytes + scalarLen > targetBudget {
                break
            }
            usedBytes += scalarLen
            endIdx = text.index(after: idx)
        }
        return String(text[..<endIdx]) + marker
    }

    private func crashFileURL(for sanitizedID: String) -> URL {
        crashesDirectory.appendingPathComponent("pending-\(sanitizedID).json", isDirectory: false)
    }

    private func sanitizeFileComponent(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = raw.unicodeScalars
            .filter { allowed.contains($0) }
            .map { String($0) }
            .joined()
        return cleaned.isEmpty ? uuidGenerator() : cleaned
    }

    private func persistPreferences(_ snapshot: DiagnosticsPreferencesSnapshot) {
        try? ensureDirectory(baseDirectory)
        guard let data = try? encoder.encode(snapshot) else { return }
        try? writeProtectedAtomically(data: data, to: preferencesFileURL)
    }

    private func ensureDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #endif
    }

    private func writeProtectedAtomically(data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }
}
