import FDBCore
import Foundation
import Testing

@Suite("APNs Zero-Content-Leak Push Payload Contract")
struct APNsPushPayloadTests {
    @Test("Parses minimal silent and notification APNs payloads for all 4 event types")
    func parsesMinimalValidPayloads() throws {
        let approvalJSON = Data("""
        {
          "aps": {
            "content-available": 1,
            "badge": 3,
            "sound": "default"
          },
          "server_id": "srv_prod_01",
          "event_type": "approval.created",
          "resource_id": "apr_2026_091"
        }
        """.utf8)
        let approvalAudit = try APNsZeroLeakParser.parse(jsonData: approvalJSON)
        #expect(approvalAudit.payload.serverID == "srv_prod_01")
        #expect(approvalAudit.payload.eventType == .approvalCreated)
        #expect(approvalAudit.payload.resourceID == "apr_2026_091")
        #expect(approvalAudit.isSilentBackgroundPush == true)
        #expect(approvalAudit.badgeCount == 3)
        #expect(approvalAudit.strippedLeakKeys.isEmpty)
        #expect(approvalAudit.payload.toDeepLink() == .approvalDetail(approvalID: "apr_2026_091"))
        #expect(FDBDeepLinkParser.parse(approvalAudit.payload.canonicalDeepLinkURI()) == .approvalDetail(approvalID: "apr_2026_091"))

        let chatUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["loc-key": "push.chat.generic"],
                "badge": 1,
            ],
            "fdb": [
                "server_id": "srv_prod_01",
                "event_type": "chat.message",
                "resource_id": "conv_alpha_42",
            ],
        ]
        let chatAudit = try APNsZeroLeakParser.parse(userInfo: chatUserInfo)
        #expect(chatAudit.payload.eventType == .chatMessage)
        #expect(chatAudit.payload.toDeepLink() == .chat(conversationID: "conv_alpha_42"))
        #expect(chatAudit.isSilentBackgroundPush == false)

        let spaceUserInfo: [AnyHashable: Any] = [
            "aps": ["content-available": 1],
            "server_id": "srv_prod_01",
            "event_type": "space.updated",
            "resource_id": "foreign-trade",
        ]
        let spaceAudit = try APNsZeroLeakParser.parse(userInfo: spaceUserInfo)
        #expect(spaceAudit.payload.toDeepLink() == .spaceDetail(slug: "foreign-trade"))

        let syncUserInfo: [AnyHashable: Any] = [
            "aps": ["content-available": 1],
            "server_id": "srv_prod_01",
            "event_type": "sync.requested",
        ]
        let syncAudit = try APNsZeroLeakParser.parse(userInfo: syncUserInfo)
        #expect(syncAudit.payload.resourceID == nil)
        #expect(syncAudit.payload.toDeepLink() == .hub)
    }

    @Test("Strictly rejects any content, body, title, PII, or secret leak under default fail-closed policy")
    func strictlyRejectsContentAndPIILeaks() {
        let leakingPayloads: [(String, [AnyHashable: Any], String)] = [
            (
                "raw string aps.alert body",
                [
                    "aps": ["alert": "Confidential contract approved by CFO"],
                    "server_id": "srv_1",
                    "event_type": "approval.created",
                    "resource_id": "apr_1",
                ],
                "aps.alert"
            ),
            (
                "aps.alert.body and title",
                [
                    "aps": ["alert": ["title": "Order PO-991", "body": "$420,000 wire transfer"]],
                    "server_id": "srv_1",
                    "event_type": "approval.created",
                    "resource_id": "apr_1",
                ],
                "aps.alert.body"
            ),
            (
                "aps.alert.loc-args PII leak",
                [
                    "aps": ["alert": ["loc-key": "push.msg", "loc-args": ["alice@corp.example"]]],
                    "server_id": "srv_1",
                    "event_type": "chat.message",
                    "resource_id": "conv_1",
                ],
                "aps.alert.loc-args"
            ),
            (
                "root message body leak",
                [
                    "aps": ["content-available": 1],
                    "server_id": "srv_1",
                    "event_type": "chat.message",
                    "resource_id": "conv_1",
                    "message": "Secret salary spreadsheet",
                ],
                "message"
            ),
            (
                "root credential/token leak",
                [
                    "aps": ["content-available": 1],
                    "server_id": "srv_1",
                    "event_type": "sync.requested",
                    "bearer_token": "fdb_secret_123",
                ],
                "bearer_token"
            ),
            (
                "nested fdb extra preview key leak",
                [
                    "aps": ["content-available": 1],
                    "fdb": [
                        "server_id": "srv_1",
                        "event_type": "chat.message",
                        "resource_id": "conv_1",
                        "preview": "Sensitive draft snippet",
                    ],
                ],
                "fdb.preview"
            ),
        ]

        for (label, userInfo, expectedKey) in leakingPayloads {
            do {
                _ = try APNsZeroLeakParser.parse(userInfo: userInfo, policy: .strictRejectOnLeak)
                Issue.record("Expected content leak rejection for '\(label)'")
            } catch let error as APNsPayloadParseError {
                guard case let .contentLeakDetected(keys) = error else {
                    Issue.record("Expected .contentLeakDetected for '\(label)', got \(error)")
                    continue
                }
                #expect(keys.contains(expectedKey), "Case '\(label)' expected leaked key '\(expectedKey)', got \(keys)")
            } catch {
                Issue.record("Unexpected error for '\(label)': \(error)")
            }
        }
    }

    @Test("Sanitize policy strips leaked fields and emits strictly minimal payload plus audit key names")
    func sanitizePolicyStripsLeaksWithoutRetainingContent() throws {
        let dirtyUserInfo: [AnyHashable: Any] = [
            "aps": [
                "content-available": 1,
                "alert": ["title": "Leaked Title", "body": "Leaked Secret Body"],
            ],
            "server_id": "srv_clean",
            "event_type": "approval.created",
            "resource_id": "apr_900",
            "email": "ceo@company.example",
            "summary": "Confidential M&A term sheet",
        ]

        let audit = try APNsZeroLeakParser.parse(userInfo: dirtyUserInfo, policy: .sanitizeAndStripLeaks)
        #expect(audit.payload == APNsMinimalPayload(serverID: "srv_clean", eventType: .approvalCreated, resourceID: "apr_900"))
        #expect(audit.strippedLeakKeys.contains("aps.alert.body"))
        #expect(audit.strippedLeakKeys.contains("aps.alert.title"))
        #expect(audit.strippedLeakKeys.contains("email"))
        #expect(audit.strippedLeakKeys.contains("summary"))

        // Redacted description and generic copy must NEVER echo any leaked value
        let desc = audit.payload.description
        #expect(!desc.contains("Leaked"))
        #expect(!desc.contains("ceo@company.example"))
        #expect(!desc.contains("apr_900"))

        let titleZh = audit.payload.localizedGenericTitle(locale: .zh)
        let bodyZh = audit.payload.localizedGenericBody(locale: .zh)
        #expect(!titleZh.isEmpty && !bodyZh.isEmpty)
        #expect(!bodyZh.contains("Leaked"))
    }

    @Test("Rejects path traversal, control chars, unknown event types, and missing required resource_id")
    func rejectsMalformedIdentifiersAndMissingFields() {
        let invalidPayloads: [[AnyHashable: Any]] = [
            // Path traversal in resource_id
            ["server_id": "srv_1", "event_type": "approval.created", "resource_id": "../secret"],
            // Slash in server_id
            ["server_id": "srv/1", "event_type": "sync.requested"],
            // Control character in resource_id
            ["server_id": "srv_1", "event_type": "chat.message", "resource_id": "conv\n1"],
            // Missing resource_id for approval.created
            ["server_id": "srv_1", "event_type": "approval.created"],
            // Missing server_id
            ["event_type": "sync.requested"],
            // Unknown event_type
            ["server_id": "srv_1", "event_type": "plugin.exec", "resource_id": "p1"],
            // Oversized identifier (> 128 chars)
            ["server_id": String(repeating: "a", count: 129), "event_type": "sync.requested"],
            // HTML injection in resource_id
            ["server_id": "srv_1", "event_type": "space.updated", "resource_id": "<script>"],
        ]

        for payload in invalidPayloads {
            #expect(throws: APNsPayloadParseError.self) {
                _ = try APNsZeroLeakParser.parse(userInfo: payload)
            }
        }
    }
}
