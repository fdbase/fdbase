import Foundation

// MARK: - Narrow ISP REST Domain Client Protocols

/// Authentication, OIDC PKCE exchange, pair-code redemption, and active session governance (`FDBNetworking`).
public protocol AuthSessionClientProtocol: Sendable {
    func login(endpoint: ServerEndpoint, request: LoginRequest) async throws -> LoginResponse
    func fetchAuthMe(endpoint: ServerEndpoint) async throws -> ShellAuthMe
    func listAuthSessions(endpoint: ServerEndpoint) async throws -> [SessionInfo]
    func revokeAuthSession(endpoint: ServerEndpoint, sessionID: String) async throws -> Bool
    func logout(endpoint: ServerEndpoint) async throws -> Bool
    func previewPairCode(baseURL: String, code: String) async throws -> PairCodePreview
    func redeemPairCode(baseURL: String, request: PairCodeRedeemRequest) async throws -> PairCodeRedeemResponse
    func listOIDCProviders(baseURL: String) async throws -> [OIDCProvider]
    func startOIDCLogin(baseURL: String, providerSlug: String, request: OIDCStartRequest) async throws -> OIDCStartResponse
    func completeOIDCCallback(baseURL: String, providerSlug: String, request: OIDCCallbackRequest) async throws -> LoginResponse
    func exchangeDesktopOIDCCode(baseURL: String, request: DesktopExchangeRequest) async throws -> LoginResponse
}

