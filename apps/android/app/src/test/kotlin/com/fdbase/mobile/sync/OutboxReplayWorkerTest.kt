package com.fdbase.mobile.sync

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import com.fdbase.mobile.FDBaseApplication
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.DefaultAppDispatchers
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.FdbaseDatabase
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxChatDraftPayload
import com.fdbase.mobile.core.database.OutboxMarkReadPayload
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.database.OutboxMutationType
import com.fdbase.mobile.core.database.RoomOfflineCacheStore
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.network.ActiveAuthSession
import com.fdbase.mobile.core.network.AgentRunSummary
import com.fdbase.mobile.core.network.ApprovalCountSummary
import com.fdbase.mobile.core.network.CachedResponse
import com.fdbase.mobile.core.network.CancelAgentRunResult
import com.fdbase.mobile.core.network.ConversationUnreadSummary
import com.fdbase.mobile.core.network.CreateAgentRunRequest
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.DecideApprovalResponse
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.FdbNetworkJson
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.MutableActiveServerSessionProvider
import com.fdbase.mobile.core.network.MutableAppForegroundState
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.PairCodeRedeemResponse
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.SendMessageResult
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ServerHealthResponse
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.OidcPkceSession
import com.fdbase.mobile.core.security.ServerCredentials
import com.fdbase.mobile.di.FdbServerRegistry
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
class OutboxReplayWorkerTest {

