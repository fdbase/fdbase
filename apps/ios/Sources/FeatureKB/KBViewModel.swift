import FDBCore
import Foundation
import ToneUI

public enum KBPane: String, Sendable, Equatable, Hashable {
    case tree
    case document
    case search
}

@Observable
@MainActor
public final class KBViewModel {
    public var pane: KBPane = .tree
    public var spaces: [SpaceSummary] = []
    public var selectedSpace: SpaceSummary?
    public var currentPath: String = ""
    public var pathStack: [String] = []
    public private(set) var currentDirectoryNode: FileTreeNode?
    public var nodes: [FileTreeNode] = []
    public var openedDocument: FileContent?
    public private(set) var openedMarkdownBlocks: [ToneIdentifiedMarkdownBlock] = []
    public var openedGovernance: KBFileGovernance?
    public var searchQuery: String = ""
    public var searchHits: [SearchHit] = []

    public var isLoading: Bool = false
    public var isSearching: Bool = false
    public var isOffline: Bool = false
    public var error: HumanError?
    public var nodeNotice: String?

    public var createOptions: WorkspaceCreateOptionsResponse = .defaultFallback()
    public var isCreatingNode: Bool = false
    public var isSavingDocument: Bool = false
    public var isEditingDocument: Bool = false
    public var openedDocumentID: String?
    public var openedDocumentNodeKind: WorkspaceNodeKind?
    public var documentDraftTitle: String = ""
    public var documentDraftContent: String = ""

    let endpoint: ServerEndpoint
    let apiClient: any FDBAPIClientProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    let onSessionExpired: (@MainActor () -> Void)?
    let onOpenDeepLink: (@MainActor (String) -> Void)?

    @ObservationIgnored
    private var directoryNodeStack: [FileTreeNode?] = []
    @ObservationIgnored
    private var inlineMediaCache: [String: ToneLoadedMedia] = [:]

    public var currentDirectoryTitle: String? {
        if let name = ResilientDecode.nonBlank(currentDirectoryNode?.name) {
            return name
        }
        return ResilientDecode.nonBlank(currentPath)
    }

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        onSessionExpired: (@MainActor () -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.offlineCacheStore = offlineCacheStore
        self.onSessionExpired = onSessionExpired
        self.onOpenDeepLink = onOpenDeepLink
    }

    public func load(initialSpaceSlug: String? = nil, initialPath: String? = nil) async {
        isLoading = true
        error = nil

        do {
            let fetched = try await apiClient.listSpaces(endpoint: endpoint)
            try? await offlineCacheStore.cacheSpaces(fetched, for: endpoint.serverID)
            spaces = fetched
            isOffline = false

            let resolvedSpace: SpaceSummary?
            if let slug = ResilientDecode.nonBlank(initialSpaceSlug) {
                resolvedSpace = fetched.first(where: { $0.slug == slug })
                    ?? SpaceSummary(id: slug, slug: slug, name: slug)
            } else {
                resolvedSpace = selectedSpace ?? fetched.first
            }

            if let space = resolvedSpace {
                selectedSpace = space
                await loadCreateOptions(for: space)
                if let filePath = ResilientDecode.nonBlank(initialPath) {
                    await openFile(spaceSlug: space.slug, path: filePath)
                } else {
                    await loadTree(space: space, path: "", nextStack: [])
                }
            } else {
                isLoading = false
            }
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain {
                isLoading = false
                self.error = presented
                onSessionExpired?()
                return
            }
            let cached = (try? await offlineCacheStore.readSpaces(for: endpoint.serverID)) ?? []
            spaces = cached
            if selectedSpace == nil {
                selectedSpace = cached.first
            }
            isLoading = false
            isOffline = true
            self.error = cached.isEmpty ? presented : nil
        }
    }

    public func selectSpace(_ space: SpaceSummary) async {
        selectedSpace = space
        resetOpenedDocumentState()
        nodeNotice = nil
        searchHits = []
        await loadCreateOptions(for: space)
        await loadTree(space: space, path: "", nextStack: [], directoryNode: nil, nextDirectoryStack: [])
    }