public extension AuthSessionClientProtocol {
    func startOIDCLogin(
        baseURL: String,
        providerSlug: String,
        request: OIDCStartRequest
    ) async throws -> OIDCStartResponse {
        _ = (baseURL, providerSlug, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedOIDCAPI", detail: "startOIDCLogin")
    }

    func completeOIDCCallback(
        baseURL: String,
        providerSlug: String,
        request: OIDCCallbackRequest
    ) async throws -> LoginResponse {
        _ = (baseURL, providerSlug, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedOIDCAPI", detail: "completeOIDCCallback")
    }

    func exchangeDesktopOIDCCode(
        baseURL: String,
        request: DesktopExchangeRequest
    ) async throws -> LoginResponse {
        _ = (baseURL, request)
        throw FDBAppError.httpStatus(404, rawBody: "oidc_desktop_exchange_removed")
    }
}

/// Server discovery, version capabilities, shell bootstrap, brand overrides, dashboard overview, and UI manifest (`FDBNetworking`).
public protocol WorkspaceBootstrapClientProtocol: Sendable {
    func fetchHealth(baseURL: String) async throws -> ServerHealthResponse
    func fetchCapabilities(baseURL: String, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities>
    func fetchCapabilities(endpoint: ServerEndpoint, spaceID: String?, ifNoneMatch: String?) async throws -> CachedResponse<ServerCapabilities>
    func fetchShellBootstrap(endpoint: ServerEndpoint, ifNoneMatch: String?) async throws -> CachedResponse<ShellBootstrap>
    func fetchBrand(endpoint: ServerEndpoint) async throws -> BrandConfig
    func fetchDashboardOverview(endpoint: ServerEndpoint, days: Int?, spaceSlug: String?) async throws -> DashboardOverview
    func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest
}

public extension WorkspaceBootstrapClientProtocol {
    func fetchCapabilities(
        endpoint: ServerEndpoint,
        spaceID: String?,
        ifNoneMatch: String?
    ) async throws -> CachedResponse<ServerCapabilities> {
        _ = spaceID
        return try await fetchCapabilities(baseURL: endpoint.baseURL, ifNoneMatch: ifNoneMatch)
    }
}

/// Conversations (`workspace-hub-chat` proxy) and host headless Agent Run lifecycle (`FDBNetworking`).
public protocol HubChatClientProtocol: Sendable {
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary]
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage]
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult
    func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool

    func createAgentRun(endpoint: ServerEndpoint, request: CreateAgentRunRequest) async throws -> StartAgentRunResult
    func listAgentRuns(
        endpoint: ServerEndpoint,
        spaceID: String?,
        spaceSlug: String?,
        conversationID: String?,
        status: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [HeadlessAgentRun]
    func getAgentRun(endpoint: ServerEndpoint, runID: String) async throws -> AgentRunDetail
    func cancelAgentRun(endpoint: ServerEndpoint, runID: String, reason: String?) async throws -> CancelAgentRunResult
    func steerAgentRun(endpoint: ServerEndpoint, runID: String, request: SteerRunRequest) async throws -> SteerRunResponse
    func answerAgentClarification(
        endpoint: ServerEndpoint,
        runID: String,
        questionID: String,
        request: ClarifyAnswerRequest
    ) async throws -> ClarifyAnswerResponse

    // Native fdbase /api/v1/conversations* endpoints
    func listNativeConversations(endpoint: ServerEndpoint, spaceID: String?, query: String?) async throws -> [ConversationSummary]
    func createNativeConversation(endpoint: ServerEndpoint, request: NativeCreateConversationRequest) async throws -> ConversationSummary
    func listNativeMessages(endpoint: ServerEndpoint, conversationID: String, limit: Int?, before: String?) async throws -> [ChatMessage]
    func stopNativeConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool
}

public extension HubChatClientProtocol {
    func listNativeConversations(
        endpoint: ServerEndpoint,
        spaceID: String?,
        query: String?
    ) async throws -> [ConversationSummary] {
        _ = (endpoint, spaceID, query)
        return []
    }

    func createNativeConversation(
        endpoint: ServerEndpoint,
        request: NativeCreateConversationRequest
    ) async throws -> ConversationSummary {
        _ = (endpoint, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedNativeChatAPI", detail: "createNativeConversation")
    }

    func listNativeMessages(
        endpoint: ServerEndpoint,
        conversationID: String,
        limit: Int?,
        before: String?
    ) async throws -> [ChatMessage] {
        _ = (endpoint, conversationID, limit, before)
        return []
    }

    func stopNativeConversation(
        endpoint: ServerEndpoint,
        conversationID: String
    ) async throws -> Bool {
        _ = (endpoint, conversationID)
        throw FDBAppError.unexpected(typeName: "UnimplementedNativeChatAPI", detail: "stopNativeConversation")
    }
    func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult {
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceHubChat)
    }

    func createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest
    ) async throws -> StartAgentRunResult {
        throw FDBAppError.unexpected(typeName: "UnimplementedAgentRunAPI", detail: "createAgentRun")
    }

    func listAgentRuns(
        endpoint: ServerEndpoint,
        spaceID: String?,
        spaceSlug: String?,
        conversationID: String?,
        status: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [HeadlessAgentRun] {
        []
    }

    func getAgentRun(endpoint: ServerEndpoint, runID: String) async throws -> AgentRunDetail {
        throw FDBAppError.unexpected(typeName: "UnimplementedAgentRunAPI", detail: "getAgentRun")
    }

    /// Fail-explicit default: never fabricates a fake `canceled: true` receipt on unimplemented conformers.
    func cancelAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        reason: String?
    ) async throws -> CancelAgentRunResult {
        _ = (endpoint, runID, reason)
        throw FDBAppError.unexpected(typeName: "UnimplementedAgentRunAPI", detail: "cancelAgentRun")
    }

    func steerAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        request: SteerRunRequest
    ) async throws -> SteerRunResponse {
        _ = (endpoint, runID, request)
        throw FDBAppError.httpStatus(404, rawBody: "steer_not_implemented")
    }

    func answerAgentClarification(
        endpoint: ServerEndpoint,
        runID: String,
        questionID: String,
        request: ClarifyAnswerRequest
    ) async throws -> ClarifyAnswerResponse {
        _ = (endpoint, runID, questionID, request)
        throw FDBAppError.httpStatus(404, rawBody: "clarify_not_implemented")
    }
}

/// Human-in-the-loop (HITL) governance approvals inbox, detail, timeline, and idempotent decision contract (`FDBNetworking`).
public protocol ApprovalsClientProtocol: Sendable {
    func listApprovals(endpoint: ServerEndpoint, status: String?, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ApprovalItem]
    func fetchApprovalCount(endpoint: ServerEndpoint, status: String?, spaceSlug: String?) async throws -> ApprovalCountSummary
    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem
    func fetchApprovalTimeline(endpoint: ServerEndpoint, approvalID: String) async throws -> [ApprovalTimelineEntry]
    func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse
}

