package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

// =============================================================================
// 1. Knowledge Base (KB) — /api/v1/spaces/{slug}/kb/*
// =============================================================================

@Serializable
data class KbAttentionDoc(
    @SerialName("file_id")
    val fileId: String = "",
    @SerialName("rel_path")
    val relPath: String = "",
    val name: String = "",
    @SerialName("lifecycle_status")
    val lifecycleStatus: String = "",
    @SerialName("review_state")
    val reviewState: String = "",
    @SerialName("authority_tier")
    val authorityTier: String = "",
    @SerialName("owner_id")
    val ownerId: String? = null,
    @SerialName("next_review_at")
    val nextReviewAt: String? = null,
    @SerialName("updated_at")
    val updatedAt: String = "",
)

@Serializable
data class KbSecurityAlert(
    @SerialName("file_id")
    val fileId: String = "",
    @SerialName("rel_path")
    val relPath: String = "",
    val name: String = "",
    val reason: String = "",
    @SerialName("updated_at")
    val updatedAt: String = "",
)

@Serializable
data class KbHealthOverview(
    @SerialName("space_slug")
    val spaceSlug: String = "",
    @SerialName("total_docs")
    val totalDocs: Int = 0,
    @SerialName("published_docs")
    val publishedDocs: Int = 0,
    @SerialName("in_review_docs")
    val inReviewDocs: Int = 0,
    @SerialName("draft_docs")
    val draftDocs: Int = 0,
    @SerialName("deprecated_docs")
    val deprecatedDocs: Int = 0,
    @SerialName("freshness_rate")
    val freshnessRate: Int = 0,
    @SerialName("review_due_count")
    val reviewDueCount: Int = 0,
    @SerialName("review_overdue_count")
    val reviewOverdueCount: Int = 0,
    @SerialName("open_gaps_count")
    val openGapsCount: Int = 0,
    @SerialName("pending_proposals_count")
    val pendingProposalsCount: Int = 0,
    @SerialName("security_alerts_count")
    val securityAlertsCount: Int = 0,
    @SerialName("attention_docs")
    val attentionDocs: List<KbAttentionDoc> = emptyList(),
    @SerialName("security_alerts")
    val securityAlerts: List<KbSecurityAlert> = emptyList(),
)

@Serializable
data class KbTaxonomyTerm(
    val id: String,
    @SerialName("space_id")
    val spaceId: String = "",
    @SerialName("space_slug")
    val spaceSlug: String = "",
    val slug: String = "",
    val name: String = "",
    val description: String = "",
    @SerialName("parent_id")
    val parentId: String? = null,
    @SerialName("sort_order")
    val sortOrder: Int = 0,
    val uri: String = "",
    @SerialName("created_at")
    val createdAt: String = "",
)

@Serializable
data class KbSearchHit(
    @SerialName("chunk_id")
    val chunkId: String,
    @SerialName("space_id")
    val spaceId: String = "",
    @SerialName("source_provider")
    val sourceProvider: String = "",
    @SerialName("source_kind")
    val sourceKind: String = "",
    @SerialName("source_uri")
    val sourceUri: String = "",
    @SerialName("source_rev")
    val sourceRev: String = "",
    @SerialName("chunk_index")
    val chunkIndex: Int = 0,
    @SerialName("heading_path")
    val headingPath: String = "",
    val snippet: String = "",
    val score: Double = 0.0,
)

@Serializable
data class KbProposal(
    val id: String,
    val title: String = "",
    @SerialName("proposal_type")
    val proposalType: String = "",
    val status: String = "pending",
    @SerialName("risk_level")
    val riskLevel: String = "l1",
    @SerialName("space_slug")
    val spaceSlug: String = "",
    @SerialName("target_file_id")
    val targetFileId: String? = null,
    @SerialName("target_rel_path")
    val targetRelPath: String = "",
    val rationale: String = "",
    @SerialName("proposed_content")
    val proposedContent: String = "",
    @SerialName("unified_diff")
    val unifiedDiff: String = "",
    @SerialName("summary_points")
    val summaryPoints: List<String> = emptyList(),
    @SerialName("confidence_score")
    val confidenceScore: Double = 0.0,
    @SerialName("created_by_agent")
    val createdByAgent: String? = null,
    @SerialName("conflict_reason")
    val conflictReason: String? = null,
    @SerialName("created_at")
    val createdAt: String = "",
    @SerialName("updated_at")
    val updatedAt: String = "",
)

