import FDBCore
import FDBDiagnostics
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FDBSystemIntegrations
import FDBVoiceCapture
import Foundation
import os
#if canImport(UIKit)
import UIKit
#endif

/// Strictly non-secret appearance preference store persisting ONLY `ThemeMode.rawValue`
/// (`"system" | "light" | "dark"`) and public workspace `BrandConfig` palette metadata
/// for Zero-FOUC Frame-1 rendering. Never stores tokens, cookies, passwords, or pins.
public struct UserDefaultsThemePreferenceStore: ThemePreferenceStoreProtocol, Sendable {
    public static let defaultEntryName = "fdbase.appearance.mode"
    public static let lastBrandEntryName = "fdbase.appearance.brand.last"

    private let suiteName: String?
    private let entryName: String

    public init(
        suiteName: String? = nil,
        entryName: String = UserDefaultsThemePreferenceStore.defaultEntryName
    ) {
        self.suiteName = suiteName
        self.entryName = entryName
    }

    public func loadThemeModeSync() -> ThemeMode {
        let store = resolveStore()
        guard let raw = store.string(forKey: entryName),
              let mode = ThemeMode(rawValue: raw) else {
            return .system
        }
        return mode
    }

    public func loadThemeMode() async -> ThemeMode {
        loadThemeModeSync()
    }

    public func saveThemeMode(_ mode: ThemeMode) async {
        let store = resolveStore()
        store.set(mode.rawValue, forKey: entryName)
    }

    public func loadCachedBrandSync(for serverID: String?) -> BrandConfig? {
        let store = resolveStore()
        let entry = brandEntryName(for: serverID)
        if let data = store.data(forKey: entry),
           let decoded = try? JSONDecoder().decode(BrandConfig.self, from: data) {
            return decoded
        }
        if serverID != nil,
           let fallbackData = store.data(forKey: Self.lastBrandEntryName),
           let decoded = try? JSONDecoder().decode(BrandConfig.self, from: fallbackData) {
            return decoded
        }
        return nil
    }

    public func saveCachedBrandSync(_ brand: BrandConfig?, for serverID: String?) {
        let store = resolveStore()
        let scopedEntry = brandEntryName(for: serverID)
        if let brand, let encoded = try? JSONEncoder().encode(brand) {
            store.set(encoded, forKey: scopedEntry)
            store.set(encoded, forKey: Self.lastBrandEntryName)
        } else {
            store.removeObject(forKey: scopedEntry)
            if serverID == nil {
                store.removeObject(forKey: Self.lastBrandEntryName)
            }
        }
    }

    private func brandEntryName(for serverID: String?) -> String {
        guard let trimmed = serverID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return Self.lastBrandEntryName
        }
        return "fdbase.appearance.brand.\(trimmed)"
    }

    private func resolveStore() -> UserDefaults {
        if let suiteName, !suiteName.isEmpty, let custom = UserDefaults(suiteName: suiteName) {
            return custom
        }
        return .standard
    }
}

/// Lock-guarded synchronous indirection box allowing ``AppContainer/live`` to wire
/// ``UnauthorizedCoordinator`` at initialization time without an unstructured startup `Task` race.
private final class SynchronousTokenRotationBox: Sendable {
    private let storage = OSAllocatedUnfairLock<(@Sendable (String) async -> Bool)?>(initialState: nil)

    func install(_ handler: @escaping @Sendable (String) async -> Bool) {
        storage.withLock { $0 = handler }
    }

    func invoke(serverID: String) async -> Bool {
        let handler = storage.withLock { $0 }
        guard let handler else { return false }
        return await handler(serverID)
    }
}

/// Coalesces concurrent & back-to-back `/api/v1/shell/bootstrap` requests between
/// ``FDBAppShellRouter`` and ``HubViewModel`` during cold launch / workspace switch,
/// while persisting ETags in SQLite `sync_cursors`.
public actor ShellBootstrapCoalescer {
    private struct SingleShotEntry {
        let response: CachedResponse<ShellBootstrap>
        let storedAt: ContinuousClock.Instant
    }

    private let apiClient: any FDBAPIClientProtocol
    private let offlineCacheStore: any OfflineCacheStoreProtocol
    private var inFlightByServer: [String: Task<CachedResponse<ShellBootstrap>, any Error>] = [:]
    private var singleShotByServer: [String: SingleShotEntry] = [:]

    public init(
        apiClient: any FDBAPIClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol
    ) {
        self.apiClient = apiClient
        self.offlineCacheStore = offlineCacheStore
    }

    /// Fetches `/api/v1/shell/bootstrap`, coalescing concurrent callers for the same server and
    /// allowing one immediate handoff between `FDBAppShellRouter` and `HubViewModel` within 3 seconds.
    public func fetchShellBootstrap(
        endpoint: ServerEndpoint,
        ifNoneMatch: String?,
        consumeSingleShot: Bool = false
    ) async throws -> CachedResponse<ShellBootstrap> {
        let serverID = endpoint.serverID

        if consumeSingleShot,
           let cached = singleShotByServer.removeValue(forKey: serverID),
           ContinuousClock.now - cached.storedAt <= .seconds(3),
           cached.response.value != nil {
            return cached.response
        }

        if let existingTask = inFlightByServer[serverID] {
            return try await existingTask.value
        }

        let effectiveETag: String?
        if let explicit = ifNoneMatch, !explicit.isEmpty {
            effectiveETag = explicit
        } else {
            effectiveETag = nil
        }

        let client = apiClient
        let task = Task<CachedResponse<ShellBootstrap>, any Error> {
            try await client.fetchShellBootstrap(endpoint: endpoint, ifNoneMatch: effectiveETag)
        }
        inFlightByServer[serverID] = task

        do {
            let response = try await task.value
            inFlightByServer.removeValue(forKey: serverID)
            if let etag = response.etag,
               !etag.isEmpty,
               let sqlStore = offlineCacheStore as? SQLiteOfflineCacheStore {
                try? await sqlStore.upsertSyncCursor(
                    resourceKey: "shell_bootstrap",
                    etag: etag,
                    lastSeq: nil,
                    for: serverID
                )
            }
            if !consumeSingleShot && response.value != nil {
                singleShotByServer[serverID] = SingleShotEntry(
                    response: response,
                    storedAt: ContinuousClock.now
                )
            }
            return response
        } catch {
            inFlightByServer.removeValue(forKey: serverID)
            throw error
        }
    }

    public func invalidate(serverID: String) {
        inFlightByServer.removeValue(forKey: serverID)?.cancel()
        singleShotByServer.removeValue(forKey: serverID)
    }
}

/// Thin forwarding wrapper passed to `HubViewModel` so its initial `/shell/bootstrap` load reuses
/// the coalesced control-plane response fetched by ``FDBAppShellRouter`` without double-fetching.
struct ShellBootstrapDeduplicatingAPIClient: FDBAPIClientProtocol, Sendable {
    private let underlying: any FDBAPIClientProtocol
    private let coalescer: ShellBootstrapCoalescer