/// Knowledge spaces, VFS directory tree, markdown/text reading, bounded binary downloads, KB governance, and remote search (`FDBNetworking`).
public protocol SpacesClientProtocol: Sendable {
    func listSpaces(endpoint: ServerEndpoint) async throws -> [SpaceSummary]
    func fetchSpaceTree(endpoint: ServerEndpoint, spaceSlug: String, path: String?) async throws -> [FileTreeNode]
    func fetchSpaceFile(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> FileContent
    func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile
    func fetchFileGovernance(endpoint: ServerEndpoint, spaceSlug: String, path: String) async throws -> KBFileGovernance?
    func search(endpoint: ServerEndpoint, query: String, spaceSlug: String?, limit: Int?) async throws -> [SearchHit]
}

public extension SpacesClientProtocol {
    func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        _ = (endpoint, spaceSlug, path, maxBytes)
        throw FDBAppError.unexpected(typeName: "UnimplementedSpaceDownloadAPI", detail: "downloadSpaceFile")
    }

    func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> SpaceBinaryFile {
        try await downloadSpaceFile(
            endpoint: endpoint,
            spaceSlug: spaceSlug,
            path: path,
            maxBytes: SpaceMediaSafetyPolicy.defaultMaxPreviewBytes
        )
    }

    func fetchFileGovernance(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> KBFileGovernance? {
        _ = (endpoint, spaceSlug, path)
        return nil
    }
}

/// Native `fdbase` Knowledge Base documents, folders, search, and downloads (`/api/v1/kb/*`).
public protocol KBClientProtocol: Sendable {
    func listKBDocuments(endpoint: ServerEndpoint, spaceID: String, folderID: String?) async throws -> [KBDocumentSummary]
    func createKBDocument(endpoint: ServerEndpoint, request: CreateKBDocumentRequest) async throws -> KBDocumentDetail
    func fetchKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> KBDocumentDetail
    func updateKBDocument(endpoint: ServerEndpoint, documentID: String, request: UpdateKBDocumentRequest) async throws -> KBDocumentDetail
    func deleteKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> Bool
    func downloadKBDocument(endpoint: ServerEndpoint, documentID: String, maxBytes: Int) async throws -> SpaceBinaryFile
    func listKBFolders(endpoint: ServerEndpoint, spaceID: String) async throws -> [KBFolder]
    func createKBFolder(endpoint: ServerEndpoint, request: CreateKBFolderRequest) async throws -> KBFolder
    func searchKB(endpoint: ServerEndpoint, query: String, spaceID: String?, limit: Int?) async throws -> [KBSearchHit]
}

public extension KBClientProtocol {
    func listKBDocuments(endpoint: ServerEndpoint, spaceID: String, folderID: String?) async throws -> [KBDocumentSummary] {
        _ = (endpoint, spaceID, folderID)
        return []
    }

    func createKBDocument(endpoint: ServerEndpoint, request: CreateKBDocumentRequest) async throws -> KBDocumentDetail {
        _ = (endpoint, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "createKBDocument")
    }

    func fetchKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> KBDocumentDetail {
        _ = (endpoint, documentID)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "fetchKBDocument")
    }

    func updateKBDocument(
        endpoint: ServerEndpoint,
        documentID: String,
        request: UpdateKBDocumentRequest
    ) async throws -> KBDocumentDetail {
        _ = (endpoint, documentID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "updateKBDocument")
    }

    func deleteKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> Bool {
        _ = (endpoint, documentID)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "deleteKBDocument")
    }

    func downloadKBDocument(endpoint: ServerEndpoint, documentID: String, maxBytes: Int) async throws -> SpaceBinaryFile {
        _ = (endpoint, documentID, maxBytes)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "downloadKBDocument")
    }

    func downloadKBDocument(endpoint: ServerEndpoint, documentID: String) async throws -> SpaceBinaryFile {
        try await downloadKBDocument(
            endpoint: endpoint,
            documentID: documentID,
            maxBytes: SpaceMediaSafetyPolicy.defaultMaxPreviewBytes
        )
    }

    func listKBFolders(endpoint: ServerEndpoint, spaceID: String) async throws -> [KBFolder] {
        _ = (endpoint, spaceID)
        return []
    }

    func createKBFolder(endpoint: ServerEndpoint, request: CreateKBFolderRequest) async throws -> KBFolder {
        _ = (endpoint, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedKBAPI", detail: "createKBFolder")
    }

    func searchKB(endpoint: ServerEndpoint, query: String, spaceID: String?, limit: Int?) async throws -> [KBSearchHit] {
        _ = (endpoint, query, spaceID, limit)
        return []
    }
}

/// Multi-dimensional tables schema, query, and record CRUD contract (`/api/v1/tables/*`).
public protocol TablesClientProtocol: Sendable {
    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary]
    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema
    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult
    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord
    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord
}

