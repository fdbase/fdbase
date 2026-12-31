package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class SpaceSummary(
    val id: String,
    val slug: String,
    val name: String,
    val description: String? = null,
    val icon: String? = null,
    val role: String? = null,
    @SerialName("file_count")
    val fileCount: Int = 0,
    @SerialName("updated_at")
    val updatedAt: String? = null,
)

@Serializable
enum class FileTreeNodeKind {
    @SerialName("file")
    FILE,

    @SerialName("directory")
    DIRECTORY,
}

@Serializable
data class FileTreeNode(
    val path: String,
    val name: String,
    val kind: FileTreeNodeKind = FileTreeNodeKind.FILE,
    @SerialName("size_bytes")
    val sizeBytes: Long = 0L,
    @SerialName("mime_type")
    val mimeType: String? = null,
    @SerialName("updated_at")
    val updatedAt: String? = null,
    val children: List<FileTreeNode> = emptyList(),
)

@Serializable
data class SearchHit(
    val id: String,
    @SerialName("space_slug")
    val spaceSlug: String,
    val path: String? = null,
    val title: String,
    val snippet: String = "",
    @SerialName("resource_uri")
    val resourceUri: String? = null,
    val score: Double = 0.0,
    @SerialName("updated_at")
    val updatedAt: String? = null,
)

@Serializable
data class ConversationSummary(
    val id: String,
    val title: String,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("last_message_preview")
    val lastMessagePreview: String? = null,
    @SerialName("unread_count")
    val unreadCount: Int = 0,
    @SerialName("updated_at")
    val updatedAt: String? = null,
    @SerialName("is_pinned")
    val isPinned: Boolean = false,
)

@Serializable
enum class ChatMessageRole {
    @SerialName("user")
    USER,

    @SerialName("assistant")
    ASSISTANT,

    @SerialName("system")
    SYSTEM,

    @SerialName("tool")
    TOOL,
}

@Serializable
enum class ChatToolStepStatus {
    @SerialName("running")
    RUNNING,

    @SerialName("completed")
    COMPLETED,

    @SerialName("failed")
    FAILED,
}

@Serializable
data class ChatToolStep(
    val id: String,
    @SerialName("tool_name")
    val toolName: String,
    @SerialName("human_summary")
    val humanSummary: String,
    val status: ChatToolStepStatus = ChatToolStepStatus.RUNNING,
    @SerialName("duration_ms")
    val durationMs: Long? = null,
    @SerialName("input_preview")
    val inputPreview: String? = null,
    @SerialName("output_preview")
    val outputPreview: String? = null,
)

@Serializable
data class ChatMessage(
    val id: String,
    @SerialName("conversation_id")
    val conversationId: String,
    val role: ChatMessageRole,
    val content: String,
    val thinking: String? = null,
    @SerialName("tool_steps")
    val toolSteps: List<ChatToolStep> = emptyList(),
    @SerialName("created_at")
    val createdAt: String? = null,
    @SerialName("run_id")
    val runId: String? = null,
    @SerialName("is_streaming")
    val isStreaming: Boolean = false,
    val seq: Long? = null,
    @SerialName("sender_name")
    val senderName: String? = null,
)

@Serializable
data class SseFrame(
    val id: String? = null,
    val event: String = "message",
    val data: String = "",
    @SerialName("retry_ms")
    val retryMs: Long? = null,
    val seq: Long? = null,
)

@Serializable
enum class ApprovalRiskLevel {
    L0,
    L1,
    L2,
    L3,
}

@Serializable
enum class ApprovalStatus {
    @SerialName("pending")
    PENDING,

    @SerialName("approved")
    APPROVED,

    @SerialName("rejected")
    REJECTED,

    @SerialName("cancelled")
    CANCELLED,

    @SerialName("expired")
    EXPIRED,
}

@Serializable
data class ApprovalItem(
    val id: String,
    val title: String,
    @SerialName("context_summary")
    val contextSummary: String = "",
    @SerialName("risk_level")
    val riskLevel: ApprovalRiskLevel = ApprovalRiskLevel.L2,
    val status: ApprovalStatus = ApprovalStatus.PENDING,
    @SerialName("requested_by_name")
    val requestedByName: String? = null,
    @SerialName("space_slug")
    val spaceSlug: String? = null,
    @SerialName("action_uri")
    val actionUri: String? = null,
    val scope: List<String> = emptyList(),
    val parameters: Map<String, String> = emptyMap(),
    @SerialName("created_at")
    val createdAt: String? = null,
    @SerialName("expires_at")
    val expiresAt: String? = null,
)

