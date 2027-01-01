import FDBCore
import Foundation

/// Pure in-memory, stateless-connection ViewModel for the iOS lightweight Memory verification screen (M8).
///
/// Redline: ZERO local persistence of sensitive memory content — never writes to SQLite,
/// UserDefaults, SwiftData, or disk caches. All memory entries live strictly in volatile RAM
/// and are immediately cleared when switching Spaces.
@Observable
@MainActor
public final class MemoryViewModel {
    public var spaces: [SpaceSummary] = []
    public var selectedSpace: SpaceSummary?
    public private(set) var entries: [MemoryEntry] = []
    public private(set) var recallHits: [MemoryRecallHit] = []
    public private(set) var lastSyncedRev: Int64?

    public var searchQuery: String = ""
    public var isSearchActive: Bool = false
    public var isLoading: Bool = false
    public var isSearching: Bool = false
    public var isForgetting: Bool = false

    public var selectedEntry: MemoryEntry?
    public var pendingForgetEntry: MemoryEntry?
    public var feedbackMessage: String?
    public var error: HumanError?

    public var hotEntries: [MemoryEntry] {
        entries
            .filter { $0.tier == .hotIndex }
            .sorted(by: Self.sortEntries)
    }

    public var coldEntries: [MemoryEntry] {
        entries
            .filter { $0.tier == .coldNote }
            .sorted(by: Self.sortEntries)
    }

    public var staleCount: Int {
        entries.reduce(into: 0) { count, entry in
            if entry.isStale {
                count += 1
            }
        }
    }

    private let endpoint: ServerEndpoint
    private let apiClient: any MemoryAPI & SpacesClientProtocol
    private let debounceDuration: Duration
    private let onSessionExpired: (@MainActor () -> Void)?
    private let onOpenDeepLink: (@MainActor (String) -> Void)?

    @ObservationIgnored
    private var searchDebounceTask: Task<Void, Never>?
    @ObservationIgnored
    private var searchGeneration: UInt64 = 0
    @ObservationIgnored
    private var spaceLoadGeneration: UInt64 = 0

    public init(
        endpoint: ServerEndpoint,
        apiClient: any MemoryAPI & SpacesClientProtocol,
        debounceDuration: Duration = .milliseconds(280),
        onSessionExpired: (@MainActor () -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.debounceDuration = debounceDuration
        self.onSessionExpired = onSessionExpired
        self.onOpenDeepLink = onOpenDeepLink
    }

    deinit {
        searchDebounceTask?.cancel()
    }

    /// Loads available Spaces and fetches initial memory entries for the target Space.
    public func load(initialSpaceSlug: String? = nil, initialEntryID: String? = nil) async {
        isLoading = true
        error = nil
        feedbackMessage = nil

        do {
            let fetchedSpaces = try await apiClient.listSpaces(endpoint: endpoint)
            spaces = fetchedSpaces

            let resolvedSpace: SpaceSummary?
            if let slug = ResilientDecode.nonBlank(initialSpaceSlug) {
                resolvedSpace = fetchedSpaces.first(where: { $0.slug == slug || $0.id == slug })
                    ?? SpaceSummary(id: slug, slug: slug, name: slug)
            } else {
                resolvedSpace = selectedSpace ?? fetchedSpaces.first
            }

            if let space = resolvedSpace {
                await switchToSpace(space, highlightEntryID: ResilientDecode.nonBlank(initialEntryID))
            } else {
                clearInMemoryState()
                isLoading = false
            }
        } catch {
            isLoading = false
            handleError(error)
        }
    }

    /// Switches active Space, immediately wiping all sensitive memory entries from volatile RAM
    /// before loading the destination Space.
    public func selectSpace(_ space: SpaceSummary) async {
        if selectedSpace?.id == space.id && !entries.isEmpty {
            return
        }
        await switchToSpace(space, highlightEntryID: nil)
    }

    /// Clears all volatile in-memory sensitive memory entries and transient selection state.
    public func clearInMemoryState() {
        searchDebounceTask?.cancel()
        searchDebounceTask = nil
        searchGeneration &+= 1
        entries = []
        recallHits = []
        lastSyncedRev = nil
        selectedEntry = nil
        pendingForgetEntry = nil
        searchQuery = ""
        isSearchActive = false
        isSearching = false
        feedbackMessage = nil
    }

    /// Refreshes the active Space using `?since=rev` incremental sync when a revision cursor exists,
    /// or performs a full snapshot load otherwise.
    public func refresh() async {
        guard let space = selectedSpace else {
            await load()
            return
        }
        if let rev = lastSyncedRev, rev > 0 {
            await syncSinceRevision(rev, for: space)
        } else {
            await fetchFullEntries(for: space, highlightEntryID: nil)
        }
    }

    /// Handles live search input updates with Chinese-friendly debounce and cancellation.
    public func handleSearchQueryChanged(_ newValue: String) {
        searchQuery = newValue
        searchDebounceTask?.cancel()
        searchDebounceTask = nil

        let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            searchGeneration &+= 1
            recallHits = []
            isSearchActive = false
            isSearching = false
            return
        }

        isSearchActive = true
        searchGeneration &+= 1
        let expectedGen = searchGeneration
        let targetSpaceID = activeSpaceIdentifier
        let delay = debounceDuration

        searchDebounceTask = Task { @MainActor [weak self] in
            if delay > .zero {
                try? await Task.sleep(for: delay)
            }
            guard !Task.isCancelled, let self, self.searchGeneration == expectedGen else {
                return
            }
            await self.performRecall(query: trimmed, spaceID: targetSpaceID, expectedGeneration: expectedGen)
        }
    }