    private lateinit var context: Context
    private lateinit var dbName: String
    private var db: FdbaseDatabase? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        dbName = "outbox_worker_test_${UUID.randomUUID()}.db"
        val config = Configuration.Builder()
            .setMinimumLoggingLevel(android.util.Log.DEBUG)
            .setExecutor(SynchronousExecutor())
            .build()
        WorkManagerTestInitHelper.initializeTestWorkManager(context, config)
    }

    @After
    fun tearDown() {
        db?.close()
        db = null
        context.deleteDatabase(dbName)
    }

    @Test
    fun applicationImplementsWorkManagerConfigurationProviderAndSchedulerEnqueuesConnectedUniqueWork() = runBlocking {
        assertTrue(Configuration.Provider::class.java.isAssignableFrom(FDBaseApplication::class.java))

        val scheduler = WorkManagerOutboxSyncScheduler(context)
        scheduler.scheduleReplay(serverId = "srv-alpha")

        val infos = WorkManager.getInstance(context)
            .getWorkInfosForUniqueWorkFlow(WorkManagerOutboxSyncScheduler.UNIQUE_WORK_NAME)
            .let { flow ->
                var captured: List<WorkInfo> = emptyList()
                try {
                    flow.collect { list ->
                        captured = list
                        throw kotlinx.coroutines.CancellationException("collected")
                    }
                } catch (_: kotlinx.coroutines.CancellationException) {
                }
                captured
            }
        assertFalse(infos.isEmpty())
        val info = infos.single()
        assertEquals(NetworkType.CONNECTED, info.constraints.requiredNetworkType)
        assertTrue(info.state == WorkInfo.State.ENQUEUED || info.state == WorkInfo.State.RUNNING)
    }

    @Test
    fun outboxReplayWorkerReplaysChatDraftWithIdempotencyHeaderTriggerRunAndMarkReadAgainstLiveMockServer() = runBlocking {
        val mockServer = MockWebServer()
        mockServer.start()
        try {
            val database = FdbaseDatabase.create(context, dbName).also { db = it }
            val store = RoomOfflineCacheStore.fromDatabase(database)
            val baseUrl = mockServer.url("/").toString().trimEnd('/')

            store.upsertServerProfile(
                ServerProfile(
                    id = "srv-live",
                    name = "Live Workspace",
                    baseUrl = baseUrl,
                    isActive = true,
                ),
            )

            // Queue 1: SEND_CHAT_DRAFT
            store.enqueueOutboxMutation(
                OutboxMutation(
                    idempotencyKey = "idem-chat-001",
                    serverId = "srv-live",
                    mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                    payloadJson = FdbNetworkJson.instance.encodeToString(
                        OutboxChatDraftPayload.serializer(),
                        OutboxChatDraftPayload(
                            conversationId = "conv-99",
                            content = "离线编写的周报总结",
                            triggerRun = true,
                        ),
                    ),
                    createdAtEpochMs = 1_000L,
                ),
            )
            // Queue 2: MARK_READ
            store.enqueueOutboxMutation(
                OutboxMutation(
                    idempotencyKey = "mark_read:srv-live:conv-99",
                    serverId = "srv-live",
                    mutationType = OutboxMutationType.MARK_READ,
                    payloadJson = FdbNetworkJson.instance.encodeToString(
                        OutboxMarkReadPayload.serializer(),
                        OutboxMarkReadPayload(
                            conversationId = "conv-99",
                            lastReadSeq = 18L,
                        ),
                    ),
                    createdAtEpochMs = 2_000L,
                ),
            )

            // 1. POST /messages -> 200 OK (no inline run -> worker triggers /trigger-run)
            mockServer.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/json"),
                    body = """{"user_message":{"id":"msg_101","conversation_id":"conv-99","role":"user","content":"离线编写的周报总结","seq":19}}""",
                ),
            )
            // 2. POST /trigger-run -> 200 OK
            mockServer.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/json"),
                    body = """{"run":{"id":"run_55","status":"completed","output":"已收到周报并归档。"}}""",
                ),
            )
            // 3. POST /read -> 200 OK
            mockServer.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/json"),
                    body = """{"ok":true}""",
                ),
            )

            val vault = InMemoryWorkerVault().apply {
                saveCredentials("srv-live", ServerCredentials(bearerToken = "tok-worker-1"))
            }
            val registry = FdbServerRegistry(
                appContext = context,
                credentialVault = vault,
                dispatchers = DefaultAppDispatchers(),
                foregroundState = MutableAppForegroundState(initialForeground = false),
                activeServerSessionProvider = MutableActiveServerSessionProvider(),
            )

            val worker = buildOutboxWorker(store, registry, vault)
            val result = worker.doWork()

            assertEquals(ListenableWorker.Result.success(), result)
            assertTrue(store.listAllPendingOutboxMutations().isEmpty())

            val req1 = mockServer.takeRequest()
            assertEquals("/api/v1/conversations/conv-99/messages/stream", req1.target)
            assertEquals("idem-chat-001", req1.headers["Idempotency-Key"])
            assertEquals("Bearer tok-worker-1", req1.headers["Authorization"])

            val req2 = mockServer.takeRequest()
            assertEquals("/api/v1/conversations/conv-99/trigger-run", req2.target)
            assertEquals("idem-chat-001:run", req2.headers["Idempotency-Key"])

            val req3 = mockServer.takeRequest()
            assertEquals("/api/v1/conversations/conv-99/read", req3.target)

            // Verify delivered user + completed assistant reply were cached locally
            val cachedMsgs = store.readMessages("srv-live", "conv-99")
            assertEquals(2, cachedMsgs.size)
            assertEquals("离线编写的周报总结", cachedMsgs[0].content)
            assertEquals("已收到周报并归档。", cachedMsgs[1].content)
        } finally {
            mockServer.close()
        }
    }

    @Test
    fun permanent4xxDropsMutationWithoutInfiniteRetryWhile429And5xxRecordAttemptAndReturnRetry() = runBlocking {
        val closedServer = MockWebServer()
        closedServer.start()
        val closedUrl = closedServer.url("/").toString().trimEnd('/')
        closedServer.close()

        val database = FdbaseDatabase.create(context, dbName).also { db = it }
        val store = RoomOfflineCacheStore.fromDatabase(database)
        store.upsertServerProfile(
            ServerProfile(id = "srv-err", name = "Err Server", baseUrl = closedUrl, isActive = true),
        )

        // 1. Permanent 422 validation failure -> dropped immediately, returns Success (not Retry!)
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-422",
                serverId = "srv-err",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = """{"conversation_id":"c1","content":"bad draft"}""",
                createdAtEpochMs = 100L,
            ),
        )
        val api422 = StubReplayApiClient(
            sendOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(422))),
        )
        val outcome422 = OutboxMutationReplayer(store, api422).replayPending()
        assertFalse(outcome422.shouldRetry)
        assertEquals(1, outcome422.droppedPermanentCount)
        assertTrue(store.listAllPendingOutboxMutations().isEmpty())

        // 2. HTTP 429 rate limit + HTTP 503 server error -> retained, attempt_count incremented, shouldRetry = true
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-429",
                serverId = "srv-err",
                mutationType = OutboxMutationType.MARK_READ,
                payloadJson = """{"conversation_id":"c1","last_read_seq":7}""",
                createdAtEpochMs = 200L,
            ),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-503",
                serverId = "srv-err",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = """{"conversation_id":"c2","content":"retry me"}""",
                createdAtEpochMs = 300L,
            ),
        )
        val apiRetry = StubReplayApiClient(
            sendOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(503))),
            markReadOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(429))),
        )
        val outcomeRetry = OutboxMutationReplayer(store, apiRetry).replayPending()
        assertTrue(outcomeRetry.shouldRetry)
        assertEquals(2, outcomeRetry.retryableFailureCount)

        val remaining = store.listAllPendingOutboxMutations()
        assertEquals(2, remaining.size)
        assertTrue(remaining.all { it.attemptCount == 1 })

        // Verify actual Worker returns Result.retry() when authenticated server endpoint is unreachable
        val errVault = InMemoryWorkerVault().apply {
            saveCredentials("srv-err", ServerCredentials(bearerToken = "tok-err"))
        }
        val workerRegistry = FdbServerRegistry(
            appContext = context,
            credentialVault = errVault,
            dispatchers = DefaultAppDispatchers(),
            foregroundState = MutableAppForegroundState(initialForeground = false),
            activeServerSessionProvider = MutableActiveServerSessionProvider(),
        )
        val retryResult = buildOutboxWorker(store, workerRegistry, errVault).doWork()
        assertEquals(ListenableWorker.Result.retry(), retryResult)
    }

    @Test
    fun twoPhaseHalfSuccessPersistsDeliveredUserMessageIdAndSkipsSendMessageOnRetry() = runBlocking {
        val database = FdbaseDatabase.create(context, dbName).also { db = it }
        val store = RoomOfflineCacheStore.fromDatabase(database)
        store.upsertServerProfile(
            ServerProfile(id = "srv-2p", name = "TwoPhase", baseUrl = "https://two.example", isActive = true),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-2p-1",
                serverId = "srv-2p",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = FdbNetworkJson.instance.encodeToString(
                    OutboxChatDraftPayload.serializer(),
                    OutboxChatDraftPayload(conversationId = "conv-2p", content = "两阶段幂等测试", triggerRun = true),
                ),
                createdAtEpochMs = 1_000L,
            ),
        )

        val vault = InMemoryWorkerVault().apply {
            saveCredentials("srv-2p", ServerCredentials(bearerToken = "tok-2p"))
        }

        // Pass 1: sendMessage succeeds (seq=10), triggerConversationRun fails with 503
        val apiPass1 = StubReplayApiClient(
            sendOutcome = AppResult.Success(
                SendMessageResult(
                    userMessage = ChatMessage(
                        id = "srv_msg_10",
                        conversationId = "conv-2p",
                        role = ChatMessageRole.USER,
                        content = "两阶段幂等测试",
                        seq = 10L,
                    ),
                    lastSeq = 10L,
                ),
            ),
            triggerOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(503))),
        )
        val outcome1 = OutboxMutationReplayer(store, apiPass1, credentialVault = vault).replayPending()
        assertTrue(outcome1.shouldRetry)
        assertEquals(1, apiPass1.sendCalls)
        assertEquals(1, apiPass1.triggerCalls)

        // Verify deliveredUserMessageId and deliveredSeq were persisted into outbox payload
        val pendingAfterPass1 = store.listPendingOutboxMutations("srv-2p").single()
        val updatedPayload = FdbNetworkJson.instance.decodeFromString(
            OutboxChatDraftPayload.serializer(),
            pendingAfterPass1.payloadJson,
        )
        assertEquals("srv_msg_10", updatedPayload.deliveredUserMessageId)
        assertEquals(10L, updatedPayload.deliveredSeq)
        assertEquals(listOf("srv_msg_10"), store.readMessages("srv-2p", "conv-2p").map { it.id })

        // Pass 2: triggerConversationRun succeeds -> MUST NOT re-call sendMessage
        val apiPass2 = StubReplayApiClient(
            sendOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(500))),
            triggerOutcome = AppResult.Success(
                TriggerConversationRunResult(
                    run = AgentRunSummary(id = "run_2p", status = "completed", output = "两阶段恢复回复"),
                ),
            ),
        )
        val outcome2 = OutboxMutationReplayer(store, apiPass2, credentialVault = vault).replayPending()
        assertFalse(outcome2.shouldRetry)
        assertEquals(1, outcome2.succeededCount)
        assertEquals(0, apiPass2.sendCalls)
        assertEquals(1, apiPass2.triggerCalls)
        assertTrue(store.listAllPendingOutboxMutations().isEmpty())

        val cachedAfterPass2 = store.readMessages("srv-2p", "conv-2p")
        assertEquals(2, cachedAfterPass2.size)
        assertEquals("srv_msg_10", cachedAfterPass2[0].id)
        assertEquals("两阶段恢复回复", cachedAfterPass2[1].content)
        assertEquals(11L, cachedAfterPass2[1].seq)
    }

    @Test
    fun logoutRaceWipeServerDuringInFlightHttpPreventsDirtyWriteToMessageCacheAndSkipsUnauthenticated() = runBlocking {
        val database = FdbaseDatabase.create(context, dbName).also { db = it }
        val store = RoomOfflineCacheStore.fromDatabase(database)
        store.upsertServerProfile(
            ServerProfile(id = "srv-logout", name = "Logout", baseUrl = "https://logout.example", isActive = true),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-logout-1",
                serverId = "srv-logout",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = FdbNetworkJson.instance.encodeToString(
                    OutboxChatDraftPayload.serializer(),
                    OutboxChatDraftPayload(conversationId = "conv-logout", content = "登出竞态消息", triggerRun = true),
                ),
                createdAtEpochMs = 1_000L,
            ),
        )

        // 1. Unauthenticated server (no credentials) is skipped cleanly without network call or retry loop
        val emptyVault = InMemoryWorkerVault()
        val apiNoCreds = StubReplayApiClient()
        val skippedOutcome = OutboxMutationReplayer(store, apiNoCreds, credentialVault = emptyVault).replayPending()
        assertFalse(skippedOutcome.shouldRetry)
        assertEquals(1, skippedOutcome.skippedUnauthenticatedCount)
        assertEquals(0, apiNoCreds.sendCalls)

        // 2. Authenticated server logs out (`wipeServer` + `clearServer`) while HTTP sendMessage is in flight
        val activeVault = InMemoryWorkerVault().apply {
            saveCredentials("srv-logout", ServerCredentials(bearerToken = "tok-logout"))
        }
        val racingApi = StubReplayApiClient(
            onSendInvoked = {
                store.wipeServer("srv-logout")
                activeVault.clearServer("srv-logout")
            },
            sendOutcome = AppResult.Success(
                SendMessageResult(
                    userMessage = ChatMessage(
                        id = "dirty_user_msg",
                        conversationId = "conv-logout",
                        role = ChatMessageRole.USER,
                        content = "登出竞态消息",
                        seq = 5L,
                    ),
                    run = AgentRunSummary(id = "inline_run", status = "completed"),
                ),
            ),
        )
        val raceOutcome = OutboxMutationReplayer(store, racingApi, credentialVault = activeVault).replayPending()
        assertFalse(raceOutcome.shouldRetry)
        assertEquals(1, racingApi.sendCalls)
        assertEquals(0, racingApi.triggerCalls)
        // message_cache and outbox_mutations MUST remain completely empty (zero dirty write)
        assertTrue(store.readMessages("srv-logout", "conv-logout").isEmpty())
        assertTrue(store.listPendingOutboxMutations("srv-logout").isEmpty())
    }

    @Test
    fun http401PausesOutboxMutationForReauthWithoutDeletingIt() = runBlocking {
        val database = FdbaseDatabase.create(context, dbName).also { db = it }
        val store = RoomOfflineCacheStore.fromDatabase(database)
        store.upsertServerProfile(
            ServerProfile(id = "srv-401", name = "Auth Expired", baseUrl = "https://auth401.example", isActive = true),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-401-draft",
                serverId = "srv-401",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = FdbNetworkJson.instance.encodeToString(
                    OutboxChatDraftPayload.serializer(),
                    OutboxChatDraftPayload(conversationId = "conv-401", content = "登录过期时保留的草稿", triggerRun = true),
                ),
                createdAtEpochMs = 1_000L,
            ),
        )

        val api401 = StubReplayApiClient(
            sendOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(401))),
        )
        val outcome = OutboxMutationReplayer(store, api401).replayPending()

        assertEquals(0, outcome.droppedPermanentCount)
        assertEquals(1, outcome.pausedForReauthCount)
        assertFalse(outcome.shouldRetry)

        val remaining = store.listAllPendingOutboxMutations()
        assertEquals(1, remaining.size)
        assertEquals("idem-401-draft", remaining.single().idempotencyKey)
    }

    @Test
    fun repeated5xxAnd429StopRetryingOnceMaxAttemptCapReached() = runBlocking {
        val database = FdbaseDatabase.create(context, dbName).also { db = it }
        val store = RoomOfflineCacheStore.fromDatabase(database)
        store.upsertServerProfile(
            ServerProfile(id = "srv-cap", name = "Retry Cap", baseUrl = "https://cap.example", isActive = true),
        )
        store.enqueueOutboxMutation(
            OutboxMutation(
                idempotencyKey = "idem-cap-503",
                serverId = "srv-cap",
                mutationType = OutboxMutationType.SEND_CHAT_DRAFT,
                payloadJson = """{"conversation_id":"c-cap","content":"retry capped"}""",
                createdAtEpochMs = 1_000L,
            ),
        )

        val api503 = StubReplayApiClient(
            sendOutcome = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(503))),
        )
        val replayer = OutboxMutationReplayer(store, api503, maxRetryAttempts = 3)

        val pass1 = replayer.replayPending()
        assertTrue(pass1.shouldRetry)
        assertEquals(1, pass1.retryableFailureCount)

        val pass2 = replayer.replayPending()
        assertTrue(pass2.shouldRetry)
        assertEquals(1, pass2.retryableFailureCount)

        // 3rd failure hits maxRetryAttempts = 3 -> stops retrying infinitely
        val pass3 = replayer.replayPending()
        assertFalse(pass3.shouldRetry)
        assertEquals(0, pass3.retryableFailureCount)
        assertEquals(1, pass3.exhaustedRetryCount)

        // Subsequent pass skips exhausted mutation without issuing another network request
        val callsBeforePass4 = api503.sendCalls
        val pass4 = replayer.replayPending()
        assertFalse(pass4.shouldRetry)
        assertEquals(1, pass4.exhaustedRetryCount)
        assertEquals(callsBeforePass4, api503.sendCalls)
    }

    @Test
    fun rapidScheduleReplayUsesKeepPolicyWithoutStackingRedundantJobs() = runBlocking {
        val scheduler = WorkManagerOutboxSyncScheduler(context)
        repeat(5) {
            scheduler.scheduleReplay(serverId = "srv-rapid")
        }

        val infos = WorkManager.getInstance(context)
            .getWorkInfosForUniqueWorkFlow(WorkManagerOutboxSyncScheduler.UNIQUE_WORK_NAME)
            .let { flow ->
                var captured: List<WorkInfo> = emptyList()
                try {
                    flow.collect { list ->
                        captured = list
                        throw kotlinx.coroutines.CancellationException("collected")
                    }
                } catch (_: kotlinx.coroutines.CancellationException) {
                }
                captured
            }
        assertEquals(1, infos.size)
    }

    private fun buildOutboxWorker(
        store: OfflineCacheStore,
        registry: FdbServerRegistry,
        credentialVault: CredentialVault,
    ): OutboxReplayWorker {
        val factory = object : WorkerFactory() {
            override fun createWorker(
                appContext: Context,
                workerClassName: String,
                workerParameters: WorkerParameters,
            ): ListenableWorker = OutboxReplayWorker(
                appContext = appContext,
                workerParams = workerParameters,
                offlineCacheStore = store,
                serverRegistry = registry,
                credentialVault = credentialVault,
            )
        }
        return TestListenableWorkerBuilder<OutboxReplayWorker>(context)
            .setWorkerFactory(factory)
            .build()
    }
}

