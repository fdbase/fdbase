import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Onboarding flow supporting Bonjour LAN discovery, VisionKit QR pairing,
/// version skew gate, password login, enterprise OIDC, two-step anti-CSRF `fdb://pair` confirmation,
/// and QR-verified TOFU / certificate fingerprint rotation.
public struct OnboardingRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: OnboardingViewModel?
    private let canNavigateBack: Bool
    private let onNavigateBack: (() -> Void)?

    public init(
        viewModel: OnboardingViewModel? = nil,
        canNavigateBack: Bool = false,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.canNavigateBack = canNavigateBack
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        if let viewModel {
            OnboardingContentView(
                viewModel: viewModel,
                canNavigateBack: canNavigateBack,
                onNavigateBack: onNavigateBack
            )
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "连接工作区")
                Spacer()
                ToneEmptyState(
                    systemImage: "server.rack",
                    title: "欢迎使用 FDBase",
                    message: "请通过主应用入口连接您的团队工作区。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct OnboardingContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable var viewModel: OnboardingViewModel
    let canNavigateBack: Bool
    let onNavigateBack: (() -> Void)?

    @State private var presentedSheet: OnboardingSheet?
    @State private var lastPresentedSheetID: String?
    @State private var isDismissingSheet: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: canNavigateBack ? "添加工作区" : "连接工作区",
                leading: {
                    if canNavigateBack, let onNavigateBack {
                        ToneIconButton(
                            systemImage: "chevron.left",
                            accessibilityLabel: "返回",
                            action: onNavigateBack
                        )
                        .accessibilityIdentifier("onboarding_back_btn")
                    }
                },
                trailing: {
                    if !viewModel.isHardBlocked {
                        ToneIconButton(
                            systemImage: "qrcode.viewfinder",
                            accessibilityLabel: "扫码连接工作区"
                        ) {
                            viewModel.openQRScanner()
                        }
                        .accessibilityIdentifier("onboarding_qr_header_btn")
                    }
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
                    if let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            let shouldRetry = error.isRetryable
                                || error.recoveryAction == .retry
                                || error.recoveryAction == .checkNetwork
                            if shouldRetry {
                                Task { await viewModel.retryLastFailedAction() }
                            } else {
                                viewModel.clearError()
                            }
                        }
                    }

                    serverAddressSection

                    if let skew = viewModel.versionSkew {
                        versionSkewBanner(skew)
                    }

                    if let capabilities = viewModel.capabilities, !viewModel.isHardBlocked {
                        if capabilities.setupRequired {
                            ToneInlineBanner(
                                title: "工作区尚未完成初始化",
                                message: "请联系团队管理员在桌面端或网页端完成首次初始化设置后再登录。",
                                tone: .warning
                            )
                        } else {
                            authenticationSection(capabilities: capabilities)
                        }
                    }

                    if !viewModel.isHardBlocked {
                        pairCodeSection
                    }

                    diagnosticsConsentSection
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space5)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .onAppear {
            if canNavigateBack && viewModel.authenticatedProfile != nil {
                viewModel.resetForNewServer()
            }
            viewModel.startLANDiscovery()
            syncPresentedSheet(desired: viewModel.activeSheet)
        }
        .onDisappear {
            viewModel.stopLANDiscovery()
        }
        .onChange(of: viewModel.activeSheet) { _, desired in
            syncPresentedSheet(desired: desired)
        }
        .sheet(item: $presentedSheet, onDismiss: handleSheetDismissed) { sheet in
            switch sheet {
            case .qrScanner:
                PairQRScannerSheet(
                    error: viewModel.qrScannerError,
                    isProcessing: viewModel.isPreviewingPair,
                    onClearError: {
                        viewModel.clearQRScannerError()
                    },
                    onScannedPayload: { payload in
                        Task { await viewModel.handleScannedQRPayload(payload) }
                    },
                    onClose: {
                        viewModel.dismissQRScanner()
                    }
                )
                .presentationDetents([.large])

            case let .pairConfirmation(confirmation):
                PairConfirmationSheet(
                    confirmation: viewModel.pairConfirmation ?? confirmation,
                    onConfirm: {
                        Task { await viewModel.confirmPairRedeem() }
                    },
                    onCancel: {
                        viewModel.cancelPairConfirmation()
                    }
                )
                .presentationDetents([.medium, .large])

            case let .untrustedCertificate(prompt):
                CertificateTrustSheet(
                    prompt: viewModel.untrustedCertificate ?? prompt,
                    onTrust: {
                        Task { await viewModel.confirmTrustCertificate() }
                    },
                    onCancel: {
                        viewModel.dismissTrustCertificate()
                    }
                )
                .presentationDetents([.medium, .large])
            }
        }
    }

    private func syncPresentedSheet(desired: OnboardingSheet?) {
        if let current = presentedSheet {
            if let desired {
                if current.id == desired.id {
                    presentedSheet = desired
                } else {
                    isDismissingSheet = true
                    presentedSheet = nil
                }
            } else {
                isDismissingSheet = true
                presentedSheet = nil
            }
        } else if !isDismissingSheet, let desired {
            lastPresentedSheetID = desired.id
            presentedSheet = desired
        }
    }

    private func handleSheetDismissed() {
        if let dismissedID = lastPresentedSheetID {
            viewModel.dismissActiveSheet(matchingID: dismissedID)
        }
        lastPresentedSheetID = nil
        isDismissingSheet = false
        guard viewModel.activeSheet != nil else { return }
        Task { @MainActor in
            guard presentedSheet == nil, !isDismissingSheet, let pending = viewModel.activeSheet else { return }
            lastPresentedSheetID = pending.id
            presentedSheet = pending
        }
    }

    private var serverAddressSection: some View {
        let hasProbed = viewModel.capabilities != nil && !viewModel.isHardBlocked

        return ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    Text("工作区地址")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    Text("输入团队提供的工作区网址、选择局域网服务或扫码快速连接。")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }

                if !viewModel.discoveredLANWorkspaces.isEmpty {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                        Text("附近发现的工作区")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                        ForEach(viewModel.discoveredLANWorkspaces) { workspace in
                            Button {
                                Task { await viewModel.selectDiscoveredWorkspace(workspace) }
                            } label: {
                                HStack(spacing: ToneTokens.Spacing.space3) {
                                    Image(systemName: "wifi")
                                        .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        .accessibilityHidden(true)

                                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                                        Text(workspace.displayName)
                                            .toneFont(.sm, weight: .semibold)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            .lineLimit(1)
                                        Text(workspace.hostLabel)
                                            .toneFont(.xs, weight: .regular)
                                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                            .lineLimit(1)
                                    }

                                    Spacer()

                                    Image(systemName: "arrow.right.circle")
                                        .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .regular))
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                }
                                .padding(.horizontal, ToneTokens.Spacing.space3)
                                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                                .background(theme.colors.bgSubtle.color(for: colorScheme))
                                .toneClipped(.md)
                                .toneBorder(
                                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                                    radius: ToneTokens.Radii.md,
                                    lineWidth: 1.0
                                )
                            }
                            .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                        }
                    }
                }

                ToneTextField(
                    label: "服务器网址",
                    placeholder: "https://workspace.example.com",
                    text: $viewModel.serverURLInput,
                    accessibilityIdentifier: "onboarding_server_url"
                )
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.URL)
                #endif

                ToneButton(
                    hasProbed ? "重新检测工作区" : "连接工作区",
                    variant: hasProbed ? .secondary : .primary,
                    isLoading: viewModel.isProbing,
                    fullWidth: true,
                    accessibilityIdentifier: "onboarding_connect_btn"
                ) {
                    Task { await viewModel.probeServer() }
                }
            }
        }
    }

    @ViewBuilder
    private func versionSkewBanner(_ skew: VersionSkewState) -> some View {
        switch skew {
        case .compatible:
            EmptyView()
        case let .warn(_, recommendedMinVersion):
            if !viewModel.skewWarningDismissed {
                ToneInlineBanner(
                    title: "建议升级应用版本",
                    message: "当前工作区建议升级至 \(recommendedMinVersion) 或更高版本，以获得完整体验。",
                    tone: .neutral,
                    actionTitle: "知道了"
                ) {
                    viewModel.dismissSkewWarning()
                }
            }
        case let .hardBlock(_, hardBlockBelow):
            ToneInlineBanner(
                title: "请升级应用后再继续",
                message: "当前应用版本低于工作区最低要求（\(hardBlockBelow)），请更新后重新连接。",
                tone: .danger
            )
        }
    }

    private func authenticationSection(capabilities: ServerCapabilities) -> some View {
        let showsPassword = capabilities.passwordLoginEnabled
        let showsOIDC = capabilities.oidcEnabled && !viewModel.oidcProviders.isEmpty

        return ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                Text("验证身份")
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                if !showsPassword && !showsOIDC {
                    ToneInlineBanner(
                        title: "当前工作区未开启账号密码或企业单点登录",
                        message: "请使用下方的扫码或一次性配对码连接此工作区，或联系工作区管理员调整登录方式。",
                        tone: .neutral
                    )
                }

                if showsPassword {
                    ToneTextField(
                        label: "账号",
                        placeholder: "请输入账号或邮箱",
                        text: $viewModel.usernameInput,
                        accessibilityIdentifier: "onboarding_username"
                    )
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif

                    ToneTextField(
                        label: "密码",
                        placeholder: "请输入密码",
                        text: $viewModel.passwordInput,
                        isSecure: true,
                        accessibilityIdentifier: "onboarding_password"
                    )

                    ToneButton(
                        "登录工作区",
                        variant: .primary,
                        isLoading: viewModel.isAuthenticating,
                        fullWidth: true,
                        accessibilityIdentifier: "onboarding_login_btn"
                    ) {
                        Task { await viewModel.submitPasswordLogin() }
                    }
                }

                if showsOIDC {
                    if showsPassword {
                        ToneDivider(subtle: true)
                    }

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                        Text("企业单点登录")
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                        ForEach(Array(viewModel.oidcProviders.enumerated()), id: \.element.id) { index, provider in
                            let buttonVariant: ToneButtonVariant = (!showsPassword && index == 0)
                                ? .primary
                                : .secondary
                            ToneButton(
                                "使用 \(provider.displayName) 登录",
                                systemImage: "person.badge.key",
                                variant: buttonVariant,
                                isLoading: viewModel.isAuthenticating,
                                fullWidth: true
                            ) {
                                Task { await viewModel.startOIDCLogin(provider: provider) }
                            }
                        }
                    }
                }
            }
        }
    }

    private var pairCodeSection: some View {
        ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text("扫码或使用配对码快速连接")
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Spacer()
                }

                Text("扫描电脑端显示的配对二维码，或输入一次性配对码与完整配对链接，核对工作区信息后即可安全连接。")
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                ToneButton(
                    "扫描配对二维码",
                    systemImage: "qrcode.viewfinder",
                    variant: .secondary,
                    isLoading: viewModel.isPreviewingPair && viewModel.isPresentingQRScanner,
                    fullWidth: true,
                    accessibilityIdentifier: "onboarding_scan_qr_btn"
                ) {
                    viewModel.openQRScanner()
                }

                ToneDivider(subtle: true)

                ToneTextField(
                    label: "一次性配对码或配对链接",
                    placeholder: "输入配对码或粘贴配对链接",
                    text: $viewModel.pairCodeInput,
                    accessibilityIdentifier: "onboarding_pair_code_input"
                )
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif

                ToneButton(
                    "核对配对信息",
                    variant: .secondary,
                    isLoading: viewModel.isPreviewingPair,
                    fullWidth: true,
                    accessibilityIdentifier: "onboarding_preview_pair_btn"
                ) {
                    Task { await viewModel.previewPairCode() }
                }
            }
        }
    }

    private var diagnosticsConsentSection: some View {
        ToneCard {
            Button {
                let nextValue = !viewModel.diagnosticsConsentEnabled
                Task { await viewModel.setDiagnosticsConsentEnabled(nextValue) }
            } label: {
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                    Image(systemName: viewModel.diagnosticsConsentEnabled ? "checkmark.square.fill" : "square")
                        .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                        .foregroundStyle(
                            viewModel.diagnosticsConsentEnabled
                                ? theme.colors.primary.color(for: colorScheme)
                                : theme.colors.borderControl.color(for: colorScheme)
                        )
                        .padding(.top, ToneTokens.Spacing.space0_5)

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        Text("发送匿名崩溃报告与基础遥测（可随时在设置中关闭）")
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .multilineTextAlignment(.leading)

                        Text("仅包含脱敏后的稳定性诊断与匿名版本信息，不包含任何业务数据或账号凭据。")
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .multilineTextAlignment(.leading)
                    }

                    Spacer(minLength: 0)
                }
                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("发送匿名崩溃报告与基础遥测")
            .accessibilityValue(viewModel.diagnosticsConsentEnabled ? "已勾选" : "未勾选")
            .accessibilityIdentifier("onboarding_diagnostics_consent")
        }
    }
}

