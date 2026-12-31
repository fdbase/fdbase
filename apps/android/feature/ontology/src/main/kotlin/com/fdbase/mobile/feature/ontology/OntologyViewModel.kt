package com.fdbase.mobile.feature.ontology

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.model.OntologyActionTypeDef
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.persistentMapOf
import kotlinx.collections.immutable.toImmutableList
import kotlinx.collections.immutable.toImmutableMap
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID
import javax.inject.Inject

@HiltViewModel
class OntologyViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: ExpandedWorkspaceApiClient,
    private val idempotencyKeyGenerator: () -> String,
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
        { UUID.randomUUID().toString() },
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: ExpandedWorkspaceApiClient,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
        idempotencyKeyGenerator: () -> String = { UUID.randomUUID().toString() },
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        idempotencyKeyGenerator,
    )

    private val _uiState = MutableStateFlow(OntologyUiState())
    val uiState: StateFlow<OntologyUiState> = _uiState.asStateFlow()

    private val _effects = Channel<OntologyEffect>(Channel.BUFFERED)
    val effects: Flow<OntologyEffect> = _effects.receiveAsFlow()

    fun load(spaceSlug: String, initialNamespace: String? = null) {
        val cleanSlug = spaceSlug.trim()
        if (cleanSlug.isEmpty()) return
        savedStateHandle[KEY_SPACE_SLUG] = cleanSlug

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    spaceSlug = cleanSlug,
                    isLoading = true,
                    error = null,
                )
            }
            when (val res = apiClient.listOntologySchemas(endpoint, cleanSlug)) {
                is AppResult.Success -> {
                    val schemas = res.value
                    val chosenSchema = initialNamespace
                        ?.takeIf { it.isNotBlank() }
                        ?.let { ns -> schemas.firstOrNull { it.namespace == ns } }
                        ?: schemas.firstOrNull()
                    val firstType = chosenSchema?.objectTypes?.firstOrNull()?.name
                    _uiState.update {
                        it.copy(
                            isLoading = false,
                            schemas = schemas.toImmutableList(),
                            selectedNamespace = chosenSchema?.namespace,
                            selectedObjectType = firstType,
                            objects = persistentListOf(),
                            totalObjects = 0,
                        )
                    }
                    if (chosenSchema != null && firstType != null) {
                        queryObjectsInternal(cleanSlug, chosenSchema.namespace, firstType)
                    }
                }
                is AppResult.Failure -> {
                    if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoading = false, error = res.error) }
                        _effects.send(OntologyEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isLoading = false, error = res.error) }
                    }
                }
            }
        }
    }

    fun selectNamespace(namespace: String) {
        val state = _uiState.value
        val schema = state.schemas.firstOrNull { it.namespace == namespace } ?: return
        val firstType = schema.objectTypes.firstOrNull()?.name
        _uiState.update {
            it.copy(
                selectedNamespace = namespace,
                selectedObjectType = firstType,
                searchQuery = "",
                objects = persistentListOf(),
                totalObjects = 0,
                inspectedObject = null,
                detailError = null,
                activeAction = null,
                pendingHighRiskConfirmation = false,
                lastActionOutcome = null,
                actionError = null,
                error = null,
            )
        }
        if (firstType != null && state.spaceSlug.isNotBlank()) {
            viewModelScope.launch {
                queryObjectsInternal(state.spaceSlug, namespace, firstType)
            }
        }
    }

    fun selectObjectType(objectType: String) {
        val state = _uiState.value
        val ns = state.selectedNamespace ?: return
        if (state.selectedObjectType == objectType && state.objects.isNotEmpty()) return
        _uiState.update {
            it.copy(
                selectedObjectType = objectType,
                searchQuery = "",
                objects = persistentListOf(),
                totalObjects = 0,
                error = null,
            )
        }
        if (state.spaceSlug.isNotBlank()) {
            viewModelScope.launch {
                queryObjectsInternal(state.spaceSlug, ns, objectType)
            }
        }
    }

    fun onSearchQueryChanged(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
    }

    fun inspectObject(instance: OntologyObjectInstance) {
        val state = _uiState.value
        val ns = instance.namespace.ifBlank { state.selectedNamespace.orEmpty() }
        val objType = instance.objectType.ifBlank { state.selectedObjectType.orEmpty() }
        _uiState.update {
            it.copy(
                inspectedObject = instance,
                isLoadingDetail = true,
                detailError = null,
            )
        }

        if (state.spaceSlug.isBlank() || ns.isBlank() || objType.isBlank()) {
            _uiState.update { it.copy(isLoadingDetail = false) }
            return
        }
        viewModelScope.launch {
            when (val res = apiClient.getOntologyObject(endpoint, state.spaceSlug, ns, objType, instance.id)) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            isLoadingDetail = false,
                            inspectedObject = res.value,
                            detailError = null,
                        )
                    }
                }
                is AppResult.Failure -> {
                    if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoadingDetail = false, detailError = res.error) }
                        _effects.send(OntologyEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isLoadingDetail = false, detailError = res.error) }
                    }
                }
            }
        }
    }

    fun dismissDetailError() {
        _uiState.update { it.copy(detailError = null) }
    }

    fun closeInspector() {
        _uiState.update { it.copy(inspectedObject = null, isLoadingDetail = false, detailError = null) }
    }

    fun openActionRunner(action: OntologyActionTypeDef, prefillObject: OntologyObjectInstance? = null) {
        val defaults = linkedMapOf<String, String>()
        action.parameters.forEach { param ->
            val defaultVal = param.defaultValue
            val prefill = when {
                prefillObject != null && param.name.lowercase() in setOf("id", "object_id", "target_id") ->
                    prefillObject.id
                !defaultVal.isNullOrBlank() -> defaultVal
                else -> ""
            }
            defaults[param.name] = prefill
        }
        _uiState.update {
            it.copy(
                activeAction = action,
                actionParams = defaults.toImmutableMap(),
                dryRun = action.isHighRisk,
                pendingHighRiskConfirmation = false,
                lastActionOutcome = null,
                actionError = null,
            )
        }
    }

    fun closeActionRunner() {
        _uiState.update {
            it.copy(
                activeAction = null,
                actionParams = persistentMapOf(),
                pendingHighRiskConfirmation = false,
                lastActionOutcome = null,
                actionError = null,
            )
        }
    }

    fun dismissActionError() {
        _uiState.update { it.copy(actionError = null) }
    }

    fun onActionParamChanged(name: String, value: String) {
        _uiState.update { state ->
            val updated = state.actionParams.toMutableMap().apply { put(name, value) }
            state.copy(actionParams = updated.toImmutableMap(), actionError = null)
        }
    }

    fun onDryRunChanged(enabled: Boolean) {
        _uiState.update {
            it.copy(
                dryRun = enabled,
                actionError = null,
                pendingHighRiskConfirmation = if (enabled) false else it.pendingHighRiskConfirmation,
            )
        }
    }

    fun requestExecuteAction() {
        val state = _uiState.value
        val action = state.activeAction ?: return
        if (action.isHighRisk && !state.dryRun && !state.pendingHighRiskConfirmation) {
            _uiState.update { it.copy(pendingHighRiskConfirmation = true, actionError = null) }
            return
        }
        executeActionInternal()
    }

    fun cancelHighRiskConfirmation() {
        _uiState.update { it.copy(pendingHighRiskConfirmation = false) }
    }

    fun confirmHighRiskAction() {
        executeActionInternal()
    }

    fun openApproval(approvalId: String) {
        if (approvalId.isBlank()) return
        viewModelScope.launch {
            _effects.send(OntologyEffect.OpenApprovalDetail(approvalId))
        }
    }

    fun openSpaceDeepLink() {
        val slug = _uiState.value.spaceSlug
        if (slug.isBlank()) return
        viewModelScope.launch {
            _effects.send(OntologyEffect.OpenDeepLink("fdb://spaces/$slug"))
        }
    }

    private fun executeActionInternal() {
        val state = _uiState.value
        val slug = state.spaceSlug
        val ns = state.selectedNamespace ?: state.activeSchema?.namespace.orEmpty()
        val action = state.activeAction ?: return
        if (slug.isBlank() || ns.isBlank()) return

        val cleanedParams = state.actionParams
            .filterValues { it.isNotBlank() }
        val idemKey = idempotencyKeyGenerator()

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isExecutingAction = true,
                    pendingHighRiskConfirmation = false,
                    actionError = null,
                )
            }
            when (
                val res = apiClient.executeOntologyAction(
                    endpoint = endpoint,
                    spaceSlug = slug,
                    namespace = ns,
                    actionType = action.name,
                    parameters = cleanedParams,
                    dryRun = state.dryRun,
                    idempotencyKey = idemKey,
                )
            ) {
                is AppResult.Success -> {
                    _uiState.update {
                        it.copy(
                            isExecutingAction = false,
                            lastActionOutcome = res.value,
                            actionError = null,
                        )
                    }
                }
                is AppResult.Failure -> {
                    if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isExecutingAction = false, actionError = res.error) }
                        _effects.send(OntologyEffect.SessionExpired)
                    } else {
                        _uiState.update { it.copy(isExecutingAction = false, actionError = res.error) }
                    }
                }
            }
        }
    }

    private suspend fun queryObjectsInternal(
        spaceSlug: String,
        namespace: String,
        objectType: String,
    ) {
        _uiState.update { it.copy(isQueryingObjects = true, error = null) }
        when (
            val res = apiClient.queryOntologyObjects(
                endpoint = endpoint,
                spaceSlug = spaceSlug,
                namespace = namespace,
                objectType = objectType,
                limit = 50,
                offset = 0,
            )
        ) {
            is AppResult.Success -> {
                _uiState.update {
                    it.copy(
                        isQueryingObjects = false,
                        objects = res.value.items.toImmutableList(),
                        totalObjects = res.value.total,
                    )
                }
            }
            is AppResult.Failure -> {
                if (res.error.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                    _uiState.update { it.copy(isQueryingObjects = false, error = res.error) }
                    _effects.send(OntologyEffect.SessionExpired)
                } else {
                    _uiState.update { it.copy(isQueryingObjects = false, error = res.error) }
                }
            }
        }
    }

    companion object {
        private const val KEY_SERVER_ID = "ont_server_id"
        private const val KEY_BASE_URL = "ont_base_url"
        private const val KEY_SPACE_SLUG = "ont_space_slug"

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
