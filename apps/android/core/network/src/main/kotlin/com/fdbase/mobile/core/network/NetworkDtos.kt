package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.OrgSummary
import com.fdbase.mobile.core.model.PairCodeRedeemResult
import com.fdbase.mobile.core.model.UserProfile
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.JsonElement

/**
 * Identifies a remote FDBase server instance for authenticated requests.
 */
data class ServerEndpoint(
    val serverId: String,
    val baseUrl: String,
)

/**
 * ETag-aware HTTP response envelope supporting `If-None-Match` / `304 Not Modified`.
 */
data class CachedResponse<T>(
    val value: T?,
    val etag: String?,
    val notModified: Boolean,
)

@Serializable
data class ServerHealthResponse(
    val status: String = "ok",
    val service: String? = null,
    val version: String? = null,
    val timestamp: String? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class LoginRequest(
    val username: String,
    val password: String,
    @EncodeDefault
    @SerialName("client_type")
    val clientType: String = "mobile",
    @SerialName("device_name")
    val deviceName: String? = null,
    @EncodeDefault
    @SerialName("issue_desktop_token")
    val issueDesktopToken: Boolean = true,
) {
    override fun toString(): String =
        "LoginRequest(username=$username, password=[REDACTED], clientType=$clientType)"
}

@Serializable
data class LoginResponse(
    val token: String? = null,
    @SerialName("session_id")
    val sessionId: String? = null,
    @SerialName("expires_at")
    val expiresAt: String? = null,
    @SerialName("desktop_token")
    val desktopToken: String? = null,
    @SerialName("desktop_token_id")
    val desktopTokenId: String? = null,
    @SerialName("desktop_token_expires_at")
    val desktopTokenExpiresAt: String? = null,
    @SerialName("desktop_token_scopes")
    val desktopTokenScopes: List<String> = emptyList(),
    val user: UserProfile? = null,
    val org: OrgSummary? = null,
    @Transient
    val sessionCookie: String? = null,
) {
    val effectiveBearerToken: String?
        get() = token?.takeIf { it.isNotBlank() } ?: desktopToken?.takeIf { it.isNotBlank() }

    override fun toString(): String =
        "LoginResponse(token=${if (token == null) "null" else "[REDACTED]"}, " +
            "sessionId=${if (sessionId == null) "null" else "[REDACTED]"}, " +
            "desktopToken=${if (desktopToken == null) "null" else "[REDACTED]"}, " +
            "sessionCookie=${if (sessionCookie == null) "null" else "[REDACTED]"}, " +
            "user=${user?.username?.ifBlank { user.email.orEmpty() }}, org=${org?.name})"
}

@Serializable
data class ActiveAuthSession(
    val id: String,
    @SerialName("device_name")
    val deviceName: String? = null,
    @SerialName("client_type")
    val clientType: String? = null,
    @SerialName("ip_address")
    val ipAddress: String? = null,
    @SerialName("user_agent")
    val userAgent: String? = null,
    @SerialName("created_at")
    val createdAt: String? = null,
    @SerialName("last_seen_at")
    val lastSeenAt: String? = null,
    @SerialName("expires_at")
    val expiresAt: String? = null,
    @SerialName("is_current")
    val isCurrent: Boolean = false,
)

@Serializable
data class PairCodePreviewRequest(
    val code: String,
) {
    override fun toString(): String = "PairCodePreviewRequest(code=[REDACTED])"
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PairCodeRedeemRequest(
    val code: String,
    @SerialName("device_id")
    val deviceId: String,
    @SerialName("device_name")
    val deviceName: String,
    @EncodeDefault
    @SerialName("enroll_node")
    val enrollNode: Boolean = false,
    val capabilities: Map<String, JsonElement>? = null,
) {
    override fun toString(): String =
        "PairCodeRedeemRequest(code=[REDACTED], deviceId=$deviceId, deviceName=$deviceName, enrollNode=$enrollNode)"
}

data class PairCodeRedeemResponse(
    val result: PairCodeRedeemResult,
    val sessionCookie: String? = null,
) {
    override fun toString(): String =
        "PairCodeRedeemResponse(result=$result, sessionCookie=${if (sessionCookie == null) "null" else "[REDACTED]"})"
}

@Serializable
data class DesktopExchangeRequest(
    val code: String,
    @SerialName("code_verifier")
    val codeVerifier: String,
    @SerialName("device_name")
    val deviceName: String? = null,
) {
    override fun toString(): String =
        "DesktopExchangeRequest(code=[REDACTED], codeVerifier=[REDACTED], deviceName=$deviceName)"
}

@Serializable
data class SpaceFileContent(
    val path: String = "",
    val name: String? = null,
    val content: String = "",
    @SerialName("mime_type")
    val mimeType: String? = null,
    @SerialName("size_bytes")
    val sizeBytes: Long = 0L,
    val etag: String? = null,
    @SerialName("updated_at")
    val updatedAt: String? = null,
    val truncated: Boolean = false,
    val sha256: String? = null,
)

data class SpaceFileBinary(
    val path: String,
    val name: String = path.substringAfterLast('/'),
    val bytes: ByteArray,
    val mimeType: String? = null,
    val sizeBytes: Long = bytes.size.toLong(),
    val etag: String? = null,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is SpaceFileBinary) return false
        return path == other.path &&
            name == other.name &&
            bytes.contentEquals(other.bytes) &&
            mimeType == other.mimeType &&
            sizeBytes == other.sizeBytes &&
            etag == other.etag
    }

    override fun hashCode(): Int {
        var result = path.hashCode()
        result = 31 * result + name.hashCode()
        result = 31 * result + bytes.contentHashCode()
        result = 31 * result + (mimeType?.hashCode() ?: 0)
        result = 31 * result + sizeBytes.hashCode()
        result = 31 * result + (etag?.hashCode() ?: 0)
        return result
    }
}