    init(underlying: any FDBAPIClientProtocol, coalescer: ShellBootstrapCoalescer) {
        self.underlying = underlying
        self.coalescer = coalescer
    }

    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap> {
        try await coalescer.fetchShellBootstrap(
            endpoint: endpoint,
            ifNoneMatch: ifNoneMatch,
            consumeSingleShot: ifNoneMatch == nil
        )
    }

    // Forward all remaining FDBAPIClientProtocol requirements verbatim
    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse {
        try await underlying.fetchHealth(baseURL: baseURL)
    }
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        try await underlying.fetchCapabilities(baseURL: baseURL, ifNoneMatch: ifNoneMatch)
    }
    func fetchCapabilities(endpoint: ServerEndpoint, spaceID: String?, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities> {
        try await underlying.fetchCapabilities(endpoint: endpoint, spaceID: spaceID, ifNoneMatch: ifNoneMatch)
    }
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig {
        try await underlying.fetchBrand(endpoint: endpoint)
    }
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview {
        try await underlying.fetchDashboardOverview(endpoint: endpoint, days: days, spaceSlug: spaceSlug)
    }
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        try await underlying.fetchUIManifest(endpoint: endpoint)
    }
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse {
        try await underlying.login(endpoint: endpoint, request: request)
    }
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe {
        try await underlying.fetchAuthMe(endpoint: endpoint)
    }
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo] {
        try await underlying.listAuthSessions(endpoint: endpoint)
    }
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool {
        try await underlying.revokeAuthSession(endpoint: endpoint, sessionID: sessionID)
    }
    func logout(endpoint: ServerEndpoint) async throws -> Bool {
        try await underlying.logout(endpoint: endpoint)
    }
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview {
        try await underlying.previewPairCode(baseURL: baseURL, code: code)
    }
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse {
        try await underlying.redeemPairCode(baseURL: baseURL, request: request)
    }
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider] {
        try await underlying.listOIDCProviders(baseURL: baseURL)
    }
    func startOIDCLogin(baseURL: String, providerSlug: String, request: OIDCStartRequest) async throws -> OIDCStartResponse {
        try await underlying.startOIDCLogin(baseURL: baseURL, providerSlug: providerSlug, request: request)
    }
    func completeOIDCCallback(baseURL: String, providerSlug: String, request: OIDCCallbackRequest) async throws -> LoginResponse {
        try await underlying.completeOIDCCallback(baseURL: baseURL, providerSlug: providerSlug, request: request)
    }
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse {
        try await underlying.exchangeDesktopOIDCCode(baseURL: baseURL, request: request)
    }
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] {
        try await underlying.listConversations(endpoint: endpoint, spaceSlug: spaceSlug, limit: limit, offset: offset)
    }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        try await underlying.createConversation(endpoint: endpoint, request: request)
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        try await underlying.fetchUnreadSummary(endpoint: endpoint, spaceSlug: spaceSlug)
    }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] {
        try await underlying.listMessages(endpoint: endpoint, conversationID: conversationID, afterSeq: afterSeq, limit: limit)
    }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        try await underlying.sendMessage(endpoint: endpoint, conversationID: conversationID, request: request)
    }
    func triggerConversationAgentRun(endpoint: ServerEndpoint, conversationID: String, request: TriggerAgentRunRequest) async throws -> TriggerAgentRunResult {
        try await underlying.triggerConversationAgentRun(endpoint: endpoint, conversationID: conversationID, request: request)
    }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        try await underlying.stopConversation(endpoint: endpoint, conversationID: conversationID)
    }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool {
        try await underlying.markConversationRead(endpoint: endpoint, conversationID: conversationID, lastReadSeq: lastReadSeq)
    }
    func createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest) async throws -> StartAgentRunResult {
        try await underlying.createAgentRun(endpoint: endpoint, request: request)
    }
    func listAgentRuns(endpoint: ServerEndpoint, spaceID: String?, spaceSlug: String?, conversationID: String?, status: String?, limit: Int?, offset: Int?) async throws -> [HeadlessAgentRun] {
        try await underlying.listAgentRuns(endpoint: endpoint, spaceID: spaceID, spaceSlug: spaceSlug, conversationID: conversationID, status: status, limit: limit, offset: offset)
    }
    func getAgentRun(endpoint: ServerEndpoint, runID: String) async throws -> AgentRunDetail {
        try await underlying.getAgentRun(endpoint: endpoint, runID: runID)
    }
    func cancelAgentRun(endpoint: ServerEndpoint, runID: String, reason: String?) async throws -> CancelAgentRunResult {
        try await underlying.cancelAgentRun(endpoint: endpoint, runID: runID, reason: reason)
    }
    func steerAgentRun(endpoint: ServerEndpoint, runID: String, request: SteerRunRequest) async throws -> SteerRunResponse {
        try await underlying.steerAgentRun(endpoint: endpoint, runID: runID, request: request)
    }
    func answerAgentClarification(endpoint: ServerEndpoint, runID: String, questionID: String, request: ClarifyAnswerRequest) async throws -> ClarifyAnswerResponse {
        try await underlying.answerAgentClarification(endpoint: endpoint, runID: runID, questionID: questionID, request: request)
    }
    func listNativeConversations(endpoint: ServerEndpoint, spaceID: String?, query: String?) async throws -> [ConversationSummary] {
        try await underlying.listNativeConversations(endpoint: endpoint, spaceID: spaceID, query: query)
    }
    func createNativeConversation(endpoint: ServerEndpoint, request: NativeCreateConversationRequest) async throws -> ConversationSummary {
        try await underlying.createNativeConversation(endpoint: endpoint, request: request)
    }
    func listNativeMessages(endpoint: ServerEndpoint, conversationID: String, limit: Int?, before: String?) async throws -> [ChatMessage] {
        try await underlying.listNativeMessages(endpoint: endpoint, conversationID: conversationID, limit: limit, before: before)
    }
    func stopNativeConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        try await underlying.stopNativeConversation(endpoint: endpoint, conversationID: conversationID)
    }
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem] {
        try await underlying.listApprovals(endpoint: endpoint, status: status, spaceSlug: spaceSlug, limit: limit, offset: offset)
    }
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary {
        try await underlying.fetchApprovalCount(endpoint: endpoint, status: status, spaceSlug: spaceSlug)
    }
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        try await underlying.fetchApproval(endpoint: endpoint, approvalID: approvalID)
    }
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry] {
        try await underlying.fetchApprovalTimeline(endpoint: endpoint, approvalID: approvalID)
    }
    func decideApproval(endpoint: ServerEndpoint, approvalID: String, decision: ApprovalDecision, idempotencyKey: String) async throws -> DecideApprovalResponse {
        try await underlying.decideApproval(endpoint: endpoint, approvalID: approvalID, decision: decision, idempotencyKey: idempotencyKey)
    }
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary] {
        try await underlying.listSpaces(endpoint: endpoint)
    }
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode] {
        try await underlying.fetchSpaceTree(endpoint: endpoint, spaceSlug: spaceSlug, path: path)
    }
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent {
        try await underlying.fetchSpaceFile(endpoint: endpoint, spaceSlug: spaceSlug, path: path)
    }
    func downloadSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String, maxBytes: Int) async throws -> SpaceBinaryFile {
        try await underlying.downloadSpaceFile(endpoint: endpoint, spaceSlug: spaceSlug, path: path, maxBytes: maxBytes)
    }
    func fetchFileGovernance(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> KBFileGovernance? {
        try await underlying.fetchFileGovernance(endpoint: endpoint, spaceSlug: spaceSlug, path: path)
    }
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit] {
        try await underlying.search(endpoint: endpoint, query: query, spaceSlug: spaceSlug, limit: limit)
    }
    func listKBDocuments(endpoint: ServerEndpoint, spaceID: String, folderID: String?) async throws -> [KBDocumentSummary] {
        try await underlying.listKBDocuments(endpoint: endpoint, spaceID: spaceID, folderID: folderID)
    }
    func createKBDocument(endpoint: ServerEndpoint, request: CreateKBDocumentRequest) async throws -> KBDocumentDetail {
        try await underlying.createKBDocument(endpoint: endpoint, request: request)
    }
    func fetchKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> KBDocumentDetail {
        try await underlying.fetchKBDocument(endpoint: endpoint, documentID: documentID)
    }
    func updateKBDocument(endpoint: ServerEndpoint, documentID: String, request: UpdateKBDocumentRequest) async throws -> KBDocumentDetail {
        try await underlying.updateKBDocument(endpoint: endpoint, documentID: documentID, request: request)
    }
    func deleteKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> Bool {
        try await underlying.deleteKBDocument(endpoint: endpoint, documentID: documentID)
    }
    func downloadKBDocument(endpoint: ServerEndpoint, documentID: String, maxBytes: Int) async throws -> SpaceBinaryFile {
        try await underlying.downloadKBDocument(endpoint: endpoint, documentID: documentID, maxBytes: maxBytes)
    }
    func listKBFolders(endpoint: ServerEndpoint, spaceID: String) async throws -> [KBFolder] {
        try await underlying.listKBFolders(endpoint: endpoint, spaceID: spaceID)
    }
    func createKBFolder(endpoint: ServerEndpoint, request: CreateKBFolderRequest) async throws -> KBFolder {
        try await underlying.createKBFolder(endpoint: endpoint, request: request)
    }
    func searchKB(endpoint: ServerEndpoint, query: String, spaceID: String?, limit: Int?) async throws -> [KBSearchHit] {
        try await underlying.searchKB(endpoint: endpoint, query: query, spaceID: spaceID, limit: limit)
    }
    func fetchToneIRDocument(endpoint: ServerEndpoint, toneIREndpointPath: String, expectedExtensionID: String?) async throws -> Data {
        try await underlying.fetchToneIRDocument(endpoint: endpoint, toneIREndpointPath: toneIREndpointPath, expectedExtensionID: expectedExtensionID)
    }
    func executeOntologyAction(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, actionType: String, request: OntologyActionExecuteRequest) async throws -> OntologyActionExecuteResponse {
        try await underlying.executeOntologyAction(endpoint: endpoint, spaceSlug: spaceSlug, namespace: namespace, actionType: actionType, request: request)
    }
    func invokeExtensionRoute(endpoint: ServerEndpoint, slug: String, path: String, method: String, queryItems: [URLQueryItem], bodyData: Data?, idempotencyKey: String?, extraHeaders: [String: String]) async throws -> Data {
        try await underlying.invokeExtensionRoute(endpoint: endpoint, slug: slug, path: path, method: method, queryItems: queryItems, bodyData: bodyData, idempotencyKey: idempotencyKey, extraHeaders: extraHeaders)
    }
    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary] {
        try await underlying.listTables(endpoint: endpoint, spaceSlug: spaceSlug, limit: limit, offset: offset)
    }
    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        try await underlying.fetchTableSchema(endpoint: endpoint, tableID: tableID)
    }
    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        try await underlying.queryTableRecords(endpoint: endpoint, tableID: tableID, request: request)
    }
    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        try await underlying.createTableRecord(endpoint: endpoint, tableID: tableID, request: request)
    }
    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord {
        try await underlying.updateTableRecord(endpoint: endpoint, tableID: tableID, recordID: recordID, request: request)
    }
    func listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> [WorkspaceCalendarSummary] {
        try await underlying.listCalendars(endpoint: endpoint, spaceSlug: spaceSlug)
    }
    func listCalendarEvents(endpoint: ServerEndpoint, start: String?, end: String?, timezone: String?, calendarID: String?, spaceSlug: String?, query: String?, limit: Int?) async throws -> [CalendarEventItem] {
        try await underlying.listCalendarEvents(endpoint: endpoint, start: start, end: end, timezone: timezone, calendarID: calendarID, spaceSlug: spaceSlug, query: query, limit: limit)
    }
    func createCalendarEvent(endpoint: ServerEndpoint, request: CreateCalendarEventRequest) async throws -> CalendarEventItem {
        try await underlying.createCalendarEvent(endpoint: endpoint, request: request)
    }
    func fetchCalendarFreeBusy(endpoint: ServerEndpoint, request: CalendarFreeBusyRequest) async throws -> CalendarFreeBusyResult {
        try await underlying.fetchCalendarFreeBusy(endpoint: endpoint, request: request)
    }
    func findCalendarSlots(endpoint: ServerEndpoint, request: CalendarFindSlotsRequest) async throws -> CalendarFindSlotsResult {
        try await underlying.findCalendarSlots(endpoint: endpoint, request: request)
    }
    func listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) async throws -> [OntologySchemaRecord] {
        try await underlying.listOntologySchemas(endpoint: endpoint, spaceSlug: spaceSlug)
    }
    func queryOntologyObjects(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, request: OntologyQueryObjectsRequest) async throws -> OntologyQueryObjectsResult {
        try await underlying.queryOntologyObjects(endpoint: endpoint, spaceSlug: spaceSlug, namespace: namespace, objectType: objectType, request: request)
    }
    func fetchOntologyObject(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, objectType: String, objectID: String) async throws -> OntologyObjectInstance {
        try await underlying.fetchOntologyObject(endpoint: endpoint, spaceSlug: spaceSlug, namespace: namespace, objectType: objectType, objectID: objectID)
    }
    func traverseOntologyLinks(endpoint: ServerEndpoint, spaceSlug: String, namespace: String, linkType: String, request: OntologyTraverseLinksRequest) async throws -> OntologyTraverseLinksResult {
        try await underlying.traverseOntologyLinks(endpoint: endpoint, spaceSlug: spaceSlug, namespace: namespace, linkType: linkType, request: request)
    }
    func listOntologyActionExecutions(endpoint: ServerEndpoint, spaceSlug: String, namespace: String?, limit: Int?) async throws -> [OntologyActionExecutionRecord] {
        try await underlying.listOntologyActionExecutions(endpoint: endpoint, spaceSlug: spaceSlug, namespace: namespace, limit: limit)
    }
    func batchQueryOntologyObjects(endpoint: ServerEndpoint, request: OntologyBatchQueryRequest) async throws -> OntologyBatchQueryResult {
        try await underlying.batchQueryOntologyObjects(endpoint: endpoint, request: request)
    }
    func listBots(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotSummary] {
        try await underlying.listBots(endpoint: endpoint, spaceID: spaceID)
    }
    func listBotThreads(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotThreadSummary] {
        try await underlying.listBotThreads(endpoint: endpoint, spaceID: spaceID)
    }
    func createBotThread(endpoint: ServerEndpoint, spaceID: String, request: CreateBotThreadRequest) async throws -> BotThreadSummary {
        try await underlying.createBotThread(endpoint: endpoint, spaceID: spaceID, request: request)
    }
    func listBotThreadMessages(endpoint: ServerEndpoint, spaceID: String, threadID: String, sinceRev: Int64?) async throws -> [BotThreadMessage] {
        try await underlying.listBotThreadMessages(endpoint: endpoint, spaceID: spaceID, threadID: threadID, sinceRev: sinceRev)
    }
    func postBotThreadMessage(endpoint: ServerEndpoint, spaceID: String, threadID: String, request: PostBotThreadMessageRequest) async throws -> PostBotThreadMessageResponse {
        try await underlying.postBotThreadMessage(endpoint: endpoint, spaceID: spaceID, threadID: threadID, request: request)
    }
    func listSpaceBotTriggers(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotTriggerSummary] {
        try await underlying.listSpaceBotTriggers(endpoint: endpoint, spaceID: spaceID)
    }
    func runBotTrigger(endpoint: ServerEndpoint, spaceID: String, triggerID: String, request: RunBotTriggerRequest) async throws -> RunBotTriggerResponse {
        try await underlying.runBotTrigger(endpoint: endpoint, spaceID: spaceID, triggerID: triggerID, request: request)
    }
    func listGatewayModels(endpoint: ServerEndpoint) async throws -> [GatewayModelEntry] {
        try await underlying.listGatewayModels(endpoint: endpoint)
    }
    func listMemoryEntries(
        endpoint: ServerEndpoint,
        spaceID: String,
        tier: MemoryTier?,
        kind: MemoryKind?,
        sinceRev: Int64?,
        limit: Int?
    ) async throws -> MemorySyncPage {
        try await underlying.listMemoryEntries(
            endpoint: endpoint,
            spaceID: spaceID,
            tier: tier,
            kind: kind,
            sinceRev: sinceRev,
            limit: limit
        )
    }
    func recallMemory(endpoint: ServerEndpoint, spaceID: String, request: MemoryRecallRequest) async throws -> MemoryRecallResponse {
        try await underlying.recallMemory(endpoint: endpoint, spaceID: spaceID, request: request)
    }
    func forgetMemoryEntry(endpoint: ServerEndpoint, spaceID: String, entryID: String) async throws -> MemoryForgetResponse {
        try await underlying.forgetMemoryEntry(endpoint: endpoint, spaceID: spaceID, entryID: entryID)
    }
}