@Serializable
data class KbProposalListResult(
    @SerialName("space_slug")
    val spaceSlug: String = "",
    val total: Int = 0,
    @SerialName("pending_count")
    val pendingCount: Int = 0,
    @SerialName("quarantined_count")
    val quarantinedCount: Int = 0,
    val proposals: List<KbProposal> = emptyList(),
)

@Serializable
data class KbProposalDecisionResult(
    val applied: Boolean = false,
    val conflict: Boolean = false,
    val proposal: KbProposal? = null,
)

// =============================================================================
// 2. Tables — /api/v1/spaces/{slug}/tables & /api/v1/tables/{id}/*
// =============================================================================

@Serializable
data class WorkspaceTableSummary(
    val id: String,
    @SerialName("org_id")
    val orgId: String = "",
    @SerialName("space_id")
    val spaceId: String = "",
    val slug: String = "",
    val name: String = "",
    val description: String = "",
    @SerialName("primary_field_id")
    val primaryFieldId: String? = null,
    @SerialName("backing_mode")
    val backingMode: String = "",
    @SerialName("storage_tier")
    val storageTier: String = "",
    @SerialName("readonly_view_enabled")
    val readonlyViewEnabled: Boolean = false,
    @SerialName("updated_at")
    val updatedAt: String = "",
)

@Serializable
data class WorkspaceTableField(
    val id: String,
    @SerialName("table_id")
    val tableId: String = "",
    @SerialName("field_key")
    val fieldKey: String = "",
    val name: String = "",
    val type: String = "text",
    val position: Int = 0,
    val indexed: Boolean = false,
    val sensitive: Boolean = false,
) {
    val isNumeric: Boolean
        get() = type.lowercase() in NUMERIC_FIELD_TYPES

    companion object {
        private val NUMERIC_FIELD_TYPES = setOf(
            "number", "integer", "int", "float", "double", "decimal",
            "currency", "percent", "rating", "duration", "auto_number", "count",
        )
    }
}

@Serializable
data class WorkspaceTableView(
    val id: String,
    @SerialName("table_id")
    val tableId: String = "",
    val name: String = "",
    val kind: String = "grid",
    val position: Int = 0,
)

@Serializable
data class WorkspaceTableDetail(
    val table: WorkspaceTableSummary,
    val fields: List<WorkspaceTableField> = emptyList(),
    val views: List<WorkspaceTableView> = emptyList(),
)

@Serializable
data class WorkspaceTableRecord(
    val id: String,
    @SerialName("table_id")
    val tableId: String = "",
    @SerialName("space_id")
    val spaceId: String = "",
    @SerialName("auto_number")
    val autoNumber: Long = 0L,
    val cells: Map<String, String> = emptyMap(),
    val computed: Map<String, String> = emptyMap(),
    val locked: Boolean = false,
    @SerialName("updated_at")
    val updatedAt: String = "",
    @SerialName("updated_by")
    val updatedBy: String? = null,
) {
    fun valueFor(field: WorkspaceTableField): String =
        cells[field.fieldKey]
            ?: cells[field.id]
            ?: computed[field.fieldKey]
            ?: computed[field.id]
            ?: ""
}

@Serializable
data class WorkspaceTableRecordQueryResult(
    val fields: List<WorkspaceTableField> = emptyList(),
    val items: List<WorkspaceTableRecord> = emptyList(),
    @SerialName("next_cursor")
    val nextCursor: String? = null,
    val total: Int = 0,
)

