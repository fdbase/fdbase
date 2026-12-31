package com.fdbase.mobile.feature.spaces

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.ToneIrActionExecutor
import com.fdbase.mobile.core.network.ToneIrActionOutcome
import com.fdbase.mobile.core.toneir.DefaultToneIrValidator
import com.fdbase.mobile.core.toneir.DynamicToneIrLoadState
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import com.fdbase.mobile.core.toneir.ToneIrParseResult
import com.fdbase.mobile.core.toneir.UiManifestMobileResolver
import com.fdbase.mobile.core.toneir.UiManifestSlotDecision
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toImmutableList
import kotlinx.collections.immutable.toImmutableMap
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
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
class SpacesViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: FdbaseApiClient,
    private val offlineCacheStore: OfflineCacheStore,
    private val actionExecutor: ToneIrActionExecutor,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        apiClient: FdbaseApiClient,
        offlineCacheStore: OfflineCacheStore,
    ) : this(
        savedStateHandle,
        resolveEndpoint(savedStateHandle, activeServerProvider),
        apiClient,
        offlineCacheStore,
        ToneIrActionExecutor(apiClient),
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: FdbaseApiClient,
        offlineCacheStore: OfflineCacheStore,
        actionExecutor: ToneIrActionExecutor = ToneIrActionExecutor(apiClient),
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        offlineCacheStore,
        actionExecutor,
    )

    private val _uiState = MutableStateFlow(SpacesUiState())
    val uiState: StateFlow<SpacesUiState> = _uiState.asStateFlow()

    private val _effects = Channel<SpacesEffect>(Channel.BUFFERED)
    val effects: Flow<SpacesEffect> = _effects.receiveAsFlow()

    private var lastRequestedPreviewSpaceSlug: String? = null
    private var lastRequestedPreviewPath: String? = null
    private var lastRequestedPreviewMimeType: String? = null
    private var previewReturnPane: SpacesPane = SpacesPane.TREE
    private var activeSpaceBeforeSearch: SpaceSummary? = null

    fun retryCurrentPane() {
        val state = _uiState.value
        when (state.pane) {
            SpacesPane.LIST -> loadSpaces()
            SpacesPane.TREE -> {
                val active = state.activeSpace
                if (active != null) {
                    loadTree(
                        space = active,
                        path = state.currentPath,
                        nextStack = state.pathStack,
                    )
                } else {
                    loadSpaces()
                }
            }
            SpacesPane.FILE_PREVIEW -> {
                val active = state.activeSpace
                val slug = active?.slug ?: lastRequestedPreviewSpaceSlug
                val path = state.previewFile?.path
                    ?: state.previewBinaryFile?.path
                    ?: state.previewFilePath
                    ?: lastRequestedPreviewPath
                val mimeType = state.previewFile?.mimeType
                    ?: state.previewBinaryFile?.mimeType
                    ?: lastRequestedPreviewMimeType
                if (!slug.isNullOrBlank() && !path.isNullOrBlank()) {
                    loadFilePreview(slug, path, mimeType)
                } else if (active != null) {
                    loadTree(active, state.currentPath, state.pathStack)
                } else {
                    loadSpaces()
                }
            }
            SpacesPane.SEARCH -> {
                if (state.searchQuery.isNotBlank()) {
                    submitSearch()
                } else {
                    loadSpaces()
                }
            }
        }
    }

    fun loadSpaces() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }
            val (spacesResult, manifestResult) = coroutineScope {
                val spacesDeferred = async { apiClient.listSpaces(endpoint) }
                val manifestDeferred = async { apiClient.fetchUiManifest(endpoint) }
                spacesDeferred.await() to manifestDeferred.await()
            }

            when (spacesResult) {
                is AppResult.Success -> {
                    val spaces = spacesResult.value
                    offlineCacheStore.cacheSpaces(endpoint.serverId, spaces)
                    val resolved = manifestResult.getOrNull()?.let(::resolveSpaceSlots) ?: ResolvedSpaceSlots()
                    _uiState.update {
                        it.copy(
                            spaces = spaces.toImmutableList(),
                            nativeWidgets = resolved.nativeWidgets.toImmutableList(),
                            dynamicSlots = resolved.dynamicSlots.toImmutableList(),
                            fallbackCards = resolved.fallbackCards.toImmutableList(),
                            isLoading = false,
                            isOffline = false,
                            error = null,
                        )
                    }
                    if (resolved.dynamicSlots.isNotEmpty()) {
                        fetchAllDynamicSlots(resolved.dynamicSlots)
                    }
                }

                is AppResult.Failure -> {
                    val err = spacesResult.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, error = err) }
                        _effects.send(SpacesEffect.SessionExpired)
                        return@launch
                    }
                    val cached = offlineCacheStore.readSpaces(endpoint.serverId)
                    _uiState.update {
                        it.copy(
                            spaces = cached.toImmutableList(),
                            isLoading = false,
                            isOffline = true,
                            error = if (cached.isNotEmpty()) null else err,
                        )
                    }
                }
            }
        }
    }

    fun openSpace(space: SpaceSummary) {
        loadTree(space = space, path = "", nextStack = emptyList())
    }

    fun openSpaceBySlug(slug: String) {
        val existing = _uiState.value.spaces.firstOrNull { it.slug == slug }
            ?: SpaceSummary(id = slug, slug = slug, name = slug)
        openSpace(existing)
    }

    fun openTreeNode(node: FileTreeNode) {
        val space = _uiState.value.activeSpace ?: return
        when (node.kind) {
            FileTreeNodeKind.DIRECTORY -> {
                val nextStack = _uiState.value.pathStack + _uiState.value.currentPath
                loadTree(space = space, path = node.path, nextStack = nextStack)
            }

            FileTreeNodeKind.FILE -> {
                previewReturnPane = SpacesPane.TREE
                loadFilePreview(spaceSlug = space.slug, path = node.path, mimeType = node.mimeType)
            }
        }
    }

    fun openSearchHit(hit: SearchHit) {
        val path = hit.path?.takeIf { it.isNotBlank() } ?: return
        val matchedSpace = _uiState.value.spaces.firstOrNull { it.slug == hit.spaceSlug }
            ?: SpaceSummary(id = hit.spaceSlug, slug = hit.spaceSlug, name = hit.spaceSlug)
        previewReturnPane = SpacesPane.SEARCH
        _uiState.update { it.copy(activeSpace = matchedSpace) }
        loadFilePreview(spaceSlug = hit.spaceSlug, path = path, mimeType = null)
    }

    fun setMarkdownPreviewMode(mode: MarkdownPreviewMode) {
        _uiState.update { it.copy(markdownPreviewMode = mode) }
    }

    fun onMarkdownLinkClick(rawUrl: String) {
        when (val action = SpaceFilePreviewSupport.classifyMarkdownLink(rawUrl)) {
            is SafeMarkdownLinkAction.OpenExternal -> onOpenExternalUrl(action.url)
            is SafeMarkdownLinkAction.OpenDeepLink -> onOpenDeepLink(action.uri)
            SafeMarkdownLinkAction.Blocked -> Unit
        }
    }

    fun onSearchQueryChanged(query: String) {
        _uiState.update {
            if (query.isBlank() && it.pane == SpacesPane.SEARCH) {
                val restoredSpace = activeSpaceBeforeSearch
                activeSpaceBeforeSearch = null
                it.copy(
                    searchQuery = query,
                    error = null,
                    activeSpace = restoredSpace,
                    pane = if (restoredSpace != null) SpacesPane.TREE else SpacesPane.LIST,
                )
            } else {
                it.copy(
                    searchQuery = query,
                    error = null,
                )
            }
        }
    }

    fun submitSearch() {
        val query = _uiState.value.searchQuery.trim()
        if (query.isEmpty()) return
        if (_uiState.value.pane != SpacesPane.SEARCH) {
            activeSpaceBeforeSearch = _uiState.value.activeSpace
        }
        val scopedSlug = activeSpaceBeforeSearch?.slug

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    pane = SpacesPane.SEARCH,
                    isSearching = true,
                    error = null,
                )
            }
            when (val result = apiClient.search(endpoint, query = query, spaceSlug = scopedSlug, limit = 30)) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            searchHits = result.value.toImmutableList(),
                            isSearching = false,
                            isOffline = false,
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val err = result.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isSearching = false, error = err) }
                        _effects.send(SpacesEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isSearching = false, error = err) }
                    }
                }
            }
        }
    }

    fun navigateUp(): Boolean {
        val state = _uiState.value
        return when (state.pane) {
            SpacesPane.FILE_PREVIEW -> {
                val returnToSearch = previewReturnPane == SpacesPane.SEARCH
                previewReturnPane = SpacesPane.TREE
                _uiState.update {
                    it.copy(
                        pane = when {
                            returnToSearch -> SpacesPane.SEARCH
                            it.activeSpace != null -> SpacesPane.TREE
                            else -> SpacesPane.LIST
                        },
                        activeSpace = if (returnToSearch) activeSpaceBeforeSearch else it.activeSpace,
                        previewFile = null,
                        previewBinaryFile = null,
                        previewFilePath = null,
                        previewFileName = null,
                        previewMediaKind = SpacePreviewMediaKind.TEXT,
                        markdownPreviewMode = MarkdownPreviewMode.RENDERED,
                        error = null,
                    )
                }
                true
            }

            SpacesPane.SEARCH -> {
                val restoredSpace = activeSpaceBeforeSearch
                activeSpaceBeforeSearch = null
                _uiState.update {
                    it.copy(
                        pane = if (restoredSpace != null) SpacesPane.TREE else SpacesPane.LIST,
                        activeSpace = restoredSpace,
                        searchHits = persistentListOf(),
                        error = null,
                    )
                }
                true
            }

            SpacesPane.TREE -> {
                val space = state.activeSpace
                if (space != null && state.pathStack.isNotEmpty()) {
                    val parentPath = state.pathStack.last()
                    val remaining = state.pathStack.dropLast(1)
                    loadTree(space = space, path = parentPath, nextStack = remaining)
                } else {
                    _uiState.update {
                        it.copy(
                            pane = SpacesPane.LIST,
                            activeSpace = null,
                            currentPath = "",
                            pathStack = persistentListOf(),
                            treeNodes = persistentListOf(),
                            error = null,
                        )
                    }
                }
                true
            }

            SpacesPane.LIST -> false
        }
    }

    fun resetToList() {
        previewReturnPane = SpacesPane.TREE
        activeSpaceBeforeSearch = null
        _uiState.update {
            it.copy(
                pane = SpacesPane.LIST,
                activeSpace = null,
                currentPath = "",
                pathStack = persistentListOf(),
                treeNodes = persistentListOf(),
                previewFile = null,
                previewBinaryFile = null,
                previewFilePath = null,
                previewFileName = null,
                previewMediaKind = SpacePreviewMediaKind.TEXT,
                markdownPreviewMode = MarkdownPreviewMode.RENDERED,
                searchHits = persistentListOf(),
                error = null,
            )
        }
    }

    fun onOpenExternalUrl(url: String) {
        viewModelScope.launch {
            _effects.send(SpacesEffect.OpenExternalUrl(url))
        }
    }

    fun onOpenDeepLink(uri: String) {
        viewModelScope.launch {
            _effects.send(SpacesEffect.OpenDeepLink(uri))
        }
    }

    fun onOpenApprovalBanner(approvalId: String?) {
        viewModelScope.launch {
            _effects.send(SpacesEffect.OpenApprovalDetail(approvalId))
        }
    }

    fun retryDynamicSlot(slotId: String) {
        val target = _uiState.value.dynamicSlots.firstOrNull { it.slot.id == slotId } ?: return
        viewModelScope.launch {
            updateDynamicSlotState(slotId, DynamicToneIrLoadState.Loading)
            val next = fetchSingleDynamicSlot(target)
            updateDynamicSlotState(slotId, next)
        }
    }

    fun executeToneAction(
        slotId: String,
        pluginSlug: String?,
        actionUri: String,
        params: Map<String, String> = emptyMap(),
    ) {
        viewModelScope.launch {
            setSlotActionStatus(slotId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.executeAction(
                endpoint = endpoint,
                actionUri = actionUri,
                params = params,
                spaceSlug = currentSpaceSlug(),
                expectedPluginSlug = pluginSlug,
            )
            handleActionOutcome(slotId, outcome)
        }
    }

    fun submitToneForm(
        slotId: String,
        pluginSlug: String?,
        actionUri: String?,
        values: Map<String, String>,
    ) {
        viewModelScope.launch {
            setSlotActionStatus(slotId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.submitForm(
                endpoint = endpoint,
                actionUri = actionUri,
                values = values,
                spaceSlug = currentSpaceSlug(),
                expectedPluginSlug = pluginSlug,
            )
            handleActionOutcome(slotId, outcome)
        }
    }

    fun decideToneApproval(
        slotId: String,
        pluginSlug: String?,
        blockId: String,
        actionUri: String?,
        approve: Boolean,
        note: String? = null,
    ) {
        viewModelScope.launch {
            setSlotActionStatus(slotId, ToneIrActionStatus.Running)
            val outcome = actionExecutor.decideApprovalCard(
                endpoint = endpoint,
                blockId = blockId,
                actionUri = actionUri,
                approve = approve,
                note = note,
                spaceSlug = currentSpaceSlug(),
                expectedPluginSlug = pluginSlug,
            )
            handleActionOutcome(slotId, outcome)
        }
    }

    fun exportToneBlock(
        slotId: String,
        blockId: String,
        format: String,
        paperSize: String,
    ) {
        val normalizedFormat = format.trim().uppercase().ifBlank { "PDF" }
        val normalizedPaper = paperSize.trim().ifBlank { "A4" }
        val safeUrl = _uiState.value.dynamicSlots.firstOrNull { it.slot.id == slotId }?.safeEntryUrl
            ?: _uiState.value.fallbackCards.firstOrNull { it.slot.id == slotId }?.safeEntryUrl
        if (!safeUrl.isNullOrBlank()) {
            setSlotActionStatus(
                slotId,
                ToneIrActionStatus.Succeeded("正在打开导出视图（$normalizedFormat · $normalizedPaper）"),
            )
            viewModelScope.launch {
                _effects.send(SpacesEffect.OpenExternalUrl(safeUrl))
            }
        } else {
            setSlotActionStatus(
                slotId,
                ToneIrActionStatus.Succeeded("已准备导出任务（$normalizedFormat · $normalizedPaper）"),
            )
        }
    }

    fun onToneFilterChanged(
        slotId: String,
        blockId: String,
        activeFilters: Map<String, String>,
    ) {
        val filterKey = if (blockId.isNotBlank()) "$slotId:$blockId" else slotId
        _uiState.update { state ->
            val nextFilters = state.activeFiltersBySlotId.toMutableMap()
            if (activeFilters.isEmpty()) {
                nextFilters.remove(filterKey)
            } else {
                nextFilters[filterKey] = activeFilters
            }
            val nextStatuses = state.actionStatusBySlotId.toMutableMap()
            if (activeFilters.isEmpty()) {
                nextStatuses.remove(slotId)
            } else {
                nextStatuses[slotId] = ToneIrActionStatus.Succeeded("已应用 ${activeFilters.size} 项筛选条件")
            }
            state.copy(
                activeFiltersBySlotId = nextFilters.toImmutableMap(),
                actionStatusBySlotId = nextStatuses.toImmutableMap(),
            )
        }
    }

    fun dismissActionStatus(slotId: String) {
        _uiState.update { state ->
            val updated = state.actionStatusBySlotId.toMutableMap().apply { remove(slotId) }
            state.copy(actionStatusBySlotId = updated.toImmutableMap())
        }
    }

    private suspend fun handleActionOutcome(slotId: String, outcome: ToneIrActionOutcome) {
        when (outcome) {
            is ToneIrActionOutcome.OpenDeepLink -> {
                setSlotActionStatus(slotId, ToneIrActionStatus.Idle)
                _effects.send(SpacesEffect.OpenDeepLink(outcome.uri))
            }

            is ToneIrActionOutcome.Succeeded -> {
                val updatedJson = outcome.updatedToneIrJson
                if (updatedJson != null) {
                    when (val parsed = DefaultToneIrValidator.parseAndValidate(updatedJson)) {
                        is ToneIrParseResult.Valid -> {
                            updateSlotDocumentInPlace(slotId, parsed.document)
                            setSlotActionStatus(slotId, ToneIrActionStatus.Succeeded(outcome.message))
                        }

                        is ToneIrParseResult.Invalid -> {
                            setSlotActionStatus(
                                slotId,
                                ToneIrActionStatus.Failed(
                                    HumanError(
                                        title = "此视图暂时无法展示",
                                        message = "扩展返回的新视图未通过安全校验，已自动保护拦截。",
                                        recoveryAction = ErrorRecoveryAction.DISMISS,
                                        diagnostic = parsed.validation.issues.firstOrNull()?.let { "${it.code} @ ${it.path}" },
                                    ),
                                ),
                            )
                        }
                    }
                    return
                }
                setSlotActionStatus(slotId, ToneIrActionStatus.Succeeded(outcome.message))
                if (outcome.shouldRefresh) {
                    val slot = _uiState.value.dynamicSlots.firstOrNull { it.slot.id == slotId }
                    if (slot != null) {
                        val refreshed = fetchSingleDynamicSlot(slot)
                        if (refreshed is DynamicToneIrLoadState.Ready) {
                            updateDynamicSlotState(slotId, refreshed)
                        }
                    }
                }
            }

            is ToneIrActionOutcome.PendingApproval -> {
                setSlotActionStatus(
                    slotId,
                    ToneIrActionStatus.PendingApproval(
                        message = outcome.message,
                        approvalId = outcome.approvalId,
                    ),
                )
            }

            is ToneIrActionOutcome.Failed -> {
                setSlotActionStatus(slotId, ToneIrActionStatus.Failed(outcome.error))
                if (outcome.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _effects.send(SpacesEffect.SessionExpired)
                }
            }
        }
    }

    private fun currentSpaceSlug(): String? =
        _uiState.value.activeSpace?.slug?.takeIf { it.isNotBlank() }
            ?: _uiState.value.spaces.firstOrNull()?.slug?.takeIf { it.isNotBlank() }

    private fun setSlotActionStatus(slotId: String, status: ToneIrActionStatus) {
        _uiState.update { state ->
            val updated = state.actionStatusBySlotId.toMutableMap()
            if (status == ToneIrActionStatus.Idle) {
                updated.remove(slotId)
            } else {
                updated[slotId] = status
            }
            state.copy(actionStatusBySlotId = updated.toImmutableMap())
        }
    }

    private suspend fun fetchAllDynamicSlots(items: List<SpaceDynamicSlotItem>) = coroutineScope {
        val results = items.map { item ->
            async { item.slot.id to fetchSingleDynamicSlot(item) }
        }.awaitAll().toMap()
        _uiState.update { state ->
            state.copy(
                dynamicSlots = state.dynamicSlots.map { current ->
                    val next = results[current.slot.id]
                    if (next != null) current.copy(loadState = next) else current
                }.toImmutableList(),
            )
        }
    }

    private suspend fun fetchSingleDynamicSlot(item: SpaceDynamicSlotItem): DynamicToneIrLoadState {
        return when (
            val rawResult = apiClient.fetchDynamicToneIrJson(
                endpoint = endpoint,
                toneIrEndpoint = item.toneIrEndpoint,
                expectedPluginSlug = item.pluginSlug,
            )
        ) {
            is AppResult.Success -> {
                when (val parsed = DefaultToneIrValidator.parseAndValidate(rawResult.value)) {
                    is ToneIrParseResult.Valid -> DynamicToneIrLoadState.Ready(parsed.document)
                    is ToneIrParseResult.Invalid -> DynamicToneIrLoadState.Failed(
                        HumanError(
                            title = "此扩展视图暂时无法展示",
                            message = "扩展返回的内容未通过安全校验，已自动切换为摘要视图。",
                            recoveryAction = ErrorRecoveryAction.RETRY,
                            diagnostic = parsed.validation.issues.firstOrNull()?.let { "${it.code} @ ${it.path}" },
                        ),
                    )
                }
            }

            is AppResult.Failure -> DynamicToneIrLoadState.Failed(rawResult.error)
        }
    }

    private fun updateDynamicSlotState(slotId: String, loadState: DynamicToneIrLoadState) {
        _uiState.update { state ->
            state.copy(
                dynamicSlots = state.dynamicSlots.map { current ->
                    if (current.slot.id == slotId) current.copy(loadState = loadState) else current
                }.toImmutableList(),
            )
        }
    }

    private fun updateSlotDocumentInPlace(
        slotId: String,
        document: com.fdbase.mobile.core.model.ToneIrDocument,
    ) {
        _uiState.update { state ->
            state.copy(
                dynamicSlots = state.dynamicSlots.map { current ->
                    if (current.slot.id == slotId) {
                        current.copy(loadState = DynamicToneIrLoadState.Ready(document))
                    } else {
                        current
                    }
                }.toImmutableList(),
                nativeWidgets = state.nativeWidgets.map { widget ->
                    if (widget.slot.id == slotId) {
                        widget.copy(document = document)
                    } else {
                        widget
                    }
                }.toImmutableList(),
            )
        }
    }

    private fun loadTree(
        space: SpaceSummary,
        path: String,
        nextStack: List<String>,
    ) {
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    pane = SpacesPane.TREE,
                    activeSpace = space,
                    currentPath = path,
                    pathStack = nextStack.toImmutableList(),
                    isLoading = true,
                    error = null,
                )
            }
            val result = apiClient.fetchSpaceTree(
                endpoint = endpoint,
                spaceSlug = space.slug,
                path = path.takeIf { it.isNotBlank() },
            )
            when (result) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            treeNodes = result.value.toImmutableList(),
                            isLoading = false,
                            isOffline = false,
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val err = result.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, error = err) }
                        _effects.send(SpacesEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isLoading = false, error = err) }
                    }
                }
            }
        }
    }

    private fun loadFilePreview(spaceSlug: String, path: String, mimeType: String? = null) {
        lastRequestedPreviewSpaceSlug = spaceSlug
        lastRequestedPreviewPath = path
        lastRequestedPreviewMimeType = mimeType
        val initialKind = SpaceFilePreviewSupport.classifyMediaKind(path, mimeType)
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    pane = SpacesPane.FILE_PREVIEW,
                    previewFile = null,
                    previewBinaryFile = null,
                    previewFilePath = path,
                    previewFileName = path.substringAfterLast('/'),
                    previewMediaKind = initialKind,
                    markdownPreviewMode = MarkdownPreviewMode.RENDERED,
                    isLoading = true,
                    error = null,
                )
            }
            if (initialKind == SpacePreviewMediaKind.IMAGE || initialKind == SpacePreviewMediaKind.PDF) {
                when (val result = apiClient.fetchSpaceFileBytes(endpoint, spaceSlug, path)) {
                    is AppResult.Success -> {
                        val resolvedKind = SpaceFilePreviewSupport.classifyMediaKind(
                            path = result.value.path,
                            mimeType = result.value.mimeType ?: mimeType,
                        )
                        _uiState.update {
                            it.copy(
                                previewBinaryFile = result.value,
                                previewMediaKind = resolvedKind,
                                isLoading = false,
                                isOffline = false,
                                error = null,
                            )
                        }
                    }

                    is AppResult.Failure -> {
                        val err = result.error
                        if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                            _uiState.update { it.copy(isLoading = false, error = err) }
                            _effects.send(SpacesEffect.SessionExpired)
                        } else {
                            _uiState.update { it.copy(isLoading = false, error = err) }
                        }
                    }
                }
            } else {
                when (val result = apiClient.fetchSpaceFile(endpoint, spaceSlug, path)) {
                    is AppResult.Success -> {
                        val resolvedKind = SpaceFilePreviewSupport.classifyMediaKind(
                            path = result.value.path,
                            mimeType = result.value.mimeType ?: mimeType,
                        )
                        _uiState.update {
                            it.copy(
                                previewFile = result.value,
                                previewMediaKind = resolvedKind,
                                markdownPreviewMode = MarkdownPreviewMode.RENDERED,
                                isLoading = false,
                                isOffline = false,
                                error = null,
                            )
                        }
                    }

                    is AppResult.Failure -> {
                        val err = result.error
                        if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                            _uiState.update { it.copy(isLoading = false, error = err) }
                            _effects.send(SpacesEffect.SessionExpired)
                        } else {
                            _uiState.update { it.copy(isLoading = false, error = err) }
                        }
                    }
                }
            }
        }
    }

    private data class ResolvedSpaceSlots(
        val nativeWidgets: List<SpaceNativeWidgetItem> = emptyList(),
        val dynamicSlots: List<SpaceDynamicSlotItem> = emptyList(),
        val fallbackCards: List<SpaceFallbackCardItem> = emptyList(),
    )

    private fun resolveSpaceSlots(manifest: UiManifest): ResolvedSpaceSlots {
        val native = mutableListOf<SpaceNativeWidgetItem>()
        val dynamic = mutableListOf<SpaceDynamicSlotItem>()
        val fallbacks = mutableListOf<SpaceFallbackCardItem>()

        val sortedSlots = manifest.slots
            .filter { it.slot in SPACE_SLOTS }
            .sortedBy { it.order }

        for (slot in sortedSlots) {
            when (val decision = UiManifestMobileResolver.resolve(slot, manifest.allowedEntryOrigins)) {
                is UiManifestSlotDecision.RenderNativeL1 -> {
                    native.add(SpaceNativeWidgetItem(slot = decision.slot, document = decision.document))
                }

                is UiManifestSlotDecision.RenderDynamicL1 -> {
                    dynamic.add(
                        SpaceDynamicSlotItem(
                            slot = decision.slot,
                            toneIrEndpoint = decision.toneIrEndpoint,
                            pluginSlug = decision.pluginSlug,
                            fallback = decision.fallback,
                            safeEntryUrl = decision.safeEntryUrl,
                            loadState = DynamicToneIrLoadState.Loading,
                        ),
                    )
                }

                is UiManifestSlotDecision.RenderSummaryCard -> {
                    val liveEndpoint = decision.toneIrEndpoint
                    val liveSlug = decision.pluginSlug
                    if (!liveEndpoint.isNullOrBlank() && !liveSlug.isNullOrBlank()) {
                        dynamic.add(
                            SpaceDynamicSlotItem(
                                slot = decision.slot,
                                toneIrEndpoint = liveEndpoint,
                                pluginSlug = liveSlug,
                                fallback = decision.fallback,
                                safeEntryUrl = decision.safeEntryUrl,
                                loadState = DynamicToneIrLoadState.Loading,
                            ),
                        )
                    } else {
                        fallbacks.add(
                            SpaceFallbackCardItem(
                                slot = decision.slot,
                                fallback = decision.fallback,
                                safeEntryUrl = decision.safeEntryUrl,
                            ),
                        )
                    }
                }

                UiManifestSlotDecision.HideSlot,
                is UiManifestSlotDecision.Rejected -> Unit
            }
        }
        return ResolvedSpaceSlots(
            nativeWidgets = native,
            dynamicSlots = dynamic,
            fallbackCards = fallbacks,
        )
    }

    companion object {
        private const val KEY_SERVER_ID = "spaces_server_id"
        private const val KEY_BASE_URL = "spaces_base_url"

        private val SPACE_SLOTS = setOf(
            "space.rightPanel",
            "space.previewTab",
            "space.fileAction",
            "resource.drawer",
        )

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
            val savedId = savedStateHandle.get<String>(KEY_SERVER_ID).orEmpty()
            val savedUrl = savedStateHandle.get<String>(KEY_BASE_URL).orEmpty()
            return ServerEndpoint(serverId = savedId, baseUrl = savedUrl)
        }
    }
}