/// Composition root container wiring all Layer 1 infrastructure implementations and system
/// integrations (`CoreSpotlight`, `ActivityKit`, `AppIntents`) into Layer 3 vertical features.
@MainActor
public final class AppContainer {
    #if DEBUG
    public static let defaultAllowLoopbackHTTP = true
    #else
    public static let defaultAllowLoopbackHTTP = false
    #endif

    /// Lazily initialized process-level live container shared across iPadOS multi-window scenes,
    /// avoiding repeated infrastructure allocations inside SwiftUI `View.init`.
    public static let sharedLive: AppContainer = AppContainer.live()

    #if DEBUG
    /// Lazily initialized hermetic container activated ONLY in DEBUG builds when launched with `--uitest-hermetic`.
    public static let sharedHermeticUITest: AppContainer = AppContainer.makeHermeticUITestContainer()
    #endif

    public let credentialVault: any CredentialVaultProtocol
    public let sharedExtensionKeychain: SharedExtensionKeychainStore
    public let spkiPinningDelegate: SPKIPinningDelegate
    public let unauthorizedCoordinator: UnauthorizedCoordinator
    public let networkPathObserver: (any NetworkPathObserving)?
    public let oidcAuthenticator: any OIDCAuthLauncherProtocol
    public let biometricAuth: any BiometricAuthProtocol
    public let logger: any SafeLoggerProtocol
    public let sseLifecycleController: SSELifecycleController
    public let apiClient: any FDBAPIClientProtocol
    public let sseClient: any FDBSSEClientProtocol
    public let offlineCacheStore: any OfflineCacheStoreProtocol
    public let themePreferenceStore: any ThemePreferenceStoreProtocol
    public let diagnosticsStore: DiagnosticsStore
    public let crashObserver: MetricKitCrashObserver
    public let diagnosticsService: any DiagnosticsServiceProtocol
    public let captureSyncClient: any CaptureSessionSyncClientProtocol
    public let voiceCaptureEngine: VoiceCaptureEngine
    public let voiceCaptureBaseDirectory: URL
    public let spotlightIndexer: any FDBSpotlightIndexing
    public let liveActivityController: any LiveActivityPublishing
    public let bootstrapCoalescer: ShellBootstrapCoalescer
    public let isHermeticUITest: Bool
    private var hasSeededHermeticFixture: Bool = false
    private let backgroundMaintenanceObserver: (@Sendable (String) async -> Void)?
    private var voiceCaptureEnginesByServer: [String: VoiceCaptureEngine] = [:]
    private let ownedDiagnosticsSession: URLSession?
    private let tokenRotationSetupTask: Task<Void, Never>?
    public let clientVersion: String
    public let allowLoopbackHTTP: Bool
    public let deviceName: String

