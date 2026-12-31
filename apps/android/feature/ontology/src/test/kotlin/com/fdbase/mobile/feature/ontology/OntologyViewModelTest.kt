package com.fdbase.mobile.feature.ontology

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyActionParamDef
import com.fdbase.mobile.core.model.OntologyActionTypeDef
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectLineage
import com.fdbase.mobile.core.model.OntologyObjectQueryResult
import com.fdbase.mobile.core.model.OntologyObjectTypeDef
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary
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
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

@OptIn(ExperimentalCoroutinesApi::class)
class OntologyViewModelTest {

    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://example.test")

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `load fetches schemas and queries first object type`() = runTest(testDispatcher) {
        val fake = FakeOntologyApiClient()
        val vm = OntologyViewModel(
            endpoint = endpoint,
            apiClient = fake,
            idempotencyKeyGenerator = { "idem-fixed-1" },
        )

        vm.load(spaceSlug = "supply-chain")
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isLoading)
        assertEquals("ops", state.selectedNamespace)
        assertEquals("Shipment", state.selectedObjectType)
        assertEquals(2, state.objects.size)

        vm.onSearchQueryChanged("华东")
        assertEquals(1, vm.uiState.value.filteredObjects.size)
        assertEquals("shp_1", vm.uiState.value.filteredObjects.first().id)

        vm.inspectObject(state.objects.first())
        advanceUntilIdle()
        assertEquals("erp_prod", vm.uiState.value.inspectedObject?.lineage?.sourceSystem)
        assertNull(vm.uiState.value.detailError)
    }

    @Test
    fun `high risk action requires secondary confirmation when dry run is off and routes to approval`() =
        runTest(testDispatcher) {
            val fake = FakeOntologyApiClient()
            val vm = OntologyViewModel(
                endpoint = endpoint,
                apiClient = fake,
                idempotencyKeyGenerator = { "idem-fixed-2" },
            )

            vm.load(spaceSlug = "supply-chain")
            advanceUntilIdle()

            val freezeAction = vm.uiState.value.activeSchema?.actionTypes?.first()
            requireNotNull(freezeAction)
            vm.openActionRunner(freezeAction)
            assertTrue(vm.uiState.value.dryRun)

            vm.onDryRunChanged(false)
            vm.onActionParamChanged("object_id", "shp_1")
            vm.requestExecuteAction()
            assertTrue(vm.uiState.value.pendingHighRiskConfirmation)
            assertEquals(0, fake.executedCount)

            vm.confirmHighRiskAction()
            advanceUntilIdle()

            assertEquals(1, fake.executedCount)
            assertEquals("idem-fixed-2", fake.lastIdempotencyKey)
            assertFalse(fake.lastDryRun)
            val outcome = vm.uiState.value.lastActionOutcome
            assertTrue(outcome?.isPendingApproval == true)
            assertEquals("apr_901", outcome?.approvalId)

            vm.effects.test {
                vm.openApproval("apr_901")
                advanceUntilIdle()
                assertEquals(OntologyEffect.OpenApprovalDetail("apr_901"), awaitItem())
                cancelAndIgnoreRemainingEvents()
            }
        }

    @Test
    fun `action execution failure surfaces actionError inside sheet instead of hiding behind screen error`() =
        runTest(testDispatcher) {
            val fake = FakeOntologyApiClient().apply {
                executeResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(500)))
            }
            val vm = OntologyViewModel(endpoint = endpoint, apiClient = fake)

            vm.load(spaceSlug = "supply-chain")
            advanceUntilIdle()

            val freezeAction = vm.uiState.value.activeSchema?.actionTypes?.first()
            requireNotNull(freezeAction)
            vm.openActionRunner(freezeAction)
            vm.requestExecuteAction()
            advanceUntilIdle()

            assertNotNull(vm.uiState.value.actionError)
            assertNull(vm.uiState.value.error)

            vm.dismissActionError()
            assertNull(vm.uiState.value.actionError)
        }

    @Test
    fun `inspectObject failure surfaces detailError instead of silently swallowing error`() =
        runTest(testDispatcher) {
            val fake = FakeOntologyApiClient().apply {
                getObjectResult = AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable("offline")))
            }
            val vm = OntologyViewModel(endpoint = endpoint, apiClient = fake)

            vm.load(spaceSlug = "supply-chain")
            advanceUntilIdle()

            vm.inspectObject(vm.uiState.value.objects.first())
            advanceUntilIdle()

            assertFalse(vm.uiState.value.isLoadingDetail)
            assertNotNull(vm.uiState.value.detailError)

            vm.closeInspector()
            assertNull(vm.uiState.value.detailError)
            assertNull(vm.uiState.value.inspectedObject)
        }
}

