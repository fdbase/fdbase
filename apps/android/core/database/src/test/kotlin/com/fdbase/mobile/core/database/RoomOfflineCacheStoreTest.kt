package com.fdbase.mobile.core.database

import app.cash.turbine.test
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class RoomOfflineCacheStoreTest {

    private fun newInMemoryStore(): RoomOfflineCacheStore =
        RoomOfflineCacheStore(
            serverProfileDao = FakeServerProfileDao(),
            spaceCacheDao = FakeSpaceCacheDao(),
            conversationCacheDao = FakeConversationCacheDao(),
            messageCacheDao = FakeMessageCacheDao(),
            approvalCacheDao = FakeApprovalCacheDao(),
            brandCacheDao = FakeBrandCacheDao(),
            outboxMutationDao = FakeOutboxMutationDao(),
        )

    @Test
    fun `enforces strict multi-server isolation and atomic wipeServer on logout`() = runTest {
        val store = newInMemoryStore()

        store.upsertServerProfile(ServerProfile(id = "srv-a", name = "Alpha", baseUrl = "https://a.example", isActive = true))
        store.upsertServerProfile(ServerProfile(id = "srv-b", name = "Beta", baseUrl = "https://b.example", isActive = false))
        assertEquals("srv-a", store.getActiveServerProfile()?.id)

        store.setActiveServer("srv-b")
        assertEquals("srv-b", store.getActiveServerProfile()?.id)

        // Same IDs across two different servers MUST remain completely isolated
        store.cacheSpaces("srv-a", listOf(SpaceSummary(id = "sp-1", slug = "eng", name = "Alpha Eng")))
        store.cacheSpaces("srv-b", listOf(SpaceSummary(id = "sp-1", slug = "eng", name = "Beta Eng")))

        store.cacheConversations("srv-a", listOf(ConversationSummary(id = "c-1", title = "Alpha Chat")))
        store.cacheConversations("srv-b", listOf(ConversationSummary(id = "c-1", title = "Beta Chat")))

        store.cacheMessages(
            "srv-a",
            "c-1",
            listOf(ChatMessage(id = "m-1", conversationId = "c-1", role = ChatMessageRole.USER, content = "Alpha msg")),
        )
        store.cacheMessages(
            "srv-b",
            "c-1",
            listOf(ChatMessage(id = "m-1", conversationId = "c-1", role = ChatMessageRole.USER, content = "Beta msg")),
        )

        store.cacheApprovals("srv-a", listOf(ApprovalItem(id = "ap-1", title = "Alpha Approval", riskLevel = ApprovalRiskLevel.L2)))
        store.cacheApprovals("srv-b", listOf(ApprovalItem(id = "ap-1", title = "Beta Approval", riskLevel = ApprovalRiskLevel.L3)))

        store.cacheBrand("srv-a", BrandConfig(brandName = "Alpha Brand"))
        store.cacheBrand("srv-b", BrandConfig(brandName = "Beta Brand"))

        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-a-1",
                serverId = "srv-a",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = """{"content":"hello alpha"}""",
                createdAtEpochMs = 100L,
            ),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-b-1",
                serverId = "srv-b",
                mutationType = OutboxMutationType.DRAFT_NOTE,
                payloadJson = """{"note":"hello beta"}""",
                createdAtEpochMs = 200L,
            ),
        )

        // Wipe srv-a -> ALL srv-a tables cleared, srv-b completely intact
        store.wipeServer("srv-a")

        assertTrue(store.readSpaces("srv-a").isEmpty())
        assertTrue(store.readConversations("srv-a").isEmpty())
        assertTrue(store.readMessages("srv-a", "c-1").isEmpty())
        assertTrue(store.readApprovals("srv-a").isEmpty())
        assertNull(store.readBrand("srv-a"))
        assertTrue(store.listPendingOutboxMutations("srv-a").isEmpty())

        assertEquals("Beta Eng", store.readSpaces("srv-b").single().name)
        assertEquals("Beta Chat", store.readConversations("srv-b").single().title)
        assertEquals("Beta msg", store.readMessages("srv-b", "c-1").single().content)
        assertEquals("Beta Approval", store.readApprovals("srv-b").single().title)
        assertEquals("Beta Brand", store.readBrand("srv-b")?.brandName)
        assertEquals(1, store.listPendingOutboxMutations("srv-b").size)
    }

    @Test
    fun `outbox accepts safe drafts, tracks retry failures, and blocks high-risk approvals and deletes`() = runTest {
        val store = newInMemoryStore()

        val draft = OutboxMutation(
            idempotencyKey = "idem-draft-1",
            serverId = "srv-1",
            mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
            payloadJson = """{"conversation_id":"c1","content":"offline draft"}""",
            createdAtEpochMs = 1_000L,
        )
        store.enqueueOutboxMutation(draft)
        store.recordOutboxFailure("idem-draft-1", "timeout")

        val pending = store.listPendingOutboxMutations("srv-1")
        assertEquals(1, pending.size)
        assertEquals(1, pending[0].attemptCount)
        assertEquals("timeout", pending[0].lastError)

        // Forbidden mutations MUST throw and MUST NOT enter outbox
        for (forbidden in listOf(
            OutboxMutationType.APPROVAL_DECIDE,
            OutboxMutationType.DELETE_RESOURCE,
            OutboxMutationType.PERMISSION_CHANGE,
        )) {
            assertThrows(ForbiddenOfflineMutationException::class.java) {
                kotlinx.coroutines.runBlocking {
                    store.enqueueOutboxMutation(
                        OutboxMutation(
                            idempotencyKey = "idem-forbidden-${forbidden.name}",
                            serverId = "srv-1",
                            mutationType = forbidden,
                            payloadJson = "{}",
                            createdAtEpochMs = 2_000L,
                        ),
                    )
                }
            }
        }
        assertEquals(1, store.listPendingOutboxMutations("srv-1").size)

        store.removeOutboxMutation("idem-draft-1")
        assertTrue(store.listPendingOutboxMutations("srv-1").isEmpty())
    }

    @Test
    fun `reactive observeSpaces emits live updates scoped to serverId`() = runTest {
        val store = newInMemoryStore()

        store.observeSpaces("srv-live").test {
            assertEquals(emptyList<SpaceSummary>(), awaitItem())
            store.cacheSpaces("srv-live", listOf(SpaceSummary(id = "s1", slug = "ops", name = "Ops")))
            assertEquals(listOf("Ops"), awaitItem().map { it.name })
            store.wipeServer("srv-live")
            assertEquals(emptyList<SpaceSummary>(), awaitItem())
            cancelAndIgnoreRemainingEvents()
        }
    }
}