    public init(
        credentialVault: any CredentialVaultProtocol,
        sharedExtensionKeychain: SharedExtensionKeychainStore? = nil,
        spkiPinningDelegate: SPKIPinningDelegate,
        unauthorizedCoordinator: UnauthorizedCoordinator = UnauthorizedCoordinator(),
        networkPathObserver: (any NetworkPathObserving)? = nil,
        oidcAuthenticator: any OIDCAuthLauncherProtocol,
        biometricAuth: any BiometricAuthProtocol,
        logger: any SafeLoggerProtocol,
        sseLifecycleController: SSELifecycleController,
        apiClient: any FDBAPIClientProtocol,
        sseClient: any FDBSSEClientProtocol,
        offlineCacheStore: any OfflineCacheStoreProtocol,
        themePreferenceStore: any ThemePreferenceStoreProtocol,
        diagnosticsStore: DiagnosticsStore? = nil,
        crashObserver: MetricKitCrashObserver? = nil,
        diagnosticsService: (any DiagnosticsServiceProtocol)? = nil,
        captureSyncClient: (any CaptureSessionSyncClientProtocol)? = nil,
        voiceCaptureEngine: VoiceCaptureEngine? = nil,
        voiceCaptureBaseDirectory: URL = AtomicSegmentStore.defaultBaseDirectory(),
        spotlightIndexer: (any FDBSpotlightIndexing)? = nil,
        liveActivityController: (any LiveActivityPublishing)? = nil,
        isHermeticUITest: Bool = false,
        backgroundMaintenanceObserver: (@Sendable (String) async -> Void)? = nil,
        clientVersion: String = FDBVersion.current,
        allowLoopbackHTTP: Bool = AppContainer.defaultAllowLoopbackHTTP,
        deviceName: String? = nil,
        hasSynchronousTokenRotationHandler: Bool = false,
        ownedDiagnosticsSession: URLSession? = nil
    ) {
        self.credentialVault = credentialVault
        self.sharedExtensionKeychain = sharedExtensionKeychain ?? SharedExtensionKeychainStore(
            backend: isHermeticUITest
                ? InMemoryKeychainBackend()
                : SystemKeychainBackend(accessGroup: ShareExtensionSession.appGroupIdentifier)
        )
        self.spkiPinningDelegate = spkiPinningDelegate
        self.unauthorizedCoordinator = unauthorizedCoordinator
        self.networkPathObserver = networkPathObserver
        self.oidcAuthenticator = oidcAuthenticator
        self.biometricAuth = biometricAuth
        self.logger = logger
        self.sseLifecycleController = sseLifecycleController
        self.apiClient = apiClient
        self.sseClient = sseClient
        self.offlineCacheStore = offlineCacheStore
        self.themePreferenceStore = themePreferenceStore
        let resolvedDiagnosticsStore = diagnosticsStore ?? DiagnosticsStore()
        self.diagnosticsStore = resolvedDiagnosticsStore
        self.crashObserver = crashObserver ?? MetricKitCrashObserver(
            store: resolvedDiagnosticsStore,
            appVersion: clientVersion
        )
        if let diagnosticsService {
            self.diagnosticsService = diagnosticsService
            self.ownedDiagnosticsSession = ownedDiagnosticsSession
        } else {
            let pinnedDiagnosticsSession = Self.makeIsolatedDiagnosticsURLSession(delegate: spkiPinningDelegate)
            self.ownedDiagnosticsSession = pinnedDiagnosticsSession
            let onlineProvider: (@Sendable () -> Bool)?
            if let observer = networkPathObserver {
                onlineProvider = { observer.isOnline }
            } else {
                onlineProvider = nil
            }
            self.diagnosticsService = DiagnosticsClient(
                store: resolvedDiagnosticsStore,
                session: pinnedDiagnosticsSession,
                isOnlineProvider: onlineProvider,
                appVersion: clientVersion
            )
        }
        let resolvedCaptureSyncClient = captureSyncClient ?? CaptureSessionSyncClient(
            credentialVault: credentialVault,
            urlSessionDelegate: spkiPinningDelegate,
            tlsErrorResolver: Self.makeTLSErrorResolver(pinningDelegate: spkiPinningDelegate),
            userAgent: FDBClientUserAgent.iOS(version: clientVersion)
        )
        self.captureSyncClient = resolvedCaptureSyncClient
        self.voiceCaptureBaseDirectory = voiceCaptureBaseDirectory
        let defaultScopedDir = AtomicSegmentStore.serverDirectory(
            for: "default",
            rootDirectory: voiceCaptureBaseDirectory
        )
        self.voiceCaptureEngine = voiceCaptureEngine ?? VoiceCaptureEngine(
            config: .production(),
            serverID: "default",
            segmentStore: AtomicSegmentStore(baseDirectory: defaultScopedDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: defaultScopedDir),
            syncClient: resolvedCaptureSyncClient,
            liveTranscriber: OnDeviceSpeechTranscriber()
        )
        self.spotlightIndexer = spotlightIndexer ?? SystemSpotlightIndexer()
        self.liveActivityController = liveActivityController ?? SystemLiveActivityController()
        self.bootstrapCoalescer = ShellBootstrapCoalescer(
            apiClient: apiClient,
            offlineCacheStore: offlineCacheStore
        )
        #if DEBUG
        self.isHermeticUITest = isHermeticUITest
        #else
        _ = isHermeticUITest
        self.isHermeticUITest = false
        #endif
        self.backgroundMaintenanceObserver = backgroundMaintenanceObserver
        self.clientVersion = clientVersion
        self.allowLoopbackHTTP = allowLoopbackHTTP
        self.deviceName = deviceName ?? Self.resolvedDeviceName()

        if !hasSynchronousTokenRotationHandler,
           let urlAPIClient = apiClient as? URLSessionFDBAPIClient {
            let cacheRef = offlineCacheStore
            self.tokenRotationSetupTask = Task {
                await urlAPIClient.attachTokenRotationHandler { serverID in
                    guard let profiles = try? await cacheRef.listServerProfiles(),
                          let matched = profiles.first(where: { $0.id == serverID }) else {
                        return nil
                    }
                    return ServerEndpoint(serverID: matched.id, baseURL: matched.baseURL)
                }
            }
        } else {
            self.tokenRotationSetupTask = nil
        }
    }