@Serializable
data class CreateConversationRequest(
    val title: String? = null,
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    val kind: String? = null,
    val mode: String? = null,
    val visibility: String? = null,
    @SerialName("agent_name")
    val agentName: String? = null,
    @SerialName("agent_color")
    val agentColor: String? = null,
    @SerialName("provider_id")
    val providerId: String? = null,
    @SerialName("model_override")
    val modelOverride: String? = null,
)

/**
 * Strict wire payload for `fdbase` `POST /api/v1/conversations`.
 */
@Serializable
data class RustCreateConversationRequest(
    @SerialName("space_id")
    val spaceId: String,
    val title: String? = null,
    @SerialName("agent_name")
    val agentName: String? = null,
    @SerialName("agent_color")
    val agentColor: String? = null,
    @SerialName("provider_id")
    val providerId: String? = null,
    @SerialName("model_override")
    val modelOverride: String? = null,
)

/**
 * Strict wire payload for `fdbase` `POST /api/v1/conversations/{id}/messages/stream`.
 */
@Serializable
data class StreamMessageRequest(
    val content: String,
    @SerialName("provider_id")
    val providerId: String? = null,
    @SerialName("model_override")
    val modelOverride: String? = null,
    @SerialName("reply_to_id")
    val replyToId: String? = null,
    @SerialName("referenced_doc_ids")
    val referencedDocIds: List<String>? = null,
)

/**
 * Strict wire payload for `fdbase` `POST /api/v1/ontology/objects/query`.
 */
@Serializable
data class RustQueryOntologyObjectsRequest(
    @SerialName("space_id")
    val spaceId: String,
    @SerialName("object_type_id")
    val objectTypeId: String? = null,
    @SerialName("object_type_api_name")
    val objectTypeApiName: String? = null,
    val q: String? = null,
    val limit: Int? = null,
)

/**
 * Strict wire payload for `fdbase` `POST /api/v1/ontology/action-types/{id}/execute`.
 */
@Serializable
data class RustExecuteOntologyActionRequest(
    @SerialName("target_object_id")
    val targetObjectId: String,
    @SerialName("params_json")
    val paramsJson: JsonElement,
    val note: String? = null,
)

