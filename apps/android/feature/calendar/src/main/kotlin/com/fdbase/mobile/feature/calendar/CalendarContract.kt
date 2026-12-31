package com.fdbase.mobile.feature.calendar

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

enum class CalendarRangeMode(val label: String, val daysSpan: Long) {
    TODAY("今日", 1L),
    WEEK("本周", 7L),
}

@Immutable
data class CalendarDaySection(
    val dateKey: String,
    val events: ImmutableList<WorkspaceCalendarEvent>,
)

@Immutable
data class CalendarUiState(
    val spaceSlug: String? = null,
    val rangeMode: CalendarRangeMode = CalendarRangeMode.TODAY,
    val timezone: String = "UTC",
    val windowStartIso: String = "",
    val windowEndIso: String = "",
    val isLoading: Boolean = false,
    val isPluginUnavailable: Boolean = false,
    val calendars: ImmutableList<WorkspaceCalendarInfo> = persistentListOf(),
    val selectedCalendarId: String? = null,
    val events: ImmutableList<WorkspaceCalendarEvent> = persistentListOf(),
    val freeBusy: CalendarFreeBusyResult? = null,
    val selectedEvent: WorkspaceCalendarEvent? = null,
    val error: HumanError? = null,
) {
    val visibleEvents: List<WorkspaceCalendarEvent>
        get() {
            val filterId = selectedCalendarId
            return if (filterId.isNullOrBlank()) {
                events
            } else {
                events.filter { it.calendarId == filterId }
            }
        }

    val groupedSections: List<CalendarDaySection>
        get() = visibleEvents
            .sortedBy { it.startUtc.ifBlank { it.startLocal } }
            .groupBy { it.dateKey }
            .entries
            .sortedBy { it.key }
            .map { (dateKey, dayEvents) ->
                CalendarDaySection(
                    dateKey = dateKey,
                    events = kotlinx.collections.immutable.persistentListOf<WorkspaceCalendarEvent>().addAll(dayEvents),
                )
            }
}

sealed interface CalendarEffect {
    data object SessionExpired : CalendarEffect
    data class OpenDeepLink(val uri: String) : CalendarEffect
}
