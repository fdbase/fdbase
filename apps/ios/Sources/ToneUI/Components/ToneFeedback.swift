import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Restrained inline notice banner: solid neutral `bgSubtle` paper + `1pt` semantic border.
/// Strictly zero pink/yellow background washes and zero thick left color bars (`P0-05`).
public struct ToneInlineBanner: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let title: String
    private let message: String?
    private let tone: ToneSemanticTone
    private let actionTitle: String?
    private let action: (() -> Void)?

    public init(
        title: String,
        message: String? = nil,
        tone: ToneSemanticTone = .info,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) {
        self.title = title
        self.message = message
        self.tone = tone
        self.actionTitle = actionTitle
        self.action = action
    }

    public var body: some View {
        HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
            Image(systemName: iconName)
                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                .foregroundStyle(accentInkColor)
                .padding(.top, ToneTokens.Spacing.space0_5)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                Text(title)
                    .toneFont(.sm, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                if let message, !message.isEmpty {
                    Text(message)
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }

                if let actionTitle, let action {
                    ToneButton(actionTitle, variant: .secondary, action: action)
                        .padding(.top, ToneTokens.Spacing.space1)
                }
            }

            Spacer(minLength: 0)
        }
        .padding(ToneTokens.Spacing.space4)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(semanticBorderColor, radius: ToneTokens.Radii.md, lineWidth: 1.0)
    }

    private var iconName: String {
        switch tone {
        case .neutral:
            return "info.circle"
        case .success:
            return "checkmark.circle"
        case .warning:
            return "exclamationmark.triangle"
        case .danger:
            return "exclamationmark.octagon"
        case .info:
            return "info.circle"
        case .ai:
            return "sparkles"
        }
    }

    private var accentInkColor: Color {
        switch tone {
        case .neutral:
            return theme.colors.inkSecondary.color(for: colorScheme)
        case .success:
            return theme.colors.successInk.color(for: colorScheme)
        case .warning:
            return theme.colors.warningInk.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerInk.color(for: colorScheme)
        case .info:
            return theme.colors.infoInk.color(for: colorScheme)
        case .ai:
            return theme.colors.aiInk.color(for: colorScheme)
        }
    }

    private var semanticBorderColor: Color {
        switch tone {
        case .neutral:
            return theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
        case .success:
            return theme.colors.successBorder.color(for: colorScheme)
        case .warning:
            return theme.colors.warningBorder.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerBorder.color(for: colorScheme)
        case .info:
            return theme.colors.infoBorder.color(for: colorScheme)
        case .ai:
            return theme.colors.aiBorder.color(for: colorScheme)
        }
    }
}

/// Calm empty-state view with concise explanation and optional single recovery action.
public struct ToneEmptyState: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let systemImage: String
    private let title: String
    private let message: String?
    private let actionTitle: String?
    private let action: (() -> Void)?

    public init(
        systemImage: String = "tray",
        title: String,
        message: String? = nil,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) {
        self.systemImage = systemImage
        self.title = title
        self.message = message
        self.actionTitle = actionTitle
        self.action = action
    }

    public var body: some View {
        VStack(spacing: ToneTokens.Spacing.space3) {
            Image(systemName: systemImage)
                .font(.system(size: ToneTokens.TouchTargets.iconXl, weight: .regular))
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                .accessibilityHidden(true)

            Text(title)
                .toneFont(.base, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .multilineTextAlignment(.center)

            if let message, !message.isEmpty {
                Text(message)
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    .multilineTextAlignment(.center)
            }

            if let actionTitle, let action {
                ToneButton(actionTitle, variant: .secondary, action: action)
                    .padding(.top, ToneTokens.Spacing.space1)
            }
        }
        .padding(ToneTokens.Spacing.space6)
        .frame(maxWidth: .infinity)
    }
}

