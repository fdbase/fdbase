import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 spaces explorer with native `NavigationStack` swipe-back drill-down,
/// virtualized `ToneMarkdownView` read-only file preview, global/space search, and `ui-manifest` slots.
public struct SpacesRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: SpacesViewModel?
    private let initialSpaceSlug: String?

    public init(
        viewModel: SpacesViewModel? = nil,
        initialSpaceSlug: String? = nil
    ) {
        self.viewModel = viewModel
        self.initialSpaceSlug = initialSpaceSlug
    }

    public var body: some View {
        if let viewModel {
            SpacesContentView(viewModel: viewModel, initialSpaceSlug: initialSpaceSlug)
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "空间")
                Spacer()
                ToneEmptyState(
                    systemImage: "folder",
                    title: "空间已就绪",
                    message: "连接工作区后可浏览空间目录与文档。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private enum SpacesNavigationNode: Hashable {
    case tree(spaceSlug: String, path: String, depth: Int)
    case filePreview(spaceSlug: String, path: String)
    case search(query: String, spaceSlug: String?)
}

private struct SpacesTreeSnapshot {
    let spaceName: String
    let path: String
    let nodes: [FileTreeNode]
}

private struct SpacesFilePreviewSnapshot {
    let title: String
    let subtitle: String?
    let file: FileContent?
    let markdownBlocks: [ToneIdentifiedMarkdownBlock]
    let media: ToneLoadedMedia?
    let unsupported: SpaceBinaryPreviewMetadata?
}

private struct SpacesSearchSnapshot {
    let hits: [SearchHit]
    let isShowingOffline: Bool
}

private struct SpacesContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable var viewModel: SpacesViewModel
    let initialSpaceSlug: String?

    @State private var navigationStack: [SpacesNavigationNode] = []
    @State private var isSyncingStack: Bool = false

    var body: some View {
        NavigationStack(path: $navigationStack) {
            paneContainer(for: .list)
                #if os(iOS)
                .toolbar(.hidden, for: .navigationBar)
                #endif
                .navigationDestination(for: SpacesNavigationNode.self) { node in
                    Group {
                        switch node {
                        case let .tree(spaceSlug, path, _):
                            SpacesTreeDestinationView(
                                viewModel: viewModel,
                                spaceSlug: spaceSlug,
                                path: path,
                                onNavigateBack: {
                                    Task {
                                        _ = await viewModel.navigateUp()
                                        syncStackFromViewModel()
                                    }
                                }
                            )
                        case let .filePreview(spaceSlug, path):
                            SpacesFilePreviewDestinationView(
                                viewModel: viewModel,
                                spaceSlug: spaceSlug,
                                path: path,
                                onNavigateBack: {
                                    Task {
                                        _ = await viewModel.navigateUp()
                                        syncStackFromViewModel()
                                    }
                                }
                            )
                        case .search:
                            SpacesSearchDestinationView(
                                viewModel: viewModel,
                                onNavigateBack: {
                                    Task {
                                        _ = await viewModel.navigateUp()
                                        syncStackFromViewModel()
                                    }
                                }
                            )
                        }
                    }
                    #if os(iOS)
                    .toolbar(.hidden, for: .navigationBar)
                    #endif
                    .toneInteractivePopEnabled()
                }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneIROntologyRuntime(viewModel.ontologyRuntime)
        .task(id: initialSpaceSlug) {
            if viewModel.spaces.isEmpty && !viewModel.isLoading {
                await viewModel.loadSpaces()
            }
            if let initialSpaceSlug, !initialSpaceSlug.isEmpty {
                await viewModel.openSpaceBySlug(initialSpaceSlug)
                syncStackFromViewModel()
            }
        }
        .onChange(of: viewModel.pane) { _, _ in
            syncStackFromViewModel()
        }
        .onChange(of: viewModel.currentPath) { _, _ in
            syncStackFromViewModel()
        }
        .onChange(of: viewModel.previewFile?.path) { _, _ in
            syncStackFromViewModel()
        }
        .onChange(of: viewModel.previewMedia?.filename) { _, _ in
            syncStackFromViewModel()
        }
        .onChange(of: viewModel.unsupportedPreviewMetadata?.path) { _, _ in
            syncStackFromViewModel()
        }
        .onChange(of: navigationStack) { oldStack, newStack in
            guard !isSyncingStack else { return }
            if newStack.count < oldStack.count {
                let steps = oldStack.count - newStack.count
                Task {
                    for _ in 0..<steps {
                        _ = await viewModel.navigateUp()
                    }
                    syncStackFromViewModel()
                }
            }
        }
    }

    private func syncStackFromViewModel() {
        let desired = buildDesiredStack()
        guard navigationStack != desired else { return }
        isSyncingStack = true
        navigationStack = desired
        Task { @MainActor in
            isSyncingStack = false
        }
    }

    private func buildDesiredStack() -> [SpacesNavigationNode] {
        var stack: [SpacesNavigationNode] = []
        if let space = viewModel.activeSpace {
            for (depth, ancestorPath) in viewModel.pathStack.enumerated() {
                stack.append(.tree(spaceSlug: space.slug, path: ancestorPath, depth: depth))
            }
            if viewModel.pane == .tree || viewModel.pane == .filePreview || viewModel.pane == .search {
                stack.append(
                    .tree(
                        spaceSlug: space.slug,
                        path: viewModel.currentPath,
                        depth: viewModel.pathStack.count
                    )
                )
            }
            if viewModel.pane == .filePreview {
                stack.append(
                    .filePreview(
                        spaceSlug: space.slug,
                        path: viewModel.previewFile?.path
                            ?? viewModel.unsupportedPreviewMetadata?.path
                            ?? viewModel.previewMedia?.filename
                            ?? ""
                    )
                )
            }
        }
        if viewModel.pane == .search {
            stack.append(.search(query: viewModel.searchQuery, spaceSlug: viewModel.activeSpace?.slug))
        }
        return stack
    }

    private func paneContainer(for targetPane: SpacesPane) -> some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: headerTitle(for: targetPane),
                subtitle: headerSubtitle(for: targetPane),
                leading: {
                    if targetPane != .list {
                        ToneIconButton(
                            systemImage: "chevron.left",
                            accessibilityLabel: "返回上一级"
                        ) {
                            Task {
                                _ = await viewModel.navigateUp()
                                syncStackFromViewModel()
                            }
                        }
                        .accessibilityIdentifier("spaces_back_btn")
                    }
                },
                trailing: {
                    if targetPane == .list {
                        ToneIconButton(
                            systemImage: "arrow.clockwise",
                            accessibilityLabel: "刷新空间列表",
                            isDisabled: viewModel.isLoading
                        ) {
                            Task { await viewModel.loadSpaces() }
                        }
                        .accessibilityIdentifier("spaces_refresh_btn")
                    }
                }
            )

            if targetPane != .filePreview {
                SpacesSearchBarView(viewModel: viewModel)
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if viewModel.isOffline {
                        ToneInlineBanner(
                            title: "当前处于离线模式",
                            message: "正在展示本地缓存的空间列表。",
                            tone: .neutral
                        )
                    }

                    if let error = viewModel.error, viewModel.pane == targetPane {
                        ToneHumanErrorView(error: error) {
                            Task { await viewModel.retryCurrentPane() }
                        }
                    }

                    spacesListContent
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await viewModel.loadSpaces()
            }
        }
        .background(theme.colors.bg.color(for: colorScheme))
    }

    private func headerTitle(for targetPane: SpacesPane) -> String {
        switch targetPane {
        case .list:
            return "空间"
        case .tree:
            return viewModel.activeSpace?.name ?? "目录"
        case .filePreview:
            return viewModel.previewFile?.name
                ?? viewModel.previewMedia?.title
                ?? viewModel.unsupportedPreviewMetadata?.name
                ?? "文档预览"
        case .search:
            return "搜索结果"
        }
    }

    private func headerSubtitle(for targetPane: SpacesPane) -> String? {
        switch targetPane {
        case .tree:
            return viewModel.currentPath.isEmpty ? nil : viewModel.currentPath
        case .filePreview:
            return viewModel.previewFile?.path
                ?? viewModel.previewMedia?.filename
                ?? viewModel.unsupportedPreviewMetadata?.path
        default:
            return nil
        }
    }

    private var hasSpaceExtensions: Bool {
        !viewModel.nativeWidgets.isEmpty
            || !viewModel.dynamicSlots.isEmpty
            || !viewModel.fallbackCards.isEmpty
    }

    @ViewBuilder
    private var spacesListContent: some View {
        if viewModel.isLoading && viewModel.spaces.isEmpty {
            ToneSkeletonCard(lineCount: 2)
            ToneSkeletonCard(lineCount: 2)
        } else if viewModel.spaces.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "folder",
                    title: "暂无可用空间",
                    message: "当前账号尚未加入任何团队空间。"
                )
            }
        } else {
            ForEach(viewModel.spaces) { space in
                Button {
                    Task { await viewModel.openSpace(space) }
                } label: {
                    ToneCard {
                        HStack(spacing: ToneTokens.Spacing.space3) {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                Text(space.name)
                                    .toneFont(.base, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                if let desc = space.description, !desc.isEmpty {
                                    Text(desc)
                                        .toneFont(.caption, weight: .regular)
                                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                        .lineLimit(2)
                                }
                            }
                            Spacer(minLength: ToneTokens.Spacing.space2)
                            Text("\(space.fileCount) 项")
                                .toneFont(.xs, weight: .medium, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            Image(systemName: "chevron.right")
                                .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    }
                }
                .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                .accessibilityIdentifier("space_row_\(space.slug)")
            }
        }

        if hasSpaceExtensions {
            SpacesExtensionsSectionView(viewModel: viewModel)
        }
    }
}

