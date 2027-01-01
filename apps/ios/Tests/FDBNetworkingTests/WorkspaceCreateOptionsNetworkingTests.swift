import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import os
import Testing

@Suite("URLSessionFDBAPIClient Workspace Create Options")
struct WorkspaceCreateOptionsNetworkingTests {
    private static func makeHarness(handler: @escaping StubURLProtocol.Handler) -> (
        host: String, endpoint: ServerEndpoint, vault: KeychainStore, client: URLSessionFDBAPIClient
    ) {
        let host = "ws-create-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        StubURLProtocol.register(host: host, handler: handler)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let client = URLSessionFDBAPIClient(
            session: StubURLProtocol.makeSession(delegate: pinning),
            credentialVault: vault,
            pinningDelegate: pinning,
            unauthorizedCoordinator: UnauthorizedCoordinator { _ in false }
        )
        return (host, endpoint, vault, client)
    }

    @Test("Fetches create-options on 200, falls back on 404, and creates workspace node & table")
    func createOptions200And404Fallback() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/spaces/sp_live/workspace/create-options"):
                return StubHTTPResponse(statusCode: 200, json: """
                {
                  "node_types": [{"provider_plugin":"core.workspace","node_kind":"page","group":"core","create_mode":"instant_page","title_zh":"空白文档","title_en":"Blank Page","description_zh":"撰写文档","description_en":"Write page","icon":"file-text","supports_children":true}],
                  "page_templates": [{"id":"meeting-notes","icon":"calendar","title_zh":"会议纪要","title_en":"Meeting Notes","description_zh":"议程与结论","description_en":"Agenda","suggested_title_zh":"会议纪要","suggested_title_en":"Meeting Notes","content_markdown":"## 会议纪要"}]
                }
                """)
            case ("GET", "/api/v1/spaces/sp_old/workspace/create-options"):
                return StubHTTPResponse(statusCode: 404, json: #"{"error":"not_found"}"#)
            case ("POST", "/api/v1/spaces/sp_live/workspace/nodes"):
                return StubHTTPResponse(statusCode: 201, json: """
                {"id":"ws-node-1","space_id":"sp_live","parent_id":"ws-parent-1","position":100.0,"provider_plugin":"core.workspace","node_kind":"page","target_uri":"fdb://sp_live/page/doc-1","title_cache":"新文档","is_pinned":false}
                """)
            case ("POST", "/api/v1/tables"):
                return StubHTTPResponse(statusCode: 201, json: """
                {"table":{"id":"tbl-99","org_id":"org-1","space_id":"sp_live","slug":"roadmap","name":"未命名表格","description":"","icon":"","record_count":0,"field_count":2},"fields":[]}
                """)
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"error":"unexpected"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("tok_ws_create", for: h.endpoint.serverID)

        let liveOptions = try await h.client.listWorkspaceCreateOptions(endpoint: h.endpoint, spaceId: "sp_live")
        #expect(liveOptions.nodeTypes.count == 1)
        #expect(liveOptions.hasPageOption == true)
        #expect(liveOptions.hasTablesOption == false)
        #expect(liveOptions.pageTemplates.map(\.id) == ["meeting-notes"])

        let fallbackOptions = try await h.client.listWorkspaceCreateOptions(endpoint: h.endpoint, spaceId: "sp_old")
        #expect(fallbackOptions.hasPageOption == true)
        #expect(fallbackOptions.hasTablesOption == true)
        #expect(fallbackOptions.pageTemplates.map(\.id) == ["meeting-notes", "project-spec", "weekly-review", "decision-log"])

        let nodeRecord = try await h.client.createWorkspaceNode(
            endpoint: h.endpoint, spaceId: "sp_live",
            request: CreateWorkspaceNodeRequest(
                parentID: "ws-parent-1", providerPlugin: "core.workspace",
                nodeKind: "page", targetURI: "fdb://sp_live/page/doc-1", titleCache: "新文档"
            )
        )
        #expect(nodeRecord.id == "ws-node-1")
        #expect(nodeRecord.parentID == "ws-parent-1")

        #expect(h.client.supportsTableCreation == true)
        let table = try await h.client.createTable(
            endpoint: h.endpoint,
            request: CreateTableRequest(spaceID: "sp_live", name: "未命名表格")
        )
        #expect(table.id == "tbl-99")
        #expect(table.name == "未命名表格")
        #expect(captured.withLock { $0.count } == 4)
    }
}
