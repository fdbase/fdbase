import FDBCore
import Foundation
import os
import OSLog

/// High-throughput redacting OSLog wrapper enforcing `.private` privacy level, cached
/// `OSLog.Logger` handles, and unified ADR-0009 redaction via ``FDBSensitiveRedactor``.
public struct SafeLogger: SafeLoggerProtocol, Sendable {
    public typealias Sink = @Sendable (SafeLogLevel, String, String) -> Void

    public static let defaultSubsystem = "com.fdbase.mobile"

    // safety-audit: OSLog.Logger is value-typed and thread-safe; dictionary access is synchronized via OSAllocatedUnfairLock.
    private struct LoggerCache: @unchecked Sendable {
        var entries: [String: Logger] = [:]
    }

    private static let loggerCache = OSAllocatedUnfairLock<LoggerCache>(initialState: LoggerCache())

    private let subsystem: String
    private let sink: Sink?

    public init(
        subsystem: String = SafeLogger.defaultSubsystem,
        sink: Sink? = nil
    ) {
        self.subsystem = subsystem
        self.sink = sink
    }

    public func log(_ level: SafeLogLevel, category: String, message: String) {
        let scrubbed = Self.redact(message)
        if let sink {
            sink(level, category, scrubbed)
            return
        }
        let osLogger = Self.cachedLogger(subsystem: subsystem, category: category)
        switch level {
        case .debug:
            osLogger.debug("\(scrubbed, privacy: .private)")
        case .info:
            osLogger.info("\(scrubbed, privacy: .private)")
        case .notice:
            osLogger.notice("\(scrubbed, privacy: .private)")
        case .warning:
            osLogger.warning("\(scrubbed, privacy: .private)")
        case .error:
            osLogger.error("\(scrubbed, privacy: .private)")
        }
    }

    public static func redact(_ input: String) -> String {
        FDBSensitiveRedactor.redact(input)
    }

    private static func cachedLogger(subsystem: String, category: String) -> Logger {
        let key = "\(subsystem)::\(category)"
        return loggerCache.withLock { cache in
            if let existing = cache.entries[key] {
                return existing
            }
            let created = Logger(subsystem: subsystem, category: category)
            if cache.entries.count >= 128 {
                cache.entries.removeAll(keepingCapacity: true)
            }
            cache.entries[key] = created
            return created
        }
    }
}
