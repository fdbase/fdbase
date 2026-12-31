package com.fdbase.mobile.feature.tables

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.WorkspaceTableField
import com.fdbase.mobile.core.model.WorkspaceTableRecord
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.model.WorkspaceTableView
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

enum class TablesDisplayMode {
    CARDS,
    COMPACT_GRID,
}

@Immutable
data class TablesUiState(
    val spaceSlug: String = "",
    val isLoading: Boolean = false,
    val isLoadingRecords: Boolean = false,
    val tables: ImmutableList<WorkspaceTableSummary> = persistentListOf(),
    val selectedTableId: String? = null,
    val fields: ImmutableList<WorkspaceTableField> = persistentListOf(),
    val views: ImmutableList<WorkspaceTableView> = persistentListOf(),
    val selectedViewId: String? = null,
    val records: ImmutableList<WorkspaceTableRecord> = persistentListOf(),
    val totalRecords: Int = 0,
    val hasMoreRecords: Boolean = false,
    val isLoadingMore: Boolean = false,
    val displayMode: TablesDisplayMode = TablesDisplayMode.CARDS,
    val searchQuery: String = "",
    val selectedRecord: WorkspaceTableRecord? = null,
    val error: HumanError? = null,
) {
    val selectedTable: WorkspaceTableSummary?
        get() = tables.firstOrNull { it.id == selectedTableId }

    val selectedView: WorkspaceTableView?
        get() = views.firstOrNull { it.id == selectedViewId }
}

sealed interface TablesEffect {
    data object SessionExpired : TablesEffect
    data class OpenDeepLink(val uri: String) : TablesEffect
}
