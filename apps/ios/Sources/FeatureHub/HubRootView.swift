import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 personal command hub displaying pending approvals, recent conversations,
/// a single Primary CTA「新建对话」, dynamic `nav.workspace` extension apps, and L1 Tone IR slots.
public struct HubRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: HubViewModel?

    public init(viewModel: HubViewModel? = nil) {
        self.viewModel = viewModel
    }

    public var body: some View {
        if let viewModel {
            HubContentView(viewModel: viewModel)
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "指挥中心")
                Spacer()
                ToneEmptyState(
                    systemImage: "square.grid.2x2",
                    title: "指挥中心已就绪",
                    message: "连接工作区后将在此聚合审批、对话与工作区动态。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct HubContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    @Bindable var viewModel: HubViewModel

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: viewModel.workspaceName.isEmpty ? "指挥中心" : viewModel.workspaceName,
                subtitle: viewModel.userDisplayName.isEmpty ? nil : viewModel.userDisplayName,
                trailing: {
                    ToneIconButton(
                        systemImage: "arrow.clockwise",
                        accessibilityLabel: "刷新指挥中心",
                        isDisabled: viewModel.isLoading
                    ) {
                        Task { await viewModel.refreshManifest() }
                    }
                    .accessibilityIdentifier("hub_refresh_btn")
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
                    if viewModel.isOffline {
                        ToneInlineBanner(
                            title: "当前处于离线模式",
                            message: "正在展示本地缓存内容，恢复连接后可刷新同步最新动态。",
                            tone: .neutral,
                            actionTitle: "重新连接"
                        ) {
                            Task { await viewModel.load() }
                        }
                    }

                    if let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            Task { await viewModel.load() }
                        }
                    }

                    if viewModel.isChatAvailable {
                        // Single Primary CTA in viewport (P0-05)
                        ToneButton(
                            "新建对话",
                            systemImage: "square.and.pencil",
                            variant: .primary,
                            isLoading: viewModel.isCreatingConversation,
                            isDisabled: viewModel.isOffline,
                            fullWidth: true,
                            accessibilityIdentifier: "hub_new_chat_btn"
                        ) {
                            Task { await viewModel.createNewConversation() }
                        }
                    }

                    if viewModel.shouldShowApprovalsCard {
                        pendingApprovalsCard
                    }

                    workspaceModulesSection

                    if !viewModel.extensionApps.isEmpty {
                        extensionAppsSection
                    }

                    if viewModel.isChatAvailable {
                        recentConversationsSection
                    }

                    if !viewModel.nativeWidgets.isEmpty
                        || !viewModel.dynamicWidgets.isEmpty
                        || !viewModel.fallbackCards.isEmpty {
                        workspaceSlotsSection
                            .toneIRDemotePrimaryActions(viewModel.isChatAvailable)
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space5)
            }
            .refreshable {
                await viewModel.refreshManifest()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneIROntologyRuntime(viewModel.ontologyRuntime)
        .task {
            if viewModel.lastSuccessfulLoadEpochMs == nil
                && viewModel.conversations.isEmpty
                && viewModel.spaces.isEmpty
                && viewModel.extensionApps.isEmpty
                && !viewModel.isLoading {
                await viewModel.load()
            } else {
                await viewModel.refreshOnForegroundIfNeeded()
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                Task { await viewModel.refreshOnForegroundIfNeeded() }
            }
        }
        .sheet(item: $viewModel.selectedExtensionApp) { app in
            HubExtensionAppDetailSheet(
                app: app,
                viewModel: viewModel,
                onClose: {
                    viewModel.dismissExtensionApp()
                }
            )
            .presentationDetents([.large])
        }
    }

    private var pendingApprovalsCard: some View {
        Button {
            viewModel.openApprovals()
        } label: {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        Text("待处理审批")
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                        Text("\(viewModel.pendingApprovalsCount)")
                            .toneFont(.display2xl, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    if viewModel.pendingApprovalsCount > 0 {
                        ToneBadge("需处理", tone: .warning)
                    } else {
                        ToneBadge("已清空", tone: .neutral)
                    }

                    Image(systemName: "chevron.right")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
        .accessibilityLabel("待处理审批 \(viewModel.pendingApprovalsCount) 项")
        .accessibilityIdentifier("hub_pending_approvals_card")
    }

    private var workspaceModulesSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            Text("工作区模块")
                .toneFont(.lg, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))

            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
                    GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
                ],
                spacing: ToneTokens.Spacing.space3
            ) {
                workspaceModuleTile(
                    title: "资料库",
                    subtitle: "目录与文档",
                    systemImage: "books.vertical",
                    deepLink: "fdb://kb",
                    accessibilityID: "hub_module_kb"
                )
                workspaceModuleTile(
                    title: "多维表",
                    subtitle: "卡片与表格",
                    systemImage: "tablecells",
                    deepLink: "fdb://tables",
                    accessibilityID: "hub_module_tables"
                )
                workspaceModuleTile(
                    title: "日程",
                    subtitle: "活动与忙闲",
                    systemImage: "calendar",
                    deepLink: "fdb://calendar",
                    accessibilityID: "hub_module_calendar"
                )
                workspaceModuleTile(
                    title: "关联内容",
                    subtitle: "实体与操作",
                    systemImage: "point.3.connected.trianglepath.dotted",
                    deepLink: "fdb://ontology",
                    accessibilityID: "hub_module_ontology"
                )
            }
        }
    }

    private func workspaceModuleTile(
        title: String,
        subtitle: String,
        systemImage: String,
        deepLink: String,
        accessibilityID: String
    ) -> some View {
        Button {
            viewModel.openDeepLink(deepLink)
        } label: {
            ToneCard(padding: ToneTokens.Spacing.space3) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Image(systemName: systemImage)
                        .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)
                        .background(theme.colors.bgSubtle.color(for: colorScheme))
                        .toneClipped(.md)
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                        Text(title)
                            .toneFont(.sm, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .lineLimit(1)
                        Text(subtitle)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
            }
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
        .accessibilityLabel(title)
        .accessibilityIdentifier(accessibilityID)
    }

    private var extensionAppsSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                Text("应用与扩展")
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Spacer(minLength: ToneTokens.Spacing.space2)
                Text("\(viewModel.extensionApps.count) 项")
                    .toneFont(.xs, weight: .medium, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }

            ToneCard(padding: 0) {
                VStack(spacing: 0) {
                    ForEach(Array(viewModel.extensionApps.enumerated()), id: \.element.id) { index, app in
                        if index > 0 {
                            ToneDivider(subtle: true)
                                .padding(.leading, ToneTokens.Spacing.space4)
                        }
                        extensionAppRow(app)
                    }
                }
            }
        }
    }

    private func categoryIconPalette(for tone: ToneSemanticTone) -> (foreground: Color, background: Color) {
        switch tone {
        case .info:
            return (theme.colors.infoInk.color(for: colorScheme), theme.colors.infoSoft.color(for: colorScheme))
        case .success:
            return (theme.colors.successInk.color(for: colorScheme), theme.colors.successSoft.color(for: colorScheme))
        case .warning:
            return (theme.colors.warningInk.color(for: colorScheme), theme.colors.warningSoft.color(for: colorScheme))
        case .danger:
            return (theme.colors.dangerInk.color(for: colorScheme), theme.colors.dangerSoft.color(for: colorScheme))
        case .ai:
            return (theme.colors.aiInk.color(for: colorScheme), theme.colors.aiSoft.color(for: colorScheme))
        case .neutral:
            return (theme.colors.inkSecondary.color(for: colorScheme), theme.colors.bgSubtle.color(for: colorScheme))
        }
    }

    private func extensionAppRow(_ app: HubExtensionAppItem) -> some View {
        let iconColors = categoryIconPalette(for: app.categoryTone)
        return Button {
            viewModel.selectExtensionApp(app)
        } label: {
            HStack(spacing: ToneTokens.Spacing.space3) {
                Image(systemName: app.systemImage)
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    .foregroundStyle(iconColors.foreground)
                    .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)
                    .background(iconColors.background)
                    .toneClipped(.md)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                    Text(app.title)
                        .toneFont(.base, weight: .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)

                    if let subtitle = app.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                if !app.modeBadgeTitle.isEmpty {
                    ToneBadge(app.modeBadgeTitle, tone: .neutral)
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                    .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space3)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("hub_extension_app_\(app.id)")
    }

    private var recentConversationsSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            Text("最近对话")
                .toneFont(.lg, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))

            if viewModel.isLoading && viewModel.conversations.isEmpty {
                ToneCard {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                        Text("正在同步最近对话…")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
            } else if viewModel.conversations.isEmpty {
                ToneCard {
                    ToneEmptyState(
                        systemImage: "bubble.left.and.bubble.right",
                        title: "暂无最近对话",
                        message: "点击上方「新建对话」即可开始向工作区助手提问。"
                    )
                }
            } else {
                ToneCard(padding: 0) {
                    VStack(spacing: 0) {
                        ForEach(Array(viewModel.conversations.enumerated()), id: \.element.id) { index, conv in
                            if index > 0 {
                                ToneDivider(subtle: true)
                                    .padding(.leading, ToneTokens.Spacing.space4)
                            }
                            conversationRow(conv)
                        }
                    }
                }
            }
        }
    }

    private func conversationRow(_ conv: ConversationSummary) -> some View {
        Button {
            viewModel.openConversation(conv.id)
        } label: {
            HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    Text(conv.title.isEmpty ? "未命名对话" : conv.title)
                        .toneFont(.base, weight: .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)

                    if let preview = conv.lastMessagePreview, !preview.isEmpty {
                        Text(preview)
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(2)
                    }
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                VStack(alignment: .trailing, spacing: ToneTokens.Spacing.space1_5) {
                    let timeText = HumanFormat.relativeTime(from: conv.updatedAt)
                    if !timeText.isEmpty {
                        Text(timeText)
                            .toneFont(.xs, weight: .regular, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                    }

                    if conv.unreadCount > 0 {
                        ToneBadge(conv.unreadCount > 99 ? "99+" : "\(conv.unreadCount)", tone: .info)
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space3)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("hub_conv_\(conv.id)")
    }

    private var workspaceSlotsSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
            Text("工作区视图")
                .toneFont(.lg, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))

            ToneIRActionFeedbackBanner(
                isExecuting: viewModel.toneIRActionSession.isExecuting,
                outcome: viewModel.toneIRActionSession.outcome,
                exportedPayload: viewModel.toneIRActionSession.exportedPayload,
                onOpenApproval: { approvalID in
                    viewModel.openApprovalDetail(approvalID)
                },
                onDismiss: {
                    viewModel.toneIRActionSession.clearOutcome()
                }
            )

            hubNativeWidgetsList
            hubDynamicWidgetsList
            hubFallbackCardsList
        }
    }

    private var hubNativeWidgetsList: some View {
        ForEach(viewModel.nativeWidgets) { widget in
            ToneIRDocumentView(
                document: widget.document,
                callbacks: viewModel.makeToneIRCallbacks(expectedExtensionID: widget.slot.extensionID)
            )
        }
    }

    private var hubDynamicWidgetsList: some View {
        ForEach(viewModel.dynamicWidgets) { item in
            DynamicToneIRSlotView(
                controller: viewModel.dynamicController(
                    slot: item.slot,
                    endpointPath: item.endpointPath,
                    fallback: item.fallback,
                    safeEntryURL: item.safeEntryURL
                ),
                onOpenApproval: { approvalID in
                    viewModel.openApprovalDetail(approvalID)
                },
                onOpenExternalURL: { url in
                    viewModel.openExternalURL(url)
                }
            )
        }
    }

    private var hubFallbackCardsList: some View {
        ForEach(viewModel.fallbackCards) { item in
            UIManifestFallbackCard(
                slot: item.slot,
                fallback: item.fallback,
                safeEntryURL: item.safeEntryURL,
                onOpenInBrowser: item.safeEntryURL == nil ? nil : { url in
                    viewModel.openExternalURL(url)
                }
            )
        }
    }
}

