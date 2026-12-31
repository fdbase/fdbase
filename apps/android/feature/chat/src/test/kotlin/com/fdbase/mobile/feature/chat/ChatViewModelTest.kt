package com.fdbase.mobile.feature.chat

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxChatDraftPayload
import com.fdbase.mobile.core.database.OutboxMarkReadPayload
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.database.OutboxMutationType
import com.fdbase.mobile.core.database.OutboxSyncScheduler
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStepStatus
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
import com.fdbase.mobile.core.model.SseFrame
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
import com.fdbase.mobile.core.network.FdbSseClient
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.PairCodeRedeemRequest
import com.fdbase.mobile.core.network.PairCodeRedeemResponse
import com.fdbase.mobile.core.network.SendMessageRequest
import com.fdbase.mobile.core.network.SendMessageResult
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ServerHealthResponse
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.network.StartAgentRunResult
import com.fdbase.mobile.core.network.SteerAgentRunRequest
import com.fdbase.mobile.core.network.SteerAgentRunResult
import com.fdbase.mobile.core.network.SubmitClarificationRequest
import com.fdbase.mobile.core.network.SubmitClarificationResult
import com.fdbase.mobile.core.network.TriggerConversationRunRequest
import com.fdbase.mobile.core.network.TriggerConversationRunResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class ChatViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://chat.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `loadMessages fetches history and caches offline`() = runTest {
        val api = FakeChatApiClient().apply {
            historyMessages = listOf(
                ChatMessage(id = "m1", conversationId = "conv_1", role = ChatMessageRole.USER, content = "你好"),
                ChatMessage(id = "m2", conversationId = "conv_1", role = ChatMessageRole.ASSISTANT, content = "请问有什么可以帮您？"),
            )
        }
        val cache = FakeChatCacheStore()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
        )

        vm.loadMessages()
        advanceUntilIdle()

        assertEquals(2, vm.uiState.value.messages.size)
        assertEquals(2, cache.readMessages(endpoint.serverId, "conv_1").size)
    }

    @Test
    fun `sendMessage streams text_delta and aggregates tool_start and tool_end into L0 summary`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            sendResult = AppResult.Success(
                SendMessageResult(
                    run = AgentRunSummary(id = "run_42", status = "running"),
                    userMessage = ChatMessage(
                        id = "u_msg_1",
                        conversationId = "conv_1",
                        role = ChatMessageRole.USER,
                        content = "汇总季度数据",
                    ),
                ),
            )
        }
        val cache = FakeChatCacheStore()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = cache,
        )

        vm.onComposerInputChanged("汇总季度数据")
        vm.sendMessage()
        advanceUntilIdle()

        assertTrue(vm.uiState.value.isStreaming)
        assertEquals("run_42", vm.uiState.value.activeRunId)

        // Emit tool_start -> tool_end -> text_delta -> text_delta -> done
        sseFlow.emit(
            SseFrame(
                id = "1",
                event = "tool_start",
                data = """{"step_id":"st1","tool_name":"kb_search","human_summary":"检索财务文档"}""",
                seq = 1L,
            ),
        )
        advanceUntilIdle()
        val runningTurn = vm.uiState.value.streamingTurn
        assertNotNull(runningTurn)
        assertEquals(1, runningTurn!!.toolSteps.size)
        assertEquals(ChatToolStepStatus.RUNNING, runningTurn.toolSteps.single().status)

        sseFlow.emit(
            SseFrame(
                id = "2",
                event = "tool_end",
                data = """{"step_id":"st1","tool_name":"kb_search","status":"completed","duration_ms":120}""",
                seq = 2L,
            ),
        )
        sseFlow.emit(SseFrame(id = "3", event = "text_delta", data = """{"delta":"本季度营收"}""", seq = 3L))
        sseFlow.emit(SseFrame(id = "4", event = "text_delta", data = """{"delta":"同比增长 18%。"}""", seq = 4L))
        sseFlow.emit(SseFrame(id = "5", event = "done", data = """{}""", seq = 5L))
        advanceUntilIdle()

        val finalState = vm.uiState.value
        assertFalse(finalState.isStreaming)
        val assistantItem = finalState.messages.last()
        assertEquals("本季度营收同比增长 18%。", assistantItem.message.content)
        assertEquals("已查阅 1 项资料", assistantItem.l0ToolSummary)
        assertEquals(ChatToolStepStatus.COMPLETED, assistantItem.message.toolSteps.single().status)
    }

    @Test
    fun `auth_revoked SSE frame terminates streaming and emits SessionRevoked effect`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.effects.test {
            vm.startSseStream(runId = "run_9")
            advanceUntilIdle()

            sseFlow.emit(
                SseFrame(
                    event = FdbSseClient.EVENT_AUTH_REVOKED,
                    data = """{"status":401}""",
                ),
            )
            advanceUntilIdle()

            assertEquals(ChatEffect.SessionRevoked, awaitItem())
            assertTrue(vm.uiState.value.sessionRevoked)
            assertFalse(vm.uiState.value.isStreaming)
        }
    }

    @Test
    fun `stopRun calls stopConversation API and stops streaming`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_stop_test")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isStreaming)

        vm.stopRun()
        advanceUntilIdle()

        assertEquals(1, api.stopCalls)
        assertEquals(1, api.cancelAgentRunCalls)
        assertEquals("run_stop_test", api.lastCanceledRunId)
        assertFalse(vm.uiState.value.isStreaming)
    }

    @Test
    fun `sendMessage triggers workspace-hub-chat trigger-run when POST messages returns direct Message without inline run`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            sendResult = AppResult.Success(
                SendMessageResult(
                    userMessage = ChatMessage(
                        id = "44",
                        conversationId = "conv_1",
                        role = ChatMessageRole.USER,
                        content = "总结架构迁移",
                        seq = 8L,
                    ),
                    run = null,
                    lastSeq = 8L,
                ),
            )
            triggerRunResult = AppResult.Success(
                TriggerConversationRunResult(
                    run = AgentRunSummary(id = "run_headless_88", status = "queued"),
                ),
            )
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.onComposerInputChanged("总结架构迁移")
        vm.sendMessage()
        advanceUntilIdle()

        assertEquals(1, api.triggerRunCalls)
        assertEquals("run_headless_88", vm.uiState.value.activeRunId)
        assertTrue(vm.uiState.value.isStreaming)

        sseFlow.emit(
            SseFrame(
                id = "9",
                event = "agent.run.completed",
                seq = 9L,
                data = """{"id":45,"conversation_id":"conv_1","seq":9,"sender_type":"agent","content_md":"迁移已完成。","run_id":"run_headless_88","status":"complete"}""",
            ),
        )
        advanceUntilIdle()

        assertFalse(vm.uiState.value.isStreaming)
        assertEquals("迁移已完成。", vm.uiState.value.messages.last().message.content)
    }

    @Test
    fun `degrades gracefully when hub-chat plugin returns 404 or emits plugin_unavailable SSE frame`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api404 = FakeChatApiClient().apply {
            listMessagesResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.HttpStatus(404)),
            )
        }
        val vm404 = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = api404,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )
        vm404.loadMessages()
        advanceUntilIdle()

        assertTrue(vm404.uiState.value.isChatUnavailable)
        assertFalse(vm404.uiState.value.isOffline)
        assertFalse(vm404.uiState.value.canSend)

        val vmSse = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_1",
            apiClient = FakeChatApiClient(),
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )
        vmSse.startSseStream(runId = "run_1")
        advanceUntilIdle()
        sseFlow.emit(SseFrame(event = FdbSseClient.EVENT_PLUGIN_UNAVAILABLE, data = """{"status":404}"""))
        advanceUntilIdle()

        assertTrue(vmSse.uiState.value.isChatUnavailable)
        assertFalse(vmSse.uiState.value.isStreaming)
    }

    @Test
    fun `enveloped fdbased SSE frames unwrap tool_start, tool_end, text_delta, ignore older run_id, and finalize on run dot completed`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_live",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.loadMessages()
        advanceUntilIdle()
        vm.startSseStream(runId = "run_live_1")
        advanceUntilIdle()

        // Replayed terminal frame from a prior run must be ignored
        sseFlow.emit(
            SseFrame(
                id = "5",
                event = "run.completed",
                seq = 5L,
                data = """{"seq":5,"type":"run.completed","data":{"run_id":"run_older_0","message_id":2}}""",
            ),
        )
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isStreaming)

        sseFlow.emit(
            SseFrame(
                id = "6",
                event = "tool_start",
                seq = 6L,
                data = """{"seq":6,"type":"tool_start","data":{"run_id":"run_live_1","tool_call_id":"tc_kb","tool_name":"kb_search","payload":{"query":"status"}}}""",
            ),
        )
        sseFlow.emit(
            SseFrame(
                id = "7",
                event = "tool_end",
                seq = 7L,
                data = """{"seq":7,"type":"tool_end","data":{"run_id":"run_live_1","tool_call_id":"tc_kb","tool_name":"kb_search","payload":{"duration_ms":12,"status":"ok","is_error":false,"summary":"Matched 1 document"}}}""",
            ),
        )
        sseFlow.emit(
            SseFrame(
                id = "8",
                event = "text_delta",
                seq = 8L,
                data = """{"seq":8,"type":"text_delta","data":{"run_id":"run_live_1","delta":"Everything is green."}}""",
            ),
        )
        sseFlow.emit(
            SseFrame(
                id = "9",
                event = "run.completed",
                seq = 9L,
                data = """{"seq":9,"type":"run.completed","data":{"run_id":"run_live_1","message_id":9}}""",
            ),
        )
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isStreaming)
        val assistant = state.messages.last().message
        assertEquals(ChatMessageRole.ASSISTANT, assistant.role)
        assertEquals("Everything is green.", assistant.content)
        assertEquals(1, assistant.toolSteps.size)
        assertEquals(ChatToolStepStatus.COMPLETED, assistant.toolSteps.single().status)
        assertEquals(12L, assistant.toolSteps.single().durationMs)
        assertEquals("Matched 1 document", assistant.toolSteps.single().humanSummary)
        assertEquals("conv_live" to 9L, api.lastMarkedRead)
    }

    @Test
    fun `blank conversationId resolves existing or creates new conversation without requesting default`() = runTest {
        val api = FakeChatApiClient().apply {
            conversationsList = emptyList()
            createdConversation = ConversationSummary(id = "conv_created_99", title = "新对话")
            historyMessages = listOf(
                ChatMessage(id = "m10", conversationId = "conv_created_99", role = ChatMessageRole.ASSISTANT, content = "欢迎", seq = 10L),
            )
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.loadMessages()
        advanceUntilIdle()

        assertEquals("conv_created_99", vm.uiState.value.conversationId)
        assertEquals(1, api.createConversationCalls)
        assertFalse(api.requestedMessageConversationIds.contains("default"))
        assertEquals("conv_created_99" to 10L, api.lastMarkedRead)
    }

    @Test
    fun `offline sendMessage enqueues SEND_CHAT_DRAFT, renders optimistic pending draft bubble, and schedules WorkManager replay`() = runTest {
        val cache = FakeChatCacheStore().apply {
            cacheMessages(
                endpoint.serverId,
                "conv_offline",
                listOf(
                    ChatMessage(id = "m_hist", conversationId = "conv_offline", role = ChatMessageRole.ASSISTANT, content = "缓存消息", seq = 3L),
                ),
            )
        }
        val api = FakeChatApiClient().apply {
            listMessagesResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")),
            )
            sendResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")),
            )
        }
        val scheduler = FakeOutboxSyncScheduler()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_offline",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            outboxSyncScheduler = scheduler,
            clockEpochMs = { 1700000000000L },
        )

        vm.loadMessages()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isOffline)

        // Offline state must NOT lock sending when conversationId is bound
        vm.onComposerInputChanged("断网期间记录一条巡检纪要")
        assertTrue(vm.uiState.value.canSend)

        vm.sendMessage()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertEquals("", state.composerInput)
        assertNull(state.error)
        assertEquals(2, state.messages.size)
        val draftItem = state.messages.last()
        assertTrue(draftItem.isPendingOutbox)
        assertNotNull(draftItem.outboxIdempotencyKey)
        assertEquals("断网期间记录一条巡检纪要", draftItem.message.content)
        assertEquals(ChatMessageRole.USER, draftItem.message.role)

        val queued = cache.listPendingOutboxMutations(endpoint.serverId)
        assertEquals(1, queued.size)
        val mutation = queued.single()
        assertEquals(OutboxMutationType.SEND_CHAT_DRAFT, mutation.mutationType)
        assertEquals(draftItem.outboxIdempotencyKey, mutation.idempotencyKey)
        val decoded = FdbNetworkJson.instance.decodeFromString(OutboxChatDraftPayload.serializer(), mutation.payloadJson)
        assertEquals("conv_offline", decoded.conversationId)
        assertEquals("断网期间记录一条巡检纪要", decoded.content)
        assertTrue(decoded.triggerRun)
        assertEquals(listOf("srv_1"), scheduler.scheduledServerIds)

        // Reloading while still offline preserves the pending draft bubble without duplication
        vm.loadMessages()
        advanceUntilIdle()
        assertEquals(2, vm.uiState.value.messages.size)
        assertTrue(vm.uiState.value.messages.last().isPendingOutbox)
    }

    @Test
    fun `online sendMessage falling into sudden network failure degrades to pending outbox draft and schedules replay`() = runTest {
        val cache = FakeChatCacheStore()
        val api = FakeChatApiClient().apply {
            sendResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("socket_reset")),
            )
        }
        val scheduler = FakeOutboxSyncScheduler()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_drop",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            outboxSyncScheduler = scheduler,
        )

        vm.onComposerInputChanged("网络抖动时发出的指令")
        vm.sendMessage()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertTrue(state.isOffline)
        assertNull(state.error)
        assertEquals("", state.composerInput)
        assertEquals(1, state.messages.size)
        assertTrue(state.messages.single().isPendingOutbox)
        assertEquals(1, cache.listPendingOutboxMutations(endpoint.serverId).size)
        assertEquals(listOf("srv_1"), scheduler.scheduledServerIds)
    }

    @Test
    fun `markConversationRead network failure falls back to MARK_READ outbox mutation and schedules replay`() = runTest {
        val cache = FakeChatCacheStore()
        val api = FakeChatApiClient().apply {
            historyMessages = listOf(
                ChatMessage(id = "m_seq_12", conversationId = "conv_read", role = ChatMessageRole.ASSISTANT, content = "最新进展", seq = 12L),
            )
            markReadResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("mark_read_offline")),
            )
        }
        val scheduler = FakeOutboxSyncScheduler()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_read",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            outboxSyncScheduler = scheduler,
        )

        vm.loadMessages()
        advanceUntilIdle()

        val queued = cache.listPendingOutboxMutations(endpoint.serverId)
        assertEquals(1, queued.size)
        val mutation = queued.single()
        assertEquals(OutboxMutationType.MARK_READ, mutation.mutationType)
        assertEquals("mark_read:srv_1:conv_read", mutation.idempotencyKey)
        val payload = FdbNetworkJson.instance.decodeFromString(OutboxMarkReadPayload.serializer(), mutation.payloadJson)
        assertEquals("conv_read", payload.conversationId)
        assertEquals(12L, payload.lastReadSeq)
        assertEquals(listOf("srv_1"), scheduler.scheduledServerIds)
    }

    @Test
    fun `background outbox replay updates ChatViewModel uiState automatically, clears pending badge, and shows assistant reply`() = runTest {
        val cache = FakeChatCacheStore().apply {
            cacheMessages(
                endpoint.serverId,
                "conv_replay_live",
                listOf(
                    ChatMessage(id = "m_hist", conversationId = "conv_replay_live", role = ChatMessageRole.ASSISTANT, content = "历史消息", seq = 1L),
                ),
            )
        }
        val api = FakeChatApiClient().apply {
            listMessagesResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")))
            sendResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_replay_live",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            outboxSyncScheduler = FakeOutboxSyncScheduler(),
        )

        vm.loadMessages()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isOffline)

        vm.onComposerInputChanged("离线发送等待回放")
        vm.sendMessage()
        advanceUntilIdle()
        assertEquals(2, vm.uiState.value.messages.size)
        val pendingKey = vm.uiState.value.messages.last().outboxIdempotencyKey!!
        assertTrue(vm.uiState.value.messages.last().isPendingOutbox)

        // Simulate phase-1 delivered (user message persisted, payload updated with deliveredUserMessageId, outbox still pending)
        val halfDeliveredPayload = FdbNetworkJson.instance.encodeToString(
            OutboxChatDraftPayload.serializer(),
            OutboxChatDraftPayload(
                conversationId = "conv_replay_live",
                content = "离线发送等待回放",
                triggerRun = true,
                deliveredUserMessageId = "srv_u_2",
                deliveredSeq = 2L,
            ),
        )
        cache.updateOutboxPayload(pendingKey, halfDeliveredPayload)
        cache.upsertMessages(
            endpoint.serverId,
            "conv_replay_live",
            listOf(
                ChatMessage(id = "srv_u_2", conversationId = "conv_replay_live", role = ChatMessageRole.USER, content = "离线发送等待回放", seq = 2L),
            ),
        )
        advanceUntilIdle()
        // Dedup MUST prevent duplicate user bubbles during phase-2 retry!
        assertEquals(2, vm.uiState.value.messages.size)
        assertEquals(listOf("m_hist", "srv_u_2"), vm.uiState.value.messages.map { it.message.id })
        assertFalse(vm.uiState.value.messages.any { it.isPendingOutbox })

        // Simulate background worker completing replay: writes assistant reply & removes outbox mutation
        cache.upsertMessages(
            endpoint.serverId,
            "conv_replay_live",
            listOf(
                ChatMessage(id = "srv_a_3", conversationId = "conv_replay_live", role = ChatMessageRole.ASSISTANT, content = "后台回放完成回复", seq = 3L),
            ),
        )
        cache.removeOutboxMutation(pendingKey)
        advanceUntilIdle()

        val finalState = vm.uiState.value
        assertFalse(finalState.isOffline)
        assertEquals(3, finalState.messages.size)
        assertEquals(listOf("m_hist", "srv_u_2", "srv_a_3"), finalState.messages.map { it.message.id })
        assertTrue(finalState.messages.none { it.isPendingOutbox })
    }

    @Test
    fun `after offline send M1 and network recovery, sending M2 directly delivers online and resets isOffline`() = runTest {
        val cache = FakeChatCacheStore()
        val api = FakeChatApiClient().apply {
            listMessagesResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")))
            sendResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_recover",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            outboxSyncScheduler = FakeOutboxSyncScheduler(),
        )

        vm.loadMessages()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isOffline)

        // Send M1 while offline -> enqueues to outbox
        vm.onComposerInputChanged("M1 离线消息")
        vm.sendMessage()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isOffline)
        assertEquals(1, cache.listPendingOutboxMutations(endpoint.serverId).size)

        // Network recovers; send M2 directly WITHOUT reloading
        api.sendResult = AppResult.Success(
            SendMessageResult(
                userMessage = ChatMessage(
                    id = "srv_m2",
                    conversationId = "conv_recover",
                    role = ChatMessageRole.USER,
                    content = "M2 联网直发",
                    seq = 20L,
                ),
                lastSeq = 20L,
            ),
        )
        api.triggerRunResult = AppResult.Success(
            TriggerConversationRunResult(
                run = AgentRunSummary(id = "run_m2", status = "completed", output = "M2 实时回复"),
            ),
        )

        vm.onComposerInputChanged("M2 联网直发")
        vm.sendMessage()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isOffline)
        assertTrue(state.messages.any { it.message.id == "srv_m2" && !it.isPendingOutbox })
        assertTrue(state.messages.any { it.message.content == "M2 实时回复" })
        // M2 was NOT queued into outbox (only M1 remains)
        assertEquals(1, cache.listPendingOutboxMutations(endpoint.serverId).size)
    }

    @Test
    fun `live SSE message created and room turn completed extract senderName across flat and nested fields`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_multi_agent",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        // Turn 1: message.created with nested sender.display_name
        vm.startSseStream(runId = "run_legal")
        advanceUntilIdle()
        sseFlow.emit(
            SseFrame(
                id = "101",
                event = "message.created",
                seq = 101L,
                data = """{"seq":101,"type":"message.created","data":{"id":"msg_legal","run_id":"run_legal","sender_type":"agent","sender":{"display_name":"法务顾问"},"content_md":"条款第 4 条需修订。","status":"complete"}}""",
            ),
        )
        advanceUntilIdle()
        assertEquals("法务顾问", vm.uiState.value.messages.last().message.senderName)
        assertEquals("条款第 4 条需修订。", vm.uiState.value.messages.last().message.content)

        // Turn 2: room.turn.completed with agent_name
        vm.startSseStream(runId = "run_finance")
        advanceUntilIdle()
        sseFlow.emit(
            SseFrame(
                id = "102",
                event = "room.turn.completed",
                seq = 102L,
                data = """{"seq":102,"type":"room.turn.completed","data":{"id":"msg_finance","run_id":"run_finance","agent_name":"财务分析 Agent","content_md":"付款周期建议 30 天。"}}""",
            ),
        )
        advanceUntilIdle()
        val messages = vm.uiState.value.messages
        assertEquals(2, messages.size)
        assertEquals("财务分析 Agent", messages.last().message.senderName)
        assertTrue(shouldShowAssistantSenderLabels(messages))
    }

    @Test
    fun `1000 streaming text_delta frames keep historical messages reference identical and archive once on done`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            historyMessages = listOf(
                ChatMessage(id = "h1", conversationId = "conv_perf", role = ChatMessageRole.USER, content = "历史问题", seq = 1L),
                ChatMessage(id = "h2", conversationId = "conv_perf", role = ChatMessageRole.ASSISTANT, content = "历史回答", seq = 2L),
            )
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_perf",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.loadMessages()
        advanceUntilIdle()
        val historyRefBeforeStream = vm.uiState.value.messages
        assertEquals(2, historyRefBeforeStream.size)

        vm.startSseStream(runId = "run_1k")
        advanceUntilIdle()

        repeat(1_000) { idx ->
            sseFlow.emit(
                SseFrame(
                    id = (idx + 3).toString(),
                    event = "text_delta",
                    seq = (idx + 3).toLong(),
                    data = """{"run_id":"run_1k","delta":"a"}""",
                ),
            )
            if (idx % 200 == 0) {
                // Physical isolation invariant: historical ImmutableList reference NEVER changes mid-stream
                assertSame(historyRefBeforeStream, vm.uiState.value.messages)
            }
        }
        advanceUntilIdle()
        assertSame(historyRefBeforeStream, vm.uiState.value.messages)
        assertEquals(1_000, vm.uiState.value.streamingTurn?.content?.length)

        sseFlow.emit(SseFrame(id = "1004", event = "done", seq = 1004L, data = """{"run_id":"run_1k"}"""))
        advanceUntilIdle()

        assertNull(vm.uiState.value.streamingTurn)
        assertFalse(vm.uiState.value.isStreaming)
        assertEquals(3, vm.uiState.value.messages.size)
        assertEquals(1_000, vm.uiState.value.messages.last().message.content.length)
    }

    @Test
    fun `SendKey remains constant when optimistic outbox user message upgrades to server id`() = runTest {
        val api = FakeChatApiClient().apply {
            sendResult = AppResult.Success(
                SendMessageResult(
                    userMessage = ChatMessage(
                        id = "srv_user_777",
                        conversationId = "conv_sendkey",
                        role = ChatMessageRole.USER,
                        content = "测试零闪烁 SendKey",
                        seq = 1L,
                    ),
                    run = AgentRunSummary(id = "run_sk", status = "running"),
                    lastSeq = 1L,
                ),
            )
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_sendkey",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.onComposerInputChanged("测试零闪烁 SendKey")
        vm.sendMessage()
        advanceUntilIdle()

        val promoted = vm.uiState.value.messages.single()
        assertEquals("srv_user_777", promoted.message.id)
        assertNotNull(promoted.optimisticId)
        assertTrue(promoted.optimisticId!!.startsWith("outbox_"))
        assertEquals(promoted.optimisticId, promoted.sendKey)
        assertNotEquals(promoted.message.id, promoted.sendKey)
    }

    @Test
    fun `DeepSeek call_0 tool IDs across two consecutive runs remain isolated via 4-tuple buildToolPartKey`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_call0",
            apiClient = FakeChatApiClient(),
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_alpha")
        advanceUntilIdle()
        sseFlow.emit(SseFrame(id = "1", event = "tool_start", seq = 1L, data = """{"run_id":"run_alpha","tool_call_id":"call_0","tool_name":"kb_search","human_summary":"第一轮检索"}"""))
        sseFlow.emit(SseFrame(id = "2", event = "tool_end", seq = 2L, data = """{"run_id":"run_alpha","tool_call_id":"call_0","tool_name":"kb_search","status":"completed"}"""))
        sseFlow.emit(SseFrame(id = "3", event = "text_delta", seq = 3L, data = """{"run_id":"run_alpha","delta":"第一轮结果"}"""))
        sseFlow.emit(SseFrame(id = "4", event = "done", seq = 4L, data = """{"run_id":"run_alpha"}"""))
        advanceUntilIdle()

        vm.startSseStream(runId = "run_beta")
        advanceUntilIdle()
        sseFlow.emit(SseFrame(id = "5", event = "tool_start", seq = 5L, data = """{"run_id":"run_beta","tool_call_id":"call_0","tool_name":"file_read","human_summary":"第二轮读文件"}"""))
        sseFlow.emit(SseFrame(id = "6", event = "tool_end", seq = 6L, data = """{"run_id":"run_beta","tool_call_id":"call_0","tool_name":"file_read","status":"completed"}"""))
        sseFlow.emit(SseFrame(id = "7", event = "text_delta", seq = 7L, data = """{"run_id":"run_beta","delta":"第二轮结果"}"""))
        sseFlow.emit(SseFrame(id = "8", event = "done", seq = 8L, data = """{"run_id":"run_beta"}"""))
        advanceUntilIdle()

        val msgs = vm.uiState.value.messages
        assertEquals(2, msgs.size)
        val step1 = msgs[0].message.toolSteps.single()
        val step2 = msgs[1].message.toolSteps.single()
        assertNotEquals(step1.id, step2.id)
        assertTrue(step1.id.startsWith("run_alpha::") && step1.id.endsWith("::call_0"))
        assertTrue(step2.id.startsWith("run_beta::") && step2.id.endsWith("::call_0"))
    }

    @Test
    fun `steer sends client_send_key during streaming and transparently falls back to normal send on 409`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            steerResult = AppResult.Success(SteerAgentRunResult(queued = true, queueDepth = 1))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_steer",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_live")
        advanceUntilIdle()

        // 1. Successful steer while streaming
        vm.onComposerInputChanged("请重点关注现金流")
        vm.sendMessage()
        advanceUntilIdle()

        assertEquals(1, api.steerCalls.size)
        assertEquals("run_live", api.steerCalls.single().first)
        assertEquals("请重点关注现金流", api.steerCalls.single().second.content)
        assertTrue(api.steerCalls.single().second.clientSendKey.isNotBlank())
        assertEquals(1, vm.uiState.value.steerQueueDepth)
        assertEquals("", vm.uiState.value.composerInput)

        // 2. HTTP 409 (run already terminal) -> transparently falls back to normal sendMessage
        api.steerResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(409)))
        api.sendResult = AppResult.Success(
            SendMessageResult(
                userMessage = ChatMessage(id = "srv_u_fallback", conversationId = "conv_steer", role = ChatMessageRole.USER, content = "补充第二个问题", seq = 20L),
                run = AgentRunSummary(id = "run_next", status = "running"),
                lastSeq = 20L,
            ),
        )
        vm.onComposerInputChanged("补充第二个问题")
        vm.sendMessage()
        advanceUntilIdle()

        assertEquals(2, api.steerCalls.size)
        assertTrue(vm.uiState.value.messages.any { it.message.id == "srv_u_fallback" })
        assertEquals("run_next", vm.uiState.value.activeRunId)

        // 3. HTTP 200 with accepted=false & terminal phase="completed" -> also falls back cleanly
        api.steerResult = AppResult.Success(
            SteerAgentRunResult(accepted = false, phase = "completed", queueDepth = 0),
        )
        api.sendResult = AppResult.Success(
            SendMessageResult(
                userMessage = ChatMessage(id = "srv_u_fallback_2", conversationId = "conv_steer", role = ChatMessageRole.USER, content = "补充第三个问题", seq = 21L),
                run = AgentRunSummary(id = "run_next_2", status = "running"),
                lastSeq = 21L,
            ),
        )
        vm.onComposerInputChanged("补充第三个问题")
        vm.sendMessage()
        advanceUntilIdle()

        assertEquals(3, api.steerCalls.size)
        assertTrue(vm.uiState.value.messages.any { it.message.id == "srv_u_fallback_2" })
        assertEquals("run_next_2", vm.uiState.value.activeRunId)
    }

    @Test
    fun `clarify required strips Recommended badges, submits original value, and preserves draft on dismiss`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            clarifyResult = AppResult.Success(SubmitClarificationResult(accepted = true, questionId = "q_db"))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_clarify",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_c1")
        advanceUntilIdle()

        sseFlow.emit(
            SseFrame(
                id = "10",
                event = "clarify.required",
                seq = 10L,
                data = """{"run_id":"run_c1","question_id":"q_db","prompt":"请选择目标数据库？","options":["PostgreSQL 17 (Recommended)","SQLite（推荐）","MySQL 8"],"multi_select":false,"allow_free_text":true}""",
            ),
        )
        advanceUntilIdle()

        val card = vm.uiState.value.activeClarification
        assertNotNull(card)
        assertEquals("q_db", card!!.questionId)
        assertEquals(3, card.options.size)
        assertEquals("PostgreSQL 17", card.options[0].displayLabel)
        assertEquals("PostgreSQL 17 (Recommended)", card.options[0].value)
        assertTrue(card.options[0].isRecommended)
        assertEquals("SQLite", card.options[1].displayLabel)
        assertEquals("SQLite（推荐）", card.options[1].value)
        assertTrue(card.options[1].isRecommended)
        assertFalse(card.options[2].isRecommended)

        // Submitting sends original option value to POST /clarify/{question_id}
        vm.submitClarification(selectedValues = listOf(card.options[0].value), freeText = "需要开启分表")
        advanceUntilIdle()

        assertNull(vm.uiState.value.activeClarification)
        assertEquals(1, api.clarifyCalls.size)
        assertEquals("q_db", api.clarifyCalls.single().second)
        assertEquals(listOf("PostgreSQL 17 (Recommended)"), api.clarifyCalls.single().third.selectedOptions)
        assertEquals("需要开启分表", api.clarifyCalls.single().third.text)

        // Dismissing preserves uncommitted draft text into main composerInput
        sseFlow.emit(
            SseFrame(
                id = "11",
                event = "clarify.required",
                seq = 11L,
                data = """{"run_id":"run_c1","question_id":"q_2","prompt":"补充区域？","options":[]}""",
            ),
        )
        advanceUntilIdle()
        vm.dismissClarification("华东区生产环境")
        assertNull(vm.uiState.value.activeClarification)
        assertEquals("华东区生产环境", vm.uiState.value.composerInput)
    }

    @Test
    fun `legacy server returning 404 on steer gracefully hides steer and clarify controls without error`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            steerResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_legacy",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_old")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.supportsSteerClarify)

        vm.onComposerInputChanged("旧服务器追问测试")
        vm.sendMessage()
        advanceUntilIdle()

        assertFalse(vm.uiState.value.supportsSteerClarify)
        assertNull(vm.uiState.value.error)
        assertEquals("旧服务器追问测试", vm.uiState.value.composerInput)
        assertFalse(vm.uiState.value.canSteer)
    }

    @Test
    fun `disconnectStream resets isStreaming and archives partial streamingTurn without wedging UI`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_disconnect",
            apiClient = FakeChatApiClient(),
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_rot")
        advanceUntilIdle()
        sseFlow.emit(SseFrame(id = "1", event = "text_delta", seq = 1L, data = """{"run_id":"run_rot","delta":"部分输出内容"}"""))
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isStreaming)
        assertNotNull(vm.uiState.value.streamingTurn)

        vm.disconnectStream()
        advanceUntilIdle()

        assertFalse(vm.uiState.value.isStreaming)
        assertNull(vm.uiState.value.streamingTurn)
        assertEquals("部分输出内容", vm.uiState.value.messages.last().message.content)
    }

    @Test
    fun `clarification failure keeps ClarificationCard visible and exposes calm HumanError for retry`() = runTest {
        val sseFlow = MutableSharedFlow<SseFrame>()
        val api = FakeChatApiClient().apply {
            clarifyResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(404)))
        }
        val vm = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_clarify_err",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> sseFlow },
            offlineCacheStore = FakeChatCacheStore(),
        )

        vm.startSseStream(runId = "run_ce")
        advanceUntilIdle()
        sseFlow.emit(
            SseFrame(
                id = "10",
                event = "clarify.required",
                seq = 10L,
                data = """{"run_id":"run_ce","question_id":"q_retry","prompt":"请选择部署环境","options":["生产","预发"]}""",
            ),
        )
        advanceUntilIdle()
        assertNotNull(vm.uiState.value.activeClarification)

        vm.submitClarification(selectedValues = listOf("生产"), freeText = "")
        advanceUntilIdle()

        assertNotNull(vm.uiState.value.activeClarification)
        assertFalse(vm.uiState.value.activeClarification!!.isSubmitting)
        assertNotNull(vm.uiState.value.error)
    }

    @Test
    fun `composerInput draft survives ViewModel recreation via SavedStateHandle, is isolated per conversation, and clears on send`() = runTest {
        val sharedHandle = androidx.lifecycle.SavedStateHandle()
        val api = FakeChatApiClient().apply {
            sendResult = AppResult.Success(
                SendMessageResult(
                    userMessage = ChatMessage(
                        id = "u_sent_1",
                        conversationId = "conv_a",
                        role = ChatMessageRole.USER,
                        content = "保留草稿内容 A",
                        seq = 1L,
                    ),
                    run = AgentRunSummary(id = "run_draft_1", status = "completed"),
                    lastSeq = 1L,
                ),
            )
        }
        val cache = FakeChatCacheStore()

        val vm1 = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_a",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            savedStateHandle = sharedHandle,
        )
        vm1.onComposerInputChanged("保留草稿内容 A")
        assertEquals("保留草稿内容 A", vm1.uiState.value.composerInput)

        // Switching to another conversation uses its own isolated draft key
        vm1.bindConversation("conv_b")
        assertEquals("", vm1.uiState.value.composerInput)
        vm1.onComposerInputChanged("会话 B 草稿")

        // Recreate ViewModel with same SavedStateHandle for conv_a -> draft A is restored
        val vmRecreatedA = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_a",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            savedStateHandle = sharedHandle,
        )
        assertEquals("保留草稿内容 A", vmRecreatedA.uiState.value.composerInput)

        // Sending clears conv_a draft from SavedStateHandle
        vmRecreatedA.sendMessage()
        advanceUntilIdle()
        assertEquals("", vmRecreatedA.uiState.value.composerInput)

        val vmAfterSendA = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_a",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            savedStateHandle = sharedHandle,
        )
        assertEquals("", vmAfterSendA.uiState.value.composerInput)

        // conv_b draft remains intact
        val vmRecreatedB = ChatViewModel(
            endpoint = endpoint,
            conversationId = "conv_b",
            apiClient = api,
            eventStreamSource = { _, _, _, _ -> emptyFlow() },
            offlineCacheStore = cache,
            savedStateHandle = sharedHandle,
        )
        assertEquals("会话 B 草稿", vmRecreatedB.uiState.value.composerInput)

        // Inline Tone IR filter & export callbacks update state
        vmRecreatedB.onInlineToneFilterChanged("msg_1", "blk_1", mapOf("region" to "cn"))
        assertEquals(mapOf("region" to "cn"), vmRecreatedB.uiState.value.activeFiltersByMessageId["msg_1:blk_1"])
        vmRecreatedB.exportInlineToneBlock("msg_1", "blk_1", "pdf", "A4")
        assertTrue(vmRecreatedB.uiState.value.actionStatusByMessageId["msg_1"] is com.fdbase.mobile.core.toneir.ToneIrActionStatus.Succeeded)
    }
}

