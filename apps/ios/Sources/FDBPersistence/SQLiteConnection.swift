import Foundation
import os
import SQLite3

public enum SQLiteStoreError: Error, Sendable, Equatable, Hashable {
    case invalidServerID
    case openFailed(code: Int32, message: String)
    case prepareFailed(code: Int32, message: String)
    case stepFailed(code: Int32, message: String)
    case executeFailed(code: Int32, message: String)
    case bindFailed(code: Int32, index: Int32)
    case migrationFailed(String)
}

enum SQLiteBindValue: Sendable {
    case null
    case int64(Int64)
    case double(Double)
    case text(String)
}

enum SQLiteOpenMode: Sendable {
    case readWriteCreate
    case readOnly
}

public struct SQLiteStatementCacheStats: Sendable, Equatable, Hashable {
    public let compiledCount: Int
    public let cacheHitCount: Int
    public let cachedStatementCount: Int

    public init(compiledCount: Int, cacheHitCount: Int, cachedStatementCount: Int) {
        self.compiledCount = compiledCount
        self.cacheHitCount = cacheHitCount
        self.cachedStatementCount = cachedStatementCount
    }
}

/// Zero-dependency native SQLite3 connection configured for WAL journal mode,
/// foreign keys, busy timeout, bounded WAL `journal_size_limit`, LRU prepared statement caching,
/// and iOS `SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION`.
/// Always confined to a dedicated serial `DispatchQueue` (never the Swift cooperative pool).
final class SQLiteConnection {
    private static let transientDestructor = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    /// `<sqlite3.h>` `SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION` (`0x00300000`).
    private static let iosCompleteUntilFirstAuthFlag: Int32 = 0x0030_0000

    let fileURL: URL
    let mode: SQLiteOpenMode
    private let maxCachedStatements: Int
    private var db: OpaquePointer?

    private var cachedStatements: [String: OpaquePointer] = [:]
    private var statementLRU: [String] = []
    private(set) var compiledCount: Int = 0
    private(set) var cacheHitCount: Int = 0

    init(
        fileURL: URL,
        mode: SQLiteOpenMode = .readWriteCreate,
        maxCachedStatements: Int = 32
    ) throws {
        self.fileURL = fileURL
        self.mode = mode
        self.maxCachedStatements = max(0, maxCachedStatements)

        if mode == .readWriteCreate {
            let parentDir = fileURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: parentDir, withIntermediateDirectories: true)
            Self.applyFileProtection(to: parentDir)
        }

        var handle: OpaquePointer?
        var flags: Int32
        switch mode {
        case .readWriteCreate:
            flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX
            #if os(iOS)
            flags |= Self.iosCompleteUntilFirstAuthFlag
            #endif
        case .readOnly:
            flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX
        }

        let rc = sqlite3_open_v2(fileURL.path, &handle, flags, nil)
        guard rc == SQLITE_OK, let opened = handle else {
            let msg = handle.flatMap { sqlite3_errmsg($0) }.map { String(cString: $0) } ?? "sqlite3_open_v2 failed"
            if let handle {
                sqlite3_close_v2(handle)
            }
            throw SQLiteStoreError.openFailed(code: rc, message: msg)
        }
        self.db = opened