private class FakeOntologyApiClient : ExpandedWorkspaceApiClient {
    var executedCount = 0
    var lastIdempotencyKey: String? = null
    var lastDryRun: Boolean = true
    var getObjectResult: AppResult<OntologyObjectInstance>? = null
    var executeResult: AppResult<OntologyActionOutcome>? = null

    override suspend fun listOntologySchemas(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<OntologySchemaSummary>> = AppResult.Success(
        listOf(
            OntologySchemaSummary(
                id = "sch_1",
                namespace = "ops",
                spaceSlug = spaceSlug,
                objectTypes = listOf(
                    OntologyObjectTypeDef(name = "Shipment", displayName = "发运单"),
                ),
                actionTypes = listOf(
                    OntologyActionTypeDef(
                        name = "freeze_shipment",
                        displayName = "冻结发运",
                        riskLevel = "l3",
                        targetObjectType = "Shipment",
                        parameters = listOf(
                            OntologyActionParamDef(name = "object_id", required = true),
                        ),
                    ),
                ),
            ),
        ),
    )

    override suspend fun queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        limit: Int,
        offset: Int,
    ): AppResult<OntologyObjectQueryResult> = AppResult.Success(
        OntologyObjectQueryResult(
            namespace = namespace,
            objectType = objectType,
            total = 2,
            items = listOf(
                OntologyObjectInstance(
                    id = "shp_1",
                    title = "华东冷链 #102",
                    namespace = namespace,
                    objectType = objectType,
                    properties = mapOf("region" to "华东", "status" to "运输中"),
                ),
                OntologyObjectInstance(
                    id = "shp_2",
                    title = "华南干线 #209",
                    namespace = namespace,
                    objectType = objectType,
                    properties = mapOf("region" to "华南", "status" to "已签收"),
                ),
            ),
        ),
    )

    override suspend fun getOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectId: String,
    ): AppResult<OntologyObjectInstance> = getObjectResult ?: AppResult.Success(
        OntologyObjectInstance(
            id = objectId,
            title = "华东冷链 #102",
            namespace = namespace,
            objectType = objectType,
            properties = mapOf("region" to "华东", "status" to "运输中"),
            lineage = OntologyObjectLineage(
                sourceSystem = "erp_prod",
                sourceTable = "shipments",
                sourcePk = objectId,
                syncedAt = "2026-12-26T08:00:00Z",
            ),
        ),
    )

    override suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        parameters: Map<String, String>,
        dryRun: Boolean,
        idempotencyKey: String?,
    ): AppResult<OntologyActionOutcome> {
        executedCount += 1
        lastDryRun = dryRun
        lastIdempotencyKey = idempotencyKey
        return executeResult ?: AppResult.Success(
            OntologyActionOutcome(
                executionId = "exec_1",
                actionType = actionType,
                namespace = namespace,
                status = "pending_approval",
                requiresApproval = true,
                approvalId = "apr_901",
            ),
        )
    }

    override suspend fun fetchKbHealth(endpoint: ServerEndpoint, spaceSlug: String): AppResult<KbHealthOverview> =
        error("unused")

    override suspend fun listKbTaxonomy(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<KbTaxonomyTerm>> =
        error("unused")

    override suspend fun searchKb(endpoint: ServerEndpoint, spaceSlug: String, query: String, limit: Int): AppResult<List<KbSearchHit>> =
        error("unused")

    override suspend fun listKbProposals(endpoint: ServerEndpoint, spaceSlug: String, status: String?, limit: Int): AppResult<KbProposalListResult> =
        error("unused")

    override suspend fun decideKbProposal(endpoint: ServerEndpoint, spaceSlug: String, proposalId: String, decision: String, note: String?): AppResult<KbProposalDecisionResult> =
        error("unused")

    override suspend fun listTables(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<WorkspaceTableSummary>> =
        error("unused")

    override suspend fun getTableDetail(endpoint: ServerEndpoint, tableId: String): AppResult<WorkspaceTableDetail> =
        error("unused")

    override suspend fun queryTableRecords(endpoint: ServerEndpoint, tableId: String, search: String?, limit: Int, offset: Int): AppResult<WorkspaceTableRecordQueryResult> =
        error("unused")

    override suspend fun listCalendars(endpoint: ServerEndpoint, spaceSlug: String?): AppResult<List<WorkspaceCalendarInfo>> =
        error("unused")

    override suspend fun listCalendarEvents(endpoint: ServerEndpoint, spaceSlug: String?, startIso: String, endIso: String, timezone: String, limit: Int): AppResult<List<WorkspaceCalendarEvent>> =
        error("unused")

    override suspend fun queryCalendarFreeBusy(endpoint: ServerEndpoint, calendarIds: List<String>, startIso: String, endIso: String, timezone: String): AppResult<CalendarFreeBusyResult> =
        error("unused")
}