private class FakeServerProfileDao : ServerProfileDao {
    private val map = linkedMapOf<String, ServerProfileEntity>()
    override suspend fun upsert(entity: ServerProfileEntity) {
        map[entity.serverId] = entity
    }
    override suspend fun listAll(): List<ServerProfileEntity> =
        map.values.sortedBy { it.addedAtEpochMs }
    override suspend fun findById(serverId: String): ServerProfileEntity? = map[serverId]
    override suspend fun findActive(): ServerProfileEntity? = map.values.firstOrNull { it.isActive }
    override suspend fun setActive(serverId: String) {
        for ((k, v) in map.entries.toList()) {
            map[k] = v.copy(isActive = k == serverId)
        }
    }
    override suspend fun deleteById(serverId: String) {
        map.remove(serverId)
    }
}

private class FakeSpaceCacheDao : SpaceCacheDao {
    private val state = MutableStateFlow<List<SpaceCacheEntity>>(emptyList())
    override suspend fun upsertAll(entities: List<SpaceCacheEntity>) {
        val merged = state.value.associateBy { it.serverId to it.id }.toMutableMap()
        for (e in entities) merged[e.serverId to e.id] = e
        state.value = merged.values.toList()
    }
    override suspend fun listByServer(serverId: String): List<SpaceCacheEntity> =
        state.value.filter { it.serverId == serverId }.sortedBy { it.name }
    override fun observeByServer(serverId: String): Flow<List<SpaceCacheEntity>> =
        state.map { list -> list.filter { it.serverId == serverId }.sortedBy { it.name } }
    override suspend fun deleteByServer(serverId: String) {
        state.value = state.value.filterNot { it.serverId == serverId }
    }
}

