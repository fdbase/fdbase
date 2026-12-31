import Foundation

/// Huma 422 field-level validation entry. Uses `AnyJSONValue?` for `value` so numeric,
/// boolean, array, or object rejected values decode cleanly without crashing.
public struct FieldValidationError: Sendable, Codable, Equatable, Hashable {
    public let location: String?
    public let message: String
    public let value: AnyJSONValue?

    public init(
        location: String? = nil,
        message: String,
        value: AnyJSONValue? = nil
    ) {
        self.location = location
        self.message = message
        self.value = value
    }
}

/// RFC 9457 `application/problem+json` envelope with Huma 422 `errors` array.
public struct ProblemDetail: Sendable, Codable, Equatable, Hashable {
    public let type: String?
    public let code: String?
    public let status: Int
    public let title: String?
    public let detail: String?
    public let instance: String?
    public let requestID: String?
    public let errors: [FieldValidationError]

    public init(
        type: String? = nil,
        code: String? = nil,
        status: Int = 500,
        title: String? = nil,
        detail: String? = nil,
        instance: String? = nil,
        requestID: String? = nil,
        errors: [FieldValidationError] = []
    ) {
        self.type = type
        self.code = code
        self.status = status
        self.title = title
        self.detail = detail
        self.instance = instance
        self.requestID = requestID
        self.errors = errors
    }

    enum CodingKeys: String, CodingKey {
        case type
        case code
        case status
        case title
        case detail
        case instance
        case requestID = "request_id"
        case errors
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        type = try container.decodeIfPresent(String.self, forKey: .type)
        code = try container.decodeIfPresent(String.self, forKey: .code)
        status = try container.decodeIfPresent(Int.self, forKey: .status) ?? 500
        title = try container.decodeIfPresent(String.self, forKey: .title)
        detail = try container.decodeIfPresent(String.self, forKey: .detail)
        instance = try container.decodeIfPresent(String.self, forKey: .instance)
        requestID = try container.decodeIfPresent(String.self, forKey: .requestID)
        errors = try container.decodeIfPresent([FieldValidationError].self, forKey: .errors) ?? []
    }
}

public enum FDBAppError: Error, Sendable, Equatable, Hashable {
    case problem(ProblemDetail)
    case httpStatus(Int, rawBody: String? = nil)
    case networkUnavailable(detail: String? = nil)
    case timeout(detail: String? = nil)
    case tlsError(detail: String? = nil)
    case spkiPinMismatch(expected: String?, actual: String?)
    case versionHardBlocked(clientVersion: String, requiredVersion: String)
    case unauthorized(detail: String? = nil)
    case pluginUnavailable(slug: String, detail: String? = nil)
    case decodingFailed(detail: String? = nil)
    case cancelled
    case unexpected(typeName: String, detail: String? = nil)
}

public enum ErrorLocale: String, Sendable, Codable, Equatable, Hashable {
    case zh
    case en
}

public enum ErrorRecoveryAction: String, Sendable, Codable, Equatable, Hashable {
    case retry
    case signInAgain
    case checkNetwork
    case fixInput
    case trustCertificate
    case upgradeApp
    case contactAdmin
    case dismiss
}

public struct HumanFieldError: Sendable, Codable, Equatable, Hashable {
    public let field: String
    public let label: String
    public let message: String

    public init(field: String, label: String, message: String) {
        self.field = field
        self.label = label
        self.message = message
    }
}

/// Calm L0 error representation for end users. Raw status/code/request_id/error detail
/// is strictly isolated in `diagnostic` for opt-in L2 disclosure panels.
public struct HumanError: Sendable, Codable, Equatable, Hashable {
    public let title: String
    public let message: String
    public let recoveryAction: ErrorRecoveryAction
    public let fieldErrors: [HumanFieldError]
    public let diagnostic: String
    public let isRetryable: Bool

    public init(
        title: String,
        message: String,
        recoveryAction: ErrorRecoveryAction,
        fieldErrors: [HumanFieldError] = [],
        diagnostic: String,
        isRetryable: Bool = false
    ) {
        self.title = title
        self.message = message
        self.recoveryAction = recoveryAction
        self.fieldErrors = fieldErrors
        self.diagnostic = diagnostic
        self.isRetryable = isRetryable
    }

    public static func present(
        _ error: FDBAppError,
        locale: ErrorLocale = .zh
    ) -> HumanError {
        HumanErrorPresenter.present(error, locale: locale)
    }

    public static func present(
        anyError error: any Error,
        locale: ErrorLocale = .zh
    ) -> HumanError {
        HumanErrorPresenter.present(anyError: error, locale: locale)
    }
}