        try execute("PRAGMA busy_timeout = 5000;")
        switch mode {
        case .readWriteCreate:
            try execute("PRAGMA journal_mode = WAL;")
            try execute("PRAGMA journal_size_limit = 4194304;")
            try execute("PRAGMA foreign_keys = ON;")
            try execute("PRAGMA synchronous = NORMAL;")
            Self.applyFileProtection(to: fileURL)
            Self.applyFileProtection(to: URL(fileURLWithPath: fileURL.path + "-wal"))
            Self.applyFileProtection(to: URL(fileURLWithPath: fileURL.path + "-shm"))
        case .readOnly:
            try execute("PRAGMA query_only = ON;")
        }
    }

    deinit {
        close()
    }

    var cacheStats: SQLiteStatementCacheStats {
        SQLiteStatementCacheStats(
            compiledCount: compiledCount,
            cacheHitCount: cacheHitCount,
            cachedStatementCount: cachedStatements.count
        )
    }

    func clearStatementCache() {
        for (_, stmt) in cachedStatements {
            sqlite3_finalize(stmt)
        }
        cachedStatements.removeAll()
        statementLRU.removeAll()
    }

    func close() {
        clearStatementCache()
        guard let handle = db else { return }
        sqlite3_close_v2(handle)
        db = nil
    }

    @discardableResult
    func checkpointWAL(truncate: Bool = true) throws -> (logFrames: Int32, checkpointedFrames: Int32) {
        guard let handle = db else {
            throw SQLiteStoreError.executeFailed(code: SQLITE_MISUSE, message: "Database closed")
        }
        var logFrames: Int32 = 0
        var checkpointedFrames: Int32 = 0
        let checkpointMode = truncate ? SQLITE_CHECKPOINT_TRUNCATE : SQLITE_CHECKPOINT_PASSIVE
        let rc = sqlite3_wal_checkpoint_v2(handle, nil, checkpointMode, &logFrames, &checkpointedFrames)
        guard rc == SQLITE_OK else {
            throw SQLiteStoreError.executeFailed(code: rc, message: errorMessage(handle))
        }
        return (logFrames, checkpointedFrames)
    }

    func execute(_ sql: String) throws {
        guard let handle = db else {
            throw SQLiteStoreError.executeFailed(code: SQLITE_MISUSE, message: "Database closed")
        }
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(handle, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let message = errMsg.map { String(cString: $0) } ?? errorMessage(handle)
            if let errMsg {
                sqlite3_free(errMsg)
            }
            throw SQLiteStoreError.executeFailed(code: rc, message: message)
        }
    }

    func execute(_ sql: String, bindings: [SQLiteBindValue]) throws {
        let stmt = try checkoutStatement(sql)
        var reusable = true
        defer {
            checkinStatement(stmt, for: sql, reusable: reusable)
        }
        do {
            try bind(bindings, to: stmt)
            let rc = sqlite3_step(stmt)
            guard rc == SQLITE_DONE || rc == SQLITE_ROW else {
                reusable = (rc != SQLITE_CORRUPT && rc != SQLITE_SCHEMA)
                throw SQLiteStoreError.stepFailed(code: rc, message: currentErrorMessage())
            }
        } catch {
            throw error
        }
    }

    func lastInsertRowID() -> Int64 {
        guard let handle = db else { return 0 }
        return sqlite3_last_insert_rowid(handle)
    }

    func query<T>(
        _ sql: String,
        bindings: [SQLiteBindValue] = [],
        rowMapper: (SQLiteRow) throws -> T
    ) throws -> [T] {
        let stmt = try checkoutStatement(sql)
        var reusable = true
        defer {
            checkinStatement(stmt, for: sql, reusable: reusable)
        }
        try bind(bindings, to: stmt)

        var rows: [T] = []
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                rows.append(try rowMapper(SQLiteRow(statement: stmt)))
            } else if rc == SQLITE_DONE {
                break
            } else {
                reusable = (rc != SQLITE_CORRUPT && rc != SQLITE_SCHEMA)
                throw SQLiteStoreError.stepFailed(code: rc, message: currentErrorMessage())
            }
        }
        return rows
    }

    func scalarString(_ sql: String, bindings: [SQLiteBindValue] = []) throws -> String? {
        let rows = try query(sql, bindings: bindings) { row in
            row.optionalText(at: 0)
        }
        return rows.first ?? nil
    }

    func scalarInt64(_ sql: String, bindings: [SQLiteBindValue] = []) throws -> Int64? {
        let rows = try query(sql, bindings: bindings) { row in
            row.optionalInt64(at: 0)
        }
        return rows.first ?? nil
    }

    func inTransaction<T>(_ body: () throws -> T) throws -> T {
        try execute("BEGIN IMMEDIATE;")
        do {
            let result = try body()
            try execute("COMMIT;")
            return result
        } catch {
            try? execute("ROLLBACK;")
            throw error
        }
    }

    // MARK: - Prepared Statement LRU Cache

    private func checkoutStatement(_ sql: String) throws -> OpaquePointer {
        if maxCachedStatements > 0, let cached = cachedStatements.removeValue(forKey: sql) {
            if let idx = statementLRU.firstIndex(of: sql) {
                statementLRU.remove(at: idx)
            }
            cacheHitCount += 1
            return cached
        }
        let prepared = try prepareNew(sql)
        compiledCount += 1
        return prepared
    }

    private func checkinStatement(_ stmt: OpaquePointer, for sql: String, reusable: Bool) {
        guard reusable, maxCachedStatements > 0, db != nil, cachedStatements[sql] == nil else {
            sqlite3_finalize(stmt)
            return
        }
        let resetRC = sqlite3_reset(stmt)
        let clearRC = sqlite3_clear_bindings(stmt)
        guard resetRC == SQLITE_OK && clearRC == SQLITE_OK else {
            sqlite3_finalize(stmt)
            return
        }
        while cachedStatements.count >= maxCachedStatements, let oldestKey = statementLRU.first {
            statementLRU.removeFirst()
            if let evicted = cachedStatements.removeValue(forKey: oldestKey) {
                sqlite3_finalize(evicted)
            }
        }
        cachedStatements[sql] = stmt
        statementLRU.append(sql)
    }

    private func prepareNew(_ sql: String) throws -> OpaquePointer {
        guard let handle = db else {
            throw SQLiteStoreError.prepareFailed(code: SQLITE_MISUSE, message: "Database closed")
        }
        var stmt: OpaquePointer?
        let rc = sqlite3_prepare_v2(handle, sql, -1, &stmt, nil)
        guard rc == SQLITE_OK, let prepared = stmt else {
            throw SQLiteStoreError.prepareFailed(code: rc, message: errorMessage(handle))
        }
        return prepared
    }

    private func bind(_ values: [SQLiteBindValue], to stmt: OpaquePointer) throws {
        for (idx, value) in values.enumerated() {
            let paramIndex = Int32(idx + 1)
            let rc: Int32
            switch value {
            case .null:
                rc = sqlite3_bind_null(stmt, paramIndex)
            case let .int64(intVal):
                rc = sqlite3_bind_int64(stmt, paramIndex, intVal)
            case let .double(dblVal):
                rc = sqlite3_bind_double(stmt, paramIndex, dblVal)
            case let .text(strVal):
                rc = strVal.withCString { cStr in
                    sqlite3_bind_text(stmt, paramIndex, cStr, -1, Self.transientDestructor)
                }
            }
            guard rc == SQLITE_OK else {
                throw SQLiteStoreError.bindFailed(code: rc, index: paramIndex)
            }
        }
    }

    private func currentErrorMessage() -> String {
        guard let handle = db else { return "Database closed" }
        return errorMessage(handle)
    }

    private func errorMessage(_ handle: OpaquePointer) -> String {
        guard let cStr = sqlite3_errmsg(handle) else { return "SQLite error" }
        return String(cString: cStr)
    }

    static func applyFileProtection(to url: URL) {
        #if os(iOS)
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #else
        _ = url
        #endif
    }
}

