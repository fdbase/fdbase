package com.fdbase.mobile.feature.approvals

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.security.BiometricPreferenceStore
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
import java.util.UUID
import javax.inject.Inject

@HiltViewModel
class ApprovalsViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val apiClient: FdbaseApiClient,
    private val offlineCacheStore: OfflineCacheStore,
    private val biometricPreferenceStore: BiometricPreferenceStore?,
    private val idempotencyKeyGenerator: () -> String,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        apiClient: FdbaseApiClient,
        offlineCacheStore: OfflineCacheStore,
        biometricPreferenceStore: BiometricPreferenceStore,
    ) : this(
        savedStateHandle,
        resolveEndpoint(savedStateHandle, activeServerProvider),
        apiClient,
        offlineCacheStore,
        biometricPreferenceStore,
        { UUID.randomUUID().toString() },
    )

    constructor(
        endpoint: ServerEndpoint,
        apiClient: FdbaseApiClient,
        offlineCacheStore: OfflineCacheStore,
        idempotencyKeyGenerator: () -> String = { UUID.randomUUID().toString() },
        biometricPreferenceStore: BiometricPreferenceStore? = null,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        apiClient,
        offlineCacheStore,
        biometricPreferenceStore,
        idempotencyKeyGenerator,
    )

    private val _uiState = MutableStateFlow(ApprovalsUiState())
    val uiState: StateFlow<ApprovalsUiState> = _uiState.asStateFlow()

    private val _effects = Channel<ApprovalsEffect>(Channel.BUFFERED)
    val effects: Flow<ApprovalsEffect> = _effects.receiveAsFlow()

    init {
        if (biometricPreferenceStore != null) {
            viewModelScope.launch {
                biometricPreferenceStore.requireBiometricConfirmation.collect { required ->
                    _uiState.update { it.copy(requireBiometricConfirmation = required) }
                }
            }
        }
    }

    fun loadApprovals(filter: ApprovalFilter = _uiState.value.filter) {
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    filter = filter,
                    isLoadingList = true,
                    error = null,
                )
            }
            when (val result = apiClient.listApprovals(endpoint, status = filter.wireStatus)) {
                is AppResult.Success -> {
                    val items = result.value
                    if (filter == ApprovalFilter.PENDING || filter == ApprovalFilter.ALL) {
                        offlineCacheStore.cacheApprovals(endpoint.serverId, items)
                    }
                    val pendingCount = if (filter == ApprovalFilter.PENDING) {
                        items.size
                    } else {
                        items.count { it.status == ApprovalStatus.PENDING }
                    }
                    _uiState.update {
                        it.copy(
                            items = items.toImmutableList(),
                            isLoadingList = false,
                            isOffline = false,
                            error = null,
                        )
                    }
                    if (filter == ApprovalFilter.PENDING || filter == ApprovalFilter.ALL) {
                        _effects.send(ApprovalsEffect.PendingCountChanged(pendingCount))
                    }
                }

                is AppResult.Failure -> {
                    val err = result.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoadingList = false, error = err) }
                        _effects.send(ApprovalsEffect.SessionExpired)
                        return@launch
                    }
                    val cached = offlineCacheStore.readApprovals(endpoint.serverId)
                    val filtered = when (filter) {
                        ApprovalFilter.PENDING -> cached.filter { it.status == ApprovalStatus.PENDING }
                        ApprovalFilter.APPROVED -> cached.filter { it.status == ApprovalStatus.APPROVED }
                        ApprovalFilter.REJECTED -> cached.filter { it.status == ApprovalStatus.REJECTED }
                        ApprovalFilter.ALL -> cached
                    }
                    val treatAsOffline = err.recoveryAction == ErrorRecoveryAction.CHECK_NETWORK || cached.isNotEmpty()
                    _uiState.update {
                        it.copy(
                            items = filtered.toImmutableList(),
                            isLoadingList = false,
                            isOffline = treatAsOffline,
                            error = if (cached.isNotEmpty()) null else err,
                        )
                    }
                }
            }
        }
    }

    fun selectFilter(filter: ApprovalFilter) {
        if (filter == _uiState.value.filter && _uiState.value.items.isNotEmpty()) return
        loadApprovals(filter)
    }

    fun openApprovalDetail(approvalId: String) {
        viewModelScope.launch {
            val cachedItem = _uiState.value.items.firstOrNull { it.id == approvalId }
            val restoredNote = readDecisionNoteDraft(approvalId)
            _uiState.update {
                it.copy(
                    selectedApproval = cachedItem ?: it.selectedApproval,
                    timeline = persistentListOf(),
                    decisionNote = restoredNote,
                    isLoadingDetail = true,
                    feedbackMessage = null,
                    error = null,
                )
            }

            val (detailResult, timelineResult) = coroutineScope {
                val detailDeferred = async { apiClient.fetchApproval(endpoint, approvalId) }
                val timelineDeferred = async { apiClient.fetchApprovalTimeline(endpoint, approvalId) }
                detailDeferred.await() to timelineDeferred.await()
            }

            when (detailResult) {
                is AppResult.Success -> {
                    val timeline = timelineResult.getOrNull().orEmpty()
                    _uiState.update {
                        it.copy(
                            selectedApproval = detailResult.value,
                            timeline = timeline.toImmutableList(),
                            isLoadingDetail = false,
                            isOffline = false,
                            error = null,
                        )
                    }
                }

                is AppResult.Failure -> {
                    val err = detailResult.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isLoadingDetail = false, error = err) }
                        _effects.send(ApprovalsEffect.SessionExpired)
                        return@launch
                    }
                    _uiState.update {
                        it.copy(
                            isLoadingDetail = false,
                            isOffline = cachedItem != null,
                            error = if (cachedItem != null) null else err,
                        )
                    }
                }
            }
        }
    }

    fun closeDetail() {
        _uiState.update {
            it.copy(
                selectedApproval = null,
                timeline = persistentListOf(),
                decisionNote = "",
                feedbackMessage = null,
                error = null,
            )
        }
    }

    fun onDecisionNoteChanged(note: String) {
        val approvalId = _uiState.value.selectedApproval?.id
        if (!approvalId.isNullOrBlank()) {
            persistDecisionNoteDraft(approvalId, note)
        }
        _uiState.update { it.copy(decisionNote = note, error = null) }
    }

    fun setBiometricConfirmationEnabled(enabled: Boolean) {
        _uiState.update { it.copy(requireBiometricConfirmation = enabled) }
    }

    fun requestDecision(action: ApprovalDecisionAction) {
        val state = _uiState.value
        val approval = state.selectedApproval ?: return
        if (state.isSubmittingDecision) return

        // Strict RED-02 / Outbox rule: approvals MUST NEVER be blind-written offline!
        if (state.isOffline) {
            _uiState.update {
                it.copy(
                    error = HumanError(
                        title = "离线状态下无法审批拍板",
                        message = "为保障决策一致性与审计安全，审批操作需在联网状态下完成。",
                        recoveryAction = ErrorRecoveryAction.CHECK_NETWORK,
                    ),
                )
            }
            return
        }

        if (approval.status != ApprovalStatus.PENDING) {
            return
        }

        val needsBiometric = state.requireBiometricConfirmation || approval.riskLevel == ApprovalRiskLevel.L3
        if (needsBiometric) {
            val actionLabel = if (action == ApprovalDecisionAction.APPROVE) "批准" else "拒绝"
            viewModelScope.launch {
                _effects.send(
                    ApprovalsEffect.RequestBiometricConfirmation(
                        approvalId = approval.id,
                        action = action,
                        title = "确认${actionLabel}此项审批",
                        subtitle = approval.title,
                    ),
                )
            }
            return
        }

        submitDecision(action)
    }

    fun onBiometricVerificationResult(
        action: ApprovalDecisionAction,
        succeeded: Boolean,
    ) {
        if (succeeded) {
            _uiState.update { it.copy(biometricFallbackAction = null) }
            submitDecision(action)
        } else {
            _uiState.update { it.copy(biometricFallbackAction = action) }
        }
    }

    fun dismissBiometricFallback() {
        _uiState.update { it.copy(biometricFallbackAction = null) }
    }

    fun retryBiometricFromFallback() {
        val action = _uiState.value.biometricFallbackAction ?: return
        _uiState.update { it.copy(biometricFallbackAction = null) }
        requestDecision(action)
    }

    fun submitDecision(action: ApprovalDecisionAction) {
        val state = _uiState.value
        val approval = state.selectedApproval ?: return
        if (state.isOffline || state.isSubmittingDecision) return

        val idempotencyKey = idempotencyKeyGenerator()
        val note = state.decisionNote.trim().takeIf { it.isNotEmpty() }
        val decision = ApprovalDecision(
            decision = action,
            note = note,
            reason = if (action == ApprovalDecisionAction.REJECT) note else null,
            idempotencyKey = idempotencyKey,
        )

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isSubmittingDecision = true,
                    submittingAction = action,
                    biometricFallbackAction = null,
                    error = null,
                    feedbackMessage = null,
                )
            }
            val result = apiClient.decideApproval(
                endpoint = endpoint,
                approvalId = approval.id,
                decision = decision,
                idempotencyKey = idempotencyKey,
            )
            when (result) {
                is AppResult.Success -> {
                    val newStatus = result.value.approval?.status
                        ?: result.value.status
                        ?: if (action == ApprovalDecisionAction.APPROVE) {
                            ApprovalStatus.APPROVED
                        } else {
                            ApprovalStatus.REJECTED
                        }
                    val updatedApproval = result.value.approval ?: approval.copy(status = newStatus)
                    val refreshedTimeline = apiClient.fetchApprovalTimeline(endpoint, approval.id)
                        .getOrNull()
                        ?: _uiState.value.timeline
                    val updatedList = _uiState.value.items.map { item ->
                        if (item.id == approval.id) updatedApproval else item
                    }.let { list ->
                        if (_uiState.value.filter == ApprovalFilter.PENDING) {
                            list.filter { it.status == ApprovalStatus.PENDING }
                        } else {
                            list
                        }
                    }
                    offlineCacheStore.cacheApprovals(endpoint.serverId, updatedList)
                    val pendingCount = updatedList.count { it.status == ApprovalStatus.PENDING }
                    val feedback = if (action == ApprovalDecisionAction.APPROVE) {
                        "已批准该项申请"
                    } else {
                        "已拒绝该项申请"
                    }

                    persistDecisionNoteDraft(approval.id, "")
                    _uiState.update {
                        it.copy(
                            items = updatedList.toImmutableList(),
                            selectedApproval = updatedApproval,
                            timeline = refreshedTimeline.toImmutableList(),
                            decisionNote = "",
                            isSubmittingDecision = false,
                            submittingAction = null,
                            feedbackMessage = feedback,
                            error = null,
                        )
                    }
                    _effects.send(ApprovalsEffect.PendingCountChanged(pendingCount))
                }

                is AppResult.Failure -> {
                    val err = result.error
                    if (err.recoveryAction == ErrorRecoveryAction.SIGN_IN_AGAIN) {
                        _uiState.update { it.copy(isSubmittingDecision = false, submittingAction = null, error = err) }
                        _effects.send(ApprovalsEffect.SessionExpired)
                    } else {
                        _uiState.update {
                            it.copy(
                                isSubmittingDecision = false,
                                submittingAction = null,
                                error = err,
                            )
                        }
                    }
                }
            }
        }
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }

    private fun decisionNoteKey(approvalId: String): String =
        "$KEY_DECISION_NOTE_PREFIX${approvalId.trim()}"

    private fun readDecisionNoteDraft(approvalId: String): String =
        savedStateHandle.get<String>(decisionNoteKey(approvalId)).orEmpty()

    private fun persistDecisionNoteDraft(approvalId: String, note: String) {
        val key = decisionNoteKey(approvalId)
        if (note.isEmpty()) {
            savedStateHandle.remove<String>(key)
        } else {
            savedStateHandle[key] = note
        }
    }

    companion object {
        private const val KEY_SERVER_ID = "approvals_server_id"
        private const val KEY_BASE_URL = "approvals_base_url"
        private const val KEY_DECISION_NOTE_PREFIX = "approvals_decision_note_"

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
