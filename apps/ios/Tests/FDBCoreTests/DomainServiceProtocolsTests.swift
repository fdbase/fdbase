import FDBCore
import Foundation
import Testing

private struct NarrowApprovalsOnlyClient: ApprovalsClientProtocol {
    func listApprovals(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [ApprovalItem] {
        _ = (endpoint, status, spaceSlug, limit, offset)
        return [ApprovalItem(id: "apr_narrow", title: "Narrow ISP Approval", riskLevel: .l3, status: .pending)]
    }

    func fetchApprovalCount(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?
    ) async throws -> ApprovalCountSummary {
        _ = (endpoint, status, spaceSlug)
        return ApprovalCountSummary(count: 1, pending: 1, total: 1)
    }

    func fetchApproval(endpoint: ServerEndpoint, approvalID: String) async throws -> ApprovalItem {
        _ = endpoint
        return ApprovalItem(id: approvalID, title: "Detail")
    }

    func fetchApprovalTimeline(
        endpoint: ServerEndpoint,
        approvalID: String
    ) async throws -> [ApprovalTimelineEntry] {
        _ = (endpoint, approvalID)
        return []
    }

    func decideApproval(
        endpoint: ServerEndpoint,
        approvalID: String,
        decision: ApprovalDecision,
        idempotencyKey: String
    ) async throws -> DecideApprovalResponse {
        _ = (endpoint, idempotencyKey)
        return DecideApprovalResponse(
            id: approvalID,
            status: decision.decision == .approve ? .approved : .rejected
        )
    }
}

private struct UnimplementedAgentRunHubClient: HubChatClientProtocol {
    func listConversations(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [ConversationSummary] { [] }
    func createConversation(endpoint: ServerEndpoint, request: CreateConversationRequest) async throws -> ConversationSummary {
        ConversationSummary(id: "c1", title: request.title ?? "New")
    }
    func fetchUnreadSummary(endpoint: ServerEndpoint, spaceSlug: String?) async throws -> ConversationUnreadSummary {
        ConversationUnreadSummary()
    }
    func listMessages(endpoint: ServerEndpoint, conversationID: String, afterSeq: Int64?, limit: Int?) async throws -> [ChatMessage] { [] }
    func sendMessage(endpoint: ServerEndpoint, conversationID: String, request: SendMessageRequest) async throws -> SendMessageResult {
        SendMessageResult()
    }
    func stopConversation(endpoint: ServerEndpoint, conversationID: String) async throws -> Bool { true }
    func markConversationRead(endpoint: ServerEndpoint, conversationID: String, lastReadSeq: Int64) async throws -> Bool { true }
}

private struct NarrowOfflineSearchAndMaintenanceMock: OfflineSearchStoreProtocol, OfflineMaintenanceStoreProtocol {
    func searchOffline(serverID: String, query: String, limit: Int) async throws -> [OfflineSearchHit] {
        [
            OfflineSearchHit(
                entityKind: .conversation,
                entityID: "conv_isp",
                spaceSlug: serverID,
                title: "ISP Search: \(query)",
                snippet: "limit=\(limit)",
                score: 1.0
            ),
        ]
    }

    func checkpointWAL(serverID: String, truncate: Bool) async throws {
        _ = (serverID, truncate)
    }

    func enforceDiskQuota(serverID: String, maxBytes: Int64) async throws -> DiskQuotaReport {
        _ = serverID
        return DiskQuotaReport(bytesBefore: maxBytes, bytesAfter: maxBytes / 2, evictedMessages: 4)
    }
}

@Suite("Narrow ISP Domain Service Protocols")
struct DomainServiceProtocolsTests {
    @Test("Narrow domain client protocols work standalone without implementing 30-method god protocol")
    func narrowDomainClientProtocolsWorkStandalone() async throws {
        let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://fdbase.example.com")
        let approvalsClient: any ApprovalsClientProtocol = NarrowApprovalsOnlyClient()

        let list = try await approvalsClient.listApprovals(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: nil,
            limit: 10,
            offset: 0
        )
        #expect(list.map(\.id) == ["apr_narrow"])

        let decided = try await approvalsClient.decideApproval(
            endpoint: endpoint,
            approvalID: "apr_narrow",
            decision: ApprovalDecision(decision: .approve),
            idempotencyKey: UUID().uuidString.lowercased()
        )
        #expect(decided.status == .approved)

        let offlineMock = NarrowOfflineSearchAndMaintenanceMock()
        let searchStore: any OfflineSearchStoreProtocol = offlineMock
        let maintStore: any OfflineMaintenanceStoreProtocol = offlineMock

        let hits = try await searchStore.searchOffline(serverID: "srv_1", query: "审批")
        #expect(hits.count == 1)
        #expect(hits[0].id == "conversation:conv_isp")
        #expect(hits[0].snippet == "limit=20")

        try await maintStore.checkpointWAL(serverID: "srv_1")
        let quota = try await maintStore.enforceDiskQuota(serverID: "srv_1")
        #expect(quota.evictedMessages == 4)
    }

    @Test("HubChatClientProtocol default cancelAgentRun fails explicitly instead of fabricating fake canceled=true")
    func defaultCancelAgentRunFailsExplicitly() async {
        let endpoint = ServerEndpoint(serverID: "srv_1", baseURL: "https://fdbase.example.com")
        let hubClient: any HubChatClientProtocol = UnimplementedAgentRunHubClient()

        await #expect(
            throws: FDBAppError.unexpected(typeName: "UnimplementedAgentRunAPI", detail: "cancelAgentRun")
        ) {
            _ = try await hubClient.cancelAgentRun(endpoint: endpoint, runID: "run_123", reason: "user_stop")
        }
    }
}