/// Expandable L2 engineering disclosure drawer keeping technical diagnostics, fingerprints,
/// and advanced controls out of calm L0 surfaces (`P0-03`).
public struct ToneL2Disclosure<Content: View>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let title: String
    private let copyPayload: String?
    private let copyLabel: String
    private let content: Content

    @State private var isExpanded: Bool
    @State private var didCopy: Bool = false
    @State private var copyResetTask: Task<Void, Never>?

    public init(
        title: String,
        initiallyExpanded: Bool = false,
        copyPayload: String? = nil,
        copyLabel: String = "复制详情",
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self._isExpanded = State(initialValue: initiallyExpanded)
        self.copyPayload = copyPayload
        self.copyLabel = copyLabel
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                ToneMotion.withToneAnimation(.fluid, reduceMotion: reduceMotion) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(title)
                        .toneFont(.sm, weight: .medium)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    Spacer(minLength: ToneTokens.Spacing.space2)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
                .padding(.horizontal, ToneTokens.Spacing.space3)
                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(isExpanded ? "已展开" : "已折叠")
            .accessibilityHint("双击展开或收起技术详情")

            if isExpanded {
                ToneDivider(subtle: true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    content

                    if let copyPayload, !copyPayload.isEmpty {
                        ToneButton(
                            didCopy ? "已复制" : copyLabel,
                            systemImage: didCopy ? "checkmark" : "doc.on.doc",
                            variant: .secondary
                        ) {
                            copyToClipboard(copyPayload)
                            didCopy = true
                            copyResetTask?.cancel()
                            copyResetTask = Task {
                                try? await Task.sleep(for: .seconds(2))
                                if !Task.isCancelled {
                                    didCopy = false
                                }
                            }
                        }
                    }
                }
                .padding(ToneTokens.Spacing.space3)
            }
        }
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
        .onDisappear {
            copyResetTask?.cancel()
        }
    }

    private func copyToClipboard(_ value: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = value
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
        #endif
    }
}

/// Pure visual field-level error item for `ToneErrorUiModel` (keeps `ToneUI` independent of `FDBCore`).
public struct ToneFieldErrorItem: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let field: String
    public let label: String
    public let message: String

    public init(field: String, label: String, message: String) {
        self.id = "\(field):\(message)"
        self.field = field
        self.label = label
        self.message = message
    }
}

/// Calm L0 error display model consumed by `ToneErrorView`.
public struct ToneErrorUiModel: Sendable, Equatable, Hashable {
    public let title: String
    public let message: String
    public let actionLabel: String?
    public let diagnostic: String?
    public let fieldErrors: [ToneFieldErrorItem]

    public init(
        title: String,
        message: String,
        actionLabel: String? = nil,
        diagnostic: String? = nil,
        fieldErrors: [ToneFieldErrorItem] = []
    ) {
        self.title = title
        self.message = message
        self.actionLabel = actionLabel
        self.diagnostic = diagnostic
        self.fieldErrors = fieldErrors
    }
}

/// Calm L0 error card with optional recovery button and collapsible L2 diagnostic drawer (`P1-10`).
public struct ToneErrorView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let model: ToneErrorUiModel
    private let diagnosticTitle: String
    private let onAction: (() -> Void)?

    public init(
        model: ToneErrorUiModel,
        diagnosticTitle: String = "查看技术详情",
        onAction: (() -> Void)? = nil
    ) {
        self.model = model
        self.diagnosticTitle = diagnosticTitle
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            ToneInlineBanner(
                title: model.title,
                message: model.message,
                tone: .danger,
                actionTitle: onAction == nil ? nil : model.actionLabel,
                action: onAction
            )

            if !model.fieldErrors.isEmpty {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                    ForEach(model.fieldErrors) { item in
                        HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
                            Text(item.label)
                                .toneFont(.xs, weight: .semibold)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            Text(item.message)
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
                        }
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space1)
            }

            if let diagnostic = model.diagnostic,
               !diagnostic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ToneL2Disclosure(title: diagnosticTitle, copyPayload: diagnostic) {
                    Text(diagnostic)
                        .toneFont(.code, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}

/// Solid-first elevated sheet container with `36×4pt` drag handle (`bgElevated`, `P0-04`).
public struct ToneSheet<Content: View>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let title: String?
    private let onClose: (() -> Void)?
    private let content: Content

    public init(
        title: String? = nil,
        onClose: (() -> Void)? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.onClose = onClose
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack {
                Spacer()
                Capsule(style: .continuous)
                    .fill(theme.colors.borderStrong.color(for: colorScheme))
                    .frame(
                        width: ToneTokens.TouchTargets.sheetHandleWidth,
                        height: ToneTokens.TouchTargets.sheetHandleHeight
                    )
                    .accessibilityHidden(true)
                Spacer()
            }
            .padding(.top, ToneTokens.Spacing.space2)

            if title != nil || onClose != nil {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    if let title {
                        Text(title)
                            .toneFont(.lg, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }
                    Spacer()
                    if let onClose {
                        ToneIconButton(
                            systemImage: "xmark",
                            accessibilityLabel: "关闭",
                            action: onClose
                        )
                    }
                }
            }

            content
        }
        .padding(.horizontal, ToneTokens.Spacing.space5)
        .padding(.bottom, ToneTokens.Spacing.space5)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(theme.colors.bgElevated.color(for: colorScheme))
        .toneClipped(.xl)
        .presentationBackground(theme.colors.bgElevated.color(for: colorScheme))
        .presentationDragIndicator(.hidden)
    }
}