public extension TablesClientProtocol {
    func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return []
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        _ = (endpoint, tableID)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "fetchTableSchema")
    }

    func queryTableRecords(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableQueryRequest
    ) async throws -> TableQueryResult {
        _ = (endpoint, tableID, request)
        return TableQueryResult()
    }

    func createTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableRecordRequest
    ) async throws -> TableRecord {
        _ = (endpoint, tableID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "createTableRecord")
    }

    func updateTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        request: UpdateTableRecordRequest
    ) async throws -> TableRecord {
        _ = (endpoint, tableID, recordID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "updateTableRecord")
    }
}

/// Optional Workspace Calendar plugin contract (`/api/v1/ext/routes/workspace-calendar/*`).
public protocol CalendarClientProtocol: Sendable {
    func listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> [WorkspaceCalendarSummary]
    func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem]
    func createCalendarEvent(endpoint: ServerEndpoint, request: CreateCalendarEventRequest) async throws -> CalendarEventItem
    func fetchCalendarFreeBusy(endpoint: ServerEndpoint, request: CalendarFreeBusyRequest) async throws -> CalendarFreeBusyResult
    func findCalendarSlots(endpoint: ServerEndpoint, request: CalendarFindSlotsRequest) async throws -> CalendarFindSlotsResult
}

public extension CalendarClientProtocol {
    func listCalendars(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> [WorkspaceCalendarSummary] {
        _ = (endpoint, spaceSlug)
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar)
    }

    func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem] {
        _ = (endpoint, start, end, timezone, calendarID, spaceSlug, query, limit)
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar)
    }

    func createCalendarEvent(
        endpoint: ServerEndpoint,
        request: CreateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        _ = (endpoint, request)
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar)
    }

    func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        _ = (endpoint, request)
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar)
    }

    func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        _ = (endpoint, request)
        throw FDBAppError.pluginUnavailable(slug: FDBExtensionSlugs.workspaceCalendar)
    }
}

/// Space-scoped Ontology schemas, objects, link traversal, and action execution logs (`/api/v1/ontology/spaces/{slug}/*`).
public protocol OntologyClientProtocol: Sendable {
    func listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) async throws -> [OntologySchemaRecord]
    func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult
    func fetchOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectID: String
    ) async throws -> OntologyObjectInstance
    func traverseOntologyLinks(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        linkType: String,
        request: OntologyTraverseLinksRequest
    ) async throws -> OntologyTraverseLinksResult
    func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord]
    func batchQueryOntologyObjects(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest
    ) async throws -> OntologyBatchQueryResult
}

public extension OntologyClientProtocol {
    func listOntologySchemas(endpoint: ServerEndpoint, spaceSlug: String) async throws -> [OntologySchemaRecord] {
        _ = (endpoint, spaceSlug)
        return []
    }

    func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult {
        _ = (endpoint, spaceSlug, request)
        return OntologyQueryObjectsResult(namespace: namespace, objectType: objectType)
    }

    func fetchOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectID: String
    ) async throws -> OntologyObjectInstance {
        _ = (endpoint, spaceSlug, namespace, objectType, objectID)
        throw FDBAppError.unexpected(typeName: "UnimplementedOntologyAPI", detail: "fetchOntologyObject")
    }

    func traverseOntologyLinks(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        linkType: String,
        request: OntologyTraverseLinksRequest
    ) async throws -> OntologyTraverseLinksResult {
        _ = (endpoint, spaceSlug)
        return OntologyTraverseLinksResult(
            namespace: namespace,
            linkPath: request.linkPath.isEmpty ? [linkType] : request.linkPath
        )
    }

    func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord] {
        _ = (endpoint, spaceSlug, namespace, limit)
        return []
    }

    func batchQueryOntologyObjects(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest
    ) async throws -> OntologyBatchQueryResult {
        _ = (endpoint, request)
        return OntologyBatchQueryResult(results: [])
    }
}

/// Dynamic plugin L1 Tone IR document loading, Ontology action execution, and controlled extension proxy routes (`FDBNetworking`).
public protocol PluginsToneIRClientProtocol: Sendable {
    func fetchToneIRDocument(
        endpoint: ServerEndpoint,
        toneIREndpointPath: String,
        expectedExtensionID: String?
    ) async throws -> Data
    func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse
    func invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        bodyData: Data?,
        idempotencyKey: String?,
        extraHeaders: [String: String]
    ) async throws -> Data
}

