package com.fdbase.mobile.feature.calendar

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toImmutableList
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Clock
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import javax.inject.Inject

@HiltViewModel
class CalendarViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: ExpandedWorkspaceApiClient,
    private val clock: Clock,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        apiClient: ExpandedWorkspaceApiClient,
    ) : this(
        savedStateHandle,
        resolveEndpoint(savedStateHandle, activeServerProvider),
        apiClient,
        Clock.systemDefaultZone(),
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: ExpandedWorkspaceApiClient,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
        clock: Clock = Clock.systemUTC(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        clock,
    )

    private val _uiState = MutableStateFlow(CalendarUiState())
    val uiState: StateFlow<CalendarUiState> = _uiState.asStateFlow()

    private val _effects = Channel<CalendarEffect>(Channel.BUFFERED)
    val effects: Flow<CalendarEffect> = _effects.receiveAsFlow()

    fun load(
        spaceSlug: String? = _uiState.value.spaceSlug,
        rangeMode: CalendarRangeMode = _uiState.value.rangeMode,
    ) {
        val normalizedSlug = spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
        if (normalizedSlug != null) {
            savedStateHandle[KEY_SPACE_SLUG] = normalizedSlug
        }

        val zone = clock.zone ?: ZoneId.of("UTC")
        val startOfDay = ZonedDateTime.now(clock)
            .toLocalDate()
            .atStartOfDay(zone)
        val endTime = startOfDay.plusDays(rangeMode.daysSpan)
        val startIso = startOfDay.toInstant().let(DateTimeFormatter.ISO_INSTANT::format)
        val endIso = endTime.toInstant().let(DateTimeFormatter.ISO_INSTANT::format)
        val tzId = zone.id

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    spaceSlug = normalizedSlug,
                    rangeMode = rangeMode,
                    timezone = tzId,
                    windowStartIso = startIso,
                    windowEndIso = endIso,
                    isLoading = true,
                    isPluginUnavailable = false,
                    error = null,
                )
            }

            val (calendarsRes, eventsRes) = coroutineScope {
                val cals = async { apiClient.listCalendars(endpoint, normalizedSlug) }
                val evts = async {
                    apiClient.listCalendarEvents(
                        endpoint = endpoint,
                        spaceSlug = normalizedSlug,
                        startIso = startIso,
                        endIso = endIso,
                        timezone = tzId,
                        limit = 100,
                    )
                }
                Pair(cals.await(), evts.await())
            }

            val failures = listOf(calendarsRes, eventsRes).filterIsInstance<AppResult.Failure>()
            val authErr = failures.firstOrNull { it.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN }
            if (authErr != null) {
                _uiState.update { it.copy(isLoading = false, error = authErr.error) }
                _effects.send(CalendarEffect.SessionExpired)
                return@launch
            }

            if (failures.any { isPluginUnavailable(it.error) }) {
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        isPluginUnavailable = true,
                        calendars = persistentListOf(),
                        events = persistentListOf(),
                        freeBusy = null,
                        error = null,
                    )
                }
                return@launch
            }

            val calendars = calendarsRes.getOrNull().orEmpty()
            val events = eventsRes.getOrNull().orEmpty()
            val freeBusyRes = apiClient.queryCalendarFreeBusy(
                endpoint = endpoint,
                calendarIds = calendars.map { it.id },
                startIso = startIso,
                endIso = endIso,
                timezone = tzId,
            )

            if (freeBusyRes is AppResult.Failure &&
                freeBusyRes.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN
            ) {
                _uiState.update { it.copy(isLoading = false, error = freeBusyRes.error) }
                _effects.send(CalendarEffect.SessionExpired)
                return@launch
            }

            if (freeBusyRes is AppResult.Failure && isPluginUnavailable(freeBusyRes.error)) {
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        isPluginUnavailable = true,
                        calendars = persistentListOf(),
                        events = persistentListOf(),
                        freeBusy = null,
                        error = null,
                    )
                }
                return@launch
            }

            val firstErr = failures.firstOrNull()?.error
            _uiState.update { state ->
                val validSelectedCal = state.selectedCalendarId?.takeIf { sel ->
                    calendars.any { it.id == sel }
                }
                state.copy(
                    isLoading = false,
                    isPluginUnavailable = false,
                    calendars = calendars.toImmutableList(),
                    selectedCalendarId = validSelectedCal,
                    events = events.toImmutableList(),
                    freeBusy = freeBusyRes.getOrNull() ?: state.freeBusy,
                    error = if (eventsRes is AppResult.Success || calendarsRes is AppResult.Success) null else firstErr,
                )
            }
        }
    }

    fun selectRange(mode: CalendarRangeMode) {
        if (mode == _uiState.value.rangeMode && !_uiState.value.isLoading) return
        load(spaceSlug = _uiState.value.spaceSlug, rangeMode = mode)
    }

    fun selectCalendarFilter(calendarId: String?) {
        val next = if (_uiState.value.selectedCalendarId == calendarId) null else calendarId
        _uiState.update { it.copy(selectedCalendarId = next) }
    }

    fun openEventDetail(event: WorkspaceCalendarEvent) {
        _uiState.update { it.copy(selectedEvent = event) }
    }

    fun closeEventDetail() {
        _uiState.update { it.copy(selectedEvent = null) }
    }

    fun openSpaceDeepLink() {
        val slug = _uiState.value.spaceSlug
        if (slug.isNullOrBlank()) return
        viewModelScope.launch {
            _effects.send(CalendarEffect.OpenDeepLink("fdb://spaces/$slug"))
        }
    }

    private fun isPluginUnavailable(error: HumanError): Boolean =
        error.diagnostic?.contains(
            ExpandedWorkspaceApiClient.CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC,
            ignoreCase = true,
        ) == true

    companion object {
        private const val KEY_SERVER_ID = "cal_server_id"
        private const val KEY_BASE_URL = "cal_base_url"
        private const val KEY_SPACE_SLUG = "cal_space_slug"

        private fun resolveEndpoint(
            savedStateHandle: SavedStateHandle,
            activeServerProvider: ActiveServerSessionProvider,
        ): ServerEndpoint {
            val active = activeServerProvider.activeEndpoint
            if (active != null) {
                savedStateHandle[KEY_SERVER_ID] = active.serverId
                savedStateHandle[KEY_BASE_URL] = active.baseUrl
                return active
            }
            return ServerEndpoint(
                serverId = savedStateHandle.get<String>(KEY_SERVER_ID).orEmpty(),
                baseUrl = savedStateHandle.get<String>(KEY_BASE_URL).orEmpty(),
            )
        }
    }
}
