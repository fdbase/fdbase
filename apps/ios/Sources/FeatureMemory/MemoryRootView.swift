import FDBCore
import SwiftUI
import ToneUI

/// Pure Tone UI v1.3 lightweight Memory verification screen (M8).
/// Thin view backed by volatile-only `MemoryViewModel` — zero local persistence.
public struct MemoryRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: MemoryViewModel?
    private let initialSpaceSlug: String?
    private let initialEntryID: String?
    private let onNavigateBack: (() -> Void)?

    public init(
        viewModel: MemoryViewModel? = nil,
        initialSpaceSlug: String? = nil,
        initialEntryID: String? = nil,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.initialSpaceSlug = initialSpaceSlug
        self.initialEntryID = initialEntryID
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        if let viewModel {
            MemoryContentView(
                viewModel: viewModel,
                initialSpaceSlug: initialSpaceSlug,
                initialEntryID: initialEntryID,
                onNavigateBack: onNavigateBack
            )
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "记忆核验")
                Spacer()
                ToneEmptyState(
                    systemImage: "brain",
                    title: "记忆核验已就绪",
                    message: "连接工作区后可核验热冷层记忆、实时检索并随时遗忘敏感条目。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct MemoryContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: MemoryViewModel
    let initialSpaceSlug: String?
    let initialEntryID: String?
    let onNavigateBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: viewModel.selectedSpace?.name ?? "记忆核验",
                subtitle: headerSubtitle,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回"
                    ) {
                        onNavigateBack?()
                    }
                    .accessibilityIdentifier("memory_back_btn")
                },
                trailing: {
                    ToneIconButton(
                        systemImage: "arrow.clockwise",
                        accessibilityLabel: "刷新记忆列表",
                        isDisabled: viewModel.isLoading
                    ) {
                        Task {
                            await viewModel.refresh()
                        }
                    }
                    .accessibilityIdentifier("memory_refresh_btn")
                }
            )

            if viewModel.spaces.count > 1 {
                spaceSelectorStrip
            }

            searchBar

            if let feedback = viewModel.feedbackMessage {
                ToneInlineBanner(
                    title: feedback,
                    tone: .success,
                    actionTitle: "知道了"
                ) {
                    viewModel.dismissFeedback()
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.bottom, ToneTokens.Spacing.space2)
            }

            if let error = viewModel.error {
                ToneErrorView(
                    model: ToneErrorUiModel(
                        title: error.title,
                        message: error.message,
                        actionLabel: "重试",
                        diagnostic: error.diagnostic
                    )
                ) {
                    viewModel.clearError()
                    Task { await viewModel.refresh() }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.bottom, ToneTokens.Spacing.space2)
            }

            contentList
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneInteractivePopEnabled()
        .task(id: "\(initialSpaceSlug ?? "")::\(initialEntryID ?? "")") {
            if viewModel.spaces.isEmpty && !viewModel.isLoading {
                await viewModel.load(
                    initialSpaceSlug: initialSpaceSlug,
                    initialEntryID: initialEntryID
                )
            }
        }
        .sheet(
            item: Binding(
                get: { viewModel.selectedEntry },
                set: { next in
                    if next == nil {
                        viewModel.dismissDetail()
                    }
                }
            )
        ) { entry in
            MemoryDetailSheet(
                entry: entry,
                onOpenProvenance: { uri in
                    viewModel.dismissDetail()
                    viewModel.openProvenanceURI(uri)
                },
                onRequestForget: {
                    viewModel.dismissDetail()
                    viewModel.requestForget(entry)
                },
                onClose: {
                    viewModel.dismissDetail()
                }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(
            item: Binding(
                get: { viewModel.pendingForgetEntry },
                set: { next in
                    if next == nil {
                        viewModel.cancelForget()
                    }
                }
            )
        ) { entry in
            ToneConfirmationSheet(
                title: "确认遗忘此记忆？",
                message: entry.displayTitle,
                warningTitle: "此操作不可撤销",
                warningMessage: "遗忘后将立即从当前空间移除，并在服务端写入双向防复活墓碑。",
                confirmTitle: "确认遗忘",
                cancelTitle: "取消",
                isDestructive: true,
                isLoading: viewModel.isForgetting,
                onConfirm: {
                    Task { await viewModel.confirmForget() }
                },
                onCancel: {
                    viewModel.cancelForget()
                }
            )
            .presentationDetents([.medium])
        }
    }

    private var headerSubtitle: String? {
        guard !viewModel.entries.isEmpty else { return nil }
        return HumanFormat.joinCalm([
            "热层 \(viewModel.hotEntries.count)",
            "冷层 \(viewModel.coldEntries.count)",
        ])
    }

    private var spaceSelectorStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(viewModel.spaces) { space in
                    ToneChip(
                        space.name.isEmpty ? space.slug : space.name,
                        isSelected: viewModel.selectedSpace?.id == space.id
                    ) {
                        Task { await viewModel.selectSpace(space) }
                    }
                    .accessibilityIdentifier("memory_space_chip_\(space.slug)")
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
    }

    private var searchBar: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneTextField(
                placeholder: "搜索空间记忆关键词…",
                text: Binding(
                    get: { viewModel.searchQuery },
                    set: { viewModel.handleSearchQueryChanged($0) }
                ),
                accessibilityIdentifier: "memory_search_input"
            )
            .onSubmit {
                Task { await viewModel.submitSearchImmediately() }
            }

            if !viewModel.searchQuery.isEmpty {
                ToneIconButton(
                    systemImage: "xmark.circle.fill",
                    accessibilityLabel: "清空搜索"
                ) {
                    viewModel.clearSearch()
                }
                .accessibilityIdentifier("memory_search_clear_btn")
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.vertical, ToneTokens.Spacing.space2)
    }

    @ViewBuilder
    private var contentList: some View {
        if viewModel.isLoading && viewModel.entries.isEmpty {
            VStack {
                ToneCard {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                        Text("正在读取空间记忆…")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
                .padding(ToneTokens.Spacing.space4)
                Spacer()
            }
        } else if viewModel.isSearchActive {
            recallListView
        } else if viewModel.entries.isEmpty {
            ScrollView {
                ToneCard {
                    ToneEmptyState(
                        systemImage: "brain",
                        title: "当前空间暂无记忆",
                        message: "随着对话沉淀或手动写入，热层核心记忆与冷层主题笔记将展示在此处。"
                    )
                }
                .padding(ToneTokens.Spacing.space4)
            }
            .refreshable {
                await viewModel.refresh()
            }
        } else {
            List {
                if !viewModel.hotEntries.isEmpty {
                    Section {
                        ForEach(viewModel.hotEntries) { entry in
                            memoryRow(entry, score: nil)
                        }
                    } header: {
                        sectionHeader(title: "热层核心记忆", count: viewModel.hotEntries.count)
                    }
                }

                if !viewModel.coldEntries.isEmpty {
                    Section {
                        ForEach(viewModel.coldEntries) { entry in
                            memoryRow(entry, score: nil)
                        }
                    } header: {
                        sectionHeader(title: "冷层主题笔记", count: viewModel.coldEntries.count)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(theme.colors.bg.color(for: colorScheme))
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await viewModel.refresh()
            }
        }
    }

    @ViewBuilder
    private var recallListView: some View {
        if viewModel.isSearching {
            VStack {
                ToneCard {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                        Text("正在实时召回匹配记忆…")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
                .padding(ToneTokens.Spacing.space4)
                Spacer()
            }
        } else if viewModel.recallHits.isEmpty {
            ScrollView {
                ToneCard {
                    ToneEmptyState(
                        systemImage: "magnifyingglass",
                        title: "未召回相关记忆",
                        message: "请尝试更换关键词，或清空搜索查看全部分组。",
                        actionTitle: "清空搜索"
                    ) {
                        viewModel.clearSearch()
                    }
                }
                .padding(ToneTokens.Spacing.space4)
            }
        } else {
            List {
                Section {
                    ForEach(viewModel.recallHits) { hit in
                        memoryRow(hit.entry, score: hit.score)
                    }
                } header: {
                    sectionHeader(title: "召回结果", count: viewModel.recallHits.count)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(theme.colors.bg.color(for: colorScheme))
            .scrollDismissesKeyboard(.interactively)
        }
    }

    private func sectionHeader(title: String, count: Int) -> some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            Text(title)
                .toneFont(.xs, weight: .semibold)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            Text("\(count)")
                .toneFont(.xs, weight: .medium, monospacedDigits: true)
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            Spacer()
        }
        .padding(.vertical, ToneTokens.Spacing.space1)
        .textCase(nil)
    }

    private func memoryRow(_ entry: MemoryEntry, score: Double?) -> some View {
        Button {
            viewModel.openDetail(entry)
        } label: {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                    Text(entry.displayTitle)
                        .toneFont(.base, weight: .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if entry.isStale {
                        ToneBadge("已过期", tone: .warning)
                            .accessibilityIdentifier("memory_stale_badge_\(entry.id)")
                    }
                }

                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneBadge(entry.kind.displayLabel, tone: .neutral)

                    if !entry.topicPath.isEmpty {
                        Text(entry.topicPath)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }

                    Spacer(minLength: ToneTokens.Spacing.space1)

                    if let score, score > 0 {
                        Text(String(format: "%.0f%%", min(100.0, max(0.0, score * 100.0))))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    } else {
                        let timeText = HumanFormat.relativeTime(from: entry.updatedAt)
                        if !timeText.isEmpty {
                            Text(timeText)
                                .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    }
                }
            }
            .padding(.vertical, ToneTokens.Spacing.space2)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(theme.colors.bgCard.color(for: colorScheme))
        .listRowInsets(
            EdgeInsets(
                top: ToneTokens.Spacing.space1,
                leading: ToneTokens.Spacing.space4,
                bottom: ToneTokens.Spacing.space1,
                trailing: ToneTokens.Spacing.space4
            )
        )
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                viewModel.requestForget(entry)
            } label: {
                Label("遗忘", systemImage: "trash")
            }
            .tint(theme.colors.dangerSolid.color(for: colorScheme))
        }
        .accessibilityIdentifier("memory_row_\(entry.id)")
    }
}

private struct MemoryDetailSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let entry: MemoryEntry
    let onOpenProvenance: (String) -> Void
    let onRequestForget: () -> Void
    let onClose: () -> Void

    var body: some View {
        ToneSheet(title: "记忆详情", onClose: onClose) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneBadge(entry.tier.displayLabel, tone: entry.tier == .hotIndex ? .ai : .neutral)
                        ToneBadge(entry.kind.displayLabel, tone: .neutral)
                        if entry.isStale {
                            ToneBadge("已过期", tone: .warning)
                        }
                        Spacer()
                        Text("v\(entry.versionRev)")
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }

                    if entry.isStale {
                        ToneInlineBanner(
                            title: "关联源可能已变更",
                            message: entry.staleReason ?? "建议核验原始溯源内容，确认是否需要遗忘此条过时记忆。",
                            tone: .warning
                        )
                    }

                    ToneCard {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            if !entry.summaryLine.isEmpty && entry.summaryLine != entry.content {
                                Text(entry.summaryLine)
                                    .toneFont(.base, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            }
                            Text(entry.content)
                                .toneFont(.sm, weight: .regular)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }

                    ToneCard {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            metadataRow(label: "版本号", value: "v\(entry.versionRev)", monospaced: true)
                            ToneDivider(subtle: true)
                            metadataRow(label: "写入来源", value: entry.authorKind.displayLabel, monospaced: false)
                            ToneDivider(subtle: true)
                            metadataRow(
                                label: "更新时间",
                                value: formattedTimestamp(entry.updatedAt),
                                monospaced: true
                            )
                            if !entry.topicPath.isEmpty {
                                ToneDivider(subtle: true)
                                metadataRow(label: "主题路径", value: entry.topicPath, monospaced: false)
                            }
                            if !entry.sourceURI.isEmpty {
                                ToneDivider(subtle: true)
                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                    Text("溯源来源")
                                        .toneFont(.xs, weight: .medium)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))

                                    if !entry.sourceLabel.isEmpty {
                                        Text(entry.sourceLabel)
                                            .toneFont(.sm, weight: .medium)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    }

                                    Text(entry.sourceURI)
                                        .toneFont(.code, weight: .regular)
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        .textSelection(.enabled)

                                    if entry.hasFDBSourceURI {
                                        ToneButton(
                                            "打开溯源位置",
                                            systemImage: "arrow.up.right.square",
                                            variant: .secondary,
                                            accessibilityIdentifier: "memory_detail_open_source_btn"
                                        ) {
                                            onOpenProvenance(entry.sourceURI)
                                        }
                                        .padding(.top, ToneTokens.Spacing.space1)
                                    }
                                }
                            }
                        }
                    }

                    if !entry.tags.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: ToneTokens.Spacing.space1_5) {
                                ForEach(entry.tags, id: \.self) { tag in
                                    ToneBadge(tag, tone: .info)
                                }
                            }
                        }
                    }

                    ToneButton(
                        "遗忘此记忆",
                        systemImage: "trash",
                        variant: .danger,
                        fullWidth: true,
                        accessibilityIdentifier: "memory_detail_forget_btn"
                    ) {
                        onRequestForget()
                    }
                }
                .padding(.vertical, ToneTokens.Spacing.space2)
            }
        }
    }

    private func metadataRow(label: String, value: String, monospaced: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
            Text(label)
                .toneFont(.xs, weight: .medium)
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            Spacer(minLength: ToneTokens.Spacing.space2)
            Text(value)
                .toneFont(.sm, weight: .medium, monospacedDigits: monospaced)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .multilineTextAlignment(.trailing)
        }
    }

    private func formattedTimestamp(_ iso8601: String) -> String {
        if let date = HumanFormat.parseISO8601(iso8601) {
            return HumanFormat.shortDateTime(date)
        }
        return iso8601.isEmpty ? "未知" : iso8601
    }
}
