import FDBCore
import SwiftUI
import ToneUI

/// Group-chat channel detail view supporting `@mention` / `@all` autocomplete & highlighting,
/// collapsible streaming thinking chains, consecutive tool-call folding cards,
/// inline HITL approval actions, and Gateway model + reasoning effort switchers.
public struct BotChannelDetailView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable private var viewModel: BotsViewModel
    private let thread: BotThreadSummary
    private let onBack: () -> Void

    public init(
        viewModel: BotsViewModel,
        thread: BotThreadSummary,
        onBack: @escaping () -> Void
    ) {
        self.viewModel = viewModel
        self.thread = thread
        self.onBack = onBack
    }

    public var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: thread.title.isEmpty ? "智能体协作频道" : thread.title,
                subtitle: "参与智能体 \(thread.participantBotIDs.count) 位",
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回频道列表",
                        action: onBack
                    )
                },
                trailing: {
                    if viewModel.pendingApprovalCount > 0 {
                        Button {
                            viewModel.openPendingApprovalsInbox()
                        } label: {
                            ToneBadge("审批 \(viewModel.pendingApprovalCount)", tone: .warning)
                        }
                        .buttonStyle(.plain)
                        .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .accessibilityLabel("查看待处理审批")
                    }
                }
            )

            modelAndEffortBar

            ToneDivider(subtle: true)

            messageStreamView

            if !viewModel.activeMentionCandidates.isEmpty {
                mentionAutocompleteBar
            }

            ToneDivider(subtle: true)

            composerBar
        }
        .background(theme.colors.bg.color(for: colorScheme))
    }

    // MARK: - Model & Reasoning Effort Switcher Bar

    private var modelAndEffortBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                modelSwitcherMenu

                if viewModel.isThinkingEffortSupported {
                    effortSwitcherMenu
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
        .background(theme.colors.bgSubtle.color(for: colorScheme))
    }

    private var modelSwitcherMenu: some View {
        Menu {
            ForEach(viewModel.availableModels) { model in
                Button {
                    viewModel.selectModel(model.id)
                } label: {
                    HStack {
                        Text(model.displayName)
                        if model.id == viewModel.selectedModel?.id {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            ToneChipLabel(
                viewModel.selectedModel?.displayName ?? "默认模型",
                systemImage: "cpu",
                isSelected: false
            )
        }
        .accessibilityLabel("切换模型")
    }

    private var effortSwitcherMenu: some View {
        Menu {
            ForEach(viewModel.supportedEffortsForSelectedModel) { effort in
                Button {
                    viewModel.selectEffort(effort)
                } label: {
                    HStack {
                        Text("思考深度：\(effort.localizedLabel)")
                        if effort == viewModel.selectedEffort {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            ToneChipLabel(
                "思考：\(viewModel.selectedEffort.localizedLabel)",
                systemImage: "sparkles",
                isSelected: true
            )
        }
        .accessibilityLabel("切换思考深度")
    }

    // MARK: - Message Stream

    private var messageStreamView: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                ForEach(viewModel.messages) { message in
                    messageRow(message)
                }

                // Active streaming thinking blocks
                ForEach(Array(viewModel.streamingState.thinkingByBot.values), id: \.id) { thinking in
                    thinkingBlockCard(thinking)
                }

                // Consecutive tool-call collapsible cards
                ForEach(viewModel.streamingState.toolGroups) { group in
                    toolCallGroupCard(group)
                }

                // Streaming reply buffers
                ForEach(Array(viewModel.streamingState.streamingReplyByBot.keys.sorted()), id: \.self) { botID in
                    if let partialText = viewModel.streamingState.streamingReplyByBot[botID],
                       !partialText.isEmpty {
                        streamingReplyBubble(botID: botID, content: partialText)
                    }
                }

                // Inline HITL approval action cards
                ForEach(viewModel.streamingState.inlineApprovals.filter { $0.threadID == thread.id || $0.threadID.isEmpty }) { card in
                    inlineApprovalCard(card)
                }
            }
            .padding(ToneTokens.Spacing.space4)
        }
    }

    private func messageRow(_ message: BotThreadMessage) -> some View {
        let senderBot = viewModel.bot(for: message.senderBotID)
        let senderName = message.isFromUser ? "我" : (senderBot?.name ?? "智能体")
        let senderAvatar = message.isFromUser ? "👤" : (senderBot?.avatarEmoji ?? "🤖")

        return VStack(alignment: message.isFromUser ? .trailing : .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                if !message.isFromUser {
                    Text(senderAvatar)
                        .toneFont(.sm)
                    Text(senderName)
                        .toneFont(.xs, weight: .semibold)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }
                if message.isSummary {
                    ToneBadge("汇总", tone: .ai)
                }
            }

            let styledContent = BotMentionParser.highlightedMessage(
                message.content,
                knownSlugs: viewModel.knownBotSlugs,
                mentionColor: theme.colors.aiInk.color(for: colorScheme),
                mentionBackground: theme.colors.aiSoft.color(for: colorScheme)
            )

            Text(styledContent)
                .toneFont(.base)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .padding(ToneTokens.Spacing.space3)
                .background(
                    message.isFromUser
                        ? theme.colors.bgBubble.color(for: colorScheme)
                        : theme.colors.bgCard.color(for: colorScheme)
                )
                .toneClipped(.lg)
                .toneBorder(
                    theme.colors.borderColor(subtle: message.isFromUser, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.lg,
                    lineWidth: 1.0
                )
        }
        .frame(maxWidth: .infinity, alignment: message.isFromUser ? .trailing : .leading)
    }

    private func thinkingBlockCard(_ block: BotThinkingBlockState) -> some View {
        let botName = viewModel.bot(for: block.botID)?.name ?? "智能体"

        return ToneCard(padding: ToneTokens.Spacing.space3, radius: ToneTokens.Radii.md) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                Button {
                    viewModel.streamingState.toggleThinkingExpanded(for: block.botID)
                } label: {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Image(systemName: "brain")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.aiInk.color(for: colorScheme))

                        Text(block.isStreaming ? "\(botName) 正在思考" : "\(botName) 思考过程")
                            .toneFont(.sm, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                        if block.elapsedSeconds > 0 {
                            Text("\(block.elapsedSeconds)s")
                                .toneFont(.xs, weight: .medium, monospacedDigits: true)
                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        }

                        Spacer()

                        Image(systemName: block.isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                    }
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("展开或折叠思考过程")

                if block.isExpanded && !block.text.isEmpty {
                    ToneDivider(subtle: true)
                    Text(block.text)
                        .toneFont(.sm)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }
            }
        }
    }

    private func toolCallGroupCard(_ group: BotToolCallGroup) -> some View {
        ToneCard(padding: ToneTokens.Spacing.space3, radius: ToneTokens.Radii.md) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                Button {
                    viewModel.streamingState.toggleToolGroupExpanded(groupID: group.id)
                } label: {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Image(systemName: "wrench.and.screwdriver")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.infoInk.color(for: colorScheme))

                        Text("工具调用 \(group.steps.count) 步")
                            .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                        if group.isRunning {
                            ToneBadge("执行中", tone: .ai)
                        } else if group.failedCount > 0 {
                            ToneBadge("异常 \(group.failedCount)", tone: .danger)
                        } else {
                            ToneBadge("已完成", tone: .success)
                        }

                        Spacer()

                        Image(systemName: group.isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                    }
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("展开或折叠工具调用步骤")

                if group.isExpanded {
                    ToneDivider(subtle: true)
                    ForEach(group.steps) { step in
                        HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                            Image(systemName: toolStepIcon(step.status))
                                .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                .foregroundStyle(toolStepColor(step.status))

                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                                Text(step.toolName)
                                    .toneFont(.xs, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                if !step.summary.isEmpty {
                                    Text(step.summary)
                                        .toneFont(.xs)
                                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                }
                            }
                            Spacer()
                        }
                    }
                }
            }
        }
    }

    private func streamingReplyBubble(botID: String, content: String) -> some View {
        let botName = viewModel.bot(for: botID)?.name ?? "智能体"
        return ToneCard(padding: ToneTokens.Spacing.space3, radius: ToneTokens.Radii.lg) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(botName)
                        .toneFont(.xs, weight: .semibold)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    ToneBadge("生成中", tone: .ai)
                }
                Text(content)
                    .toneFont(.base)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }
        }
    }

    private func inlineApprovalCard(_ card: BotInlineApprovalCardState) -> some View {
        ToneCard(elevation: .elevated, padding: ToneTokens.Spacing.space4) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                        .foregroundStyle(theme.colors.warningInk.color(for: colorScheme))
                    Text(card.title)
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Spacer()
                    ToneBadge(approvalStatusLabel(card.status), tone: approvalStatusTone(card.status))
                }

                if !card.summary.isEmpty {
                    Text(card.summary)
                        .toneFont(.sm)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }

                if card.status == .pending {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneButton(
                            "批准执行",
                            systemImage: "checkmark",
                            variant: .primary,
                            isLoading: card.isSubmitting,
                            fullWidth: true
                        ) {
                            Task {
                                await viewModel.decideInlineApproval(
                                    approvalID: card.approvalID,
                                    approved: true
                                )
                            }
                        }

                        ToneButton(
                            "拒绝",
                            systemImage: "xmark",
                            variant: .dangerOutline,
                            isDisabled: card.isSubmitting,
                            fullWidth: true
                        ) {
                            Task {
                                await viewModel.decideInlineApproval(
                                    approvalID: card.approvalID,
                                    approved: false
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - @mention / @all Autocomplete Bar & Composer

    private var mentionAutocompleteBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(viewModel.activeMentionCandidates) { candidate in
                    ToneChip(
                        "\(candidate.avatarEmoji) @\(candidate.slug)",
                        isSelected: candidate.isAll
                    ) {
                        viewModel.insertMentionCandidate(candidate)
                    }
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
        .background(theme.colors.bgSubtle.color(for: colorScheme))
    }

    private var composerBar: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            TextField("输入消息，使用 @ 提及智能体或 @all…", text: $viewModel.composerText, axis: .vertical)
                .toneFont(.base)
                .lineLimit(1...4)
                .padding(.horizontal, ToneTokens.Spacing.space3)
                .padding(.vertical, ToneTokens.Spacing.space2)
                .background(theme.colors.bgInput.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(
                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.md,
                    lineWidth: 1.0
                )

            ToneIconButton(
                systemImage: "arrow.up.circle.fill",
                accessibilityLabel: "发送消息",
                isDisabled: viewModel.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || viewModel.isSending,
                action: {
                    Task { await viewModel.sendMessage() }
                }
            )
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.vertical, ToneTokens.Spacing.space3)
        .background(theme.colors.bgSurface.color(for: colorScheme))
    }

    // MARK: - Status Helpers

    private func toolStepIcon(_ status: BotToolStepStatus) -> String {
        switch status {
        case .running: return "arrow.trianglehead.2.clockwise"
        case .completed: return "checkmark.circle.fill"
        case .failed: return "exclamationmark.triangle.fill"
        case .awaitingApproval: return "hand.raised.fill"
        }
    }

    private func toolStepColor(_ status: BotToolStepStatus) -> Color {
        switch status {
        case .running: return theme.colors.aiInk.color(for: colorScheme)
        case .completed: return theme.colors.successInk.color(for: colorScheme)
        case .failed: return theme.colors.dangerInk.color(for: colorScheme)
        case .awaitingApproval: return theme.colors.warningInk.color(for: colorScheme)
        }
    }

    private func approvalStatusLabel(_ status: ApprovalStatus) -> String {
        switch status {
        case .pending: return "待审批"
        case .approved: return "已批准"
        case .rejected: return "已拒绝"
        case .expired: return "已过期"
        case .cancelled: return "已取消"
        }
    }

    private func approvalStatusTone(_ status: ApprovalStatus) -> ToneSemanticTone {
        switch status {
        case .pending: return .warning
        case .approved: return .success
        case .rejected: return .danger
        case .expired, .cancelled: return .neutral
        }
    }
}