// =============================================================================
// 3. Calendar & Free-Busy — /api/v1/ext/routes/workspace-calendar/*
// =============================================================================

@Serializable
data class WorkspaceCalendarInfo(
    val id: String,
    @SerialName("space_slug")
    val spaceSlug: String = "",
    val name: String = "",
    val description: String = "",
    @SerialName("color_token")
    val colorToken: String = "accent",
    val timezone: String = "UTC",
    val visibility: String = "shared",
    val provider: String = "local",
    @SerialName("is_read_only")
    val isReadOnly: Boolean = false,
    val uri: String = "",
)

@Serializable
data class CalendarEventAttendee(
    val email: String = "",
    val name: String = "",
    val status: String = "needs-action",
    val role: String = "req-participant",
    @SerialName("is_external")
    val isExternal: Boolean = false,
)

@Serializable
data class WorkspaceCalendarEvent(
    val id: String,
    @SerialName("occurrence_id")
    val occurrenceId: String = "",
    @SerialName("event_id")
    val eventId: String = "",
    @SerialName("calendar_id")
    val calendarId: String = "",
    @SerialName("calendar_name")
    val calendarName: String = "",
    @SerialName("color_token")
    val colorToken: String = "accent",
    @SerialName("space_slug")
    val spaceSlug: String = "",
    val title: String = "",
    val description: String = "",
    val location: String = "",
    @SerialName("conference_url")
    val conferenceUrl: String = "",
    @SerialName("start_utc")
    val startUtc: String = "",
    @SerialName("end_utc")
    val endUtc: String = "",
    @SerialName("start_local")
    val startLocal: String = "",
    @SerialName("end_local")
    val endLocal: String = "",
    @SerialName("start_tz")
    val startTz: String = "UTC",
    @SerialName("is_all_day")
    val isAllDay: Boolean = false,
    @SerialName("is_recurring")
    val isRecurring: Boolean = false,
    val status: String = "confirmed",
    val transparency: String = "opaque",
    @SerialName("trust_level")
    val trustLevel: String = "internal",
    val attendees: List<CalendarEventAttendee> = emptyList(),
    val uri: String = "",
) {
    val stableKey: String
        get() = occurrenceId.ifBlank { "${id}_${startUtc}" }

    val dateKey: String
        get() = (startLocal.ifBlank { startUtc }).take(10).ifBlank { "未定日期" }
}

@Serializable
data class CalendarBusyInterval(
    @SerialName("start_utc")
    val startUtc: String,
    @SerialName("end_utc")
    val endUtc: String,
)

@Serializable
data class CalendarFreeBusyResult(
    val start: String = "",
    val end: String = "",
    val timezone: String = "UTC",
    val calendars: Map<String, List<CalendarBusyInterval>> = emptyMap(),
    @SerialName("merged_busy")
    val mergedBusy: List<CalendarBusyInterval> = emptyList(),
)

// =============================================================================
// 4. Ontology — /api/v1/ontology/spaces/{slug}/*
// =============================================================================

@Serializable
data class OntologyPropertyDef(
    val name: String,
    val type: String = "string",
    val description: String = "",
    val required: Boolean = false,
)

@Serializable
data class OntologyObjectTypeDef(
    val name: String,
    @SerialName("display_name")
    val displayName: String = "",
    val description: String = "",
    @SerialName("primary_key")
    val primaryKey: String = "id",
    val properties: List<OntologyPropertyDef> = emptyList(),
)

@Serializable
data class OntologyActionParamDef(
    val name: String,
    val type: String = "string",
    val description: String = "",
    val required: Boolean = false,
    @SerialName("default_value")
    val defaultValue: String? = null,
)

@Serializable
data class OntologyActionTypeDef(
    val name: String,
    @SerialName("display_name")
    val displayName: String = "",
    val description: String = "",
    @SerialName("risk_level")
    val riskLevel: String = "l1",
    @SerialName("target_object_type")
    val targetObjectType: String? = null,
    val parameters: List<OntologyActionParamDef> = emptyList(),
) {
    val isHighRisk: Boolean
        get() = riskLevel.lowercase() in setOf("l2", "l3", "high", "critical")
}