private struct PairConfirmationSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let confirmation: PairConfirmationState
    let onConfirm: () -> Void
    let onCancel: () -> Void

    var body: some View {
        ToneSheet(title: "确认连接工作区", onClose: onCancel) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    Text("请确认以下信息与电脑端显示一致后再连接。")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                        detailRow(title: "工作区", value: confirmation.preview.orgName, monospaced: false)
                        ToneDivider(subtle: true)
                        detailRow(title: "成员", value: confirmation.preview.displayName, monospaced: false)
                        ToneDivider(subtle: true)
                        detailRow(title: "有效期至", value: formattedExpiry, monospaced: true)
                    }
                    .padding(ToneTokens.Spacing.space4)
                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)

                    VStack(spacing: ToneTokens.Spacing.space2) {
                        ToneButton(
                            "确认连接",
                            variant: .primary,
                            isLoading: confirmation.isRedeeming,
                            fullWidth: true,
                            accessibilityIdentifier: "pair_confirm_btn"
                        ) {
                            onConfirm()
                        }

                        ToneButton(
                            "取消",
                            variant: .secondary,
                            isDisabled: confirmation.isRedeeming,
                            fullWidth: true,
                            accessibilityIdentifier: "pair_cancel_btn"
                        ) {
                            onCancel()
                        }
                    }
                }
                .padding(.vertical, ToneTokens.Spacing.space1)
            }
        }
    }

    private var formattedExpiry: String {
        if let date = HumanFormat.parseISO8601(confirmation.preview.expiresAt) {
            return HumanFormat.shortDateTime(date)
        }
        return confirmation.preview.expiresAt
    }

    private func detailRow(title: String, value: String, monospaced: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space3) {
            Text(title)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            Spacer(minLength: ToneTokens.Spacing.space2)
            Text(value)
                .toneFont(.sm, weight: .semibold, monospacedDigits: monospaced)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .multilineTextAlignment(.trailing)
        }
    }
}