private struct HubExtensionAppDetailSheet: View {
    let app: HubExtensionAppItem
    @Bindable var viewModel: HubViewModel
    let onClose: () -> Void

    var body: some View {
        ToneSheet(title: app.title, onClose: onClose) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    ToneIRActionFeedbackBanner(
                        isExecuting: viewModel.toneIRActionSession.isExecuting,
                        outcome: viewModel.toneIRActionSession.outcome,
                        exportedPayload: viewModel.toneIRActionSession.exportedPayload,
                        onOpenApproval: { approvalID in
                            onClose()
                            viewModel.openApprovalDetail(approvalID)
                        },
                        onDismiss: {
                            viewModel.toneIRActionSession.clearOutcome()
                        }
                    )

                    switch app.decision {
                    case let .renderDynamicToneIR(slot, endpointPath, fallback, safeEntryURL):
                        DynamicToneIRSlotView(
                            controller: viewModel.dynamicController(
                                slot: slot,
                                endpointPath: endpointPath,
                                fallback: fallback,
                                safeEntryURL: safeEntryURL
                            ),
                            onOpenApproval: { approvalID in
                                onClose()
                                viewModel.openApprovalDetail(approvalID)
                            },
                            onOpenExternalURL: { url in
                                viewModel.openExternalURL(url)
                            }
                        )

                    case let .renderNativeL1(slot, document):
                        ToneIRDocumentView(
                            document: document,
                            callbacks: viewModel.makeToneIRCallbacks(expectedExtensionID: slot.extensionID)
                        )

                    case let .renderSummaryCard(slot, fallback, safeEntryURL):
                        UIManifestFallbackCard(
                            slot: slot,
                            fallback: fallback,
                            safeEntryURL: safeEntryURL,
                            onOpenInBrowser: safeEntryURL == nil ? nil : { url in
                                viewModel.openExternalURL(url)
                            }
                        )

                    case .hideSlot, .rejected:
                        ToneEmptyState(
                            systemImage: "puzzlepiece.extension",
                            title: "此扩展暂未提供移动端视图"
                        )
                    }

                    ForEach(app.relatedDynamicSlots) { related in
                        DynamicToneIRSlotView(
                            controller: viewModel.dynamicController(
                                slot: related.slot,
                                endpointPath: related.endpointPath,
                                fallback: related.fallback,
                                safeEntryURL: related.safeEntryURL
                            ),
                            onOpenApproval: { approvalID in
                                onClose()
                                viewModel.openApprovalDetail(approvalID)
                            },
                            onOpenExternalURL: { url in
                                viewModel.openExternalURL(url)
                            }
                        )
                    }

                    ForEach(app.relatedNativeWidgets) { related in
                        ToneIRDocumentView(
                            document: related.document,
                            callbacks: viewModel.makeToneIRCallbacks(expectedExtensionID: related.slot.extensionID)
                        )
                    }
                }
                .padding(.vertical, ToneTokens.Spacing.space2)
            }
        }
    }
}

#if DEBUG
#Preview("Hub · Light") {
    HubRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.light)
}

#Preview("Hub · Dark") {
    HubRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.dark)
}
#endif
