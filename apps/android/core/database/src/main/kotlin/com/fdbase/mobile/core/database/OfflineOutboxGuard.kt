package com.fdbase.mobile.core.database

/**
 * Classifies mutation intents for the offline outbox.
 *
 * Per `docs/ANDROID_CONSTITUTION.md` §5.4 and `docs/MOBILE_ARCHITECTURE.md` §3.4:
 * ONLY low-risk user drafts and read cursors may enqueue offline; high-risk governance
 * or destructive operations MUST execute online against `fdbased` and are strictly blocked.
 */
enum class OutboxMutationType(val wireName: String) {
    // Safe mutations allowed offline
    SEND_CHAT_DRAFT("SEND_CHAT_DRAFT"),
    MARK_READ("MARK_READ"),
    DRAFT_NOTE("DRAFT_NOTE"),

    // High-risk / destructive mutations FORBIDDEN offline
    APPROVAL_DECIDE("APPROVAL_DECIDE"),
    DELETE_RESOURCE("DELETE_RESOURCE"),
    PERMISSION_CHANGE("PERMISSION_CHANGE"),
}

/**
 * Thrown when caller attempts to enqueue a forbidden high-risk mutation into the offline outbox.
 */
class ForbiddenOfflineMutationException(
    val mutationType: String,
) : IllegalArgumentException(
    "Offline outbox strictly forbids high-risk mutation type: $mutationType",
)

/**
 * Fail-closed safety guard enforcing that ONLY safe mutations enter `outbox_mutations`.
 */
object OfflineOutboxGuard {
    val ALLOWED_TYPES: Set<OutboxMutationType> = setOf(
        OutboxMutationType.SEND_CHAT_DRAFT,
        OutboxMutationType.MARK_READ,
        OutboxMutationType.DRAFT_NOTE,
    )

    val FORBIDDEN_TYPES: Set<OutboxMutationType> = setOf(
        OutboxMutationType.APPROVAL_DECIDE,
        OutboxMutationType.DELETE_RESOURCE,
        OutboxMutationType.PERMISSION_CHANGE,
    )

    fun isAllowed(type: OutboxMutationType): Boolean = type in ALLOWED_TYPES

    fun isAllowed(rawType: String): Boolean {
        val parsed = parseOrNull(rawType) ?: return false
        return parsed in ALLOWED_TYPES
    }

    fun requireAllowed(type: OutboxMutationType) {
        if (!isAllowed(type)) {
            throw ForbiddenOfflineMutationException(type.wireName)
        }
    }

    fun requireAllowed(rawType: String): OutboxMutationType {
        val parsed = parseOrNull(rawType)
        if (parsed == null || parsed !in ALLOWED_TYPES) {
            throw ForbiddenOfflineMutationException(rawType)
        }
        return parsed
    }

    private fun parseOrNull(rawType: String): OutboxMutationType? {
        val normalized = rawType.trim().uppercase()
        return OutboxMutationType.entries.firstOrNull { it.wireName == normalized }
    }
}
