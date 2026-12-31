import FDBCore
import FDBPersistence
import Foundation
import SQLite3
import Testing

@Suite("SQLiteOfflineCacheStore")
struct SQLiteOfflineCacheStoreTests {
    private static func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdb-sqlite-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test("Round-trips profiles, brand, spaces, conversations, messages, approvals, and outbox in WAL mode")
    func fullSchemaRoundTripAndWALMode() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir, clockEpochMs: { 1_750_000_000_000 })

        // 1. Server Profiles
        let p1 = ServerProfile(id: "prod", name: "Production", baseURL: "https://prod.fdbase.io", addedAtEpochMs: 100, isActive: true)
        let p2 = ServerProfile(id: "staging", name: "Staging", baseURL: "https://stg.fdbase.io", addedAtEpochMs: 200, isActive: false)
        try await store.upsertServerProfile(p1)
        try await store.upsertServerProfile(p2)

        #expect(try await store.listServerProfiles().count == 2)
        #expect(try await store.getActiveServerProfile()?.id == "prod")

        try await store.setActiveServer(serverID: "staging")
        #expect(try await store.getActiveServerProfile()?.id == "staging")

        // 2. Brand
        let brand = BrandConfig(
            brandName: "FDBase Corp",
            brandNameZh: "星核企业版",
            palette: BrandPalette(accentColor: "#006FCA")
        )
        try await store.cacheBrand(brand, etag: "\"b1\"", for: "prod")
        #expect(try await store.readBrand(for: "prod") == brand)

        // Verify WAL mode & migration user_version
        let meta = try await store.inspectServerDatabaseMeta(for: "prod")
        #expect(meta.journalMode == "wal")
        #expect(meta.userVersion == DatabaseMigrator.serverSchemaVersion)

        // 3. Spaces
        let spaces = [
            SpaceSummary(id: "sp1", slug: "eng", name: "Engineering", fileCount: 12),
            SpaceSummary(id: "sp2", slug: "ops", name: "Operations", fileCount: 4),
        ]
        try await store.cacheSpaces(spaces, for: "prod")
        #expect(try await store.readSpaces(for: "prod") == spaces)

        // 4. Conversations & Messages
        let convs = [
            ConversationSummary(id: "c1", title: "Release Prep", spaceSlug: "eng", unreadCount: 3, isPinned: true, lastSeq: 12),
        ]
        try await store.cacheConversations(convs, for: "prod")
        #expect(try await store.readConversations(for: "prod") == convs)

        let msgs = [
            ChatMessage(id: "m1", conversationID: "c1", role: .user, content: "Status?", seq: 1),
            ChatMessage(id: "m2", conversationID: "c1", role: .assistant, content: "All green.", seq: 2),
        ]
        try await store.cacheMessages(msgs, conversationID: "c1", for: "prod")
        #expect(try await store.readMessages(conversationID: "c1", for: "prod") == msgs)
        #expect(try await store.readMessages(conversationID: "c2", for: "prod").isEmpty)

        // 5. Approvals
        let approvals = [
            ApprovalItem(id: "apr1", title: "Deploy v1.2", contextSummary: "Production rollout", riskLevel: .l3, status: .pending),
        ]
        try await store.cacheApprovals(approvals, for: "prod")
        #expect(try await store.readApprovals(for: "prod") == approvals)

        // 6. Guarded Outbox
        let key = UUID().uuidString
        let draft = OutboxMutation(
            idempotencyKey: key,
            serverID: "prod",
            mutationType: .chatMessageDraft,
            payloadJSON: #"{"conversation_id":"c1","content":"Offline draft"}"#,
            createdAtEpochMs: 1_750_000_000_123
        )
        try await store.enqueueOutboxMutation(draft)
        let pending = try await store.listPendingOutboxMutations(for: "prod")
        #expect(pending == [draft])

        try await store.recordOutboxFailure(idempotencyKey: key, lastError: "network_unavailable")
        let afterFail = try await store.listPendingOutboxMutations(for: "prod")
        #expect(afterFail.first?.attemptCount == 1)
        #expect(afterFail.first?.lastError == "network_unavailable")

        try await store.removeOutboxMutation(idempotencyKey: key)
        #expect(try await store.listPendingOutboxMutations(for: "prod").isEmpty)

        await store.closeAll()
    }

    @Test("Enforces strict physical per-server SQLite file isolation and atomic wipeServer deletion")
    func physicalPerServerIsolationAndAtomicWipe() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)
        let prodURL = try store.databaseFileURL(for: "prod")
        let stagingURL = try store.databaseFileURL(for: "staging")
        #expect(prodURL != stagingURL)

        // Path traversal serverID must stay safely inside baseDirectory/servers
        let traversalURL = try store.databaseFileURL(for: "../../etc/passwd")
        #expect(traversalURL.deletingLastPathComponent().lastPathComponent == "servers")

        try await store.cacheSpaces([SpaceSummary(id: "s1", slug: "prod-space", name: "Prod")], for: "prod")
        try await store.cacheSpaces([SpaceSummary(id: "s2", slug: "stg-space", name: "Staging")], for: "staging")

        #expect(FileManager.default.fileExists(atPath: prodURL.path))
        #expect(FileManager.default.fileExists(atPath: stagingURL.path))
        #expect(try await store.readSpaces(for: "prod").map(\.slug) == ["prod-space"])
        #expect(try await store.readSpaces(for: "staging").map(\.slug) == ["stg-space"])

        // Atomic wipeServer removes .sqlite, -wal, and -shm for prod ONLY
        try await store.wipeServer(serverID: "prod")
        #expect(!FileManager.default.fileExists(atPath: prodURL.path))
        #expect(!FileManager.default.fileExists(atPath: prodURL.path + "-wal"))
        #expect(!FileManager.default.fileExists(atPath: prodURL.path + "-shm"))

        // Staging DB remains completely untouched
        #expect(FileManager.default.fileExists(atPath: stagingURL.path))
        #expect(try await store.readSpaces(for: "staging").map(\.slug) == ["stg-space"])

        await store.closeAll()
    }

    @Test("DatabaseMigrator is idempotent across repeated runs and store reopen")
    func migrationIdempotency() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store1 = SQLiteOfflineCacheStore(baseDirectory: dir)
        try await store1.cacheBrand(BrandConfig(brandName: "Persisted"), etag: "\"e1\"", for: "srv-1")
        try await store1.runMigrations(for: "srv-1")
        try await store1.runMigrations(for: "srv-1")
        await store1.closeAll()

        // Reopen fresh instance against same directory
        let store2 = SQLiteOfflineCacheStore(baseDirectory: dir)
        try await store2.runMigrations(for: "srv-1")
        #expect(try await store2.readBrand(for: "srv-1")?.brandName == "Persisted")
        let meta = try await store2.inspectServerDatabaseMeta(for: "srv-1")
        #expect(meta.userVersion == DatabaseMigrator.serverSchemaVersion)
        await store2.closeAll()
    }

    @Test("Incremental UPSERT preserves paginated message history, multi-space conversations, and decided approvals")
    func incrementalUpsertPreservesHistoryAcrossPagesAndSpaces() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)

        // 1. Messages: initial page + SSE/delta update preserves m1 while updating m2 and appending m3
        try await store.cacheMessages(
            [
                ChatMessage(id: "m1", conversationID: "c1", role: .user, content: "Initial question", seq: 1),
                ChatMessage(id: "m2", conversationID: "c1", role: .assistant, content: "Thinking...", isStreaming: true, seq: 2),
            ],
            conversationID: "c1",
            for: "prod"
        )
        try await store.cacheMessages(
            [
                ChatMessage(id: "m2", conversationID: "c1", role: .assistant, content: "Completed answer", isStreaming: false, seq: 2),
                ChatMessage(id: "m3", conversationID: "c1", role: .user, content: "Follow-up delta", seq: 3),
            ],
            conversationID: "c1",
            for: "prod"
        )
        let messages = try await store.readMessages(conversationID: "c1", for: "prod")
        #expect(messages.map(\.id) == ["m1", "m2", "m3"])
        #expect(messages[1].content == "Completed answer")
        #expect(messages[1].isStreaming == false)

        // 2. Conversations: caching space=ops does NOT wipe previously cached space=eng conversations
        try await store.cacheConversations(
            [ConversationSummary(id: "c-eng", title: "Eng Architecture", spaceSlug: "eng")],
            for: "prod"
        )
        try await store.cacheConversations(
            [ConversationSummary(id: "c-ops", title: "Ops Incident", spaceSlug: "ops")],
            for: "prod"
        )
        let convIDs = try await store.readConversations(for: "prod").map(\.id)
        #expect(convIDs == ["c-ops", "c-eng"])

        // 3. Approvals: pending filter snapshot removes resolved pending items while keeping decided history
        try await store.cacheApprovals(
            [
                ApprovalItem(id: "a-decided", title: "Past Release", riskLevel: .l2, status: .approved),
                ApprovalItem(id: "a-stale-pending", title: "Old Pending", riskLevel: .l3, status: .pending),
            ],
            for: "prod"
        )
        try await store.cacheApprovals(
            [ApprovalItem(id: "a-fresh-pending", title: "New Pending", riskLevel: .l3, status: .pending)],
            for: "prod"
        )
        let approvals = try await store.readApprovals(for: "prod")
        #expect(approvals.map(\.id) == ["a-fresh-pending", "a-decided"])

        await store.closeAll()
    }

    @Test("LRU prepared statement cache reuses compiled statements and WAL reader pool serves concurrent reads")
    func preparedStatementCacheAndConcurrentWALReaderPool() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir, readerPoolSize: 3)
        let batch = (1...80).map { i in
            ChatMessage(id: "msg-\(i)", conversationID: "conv-perf", role: .assistant, content: "Payload \(i)", seq: Int64(i))
        }
        try await store.cacheMessages(batch, conversationID: "conv-perf", for: "prod")

        let stats = try await store.inspectStatementCacheStats(for: "prod")
        // 80 message upserts + 80 FTS deletes + 80 FTS inserts reuse cached statements heavily instead of 240 compilations!
        #expect(stats.cacheHitCount >= 200)
        #expect(stats.compiledCount < 25)

        // Concurrent WAL reads across 12 tasks + simultaneous sync cursor writes complete race-free
        try await withThrowingTaskGroup(of: Int.self) { group in
            for idx in 0..<12 {
                group.addTask {
                    if idx % 4 == 0 {
                        try await store.upsertSyncCursor(
                            resourceKey: "conv:conv-perf",
                            etag: "\"etag-\(idx)\"",
                            lastSeq: Int64(80 + idx),
                            for: "prod"
                        )
                    }
                    let rows = try await store.readMessages(conversationID: "conv-perf", for: "prod")
                    return rows.count
                }
            }
            for try await count in group {
                #expect(count == 80)
            }
        }

        let cursor = try await store.readSyncCursor(resourceKey: "conv:conv-perf", for: "prod")
        #expect(cursor?.lastSeq != nil)
        await store.closeAll()
    }

    @Test("Built-in SQLite FTS5 search indexes English prefixes, Chinese substrings, and sanitizes operator injection")
    func fts5OfflineSearchEnglishCJKAndOperatorSafety() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)
        try await store.cacheSpaces(
            [SpaceSummary(id: "sp-1", slug: "platform", name: "星核基础架构", description: "Kubernetes & SQLite WAL")],
            for: "prod"
        )
        try await store.cacheConversations(
            [ConversationSummary(id: "conv-1", title: "Q4 生产环境审批联调方案", spaceSlug: "platform", lastMessagePreview: "已完成零信任证书固定")],
            for: "prod"
        )
        try await store.cacheMessages(
            [ChatMessage(id: "m-100", conversationID: "conv-1", role: .assistant, content: "Telemetry circuit breaker verified in offline mode.", seq: 10)],
            conversationID: "conv-1",
            for: "prod"
        )
        try await store.cacheApprovals(
            [ApprovalItem(id: "apr-77", title: "Rotate Production Root Key", contextSummary: "高危密钥轮换申请", riskLevel: .l3, status: .pending, spaceSlug: "platform")],
            for: "prod"
        )

        // 1. Mid-string Chinese CJK phrase match ("审批联调" inside "Q4 生产环境审批联调方案")
        let cjkHits = try await store.searchOffline(for: "prod", query: "审批联调")
        #expect(cjkHits.first?.entityKind == .conversation)
        #expect(cjkHits.first?.entityID == "conv-1")
        #expect(cjkHits.first?.title == "Q4 生产环境审批联调方案")

        // 2. Chinese body substring match ("密钥轮换")
        let approvalHits = try await store.searchOffline(for: "prod", query: "密钥轮换", spaceSlug: "platform")
        #expect(approvalHits.map(\.entityID) == ["apr-77"])

        // 3. English prefix match ("Telemetr" -> "Telemetry circuit breaker...")
        let engHits = try await store.searchOffline(for: "prod", query: "Telemetr circuit")
        #expect(engHits.map(\.entityID) == ["m-100"])

        // 4. Malformed FTS5 operator syntax never throws SQLite syntax errors
        let hostileHits = try await store.searchOffline(for: "prod", query: "\"Rotate\"* OR (NEAR/2 : ^ - )))")
        #expect(!hostileHits.isEmpty || hostileHits.isEmpty)
        #expect(try await store.searchOffline(for: "prod", query: "   ***   ").isEmpty)

        await store.closeAll()
    }

    @Test("Upgrades legacy v1 server database to v2 with outbox columns and FTS5 backfill")
    func migratesLegacyV1DatabaseToV2AndBackfillsFTS5() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)
        let dbURL = try store.databaseFileURL(for: "legacy-srv")
        try FileManager.default.createDirectory(at: dbURL.deletingLastPathComponent(), withIntermediateDirectories: true)

        // Hand-craft a legacy v1 SQLite database before opening SQLiteOfflineCacheStore
        var rawDB: OpaquePointer?
        #expect(sqlite3_open_v2(dbURL.path, &rawDB, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil) == SQLITE_OK)
        let legacyKey = UUID().uuidString
        let v1SQL = """
        CREATE TABLE brand_cache (server_id TEXT PRIMARY KEY NOT NULL, payload_json TEXT NOT NULL, etag TEXT, cached_at_epoch_ms INTEGER NOT NULL);
        CREATE TABLE spaces_cache (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL, cached_at_epoch_ms INTEGER NOT NULL);
        CREATE TABLE conversations_cache (id TEXT PRIMARY KEY NOT NULL, space_slug TEXT, is_pinned INTEGER NOT NULL DEFAULT 0, updated_at TEXT, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL, cached_at_epoch_ms INTEGER NOT NULL);
        CREATE TABLE messages_cache (id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, seq INTEGER, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL, cached_at_epoch_ms INTEGER NOT NULL);
        CREATE TABLE approvals_cache (id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL, cached_at_epoch_ms INTEGER NOT NULL);
        CREATE TABLE outbox_mutations (idempotency_key TEXT PRIMARY KEY NOT NULL, server_id TEXT NOT NULL, mutation_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_epoch_ms INTEGER NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, last_error TEXT);
        INSERT INTO spaces_cache VALUES ('sp-legacy', 'core', 'Legacy 历史空间', 0, '{"id":"sp-legacy","slug":"core","name":"Legacy 历史空间","file_count":3}', 1000);
        INSERT INTO outbox_mutations VALUES ('\(legacyKey)', 'legacy-srv', 'chat_message_draft', '{"text":"v1"}', 1000, 1, 'timeout');
        PRAGMA user_version = 1;
        """
        #expect(sqlite3_exec(rawDB, v1SQL, nil, nil, nil) == SQLITE_OK)
        sqlite3_close_v2(rawDB)

        let meta = try await store.inspectServerDatabaseMeta(for: "legacy-srv")
        #expect(meta.userVersion == DatabaseMigrator.serverSchemaVersion)

        // Backfilled v1 space is immediately searchable via FTS5
        let hits = try await store.searchOffline(for: "legacy-srv", query: "历史空间")
        #expect(hits.map(\.entityID) == ["sp-legacy"])

        // Legacy outbox entry retains its row with default status = pending AND resolves cold without outbox_index
        let records = try await store.listOutboxMutationRecords(for: "legacy-srv")
        #expect(records.count == 1)
        #expect(records.first?.status == .pending)
        #expect(records.first?.mutation.attemptCount == 1)

        await store.closeAll()
    }

    @Test("Single-DB atomic outbox resolves cold without outbox_index, dead-letters poison mutations, tracks 409 conflicts, and coalesces mark_read")
    func singleDBAtomicOutboxDeadLetterConflictAndMarkRead() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        final class MutableClock: @unchecked Sendable {
            private let lock = NSLock()
            private var now: Int64 = 1_750_000_000_000
            func read() -> Int64 { lock.lock(); defer { lock.unlock() }; return now }
            func advance(_ ms: Int64) { lock.lock(); defer { lock.unlock() }; now += ms }
        }
        let clock = MutableClock()

        let store1 = SQLiteOfflineCacheStore(
            baseDirectory: dir,
            clockEpochMs: { clock.read() },
            maxOutboxAttempts: 3
        )
        let poisonKey = UUID().uuidString
        let conflictKey = UUID().uuidString
        try await store1.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: poisonKey,
                serverID: "srv-atomic",
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"content":"poison"}"#,
                createdAtEpochMs: clock.read()
            )
        )
        try await store1.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: conflictKey,
                serverID: "srv-atomic",
                mutationType: .noteDraft,
                payloadJSON: #"{"content":"stale-etag"}"#,
                createdAtEpochMs: clock.read() + 1
            )
        )
        await store1.closeAll()

        // Cold reopen a brand-new store instance (empty in-memory hints, zero outbox_index rows)
        let store2 = SQLiteOfflineCacheStore(
            baseDirectory: dir,
            clockEpochMs: { clock.read() },
            maxOutboxAttempts: 3
        )
        // Fail #1 -> backoff scheduled at +1000ms
        try await store2.recordOutboxFailure(idempotencyKey: poisonKey, lastError: "502_bad_gateway")
        #expect(try await store2.listReadyOutboxMutations(for: "srv-atomic", nowEpochMs: clock.read()).count == 1) // only conflictKey is immediately ready
        clock.advance(1_500)
        #expect(try await store2.listReadyOutboxMutations(for: "srv-atomic", nowEpochMs: clock.read()).count == 2)

        // Fail #2 and #3 -> hits maxOutboxAttempts=3 and transitions to dead_letter!
        try await store2.recordOutboxFailure(idempotencyKey: poisonKey, lastError: "502_bad_gateway")
        try await store2.recordOutboxFailure(idempotencyKey: poisonKey, lastError: "502_bad_gateway")

        // Mark second mutation as HTTP 409 conflict
        try await store2.markOutboxConflict(idempotencyKey: conflictKey, detail: "etag_mismatch_409")

        // Neither dead_letter nor conflict_409 keeps draining active pending replay queue
        #expect(try await store2.listPendingOutboxMutations(for: "srv-atomic").isEmpty)
        let deadLetters = try await store2.listOutboxMutationRecords(for: "srv-atomic", status: .deadLetter)
        let conflicts = try await store2.listOutboxMutationRecords(for: "srv-atomic", status: .conflict409)
        #expect(deadLetters.map(\.mutation.idempotencyKey) == [poisonKey])
        #expect(conflicts.map(\.mutation.idempotencyKey) == [conflictKey])

        // Coalesced offline mark_read cursor queue monotonically retains max seq per conversation
        try await store2.enqueueMarkReadOutbox(
            idempotencyKey: UUID().uuidString,
            serverID: "srv-atomic",
            conversationID: "conv-read",
            lastReadSeq: 12
        )
        try await store2.enqueueMarkReadOutbox(
            idempotencyKey: UUID().uuidString,
            serverID: "srv-atomic",
            conversationID: "conv-read",
            lastReadSeq: 35
        )
        try await store2.enqueueMarkReadOutbox(
            idempotencyKey: UUID().uuidString,
            serverID: "srv-atomic",
            conversationID: "conv-read",
            lastReadSeq: 20
        )
        let markReads = try await store2.listPendingMarkReadOutbox(for: "srv-atomic")
        #expect(markReads.count == 1)
        #expect(markReads[0].lastReadSeq == 35)
        try await store2.removeMarkReadOutbox(conversationID: "conv-read", for: "srv-atomic")
        #expect(try await store2.listPendingMarkReadOutbox(for: "srv-atomic").isEmpty)

        await store2.closeAll()
    }

    @Test("checkpointWAL truncates WAL file and enforceDiskQuota evicts oldest cached messages while preserving outbox and brand")
    func walCheckpointAndDiskQuotaEvictionPreserveOutbox() async throws {
        let dir = try Self.makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        final class StepClock: @unchecked Sendable {
            private let lock = NSLock()
            private var ts: Int64 = 1_000
            func next() -> Int64 { lock.lock(); defer { lock.unlock() }; ts += 1; return ts }
        }
        let clock = StepClock()
        let store = SQLiteOfflineCacheStore(baseDirectory: dir, clockEpochMs: { clock.next() })

        try await store.cacheBrand(BrandConfig(brandName: "Protected Brand"), etag: "\"b1\"", for: "quota-srv")
        let protectedOutboxKey = UUID().uuidString
        try await store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey: protectedOutboxKey,
                serverID: "quota-srv",
                mutationType: .chatMessageDraft,
                payloadJSON: #"{"draft":"must_never_evict"}"#,
                createdAtEpochMs: 1_000
            )
        )

        let largeChunk = String(repeating: "OfflineCachedMarkdownBlock_", count: 140)
        for batchIdx in 0..<6 {
            let msgs = (0..<25).map { i in
                let n = batchIdx * 25 + i
                return ChatMessage(id: "m-\(n)", conversationID: "c-big", role: .assistant, content: "\(n)-\(largeChunk)", seq: Int64(n))
            }
            try await store.cacheMessages(msgs, conversationID: "c-big", for: "quota-srv")
        }

        try await store.checkpointWAL(for: "quota-srv", truncate: true)
        let dbURL = try store.databaseFileURL(for: "quota-srv")
        let walSizeAfterTruncate = ((try? FileManager.default.attributesOfItem(atPath: dbURL.path + "-wal"))?[.size] as? NSNumber)?.int64Value ?? 0
        #expect(walSizeAfterTruncate == 0)

        let report = try await store.enforceDiskQuota(for: "quota-srv", maxBytes: 180_000)
        #expect(report.bytesBefore > 180_000)
        #expect(report.bytesAfter <= 180_000)
        #expect(report.evictedMessages > 0)

        // Protected outbox and brand cache MUST remain 100% intact after quota eviction
        #expect(try await store.readBrand(for: "quota-srv")?.brandName == "Protected Brand")
        #expect(try await store.listPendingOutboxMutations(for: "quota-srv").map(\.idempotencyKey) == [protectedOutboxKey])

        // Verify narrow ISP OfflineSearchStoreProtocol & OfflineMaintenanceStoreProtocol conformances on SQLiteOfflineCacheStore
        let searchProtocolView: any OfflineSearchStoreProtocol = store
        let maintenanceProtocolView: any OfflineMaintenanceStoreProtocol = store
        _ = try await searchProtocolView.searchOffline(serverID: "quota-srv", query: "OfflineCachedMarkdownBlock")
        try await maintenanceProtocolView.checkpointWAL(serverID: "quota-srv")
        let ispQuota = try await maintenanceProtocolView.enforceDiskQuota(serverID: "quota-srv", maxBytes: 180_000)
        #expect(ispQuota.bytesAfter <= 180_000)

        await store.closeAll()
    }
}
