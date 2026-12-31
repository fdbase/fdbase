package com.fdbase.mobile.feature.tables

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyObjectQueryResult
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableField
import com.fdbase.mobile.core.model.WorkspaceTableRecord
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.model.WorkspaceTableView
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TablesViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint("srv_1", "https://tables.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `load selects first table, loads fields and records, toggles display mode, and inspects record`() = runTest {
        val api = FakeTablesApiClient()
        val vm = TablesViewModel(endpoint = endpoint, apiClient = api)

        vm.load("ops")
        advanceUntilIdle()

        assertEquals("tbl_1", vm.uiState.value.selectedTableId)
        assertEquals("v1", vm.uiState.value.selectedViewId)
        assertEquals(2, vm.uiState.value.fields.size)
        assertEquals(1, vm.uiState.value.records.size)
        assertEquals(TablesDisplayMode.CARDS, vm.uiState.value.displayMode)

        vm.toggleDisplayMode()
        assertEquals(TablesDisplayMode.COMPACT_GRID, vm.uiState.value.displayMode)
        vm.toggleDisplayMode()
        assertEquals(TablesDisplayMode.CARDS, vm.uiState.value.displayMode)

        vm.inspectRecord(vm.uiState.value.records.first())
        assertNotNull(vm.uiState.value.selectedRecord)
        vm.closeRecordInspector()
        assertNull(vm.uiState.value.selectedRecord)
    }

    @Test
    fun `selectView updates selectedViewId, applies view display mode, and triggers record reload`() = runTest {
        val api = FakeTablesApiClient()
        val vm = TablesViewModel(endpoint = endpoint, apiClient = api)

        vm.load("ops")
        advanceUntilIdle()
        assertEquals(1, api.queryCalls)
        assertEquals("v1", vm.uiState.value.selectedViewId)

        // Re-selecting current view is a no-op
        vm.selectView("v1")
        advanceUntilIdle()
        assertEquals(1, api.queryCalls)

        // Selecting grid view switches to COMPACT_GRID and reloads records
        vm.selectView("v2")
        advanceUntilIdle()
        assertEquals("v2", vm.uiState.value.selectedViewId)
        assertEquals(TablesDisplayMode.COMPACT_GRID, vm.uiState.value.displayMode)
        assertEquals(2, api.queryCalls)

        // Selecting card view switches back to CARDS and reloads records
        vm.selectView("v1")
        advanceUntilIdle()
        assertEquals("v1", vm.uiState.value.selectedViewId)
        assertEquals(TablesDisplayMode.CARDS, vm.uiState.value.displayMode)
        assertEquals(3, api.queryCalls)
    }

    @Test
    fun `incremental pagination loads 50 records per page, appends deduplicated rows, and stops when total reached`() = runTest {
        val allRecords = (1..75).map { idx ->
            WorkspaceTableRecord(
                id = "rec_$idx",
                autoNumber = idx.toLong(),
                cells = mapOf("title" to "订单 #$idx", "amount" to "${idx * 100}"),
            )
        }
        val api = FakeTablesApiClient(backingRecords = allRecords)
        val vm = TablesViewModel(endpoint = endpoint, apiClient = api)

        vm.load("ops")
        advanceUntilIdle()

        // First page: limit=50, offset=0, total=75 -> hasMoreRecords=true
        assertEquals(50, vm.uiState.value.records.size)
        assertEquals(75, vm.uiState.value.totalRecords)
        assertEquals(true, vm.uiState.value.hasMoreRecords)
        assertEquals(false, vm.uiState.value.isLoadingMore)
        assertEquals(listOf(50 to 0), api.recordedPages)

        // Second page: loadMoreRecords -> limit=50, offset=50 -> 25 remaining appended -> total 75, hasMoreRecords=false
        vm.loadMoreRecords()
        advanceUntilIdle()

        assertEquals(75, vm.uiState.value.records.size)
        assertEquals("rec_1", vm.uiState.value.records.first().id)
        assertEquals("rec_75", vm.uiState.value.records.last().id)
        assertEquals(false, vm.uiState.value.hasMoreRecords)
        assertEquals(false, vm.uiState.value.isLoadingMore)
        assertEquals(listOf(50 to 0, 50 to 50), api.recordedPages)

        // Calling loadMoreRecords again when hasMoreRecords=false is a no-op
        vm.loadMoreRecords()
        advanceUntilIdle()
        assertEquals(2, api.queryCalls)
    }

    private class FakeTablesApiClient(
        private val backingRecords: List<WorkspaceTableRecord> = listOf(
            WorkspaceTableRecord(
                id = "r1",
                autoNumber = 1,
                cells = mapOf("title" to "年度续约", "amount" to "12000"),
            ),
        ),
    ) : ExpandedWorkspaceApiClient {
        var queryCalls: Int = 0
        val recordedPages = mutableListOf<Pair<Int, Int>>()

        override suspend fun listTables(endpoint: ServerEndpoint, spaceSlug: String) =
            AppResult.Success(listOf(WorkspaceTableSummary(id = "tbl_1", slug = "orders", name = "订单表")))

        override suspend fun getTableDetail(endpoint: ServerEndpoint, tableId: String) =
            AppResult.Success(
                WorkspaceTableDetail(
                    table = WorkspaceTableSummary(id = tableId, name = "订单表"),
                    fields = listOf(
                        WorkspaceTableField(id = "f1", fieldKey = "title", name = "名称", type = "text", position = 0),
                        WorkspaceTableField(id = "f2", fieldKey = "amount", name = "金额", type = "currency", position = 1),
                    ),
                    views = listOf(
                        WorkspaceTableView(id = "v1", name = "卡片视图", kind = "cards", position = 0),
                        WorkspaceTableView(id = "v2", name = "全量表格", kind = "grid", position = 1),
                    ),
                ),
            )

        override suspend fun queryTableRecords(endpoint: ServerEndpoint, tableId: String, search: String?, limit: Int, offset: Int): AppResult<WorkspaceTableRecordQueryResult> {
            queryCalls++
            recordedPages.add(limit to offset)
            val slice = backingRecords.drop(offset).take(limit)
            return AppResult.Success(
                WorkspaceTableRecordQueryResult(
                    items = slice,
                    total = backingRecords.size,
                ),
            )
        }

        override suspend fun fetchKbHealth(endpoint: ServerEndpoint, spaceSlug: String) = AppResult.Success(KbHealthOverview())
        override suspend fun listKbTaxonomy(endpoint: ServerEndpoint, spaceSlug: String) = AppResult.Success(emptyList<KbTaxonomyTerm>())
        override suspend fun searchKb(endpoint: ServerEndpoint, spaceSlug: String, query: String, limit: Int) = AppResult.Success(emptyList<KbSearchHit>())
        override suspend fun listKbProposals(endpoint: ServerEndpoint, spaceSlug: String, status: String?, limit: Int) = AppResult.Success(KbProposalListResult())
        override suspend fun decideKbProposal(endpoint: ServerEndpoint, spaceSlug: String, proposalId: String, decision: String, note: String?) = AppResult.Success(KbProposalDecisionResult())
        override suspend fun listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) = AppResult.Success(emptyList<WorkspaceCalendarInfo>())
        override suspend fun listCalendarEvents(endpoint: ServerEndpoint, spaceSlug: String?, startIso: String, endIso: String, timezone: String, limit: Int) = AppResult.Success(emptyList<WorkspaceCalendarEvent>())
        override suspend fun queryCalendarFreeBusy(endpoint: ServerEndpoint, calendarIds: List<String>, startIso: String, endIso: String, timezone: String) = AppResult.Success(CalendarFreeBusyResult())
        override suspend fun listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) = AppResult.Success(emptyList<OntologySchemaSummary>())
        override suspend fun queryOntologyObjects(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, limit: Int, offset: Int) = AppResult.Success(OntologyObjectQueryResult())
        override suspend fun getOntologyObject(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, objectId: String) = error("unused")
        override suspend fun executeOntologyAction(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, actionType: String, parameters: Map<String, String>, dryRun: Boolean, idempotencyKey: String?) = AppResult.Success(OntologyActionOutcome())
    }
}
