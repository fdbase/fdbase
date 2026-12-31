package com.fdbase.mobile.feature.approvals

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

enum class ApprovalFilter(
    val wireStatus: String?,
    val label: String,
) {
    PENDING("pending", "待处理"),
    ALL(null, "全部"),
    APPROVED("approved", "已批准"),
    REJECTED("rejected", "已拒绝"),
}

@Immutable
data class ApprovalsUiState(
    val filter: ApprovalFilter = ApprovalFilter.PENDING,
    val items: ImmutableList<ApprovalItem> = persistentListOf(),
    val selectedApproval: ApprovalItem? = null,
    val timeline: ImmutableList<ApprovalTimelineEntry> = persistentListOf(),
    val decisionNote: String = "",
    val requireBiometricConfirmation: Boolean = false,
    val isLoadingList: Boolean = false,
    val isLoadingDetail: Boolean = false,
    val isSubmittingDecision: Boolean = false,
    val submittingAction: ApprovalDecisionAction? = null,
    val biometricFallbackAction: ApprovalDecisionAction? = null,
    val isOffline: Boolean = false,
    val feedbackMessage: String? = null,
    val error: HumanError? = null,
) {
    val canDecideSelected: Boolean
        get() = selectedApproval != null &&
            selectedApproval.status == ApprovalStatus.PENDING &&
            !isOffline &&
            !isSubmittingDecision
}

sealed interface ApprovalsEffect {
    data class PendingCountChanged(val count: Int) : ApprovalsEffect
    data class RequestBiometricConfirmation(
        val approvalId: String,
        val action: ApprovalDecisionAction,
        val title: String,
        val subtitle: String,
    ) : ApprovalsEffect
    data object SessionExpired : ApprovalsEffect
}
