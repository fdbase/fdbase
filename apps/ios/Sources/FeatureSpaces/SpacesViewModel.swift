import FDBCore
import Foundation
import ToneIR
import ToneUI

public typealias SpaceSearchHit = SearchHit

public enum SpacesPane: String, Sendable, Equatable, Hashable {
    case list
    case tree
    case filePreview
    case search
}

public struct SpaceNativeWidgetItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let document: ToneIRDocument

    public init(slot: UIManifestSlot, document: ToneIRDocument) {
        self.slot = slot
        self.document = document
    }
}

public struct SpaceDynamicSlotItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let endpointPath: String
    public let fallback: MobileFallbackPolicy
    public let safeEntryURL: String?

    public init(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy = MobileFallbackPolicy(mode: .summaryCard),
        safeEntryURL: String? = nil
    ) {
        self.slot = slot
        self.endpointPath = endpointPath
        self.fallback = fallback
        self.safeEntryURL = safeEntryURL
    }
}

public struct SpaceFallbackCardItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { slot.id }
    public let slot: UIManifestSlot
    public let fallback: MobileFallbackPolicy
    public let safeEntryURL: String?

    public init(slot: UIManifestSlot, fallback: MobileFallbackPolicy, safeEntryURL: String?) {
        self.slot = slot
        self.fallback = fallback
        self.safeEntryURL = safeEntryURL
    }
}

/// Safe read-only metadata shown when a file is binary or active/scriptable (e.g. `.svg`, `.html`)
/// and must not be rendered inline on mobile.
public struct SpaceBinaryPreviewMetadata: Sendable, Equatable, Hashable {
    public let path: String
    public let name: String
    public let mimeType: String?
    public let sizeBytes: Int64
    public let isBlockedActiveType: Bool

    public init(
        path: String,
        name: String,
        mimeType: String? = nil,
        sizeBytes: Int64 = 0,
        isBlockedActiveType: Bool = false
    ) {
        self.path = path
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.isBlockedActiveType = isBlockedActiveType
    }
}

@Observable
@MainActor
public final class SpacesViewModel {
    private static let spaceSlots: Set<String> = [
        "space.rightPanel",
        "space.previewTab",
        "space.fileAction",
        "resource.drawer",
    ]

    public var pane: SpacesPane = .list
    public var spaces: [SpaceSummary] = []
    public var activeSpace: SpaceSummary?
    public var currentPath: String = ""
    public var pathStack: [String] = []
    public var treeNodes: [FileTreeNode] = []
    public var previewFile: FileContent?
    public private(set) var previewMarkdownBlocks: [ToneIdentifiedMarkdownBlock] = []
    public var previewMedia: ToneLoadedMedia?
    public var unsupportedPreviewMetadata: SpaceBinaryPreviewMetadata?
    public var searchQuery: String = ""
    public var searchHits: [SearchHit] = []
    public var nativeWidgets: [SpaceNativeWidgetItem] = []
    public var dynamicSlots: [SpaceDynamicSlotItem] = []
    public var fallbackCards: [SpaceFallbackCardItem] = []

    public var isLoading: Bool = false
    public var isSearching: Bool = false
    public var isOffline: Bool = false
    public var isShowingOfflineSearchResults: Bool = false
    public var error: HumanError?