private struct SpacesSearchBarView: View {
    @Bindable var viewModel: SpacesViewModel

    var body: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneTextField(
                placeholder: viewModel.activeSpace == nil ? "搜索全部空间文档" : "搜索当前空间",
                text: $viewModel.searchQuery,
                accessibilityIdentifier: "spaces_search_input"
            )
            .onSubmit {
                Task { await viewModel.submitSearch() }
            }

            ToneButton(
                "搜索",
                variant: .secondary,
                isLoading: viewModel.isSearching,
                isDisabled: viewModel.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                accessibilityIdentifier: "spaces_search_btn"
            ) {
                Task { await viewModel.submitSearch() }
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.top, ToneTokens.Spacing.space3)
    }
}

private struct SpacesExtensionsSectionView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let viewModel: SpacesViewModel

    var body: some View {
        LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            Text("扩展功能")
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

            ForEach(viewModel.nativeWidgets) { widget in
                ToneIRDocumentView(
                    document: widget.document,
                    callbacks: viewModel.makeToneIRCallbacks(expectedExtensionID: widget.slot.extensionID)
                )
            }

            ForEach(viewModel.dynamicSlots) { item in
                DynamicToneIRSlotView(
                    controller: viewModel.dynamicController(for: item),
                    onOpenApproval: { approvalID in
                        viewModel.openApprovalDetail(approvalID)
                    },
                    onOpenExternalURL: { url in
                        viewModel.openExternalURL(url)
                    }
                )
            }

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
}