    deinit {
        ownedDiagnosticsSession?.invalidateAndCancel()
    }

    /// Creates the live production container sharing a single `UnauthorizedCoordinator` (synchronously
    /// wired for single-flight 401 token rotation across REST & SSE with zero startup race), a shared
    /// `SystemNetworkPathObserver`, SPKI-pinned isolated `DiagnosticsClient`, `SystemSpotlightIndexer`,
    /// and `SystemLiveActivityController`.
    public static func live(
        clientVersion: String = FDBVersion.current,
        allowLoopbackHTTP: Bool = AppContainer.defaultAllowLoopbackHTTP
    ) -> AppContainer {
        let logger = SafeLogger()
        let vault = KeychainStore()
        let pinningDelegate = SPKIPinningDelegate(credentialVault: vault)
        let rotationBox = SynchronousTokenRotationBox()
        let unauthorizedCoordinator = UnauthorizedCoordinator { serverID in
            await rotationBox.invoke(serverID: serverID)
        }
        let lifecycleController = SSELifecycleController(isForeground: true)
        #if canImport(Network)
        let pathObserver: any NetworkPathObserving = SystemNetworkPathObserver()
        #else
        let pathObserver: (any NetworkPathObserving)? = nil
        #endif
        let oidc = OIDCAuthenticator(allowDebugLoopbackHTTP: allowLoopbackHTTP)
        let biometric = BiometricAuthHelper()
        let userAgent = FDBClientUserAgent.iOS(version: clientVersion)
        let apiClient = URLSessionFDBAPIClient(
            credentialVault: vault,
            pinningDelegate: pinningDelegate,
            unauthorizedCoordinator: unauthorizedCoordinator,
            userAgent: userAgent,
            clientVersion: clientVersion,
            logger: logger
        )
        let sseClient = URLSessionSSEClient(
            credentialVault: vault,
            pinningDelegate: pinningDelegate,
            unauthorizedCoordinator: unauthorizedCoordinator,
            lifecycleController: lifecycleController,
            pathObserver: pathObserver,
            userAgent: userAgent,
            clientVersion: clientVersion,
            logger: logger
        )
        let cacheStore = SQLiteOfflineCacheStore(baseDirectory: SQLiteOfflineCacheStore.defaultBaseDirectory())

        // Install 401 token rotation handler synchronously before any network request can execute.
        rotationBox.install { [weak apiClient, cacheStore] serverID in
            guard let apiClient,
                  let profiles = try? await cacheStore.listServerProfiles(),
                  let matched = profiles.first(where: { $0.id == serverID }) else {
                return false
            }
            return await apiClient.refreshCredentials(
                for: ServerEndpoint(serverID: matched.id, baseURL: matched.baseURL)
            )
        }

        let themeStore = UserDefaultsThemePreferenceStore()
        let diagnosticsStore = DiagnosticsStore()
        let crashObserver = MetricKitCrashObserver(store: diagnosticsStore, appVersion: clientVersion)
        crashObserver.startObserving()

        let diagnosticsSession = makeIsolatedDiagnosticsURLSession(delegate: pinningDelegate)
        #if canImport(Network)
        let diagnosticsService = DiagnosticsClient(
            store: diagnosticsStore,
            session: diagnosticsSession,
            isOnlineProvider: { pathObserver.isOnline },
            appVersion: clientVersion
        )
        #else
        let diagnosticsService = DiagnosticsClient(
            store: diagnosticsStore,
            session: diagnosticsSession,
            appVersion: clientVersion
        )
        #endif

        return AppContainer(
            credentialVault: vault,
            sharedExtensionKeychain: SharedExtensionKeychainStore(
                backend: SystemKeychainBackend(accessGroup: ShareExtensionSession.appGroupIdentifier)
            ),
            spkiPinningDelegate: pinningDelegate,
            unauthorizedCoordinator: unauthorizedCoordinator,
            networkPathObserver: pathObserver,
            oidcAuthenticator: oidc,
            biometricAuth: biometric,
            logger: logger,
            sseLifecycleController: lifecycleController,
            apiClient: apiClient,
            sseClient: sseClient,
            offlineCacheStore: cacheStore,
            themePreferenceStore: themeStore,
            diagnosticsStore: diagnosticsStore,
            crashObserver: crashObserver,
            diagnosticsService: diagnosticsService,
            spotlightIndexer: SystemSpotlightIndexer(),
            liveActivityController: SystemLiveActivityController(),
            clientVersion: clientVersion,
            allowLoopbackHTTP: allowLoopbackHTTP,
            hasSynchronousTokenRotationHandler: true,
            ownedDiagnosticsSession: diagnosticsSession
        )
    }