private class FakeConversationCacheDao : ConversationCacheDao {
    private val state = MutableStateFlow<List<ConversationCacheEntity>>(emptyList())
    override suspend fun upsertAll(entities: List<ConversationCacheEntity>) {
        val merged = state.value.associateBy { it.serverId to it.id }.toMutableMap()
        for (e in entities) merged[e.serverId to e.id] = e
        state.value = merged.values.toList()
    }
    override suspend fun listByServer(serverId: String): List<ConversationCacheEntity> =
        state.value.filter { it.serverId == serverId }
    override fun observeByServer(serverId: String): Flow<List<ConversationCacheEntity>> =
        state.map { list -> list.filter { it.serverId == serverId } }
    override suspend fun deleteByServer(serverId: String) {
        state.value = state.value.filterNot { it.serverId == serverId }
    }
}

private class FakeMessageCacheDao : MessageCacheDao {
    private val state = MutableStateFlow<List<MessageCacheEntity>>(emptyList())

    private fun orderedFor(serverId: String, conversationId: String): List<MessageCacheEntity> =
        state.value
            .filter { it.serverId == serverId && it.conversationId == conversationId }
            .sortedWith(
                compareBy<MessageCacheEntity>(
                    { if (it.seq > 0L) 0 else 1 },
                    { it.seq },
                    { it.cachedAtEpochMs },
                    { it.createdAt.orEmpty() },
                    { it.id },
                ),
            )

    override suspend fun upsertAll(entities: List<MessageCacheEntity>) {
        val merged = state.value.associateBy { it.serverId to it.id }.toMutableMap()
        for (e in entities) merged[e.serverId to e.id] = e
        state.value = merged.values.toList()
    }

    override suspend fun listByConversation(serverId: String, conversationId: String): List<MessageCacheEntity> =
        orderedFor(serverId, conversationId)

    override suspend fun getMessagesPage(
        serverId: String,
        conversationId: String,
        limit: Int,
        offset: Int,
    ): List<MessageCacheEntity> {
        val ordered = orderedFor(serverId, conversationId)
        if (offset >= ordered.size || limit <= 0) return emptyList()
        return ordered.subList(offset, minOf(offset + limit, ordered.size))
    }

    override suspend fun countMessages(serverId: String, conversationId: String): Int =
        state.value.count { it.serverId == serverId && it.conversationId == conversationId }

    override fun observeByConversation(serverId: String, conversationId: String): Flow<List<MessageCacheEntity>> =
        state.map { list -> list.filter { it.serverId == serverId && it.conversationId == conversationId } }

    override suspend fun pruneConversationOverflow(
        serverId: String,
        conversationId: String,
        keepLatest: Int,
    ): Int {
        val ordered = orderedFor(serverId, conversationId)
        val keepIds = ordered.takeLast(keepLatest.coerceAtLeast(0)).map { it.id }.toSet()
        val before = state.value.size
        state.value = state.value.filterNot {
            it.serverId == serverId && it.conversationId == conversationId && it.id !in keepIds
        }
        return before - state.value.size
    }

    override suspend fun pruneExpiredMessages(cutoffEpochMillis: Long): Int {
        val before = state.value.size
        state.value = state.value.filterNot { it.cachedAtEpochMs < cutoffEpochMillis }
        return before - state.value.size
    }

