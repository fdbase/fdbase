import FDBCore
import Foundation

// MARK: - Domain API Endpoints (Tables, Calendar, Ontology, Chat, Agent Runs, Approvals, Extensions)

extension URLSessionFDBAPIClient {
    // MARK: - Multi-Dimensional Tables (/api/v1/tables/*)

    public func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        var items: [URLQueryItem] = []
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space", value: spaceSlug))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let offset {
            items.append(URLQueryItem(name: "offset", value: String(offset)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(TableSummary.self, from: data, envelopeKeys: ["items", "tables"])
        }
    }

    public func fetchTableSchema(
        endpoint: ServerEndpoint,
        tableID: String
    ) async throws -> TableWithSchema {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(TableWithSchema.self, from: data)
        }
    }

    public func queryTableRecords(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableQueryRequest
    ) async throws -> TableQueryResult {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "records", "query"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableQueryResult.self, from: data)
        }
    }

    public func createTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableRecordRequest
    ) async throws -> TableRecord {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "records"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableRecord.self, from: data)
        }
    }

    public func updateTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        request: UpdateTableRecordRequest
    ) async throws -> TableRecord {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeRecordID = try Self.validateSinglePathSegment(recordID, fieldName: "record_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "records", safeRecordID],
            method: "PATCH",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableRecord.self, from: data)
        }
    }

    // MARK: - Workspace Calendar (/api/v1/ext/routes/workspace-calendar/*)

    public func listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> [WorkspaceCalendarSummary] {
        var items: [URLQueryItem] = []
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceCalendar,
            path: "calendars"
        )
        return try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceCalendar,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                WorkspaceCalendarSummary.self,
                from: data,
                envelopeKeys: ["calendars", "items"]
            )
        }
    }

    public func listCalendarEvents(
        endpoint: ServerEndpoint,
        start: String?,
        end: String?,
        timezone: String?,
        calendarID: String?,
        spaceSlug: String?,
        query: String?,
        limit: Int?
    ) async throws -> [CalendarEventItem] {
        var items: [URLQueryItem] = []
        if let start = Self.nonBlank(start) {
            items.append(URLQueryItem(name: "start", value: start))
        }
        if let end = Self.nonBlank(end) {
            items.append(URLQueryItem(name: "end", value: end))
        }
        if let timezone = Self.nonBlank(timezone) {
            items.append(URLQueryItem(name: "timezone", value: timezone))
        }
        if let calendarID = Self.nonBlank(calendarID) {
            items.append(URLQueryItem(name: "calendar_id", value: calendarID))
        }
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        if let query = Self.nonBlank(query) {
            items.append(URLQueryItem(name: "q", value: query))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceCalendar,
            path: "events"
        )
        return try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceCalendar,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                CalendarEventItem.self,
                from: data,
                envelopeKeys: ["events", "items"]
            )
        }
    }

    public func createCalendarEvent(
        endpoint: ServerEndpoint,
        request: CreateCalendarEventRequest
    ) async throws -> CalendarEventItem {
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceCalendar,
            path: "events"
        )
        return try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceCalendar,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CalendarEventItem.self, from: data)
        }
    }

    public func fetchCalendarFreeBusy(
        endpoint: ServerEndpoint,
        request: CalendarFreeBusyRequest
    ) async throws -> CalendarFreeBusyResult {
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceCalendar,
            path: "freebusy"
        )
        return try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceCalendar,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CalendarFreeBusyResult.self, from: data)
        }
    }

    public func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceCalendar,
            path: "find-slots"
        )
        return try await executeExtensionCollection(
            slug: FDBExtensionSlugs.workspaceCalendar,
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CalendarFindSlotsResult.self, from: data)
        }
    }

    // MARK: - Ontology (/api/v1/ontology/spaces/{slug}/*)

    public func listOntologySchemas(
        endpoint: ServerEndpoint,
        spaceSlug: String
    ) async throws -> [OntologySchemaRecord] {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "spaces", safeSpace, "schemas"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(OntologySchemaRecord.self, from: data, envelopeKeys: ["items", "schemas"])
        }
    }

    public func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        let safeNamespace = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeObjectType = try Self.validateSinglePathSegment(objectType, fieldName: "object_type")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: [
                "api", "v1", "ontology", "spaces", safeSpace,
                "namespaces", safeNamespace, "objects", safeObjectType, "query",
            ],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(OntologyQueryObjectsResult.self, from: data)
        }
    }

    public func fetchOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectID: String
    ) async throws -> OntologyObjectInstance {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        let safeNamespace = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeObjectType = try Self.validateSinglePathSegment(objectType, fieldName: "object_type")
        let safeObjectID = try Self.validateSinglePathSegment(objectID, fieldName: "object_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: [
                "api", "v1", "ontology", "spaces", safeSpace,
                "namespaces", safeNamespace, "objects", safeObjectType, safeObjectID,
            ],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(OntologyObjectInstance.self, from: data)
        }
    }

    public func traverseOntologyLinks(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        linkType: String,
        request: OntologyTraverseLinksRequest
    ) async throws -> OntologyTraverseLinksResult {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        let safeNamespace = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeLinkType = try Self.validateSinglePathSegment(linkType, fieldName: "link_type")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: [
                "api", "v1", "ontology", "spaces", safeSpace,
                "namespaces", safeNamespace, "links", safeLinkType, "traverse",
            ],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(OntologyTraverseLinksResult.self, from: data)
        }
    }

    public func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord] {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        var items: [URLQueryItem] = []
        if let namespace = Self.nonBlank(namespace) {
            items.append(URLQueryItem(name: "namespace", value: namespace))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "spaces", safeSpace, "actions", "executions"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(OntologyActionExecutionRecord.self, from: data, envelopeKeys: ["items"])
        }
    }

    public func batchQueryOntologyObjects(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest
    ) async throws -> OntologyBatchQueryResult {
        guard !request.queries.isEmpty else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Empty batch query",
                    detail: "queries must not be empty"
                )
            )
        }
        guard request.queries.count <= OntologyBatchQueryRequest.maxBatchQueryItems else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Batch query limit exceeded",
                    detail: "queries exceeds maximum batch size of \(OntologyBatchQueryRequest.maxBatchQueryItems)"
                )
            )
        }
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "batch-query"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(OntologyBatchQueryResult.self, from: data)
        }
    }

    // MARK: - Conversations (workspace-hub-chat Plugin Proxy)

    public func discoverWorkspaceHubChatAvailable(endpoint: ServerEndpoint) async throws -> Bool {
        let manifest = try await fetchUIManifest(endpoint: endpoint)
        return manifest.isWorkspaceHubChatAvailable()
    }

    public func listConversations(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [ConversationSummary] {
        var items: [URLQueryItem] = []
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let offset {
            items.append(URLQueryItem(name: "offset", value: String(offset)))
        }
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations"
        )
        return try await executeHubChatCollection(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                ConversationSummary.self,
                from: data,
                envelopeKeys: ["conversations", "items", "entries"]
            )
        }
    }

    public func createConversation(
        endpoint: ServerEndpoint,
        request: CreateConversationRequest
    ) async throws -> ConversationSummary {
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations"
        )
        return try await executeHubChatCollection(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(ConversationSummary.self, from: data)
        }
    }

    public func fetchUnreadSummary(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> ConversationUnreadSummary {
        var items: [URLQueryItem] = []
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/unread-summary"
        )
        return try await executeHubChatCollection(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(ConversationUnreadSummary.self, from: data)
        }
    }

    public func listMessages(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        limit: Int?
    ) async throws -> [ChatMessage] {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        var items: [URLQueryItem] = []
        if let afterSeq {
            items.append(URLQueryItem(name: "after_seq", value: String(afterSeq)))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/messages"
        )
        return try await executeHubChatItem(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "GET",
            queryItems: items
        ) { data, _ in
            let decoded = try Self.decodeListEnvelope(
                ChatMessage.self,
                from: data,
                envelopeKeys: ["messages", "items"]
            )
            return decoded.map { msg in
                guard msg.conversationID.isEmpty else { return msg }
                return ChatMessage(
                    id: msg.id,
                    conversationID: safeID,
                    role: msg.role,
                    content: msg.content,
                    thinking: msg.thinking,
                    toolCalls: msg.toolCalls,
                    createdAt: msg.createdAt,
                    runID: msg.runID,
                    isStreaming: msg.isStreaming,
                    seq: msg.seq
                )
            }
        }
    }

    public func sendMessage(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: SendMessageRequest
    ) async throws -> SendMessageResult {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/messages"
        )
        return try await executeHubChatItem(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            if data.isEmpty {
                return SendMessageResult()
            }
            let decoded = try Self.codecPool.decode(SendMessageResult.self, from: data)
            if let userMsg = decoded.userMessage, userMsg.conversationID.isEmpty {
                let patched = ChatMessage(
                    id: userMsg.id,
                    conversationID: safeID,
                    role: userMsg.role,
                    content: userMsg.content,
                    thinking: userMsg.thinking,
                    toolCalls: userMsg.toolCalls,
                    createdAt: userMsg.createdAt,
                    runID: userMsg.runID,
                    isStreaming: userMsg.isStreaming,
                    seq: userMsg.seq
                )
                return SendMessageResult(
                    conversation: decoded.conversation,
                    run: decoded.run,
                    userMessage: patched,
                    lastSeq: decoded.lastSeq
                )
            }
            return decoded
        }
    }

    public func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let bodyData = try Self.codecPool.encode(request)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/trigger-run"
        )
        return try await executeHubChatItem(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            let decoded = try Self.codecPool.decode(TriggerAgentRunResult.self, from: data)
            if let msg = decoded.message, msg.conversationID.isEmpty {
                let patched = ChatMessage(
                    id: msg.id,
                    conversationID: safeID,
                    role: msg.role,
                    content: msg.content,
                    thinking: msg.thinking,
                    toolCalls: msg.toolCalls,
                    createdAt: msg.createdAt,
                    runID: msg.runID ?? decoded.run.id,
                    isStreaming: msg.isStreaming,
                    seq: msg.seq
                )
                return TriggerAgentRunResult(
                    run: decoded.run,
                    visibilityScope: decoded.visibilityScope,
                    message: patched
                )
            }
            return decoded
        }
    }

    public func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let bodyData = try Self.codecPool.encode(StopConversationBody(reason: "user_canceled"))
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/stop"
        )
        return try await executeHubChatItem(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            Self.parseAnyBooleanFlag(from: data, keys: ["all_stopped", "aborted", "canceled"], defaultValue: true)
        }
    }

    public func markConversationRead(
        endpoint: ServerEndpoint,
        conversationID: String,
        lastReadSeq: Int64
    ) async throws -> Bool {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let payload = MarkReadBody(lastReadSeq: lastReadSeq)
        let bodyData = try Self.codecPool.encode(payload)
        let pathSegments = try Self.resolveExtensionRouteSegments(
            slug: FDBExtensionSlugs.workspaceHubChat,
            path: "conversations/\(safeID)/read"
        )
        return try await executeHubChatItem(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            bodyData: bodyData
        ) { _, _ in
            true
        }
    }

    // MARK: - Host Layer 1/2 Headless Agent Run API (/api/v1/agent/runs)

    public func createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest
    ) async throws -> StartAgentRunResult {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(StartAgentRunResult.self, from: data)
        }
    }

    public func listAgentRuns(
        endpoint: ServerEndpoint,
        spaceID: String?,
        spaceSlug: String?,
        conversationID: String?,
        status: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [HeadlessAgentRun] {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        if let conversationID = Self.nonBlank(conversationID) {
            items.append(URLQueryItem(name: "conversation_id", value: conversationID))
        }
        if let status = Self.nonBlank(status) {
            items.append(URLQueryItem(name: "status", value: status))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let offset {
            items.append(URLQueryItem(name: "offset", value: String(offset)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(HeadlessAgentRun.self, from: data, envelopeKeys: ["items", "runs"])
        }
    }

    public func getAgentRun(endpoint: ServerEndpoint, runID: String) async throws -> AgentRunDetail {
        let safeRunID = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs", safeRunID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(AgentRunDetail.self, from: data)
        }
    }

    public func cancelAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        reason: String?
    ) async throws -> CancelAgentRunResult {
        let safeRunID = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        let body = CancelAgentRunBody(reason: Self.nonBlank(reason))
        let bodyData = try Self.codecPool.encode(body)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs", safeRunID, "cancel"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(CancelAgentRunResult.self, from: data)
        }
    }

    public func steerAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        request: SteerRunRequest
    ) async throws -> SteerRunResponse {
        let safeRunID = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        let bodyData = try Self.codecPool.encode(request)
        var headers: [String: String] = [:]
        if let sendKey = Self.nonBlank(request.clientSendKey) {
            headers["Idempotency-Key"] = sendKey
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs", safeRunID, "steer"],
            method: "POST",
            bodyData: bodyData,
            extraHeaders: headers
        ) { data, _ in
            if data.isEmpty {
                return SteerRunResponse(
                    runID: safeRunID,
                    status: "queued",
                    clientSendKey: request.clientSendKey
                )
            }
            return try Self.codecPool.decode(SteerRunResponse.self, from: data)
        }
    }

    public func answerAgentClarification(
        endpoint: ServerEndpoint,
        runID: String,
        questionID: String,
        request: ClarifyAnswerRequest
    ) async throws -> ClarifyAnswerResponse {
        let safeRunID = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        let safeQuestionID = try Self.validateSinglePathSegment(questionID, fieldName: "question_id")
        let bodyData = try Self.codecPool.encode(request)
        var headers: [String: String] = [:]
        if let sendKey = Self.nonBlank(request.clientSendKey) {
            headers["Idempotency-Key"] = sendKey
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "agent", "runs", safeRunID, "clarify", safeQuestionID],
            method: "POST",
            bodyData: bodyData,
            extraHeaders: headers
        ) { data, _ in
            if data.isEmpty {
                return ClarifyAnswerResponse(
                    runID: safeRunID,
                    questionID: safeQuestionID,
                    status: "answered"
                )
            }
            return try Self.codecPool.decode(ClarifyAnswerResponse.self, from: data)
        }
    }

    // MARK: - HITL Approvals

    public func listApprovals(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [ApprovalItem] {
        var items: [URLQueryItem] = []
        if let status, !status.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "status", value: status))
        }
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let offset {
            items.append(URLQueryItem(name: "offset", value: String(offset)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "approvals"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(ApprovalItem.self, from: data, envelopeKeys: ["items", "entries"])
        }
    }

    public func fetchApprovalCount(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?
    ) async throws -> ApprovalCountSummary {
        var items: [URLQueryItem] = []
        if let status, !status.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "status", value: status))
        }
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "approvals", "count"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(ApprovalCountSummary.self, from: data)
        }
    }

    public func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        let safeApprovalID = try Self.validateSinglePathSegment(approvalID, fieldName: "approval_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "approvals", safeApprovalID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(ApprovalItem.self, from: data)
        }
    }

    public func fetchApprovalTimeline(
        endpoint: ServerEndpoint,
        approvalID: String
    ) async throws -> [ApprovalTimelineEntry] {
        let safeApprovalID = try Self.validateSinglePathSegment(approvalID, fieldName: "approval_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "approvals", safeApprovalID, "timeline"],
            method: "GET"
        ) { data, _ in
            let decoded = try Self.decodeListEnvelope(
                ApprovalTimelineEntry.self,
                from: data,
                envelopeKeys: ["items", "entries"]
            )
            return decoded.map { entry in
                guard entry.approvalID.isEmpty else { return entry }
                return ApprovalTimelineEntry(
                    id: entry.id,
                    approvalID: safeApprovalID,
                    actorName: entry.actorName,
                    action: entry.action,
                    humanAction: entry.humanAction,
                    note: entry.note,
                    createdAt: entry.createdAt
                )
            }
        }
    }

    public func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse {
        let safeApprovalID = try Self.validateSinglePathSegment(approvalID, fieldName: "approval_id")
        let trimmedKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Missing Idempotency-Key",
                    detail: "Idempotency-Key header is required for approval decisions"
                )
            )
        }
        let bodyData = try Self.codecPool.encode(decision)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "approvals", safeApprovalID, "decide"],
            method: "POST",
            bodyData: bodyData,
            extraHeaders: ["Idempotency-Key": trimmedKey]
        ) { data, _ in
            if data.isEmpty {
                return DecideApprovalResponse()
            }
            let decoded = try Self.codecPool.decode(DecideApprovalResponse.self, from: data)
            return DecideApprovalResponse(
                id: decoded.id ?? decoded.approval?.id,
                status: decoded.status ?? decoded.approval?.status,
                approval: decoded.approval
            )
        }
    }

    // MARK: - Dashboard & Extensions

    public func fetchDashboardOverview(
        endpoint: ServerEndpoint,
        days: Int?,
        spaceSlug: String?
    ) async throws -> DashboardOverview {
        var items: [URLQueryItem] = []
        if let days {
            items.append(URLQueryItem(name: "days", value: String(days)))
        }
        if let spaceSlug, !spaceSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "space_slug", value: spaceSlug))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "dashboard", "overview"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(DashboardOverview.self, from: data)
        }
    }

    public func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "extensions", "ui-manifest"],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(UIManifest.self, from: data)
        }
    }

    // MARK: - Native fdbase Conversations (/api/v1/conversations*)

    public func listNativeConversations(
        endpoint: ServerEndpoint,
        spaceID: String?,
        query: String?
    ) async throws -> [ConversationSummary] {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        if let query = Self.nonBlank(query) {
            items.append(URLQueryItem(name: "q", value: query))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                ConversationSummary.self,
                from: data,
                envelopeKeys: ["conversations", "items"]
            )
        }
    }

    public func createNativeConversation(
        endpoint: ServerEndpoint,
        request: NativeCreateConversationRequest
    ) async throws -> ConversationSummary {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(ConversationSummary.self, from: data)
        }
    }

    public func listNativeMessages(
        endpoint: ServerEndpoint,
        conversationID: String,
        limit: Int?,
        before: String?
    ) async throws -> [ChatMessage] {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        var items: [URLQueryItem] = []
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let before = Self.nonBlank(before) {
            items.append(URLQueryItem(name: "before", value: before))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations", safeID, "messages"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            let decoded = try Self.decodeListEnvelope(
                ChatMessage.self,
                from: data,
                envelopeKeys: ["messages", "items"]
            )
            return decoded.map { msg in
                guard msg.conversationID.isEmpty else { return msg }
                return ChatMessage(
                    id: msg.id,
                    conversationID: safeID,
                    role: msg.role,
                    content: msg.content,
                    thinking: msg.thinking,
                    toolCalls: msg.toolCalls,
                    createdAt: msg.createdAt,
                    runID: msg.runID,
                    isStreaming: msg.isStreaming,
                    seq: msg.seq
                )
            }
        }
    }

    public func stopNativeConversation(
        endpoint: ServerEndpoint,
        conversationID: String
    ) async throws -> Bool {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations", safeID, "stop"],
            method: "POST",
            bodyData: Data("{}".utf8)
        ) { data, _ in
            Self.parseAnyBooleanFlag(from: data, keys: ["stopped", "all_stopped", "canceled"], defaultValue: true)
        }
    }

    // MARK: - Native fdbase Knowledge Base (/api/v1/kb/*) & Core Plugins (/api/v1/plugins)

    public func listKBDocuments(
        endpoint: ServerEndpoint,
        spaceID: String,
        folderID: String?
    ) async throws -> [KBDocumentSummary] {
        var items = [URLQueryItem(name: "space_id", value: spaceID)]
        if let folderID = Self.nonBlank(folderID) {
            items.append(URLQueryItem(name: "folder_id", value: folderID))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                KBDocumentSummary.self,
                from: data,
                envelopeKeys: ["documents", "items"]
            )
        }
    }

    public func createKBDocument(
        endpoint: ServerEndpoint,
        request: CreateKBDocumentRequest
    ) async throws -> KBDocumentDetail {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(KBDocumentDetail.self, from: data)
        }
    }

    public func fetchKBDocument(
        endpoint: ServerEndpoint,
        documentID: String
    ) async throws -> KBDocumentDetail {
        let safeID = try Self.validateSinglePathSegment(documentID, fieldName: "document_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(KBDocumentDetail.self, from: data)
        }
    }

    public func updateKBDocument(
        endpoint: ServerEndpoint,
        documentID: String,
        request: UpdateKBDocumentRequest
    ) async throws -> KBDocumentDetail {
        let safeID = try Self.validateSinglePathSegment(documentID, fieldName: "document_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeID],
            method: "PATCH",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(KBDocumentDetail.self, from: data)
        }
    }

    public func deleteKBDocument(
        endpoint: ServerEndpoint,
        documentID: String
    ) async throws -> Bool {
        let safeID = try Self.validateSinglePathSegment(documentID, fieldName: "document_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeID],
            method: "DELETE"
        ) { data, _ in
            Self.parseAnyBooleanFlag(from: data, keys: ["deleted", "ok"], defaultValue: true)
        }
    }

    public func downloadKBDocument(
        endpoint: ServerEndpoint,
        documentID: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        let safeID = try Self.validateSinglePathSegment(documentID, fieldName: "document_id")
        return try await downloadBinaryResource(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeID, "download"],
            queryItems: [],
            resolvedPath: safeID,
            fileName: safeID,
            maxBytes: maxBytes
        )
    }

    public func listKBFolders(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> [KBFolder] {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "folders"],
            method: "GET",
            queryItems: [URLQueryItem(name: "space_id", value: spaceID)]
        ) { data, _ in
            try Self.decodeListEnvelope(
                KBFolder.self,
                from: data,
                envelopeKeys: ["folders", "items"]
            )
        }
    }

    public func createKBFolder(
        endpoint: ServerEndpoint,
        request: CreateKBFolderRequest
    ) async throws -> KBFolder {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "folders"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(KBFolder.self, from: data)
        }
    }

    public func searchKB(
        endpoint: ServerEndpoint,
        query: String,
        spaceID: String?,
        limit: Int?
    ) async throws -> [KBSearchHit] {
        var items = [URLQueryItem(name: "q", value: query)]
        if let spaceID = Self.nonBlank(spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "search"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                KBSearchHit.self,
                from: data,
                envelopeKeys: ["hits", "results", "items"]
            )
        }
    }

    public func listPlugins(
        endpoint: ServerEndpoint,
        spaceID: String?
    ) async throws -> [PluginStateInfo] {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(spaceID) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "plugins"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(
                PluginStateInfo.self,
                from: data,
                envelopeKeys: ["plugins", "items"]
            )
        }
    }

    // MARK: - Dynamic Plugin Tone IR & Ontology Actions

    public func fetchToneIRDocument(
        endpoint: ServerEndpoint,
        toneIREndpointPath: String,
        expectedExtensionID: String? = nil
    ) async throws -> Data {
        let validated: ValidatedToneIREndpoint
        switch ToneIREndpointValidator.validate(toneIREndpointPath, expectedExtensionID: expectedExtensionID) {
        case let .valid(route):
            validated = route
        case let .invalid(reason):
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid tone_ir_endpoint",
                    detail: reason
                )
            )
        }

        let data = try await invokeExtensionRoute(
            endpoint: endpoint,
            slug: validated.slug,
            path: validated.subpath,
            method: "GET",
            queryItems: validated.queryParams.map { URLQueryItem(name: $0.name, value: $0.value) },
            bodyData: nil,
            idempotencyKey: nil,
            extraHeaders: [:]
        )

        if data.count > ToneIRDocument.maxRawBytes {
            throw FDBAppError.httpStatus(413, rawBody: "tone_ir_payload_exceeds_max_bytes")
        }
        return data
    }

    public func executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: OntologyActionExecuteRequest
    ) async throws -> OntologyActionExecuteResponse {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_slug")
        let safeNamespace = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeActionType = try Self.validateSinglePathSegment(actionType, fieldName: "action_type")
        let bodyData = try Self.codecPool.encode(request)

        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: [
                "api", "v1", "ontology", "spaces", safeSpace,
                "namespaces", safeNamespace, "actions", safeActionType, "execute",
            ],
            method: "POST",
            bodyData: bodyData
        ) { data, response in
            if data.isEmpty {
                let pending = response.statusCode == 202
                return OntologyActionExecuteResponse(
                    status: pending ? "pending_approval" : "succeeded",
                    requiresApproval: pending
                )
            }
            let decoded = try Self.codecPool.decode(OntologyActionExecuteResponse.self, from: data)
            if response.statusCode == 202 && !decoded.isPendingApproval {
                return OntologyActionExecuteResponse(
                    executionID: decoded.executionID,
                    actionURI: decoded.actionURI,
                    namespace: decoded.namespace,
                    actionType: decoded.actionType,
                    status: "pending_approval",
                    requiresApproval: true,
                    approvalID: decoded.approvalID,
                    error: decoded.error
                )
            }
            return decoded
        }
    }

    /// Strictly validates a single dynamic URL path segment (such as `conversation_id`, `approval_id`,
    /// `space_slug`, `session_id`, `token_id`, or `run_id`), blocking empty values, path separators,
    /// dot-segments (`..`), query/fragment delimiters, control characters, and raw or multi-encoded traversal payloads.
    public static func validateSinglePathSegment(
        _ raw: String,
        fieldName: String
    ) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == raw else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid path segment",
                    detail: "\(fieldName) must be a non-empty path segment without leading/trailing whitespace"
                )
            )
        }
        var variants: [String] = [trimmed]
        var current = trimmed
        for _ in 0..<3 {
            guard let decoded = FDBDeepLinkParser.safePercentDecode(current) else {
                throw FDBAppError.problem(
                    ProblemDetail(
                        code: "validation_failed",
                        status: 422,
                        title: "Invalid path segment",
                        detail: "\(fieldName) contains malformed percent-encoding or control characters"
                    )
                )
            }
            if decoded == current {
                break
            }
            variants.append(decoded)
            current = decoded
        }
        if let extra = FDBDeepLinkParser.safePercentDecode(current), extra != current {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid path segment",
                    detail: "\(fieldName) contains excessive nested percent-encoding"
                )
            )
        }
        for candidate in variants {
            if candidate.isEmpty
                || candidate == "."
                || candidate == ".."
                || candidate.contains("/")
                || candidate.contains("\\")
                || candidate.contains("?")
                || candidate.contains("#")
                || candidate.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) {
                throw FDBAppError.problem(
                    ProblemDetail(
                        code: "validation_failed",
                        status: 422,
                        title: "Invalid path segment",
                        detail: "\(fieldName) contains forbidden path traversal or delimiter characters"
                    )
                )
            }
        }
        return trimmed
    }

    public static func resolveExtensionRouteSegments(
        slug: String,
        path: String
    ) throws -> [String] {
        let trimmedSlug = slug.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidExtensionSlug(trimmedSlug) else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid extension slug",
                    detail: "Extension slug must match ^[a-z][a-z0-9-]{0,63}$"
                )
            )
        }

        let trimmedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedPath.contains("?") || trimmedPath.contains("#") {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid extension route path",
                    detail: "Extension route path must not contain query or fragment delimiters"
                )
            )
        }

        var variants: [String] = [trimmedPath]
        var current = trimmedPath
        for _ in 0..<3 {
            guard let decoded = FDBDeepLinkParser.safePercentDecode(current) else {
                throw FDBAppError.problem(
                    ProblemDetail(
                        code: "validation_failed",
                        status: 422,
                        title: "Invalid extension route path",
                        detail: "Extension route path contains malformed percent-encoding or control characters"
                    )
                )
            }
            if decoded == current {
                break
            }
            variants.append(decoded)
            current = decoded
        }
        if let extra = FDBDeepLinkParser.safePercentDecode(current), extra != current {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid extension route path",
                    detail: "Extension route path contains excessive nested percent-encoding"
                )
            )
        }

        for candidate in variants {
            if candidate.contains("\\") || candidate.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) {
                throw FDBAppError.problem(
                    ProblemDetail(
                        code: "validation_failed",
                        status: 422,
                        title: "Invalid extension route path",
                        detail: "Extension route path contains illegal characters"
                    )
                )
            }
            for seg in candidate.split(separator: "/", omittingEmptySubsequences: false) {
                if seg == "." || seg == ".." {
                    throw FDBAppError.problem(
                        ProblemDetail(
                            code: "validation_failed",
                            status: 422,
                            title: "Invalid extension route path",
                            detail: "Extension route path must not contain dot segments"
                        )
                    )
                }
            }
        }

        let subSegments = try trimmedPath
            .split(separator: "/", omittingEmptySubsequences: true)
            .map { rawSeg -> String in
                guard let decoded = FDBDeepLinkParser.safePercentDecode(String(rawSeg)),
                      !decoded.isEmpty,
                      decoded != ".",
                      decoded != "..",
                      !decoded.contains("/"),
                      !decoded.contains("\\") else {
                    throw FDBAppError.problem(
                        ProblemDetail(
                            code: "validation_failed",
                            status: 422,
                            title: "Invalid extension route segment",
                            detail: "Extension route contains an unsafe path segment"
                        )
                    )
                }
                return decoded
            }

        return ["api", "v1", "ext", "routes", trimmedSlug] + subSegments
    }

    public func invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String = "GET",
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        idempotencyKey: String? = nil,
        extraHeaders: [String: String] = [:]
    ) async throws -> Data {
        let normalizedMethod = method.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let allowedMethods: Set<String> = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
        guard allowedMethods.contains(normalizedMethod) else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Unsupported HTTP method",
                    detail: "Unsupported extension route method"
                )
            )
        }

        let pathSegments = try Self.resolveExtensionRouteSegments(slug: slug, path: path)
        var sanitizedHeaders: [String: String] = [:]
        for (key, value) in extraHeaders {
            let lower = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if lower.isEmpty || lower == "authorization" || lower == "cookie" || lower.hasPrefix("x-fdbase-") {
                continue
            }
            sanitizedHeaders[key] = value
        }
        if let trimmedKey = Self.nonBlank(idempotencyKey) {
            sanitizedHeaders["Idempotency-Key"] = trimmedKey
        }

        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: normalizedMethod,
            queryItems: queryItems,
            bodyData: bodyData,
            extraHeaders: sanitizedHeaders
        ) { data, _ in
            data
        }
    }

    private static func isValidExtensionSlug(_ slug: String) -> Bool {
        guard !slug.isEmpty, slug.count <= 64 else { return false }
        let scalars = Array(slug.unicodeScalars)
        guard let first = scalars.first, first.value >= 0x61 && first.value <= 0x7A else {
            return false
        }
        for scalar in scalars.dropFirst() {
            let v = scalar.value
            let isLower = v >= 0x61 && v <= 0x7A
            let isDigit = v >= 0x30 && v <= 0x39
            let isHyphen = v == 0x2D
            if !isLower && !isDigit && !isHyphen {
                return false
            }
        }
        return true
    }
}

private struct MarkReadBody: Encodable {
    let lastReadSeq: Int64

    enum CodingKeys: String, CodingKey {
        case lastReadSeq = "last_read_seq"
    }
}

private struct StopConversationBody: Encodable {
    let reason: String
}

private struct CancelAgentRunBody: Encodable {
    let reason: String?
}