    #if DEBUG
    /// Creates an isolated, zero-network, zero-Keychain-disk `--uitest-hermetic` container
    /// pre-wired with `"星核演示空间"` across all 10 features, live SSE streaming, FTS5, and VoiceCapture.
    public static func makeHermeticUITestContainer(
        baseDirectory: URL? = nil,
        clientVersion: String = FDBVersion.current
    ) -> AppContainer {
        let rootDir = baseDirectory ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_uitest_hermetic_\(UUID().uuidString)", isDirectory: true)
        let cacheDir = rootDir.appendingPathComponent("sqlite", isDirectory: true)
        let voiceDir = rootDir.appendingPathComponent("voice", isDirectory: true)
        let diagDir = rootDir.appendingPathComponent("diagnostics", isDirectory: true)

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let unauthorized = UnauthorizedCoordinator()
        let lifecycle = SSELifecycleController(isForeground: true)
        let pathObserver = ManualNetworkPathObserver(isOnline: true)
        let cacheStore = SQLiteOfflineCacheStore(baseDirectory: cacheDir)
        let themeStore = UserDefaultsThemePreferenceStore(
            suiteName: "com.fdbase.uitest.hermetic.\(UUID().uuidString)"
        )
        let diagStore = DiagnosticsStore(baseDirectory: diagDir)
        let diagService = HermeticDiagnosticsService(store: diagStore)
        let streamCoordinator = HermeticChatStreamCoordinator()
        let hermeticAPI = HermeticUITestAPIClient(streamCoordinator: streamCoordinator)
        let hermeticSSE = HermeticUITestSSEClient(streamCoordinator: streamCoordinator)
        Task {
            await streamCoordinator.setCompletionHandler { convID, msg in
                await hermeticAPI.appendCompletedAssistantMessage(msg, conversationID: convID)
            }
        }
        let syncClient = HermeticCaptureSyncClient()
        let serverVoiceDir = AtomicSegmentStore.serverDirectory(
            for: HermeticUITestFixture.serverID,
            rootDirectory: voiceDir
        )
        let hermeticVoiceEngine = VoiceCaptureEngine(
            config: VoiceCaptureConfig(sampleRate: 16_000, segmentDurationSeconds: 10.0),
            serverID: HermeticUITestFixture.serverID,
            sessionConfigurator: HermeticVoiceSessionConfigurator(),
            audioInput: HermeticVoiceAudioInput(),
            segmentStore: AtomicSegmentStore(baseDirectory: serverVoiceDir),
            uploadQueue: OfflineSegmentUploadQueue(directory: serverVoiceDir),
            syncClient: syncClient
        )

        let container = AppContainer(
            credentialVault: vault,
            sharedExtensionKeychain: SharedExtensionKeychainStore(backend: InMemoryKeychainBackend()),
            spkiPinningDelegate: pinning,
            unauthorizedCoordinator: unauthorized,
            networkPathObserver: pathObserver,
            oidcAuthenticator: HermeticOIDCLauncher(),
            biometricAuth: HermeticBiometricAuth(),
            logger: SafeLogger(),
            sseLifecycleController: lifecycle,
            apiClient: hermeticAPI,
            sseClient: hermeticSSE,
            offlineCacheStore: cacheStore,
            themePreferenceStore: themeStore,
            diagnosticsStore: diagStore,
            diagnosticsService: diagService,
            captureSyncClient: syncClient,
            voiceCaptureEngine: hermeticVoiceEngine,
            voiceCaptureBaseDirectory: voiceDir,
            spotlightIndexer: InMemorySpotlightIndexer(),
            liveActivityController: MockLiveActivityController(),
            isHermeticUITest: true,
            clientVersion: clientVersion,
            allowLoopbackHTTP: true,
            deviceName: "iPhone Hermetic",
            hasSynchronousTokenRotationHandler: true
        )
        container.registerVoiceCaptureEngine(hermeticVoiceEngine, for: HermeticUITestFixture.serverID)
        return container
    }
    #endif

    /// Returns a Hub-scoped API client that coalesces initial `/shell/bootstrap` loads with
    /// ``FDBAppShellRouter/refreshWorkspaceControlPlane(using:)`` to avoid redundant 2-RTT fetches.
    func makeHubDeduplicatingAPIClient() -> any FDBAPIClientProtocol {
        ShellBootstrapDeduplicatingAPIClient(
            underlying: apiClient,
            coalescer: bootstrapCoalescer
        )
    }

    /// Deterministically awaits attachment of the single-flight 401 token rotation handler on `URLSessionFDBAPIClient`.
    public func configureTokenRotationHandler() async {
        if let setupTask = tokenRotationSetupTask {
            await setupTask.value
            return
        }
        guard let urlAPIClient = apiClient as? URLSessionFDBAPIClient else { return }
        let cacheRef = offlineCacheStore
        await urlAPIClient.attachTokenRotationHandler { serverID in
            guard let profiles = try? await cacheRef.listServerProfiles(),
                  let matched = profiles.first(where: { $0.id == serverID }) else {
                return nil
            }
            return ServerEndpoint(serverID: matched.id, baseURL: matched.baseURL)
        }
    }

