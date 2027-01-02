import FDBCore
import SwiftUI
import ToneUI

/// Action callbacks dispatched by interactive L1 Tone IR blocks.
public struct ToneIRCallbacks: Sendable {
    public let onAction: @Sendable (_ actionURI: String, _ params: [String: String]) -> Void
    public let onEmit: @Sendable (_ blockID: String, _ emitEvent: String, _ payload: [String: String], _ requiresApproval: Bool, _ approvalID: String?) -> Void
    public let onApprove: @Sendable (_ blockID: String, _ actionURI: String?, _ note: String?) -> Void
    public let onReject: @Sendable (_ blockID: String, _ actionURI: String?, _ note: String?) -> Void
    public let onExport: @Sendable (_ blockID: String, _ format: String, _ paperSize: String) -> Void
    public let onExportWithAction: @Sendable (_ blockID: String, _ actionURI: String?, _ format: String, _ paperSize: String) -> Void
    public let onFormSubmit: @Sendable (_ blockID: String, _ actionURI: String?, _ values: [String: String]) -> Void
    public let onFilterChange: @Sendable (_ blockID: String, _ activeFilters: [String: String]) -> Void
    public let onOpenDeepLink: @Sendable (_ uri: String) -> Void
    public let onOpenExternalURL: @Sendable (_ url: String) -> Void

    public let hasActionHandler: Bool
    public let hasEmitHandler: Bool
    public let hasApproveHandler: Bool
    public let hasRejectHandler: Bool
    public let hasExportHandler: Bool
    public let hasFormSubmitHandler: Bool

    public init(
        onAction: (@Sendable (_ actionURI: String, _ params: [String: String]) -> Void)? = nil,
        onEmit: (@Sendable (_ blockID: String, _ emitEvent: String, _ payload: [String: String], _ requiresApproval: Bool, _ approvalID: String?) -> Void)? = nil,
        onApprove: (@Sendable (_ blockID: String, _ actionURI: String?, _ note: String?) -> Void)? = nil,
        onReject: (@Sendable (_ blockID: String, _ actionURI: String?, _ note: String?) -> Void)? = nil,
        onExport: (@Sendable (_ blockID: String, _ format: String, _ paperSize: String) -> Void)? = nil,
        onExportWithAction: (@Sendable (_ blockID: String, _ actionURI: String?, _ format: String, _ paperSize: String) -> Void)? = nil,
        onFormSubmit: (@Sendable (_ blockID: String, _ actionURI: String?, _ values: [String: String]) -> Void)? = nil,
        onFilterChange: (@Sendable (_ blockID: String, _ activeFilters: [String: String]) -> Void)? = nil,
        onOpenDeepLink: (@Sendable (_ uri: String) -> Void)? = nil,
        onOpenExternalURL: (@Sendable (_ url: String) -> Void)? = nil
    ) {
        self.hasActionHandler = onAction != nil
        self.hasEmitHandler = onEmit != nil
        self.hasApproveHandler = onApprove != nil
        self.hasRejectHandler = onReject != nil
        self.hasExportHandler = (onExportWithAction != nil) || (onExport != nil)
        self.hasFormSubmitHandler = onFormSubmit != nil

        self.onAction = onAction ?? { _, _ in }
        self.onEmit = onEmit ?? { _, _, _, _, _ in }
        self.onApprove = onApprove ?? { _, _, _ in }
        self.onReject = onReject ?? { _, _, _ in }
        self.onExport = onExport ?? { blockID, format, paperSize in
            onExportWithAction?(blockID, nil, format, paperSize)
        }
        self.onExportWithAction = onExportWithAction ?? { blockID, _, format, paperSize in
            onExport?(blockID, format, paperSize)
        }
        self.onFormSubmit = onFormSubmit ?? { _, _, _ in }
        self.onFilterChange = onFilterChange ?? { _, _ in }
        self.onOpenDeepLink = onOpenDeepLink ?? { _ in }
        self.onOpenExternalURL = onOpenExternalURL ?? { _ in }
    }
}

/// Bridges `FDBCore.BrandPalette` into `ToneUI.ToneBrandOverride` while keeping `ToneUI`
/// 100% free of `FDBCore` imports.
public extension BrandPalette {
    func toToneBrandOverride() -> ToneBrandOverride {
        ToneBrandOverride(
            canvasLight: canvasLight,
            canvasDark: canvasDark,
            surfaceLight: surfaceLight,
            surfaceDark: surfaceDark,
            borderLight: borderLight,
            borderDark: borderDark,
            accentColor: accentColor,
            accentColorDark: accentColorDark,
            inkMutedLight: inkMutedLight,
            inkMutedDark: inkMutedDark
        )
    }
}

/// Bridges `FDBCore.HumanError` into `ToneUI.ToneErrorUiModel`.
public extension HumanError {
    func toToneErrorUiModel(locale: ErrorLocale = .zh) -> ToneErrorUiModel {
        ToneErrorUiModel(
            title: title,
            message: message,
            actionLabel: Self.recoveryLabel(for: recoveryAction, locale: locale),
            diagnostic: diagnostic,
            fieldErrors: fieldErrors.map {
                ToneFieldErrorItem(field: $0.field, label: $0.label, message: $0.message)
            }
        )
    }

    private static func recoveryLabel(for action: ErrorRecoveryAction, locale: ErrorLocale) -> String {
        switch action {
        case .retry:
            return locale == .zh ? "重新加载" : "Try again"
        case .signInAgain:
            return locale == .zh ? "重新登录" : "Sign in again"
        case .checkNetwork:
            return locale == .zh ? "检查网络并重试" : "Retry connection"
        case .trustCertificate:
            return locale == .zh ? "核对证书" : "Review certificate"
        case .upgradeApp:
            return locale == .zh ? "前往更新" : "Update app"
        case .contactAdmin:
            return locale == .zh ? "联系管理员" : "Contact admin"
        case .fixInput:
            return locale == .zh ? "返回修改" : "Review input"
        case .dismiss:
            return locale == .zh ? "知道了" : "Dismiss"
        }
    }
}

/// Convenience wrapper rendering a `FDBCore.HumanError` using `ToneUI.ToneErrorView`.
public struct ToneHumanErrorView: View {
    private let error: HumanError
    private let locale: ErrorLocale
    private let onAction: (() -> Void)?

    public init(
        error: HumanError,
        locale: ErrorLocale = .zh,
        onAction: (() -> Void)? = nil
    ) {
        self.error = error
        self.locale = locale
        self.onAction = onAction
    }

    public var body: some View {
        ToneErrorView(
            model: error.toToneErrorUiModel(locale: locale),
            diagnosticTitle: locale == .zh ? "查看技术详情" : "Technical details",
            onAction: onAction
        )
    }
}