private class InMemoryWorkerVault : CredentialVault {
    private val creds = HashMap<String, ServerCredentials>()
    private var oidc: OidcPkceSession? = null

    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) {
        creds[serverId] = credentials
    }
    override suspend fun readCredentials(serverId: String): ServerCredentials? = creds[serverId]
    override suspend fun saveBearerToken(serverId: String, token: String) {
        val cur = creds[serverId] ?: ServerCredentials()
        creds[serverId] = cur.copy(bearerToken = token)
    }
    override suspend fun readBearerToken(serverId: String): String? = creds[serverId]?.bearerToken
    override suspend fun saveSessionCookie(serverId: String, cookie: String) {
        val cur = creds[serverId] ?: ServerCredentials()
        creds[serverId] = cur.copy(sessionCookie = cookie)
    }
    override suspend fun readSessionCookie(serverId: String): String? = creds[serverId]?.sessionCookie
    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) {
        val cur = creds[serverId] ?: ServerCredentials()
        creds[serverId] = cur.copy(spkiPins = pins)
    }
    override suspend fun readSpkiPins(serverId: String): Set<String> = creds[serverId]?.spkiPins.orEmpty()
    override suspend fun clearServer(serverId: String) {
        creds.remove(serverId)
    }
    override suspend fun savePendingOidcSession(session: OidcPkceSession) {
        oidc = session
    }
    override suspend fun readPendingOidcSession(): OidcPkceSession? = oidc
    override suspend fun clearPendingOidcSession() {
        oidc = null
    }
}

