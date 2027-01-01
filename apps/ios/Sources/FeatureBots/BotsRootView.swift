import FDBCore
import SwiftUI
import ToneUI

/// Root view for the Named Bots & Group-Chat Channels workspace module (P1-3).
public struct BotsRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable private var viewModel: BotsViewModel
    private let initialSpaceID: String?
    private let initialThreadID: String?
    private let initialBotID: String?
    private let onNavigateBack: (() -> Void)?

    @State private var isCreatingChannel: Bool = false
    @State private var newChannelTitle: String = ""

    public init(
        viewModel: BotsViewModel,
        initialSpaceID: String? = nil,
        initialThreadID: String? = nil,
        initialBotID: String? = nil,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.initialSpaceID = initialSpaceID
        self.initialThreadID = initialThreadID
        self.initialBotID = initialBotID
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        ZStack {
            theme.colors.bg.color(for: colorScheme)
                .ignoresSafeArea()

            if let thread = viewModel.selectedThread {
                BotChannelDetailView(
                    viewModel: viewModel,
                    thread: thread,
                    onBack: {
                        viewModel.selectedThreadID = nil
                    }
                )
            } else {
                botsOverviewContent
            }
        }
        .task {
            await viewModel.loadInitial(
                initialSpaceID: initialSpaceID,
                initialThreadID: initialThreadID,
                initialBotID: initialBotID
            )
        }
        .onDisappear {
            viewModel.disconnectEventStream()
        }
        .sheet(isPresented: $isCreatingChannel) {
            createChannelSheet
        }
    }

    private var botsOverviewContent: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: "智能体频道",
                subtitle: viewModel.selectedSpace?.name,
                leading: {
                    if let onNavigateBack {
                        ToneIconButton(
                            systemImage: "chevron.left",
                            accessibilityLabel: "返回",
                            action: onNavigateBack
                        )
                    }
                },
                trailing: {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        if viewModel.spaces.count > 1 {
                            spaceSwitcherMenu
                        }
                        ToneIconButton(
                            systemImage: "plus",
                            accessibilityLabel: "新建频道",
                            isBordered: true,
                            action: { isCreatingChannel = true }
                        )
                    }
                }
            )

            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
                    if viewModel.pendingApprovalCount > 0 {
                        pendingApprovalsBanner
                    }

                    if let err = viewModel.error {
                        errorBanner(err)
                    }

                    if viewModel.isLoading && viewModel.bots.isEmpty && viewModel.threads.isEmpty {
                        loadingPlaceholder
                    } else {
                        botsRosterSection
                        channelsSection
                    }
                }
                .padding(ToneTokens.Spacing.space4)
            }
            .refreshable {
                await viewModel.loadInitial(
                    initialSpaceID: viewModel.selectedSpaceID,
                    initialThreadID: viewModel.selectedThreadID,
                    initialBotID: initialBotID
                )
            }
        }
    }

    private var spaceSwitcherMenu: some View {
        Menu {
            ForEach(viewModel.spaces) { space in
                Button {
                    Task { await viewModel.selectSpace(space.id) }
                } label: {
                    HStack {
                        Text(space.name)
                        if space.id == viewModel.selectedSpaceID {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            ToneChipLabel(
                viewModel.selectedSpace?.name ?? "空间",
                systemImage: "folder",
                isSelected: false
            )
        }
        .accessibilityLabel("切换空间")
    }

    private var pendingApprovalsBanner: some View {
        ToneCard(elevation: .standard, padding: ToneTokens.Spacing.space4) {
            HStack(spacing: ToneTokens.Spacing.space3) {
                Image(systemName: "checkmark.shield")
                    .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                    .foregroundStyle(theme.colors.warningInk.color(for: colorScheme))

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    Text("有 \(viewModel.pendingApprovalCount) 项待审批操作")
                        .toneFont(.base, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Text("值班智能体发起的受控操作等待您确认")
                        .toneFont(.sm)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                ToneButton("去处理", variant: .secondary) {
                    viewModel.openPendingApprovalsInbox()
                }
            }
        }
    }

    private var botsRosterSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack {
                Text("团队智能体")
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Spacer()
                ToneBadge("\(viewModel.bots.count)", tone: .neutral)
            }

            if viewModel.bots.isEmpty {
                ToneCard {
                    Text("当前空间暂无已配置的智能体成员")
                        .toneFont(.sm)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            } else {
                LazyVStack(spacing: ToneTokens.Spacing.space3) {
                    ForEach(viewModel.bots) { bot in
                        botRosterRow(bot)
                    }
                }
            }
        }
    }

    private func botRosterRow(_ bot: BotSummary) -> some View {
        let isRunning = viewModel.streamingState.runningBotIDs.contains(bot.id)
        let botTriggers = viewModel.triggers(for: bot.id)
        let activeTriggers = botTriggers.filter(\.enabled)

        return ToneCard(padding: ToneTokens.Spacing.space4) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                    Text(bot.avatarEmoji ?? "🤖")
                        .toneFont(.xl)
                        .frame(
                            width: ToneTokens.TouchTargets.iosMinPt,
                            height: ToneTokens.TouchTargets.iosMinPt
                        )
                        .background(theme.colors.bgSubtle.color(for: colorScheme))
                        .toneClipped(.md)

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Text(bot.name)
                                .toneFont(.base, weight: .semibold)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            ToneBadge(
                                isRunning ? "运行中" : (bot.enabled ? "待命" : "已停用"),
                                tone: isRunning ? .ai : (bot.enabled ? .success : .neutral)
                            )
                        }

                        Text("@\(bot.slug)")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                        if !bot.description.isEmpty {
                            Text(bot.description)
                                .toneFont(.sm)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                .lineLimit(2)
                        }
                    }

                    Spacer(minLength: ToneTokens.Spacing.space2)
                }

                if !botTriggers.isEmpty {
                    ToneDivider(subtle: true)
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Image(systemName: "clock.badge.checkmark")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.infoInk.color(for: colorScheme))
                        Text("值班任务 \(activeTriggers.count)/\(botTriggers.count)")
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                        Spacer()

                        if let firstTrigger = activeTriggers.first ?? botTriggers.first {
                            ToneButton(
                                "立即巡检",
                                variant: .secondary,
                                isLoading: viewModel.isRunningTriggerID == firstTrigger.id
                            ) {
                                Task { await viewModel.runDutyTrigger(firstTrigger) }
                            }
                        }
                    }
                }
            }
        }
    }

    private var channelsSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack {
                Text("群聊频道")
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Spacer()
                ToneBadge("\(viewModel.threads.count)", tone: .neutral)
            }

            if viewModel.threads.isEmpty {
                ToneCard {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                        Text("还没有智能体协作频道")
                            .toneFont(.base, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Text("创建频道后可用 @mention 或 @all 同时调度多位智能体协同处理任务。")
                            .toneFont(.sm)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        ToneButton("新建协作频道", systemImage: "plus.bubble", variant: .primary) {
                            isCreatingChannel = true
                        }
                    }
                }
            } else {
                LazyVStack(spacing: ToneTokens.Spacing.space3) {
                    ForEach(viewModel.threads) { thread in
                        channelRow(thread)
                    }
                }
            }
        }
    }

    private func channelRow(_ thread: BotThreadSummary) -> some View {
        let attention = viewModel.streamingState.attentionByThread[thread.id] ?? .none

        return Button {
            Task { await viewModel.selectThread(thread.id) }
        } label: {
            ToneCard(padding: ToneTokens.Spacing.space4) {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .frame(
                            width: ToneTokens.TouchTargets.iosMinPt,
                            height: ToneTokens.TouchTargets.iosMinPt
                        )
                        .background(theme.colors.bgSubtle.color(for: colorScheme))
                        .toneClipped(.md)

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Text(thread.title.isEmpty ? "智能体协作频道" : thread.title)
                                .toneFont(.base, weight: .semibold)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                .lineLimit(1)

                            if attention != .none {
                                attentionBadge(for: attention)
                            }
                        }

                        Text("参与智能体 \(thread.participantBotIDs.count) 位")
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    }

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    Image(systemName: "chevron.right")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                }
            }
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
        .accessibilityLabel(thread.title.isEmpty ? "智能体协作频道" : thread.title)
    }

    private func attentionBadge(for level: BotAttentionLevel) -> some View {
        switch level {
        case .pendingApproval:
            return ToneBadge("待审批", tone: .warning)
        case .failed:
            return ToneBadge("异常", tone: .danger)
        case .unread:
            return ToneBadge("新动态", tone: .info)
        case .none:
            return ToneBadge("", tone: .neutral)
        }
    }

    private func errorBanner(_ err: HumanError) -> some View {
        ToneCard(padding: ToneTokens.Spacing.space4) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                Text(err.title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
                Text(err.message)
                    .toneFont(.sm)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            }
        }
    }

    private var loadingPlaceholder: some View {
        VStack(spacing: ToneTokens.Spacing.space3) {
            ToneSkeletonCard()
            ToneSkeletonCard()
        }
    }

    private var createChannelSheet: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                Text("频道名称")
                    .toneFont(.sm, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                TextField("例如：研发值班巡检群", text: $newChannelTitle)
                    .toneFont(.base)
                    .padding(ToneTokens.Spacing.space3)
                    .background(theme.colors.bgInput.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(
                        theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                        radius: ToneTokens.Radii.md,
                        lineWidth: 1.0
                    )

                ToneButton("创建频道", variant: .primary, fullWidth: true) {
                    let title = newChannelTitle
                    newChannelTitle = ""
                    isCreatingChannel = false
                    Task {
                        await viewModel.createThread(
                            title: title,
                            participantBotIDs: viewModel.bots.map(\.id)
                        )
                    }
                }

                Spacer()
            }
            .padding(ToneTokens.Spacing.space4)
            .background(theme.colors.bg.color(for: colorScheme))
            .navigationTitle("新建智能体频道")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        isCreatingChannel = false
                    }
                }
            }
        }
    }
}