public enum HumanErrorPresenter: Sendable {
    public static func present(
        _ error: FDBAppError,
        locale: ErrorLocale = .zh
    ) -> HumanError {
        switch error {
        case let .problem(problem):
            return presentProblem(problem, locale: locale)

        case let .httpStatus(status, rawBody):
            return presentHTTPStatus(status, rawBody: rawBody, locale: locale)

        case let .networkUnavailable(detail):
            return HumanError(
                title: pick(locale, zh: "当前无法连接网络", en: "Unable to reach the server"),
                message: pick(
                    locale,
                    zh: "请检查网络连接或稍后重试。",
                    en: "Check your internet connection and try again."
                ),
                recoveryAction: .checkNetwork,
                diagnostic: buildDiagnostic(tag: "network_unavailable", raw: detail),
                isRetryable: true
            )

        case let .timeout(detail):
            return HumanError(
                title: pick(locale, zh: "服务器响应较慢", en: "The server took too long to respond"),
                message: pick(
                    locale,
                    zh: "请求超时，请稍后再试。",
                    en: "Your request timed out. Please try again in a moment."
                ),
                recoveryAction: .retry,
                diagnostic: buildDiagnostic(tag: "timeout", raw: detail),
                isRetryable: true
            )

        case let .tlsError(detail):
            return HumanError(
                title: pick(locale, zh: "安全连接未通过校验", en: "Secure connection could not be verified"),
                message: pick(
                    locale,
                    zh: "无法确认该服务器的安全证书，请核对地址或联系管理员。",
                    en: "We could not verify this server's security certificate. Check the address or contact your administrator."
                ),
                recoveryAction: .trustCertificate,
                diagnostic: buildDiagnostic(tag: "tls_error", raw: detail),
                isRetryable: false
            )

        case let .spkiPinMismatch(expected, actual):
            return HumanError(
                title: pick(locale, zh: "服务器安全指纹已变更", en: "Server security fingerprint changed"),
                message: pick(
                    locale,
                    zh: "为保护账号安全，已暂停连接。请与管理员核实后再重新确认信任。",
                    en: "Connection paused to protect your account. Verify the change with your administrator before trusting again."
                ),
                recoveryAction: .trustCertificate,
                diagnostic: buildDiagnostic(
                    tag: "pin_mismatch",
                    raw: "expected=\(expected ?? "") actual=\(actual ?? "")"
                ),
                isRetryable: false
            )

        case let .versionHardBlocked(clientVersion, requiredVersion):
            return HumanError(
                title: pick(locale, zh: "请升级应用后再继续", en: "Update required to continue"),
                message: pick(
                    locale,
                    zh: "当前版本过旧，无法与此工作区兼容。请更新到最新版本。",
                    en: "This app version is no longer compatible with your workspace. Please update to the latest version."
                ),
                recoveryAction: .upgradeApp,
                diagnostic: buildDiagnostic(
                    tag: "version_hard_block",
                    raw: "client=\(clientVersion) required=\(requiredVersion)"
                ),
                isRetryable: false
            )

        case let .unauthorized(detail):
            return HumanError(
                title: pick(locale, zh: "登录状态已失效", en: "Your session has expired"),
                message: pick(
                    locale,
                    zh: "为保障数据安全，请重新登录该工作区。",
                    en: "Please sign in again to continue using this workspace."
                ),
                recoveryAction: .signInAgain,
                diagnostic: buildDiagnostic(tag: "unauthorized", raw: detail),
                isRetryable: false
            )

        case let .pluginUnavailable(slug, detail):
            return HumanError(
                title: pick(locale, zh: "该功能模块未启用", en: "Module not enabled"),
                message: pick(
                    locale,
                    zh: "当前工作区尚未安装此扩展插件，请联系管理员启用。",
                    en: "This workspace plugin is not installed on the server. Contact your administrator to enable it."
                ),
                recoveryAction: .contactAdmin,
                diagnostic: buildDiagnostic(
                    tag: "plugin_unavailable",
                    raw: "slug=\(slug)" + (detail.map { " | \($0)" } ?? "")
                ),
                isRetryable: false
            )

        case let .decodingFailed(detail):
            return HumanError(
                title: pick(locale, zh: "数据格式暂未识别", en: "Unable to read server response"),
                message: pick(
                    locale,
                    zh: "请稍后重试；如服务端刚升级，请更新应用版本。",
                    en: "Please try again. If your server was recently upgraded, update the app."
                ),
                recoveryAction: .retry,
                diagnostic: buildDiagnostic(tag: "decoding_failed", raw: detail),
                isRetryable: true
            )

        case .cancelled:
            return HumanError(
                title: pick(locale, zh: "操作已取消", en: "Action cancelled"),
                message: pick(
                    locale,
                    zh: "已停止当前操作。",
                    en: "The current action was stopped."
                ),
                recoveryAction: .dismiss,
                diagnostic: "cancelled",
                isRetryable: false
            )

        case let .unexpected(typeName, detail):
            return HumanError(
                title: pick(locale, zh: "操作暂时未能完成", en: "Something didn't go through"),
                message: pick(
                    locale,
                    zh: "请稍后重试；如果问题持续出现，可将技术详情发给管理员。",
                    en: "Please try again. If this keeps happening, share the technical details with your administrator."
                ),
                recoveryAction: .retry,
                diagnostic: buildDiagnostic(tag: typeName, raw: detail),
                isRetryable: true
            )
        }
    }