    /// Ensures any deferred token-rotation handler setup completes before authenticated traffic starts.
    func ensureTokenRotationHandlerReady() async {
        if let setupTask = tokenRotationSetupTask {
            await setupTask.value
        }
    }

    /// Seeds the pre-authenticated `"星核演示空间"` fixture once when `isHermeticUITest == true` (DEBUG builds only).
    public func seedHermeticFixtureIfNeeded() async {
        #if DEBUG
        guard isHermeticUITest, !hasSeededHermeticFixture else { return }
        hasSeededHermeticFixture = true

        let server = HermeticUITestFixture.demoServer
        try? await offlineCacheStore.upsertServerProfile(server)
        try? await offlineCacheStore.setActiveServer(serverID: server.id)
        try? await credentialVault.saveCredentials(
            ServerCredentials(
                bearerToken: "fdb_hermetic_demo_token",
                sessionID: "sess_hermetic_01"
            ),
            for: server.id
        )
        try? await offlineCacheStore.cacheBrand(
            HermeticUITestFixture.demoBootstrap.brand,
            etag: "W/\"hermetic-brand\"",
            for: server.id
        )
        try? await offlineCacheStore.cacheSpaces([HermeticUITestFixture.demoSpace], for: server.id)
        try? await offlineCacheStore.cacheConversations([HermeticUITestFixture.demoConversation], for: server.id)
        try? await offlineCacheStore.cacheMessages(
            HermeticUITestFixture.demoMessages,
            conversationID: HermeticUITestFixture.conversationID,
            for: server.id
        )
        try? await offlineCacheStore.cacheApprovals(HermeticUITestFixture.demoApprovals, for: server.id)
        themePreferenceStore.saveCachedBrandSync(HermeticUITestFixture.demoBootstrap.brand, for: server.id)
        await indexWorkspaceInSpotlight(server: server, workspaceDisplayName: server.name)
        #endif
    }

    /// Synchronizes the active server's Bearer token, SPKI pins, and default workspace/thread IDs
    /// into the App Group Shared Keychain for `FDBaseShare`, and ensures an APNs sealed decryption
    /// key exists in the App Group Shared Keychain for `FDBaseNotificationService`.
    public func syncSharedExtensionSession(
        for server: ServerProfile,
        defaultSpaceID: String? = nil,
        defaultBotThreadID: String? = nil
    ) async {
        guard let baseURL = URL(string: server.baseURL),
              let creds = try? await credentialVault.readCredentials(for: server.id),
              let token = creds.bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else {
            try? sharedExtensionKeychain.clearShareSession()
            return
        }
        let existing = try? sharedExtensionKeychain.loadShareSession()
        let resolvedSpaceID = defaultSpaceID
            ?? (existing?.serverID == server.id ? existing?.defaultSpaceID : nil)
        let resolvedThreadID = defaultBotThreadID
            ?? (existing?.serverID == server.id ? existing?.defaultBotThreadID : nil)
        let session = ShareExtensionSession(
            serverID: server.id,
            baseURL: baseURL,
            bearerToken: token,
            spkiPins: creds.spkiPins,
            defaultSpaceID: resolvedSpaceID,
            defaultBotThreadID: resolvedThreadID
        )
        try? sharedExtensionKeychain.saveShareSession(session)
        _ = try? sharedExtensionKeychain.ensureAPNsSealedKey(for: server.id)
    }

    /// Writes an explicit server-provisioned 32-byte AES-256-GCM key to Shared Keychain for `FDBaseNotificationService`.
    public func syncAPNsSealedKey(_ keyData: Data, for serverID: String) {
        try? sharedExtensionKeychain.saveAPNsSealedKey(keyData, for: serverID)
    }

    /// Clears the active `FDBaseShare` session from Shared Keychain (and optionally removes the
    /// `FDBaseNotificationService` sealed decryption key on full logout).
    public func clearSharedExtensionSession(removingAPNsKeyFor serverID: String? = nil) {
        try? sharedExtensionKeychain.clearShareSession()
        if let serverID {
            try? sharedExtensionKeychain.deleteAPNsSealedKey(for: serverID)
        }
    }

    /// Runs SQLite WAL truncation checkpointing and 64 MiB disk quota eviction on background transition.
    public func performBackgroundMaintenance(for serverID: String) async {
        if let sqlStore = offlineCacheStore as? SQLiteOfflineCacheStore {
            try? await sqlStore.checkpointWAL(for: serverID, truncate: true)
            _ = try? await sqlStore.enforceDiskQuota(for: serverID)
        }
        if let backgroundMaintenanceObserver {
            await backgroundMaintenanceObserver(serverID)
        }
    }

    /// Executes sub-millisecond local SQLite FTS5 search (`searchOffline`) for the `⌘K` Command Palette,
    /// falling back gracefully to cached entities for custom mock stores.
    public func searchOfflineWorkspace(
        serverID: String,
        query: String,
        limit: Int = 20
    ) async -> [OfflineSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        if let sqlStore = offlineCacheStore as? SQLiteOfflineCacheStore {
            return (try? await sqlStore.searchOffline(for: serverID, query: trimmed, limit: limit)) ?? []
        }

        var hits: [OfflineSearchHit] = []
        let spaces = (try? await offlineCacheStore.readSpaces(for: serverID)) ?? []
        for space in spaces where space.name.localizedCaseInsensitiveContains(trimmed)
            || space.slug.localizedCaseInsensitiveContains(trimmed) {
            hits.append(
                OfflineSearchHit(
                    entityKind: .space,
                    entityID: space.id,
                    spaceSlug: space.slug,
                    title: space.name,
                    snippet: space.description ?? space.slug,
                    score: 1.0
                )
            )
        }

        let conversations = (try? await offlineCacheStore.readConversations(for: serverID)) ?? []
        for conv in conversations where conv.title.localizedCaseInsensitiveContains(trimmed)
            || (conv.lastMessagePreview?.localizedCaseInsensitiveContains(trimmed) == true) {
            hits.append(
                OfflineSearchHit(
                    entityKind: .conversation,
                    entityID: conv.id,
                    spaceSlug: conv.spaceSlug,
                    title: conv.title,
                    snippet: conv.lastMessagePreview ?? "",
                    score: 0.9
                )
            )
        }

        let approvals = (try? await offlineCacheStore.readApprovals(for: serverID)) ?? []
        for approval in approvals where approval.title.localizedCaseInsensitiveContains(trimmed)
            || approval.contextSummary.localizedCaseInsensitiveContains(trimmed) {
            hits.append(
                OfflineSearchHit(
                    entityKind: .approval,
                    entityID: approval.id,
                    spaceSlug: approval.spaceSlug,
                    title: approval.title,
                    snippet: approval.contextSummary,
                    score: 0.85
                )
            )
        }

        return Array(hits.prefix(max(1, limit)))
    }