    public func openNode(_ node: FileTreeNode) async {
        guard let space = selectedSpace else { return }
        nodeNotice = nil

        if node.kind == .directory || node.workspaceNodeKind?.isContainerKind == true {
            let nextStack = pathStack + [currentPath]
            let nextDirStack = directoryNodeStack + [currentDirectoryNode]
            await loadTree(
                space: space,
                path: node.path,
                nextStack: nextStack,
                directoryNode: node,
                nextDirectoryStack: nextDirStack
            )
            return
        }

        guard let nodeKind = node.workspaceNodeKind else {
            await openFile(spaceSlug: space.slug, path: node.path)
            return
        }

        switch nodeKind {
        case .page, .file:
            if let docID = node.resolvedKBDocumentID {
                await openFile(spaceSlug: space.slug, path: docID, nodeKind: nodeKind)
            } else {
                nodeNotice = "「\(node.name)」尚未关联可阅读的文档内容。"
            }
        case .table:
            if let onOpenDeepLink,
               let deepLink = WorkspaceTargetURI.canonicalDeepLink(for: node, spaceSlug: space.slug) {
                onOpenDeepLink(deepLink)
            } else {
                nodeNotice = "「\(node.name)」为数据表节点，请前往数据表模块查看。"
            }
        case .memoryProjectionFile:
            if let onOpenDeepLink,
               let deepLink = WorkspaceTargetURI.canonicalDeepLink(for: node, spaceSlug: space.slug) {
                onOpenDeepLink(deepLink)
            } else {
                nodeNotice = "「\(node.name)」为只读记忆投影，请前往记忆模块查看。"
            }
        case .folder, .memoryProjectionFolder:
            let nextStack = pathStack + [currentPath]
            let nextDirStack = directoryNodeStack + [currentDirectoryNode]
            await loadTree(
                space: space,
                path: node.path,
                nextStack: nextStack,
                directoryNode: node,
                nextDirectoryStack: nextDirStack
            )
        case .unknown:
            if let onOpenDeepLink,
               let deepLink = WorkspaceTargetURI.canonicalDeepLink(for: node, spaceSlug: space.slug) {
                onOpenDeepLink(deepLink)
            } else {
                nodeNotice = "「\(node.name)」暂不支持在资料库中直接预览。"
            }
        }
    }

    /// Opens the backing KB document of a workspace node (such as a parent page that also has children).
    public func openNodeDocument(_ node: FileTreeNode) async {
        guard let space = selectedSpace else { return }
        nodeNotice = nil
        if let docID = node.resolvedKBDocumentID {
            await openFile(spaceSlug: space.slug, path: docID, nodeKind: node.workspaceNodeKind ?? .page)
        } else if let onOpenDeepLink,
                  let deepLink = WorkspaceTargetURI.canonicalDeepLink(for: node, spaceSlug: space.slug) {
            onOpenDeepLink(deepLink)
        } else {
            nodeNotice = "「\(node.name)」尚未关联可阅读的文档内容。"
        }
    }

    /// Opens the backing KB document for the currently drilled-into directory node when it is a page with children.
    public func openCurrentDirectoryDocument() async {
        guard let directoryNode = currentDirectoryNode else { return }
        await openNodeDocument(directoryNode)
    }