    public static func present(
        anyError error: any Error,
        locale: ErrorLocale = .zh
    ) -> HumanError {
        if let appError = error as? FDBAppError {
            return present(appError, locale: locale)
        }
        if error is CancellationError {
            return present(.cancelled, locale: locale)
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cancelled:
                return present(.cancelled, locale: locale)
            case .timedOut:
                return present(.timeout(detail: "URLError(\(urlError.code.rawValue))"), locale: locale)
            case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed:
                return present(.networkUnavailable(detail: "URLError(\(urlError.code.rawValue))"), locale: locale)
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
                 .serverCertificateHasUnknownRoot, .secureConnectionFailed, .clientCertificateRejected:
                return present(.tlsError(detail: "URLError(\(urlError.code.rawValue))"), locale: locale)
            default:
                return present(.networkUnavailable(detail: "URLError(\(urlError.code.rawValue))"), locale: locale)
            }
        }
        if let decodingError = error as? DecodingError {
            return present(.decodingFailed(detail: String(describing: decodingError)), locale: locale)
        }
        let typeName = String(describing: type(of: error))
        return present(
            .unexpected(typeName: typeName, detail: error.localizedDescription),
            locale: locale
        )
    }

    public static func redactDiagnostic(_ raw: String) -> String {
        FDBSensitiveRedactor.redact(raw)
    }

    // MARK: - Private Mapping

    private static func presentProblem(_ problem: ProblemDetail, locale: ErrorLocale) -> HumanError {
        let code = problem.code?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let mappedFields = mapFieldErrors(problem.errors, locale: locale)
        var rawParts: [String] = ["status=\(problem.status)"]
        if let title = ResilientDecode.nonBlank(problem.title) { rawParts.append("title=\(title)") }
        if let detail = ResilientDecode.nonBlank(problem.detail) { rawParts.append("detail=\(detail)") }
        if let requestID = ResilientDecode.nonBlank(problem.requestID) { rawParts.append("request_id=\(requestID)") }
        let diagnostic = buildDiagnostic(
            tag: code ?? "status_\(problem.status)",
            raw: rawParts.joined(separator: " | ")
        )

        switch code {
        case "auth.invalid_credentials", "invalid_credentials":
            return HumanError(
                title: pick(locale, zh: "账号或密码不正确", en: "Incorrect account or password"),
                message: pick(locale, zh: "请核对后重新输入。", en: "Please check your details and try again."),
                recoveryAction: .fixInput,
                fieldErrors: mappedFields,
                diagnostic: diagnostic,
                isRetryable: false
            )

        case "auth.session_expired", "auth.token_expired", "auth.revoked", "unauthorized":
            return HumanError(
                title: pick(locale, zh: "登录状态已失效", en: "Your session has expired"),
                message: pick(
                    locale,
                    zh: "为保障数据安全，请重新登录该工作区。",
                    en: "Please sign in again to continue using this workspace."
                ),
                recoveryAction: .signInAgain,
                diagnostic: diagnostic,
                isRetryable: false
            )

        case "auth.pair_code_expired", "pair_code_expired":
            return HumanError(
                title: pick(locale, zh: "配对码已过期", en: "Pairing code has expired"),
                message: pick(
                    locale,
                    zh: "请在电脑端重新生成配对二维码后再试。",
                    en: "Generate a fresh pairing QR code on desktop or web and try again."
                ),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )

        case "auth.pair_code_invalid", "pair_code_invalid":
            return HumanError(
                title: pick(locale, zh: "配对码无效或已使用", en: "Pairing code is invalid or already used"),
                message: pick(
                    locale,
                    zh: "每个配对码仅可使用一次，请重新生成后再扫码。",
                    en: "Each pairing code can only be used once. Generate a new code and scan again."
                ),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )

        case "approval.already_decided":
            return HumanError(
                title: pick(locale, zh: "该审批已被处理", en: "This approval is already decided"),
                message: pick(
                    locale,
                    zh: "列表已同步最新状态，无需重复操作。",
                    en: "The latest status is already recorded, so no further action is needed."
                ),
                recoveryAction: .dismiss,
                diagnostic: diagnostic,
                isRetryable: false
            )

        case "audio.permission_denied", "microphone_permission_denied":
            return HumanError(
                title: pick(locale, zh: "需要开启麦克风权限", en: "Microphone access required"),
                message: pick(
                    locale,
                    zh: "请在系统设置中允许 FDBase 使用麦克风后再开始录音。",
                    en: "Allow microphone access for FDBase in System Settings before starting a recording."
                ),
                recoveryAction: .fixInput,
                diagnostic: diagnostic,
                isRetryable: false
            )

        case "rate_limited", "too_many_requests":
            return HumanError(
                title: pick(locale, zh: "操作过于频繁", en: "Too many requests"),
                message: pick(locale, zh: "请稍等片刻后再试。", en: "Please wait a moment before trying again."),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )

        case "validation_failed", "unprocessable_entity":
            return HumanError(
                title: pick(locale, zh: "部分填写内容需要调整", en: "Please review the highlighted fields"),
                message: pick(
                    locale,
                    zh: "请根据表单提示修改后再提交。",
                    en: "Update the marked fields and submit again."
                ),
                recoveryAction: .fixInput,
                fieldErrors: mappedFields,
                diagnostic: diagnostic,
                isRetryable: false
            )

        default:
            return presentHTTPStatus(
                problem.status,
                rawBody: problem.detail ?? problem.title,
                locale: locale,
                fieldErrors: mappedFields,
                existingDiagnostic: diagnostic
            )
        }
    }

    private static func presentHTTPStatus(
        _ status: Int,
        rawBody: String?,
        locale: ErrorLocale,
        fieldErrors: [HumanFieldError] = [],
        existingDiagnostic: String? = nil
    ) -> HumanError {
        let diagnostic = existingDiagnostic ?? buildDiagnostic(tag: "status_\(status)", raw: rawBody)
        switch status {
        case 400:
            return HumanError(
                title: pick(locale, zh: "提交的信息有误", en: "Unable to process your request"),
                message: pick(locale, zh: "请检查输入内容后再试。", en: "Check your input and try again."),
                recoveryAction: .fixInput,
                fieldErrors: fieldErrors,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 401:
            return HumanError(
                title: pick(locale, zh: "登录状态已失效", en: "Your session has expired"),
                message: pick(locale, zh: "请重新登录后继续操作。", en: "Please sign in again to continue."),
                recoveryAction: .signInAgain,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 403:
            return HumanError(
                title: pick(locale, zh: "暂无此项操作权限", en: "You don't have permission for this"),
                message: pick(
                    locale,
                    zh: "如需访问，请联系工作区管理员开通权限。",
                    en: "Contact your workspace administrator if you need access."
                ),
                recoveryAction: .contactAdmin,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 404:
            return HumanError(
                title: pick(locale, zh: "内容不存在或已移除", en: "Item not found"),
                message: pick(
                    locale,
                    zh: "该内容可能已被移动、删除或尚未同步。",
                    en: "It may have been moved, deleted, or not synced yet."
                ),
                recoveryAction: .dismiss,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 408:
            return HumanError(
                title: pick(locale, zh: "服务器响应较慢", en: "The server took too long to respond"),
                message: pick(locale, zh: "请求超时，请稍后再试。", en: "Your request timed out. Please try again."),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )
        case 409:
            return HumanError(
                title: pick(locale, zh: "内容状态已更新", en: "This item has changed"),
                message: pick(
                    locale,
                    zh: "数据刚刚被他人修改，请刷新后查看最新状态。",
                    en: "Someone else updated this item. Refresh to see the latest state."
                ),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )
        case 413:
            return HumanError(
                title: pick(locale, zh: "内容体积超出限制", en: "Content is too large"),
                message: pick(
                    locale,
                    zh: "请精简附件或内容后再重新提交。",
                    en: "Reduce the file or message size and try again."
                ),
                recoveryAction: .fixInput,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 422:
            return HumanError(
                title: pick(locale, zh: "部分填写内容需要调整", en: "Please review the highlighted fields"),
                message: pick(
                    locale,
                    zh: "请检查标记的输入项并重新提交。",
                    en: "Check the marked fields and submit again."
                ),
                recoveryAction: .fixInput,
                fieldErrors: fieldErrors,
                diagnostic: diagnostic,
                isRetryable: false
            )
        case 429:
            return HumanError(
                title: pick(locale, zh: "操作过于频繁", en: "Too many requests"),
                message: pick(locale, zh: "请稍等片刻后再试。", en: "Please wait a moment and try again."),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )
        case 500...599:
            return HumanError(
                title: pick(locale, zh: "服务暂时不可用", en: "Service is temporarily unavailable"),
                message: pick(
                    locale,
                    zh: "服务器正在繁忙或维护中，请稍后重试。",
                    en: "The server is busy or under maintenance. Please try again shortly."
                ),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )
        default:
            return HumanError(
                title: pick(locale, zh: "请求未能完成", en: "Request could not be completed"),
                message: pick(locale, zh: "请稍后重试。", en: "Please try again in a moment."),
                recoveryAction: .retry,
                diagnostic: diagnostic,
                isRetryable: true
            )
        }
    }

    private static func mapFieldErrors(
        _ errors: [FieldValidationError],
        locale: ErrorLocale
    ) -> [HumanFieldError] {
        errors.map { err in
            let cleanField = normalizeFieldName(err.location)
            let label = localizedFieldLabel(cleanField, locale: locale)
            let message = humanizeFieldValidationMessage(err.message, locale: locale)
            return HumanFieldError(field: cleanField, label: label, message: message)
        }
    }

    private static func normalizeFieldName(_ location: String?) -> String {
        guard var raw = ResilientDecode.nonBlank(location) else { return "input" }
        for prefix in ["body.", "query.", "path.", "header."] {
            if raw.hasPrefix(prefix) {
                raw = String(raw.dropFirst(prefix.count))
                break
            }
        }
        if let last = raw.split(separator: ".").last {
            let trimmed = String(last).trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return "input"
    }

    private static func localizedFieldLabel(_ field: String, locale: ErrorLocale) -> String {
        switch field.lowercased() {
        case "name", "display_name":
            return pick(locale, zh: "名称", en: "Name")
        case "title":
            return pick(locale, zh: "标题", en: "Title")
        case "username":
            return pick(locale, zh: "账号", en: "Username")
        case "password":
            return pick(locale, zh: "密码", en: "Password")
        case "email":
            return pick(locale, zh: "邮箱", en: "Email")
        case "space_slug", "slug":
            return pick(locale, zh: "空间名称", en: "Space")
        case "code":
            return pick(locale, zh: "配对码", en: "Pairing code")
        case "content", "message":
            return pick(locale, zh: "内容", en: "Message")
        case "note", "reason":
            return pick(locale, zh: "审批备注", en: "Note")
        case "decision":
            return pick(locale, zh: "审批决定", en: "Decision")
        default:
            return pick(locale, zh: "输入项", en: "Field")
        }
    }

    private static func humanizeFieldValidationMessage(_ rawMessage: String, locale: ErrorLocale) -> String {
        let lower = rawMessage.lowercased()
        if lower.contains("required") || lower.contains("missing") {
            return pick(locale, zh: "此项为必填内容", en: "This field is required")
        }
        if lower.contains("email") {
            return pick(locale, zh: "请输入有效的邮箱地址", en: "Enter a valid email address")
        }
        if lower.contains("min") || lower.contains("at least") || lower.contains(">=") {
            return pick(locale, zh: "输入内容过短或小于允许范围", en: "Value is below the minimum allowed")
        }
        if lower.contains("max") || lower.contains("at most") || lower.contains("<=") {
            return pick(locale, zh: "输入内容超出允许范围", en: "Value exceeds the maximum allowed")
        }
        if lower.contains("format") || lower.contains("pattern") || lower.contains("invalid") || lower.contains("expected") {
            return pick(locale, zh: "格式不正确，请重新输入", en: "Format is invalid, please check and re-enter")
        }
        return pick(locale, zh: "请检查此项填写内容", en: "Please check this field")
    }

    private static func buildDiagnostic(tag: String, raw: String?) -> String {
        guard let cleanRaw = ResilientDecode.nonBlank(raw) else { return tag }
        return "\(tag): \(redactDiagnostic(cleanRaw))"
    }

    private static func pick(_ locale: ErrorLocale, zh: String, en: String) -> String {
        locale == .zh ? zh : en
    }
}
