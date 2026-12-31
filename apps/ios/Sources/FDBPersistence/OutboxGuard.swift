import FDBCore
import Foundation

/// High-level mutation intent classification used by ``OutboxGuard`` to explicitly
/// separate safe low-risk offline mutations from server-authoritative high-risk actions.
public enum OutboxIntentKind: String, Sendable, Equatable, Hashable, CaseIterable {
    // Safe low-risk mutations permitted in offline outbox
    case sendChatDraft = "send_chat_draft"
    case markRead = "mark_read"
    case draftNote = "draft_note"
    case commentDraft = "comment_draft"
    case meetingAudioChunk = "meeting_audio_chunk"

    // High-risk / destructive mutations STRICTLY FORBIDDEN offline
    case approvalDecide = "approval_decide"
    case deleteResource = "delete_resource"
    case permissionChange = "permission_change"
}

public enum OutboxGuardError: Error, Sendable, Equatable, Hashable {
    case forbiddenMutationType(String)
    case invalidIdempotencyKey(String)
    case invalidServerID
}

/// Fail-closed safety guard enforcing that ONLY safe low-risk mutations with a valid UUID
/// `idempotencyKey` may enter `outbox_mutations`.
///
/// Explicitly rejects `approvalDecide`, `deleteResource`, `permissionChange`, and any unknown
/// wire mutation type.
public enum OutboxGuard: Sendable {
    public static let allowedIntents: Set<OutboxIntentKind> = [
        .sendChatDraft,
        .markRead,
        .draftNote,
        .commentDraft,
        .meetingAudioChunk,
    ]

    public static let forbiddenIntents: Set<OutboxIntentKind> = [
        .approvalDecide,
        .deleteResource,
        .permissionChange,
    ]

    private static let allowedRawAliases: [String: OutboxIntentKind] = [
        "send_chat_draft": .sendChatDraft,
        "sendchatdraft": .sendChatDraft,
        "chat_message_draft": .sendChatDraft,
        "mark_read": .markRead,
        "markread": .markRead,
        "draft_note": .draftNote,
        "draftnote": .draftNote,
        "note_draft": .draftNote,
        "comment_draft": .commentDraft,
        "commentdraft": .commentDraft,
        "meeting_audio_chunk": .meetingAudioChunk,
        "meetingaudiochunk": .meetingAudioChunk,
    ]

    public static func isAllowed(_ intent: OutboxIntentKind) -> Bool {
        allowedIntents.contains(intent)
    }

    public static func isAllowed(_ mutationType: OutboxMutationType) -> Bool {
        switch mutationType {
        case .chatMessageDraft, .noteDraft, .commentDraft, .meetingAudioChunk:
            return true
        }
    }

    public static func isAllowed(rawType: String) -> Bool {
        guard let normalized = normalizeRawType(rawType),
              let intent = allowedRawAliases[normalized] else {
            return false
        }
        return allowedIntents.contains(intent)
    }

    public static func requireAllowed(_ intent: OutboxIntentKind) throws {
        guard isAllowed(intent) else {
            throw OutboxGuardError.forbiddenMutationType(intent.rawValue)
        }
    }

    @discardableResult
    public static func requireAllowed(rawType: String) throws -> OutboxIntentKind {
        guard let normalized = normalizeRawType(rawType),
              let intent = allowedRawAliases[normalized],
              allowedIntents.contains(intent) else {
            throw OutboxGuardError.forbiddenMutationType(rawType)
        }
        return intent
    }

    public static func requireValidUUIDKey(_ key: String) throws -> String {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, UUID(uuidString: trimmed) != nil else {
            throw OutboxGuardError.invalidIdempotencyKey(key)
        }
        return trimmed
    }

    public static func validate(_ mutation: OutboxMutation) throws {
        let cleanServer = mutation.serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanServer.isEmpty else {
            throw OutboxGuardError.invalidServerID
        }
        _ = try requireValidUUIDKey(mutation.idempotencyKey)
        guard isAllowed(mutation.mutationType) else {
            throw OutboxGuardError.forbiddenMutationType(mutation.mutationType.rawValue)
        }
        _ = try requireAllowed(rawType: mutation.mutationType.rawValue)
    }

    private static func normalizeRawType(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return trimmed.lowercased()
    }
}
