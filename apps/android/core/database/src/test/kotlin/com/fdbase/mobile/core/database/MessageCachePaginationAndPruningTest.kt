package com.fdbase.mobile.core.database

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

/**
 * Real SQLite Room tests verifying indexed pagination, 500-message cap LRU pruning,
 * 30-day TTL expiration, and cross-server isolation on `message_cache`.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MessageCachePaginationAndPruningTest {
    private lateinit var context: Context
    private lateinit var dbName: String
    private var openedDb: FdbaseDatabase? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        dbName = "fdbase_msg_paging_test_${UUID.randomUUID()}.db"
    }

    @After
    fun tearDown() {
        openedDb?.close()
        openedDb = null
        context.deleteDatabase(dbName)
    }

    @Test
    fun paginatesMessagesDeterministicallyAndCountsExactRows() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val store = RoomOfflineCacheStore.fromDatabase(db, clockEpochMs = { 100_000L })
        val manager = CacheMaintenanceManager.fromDatabase(db, clockEpochMs = { 100_000L })

        val messages = (1..25).map { idx ->
            ChatMessage(
                id = "msg-$idx",
                conversationId = "conv-page",
                role = if (idx % 2 == 1) ChatMessageRole.USER else ChatMessageRole.ASSISTANT,
                content = "Message #$idx",
                createdAt = "2026-12-26T00:${idx.toString().padStart(2, '0')}:00Z",
                seq = idx.toLong(),
            )
        }
        store.cacheMessages("srv-page", "conv-page", messages)

        assertEquals(25, manager.countMessages("srv-page", "conv-page"))
        assertEquals(25, store.countMessages("srv-page", "conv-page"))

        val page0 = manager.getMessagesPage("srv-page", "conv-page", limit = 10, offset = 0)
        val page1 = manager.getMessagesPage("srv-page", "conv-page", limit = 10, offset = 10)
        val page2 = store.readMessagesPage("srv-page", "conv-page", limit = 10, offset = 20)
        val page3 = manager.getMessagesPage("srv-page", "conv-page", limit = 10, offset = 30)

        assertEquals((1..10).map { "msg-$it" }, page0.map { it.id })
        assertEquals((11..20).map { "msg-$it" }, page1.map { it.id })
        assertEquals((21..25).map { "msg-$it" }, page2.map { it.id })
        assertTrue(page3.isEmpty())
    }

    @Test
    fun prunesConversationOverflowBeyond500MessageCapKeepingNewest() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val baseTime = 1_700_000_000_000L
        val dao = db.messageCacheDao()
        val manager = CacheMaintenanceManager.fromDatabase(db, clockEpochMs = { baseTime + 1_000_000L })

        // Seed 550 messages in target conversation + 15 messages in sibling conversation
        val targetEntities = (1..550).map { idx ->
            MessageCacheEntity(
                serverId = "srv-cap",
                id = "m-$idx",
                conversationId = "conv-hot",
                role = "USER",
                content = "Body $idx",
                createdAt = "2026-12-26T00:00:00Z",
                cachedAtEpochMs = baseTime + idx.toLong(),
                seq = idx.toLong(),
            )
        }
        val siblingEntities = (1..15).map { idx ->
            MessageCacheEntity(
                serverId = "srv-cap",
                id = "sib-$idx",
                conversationId = "conv-sibling",
                role = "USER",
                content = "Sibling $idx",
                createdAt = "2026-12-26T00:00:00Z",
                cachedAtEpochMs = baseTime + idx.toLong(),
                seq = idx.toLong(),
            )
        }
        dao.upsertAll(targetEntities + siblingEntities)

        assertEquals(550, manager.countMessages("srv-cap", "conv-hot"))
        val deleted = manager.pruneConversationOverflow("srv-cap", "conv-hot")
        assertEquals(50, deleted)
        assertEquals(500, manager.countMessages("srv-cap", "conv-hot"))

        val remaining = dao.listByConversation("srv-cap", "conv-hot")
        assertEquals(500, remaining.size)
        assertEquals("m-51", remaining.first().id)
        assertEquals("m-550", remaining.last().id)

        // Sibling conversation must be untouched
        assertEquals(15, manager.countMessages("srv-cap", "conv-sibling"))
    }

    @Test
    fun prunesExpiredMessagesByDefault30DayTtlAndCustomCutoff() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val dayMs = 24L * 60L * 60L * 1000L
        val now = 1_800_000_000_000L
        val dao = db.messageCacheDao()
        val manager = CacheMaintenanceManager.fromDatabase(db, clockEpochMs = { now })

        dao.upsertAll(
            listOf(
                MessageCacheEntity(
                    serverId = "srv-ttl",
                    id = "old-40d",
                    conversationId = "conv-1",
                    role = "USER",
                    content = "40 days old",
                    cachedAtEpochMs = now - (40L * dayMs),
                    seq = 1L,
                ),
                MessageCacheEntity(
                    serverId = "srv-ttl",
                    id = "old-31d",
                    conversationId = "conv-1",
                    role = "ASSISTANT",
                    content = "31 days old",
                    cachedAtEpochMs = now - (31L * dayMs),
                    seq = 2L,
                ),
                MessageCacheEntity(
                    serverId = "srv-ttl",
                    id = "fresh-29d",
                    conversationId = "conv-1",
                    role = "USER",
                    content = "29 days old",
                    cachedAtEpochMs = now - (29L * dayMs),
                    seq = 3L,
                ),
                MessageCacheEntity(
                    serverId = "srv-ttl",
                    id = "fresh-1d",
                    conversationId = "conv-1",
                    role = "ASSISTANT",
                    content = "1 day old",
                    cachedAtEpochMs = now - dayMs,
                    seq = 4L,
                ),
            ),
        )

        val deleted = manager.pruneExpiredMessages()
        assertEquals(2, deleted)

        val remaining = dao.listByConversation("srv-ttl", "conv-1")
        assertEquals(listOf("fresh-29d", "fresh-1d"), remaining.map { it.id })
    }

    @Test
    fun isolatesPaginationAndPruningAcrossServers() = runBlocking(Dispatchers.IO) {
        val db = FdbaseDatabase.create(context, dbName).also { openedDb = it }
        val baseTime = 1_750_000_000_000L
        val dao = db.messageCacheDao()
        val manager = CacheMaintenanceManager.fromDatabase(db, clockEpochMs = { baseTime + 5_000L })

        // Identical conversationId and message IDs across two servers
        val srvAMessages = (1..12).map { idx ->
            MessageCacheEntity(
                serverId = "srv-alpha",
                id = "shared-$idx",
                conversationId = "conv-shared",
                role = "USER",
                content = "Alpha $idx",
                cachedAtEpochMs = baseTime + idx,
                seq = idx.toLong(),
            )
        }
        val srvBMessages = (1..8).map { idx ->
            MessageCacheEntity(
                serverId = "srv-beta",
                id = "shared-$idx",
                conversationId = "conv-shared",
                role = "USER",
                content = "Beta $idx",
                cachedAtEpochMs = baseTime + idx,
                seq = idx.toLong(),
            )
        }
        dao.upsertAll(srvAMessages + srvBMessages)

        assertEquals(12, manager.countMessages("srv-alpha", "conv-shared"))
        assertEquals(8, manager.countMessages("srv-beta", "conv-shared"))

        // Overflow prune srv-alpha down to 5 -> srv-beta must remain at 8
        val overflowDeleted = manager.pruneConversationOverflow("srv-alpha", "conv-shared", keepLatest = 5)
        assertEquals(7, overflowDeleted)
        assertEquals(5, manager.countMessages("srv-alpha", "conv-shared"))
        assertEquals(8, manager.countMessages("srv-beta", "conv-shared"))

        val alphaPage = manager.getMessagesPage("srv-alpha", "conv-shared", limit = 10, offset = 0)
        assertEquals(listOf("shared-8", "shared-9", "shared-10", "shared-11", "shared-12"), alphaPage.map { it.id })

        // Full server cache prune on srv-alpha -> srv-beta must still be completely intact
        val serverDeleted = manager.pruneServerCache("srv-alpha")
        assertEquals(5, serverDeleted)
        assertEquals(0, manager.countMessages("srv-alpha", "conv-shared"))
        assertEquals(8, manager.countMessages("srv-beta", "conv-shared"))
    }
}