struct SQLiteRow {
    let statement: OpaquePointer

    func text(at column: Int32) -> String {
        optionalText(at: column) ?? ""
    }

    func optionalText(at column: Int32) -> String? {
        guard sqlite3_column_type(statement, column) != SQLITE_NULL,
              let cText = sqlite3_column_text(statement, column) else {
            return nil
        }
        return String(cString: cText)
    }

    func int64(at column: Int32) -> Int64 {
        sqlite3_column_int64(statement, column)
    }

    func optionalInt64(at column: Int32) -> Int64? {
        guard sqlite3_column_type(statement, column) != SQLITE_NULL else {
            return nil
        }
        return sqlite3_column_int64(statement, column)
    }

    func double(at column: Int32) -> Double {
        sqlite3_column_double(statement, column)
    }
}

/// Dedicated read-only WAL worker confined to its own serial `DispatchQueue` so concurrent
/// SQLite reads run off Swift's cooperative thread pool without contending with the writer.
private actor SQLiteReaderSlot {
    private let fileURL: URL
    private let executorQueue: DispatchSerialQueue
    private var connection: SQLiteConnection?

    nonisolated var unownedExecutor: UnownedSerialExecutor {
        executorQueue.asUnownedSerialExecutor()
    }

    init(fileURL: URL, slotIndex: Int) {
        self.fileURL = fileURL
        self.executorQueue = DispatchSerialQueue(
            label: "com.fdbase.persistence.reader.\(slotIndex)",
            qos: .userInitiated
        )
    }

    func executeRead<T: Sendable>(_ work: @Sendable (SQLiteConnection) throws -> T) throws -> T {
        let conn: SQLiteConnection
        if let existing = connection {
            conn = existing
        } else {
            let opened = try SQLiteConnection(fileURL: fileURL, mode: .readOnly)
            connection = opened
            conn = opened
        }
        return try work(conn)
    }

    func close() {
        connection?.close()
        connection = nil
    }
}

/// Round-robin pool of `N` read-only WAL `SQLiteReaderSlot` executors per server database.
final class SQLiteReaderPool: Sendable {
    private let slots: [SQLiteReaderSlot]
    private let nextIndex = OSAllocatedUnfairLock<Int>(initialState: 0)

    init(fileURL: URL, readerCount: Int = 3) {
        let clamped = max(1, min(readerCount, 6))
        self.slots = (0..<clamped).map { SQLiteReaderSlot(fileURL: fileURL, slotIndex: $0) }
    }

    func read<T: Sendable>(_ work: @Sendable (SQLiteConnection) throws -> T) async throws -> T {
        let idx = nextIndex.withLock { current -> Int in
            let picked = current % slots.count
            current = (current + 1) % slots.count
            return picked
        }
        return try await slots[idx].executeRead(work)
    }

    func closeAll() async {
        for slot in slots {
            await slot.close()
        }
    }
}
