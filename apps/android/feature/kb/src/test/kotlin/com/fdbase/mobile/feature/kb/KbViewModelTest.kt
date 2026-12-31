package com.fdbase.mobile.feature.kb

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposal
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectQueryResult
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class KbViewModelTest {
    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint("srv_1", "https://kb.example.com")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `load fetches health, taxonomy, and proposals, and decideProposal removes decided item`() = runTest {
        val fake = FakeKbApiClient()
        val vm = KbViewModel(endpoint = endpoint, apiClient = fake)

        vm.load("eng")
        advanceUntilIdle()

        assertEquals(88, vm.uiState.value.health?.freshnessRate)
        assertEquals(1, vm.uiState.value.taxonomy.size)
        assertEquals(1, vm.uiState.value.proposals.size)

        vm.onSearchQueryChanged("发布")
        vm.submitSearch()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.hasSearched)
        assertEquals(1, vm.uiState.value.searchHits.size)

        vm.openHitPreview(vm.uiState.value.searchHits.first())
        assertNotNull(vm.uiState.value.previewDoc)
        vm.closePreview()

        vm.decideProposal("prop_1", approve = true)
        advanceUntilIdle()
        assertTrue(vm.uiState.value.proposals.isEmpty())
        assertEquals(0, vm.uiState.value.health?.pendingProposalsCount)
        assertFalse(vm.uiState.value.statusNoticeIsConflict)
        assertNull(vm.uiState.value.decidingAction)
    }

    @Test
    fun `decideProposal on conflict retains proposal, preserves pending count, and marks conflict notice`() = runTest {
        val fake = FakeKbApiClient(
            decisionResult = KbProposalDecisionResult(
                applied = false,
                conflict = true,
                proposal = KbProposal(
                    id = "prop_1",
                    title = "更新回滚流程",
                    conflictReason = "target_modified",
                ),
            ),
        )
        val vm = KbViewModel(endpoint = endpoint, apiClient = fake)

        vm.load("eng")
        advanceUntilIdle()

        vm.decideProposal("prop_1", approve = true)
        advanceUntilIdle()

        assertEquals(1, vm.uiState.value.proposals.size)
        assertEquals("target_modified", vm.uiState.value.proposals.first().conflictReason)
        assertEquals(1, vm.uiState.value.health?.pendingProposalsCount)
        assertTrue(vm.uiState.value.statusNoticeIsConflict)
        assertTrue(vm.uiState.value.statusNotice.orEmpty().contains("冲突"))
        assertNull(vm.uiState.value.decidingProposalId)
        assertNull(vm.uiState.value.decidingAction)
    }

    @Test
    fun `decideProposal tracks rejecting action separately from approving while in flight`() = runTest {
        val gate = CompletableDeferred<KbProposalDecisionResult>()
        val fake = FakeKbApiClient(decisionGate = gate)
        val vm = KbViewModel(endpoint = endpoint, apiClient = fake)

        vm.load("eng")
        advanceUntilIdle()

        vm.decideProposal("prop_1", approve = false)
        runCurrent()

        assertEquals("prop_1", vm.uiState.value.decidingProposalId)
        assertEquals(KbProposalDecisionAction.REJECT, vm.uiState.value.decidingAction)

        gate.complete(KbProposalDecisionResult(applied = true, conflict = false))
        advanceUntilIdle()

        assertNull(vm.uiState.value.decidingProposalId)
        assertNull(vm.uiState.value.decidingAction)
        assertTrue(vm.uiState.value.proposals.isEmpty())
    }

    private class FakeKbApiClient(
        private val decisionResult: KbProposalDecisionResult = KbProposalDecisionResult(applied = true),
        private val decisionGate: CompletableDeferred<KbProposalDecisionResult>? = null,
    ) : ExpandedWorkspaceApiClient {
        override suspend fun fetchKbHealth(endpoint: ServerEndpoint, spaceSlug: String) =
            AppResult.Success(
                KbHealthOverview(
                    spaceSlug = spaceSlug,
                    totalDocs = 15,
                    publishedDocs = 12,
                    freshnessRate = 88,
                    pendingProposalsCount = 1,
                ),
            )

        override suspend fun listKbTaxonomy(endpoint: ServerEndpoint, spaceSlug: String) =
            AppResult.Success(listOf(KbTaxonomyTerm(id = "t1", slug = "ops", name = "运维")))

        override suspend fun searchKb(endpoint: ServerEndpoint, spaceSlug: String, query: String, limit: Int) =
            AppResult.Success(
                listOf(
                    KbSearchHit(
                        chunkId = "c1",
                        headingPath = "发布手册",
                        snippet = "灰度发布流程",
                        sourceUri = "fdb://eng/files/release.md",
                        score = 0.91,
                    ),
                ),
            )

        override suspend fun listKbProposals(endpoint: ServerEndpoint, spaceSlug: String, status: String?, limit: Int) =
            AppResult.Success(
                KbProposalListResult(
                    spaceSlug = spaceSlug,
                    total = 1,
                    pendingCount = 1,
                    proposals = listOf(KbProposal(id = "prop_1", title = "更新回滚流程")),
                ),
            )

        override suspend fun decideKbProposal(
            endpoint: ServerEndpoint,
            spaceSlug: String,
            proposalId: String,
            decision: String,
            note: String?,
        ): AppResult<KbProposalDecisionResult> {
            val res = decisionGate?.await() ?: decisionResult
            return AppResult.Success(res)
        }

        override suspend fun listTables(endpoint: ServerEndpoint, spaceSlug: String) =
            AppResult.Success(emptyList<WorkspaceTableSummary>())

        override suspend fun getTableDetail(endpoint: ServerEndpoint, tableId: String) =
            error("unused")

        override suspend fun queryTableRecords(endpoint: ServerEndpoint, tableId: String, search: String?, limit: Int, offset: Int) =
            AppResult.Success(WorkspaceTableRecordQueryResult())

        override suspend fun listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) =
            AppResult.Success(emptyList<WorkspaceCalendarInfo>())

        override suspend fun listCalendarEvents(endpoint: ServerEndpoint, spaceSlug: String?, startIso: String, endIso: String, timezone: String, limit: Int) =
            AppResult.Success(emptyList<WorkspaceCalendarEvent>())

        override suspend fun queryCalendarFreeBusy(endpoint: ServerEndpoint, calendarIds: List<String>, startIso: String, endIso: String, timezone: String) =
            AppResult.Success(CalendarFreeBusyResult())

        override suspend fun listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) =
            AppResult.Success(emptyList<OntologySchemaSummary>())

        override suspend fun queryOntologyObjects(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, limit: Int, offset: Int) =
            AppResult.Success(OntologyObjectQueryResult())

        override suspend fun getOntologyObject(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, objectId: String) =
            error("unused")

        override suspend fun executeOntologyAction(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, actionType: String, parameters: Map<String, String>, dryRun: Boolean, idempotencyKey: String?) =
            AppResult.Success(OntologyActionOutcome())
    }
}
