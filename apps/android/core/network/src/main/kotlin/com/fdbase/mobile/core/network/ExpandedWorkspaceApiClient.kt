package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectQueryResult
import com.fdbase.mobile.core.model.OntologySchemaSummary
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary

/**
 * Typed REST client contract for the 4 expanded workspace domains:
 * Knowledge Base (KB), Multi-dimensional Tables, Workspace Calendar & Free-Busy, and Ontology.
 */
interface ExpandedWorkspaceApiClient {

    // --- Knowledge Base (/api/v1/spaces/{slug}/kb/*) ---

    suspend fun fetchKbHealth(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<KbHealthOverview>

    suspend fun listKbTaxonomy(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<KbTaxonomyTerm>>

    suspend fun searchKb(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        query: String,
        limit: Int = 20,
    ): AppResult<List<KbSearchHit>>

    suspend fun listKbProposals(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        status: String? = "pending",
        limit: Int = 30,
    ): AppResult<KbProposalListResult>

    suspend fun decideKbProposal(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        proposalId: String,
        decision: String,
        note: String? = null,
    ): AppResult<KbProposalDecisionResult>

    // --- Tables (/api/v1/spaces/{slug}/tables & /api/v1/tables/{id}/*) ---

    suspend fun listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<WorkspaceTableSummary>>

    suspend fun getTableDetail(
        endpoint: ServerEndpoint,
        tableId: String,
    ): AppResult<WorkspaceTableDetail>

    suspend fun queryTableRecords(
        endpoint: ServerEndpoint,
        tableId: String,
        search: String? = null,
        limit: Int = 50,
        offset: Int = 0,
    ): AppResult<WorkspaceTableRecordQueryResult>

    // --- Workspace Calendar (/api/v1/ext/routes/workspace-calendar/*) ---

    suspend fun listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String? = null,
    ): AppResult<List<WorkspaceCalendarInfo>>

    suspend fun listCalendarEvents(
        endpoint: ServerEndpoint,
        spaceSlug: String? = null,
        startIso: String,
        endIso: String,
        timezone: String = "UTC",
        limit: Int = 100,
    ): AppResult<List<WorkspaceCalendarEvent>>

    suspend fun queryCalendarFreeBusy(
        endpoint: ServerEndpoint,
        calendarIds: List<String> = emptyList(),
        startIso: String,
        endIso: String,
        timezone: String = "UTC",
    ): AppResult<CalendarFreeBusyResult>

    // --- Ontology (/api/v1/ontology/spaces/{slug}/*) ---

    suspend fun listOntologySchemas(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<OntologySchemaSummary>>

    suspend fun queryOntologyObjects(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        limit: Int = 50,
        offset: Int = 0,
    ): AppResult<OntologyObjectQueryResult>

    suspend fun getOntologyObject(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        objectType: String,
        objectId: String,
    ): AppResult<OntologyObjectInstance>

    suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        parameters: Map<String, String> = emptyMap(),
        dryRun: Boolean = false,
        idempotencyKey: String? = null,
    ): AppResult<OntologyActionOutcome>

    companion object {
        const val CALENDAR_PLUGIN_SLUG = "workspace-calendar"
        const val CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC = "calendar_plugin_unavailable"
    }
}
