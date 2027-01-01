import FDBCore
import FDBNetworking
import FeatureMemory
import Foundation
import Testing

// MARK: - Mock Memory & Spaces Client

private actor MockMemoryClient: MemoryAPI, SpacesClientProtocol {
    var spaces: [SpaceSummary] = []
    var entriesBySpace: [String: [MemoryEntry]] = [:]
    var syncPagesBySpace: [String: [MemorySyncPage]] = [:]
    var recallHitsByQuery: [String: [MemoryRecallHit]] = [:]
    var recallDelay: Duration = .zero

    private(set) var listCalls: [(spaceID: String, sinceRev: Int64?)] = []
    private(set) var recallCalls: [(spaceID: String, query: String)] = []
    private(set) var forgetCalls: [(spaceID: String, entryID: String)] = []

    func setSpaces(_ list: [SpaceSummary]) {
        spaces = list
    }

    func setEntries(_ list: [MemoryEntry], for spaceID: String) {
        entriesBySpace[spaceID] = list
    }

    func enqueueSyncPage(_ page: MemorySyncPage, for spaceID: String) {
        syncPagesBySpace[spaceID, default: []].append(page)
    }

    func setRecallHits(_ hits: [MemoryRecallHit], for query: String) {
        recallHitsByQuery[query] = hits
    }

    func setRecallDelay(_ delay: Duration) {
        recallDelay = delay
    }

    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        _ = endpoint
        return spaces
    }

    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] {
        _ = (endpoint, spaceSlug, path)
        return []
    }

    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        _ = (endpoint, spaceSlug, path)
        throw FDBAppError.httpStatus(404, rawBody: "not_found")
    }

    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] {
        _ = (endpoint, query, spaceSlug, limit)
        return []
    }

    func listMemoryEntries(
        endpoint: ServerEndpoint,
        spaceID: String,
        tier: MemoryTier?,
        kind: MemoryKind?,
        sinceRev: Int64?,
        limit: Int?
    ) async throws -> MemorySyncPage {
        _ = (endpoint, tier, kind, limit)
        listCalls.append((spaceID: spaceID, sinceRev: sinceRev))

        if var queued = syncPagesBySpace[spaceID], !queued.isEmpty {
            let next = queued.removeFirst()
            syncPagesBySpace[spaceID] = queued
            return next
        }

        let current = entriesBySpace[spaceID] ?? []
        let latestRev = current.map(\.versionRev).max() ?? sinceRev
        return MemorySyncPage(
            entries: current,
            removedIDs: [],
            latestRev: latestRev,
            isIncremental: false
        )
    }

    func recallMemory(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: MemoryRecallRequest
    ) async throws -> MemoryRecallResponse {
        _ = endpoint
        recallCalls.append((spaceID: spaceID, query: request.query))
        if recallDelay > .zero {
            try? await Task.sleep(for: recallDelay)
        }
        let hits = recallHitsByQuery[request.query] ?? []
        return MemoryRecallResponse(hits: hits, activeDriver: .builtinSpace)
    }

    func forgetMemoryEntry(
        endpoint: ServerEndpoint,
        spaceID: String,
        entryID: String
    ) async throws -> MemoryForgetResponse {
        _ = endpoint
        forgetCalls.append((spaceID: spaceID, entryID: entryID))
        entriesBySpace[spaceID]?.removeAll { $0.id == entryID }
        return MemoryForgetResponse(forgotten: true, entryID: entryID, providerID: "native-pg")
    }
}

// MARK: - FeatureMemory Unit Test Suite

@Suite("FeatureMemory (M8 Lightweight Verification)")
struct FeatureMemoryTests {
    private static let endpoint = ServerEndpoint(serverID: "srv_mem", baseURL: "https://memory.fdbase.test")

    private static let spaceAlpha = SpaceSummary(id: "sp_alpha", slug: "alpha", name: "产品研发空间")
    private static let spaceBeta = SpaceSummary(id: "sp_beta", slug: "beta", name: "财务合规空间")

