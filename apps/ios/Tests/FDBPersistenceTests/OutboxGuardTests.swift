import FDBCore
import FDBPersistence
import Foundation
import Testing

@Suite("OutboxGuard Fail-Closed Safety")
struct OutboxGuardTests {
    @Test("Allows safe draft and markRead intents and rejects high-risk or unknown mutation types")
    func allowsSafeAndRejectsHighRiskOrUnknown() throws {
        // Allowed intents
        #expect(OutboxGuard.isAllowed(.sendChatDraft))
        #expect(OutboxGuard.isAllowed(.markRead))
        #expect(OutboxGuard.isAllowed(.draftNote))
        #expect(OutboxGuard.isAllowed(OutboxIntentKind.commentDraft))
        #expect(OutboxGuard.isAllowed(OutboxIntentKind.meetingAudioChunk))
        #expect(OutboxGuard.isAllowed(OutboxMutationType.chatMessageDraft))
        #expect(OutboxGuard.isAllowed(OutboxMutationType.commentDraft))

        #expect(OutboxGuard.isAllowed(rawType: "send_chat_draft"))
        #expect(OutboxGuard.isAllowed(rawType: "SEND_CHAT_DRAFT"))
        #expect(OutboxGuard.isAllowed(rawType: "mark_read"))
        #expect(OutboxGuard.isAllowed(rawType: "draft_note"))
        #expect(OutboxGuard.isAllowed(rawType: "chat_message_draft"))

        // Forbidden high-risk intents
        #expect(!OutboxGuard.isAllowed(.approvalDecide))
        #expect(!OutboxGuard.isAllowed(.deleteResource))
        #expect(!OutboxGuard.isAllowed(.permissionChange))

        for forbidden in [
            "approvalDecide",
            "approval_decide",
            "APPROVAL_DECIDE",
            "deleteResource",
            "delete_resource",
            "permissionChange",
            "permission_change",
            "unknown_mutation",
            "",
        ] {
            #expect(!OutboxGuard.isAllowed(rawType: forbidden))
            #expect(throws: OutboxGuardError.forbiddenMutationType(forbidden)) {
                _ = try OutboxGuard.requireAllowed(rawType: forbidden)
            }
        }
    }

    @Test("Requires valid UUID idempotencyKey and fails closed against SQLite store")
    func enforcesUUIDKeyAndFailClosedStorePersistence() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdb-outbox-guard-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SQLiteOfflineCacheStore(baseDirectory: dir)

        // Rejects non-UUID idempotency key
        let badKeyMutation = OutboxMutation(
            idempotencyKey: "not-a-uuid",
            serverID: "srv-1",
            mutationType: .chatMessageDraft,
            payloadJSON: "{}",
            createdAtEpochMs: 1_000
        )
        await #expect(throws: OutboxGuardError.invalidIdempotencyKey("not-a-uuid")) {
            try await store.enqueueOutboxMutation(badKeyMutation)
        }

        // Rejects high-risk, unknown, and unmapped raw mutations before touching SQLite
        for forbidden in ["approvalDecide", "deleteResource", "permissionChange", "escalate_role", "markRead"] {
            await #expect(throws: OutboxGuardError.forbiddenMutationType(forbidden)) {
                try await store.enqueueRawOutboxMutation(
                    idempotencyKey: UUID().uuidString,
                    serverID: "srv-1",
                    rawMutationType: forbidden,
                    payloadJSON: "{}",
                    createdAtEpochMs: 2_000
                )
            }
        }

        // Zero rows written for rejected mutations
        #expect(try await store.listPendingOutboxMutations(for: "srv-1").isEmpty)

        // Safe mutations enqueue cleanly with UUID key
        let validKey = UUID().uuidString
        try await store.enqueueRawOutboxMutation(
            idempotencyKey: validKey,
            serverID: "srv-1",
            rawMutationType: "sendChatDraft",
            payloadJSON: #"{"content":"hello"}"#,
            createdAtEpochMs: 3_000
        )
        let pending = try await store.listPendingOutboxMutations(for: "srv-1")
        #expect(pending.count == 1)
        #expect(pending[0].idempotencyKey == validKey)

        await store.closeAll()
    }
}