/// Destination view snapshotting directory tree state so outgoing navigation nodes
/// never flash or mutate mid-push/pop.
private struct SpacesTreeDestinationView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable var viewModel: SpacesViewModel
    let spaceSlug: String
    let path: String
    let onNavigateBack: () -> Void

    @State private var snapshot: SpacesTreeSnapshot?

    private var isActiveNode: Bool {
        viewModel.pane == .tree
            && viewModel.activeSpace?.slug == spaceSlug
            && viewModel.currentPath == path
    }

    private var displayedSpaceName: String {
        if isActiveNode, let activeName = viewModel.activeSpace?.name, !activeName.isEmpty {
            return activeName
        }
        return snapshot?.spaceName ?? viewModel.spaceDisplayName(for: spaceSlug)
    }

    private var displayedPath: String {
        isActiveNode ? viewModel.currentPath : (snapshot?.path ?? path)
    }

    private var displayedNodes: [FileTreeNode] {
        isActiveNode ? viewModel.treeNodes : (snapshot?.nodes ?? [])
    }

    private var hasSpaceExtensions: Bool {
        !viewModel.nativeWidgets.isEmpty
            || !viewModel.dynamicSlots.isEmpty
            || !viewModel.fallbackCards.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: displayedSpaceName.isEmpty ? "目录" : displayedSpaceName,
                subtitle: displayedPath.isEmpty ? nil : displayedPath,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回上一级",
                        action: onNavigateBack
                    )
                    .accessibilityIdentifier("spaces_back_btn")
                }
            )

            SpacesSearchBarView(viewModel: viewModel)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if isActiveNode && viewModel.isOffline {
                        ToneInlineBanner(
                            title: "当前处于离线模式",
                            message: "正在展示本地缓存的空间列表。",
                            tone: .neutral
                        )
                    }

                    if isActiveNode, let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            Task { await viewModel.retryCurrentPane() }
                        }
                    }

                    if isActiveNode && viewModel.isLoading && displayedNodes.isEmpty {
                        ToneSkeletonCard(lineCount: 4)
                    } else if displayedNodes.isEmpty {
                        ToneCard {
                            ToneEmptyState(
                                systemImage: "doc",
                                title: "当前目录为空",
                                message: "此目录下暂无文件或子目录。"
                            )
                        }
                    } else {
                        ToneCard(padding: 0) {
                            LazyVStack(spacing: 0) {
                                ForEach(Array(displayedNodes.enumerated()), id: \.element.id) { index, node in
                                    if index > 0 {
                                        ToneDivider(subtle: true)
                                            .padding(.leading, ToneTokens.Spacing.space4)
                                    }
                                    Button {
                                        Task { await viewModel.openTreeNode(node) }
                                    } label: {
                                        HStack(spacing: ToneTokens.Spacing.space3) {
                                            Image(systemName: treeNodeIcon(for: node))
                                                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .regular))
                                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                                .accessibilityHidden(true)

                                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                                                Text(node.name)
                                                    .toneFont(.base, weight: .medium)
                                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                                    .lineLimit(1)

                                                if node.kind == .file {
                                                    Text(HumanFormat.byteSize(node.sizeBytes))
                                                        .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                                }
                                            }

                                            Spacer()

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
                                    .accessibilityIdentifier("space_node_\(node.name)")
                                }
                            }
                        }
                    }

                    if hasSpaceExtensions {
                        SpacesExtensionsSectionView(viewModel: viewModel)
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await viewModel.retryCurrentPane()
            }
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .onAppear {
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.treeNodes) { _, _ in
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.currentPath) { _, _ in
            captureSnapshotIfActive()
        }
    }

    private func captureSnapshotIfActive() {
        guard isActiveNode else { return }
        snapshot = SpacesTreeSnapshot(
            spaceName: viewModel.activeSpace?.name ?? viewModel.spaceDisplayName(for: spaceSlug),
            path: viewModel.currentPath,
            nodes: viewModel.treeNodes
        )
    }

    private func treeNodeIcon(for node: FileTreeNode) -> String {
        guard node.kind == .file else { return "folder" }
        switch SpaceMediaSafetyPolicy.classify(path: node.path, mimeType: node.mimeType) {
        case .image:
            return "photo"
        case .pdf:
            return "doc.richtext"
        case .markdown, .text:
            return "doc.text"
        case .unsupportedBinary:
            return "doc"
        }
    }
}

