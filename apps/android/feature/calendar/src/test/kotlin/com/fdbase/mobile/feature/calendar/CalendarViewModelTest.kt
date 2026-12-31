package com.fdbase.mobile.feature.calendar

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.CalendarBusyInterval
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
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
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

@OptIn(ExperimentalCoroutinesApi::class)
class CalendarViewModelTest {

    private val testDispatcher = StandardTestDispatcher()
    private val endpoint = ServerEndpoint(serverId = "srv_1", baseUrl = "https://example.test")
    private val fixedClock = Clock.fixed(Instant.parse("2026-12-26T09:00:00Z"), ZoneOffset.UTC)

    @BeforeEach
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @AfterEach
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun `load fetches calendars events and free busy then groups by date`() = runTest(testDispatcher) {
        val fake = FakeCalendarApiClient()
        val vm = CalendarViewModel(endpoint = endpoint, apiClient = fake, clock = fixedClock)

        vm.load(spaceSlug = "team-ops", rangeMode = CalendarRangeMode.TODAY)
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isLoading)
        assertFalse(state.isPluginUnavailable)
        assertEquals(2, state.calendars.size)
        assertEquals(2, state.events.size)
        assertEquals(1, state.groupedSections.size)
        assertEquals("2026-12-26", state.groupedSections.first().dateKey)
        assertEquals(1, state.freeBusy?.mergedBusy?.size)

        vm.selectCalendarFilter("cal_2")
        assertEquals(1, vm.uiState.value.visibleEvents.size)
        assertEquals("evt_2", vm.uiState.value.visibleEvents.first().id)

