package com.fdbase.mobile.feature.hub

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxMutation
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.MobileFallbackMode
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.OrgSummary
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrDocument
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.UiManifestExtension
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.model.UiManifestSlotMeta
import com.fdbase.mobile.core.model.UserProfile
import com.fdbase.mobile.core.network.ActiveAuthSession
import com.fdbase.mobile.core.network.ApprovalCountSummary
import com.fdbase.mobile.core.network.CachedResponse
import com.fdbase.mobile.core.network.CancelAgentRunResult
import com.fdbase.mobile.core.network.ConversationUnreadSummary
import com.fdbase.mobile.core.network.CreateAgentRunRequest
import com.fdbase.mobile.core.network.CreateConversationRequest
import com.fdbase.mobile.core.network.DecideApprovalResponse
import com.fdbase.mobile.core.network.DesktopExchangeRequest
import com.fdbase.mobile.core.network.ExecuteOntologyActionRequest
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.GetAgentRunResult
import com.fdbase.mobile.core.network.HeadlessAgentRun
import com.fdbase.mobile.core.network.LoginRequest
import com.fdbase.mobile.core.network.LoginResponse
import com.fdbase.mobile.core.network.OntologyActionExecuteResponse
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
import com.fdbase.mobile.core.toneir.DynamicToneIrLoadState
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class HubViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://hub.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `bootstrap load populates workspace, conversations, L1 Tone IR widget and caches offline`() = runTest {
        val l1Doc = ToneIrDocument(
            schemaVersion = "tone.blocks/v1",
            title = "今日概览",
            blocks = listOf(
                ToneIrBlock(
                    id = "m1",
                    type = "MetricStrip",
                    items = listOf(
                        JsonObject(
                            mapOf(
                                "label" to JsonPrimitive("活跃任务"),
                                "value" to JsonPrimitive("12"),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        brand = BrandConfig(brandName = "FDBase", brandNameZh = "星核指挥中心"),
                        me = ShellAuthMe(
                            user = UserProfile(id = "u1", username = "chen", displayName = "大黄"),
                            org = OrgSummary(id = "o1", name = "星核团队"),
                        ),
                        spaces = listOf(SpaceSummary(id = "s1", slug = "ops", name = "运营空间")),
                        pendingApprovalsCount = 3,
                        uiManifest = UiManifest(
                            extensions = listOf(
                                UiManifestExtension(
                                    slug = "workspace-hub-chat",
                                    enabled = true,
                                    status = "ready",
                                    capabilities = listOf("cap.workspace.hub-chat/v1"),
                                ),
                            ),
                            slots = listOf(
                                UiManifestSlot(
                                    id = "w1",
                                    slot = "nav.workspace",
                                    extension = "core.overview",
                                    title = "Overview",
                                    renderTier = "l1_block",
                                    meta = UiManifestSlotMeta(
                                        platforms = listOf("desktop", "mobile"),
                                        toneIr = l1Doc,
                                    ),
                                ),
                            ),
                        ),
                    ),
                    etag = "\"v1\"",
                    notModified = false,
                ),
            )
            conversationsResult = AppResult.Success(
                listOf(ConversationSummary(id = "conv_1", title = "季度复盘助手", unreadCount = 2)),
            )
        }
        val cache = FakeHubCacheStore()
        val vm = HubViewModel(endpoint, api, cache)

        vm.load()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isOffline)
        assertTrue(state.isChatAvailable)
        assertEquals(HubChatAvailability.AVAILABLE, state.chatAvailability)
        assertEquals("星核团队", state.workspaceName)
        assertEquals("大黄", state.userDisplayName)
        assertEquals(3, state.pendingApprovalsCount)
        assertEquals(1, state.conversations.size)
        assertEquals(1, state.nativeWidgets.size)
        assertEquals(1, cache.readConversations(endpoint.serverId).size)
        assertEquals(1, cache.readSpaces(endpoint.serverId).size)
    }

    @Test
    fun `offline fallback displays cached data with gentle offline flag when network fails`() = runTest {
        val cache = FakeHubCacheStore().apply {
            cacheConversations(
                endpoint.serverId,
                listOf(ConversationSummary(id = "conv_cached", title = "离线缓存会话")),
            )
            cacheApprovals(
                endpoint.serverId,
                listOf(ApprovalItem(id = "a1", title = "审批1", status = ApprovalStatus.PENDING)),
            )
            cacheBrand(endpoint.serverId, BrandConfig(brandNameZh = "缓存工作区"), null)
        }
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")),
            )
            conversationsResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")),
            )
        }

        val vm = HubViewModel(endpoint, api, cache)
        vm.load()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertTrue(state.isOffline)
        assertNull(state.error)
        assertEquals("缓存工作区", state.workspaceName)
        assertEquals(1, state.pendingApprovalsCount)
        assertEquals("conv_cached", state.conversations.single().id)
    }

    @Test
    fun `createNewConversation prepends conversation and emits OpenConversation effect`() = runTest {
        val api = FakeHubApiClient().apply {
            createdConversation = ConversationSummary(id = "conv_new_99", title = "新对话")
        }
        val cache = FakeHubCacheStore()
        val vm = HubViewModel(endpoint, api, cache)

        vm.effects.test {
            vm.createNewConversation()
            advanceUntilIdle()

            val effect = awaitItem()
            assertEquals(HubEffect.OpenConversation("conv_new_99"), effect)
            assertEquals("conv_new_99", vm.uiState.value.conversations.first().id)
        }
    }

    @Test
    fun `gracefully hides and degrades Chat without calling conversations endpoint when workspace-hub-chat is not installed`() = runTest {
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        brand = BrandConfig(brandName = "FDBase", brandNameZh = "极简数据底座"),
                        spaces = listOf(SpaceSummary(id = "s1", slug = "ops", name = "运营空间")),
                        pendingApprovalsCount = 2,
                        capabilities = mapOf("fts" to true, "native_tools" to true),
                        uiManifest = UiManifest(
                            profile = "fde",
                            extensions = emptyList(),
                            slots = emptyList(),
                        ),
                    ),
                    etag = "\"fde-v1\"",
                    notModified = false,
                ),
            )
        }
        val cache = FakeHubCacheStore()
        val vm = HubViewModel(endpoint, api, cache)

        vm.load()
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isChatAvailable)
        assertEquals(HubChatAvailability.UNAVAILABLE, state.chatAvailability)
        assertTrue(state.conversations.isEmpty())
        assertNull(state.error)
        assertEquals(2, state.pendingApprovalsCount)
        assertEquals(1, state.spaces.size)
        assertEquals(0, api.listConversationsCalls, "Must NOT call listConversations when hub-chat plugin is absent")

        // Creating a conversation while chat is unavailable must be a no-op
        vm.createNewConversation("Ignored")
        advanceUntilIdle()
        assertEquals(0, api.createConversationCalls)
    }

    @Test
    fun `degrades Chat to unavailable when hub-chat proxy returns 404 despite stale manifest`() = runTest {
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        uiManifest = UiManifest(
                            extensions = listOf(UiManifestExtension(slug = "workspace-hub-chat", enabled = true)),
                        ),
                    ),
                    etag = null,
                    notModified = false,
                ),
            )
            conversationsResult = AppResult.Failure(
                HumanErrorPresenter.present(ErrorCause.HttpStatus(404)),
            )
        }
        val vm = HubViewModel(endpoint, api, FakeHubCacheStore())

        vm.load()
        advanceUntilIdle()

        assertEquals(1, api.listConversationsCalls)
        assertEquals(HubChatAvailability.UNAVAILABLE, vm.uiState.value.chatAvailability)
        assertFalse(vm.uiState.value.isChatAvailable)
        assertNull(vm.uiState.value.error)
    }

    @Test
    fun `dynamically fetches tone_ir_endpoint for l1_block and l2 summary_card slots and retries after offline failure`() = runTest {
        val validLiveDocJson = """
            {
              "schema_version": "tone.blocks/v1",
              "title": "项目里程碑",
              "blocks": [
                {"id": "m1", "type": "MetricStrip", "items": [{"label": "进行中", "value": "4"}]}
              ]
            }
        """.trimIndent()
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        me = ShellAuthMe(
                            user = UserProfile(id = "u1", username = "chen", displayName = "大黄"),
                            org = OrgSummary(id = "o1", name = "个人工作台", mode = "opc"),
                        ),
                        spaces = listOf(SpaceSummary(id = "s1", slug = "personal", name = "个人空间")),
                        pendingApprovalsCount = 0,
                        uiManifest = UiManifest(
                            extensions = listOf(
                                UiManifestExtension(slug = "ext-pm", enabled = true, status = "ready"),
                                UiManifestExtension(slug = "workspace-calendar", enabled = true, status = "ready"),
                            ),
                            slots = listOf(
                                UiManifestSlot(
                                    id = "pm.milestones.timeline",
                                    slot = "view.route",
                                    extension = "ext-pm",
                                    title = "Milestones",
                                    titleZh = "项目里程碑",
                                    order = 10,
                                    renderTier = "l1_block",
                                    meta = UiManifestSlotMeta(
                                        platforms = listOf("web", "desktop", "mobile"),
                                        toneIrEndpoint = "/api/v1/ext/routes/ext-pm/mobile/milestones",
                                    ),
                                ),
                                UiManifestSlot(
                                    id = "cal-nav",
                                    slot = "nav.workspace",
                                    extension = "workspace-calendar",
                                    title = "Calendar",
                                    titleZh = "日程",
                                    order = 20,
                                    renderMode = "iframe",
                                    entry = "/apps/workspace-calendar/index.html",
                                    meta = UiManifestSlotMeta(
                                        platforms = listOf("web", "desktop"),
                                        mobileFallback = MobileFallbackPolicy(mode = MobileFallbackMode.SUMMARY_CARD),
                                        toneIrEndpoint = "/api/v1/ext/routes/workspace-calendar/mobile/summary",
                                    ),
                                ),
                            ),
                        ),
                    ),
                    etag = "\"opc-v1\"",
                    notModified = false,
                ),
            )
            extensionRouteHandler = { slug, path, method ->
                when ("$method:$slug/$path") {
                    "GET:ext-pm/mobile/milestones" -> AppResult.Success(validLiveDocJson)
                    "GET:workspace-calendar/mobile/summary" -> AppResult.Failure(
                        HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")),
                    )
                    else -> AppResult.Success("{}")
                }
            }
        }

        val vm = HubViewModel(endpoint, api, FakeHubCacheStore())
        vm.load()
        advanceUntilIdle()

        val state = vm.uiState.value
        // Personal OPC mode with 0 pending approvals silences approvals summary
        assertTrue(state.isPersonalMode)
        assertFalse(state.showApprovalsSummary)
        // Dynamic external plugins discovered automatically
        assertEquals(listOf("ext-pm", "workspace-calendar"), state.installedPlugins.map { it.slug })
        assertEquals(2, state.dynamicSlots.size)

        val pmSlot = state.dynamicSlots.first { it.slot.id == "pm.milestones.timeline" }
        assertTrue(pmSlot.loadState is DynamicToneIrLoadState.Ready)
        assertEquals("项目里程碑", (pmSlot.loadState as DynamicToneIrLoadState.Ready).document.title)

        // Calendar slot failed offline -> gracefully degraded to Failed state with fallback policy & safeEntryUrl preserved
        val calSlot = state.dynamicSlots.first { it.slot.id == "cal-nav" }
        assertTrue(calSlot.loadState is DynamicToneIrLoadState.Failed)
        assertEquals("/apps/workspace-calendar/index.html", calSlot.safeEntryUrl)

        // Retry recovers the calendar dynamic slot once network is back
        api.extensionRouteHandler = { slug, path, method ->
            if ("$method:$slug/$path" == "GET:workspace-calendar/mobile/summary") {
                AppResult.Success(validLiveDocJson)
            } else {
                AppResult.Success("{}")
            }
        }
        vm.retryDynamicSlot("cal-nav")
        advanceUntilIdle()

        val recoveredCal = vm.uiState.value.dynamicSlots.first { it.slot.id == "cal-nav" }
        assertTrue(recoveredCal.loadState is DynamicToneIrLoadState.Ready)
    }

    @Test
    fun `executeToneAction wires real Ontology HITL and extension proxy actions with live refresh`() = runTest {
        val initialDoc = """{"schema_version":"tone.blocks/v1","title":"V1","blocks":[{"id":"m1","type":"MetricStrip","items":[{"label":"进度","value":"1"}]}]}"""
        val refreshedDoc = """{"schema_version":"tone.blocks/v1","title":"V2","blocks":[{"id":"m1","type":"MetricStrip","items":[{"label":"进度","value":"2"}]}]}"""
        var fetchCount = 0

        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        me = ShellAuthMe(
                            user = UserProfile(id = "u1", username = "chen", displayName = "大黄"),
                            org = OrgSummary(id = "o1", name = "个人工作台", mode = "opc"),
                        ),
                        spaces = listOf(SpaceSummary(id = "s1", slug = "ops", name = "运营空间")),
                        pendingApprovalsCount = 0,
                        uiManifest = UiManifest(
                            extensions = listOf(UiManifestExtension(slug = "ext-pm", enabled = true)),
                            slots = listOf(
                                UiManifestSlot(
                                    id = "pm.milestones.timeline",
                                    slot = "view.route",
                                    extension = "ext-pm",
                                    title = "Milestones",
                                    renderTier = "l1_block",
                                    meta = UiManifestSlotMeta(
                                        toneIrEndpoint = "/api/v1/ext/routes/ext-pm/mobile/milestones",
                                    ),
                                ),
                            ),
                        ),
                    ),
                    etag = "\"v1\"",
                    notModified = false,
                ),
            )
            extensionRouteHandler = { slug, path, method ->
                if (method == "GET" && slug == "ext-pm" && path == "mobile/milestones") {
                    fetchCount++
                    AppResult.Success(if (fetchCount == 1) initialDoc else refreshedDoc)
                } else if (method == "POST" && slug == "ext-pm" && path == "actions/bump") {
                    AppResult.Success("""{"status":"succeeded"}""")
                } else {
                    AppResult.Success("{}")
                }
            }
            ontologyActionResult = AppResult.Success(
                OntologyActionExecuteResponse(
                    executionId = "exec_99",
                    status = "pending_approval",
                    approvalId = "apr_99",
                ),
            )
            approvalCountResult = AppResult.Success(ApprovalCountSummary(count = 1, pending = 1))
        }

        val vm = HubViewModel(endpoint, api, FakeHubCacheStore())
        vm.load()
        advanceUntilIdle()
        assertEquals("V1", (vm.uiState.value.dynamicSlots.single().loadState as DynamicToneIrLoadState.Ready).document.title)

        // 1. Non-mobile extension write action uses POST and refreshes dynamic Tone IR slot from V1 -> V2
        vm.executeToneAction(
            slotId = "pm.milestones.timeline",
            pluginSlug = "ext-pm",
            actionUri = "/api/v1/ext/routes/ext-pm/actions/bump",
            params = mapOf("step" to "1"),
        )
        advanceUntilIdle()
        assertTrue(vm.uiState.value.actionStatusBySlotId["pm.milestones.timeline"] is ToneIrActionStatus.Succeeded)
        assertEquals("V2", (vm.uiState.value.dynamicSlots.single().loadState as DynamicToneIrLoadState.Ready).document.title)

        // 2. Ontology action triggers HITL PendingApproval and bumps pending approvals so OPC mode reveals approvals
        vm.executeToneAction(
            slotId = "pm.milestones.timeline",
            pluginSlug = "ext-pm",
            actionUri = "action://pm/reschedule_work_item_cycle",
            params = mapOf("cycle" to "Q4"),
        )
        advanceUntilIdle()
        val status = vm.uiState.value.actionStatusBySlotId["pm.milestones.timeline"]
        assertTrue(status is ToneIrActionStatus.PendingApproval)
        assertEquals("apr_99", (status as ToneIrActionStatus.PendingApproval).approvalId)
        assertEquals(1, vm.uiState.value.pendingApprovalsCount)
        assertTrue(vm.uiState.value.showApprovalsSummary)
    }

    @Test
    fun `clicking mobile GET ToneIR button updates dynamic slot in place without overwriting with old endpoint and blocks invalid payload`() = runTest {
        val summaryDoc = """{"schema_version":"tone.blocks/v1","title":"项目概览","blocks":[{"id":"m1","type":"MetricStrip","items":[{"label":"活跃项目","value":"2"}]}]}"""
        val milestonesDoc = """{"schema_version":"tone.blocks/v1","title":"里程碑时间轴","blocks":[{"id":"m2","type":"MetricStrip","items":[{"label":"里程碑","value":"5"}]}]}"""
        val xssDoc = """{"schema_version":"tone.blocks/v1","title":"<script>alert(1)</script>","blocks":[{"id":"m3","type":"MetricStrip"}]}"""

        val recordedCalls = mutableListOf<String>()
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        uiManifest = UiManifest(
                            extensions = listOf(UiManifestExtension(slug = "ext-pm", enabled = true)),
                            slots = listOf(
                                UiManifestSlot(
                                    id = "pm-workspace",
                                    slot = "nav.workspace",
                                    extension = "ext-pm",
                                    title = "PM",
                                    renderMode = "iframe",
                                    entry = "/apps/ext-pm/index.html",
                                    meta = UiManifestSlotMeta(
                                        platforms = listOf("web", "desktop"),
                                        mobileFallback = MobileFallbackPolicy(mode = MobileFallbackMode.SUMMARY_CARD),
                                        toneIrEndpoint = "/api/v1/ext/routes/ext-pm/mobile/summary",
                                    ),
                                ),
                            ),
                        ),
                    ),
                    etag = "\"pm-v1\"",
                    notModified = false,
                ),
            )
            extensionRouteHandler = { slug, path, method ->
                recordedCalls.add("$method:$slug/$path")
                when ("$method:$slug/$path") {
                    "GET:ext-pm/mobile/summary" -> AppResult.Success(summaryDoc)
                    "GET:ext-pm/mobile/milestones" -> AppResult.Success(milestonesDoc)
                    "GET:ext-pm/mobile/malicious" -> AppResult.Success(xssDoc)
                    else -> AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(405)))
                }
            }
        }

        val vm = HubViewModel(endpoint, api, FakeHubCacheStore())
        vm.load()
        advanceUntilIdle()
        assertEquals(listOf("GET:ext-pm/mobile/summary"), recordedCalls)
        assertEquals("项目概览", (vm.uiState.value.dynamicSlots.single().loadState as DynamicToneIrLoadState.Ready).document.title)

        // Click button targeting /api/v1/ext/routes/ext-pm/mobile/milestones -> uses GET, validates & updates slot in place (no follow-up summary overwrite)
        vm.executeToneAction(
            slotId = "pm-workspace",
            pluginSlug = "ext-pm",
            actionUri = "/api/v1/ext/routes/ext-pm/mobile/milestones",
            params = mapOf("board" to "b1"),
        )
        advanceUntilIdle()
        assertEquals(listOf("GET:ext-pm/mobile/summary", "GET:ext-pm/mobile/milestones"), recordedCalls)
        assertEquals("里程碑时间轴", (vm.uiState.value.dynamicSlots.single().loadState as DynamicToneIrLoadState.Ready).document.title)
        assertTrue(vm.uiState.value.actionStatusBySlotId["pm-workspace"] is ToneIrActionStatus.Succeeded)

        // Invalid XSS Tone IR response from GET is rejected fail-closed without clobbering existing validated document
        vm.executeToneAction(
            slotId = "pm-workspace",
            pluginSlug = "ext-pm",
            actionUri = "/api/v1/ext/routes/ext-pm/mobile/malicious",
        )
        advanceUntilIdle()
        assertTrue(vm.uiState.value.actionStatusBySlotId["pm-workspace"] is ToneIrActionStatus.Failed)
        assertEquals("里程碑时间轴", (vm.uiState.value.dynamicSlots.single().loadState as DynamicToneIrLoadState.Ready).document.title)
    }

    @Test
    fun `offline fallback after live bootstrap preserves fresher pendingApprovalsCount and org title`() = runTest {
        val cache = FakeHubCacheStore().apply {
            cacheApprovals(
                endpoint.serverId,
                listOf(
                    ApprovalItem(id = "a1", title = "旧审批1", status = ApprovalStatus.PENDING),
                    ApprovalItem(id = "a2", title = "旧审批2", status = ApprovalStatus.PENDING),
                ),
            )
            cacheBrand(endpoint.serverId, BrandConfig(brandName = "FDBase", brandNameZh = "通用品牌"), null)
        }
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        brand = BrandConfig(brandName = "FDBase", brandNameZh = "通用品牌"),
                        me = ShellAuthMe(
                            user = UserProfile(id = "u1", username = "chen", displayName = "大黄"),
                            org = OrgSummary(id = "o1", name = "星核真实组织"),
                        ),
                        pendingApprovalsCount = 0,
                    ),
                    etag = "\"v2\"",
                    notModified = false,
                ),
            )
        }

        val vm = HubViewModel(endpoint, api, cache)
        vm.load()
        advanceUntilIdle()
        assertEquals(0, vm.uiState.value.pendingApprovalsCount)
        assertEquals("星核真实组织", vm.uiState.value.workspaceName)

        // Now backend returns 503 offline; fresher 0 count & org title must NOT revert to stale cache
        api.bootstrapResult = AppResult.Failure(
            HumanErrorPresenter.present(ErrorCause.HttpStatus(503)),
        )
        vm.load()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.isOffline)
        assertEquals(0, vm.uiState.value.pendingApprovalsCount)
        assertEquals("星核真实组织", vm.uiState.value.workspaceName)
    }

    @Test
    fun `selectActiveSpace persists across SavedStateHandle recreation and Tone IR export and filter callbacks update state`() = runTest {
        val sharedHandle = androidx.lifecycle.SavedStateHandle()
        val api = FakeHubApiClient().apply {
            bootstrapResult = AppResult.Success(
                CachedResponse(
                    value = ShellBootstrap(
                        spaces = listOf(
                            SpaceSummary(id = "s1", slug = "ops", name = "运营空间"),
                            SpaceSummary(id = "s2", slug = "eng", name = "研发空间"),
                        ),
                    ),
                    etag = "\"spaces-v1\"",
                    notModified = false,
                ),
            )
        }
        val cache = FakeHubCacheStore()
        val vm1 = HubViewModel(endpoint, api, cache, savedStateHandle = sharedHandle)
        vm1.load()
        advanceUntilIdle()
        assertEquals("ops", vm1.uiState.value.activeSpaceSlug)

        vm1.selectActiveSpace("eng")
        assertEquals("eng", vm1.uiState.value.activeSpaceSlug)

        // Recreate ViewModel with same SavedStateHandle (simulating process death)
        val vm2 = HubViewModel(endpoint, api, cache, savedStateHandle = sharedHandle)
        vm2.load()
        advanceUntilIdle()
        assertEquals("eng", vm2.uiState.value.activeSpaceSlug)

        // Tone IR export & filter callbacks
        vm2.onToneFilterChanged("slot_1", "blk_1", mapOf("status" to "open"))
        assertEquals(mapOf("status" to "open"), vm2.uiState.value.activeFiltersBySlotId["slot_1:blk_1"])
        vm2.onToneFilterChanged("slot_1", "blk_1", emptyMap())
        assertNull(vm2.uiState.value.activeFiltersBySlotId["slot_1:blk_1"])

        vm2.exportToneBlock("slot_1", "blk_1", "csv", "A4")
        val exportStatus = vm2.uiState.value.actionStatusBySlotId["slot_1"]
        assertTrue(exportStatus is ToneIrActionStatus.Succeeded)
    }
}