    override suspend fun pruneServerCache(serverId: String): Int {
        val before = state.value.size
        state.value = state.value.filterNot { it.serverId == serverId }
        return before - state.value.size
    }

    override suspend fun deleteByConversation(serverId: String, conversationId: String) {
        state.value = state.value.filterNot { it.serverId == serverId && it.conversationId == conversationId }
    }

    override suspend fun deleteByServer(serverId: String) {
        state.value = state.value.filterNot { it.serverId == serverId }
    }
}

private class FakeApprovalCacheDao : ApprovalCacheDao {
    private val state = MutableStateFlow<List<ApprovalCacheEntity>>(emptyList())
    override suspend fun upsertAll(entities: List<ApprovalCacheEntity>) {
        val merged = state.value.associateBy { it.serverId to it.id }.toMutableMap()
        for (e in entities) merged[e.serverId to e.id] = e
        state.value = merged.values.toList()
    }
    override suspend fun listByServer(serverId: String): List<ApprovalCacheEntity> =
        state.value.filter { it.serverId == serverId }
    override fun observeByServer(serverId: String): Flow<List<ApprovalCacheEntity>> =
        state.map { list -> list.filter { it.serverId == serverId } }
    override suspend fun deleteByServer(serverId: String) {
        state.value = state.value.filterNot { it.serverId == serverId }
    }
}

private class FakeBrandCacheDao : BrandCacheDao {
    private val map = linkedMapOf<String, BrandCacheEntity>()
    override suspend fun upsert(entity: BrandCacheEntity) {
        map[entity.serverId] = entity
    }
    override suspend fun findByServer(serverId: String): BrandCacheEntity? = map[serverId]
    override suspend fun deleteByServer(serverId: String) {
        map.remove(serverId)
    }
}

private class FakeOutboxMutationDao : OutboxMutationDao {
    private val state = MutableStateFlow<Map<String, OutboxMutationEntity>>(linkedMapOf())

    override suspend fun upsert(entity: OutboxMutationEntity) {
        val next = LinkedHashMap(state.value)
        next[entity.idempotencyKey] = entity
        state.value = next
    }
    override suspend fun listAll(): List<OutboxMutationEntity> =
        state.value.values.sortedBy { it.createdAtEpochMs }
    override suspend fun listByServer(serverId: String): List<OutboxMutationEntity> =
        state.value.values.filter { it.serverId == serverId }.sortedBy { it.createdAtEpochMs }
    override fun observeByServer(serverId: String): Flow<List<OutboxMutationEntity>> =
        state.map { map -> map.values.filter { it.serverId == serverId }.sortedBy { it.createdAtEpochMs } }
    override suspend fun findByKey(idempotencyKey: String): OutboxMutationEntity? = state.value[idempotencyKey]
    override suspend fun updatePayload(idempotencyKey: String, payloadJson: String) {
        val current = state.value[idempotencyKey] ?: return
        val next = LinkedHashMap(state.value)
        next[idempotencyKey] = current.copy(payloadJson = payloadJson)
        state.value = next
    }
    override suspend fun recordFailure(idempotencyKey: String, lastError: String?) {
        val current = state.value[idempotencyKey] ?: return
        val next = LinkedHashMap(state.value)
        next[idempotencyKey] = current.copy(
            attemptCount = current.attemptCount + 1,
            lastError = lastError,
        )
        state.value = next
    }
    override suspend fun deleteByKey(idempotencyKey: String) {
        val next = LinkedHashMap(state.value)
        next.remove(idempotencyKey)
        state.value = next
    }
    override suspend fun deleteByServer(serverId: String) {
        val next = LinkedHashMap(state.value)
        val keys = next.values.filter { it.serverId == serverId }.map { it.idempotencyKey }
        for (k in keys) next.remove(k)
        state.value = next
    }
}