    private static func makeEntry(
        id: String,
        spaceID: String = "sp_alpha",
        tier: MemoryTier = .hotIndex,
        kind: MemoryKind = .decision,
        summaryLine: String = "核心记忆摘要",
        content: String = "完整记忆正文内容",
        sourceURI: String = "fdb://alpha/kb/architecture.md#L12",
        versionRev: Int64 = 3,
        authorKind: MemoryAuthorKind = .agentHitl,
        updatedAt: String = "2026-04-15T10:30:00Z",
        isStale: Bool = false
    ) -> MemoryEntry {
        MemoryEntry(
            id: id,
            spaceID: spaceID,
            kind: kind,
            tier: tier,
            topicPath: tier == .hotIndex ? "core/index" : "topics/adr",
            summaryLine: summaryLine,
            authorKind: authorKind,
            versionRev: versionRev,
            content: content,
            sourceURI: sourceURI,
            sourceLabel: "架构规范文档",
            tags: isStale ? ["architecture", "stale"] : ["architecture"],
            isStale: isStale,
            updatedAt: updatedAt
        )
    }

    // MARK: 1. Hot/Cold Tier Decoding & Grouping + Provenance Metadata

    @Test("MemoryEntry & MemorySyncPage decode hot_index/cold_note tiers, stale badge, and fdb:// provenance")
    func decodingHotColdAndStaleMetadata() throws {
        let json = """
        [
          {
            "id": "mem_hot_1",
            "space_id": "sp_alpha",
            "kind": "preference",
            "tier": "hot_index",
            "topic_path": "user/preferences",
            "summary_line": "所有接口变更必须附带单测与增量同步",
            "content": "偏好使用 Swift 6 严格并发和轻量级无本地落盘视图。",
            "tags": ["ios", "swift6"],
            "source_uri": "fdb://alpha/vfs/file/docs/IOS_CONSTITUTION.md",
            "source_label": "iOS 宪章",
            "author_kind": "user",
            "version_rev": 7,
            "created_at": "2026-04-10T08:00:00Z",
            "updated_at": "2026-04-15T09:00:00Z",
            "stale": true,
            "stale_reason": "关联文档已更新至 v2"
          },
          {
            "id": "mem_cold_1",
            "space_id": "sp_alpha",
            "kind": "fact",
            "tier": "cold_note",
            "topic_path": "backend/memory",
            "summary_line": "遗忘接口会写入双向防复活墓碑",
            "content": "DELETE /api/v1/spaces/{space_id}/memory/{entry_id} 保证 NSH 与云端一致。",
            "tags": ["memory"],
            "source_uri": "fdb://alpha/kb/memory-design.md",
            "source_label": "MemoryHub 设计",
            "author_kind": "agent_hitl",
            "version_rev": 4,
            "created_at": "2026-04-11T08:00:00Z",
            "updated_at": "2026-04-14T12:00:00Z"
          }
        ]
        """

        let page = try JSONDecoder().decode(MemorySyncPage.self, from: Data(json.utf8))
        #expect(page.entries.count == 2)
        #expect(page.isIncremental == false)
        #expect(page.latestRev == 7)

        let hot = try #require(page.entries.first(where: { $0.id == "mem_hot_1" }))
        #expect(hot.tier == .hotIndex)
        #expect(hot.kind == .preference)
        #expect(hot.authorKind == .user)
        #expect(hot.versionRev == 7)
        #expect(hot.isStale == true)
        #expect(hot.hasFDBSourceURI == true)
        #expect(hot.sourceURI == "fdb://alpha/vfs/file/docs/IOS_CONSTITUTION.md")

        let cold = try #require(page.entries.first(where: { $0.id == "mem_cold_1" }))
        #expect(cold.tier == .coldNote)
        #expect(cold.kind == .fact)
        #expect(cold.authorKind == .agentHitl)
        #expect(cold.isStale == false)
    }

