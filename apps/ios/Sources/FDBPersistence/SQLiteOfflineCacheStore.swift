import CryptoKit
import FDBCore
import Foundation

/// Native SQLite3 WAL offline cache store with:
/// - Dedicated serial `DispatchSerialQueue` custom `SerialExecutor` (zero blocking C `sqlite3` calls on Swift's cooperative pool)
/// - Per-server `1 Writer + N Readers` WAL connection pool + LRU prepared statement caching
/// - Strict physical file isolation per `serverID` & atomic ``wipeServer(serverID:)`` deletion of `.sqlite` / `-wal` / `-shm`
/// - Incremental `UPSERT` preserving historical conversations, paginated messages, and historical approvals
/// - Built-in SQLite FTS5 `<1ms` local search (English prefix + CJK phrase indexing)
/// - Single-DB atomic outbox (zero cross-DB `outbox_index` dependency), retry scheduling, 409 conflict & dead-letter transition, and coalesced offline `mark_read` queue
/// - Explicit WAL checkpointing & 64 MB disk quota LRU eviction
public actor SQLiteOfflineCacheStore:
    OfflineCacheStoreProtocol,
    OfflineSearchStoreProtocol,
    OfflineMaintenanceStoreProtocol {
    public typealias ClockEpochMs = @Sendable () -> Int64

    public static let defaultMaxOutboxAttempts: Int = 8
    public static let defaultMaxServerDiskBytes: Int64 = 64 * 1_024 * 1_024

    private let baseDirectory: URL
    private let clockEpochMs: ClockEpochMs
    private let maxOutboxAttempts: Int
    private let readerPoolSize: Int
    private let executorQueue: DispatchSerialQueue
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    private var indexConnection: SQLiteConnection?
    private var serverConnections: [String: SQLiteConnection] = [:]
    private var serverReaderPools: [String: SQLiteReaderPool] = [:]
    /// Fast in-memory `idempotencyKey -> cleanServerID` hint; falls back to single-DB server scan if cold.
    private var outboxServerHints: [String: String] = [:]

    public nonisolated var unownedExecutor: UnownedSerialExecutor {
        executorQueue.asUnownedSerialExecutor()
    }

    public init(
        baseDirectory: URL,
        clockEpochMs: @escaping ClockEpochMs = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        maxOutboxAttempts: Int = SQLiteOfflineCacheStore.defaultMaxOutboxAttempts,
        readerPoolSize: Int = 3
    ) {
        self.baseDirectory = baseDirectory
        self.clockEpochMs = clockEpochMs
        self.maxOutboxAttempts = max(1, maxOutboxAttempts)
        self.readerPoolSize = max(1, min(readerPoolSize, 6))
        self.executorQueue = DispatchSerialQueue(
            label: "com.fdbase.persistence.writer",
            qos: .userInitiated
        )
        let jsonEncoder = JSONEncoder()
        jsonEncoder.outputFormatting = [.sortedKeys]
        self.encoder = jsonEncoder
        self.decoder = JSONDecoder()
    }

    public static func defaultBaseDirectory() -> URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return appSupport.appendingPathComponent("FDBaseOfflineStore", isDirectory: true)
    }

    /// Returns the physical SQLite database URL for a given `serverID` (deterministic SHA-256
    /// filename preventing path traversal while strictly isolating each server on disk).
    public nonisolated func databaseFileURL(for serverID: String) throws -> URL {
        let clean = try Self.cleanServerID(serverID)
        let digest = SHA256.hash(data: Data(clean.utf8))
        let hexHash = digest.map { String(format: "%02x", $0) }.joined()
        return baseDirectory
            .appendingPathComponent("servers", isDirectory: true)
            .appendingPathComponent("server_\(hexHash).sqlite", isDirectory: false)
    }

    public nonisolated func indexDatabaseFileURL() -> URL {
        baseDirectory.appendingPathComponent("servers_index.sqlite", isDirectory: false)
    }

    /// Exposes current SQLite journal mode (e.g. `"wal"`) and `user_version` for a server DB.
    public func inspectServerDatabaseMeta(for serverID: String) throws -> (journalMode: String, userVersion: Int64) {
        let conn = try serverDatabase(for: serverID)
        let mode = (try conn.scalarString("PRAGMA journal_mode;") ?? "").lowercased()
        let version = try conn.scalarInt64("PRAGMA user_version;") ?? 0
        return (mode, version)
    }

    /// Exposes LRU prepared statement compilation & cache hit statistics for the per-server writer connection.
    public func inspectStatementCacheStats(for serverID: String) throws -> SQLiteStatementCacheStats {
        let conn = try serverDatabase(for: serverID)
        return conn.cacheStats
    }

    /// Explicitly re-runs deterministic migrations on both index & server DBs (idempotent).
    public func runMigrations(for serverID: String) throws {
        let idx = try indexDatabase()
        try DatabaseMigrator.migrateIndexDatabase(idx)
        let srv = try serverDatabase(for: serverID)
        try DatabaseMigrator.migrateServerDatabase(srv)
    }

    /// Closes all cached writer and reader SQLite connections cleanly (useful before teardown/testing).
    public func closeAll() async {
        let pools = Array(serverReaderPools.values)
        serverReaderPools.removeAll()
        for pool in pools {
            await pool.closeAll()
        }
        for (_, conn) in serverConnections {
            conn.close()
        }
        serverConnections.removeAll()
        indexConnection?.close()
        indexConnection = nil
    }

    // MARK: - WAL Checkpointing & Disk Quota Eviction

    /// Drains concurrent WAL reader handles and runs `sqlite3_wal_checkpoint_v2` (`TRUNCATE` by default)
    /// so `.sqlite-wal` shrinks back to zero bytes when entering background or reclaiming disk.
    public func checkpointWAL(for serverID: String, truncate: Bool = true) async throws {
        let clean = try Self.cleanServerID(serverID)
        if let pool = serverReaderPools.removeValue(forKey: clean) {
            await pool.closeAll()
        }
        let conn = try serverDatabase(for: clean)
        _ = try conn.checkpointWAL(truncate: truncate)
    }

    public func checkpointWAL(
        serverID: String,
        truncate: Bool = true
    ) async throws {
        try await checkpointWAL(for: serverID, truncate: truncate)
    }

    /// Enforces a per-server physical disk budget (default `64 MiB`), evicting oldest cached
    /// `messages_cache`, unpinned `conversations_cache`, and decided `approvals_cache` rows while
    /// **never** touching `outbox_mutations`, `mark_read_outbox`, `brand_cache`, or `sync_cursors`.
    @discardableResult
    public func enforceDiskQuota(
        for serverID: String,
        maxBytes: Int64 = SQLiteOfflineCacheStore.defaultMaxServerDiskBytes
    ) async throws -> DiskQuotaReport {
        let clean = try Self.cleanServerID(serverID)
        let budget = max(16_384, maxBytes)
        let dbURL = try databaseFileURL(for: clean)

        guard FileManager.default.fileExists(atPath: dbURL.path) else {
            return DiskQuotaReport(bytesBefore: 0, bytesAfter: 0)
        }

        if let pool = serverReaderPools.removeValue(forKey: clean) {
            await pool.closeAll()
        }

        let conn = try serverDatabase(for: clean)
        let bytesBefore = Self.measureDatabaseFootprintBytes(dbURL: dbURL)
        if bytesBefore <= budget {
            return DiskQuotaReport(bytesBefore: bytesBefore, bytesAfter: bytesBefore)
        }

        // Step 1: Truncate WAL frames before evicting any user cache rows
        _ = try? conn.checkpointWAL(truncate: true)
        var currentBytes = Self.measureDatabaseFootprintBytes(dbURL: dbURL)
        if currentBytes <= budget {
            return DiskQuotaReport(bytesBefore: bytesBefore, bytesAfter: currentBytes)
        }

        var evictedMessages = 0
        var evictedConversations = 0
        var evictedApprovals = 0

        // Bound full VACUUM passes to at most 2: evict in O(1)-checked batches until
        // live page usage fits under budget, then compact once (with at most one retry pass).
        for _ in 0..<2 where currentBytes > budget {
            var evictedAnyInPass = false
            for _ in 0..<16 {
                let liveBytes = Self.estimateActiveDatabaseBytes(conn: conn)
                if evictedAnyInPass && liveBytes <= budget {
                    break
                }
                let msgCount = Int(try conn.scalarInt64("SELECT COUNT(*) FROM messages_cache;") ?? 0)
                if msgCount > 0 {
                    let batch = min(msgCount, max(16, (msgCount + 1) / 2))
                    let victimIDs = try conn.query(
                        "SELECT id FROM messages_cache ORDER BY cached_at_epoch_ms ASC, sort_order ASC LIMIT ?;",
                        bindings: [.int64(Int64(batch))]
                    ) { $0.text(at: 0) }
                    if !victimIDs.isEmpty {
                        try conn.inTransaction {
                            for id in victimIDs {
                                try conn.execute("DELETE FROM messages_cache WHERE id = ?;", bindings: [.text(id)])
                                try deleteFTSRow(connection: conn, kind: .message, entityID: id)
                            }
                        }
                        evictedMessages += victimIDs.count
                        evictedAnyInPass = true
                    }
                } else {
                    let unpinnedCount = Int(
                        try conn.scalarInt64("SELECT COUNT(*) FROM conversations_cache WHERE is_pinned = 0;") ?? 0
                    )
                    if unpinnedCount > 0 {
                        let batch = min(unpinnedCount, max(16, (unpinnedCount + 1) / 2))
                        let victimIDs = try conn.query(
                            """
                            SELECT id FROM conversations_cache
                            WHERE is_pinned = 0
                            ORDER BY cached_at_epoch_ms ASC, sort_order DESC
                            LIMIT ?;
                            """,
                            bindings: [.int64(Int64(batch))]
                        ) { $0.text(at: 0) }
                        if !victimIDs.isEmpty {
                            try conn.inTransaction {
                                for id in victimIDs {
                                    try conn.execute("DELETE FROM conversations_cache WHERE id = ?;", bindings: [.text(id)])
                                    try deleteFTSRow(connection: conn, kind: .conversation, entityID: id)
                                }
                            }
                            evictedConversations += victimIDs.count
                            evictedAnyInPass = true
                        }
                    } else {
                        let decidedCount = Int(
                            try conn.scalarInt64("SELECT COUNT(*) FROM approvals_cache WHERE status != 'pending';") ?? 0
                        )
                        guard decidedCount > 0 else { break }
                        let batch = min(decidedCount, max(16, (decidedCount + 1) / 2))
                        let victimIDs = try conn.query(
                            """
                            SELECT id FROM approvals_cache
                            WHERE status != 'pending'
                            ORDER BY cached_at_epoch_ms ASC, sort_order DESC
                            LIMIT ?;
                            """,
                            bindings: [.int64(Int64(batch))]
                        ) { $0.text(at: 0) }
                        if !victimIDs.isEmpty {
                            try conn.inTransaction {
                                for id in victimIDs {
                                    try conn.execute("DELETE FROM approvals_cache WHERE id = ?;", bindings: [.text(id)])
                                    try deleteFTSRow(connection: conn, kind: .approval, entityID: id)
                                }
                            }
                            evictedApprovals += victimIDs.count
                            evictedAnyInPass = true
                        } else {
                            break
                        }
                    }
                }
            }

            guard evictedAnyInPass else { break }
            try? conn.execute("INSERT INTO offline_search_fts(offline_search_fts) VALUES('optimize');")
            conn.clearStatementCache()
            try? conn.execute("VACUUM;")
            _ = try? conn.checkpointWAL(truncate: true)
            currentBytes = Self.measureDatabaseFootprintBytes(dbURL: dbURL)
        }

        return DiskQuotaReport(
            bytesBefore: bytesBefore,
            bytesAfter: currentBytes,
            evictedMessages: evictedMessages,
            evictedConversations: evictedConversations,
            evictedApprovals: evictedApprovals
        )
    }

    @discardableResult
    public func enforceDiskQuota(
        serverID: String,
        maxBytes: Int64 = SQLiteOfflineCacheStore.defaultMaxServerDiskBytes
    ) async throws -> DiskQuotaReport {
        try await enforceDiskQuota(for: serverID, maxBytes: maxBytes)
    }

    // MARK: - Wipe / Clear

    public func clearServerCache(serverID: String) async throws {
        try await wipeServer(serverID: serverID)
    }

    /// Atomically closes the per-server reader pool & writer SQLite connection, clears hints,
    /// and deletes its physical `.sqlite`, `.sqlite-wal`, and `.sqlite-shm` files from disk.
    public func wipeServer(serverID: String) async throws {
        let clean = try Self.cleanServerID(serverID)
        if let pool = serverReaderPools.removeValue(forKey: clean) {
            await pool.closeAll()
        }
        if let openConn = serverConnections.removeValue(forKey: clean) {
            openConn.close()
        }
        outboxServerHints = outboxServerHints.filter { $0.value != clean }

        if let idx = try? indexDatabase() {
            try? idx.execute(
                "DELETE FROM outbox_index WHERE server_id = ?;",
                bindings: [.text(clean)]
            )
        }

        let dbURL = try databaseFileURL(for: clean)
        let pathsToRemove = [
            dbURL,
            URL(fileURLWithPath: dbURL.path + "-wal"),
            URL(fileURLWithPath: dbURL.path + "-shm"),
        ]
        for fileURL in pathsToRemove {
            if FileManager.default.fileExists(atPath: fileURL.path) {
                try FileManager.default.removeItem(at: fileURL)
            }
        }
    }

    // MARK: - Server Profiles (Shared Index DB)

    public func upsertServerProfile(_ profile: ServerProfile) async throws {
        let cleanID = try Self.cleanServerID(profile.id)
        let conn = try indexDatabase()
        try conn.inTransaction {
            if profile.isActive {
                try conn.execute("UPDATE server_profiles SET is_active = 0;")
            }
            try conn.execute(
                """
                INSERT INTO server_profiles (
                    id, name, base_url, spki_pin_sha256,
                    added_at_epoch_ms, last_connected_at_epoch_ms, server_version, is_active
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    base_url = excluded.base_url,
                    spki_pin_sha256 = excluded.spki_pin_sha256,
                    added_at_epoch_ms = excluded.added_at_epoch_ms,
                    last_connected_at_epoch_ms = excluded.last_connected_at_epoch_ms,
                    server_version = excluded.server_version,
                    is_active = excluded.is_active;
                """,
                bindings: [
                    .text(cleanID),
                    .text(profile.name),
                    .text(profile.baseURL),
                    profile.spkiPinSHA256.map(SQLiteBindValue.text) ?? .null,
                    .int64(profile.addedAtEpochMs),
                    profile.lastConnectedAtEpochMs.map(SQLiteBindValue.int64) ?? .null,
                    profile.serverVersion.map(SQLiteBindValue.text) ?? .null,
                    .int64(profile.isActive ? 1 : 0),
                ]
            )
        }
    }

    public func listServerProfiles() async throws -> [ServerProfile] {
        let conn = try indexDatabase()
        return try conn.query(
            """
            SELECT id, name, base_url, spki_pin_sha256,
                   added_at_epoch_ms, last_connected_at_epoch_ms, server_version, is_active
            FROM server_profiles
            ORDER BY is_active DESC, added_at_epoch_ms ASC, id ASC;
            """
        ) { row in
            ServerProfile(
                id: row.text(at: 0),
                name: row.text(at: 1),
                baseURL: row.text(at: 2),
                spkiPinSHA256: row.optionalText(at: 3),
                addedAtEpochMs: row.int64(at: 4),
                lastConnectedAtEpochMs: row.optionalInt64(at: 5),
                serverVersion: row.optionalText(at: 6),
                isActive: row.int64(at: 7) != 0
            )
        }
    }

    public func getActiveServerProfile() async throws -> ServerProfile? {
        let conn = try indexDatabase()
        let rows = try conn.query(
            """
            SELECT id, name, base_url, spki_pin_sha256,
                   added_at_epoch_ms, last_connected_at_epoch_ms, server_version, is_active
            FROM server_profiles
            WHERE is_active = 1
            LIMIT 1;
            """
        ) { row in
            ServerProfile(
                id: row.text(at: 0),
                name: row.text(at: 1),
                baseURL: row.text(at: 2),
                spkiPinSHA256: row.optionalText(at: 3),
                addedAtEpochMs: row.int64(at: 4),
                lastConnectedAtEpochMs: row.optionalInt64(at: 5),
                serverVersion: row.optionalText(at: 6),
                isActive: row.int64(at: 7) != 0
            )
        }
        return rows.first
    }

    public func setActiveServer(serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        let conn = try indexDatabase()
        try conn.inTransaction {
            try conn.execute("UPDATE server_profiles SET is_active = 0;")
            try conn.execute(
                "UPDATE server_profiles SET is_active = 1 WHERE id = ?;",
                bindings: [.text(cleanID)]
            )
        }
    }

    public func removeServerProfile(serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        try await wipeServer(serverID: cleanID)
        let conn = try indexDatabase()
        try conn.execute(
            "DELETE FROM server_profiles WHERE id = ?;",
            bindings: [.text(cleanID)]
        )
    }

    // MARK: - Sync Cursors (ETag & Last-Seq)

    public func upsertSyncCursor(
        resourceKey: String,
        etag: String?,
        lastSeq: Int64?,
        for serverID: String
    ) async throws {
        let cleanKey = resourceKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty else { return }
        let conn = try serverDatabase(for: serverID)
        let now = clockEpochMs()
        try conn.execute(
            """
            INSERT INTO sync_cursors (resource_key, etag, last_seq, updated_at_epoch_ms)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(resource_key) DO UPDATE SET
                etag = COALESCE(excluded.etag, sync_cursors.etag),
                last_seq = COALESCE(excluded.last_seq, sync_cursors.last_seq),
                updated_at_epoch_ms = excluded.updated_at_epoch_ms;
            """,
            bindings: [
                .text(cleanKey),
                etag.map(SQLiteBindValue.text) ?? .null,
                lastSeq.map(SQLiteBindValue.int64) ?? .null,
                .int64(now),
            ]
        )
    }

    public func readSyncCursor(resourceKey: String, for serverID: String) async throws -> SyncCursorRecord? {
        let cleanKey = resourceKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty else { return nil }
        let pool = try readerPool(for: serverID)
        return try await pool.read { conn in
            let rows = try conn.query(
                """
                SELECT resource_key, etag, last_seq, updated_at_epoch_ms
                FROM sync_cursors
                WHERE resource_key = ?
                LIMIT 1;
                """,
                bindings: [.text(cleanKey)]
            ) { row in
                SyncCursorRecord(
                    resourceKey: row.text(at: 0),
                    etag: row.optionalText(at: 1),
                    lastSeq: row.optionalInt64(at: 2),
                    updatedAtEpochMs: row.int64(at: 3)
                )
            }
            return rows.first
        }
    }

    // MARK: - Spaces

    public func cacheSpaces(_ spaces: [SpaceSummary], for serverID: String) async throws {
        let conn = try serverDatabase(for: serverID)
        let now = clockEpochMs()
        try conn.inTransaction {
            let incomingIDs = Set(spaces.map(\.id))
            let existingIDs = try conn.query("SELECT id FROM spaces_cache;") { $0.text(at: 0) }
            for staleID in existingIDs where !incomingIDs.contains(staleID) {
                try conn.execute("DELETE FROM spaces_cache WHERE id = ?;", bindings: [.text(staleID)])
                try deleteFTSRow(connection: conn, kind: .space, entityID: staleID)
            }

            for (idx, space) in spaces.enumerated() {
                let json = try encodeJSON(space)
                try conn.execute(
                    """
                    INSERT INTO spaces_cache (
                        id, slug, name, sort_order, payload_json, cached_at_epoch_ms
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        slug = excluded.slug,
                        name = excluded.name,
                        sort_order = excluded.sort_order,
                        payload_json = excluded.payload_json,
                        cached_at_epoch_ms = excluded.cached_at_epoch_ms;
                    """,
                    bindings: [
                        .text(space.id),
                        .text(space.slug),
                        .text(space.name),
                        .int64(Int64(idx)),
                        .text(json),
                        .int64(now),
                    ]
                )
                try upsertFTSRow(
                    connection: conn,
                    kind: .space,
                    entityID: space.id,
                    spaceSlug: space.slug,
                    title: space.name,
                    body: space.description ?? space.slug
                )
            }
        }
    }

    public func readSpaces(for serverID: String) async throws -> [SpaceSummary] {
        let pool = try readerPool(for: serverID)
        return try await pool.read { conn in
            let payloads = try conn.query(
                "SELECT payload_json FROM spaces_cache ORDER BY sort_order ASC;"
            ) { $0.text(at: 0) }
            let localDecoder = JSONDecoder()
            return try payloads.map { try localDecoder.decode(SpaceSummary.self, from: Data($0.utf8)) }
        }
    }

    // MARK: - Conversations & Messages (Incremental UPSERT + FTS5)

    public func cacheConversations(_ conversations: [ConversationSummary], for serverID: String) async throws {
        let conn = try serverDatabase(for: serverID)
        let now = clockEpochMs()
        let shiftOffset = Int64(conversations.count)
        try conn.inTransaction {
            if shiftOffset > 0 {
                // Shift previously cached conversations (e.g. from other spaces or older pages) below the fresh batch
                try conn.execute(
                    "UPDATE conversations_cache SET sort_order = sort_order + ?;",
                    bindings: [.int64(shiftOffset)]
                )
            }
            for (idx, conv) in conversations.enumerated() {
                let json = try encodeJSON(conv)
                try conn.execute(
                    """
                    INSERT INTO conversations_cache (
                        id, space_slug, is_pinned, updated_at, sort_order, payload_json, cached_at_epoch_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        space_slug = excluded.space_slug,
                        is_pinned = excluded.is_pinned,
                        updated_at = excluded.updated_at,
                        sort_order = excluded.sort_order,
                        payload_json = excluded.payload_json,
                        cached_at_epoch_ms = excluded.cached_at_epoch_ms;
                    """,
                    bindings: [
                        .text(conv.id),
                        conv.spaceSlug.map(SQLiteBindValue.text) ?? .null,
                        .int64(conv.isPinned ? 1 : 0),
                        conv.updatedAt.map(SQLiteBindValue.text) ?? .null,
                        .int64(Int64(idx)),
                        .text(json),
                        .int64(now),
                    ]
                )
                try upsertFTSRow(
                    connection: conn,
                    kind: .conversation,
                    entityID: conv.id,
                    spaceSlug: conv.spaceSlug,
                    title: conv.title,
                    body: conv.lastMessagePreview ?? ""
                )
            }
        }
    }

    public func readConversations(for serverID: String) async throws -> [ConversationSummary] {
        let pool = try readerPool(for: serverID)
        return try await pool.read { conn in
            let payloads = try conn.query(
                "SELECT payload_json FROM conversations_cache ORDER BY sort_order ASC, id ASC;"
            ) { $0.text(at: 0) }
            let localDecoder = JSONDecoder()
            return try payloads.map { try localDecoder.decode(ConversationSummary.self, from: Data($0.utf8)) }
        }
    }

    /// Incrementally upserts `messages` into `messages_cache` without destroying prior paginated
    /// history for `conversationID`, maintaining deterministic `seq` / `sort_order` ordering and FTS5 index.
    public func cacheMessages(
        _ messages: [ChatMessage],
        conversationID: String,
        for serverID: String
    ) async throws {
        guard !messages.isEmpty else { return }
        let conn = try serverDatabase(for: serverID)
        let now = clockEpochMs()
        try conn.inTransaction {
            let baseSort = (try conn.scalarInt64(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM messages_cache WHERE conversation_id = ?;",
                bindings: [.text(conversationID)]
            ) ?? 0)

            for (idx, msg) in messages.enumerated() {
                let json = try encodeJSON(msg)
                let computedSort = msg.seq ?? (baseSort + Int64(idx))
                try conn.execute(
                    """
                    INSERT INTO messages_cache (
                        id, conversation_id, seq, sort_order, payload_json, cached_at_epoch_ms
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        conversation_id = excluded.conversation_id,
                        seq = COALESCE(excluded.seq, messages_cache.seq),
                        sort_order = CASE
                            WHEN excluded.seq IS NOT NULL THEN excluded.seq
                            ELSE messages_cache.sort_order
                        END,
                        payload_json = excluded.payload_json,
                        cached_at_epoch_ms = excluded.cached_at_epoch_ms;
                    """,
                    bindings: [
                        .text(msg.id),
                        .text(conversationID),
                        msg.seq.map(SQLiteBindValue.int64) ?? .null,
                        .int64(computedSort),
                        .text(json),
                        .int64(now),
                    ]
                )
                try upsertFTSRow(
                    connection: conn,
                    kind: .message,
                    entityID: msg.id,
                    spaceSlug: conversationID,
                    title: msg.role.rawValue,
                    body: msg.content
                )
            }
        }
    }

    public func readMessages(conversationID: String, for serverID: String) async throws -> [ChatMessage] {
        let pool = try readerPool(for: serverID)
        return try await pool.read { conn in
            let payloads = try conn.query(
                """
                SELECT payload_json FROM messages_cache
                WHERE conversation_id = ?
                ORDER BY CASE WHEN seq IS NOT NULL THEN 0 ELSE 1 END ASC,
                         seq ASC,
                         sort_order ASC,
                         id ASC;
                """,
                bindings: [.text(conversationID)]
            ) { $0.text(at: 0) }
            let localDecoder = JSONDecoder()
            return try payloads.map { try localDecoder.decode(ChatMessage.self, from: Data($0.utf8)) }
        }
    }

    // MARK: - Approvals

    public func cacheApprovals(_ approvals: [ApprovalItem], for serverID: String) async throws {
        let conn = try serverDatabase(for: serverID)
        let now = clockEpochMs()
        let shiftOffset = Int64(max(1, approvals.count))
        let isPendingOnlySnapshot = approvals.allSatisfy { $0.status == .pending }

        try conn.inTransaction {
            if isPendingOnlySnapshot {
                // Reconcile pending items against the fresh pending snapshot while preserving decided history
                let incomingPendingIDs = Set(approvals.map(\.id))
                let cachedPendingIDs = try conn.query(
                    "SELECT id FROM approvals_cache WHERE status = 'pending';"
                ) { $0.text(at: 0) }
                for staleID in cachedPendingIDs where !incomingPendingIDs.contains(staleID) {
                    try conn.execute("DELETE FROM approvals_cache WHERE id = ?;", bindings: [.text(staleID)])
                    try deleteFTSRow(connection: conn, kind: .approval, entityID: staleID)
                }
            }

            try conn.execute(
                "UPDATE approvals_cache SET sort_order = sort_order + ?;",
                bindings: [.int64(shiftOffset)]
            )

            for (idx, item) in approvals.enumerated() {
                let json = try encodeJSON(item)
                try conn.execute(
                    """
                    INSERT INTO approvals_cache (
                        id, status, sort_order, payload_json, cached_at_epoch_ms
                    ) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        status = excluded.status,
                        sort_order = excluded.sort_order,
                        payload_json = excluded.payload_json,
                        cached_at_epoch_ms = excluded.cached_at_epoch_ms;
                    """,
                    bindings: [
                        .text(item.id),
                        .text(item.status.rawValue),
                        .int64(Int64(idx)),
                        .text(json),
                        .int64(now),
                    ]
                )
                try upsertFTSRow(
                    connection: conn,
                    kind: .approval,
                    entityID: item.id,
                    spaceSlug: item.spaceSlug,
                    title: item.title,
                    body: item.contextSummary
                )
            }
        }
    }

    public func readApprovals(for serverID: String) async throws -> [ApprovalItem] {
        let pool = try readerPool(for: serverID)
        return try await pool.read { conn in
            let payloads = try conn.query(
                "SELECT payload_json FROM approvals_cache ORDER BY sort_order ASC, id ASC;"
            ) { $0.text(at: 0) }
            let localDecoder = JSONDecoder()
            return try payloads.map { try localDecoder.decode(ApprovalItem.self, from: Data($0.utf8)) }
        }
    }

    // MARK: - Sub-Millisecond Offline FTS5 Search

    /// Queries the per-server SQLite FTS5 inverted index on the concurrent read-only WAL pool.
    public func searchOffline(
        serverID: String,
        query: String,
        limit: Int = 20
    ) async throws -> [OfflineSearchHit] {
        try await searchOffline(for: serverID, query: query, spaceSlug: nil, limit: limit)
    }

    public func searchOffline(
        for serverID: String,
        query: String,
        spaceSlug: String? = nil,
        limit: Int = 20
    ) async throws -> [OfflineSearchHit] {
        guard let matchExpr = OfflineFTS5Tokenizer.compileMatchExpression(query) else {
            return []
        }
        let clampedLimit = Int64(max(1, min(limit, 100)))
        let cleanSpace = spaceSlug?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pool = try readerPool(for: serverID)

        return try await pool.read { conn in
            if let cleanSpace, !cleanSpace.isEmpty {
                return try conn.query(
                    """
                    SELECT entity_kind, entity_id, space_slug, raw_title, raw_body,
                           bm25(offline_search_fts, 0.0, 0.0, 0.0, 0.0, 0.0, 5.0, 1.0) AS rank_score
                    FROM offline_search_fts
                    WHERE offline_search_fts MATCH ? AND space_slug = ?
                    ORDER BY rank_score ASC
                    LIMIT ?;
                    """,
                    bindings: [.text(matchExpr), .text(cleanSpace), .int64(clampedLimit)]
                ) { row in
                    Self.mapSearchHitRow(row)
                }.compactMap { $0 }
            }

            return try conn.query(
                """
                SELECT entity_kind, entity_id, space_slug, raw_title, raw_body,
                       bm25(offline_search_fts, 0.0, 0.0, 0.0, 0.0, 0.0, 5.0, 1.0) AS rank_score
                FROM offline_search_fts
                WHERE offline_search_fts MATCH ?
                ORDER BY rank_score ASC
                LIMIT ?;
                """,
                bindings: [.text(matchExpr), .int64(clampedLimit)]
            ) { row in
                Self.mapSearchHitRow(row)
            }.compactMap { $0 }
        }
    }

    // MARK: - Brand

    public func cacheBrand(_ brand: BrandConfig, etag: String?, for serverID: String) async throws {
        let cleanID = try Self.cleanServerID(serverID)
        let conn = try serverDatabase(for: cleanID)
        let json = try encodeJSON(brand)
        let now = clockEpochMs()
        try conn.execute(
            """
            INSERT INTO brand_cache (
                server_id, payload_json, etag, cached_at_epoch_ms
            ) VALUES (?, ?, ?, ?)
            ON CONFLICT(server_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                etag = COALESCE(excluded.etag, brand_cache.etag),
                cached_at_epoch_ms = excluded.cached_at_epoch_ms;
            """,
            bindings: [
                .text(cleanID),
                .text(json),
                etag.map(SQLiteBindValue.text) ?? .null,
                .int64(now),
            ]
        )
    }

    public func readBrand(for serverID: String) async throws -> BrandConfig? {
        let cleanID = try Self.cleanServerID(serverID)
        let pool = try readerPool(for: cleanID)
        return try await pool.read { conn in
            let payloads = try conn.query(
                "SELECT payload_json FROM brand_cache WHERE server_id = ? LIMIT 1;",
                bindings: [.text(cleanID)]
            ) { $0.text(at: 0) }
            guard let first = payloads.first else { return nil }
            return try JSONDecoder().decode(BrandConfig.self, from: Data(first.utf8))
        }
    }

    // MARK: - Single-DB Atomic Guarded Outbox & Coalesced Mark-Read Queue

    /// Fail-closed entry point accepting a raw wire mutation type string; rejects forbidden
    /// high-risk intents (`approval_decide`, `delete_resource`, `permission_change`) and any
    /// unknown type before touching SQLite.
    public func enqueueRawOutboxMutation(
        idempotencyKey: String,
        serverID: String,
        rawMutationType: String,
        payloadJSON: String,
        createdAtEpochMs: Int64
    ) async throws {
        let intent = try OutboxGuard.requireAllowed(rawType: rawMutationType)
        _ = try OutboxGuard.requireValidUUIDKey(idempotencyKey)
        let mapped: OutboxMutationType
        switch intent {
        case .sendChatDraft:
            mapped = .chatMessageDraft
        case .draftNote:
            mapped = .noteDraft
        case .commentDraft:
            mapped = .commentDraft
        case .meetingAudioChunk:
            mapped = .meetingAudioChunk
        case .markRead, .approvalDecide, .deleteResource, .permissionChange:
            // Fail-closed: never silently coerce an unmapped intent into another OutboxMutationType
            throw OutboxGuardError.forbiddenMutationType(rawMutationType)
        }
        try await enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: idempotencyKey,
                serverID: serverID,
                mutationType: mapped,
                payloadJSON: payloadJSON,
                createdAtEpochMs: createdAtEpochMs
            )
        )
    }

    /// Enqueues a safe low-risk mutation atomically inside the single per-server SQLite database
    /// (zero non-atomic cross-DB `outbox_index` dependency).
    public func enqueueOutboxMutation(_ mutation: OutboxMutation) async throws {
        try OutboxGuard.validate(mutation)
        let cleanServer = try Self.cleanServerID(mutation.serverID)
        let cleanKey = mutation.idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let now = clockEpochMs()

        let conn = try serverDatabase(for: cleanServer)
        try conn.execute(
            """
            INSERT INTO outbox_mutations (
                idempotency_key, server_id, mutation_type, payload_json,
                created_at_epoch_ms, attempt_count, last_error,
                status, next_attempt_at_epoch_ms, updated_at_epoch_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)
            ON CONFLICT(idempotency_key) DO UPDATE SET
                mutation_type = excluded.mutation_type,
                payload_json = excluded.payload_json,
                created_at_epoch_ms = excluded.created_at_epoch_ms,
                attempt_count = excluded.attempt_count,
                last_error = excluded.last_error,
                status = CASE
                    WHEN excluded.attempt_count = 0 THEN 'pending'
                    ELSE outbox_mutations.status
                END,
                updated_at_epoch_ms = excluded.updated_at_epoch_ms;
            """,
            bindings: [
                .text(cleanKey),
                .text(cleanServer),
                .text(mutation.mutationType.rawValue),
                .text(mutation.payloadJSON),
                .int64(mutation.createdAtEpochMs),
                .int64(Int64(mutation.attemptCount)),
                mutation.lastError.map(SQLiteBindValue.text) ?? .null,
                .int64(now),
            ]
        )
        outboxServerHints[cleanKey] = cleanServer
    }

    public func listPendingOutboxMutations(for serverID: String) async throws -> [OutboxMutation] {
        let records = try await listOutboxMutationRecords(for: serverID)
        return records
            .filter { $0.status == .pending || $0.status == .inFlight }
            .map(\.mutation)
    }

    /// Returns pending mutations whose exponential retry window (`next_attempt_at_epoch_ms`) is due.
    public func listReadyOutboxMutations(
        for serverID: String,
        nowEpochMs: Int64? = nil
    ) async throws -> [OutboxMutation] {
        let effectiveNow = nowEpochMs ?? clockEpochMs()
        let records = try await listOutboxMutationRecords(for: serverID, status: .pending)
        return records
            .filter { $0.nextAttemptAtEpochMs <= effectiveNow }
            .map(\.mutation)
    }

    /// Lists full outbox records (including `dead_letter` and `conflict_409` entries for UI inspection/recovery).
    public func listOutboxMutationRecords(
        for serverID: String,
        status: OutboxMutationStatus? = nil
    ) async throws -> [OutboxMutationRecord] {
        let cleanServer = try Self.cleanServerID(serverID)
        let conn = try serverDatabase(for: cleanServer)
        let rows: [OutboxMutationRecord?]
        if let status {
            rows = try conn.query(
                """
                SELECT idempotency_key, server_id, mutation_type, payload_json,
                       created_at_epoch_ms, attempt_count, last_error,
                       status, next_attempt_at_epoch_ms, updated_at_epoch_ms
                FROM outbox_mutations
                WHERE status = ?
                ORDER BY created_at_epoch_ms ASC;
                """,
                bindings: [.text(status.rawValue)]
            ) { row in
                Self.mapOutboxRecordRow(row)
            }
        } else {
            rows = try conn.query(
                """
                SELECT idempotency_key, server_id, mutation_type, payload_json,
                       created_at_epoch_ms, attempt_count, last_error,
                       status, next_attempt_at_epoch_ms, updated_at_epoch_ms
                FROM outbox_mutations
                ORDER BY created_at_epoch_ms ASC;
                """
            ) { row in
                Self.mapOutboxRecordRow(row)
            }
        }
        let valid = rows.compactMap { $0 }
        for rec in valid {
            outboxServerHints[rec.mutation.idempotencyKey] = cleanServer
        }
        return valid
    }

    /// Records a failed replay attempt, schedules exponential backoff (`1s -> 2s -> ... -> 300s`),
    /// and transitions poison mutations to `dead_letter` once `attempt_count >= maxOutboxAttempts`.
    public func recordOutboxFailure(idempotencyKey: String, lastError: String?) async throws {
        try await recordOutboxFailure(idempotencyKey: idempotencyKey, serverID: nil, lastError: lastError)
    }

    public func recordOutboxFailure(
        idempotencyKey: String,
        serverID: String?,
        lastError: String?
    ) async throws {
        let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty else { return }
        guard let conn = try resolveOutboxConnection(forKey: cleanKey, explicitServerID: serverID) else {
            return
        }
        guard let currentAttempts = try conn.scalarInt64(
            "SELECT attempt_count FROM outbox_mutations WHERE idempotency_key = ? LIMIT 1;",
            bindings: [.text(cleanKey)]
        ) else {
            return
        }

        let nextAttempts = currentAttempts + 1
        let now = clockEpochMs()
        let nextStatus: OutboxMutationStatus = Int(nextAttempts) >= maxOutboxAttempts ? .deadLetter : .pending
        let shift = min(max(Int(nextAttempts) - 1, 0), 8)
        let backoffMs = min(Int64(300_000), Int64(1_000) * (Int64(1) << Int64(shift)))
        let nextAttemptAt = nextStatus == .deadLetter ? Int64.max : (now + backoffMs)

        try conn.execute(
            """
            UPDATE outbox_mutations
            SET attempt_count = ?,
                last_error = ?,
                status = ?,
                next_attempt_at_epoch_ms = ?,
                updated_at_epoch_ms = ?
            WHERE idempotency_key = ?;
            """,
            bindings: [
                .int64(nextAttempts),
                lastError.map(SQLiteBindValue.text) ?? .null,
                .text(nextStatus.rawValue),
                .int64(nextAttemptAt),
                .int64(now),
                .text(cleanKey),
            ]
        )
    }

    /// Quarantines an outbox mutation that received a deterministic `HTTP 409 Conflict` so the user
    /// can inspect/resolve the conflict instead of infinite-retrying or silently dropping the draft.
    public func markOutboxConflict(
        idempotencyKey: String,
        serverID: String? = nil,
        detail: String
    ) async throws {
        let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty else { return }
        guard let conn = try resolveOutboxConnection(forKey: cleanKey, explicitServerID: serverID) else {
            return
        }
        let now = clockEpochMs()
        try conn.execute(
            """
            UPDATE outbox_mutations
            SET status = 'conflict_409',
                last_error = ?,
                updated_at_epoch_ms = ?
            WHERE idempotency_key = ?;
            """,
            bindings: [
                .text(detail),
                .int64(now),
                .text(cleanKey),
            ]
        )
    }

    public func removeOutboxMutation(idempotencyKey: String) async throws {
        try await removeOutboxMutation(idempotencyKey: idempotencyKey, serverID: nil)
    }

    public func removeOutboxMutation(idempotencyKey: String, serverID: String?) async throws {
        let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty else { return }
        if let conn = try resolveOutboxConnection(forKey: cleanKey, explicitServerID: serverID) {
            try conn.execute(
                "DELETE FROM outbox_mutations WHERE idempotency_key = ?;",
                bindings: [.text(cleanKey)]
            )
        }
        outboxServerHints.removeValue(forKey: cleanKey)
    }

    // MARK: - Coalesced Offline Mark-Read Outbox

    /// Enqueues an offline `mark_read` cursor mutation, monotonically coalescing `last_read_seq`
    /// per `conversationID` so repeated reads while offline collapse to a single replay request.
    public func enqueueMarkReadOutbox(
        idempotencyKey: String,
        serverID: String,
        conversationID: String,
        lastReadSeq: Int64,
        createdAtEpochMs: Int64? = nil
    ) async throws {
        try OutboxGuard.requireAllowed(.markRead)
        let cleanKey = try OutboxGuard.requireValidUUIDKey(idempotencyKey)
        let cleanServer = try Self.cleanServerID(serverID)
        let cleanConv = conversationID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanConv.isEmpty, lastReadSeq >= 0 else { return }

        let conn = try serverDatabase(for: cleanServer)
        let ts = createdAtEpochMs ?? clockEpochMs()
        try conn.execute(
            """
            INSERT INTO mark_read_outbox (
                idempotency_key, conversation_id, last_read_seq, created_at_epoch_ms, attempt_count, last_error
            ) VALUES (?, ?, ?, ?, 0, NULL)
            ON CONFLICT(conversation_id) DO UPDATE SET
                idempotency_key = CASE
                    WHEN excluded.last_read_seq >= mark_read_outbox.last_read_seq THEN excluded.idempotency_key
                    ELSE mark_read_outbox.idempotency_key
                END,
                last_read_seq = MAX(mark_read_outbox.last_read_seq, excluded.last_read_seq),
                created_at_epoch_ms = excluded.created_at_epoch_ms;
            """,
            bindings: [
                .text(cleanKey),
                .text(cleanConv),
                .int64(lastReadSeq),
                .int64(ts),
            ]
        )
    }

    public func listPendingMarkReadOutbox(for serverID: String) async throws -> [PendingMarkReadMutation] {
        let cleanServer = try Self.cleanServerID(serverID)
        let conn = try serverDatabase(for: cleanServer)
        return try conn.query(
            """
            SELECT idempotency_key, conversation_id, last_read_seq, created_at_epoch_ms, attempt_count, last_error
            FROM mark_read_outbox
            ORDER BY created_at_epoch_ms ASC;
            """
        ) { row in
            PendingMarkReadMutation(
                idempotencyKey: row.text(at: 0),
                serverID: cleanServer,
                conversationID: row.text(at: 1),
                lastReadSeq: row.int64(at: 2),
                createdAtEpochMs: row.int64(at: 3),
                attemptCount: Int(row.int64(at: 4)),
                lastError: row.optionalText(at: 5)
            )
        }
    }

    public func removeMarkReadOutbox(conversationID: String, for serverID: String) async throws {
        let cleanServer = try Self.cleanServerID(serverID)
        let cleanConv = conversationID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanConv.isEmpty else { return }
        let conn = try serverDatabase(for: cleanServer)
        try conn.execute(
            "DELETE FROM mark_read_outbox WHERE conversation_id = ?;",
            bindings: [.text(cleanConv)]
        )
    }

    // MARK: - Private Connection, Pool & FTS Helpers

    private func indexDatabase() throws -> SQLiteConnection {
        if let existing = indexConnection {
            return existing
        }
        let conn = try SQLiteConnection(fileURL: indexDatabaseFileURL(), mode: .readWriteCreate)
        try DatabaseMigrator.migrateIndexDatabase(conn)
        indexConnection = conn
        return conn
    }

    private func serverDatabase(for serverID: String) throws -> SQLiteConnection {
        let clean = try Self.cleanServerID(serverID)
        if let existing = serverConnections[clean] {
            return existing
        }
        let conn = try SQLiteConnection(fileURL: try databaseFileURL(for: clean), mode: .readWriteCreate)
        try DatabaseMigrator.migrateServerDatabase(conn)
        serverConnections[clean] = conn
        return conn
    }

    private func readerPool(for serverID: String) throws -> SQLiteReaderPool {
        let clean = try Self.cleanServerID(serverID)
        // Ensure database exists and schema migrations have run on the writer connection first
        _ = try serverDatabase(for: clean)
        if let existing = serverReaderPools[clean] {
            return existing
        }
        let pool = SQLiteReaderPool(fileURL: try databaseFileURL(for: clean), readerCount: readerPoolSize)
        serverReaderPools[clean] = pool
        return pool
    }

    /// Resolves the per-server SQLite connection owning `idempotencyKey` without relying on a
    /// non-atomic secondary index DB: checks explicit `serverID`, in-memory hint, open server
    /// connections, registered `server_profiles`, and any `servers/server_*.sqlite` files on disk.
    private func resolveOutboxConnection(
        forKey key: String,
        explicitServerID: String?
    ) throws -> SQLiteConnection? {
        if let explicitServerID,
           let clean = try? Self.cleanServerID(explicitServerID) {
            let conn = try serverDatabase(for: clean)
            if try containsOutboxKey(key, in: conn) {
                outboxServerHints[key] = clean
                return conn
            }
        }

        if let hintedServer = outboxServerHints[key],
           let conn = try? serverDatabase(for: hintedServer),
           try containsOutboxKey(key, in: conn) {
            return conn
        }

        for (serverID, conn) in serverConnections {
            if try containsOutboxKey(key, in: conn) {
                outboxServerHints[key] = serverID
                return conn
            }
        }

        if let idx = try? indexDatabase() {
            let profileIDs = (try? idx.query("SELECT id FROM server_profiles;") { $0.text(at: 0) }) ?? []
            for serverID in profileIDs where serverConnections[serverID] == nil {
                let dbURL = try databaseFileURL(for: serverID)
                guard FileManager.default.fileExists(atPath: dbURL.path) else { continue }
                let conn = try serverDatabase(for: serverID)
                if try containsOutboxKey(key, in: conn) {
                    outboxServerHints[key] = serverID
                    return conn
                }
            }
        }

        // Final cold-boot fallback: scan any physical `servers/server_*.sqlite` files on disk
        let serversDir = baseDirectory.appendingPathComponent("servers", isDirectory: true)
        if let urls = try? FileManager.default.contentsOfDirectory(
            at: serversDir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) {
            let openPaths = Set(serverConnections.values.map { $0.fileURL.path })
            for url in urls where url.pathExtension == "sqlite" && !openPaths.contains(url.path) {
                if let tempConn = try? SQLiteConnection(fileURL: url, mode: .readWriteCreate) {
                    try? DatabaseMigrator.migrateServerDatabase(tempConn)
                    if let ownerServerID = try? tempConn.scalarString(
                        "SELECT server_id FROM outbox_mutations WHERE idempotency_key = ? LIMIT 1;",
                        bindings: [.text(key)]
                    ), !ownerServerID.isEmpty {
                        serverConnections[ownerServerID] = tempConn
                        outboxServerHints[key] = ownerServerID
                        return tempConn
                    }
                    tempConn.close()
                }
            }
        }

        return nil
    }

    private func containsOutboxKey(_ key: String, in conn: SQLiteConnection) throws -> Bool {
        let found = try conn.scalarInt64(
            "SELECT 1 FROM outbox_mutations WHERE idempotency_key = ? LIMIT 1;",
            bindings: [.text(key)]
        )
        return found != nil
    }

    private func upsertFTSRow(
        connection: SQLiteConnection,
        kind: OfflineSearchEntityKind,
        entityID: String,
        spaceSlug: String?,
        title: String,
        body: String
    ) throws {
        try deleteFTSRow(connection: connection, kind: kind, entityID: entityID)
        try DatabaseMigrator.insertFTSRow(
            connection: connection,
            kind: kind,
            entityID: entityID,
            spaceSlug: spaceSlug,
            title: title,
            body: body
        )
    }

    private func deleteFTSRow(
        connection: SQLiteConnection,
        kind: OfflineSearchEntityKind,
        entityID: String
    ) throws {
        if let ftsRowID = try connection.scalarInt64(
            "SELECT fts_rowid FROM fts_doc_map WHERE entity_kind = ? AND entity_id = ? LIMIT 1;",
            bindings: [.text(kind.rawValue), .text(entityID)]
        ) {
            try connection.execute(
                "DELETE FROM offline_search_fts WHERE rowid = ?;",
                bindings: [.int64(ftsRowID)]
            )
            try connection.execute(
                "DELETE FROM fts_doc_map WHERE entity_kind = ? AND entity_id = ?;",
                bindings: [.text(kind.rawValue), .text(entityID)]
            )
        }
    }

    private static func estimateActiveDatabaseBytes(conn: SQLiteConnection) -> Int64 {
        let pageSize = (try? conn.scalarInt64("PRAGMA page_size;")) ?? 4_096
        let pageCount = (try? conn.scalarInt64("PRAGMA page_count;")) ?? 0
        let freelistCount = (try? conn.scalarInt64("PRAGMA freelist_count;")) ?? 0
        return max(0, pageCount - freelistCount) * pageSize
    }

    private static func mapOutboxRecordRow(_ row: SQLiteRow) -> OutboxMutationRecord? {
        let rawType = row.text(at: 2)
        guard OutboxGuard.isAllowed(rawType: rawType),
              let mutationType = OutboxMutationType(rawValue: rawType) else {
            return nil
        }
        let mutation = OutboxMutation(
            idempotencyKey: row.text(at: 0),
            serverID: row.text(at: 1),
            mutationType: mutationType,
            payloadJSON: row.text(at: 3),
            createdAtEpochMs: row.int64(at: 4),
            attemptCount: Int(row.int64(at: 5)),
            lastError: row.optionalText(at: 6)
        )
        let status = OutboxMutationStatus(rawValue: row.text(at: 7)) ?? .pending
        return OutboxMutationRecord(
            mutation: mutation,
            status: status,
            nextAttemptAtEpochMs: row.int64(at: 8),
            updatedAtEpochMs: row.int64(at: 9)
        )
    }

    private static func mapSearchHitRow(_ row: SQLiteRow) -> OfflineSearchHit? {
        guard let kind = OfflineSearchEntityKind(rawValue: row.text(at: 0)) else {
            return nil
        }
        let entityID = row.text(at: 1)
        let spaceSlug = row.optionalText(at: 2)
        let rawTitle = row.text(at: 3)
        let rawBody = row.text(at: 4)
        let bm25Score = row.double(at: 5)
        let snippet = rawBody.count > 180 ? String(rawBody.prefix(180)) + "…" : rawBody
        return OfflineSearchHit(
            entityKind: kind,
            entityID: entityID,
            spaceSlug: spaceSlug,
            title: rawTitle,
            snippet: snippet,
            score: -bm25Score
        )
    }

    private static func measureDatabaseFootprintBytes(dbURL: URL) -> Int64 {
        let candidates = [
            dbURL,
            URL(fileURLWithPath: dbURL.path + "-wal"),
            URL(fileURLWithPath: dbURL.path + "-shm"),
        ]
        var total: Int64 = 0
        for url in candidates {
            if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
               let size = (attrs[.size] as? NSNumber)?.int64Value {
                total += size
            }
        }
        return total
    }

    private static func cleanServerID(_ serverID: String) throws -> String {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw SQLiteStoreError.invalidServerID
        }
        return trimmed
    }

    private func encodeJSON<T: Encodable>(_ value: T) throws -> String {
        let data = try encoder.encode(value)
        return String(decoding: data, as: UTF8.self)
    }
}
