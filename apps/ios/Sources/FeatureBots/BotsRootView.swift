import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Bot & Group Chat workspace with 4-tier notification controls,
/// inline approvals, dictation trigger, and zero numeric red badges.
public struct BotsRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: BotsViewModel?

    public init(viewModel: BotsViewModel? = nil) {
        self.viewModel = viewModel
    }

    public var body: some View {
        if let viewModel {
            BotsContentView(viewModel: viewModel)
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "机器人")
                Spacer()
                ToneEmptyState(
                    systemImage: "cpu",
                    title: "机器人指挥台已就绪",
                    message: "连接工作区后可在此管理机器人与群聊动态。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct BotsContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: BotsViewModel

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "机器人")
                filterBar
                if let banner = viewModel.feedbackBanner {
                    ToneInlineBanner(title: banner, tone: .info)
                        .padding(.horizontal, ToneTokens.Spacing.space4)
                        .padding(.bottom, ToneTokens.Spacing.space2)
                }
                if viewModel.filteredBots.isEmpty {
                    Spacer()
                    ToneEmptyState(
                        systemImage: "tray",
                        title: "暂无匹配会话",
                        message: "切换筛选条件或等待机器人上报新动态。"
                    )
                    Spacer()
                } else {
                    ScrollView {
                        LazyVStack(spacing: ToneTokens.Spacing.stackGap) {
                            ForEach(viewModel.filteredBots) { bot in
                                NavigationLink {
                                    BotThreadDetailView(viewModel: viewModel, botID: bot.id)
                                } label: {
                                    BotRowCard(bot: bot)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, ToneTokens.Spacing.space4)
                        .padding(.vertical, ToneTokens.Spacing.space3)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(BotListFilter.allCases, id: \.self) { tab in
                    ToneChip(
                        tab.title,
                        isSelected: viewModel.filter == tab
                    ) {
                        viewModel.filter = tab
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
    }
}

private struct BotRowCard: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let bot: BotSummary

    var body: some View {
        ToneCard(padding: ToneTokens.Spacing.space4) {
            HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                Image(systemName: bot.avatarSymbol)
                    .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .frame(
                        width: ToneTokens.TouchTargets.iosMinPt,
                        height: ToneTokens.TouchTargets.iosMinPt
                    )
                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                    .toneClipped(ToneTokens.Radii.md)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Text(bot.name)
                            .toneFont(.base, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .lineLimit(1)
                        if bot.requiresUserAction {
                            ToneBadge("待确认", tone: .warning)
                        } else if bot.isGroup {
                            ToneBadge("群聊", tone: .neutral)
                        }
                        Spacer(minLength: ToneTokens.Spacing.space1)
                        ToneBadge(bot.notificationTier.displayTitle, tone: tierTone(bot.notificationTier))
                    }

                    Text(bot.lastSummary.isEmpty ? bot.roleDescription : bot.lastSummary)
                        .toneFont(.sm)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .lineLimit(2)
                }
            }
        }
    }

    private func tierTone(_ tier: BotNotificationTier) -> ToneSemanticTone {
        switch tier {
        case .needsYou: return .warning
        case .completed: return .info
        case .passive: return .neutral
        case .muted: return .neutral
        }
    }
}

private struct BotThreadDetailView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: BotsViewModel
    let botID: String

    private var bot: BotSummary? {
        viewModel.bots.first { $0.id == botID }
    }

    var body: some View {
        VStack(spacing: 0) {
            if let bot {
                tierControlBar(for: bot)
                ToneDivider()
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.stackGap) {
                    ForEach(viewModel.messagesByBotID[botID] ?? []) { message in
                        BotMessageRow(
                            message: message,
                            onApprove: { approvalID in
                                viewModel.resolveApproval(botID: botID, approvalID: approvalID, approve: true)
                            },
                            onReject: { approvalID in
                                viewModel.resolveApproval(botID: botID, approvalID: approvalID, approve: false)
                            }
                        )
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space3)
            }
            ToneDivider()
            if viewModel.dictationPhase != .idle {
                BotDictationBar(
                    phase: viewModel.dictationPhase,
                    onCancel: { viewModel.cancelDictation() },
                    onConfirm: { viewModel.confirmDictation() }
                )
            }
            composerBar
        }
        .navigationTitle(bot?.name ?? "会话")
        .background(theme.colors.bg.color(for: colorScheme))
        .onAppear {
            viewModel.selectBot(botID)
        }
    }

    private func tierControlBar(for bot: BotSummary) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(BotNotificationTier.allCases, id: \.self) { tier in
                    ToneChip(
                        tier.displayTitle,
                        isSelected: bot.notificationTier == tier
                    ) {
                        viewModel.setNotificationTier(tier, for: bot.id)
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
    }

    private var composerBar: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneIconButton(
                systemImage: viewModel.dictationPhase == .listening ? "waveform" : "mic",
                accessibilityLabel: viewModel.dictationPhase == .listening ? "停止语音听写" : "开始语音听写"
            ) {
                if viewModel.dictationPhase == .listening {
                    viewModel.cancelDictation()
                } else {
                    _ = viewModel.beginDictation()
                }
            }

            ToneTextField(
                placeholder: "输入指令或粘贴上下文",
                text: $viewModel.composerText
            )

            ToneIconButton(
                systemImage: "arrow.up.circle.fill",
                accessibilityLabel: "发送消息"
            ) {
                viewModel.sendMessage(to: botID)
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .background(theme.colors.bgSurface.color(for: colorScheme))
    }
}

private struct BotMessageRow: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let message: BotMessage
    let onApprove: (String) -> Void
    let onReject: (String) -> Void

    var body: some View {
        ToneCard(
            elevation: message.isFromUser ? .elevated : .standard,
            padding: ToneTokens.Spacing.space3
        ) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(message.senderName)
                        .toneFont(.sm, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    if message.isPastedContext {
                        ToneBadge("粘贴上下文", tone: .neutral)
                    }
                }
                Text(message.text)
                    .toneFont(.base)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)

                if let approval = message.approval {
                    ToneDivider()
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Text(approval.title)
                                .toneFont(.sm, weight: .semibold)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            ToneBadge(approval.scopeLabel, tone: .warning)
                        }
                        Text(approval.summary)
                            .toneFont(.sm)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        if approval.state == .pending {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ToneButton("批准", variant: .primary) {
                                    onApprove(approval.id)
                                }
                                ToneButton("拒绝", variant: .secondary) {
                                    onReject(approval.id)
                                }
                            }
                        } else {
                            ToneBadge(
                                approval.state == .approved ? "已批准" : "已拒绝",
                                tone: approval.state == .approved ? .success : .danger
                            )
                        }
                    }
                }
            }
        }
    }
}

/// Compact inline dictation bar matching `FeatureChat` (`ChatDictationBar`) with `X` undo and `✓` confirm.
private struct BotDictationBar: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let phase: BotDictationPhase
    let onCancel: () -> Void
    let onConfirm: () -> Void

    var body: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            Image(systemName: phase == .error ? "exclamationmark.triangle.fill" : "waveform")
                .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                .foregroundStyle(
                    phase == .error
                        ? theme.colors.danger.color(for: colorScheme)
                        : theme.colors.primary.color(for: colorScheme)
                )
                .accessibilityHidden(true)

            Text(phase == .error ? "本机语音听写暂不可用" : "正在听写，可同时手动编辑…")
                .toneFont(.xs, weight: .medium)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .lineLimit(1)

            Spacer(minLength: ToneTokens.Spacing.space2)

            ToneIconButton(
                systemImage: "xmark",
                accessibilityLabel: "撤销本次听写",
                action: onCancel
            )

            if phase == .listening {
                ToneIconButton(
                    systemImage: "checkmark",
                    accessibilityLabel: "完成听写",
                    action: onConfirm
                )
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(ToneTokens.Radii.md)
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.top, ToneTokens.Spacing.space2)
    }
}