    @Test("MemoryViewModel groups hot_index and cold_note entries and tracks stale count")
    @MainActor
    func hotColdGroupingAndDetailSheet() async {
        let client = MockMemoryClient()
        let hotOld = Self.makeEntry(id: "hot_1", tier: .hotIndex, updatedAt: "2026-04-10T10:00:00Z", isStale: false)
        let hotNew = Self.makeEntry(id: "hot_2", tier: .hotIndex, updatedAt: "2026-04-15T10:00:00Z", isStale: true)
        let coldNote = Self.makeEntry(id: "cold_1", tier: .coldNote, updatedAt: "2026-04-12T10:00:00Z", isStale: false)

        await client.setSpaces([Self.spaceAlpha])
        await client.setEntries([hotOld, coldNote, hotNew], for: "sp_alpha")

        let vm = MemoryViewModel(endpoint: Self.endpoint, apiClient: client, debounceDuration: .milliseconds(20))
        await vm.load()

        #expect(vm.selectedSpace?.id == "sp_alpha")
        #expect(vm.hotEntries.map(\.id) == ["hot_2", "hot_1"])
        #expect(vm.coldEntries.map(\.id) == ["cold_1"])
        #expect(vm.staleCount == 1)
        #expect(vm.lastSyncedRev == 3)

        vm.openDetail(hotNew)
        #expect(vm.selectedEntry?.id == "hot_2")
        #expect(vm.selectedEntry?.sourceURI == "fdb://alpha/kb/architecture.md#L12")
        #expect(vm.selectedEntry?.versionRev == 3)
        #expect(vm.selectedEntry?.authorKind == .agentHitl)

        vm.dismissDetail()
        #expect(vm.selectedEntry == nil)
    }

    // MARK: 2. Keyword Recall Debounce & Clear State Machine

    @Test("Keyword recall search debounces Chinese input and clears cleanly")
    @MainActor
    func keywordRecallDebounceAndClear() async {
        let client = MockMemoryClient()
        let matchedEntry = Self.makeEntry(
            id: "mem_cn_1",
            summaryLine: "季度发布窗口冻结规则",
            content: "大版本发布前 48 小时冻结非紧急变更。"
        )
        await client.setSpaces([Self.spaceAlpha])
        await client.setEntries([matchedEntry], for: "sp_alpha")
        await client.setRecallHits(
            [MemoryRecallHit(entry: matchedEntry, score: 0.94, matchedVia: "fts")],
            for: "发布窗口"
        )

        let vm = MemoryViewModel(endpoint: Self.endpoint, apiClient: client, debounceDuration: .milliseconds(45))
        await vm.load()

        // Simulate rapid Chinese IME typing: intermediate queries should be debounced away.
        vm.handleSearchQueryChanged("发")
        vm.handleSearchQueryChanged("发布")
        vm.handleSearchQueryChanged("发布窗口")
        #expect(vm.isSearchActive == true)

        try? await Task.sleep(for: .milliseconds(120))

        let calls = await client.recallCalls
        #expect(calls.count == 1)
        #expect(calls.first?.spaceID == "sp_alpha")
        #expect(calls.first?.query == "发布窗口")
        #expect(vm.recallHits.count == 1)
        #expect(vm.recallHits.first?.entry.id == "mem_cn_1")
        #expect(vm.isSearching == false)

        // Clearing search immediately restores grouped view and drops hits.
        vm.clearSearch()
        #expect(vm.searchQuery.isEmpty)
        #expect(vm.isSearchActive == false)
        #expect(vm.recallHits.isEmpty)
    }

    // MARK: 3. Swipe Forget Confirmation & Immediate `?since=rev` Incremental Sync

    @Test("Swipe forget cancels cleanly without DELETE, and confirm executes DELETE + ?since=rev incremental sync")
    @MainActor
    func swipeForgetConfirmationAndIncrementalSync() async {
        let client = MockMemoryClient()
        let target = Self.makeEntry(id: "mem_secret_1", summaryLine: "敏感客户报价备注", versionRev: 10)
        let survivor = Self.makeEntry(id: "mem_keep_2", tier: .coldNote, summaryLine: "常规技术约定", versionRev: 11)

        await client.setSpaces([Self.spaceAlpha])
        await client.setEntries([target, survivor], for: "sp_alpha")

        let vm = MemoryViewModel(endpoint: Self.endpoint, apiClient: client, debounceDuration: .milliseconds(10))
        await vm.load()
        #expect(vm.entries.count == 2)
        #expect(vm.lastSyncedRev == 11)

        // Step A: Trigger swipe forget then cancel -> zero DELETE calls.
        vm.requestForget(target)
        #expect(vm.pendingForgetEntry?.id == "mem_secret_1")
        vm.cancelForget()
        #expect(vm.pendingForgetEntry == nil)
        let callsAfterCancel = await client.forgetCalls
        #expect(callsAfterCancel.isEmpty)

        // Step B: Trigger swipe forget and confirm -> DELETE + immediate `?since=11` incremental sync.
        await client.enqueueSyncPage(
            MemorySyncPage(
                entries: [],
                removedIDs: ["mem_secret_1"],
                latestRev: 12,
                isIncremental: true
            ),
            for: "sp_alpha"
        )

        vm.requestForget(target)
        await vm.confirmForget()

        let forgetCalls = await client.forgetCalls
        #expect(forgetCalls.count == 1)
        #expect(forgetCalls.first?.spaceID == "sp_alpha")
        #expect(forgetCalls.first?.entryID == "mem_secret_1")

        let listCalls = await client.listCalls
        #expect(listCalls.count == 2)
        #expect(listCalls[0].sinceRev == nil)
        #expect(listCalls[1].spaceID == "sp_alpha")
        #expect(listCalls[1].sinceRev == 11)

        #expect(vm.entries.map(\.id) == ["mem_keep_2"])
        #expect(vm.lastSyncedRev == 12)
        #expect(vm.pendingForgetEntry == nil)
        #expect(vm.feedbackMessage != nil)
    }