public extension PluginsToneIRClientProtocol {
    func fetchToneIRDocument(
        endpoint: ServerEndpoint,
        toneIREndpointPath: String,
        expectedExtensionID: String?
    ) async throws -> Data {
        switch ToneIREndpointValidator.validate(toneIREndpointPath, expectedExtensionID: expectedExtensionID) {
        case let .invalid(reason):
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid tone_ir_endpoint",
                    detail: reason
                )
            )
        case let .valid(route):
            return try await invokeExtensionRoute(
                endpoint: endpoint,
                slug: route.slug,
                path: route.subpath,
                method: "GET",
                queryItems: route.queryParams.map { URLQueryItem(name: $0.name, value: $0.value) },
                bodyData: nil,
                idempotencyKey: nil,
                extraHeaders: [:]
            )
        }
    }

    func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse {
        _ = (endpoint, spaceSlug, namespace, actionType, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedOntologyActionAPI", detail: "executeOntologyAction")
    }

    func invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        bodyData: Data?,
        idempotencyKey: String?,
        extraHeaders: [String: String]
    ) async throws -> Data {
        _ = (endpoint, path, method, queryItems, bodyData, idempotencyKey, extraHeaders)
        throw FDBAppError.pluginUnavailable(slug: slug, detail: "invokeExtensionRoute_unimplemented")
    }
}

/// Named Bots, group-chat channels, and autonomous duty triggers (`/api/v1/spaces/{space_id}/bots*`).
public protocol BotsClientProtocol: Sendable {
    func listBots(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotSummary]
    func listBotThreads(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotThreadSummary]
    func createBotThread(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: CreateBotThreadRequest
    ) async throws -> BotThreadSummary
    func listBotThreadMessages(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        sinceRev: Int64?
    ) async throws -> [BotThreadMessage]
    func postBotThreadMessage(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        request: PostBotThreadMessageRequest
    ) async throws -> PostBotThreadMessageResponse
    func listSpaceBotTriggers(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotTriggerSummary]
    func runBotTrigger(
        endpoint: ServerEndpoint,
        spaceID: String,
        triggerID: String,
        request: RunBotTriggerRequest
    ) async throws -> RunBotTriggerResponse
}

public extension BotsClientProtocol {
    func listBots(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotSummary] {
        _ = (endpoint, spaceID)
        return []
    }

    func listBotThreads(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotThreadSummary] {
        _ = (endpoint, spaceID)
        return []
    }