    /// Indexes a workspace's cached conversations & spaces in CoreSpotlight under `com.fdbase.ios.server.<serverID>`.
    public func indexWorkspaceInSpotlight(
        server: ServerProfile,
        workspaceDisplayName: String? = nil
    ) async {
        let conversations = (try? await offlineCacheStore.readConversations(for: server.id)) ?? []
        let spaces = (try? await offlineCacheStore.readSpaces(for: server.id)) ?? []
        let resolvedName: String
        if let display = workspaceDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines), !display.isEmpty {
            resolvedName = display
        } else {
            resolvedName = server.name
        }
        try? await spotlightIndexer.indexWorkspaceContent(
            serverID: server.id,
            workspaceName: resolvedName,
            conversations: conversations,
            spaces: spaces
        )
    }

    /// Permanently wipes both session secrets (`fdbase.session.<id>`) and TLS trust pins (`fdbase.trust.<id>`)
    /// when a workspace is explicitly signed out and removed.
    public func deleteServerCredentialsCompletely(for serverID: String) async {
        if let keychain = credentialVault as? KeychainStore {
            try? await keychain.deleteServerCompletely(serverID)
        } else {
            try? await credentialVault.clearServer(serverID)
        }
        await unauthorizedCoordinator.resetServer(serverID)
        await bootstrapCoalescer.invalidate(serverID: serverID)
        await evictSPKIPins(for: serverID)
    }

    /// Hydrates saved SPKI pins from Keychain into `SPKIPinningDelegate` using RFC 3986
    /// bracket-stripped IPv6/IPv4 canonical hostnames and explicit non-default port when present.
    public func hydrateSPKIPins(for serverID: String, baseURL: String) async {
        guard let comps = URLComponents(string: baseURL),
              let rawHost = comps.host,
              !rawHost.isEmpty else {
            return
        }
        let canonicalHost = FDBDeepLinkParser.canonicalizeHost(rawHost)
        guard !canonicalHost.isEmpty else { return }
        try? await spkiPinningDelegate.hydratePinsFromVault(
            serverID: serverID,
            host: canonicalHost,
            port: comps.port
        )
    }

    public func evictSPKIPins(for serverID: String) async {
        try? await spkiPinningDelegate.clearPins(for: serverID)
    }

    /// Returns a per-server physically isolated ``VoiceCaptureEngine`` backed by
    /// `AtomicSegmentStore.serverDirectory(for:rootDirectory:)`.
    public func voiceCaptureEngine(for serverID: String) -> VoiceCaptureEngine {
        if let existing = voiceCaptureEnginesByServer[serverID] {
            return existing
        }
        let serverDir = AtomicSegmentStore.serverDirectory(
            for: serverID,
            rootDirectory: voiceCaptureBaseDirectory
        )
        let prodConfig = VoiceCaptureConfig.production()
        let engine = VoiceCaptureEngine(
            config: prodConfig,
            serverID: serverID,
            segmentStore: AtomicSegmentStore(baseDirectory: serverDir),
            uploadQueue: OfflineSegmentUploadQueue(
                directory: serverDir,
                baseRetryDelaySeconds: prodConfig.baseRetryDelaySeconds,
                maxRetryDelaySeconds: prodConfig.maxRetryDelaySeconds,
                maxAttempts: prodConfig.maxUploadAttempts
            ),
            syncClient: captureSyncClient,
            liveTranscriber: OnDeviceSpeechTranscriber()
        )
        voiceCaptureEnginesByServer[serverID] = engine
        return engine
    }

    /// Returns the number of locally queued unsynced voice recording segments for `serverID`.
    public func pendingVoiceSegmentsCount(for serverID: String) async -> Int {
        if let scopedEngine = voiceCaptureEnginesByServer[serverID] {
            return await scopedEngine.snapshot().pendingUploadCount
        }
        let serverDir = AtomicSegmentStore.serverDirectory(
            for: serverID,
            rootDirectory: voiceCaptureBaseDirectory
        )
        let queue = OfflineSegmentUploadQueue(directory: serverDir)
        return await queue.pendingCount()
    }

    /// Registers a custom/test ``VoiceCaptureEngine`` under `serverID` for lifecycle management.
    public func registerVoiceCaptureEngine(_ engine: VoiceCaptureEngine, for serverID: String) {
        voiceCaptureEnginesByServer[serverID] = engine
    }

    /// Aborts any active recording bound to `serverID` without deleting isolated offline storage
    /// (used when switching between still-authenticated servers).
    public func abortActiveVoiceCapture(for serverID: String, reason: String = "server_switched") async {
        if let scopedEngine = voiceCaptureEnginesByServer[serverID] {
            await scopedEngine.abortCapture(reason: reason)
        }
        if await voiceCaptureEngine.activeServerID() == serverID {
            await voiceCaptureEngine.abortCapture(reason: reason)
        }
        await liveActivityController.syncVoiceCaptureActivity(
            serverID: serverID,
            workspaceName: "",
            state: nil
        )
    }

    /// Aborts active microphone capture for `serverID` first and then physically wipes the
    /// server's isolated WAV segments and offline upload queue on logout / session invalidation.
    public func abortAndPurgeVoiceCapture(for serverID: String, reason: String = "logout") async {
        if let scopedEngine = voiceCaptureEnginesByServer.removeValue(forKey: serverID) {
            await scopedEngine.abortAndPurgeStorage(reason: reason)
        }
        if await voiceCaptureEngine.activeServerID() == serverID {
            await voiceCaptureEngine.abortCapture(reason: reason)
        }
        AtomicSegmentStore.purgeServerDirectory(for: serverID, rootDirectory: voiceCaptureBaseDirectory)
        await liveActivityController.syncVoiceCaptureActivity(
            serverID: serverID,
            workspaceName: "",
            state: nil
        )
    }

    private nonisolated static func makeIsolatedDiagnosticsURLSession(
        delegate: SPKIPinningDelegate
    ) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    private nonisolated static func makeTLSErrorResolver(
        pinningDelegate: SPKIPinningDelegate
    ) -> TLSErrorResolver {
        { host in
            guard let pinningError = pinningDelegate.consumeLastTLSError(forHost: host) else {
                return nil
            }
            switch pinningError {
            case let .pinMismatch(info):
                let expectedJoined = info.expectedPins.sorted().joined(separator: ",")
                return .spkiPinMismatch(
                    expected: expectedJoined.isEmpty ? nil : expectedJoined,
                    actual: info.actualSPKISHA256
                )
            case let .untrustedCertificate(info):
                return .tlsError(
                    detail: "untrusted_certificate host=\(info.host) subject=\(info.subject) spki=\(info.spkiSHA256)"
                )
            case let .expiredOrNotYetValid(certHost, pin):
                return .tlsError(detail: "certificate_validity_window host=\(certHost) spki=\(pin)")
            case let .emptyCertificateChain(certHost):
                return .tlsError(detail: "empty_certificate_chain host=\(certHost)")
            case .invalidCertificateDER:
                return .tlsError(detail: "invalid_certificate_der")
            }
        }
    }

    private static func resolvedDeviceName() -> String {
        #if canImport(UIKit)
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "iOS" : name
        #else
        return "macOS"
        #endif
    }
}