    public func openFile(
        spaceSlug: String,
        path: String,
        nodeKind: WorkspaceNodeKind? = nil
    ) async {
        pane = .document
        resetOpenedDocumentState()
        openedDocumentID = path
        openedDocumentNodeKind = nodeKind
        isLoading = true
        error = nil

        let currentEndpoint = endpoint
        let client = apiClient
        async let fileFetch: Result<FileContent, any Error> = {
            do {
                return .success(try await client.fetchSpaceFile(endpoint: currentEndpoint, spaceSlug: spaceSlug, path: path))
            } catch {
                return .failure(error)
            }
        }()
        async let govFetch: KBFileGovernance? = {
            try? await client.fetchFileGovernance(endpoint: currentEndpoint, spaceSlug: spaceSlug, path: path)
        }()

        let fileResult = await fileFetch
        let governance = await govFetch

        switch fileResult {
        case let .success(file):
            applyOpenedDocument(file, documentID: path, nodeKind: nodeKind, governance: governance)
            isLoading = false
            isOffline = false
            error = nil
        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            isLoading = false
            error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func submitSearch() async {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        pane = .search
        isSearching = true
        error = nil

        do {
            let hits = try await apiClient.search(
                endpoint: endpoint,
                query: trimmed,
                spaceSlug: selectedSpace?.slug,
                limit: 30
            )
            searchHits = hits
            isSearching = false
            isOffline = false
        } catch {
            let presented = HumanError.present(anyError: error)
            isSearching = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func openSearchHit(_ hit: SearchHit) async {
        guard let path = ResilientDecode.nonBlank(hit.path) else { return }
        if let matched = spaces.first(where: { $0.slug == hit.spaceSlug }) {
            selectedSpace = matched
        } else if !hit.spaceSlug.isEmpty {
            selectedSpace = SpaceSummary(id: hit.spaceSlug, slug: hit.spaceSlug, name: hit.spaceSlug)
        }
        await openFile(spaceSlug: hit.spaceSlug, path: path)
    }

    /// Returns `true` if internal hierarchy moved up; `false` when caller should exit KB.
    @discardableResult
    public func navigateUp() async -> Bool {
        switch pane {
        case .document:
            pane = .tree
            resetOpenedDocumentState()
            error = nil
            if nodes.isEmpty, let space = selectedSpace {
                await loadTree(space: space, path: currentPath, nextStack: pathStack)
            }
            return true
        case .search:
            pane = .tree
            searchHits = []
            error = nil
            return true
        case .tree:
            if let space = selectedSpace, let parentPath = pathStack.last {
                let remaining = Array(pathStack.dropLast())
                let previousDirectory = directoryNodeStack.last ?? nil
                let remainingDirStack = directoryNodeStack.isEmpty ? [] : Array(directoryNodeStack.dropLast())
                await loadTree(
                    space: space,
                    path: parentPath,
                    nextStack: remaining,
                    directoryNode: previousDirectory,
                    nextDirectoryStack: remainingDirStack
                )
                return true
            }
            return false
        }
    }

    public func openDeepLink(_ uri: String) {
        onOpenDeepLink?(uri)
    }

    public func clearError() {
        error = nil
    }

    public func clearNodeNotice() {
        nodeNotice = nil
    }

    public func refreshCurrentPane() async {
        switch pane {
        case .tree:
            if let space = selectedSpace {
                await loadTree(space: space, path: currentPath, nextStack: pathStack)
            } else {
                await load()
            }
        case .document:
            if let space = selectedSpace, let docPath = openedDocument?.path, !docPath.isEmpty {
                await openFile(spaceSlug: space.slug, path: docPath)
            } else if let space = selectedSpace {
                await loadTree(space: space, path: currentPath, nextStack: pathStack)
            } else {
                await load()
            }
        case .search:
            await submitSearch()
        }
    }

    /// Resolves a calm human-readable space name instead of leaking raw technical slugs on L0 search rows.
    public func spaceDisplayName(for slug: String) -> String {
        let trimmed = slug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let matched = spaces.first(where: { $0.slug == trimmed }), !matched.name.isEmpty {
            return matched.name
        }
        if let selected = selectedSpace, selected.slug == trimmed, !selected.name.isEmpty {
            return selected.name
        }
        if trimmed.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }) {
            return trimmed
        }
        return "工作空间"
    }

    /// Loads an authenticated inline Markdown image/PDF reference relative to the opened KB document.
    public func loadInlineMarkdownMedia(
        rawSource: String,
        altText: String
    ) async -> ToneMarkdownMediaLoadOutcome {
        guard case let .spaceFile(spaceSlug, path)? = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
            rawSource: rawSource,
            allowedBaseURL: endpoint.baseURL,
            activeSpaceSlug: selectedSpace?.slug,
            documentPath: openedDocument?.path
        ) else {
            return .blocked
        }

        let cacheKey = "\(spaceSlug)::\(path)"
        if let cached = inlineMediaCache[cacheKey] {
            return .loaded(cached)
        }

        do {
            let binary = try await apiClient.downloadSpaceFile(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                path: path,
                maxBytes: SpaceMediaSafetyPolicy.defaultMaxPreviewBytes
            )
            guard let verifiedKind = SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: binary.data,
                declaredMimeType: binary.mimeType,
                path: binary.path
            ) else {
                return .blocked
            }

            let previewKind: TonePreviewMediaKind = verifiedKind == .pdf ? .pdf : .image
            let loaded = ToneLoadedMedia(
                kind: previewKind,
                title: altText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? binary.name : altText,
                filename: SpaceMediaSafetyPolicy.sanitizedPreviewFilename(path: binary.path, fallbackKind: verifiedKind),
                mimeType: binary.mimeType,
                sizeBytes: binary.sizeBytes,
                data: binary.data
            )
            if inlineMediaCache.count >= 24 {
                inlineMediaCache.removeAll(keepingCapacity: true)
            }
            inlineMediaCache[cacheKey] = loaded
            return .loaded(loaded)
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
            return .failed
        }
    }