/**
 * Wire payload emitted by `fdbase` `GET /api/v1/events/stream?since=<rev>`
 * when the client cursor falls behind the 512-event ring buffer.
 */
@Serializable
data class RustSseResyncRequired(
    val rev: Long = 0L,
    @SerialName("current_rev")
    val currentRev: Long = 0L,
    @SerialName("oldest_available_rev")
    val oldestAvailableRev: Long = 0L,
    @SerialName("requested_since")
    val requestedSince: Long = 0L,
)

/**
 * Tombstone event emitted by `fdbase` `GET /api/v1/events/stream?since=<rev>`.
 */
@Serializable
data class RustSseRemoved(
    val rev: Long = 0L,
    @SerialName("org_id")
    val orgId: String = "",
    @SerialName("space_id")
    val spaceId: String = "",
    @SerialName("resource_kind")
    val resourceKind: String = "",
    @SerialName("resource_id")
    val resourceId: String = "",
)

/**
 * Heartbeat frame emitted by `fdbase` `GET /api/v1/events/stream?since=<rev>`.
 */
@Serializable
data class RustSseHeartbeat(
    val rev: Long = 0L,
    val timestamp: String = "",
)

@Serializable
data class ConversationUnreadItem(
    @SerialName("conversation_id")
    val conversationId: String,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    val title: String? = null,
    @SerialName("last_seq")
    val lastSeq: Long? = null,
    @SerialName("last_read_seq")
    val lastReadSeq: Long? = null,
    @SerialName("unread_count")
    val unreadCount: Int = 0,
    @SerialName("unread_mentions_count")
    val unreadMentionsCount: Int = 0,
)

@Serializable
data class ConversationUnreadSummary(
    @SerialName("total_unread")
    val totalUnread: Int = 0,
    @SerialName("total_unread_mentions")
    val totalUnreadMentions: Int = 0,
    val items: List<ConversationUnreadItem> = emptyList(),
)

@Serializable
data class SendMessageRequest(
    val content: String,
    @SerialName("content_md")
    val contentMd: String? = null,
    val message: String? = null,
    @SerialName("message_kind")
    val messageKind: String? = null,
    @SerialName("parent_message_id")
    val parentMessageId: Long? = null,
    @SerialName("broadcast_to_channel")
    val broadcastToChannel: Boolean? = null,
    val mentions: List<String> = emptyList(),
    @SerialName("model_alias")
    val modelAlias: String? = null,
    val mode: String? = null,
    @SerialName("provider_id")
    val providerId: String? = null,
    @SerialName("model_override")
    val modelOverride: String? = null,
    @SerialName("reply_to_id")
    val replyToId: String? = null,
    @SerialName("referenced_doc_ids")
    val referencedDocIds: List<String> = emptyList(),
)

@Serializable
data class AgentRunSummary(
    val id: String,
    val status: String = "running",
    @SerialName("started_at")
    val startedAt: String? = null,
    val summary: String? = null,
    val output: String? = null,
)

@Serializable
data class SendMessageResult(
    val conversation: ConversationSummary? = null,
    val run: AgentRunSummary? = null,
    @SerialName("user_message")
    val userMessage: ChatMessage? = null,
    @SerialName("last_seq")
    val lastSeq: Long? = null,
)

@Serializable
data class MarkReadRequest(
    @SerialName("last_read_seq")
    val lastReadSeq: Long? = null,
    @SerialName("root_message_id")
    val rootMessageId: Long? = null,
    val seq: Long? = null,
)

@Serializable
data class TriggerConversationRunRequest(
    val prompt: String,
    @SerialName("agent_slug")
    val agentSlug: String? = null,
)

@Serializable
data class VisibilityScopeDto(
    @SerialName("conversation_visibility")
    val conversationVisibility: String = "",
    @SerialName("guard_policy")
    val guardPolicy: String = "",
    @SerialName("effective_principals")
    val effectivePrincipals: List<String> = emptyList(),
    @SerialName("stripped_private_acl")
    val strippedPrivateAcl: Boolean = false,
)

