import FDBCore
import SwiftUI
import ToneIR
import ToneUI
#if canImport(SafariServices) && os(iOS)
import SafariServices
import UIKit
#endif

struct RestoringCanvasView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        theme.colors.bg.color(for: colorScheme)
            .ignoresSafeArea()
    }
}

#if canImport(SafariServices) && os(iOS)
struct ExternalWebContainerView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let config = SFSafariViewController.Configuration()
        config.entersReaderIfAvailable = false
        config.barCollapsingEnabled = true
        let controller = SFSafariViewController(url: url, configuration: config)
        controller.dismissButtonStyle = .close
        return controller
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}
#else
struct ExternalWebContainerView: View {
    let url: URL
    var body: some View {
        Text(url.absoluteString)
    }
}
#endif

struct VersionHardBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let workspaceName: String
    let clientVersion: String
    let requiredVersion: String
    let onSwitchWorkspace: () -> Void
    let onSignOut: () -> Void

    var body: some View {
        VStack(spacing: ToneTokens.Spacing.space6) {
            Spacer()
            ToneCard(elevation: .elevated) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    ToneBadge("需要更新版本", tone: .warning)

                    Text("请升级 FDBase 后继续访问「\(workspaceName)」")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    Text("当前应用版本（v\(clientVersion)）低于此工作区要求的兼容标准（\(requiredVersion)）。升级应用后即可恢复连接，您也可以先切换至其他工作区。")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                    VStack(spacing: ToneTokens.Spacing.space2) {
                        ToneButton(
                            "连接或切换其他工作区",
                            variant: .primary,
                            fullWidth: true,
                            accessibilityIdentifier: "skew_switch_workspace_btn",
                            action: onSwitchWorkspace
                        )

                        ToneButton(
                            "退出当前工作区",
                            variant: .secondary,
                            fullWidth: true,
                            accessibilityIdentifier: "skew_logout_btn",
                            action: onSignOut
                        )
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space5)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
    }
}

struct CrashRecoverySheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let report: PendingCrashReport
    let isSending: Bool
    let error: HumanError?
    let onSend: (String?) -> Void
    let onDiscard: () -> Void
    let onSnooze: () -> Void

    @State private var userNote: String = ""

    var body: some View {
        ToneSheet(title: "上次意外退出，帮我们修复它", onClose: onSnooze) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    Text("应用已自动移除所有凭据、令牌与个人路径信息。您可以补充当时正在执行的操作，或展开预览完整脱敏报告。")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                    if let error {
                        ToneHumanErrorView(error: error)
                    }

                    ToneTextField(
                        label: "补充说明（可选）",
                        placeholder: "例如：打开审批详情时意外退出",
                        text: $userNote,
                        isMultiline: true,
                        accessibilityIdentifier: "crash_recovery_note"
                    )

                    ToneL2Disclosure(
                        title: "预览脱敏诊断报告",
                        copyPayload: report.redactedPayloadJSON,
                        copyLabel: "复制脱敏报告"
                    ) {
                        Text(report.redactedPayloadJSON)
                            .toneFont(.code, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    VStack(spacing: ToneTokens.Spacing.space2) {
                        ToneButton(
                            "发送报告",
                            variant: .primary,
                            isLoading: isSending,
                            fullWidth: true,
                            accessibilityIdentifier: "crash_recovery_send_btn"
                        ) {
                            onSend(userNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : userNote)
                        }

                        ToneButton(
                            "忽略",
                            variant: .secondary,
                            isDisabled: isSending,
                            fullWidth: true,
                            accessibilityIdentifier: "crash_recovery_discard_btn"
                        ) {
                            onDiscard()
                        }
                    }
                }
            }
        }
    }
}

extension View {
    @ViewBuilder
    func hidePlatformNavigationBar() -> some View {
        #if os(iOS)
        toolbarVisibility(.hidden, for: .navigationBar)
        #else
        self
        #endif
    }
}