/// Calm loading indicator respecting `accessibilityReduceMotion` without `.repeatForever(`.
public struct ToneSpinner: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let tint: Color?
    private let size: CGFloat

    public init(tint: Color? = nil, size: CGFloat = ToneTokens.TouchTargets.iconLg) {
        self.tint = tint
        self.size = size
    }

    public var body: some View {
        let strokeColor = tint ?? theme.colors.inkMuted.color(for: colorScheme)
        let trackColor = strokeColor.opacity(0.22)

        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion)) { context in
            let elapsed = context.date.timeIntervalSinceReferenceDate
            let angleDegrees = reduceMotion
                ? 0.0
                : (elapsed * 360.0).truncatingRemainder(dividingBy: 360.0)

            ZStack {
                Circle()
                    .stroke(trackColor, lineWidth: ToneTokens.TouchTargets.iconStrokePtDp)

                Circle()
                    .trim(from: 0.0, to: 0.28)
                    .stroke(
                        strokeColor,
                        style: StrokeStyle(
                            lineWidth: ToneTokens.TouchTargets.iconStrokePtDp,
                            lineCap: .round
                        )
                    )
                    .rotationEffect(.degrees(angleDegrees))
            }
            .frame(width: size, height: size)
        }
        .accessibilityLabel("加载中")
    }
}

/// Model describing a transient calm Tone UI toast notification with optional 1-tap undo/retry.
public struct ToneToastModel: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let message: String
    public let tone: ToneSemanticTone
    public let actionTitle: String?
    public let durationSeconds: Double

    public init(
        id: String = UUID().uuidString,
        message: String,
        tone: ToneSemanticTone = .neutral,
        actionTitle: String? = nil,
        durationSeconds: Double? = nil
    ) {
        self.id = id
        self.message = message
        self.tone = tone
        self.actionTitle = actionTitle
        self.durationSeconds = durationSeconds ?? (actionTitle == nil ? 3.5 : 5.5)
    }
}

/// Solid-first elevated floating toast (`bgElevated` + `1pt` semantic border, zero glass),
/// enforcing `>= 44pt` action hit target and Reduce Motion fallback (`P0-04` / `P1-10`).
public struct ToneToast: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let model: ToneToastModel
    private let onAction: (() -> Void)?
    private let onDismiss: (() -> Void)?

    public init(
        model: ToneToastModel,
        onAction: (() -> Void)? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        self.model = model
        self.onAction = onAction
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: ToneTokens.Spacing.space3) {
            Image(systemName: iconName)
                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                .foregroundStyle(iconColor)
                .accessibilityHidden(true)

            Text(model.message)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .lineLimit(2)

            Spacer(minLength: ToneTokens.Spacing.space1)

            if let actionTitle = model.actionTitle, let onAction {
                Button {
                    onAction()
                } label: {
                    Text(actionTitle)
                        .toneFont(.sm, weight: .semibold)
                        .foregroundStyle(theme.colors.accentInk.color(for: colorScheme))
                        .padding(.horizontal, ToneTokens.Spacing.space2)
                        .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(actionTitle)
            }

            if let onDismiss {
                ToneIconButton(
                    systemImage: "xmark",
                    accessibilityLabel: "关闭提示",
                    action: onDismiss
                )
            }
        }
        .padding(.leading, ToneTokens.Spacing.space4)
        .padding(.trailing, ToneTokens.Spacing.space2)
        .padding(.vertical, ToneTokens.Spacing.space1)
        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
        .background(theme.colors.bgElevated.color(for: colorScheme))
        .toneClipped(.lg)
        .toneBorder(borderColor, radius: ToneTokens.Radii.lg, lineWidth: 1.0)
        .task(id: model.id) {
            guard model.durationSeconds > 0, let onDismiss else { return }
            try? await Task.sleep(for: .milliseconds(Int(model.durationSeconds * 1000.0)))
            if !Task.isCancelled {
                onDismiss()
            }
        }
    }

    private var iconName: String {
        switch model.tone {
        case .neutral, .info:
            return "info.circle"
        case .success:
            return "checkmark.circle"
        case .warning:
            return "exclamationmark.triangle"
        case .danger:
            return "exclamationmark.octagon"
        case .ai:
            return "sparkles"
        }
    }

    private var iconColor: Color {
        switch model.tone {
        case .neutral:
            return theme.colors.inkSecondary.color(for: colorScheme)
        case .success:
            return theme.colors.successInk.color(for: colorScheme)
        case .warning:
            return theme.colors.warningInk.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerInk.color(for: colorScheme)
        case .info:
            return theme.colors.infoInk.color(for: colorScheme)
        case .ai:
            return theme.colors.aiInk.color(for: colorScheme)
        }
    }

    private var borderColor: Color {
        switch model.tone {
        case .neutral:
            return theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
        case .success:
            return theme.colors.successBorder.color(for: colorScheme)
        case .warning:
            return theme.colors.warningBorder.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerBorder.color(for: colorScheme)
        case .info:
            return theme.colors.infoBorder.color(for: colorScheme)
        case .ai:
            return theme.colors.aiBorder.color(for: colorScheme)
        }
    }
}