@Serializable
data class TriggerConversationRunResult(
    val run: AgentRunSummary? = null,
    @SerialName("visibility_scope")
    val visibilityScope: VisibilityScopeDto? = null,
    val message: ChatMessage? = null,
)

// --- Host Headless Agent Run API (`/api/v1/agent/runs`) ---

@Serializable
data class CreateAgentRunRequest(
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("conversation_id")
    val conversationId: String? = null,
    val prompt: String,
    val engine: String? = null,
    @SerialName("model_alias")
    val modelAlias: String? = null,
    val mode: String? = null,
    @SerialName("execution_locality")
    val executionLocality: String? = null,
    @SerialName("billing_mode")
    val billingMode: String? = null,
    @SerialName("agent_profile_id")
    val agentProfileId: String? = null,
    @SerialName("approval_mode")
    val approvalMode: String? = null,
    val locale: String? = null,
    val wait: Boolean? = null,
    @SerialName("timeout_seconds")
    val timeoutSeconds: Int? = null,
)

@Serializable
data class HeadlessAgentRun(
    val id: String,
    @SerialName("org_id")
    val orgId: String? = null,
    @SerialName("space_id")
    val spaceId: String? = null,
    @SerialName("conversation_id")
    val conversationId: String? = null,
    val engine: String? = null,
    @SerialName("model_alias")
    val modelAlias: String? = null,
    val mode: String? = null,
    val status: String = "queued",
    @SerialName("execution_locality")
    val executionLocality: String? = null,
    @SerialName("billing_mode")
    val billingMode: String? = null,
    @SerialName("started_at")
    val startedAt: String? = null,
    @SerialName("finished_at")
    val finishedAt: String? = null,
    val error: String? = null,
    @SerialName("owner_node")
    val ownerNode: String? = null,
    @SerialName("session_dir")
    val sessionDir: String? = null,
    @SerialName("compute_node_id")
    val computeNodeId: String? = null,
    @SerialName("parent_run_id")
    val parentRunId: String? = null,
    @SerialName("external_session_id")
    val externalSessionId: String? = null,
    @SerialName("thread_root_message_id")
    val threadRootMessageId: Long? = null,
    @SerialName("triggered_by_user_id")
    val triggeredByUserId: String? = null,
)

@Serializable
data class StartAgentRunResult(
    val run: HeadlessAgentRun,
    val output: String? = null,
    @SerialName("timed_out")
    val timedOut: Boolean = false,
    @SerialName("lease_epoch")
    val leaseEpoch: Long = 0L,
)

@Serializable
data class GetAgentRunResult(
    val run: HeadlessAgentRun,
    val output: String? = null,
)

@Serializable
data class CancelAgentRunRequest(
    val reason: String? = null,
)

@Serializable
data class CancelAgentRunResult(
    val run: HeadlessAgentRun? = null,
    val canceled: Boolean = true,
)

@Serializable
data class SteerAgentRunRequest(
    val content: String = "",
    @SerialName("client_send_key")
    val clientSendKey: String,
    val mode: String? = null,
    @SerialName("promote_subagent_id")
    val promoteSubagentId: String? = null,
)

@Serializable
data class SteerAgentRunResult(
    val accepted: Boolean = true,
    @SerialName("run_id")
    val runId: String? = null,
    val phase: String? = null,
    @SerialName("queue_depth")
    val queueDepth: Int? = null,
    val deduplicated: Boolean = false,
    @SerialName("cancelled_approval_ids")
    val cancelledApprovalIds: List<String> = emptyList(),
    val queued: Boolean = accepted,
    val status: String? = null,
    @SerialName("client_send_key")
    val clientSendKey: String? = null,
)

@Serializable
data class SubmitClarificationRequest(
    val answer: String? = null,
    @SerialName("selected_options")
    val selectedOptions: List<String> = emptyList(),
    val text: String? = null,
    val answers: Map<String, JsonElement>? = null,
)

