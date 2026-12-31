package com.fdbase.mobile.feature.hub

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.InstalledPluginDiscovery
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.model.WorkspaceCapabilityDiscovery
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.CreateConversationRequest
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
import javax.inject.Inject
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

@HiltViewModel
class HubViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: FdbaseApiClient,
    private val offlineCacheStore: OfflineCacheStore,
    private val fallbackWorkspaceName: String,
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
        savedStateHandle[KEY_WORKSPACE_NAME]
            ?: activeServerProvider.activeWorkspaceName.also { savedStateHandle[KEY_WORKSPACE_NAME] = it },
        ToneIrActionExecutor(apiClient),
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: FdbaseApiClient,
        offlineCacheStore: OfflineCacheStore,
        fallbackWorkspaceName: String = "",
        actionExecutor: ToneIrActionExecutor = ToneIrActionExecutor(apiClient),
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        offlineCacheStore,
        fallbackWorkspaceName,
        actionExecutor,
    )

    private val _uiState = MutableStateFlow(
        HubUiState(
            workspaceName = fallbackWorkspaceName,
            selectedSpaceSlug = savedStateHandle[KEY_SELECTED_SPACE],
            selectedPluginSlug = savedStateHandle[KEY_SELECTED_PLUGIN],
        ),
    )
    val uiState: StateFlow<HubUiState> = _uiState.asStateFlow()

    private val _effects = Channel<HubEffect>(Channel.BUFFERED)
    val effects: Flow<HubEffect> = _effects.receiveAsFlow()

    private var lastBootstrapEtag: String? = null
    private var lastManifest: UiManifest = UiManifest()
    private var hasLoadedLiveBootstrap: Boolean = false
    private var hasKnownPendingCount: Boolean = false

    fun load() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, error = null) }
            val bootstrapResult = apiClient.fetchShellBootstrap(endpoint, ifNoneMatch = lastBootstrapEtag)

            when (bootstrapResult) {
                is AppResult.Success -> {
                    val cached = bootstrapResult.value
                    if (cached.etag != null) {
                        lastBootstrapEtag = cached.etag
                    }
                    val bootstrap = cached.value

                    if (bootstrap != null) {
                        lastManifest = bootstrap.uiManifest
                        offlineCacheStore.cacheSpaces(endpoint.serverId, bootstrap.spaces)
                        offlineCacheStore.cacheBrand(endpoint.serverId, bootstrap.brand, cached.etag)

                        val resolvedOrgMode = bootstrap.me?.org?.mode?.takeIf { it.isNotBlank() }
                            ?: bootstrap.setup.mode?.takeIf { it.isNotBlank() }
                        val resolvedSlots = resolveHubManifestSlots(bootstrap.uiManifest)
                        val discoveredPlugins = InstalledPluginDiscovery.discover(bootstrap.uiManifest)
                        val pinnedOrder = bootstrap.osLayout?.orderedPinnedAppIds().orEmpty()
                        val installedPlugins = if (pinnedOrder.isEmpty()) {
                            discoveredPlugins
                        } else {
                            val rankBySlug = pinnedOrder.withIndex().associate { (idx, id) -> id to idx }
                            discoveredPlugins.withIndex()
                                .sortedWith(
                                    compareBy<IndexedValue<com.fdbase.mobile.core.model.DynamicPluginEntry>>(
                                        { rankBySlug[it.value.slug.lowercase()] ?: Int.MAX_VALUE },
                                        { it.index },
                                    ),
                                )
                                .map { it.value }
                        }
                        val resolvedWorkspace = bootstrap.me?.org?.name?.takeIf { it.isNotBlank() }
                            ?: bootstrap.brand.brandNameZh?.takeIf { it.isNotBlank() }
                            ?: bootstrap.brand.brandName.takeIf { it.isNotBlank() }
                            ?: fallbackWorkspaceName

                        val hubChatCap = WorkspaceCapabilityDiscovery.discoverHubChat(
                            uiManifest = bootstrap.uiManifest,
                            bootstrapCapabilities = bootstrap.capabilities,
                        )
                        val (chatAvailability, conversations) = if (hubChatCap.installed) {
                            fetchConversationsIfAvailable()
                        } else {
                            HubChatAvailability.UNAVAILABLE to emptyList()
                        }

                        val currentSelected = _uiState.value.selectedPluginSlug
                        val retainedSelected = currentSelected?.takeIf { slug ->
                            installedPlugins.any { it.slug.equals(slug, ignoreCase = true) }
                        }
                        val currentSelectedSpace = _uiState.value.selectedSpaceSlug
                        val resolvedSelectedSpace = currentSelectedSpace?.let { slug ->
                            bootstrap.spaces.firstOrNull { it.slug.equals(slug, ignoreCase = true) }?.slug
                        } ?: bootstrap.spaces.firstOrNull()?.slug?.takeIf { it.isNotBlank() }
                        if (resolvedSelectedSpace != null) {
                            savedStateHandle[KEY_SELECTED_SPACE] = resolvedSelectedSpace
                        }

                        hasLoadedLiveBootstrap = true
                        hasKnownPendingCount = true
                        _uiState.update {
                            it.copy(
                                workspaceName = resolvedWorkspace,
                                userDisplayName = bootstrap.me?.user?.displayName.orEmpty(),
                                orgMode = resolvedOrgMode,
                                pendingApprovalsCount = bootstrap.pendingApprovalsCount,
                                chatAvailability = chatAvailability,
                                conversations = conversations.toImmutableList(),
                                spaces = bootstrap.spaces.toImmutableList(),
                                selectedSpaceSlug = resolvedSelectedSpace,
                                installedPlugins = installedPlugins.toImmutableList(),
                                selectedPluginSlug = retainedSelected,
                                nativeWidgets = resolvedSlots.nativeWidgets.toImmutableList(),
                                dynamicSlots = resolvedSlots.dynamicSlots.toImmutableList(),
                                fallbackCards = resolvedSlots.fallbackCards.toImmutableList(),
                                isLoading = false,
                                isOffline = false,
                                error = null,
                            )
                        }
                        _effects.send(HubEffect.BrandUpdated(bootstrap.brand))
                        _effects.send(HubEffect.OrgModeChanged(resolvedOrgMode))
                        _effects.send(HubEffect.PendingApprovalsCountChanged(bootstrap.pendingApprovalsCount))

                        if (resolvedSlots.dynamicSlots.isNotEmpty()) {
                            fetchAllDynamicSlots(resolvedSlots.dynamicSlots)
                        }
                    } else {
                        // 304 Not Modified: keep current workspace data and refresh conversations + dynamic Tone IR slots
                        val (chatAvailability, conversations) = if (_uiState.value.chatAvailability == HubChatAvailability.UNAVAILABLE) {
                            HubChatAvailability.UNAVAILABLE to emptyList()
                        } else {
                            fetchConversationsIfAvailable()
                        }
                        _uiState.update {
                            it.copy(
                                chatAvailability = chatAvailability,
                                conversations = conversations.toImmutableList(),
                                isLoading = false,
                                isOffline = false,
                                error = null,
                            )
                        }
                        val existingDynamic = _uiState.value.dynamicSlots
                        if (existingDynamic.isNotEmpty()) {
                            fetchAllDynamicSlots(existingDynamic)
                        }
                    }
                }

                is AppResult.Failure -> {
                    val err = bootstrapResult.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, error = err) }
                        _effects.send(HubEffect.SessionExpired)
                        return@launch
                    }
                    loadOfflineFallback(err)
                }
            }
        }
    }

    fun refreshForOsLayoutChange() {
        lastBootstrapEtag = null
        load()
    }

    fun openPlugin(slug: String) {
        val normalized = slug.trim().lowercase()
        val plugin = _uiState.value.installedPlugins.firstOrNull {
            it.slug.equals(normalized, ignoreCase = true)
        } ?: return

        savedStateHandle[KEY_SELECTED_PLUGIN] = plugin.slug
        _uiState.update { it.copy(selectedPluginSlug = plugin.slug) }

        // Ensure any plugin slots not already in hub dynamicSlots (e.g. resource.drawer) are resolved & loaded
        val existingIds = _uiState.value.dynamicSlots.mapTo(mutableSetOf()) { it.slot.id }
        val additionalDynamic = resolveSlotsList(plugin.slots, lastManifest.allowedEntryOrigins)
            .dynamicSlots
            .filter { it.slot.id !in existingIds }

        if (additionalDynamic.isNotEmpty()) {
            _uiState.update { state ->
                state.copy(dynamicSlots = (state.dynamicSlots + additionalDynamic).toImmutableList())
            }
            viewModelScope.launch {
                fetchAllDynamicSlots(additionalDynamic)
            }
        } else {
            val failedPluginSlots = _uiState.value.dynamicSlots.filter {
                it.pluginSlug.equals(plugin.slug, ignoreCase = true) && it.loadState is DynamicToneIrLoadState.Failed
            }
            if (failedPluginSlots.isNotEmpty()) {
                viewModelScope.launch {
                    fetchAllDynamicSlots(failedPluginSlots)
                }
            }
        }
    }

    fun selectActiveSpace(slug: String) {
        val clean = slug.trim()
        if (clean.isEmpty()) return
        val matched = _uiState.value.spaces.firstOrNull { it.slug.equals(clean, ignoreCase = true) }?.slug ?: clean
        savedStateHandle[KEY_SELECTED_SPACE] = matched
        _uiState.update { it.copy(selectedSpaceSlug = matched) }
    }

    fun closePlugin() {
        savedStateHandle.remove<String>(KEY_SELECTED_PLUGIN)
        _uiState.update { it.copy(selectedPluginSlug = null) }
    }

    fun retryDynamicSlot(slotId: String) {
        val target = _uiState.value.dynamicSlots.firstOrNull { it.slot.id == slotId } ?: return
        viewModelScope.launch {
            updateDynamicSlotState(slotId, DynamicToneIrLoadState.Loading)
            val nextState = fetchSingleDynamicSlot(target)
            updateDynamicSlotState(slotId, nextState)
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
                spaceSlug = defaultSpaceSlug(),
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
                spaceSlug = defaultSpaceSlug(),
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
                spaceSlug = defaultSpaceSlug(),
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
                _effects.send(HubEffect.OpenExternalUrl(safeUrl))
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

    fun onOpenApprovalFromBanner(approvalId: String?) {
        viewModelScope.launch {
            if (!approvalId.isNullOrBlank()) {
                _effects.send(HubEffect.OpenApprovalDetail(approvalId))
            } else {
                _effects.send(HubEffect.OpenApprovals)
            }
        }
    }

    private suspend fun handleActionOutcome(slotId: String, outcome: ToneIrActionOutcome) {
        when (outcome) {
            is ToneIrActionOutcome.OpenDeepLink -> {
                setSlotActionStatus(slotId, ToneIrActionStatus.Idle)
                _effects.send(HubEffect.OpenDeepLink(outcome.uri))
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
                    val dynamicSlot = _uiState.value.dynamicSlots.firstOrNull { it.slot.id == slotId }
                    if (dynamicSlot != null) {
                        val refreshed = fetchSingleDynamicSlot(dynamicSlot)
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
                refreshPendingApprovalsCount()
            }

            is ToneIrActionOutcome.Failed -> {
                if (outcome.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    setSlotActionStatus(slotId, ToneIrActionStatus.Failed(outcome.error))
                    _effects.send(HubEffect.SessionExpired)
                } else {
                    setSlotActionStatus(slotId, ToneIrActionStatus.Failed(outcome.error))
                }
            }
        }
    }

    private suspend fun refreshPendingApprovalsCount() {
        hasKnownPendingCount = true
        when (val countRes = apiClient.fetchApprovalCount(endpoint, status = "pending")) {
            is AppResult.Success -> {
                val summary = countRes.value
                val nextCount = if (summary.pending > 0) summary.pending else summary.count
                val effectiveCount = maxOf(nextCount, _uiState.value.pendingApprovalsCount, 1)
                _uiState.update { it.copy(pendingApprovalsCount = effectiveCount) }
                _effects.send(HubEffect.PendingApprovalsCountChanged(effectiveCount))
            }

            is AppResult.Failure -> {
                // Ensure the user can immediately reach the newly queued HITL approval even in OPC mode
                val bumped = maxOf(_uiState.value.pendingApprovalsCount, 1)
                _uiState.update { it.copy(pendingApprovalsCount = bumped) }
                _effects.send(HubEffect.PendingApprovalsCountChanged(bumped))
            }
        }
    }

    private suspend fun fetchAllDynamicSlots(items: List<HubDynamicSlotItem>) = coroutineScope {
        val results = items.map { item ->
            async { item.slot.id to fetchSingleDynamicSlot(item) }
        }.awaitAll()

        val resultMap = results.toMap()
        _uiState.update { state ->
            state.copy(
                dynamicSlots = state.dynamicSlots.map { current ->
                    val nextLoad = resultMap[current.slot.id]
                    if (nextLoad != null) current.copy(loadState = nextLoad) else current
                }.toImmutableList(),
            )
        }
    }

    private suspend fun fetchSingleDynamicSlot(item: HubDynamicSlotItem): DynamicToneIrLoadState {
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
                dynamicSlots = state.dynamicSlots.map { item ->
                    if (item.slot.id == slotId) item.copy(loadState = loadState) else item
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
                dynamicSlots = state.dynamicSlots.map { item ->
                    if (item.slot.id == slotId) {
                        item.copy(loadState = DynamicToneIrLoadState.Ready(document))
                    } else {
                        item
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

    private fun defaultSpaceSlug(): String? =
        _uiState.value.activeSpaceSlug

    private suspend fun fetchConversationsIfAvailable(): Pair<HubChatAvailability, List<com.fdbase.mobile.core.model.ConversationSummary>> {
        return when (val conversationsResult = apiClient.listConversations(endpoint, limit = 30)) {
            is AppResult.Success -> {
                val live = conversationsResult.value
                offlineCacheStore.cacheConversations(endpoint.serverId, live)
                HubChatAvailability.AVAILABLE to live
            }

            is AppResult.Failure -> {
                if (isPluginUnavailableError(conversationsResult.error)) {
                    HubChatAvailability.UNAVAILABLE to emptyList()
                } else {
                    val cached = offlineCacheStore.readConversations(endpoint.serverId)
                    HubChatAvailability.AVAILABLE to cached
                }
            }
        }
    }

    private suspend fun loadOfflineFallback(networkError: HumanError) {
        val current = _uiState.value
        val cachedConversations = offlineCacheStore.readConversations(endpoint.serverId)
        val cachedSpaces = offlineCacheStore.readSpaces(endpoint.serverId)
        val cachedApprovals = offlineCacheStore.readApprovals(endpoint.serverId)
        val cachedBrand = offlineCacheStore.readBrand(endpoint.serverId)
        val pendingCount = if (hasKnownPendingCount) {
            current.pendingApprovalsCount
        } else {
            cachedApprovals.count { it.status == ApprovalStatus.PENDING }
        }
        val hasCachedData = hasLoadedLiveBootstrap ||
            cachedConversations.isNotEmpty() ||
            cachedSpaces.isNotEmpty() ||
            cachedBrand != null

        val resolvedWorkspace = if (hasLoadedLiveBootstrap && current.workspaceName.isNotBlank()) {
            current.workspaceName
        } else {
            cachedBrand?.brandNameZh?.takeIf { it.isNotBlank() }
                ?: cachedBrand?.brandName?.takeIf { it.isNotBlank() }
                ?: current.workspaceName.ifBlank { fallbackWorkspaceName }
        }
        val resolvedConversations = if (cachedConversations.isNotEmpty()) cachedConversations else current.conversations
        val resolvedSpaces = if (cachedSpaces.isNotEmpty()) cachedSpaces else current.spaces

        _uiState.update { state ->
            val degradedDynamic = state.dynamicSlots.map { item ->
                if (item.loadState is DynamicToneIrLoadState.Loading) {
                    item.copy(loadState = DynamicToneIrLoadState.Failed(networkError))
                } else {
                    item
                }
            }
            val offlineSelectedSpace = state.selectedSpaceSlug?.takeIf { slug ->
                resolvedSpaces.any { it.slug.equals(slug, ignoreCase = true) }
            } ?: resolvedSpaces.firstOrNull()?.slug?.takeIf { it.isNotBlank() }
            state.copy(
                workspaceName = resolvedWorkspace,
                pendingApprovalsCount = pendingCount,
                conversations = resolvedConversations.toImmutableList(),
                spaces = resolvedSpaces.toImmutableList(),
                selectedSpaceSlug = offlineSelectedSpace,
                dynamicSlots = degradedDynamic.toImmutableList(),
                isLoading = false,
                isOffline = true,
                error = if (hasCachedData) null else networkError,
            )
        }
        _effects.send(HubEffect.PendingApprovalsCountChanged(pendingCount))
    }

    fun createNewConversation(title: String? = null) {
        if (_uiState.value.isCreatingConversation || !_uiState.value.isChatAvailable) return
        viewModelScope.launch {
            _uiState.update { it.copy(isCreatingConversation = true, error = null) }
            val result = apiClient.createConversation(
                endpoint = endpoint,
                request = CreateConversationRequest(title = title),
            )
            when (result) {
                is AppResult.Success -> {
                    val created = result.value
                    val updatedList = listOf(created) + _uiState.value.conversations.filterNot { it.id == created.id }
                    offlineCacheStore.cacheConversations(endpoint.serverId, updatedList)
                    _uiState.update {
                        it.copy(
                            chatAvailability = HubChatAvailability.AVAILABLE,
                            conversations = updatedList.toImmutableList(),
                            isCreatingConversation = false,
                            error = null,
                        )
                    }
                    _effects.send(HubEffect.OpenConversation(created.id))
                }

                is AppResult.Failure -> {
                    if (isPluginUnavailableError(result.error)) {
                        _uiState.update {
                            it.copy(
                                chatAvailability = HubChatAvailability.UNAVAILABLE,
                                conversations = persistentListOf(),
                                isCreatingConversation = false,
                                error = null,
                            )
                        }
                    } else {
                        _uiState.update {
                            it.copy(
                                isCreatingConversation = false,
                                error = result.error,
                            )
                        }
                    }
                }
            }
        }
    }

    private fun isPluginUnavailableError(error: HumanError): Boolean {
        val diag = error.diagnostic?.lowercase().orEmpty()
        return diag.contains("status_404") ||
            diag.contains("status=404") ||
            diag.contains("status_501") ||
            diag.contains("status=501") ||
            diag.contains("plugin_offline")
    }

    fun onConversationClicked(conversationId: String) {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenConversation(conversationId))
        }
    }

    fun onApprovalsClicked() {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenApprovals)
        }
    }

    fun onSpaceClicked(slug: String) {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenSpace(slug))
        }
    }

    fun onOpenExternalUrl(url: String) {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenExternalUrl(url))
        }
    }

    fun onOpenDeepLink(uri: String) {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenDeepLink(uri))
        }
    }

    fun onVoiceCaptureClicked() {
        viewModelScope.launch {
            _effects.send(HubEffect.OpenVoiceCapture)
        }
    }

    private data class ResolvedHubSlots(
        val nativeWidgets: List<HubNativeWidgetItem>,
        val dynamicSlots: List<HubDynamicSlotItem>,
        val fallbackCards: List<HubFallbackCardItem>,
    )

    private fun resolveHubManifestSlots(manifest: UiManifest): ResolvedHubSlots {
        val sortedSlots = manifest.slots
            .filter { it.slot in HUB_SLOTS }
            .sortedBy { it.order }
        return resolveSlotsList(sortedSlots, manifest.allowedEntryOrigins)
    }

    private fun resolveSlotsList(
        slots: List<UiManifestSlot>,
        allowedEntryOrigins: List<String>,
    ): ResolvedHubSlots {
        val widgets = mutableListOf<HubNativeWidgetItem>()
        val dynamic = mutableListOf<HubDynamicSlotItem>()
        val fallbacks = mutableListOf<HubFallbackCardItem>()

        for (slot in slots) {
            when (val decision = UiManifestMobileResolver.resolve(slot, allowedEntryOrigins)) {
                is UiManifestSlotDecision.RenderNativeL1 -> {
                    widgets.add(HubNativeWidgetItem(slot = decision.slot, document = decision.document))
                }

                is UiManifestSlotDecision.RenderDynamicL1 -> {
                    dynamic.add(
                        HubDynamicSlotItem(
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
                            HubDynamicSlotItem(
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
                            HubFallbackCardItem(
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
        return ResolvedHubSlots(
            nativeWidgets = widgets,
            dynamicSlots = dynamic,
            fallbackCards = fallbacks,
        )
    }

    companion object {
        private const val KEY_SERVER_ID = "hub_server_id"
        private const val KEY_BASE_URL = "hub_base_url"
        private const val KEY_WORKSPACE_NAME = "hub_workspace_name"
        private const val KEY_SELECTED_SPACE = "hub_selected_space"
        private const val KEY_SELECTED_PLUGIN = "hub_selected_plugin"

        private val HUB_SLOTS = setOf(
            "nav.workspace",
            "hub.contextProvider",
            "view.route",
        )

        private fun resolveEndpoint(
            savedStateHandle: SavedStateHandle,
            provider: ActiveServerSessionProvider,
        ): ServerEndpoint {
            val active = provider.activeEndpoint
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