private class FakeHubCacheStore : OfflineCacheStore {
    private val spaces = mutableMapOf<String, List<SpaceSummary>>()
    private val convs = mutableMapOf<String, List<ConversationSummary>>()
    private val approvals = mutableMapOf<String, List<ApprovalItem>>()
    private val brands = mutableMapOf<String, BrandConfig>()

    override suspend fun clearServerCache(serverId: String) = Unit
    override suspend fun upsertServerProfile(profile: ServerProfile) = Unit
    override suspend fun listServerProfiles(): List<ServerProfile> = emptyList()
    override suspend fun getActiveServerProfile(): ServerProfile? = null
    override suspend fun setActiveServer(serverId: String) = Unit
    override suspend fun removeServerProfile(serverId: String) = Unit
    override suspend fun cacheSpaces(serverId: String, spaces: List<SpaceSummary>) { this.spaces[serverId] = spaces }
    override suspend fun readSpaces(serverId: String): List<SpaceSummary> = spaces[serverId].orEmpty()
    override fun observeSpaces(serverId: String): Flow<List<SpaceSummary>> = emptyFlow()
    override suspend fun cacheConversations(serverId: String, conversations: List<ConversationSummary>) { convs[serverId] = conversations }
    override suspend fun readConversations(serverId: String): List<ConversationSummary> = convs[serverId].orEmpty()
    override fun observeConversations(serverId: String): Flow<List<ConversationSummary>> = emptyFlow()
    override suspend fun cacheMessages(serverId: String, conversationId: String, messages: List<ChatMessage>) = Unit
    override suspend fun readMessages(serverId: String, conversationId: String): List<ChatMessage> = emptyList()
    override fun observeMessages(serverId: String, conversationId: String): Flow<List<ChatMessage>> = emptyFlow()
    override suspend fun cacheApprovals(serverId: String, approvals: List<ApprovalItem>) { this.approvals[serverId] = approvals }
    override suspend fun readApprovals(serverId: String): List<ApprovalItem> = approvals[serverId].orEmpty()
    override fun observeApprovals(serverId: String): Flow<List<ApprovalItem>> = emptyFlow()
    override suspend fun cacheBrand(serverId: String, brand: BrandConfig, etag: String?) { brands[serverId] = brand }
    override suspend fun readBrand(serverId: String): BrandConfig? = brands[serverId]
    override suspend fun enqueueOutboxMutation(mutation: OutboxMutation) = Unit
    override suspend fun listPendingOutboxMutations(serverId: String): List<OutboxMutation> = emptyList()
    override suspend fun recordOutboxFailure(idempotencyKey: String, lastError: String?) = Unit
    override suspend fun removeOutboxMutation(idempotencyKey: String) = Unit
}

