package com.fdbase.mobile.core.common

import android.database.sqlite.SQLiteFullException
import com.fdbase.mobile.core.model.FieldError
import com.fdbase.mobile.core.model.ProblemError
import java.security.GeneralSecurityException
import java.security.KeyStoreException
import javax.crypto.AEADBadTagException

object HumanErrorPresenter {
    fun present(
        cause: ErrorCause,
        locale: ErrorLocale = ErrorLocale.ZH,
    ): HumanError = when (cause) {
        is ErrorCause.Problem -> presentProblem(cause.problem, locale)
        is ErrorCause.HttpStatus -> presentHttpStatus(cause.status, cause.rawBody, locale)
        is ErrorCause.NetworkUnavailable -> HumanError(
            title = pick(locale, "当前无法连接网络", "Unable to reach the server"),
            message = pick(
                locale,
                "请检查网络连接或稍后重试。",
                "Check your internet connection and try again.",
            ),
            recoveryAction = ErrorRecoveryAction.CHECK_NETWORK,
            diagnostic = buildDiagnostic("network_unavailable", cause.rawDetail),
        )

        is ErrorCause.Timeout -> HumanError(
            title = pick(locale, "服务器响应较慢", "The server took too long to respond"),
            message = pick(
                locale,
                "请求超时，请稍后再试。",
                "Your request timed out. Please try again in a moment.",
            ),
            recoveryAction = ErrorRecoveryAction.RETRY,
            diagnostic = buildDiagnostic("timeout", cause.rawDetail),
        )

        is ErrorCause.TlsError -> HumanError(
            title = pick(locale, "安全连接未通过校验", "Secure connection could not be verified"),
            message = pick(
                locale,
                "无法确认该服务器的安全证书，请核对地址或联系管理员。",
                "We could not verify this server's security certificate. Check the address or contact your administrator.",
            ),
            recoveryAction = ErrorRecoveryAction.TRUST_CERTIFICATE,
            diagnostic = buildDiagnostic("tls_error", cause.rawDetail),
        )

        is ErrorCause.SpkiPinMismatch -> HumanError(
            title = pick(locale, "服务器安全指纹已变更", "Server security fingerprint changed"),
            message = pick(
                locale,
                "为保护账号安全，已暂停连接。请与管理员核实后再重新确认信任。",
                "Connection paused to protect your account. Verify the change with your administrator before trusting again.",
            ),
            recoveryAction = ErrorRecoveryAction.TRUST_CERTIFICATE,
            diagnostic = buildDiagnostic(
                "pin_mismatch",
                "expected=${cause.expectedFingerprint.orEmpty()} actual=${cause.actualFingerprint.orEmpty()}",
            ),
        )

        is ErrorCause.VersionHardBlocked -> HumanError(
            title = pick(locale, "请升级应用后再继续", "Update required to continue"),
            message = pick(
                locale,
                "当前版本过旧，无法与此工作区兼容。请更新到最新版本。",
                "This app version is no longer compatible with your workspace. Please update to the latest version.",
            ),
            recoveryAction = ErrorRecoveryAction.UPGRADE_APP,
            diagnostic = buildDiagnostic(
                "version_hard_block",
                "client=${cause.clientVersion} required=${cause.requiredVersion}",
            ),
        )

        is ErrorCause.Unexpected -> presentUnexpected(cause.throwable, locale)
    }

