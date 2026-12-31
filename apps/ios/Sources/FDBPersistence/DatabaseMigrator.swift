import FDBCore
import Foundation

/// Deterministic, idempotent SQLite schema migrator tracked via `PRAGMA user_version`.
public enum DatabaseMigrator: Sendable {
    public static let indexSchemaVersion: Int64 = 1
    public static let serverSchemaVersion: Int64 = 3

    static func migrateIndexDatabase(_ connection: SQLiteConnection) throws {
        let currentVersion = try connection.scalarInt64("PRAGMA user_version;") ?? 0
        if currentVersion >= indexSchemaVersion {
            return
        }

        try connection.inTransaction {
            if currentVersion < 1 {
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS server_profiles (
                        id TEXT PRIMARY KEY NOT NULL,
                        name TEXT NOT NULL,
                        base_url TEXT NOT NULL,
                        spki_pin_sha256 TEXT,
                        added_at_epoch_ms INTEGER NOT NULL DEFAULT 0,
                        last_connected_at_epoch_ms INTEGER,
                        server_version TEXT,
                        is_active INTEGER NOT NULL DEFAULT 0
                    );
                    """)
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS outbox_index (
                        idempotency_key TEXT PRIMARY KEY NOT NULL,
                        server_id TEXT NOT NULL
                    );
                    """)
                try connection.execute("""
                    CREATE INDEX IF NOT EXISTS idx_outbox_index_server
                    ON outbox_index (server_id);
                    """)
                try connection.execute("PRAGMA user_version = 1;")
            }
        }
    }

    static func migrateServerDatabase(_ connection: SQLiteConnection) throws {
        let currentVersion = try connection.scalarInt64("PRAGMA user_version;") ?? 0
        if currentVersion >= serverSchemaVersion {
            return
        }

        try connection.inTransaction {
            if currentVersion < 1 {
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS brand_cache (
                        server_id TEXT PRIMARY KEY NOT NULL,
                        payload_json TEXT NOT NULL,
                        etag TEXT,
                        cached_at_epoch_ms INTEGER NOT NULL
                    );
                    """)

                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS spaces_cache (
                        id TEXT PRIMARY KEY NOT NULL,
                        slug TEXT NOT NULL,
                        name TEXT NOT NULL,
                        sort_order INTEGER NOT NULL,
                        payload_json TEXT NOT NULL,
                        cached_at_epoch_ms INTEGER NOT NULL
                    );
                    """)

                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS conversations_cache (
                        id TEXT PRIMARY KEY NOT NULL,
                        space_slug TEXT,
                        is_pinned INTEGER NOT NULL DEFAULT 0,
                        updated_at TEXT,
                        sort_order INTEGER NOT NULL,
                        payload_json TEXT NOT NULL,
                        cached_at_epoch_ms INTEGER NOT NULL
                    );
                    """)

                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS messages_cache (
                        id TEXT PRIMARY KEY NOT NULL,
                        conversation_id TEXT NOT NULL,
                        seq INTEGER,
                        sort_order INTEGER NOT NULL,
                        payload_json TEXT NOT NULL,
                        cached_at_epoch_ms INTEGER NOT NULL
                    );
                    """)
                try connection.execute("""
                    CREATE INDEX IF NOT EXISTS idx_messages_conversation
                    ON messages_cache (conversation_id, sort_order);
                    """)

                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS approvals_cache (
                        id TEXT PRIMARY KEY NOT NULL,
                        status TEXT NOT NULL,
                        sort_order INTEGER NOT NULL,
                        payload_json TEXT NOT NULL,
                        cached_at_epoch_ms INTEGER NOT NULL
                    );
                    """)

                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS outbox_mutations (
                        idempotency_key TEXT PRIMARY KEY NOT NULL,
                        server_id TEXT NOT NULL,
                        mutation_type TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        created_at_epoch_ms INTEGER NOT NULL,
                        attempt_count INTEGER NOT NULL DEFAULT 0,
                        last_error TEXT,
                        status TEXT NOT NULL DEFAULT 'pending',
                        next_attempt_at_epoch_ms INTEGER NOT NULL DEFAULT 0,
                        updated_at_epoch_ms INTEGER NOT NULL DEFAULT 0
                    );
                    """)
                try connection.execute("""
                    CREATE INDEX IF NOT EXISTS idx_outbox_created
                    ON outbox_mutations (created_at_epoch_ms);
                    """)

                try connection.execute("PRAGMA user_version = 1;")
            }

            if currentVersion < 2 {
                // 1. ETag / last_seq delta sync cursor table
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS sync_cursors (
                        resource_key TEXT PRIMARY KEY NOT NULL,
                        etag TEXT,
                        last_seq INTEGER,
                        updated_at_epoch_ms INTEGER NOT NULL
                    );
                    """)

                // 2. Idempotent ALTER TABLE upgrades for v1 outbox_mutations
                let existingOutboxColumns = try readColumnNames(of: "outbox_mutations", in: connection)
                if !existingOutboxColumns.contains("status") {
                    try connection.execute(
                        "ALTER TABLE outbox_mutations ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';"
                    )
                }
                if !existingOutboxColumns.contains("next_attempt_at_epoch_ms") {
                    try connection.execute(
                        "ALTER TABLE outbox_mutations ADD COLUMN next_attempt_at_epoch_ms INTEGER NOT NULL DEFAULT 0;"
                    )
                }
                if !existingOutboxColumns.contains("updated_at_epoch_ms") {
                    try connection.execute(
                        "ALTER TABLE outbox_mutations ADD COLUMN updated_at_epoch_ms INTEGER NOT NULL DEFAULT 0;"
                    )
                }
                try connection.execute("""
                    CREATE INDEX IF NOT EXISTS idx_outbox_status_schedule
                    ON outbox_mutations (status, next_attempt_at_epoch_ms, created_at_epoch_ms);
                    """)

                // 3. Dedicated coalesced offline mark_read cursor queue
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS mark_read_outbox (
                        idempotency_key TEXT PRIMARY KEY NOT NULL,
                        conversation_id TEXT NOT NULL UNIQUE,
                        last_read_seq INTEGER NOT NULL,
                        created_at_epoch_ms INTEGER NOT NULL,
                        attempt_count INTEGER NOT NULL DEFAULT 0,
                        last_error TEXT
                    );
                    """)

                // 4. Built-in SQLite FTS5 virtual table for <1ms local offline search
                try connection.execute("""
                    CREATE VIRTUAL TABLE IF NOT EXISTS offline_search_fts USING fts5(
                        entity_kind UNINDEXED,
                        entity_id UNINDEXED,
                        space_slug UNINDEXED,
                        raw_title UNINDEXED,
                        raw_body UNINDEXED,
                        indexed_title,
                        indexed_body,
                        tokenize = 'unicode61 remove_diacritics 2'
                    );
                    """)
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS fts_doc_map (
                        entity_kind TEXT NOT NULL,
                        entity_id TEXT NOT NULL,
                        fts_rowid INTEGER NOT NULL,
                        PRIMARY KEY (entity_kind, entity_id)
                    );
                    """)

                // Backfill FTS5 if upgrading from an already-populated v1 database
                if currentVersion == 1 {
                    try backfillFTSFromV1Tables(connection)
                }

                try connection.execute("PRAGMA user_version = 2;")
            }

            if currentVersion < 3 {
                // Indexed entity -> FTS5 rowid mapping so upserts/deletes are O(1) by rowid
                // instead of O(N) full scans across UNINDEXED FTS5 columns.
                try connection.execute("""
                    CREATE TABLE IF NOT EXISTS fts_doc_map (
                        entity_kind TEXT NOT NULL,
                        entity_id TEXT NOT NULL,
                        fts_rowid INTEGER NOT NULL,
                        PRIMARY KEY (entity_kind, entity_id)
                    );
                    """)
                if currentVersion == 2 {
                    try connection.execute("""
                        INSERT OR REPLACE INTO fts_doc_map (entity_kind, entity_id, fts_rowid)
                        SELECT entity_kind, entity_id, rowid FROM offline_search_fts;
                        """)
                }
                try connection.execute("PRAGMA user_version = 3;")
            }
        }
    }

    private static func readColumnNames(of table: String, in connection: SQLiteConnection) throws -> Set<String> {
        let cols = try connection.query("PRAGMA table_info(\(table));") { row in
            row.text(at: 1).lowercased()
        }
        return Set(cols)
    }

    private static func backfillFTSFromV1Tables(_ connection: SQLiteConnection) throws {
        let decoder = JSONDecoder()

        let spacePayloads = try connection.query("SELECT payload_json FROM spaces_cache;") { $0.text(at: 0) }
        for json in spacePayloads {
            if let space = try? decoder.decode(SpaceSummary.self, from: Data(json.utf8)) {
                try insertFTSRow(
                    connection: connection,
                    kind: .space,
                    entityID: space.id,
                    spaceSlug: space.slug,
                    title: space.name,
                    body: space.description ?? space.slug
                )
            }
        }

        let convPayloads = try connection.query("SELECT payload_json FROM conversations_cache;") { $0.text(at: 0) }
        for json in convPayloads {
            if let conv = try? decoder.decode(ConversationSummary.self, from: Data(json.utf8)) {
                try insertFTSRow(
                    connection: connection,
                    kind: .conversation,
                    entityID: conv.id,
                    spaceSlug: conv.spaceSlug,
                    title: conv.title,
                    body: conv.lastMessagePreview ?? ""
                )
            }
        }

        let msgPayloads = try connection.query("SELECT conversation_id, payload_json FROM messages_cache;") {
            ($0.text(at: 0), $0.text(at: 1))
        }
        for (convID, json) in msgPayloads {
            if let msg = try? decoder.decode(ChatMessage.self, from: Data(json.utf8)) {
                try insertFTSRow(
                    connection: connection,
                    kind: .message,
                    entityID: msg.id,
                    spaceSlug: convID,
                    title: msg.role.rawValue,
                    body: msg.content
                )
            }
        }

        let approvalPayloads = try connection.query("SELECT payload_json FROM approvals_cache;") { $0.text(at: 0) }
        for json in approvalPayloads {
            if let item = try? decoder.decode(ApprovalItem.self, from: Data(json.utf8)) {
                try insertFTSRow(
                    connection: connection,
                    kind: .approval,
                    entityID: item.id,
                    spaceSlug: item.spaceSlug,
                    title: item.title,
                    body: item.contextSummary
                )
            }
        }
    }

    static func insertFTSRow(
        connection: SQLiteConnection,
        kind: OfflineSearchEntityKind,
        entityID: String,
        spaceSlug: String?,
        title: String,
        body: String
    ) throws {
        try connection.execute(
            """
            INSERT INTO offline_search_fts (
                entity_kind, entity_id, space_slug, raw_title, raw_body, indexed_title, indexed_body
            ) VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            bindings: [
                .text(kind.rawValue),
                .text(entityID),
                spaceSlug.map(SQLiteBindValue.text) ?? .null,
                .text(title),
                .text(body),
                .text(OfflineFTS5Tokenizer.normalizeForIndex(title)),
                .text(OfflineFTS5Tokenizer.normalizeForIndex(body)),
            ]
        )
        let ftsRowID = connection.lastInsertRowID()
        try connection.execute(
            """
            INSERT OR REPLACE INTO fts_doc_map (entity_kind, entity_id, fts_rowid)
            VALUES (?, ?, ?);
            """,
            bindings: [
                .text(kind.rawValue),
                .text(entityID),
                .int64(ftsRowID),
            ]
        )
    }
}