private class FakeHubApiClient : FdbaseApiClient {
    var bootstrapResult: AppResult<CachedResponse<ShellBootstrap>> =
        AppResult.Success(CachedResponse(ShellBootstrap(), null, false))
    var conversationsResult: AppResult<List<ConversationSummary>> = AppResult.Success(emptyList())
    var createdConversation: ConversationSummary = ConversationSummary(id = "c1", title = "新对话")
    var listConversationsCalls: Int = 0
    var createConversationCalls: Int = 0
    var approvalCountResult: AppResult<ApprovalCountSummary> = AppResult.Success(ApprovalCountSummary())
    var ontologyActionResult: AppResult<OntologyActionExecuteResponse> = AppResult.Success(
        OntologyActionExecuteResponse(executionId = "exec_1", status = "succeeded"),
    )
    var extensionRouteHandler: (slug: String, path: String, method: String) -> AppResult<String> =
        { _, _, _ -> AppResult.Success("{}") }

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> = AppResult.Success(ServerCapabilities())
    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> = AppResult.Success(ServerHealthResponse())
    override suspend fun fetchCapabilitiesWithEtag(baseUrl: String, ifNoneMatch: String?): AppResult<CachedResponse<ServerCapabilities>> =
        AppResult.Success(CachedResponse(ServerCapabilities(), null, false))
    override suspend fun fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?): AppResult<CachedResponse<ShellBootstrap>> =
        bootstrapResult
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
    override suspend fun listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ConversationSummary>> {
        listConversationsCalls++
        return conversationsResult
    }
    override suspend fun createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest): AppResult<ConversationSummary> {
        createConversationCalls++
        return AppResult.Success(createdConversation)
    }
    override suspend fun fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<ConversationUnreadSummary> =
        AppResult.Success(ConversationUnreadSummary())
    override suspend fun listMessages(endpoint: ServerEndpoint, conversationId: String, afterSeq: Long?, limit: Int?): AppResult<List<ChatMessage>> =
        AppResult.Success(emptyList())
    override suspend fun sendMessage(endpoint: ServerEndpoint, conversationId: String, request: SendMessageRequest): AppResult<SendMessageResult> =
        AppResult.Success(SendMessageResult())
    override suspend fun triggerConversationRun(endpoint: ServerEndpoint, conversationId: String, request: TriggerConversationRunRequest): AppResult<TriggerConversationRunResult> =
        AppResult.Success(TriggerConversationRunResult())
    override suspend fun stopConversation(endpoint: ServerEndpoint, conversationId: String): AppResult<Boolean> = AppResult.Success(true)
    override suspend fun markConversationRead(endpoint: ServerEndpoint, conversationId: String, lastReadSeq: Long): AppResult<Boolean> =
        AppResult.Success(true)
    override suspend fun createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest): AppResult<StartAgentRunResult> =
        AppResult.Success(StartAgentRunResult(run = HeadlessAgentRun(id = "run_1", status = "queued")))
    override suspend fun listAgentRuns(endpoint: ServerEndpoint, spaceSlug: String?, conversationId: String?, status: String?, limit: Int?, offset: Int?): AppResult<List<HeadlessAgentRun>> =
        AppResult.Success(emptyList())
    override suspend fun getAgentRun(endpoint: ServerEndpoint, runId: String): AppResult<GetAgentRunResult> =
        AppResult.Success(GetAgentRunResult(run = HeadlessAgentRun(id = runId, status = "completed")))
    override suspend fun cancelAgentRun(endpoint: ServerEndpoint, runId: String, reason: String?): AppResult<CancelAgentRunResult> =
        AppResult.Success(CancelAgentRunResult(canceled = true))
    override suspend fun listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?): AppResult<List<ApprovalItem>> =
        AppResult.Success(emptyList())
    override suspend fun fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?): AppResult<ApprovalCountSummary> =
        approvalCountResult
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
        extensionRouteHandler(slug, path, method)
    override suspend fun executeOntologyAction(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, actionType: String, request: ExecuteOntologyActionRequest, idempotencyKey: String?): AppResult<OntologyActionExecuteResponse> =
        ontologyActionResult
}