    public static func governanceStatusLabel(_ rawStatus: String) -> String {
        switch rawStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "published", "verified", "approved":
            return "已发布"
        case "review", "in_review", "pending_review":
            return "审阅中"
        case "deprecated", "archived":
            return "已归档"
        default:
            return "草稿"
        }
    }

    // MARK: - Internal Helpers

    func resetOpenedDocumentState() {
        openedDocument = nil
        openedMarkdownBlocks = []
        openedGovernance = nil
        openedDocumentID = nil
        openedDocumentNodeKind = nil
        documentDraftTitle = ""
        documentDraftContent = ""
        isEditingDocument = false
        inlineMediaCache.removeAll(keepingCapacity: true)
    }

    func applyOpenedDocument(
        _ file: FileContent,
        documentID: String,
        nodeKind: WorkspaceNodeKind?,
        governance: KBFileGovernance?
    ) {
        openedDocument = file
        openedDocumentID = documentID
        openedDocumentNodeKind = nodeKind
        openedGovernance = governance
        documentDraftTitle = file.name ?? ""
        documentDraftContent = file.content
        let resolvedPath = file.path.isEmpty ? documentID : file.path
        if SpaceMediaSafetyPolicy.classify(path: resolvedPath, mimeType: file.mimeType) == .markdown,
           !file.content.isEmpty {
            openedMarkdownBlocks = ToneMarkdownParser.parseIdentified(file.content)
        } else {
            openedMarkdownBlocks = []
        }
        if isOpenedDocumentEditablePage
            && file.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            isEditingDocument = true
        }
    }

    func loadTree(
        space: SpaceSummary,
        path: String,
        nextStack: [String],
        directoryNode: FileTreeNode? = nil,
        nextDirectoryStack: [FileTreeNode?]? = nil
    ) async {
        pane = .tree
        selectedSpace = space
        currentPath = path
        pathStack = nextStack
        currentDirectoryNode = path.isEmpty ? nil : (directoryNode ?? currentDirectoryNode)
        if let nextDirectoryStack {
            directoryNodeStack = nextDirectoryStack
        } else if path.isEmpty {
            directoryNodeStack = []
        }
        nodeNotice = nil
        isLoading = true
        error = nil

        do {
            let fetchedNodes = try await apiClient.fetchSpaceTree(
                endpoint: endpoint,
                spaceSlug: space.slug,
                path: path.isEmpty ? nil : path
            )
            nodes = fetchedNodes.sorted { lhs, rhs in
                if lhs.isPinned != rhs.isPinned {
                    return lhs.isPinned
                }
                if lhs.kind != rhs.kind {
                    return lhs.kind == .directory
                }
                if let lhsPos = lhs.position, let rhsPos = rhs.position, lhsPos != rhsPos {
                    return lhsPos < rhsPos
                }
                return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
            }
            isLoading = false
            isOffline = false
            error = nil
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }
}
