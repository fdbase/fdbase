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

    @Test("Decrypts sealed APNs payload locally offline, preserves .passive tier, counts only Needs you in badge, and rejects plaintext fail-closed")
    func decryptsSealedOfflinePreservesPassiveAndRejectsPlaintext() throws {
        struct InMemoryKeyProvider: APNsSealedKeyProvider {
            let keys: [String: Data]
            func notificationKeyData(for serverID: String) throws -> Data? {
                keys[serverID]
            }
        }

        let keyData = Data((0..<32).map { UInt8($0 + 7) })
        let keyProvider = InMemoryKeyProvider(keys: ["srv_prod_01": keyData])
        let fakeAvatar = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A])

        // 1. Sealed passive notification: decrypted locally offline, .passive preserved, badge = 0
        let passiveContent = APNsSealedNotificationContent(
            title: "文档研读助手",
            body: "已完成 3 份合同对比",
            senderID: "bot-research",
            senderName: "文档研读助手",
            groupName: "法务协同群",
            threadID: "thread-legal-9",
            avatarPNGDataBase64: fakeAvatar.base64EncodedString(),
            tier: .completed,
            needsYouBadgeCount: 0
        )
        let sealedPassive = try APNsSealedCipher.seal(passiveContent, keyData: keyData)
        let passiveUserInfo: [AnyHashable: Any] = [
            "aps": [
                "mutable-content": 1,
                "interruption-level": "passive",
            ],
            "server_id": "srv_prod_01",
            "event_type": "bot.message",
            "resource_id": "thread-legal-9",
            "sealed": sealedPassive,
        ]
        let resolvedPassive = try APNsNotificationDecryptor.resolve(
            userInfo: passiveUserInfo,
            keyProvider: keyProvider
        )
        #expect(resolvedPassive.decryptedLocally == true)
        #expect(resolvedPassive.title == "文档研读助手")
        #expect(resolvedPassive.body == "已完成 3 份合同对比")
        #expect(resolvedPassive.senderName == "文档研读助手")
        #expect(resolvedPassive.groupName == "法务协同群")
        #expect(resolvedPassive.avatarPNGData == fakeAvatar)
        #expect(resolvedPassive.tier == .passive)
        #expect(resolvedPassive.badgeCount == 0)

        // 2. Sealed Needs you notification: badge reflects Needs you count only
        let urgentContent = APNsSealedNotificationContent(
            title: "发布助手",
            body: "需要你批准生产灰度发布",
            senderID: "bot-release",
            senderName: "发布助手",
            threadID: "thread-rel-1",
            tier: .needsYou,
            needsYouBadgeCount: 2
        )
        let sealedUrgent = try APNsSealedCipher.seal(urgentContent, keyData: keyData)
        let urgentUserInfo: [AnyHashable: Any] = [
            "aps": [
                "mutable-content": 1,
                "interruption-level": "time-sensitive",
            ],
            "server_id": "srv_prod_01",
            "event_type": "approval.created",
            "resource_id": "apr_rel_1",
            "sealed": sealedUrgent,
        ]
        let resolvedUrgent = try APNsNotificationDecryptor.resolve(
            userInfo: urgentUserInfo,
            keyProvider: keyProvider
        )
        #expect(resolvedUrgent.decryptedLocally == true)
        #expect(resolvedUrgent.tier == .needsYou)
        #expect(resolvedUrgent.badgeCount == 2)

        // 3. Unencrypted plaintext payload MUST still fail-closed reject
        let plaintextLeakingUserInfo: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "明文标题", "body": "未加密敏感正文"]],
            "server_id": "srv_prod_01",
            "event_type": "bot.message",
            "resource_id": "thread-1",
        ]
        #expect(throws: APNsPayloadParseError.contentLeakDetected(keys: ["aps.alert.body", "aps.alert.title"])) {
            _ = try APNsNotificationDecryptor.resolve(
                userInfo: plaintextLeakingUserInfo,
                keyProvider: keyProvider
            )
        }

        // 4. Wrong decryption key fails closed with APNsSealedDecryptError.decryptionFailed
        let wrongKeyProvider = InMemoryKeyProvider(keys: ["srv_prod_01": Data(repeating: 0xAA, count: 32)])
        #expect(throws: APNsSealedDecryptError.decryptionFailed) {
            _ = try APNsNotificationDecryptor.resolve(
                userInfo: urgentUserInfo,
                keyProvider: wrongKeyProvider
            )
        }

        // 5. Missing key falls back to generic zero-leak localized copy
        let emptyKeyProvider = InMemoryKeyProvider(keys: [:])
        let fallbackResolved = try APNsNotificationDecryptor.resolve(
            userInfo: urgentUserInfo,
            keyProvider: emptyKeyProvider
        )
        #expect(fallbackResolved.decryptedLocally == false)
        #expect(!fallbackResolved.body.contains("灰度发布"))
    }
}