@Serializable
enum class ApprovalDecisionAction {
    @SerialName("approve")
    APPROVE,

    @SerialName("reject")
    REJECT,
}

@Serializable
data class ApprovalDecision(
    val decision: ApprovalDecisionAction,
    val note: String? = null,
    val reason: String? = null,
    @SerialName("idempotency_key")
    val idempotencyKey: String? = null,
)

@Serializable
data class ApprovalTimelineEntry(
    val id: String,
    @SerialName("approval_id")
    val approvalId: String,
    @SerialName("actor_name")
    val actorName: String,
    val event: String,
    val note: String? = null,
    @SerialName("created_at")
    val createdAt: String,
)

@Serializable
data class DashboardOverview(
    @SerialName("pending_approvals_count")
    val pendingApprovalsCount: Int = 0,
    @SerialName("unread_conversations_count")
    val unreadConversationsCount: Int = 0,
    @SerialName("active_spaces_count")
    val activeSpacesCount: Int = 0,
    @SerialName("recent_spaces")
    val recentSpaces: List<SpaceSummary> = emptyList(),
    @SerialName("recent_approvals")
    val recentApprovals: List<ApprovalItem> = emptyList(),
)

@Serializable
data class ShellSetupStatus(
    val initialized: Boolean = true,
    @SerialName("setup_token_required")
    val setupTokenRequired: Boolean = false,
    val mode: String? = null,
    @SerialName("default_locale")
    val defaultLocale: String? = null,
)

@Serializable
data class ShellAuthMe(
    val user: UserProfile,
    val org: OrgSummary? = null,
    @SerialName("auth_method")
    val authMethod: AuthMethod = AuthMethod.BEARER,
    @SerialName("session_id")
    val sessionId: String? = null,
    @SerialName("has_password")
    val hasPassword: Boolean = false,
    @SerialName("must_change_password")
    val mustChangePassword: Boolean = false,
    val scopes: List<String> = emptyList(),
)

@Serializable
data class OsLayoutBaseRef(
    @SerialName("org_mode")
    val orgMode: String? = null,
    @SerialName("fitout_slug")
    val fitoutSlug: String? = null,
    @SerialName("fitout_version")
    val fitoutVersion: String? = null,
    @SerialName("preset_id")
    val presetId: String? = null,
)

@Serializable
data class OsLayoutItem(
    val id: String = "",
    val kind: String = "app",
    @SerialName("app_id")
    val appId: String? = null,
    @SerialName("widget_id")
    val widgetId: String? = null,
    val title: String? = null,
    val size: String? = null,
    val children: List<OsLayoutItem> = emptyList(),
)

@Serializable
data class OsLayoutPage(
    val id: String = "",
    val name: String = "",
    val items: List<OsLayoutItem> = emptyList(),
)

@Serializable
data class OsLayoutHome(
    val pages: List<OsLayoutPage> = emptyList(),
    @SerialName("deleted_ids")
    val deletedIds: List<String> = emptyList(),
)

@Serializable
data class OsLayoutAppOpenPref(
    @SerialName("show_on_home")
    val showOnHome: Boolean? = null,
    @SerialName("open_mode")
    val openMode: String? = null,
)

@Serializable
data class OsLayoutShellPrefs(
    @SerialName("pinned_apps")
    val pinnedApps: List<String> = emptyList(),
    @SerialName("hidden_dock_keys")
    val hiddenDockKeys: List<String> = emptyList(),
    @SerialName("app_open_prefs")
    val appOpenPrefs: Map<String, OsLayoutAppOpenPref> = emptyMap(),
)

/**
 * Cross-platform `fdbase.os_layout/v2` envelope embedded in `GET /api/v1/shell/bootstrap`
 * and `GET /api/v1/shell/os-layout`. Strictly ignores desktop-only `stage_patch` and wallpaper images.
 */