        vm.openEventDetail(vm.uiState.value.visibleEvents.first())
        assertEquals("evt_2", vm.uiState.value.selectedEvent?.id)
        vm.closeEventDetail()
        assertNull(vm.uiState.value.selectedEvent)
    }

    @Test
    fun `plugin unavailable diagnostic transitions to graceful fallback state`() = runTest(testDispatcher) {
        val fake = FakeCalendarApiClient(pluginUnavailable = true)
        val vm = CalendarViewModel(endpoint = endpoint, apiClient = fake, clock = fixedClock)

        vm.load(spaceSlug = "team-ops")
        advanceUntilIdle()

        val state = vm.uiState.value
        assertFalse(state.isLoading)
        assertTrue(state.isPluginUnavailable)
        assertNull(state.error)
        assertTrue(state.events.isEmpty())
    }

    @Test
    fun `session expired emits SessionExpired effect`() = runTest(testDispatcher) {
        val fake = FakeCalendarApiClient(authExpired = true)
        val vm = CalendarViewModel(endpoint = endpoint, apiClient = fake, clock = fixedClock)

        vm.effects.test {
            vm.load(spaceSlug = "team-ops")
            advanceUntilIdle()
            assertEquals(CalendarEffect.SessionExpired, awaitItem())
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `computeNormalizedBusySegments clamps intervals within window`() {
        val segs = computeNormalizedBusySegments(
            windowStartIso = "2026-12-26T00:00:00Z",
            windowEndIso = "2026-12-27T00:00:00Z",
            intervals = listOf(
                CalendarBusyInterval("2026-12-26T06:00:00Z", "2026-12-26T12:00:00Z"),
            ),
        )
        assertEquals(1, segs.size)
        assertEquals(0.25f, segs.first().first, 0.01f)
        assertEquals(0.50f, segs.first().second, 0.01f)
    }

    @Test
    fun `computeFreeBusyTimelineSlots handles overlapping intervals without exceeding weight 1`() {
        val slots = computeFreeBusyTimelineSlots(
            windowStartIso = "2026-12-26T00:00:00Z",
            windowEndIso = "2026-12-27T00:00:00Z",
            intervals = listOf(
                CalendarBusyInterval("2026-12-26T06:00:00Z", "2026-12-26T12:00:00Z"),
                CalendarBusyInterval("2026-12-26T08:00:00Z", "2026-12-26T15:00:00Z"),
                CalendarBusyInterval("2026-12-26T14:30:00Z", "2026-12-26T18:00:00Z"),
            ),
        )
        assertTrue(slots.isNotEmpty())
        assertTrue(slots.all { it.weight > 0f })
        val total = slots.sumOf { it.weight.toDouble() }.toFloat()
        assertEquals(1f, total, 0.001f)
        assertEquals(1, slots.count { it.isBusy })
        assertEquals(0.5f, slots.first { it.isBusy }.weight, 0.005f)
    }

    @Test
    fun `computeFreeBusyTimelineSlots handles 1-minute back-to-back slots without weight overflow`() {
        val oneMinSlots = (0 until 60).map { minute ->
            val start = Instant.parse("2026-12-26T23:00:00Z").plusSeconds(minute * 60L)
            val end = start.plusSeconds(60L)
            CalendarBusyInterval(start.toString(), end.toString())
        }
        val slots = computeFreeBusyTimelineSlots(
            windowStartIso = "2026-12-26T00:00:00Z",
            windowEndIso = "2026-12-27T00:00:00Z",
            intervals = oneMinSlots,
        )
        assertTrue(slots.isNotEmpty())
        assertTrue(slots.all { it.weight > 0f })
        val total = slots.sumOf { it.weight.toDouble() }.toFloat()
        assertTrue(total <= 1.001f, "Total row weight must never exceed 1f, was $total")
        assertEquals(1f, total, 0.002f)

        val disjointOneMinSlots = (0 until 30).map { idx ->
            val start = Instant.parse("2026-12-26T23:00:00Z").plusSeconds(idx * 120L)
            val end = start.plusSeconds(60L)
            CalendarBusyInterval(start.toString(), end.toString())
        }
        val disjointSlots = computeFreeBusyTimelineSlots(
            windowStartIso = "2026-12-26T00:00:00Z",
            windowEndIso = "2026-12-27T00:00:00Z",
            intervals = disjointOneMinSlots,
        )
        assertTrue(disjointSlots.all { it.weight > 0f })
        val disjointTotal = disjointSlots.sumOf { it.weight.toDouble() }.toFloat()
        assertTrue(disjointTotal <= 1.001f, "Disjoint 1-minute slots overflowed weight: $disjointTotal")
    }

    @Test
    fun `computeFreeBusyTimelineSlots handles full-day block cleanly`() {
        val slots = computeFreeBusyTimelineSlots(
            windowStartIso = "2026-12-26T00:00:00Z",
            windowEndIso = "2026-12-27T00:00:00Z",
            intervals = listOf(
                CalendarBusyInterval("2026-12-25T20:00:00Z", "2026-12-27T04:00:00Z"),
            ),
        )
        assertEquals(1, slots.size)
        assertTrue(slots.first().isBusy)
        assertEquals(1f, slots.first().weight, 0.001f)
    }

    @Test
    fun `isSafeHttpsConferenceUrl accepts https and rejects non-https or malformed strings`() {
        assertTrue(isSafeHttpsConferenceUrl("https://example.test/room-123"))
        assertFalse(isSafeHttpsConferenceUrl("http://example.test/room-123"))
        assertFalse(isSafeHttpsConferenceUrl("custom-scheme:room-123"))
        assertFalse(isSafeHttpsConferenceUrl("https://example.test/has space"))
        assertFalse(isSafeHttpsConferenceUrl(""))
    }
}

private class FakeCalendarApiClient(
    private val pluginUnavailable: Boolean = false,
    private val authExpired: Boolean = false,
) : ExpandedWorkspaceApiClient {

    override suspend fun listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
    ): AppResult<List<WorkspaceCalendarInfo>> {
        if (authExpired) return AppResult.Failure(authError())
        if (pluginUnavailable) return AppResult.Failure(pluginError())
        return AppResult.Success(
            listOf(
                WorkspaceCalendarInfo(id = "cal_1", name = "研发同步", spaceSlug = "team-ops"),
                WorkspaceCalendarInfo(id = "cal_2", name = "值班排期", spaceSlug = "team-ops"),
            ),
        )
    }

    override suspend fun listCalendarEvents(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        startIso: String,
        endIso: String,
        timezone: String,
        limit: Int,
    ): AppResult<List<WorkspaceCalendarEvent>> {
        if (authExpired) return AppResult.Failure(authError())
        if (pluginUnavailable) return AppResult.Failure(pluginError())
        return AppResult.Success(
            listOf(
                WorkspaceCalendarEvent(
                    id = "evt_1",
                    calendarId = "cal_1",
                    calendarName = "研发同步",
                    title = "晨会对齐",
                    startUtc = "2026-12-26T02:00:00Z",
                    endUtc = "2026-12-26T02:30:00Z",
                    startLocal = "2026-12-26T10:00:00+08:00",
                    endLocal = "2026-12-26T10:30:00+08:00",
                ),
                WorkspaceCalendarEvent(
                    id = "evt_2",
                    calendarId = "cal_2",
                    calendarName = "值班排期",
                    title = "发布窗口值守",
                    startUtc = "2026-12-26T06:00:00Z",
                    endUtc = "2026-12-26T07:00:00Z",
                    startLocal = "2026-12-26T14:00:00+08:00",
                    endLocal = "2026-12-26T15:00:00+08:00",
                ),
            ),
        )
    }

    override suspend fun queryCalendarFreeBusy(
        endpoint: ServerEndpoint,
        calendarIds: List<String>,
        startIso: String,
        endIso: String,
        timezone: String,
    ): AppResult<CalendarFreeBusyResult> {
        if (authExpired) return AppResult.Failure(authError())
        if (pluginUnavailable) return AppResult.Failure(pluginError())
        return AppResult.Success(
            CalendarFreeBusyResult(
                start = startIso,
                end = endIso,
                timezone = timezone,
                mergedBusy = listOf(
                    CalendarBusyInterval("2026-12-26T02:00:00Z", "2026-12-26T02:30:00Z"),
                ),
            ),
        )
    }

    private fun pluginError() = HumanError(
        title = "当前工作区未启用日程服务",
        message = "请联系空间管理员启用日程扩展。",
        recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
        diagnostic = ExpandedWorkspaceApiClient.CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC,
    )

    private fun authError() = HumanError(
        title = "登录已过期",
        message = "请重新登录。",
        recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
    )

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

    override suspend fun listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String): AppResult<List<OntologySchemaSummary>> =
        error("unused")

    override suspend fun queryOntologyObjects(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, limit: Int, offset: Int): AppResult<OntologyObjectQueryResult> =
        error("unused")

    override suspend fun getOntologyObject(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, objectId: String): AppResult<OntologyObjectInstance> =
        error("unused")

    override suspend fun executeOntologyAction(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, actionType: String, parameters: Map<String, String>, dryRun: Boolean, idempotencyKey: String?): AppResult<OntologyActionOutcome> =
        error("unused")
}