    public let ontologyRuntime: ToneIROntologyRuntime
    public let toneIRActionSession: ToneIRActionSession

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private let onOpenExternalURL: (@MainActor (String) -> Void)?
    private let onOpenDeepLink: (@MainActor (String) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?
    private let offlineSearch: (@MainActor (String) async -> [SpaceSearchHit])?
    @ObservationIgnored
    private var dynamicControllers: [String: DynamicToneIRSlotController] = [:]
    @ObservationIgnored
    private var inlineMediaCache: [String: ToneLoadedMedia] = [:]
    @ObservationIgnored
    private var activePreviewPath: String?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        onOpenExternalURL: (@MainActor (String) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        offlineSearch: (@MainActor (String) async -> [SpaceSearchHit])? = nil,
        ontologyRuntime: ToneIROntologyRuntime? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.offlineCacheStore = offlineCacheStore
        self.onOpenExternalURL = onOpenExternalURL
        self.onSessionExpired = onSessionExpired
        self.onOpenDeepLink = onOpenDeepLink
        self.offlineSearch = offlineSearch
        let resolvedRuntime = ontologyRuntime ?? ToneIROntologyRuntime(
            endpoint: endpoint,
            apiClient: apiClient
        )
        self.ontologyRuntime = resolvedRuntime
        self.toneIRActionSession = ToneIRActionSession(
            endpoint: endpoint,
            apiClient: apiClient,
            ontologyRuntime: resolvedRuntime
        )
    }

    /// Resolves a human-readable space title instead of exposing raw technical slugs on L0 search cards.
    public func spaceDisplayName(for slug: String) -> String {
        let trimmed = slug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let matched = spaces.first(where: { $0.slug == trimmed }), !matched.name.isEmpty {
            return matched.name
        }
        if let active = activeSpace, active.slug == trimmed, !active.name.isEmpty {
            return active.name
        }
        return trimmed
    }

    public func loadSpaces() async {
        isLoading = true
        error = nil

        let currentEndpoint = endpoint
        let client = apiClient

        async let spacesFetch: Result<[SpaceSummary], any Error> = {
            do {
                return .success(try await client.listSpaces(endpoint: currentEndpoint))
            } catch {
                return .failure(error)
            }
        }()

        async let manifestFetch: UIManifest? = {
            try? await client.fetchUIManifest(endpoint: currentEndpoint)
        }()

        let spacesResult = await spacesFetch
        let manifest = await manifestFetch

        switch spacesResult {
        case let .success(fetchedSpaces):
            try? await offlineCacheStore.cacheSpaces(fetchedSpaces, for: endpoint.serverID)
            spaces = fetchedSpaces
            if let manifest {
                let resolved = Self.resolveSpaceSlots(manifest)
                nativeWidgets = resolved.nativeWidgets
                dynamicSlots = resolved.dynamicSlots
                fallbackCards = resolved.fallbackCards
                syncDynamicControllers(slots: resolved.dynamicSlots)
            } else {
                nativeWidgets = []
                dynamicSlots = []
                fallbackCards = []
                dynamicControllers = [:]
            }
            isLoading = false
            isOffline = false
            error = nil

        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            if presented.recoveryAction == .signInAgain {
                isLoading = false
                error = presented
                onSessionExpired?()
                return
            }
            let cached = (try? await offlineCacheStore.readSpaces(for: endpoint.serverID)) ?? []
            spaces = cached
            isLoading = false
            isOffline = true
            error = cached.isEmpty ? presented : nil
        }
    }

    public func openSpace(_ space: SpaceSummary) async {
        await loadTree(space: space, path: "", nextStack: [])
    }

    public func openSpaceBySlug(_ slug: String) async {
        let existing = spaces.first { $0.slug == slug }
            ?? SpaceSummary(id: slug, slug: slug, name: slug)
        await openSpace(existing)
    }

    public func openTreeNode(_ node: FileTreeNode) async {
        guard let space = activeSpace else { return }
        switch node.kind {
        case .directory:
            let nextStack = pathStack + [currentPath]
            await loadTree(space: space, path: node.path, nextStack: nextStack)
        case .file:
            await loadFilePreview(
                spaceSlug: space.slug,
                path: node.path,
                mimeTypeHint: node.mimeType,
                sizeBytesHint: node.sizeBytes
            )
        }
    }

    public func openSearchHit(_ hit: SearchHit) async {
        if let path = hit.path?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty {
            let matchedSpace = spaces.first { $0.slug == hit.spaceSlug }
                ?? SpaceSummary(id: hit.spaceSlug, slug: hit.spaceSlug, name: hit.spaceSlug)
            activeSpace = matchedSpace
            await loadFilePreview(spaceSlug: hit.spaceSlug, path: path)
            return
        }

        if let uri = hit.resourceURI?.trimmingCharacters(in: .whitespacesAndNewlines),
           uri.lowercased().hasPrefix("fdb://"),
           FDBDeepLinkParser.parse(uri) != nil {
            onOpenDeepLink?(uri)
            return
        }

        if let deepLink = Self.resolveDeepLinkFromRouteHint(hit.routeHint) {
            onOpenDeepLink?(deepLink)
            return
        }

        let trimmedSlug = hit.spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSlug.isEmpty {
            await openSpaceBySlug(trimmedSlug)
        }
    }

    public func submitSearch() async {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let scopedSlug = activeSpace?.slug

        pane = .search
        isSearching = true
        error = nil

        if isOffline, let offlineSearch {
            let localHits = await offlineSearch(trimmed)
            searchHits = Self.filterHitsForScope(localHits, spaceSlug: scopedSlug)
            isSearching = false
            isShowingOfflineSearchResults = true
            error = nil
            return
        }

        do {
            let hits = try await apiClient.search(
                endpoint: endpoint,
                query: trimmed,
                spaceSlug: scopedSlug,
                limit: 30
            )
            searchHits = hits
            isSearching = false
            isOffline = false
            isShowingOfflineSearchResults = false
            error = nil
        } catch {
            let presented = HumanError.present(anyError: error)
            if presented.recoveryAction == .signInAgain {
                isSearching = false
                isShowingOfflineSearchResults = false
                self.error = presented
                onSessionExpired?()
                return
            }

            if let offlineSearch {
                let localHits = await offlineSearch(trimmed)
                searchHits = Self.filterHitsForScope(localHits, spaceSlug: scopedSlug)
                isSearching = false
                isOffline = true
                isShowingOfflineSearchResults = true
                self.error = nil
                return
            }

            isSearching = false
            isShowingOfflineSearchResults = false
            self.error = presented
        }
    }

    public func retryCurrentPane() async {
        error = nil
        switch pane {
        case .list:
            await loadSpaces()
        case .tree:
            if let space = activeSpace {
                await loadTree(space: space, path: currentPath, nextStack: pathStack)
            } else {
                await loadSpaces()
            }
        case .filePreview:
            let retryPath = previewFile?.path ?? unsupportedPreviewMetadata?.path ?? activePreviewPath
            if let space = activeSpace, let path = retryPath, !path.isEmpty {
                await loadFilePreview(spaceSlug: space.slug, path: path)
            } else if let space = activeSpace {
                await loadTree(space: space, path: currentPath, nextStack: pathStack)
            } else {
                await loadSpaces()
            }
        case .search:
            await submitSearch()
        }
    }

    @discardableResult
    public func navigateUp() async -> Bool {
        switch pane {
        case .filePreview:
            pane = activeSpace != nil ? .tree : .list
            activePreviewPath = nil
            previewFile = nil
            previewMarkdownBlocks = []
            previewMedia = nil
            unsupportedPreviewMetadata = nil
            inlineMediaCache.removeAll(keepingCapacity: true)
            error = nil
            return true

        case .search:
            pane = activeSpace != nil ? .tree : .list
            searchHits = []
            isShowingOfflineSearchResults = false
            error = nil
            return true

        case .tree:
            if let space = activeSpace, let parentPath = pathStack.last {
                let remaining = Array(pathStack.dropLast())
                await loadTree(space: space, path: parentPath, nextStack: remaining)
            } else {
                pane = .list
                activeSpace = nil
                currentPath = ""
                pathStack = []
                treeNodes = []
                error = nil
            }
            return true

        case .list:
            return false
        }
    }

    public func openExternalURL(_ url: String) {
        onOpenExternalURL?(url)
    }

    public func openDeepLink(_ uri: String) {
        onOpenDeepLink?(uri)
    }

    public func openApprovalDetail(_ approvalID: String?) {
        if let approvalID, !approvalID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            onOpenDeepLink?("fdb://approvals/\(approvalID)")
        } else {
            onOpenDeepLink?("fdb://approvals")
        }
    }