private class StubReplayApiClient(
    private val sendOutcome: AppResult<SendMessageResult> = AppResult.Success(
        SendMessageResult(run = AgentRunSummary(id = "r1", status = "running")),
    ),
    private val triggerOutcome: AppResult<TriggerConversationRunResult> = AppResult.Success(
        TriggerConversationRunResult(run = AgentRunSummary(id = "r1", status = "running")),
    ),
    private val markReadOutcome: AppResult<Boolean> = AppResult.Success(true),
    private val onSendInvoked: (suspend () -> Unit)? = null,
) : FdbaseApiClient {
    var sendCalls: Int = 0
    var triggerCalls: Int = 0
    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> = AppResult.Success(ServerCapabilities())
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> = AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(baseUrl: String, ifNoneMatch: String?): AppResult<CachedResponse<ServerCapabilities>> =
        AppResult.Success(CachedResponse(ServerCapabilities(), null, false))
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> = AppResult.Success(BrandConfig())
    override suspend fun login(endpoint: ServerEndpoint, request: LoginRequest): AppResult<LoginResponse> = AppResult.Success(LoginResponse())
    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> = AppResult.Success(emptyList())
    override suspend fun revokeAuthSession(endpoint: ServerEndpoint, sessionId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun previewPairCode(baseUrl: String, code: String): AppResult<PairCodePreview> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun redeemPairCode(baseUrl: String, request: PairCodeRedeemRequest): AppResult<PairCodeRedeemResponse> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> = AppResult.Success(emptyList())
    override suspend fun exchangeDesktopOidcCode(baseUrl: String, request: DesktopExchangeRequest): AppResult<LoginResponse> =
        AppResult.Success(LoginResponse())
    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> = AppResult.Success(emptyList())
    override suspend fun fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?): AppResult<List<FileTreeNode>> =
        AppResult.Success(emptyList())
    override suspend fun fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String): AppResult<SpaceFileContent> =
        AppResult.Success(SpaceFileContent())
    override suspend fun search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?): AppResult<List<SearchHit>> =
        AppResult.Success(emptyList())
    override suspend fun listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ConversationSummary>> =
        AppResult.Success(emptyList())
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> =
        AppResult.Success(ConversationSummary(id = "c1", title = "Chat"))
    override suspend fun fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<ConversationUnreadSummary> =
        AppResult.Success(ConversationUnreadSummary())
    override suspend fun listMessages(endpoint: ServerEndpoint, conversationId: String, afterSeq: Long?, limit: Int?): AppResult<List<ChatMessage>> =
        AppResult.Success(emptyList())
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest): AppResult<SendMessageResult> {
        sendCalls++
        onSendInvoked?.invoke()
        return sendOutcome
    }
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest, idempotencyKey: String?): AppResult<SendMessageResult> {
        sendCalls++
        onSendInvoked?.invoke()
        return sendOutcome
    }
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest): AppResult<TriggerConversationRunResult> {
        triggerCalls++
        return triggerOutcome
    }
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest, idempotencyKey: String?): AppResult<TriggerConversationRunResult> {
        triggerCalls++
        return triggerOutcome
    }
    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> =
        AppResult.Success(true)
    override suspend fun markConversationRead(endpoint: ServerEndpoint, conversationId: String, lastReadSeq: Long): AppResult<Boolean> =
        markReadOutcome
    override suspend fun createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest): AppResult<StartAgentRunResult> =
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "r1", status = "queued")))
    override suspend fun listAgentRuns(endpoint: ServerEndpoint, spaceSlug: String?, conversationId: String?, status: String?, limit: Int?, offset: Int?): AppResult<List<HeadlessAgentRun>> =
        AppResult.Success(emptyList())
    override suspend fun getAgentRun(endpoint: ServerEndpoint, runId: String): AppResult<GetAgentRunResult> =
        AppResult.Success(GetAgentRunResult(run = HeadlessAgentRun(id = runId, status = "completed")))
    override suspend fun cancelAgentRun(endpoint: ServerEndpoint, runId: String, reason: String?): AppResult<CancelAgentRunResult> =
        AppResult.Success(CancelAgentRunResult(canceled = true))
    override suspend fun listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ApprovalItem>> =
        AppResult.Success(emptyList())
    override suspend fun fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?): AppResult<ApprovalCountSummary> =
        AppResult.Success(ApprovalCountSummary())
    override suspend fun fetchApproval(endpoint: ServerEndpoint, approvalId: String): AppResult<ApprovalItem> =
        AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
    override suspend fun fetchApprovalTimeline(endpoint: ServerEndpoint, approvalId: String): AppResult<List<ApprovalTimelineEntry>> =
        AppResult.Success(emptyList())
    override suspend fun decideApproval(endpoint: ServerEndpoint, approvalId: String, decision: ApprovalDecision, idempotencyKey: String): AppResult<DecideApprovalResponse> =
        AppResult.Success(DecideApprovalResponse())
    override suspend fun fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?): AppResult<DashboardOverview> =
        AppResult.Success(DashboardOverview())
    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> = AppResult.Success(UiManifest())
    override suspend fun invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryParams: Map<String, String>, bodyJson: String?, idempotencyKey: String?, extraHeaders: Map<String, String>): AppResult<String> =
        AppResult.Success("{}")
}
