package com.fdbase.mobile.feature.tables

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.model.WorkspaceTableRecord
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
import javax.inject.Inject

@HiltViewModel
class TablesViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: ExpandedWorkspaceApiClient,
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
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: ExpandedWorkspaceApiClient,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
    )

    private val _uiState = MutableStateFlow(TablesUiState())
    val uiState: StateFlow<TablesUiState> = _uiState.asStateFlow()

    private val _effects = Channel<TablesEffect>(Channel.BUFFERED)
    val effects: Flow<TablesEffect> = _effects.receiveAsFlow()

    fun load(spaceSlug: String, initialTableId: String? = null) {
        val cleanSlug = spaceSlug.trim()
        if (cleanSlug.isEmpty()) return
        savedStateHandle[KEY_SPACE_SLUG] = cleanSlug
        viewModelScope.launch {
            _uiState.update { it.copy(spaceSlug = cleanSlug, isLoading = true, error = null) }
            when (val res = apiClient.listTables(endpoint, cleanSlug)) {
                is AppResult.Success -> {
                    val tables = res.value
                    val chosenId = initialTableId?.takeIf { id -> tables.any { it.id == id } }
                        ?: _uiState.value.selectedTableId?.takeIf { id -> tables.any { it.id == id } }
                        ?: tables.firstOrNull()?.id
                    _uiState.update {
                        it.copy(
                            isLoading = false,
                            tables = tables.toImmutableList(),
                            selectedTableId = chosenId,
                            error = null,
                        )
                    }
                    if (chosenId != null) {
                        loadTableContent(chosenId, search = _uiState.value.searchQuery)
                    }
                }
                is AppResult.Failure -> {
                    if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, error = res.error) }
                        _effects.send(TablesEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isLoading = false, error = res.error) }
                    }
                }
            }
        }
    }

    fun selectTable(tableId: String) {
        if (tableId.isBlank() || tableId == _uiState.value.selectedTableId) return
        _uiState.update {
            it.copy(
                selectedTableId = tableId,
                selectedViewId = null,
                selectedRecord = null,
                records = persistentListOf(),
                totalRecords = 0,
                hasMoreRecords = false,
                isLoadingMore = false,
                error = null,
            )
        }
        viewModelScope.launch {
            loadTableContent(tableId, search = _uiState.value.searchQuery)
        }
    }

    fun selectView(viewId: String) {
        val cleanViewId = viewId.trim()
        val current = _uiState.value
        if (cleanViewId.isEmpty() || cleanViewId == current.selectedViewId) return
        val targetView = current.views.firstOrNull { it.id == cleanViewId }
        val nextDisplayMode = resolveDisplayModeForViewKind(
            kind = targetView?.kind,
            fallback = current.displayMode,
        )
        _uiState.update {
            it.copy(
                selectedViewId = cleanViewId,
                displayMode = nextDisplayMode,
                selectedRecord = null,
                error = null,
            )
        }
        val tableId = current.selectedTableId ?: return
        viewModelScope.launch {
            queryRecordsOnly(tableId, _uiState.value.searchQuery)
        }
    }

    fun toggleDisplayMode() {
        _uiState.update { state ->
            val next = if (state.displayMode == TablesDisplayMode.CARDS) {
                TablesDisplayMode.COMPACT_GRID
            } else {
                TablesDisplayMode.CARDS
            }
            state.copy(displayMode = next)
        }
    }

    fun setDisplayMode(mode: TablesDisplayMode) {
        _uiState.update { it.copy(displayMode = mode) }
    }

    fun onSearchQueryChanged(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
    }

    fun submitSearch() {
        val tableId = _uiState.value.selectedTableId ?: return
        viewModelScope.launch {
            queryRecordsOnly(tableId, _uiState.value.searchQuery)
        }
    }

    fun inspectRecord(record: WorkspaceTableRecord) {
        _uiState.update { it.copy(selectedRecord = record) }
    }

    fun closeRecordInspector() {
        _uiState.update { it.copy(selectedRecord = null) }
    }

    fun loadMoreRecords() {
        val current = _uiState.value
        val tableId = current.selectedTableId ?: return
        if (!current.hasMoreRecords || current.isLoadingMore || current.isLoadingRecords) return
        val offset = current.records.size
        val search = current.searchQuery
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingMore = true, error = null) }
            when (
                val res = apiClient.queryTableRecords(
                    endpoint = endpoint,
                    tableId = tableId,
                    search = search.trim().takeIf { it.isNotEmpty() },
                    limit = PAGE_SIZE,
                    offset = offset,
                )
            ) {
                is AppResult.Success -> {
                    val latest = _uiState.value
                    if (latest.selectedTableId != tableId || latest.searchQuery != search) {
                        _uiState.update { it.copy(isLoadingMore = false) }
                        return@launch
                    }
                    val existingIds = latest.records.mapTo(HashSet()) { it.id }
                    val appended = res.value.items.filterNot { it.id in existingIds }
                    val merged = latest.records + appended
                    val reportedTotal = res.value.total
                    val hasMore = if (res.value.items.isEmpty()) {
                        false
                    } else {
                        computeHasMore(merged.size, reportedTotal, res.value.items.size)
                    }
                    _uiState.update { state ->
                        state.copy(
                            isLoadingMore = false,
                            fields = if (res.value.fields.isNotEmpty()) res.value.fields.toImmutableList() else state.fields,
                            records = merged.toImmutableList(),
                            totalRecords = if (reportedTotal > 0) reportedTotal else merged.size,
                            hasMoreRecords = hasMore,
                            error = null,
                        )
                    }
                }
                is AppResult.Failure -> {
                    if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoadingMore = false, error = res.error) }
                        _effects.send(TablesEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isLoadingMore = false, error = res.error) }
                    }
                }
            }
        }
    }

    fun openSpaceDeepLink() {
        val slug = _uiState.value.spaceSlug
        if (slug.isBlank()) return
        viewModelScope.launch {
            _effects.send(TablesEffect.OpenDeepLink("fdb://spaces/$slug"))
        }
    }

    private suspend fun loadTableContent(tableId: String, search: String) {
        _uiState.update { it.copy(isLoadingRecords = true, isLoadingMore = false, error = null) }
        val (detailRes, recordsRes) = coroutineScope {
            val d = async { apiClient.getTableDetail(endpoint, tableId) }
            val r = async {
                apiClient.queryTableRecords(
                    endpoint = endpoint,
                    tableId = tableId,
                    search = search.trim().takeIf { it.isNotEmpty() },
                    limit = PAGE_SIZE,
                    offset = 0,
                )
            }
            d.await() to r.await()
        }

        val authErr = listOf(detailRes, recordsRes)
            .filterIsInstance<AppResult.Failure>()
            .firstOrNull { it.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN }
        if (authErr != null) {
            _uiState.update { it.copy(isLoadingRecords = false, error = authErr.error) }
            _effects.send(TablesEffect.SessionExpired)
            return
        }

        val detail = detailRes.getOrNull()
        val recResult = recordsRes.getOrNull()
        val mergedFields = detail?.fields?.ifEmpty { recResult?.fields.orEmpty() }
            ?: recResult?.fields.orEmpty()
        val views = detail?.views.orEmpty().sortedBy { it.position }
        val firstErr = (detailRes as? AppResult.Failure)?.error ?: (recordsRes as? AppResult.Failure)?.error
        val loadedItems = recResult?.items.orEmpty()
        val reportedTotal = recResult?.total ?: 0

        _uiState.update { state ->
            state.copy(
                isLoadingRecords = false,
                isLoadingMore = false,
                fields = mergedFields.toImmutableList(),
                views = views.toImmutableList(),
                selectedViewId = state.selectedViewId?.takeIf { id -> views.any { it.id == id } }
                    ?: views.firstOrNull()?.id,
                records = loadedItems.toImmutableList(),
                totalRecords = reportedTotal,
                hasMoreRecords = computeHasMore(loadedItems.size, reportedTotal, loadedItems.size),
                error = if (detail != null || recResult != null) null else firstErr,
            )
        }
    }

    private suspend fun queryRecordsOnly(tableId: String, search: String) {
        _uiState.update { it.copy(isLoadingRecords = true, isLoadingMore = false, error = null) }
        when (
            val res = apiClient.queryTableRecords(
                endpoint = endpoint,
                tableId = tableId,
                search = search.trim().takeIf { it.isNotEmpty() },
                limit = PAGE_SIZE,
                offset = 0,
            )
        ) {
            is AppResult.Success -> {
                val loadedItems = res.value.items
                val reportedTotal = res.value.total
                _uiState.update { state ->
                    state.copy(
                        isLoadingRecords = false,
                        isLoadingMore = false,
                        fields = if (res.value.fields.isNotEmpty()) res.value.fields.toImmutableList() else state.fields,
                        records = loadedItems.toImmutableList(),
                        totalRecords = reportedTotal,
                        hasMoreRecords = computeHasMore(loadedItems.size, reportedTotal, loadedItems.size),
                        error = null,
                    )
                }
            }
            is AppResult.Failure -> {
                if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _uiState.update { it.copy(isLoadingRecords = false, error = res.error) }
                    _effects.send(TablesEffect.SessionExpired)
                } else {
                    _uiState.update { it.copy(isLoadingRecords = false, error = res.error) }
                }
            }
        }
    }

    private fun computeHasMore(loadedCount: Int, reportedTotal: Int, pageItemCount: Int): Boolean =
        if (reportedTotal > 0) loadedCount < reportedTotal else pageItemCount >= PAGE_SIZE

    private fun resolveDisplayModeForViewKind(
        kind: String?,
        fallback: TablesDisplayMode,
    ): TablesDisplayMode = when (kind?.trim()?.lowercase()) {
        "grid", "table", "sheet", "spreadsheet" -> TablesDisplayMode.COMPACT_GRID
        "card", "cards", "gallery", "kanban", "list" -> TablesDisplayMode.CARDS
        else -> fallback
    }

    companion object {
        const val PAGE_SIZE = 50
        private const val KEY_SERVER_ID = "tables_server_id"
        private const val KEY_BASE_URL = "tables_base_url"
        private const val KEY_SPACE_SLUG = "tables_space_slug"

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
