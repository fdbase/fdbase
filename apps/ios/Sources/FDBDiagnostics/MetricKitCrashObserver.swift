import FDBCore
import Foundation
#if canImport(MetricKit) && os(iOS)
import MetricKit
#endif

/// Native iOS crash, hang, CPU-exception, and disk-write-exception observer subscribing to
/// Apple MetricKit (`MXMetricManagerSubscriber`) on supported iOS targets, plus an explicit
/// redacted capture API for caught fatal errors.
public final class MetricKitCrashObserver: NSObject, Sendable {
    private let store: DiagnosticsStore
    private let appVersion: String
    private let osVersion: String

    public init(
        store: DiagnosticsStore,
        appVersion: String = "0.1.0",
        osVersion: String = ProcessInfo.processInfo.operatingSystemVersionString
    ) {
        self.store = store
        self.appVersion = appVersion
        self.osVersion = osVersion
        super.init()
    }

    /// Registers this observer with `MXMetricManager.shared` on iOS.
    public func startObserving() {
        #if canImport(MetricKit) && os(iOS)
        MXMetricManager.shared.add(self)
        #endif
    }

    /// Unregisters this observer from `MXMetricManager.shared` on iOS.
    public func stopObserving() {
        #if canImport(MetricKit) && os(iOS)
        MXMetricManager.shared.remove(self)
        #endif
    }

    /// Captures and atomically persists a redacted crash/hang diagnostic report.
    @discardableResult
    public func recordCapturedCrash(
        kind: String,
        summary: String,
        rawPayloadJSON: String,
        reportID: String = UUID().uuidString.lowercased(),
        occurredAt: Date = Date()
    ) async throws -> PendingCrashReport {
        let report = PendingCrashReport(
            id: reportID,
            occurredAtISO8601: DiagnosticsClient.formatISO8601(occurredAt),
            platform: "ios",
            appVersion: appVersion,
            osVersion: DiagnosticsRedactor.redact(osVersion),
            kind: DiagnosticsRedactor.redact(kind),
            summary: DiagnosticsRedactor.redact(summary),
            redactedPayloadJSON: DiagnosticsRedactor.redact(rawPayloadJSON)
        )
        return try await store.savePendingCrash(report)
    }
}

#if canImport(MetricKit) && os(iOS)
extension MetricKitCrashObserver: MXMetricManagerSubscriber {
    public func didReceive(_ payloads: [MXDiagnosticPayload]) {
        let storeRef = store
        let appVer = appVersion
        let osVer = osVersion

        var captured: [(kind: String, summary: String, json: String, timestamp: Date)] = []
        for payload in payloads {
            let stamp = payload.timeStampEnd
            if let crashes = payload.crashDiagnostics {
                for crash in crashes {
                    let rawJSON = String(data: crash.jsonRepresentation(), encoding: .utf8) ?? "{}"
                    let signalText = crash.signal.map { "signal=\($0.intValue)" } ?? "crash"
                    captured.append((
                        kind: "metrickit_crash",
                        summary: "iOS 进程异常终止（\(signalText)）",
                        json: rawJSON,
                        timestamp: stamp
                    ))
                }
            }
            if let hangs = payload.hangDiagnostics {
                for hang in hangs {
                    let rawJSON = String(data: hang.jsonRepresentation(), encoding: .utf8) ?? "{}"
                    captured.append((
                        kind: "metrickit_hang",
                        summary: "iOS 主线程无响应",
                        json: rawJSON,
                        timestamp: stamp
                    ))
                }
            }
            if let cpuExceptions = payload.cpuExceptionDiagnostics {
                for cpu in cpuExceptions {
                    let rawJSON = String(data: cpu.jsonRepresentation(), encoding: .utf8) ?? "{}"
                    captured.append((
                        kind: "metrickit_cpu_exception",
                        summary: "iOS CPU 持续高负载异常",
                        json: rawJSON,
                        timestamp: stamp
                    ))
                }
            }
            if let diskExceptions = payload.diskWriteExceptionDiagnostics {
                for disk in diskExceptions {
                    let rawJSON = String(data: disk.jsonRepresentation(), encoding: .utf8) ?? "{}"
                    captured.append((
                        kind: "metrickit_disk_write_exception",
                        summary: "iOS 磁盘写入量超限异常",
                        json: rawJSON,
                        timestamp: stamp
                    ))
                }
            }
        }

        guard !captured.isEmpty else { return }
        let immutableCaptured = captured
        Task {
            let prefs = await storeRef.loadPreferences()
            guard prefs.crashReportingEnabled else { return }
            for item in immutableCaptured {
                let report = PendingCrashReport(
                    id: UUID().uuidString.lowercased(),
                    occurredAtISO8601: DiagnosticsClient.formatISO8601(item.timestamp),
                    platform: "ios",
                    appVersion: appVer,
                    osVersion: DiagnosticsRedactor.redact(osVer),
                    kind: item.kind,
                    summary: DiagnosticsRedactor.redact(item.summary),
                    redactedPayloadJSON: DiagnosticsRedactor.redact(item.json)
                )
                _ = try? await storeRef.savePendingCrash(report)
            }
        }
    }
}
#endif
