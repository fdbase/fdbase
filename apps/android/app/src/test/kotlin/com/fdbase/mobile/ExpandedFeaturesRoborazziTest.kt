package com.fdbase.mobile

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.model.CalendarBusyInterval
import com.fdbase.mobile.core.model.CalendarEventAttendee
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.model.KbAttentionDoc
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposal
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionParamDef
import com.fdbase.mobile.core.model.OntologyActionTypeDef
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectTypeDef
import com.fdbase.mobile.core.model.OntologyPropertyDef
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableField
import com.fdbase.mobile.core.model.WorkspaceTableRecord
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.model.WorkspaceTableView
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.tone.ToneBottomBarItem
import com.fdbase.mobile.core.tone.ToneNavigationRail
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.feature.calendar.CalendarRangeMode
import com.fdbase.mobile.feature.calendar.CalendarScreen
import com.fdbase.mobile.feature.calendar.CalendarUiState
import com.fdbase.mobile.feature.chat.ChatMessageUiItem
import com.fdbase.mobile.feature.chat.ChatScreen
import com.fdbase.mobile.feature.chat.ChatUiState
import com.fdbase.mobile.feature.chat.ClarificationOptionUiModel
import com.fdbase.mobile.feature.chat.ClarifyRequiredUiModel
import com.fdbase.mobile.feature.hub.HubChatAvailability
import com.fdbase.mobile.feature.hub.HubScreen
import com.fdbase.mobile.feature.hub.HubUiState
import com.fdbase.mobile.feature.kb.KbScreen
import com.fdbase.mobile.feature.kb.KbUiState
import com.fdbase.mobile.feature.ontology.OntologyScreen
import com.fdbase.mobile.feature.ontology.OntologyUiState
import com.fdbase.mobile.feature.settings.SettingsScreen
import com.fdbase.mobile.feature.settings.SettingsUiState
import com.fdbase.mobile.feature.spaces.MarkdownPreviewMode
import com.fdbase.mobile.feature.spaces.SpacePreviewMediaKind
import com.fdbase.mobile.feature.spaces.SpacesPane
import com.fdbase.mobile.feature.spaces.SpacesScreen
import com.fdbase.mobile.feature.spaces.SpacesUiState
import com.fdbase.mobile.feature.tables.TablesDisplayMode
import com.fdbase.mobile.feature.tables.TablesScreen
import com.fdbase.mobile.feature.tables.TablesUiState
import com.fdbase.mobile.feature.voicecapture.VoiceCaptureControlPanel
import com.fdbase.mobile.feature.voicecapture.VoiceCaptureStatusBar
import com.fdbase.mobile.feature.voicecapture.VoiceCaptureUiState
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.collections.immutable.persistentListOf
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Expanded Roborazzi visual regression suite completing 11/11 feature module coverage
 * (Chat, Spaces, KB, Tables, Calendar, Ontology, VoiceCapture) plus Tablet `w840dp`
 * landscape `ToneNavigationRail` layouts.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h915dp-xxhdpi")
class ExpandedFeaturesRoborazziTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val crossPlatformOptions = RoborazziOptions(
        compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.03f),
    )

    // --- 1. Chat (Light + Dark, with GFM Markdown table + ClarificationCard) ---
    @Test
    fun chatLightWithMarkdownTableAndClarification() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_chat_light.png") {
            SampleChat()
        }

    @Test
    fun chatDarkWithMarkdownTableAndClarification() =
        captureScreen(ThemeMode.DARK, 1.0f, "feature_chat_dark.png") {
            SampleChat()
        }

    // --- 2. Spaces (File Tree + Markdown Preview) ---
    @Test
    fun spacesFileTreeLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_spaces_tree_light.png") {
            SampleSpacesTree()
        }

    @Test
    fun spacesFilePreviewLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_spaces_preview_light.png") {
            SampleSpacesPreview()
        }

    // --- 3. Knowledge Base (Health Overview + Search Hits + Proposal Card) ---
    @Test
    fun kbOverviewAndProposalsLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_kb_light.png") {
            SampleKb()
        }

    // --- 4. Tables (Compact Grid + Card Views) ---
    @Test
    fun tablesCompactGridLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_tables_grid_light.png") {
            SampleTables(displayMode = TablesDisplayMode.COMPACT_GRID)
        }

    @Test
    fun tablesCardsLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_tables_cards_light.png") {
            SampleTables(displayMode = TablesDisplayMode.CARDS)
        }

    // --- 5. Calendar (Free-Busy Bar + Grouped Events) ---
    @Test
    fun calendarFreeBusyAndEventsLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_calendar_light.png") {
            SampleCalendar()
        }

    // --- 6. Ontology (Namespaces + Object List) ---
    @Test
    fun ontologyNamespacesAndObjectsLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_ontology_light.png") {
            SampleOntology()
        }

    // --- 7. VoiceCapture (Ready + Recording States) ---
    @Test
    fun voiceCaptureReadyLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_voicecapture_ready_light.png") {
            SampleVoiceCapture(recording = false)
        }

    @Test
    fun voiceCaptureRecordingLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "feature_voicecapture_recording_light.png") {
            SampleVoiceCapture(recording = true)
        }

    // --- 8. Tablet w840dp Landscape Viewport (ToneNavigationRail + Hub / Settings) ---
    @Test
    @Config(sdk = [34], qualifiers = "w840dp-h600dp-land-xhdpi")
    fun tabletW840dpHubWithNavigationRailLight() =
        captureScreen(ThemeMode.LIGHT, 1.0f, "tablet_w840dp_hub_rail_light.png") {
            SampleTabletShell(selectedIndex = 0) {
                SampleTabletHub()
            }
        }

    @Test
    @Config(sdk = [34], qualifiers = "w840dp-h600dp-land-xhdpi")
    fun tabletW840dpSettingsWithNavigationRailDark() =
        captureScreen(ThemeMode.DARK, 1.0f, "tablet_w840dp_settings_rail_dark.png") {
            SampleTabletShell(selectedIndex = 3) {
                SampleTabletSettings()
            }
        }

    private fun captureScreen(
        themeMode: ThemeMode,
        fontScale: Float,
        fileName: String,
        content: @Composable () -> Unit,
    ) {
        composeRule.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(
                LocalDensity provides Density(density = baseDensity.density, fontScale = fontScale),
            ) {
                ToneTheme(themeMode = themeMode, reducedMotion = true) {
                    content()
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onRoot().captureRoboImage(
            filePath = "src/test/snapshots/images/$fileName",
            roborazziOptions = crossPlatformOptions,
        )
    }

    @Composable
    private fun SampleChat() {
        val gfmTableReply = """
            已完成华东区 Q4 交付 SLA 对比汇总：

            | 承运商 | 准点率 | 平均交期 | 风险等级 |
            | --- | ---: | ---: | --- |
            | 顺丰冷链 | 99.2% | 18.4h | L1 |
            | 德邦专线 | 96.8% | 24.1h | L2 |

            请确认下一步调拨策略。
        """.trimIndent()

        ChatScreen(
            state = ChatUiState(
                conversationId = "conv_q4_ops",
                title = "Q4 供应链交付复盘",
                messages = persistentListOf(
                    ChatMessageUiItem(
                        message = ChatMessage(
                            id = "msg_1",
                            conversationId = "conv_q4_ops",
                            role = ChatMessageRole.USER,
                            content = "对比两家冷链承运商的 Q4 准点率和交期，并给出调拨建议。",
                            createdAt = "2026-12-26T09:15:00Z",
                        ),
                    ),
                    ChatMessageUiItem(
                        message = ChatMessage(
                            id = "msg_2",
                            conversationId = "conv_q4_ops",
                            role = ChatMessageRole.ASSISTANT,
                            content = gfmTableReply,
                            createdAt = "2026-12-26T09:15:12Z",
                        ),
                    ),
                ),
                activeClarification = ClarifyRequiredUiModel(
                    questionId = "clarify_1",
                    runId = "run_901",
                    prompt = "是否同步触发备用冷链运力审批单？",
                    options = persistentListOf(
                        ClarificationOptionUiModel(
                            value = "create_approval",
                            displayLabel = "生成 L2 调拨审批草稿",
                            isRecommended = true,
                            description = "仅创建草稿，需审批人二次确认后生效",
                        ),
                        ClarificationOptionUiModel(
                            value = "report_only",
                            displayLabel = "仅输出分析报告",
                        ),
                    ),
                    multiSelect = false,
                    allowFreeText = true,
                ),
                composerInput = "",
            ),
            onNavigateBack = {},
            onComposerChanged = {},
            onSendMessage = {},
            onStopRun = {},
            onRetry = {},
            onOpenDeepLink = {},
        )
    }

    @Composable
    private fun SampleSpacesTree() {
        val opsSpace = SpaceSummary(id = "sp_ops", slug = "ops", name = "华东运营空间")
        SpacesScreen(
            state = SpacesUiState(
                pane = SpacesPane.TREE,
                spaces = persistentListOf(opsSpace),
                activeSpace = opsSpace,
                currentPath = "sop/q4",
                pathStack = persistentListOf("sop"),
                treeNodes = persistentListOf(
                    FileTreeNode(
                        path = "sop/q4/cold-chain",
                        name = "冷链应急预案",
                        kind = FileTreeNodeKind.DIRECTORY,
                        updatedAt = "2026-12-25T14:00:00Z",
                    ),
                    FileTreeNode(
                        path = "sop/q4/delivery-playbook.md",
                        name = "delivery-playbook.md",
                        kind = FileTreeNodeKind.FILE,
                        sizeBytes = 14_280L,
                        mimeType = "text/markdown",
                        updatedAt = "2026-12-26T08:40:00Z",
                    ),
                    FileTreeNode(
                        path = "sop/q4/sla-metrics.csv",
                        name = "sla-metrics.csv",
                        kind = FileTreeNodeKind.FILE,
                        sizeBytes = 6_410L,
                        mimeType = "text/csv",
                        updatedAt = "2026-12-24T17:20:00Z",
                    ),
                ),
            ),
            onRefresh = {},
            onNavigateUp = {},
            onOpenSpace = {},
            onOpenTreeNode = {},
            onSearchQueryChanged = {},
            onSubmitSearch = {},
            onOpenSearchHit = {},
            onOpenExternalUrl = {},
        )
    }

    @Composable
    private fun SampleSpacesPreview() {
        val opsSpace = SpaceSummary(id = "sp_ops", slug = "ops", name = "华东运营空间")
        SpacesScreen(
            state = SpacesUiState(
                pane = SpacesPane.FILE_PREVIEW,
                spaces = persistentListOf(opsSpace),
                activeSpace = opsSpace,
                currentPath = "sop/q4",
                previewFilePath = "sop/q4/delivery-playbook.md",
                previewFileName = "delivery-playbook.md",
                previewMediaKind = SpacePreviewMediaKind.MARKDOWN,
                markdownPreviewMode = MarkdownPreviewMode.RENDERED,
                previewFile = SpaceFileContent(
                    path = "sop/q4/delivery-playbook.md",
                    name = "delivery-playbook.md",
                    content = """
                        # 华东冷链交付手册

                        - 核心 SLA：**24 小时内**完成干线直达
                        - 温控阈值：`2°C ~ 8°C` 全程连续记录
                        - 异常升级：延迟超过 2 小时自动触发 L2 审批
                    """.trimIndent(),
                    mimeType = "text/markdown",
                    sizeBytes = 14_280L,
                    updatedAt = "2026-12-26T08:40:00Z",
                ),
            ),
            onRefresh = {},
            onNavigateUp = {},
            onOpenSpace = {},
            onOpenTreeNode = {},
            onSearchQueryChanged = {},
            onSubmitSearch = {},
            onOpenSearchHit = {},
            onOpenExternalUrl = {},
        )
    }

    @Composable
    private fun SampleKb() {
        KbScreen(
            state = KbUiState(
                spaceSlug = "ops",
                health = KbHealthOverview(
                    spaceSlug = "ops",
                    totalDocs = 128,
                    publishedDocs = 112,
                    inReviewDocs = 9,
                    draftDocs = 5,
                    deprecatedDocs = 2,
                    freshnessRate = 94,
                    reviewDueCount = 4,
                    reviewOverdueCount = 1,
                    openGapsCount = 2,
                    pendingProposalsCount = 1,
                    securityAlertsCount = 0,
                    attentionDocs = listOf(
                        KbAttentionDoc(
                            fileId = "doc_1",
                            relPath = "sop/cold-chain-sla.md",
                            name = "冷链履约 SLA 规范",
                            lifecycleStatus = "published",
                            reviewState = "overdue",
                            authorityTier = "canonical",
                            updatedAt = "2026-11-18T10:00:00Z",
                        ),
                    ),
                ),
                taxonomy = persistentListOf(
                    KbTaxonomyTerm(id = "tax_1", slug = "logistics", name = "物流履约"),
                    KbTaxonomyTerm(id = "tax_2", slug = "compliance", name = "合规审计"),
                ),
                searchQuery = "冷链 SLA",
                hasSearched = true,
                searchHits = persistentListOf(
                    KbSearchHit(
                        chunkId = "chk_1",
                        sourceUri = "sop/cold-chain-sla.md",
                        headingPath = "温控与时效标准",
                        snippet = "华东大区冷链干线须在 18 小时内完成签收，温度偏差不得超过 ±1.5°C。",
                        score = 0.96,
                    ),
                ),
                proposals = persistentListOf(
                    KbProposal(
                        id = "prop_1",
                        title = "更新冬季华东冷链备用线路说明",
                        proposalType = "update",
                        status = "pending",
                        riskLevel = "l1",
                        spaceSlug = "ops",
                        targetRelPath = "sop/cold-chain-sla.md",
                        rationale = "新增苏南冬季雨雪天气应急中转仓及联系时效约定。",
                        summaryPoints = listOf("补充中转仓切换条件", "明确异常 30 分钟内上报"),
                        confidenceScore = 0.92,
                        createdByAgent = "kb-curator",
                        updatedAt = "2026-12-26T08:00:00Z",
                    ),
                ),
            ),
            onBack = {},
            onRefresh = {},
            onSelectTaxonomy = {},
            onSearchQueryChanged = {},
            onSubmitSearch = {},
            onDecideProposal = { _, _ -> },
            onOpenHitPreview = {},
            onOpenProposalPreview = {},
            onOpenAttentionDocPreview = {},
            onClosePreview = {},
            onDismissStatusNotice = {},
            onOpenSpace = {},
        )
    }

    @Composable
    private fun SampleTables(displayMode: TablesDisplayMode) {
        val table = WorkspaceTableSummary(
            id = "tbl_suppliers",
            slug = "suppliers",
            name = "华东核心供应商台账",
            description = "Q4 季度履约考核与交付周期追踪",
        )
        val fields = persistentListOf(
            WorkspaceTableField(id = "f_name", tableId = "tbl_suppliers", fieldKey = "supplier", name = "供应商", type = "text", position = 0),
            WorkspaceTableField(id = "f_sla", tableId = "tbl_suppliers", fieldKey = "sla", name = "准点率", type = "percent", position = 1),
            WorkspaceTableField(id = "f_lead", tableId = "tbl_suppliers", fieldKey = "lead_h", name = "交期(h)", type = "number", position = 2),
        )
        val views = persistentListOf(
            WorkspaceTableView(id = "v_all", tableId = "tbl_suppliers", name = "全部供应商", kind = "grid", position = 0),
            WorkspaceTableView(id = "v_watch", tableId = "tbl_suppliers", name = "重点关注", kind = "grid", position = 1),
        )
        val records = persistentListOf(
            WorkspaceTableRecord(
                id = "rec_1",
                tableId = "tbl_suppliers",
                autoNumber = 101L,
                cells = mapOf("supplier" to "顺丰冷链华东", "sla" to "99.2%", "lead_h" to "18.4"),
                updatedAt = "2026-12-26T08:30:00Z",
            ),
            WorkspaceTableRecord(
                id = "rec_2",
                tableId = "tbl_suppliers",
                autoNumber = 102L,
                cells = mapOf("supplier" to "德邦冷运专线", "sla" to "96.8%", "lead_h" to "24.1"),
                updatedAt = "2026-12-26T07:50:00Z",
            ),
            WorkspaceTableRecord(
                id = "rec_3",
                tableId = "tbl_suppliers",
                autoNumber = 103L,
                cells = mapOf("supplier" to "中通医药冷链", "sla" to "98.5%", "lead_h" to "20.0"),
                updatedAt = "2026-12-25T19:10:00Z",
            ),
        )

        TablesScreen(
            state = TablesUiState(
                spaceSlug = "ops",
                tables = persistentListOf(table),
                selectedTableId = table.id,
                fields = fields,
                views = views,
                selectedViewId = "v_all",
                records = records,
                totalRecords = records.size,
                displayMode = displayMode,
            ),
            onBack = {},
            onRefresh = {},
            onSelectTable = {},
            onSelectView = {},
            onSearchQueryChanged = {},
            onSubmitSearch = {},
            onSelectRecord = {},
            onCloseRecord = {},
            onOpenSpace = {},
            onSetDisplayMode = {},
        )
    }

    @Composable
    private fun SampleCalendar() {
        CalendarScreen(
            state = CalendarUiState(
                spaceSlug = "ops",
                rangeMode = CalendarRangeMode.TODAY,
                timezone = "Asia/Shanghai",
                windowStartIso = "2026-12-26T00:00:00Z",
                windowEndIso = "2026-12-26T23:59:59Z",
                calendars = persistentListOf(
                    WorkspaceCalendarInfo(id = "cal_ops", spaceSlug = "ops", name = "运营排班日历", timezone = "Asia/Shanghai"),
                    WorkspaceCalendarInfo(id = "cal_exec", spaceSlug = "ops", name = "交付评审", timezone = "Asia/Shanghai"),
                ),
                events = persistentListOf(
                    WorkspaceCalendarEvent(
                        id = "evt_1",
                        occurrenceId = "occ_1",
                        calendarId = "cal_ops",
                        calendarName = "运营排班日历",
                        title = "华东冷链周度调度例会",
                        location = "3F 会议室 B",
                        startUtc = "2026-12-26T02:00:00Z",
                        endUtc = "2026-12-26T03:00:00Z",
                        startLocal = "2026-12-26T10:00:00+08:00",
                        endLocal = "2026-12-26T11:00:00+08:00",
                        startTz = "Asia/Shanghai",
                        attendees = listOf(
                            CalendarEventAttendee(email = "lin@fdbase.invalid", name = "林致远", status = "accepted"),
                            CalendarEventAttendee(email = "zhou@fdbase.invalid", name = "周明", status = "accepted"),
                        ),
                    ),
                    WorkspaceCalendarEvent(
                        id = "evt_2",
                        occurrenceId = "occ_2",
                        calendarId = "cal_exec",
                        calendarName = "交付评审",
                        title = "Q4 供应商履约复核",
                        location = "线上会议",
                        startUtc = "2026-12-26T06:30:00Z",
                        endUtc = "2026-12-26T07:30:00Z",
                        startLocal = "2026-12-26T14:30:00+08:00",
                        endLocal = "2026-12-26T15:30:00+08:00",
                        startTz = "Asia/Shanghai",
                    ),
                ),
                freeBusy = CalendarFreeBusyResult(
                    start = "2026-12-26T00:00:00Z",
                    end = "2026-12-26T23:59:59Z",
                    timezone = "Asia/Shanghai",
                    mergedBusy = listOf(
                        CalendarBusyInterval(
                            startUtc = "2026-12-26T02:00:00Z",
                            endUtc = "2026-12-26T03:00:00Z",
                        ),
                        CalendarBusyInterval(
                            startUtc = "2026-12-26T06:30:00Z",
                            endUtc = "2026-12-26T07:30:00Z",
                        ),
                    ),
                ),
            ),
            onBack = {},
            onRefresh = {},
            onSelectRange = {},
            onSelectCalendar = {},
            onSelectEvent = {},
            onDismissEvent = {},
            onOpenSpace = {},
        )
    }

    @Composable
    private fun SampleOntology() {
        val schema = OntologySchemaSummary(
            id = "sch_supply",
            namespace = "supply_chain",
            spaceSlug = "ops",
            schemaVersion = "2.1.0",
            version = 2,
            objectTypes = listOf(
                OntologyObjectTypeDef(
                    name = "Warehouse",
                    displayName = "中心仓",
                    description = "区域冷链与干线仓储节点",
                    properties = listOf(
                        OntologyPropertyDef(name = "region", type = "string", required = true),
                        OntologyPropertyDef(name = "utilization", type = "percent", required = true),
                    ),
                ),
                OntologyObjectTypeDef(
                    name = "Carrier",
                    displayName = "承运商",
                ),
            ),
            actionTypes = listOf(
                OntologyActionTypeDef(
                    name = "rebalance_stock",
                    displayName = "触发跨仓调拨",
                    riskLevel = "l2",
                    targetObjectType = "Warehouse",
                    parameters = listOf(
                        OntologyActionParamDef(name = "target_warehouse", type = "string", required = true),
                    ),
                ),
            ),
        )
        OntologyScreen(
            state = OntologyUiState(
                spaceSlug = "ops",
                schemas = persistentListOf(
                    schema,
                    OntologySchemaSummary(id = "sch_fin", namespace = "finance", spaceSlug = "ops", schemaVersion = "1.4.0"),
                ),
                selectedNamespace = "supply_chain",
                selectedObjectType = "Warehouse",
                objects = persistentListOf(
                    OntologyObjectInstance(
                        id = "wh_sh_01",
                        title = "上海青浦冷链中心仓",
                        namespace = "supply_chain",
                        objectType = "Warehouse",
                        uri = "fdb://ontology/ops/supply_chain/Warehouse/wh_sh_01",
                        properties = mapOf("region" to "华东", "utilization" to "86%", "status" to "正常"),
                        updatedAt = "2026-12-26T09:00:00Z",
                    ),
                    OntologyObjectInstance(
                        id = "wh_sz_02",
                        title = "苏州昆山备用中转仓",
                        namespace = "supply_chain",
                        objectType = "Warehouse",
                        uri = "fdb://ontology/ops/supply_chain/Warehouse/wh_sz_02",
                        properties = mapOf("region" to "华东", "utilization" to "61%", "status" to "待命"),
                        updatedAt = "2026-12-26T08:45:00Z",
                    ),
                ),
                totalObjects = 2,
            ),
            onBack = {},
            onRefresh = {},
            onSelectNamespace = {},
            onSelectObjectType = {},
            onSearchQueryChanged = {},
            onInspectObject = {},
            onCloseInspector = {},
            onOpenAction = { _, _ -> },
            onCloseAction = {},
            onActionParamChanged = { _, _ -> },
            onDryRunChanged = {},
            onRequestExecute = {},
            onConfirmHighRisk = {},
            onCancelHighRisk = {},
            onOpenApproval = {},
            onOpenSpace = {},
        )
    }

    @Composable
    private fun SampleVoiceCapture(recording: Boolean) {
        val uiState = if (recording) {
            VoiceCaptureUiState(
                captureState = CaptureSessionState.RECORDING,
                isMeetingsPluginInstalled = true,
                sourceSpaceSlug = "ops",
                activeMeetingId = "mtg_20261226",
                elapsedMs = 185_000L,
                currentSeqNo = 4,
                sealedSegmentCount = 3,
                pendingUploadCount = 1,
                isSpeechActive = true,
                vadLevel = 0.68f,
            )
        } else {
            VoiceCaptureUiState(
                captureState = CaptureSessionState.IDLE,
                isMeetingsPluginInstalled = true,
                sourceSpaceSlug = "ops",
                elapsedMs = 0L,
                sealedSegmentCount = 0,
                pendingUploadCount = 0,
            )
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(ToneTheme.colors.bg),
        ) {
            ToneTopBar(title = "语音采集")
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(ToneTheme.spacing.space4),
                verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space3),
            ) {
                VoiceCaptureStatusBar(uiState = uiState)
                VoiceCaptureControlPanel(
                    uiState = uiState,
                    hasAudioPermission = true,
                    onStartRecording = {},
                    onResumeRecording = {},
                    onFinalizeRecording = {},
                    onFlushOfflineQueue = {},
                    onOpenPromotion = {},
                    onDismissError = {},
                )
            }
        }
    }

    @Composable
    private fun SampleTabletShell(
        selectedIndex: Int,
        content: @Composable () -> Unit,
    ) {
        val railItems = listOf(
            ToneBottomBarItem(
                id = "hub",
                label = "指挥中心",
                icon = { ToneText(text = "H", style = ToneTheme.typography.sm) },
            ),
            ToneBottomBarItem(
                id = "approvals",
                label = "审批",
                badgeCount = 2,
                icon = { ToneText(text = "A", style = ToneTheme.typography.sm) },
            ),
            ToneBottomBarItem(
                id = "spaces",
                label = "空间",
                icon = { ToneText(text = "S", style = ToneTheme.typography.sm) },
            ),
            ToneBottomBarItem(
                id = "settings",
                label = "设置",
                icon = { ToneText(text = "G", style = ToneTheme.typography.sm) },
            ),
        )

        Row(
            modifier = Modifier
                .fillMaxSize()
                .background(ToneTheme.colors.bg),
        ) {
            ToneNavigationRail(
                items = railItems,
                selectedIndex = selectedIndex,
                onSelect = {},
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
            ) {
                content()
            }
        }
    }

    @Composable
    private fun SampleTabletHub() {
        HubScreen(
            state = HubUiState(
                workspaceName = "华东交付中心",
                userDisplayName = "林致远",
                pendingApprovalsCount = 2,
                chatAvailability = HubChatAvailability.AVAILABLE,
                spaces = persistentListOf(
                    SpaceSummary(id = "sp_1", slug = "ops", name = "运营空间"),
                ),
                conversations = persistentListOf(
                    ConversationSummary(
                        id = "conv_1",
                        title = "Q4 供应商交付风险复盘",
                        lastMessagePreview = "已完成 3 项关键里程碑核对",
                        unreadCount = 1,
                        updatedAt = "2026-12-26T09:30:00Z",
                    ),
                ),
            ),
            onRefresh = {},
            onCreateConversation = {},
            onConversationClick = {},
            onApprovalsClick = {},
            onOpenExternalUrl = {},
            onOpenDeepLink = {},
        )
    }

    @Composable
    private fun SampleTabletSettings() {
        val active = ServerProfile(
            id = "srv_1",
            name = "华东生产工作区",
            baseUrl = "https://workspace.fdbase.invalid",
        )
        SettingsScreen(
            state = SettingsUiState(
                activeServer = active,
                servers = persistentListOf(active),
                themeMode = ThemeMode.DARK,
                requireBiometricConfirmation = true,
                appVersion = "0.1.0",
                serverVersion = "2.4.0",
                apiVersion = "v1",
                diagnosticsRoute = DiagnosticsRoute.WORKSPACE_SERVER,
                installIdPreview = "fdb_9a1c",
            ),
            onSelectThemeMode = {},
            onSwitchServer = {},
            onAddServer = {},
            onRevokeSession = {},
            onLogout = {},
            onCopyDiagnostic = {},
            onRefresh = {},
        )
    }
}