    func createBotThread(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: CreateBotThreadRequest
    ) async throws -> BotThreadSummary {
        _ = (endpoint, spaceID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedBotsAPI", detail: "createBotThread")
    }

    func listBotThreadMessages(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        sinceRev: Int64?
    ) async throws -> [BotThreadMessage] {
        _ = (endpoint, spaceID, threadID, sinceRev)
        return []
    }

    func postBotThreadMessage(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        request: PostBotThreadMessageRequest
    ) async throws -> PostBotThreadMessageResponse {
        _ = (endpoint, spaceID, threadID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedBotsAPI", detail: "postBotThreadMessage")
    }

    func listSpaceBotTriggers(endpoint: ServerEndpoint, spaceID: String) async throws -> [BotTriggerSummary] {
        _ = (endpoint, spaceID)
        return []
    }

    func runBotTrigger(
        endpoint: ServerEndpoint,
        spaceID: String,
        triggerID: String,
        request: RunBotTriggerRequest
    ) async throws -> RunBotTriggerResponse {
        _ = (endpoint, spaceID, triggerID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedBotsAPI", detail: "runBotTrigger")
    }
}

/// AI Gateway model capability catalog (`GET /api/v1/gateway/models`).
public protocol GatewayModelsClientProtocol: Sendable {
    func listGatewayModels(endpoint: ServerEndpoint) async throws -> [GatewayModelEntry]
}

public extension GatewayModelsClientProtocol {
    func listGatewayModels(endpoint: ServerEndpoint) async throws -> [GatewayModelEntry] {
        _ = endpoint
        return []
    }
}

/// Space-scoped MemoryHub lightweight verification, keyword recall, and bidirectional tombstone forget contract
/// (`/api/v1/spaces/{space_id}/memory*`). Strictly stateless / volatile-only on iOS (zero local persistence).
public protocol MemoryAPI: Sendable {
    func listMemoryEntries(
        endpoint: ServerEndpoint,
        spaceID: String,
        tier: MemoryTier?,
        kind: MemoryKind?,
        sinceRev: Int64?,
        limit: Int?
    ) async throws -> MemorySyncPage

    func recallMemory(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: MemoryRecallRequest
    ) async throws -> MemoryRecallResponse

    func forgetMemoryEntry(
        endpoint: ServerEndpoint,
        spaceID: String,
        entryID: String
    ) async throws -> MemoryForgetResponse
}

public extension MemoryAPI {
    func listMemoryEntries(
        endpoint: ServerEndpoint,
        spaceID: String,
        tier: MemoryTier? = nil,
        kind: MemoryKind? = nil,
        sinceRev: Int64? = nil,
        limit: Int? = nil
    ) async throws -> MemorySyncPage {
        _ = (endpoint, spaceID, tier, kind, sinceRev, limit)
        return MemorySyncPage(entries: [])
    }

    func recallMemory(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: MemoryRecallRequest
    ) async throws -> MemoryRecallResponse {
        _ = (endpoint, spaceID, request)
        return MemoryRecallResponse(hits: [])
    }

    func forgetMemoryEntry(
        endpoint: ServerEndpoint,
        spaceID: String,
        entryID: String
    ) async throws -> MemoryForgetResponse {
        _ = (endpoint, spaceID, entryID)
        throw FDBAppError.unexpected(typeName: "UnimplementedMemoryAPI", detail: "forgetMemoryEntry")
    }
}

public typealias MemoryClientProtocol = MemoryAPI

// MARK: - Narrow ISP Offline FTS5 Search & WAL Maintenance Store Protocols

/// Entity category indexed in local `offline_search_fts` (`FDBPersistence`).
public enum OfflineSearchEntityKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case space
    case conversation
    case message
    case approval
}

/// Sub-millisecond local FTS5 search hit across cached spaces, conversations, messages, and approvals.
public struct OfflineSearchHit: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(entityKind.rawValue):\(entityID)" }
    public let entityKind: OfflineSearchEntityKind
    public let entityID: String
    public let spaceSlug: String?
    public let title: String
    public let snippet: String
    public let score: Double

    public init(
        entityKind: OfflineSearchEntityKind,
        entityID: String,
        spaceSlug: String? = nil,
        title: String,
        snippet: String,
        score: Double
    ) {
        self.entityKind = entityKind
        self.entityID = entityID
        self.spaceSlug = spaceSlug
        self.title = title
        self.snippet = snippet
        self.score = score
    }
}

/// Narrow read-only local FTS5 full-text search contract (`FDBPersistence.SQLiteOfflineCacheStore`).
public protocol OfflineSearchStoreProtocol: Sendable {
    func searchOffline(serverID: String, query: String, limit: Int) async throws -> [OfflineSearchHit]
}

public extension OfflineSearchStoreProtocol {
    func searchOffline(serverID: String, query: String) async throws -> [OfflineSearchHit] {
        try await searchOffline(serverID: serverID, query: query, limit: 20)
    }
}

/// Summary returned after enforcing per-server SQLite disk quota limits.
public struct DiskQuotaReport: Sendable, Equatable, Hashable {
    public let bytesBefore: Int64
    public let bytesAfter: Int64
    public let evictedMessages: Int
    public let evictedConversations: Int
    public let evictedApprovals: Int

    public init(
        bytesBefore: Int64,
        bytesAfter: Int64,
        evictedMessages: Int = 0,
        evictedConversations: Int = 0,
        evictedApprovals: Int = 0
    ) {
        self.bytesBefore = bytesBefore
        self.bytesAfter = bytesAfter
        self.evictedMessages = evictedMessages
        self.evictedConversations = evictedConversations
        self.evictedApprovals = evictedApprovals
    }
}

/// Narrow SQLite WAL lifecycle & disk quota maintenance contract (`FDBPersistence.SQLiteOfflineCacheStore`).
public protocol OfflineMaintenanceStoreProtocol: Sendable {
    func checkpointWAL(serverID: String, truncate: Bool) async throws
    @discardableResult
    func enforceDiskQuota(serverID: String, maxBytes: Int64) async throws -> DiskQuotaReport
}

public extension OfflineMaintenanceStoreProtocol {
    func checkpointWAL(serverID: String) async throws {
        try await checkpointWAL(serverID: serverID, truncate: true)
    }

    @discardableResult
    func enforceDiskQuota(serverID: String) async throws -> DiskQuotaReport {
        try await enforceDiskQuota(serverID: serverID, maxBytes: 64 * 1_024 * 1_024)
    }
}