private struct CertificateTrustSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let prompt: UntrustedCertificatePrompt
    let onTrust: () -> Void
    let onCancel: () -> Void

    private var isBlockedByQRMismatch: Bool {
        if case .mismatched = prompt.qrFingerprintVerification {
            return true
        }
        return false
    }

    var body: some View {
        ToneSheet(
            title: prompt.isPinMismatch ? "服务器安全指纹已变更" : "核对私有服务器证书",
            onClose: onCancel
        ) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    switch prompt.qrFingerprintVerification {
                    case .matched:
                        ToneInlineBanner(
                            title: "证书安全指纹已与配对二维码核对一致",
                            message: "当前私有服务器的证书指纹与您扫描的工作区配对二维码完全匹配，可安全信任。",
                            tone: .success
                        )

                    case let .mismatched(expected):
                        ToneInlineBanner(
                            title: "服务器证书指纹与配对二维码不一致",
                            message: "当前网络返回的证书与配对二维码记录的指纹不匹配，已阻止连接，请联系管理员核实。",
                            tone: .danger
                        )
                        ToneL2Disclosure(
                            title: "查看配对二维码中的期望指纹",
                            copyPayload: expected,
                            copyLabel: "复制期望指纹"
                        ) {
                            Text(expected)
                                .toneFont(.code, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                    case .none:
                        ToneInlineBanner(
                            title: prompt.isPinMismatch ? "安全指纹与之前记录不一致" : "该工作区使用私有安全证书",
                            message: prompt.isPinMismatch
                                ? "请先向管理员确认服务器是否刚刚更新了证书，确认无误后再信任新指纹。"
                                : "请与团队管理员核对下方证书指纹，确认属于您的私有工作区后再继续。",
                            tone: prompt.isPinMismatch ? .danger : .warning
                        )
                    }

                    ToneL2Disclosure(
                        title: "查看当前服务器证书安全指纹",
                        initiallyExpanded: true,
                        copyPayload: prompt.actualFingerprint,
                        copyLabel: "复制证书指纹"
                    ) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            Text("主机：\(prompt.host)")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            Text("证书主体：\(prompt.subject)")
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            Text(prompt.actualFingerprint)
                                .toneFont(.code, weight: .regular)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                .textSelection(.enabled)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    VStack(spacing: ToneTokens.Spacing.space2) {
                        if !isBlockedByQRMismatch {
                            ToneButton(
                                prompt.isPinMismatch ? "确认信任新指纹" : "信任并继续",
                                variant: .primary,
                                fullWidth: true,
                                accessibilityIdentifier: "cert_trust_btn"
                            ) {
                                onTrust()
                            }
                        }

                        ToneButton(
                            "取消连接",
                            variant: isBlockedByQRMismatch ? .primary : .secondary,
                            fullWidth: true,
                            accessibilityIdentifier: "cert_cancel_btn"
                        ) {
                            onCancel()
                        }
                    }
                }
                .padding(.vertical, ToneTokens.Spacing.space1)
            }
        }
    }
}

#if DEBUG
#Preview("Onboarding · Light") {
    OnboardingRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.light)
}

#Preview("Onboarding · Dark") {
    OnboardingRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.dark)
}
#endif