@Serializable
data class OsLayoutEnvelope(
    @SerialName("schema_version")
    val schemaVersion: String = SCHEMA_VERSION,
    val exists: Boolean = false,
    val revision: Int = 0,
    @SerialName("updated_at")
    val updatedAt: String? = null,
    @SerialName("updated_by_device")
    val updatedByDevice: String? = null,
    @SerialName("base_ref")
    val baseRef: OsLayoutBaseRef? = null,
    val home: OsLayoutHome? = null,
    @SerialName("shell_prefs")
    val shellPrefs: OsLayoutShellPrefs? = null,
    @SerialName("deleted_ids")
    val deletedIds: List<String> = emptyList(),
) {
    fun allDeletedIds(): Set<String> = buildSet {
        addAll(deletedIds)
        home?.deletedIds?.let(::addAll)
    }

    /**
     * Ordered app identifiers for prioritizing mobile Hub entries:
     * starts with `shell_prefs.pinned_apps`, followed by app items from `home.pages` (including folders),
     * excluding tombstoned `deleted_ids`.
     */
    fun orderedPinnedAppIds(): List<String> {
        val tombstones = allDeletedIds()
        val seen = linkedSetOf<String>()

        fun addIfValid(raw: String?) {
            val norm = raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return
            if (norm !in tombstones) {
                seen.add(norm)
            }
        }

        shellPrefs?.pinnedApps.orEmpty().forEach(::addIfValid)
        home?.pages.orEmpty()
            .filterNot { it.id in tombstones }
            .forEach { page ->
                page.items
                    .filterNot { it.id in tombstones }
                    .forEach { item ->
                        when (item.kind) {
                            "app" -> addIfValid(item.appId)
                            "folder" -> item.children
                                .filterNot { it.id in tombstones }
                                .filter { it.kind == "app" }
                                .forEach { child -> addIfValid(child.appId) }
                        }
                    }
            }
        return seen.toList()
    }

    companion object {
        const val SCHEMA_VERSION: String = "fdbase.os_layout/v2"
    }
}

@Serializable
data class OsLayoutChangedEvent(
    @SerialName("user_id")
    val userId: String? = null,
    val revision: Int = 0,
    @SerialName("updated_by_device")
    val updatedByDevice: String? = null,
) {
    companion object {
        private val lenientJson = kotlinx.serialization.json.Json {
            ignoreUnknownKeys = true
            coerceInputValues = true
        }

        fun parseOrNull(frame: SseFrame): OsLayoutChangedEvent? {
            val eventName = frame.event.trim().lowercase()
            val trimmedData = frame.data.trim()
            if (eventName == "os_layout_changed") {
                if (trimmedData.isEmpty()) return OsLayoutChangedEvent(revision = 0)
                return runCatching {
                    lenientJson.decodeFromString<OsLayoutChangedEvent>(trimmedData)
                }.getOrDefault(OsLayoutChangedEvent(revision = 0))
            }
            if (trimmedData.startsWith("{")) {
                val obj = runCatching {
                    lenientJson.parseToJsonElement(trimmedData) as? kotlinx.serialization.json.JsonObject
                }.getOrNull() ?: return null
                val kind = (obj["type"] as? kotlinx.serialization.json.JsonPrimitive)?.content
                    ?: (obj["event"] as? kotlinx.serialization.json.JsonPrimitive)?.content
                if (kind?.trim()?.equals("os_layout_changed", ignoreCase = true) == true) {
                    return runCatching {
                        lenientJson.decodeFromString<OsLayoutChangedEvent>(trimmedData)
                    }.getOrDefault(OsLayoutChangedEvent(revision = 0))
                }
            }
            return null
        }
    }
}

@Serializable
data class ShellBootstrap(
    val setup: ShellSetupStatus = ShellSetupStatus(),
    val brand: BrandConfig = BrandConfig(),
    val me: ShellAuthMe? = null,
    val spaces: List<SpaceSummary> = emptyList(),
    @SerialName("pending_approvals_count")
    val pendingApprovalsCount: Int = 0,
    val capabilities: Map<String, Boolean> = emptyMap(),
    val profile: String? = null,
    @SerialName("ui_manifest")
    val uiManifest: UiManifest = UiManifest(),
    @SerialName("os_layout")
    val osLayout: OsLayoutEnvelope? = null,
    @SerialName("os_layout_revision")
    val osLayoutRevision: Int = 0,
)