    /// Executes keyword recall immediately (e.g. on keyboard submit).
    public func submitSearchImmediately() async {
        searchDebounceTask?.cancel()
        searchDebounceTask = nil

        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            clearSearch()
            return
        }

        isSearchActive = true
        searchGeneration &+= 1
        let expectedGen = searchGeneration
        await performRecall(query: trimmed, spaceID: activeSpaceIdentifier, expectedGeneration: expectedGen)
    }

    /// Clears keyword search and restores the grouped hot/cold list immediately.
    public func clearSearch() {
        searchDebounceTask?.cancel()
        searchDebounceTask = nil
        searchGeneration &+= 1
        searchQuery = ""
        recallHits = []
        isSearchActive = false
        isSearching = false
    }

    /// Opens the detail sheet for a memory entry.
    public func openDetail(_ entry: MemoryEntry) {
        selectedEntry = entry
    }

    /// Closes the detail sheet.
    public func dismissDetail() {
        selectedEntry = nil
    }

    /// Opens the irreversible forget confirmation sheet for an entry (triggered via swipe or detail CTA).
    public func requestForget(_ entry: MemoryEntry) {
        feedbackMessage = nil
        pendingForgetEntry = entry
    }

    /// Cancels a pending forget confirmation without issuing any DELETE request.
    public func cancelForget() {
        guard !isForgetting else { return }
        pendingForgetEntry = nil
    }

    /// Confirms irreversible forget: calls `DELETE /api/v1/spaces/{space_id}/memory/{entry_id}`
    /// to write a bidirectional tombstone, removes the entry from RAM, and immediately synchronizes
    /// via `?since=rev` so the view stays consistent with Web/NSH.
    public func confirmForget() async {
        guard let target = pendingForgetEntry,
              let space = selectedSpace,
              !isForgetting else {
            return
        }

        let spaceID = Self.resolveSpaceIdentifier(space)
        let currentRev = lastSyncedRev ?? entries.map(\.versionRev).max() ?? target.versionRev

        isForgetting = true
        error = nil

        do {
            let response = try await apiClient.forgetMemoryEntry(
                endpoint: endpoint,
                spaceID: spaceID,
                entryID: target.id
            )

            // Immediately purge the forgotten entry from volatile RAM.
            removeEntriesFromRAM(ids: [target.id, response.entryID])
            if selectedEntry?.id == target.id {
                selectedEntry = nil
            }
            pendingForgetEntry = nil
            isForgetting = false
            feedbackMessage = "已遗忘该记忆，并写入防复活墓碑"

            // Immediately sync delta via `?since=rev` to stay consistent with server state.
            let syncCursor = max(currentRev, 1)
            await syncSinceRevision(syncCursor, for: space)
        } catch {
            isForgetting = false
            pendingForgetEntry = nil
            handleError(error)
        }
    }

    /// Navigates to a canonical `fdb://` provenance URI if supported.
    public func openProvenanceURI(_ uri: String) {
        let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("fdb://") else { return }
        onOpenDeepLink?(trimmed)
    }

    public func clearError() {
        error = nil
    }

    public func dismissFeedback() {
        feedbackMessage = nil
    }

    // MARK: - Private Helpers

    private var activeSpaceIdentifier: String? {
        selectedSpace.map(Self.resolveSpaceIdentifier)
    }

    private static func resolveSpaceIdentifier(_ space: SpaceSummary) -> String {
        let trimmedID = space.id.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedID.isEmpty ? space.slug : trimmedID
    }

    private func switchToSpace(_ space: SpaceSummary, highlightEntryID: String?) async {
        spaceLoadGeneration &+= 1
        clearInMemoryState()
        selectedSpace = space
        await fetchFullEntries(for: space, highlightEntryID: highlightEntryID)
    }

    private func fetchFullEntries(for space: SpaceSummary, highlightEntryID: String?) async {
        let expectedGen = spaceLoadGeneration
        let spaceID = Self.resolveSpaceIdentifier(space)
        isLoading = true
        error = nil

        do {
            let page = try await apiClient.listMemoryEntries(
                endpoint: endpoint,
                spaceID: spaceID,
                tier: nil,
                kind: nil,
                sinceRev: nil,
                limit: 200
            )
            guard spaceLoadGeneration == expectedGen else { return }

            entries = page.entries
            lastSyncedRev = page.latestRev ?? page.entries.map(\.versionRev).max()
            if let highlightEntryID,
               let matched = page.entries.first(where: { $0.id == highlightEntryID }) {
                selectedEntry = matched
            }
            isLoading = false
        } catch {
            guard spaceLoadGeneration == expectedGen else { return }
            isLoading = false
            handleError(error)
        }
    }

    private func syncSinceRevision(_ sinceRev: Int64, for space: SpaceSummary) async {
        let expectedGen = spaceLoadGeneration
        let spaceID = Self.resolveSpaceIdentifier(space)

        do {
            let page = try await apiClient.listMemoryEntries(
                endpoint: endpoint,
                spaceID: spaceID,
                tier: nil,
                kind: nil,
                sinceRev: sinceRev,
                limit: 200
            )
            guard spaceLoadGeneration == expectedGen else { return }

            applySyncPage(page)
        } catch {
            guard spaceLoadGeneration == expectedGen else { return }
            handleError(error)
        }
    }

    private func applySyncPage(_ page: MemorySyncPage) {
        if page.isIncremental {
            if !page.removedIDs.isEmpty {
                removeEntriesFromRAM(ids: page.removedIDs)
            }
            if !page.entries.isEmpty {
                var byID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
                for updated in page.entries {
                    byID[updated.id] = updated
                }
                entries = Array(byID.values)
            }
        } else {
            entries = page.entries
            if !page.removedIDs.isEmpty {
                removeEntriesFromRAM(ids: page.removedIDs)
            }
            let activeIDs = Set(entries.map(\.id))
            recallHits.removeAll { !activeIDs.contains($0.entry.id) }
            if let opened = selectedEntry, !activeIDs.contains(opened.id) {
                selectedEntry = nil
            }
        }

        if let nextRev = page.latestRev {
            if let current = lastSyncedRev {
                lastSyncedRev = max(current, nextRev)
            } else {
                lastSyncedRev = nextRev
            }
        }
    }

    private func performRecall(
        query: String,
        spaceID: String?,
        expectedGeneration: UInt64
    ) async {
        guard let spaceID, !spaceID.isEmpty else {
            recallHits = []
            isSearching = false
            return
        }

        isSearching = true
        error = nil

        do {
            let response = try await apiClient.recallMemory(
                endpoint: endpoint,
                spaceID: spaceID,
                request: MemoryRecallRequest(query: query, limit: 30)
            )
            guard searchGeneration == expectedGeneration else { return }
            recallHits = response.hits
            isSearching = false
        } catch {
            guard searchGeneration == expectedGeneration else { return }
            isSearching = false
            handleError(error)
        }
    }

    private func removeEntriesFromRAM(ids: [String]) {
        let removedSet = Set(ids.filter { !$0.isEmpty })
        guard !removedSet.isEmpty else { return }
        entries.removeAll { removedSet.contains($0.id) }
        recallHits.removeAll { removedSet.contains($0.entry.id) }
        if let opened = selectedEntry, removedSet.contains(opened.id) {
            selectedEntry = nil
        }
    }

    private func handleError(_ rawError: any Error) {
        let presented = HumanError.present(anyError: rawError)
        error = presented
        if presented.recoveryAction == .signInAgain {
            onSessionExpired?()
        }
    }

    private static func sortEntries(_ lhs: MemoryEntry, _ rhs: MemoryEntry) -> Bool {
        if lhs.updatedAt != rhs.updatedAt {
            return lhs.updatedAt > rhs.updatedAt
        }
        if lhs.versionRev != rhs.versionRev {
            return lhs.versionRev > rhs.versionRev
        }
        return lhs.id < rhs.id
    }
}
