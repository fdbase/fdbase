import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import os
import Testing

@Suite("URLSessionFDBAPIClient Feishu Tables Wire Parity")
struct TablesFeishuNetworkingTests {
    private static func makeHarness(
        handler: @escaping StubURLProtocol.Handler
    ) -> (
        host: String,
        endpoint: ServerEndpoint,
        vault: KeychainStore,
        client: URLSessionFDBAPIClient
    ) {
        let host = "tables-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        StubURLProtocol.register(host: host, handler: handler)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let session = StubURLProtocol.makeSession(delegate: pinning)
        let client = URLSessionFDBAPIClient(
            session: session,
            credentialVault: vault,
            pinningDelegate: pinning,
            unauthorizedCoordinator: UnauthorizedCoordinator { _ in false }
        )
        return (host, endpoint, vault, client)
    }

    @Test("Calls button trigger, single/batch AI fill, and scatter/wordcloud BI aggregate endpoints with exact wire contracts")
    func feishuActionsAndBIAggregateEndpoints() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/tables/tbl_1/records/rec_1/button/action_btn"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "ok": true,
                      "action_type": "open_url",
                      "resolved_url": "https://ops.example.com/run/42",
                      "status_code": 200,
                      "message": "URL resolved"
                    }
                    """
                )
            case ("POST", "/api/v1/tables/tbl_1/records/rec_1/ai-fill/ai_summary"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "field_key": "ai_summary",
                      "value": "已完成季度复盘总结",
                      "record": {
                        "id": "rec_1", "table_id": "tbl_1", "space_id": "sp_1",
                        "row_seq": 7, "data": { "ai_summary": "已完成季度复盘总结" }, "version": 3
                      }
                    }
                    """
                )
            case ("POST", "/api/v1/tables/tbl_1/ai-fill/ai_summary"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "field_key": "ai_summary",
                      "updated": [
                        { "id": "rec_1", "table_id": "tbl_1", "space_id": "sp_1", "row_seq": 7, "data": { "ai_summary": "摘要1" }, "version": 4 }
                      ],
                      "failed": [
                        { "record_id": "rec_2", "error": "missing source field" }
                      ]
                    }
                    """
                )
            case ("POST", "/api/v1/tables/tbl_1/aggregate"):
                let bodyObj = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
                let mode = bodyObj?["mode"] as? String ?? "grouped"
                if mode == "scatter" {
                    return StubHTTPResponse(
                        statusCode: 200,
                        json: """
                        {
                          "table_id": "tbl_1",
                          "rows": [],
                          "total_groups": 2,
                          "scatter_points": [
                            { "x": 100.0, "y": 4.5, "label": "项目A" },
                            { "x": 250.0, "y": 5.0, "label": "项目B" }
                          ]
                        }
                        """
                    )
                }
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "table_id": "tbl_1",
                      "rows": [],
                      "total_groups": 2,
                      "word_frequencies": [
                        { "word": "发布", "count": 12 },
                        { "word": "优化", "count": 8 }
                      ]
                    }
                    """
                )
            case ("POST", "/api/v1/tables/tbl_1/fields"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "id": "fld_99", "table_id": "tbl_1", "key": "rating", "name": "评分",
                      "field_type": "number", "required": false,
                      "options_json": { "semantic_type": "rating", "max": 5 }, "position": 3, "width_px": 140
                    }
                    """
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("fdb_test_tok", for: h.endpoint.serverID)

        let btnRes = try await h.client.triggerButton(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            recordID: "rec_1",
            fieldKey: "action_btn"
        )
        #expect(btnRes.ok && btnRes.actionType == "open_url" && btnRes.resolvedURL == "https://ops.example.com/run/42")

        let aiRes = try await h.client.aiFillRecord(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            recordID: "rec_1",
            fieldKey: "ai_summary"
        )
        #expect(aiRes.fieldKey == "ai_summary" && aiRes.value.stringValue == "已完成季度复盘总结" && aiRes.record.rowSeq == 7)

        let batchRes = try await h.client.batchAiFill(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            fieldKey: "ai_summary",
            request: BatchAiFillRequest(recordIDs: ["rec_1", "rec_2"])
        )
        #expect(batchRes.updated.count == 1 && batchRes.failed.count == 1 && batchRes.failed.first?.recordID == "rec_2")

        let scatterRes = try await h.client.aggregateTable(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            request: TableAggregateRequest(mode: .scatter, xField: "budget", yField: "rating", labelField: "title")
        )
        #expect(scatterRes.scatterPoints?.count == 2)
        #expect(scatterRes.scatterPoints?.first?.label == "项目A")

        let wcRes = try await h.client.aggregateTable(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            request: TableAggregateRequest(mode: .wordcloud, textField: "title")
        )
        #expect(wcRes.wordFrequencies?.first == TableAggregateWordFrequency(word: "发布", count: 12))

        let fieldRes = try await h.client.createTableField(
            endpoint: h.endpoint,
            tableID: "tbl_1",
            request: CreateTableFieldRequest(name: "评分", fieldType: "number", optionsJSON: ["semantic_type": .string("rating")])
        )
        #expect(fieldRes.strongFieldType == StrongFieldType.rating)
        #expect(captured.withLock { $0.count } == 6)
    }
}