@Serializable
data class SubmitClarificationResult(
    val accepted: Boolean = true,
    val status: String? = null,
    @SerialName("run_id")
    val runId: String? = null,
    @SerialName("question_id")
    val questionId: String? = null,
)

@Serializable
data class ApprovalCountSummary(
    val count: Int = 0,
    val pending: Int = 0,
    val approved: Int = 0,
    val rejected: Int = 0,
    val cancelled: Int = 0,
    val expired: Int = 0,
    val total: Int = 0,
)

@Serializable
data class DecideApprovalResponse(
    val id: String? = null,
    val status: ApprovalStatus? = null,
    val approval: ApprovalItem? = null,
)

@Serializable
data class ExecuteOntologyActionRequest(
    val parameters: Map<String, JsonElement> = emptyMap(),
    @SerialName("dry_run")
    val dryRun: Boolean = false,
)

@Serializable
data class OntologyActionExecuteResponse(
    @SerialName("execution_id")
    val executionId: String? = null,
    val status: String = "",
    @SerialName("approval_id")
    val approvalId: String? = null,
    val message: String? = null,
    @SerialName("action_uri")
    val actionUri: String? = null,
    val namespace: String? = null,
    @SerialName("action_type")
    val actionType: String? = null,
    @SerialName("requires_approval")
    val requiresApproval: Boolean = false,
    @SerialName("approver_roles")
    val approverRoles: List<String> = emptyList(),
    val error: String? = null,
    @SerialName("exit_code_hint")
    val exitCodeHint: Int? = null,
)

// --- Dynamic Ontology Data Binding (`POST /api/v1/ontology/batch-query`) ---

@Serializable
data class OntologyFilterClause(
    val property: String,
    val op: String,
    val value: JsonElement,
)

@Serializable
data class OntologySortSpec(
    val property: String,
    val desc: Boolean = false,
)

@Serializable
data class OntologyAggregateSpec(
    val alias: String,
    val op: String,
    val property: String? = null,
)

@Serializable
data class OntologyBatchQueryItem(
    val key: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    val namespace: String,
    @SerialName("object_type")
    val objectType: String,
    val filters: List<OntologyFilterClause> = emptyList(),
    val where: Map<String, JsonElement>? = null,
    val sort: List<OntologySortSpec> = emptyList(),
    val aggregates: List<OntologyAggregateSpec> = emptyList(),
    val limit: Int? = null,
    val offset: Int? = null,
)

@Serializable
data class OntologyBatchQueryRequest(
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    val queries: List<OntologyBatchQueryItem>,
)

@Serializable
data class OntologyObjectInstance(
    val uri: String = "",
    @SerialName("ontology_uri")
    val ontologyUri: String = "",
    val namespace: String = "",
    @SerialName("object_type")
    val objectType: String = "",
    val id: String = "",
    val title: String? = null,
    @SerialName("backing_kind")
    val backingKind: String = "",
    @SerialName("backing_uri")
    val backingUri: String? = null,
    val properties: Map<String, JsonElement> = emptyMap(),
    @SerialName("updated_at")
    val updatedAt: String? = null,
)

@Serializable
data class OntologyQueryObjectsResult(
    @SerialName("ontology_uri")
    val ontologyUri: String = "",
    val namespace: String = "",
    @SerialName("object_type")
    val objectType: String = "",
    @SerialName("backing_kind")
    val backingKind: String = "",
    val items: List<OntologyObjectInstance> = emptyList(),
    val total: Int = 0,
    @SerialName("has_more")
    val hasMore: Boolean = false,
    val aggregations: Map<String, JsonElement> = emptyMap(),
)

@Serializable
data class OntologyBatchQueryItemResult(
    val key: String? = null,
    val index: Int = 0,
    val result: OntologyQueryObjectsResult? = null,
    val error: String? = null,
    val code: String? = null,
)

@Serializable
data class OntologyBatchQueryResponse(
    val results: List<OntologyBatchQueryItemResult> = emptyList(),
)
