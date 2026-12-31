import FDBCore
import Foundation

/// Persisted HTTP `ETag` and event `last_seq` delta synchronization cursor per server resource.
public struct SyncCursorRecord: Sendable, Codable, Equatable, Hashable {
    public let resourceKey: String
    public let etag: String?
    public let lastSeq: Int64?
    public let updatedAtEpochMs: Int64

    public init(
        resourceKey: String,
        etag: String? = nil,
        lastSeq: Int64? = nil,
        updatedAtEpochMs: Int64
    ) {
        self.resourceKey = resourceKey
        self.etag = etag
        self.lastSeq = lastSeq
        self.updatedAtEpochMs = updatedAtEpochMs
    }
}

/// Lifecycle state for an offline `outbox_mutations` entry.
public enum OutboxMutationStatus: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case pending
    case inFlight = "in_flight"
    case conflict409 = "conflict_409"
    case deadLetter = "dead_letter"
}

/// Full outbox scheduling record including retry backoff timestamp and dead-letter / conflict status.
public struct OutboxMutationRecord: Sendable, Codable, Equatable, Hashable {
    public let mutation: OutboxMutation
    public let status: OutboxMutationStatus
    public let nextAttemptAtEpochMs: Int64
    public let updatedAtEpochMs: Int64

    public init(
        mutation: OutboxMutation,
        status: OutboxMutationStatus,
        nextAttemptAtEpochMs: Int64,
        updatedAtEpochMs: Int64
    ) {
        self.mutation = mutation
        self.status = status
        self.nextAttemptAtEpochMs = nextAttemptAtEpochMs
        self.updatedAtEpochMs = updatedAtEpochMs
    }
}

/// Coalesced offline `mark_read` cursor intent queued when a conversation is read while offline.
public struct PendingMarkReadMutation: Sendable, Codable, Equatable, Hashable {
    public let idempotencyKey: String
    public let serverID: String
    public let conversationID: String
    public let lastReadSeq: Int64
    public let createdAtEpochMs: Int64
    public let attemptCount: Int
    public let lastError: String?

    public init(
        idempotencyKey: String,
        serverID: String,
        conversationID: String,
        lastReadSeq: Int64,
        createdAtEpochMs: Int64,
        attemptCount: Int = 0,
        lastError: String? = nil
    ) {
        self.idempotencyKey = idempotencyKey
        self.serverID = serverID
        self.conversationID = conversationID
        self.lastReadSeq = lastReadSeq
        self.createdAtEpochMs = createdAtEpochMs
        self.attemptCount = attemptCount
        self.lastError = lastError
    }
}

/// CJK-aware tokenizer & FTS5 query sanitizer enabling sub-millisecond SQLite FTS5 `unicode61`
/// searches across both English/Latin prefix tokens and contiguous CJK (Chinese/Japanese/Korean) substrings.
enum OfflineFTS5Tokenizer {
    /// Expands contiguous CJK ideographs into space-separated single-character tokens while keeping
    /// Latin/digit words intact, so SQLite FTS5 `unicode61` indexes every CJK character position for
    /// exact contiguous phrase queries (`"审 批"`).
    static func normalizeForIndex(_ text: String) -> String {
        guard !text.isEmpty else { return "" }
        var out = String()
        out.reserveCapacity(text.utf8.count + 16)
        var lastWasSpace = true

        for scalar in text.unicodeScalars {
            if isCJKScalar(scalar) {
                if !lastWasSpace {
                    out.append(" ")
                }
                out.unicodeScalars.append(scalar)
                out.append(" ")
                lastWasSpace = true
            } else if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastWasSpace {
                    out.append(" ")
                    lastWasSpace = true
                }
            } else {
                out.unicodeScalars.append(scalar)
                lastWasSpace = false
            }
        }
        return out.trimmingCharacters(in: .whitespaces)
    }

    /// Compiles arbitrary user search text into a safe, injection-proof FTS5 `MATCH` expression:
    /// - Contiguous CJK runs become exact FTS5 phrase clauses (`"星 核"`).
    /// - Alphanumeric words become prefix clauses (`"releas"*`).
    /// - All FTS5 operator syntax (`"`, `*`, `:`, `^`, `(`, `)`, `-`) is stripped safely.
    static func compileMatchExpression(_ rawQuery: String) -> String? {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        var clauses: [String] = []
        var currentCJK: [UnicodeScalar] = []
        var currentWord: [UnicodeScalar] = []

        func flushCJK() {
            guard !currentCJK.isEmpty else { return }
            let phrase = currentCJK.map { String($0) }.joined(separator: " ")
            clauses.append("\"\(phrase)\"")
            currentCJK.removeAll(keepingCapacity: true)
        }

        func flushWord() {
            guard !currentWord.isEmpty else { return }
            var token = String()
            token.unicodeScalars.append(contentsOf: currentWord)
            clauses.append("\"\(token)\"*")
            currentWord.removeAll(keepingCapacity: true)
        }

        for scalar in trimmed.unicodeScalars {
            if isCJKScalar(scalar) {
                flushWord()
                currentCJK.append(scalar)
            } else if CharacterSet.alphanumerics.contains(scalar) || scalar == "_" {
                flushCJK()
                currentWord.append(scalar)
            } else {
                flushCJK()
                flushWord()
            }
        }
        flushCJK()
        flushWord()

        guard !clauses.isEmpty else { return nil }
        return clauses.joined(separator: " AND ")
    }

    private static func isCJKScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (0x4E00...0x9FFF).contains(v)     // CJK Unified Ideographs
            || (0x3400...0x4DBF).contains(v)     // CJK Extension A
            || (0x20000...0x2A6DF).contains(v)   // CJK Extension B
            || (0xF900...0xFAFF).contains(v)     // CJK Compatibility Ideographs
            || (0x3040...0x30FF).contains(v)     // Hiragana + Katakana
            || (0xAC00...0xD7AF).contains(v)     // Hangul Syllables
    }
}