/// Destination view snapshotting viewed file preview & pre-parsed Markdown blocks so outgoing
/// file previews stay stable throughout pop animations.
private struct SpacesFilePreviewDestinationView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @Bindable var viewModel: SpacesViewModel
    let spaceSlug: String
    let path: String
    let onNavigateBack: () -> Void

    @State private var snapshot: SpacesFilePreviewSnapshot?

    private var isActiveNode: Bool {
        viewModel.pane == .filePreview && viewModel.activeSpace?.slug == spaceSlug
    }

    private var effectiveFile: FileContent? {
        isActiveNode ? viewModel.previewFile : snapshot?.file
    }

    private var effectiveMarkdownBlocks: [ToneIdentifiedMarkdownBlock] {
        isActiveNode ? viewModel.previewMarkdownBlocks : (snapshot?.markdownBlocks ?? [])
    }

    private var effectiveMedia: ToneLoadedMedia? {
        isActiveNode ? viewModel.previewMedia : snapshot?.media
    }

    private var effectiveUnsupported: SpaceBinaryPreviewMetadata? {
        isActiveNode ? viewModel.unsupportedPreviewMetadata : snapshot?.unsupported
    }

    private var headerTitle: String {
        if isActiveNode {
            return viewModel.previewFile?.name
                ?? viewModel.previewMedia?.title
                ?? viewModel.unsupportedPreviewMetadata?.name
                ?? "文档预览"
        }
        return snapshot?.title ?? "文档预览"
    }

    private var headerSubtitle: String? {
        if isActiveNode {
            return viewModel.previewFile?.path
                ?? viewModel.previewMedia?.filename
                ?? viewModel.unsupportedPreviewMetadata?.path
        }
        return snapshot?.subtitle ?? (path.isEmpty ? nil : path)
    }

    private var hasSpaceExtensions: Bool {
        !viewModel.nativeWidgets.isEmpty
            || !viewModel.dynamicSlots.isEmpty
            || !viewModel.fallbackCards.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: headerTitle,
                subtitle: headerSubtitle,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回上一级",
                        action: onNavigateBack
                    )
                    .accessibilityIdentifier("spaces_back_btn")
                }
            )

            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if isActiveNode, let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            Task { await viewModel.retryCurrentPane() }
                        }
                    }

                    previewBody
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await viewModel.retryCurrentPane()
            }
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .onAppear {
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.previewFile?.path) { _, _ in
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.previewMedia?.filename) { _, _ in
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.unsupportedPreviewMetadata?.path) { _, _ in
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.isLoading) { _, isLoading in
            if !isLoading {
                captureSnapshotIfActive()
            }
        }
    }

    @ViewBuilder
    private var previewBody: some View {
        if isActiveNode && viewModel.isLoading && effectiveFile == nil && effectiveMedia == nil && effectiveUnsupported == nil {
            ToneSkeletonCard(lineCount: 5)
        } else if let media = effectiveMedia {
            ToneCard {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Text(HumanFormat.byteSize(media.sizeBytes))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        if let mimeLabel = HumanFormat.mimeTypeLabel(media.mimeType) {
                            ToneBadge(mimeLabel, tone: .neutral)
                        }
                        Spacer()
                        ToneBadge("只读预览", tone: .neutral)
                    }

                    ToneDivider(subtle: true)

                    switch media.kind {
                    case .image:
                        ToneImagePreviewView(media: media)
                    case .pdf:
                        TonePDFPreviewView(media: media, compactInline: false)
                    }
                }
            }
        } else if let meta = effectiveUnsupported {
            ToneCard {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Text(HumanFormat.byteSize(meta.sizeBytes))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        if let mimeLabel = HumanFormat.mimeTypeLabel(meta.mimeType) {
                            ToneBadge(mimeLabel, tone: .neutral)
                        }
                        Spacer()
                        ToneBadge("只读安全保护", tone: .neutral)
                    }

                    ToneDivider(subtle: true)

                    ToneEmptyState(
                        systemImage: meta.isBlockedActiveType ? "shield.slash" : "doc",
                        title: meta.isBlockedActiveType ? "不支持内联渲染此文件类型" : "暂不支持移动端内联预览",
                        message: meta.isBlockedActiveType
                            ? "为防范脚本风险，此类活动文档不会在移动端内联执行，请在桌面端受控环境中查看。"
                            : "此二进制文件暂不支持移动端直接预览，请在电脑端打开查看。"
                    )
                }
            }
        } else if let file = effectiveFile {
            ToneCard {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Text(HumanFormat.byteSize(file.sizeBytes))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        if let mimeLabel = HumanFormat.mimeTypeLabel(file.mimeType) {
                            ToneBadge(mimeLabel, tone: .neutral)
                        }
                        Spacer()
                        ToneBadge("只读预览", tone: .neutral)
                    }

                    ToneDivider(subtle: true)

                    if file.content.isEmpty {
                        Text("（空文档）")
                            .toneFont(.base, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else if SpaceMediaSafetyPolicy.classify(path: file.path, mimeType: file.mimeType) == .markdown {
                        ToneMarkdownView(
                            blocks: effectiveMarkdownBlocks,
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
                        Text(file.content)
                            .toneFont(.code, weight: .regular)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }

            if hasSpaceExtensions {
                SpacesExtensionsSectionView(viewModel: viewModel)
            }
        } else {
            ToneCard {
                ToneEmptyState(
                    systemImage: "doc.questionmark",
                    title: "暂无可预览内容",
                    message: "请返回目录重新选择文件。"
                )
            }
        }
    }

    private func captureSnapshotIfActive() {
        guard isActiveNode else { return }
        guard viewModel.previewFile != nil
            || viewModel.previewMedia != nil
            || viewModel.unsupportedPreviewMetadata != nil else {
            return
        }
        snapshot = SpacesFilePreviewSnapshot(
            title: headerTitle,
            subtitle: headerSubtitle,
            file: viewModel.previewFile,
            markdownBlocks: viewModel.previewMarkdownBlocks,
            media: viewModel.previewMedia,
            unsupported: viewModel.unsupportedPreviewMetadata
        )
    }
}

/// Destination view snapshotting search hits so outgoing search views never blank mid-pop.
private struct SpacesSearchDestinationView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: SpacesViewModel
    let onNavigateBack: () -> Void

    @State private var snapshot: SpacesSearchSnapshot?

    private var isActiveNode: Bool {
        viewModel.pane == .search
    }

    private var displayedHits: [SearchHit] {
        isActiveNode ? viewModel.searchHits : (snapshot?.hits ?? [])
    }

    private var isShowingOfflineResults: Bool {
        isActiveNode ? viewModel.isShowingOfflineSearchResults : (snapshot?.isShowingOffline ?? false)
    }

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: "搜索结果",
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回上一级",
                        action: onNavigateBack
                    )
                    .accessibilityIdentifier("spaces_back_btn")
                }
            )

            SpacesSearchBarView(viewModel: viewModel)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if viewModel.isOffline {
                        ToneInlineBanner(
                            title: isShowingOfflineResults ? "正在显示离线缓存搜索结果" : "当前处于离线模式",
                            message: isShowingOfflineResults
                                ? "当前网络暂不可用，已从本机离线索引为您毫秒级检索匹配内容。"
                                : "正在展示本地缓存的空间列表。",
                            tone: .neutral
                        )
                    }

                    if isActiveNode, let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            Task { await viewModel.retryCurrentPane() }
                        }
                    }

                    if isActiveNode && viewModel.isSearching {
                        ToneSkeletonCard(lineCount: 3)
                    } else if displayedHits.isEmpty {
                        ToneCard {
                            ToneEmptyState(
                                systemImage: "magnifyingglass",
                                title: "未找到相关内容",
                                message: "请尝试更换关键词后重新搜索。"
                            )
                        }
                    } else {
                        LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ForEach(displayedHits) { hit in
                                Button {
                                    Task { await viewModel.openSearchHit(hit) }
                                } label: {
                                    ToneCard {
                                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                            HStack(spacing: ToneTokens.Spacing.space2) {
                                                Text(hit.title)
                                                    .toneFont(.base, weight: .semibold)
                                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                                    .lineLimit(1)
                                                Spacer()
                                                let displayBadge = viewModel.spaceDisplayName(for: hit.spaceSlug)
                                                if !displayBadge.isEmpty {
                                                    ToneBadge(displayBadge, tone: .neutral)
                                                }
                                            }

                                            if !hit.snippet.isEmpty {
                                                Text(hit.snippet)
                                                    .toneFont(.caption, weight: .regular)
                                                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                                    .lineLimit(3)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                                .accessibilityIdentifier("space_search_hit_\(hit.id)")
                            }
                        }
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .onAppear {
            captureSnapshotIfActive()
        }
        .onChange(of: viewModel.searchHits) { _, _ in
            captureSnapshotIfActive()
        }
    }

    private func captureSnapshotIfActive() {
        guard isActiveNode else { return }
        snapshot = SpacesSearchSnapshot(
            hits: viewModel.searchHits,
            isShowingOffline: viewModel.isShowingOfflineSearchResults
        )
    }
}

#if DEBUG
#Preview("Spaces · Light") {
    SpacesRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.light)
}

#Preview("Spaces · Dark") {
    SpacesRootView()
        .toneTheme(ToneTheme())
        .preferredColorScheme(.dark)
}
#endif
