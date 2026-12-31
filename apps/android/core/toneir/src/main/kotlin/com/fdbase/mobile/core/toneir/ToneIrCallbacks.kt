package com.fdbase.mobile.core.toneir

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Modifier
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.tone.ToneErrorUiModel
import com.fdbase.mobile.core.tone.ToneErrorView

import com.fdbase.mobile.core.model.ToneIrDocument

@Immutable
data class ToneIrCallbacks(
    val onAction: (actionUri: String, params: Map<String, String>) -> Unit = { _, _ -> },
    val onApprove: (blockId: String, actionUri: String?, note: String?) -> Unit = { _, _, _ -> },
    val onReject: (blockId: String, actionUri: String?, note: String?) -> Unit = { _, _, _ -> },
    val onExport: (blockId: String, format: String, paperSize: String) -> Unit = { _, _, _ -> },
    val onFormSubmit: (blockId: String, actionUri: String?, values: Map<String, String>) -> Unit = { _, _, _ -> },
    val onFilterChange: (blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _ -> },
    val onOpenDeepLink: (uri: String) -> Unit = {},
    val actionStatusByBlockId: Map<String, ToneIrActionStatus> = emptyMap(),
    val onActionSuspend: (suspend (actionUri: String, params: Map<String, String>) -> ToneIrActionStatus)? = null,
)

@Immutable
sealed interface ToneIrActionStatus {
    data object Idle : ToneIrActionStatus
    data object Running : ToneIrActionStatus
    data class Succeeded(val message: String) : ToneIrActionStatus
    data class PendingApproval(
        val message: String,
        val approvalId: String? = null,
    ) : ToneIrActionStatus

    data class Failed(val error: HumanError) : ToneIrActionStatus
}

@Immutable
sealed interface DynamicToneIrLoadState {
    data object Loading : DynamicToneIrLoadState
    data class Ready(val document: ToneIrDocument) : DynamicToneIrLoadState
    data class Failed(val error: HumanError) : DynamicToneIrLoadState
}

/**
 * Maps a domain [HumanError] (from `:core:common`) into a calm L0 [ToneErrorUiModel]
 * for rendering via `:core:tone`'s [ToneErrorView] without violating module DAG boundaries.
 */
fun HumanError.toToneErrorUiModel(
    locale: ErrorLocale = ErrorLocale.ZH,
): ToneErrorUiModel = ToneErrorUiModel(
    title = title,
    message = message,
    actionLabel = recoveryActionLabel(recoveryAction, locale),
    diagnostic = diagnostic,
    fieldErrors = fieldErrors.map { it.field to it.message },
)

private fun recoveryActionLabel(
    action: ErrorRecoveryAction,
    locale: ErrorLocale,
): String = when (action) {
    ErrorRecoveryAction.RETRY -> if (locale == ErrorLocale.ZH) "重新加载" else "Try again"
    ErrorRecoveryAction.SIGN_IN_AGAIN -> if (locale == ErrorLocale.ZH) "重新登录" else "Sign in again"
    ErrorRecoveryAction.CHECK_NETWORK -> if (locale == ErrorLocale.ZH) "检查网络并重试" else "Retry connection"
    ErrorRecoveryAction.TRUST_CERTIFICATE -> if (locale == ErrorLocale.ZH) "核对证书" else "Review certificate"
    ErrorRecoveryAction.UPGRADE_APP -> if (locale == ErrorLocale.ZH) "前往更新" else "Update app"
    ErrorRecoveryAction.CONTACT_ADMIN -> if (locale == ErrorLocale.ZH) "联系管理员" else "Contact admin"
    ErrorRecoveryAction.FIX_INPUT -> if (locale == ErrorLocale.ZH) "返回修改" else "Review input"
    ErrorRecoveryAction.DISMISS -> if (locale == ErrorLocale.ZH) "知道了" else "Dismiss"
}

@Composable
fun ToneHumanErrorView(
    error: HumanError,
    modifier: Modifier = Modifier,
    locale: ErrorLocale = ErrorLocale.ZH,
    onAction: (() -> Unit)? = null,
) {
    val diagnosticTitle = if (locale == ErrorLocale.ZH) "查看技术详情" else "Technical details"
    ToneErrorView(
        model = error.toToneErrorUiModel(locale = locale),
        modifier = modifier,
        onAction = onAction,
        diagnosticTitle = diagnosticTitle,
    )
}