    public func dynamicController(for item: SpaceDynamicSlotItem) -> DynamicToneIRSlotController {
        let key = "\(item.slot.id)::\(item.endpointPath)"
        if let existing = dynamicControllers[key] {
            return existing
        }
        return makeDynamicController(for: item)
    }

    private func makeDynamicController(for item: SpaceDynamicSlotItem) -> DynamicToneIRSlotController {
        DynamicToneIRSlotController(
            slot: item.slot,
            endpointPath: item.endpointPath,
            fallback: item.fallback,
            safeEntryURL: item.safeEntryURL,
            endpoint: endpoint,
            apiClient: apiClient,
            defaultSpaceSlug: { [weak self] in
                self?.activeSpace?.slug ?? self?.spaces.first?.slug
            },
            onOpenDeepLink: { [weak self] uri in
                self?.openDeepLink(uri)
            },
            onOpenExternalURL: { [weak self] url in
                self?.openExternalURL(url)
            },
            onSessionExpired: { [weak self] in
                self?.onSessionExpired?()
            }
        )
    }

    private func syncDynamicControllers(slots: [SpaceDynamicSlotItem]) {
        var nextControllers: [String: DynamicToneIRSlotController] = [:]
        for item in slots {
            let key = "\(item.slot.id)::\(item.endpointPath)"
            nextControllers[key] = dynamicControllers[key] ?? makeDynamicController(for: item)
        }
        dynamicControllers = nextControllers
    }

    public func makeToneIRCallbacks(expectedExtensionID: String? = nil) -> ToneIRCallbacks {
        toneIRActionSession.makeCallbacks(
            defaultSpaceSlug: { [weak self] in
                self?.activeSpace?.slug ?? self?.spaces.first?.slug
            },
            expectedExtensionID: expectedExtensionID,
            onOpenDeepLink: { [weak self] uri in
                self?.openDeepLink(uri)
            },
            onOpenExternalURL: { [weak self] url in
                self?.openExternalURL(url)
            },
            onSessionExpired: { [weak self] in
                self?.onSessionExpired?()
            }
        )
    }