private class FakeOutboxSyncScheduler : OutboxSyncScheduler {
    val scheduledServerIds = mutableListOf<String?>()
    override fun scheduleReplay(serverId: String?) {
        scheduledServerIds.add(serverId)
    }
}

private class FakeChatCacheStore : OfflineCacheStore {
    private val messagesFlow = MutableStateFlow<Map<String, List<ChatMessage>>>(emptyMap())
    private val outboxFlow = MutableStateFlow<Map<String, OutboxMutation>>(linkedMapOf())

    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) = Unit
    override suspend fun listServerProfiles(): List<ServerProfile> = emptyList()
    override suspend fun getActiveServerProfile(): ServerProfile? = null
    override suspend fun setActiveServer(serverId: String) = Unit
    override suspend fun removeServerProfile(serverId: String) = Unit
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) = Unit
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = emptyList()
    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> = emptyFlow()
    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) = Unit
    override suspend fun readConversations(serverId: String): List<ConversationSummary> = emptyList()
    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> = emptyFlow()
    override suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) {
        val next = HashMap(messagesFlow.value)
        next["$serverId/$conversationId"] = messages
        messagesFlow.value = next
    }
    override suspend fun upsertMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) {
        val key = "$serverId/$conversationId"
        val existing = messagesFlow.value[key].orEmpty().associateByTo(LinkedHashMap()) { it.id }
        for (m in messages) existing[m.id] = m
        val next = HashMap(messagesFlow.value)
        next[key] = existing.values.toList()
        messagesFlow.value = next
    }
    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> =
        messagesFlow.value["$serverId/$conversationId"].orEmpty()
    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> =
        messagesFlow.map { map -> map["$serverId/$conversationId"].orEmpty() }
    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) = Unit
    override suspend fun readApprovals(serverId: String): List<ApprovalItem> = emptyList()
    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> = emptyFlow()
    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) = Unit
    override suspend fun readBrand(serverId: String): BrandConfig? = null
    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) {
        val next = LinkedHashMap(outboxFlow.value)
        next[mutation.idempotencyKey] = mutation
        outboxFlow.value = next
    }
    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> =
        outboxFlow.value.values.filter { it.serverId == serverId }.sortedBy { it.createdAtEpochMs }
    override fun observePendingOutboxMutations(serverId: String): Flow<List<OutboxMutation>> =
        outboxFlow.map { map -> map.values.filter { it.serverId == serverId }.sortedBy { it.createdAtEpochMs } }
    override suspend fun listAllPendingOutboxMutations(): List<OutboxMutation> =
        outboxFlow.value.values.sortedBy { it.createdAtEpochMs }
    override suspend fun findOutboxMutation(idempotencyKey: String): OutboxMutation? =
        outboxFlow.value[idempotencyKey]
    override suspend fun updateOutboxPayload(idempotencyKey: String, payloadJson: String) {
        val existing = outboxFlow.value[idempotencyKey] ?: return
        val next = LinkedHashMap(outboxFlow.value)
        next[idempotencyKey] = existing.copy(payloadJson = payloadJson)
        outboxFlow.value = next
    }
    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) {
        val existing = outboxFlow.value[idempotencyKey] ?: return
        val next = LinkedHashMap(outboxFlow.value)
        next[idempotencyKey] = existing.copy(attemptCount = existing.attemptCount + 1, lastError = lastError)
        outboxFlow.value = next
    }
    override suspend fun removeOutboxMutation(idempotencyKey: String) {
        val next = LinkedHashMap(outboxFlow.value)
        next.remove(idempotencyKey)
        outboxFlow.value = next
    }
}