    // MARK: 4. Zero Local Persistence & Space-Switch RAM Isolation

    @Test("Switching Space immediately wipes sensitive memory from RAM and never persists to UserDefaults or disk")
    @MainActor
    func zeroLocalPersistenceAndSpaceSwitchWipe() async {
        let sensitiveMarker = "CONFIDENTIAL_MEM_PAYLOAD_9F2A81C4"
        let client = MockMemoryClient()
        let sensitiveEntry = Self.makeEntry(
            id: "mem_sensitive_alpha",
            spaceID: "sp_alpha",
            summaryLine: sensitiveMarker,
            content: "机密正文：\(sensitiveMarker)"
        )
        let betaEntry = Self.makeEntry(
            id: "mem_beta_only",
            spaceID: "sp_beta",
            tier: .coldNote,
            summaryLine: "财务公开规则",
            content: "季度归档周期为 90 天。"
        )

        await client.setSpaces([Self.spaceAlpha, Self.spaceBeta])
        await client.setEntries([sensitiveEntry], for: "sp_alpha")
        await client.setEntries([betaEntry], for: "sp_beta")

        let vm = MemoryViewModel(endpoint: Self.endpoint, apiClient: client, debounceDuration: .milliseconds(10))
        await vm.load()
        #expect(vm.entries.contains(where: { $0.content.contains(sensitiveMarker) }))

        vm.openDetail(sensitiveEntry)
        #expect(vm.selectedEntry?.id == "mem_sensitive_alpha")

        // Switch Space: previous Space's sensitive memory & detail sheet must be wiped from RAM immediately.
        await vm.selectSpace(Self.spaceBeta)
        #expect(vm.selectedSpace?.id == "sp_beta")
        #expect(vm.selectedEntry == nil)
        #expect(vm.entries.map(\.id) == ["mem_beta_only"])
        #expect(!vm.entries.contains(where: { $0.content.contains(sensitiveMarker) }))

        // Assert zero leakage into UserDefaults.standard.
        let defaultsDump = UserDefaults.standard.dictionaryRepresentation().description
        #expect(!defaultsDump.contains(sensitiveMarker))

        // Explicit RAM wipe clears everything.
        vm.clearInMemoryState()
        #expect(vm.entries.isEmpty)
        #expect(vm.recallHits.isEmpty)
        #expect(vm.lastSyncedRev == nil)
    }

    // MARK: 5. Canonical `fdb://` Memory Deep-Link Routing

    @Test("FDBDeepLinkParser parses both top-level and space-scoped memory URIs")
    func deepLinkParsingForMemory() {
        #expect(FDBDeepLinkParser.parse("fdb://memory") == .memory(spaceSlug: nil, entryID: nil))
        #expect(FDBDeepLinkParser.parse("fdb://memory/alpha/mem_123") == .memory(spaceSlug: "alpha", entryID: "mem_123"))
        #expect(FDBDeepLinkParser.parse("fdb://alpha/memory") == .spaceMemory(slug: "alpha", entryID: nil))
        #expect(FDBDeepLinkParser.parse("fdb://alpha/memory/mem_456") == .spaceMemory(slug: "alpha", entryID: "mem_456"))
    }
}