/// Reusable calm confirmation sheet for high-consequence or destructive actions (`P0-05` / `P1-10`).
public struct ToneConfirmationSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let title: String
    private let message: String
    private let warningTitle: String?
    private let warningMessage: String?
    private let confirmTitle: String
    private let cancelTitle: String
    private let isDestructive: Bool
    private let isLoading: Bool
    private let onConfirm: () -> Void
    private let onCancel: () -> Void

    public init(
        title: String,
        message: String,
        warningTitle: String? = nil,
        warningMessage: String? = nil,
        confirmTitle: String,
        cancelTitle: String = "取消",
        isDestructive: Bool = true,
        isLoading: Bool = false,
        onConfirm: @escaping () -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.title = title
        self.message = message
        self.warningTitle = warningTitle
        self.warningMessage = warningMessage
        self.confirmTitle = confirmTitle
        self.cancelTitle = cancelTitle
        self.isDestructive = isDestructive
        self.isLoading = isLoading
        self.onConfirm = onConfirm
        self.onCancel = onCancel
    }

    public var body: some View {
        ToneSheet(title: title, onClose: onCancel) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                Text(message)
                    .toneFont(.base, weight: .regular)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                if let warningTitle, !warningTitle.isEmpty {
                    ToneInlineBanner(
                        title: warningTitle,
                        message: warningMessage,
                        tone: .warning
                    )
                }

                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneButton(
                        cancelTitle,
                        variant: .secondary,
                        isDisabled: isLoading,
                        fullWidth: true,
                        accessibilityIdentifier: "confirm_sheet_cancel",
                        action: onCancel
                    )

                    ToneButton(
                        confirmTitle,
                        variant: isDestructive ? .danger : .primary,
                        isLoading: isLoading,
                        fullWidth: true,
                        accessibilityIdentifier: "confirm_sheet_confirm",
                        action: onConfirm
                    )
                }
            }
        }
    }
}

#if DEBUG
private struct ToneFeedbackPreviewShowcase: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                ToneInlineBanner(
                    title: "正在展示离线缓存内容",
                    message: "网络连接恢复后将自动同步待发送队列。",
                    tone: .neutral,
                    actionTitle: "立即刷新"
                ) {}

                ToneToast(
                    model: ToneToastModel(
                        message: "已批准数据库变更申请",
                        tone: .success,
                        actionTitle: "查看"
                    ),
                    onAction: {},
                    onDismiss: {}
                )

                ToneL2Disclosure(title: "查看诊断摘要", initiallyExpanded: true, copyPayload: "app_version=0.1.0") {
                    Text("app_version=0.1.0\napi_version=v1")
                        .toneFont(.code, weight: .regular)
                }

                ToneCard {
                    ToneEmptyState(
                        systemImage: "checkmark.circle",
                        title: "收件箱已清空",
                        message: "当前没有需要您处理的审批事项。"
                    )
                }
            }
            .padding(ToneTokens.Spacing.space4)
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .toneTheme(ToneTheme())
    }
}

#Preview("Tone Feedback · Light") {
    ToneFeedbackPreviewShowcase()
        .preferredColorScheme(.light)
}

#Preview("Tone Feedback · Dark") {
    ToneFeedbackPreviewShowcase()
        .preferredColorScheme(.dark)
}
#endif
