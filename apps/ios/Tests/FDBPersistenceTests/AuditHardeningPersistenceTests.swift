import FDBCore
@testable import FDBPersistence
import Foundation
import Testing

@Suite("Audit Hardening — SQLite fts_doc_map, v2->v3 Migration & Actor Reentrancy")
struct AuditHardeningPersistenceTests {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdb-persist-audit-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test("v2 -> v3 migration creates and backfills fts_doc_map for pre-existing FTS rows")
    func v2ToV3MigrationBackfillsFTSDocMap() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let dbURL = dir.appendingPathComponent("legacy_v2.sqlite")
        let conn = try SQLiteConnection(fileURL: dbURL)
        defer { conn.close() }

        // Simulate a v2 database before fts_doc_map existed
        try conn.execute("PRAGMA journal_mode = WAL;")
        try conn.execute("""
            CREATE TABLE spaces (
                slug TEXT PRIMARY KEY NOT NULL,
                id TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT,
                role TEXT,
                file_count INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT,
                cached_at REAL NOT NULL
            );
            CREATE TABLE conversations (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL,
                space_slug TEXT,
                last_message_preview TEXT,
                unread_count INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                cached_at REAL NOT NULL
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY NOT NULL,
                conversation_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                thinking TEXT,
                tool_calls_json TEXT,
                created_at TEXT,
                run_id TEXT,
                seq INTEGER NOT NULL DEFAULT 0,
                cached_at REAL NOT NULL
            );
            CREATE TABLE approvals (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL,
                context_summary TEXT,
                risk_level TEXT NOT NULL,
                status TEXT NOT NULL,
                requested_by_name TEXT,
                space_slug TEXT,
                action_uri TEXT,
                scope_json TEXT,
                parameters_json TEXT,
                payload_json TEXT,
                created_at TEXT,
                expires_at TEXT,
                cached_at REAL NOT NULL
            );
            CREATE TABLE file_previews (
                cache_key TEXT PRIMARY KEY NOT NULL,
                space_slug TEXT NOT NULL,
                path TEXT NOT NULL,
                name TEXT NOT NULL,
                content TEXT NOT NULL,
                mime_type TEXT,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT,
                cached_at REAL NOT NULL
            );
            CREATE TABLE etag_entries (
                cache_key TEXT PRIMARY KEY NOT NULL,
                etag TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE VIRTUAL TABLE offline_search_fts USING fts5(
                entity_kind UNINDEXED,
                entity_id UNINDEXED,
                title,
                body,
                tokenize='unicode61'
            );
            """)
        try conn.execute(
            "INSERT INTO offline_search_fts(entity_kind, entity_id, title, body) VALUES (?, ?, ?, ?);",
            bindings: [.text("space"), .text("eng"), .text("工程研发空间"), .text("核心客户端规范")]
        )
        try conn.execute("PRAGMA user_version = 2;")

        // Run migrator -> should upgrade cleanly from v2 to v3 and backfill fts_doc_map
        try DatabaseMigrator.migrateServerDatabase(conn)

        let version = try conn.query("PRAGMA user_version;") { $0.int64(at: 0) }.first
        #expect(version == Int64(DatabaseMigrator.serverSchemaVersion))

        let mappedCount = try conn.query(
            "SELECT COUNT(*) FROM fts_doc_map WHERE entity_kind = ? AND entity_id = ?;",
            bindings: [.text("space"), .text("eng")]
        ) { $0.int64(at: 0) }.first
        #expect(mappedCount == 1)
    }

    @Test("O(1) fts_doc_map upsert replaces stale FTS entries without duplicates")
    func ftsDocMapUpsertReplacesStaleRows() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)
        defer { Task { await store.closeAll() } }

        let serverID = "srv_fts_o1"
        try await store.cacheSpaces(
            [
                SpaceSummary(
                    id: "sp_1",
                    slug: "alpha",
                    name: "初始名称量子",
                    description: "旧描述关键字"
                ),
            ],
            for: serverID
        )

        let beforeHits = try await store.searchOffline(for: serverID, query: "量子", limit: 10)
        #expect(beforeHits.count == 1)
        #expect(beforeHits.first?.entityID == "sp_1")

        // Update same slug with completely different title & description
        try await store.cacheSpaces(
            [
                SpaceSummary(
                    id: "sp_1",
                    slug: "alpha",
                    name: "更新名称星辰",
                    description: "新描述关键字"
                ),
            ],
            for: serverID
        )

        let staleHits = try await store.searchOffline(for: serverID, query: "量子", limit: 10)
        #expect(staleHits.isEmpty)

        let freshHits = try await store.searchOffline(for: serverID, query: "星辰", limit: 10)
        #expect(freshHits.count == 1)
        #expect(freshHits.first?.entityID == "sp_1")
    }

    @Test("Concurrent checkpointWAL and enforceDiskQuota calls remain reentrancy-safe and bounded")
    func concurrentCheckpointAndQuotaEnforcementAreReentrancySafe() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)
        defer { Task { await store.closeAll() } }

        let serverID = "srv_reentrancy"
        let bigBody = String(repeating: "离线文档缓存内容 ", count: 256)
        let messages = (0..<20).map { idx in
            ChatMessage(
                id: "msg_\(idx)",
                conversationID: "conv_1",
                role: .assistant,
                content: bigBody,
                createdAt: "2026-12-26T08:00:00Z",
                seq: Int64(idx + 1)
            )
        }
        try await store.cacheMessages(messages, conversationID: "conv_1", for: serverID)

        // Warm reader pool with concurrent reads
        _ = try await store.searchOffline(for: serverID, query: "离线文档", limit: 5)

        // Fire concurrent checkpointWAL & enforceDiskQuota operations
        await withTaskGroup(of: Void.self) { group in
            group.addTask { _ = try? await store.checkpointWAL(for: serverID) }
            group.addTask { _ = try? await store.enforceDiskQuota(for: serverID, maxBytes: 16 * 1024) }
            group.addTask { _ = try? await store.checkpointWAL(for: serverID) }
            group.addTask { _ = try? await store.searchOffline(for: serverID, query: "离线文档", limit: 5) }
        }

        // Database remains fully readable & writable after concurrent maintenance
        try await store.cacheSpaces(
            [SpaceSummary(id: "sp_after", slug: "post", name: "维护后空间")],
            for: serverID
        )
        let spaces = try await store.readSpaces(for: serverID)
        #expect(spaces.contains { $0.slug == "post" })
    }
}