    public func clearError() {
        error = nil
    }

    /// Loads an authenticated inline Markdown image/PDF reference relative to the active space
    /// document or via a same-origin `/api/v1/spaces/{slug}/download?path=...` URL.
    public func loadInlineMarkdownMedia(
        rawSource: String,
        altText: String
    ) async -> ToneMarkdownMediaLoadOutcome {
        guard case let .spaceFile(spaceSlug, path)? = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
            rawSource: rawSource,
            allowedBaseURL: endpoint.baseURL,
            activeSpaceSlug: activeSpace?.slug,
            documentPath: previewFile?.path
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

    // MARK: - Private Helpers

    private struct ResolvedSpaceSlots {
        let nativeWidgets: [SpaceNativeWidgetItem]
        let dynamicSlots: [SpaceDynamicSlotItem]
        let fallbackCards: [SpaceFallbackCardItem]
    }

    private func loadTree(space: SpaceSummary, path: String, nextStack: [String]) async {
        pane = .tree
        activeSpace = space
        currentPath = path
        pathStack = nextStack
        isLoading = true
        error = nil

        do {
            let nodes = try await apiClient.fetchSpaceTree(
                endpoint: endpoint,
                spaceSlug: space.slug,
                path: path.isEmpty ? nil : path
            )
            treeNodes = nodes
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

    private func loadFilePreview(
        spaceSlug: String,
        path: String,
        mimeTypeHint: String? = nil,
        sizeBytesHint: Int64 = 0
    ) async {
        pane = .filePreview
        activePreviewPath = path
        previewFile = nil
        previewMarkdownBlocks = []
        previewMedia = nil
        unsupportedPreviewMetadata = nil
        inlineMediaCache.removeAll(keepingCapacity: true)
        isLoading = true
        error = nil

        let classified = SpaceMediaSafetyPolicy.classify(path: path, mimeType: mimeTypeHint)
        let displayName = path.split(separator: "/").last.map(String.init) ?? path

        switch classified {
        case .image, .pdf:
            await loadBinaryPreview(
                spaceSlug: spaceSlug,
                path: path,
                displayName: displayName,
                mimeTypeHint: mimeTypeHint,
                sizeBytesHint: sizeBytesHint
            )

        case .unsupportedBinary:
            isLoading = false
            isOffline = false
            unsupportedPreviewMetadata = SpaceBinaryPreviewMetadata(
                path: path,
                name: displayName,
                mimeType: mimeTypeHint,
                sizeBytes: sizeBytesHint,
                isBlockedActiveType: isActiveScriptableFile(path: path, mimeType: mimeTypeHint)
            )

        case .markdown, .text:
            do {
                let file = try await apiClient.fetchSpaceFile(
                    endpoint: endpoint,
                    spaceSlug: spaceSlug,
                    path: path
                )
                let serverKind = SpaceMediaSafetyPolicy.classify(path: file.path.isEmpty ? path : file.path, mimeType: file.mimeType)
                if serverKind == .image || serverKind == .pdf {
                    await loadBinaryPreview(
                        spaceSlug: spaceSlug,
                        path: path,
                        displayName: file.name ?? displayName,
                        mimeTypeHint: file.mimeType,
                        sizeBytesHint: file.sizeBytes
                    )
                    return
                }
                if serverKind == .unsupportedBinary {
                    isLoading = false
                    isOffline = false
                    unsupportedPreviewMetadata = SpaceBinaryPreviewMetadata(
                        path: file.path.isEmpty ? path : file.path,
                        name: file.name ?? displayName,
                        mimeType: file.mimeType,
                        sizeBytes: file.sizeBytes,
                        isBlockedActiveType: isActiveScriptableFile(path: path, mimeType: file.mimeType)
                    )
                    return
                }
                previewFile = file
                if serverKind == .markdown && !file.content.isEmpty {
                    previewMarkdownBlocks = ToneMarkdownParser.parseIdentified(file.content)
                } else {
                    previewMarkdownBlocks = []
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

    private func loadBinaryPreview(
        spaceSlug: String,
        path: String,
        displayName: String,
        mimeTypeHint: String?,
        sizeBytesHint: Int64
    ) async {
        do {
            let binary = try await apiClient.downloadSpaceFile(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                path: path,
                maxBytes: SpaceMediaSafetyPolicy.defaultMaxPreviewBytes
            )
            if let verifiedKind = SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: binary.data,
                declaredMimeType: binary.mimeType,
                path: binary.path
            ) {
                let previewKind: TonePreviewMediaKind = verifiedKind == .pdf ? .pdf : .image
                previewMedia = ToneLoadedMedia(
                    kind: previewKind,
                    title: binary.name,
                    filename: SpaceMediaSafetyPolicy.sanitizedPreviewFilename(path: binary.path, fallbackKind: verifiedKind),
                    mimeType: binary.mimeType,
                    sizeBytes: binary.sizeBytes,
                    data: binary.data
                )
            } else {
                unsupportedPreviewMetadata = SpaceBinaryPreviewMetadata(
                    path: binary.path,
                    name: binary.name,
                    mimeType: binary.mimeType,
                    sizeBytes: binary.sizeBytes,
                    isBlockedActiveType: true
                )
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

    private static func filterHitsForScope(_ hits: [SpaceSearchHit], spaceSlug: String?) -> [SpaceSearchHit] {
        guard let scoped = spaceSlug?.trimmingCharacters(in: .whitespacesAndNewlines),
              !scoped.isEmpty else {
            return hits
        }
        return hits.filter { hit in
            let hitSlug = hit.spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines)
            return hitSlug.isEmpty || hitSlug == scoped
        }
    }

    private static func resolveDeepLinkFromRouteHint(_ routeHint: String?) -> String? {
        guard let raw = routeHint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        if raw.lowercased().hasPrefix("fdb://"), FDBDeepLinkParser.parse(raw) != nil {
            return raw
        }
        let withoutQuery = raw.split(separator: "?", maxSplits: 1).first.map(String.init) ?? raw
        let parts = withoutQuery.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let head = parts.first?.lowercased() else { return nil }
        switch head {
        case "approvals":
            if parts.count >= 2 {
                let candidate = "fdb://approvals/\(parts.last ?? "")"
                return FDBDeepLinkParser.parse(candidate) != nil ? candidate : nil
            }
            return "fdb://approvals"
        case "chat", "conversations":
            if parts.count >= 2 {
                let candidate = "fdb://chat/\(parts[1])"
                return FDBDeepLinkParser.parse(candidate) != nil ? candidate : nil
            }
            return "fdb://chat"
        case "spaces":
            if parts.count >= 2 {
                let candidate = "fdb://spaces/\(parts[1])"
                return FDBDeepLinkParser.parse(candidate) != nil ? candidate : nil
            }
            return "fdb://spaces"
        default:
            return nil
        }
    }

    private func isActiveScriptableFile(path: String, mimeType: String?) -> Bool {
        if let ext = SpaceMediaSafetyPolicy.fileExtension(for: path),
           SpaceMediaSafetyPolicy.blockedActiveExtensions.contains(ext) {
            return true
        }
        if let mime = SpaceMediaSafetyPolicy.normalizedMimeType(mimeType),
           SpaceMediaSafetyPolicy.blockedActiveMimeTypes.contains(mime) || mime.contains("svg") {
            return true
        }
        return false
    }

    private static func resolveSpaceSlots(_ manifest: UIManifest) -> ResolvedSpaceSlots {
        var natives: [SpaceNativeWidgetItem] = []
        var dynamics: [SpaceDynamicSlotItem] = []
        var fallbacks: [SpaceFallbackCardItem] = []

        let sorted = manifest.slots
            .filter { spaceSlots.contains($0.slot) }
            .sorted { $0.order < $1.order }

        for slot in sorted {
            switch SlotDegrader.resolve(slot: slot, allowedEntryOrigins: manifest.allowedEntryOrigins) {
            case let .renderNativeL1(resolvedSlot, document):
                natives.append(SpaceNativeWidgetItem(slot: resolvedSlot, document: document))
            case let .renderDynamicToneIR(resolvedSlot, endpointPath, fallback, safeEntryURL):
                dynamics.append(
                    SpaceDynamicSlotItem(
                        slot: resolvedSlot,
                        endpointPath: endpointPath,
                        fallback: fallback ?? MobileFallbackPolicy(mode: .summaryCard),
                        safeEntryURL: safeEntryURL
                    )
                )
            case let .renderSummaryCard(resolvedSlot, fallback, safeEntryURL):
                fallbacks.append(
                    SpaceFallbackCardItem(
                        slot: resolvedSlot,
                        fallback: fallback,
                        safeEntryURL: safeEntryURL
                    )
                )
            case .hideSlot, .rejected:
                break
            }
        }
        return ResolvedSpaceSlots(
            nativeWidgets: natives,
            dynamicSlots: dynamics,
            fallbackCards: fallbacks
        )
    }
}