@Serializable
data class OntologyLinkTypeDef(
    val name: String,
    @SerialName("from_type")
    val fromType: String = "",
    @SerialName("to_type")
    val toType: String = "",
)

@Serializable
data class OntologySchemaSummary(
    val id: String = "",
    val namespace: String,
    @SerialName("space_slug")
    val spaceSlug: String = "",
    @SerialName("schema_version")
    val schemaVersion: String = "",
    val version: Int = 1,
    val status: String = "active",
    @SerialName("object_types")
    val objectTypes: List<OntologyObjectTypeDef> = emptyList(),
    @SerialName("action_types")
    val actionTypes: List<OntologyActionTypeDef> = emptyList(),
    @SerialName("link_types")
    val linkTypes: List<OntologyLinkTypeDef> = emptyList(),
)

@Serializable
data class OntologyObjectLineage(
    @SerialName("source_system")
    val sourceSystem: String = "",
    @SerialName("source_table")
    val sourceTable: String = "",
    @SerialName("source_pk")
    val sourcePk: String = "",
    @SerialName("synced_at")
    val syncedAt: String = "",
)

@Serializable
data class OntologyObjectInstance(
    val id: String,
    val title: String = "",
    val namespace: String = "",
    @SerialName("object_type")
    val objectType: String = "",
    val uri: String = "",
    @SerialName("ontology_uri")
    val ontologyUri: String = "",
    @SerialName("backing_kind")
    val backingKind: String = "",
    @SerialName("backing_uri")
    val backingUri: String = "",
    val properties: Map<String, String> = emptyMap(),
    val lineage: OntologyObjectLineage? = null,
    @SerialName("updated_at")
    val updatedAt: String = "",
)

@Serializable
data class OntologyObjectQueryResult(
    val namespace: String = "",
    @SerialName("object_type")
    val objectType: String = "",
    @SerialName("ontology_uri")
    val ontologyUri: String = "",
    @SerialName("backing_kind")
    val backingKind: String = "",
    val total: Int = 0,
    @SerialName("has_more")
    val hasMore: Boolean = false,
    val items: List<OntologyObjectInstance> = emptyList(),
)

@Serializable
data class OntologyValidationErrorItem(
    val expr: String = "",
    val message: String = "",
)

@Serializable
data class OntologyStagingDiffItem(
    val index: Int = 0,
    val kind: String = "",
    val operation: String = "",
    @SerialName("object_type")
    val objectType: String = "",
    @SerialName("object_id")
    val objectId: String = "",
    @SerialName("object_uri")
    val objectUri: String = "",
)

@Serializable
data class OntologyActionEffectItem(
    val index: Int = 0,
    val kind: String = "",
    val status: String = "",
    val message: String = "",
    @SerialName("object_uri")
    val objectUri: String = "",
)

@Serializable
data class OntologyActionOutcome(
    @SerialName("execution_id")
    val executionId: String = "",
    @SerialName("action_type")
    val actionType: String = "",
    @SerialName("action_uri")
    val actionUri: String = "",
    val namespace: String = "",
    val status: String = "",
    @SerialName("requires_approval")
    val requiresApproval: Boolean = false,
    @SerialName("approval_id")
    val approvalId: String? = null,
    @SerialName("approver_roles")
    val approverRoles: List<String> = emptyList(),
    val error: String? = null,
    @SerialName("staging_diff")
    val stagingDiff: List<OntologyStagingDiffItem> = emptyList(),
    @SerialName("effects_result")
    val effectsResult: List<OntologyActionEffectItem> = emptyList(),
    @SerialName("validation_errors")
    val validationErrors: List<OntologyValidationErrorItem> = emptyList(),
) {
    val isPendingApproval: Boolean
        get() = requiresApproval ||
            status.equals("pending_approval", ignoreCase = true) ||
            !approvalId.isNullOrBlank()
}
