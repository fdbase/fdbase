package com.fdbase.mobile.core.database

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.UUID

/**
 * Real SQLite Room tests running under Robolectric to verify DDL creation, WAL mode,
 * non-destructive `MIGRATION_1_2`, numeric `seq` message ordering, partial cache upsert,
 * and atomic multi-server `wipeServer` isolation against an actual SQLite engine.
 */
@RunWith(RobolectricTestRunner::class)
class FdbaseDatabaseSqliteTest {
    private lateinit var context: Context
    private lateinit var dbName: String
    private var openedDb: FdbaseDatabase? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        dbName = "fdbase_sqlite_test_${UUID.randomUUID()}.db"
    }

    @After
    fun tearDown() {
        openedDb?.close()
        openedDb = null
        context.deleteDatabase(dbName)
    }

    @Test
    fun createsTablesInWalModeAndSupportsFullCrud() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(db)

        // Trigger DB open and verify WAL journal mode on real SQLite
        store.upsertServerProfile(
            ServerProfile(
                id = "srv-wal",
                name = "WAL Workspace",
                baseUrl = "https://wal.fdbase.example",
                isActive = true,
            ),
        )
        val journalMode = db.openHelper.writableDatabase.query("PRAGMA journal_mode").use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0).lowercase() else ""
        }
        assertEquals("wal", journalMode)

        assertEquals("WAL Workspace", store.getActiveServerProfile()?.name)
        store.cacheSpaces("srv-wal", listOf(SpaceSummary(id = "sp-1", slug = "ops", name = "Ops")))
        assertEquals(listOf("ops"), store.readSpaces("srv-wal").map { it.slug })
    }

    @Test
    fun migration1To2PreservesServerProfilesAndOutboxMutationsWhileAddingMessageSeq() = runBlocking(Dispatchers.IO) {
        val dbFile = context.getDatabasePath(dbName)
        dbFile.parentFile?.mkdirs()

        // 1. Create an authentic v1 SQLite database (matching schema v1 before `message_cache.seq` existed)
        val v1Db = SQLiteDatabase.openOrCreateDatabase(dbFile, null)
        try {
            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `server_profiles` (
                    `server_id` TEXT NOT NULL,
                    `name` TEXT NOT NULL,
                    `base_url` TEXT NOT NULL,
                    `spki_pin_sha256` TEXT,
                    `added_at_epoch_ms` INTEGER NOT NULL,
                    `last_connected_at_epoch_ms` INTEGER,
                    `server_version` TEXT,
                    `is_active` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_server_profiles_is_active` ON `server_profiles` (`is_active`)")

            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `space_cache` (
                    `server_id` TEXT NOT NULL,
                    `id` TEXT NOT NULL,
                    `slug` TEXT NOT NULL,
                    `name` TEXT NOT NULL,
                    `description` TEXT,
                    `icon` TEXT,
                    `role` TEXT,
                    `file_count` INTEGER NOT NULL,
                    `updated_at` TEXT,
                    `cached_at_epoch_ms` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`, `id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_space_cache_server_id` ON `space_cache` (`server_id`)")
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_space_cache_server_id_slug` ON `space_cache` (`server_id`, `slug`)")

            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `conversation_cache` (
                    `server_id` TEXT NOT NULL,
                    `id` TEXT NOT NULL,
                    `title` TEXT NOT NULL,
                    `space_slug` TEXT,
                    `last_message_preview` TEXT,
                    `unread_count` INTEGER NOT NULL,
                    `updated_at` TEXT,
                    `is_pinned` INTEGER NOT NULL,
                    `cached_at_epoch_ms` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`, `id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_conversation_cache_server_id` ON `conversation_cache` (`server_id`)")
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_conversation_cache_server_id_space_slug` ON `conversation_cache` (`server_id`, `space_slug`)")

            // v1 message_cache WITHOUT `seq` column
            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `message_cache` (
                    `server_id` TEXT NOT NULL,
                    `id` TEXT NOT NULL,
                    `conversation_id` TEXT NOT NULL,
                    `role` TEXT NOT NULL,
                    `content` TEXT NOT NULL,
                    `thinking` TEXT,
                    `tool_steps_json` TEXT NOT NULL,
                    `created_at` TEXT,
                    `run_id` TEXT,
                    `cached_at_epoch_ms` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`, `id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_message_cache_server_id` ON `message_cache` (`server_id`)")
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_message_cache_server_id_conversation_id` ON `message_cache` (`server_id`, `conversation_id`)")

            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `approval_cache` (
                    `server_id` TEXT NOT NULL,
                    `id` TEXT NOT NULL,
                    `title` TEXT NOT NULL,
                    `context_summary` TEXT NOT NULL,
                    `risk_level` TEXT NOT NULL,
                    `status` TEXT NOT NULL,
                    `requested_by_name` TEXT,
                    `space_slug` TEXT,
                    `action_uri` TEXT,
                    `scope_json` TEXT NOT NULL,
                    `parameters_json` TEXT NOT NULL,
                    `created_at` TEXT,
                    `expires_at` TEXT,
                    `cached_at_epoch_ms` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`, `id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_approval_cache_server_id` ON `approval_cache` (`server_id`)")
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_approval_cache_server_id_status` ON `approval_cache` (`server_id`, `status`)")

            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `brand_cache` (
                    `server_id` TEXT NOT NULL,
                    `brand_json` TEXT NOT NULL,
                    `etag` TEXT,
                    `cached_at_epoch_ms` INTEGER NOT NULL,
                    PRIMARY KEY(`server_id`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_brand_cache_server_id` ON `brand_cache` (`server_id`)")

            v1Db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `outbox_mutations` (
                    `idempotency_key` TEXT NOT NULL,
                    `server_id` TEXT NOT NULL,
                    `mutation_type` TEXT NOT NULL,
                    `payload_json` TEXT NOT NULL,
                    `created_at_epoch_ms` INTEGER NOT NULL,
                    `attempt_count` INTEGER NOT NULL,
                    `last_error` TEXT,
                    PRIMARY KEY(`idempotency_key`)
                )
                """.trimIndent(),
            )
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_outbox_mutations_server_id` ON `outbox_mutations` (`server_id`)")
            v1Db.execSQL("CREATE INDEX IF NOT EXISTS `index_outbox_mutations_server_id_created_at_epoch_ms` ON `outbox_mutations` (`server_id`, `created_at_epoch_ms`)")

            // Seed real v1 rows that MUST NOT be lost on upgrade
            v1Db.execSQL(
                """
                INSERT INTO server_profiles (server_id, name, base_url, spki_pin_sha256, added_at_epoch_ms, last_connected_at_epoch_ms, server_version, is_active)
                VALUES ('srv-v1', 'Legacy Corp', 'https://legacy.fdbase.example', 'sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 1000, 2000, '0.5.0', 1)
                """.trimIndent(),
            )
            v1Db.execSQL(
                """
                INSERT INTO outbox_mutations (idempotency_key, server_id, mutation_type, payload_json, created_at_epoch_ms, attempt_count, last_error)
                VALUES ('idem-v1-keep', 'srv-v1', 'send_chat_draft', '{"content":"must survive migration"}', 1500, 1, 'offline')
                """.trimIndent(),
            )
            v1Db.execSQL(
                """
                INSERT INTO message_cache (server_id, id, conversation_id, role, content, thinking, tool_steps_json, created_at, run_id, cached_at_epoch_ms)
                VALUES ('srv-v1', 'legacy-msg-1', 'conv-1', 'USER', 'hello from v1', NULL, '[]', '2026-12-20T00:00:00Z', NULL, 1500)
                """.trimIndent(),
            )
            v1Db.version = 1
        } finally {
            v1Db.close()
        }

        // 2. Open with Room v2 (executes MIGRATION_1_2)
        val migratedDb = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(migratedDb)

        val profiles = store.listServerProfiles()
        assertEquals(1, profiles.size)
        assertEquals("srv-v1", profiles.single().id)
        assertEquals("Legacy Corp", profiles.single().name)
        assertTrue(profiles.single().isActive)

        val outbox = store.listPendingOutboxMutations("srv-v1")
        assertEquals(1, outbox.size)
        assertEquals("idem-v1-keep", outbox.single().idempotencyKey)
        assertEquals("""{"content":"must survive migration"}""", outbox.single().payloadJson)

        val legacyMsgs = store.readMessages("srv-v1", "conv-1")
        assertEquals(1, legacyMsgs.size)
        assertEquals("legacy-msg-1", legacyMsgs.single().id)
        assertNull(legacyMsgs.single().seq) // default 0 maps to null

        // Verify newly inserted message with seq persists cleanly after migration
        store.upsertMessages(
            "srv-v1",
            "conv-1",
            listOf(
                ChatMessage(
                    id = "msg-2",
                    conversationId = "conv-1",
                    role = ChatMessageRole.ASSISTANT,
                    content = "upgraded reply",
                    createdAt = "2026-12-20T00:01:00Z",
                    seq = 2L,
                ),
            ),
        )
        val afterUpsert = store.readMessages("srv-v1", "conv-1")
        assertEquals(listOf("msg-2", "legacy-msg-1"), afterUpsert.map { it.id })
        assertEquals(2L, afterUpsert[0].seq)
    }

    @Test
    fun messageCacheOrdersByNumericSeqAscThenCreatedAtAscInsteadOfLexicographicId() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(db)

        val sameTimestamp = "2026-12-25T10:00:00Z"
        store.cacheMessages(
            serverId = "srv-ord",
            conversationId = "conv-ord",
            messages = listOf(
                ChatMessage(id = "10", conversationId = "conv-ord", role = ChatMessageRole.ASSISTANT, content = "tenth", createdAt = sameTimestamp, seq = 10L),
                ChatMessage(id = "2", conversationId = "conv-ord", role = ChatMessageRole.ASSISTANT, content = "second", createdAt = sameTimestamp, seq = 2L),
                ChatMessage(id = "1", conversationId = "conv-ord", role = ChatMessageRole.USER, content = "first", createdAt = sameTimestamp, seq = 1L),
                ChatMessage(id = "9", conversationId = "conv-ord", role = ChatMessageRole.USER, content = "ninth", createdAt = sameTimestamp, seq = 9L),
            ),
        )

        val ordered = store.readMessages("srv-ord", "conv-ord")
        assertEquals(listOf("1", "2", "9", "10"), ordered.map { it.id })
        assertEquals(listOf(1L, 2L, 9L, 10L), ordered.map { it.seq })
    }

    @Test
    fun messageCacheAppendsZeroSeqMessagesAfterPositiveSeqMessagesByCachedAtOrder() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        var fakeNow = 10_000L
        val store = RoomOfflineCacheStore.fromDatabase(db, clockEpochMs = { fakeNow })

        store.cacheMessages(
            serverId = "srv-seq0",
            conversationId = "conv-seq0",
            messages = listOf(
                ChatMessage(id = "m1", conversationId = "conv-seq0", role = ChatMessageRole.USER, content = "first", seq = 1L),
                ChatMessage(id = "m2", conversationId = "conv-seq0", role = ChatMessageRole.ASSISTANT, content = "second", seq = 2L),
            ),
        )

        fakeNow = 11_000L
        store.upsertMessages(
            serverId = "srv-seq0",
            conversationId = "conv-seq0",
            messages = listOf(
                ChatMessage(id = "local_a", conversationId = "conv-seq0", role = ChatMessageRole.USER, content = "unsequenced A", seq = 0L),
            ),
        )

        fakeNow = 12_000L
        store.upsertMessages(
            serverId = "srv-seq0",
            conversationId = "conv-seq0",
            messages = listOf(
                ChatMessage(id = "local_b", conversationId = "conv-seq0", role = ChatMessageRole.ASSISTANT, content = "unsequenced B", seq = null),
            ),
        )

        val ordered = store.readMessages("srv-seq0", "conv-seq0")
        assertEquals(listOf("m1", "m2", "local_a", "local_b"), ordered.map { it.id })
    }

    @Test
    fun approvalAndConversationPartialUpsertPreservesHistoryWhileReplaceAllReplacesFullView() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(db)

        // Seed approved historical item
        store.cacheApprovals(
            "srv-up",
            listOf(
                ApprovalItem(
                    id = "ap-approved",
                    title = "Historical Approved",
                    status = ApprovalStatus.APPROVED,
                    riskLevel = ApprovalRiskLevel.L2,
                    createdAt = "2026-12-24T10:00:00Z",
                ),
            ),
        )
        // Filtered PENDING fetch must NOT wipe the approved item!
        store.cacheApprovals(
            "srv-up",
            listOf(
                ApprovalItem(
                    id = "ap-pending",
                    title = "Current Pending",
                    status = ApprovalStatus.PENDING,
                    riskLevel = ApprovalRiskLevel.L3,
                    createdAt = "2026-12-25T10:00:00Z",
                ),
            ),
        )
        val mergedApprovals = store.readApprovals("srv-up")
        assertEquals(setOf("ap-approved", "ap-pending"), mergedApprovals.map { it.id }.toSet())

        // Explicit full-view replace removes stale records
        store.cacheApprovals(
            "srv-up",
            listOf(
                ApprovalItem(
                    id = "ap-pending",
                    title = "Current Pending Updated",
                    status = ApprovalStatus.PENDING,
                    riskLevel = ApprovalRiskLevel.L3,
                    createdAt = "2026-12-25T10:00:00Z",
                ),
            ),
            replaceAll = true,
        )
        val replacedApprovals = store.readApprovals("srv-up")
        assertEquals(listOf("ap-pending"), replacedApprovals.map { it.id })
        assertEquals("Current Pending Updated", replacedApprovals.single().title)

        // Same partial upsert behavior for conversations across space filters
        store.cacheConversations("srv-up", listOf(ConversationSummary(id = "c-eng", title = "Eng", spaceSlug = "eng")))
        store.cacheConversations("srv-up", listOf(ConversationSummary(id = "c-ops", title = "Ops", spaceSlug = "ops")))
        assertEquals(setOf("c-eng", "c-ops"), store.readConversations("srv-up").map { it.id }.toSet())

        store.replaceConversations("srv-up", listOf(ConversationSummary(id = "c-ops", title = "Ops Only", spaceSlug = "ops")))
        assertEquals(listOf("c-ops"), store.readConversations("srv-up").map { it.id })
    }

    @Test
    fun wipeServerAtomicallyClearsTargetServerOnlyInRealSqlite() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(db)

        for (srv in listOf("srv-a", "srv-b")) {
            store.cacheSpaces(srv, listOf(SpaceSummary(id = "sp-1", slug = "s1", name = "Space $srv")))
            store.cacheConversations(srv, listOf(ConversationSummary(id = "c-1", title = "Chat $srv")))
            store.cacheMessages(srv, "c-1", listOf(ChatMessage(id = "m-1", conversationId = "c-1", role = ChatMessageRole.USER, content = "Hi $srv", seq = 1L)))
            store.cacheApprovals(srv, listOf(ApprovalItem(id = "ap-1", title = "Appr $srv")))
            store.cacheBrand(srv, BrandConfig(brandName = "Brand $srv"))
            store.enqueueOutboxMutation(
                OutboxMutation(
                    idempotencyKey = "idem-$srv",
                    serverId = srv,
                    mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                    payloadJson = "{}",
                    createdAtEpochMs = 100L,
                ),
            )
        }

        store.wipeServer("srv-a")

        assertTrue(store.readSpaces("srv-a").isEmpty())
        assertTrue(store.readConversations("srv-a").isEmpty())
        assertTrue(store.readMessages("srv-a", "c-1").isEmpty())
        assertTrue(store.readApprovals("srv-a").isEmpty())
        assertNull(store.readBrand("srv-a"))
        assertTrue(store.listPendingOutboxMutations("srv-a").isEmpty())

        assertEquals("Space srv-b", store.readSpaces("srv-b").single().name)
        assertEquals("Chat srv-b", store.readConversations("srv-b").single().title)
        assertEquals("Hi srv-b", store.readMessages("srv-b", "c-1").single().content)
        assertEquals("Appr srv-b", store.readApprovals("srv-b").single().title)
        assertEquals("Brand srv-b", store.readBrand("srv-b")?.brandName)
        assertEquals(1, store.listPendingOutboxMutations("srv-b").size)
    }
}