    private fun presentProblem(
        problem: ProblemError,
        locale: ErrorLocale,
    ): HumanError {
        val code = problem.code?.lowercase()?.trim()
        val mappedFields = mapFieldErrors(problem.errors, locale)
        val diagnostic = buildDiagnostic(
            tag = code ?: "status_${problem.status}",
            raw = listOfNotNull(
                "status=${problem.status}",
                problem.title?.let { "title=$it" },
                problem.detail?.let { "detail=$it" },
            ).joinToString(" | "),
        )

        return when (code) {
            "auth.invalid_credentials", "invalid_credentials" -> HumanError(
                title = pick(locale, "账号或密码不正确", "Incorrect account or password"),
                message = pick(
                    locale,
                    "请核对后重新输入。",
                    "Please check your details and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                fieldErrors = mappedFields,
                diagnostic = diagnostic,
            )

            "auth.session_expired", "auth.token_expired", "auth.revoked", "unauthorized" -> HumanError(
                title = pick(locale, "登录状态已失效", "Your session has expired"),
                message = pick(
                    locale,
                    "为保障数据安全，请重新登录该工作区。",
                    "Please sign in again to continue using this workspace.",
                ),
                recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                diagnostic = diagnostic,
            )

            "auth.pair_code_expired", "pair_code_expired" -> HumanError(
                title = pick(locale, "配对码已过期", "Pairing code has expired"),
                message = pick(
                    locale,
                    "请在电脑端重新生成配对二维码后再试。",
                    "Generate a fresh pairing QR code on desktop or web and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            "auth.pair_code_invalid", "pair_code_invalid" -> HumanError(
                title = pick(locale, "配对码无效或已使用", "Pairing code is invalid or already used"),
                message = pick(
                    locale,
                    "每个配对码仅可使用一次，请重新生成后再扫码。",
                    "Each pairing code can only be used once. Generate a new code and scan again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            "approval.already_decided" -> HumanError(
                title = pick(locale, "该审批已被处理", "This approval is already decided"),
                message = pick(
                    locale,
                    "列表已同步最新状态，无需重复操作。",
                    "The latest status is already recorded, so no further action is needed.",
                ),
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = diagnostic,
            )

            "rate_limited", "too_many_requests" -> HumanError(
                title = pick(locale, "操作过于频繁", "Too many requests"),
                message = pick(
                    locale,
                    "请稍等片刻后再试。",
                    "Please wait a moment before trying again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            "validation_failed", "unprocessable_entity" -> HumanError(
                title = pick(locale, "部分填写内容需要调整", "Please review the highlighted fields"),
                message = pick(
                    locale,
                    "请根据表单提示修改后再提交。",
                    "Update the marked fields and submit again.",
                ),
                recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                fieldErrors = mappedFields,
                diagnostic = diagnostic,
            )

            else -> presentHttpStatus(
                status = problem.status,
                rawBody = problem.detail ?: problem.title,
                locale = locale,
                fieldErrors = mappedFields,
                existingDiagnostic = diagnostic,
            )
        }
    }

    private fun presentHttpStatus(
        status: Int,
        rawBody: String?,
        locale: ErrorLocale,
        fieldErrors: List<HumanFieldError> = emptyList(),
        existingDiagnostic: String? = null,
    ): HumanError {
        val diagnostic = existingDiagnostic ?: buildDiagnostic("status_$status", rawBody)
        return when (status) {
            400 -> HumanError(
                title = pick(locale, "提交的信息有误", "Unable to process your request"),
                message = pick(
                    locale,
                    "请检查输入内容后再试。",
                    "Check your input and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                fieldErrors = fieldErrors,
                diagnostic = diagnostic,
            )

            401 -> HumanError(
                title = pick(locale, "登录状态已失效", "Your session has expired"),
                message = pick(
                    locale,
                    "请重新登录后继续操作。",
                    "Please sign in again to continue.",
                ),
                recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                diagnostic = diagnostic,
            )

            403 -> HumanError(
                title = pick(locale, "暂无此项操作权限", "You don't have permission for this"),
                message = pick(
                    locale,
                    "如需访问，请联系工作区管理员开通权限。",
                    "Contact your workspace administrator if you need access.",
                ),
                recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
                diagnostic = diagnostic,
            )

            404 -> HumanError(
                title = pick(locale, "内容不存在或已移除", "Item not found"),
                message = pick(
                    locale,
                    "该内容可能已被移动、删除或尚未同步。",
                    "It may have been moved, deleted, or not synced yet.",
                ),
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = diagnostic,
            )

            408 -> HumanError(
                title = pick(locale, "请求等待超时", "Request timed out"),
                message = pick(
                    locale,
                    "服务器未能在限定时间内收到完整响应，请稍后重试。",
                    "The server took too long to complete the request. Please try again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            409 -> HumanError(
                title = pick(locale, "内容状态已更新", "This item has changed"),
                message = pick(
                    locale,
                    "数据刚刚被他人修改，请刷新后查看最新状态。",
                    "Someone else updated this item. Refresh to see the latest state.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            412 -> HumanError(
                title = pick(locale, "内容已被他人更新", "Content was updated elsewhere"),
                message = pick(
                    locale,
                    "当前页面数据已不是最新版本，请刷新后重新操作。",
                    "This item has changed since you last loaded it. Refresh and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            413 -> HumanError(
                title = pick(locale, "内容体积超出限制", "Content is too large"),
                message = pick(
                    locale,
                    "提交或读取的内容过大，请精简内容或在桌面端查看。",
                    "The content exceeds the allowed size limit. Reduce its size or view it on desktop.",
                ),
                recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                diagnostic = diagnostic,
            )

            422 -> HumanError(
                title = pick(locale, "部分填写内容需要调整", "Please review the highlighted fields"),
                message = pick(
                    locale,
                    "请检查标记的输入项并重新提交。",
                    "Check the marked fields and submit again.",
                ),
                recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                fieldErrors = fieldErrors,
                diagnostic = diagnostic,
            )

            429 -> HumanError(
                title = pick(locale, "操作过于频繁", "Too many requests"),
                message = pick(
                    locale,
                    "请稍等片刻后再试。",
                    "Please wait a moment and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            501 -> HumanError(
                title = pick(locale, "当前工作区暂不支持此功能", "This feature isn't enabled yet"),
                message = pick(
                    locale,
                    "服务端尚未启用对应能力，请联系工作区管理员或升级服务端版本。",
                    "Your workspace server does not have this capability enabled. Contact your administrator.",
                ),
                recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
                diagnostic = diagnostic,
            )

            in 500..599 -> HumanError(
                title = pick(locale, "服务暂时不可用", "Service is temporarily unavailable"),
                message = pick(
                    locale,
                    "服务器正在繁忙或维护中，请稍后重试。",
                    "The server is busy or under maintenance. Please try again shortly.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )

            else -> HumanError(
                title = pick(locale, "请求未能完成", "Request could not be completed"),
                message = pick(
                    locale,
                    "请稍后重试。",
                    "Please try again in a moment.",
                ),
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnostic,
            )
        }
    }

    private fun mapFieldErrors(
        errors: List<FieldError>,
        locale: ErrorLocale,
    ): List<HumanFieldError> = errors.map { err ->
        val cleanField = normalizeFieldName(err.location)
        val humanMsg = humanizeFieldValidationMessage(err.message, locale)
        HumanFieldError(field = cleanField, message = humanMsg)
    }

    private fun normalizeFieldName(location: String?): String {
        if (location.isNullOrBlank()) return "input"
        return location
            .removePrefix("body.")
            .removePrefix("query.")
            .removePrefix("path.")
            .removePrefix("header.")
            .substringAfterLast(".")
            .ifBlank { "input" }
    }

    private fun humanizeFieldValidationMessage(
        rawMessage: String,
        locale: ErrorLocale,
    ): String {
        val lower = rawMessage.lowercase()
        return when {
            "required" in lower || "missing" in lower -> pick(locale, "此项为必填内容", "This field is required")
            "email" in lower -> pick(locale, "请输入有效的邮箱地址", "Enter a valid email address")
            "min" in lower || "at least" in lower || ">=" in lower -> pick(
                locale,
                "输入内容过短或小于允许范围",
                "Value is below the minimum allowed",
            )

            "max" in lower || "at most" in lower || "<=" in lower -> pick(
                locale,
                "输入内容超出允许范围",
                "Value exceeds the maximum allowed",
            )

            "format" in lower || "pattern" in lower || "invalid" in lower -> pick(
                locale,
                "格式不正确，请重新输入",
                "Format is invalid, please check and re-enter",
            )

            else -> pick(locale, "请检查此项填写内容", "Please check this field")
        }
    }

    private fun presentUnexpected(
        throwable: Throwable,
        locale: ErrorLocale,
    ): HumanError {
        if (isDiskFullThrowable(throwable)) {
            return HumanError(
                title = pick(locale, "设备存储空间不足", "Device storage is full"),
                message = pick(
                    locale,
                    "请清理部分本机存储空间后再继续操作。",
                    "Free up some storage space on your device and try again.",
                ),
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = buildDiagnostic(
                    "storage_full",
                    "${throwable::class.simpleName}: ${throwable.message.orEmpty()}",
                ),
            )
        }
        if (isKeystoreCorruptionThrowable(throwable)) {
            return HumanError(
                title = pick(locale, "本机安全凭证需要重新验证", "Security credentials need attention"),
                message = pick(
                    locale,
                    "系统安全密钥已重置或变更，请重新登录以恢复加密凭证。",
                    "Your device's secure key state changed. Please sign in again to refresh credentials.",
                ),
                recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
                diagnostic = buildDiagnostic(
                    "keystore_corrupted",
                    "${throwable::class.simpleName}: ${throwable.message.orEmpty()}",
                ),
            )
        }
        return HumanError(
            title = pick(locale, "操作暂时未能完成", "Something didn't go through"),
            message = pick(
                locale,
                "请稍后重试；如果问题持续出现，可将技术详情发给管理员。",
                "Please try again. If this keeps happening, share the technical details with your administrator.",
            ),
            recoveryAction = ErrorRecoveryAction.RETRY,
            diagnostic = buildDiagnostic(
                throwable::class.simpleName ?: "unexpected",
                throwable.message,
            ),
        )
    }

    private fun isDiskFullThrowable(root: Throwable): Boolean =
        anyInCauseChain(root) { ex ->
            ex is SQLiteFullException ||
                ex.javaClass.simpleName.equals("SQLiteFullException", ignoreCase = true) ||
                ex.message.orEmpty().let { msg ->
                    msg.contains("ENOSPC", ignoreCase = true) ||
                        msg.contains("no space left on device", ignoreCase = true) ||
                        msg.contains("database or disk is full", ignoreCase = true)
                }
        }

    private fun isKeystoreCorruptionThrowable(root: Throwable): Boolean =
        anyInCauseChain(root) { ex ->
            ex is KeyStoreException ||
                ex is AEADBadTagException ||
                ex is GeneralSecurityException ||
                ex.javaClass.simpleName.equals("KeyPermanentlyInvalidatedException", ignoreCase = true)
        }

    private fun anyInCauseChain(root: Throwable, predicate: (Throwable) -> Boolean): Boolean {
        var current: Throwable? = root
        var depth = 0
        while (current != null && depth < 12) {
            if (predicate(current)) return true
            current = current.cause
            depth++
        }
        return false
    }

    private fun buildDiagnostic(tag: String, raw: String?): String {
        val cleanRaw = raw?.trim()?.takeIf { it.isNotEmpty() }?.let { FdbLogger.redact(it) }
        return if (cleanRaw == null) tag else "$tag: $cleanRaw"
    }

    private fun pick(locale: ErrorLocale, zh: String, en: String): String =
        when (locale) {
            ErrorLocale.ZH -> zh
            ErrorLocale.EN -> en
        }
}
