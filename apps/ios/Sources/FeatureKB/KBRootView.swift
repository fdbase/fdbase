import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Knowledge Base explorer: space switcher, directory tree drill-down,
/// document reader with governance metadata, and full-text KB search.
public struct KBRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: KBViewModel?
    private let initialSpaceSlug: String?
    private let initialPath: String?
    private let onNavigateBack: (() -> Void)?

    public init(
        viewModel: KBViewModel? = nil,
        initialSpaceSlug: String? = nil,
        initialPath: String? = nil,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.initialSpaceSlug = initialSpaceSlug
        self.initialPath = initialPath
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        if let viewModel {
            KBContentView(
                viewModel: viewModel,
                initialSpaceSlug: initialSpaceSlug,
                initialPath: initialPath,
                onNavigateBack: onNavigateBack
            )
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "资料库")
                Spacer()
                ToneEmptyState(
                    systemImage: "books.vertical",
                    title: "资料库已就绪",
                    message: "连接工作区后可浏览空间目录树、阅读文档与全文搜索。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct KBContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: KBViewModel
    let initialSpaceSlug: String?
    let initialPath: String?
    let onNavigateBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: headerTitle,
                subtitle: headerSubtitle,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回"
                    ) {
                        Task {
                            let handledInternally = await viewModel.navigateUp()
                            if !handledInternally {
                                onNavigateBack?()
                            }
                        }
                    }
                    .accessibilityIdentifier("kb_back_btn")
                },
                trailing: {
                    HStack(spacing: ToneTokens.Spacing.space1) {
                        if viewModel.selectedSpace != nil && viewModel.pane != .search {
                            KBCreateMenuView(
                                createOptions: viewModel.createOptions,
                                parentContextLabel: viewModel.creationParentContextLabel,
                                canCreatePage: viewModel.canCreatePage,
                                canCreateTable: viewModel.canCreateTable,
                                isDisabled: viewModel.isLoading || viewModel.isCreatingNode,
                                onCreateBlankPage: {
                                    Task { await viewModel.createBlankPage() }
                                },
                                onCreateFromTemplate: { template in
                                    Task { await viewModel.createPageFromTemplate(template) }
                                },
                                onCreateTable: {
                                    Task { await viewModel.createTable() }
                                }
                            )
                        }

                        ToneIconButton(
                            systemImage: "arrow.clockwise",
                            accessibilityLabel: "刷新资料库",
                            isDisabled: viewModel.isLoading
                        ) {
                            Task {
                                await viewModel.refreshCurrentPane()
                            }
                        }
                        .accessibilityIdentifier("kb_refresh_btn")
                    }
                }
            )

            if viewModel.pane != .document {
                if viewModel.spaces.count > 1 {
                    spaceSelectorStrip
                }
                searchBar
            }

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if viewModel.isOffline {
                        ToneInlineBanner(
                            title: "当前处于离线模式",
                            message: "正在展示本地缓存的空间列表。",
                            tone: .neutral
                        )
                    }

                    if let notice = viewModel.nodeNotice {
                        ToneInlineBanner(
                            title: "节点提示",
                            message: notice,
                            tone: .neutral
                        )
                    }

                    if let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            viewModel.clearError()
                            Task {
                                await viewModel.load(
                                    initialSpaceSlug: viewModel.selectedSpace?.slug ?? initialSpaceSlug,
                                    initialPath: initialPath
                                )
                            }
                        }
                    }

                    switch viewModel.pane {
                    case .tree:
                        treeContent
                    case .document:
                        documentContent
                    case .search:
                        searchContent
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await viewModel.refreshCurrentPane()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneInteractivePopEnabled()
        .task(id: "\(initialSpaceSlug ?? "")::\(initialPath ?? "")") {
            if viewModel.spaces.isEmpty && !viewModel.isLoading {
                await viewModel.load(initialSpaceSlug: initialSpaceSlug, initialPath: initialPath)
            }
        }
    }

    private var headerTitle: String {
        switch viewModel.pane {
        case .tree:
            return viewModel.selectedSpace?.name ?? "资料库"
        case .document:
            return viewModel.openedDocument?.name ?? "文档阅读"
        case .search:
            return "资料搜索"
        }
    }

    private var headerSubtitle: String? {
        switch viewModel.pane {
        case .tree:
            return viewModel.currentDirectoryTitle
        case .document:
            if let docPath = viewModel.openedDocument?.path, docPath.contains("/") {
                return docPath
            }
            return viewModel.currentDirectoryTitle ?? viewModel.selectedSpace?.name
        case .search:
            return viewModel.selectedSpace?.name
        }
    }

    private var spaceSelectorStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(viewModel.spaces) { space in
                    ToneChip(
                        space.name.isEmpty ? space.slug : space.name,
                        isSelected: viewModel.selectedSpace?.slug == space.slug
                    ) {
                        Task { await viewModel.selectSpace(space) }
                    }
                    .accessibilityIdentifier("kb_space_chip_\(space.slug)")
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .padding(.vertical, ToneTokens.Spacing.space2)
        }
    }

    private var searchBar: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneTextField(
                placeholder: viewModel.selectedSpace == nil ? "搜索资料库文档" : "搜索当前空间文档",
                text: $viewModel.searchQuery,
                accessibilityIdentifier: "kb_search_input"
            )
            .onSubmit {
                Task { await viewModel.submitSearch() }
            }

            ToneButton(
                "搜索",
                variant: .secondary,
                isLoading: viewModel.isSearching,
                accessibilityIdentifier: "kb_search_btn"
            ) {
                Task { await viewModel.submitSearch() }
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.vertical, ToneTokens.Spacing.space2)
    }

    @ViewBuilder
    private var treeContent: some View {
        if let parentNode = viewModel.currentDirectoryNode, parentNode.resolvedKBDocumentID != nil {
            ToneCard(padding: 0) {
                Button {
                    Task { await viewModel.openCurrentDirectoryDocument() }
                } label: {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        Image(systemName: "doc.text")
                            .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            .frame(width: ToneTokens.TouchTargets.iconLg)

                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                            Text("阅读「\(parentNode.name)」正文")
                                .toneFont(.base, weight: .medium)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                .lineLimit(1)

                            Text("当前页面包含子节点，点此打开本页文档")
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                .lineLimit(1)
                        }

                        Spacer(minLength: ToneTokens.Spacing.space2)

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
                .accessibilityIdentifier("kb_open_current_page_btn")
            }
        }

        if viewModel.isLoading && viewModel.nodes.isEmpty {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在加载目录结构…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if viewModel.nodes.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "doc.text.magnifyingglass",
                    title: "暂无文档",
                    message: "当前目录下还没有可浏览的资料文件。"
                )
            }
        } else {
            ToneCard(padding: 0) {
                LazyVStack(spacing: 0) {
                    ForEach(Array(viewModel.nodes.enumerated()), id: \.element.id) { index, node in
                        if index > 0 {
                            ToneDivider(subtle: true)
                                .padding(.leading, ToneTokens.Spacing.space4)
                        }
                        nodeRow(node)
                    }
                }
            }
        }
    }

    private func nodeRow(_ node: FileTreeNode) -> some View {
        Button {
            Task { await viewModel.openNode(node) }
        } label: {
            HStack(spacing: ToneTokens.Spacing.space3) {
                Image(systemName: nodeIconName(for: node))
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    .frame(width: ToneTokens.TouchTargets.iconLg)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                    Text(node.name)
                        .toneFont(.base, weight: .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)

                    let meta = HumanFormat.joinCalm([
                        nodeKindLabel(for: node),
                        node.sizeBytes > 0 ? HumanFormat.byteSize(node.sizeBytes) : "",
                    ])
                    if !meta.isEmpty {
                        Text(meta)
                            .toneFont(.xs, weight: .regular, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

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
        .accessibilityIdentifier("kb_node_\(node.id)")
    }

    private func nodeIconName(for node: FileTreeNode) -> String {
        switch node.workspaceNodeKind {
        case .memoryProjectionFolder, .memoryProjectionFile:
            return "brain"
        case .table:
            return "tablecells"
        case .folder:
            return "folder"
        case .page:
            return node.kind == .directory ? "folder" : "doc.text"
        case .file:
            return "doc"
        case .unknown, .none:
            return node.kind == .directory ? "folder" : "doc.text"
        }
    }

    private func nodeKindLabel(for node: FileTreeNode) -> String {
        switch node.workspaceNodeKind {
        case .memoryProjectionFolder:
            return "记忆目录"
        case .memoryProjectionFile:
            return "记忆投影"
        case .table:
            return "数据表"
        case .folder:
            return "文件夹"
        case .page:
            if node.kind == .directory {
                return "页面目录"
            }
            return HumanFormat.mimeTypeLabel(node.mimeType) ?? "页面"
        case .file:
            return HumanFormat.mimeTypeLabel(node.mimeType) ?? "文件"
        case .unknown:
            return node.kind == .directory ? "目录" : "工作区节点"
        case .none:
            return node.kind == .file ? (HumanFormat.mimeTypeLabel(node.mimeType) ?? "") : "文件夹"
        }
    }

    @ViewBuilder
    private var documentContent: some View {
        if viewModel.isLoading && viewModel.openedDocument == nil {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在读取文档内容…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if let doc = viewModel.openedDocument {
            ToneCard {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        if let mimeLabel = HumanFormat.mimeTypeLabel(doc.mimeType) {
                            ToneBadge(mimeLabel, tone: .neutral)
                        }
                        if let gov = viewModel.openedGovernance {
                            ToneBadge(
                                KBViewModel.governanceStatusLabel(gov.status),
                                tone: gov.status.lowercased() == "published" ? .success : .neutral
                            )
                        }
                        Spacer()
                        if viewModel.isOpenedDocumentEditablePage {
                            if viewModel.isEditingDocument || viewModel.shouldShowEmptyPageStarter {
                                HStack(spacing: ToneTokens.Spacing.space2) {
                                    if !doc.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                        ToneButton(
                                            "取消",
                                            variant: .ghost,
                                            isDisabled: viewModel.isSavingDocument,
                                            accessibilityIdentifier: "kb_doc_cancel_edit_btn"
                                        ) {
                                            viewModel.cancelEditingOpenedDocument()
                                        }
                                    }
                                    ToneButton(
                                        "保存",
                                        variant: .primary,
                                        isLoading: viewModel.isSavingDocument,
                                        accessibilityIdentifier: "kb_doc_save_btn"
                                    ) {
                                        Task { await viewModel.saveOpenedDocument() }
                                    }
                                }
                            } else {
                                ToneButton(
                                    "编辑",
                                    variant: .secondary,
                                    accessibilityIdentifier: "kb_doc_edit_btn"
                                ) {
                                    viewModel.beginEditingOpenedDocument()
                                }
                            }
                        } else if doc.sizeBytes > 0 {
                            Text(HumanFormat.byteSize(doc.sizeBytes))
                                .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    }

                    if let gov = viewModel.openedGovernance, !gov.tags.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: ToneTokens.Spacing.space1_5) {
                                ForEach(gov.tags, id: \.self) { tag in
                                    ToneBadge(tag, tone: .info)
                                }
                            }
                        }
                    }

                    ToneDivider(subtle: true)

                    if viewModel.isOpenedDocumentEditablePage
                        && (viewModel.isEditingDocument || viewModel.shouldShowEmptyPageStarter) {
                        KBEditablePageBodyView(
                            title: $viewModel.documentDraftTitle,
                            content: $viewModel.documentDraftContent,
                            templates: viewModel.createOptions.pageTemplates,
                            showEmptyPageStarter: viewModel.shouldShowEmptyPageStarter,
                            isApplyingTemplate: viewModel.isSavingDocument,
                            onApplyTemplate: { template in
                                Task { await viewModel.applyEmptyPageTemplate(template) }
                            },
                            onBeginTyping: {
                                if !viewModel.isEditingDocument {
                                    viewModel.isEditingDocument = true
                                }
                            }
                        )
                    } else if doc.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text("此文件为二进制或空附件，请在桌面端查看完整预览。")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    } else if SpaceMediaSafetyPolicy.classify(path: doc.path, mimeType: doc.mimeType) == .markdown {
                        ToneMarkdownView(
                            blocks: viewModel.openedMarkdownBlocks,
                            isLazy: true,
                            onLoadMedia: { reference in
                                await viewModel.loadInlineMarkdownMedia(
                                    rawSource: reference.source,
                                    altText: reference.alt
                                )
                            }
                        )
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Text(doc.content)
                            .toneFont(.code, weight: .regular)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var searchContent: some View {
        if viewModel.isSearching {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在检索相关资料…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if viewModel.searchHits.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "magnifyingglass",
                    title: "未找到匹配文档",
                    message: "尝试更换关键词或切换工作空间后重新搜索。"
                )
            }
        } else {
            ToneCard(padding: 0) {
                LazyVStack(spacing: 0) {
                    ForEach(Array(viewModel.searchHits.enumerated()), id: \.element.id) { index, hit in
                        if index > 0 {
                            ToneDivider(subtle: true)
                                .padding(.leading, ToneTokens.Spacing.space4)
                        }
                        Button {
                            Task { await viewModel.openSearchHit(hit) }
                        } label: {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                Text(hit.title.isEmpty ? (hit.path ?? "文档") : hit.title)
                                    .toneFont(.base, weight: .medium)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                if !hit.snippet.isEmpty {
                                    Text(hit.snippet)
                                        .toneFont(.caption, weight: .regular)
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        .lineLimit(2)
                                }
                                let spaceTitle = viewModel.spaceDisplayName(for: hit.spaceSlug)
                                let meta = HumanFormat.joinCalm([spaceTitle, hit.path ?? ""])
                                if !meta.isEmpty {
                                    Text(meta)
                                        .toneFont(.xs, weight: .regular)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, ToneTokens.Spacing.space4)
                            .padding(.vertical, ToneTokens.Spacing.space3)
                            .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("kb_hit_\(hit.id)")
                    }
                }
            }
        }
    }
}
