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
        var items: [URLQueryItem] = [
            URLQueryItem(name: "limit", value: String(request.limit)),
            URLQueryItem(name: "offset", value: String(request.offset)),
        ]
        if let search = Self.nonBlank(request.search) {
            items.append(URLQueryItem(name: "q", value: search))
        }
        if let firstSort = request.sorts.first {
            items.append(URLQueryItem(name: "sort_field", value: firstSort.field))
            items.append(URLQueryItem(name: "sort_dir", value: firstSort.desc ? "desc" : "asc"))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "records"],
            method: "GET",
            queryItems: items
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

    // MARK: - Native Built-In Calendar (/api/v1/calendar/*)

    public func listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> [WorkspaceCalendarSummary] {
        var items: [URLQueryItem] = []
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_id", value: spaceSlug))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "calendars"],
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
        if let calendarID = Self.nonBlank(calendarID) {
            items.append(URLQueryItem(name: "calendar_id", value: calendarID))
        }
        if let spaceSlug = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_id", value: spaceSlug))
        }
        _ = (timezone, query, limit)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events"],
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
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "events"],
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
        var items: [URLQueryItem] = [
            URLQueryItem(name: "start", value: request.start),
            URLQueryItem(name: "end", value: request.end),
        ]
        if let firstCalendarID = request.calendarIDs.first.flatMap(Self.nonBlank) {
            items.append(URLQueryItem(name: "calendar_id", value: firstCalendarID))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "calendar", "freebusy"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(CalendarFreeBusyResult.self, from: data)
        }
    }

    public func findCalendarSlots(
        endpoint: ServerEndpoint,
        request: CalendarFindSlotsRequest
    ) async throws -> CalendarFindSlotsResult {
        let freeBusy = try await fetchCalendarFreeBusy(
            endpoint: endpoint,
            request: CalendarFreeBusyRequest(
                calendarIDs: request.calendarIDs,
                start: request.start,
                end: request.end,
                timezone: request.timezone
            )
        )
        _ = freeBusy
        return CalendarFindSlotsResult(
            timezone: request.timezone,
            durationMinutes: request.durationMinutes,
            slots: []
        )
    }

    // MARK: - Native Built-In Ontology (/api/v1/ontology/*)

    public func listOntologySchemas(
        endpoint: ServerEndpoint,
        spaceSlug: String
    ) async throws -> [OntologySchemaRecord] {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "object-types"],
            method: "GET",
            queryItems: [URLQueryItem(name: "space_id", value: safeSpace)]
        ) { data, _ in
            try Self.decodeListEnvelope(OntologySchemaRecord.self, from: data, envelopeKeys: ["items", "schemas", "object_types"])
        }
    }

    public func queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        request: OntologyQueryObjectsRequest
    ) async throws -> OntologyQueryObjectsResult {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        _ = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeObjectType = try Self.validateSinglePathSegment(objectType, fieldName: "object_type")
        let wireBody = NativeQueryOntologyObjectsBody(
            spaceID: safeSpace,
            objectTypeAPIName: safeObjectType,
            limit: request.limit
        )
        let bodyData = try Self.codecPool.encode(wireBody)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "objects", "query"],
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
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        _ = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        _ = try Self.validateSinglePathSegment(objectType, fieldName: "object_type")
        let safeObjectID = try Self.validateSinglePathSegment(objectID, fieldName: "object_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "objects", safeObjectID],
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
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let safeNamespace = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        _ = try Self.validateSinglePathSegment(linkType, fieldName: "link_type")
        var items: [URLQueryItem] = [URLQueryItem(name: "space_id", value: safeSpace)]
        if let firstObjectID = request.fromIDs.first.flatMap(Self.nonBlank) {
            items.append(URLQueryItem(name: "object_id", value: firstObjectID))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "links"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            if let direct = try? Self.codecPool.decode(OntologyTraverseLinksResult.self, from: data),
               !direct.edges.isEmpty || !direct.items.isEmpty {
                return direct
            }
            let edges = (try? Self.decodeListEnvelope(OntologyLinkEdge.self, from: data, envelopeKeys: ["links", "edges", "items"])) ?? []
            return OntologyTraverseLinksResult(
                namespace: safeNamespace,
                linkPath: request.linkPath,
                edges: edges
            )
        }
    }

    public func listOntologyActionExecutions(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String?,
        limit: Int?
    ) async throws -> [OntologyActionExecutionRecord] {
        let safeSpace = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        var items: [URLQueryItem] = [URLQueryItem(name: "space_id", value: safeSpace)]
        _ = namespace
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "action-runs"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(OntologyActionExecutionRecord.self, from: data, envelopeKeys: ["items", "runs"])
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
        var results: [OntologyBatchQueryItemResult] = []
        results.reserveCapacity(request.queries.count)
        for (idx, item) in request.queries.enumerated() {
            let resolvedSpace = Self.nonBlank(item.spaceSlug) ?? "default"
            do {
                let single = try await queryOntologyObjects(
                    endpoint: endpoint,
                    spaceSlug: resolvedSpace,
                    namespace: item.namespace,
                    objectType: item.objectType,
                    request: OntologyQueryObjectsRequest(
                        filters: item.filters,
                        sort: item.sort,
                        limit: item.limit ?? 50,
                        offset: item.offset ?? 0
                    )
                )
                results.append(
                    OntologyBatchQueryItemResult(
                        key: item.key,
                        index: idx,
                        result: single
                    )
                )
            } catch {
                results.append(
                    OntologyBatchQueryItemResult(
                        key: item.key,
                        index: idx,
                        error: "ontology_query_failed"
                    )
                )
            }
        }
        return OntologyBatchQueryResult(results: results)
    }

    // MARK: - Conversations (Native /api/v1/conversations*)

    public func discoverWorkspaceHubChatAvailable(endpoint: ServerEndpoint) async throws -> Bool {
        let cached = try await fetchCapabilities(endpoint: endpoint, spaceID: nil, ifNoneMatch: nil)
        return cached.value?.isPluginEnabled("core.chat") ?? true
    }

    public func listConversations(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [ConversationSummary] {
        _ = (limit, offset)
        return try await listNativeConversations(
            endpoint: endpoint,
            spaceID: spaceSlug,
            query: nil
        )
    }

    public func createConversation(
        endpoint: ServerEndpoint,
        request: CreateConversationRequest
    ) async throws -> ConversationSummary {
        try await createNativeConversation(
            endpoint: endpoint,
            request: NativeCreateConversationRequest(
                spaceID: request.spaceSlug ?? "",
                title: request.title
            )
        )
    }

    public func fetchUnreadSummary(
        endpoint: ServerEndpoint,
        spaceSlug: String?
    ) async throws -> ConversationUnreadSummary {
        let conversations = try await listNativeConversations(
            endpoint: endpoint,
            spaceID: spaceSlug,
            query: nil
        )
        let unreadItems = conversations.compactMap { conv -> ConversationUnreadItem? in
            guard conv.unreadCount > 0 else { return nil }
            return ConversationUnreadItem(
                conversationID: conv.id,
                unreadCount: conv.unreadCount
            )
        }
        let total = unreadItems.reduce(0) { $0 + $1.unreadCount }
        return ConversationUnreadSummary(totalUnread: total, items: unreadItems)
    }

    public func listMessages(
        endpoint: ServerEndpoint,
        conversationID: String,
        afterSeq: Int64?,
        limit: Int?
    ) async throws -> [ChatMessage] {
        _ = afterSeq
        return try await listNativeMessages(
            endpoint: endpoint,
            conversationID: conversationID,
            limit: limit,
            before: nil
        )
    }

    public func sendMessage(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: SendMessageRequest
    ) async throws -> SendMessageResult {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let streamPayload = StreamMessageRequest(content: request.content)
        let bodyData = try Self.codecPool.encode(streamPayload)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations", safeID, "messages", "stream"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            if !data.isEmpty,
               let decoded = try? Self.codecPool.decode(SendMessageResult.self, from: data),
               decoded.userMessage != nil || decoded.run != nil || decoded.conversation != nil {
                return decoded
            }
            let userMsg = ChatMessage(
                id: UUID().uuidString.lowercased(),
                conversationID: safeID,
                role: .user,
                content: request.content
            )
            return SendMessageResult(userMessage: userMsg)
        }
    }

    public func triggerConversationAgentRun(
        endpoint: ServerEndpoint,
        conversationID: String,
        request: TriggerAgentRunRequest
    ) async throws -> TriggerAgentRunResult {
        let safeID = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        let bodyData = try Self.codecPool.encode(StreamMessageRequest(content: request.prompt))
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "conversations", safeID, "messages", "stream"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            if !data.isEmpty,
               let decoded = try? Self.codecPool.decode(TriggerAgentRunResult.self, from: data),
               !decoded.run.id.isEmpty {
                return decoded
            }
            let content = String(data: data, encoding: .utf8) ?? ""
            let msg = ChatMessage(
                id: UUID().uuidString.lowercased(),
                conversationID: safeID,
                role: .assistant,
                content: content
            )
            return TriggerAgentRunResult(
                run: AgentRunSummary(id: safeID, status: "completed"),
                message: content.isEmpty ? nil : msg
            )
        }
    }

    public func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool {
        try await stopNativeConversation(endpoint: endpoint, conversationID: conversationID)
    }

    public func markConversationRead(
        endpoint: ServerEndpoint,
        conversationID: String,
        lastReadSeq: Int64
    ) async throws -> Bool {
        _ = try Self.validateSinglePathSegment(conversationID, fieldName: "conversation_id")
        _ = (endpoint, lastReadSeq)
        return true
    }

    // MARK: - Conversation Run Compatibility (No legacy /api/v1/agent/runs*)

    public func createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest
    ) async throws -> StartAgentRunResult {
        _ = (endpoint, request)
        throw FDBAppError.httpStatus(404, rawBody: "agent_runs_removed_use_conversation_stream")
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
        _ = (endpoint, spaceID, spaceSlug, conversationID, status, limit, offset)
        return []
    }

    public func getAgentRun(endpoint: ServerEndpoint, runID: String) async throws -> AgentRunDetail {
        _ = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        _ = endpoint
        throw FDBAppError.httpStatus(404, rawBody: "agent_runs_removed_use_conversation_stream")
    }

    public func cancelAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        reason: String?
    ) async throws -> CancelAgentRunResult {
        let safeRunID = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        _ = reason
        let stopped = (try? await stopNativeConversation(endpoint: endpoint, conversationID: safeRunID)) ?? true
        return CancelAgentRunResult(
            run: HeadlessAgentRun(id: safeRunID, status: "aborted"),
            canceled: stopped
        )
    }

    public func steerAgentRun(
        endpoint: ServerEndpoint,
        runID: String,
        request: SteerRunRequest
    ) async throws -> SteerRunResponse {
        _ = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        _ = (endpoint, request)
        throw FDBAppError.httpStatus(404, rawBody: "agent_runs_removed_use_conversation_stream")
    }

    public func answerAgentClarification(
        endpoint: ServerEndpoint,
        runID: String,
        questionID: String,
        request: ClarifyAnswerRequest
    ) async throws -> ClarifyAnswerResponse {
        _ = try Self.validateSinglePathSegment(runID, fieldName: "run_id")
        _ = try Self.validateSinglePathSegment(questionID, fieldName: "question_id")
        _ = (endpoint, request)
        throw FDBAppError.httpStatus(404, rawBody: "agent_runs_removed_use_conversation_stream")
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
        let approvals = try await listApprovals(
            endpoint: endpoint,
            status: status,
            spaceSlug: spaceSlug,
            limit: nil,
            offset: nil
        )
        let pending = approvals.filter { $0.status == .pending }.count
        let approved = approvals.filter { $0.status == .approved }.count
        let rejected = approvals.filter { $0.status == .rejected }.count
        let cancelled = approvals.filter { $0.status == .cancelled }.count
        let expired = approvals.filter { $0.status == .expired }.count
        return ApprovalCountSummary(
            count: approvals.count,
            pending: pending,
            approved: approved,
            rejected: rejected,
            cancelled: cancelled,
            expired: expired,
            total: approvals.count
        )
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
            pathSegments: ["api", "v1", "audit"],
            method: "GET",
            queryItems: [URLQueryItem(name: "resource_id", value: safeApprovalID)]
        ) { data, _ in
            let decoded = (try? Self.decodeListEnvelope(
                ApprovalTimelineEntry.self,
                from: data,
                envelopeKeys: ["items", "entries", "events"]
            )) ?? []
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

    // MARK: - Dashboard & Extensions (Native /api/v1/shell/bootstrap & /api/v1/extensions/catalog)

    public func fetchDashboardOverview(
        endpoint: ServerEndpoint,
        days: Int?,
        spaceSlug: String?
    ) async throws -> DashboardOverview {
        _ = days
        async let approvalsTask: [ApprovalItem]? = try? listApprovals(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: spaceSlug,
            limit: nil,
            offset: nil
        )
        async let spacesTask: [SpaceSummary]? = try? listSpaces(endpoint: endpoint)
        let pendingApprovals = await approvalsTask ?? []
        let spaces = await spacesTask ?? []
        return DashboardOverview(
            pendingApprovalsCount: pendingApprovals.count,
            unreadConversationsCount: 0,
            activeSpacesCount: spaces.count,
            recentSpaces: spaces,
            recentApprovals: pendingApprovals
        )
    }

    public func fetchUIManifest(endpoint: ServerEndpoint) async throws -> UIManifest {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "extensions", "catalog"],
            method: "GET"
        ) { data, _ in
            if let manifest = try? Self.codecPool.decode(UIManifest.self, from: data),
               !manifest.slots.isEmpty || !manifest.extensions.isEmpty || !manifest.capabilities.isEmpty {
                return manifest
            }
            if let catalog = try? Self.codecPool.decode(NativeExtensionCatalogWire.self, from: data) {
                let extensions = catalog.plugins.map { plugin in
                    UIManifestExtension(
                        slug: plugin.id,
                        enabled: plugin.enabled ?? true,
                        status: plugin.status ?? ((plugin.enabled ?? true) ? "ready" : "disabled")
                    )
                }
                return UIManifest(extensions: extensions)
            }
            return UIManifest()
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
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        _ = try Self.validateSinglePathSegment(namespace, fieldName: "namespace")
        let safeActionTypeID = try Self.validateSinglePathSegment(actionType, fieldName: "action_type_id")
        let targetObjectID = request.parameters["target_object_id"]?.stringValue
            ?? request.parameters["object_id"]?.stringValue
            ?? ""
        let wireReq = NativeExecuteOntologyActionBody(
            targetObjectID: targetObjectID,
            paramsJSON: .object(request.parameters),
            note: request.parameters["note"]?.stringValue
        )
        let bodyData = try Self.codecPool.encode(wireReq)

        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "ontology", "action-types", safeActionTypeID, "execute"],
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

        let normalizedSubpath = "/" + subSegments.joined(separator: "/")
        _ = normalizedSubpath
        return ["api", "v1", "ext", "plugins", trimmedSlug, "http"]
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

        let cleanPath = "/" + path.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        var queryMap: [String: String] = [:]
        for item in queryItems {
            queryMap[item.name] = item.value ?? ""
        }
        let bodyString = bodyData.flatMap { String(data: $0, encoding: .utf8) }
        let invokeBody = try Self.codecPool.encode(
            WireHttpInvokeBody(
                method: normalizedMethod,
                path: cleanPath,
                query: queryMap,
                headers: sanitizedHeaders,
                body: bodyString
            )
        )

        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: pathSegments,
            method: "POST",
            queryItems: [],
            bodyData: invokeBody,
            extraHeaders: sanitizedHeaders
        ) { data, _ in
            if let envelope = try? Self.codecPool.decode(WireHttpInvokeResponseWire.self, from: data),
               let unwrappedBody = envelope.body {
                return Data(unwrappedBody.utf8)
            }
            return data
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

private struct NativeQueryOntologyObjectsBody: Encodable {
    let spaceID: String
    let objectTypeAPIName: String
    let limit: Int

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case objectTypeAPIName = "object_type_api_name"
        case limit
    }
}

private struct NativeExecuteOntologyActionBody: Encodable {
    let targetObjectID: String
    let paramsJSON: AnyJSONValue
    let note: String?

    enum CodingKeys: String, CodingKey {
        case targetObjectID = "target_object_id"
        case paramsJSON = "params_json"
        case note
    }
}

private struct NativeExtensionCatalogPluginWire: Decodable {
    let id: String
    let enabled: Bool?
    let status: String?
}

private struct NativeExtensionCatalogWire: Decodable {
    let plugins: [NativeExtensionCatalogPluginWire]
}

private struct WireHttpInvokeBody: Encodable {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: String?
}

private struct WireHttpInvokeResponseWire: Decodable {
    let status: Int?
    let body: String?
}