private class FakeChatApiClient : FdbaseApiClient {
    var historyMessages: List<ChatMessage> = emptyList()
    var listMessagesResult: AppResult<List<ChatMessage>>? = null
    var sendResult: AppResult<SendMessageResult> = AppResult.Success(SendMessageResult())
    var triggerRunResult: AppResult<TriggerConversationRunResult> = AppResult.Success(TriggerConversationRunResult())
    var markReadResult: AppResult<Boolean> = AppResult.Success(true)
    var stopCalls: Int = 0
    var triggerRunCalls: Int = 0
    var cancelAgentRunCalls: Int = 0
    var lastCanceledRunId: String? = null
    var conversationsList: List<ConversationSummary> = emptyList()
    var createdConversation: ConversationSummary = ConversationSummary(id = "c1", title = "新对话")
    var createConversationCalls: Int = 0
    val requestedMessageConversationIds = mutableListOf<String>()
    var lastMarkedRead: Pair<String, Long>? = null
    var lastSendIdempotencyKey: String? = null
    var lastTriggerIdempotencyKey: String? = null
    var steerResult: AppResult<SteerAgentRunResult> = AppResult.Success(SteerAgentRunResult(queued = true, queueDepth = 1))
    var clarifyResult: AppResult<SubmitClarificationResult> = AppResult.Success(SubmitClarificationResult(accepted = true))
    val steerCalls = mutableListOf<Pair<String, SteerAgentRunRequest>>()
    val clarifyCalls = mutableListOf<Triple<String, String, SubmitClarificationRequest>>()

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
        AppResult.Success(conversationsList)
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> {
        createConversationCalls++
        return AppResult.Success(createdConversation)
    }
    override suspend fun fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<ConversationUnreadSummary> =
        AppResult.Success(ConversationUnreadSummary())
    override suspend fun listMessages(endpoint: ServerEndpoint, conversationId: String, afterSeq: Long?, limit: Int?): AppResult<List<ChatMessage>> {
        requestedMessageConversationIds.add(conversationId)
        return listMessagesResult ?: AppResult.Success(historyMessages)
    }
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest): AppResult<SendMessageResult> =
        sendResult
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest, idempotencyKey: String?): AppResult<SendMessageResult> {
        lastSendIdempotencyKey = idempotencyKey
        return sendResult
    }
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest): AppResult<TriggerConversationRunResult> {
        triggerRunCalls++
        return triggerRunResult
    }
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest, idempotencyKey: String?): AppResult<TriggerConversationRunResult> {
        lastTriggerIdempotencyKey = idempotencyKey
        triggerRunCalls++
        return triggerRunResult
    }
    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> {
        stopCalls++
        return AppResult.Success(true)
    }
    override suspend fun markConversationRead(endpoint: ServerEndpoint, conversationId: String, lastReadSeq: Long): AppResult<Boolean> {
        lastMarkedRead = conversationId to lastReadSeq
        return markReadResult
    }
    override suspend fun createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest): AppResult<StartAgentRunResult> =
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "run_1", status = "queued")))
    override suspend fun listAgentRuns(endpoint: ServerEndpoint, spaceSlug: String?, conversationId: String?, status: String?, limit: Int?, offset: Int?): AppResult<List<HeadlessAgentRun>> =
        AppResult.Success(emptyList())
    override suspend fun getAgentRun(endpoint: ServerEndpoint, runId: String): AppResult<GetAgentRunResult> =
        AppResult.Success(GetAgentRunResult(run = HeadlessAgentRun(id = runId, status = "completed")))
    override suspend fun cancelAgentRun(endpoint: ServerEndpoint, runId: String, reason: String?): AppResult<CancelAgentRunResult> {
        cancelAgentRunCalls++
        lastCanceledRunId = runId
        return AppResult.Success(CancelAgentRunResult(canceled = true))
    }
    override suspend fun steerAgentRun(endpoint: ServerEndpoint, runId: String, request: SteerAgentRunRequest, idempotencyKey: String?): AppResult<SteerAgentRunResult> {
        steerCalls.add(runId to request)
        return steerResult
    }
    override suspend fun submitAgentClarification(endpoint: ServerEndpoint, runId: String, questionId: String, request: SubmitClarificationRequest, idempotencyKey: String?): AppResult<SubmitClarificationResult> {
        clarifyCalls.add(Triple(runId, questionId, request))
        return clarifyResult
    }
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
