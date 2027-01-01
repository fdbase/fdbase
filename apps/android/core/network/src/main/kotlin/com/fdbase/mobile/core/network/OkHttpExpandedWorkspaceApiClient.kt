package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.CalendarBusyInterval
import com.fdbase.mobile.core.model.CalendarFreeBusyResult
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposal
import com.fdbase.mobile.core.model.KbProposalDecisionResult
import com.fdbase.mobile.core.model.KbProposalListResult
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.WorkspaceCalendarEvent
import com.fdbase.mobile.core.model.WorkspaceCalendarInfo
import com.fdbase.mobile.core.model.WorkspaceTableDetail
import com.fdbase.mobile.core.model.WorkspaceTableField
import com.fdbase.mobile.core.model.WorkspaceTableRecord
import com.fdbase.mobile.core.model.WorkspaceTableRecordQueryResult
import com.fdbase.mobile.core.model.WorkspaceTableSummary
import com.fdbase.mobile.core.model.WorkspaceTableView
import com.fdbase.mobile.core.security.CredentialVault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * OkHttp 5 implementation of [ExpandedWorkspaceApiClient] reusing origin-bucketed OkHttpClient,
 * SPKI pinning, single-flight HTTP 401 refresh gate, and fail-closed `sanitizePathSegment`.
 */
class OkHttpExpandedWorkspaceApiClient(
    private val httpClient: OkHttpClient,
    private val credentialVault: CredentialVault,
    private val json: Json = FdbNetworkJson.instance,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val errorLocale: ErrorLocale = ErrorLocale.ZH,
    private val unauthorizedHandler: UnauthorizedHandler = UnauthorizedHandler { false },
) : ExpandedWorkspaceApiClient {

    constructor(
        httpClient: OkHttpClient,
        credentialVault: CredentialVault,
        dispatchers: AppDispatchers,
        json: Json = FdbNetworkJson.instance,
        errorLocale: ErrorLocale = ErrorLocale.ZH,
        unauthorizedHandler: UnauthorizedHandler = UnauthorizedHandler { false },
    ) : this(
        httpClient = httpClient,
        credentialVault = credentialVault,
        json = json,
        ioDispatcher = dispatchers.io,
        errorLocale = errorLocale,
        unauthorizedHandler = unauthorizedHandler,
    )

    private val authLocks = ConcurrentHashMap<String, SingleFlightAuthGate>()

    // =========================================================================
    // 1. Knowledge Base (`/api/v1/kb/*` with top-level `space_id`)
    // =========================================================================

    override suspend fun fetchKbHealth(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<KbHealthOverview> {
        val cleanSpaceId = sanitizeOrFail(spaceSlug, "space_id") ?: return validationError("Invalid space_id")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "kb", "documents"),
            method = "GET",
            queryParams = mapOf("space_id" to cleanSpaceId),
            parser = { body, _ -> decodeKbHealthOverview(body, cleanSpaceId) },
        )
    }

    override suspend fun listKbTaxonomy(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<KbTaxonomyTerm>> {
        val cleanSpaceId = sanitizeOrFail(spaceSlug, "space_id") ?: return validationError("Invalid space_id")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "kb", "folders"),
            method = "GET",
            queryParams = mapOf("space_id" to cleanSpaceId),
            parser = { body, _ -> decodeKbTaxonomyTerms(body, cleanSpaceId) },
        )
    }

    override suspend fun searchKb(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        query: String,
        limit: Int,
    ): AppResult<List<KbSearchHit>> {
        val cleanSpaceId = sanitizeOrFail(spaceSlug, "space_id") ?: return validationError("Invalid space_id")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "kb", "search"),
            method = "GET",
            queryParams = mapOf(
                "q" to query.trim(),
                "space_id" to cleanSpaceId,
                "limit" to limit.coerceIn(1, 50).toString(),
            ),
            parser = { body, _ -> decodeKbSearchHits(body, cleanSpaceId) },
        )
    }

    override suspend fun listKbProposals(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        status: String?,
        limit: Int,
    ): AppResult<KbProposalListResult> {
        val cleanSpaceId = sanitizeOrFail(spaceSlug, "space_id") ?: return validationError("Invalid space_id")
        val params = buildMap {
            put("space_id", cleanSpaceId)
            status?.trim()?.takeIf { it.isNotEmpty() }?.let { put("status", it) }
            put("limit", limit.coerceIn(1, 100).toString())
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals"),
            method = "GET",
            queryParams = params,
            parser = { body, _ -> decodeKbProposalList(body, cleanSpaceId) },
        )
    }

    override suspend fun decideKbProposal(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        proposalId: String,
        decision: String,
        note: String?,
    ): AppResult<KbProposalDecisionResult> {
        if (sanitizeOrFail(spaceSlug, "space_id") == null) return validationError("Invalid space_id")
        val cleanId = sanitizeOrFail(proposalId, "proposal_id") ?: return validationError("Invalid proposal_id")
        val normalizedDecision = when (decision.trim().lowercase()) {
            "approve", "approved" -> "approve"
            "reject", "rejected" -> "reject"
            else -> return validationError("Invalid proposal decision")
        }
        val payload = KbDecideProposalRequestDto(
            decision = normalizedDecision,
            note = note?.trim()?.takeIf { it.isNotEmpty() },
        )
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals", cleanId, "decide"),
            method = "POST",
            bodyJson = json.encodeToString(KbDecideProposalRequestDto.serializer(), payload),
            parser = { body, _ ->
                if (body.isBlank()) {
                    KbProposalDecisionResult(applied = true)
                } else {
                    decodeKbProposalDecision(body)
                }
            },
        )
    }

    // =========================================================================
    // 2. Tables (`/api/v1/tables?space_id=...` & `/api/v1/tables/{id}/records`)
    // =========================================================================

    override suspend fun listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String,
    ): AppResult<List<WorkspaceTableSummary>> {
        val cleanSpaceId = sanitizeOrFail(spaceSlug, "space_id") ?: return validationError("Invalid space_id")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "tables"),
            method = "GET",
            queryParams = mapOf("space_id" to cleanSpaceId),
            parser = { body, _ -> decodeListFromKey(body, WorkspaceTableSummary.serializer(), "items") },
        )
    }

    override suspend fun getTableDetail(
        endpoint: ServerEndpoint,
        tableId: String,
    ): AppResult<WorkspaceTableDetail> {
        val cleanId = sanitizeOrFail(tableId, "table_id") ?: return validationError("Invalid table_id")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "tables", cleanId),
            method = "GET",
            parser = { body, _ -> decodeTableDetail(body) },
        )
    }

    override suspend fun queryTableRecords(
        endpoint: ServerEndpoint,
        tableId: String,
        search: String?,
        limit: Int,
        offset: Int,
    ): AppResult<WorkspaceTableRecordQueryResult> {
        val cleanId = sanitizeOrFail(tableId, "table_id") ?: return validationError("Invalid table_id")
        val params = buildMap {
            search?.trim()?.takeIf { it.isNotEmpty() }?.let { put("q", it) }
            put("limit", limit.coerceIn(1, 200).toString())
            put("offset", offset.coerceAtLeast(0).toString())
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "tables", cleanId, "records"),
            method = "GET",
            queryParams = params,
            parser = { body, _ -> decodeTableRecordQueryResult(body) },
        )
    }

    // =========================================================================
    // 3. Native Calendar Core Plugin (`/api/v1/calendar/*` with `space_id`)
    // =========================================================================

    override suspend fun listCalendars(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
    ): AppResult<List<WorkspaceCalendarInfo>> {
        val cleanSpaceId = spaceSlug?.trim()?.takeIf { it.isNotEmpty() }?.let {
            sanitizeOrFail(it, "space_id") ?: return validationError("Invalid space_id")
        }
        val params = buildMap {
            if (cleanSpaceId != null) put("space_id", cleanSpaceId)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "calendar", "calendars"),
            method = "GET",
            queryParams = params,
            pluginUnavailableFallback = ::calendarPluginUnavailableError,
            parser = { body, _ -> decodeCalendars(body) },
        )
    }

    override suspend fun listCalendarEvents(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        startIso: String,
        endIso: String,
        timezone: String,
        limit: Int,
    ): AppResult<List<WorkspaceCalendarEvent>> {
        val cleanSpaceId = spaceSlug?.trim()?.takeIf { it.isNotEmpty() }?.let {
            sanitizeOrFail(it, "space_id") ?: return validationError("Invalid space_id")
        }
        val params = buildMap {
            if (cleanSpaceId != null) put("space_id", cleanSpaceId)
            put("start", startIso.trim())
            put("end", endIso.trim())
            if (timezone.isNotBlank()) put("timezone", timezone)
            put("limit", limit.coerceIn(1, 200).toString())
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "calendar", "events"),
            method = "GET",
            queryParams = params,
            pluginUnavailableFallback = ::calendarPluginUnavailableError,
            parser = { body, _ -> decodeCalendarEvents(body) },
        )
    }

    override suspend fun queryCalendarFreeBusy(
        endpoint: ServerEndpoint,
        calendarIds: List<String>,
        startIso: String,
        endIso: String,
        timezone: String,
    ): AppResult<CalendarFreeBusyResult> {
        val cleanCalId = calendarIds.firstOrNull { it.isNotBlank() }?.trim()?.let {
            sanitizeOrFail(it, "calendar_id") ?: return validationError("Invalid calendar_id")
        }
        val params = buildMap {
            put("start", startIso.trim())
            put("end", endIso.trim())
            if (cleanCalId != null) put("calendar_id", cleanCalId)
            if (timezone.isNotBlank()) put("timezone", timezone)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "calendar", "freebusy"),
            method = "GET",
            queryParams = params,
            pluginUnavailableFallback = ::calendarPluginUnavailableError,
            parser = { body, _ -> decodeFreeBusyResult(body, timezone) },
        )
    }

    // =========================================================================
    // HTTP Execution Core
    // =========================================================================

    private suspend fun <T> executeAuthenticated(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        method: String,
        queryParams: Map<String, String> = emptyMap(),
        bodyJson: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        pluginUnavailableFallback: ((Int) -> HumanError)? = null,
        parser: (String, Response) -> T,
    ): AppResult<T> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(endpoint.baseUrl, pathSegments, queryParams)
            val gate = authLocks.computeIfAbsent(endpoint.serverId) { SingleFlightAuthGate() }
            var attempt = 0
            while (true) {
                val generation = gate.generation.get()
                val request = buildRequest(url, method, bodyJson, endpoint, extraHeaders)
                httpClient.newCall(request).execute().use { response ->
                    val status = response.code
                    if (status == 401 && attempt == 0) {
                        val recovered = gate.handleUnauthorized(generation) {
                            unauthorizedHandler.onUnauthorized(endpoint.serverId)
                        }
                        if (recovered) {
                            attempt++
                            continue
                        }
                    }
                    val bodyText = response.body.string()
                    if (response.isSuccessful) {
                        return@withContext AppResult.Success(parser(bodyText, response))
                    }
                    if ((status == 404 || status == 501) && pluginUnavailableFallback != null) {
                        return@withContext AppResult.Failure(pluginUnavailableFallback(status))
                    }
                    val failure = NetworkErrorMapper.parseHttpFailure(
                        status = status,
                        contentType = response.header("Content-Type"),
                        body = bodyText,
                        json = json,
                    )
                    return@withContext AppResult.Failure(NetworkErrorMapper.toHumanError(failure, errorLocale))
                }
            }
            @Suppress("UNREACHABLE_CODE")
            AppResult.Failure(NetworkErrorMapper.toHumanError(IllegalStateException("Unreachable"), errorLocale))
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            AppResult.Failure(NetworkErrorMapper.toHumanError(t, errorLocale))
        }
    }

    private suspend fun buildRequest(
        url: HttpUrl,
        method: String,
        bodyJson: String?,
        endpoint: ServerEndpoint,
        extraHeaders: Map<String, String>,
    ): Request {
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json, application/problem+json")
            .header("Origin", extractOrigin(url))

        val credentials = credentialVault.readCredentials(endpoint.serverId)
        val bearer = credentials?.bearerToken?.trim()?.takeIf { it.isNotEmpty() }
        val cookie = credentials?.sessionCookie?.trim()?.takeIf { it.isNotEmpty() }
        when {
            bearer != null -> builder.header("Authorization", "Bearer $bearer")
            cookie != null -> builder.header(
                "Cookie",
                if (cookie.contains("=")) cookie else "${OkHttpFdbaseApiClient.SESSION_COOKIE_NAME}=$cookie",
            )
        }
        for ((k, v) in extraHeaders) {
            builder.header(k, v)
        }
        val requestBody = bodyJson?.toRequestBody(JSON_MEDIA_TYPE)
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> if (requestBody != null) builder.delete(requestBody) else builder.delete()
            "POST" -> builder.post(requestBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> builder.put(requestBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
            "PATCH" -> builder.patch(requestBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
            else -> builder.method(method, requestBody)
        }
        return builder.build()
    }

    private fun buildUrl(
        baseUrl: String,
        pathSegments: List<String>,
        queryParams: Map<String, String>,
    ): HttpUrl {
        val parsed = baseUrl.trim().trimEnd('/').toHttpUrlOrNull()
            ?: throw IllegalArgumentException("Invalid base URL")
        val builder = parsed.newBuilder()
        for (segment in pathSegments) {
            builder.addPathSegment(segment)
        }
        for ((key, value) in queryParams) {
            builder.addQueryParameter(key, value)
        }
        return builder.build()
    }

    private fun extractOrigin(url: HttpUrl): String {
        val defaultPort = (url.scheme == "https" && url.port == 443) || (url.scheme == "http" && url.port == 80)
        return if (defaultPort) "${url.scheme}://${url.host}" else "${url.scheme}://${url.host}:${url.port}"
    }

    private fun sanitizeOrFail(raw: String, label: String): String? =
        runCatching { OkHttpFdbaseApiClient.sanitizePathSegment(raw, label) }.getOrNull()

    private fun validationError(title: String): AppResult.Failure =
        AppResult.Failure(
            NetworkErrorMapper.toHumanError(
                ApiProblemException(
                    ProblemError(
                        code = "validation_failed",
                        status = 422,
                        title = title,
                    ),
                ),
                errorLocale,
            ),
        )

    private fun calendarPluginUnavailableError(status: Int): HumanError =
        when (errorLocale) {
            ErrorLocale.ZH -> HumanError(
                title = "当前工作区尚未启用日程扩展",
                message = "管理员在工作区安装并启用日程扩展后，即可在此查看日程与忙闲状态。",
                recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
                diagnostic = "${ExpandedWorkspaceApiClient.CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC}: status=$status",
            )
            ErrorLocale.EN -> HumanError(
                title = "Calendar extension is not enabled",
                message = "Ask your workspace administrator to install and enable the calendar extension.",
                recoveryAction = ErrorRecoveryAction.CONTACT_ADMIN,
                diagnostic = "${ExpandedWorkspaceApiClient.CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC}: status=$status",
            )
        }

    // =========================================================================
    // Defensive JSON Decoders
    // =========================================================================

    private fun <T> decodeListFromKey(
        raw: String,
        serializer: kotlinx.serialization.KSerializer<T>,
        vararg keys: String,
    ): List<T> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> keys.firstNotNullOfOrNull { element[it] as? JsonArray } ?: return emptyList()
            else -> return emptyList()
        }
        return json.decodeFromJsonElement(ListSerializer(serializer), array)
    }

    private fun decodeKbHealthOverview(raw: String, spaceId: String): KbHealthOverview {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return KbHealthOverview(spaceSlug = spaceId)
        val el = json.parseToJsonElement(trimmed)
        if (el is JsonArray) {
            val count = el.size
            return KbHealthOverview(
                spaceSlug = spaceId,
                totalDocs = count,
                publishedDocs = count,
                freshnessRate = if (count > 0) 100 else 0,
            )
        }
        return json.decodeFromJsonElement(KbHealthOverview.serializer(), el)
    }

    private fun decodeKbTaxonomyTerms(raw: String, fallbackSpaceId: String): List<KbTaxonomyTerm> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["items"] ?: element["folders"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapIndexedNotNull { idx, item ->
            val obj = item as? JsonObject ?: return@mapIndexedNotNull null
            val id = obj["id"]?.asStringOrNull() ?: return@mapIndexedNotNull null
            val name = obj["name"]?.asStringOrNull() ?: ""
            KbTaxonomyTerm(
                id = id,
                spaceId = obj["space_id"]?.asStringOrNull() ?: fallbackSpaceId,
                spaceSlug = obj["space_slug"]?.asStringOrNull()
                    ?: obj["space_id"]?.asStringOrNull()
                    ?: fallbackSpaceId,
                slug = obj["slug"]?.asStringOrNull() ?: id,
                name = name,
                description = obj["description"]?.asStringOrNull().orEmpty(),
                parentId = obj["parent_id"]?.asStringOrNull(),
                sortOrder = obj["sort_order"]?.asIntOrNull() ?: idx,
                uri = obj["uri"]?.asStringOrNull().orEmpty(),
                createdAt = obj["created_at"]?.asStringOrNull().orEmpty(),
            )
        }
    }

    private fun decodeKbSearchHits(raw: String, fallbackSpaceId: String): List<KbSearchHit> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["items"] ?: element["hits"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val docObj = obj["document"] as? JsonObject
            if (docObj != null) {
                val docId = docObj["id"]?.asStringOrNull() ?: return@mapNotNull null
                KbSearchHit(
                    chunkId = docId,
                    spaceId = docObj["space_id"]?.asStringOrNull() ?: fallbackSpaceId,
                    sourceProvider = "kb",
                    sourceKind = docObj["kind"]?.asStringOrNull() ?: "markdown",
                    sourceUri = "fdb://${docObj["space_id"]?.asStringOrNull() ?: fallbackSpaceId}/kb/$docId",
                    headingPath = docObj["title"]?.asStringOrNull().orEmpty(),
                    snippet = obj["snippet"]?.asStringOrNull()
                        ?: docObj["excerpt"]?.asStringOrNull()
                        ?: "",
                    score = (obj["rank"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
                        ?: (obj["score"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
                        ?: 0.0,
                )
            } else {
                runCatching { json.decodeFromJsonElement(KbSearchHit.serializer(), obj) }.getOrNull()
            }
        }
    }

    private fun decodeKbProposalList(raw: String, fallbackSpaceId: String): KbProposalListResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return KbProposalListResult(spaceSlug = fallbackSpaceId)
        val el = json.parseToJsonElement(trimmed)
        if (el is JsonObject && el.containsKey("proposals")) {
            return json.decodeFromJsonElement(KbProposalListResult.serializer(), el)
        }
        val array = when (el) {
            is JsonArray -> el
            is JsonObject -> (el["items"] ?: el["approvals"]) as? JsonArray ?: return KbProposalListResult(spaceSlug = fallbackSpaceId)
            else -> return KbProposalListResult(spaceSlug = fallbackSpaceId)
        }
        val proposals = array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val id = obj["id"]?.asStringOrNull() ?: return@mapNotNull null
            KbProposal(
                id = id,
                title = obj["title"]?.asStringOrNull().orEmpty(),
                proposalType = obj["proposal_type"]?.asStringOrNull()
                    ?: obj["action_kind"]?.asStringOrNull()
                    ?: "kb_edit",
                status = obj["status"]?.asStringOrNull() ?: "pending",
                riskLevel = obj["risk_level"]?.asStringOrNull() ?: "l1",
                spaceSlug = obj["space_slug"]?.asStringOrNull()
                    ?: obj["space_id"]?.asStringOrNull()
                    ?: fallbackSpaceId,
                rationale = obj["rationale"]?.asStringOrNull()
                    ?: obj["summary"]?.asStringOrNull()
                    ?: "",
                createdAt = obj["created_at"]?.asStringOrNull().orEmpty(),
                updatedAt = obj["updated_at"]?.asStringOrNull()
                    ?: obj["created_at"]?.asStringOrNull()
                    ?: "",
            )
        }
        return KbProposalListResult(
            spaceSlug = fallbackSpaceId,
            total = proposals.size,
            pendingCount = proposals.count { it.status.equals("pending", ignoreCase = true) },
            proposals = proposals,
        )
    }

    private fun decodeKbProposalDecision(raw: String): KbProposalDecisionResult {
        val obj = json.parseToJsonElement(raw.trim()) as? JsonObject ?: return KbProposalDecisionResult(applied = true)
        if (obj.containsKey("applied")) {
            return json.decodeFromJsonElement(KbProposalDecisionResult.serializer(), obj)
        }
        val status = obj["status"]?.asStringOrNull()
        val id = obj["id"]?.asStringOrNull()
        return KbProposalDecisionResult(
            applied = true,
            conflict = false,
            proposal = id?.let { KbProposal(id = it, status = status ?: "approved") },
        )
    }

    private fun decodeCalendars(raw: String): List<WorkspaceCalendarInfo> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["calendars"] ?: element["items"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val id = obj["id"]?.asStringOrNull() ?: return@mapNotNull null
            WorkspaceCalendarInfo(
                id = id,
                spaceSlug = obj["space_slug"]?.asStringOrNull()
                    ?: obj["space_id"]?.asStringOrNull()
                    ?: "",
                name = obj["name"]?.asStringOrNull().orEmpty(),
                description = obj["description"]?.asStringOrNull().orEmpty(),
                colorToken = obj["color_token"]?.asStringOrNull()
                    ?: obj["color"]?.asStringOrNull()
                    ?: "accent",
                timezone = obj["timezone"]?.asStringOrNull() ?: "UTC",
                visibility = obj["visibility"]?.asStringOrNull() ?: "shared",
                provider = obj["provider"]?.asStringOrNull() ?: "local",
                isReadOnly = obj["is_read_only"]?.asBooleanOrNull() ?: false,
                uri = obj["uri"]?.asStringOrNull().orEmpty(),
            )
        }
    }

    private fun decodeCalendarEvents(raw: String): List<WorkspaceCalendarEvent> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["events"] ?: element["items"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            if (obj.containsKey("start_utc")) {
                return@mapNotNull runCatching {
                    json.decodeFromJsonElement(WorkspaceCalendarEvent.serializer(), obj)
                }.getOrNull()
            }
            val id = obj["id"]?.asStringOrNull()
                ?: obj["event_id"]?.asStringOrNull()
                ?: return@mapNotNull null
            val startsAt = obj["starts_at"]?.asStringOrNull().orEmpty()
            val endsAt = obj["ends_at"]?.asStringOrNull().orEmpty()
            WorkspaceCalendarEvent(
                id = id,
                occurrenceId = obj["occurrence_id"]?.asStringOrNull() ?: "${id}_$startsAt",
                eventId = obj["event_id"]?.asStringOrNull() ?: id,
                calendarId = obj["calendar_id"]?.asStringOrNull().orEmpty(),
                calendarName = obj["calendar_name"]?.asStringOrNull().orEmpty(),
                colorToken = obj["color_token"]?.asStringOrNull() ?: "accent",
                spaceSlug = obj["space_slug"]?.asStringOrNull()
                    ?: obj["space_id"]?.asStringOrNull()
                    ?: "",
                title = obj["title"]?.asStringOrNull().orEmpty(),
                description = obj["description"]?.asStringOrNull().orEmpty(),
                location = obj["location"]?.asStringOrNull().orEmpty(),
                startUtc = startsAt,
                endUtc = endsAt,
                startLocal = startsAt,
                endLocal = endsAt,
                startTz = obj["timezone"]?.asStringOrNull() ?: "UTC",
                isAllDay = obj["all_day"]?.asBooleanOrNull() ?: obj["is_all_day"]?.asBooleanOrNull() ?: false,
                isRecurring = obj["is_recurring"]?.asBooleanOrNull() ?: !obj["rrule"]?.asStringOrNull().isNullOrBlank(),
                status = obj["status"]?.asStringOrNull() ?: "confirmed",
            )
        }
    }

    private fun decodeTableDetail(raw: String): WorkspaceTableDetail {
        val obj = json.parseToJsonElement(raw.trim()) as? JsonObject
            ?: throw IllegalStateException("Invalid table detail payload")
        val tableObj = obj["table"] as? JsonObject ?: obj
        val table = json.decodeFromJsonElement(WorkspaceTableSummary.serializer(), tableObj)
        val fields = (obj["fields"] as? JsonArray)?.mapNotNull { el ->
            val fObj = el as? JsonObject ?: return@mapNotNull null
            val id = fObj["id"]?.asStringOrNull() ?: return@mapNotNull null
            WorkspaceTableField(
                id = id,
                tableId = fObj["table_id"]?.asStringOrNull() ?: table.id,
                fieldKey = fObj["field_key"]?.asStringOrNull()
                    ?: fObj["key"]?.asStringOrNull()
                    ?: "",
                name = fObj["name"]?.asStringOrNull().orEmpty(),
                type = fObj["type"]?.asStringOrNull()
                    ?: fObj["field_type"]?.asStringOrNull()
                    ?: "text",
                position = fObj["position"]?.asIntOrNull() ?: 0,
                indexed = fObj["indexed"]?.asBooleanOrNull() ?: false,
                sensitive = fObj["sensitive"]?.asBooleanOrNull() ?: false,
            )
        }.orEmpty().sortedBy { it.position }
        val views = (obj["views"] as? JsonArray)?.let {
            json.decodeFromJsonElement(ListSerializer(WorkspaceTableView.serializer()), it)
        }.orEmpty().sortedBy { it.position }
        return WorkspaceTableDetail(table = table, fields = fields, views = views)
    }

    private fun decodeTableRecordQueryResult(raw: String): WorkspaceTableRecordQueryResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return WorkspaceTableRecordQueryResult()
        val element = json.parseToJsonElement(trimmed)
        val obj = element as? JsonObject
        val fields = (obj?.get("fields") as? JsonArray)?.let {
            json.decodeFromJsonElement(ListSerializer(WorkspaceTableField.serializer()), it)
        }.orEmpty().sortedBy { it.position }
        val recordsArray = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["records"] ?: element["items"]) as? JsonArray
            else -> null
        }
        val items = recordsArray?.mapNotNull { item ->
            val recObj = item as? JsonObject ?: return@mapNotNull null
            val id = recObj["id"]?.asStringOrNull() ?: return@mapNotNull null
            WorkspaceTableRecord(
                id = id,
                tableId = recObj["table_id"]?.asStringOrNull().orEmpty(),
                spaceId = recObj["space_id"]?.asStringOrNull().orEmpty(),
                autoNumber = recObj["auto_number"]?.asLongOrNull() ?: 0L,
                cells = flattenJsonObject(recObj["data"] as? JsonObject),
                computed = flattenJsonObject(recObj["computed"] as? JsonObject),
                locked = recObj["locked"]?.asBooleanOrNull() ?: false,
                updatedAt = recObj["updated_at"]?.asStringOrNull().orEmpty(),
                updatedBy = recObj["updated_by"]?.asStringOrNull(),
            )
        }.orEmpty()
        return WorkspaceTableRecordQueryResult(
            fields = fields,
            items = items,
            nextCursor = obj?.get("next_cursor")?.asStringOrNull()?.takeIf { it.isNotBlank() },
            total = obj?.get("total")?.asIntOrNull() ?: items.size,
        )
    }

    private fun decodeFreeBusyResult(raw: String, fallbackTimezone: String): CalendarFreeBusyResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return CalendarFreeBusyResult()
        val obj = json.parseToJsonElement(trimmed) as? JsonObject ?: return CalendarFreeBusyResult()
        if (obj.containsKey("merged_busy") || !obj.containsKey("occurrences")) {
            return json.decodeFromJsonElement(CalendarFreeBusyResult.serializer(), obj)
        }
        val occurrences = (obj["occurrences"] as? JsonArray).orEmpty()
        val byCal = linkedMapOf<String, MutableList<CalendarBusyInterval>>()
        val merged = mutableListOf<CalendarBusyInterval>()
        for (item in occurrences) {
            val occ = item as? JsonObject ?: continue
            val startUtc = occ["starts_at"]?.asStringOrNull() ?: continue
            val endUtc = occ["ends_at"]?.asStringOrNull() ?: continue
            val interval = CalendarBusyInterval(startUtc = startUtc, endUtc = endUtc)
            merged.add(interval)
            val calId = occ["calendar_id"]?.asStringOrNull().orEmpty()
            if (calId.isNotEmpty()) {
                byCal.getOrPut(calId) { mutableListOf() }.add(interval)
            }
        }
        return CalendarFreeBusyResult(
            start = obj["range_start"]?.asStringOrNull() ?: obj["start"]?.asStringOrNull().orEmpty(),
            end = obj["range_end"]?.asStringOrNull() ?: obj["end"]?.asStringOrNull().orEmpty(),
            timezone = obj["timezone"]?.asStringOrNull() ?: fallbackTimezone.ifBlank { "UTC" },
            calendars = byCal,
            mergedBusy = merged,
        )
    }

    private fun flattenJsonObject(obj: JsonObject?): Map<String, String> {
        if (obj == null) return emptyMap()
        return buildMap {
            for ((k, v) in obj) {
                val rendered = when (v) {
                    is JsonPrimitive -> v.contentOrNull.orEmpty()
                    is JsonArray -> v.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.joinToString(", ")
                    is JsonObject -> v.toString()
                }
                if (rendered.isNotBlank()) {
                    put(k, rendered)
                }
            }
        }
    }

    private fun JsonElement.asStringOrNull(): String? = (this as? JsonPrimitive)?.contentOrNull
    private fun JsonElement.asBooleanOrNull(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
    private fun JsonElement.asIntOrNull(): Int? = (this as? JsonPrimitive)?.intOrNull
    private fun JsonElement.asLongOrNull(): Long? = (this as? JsonPrimitive)?.longOrNull

    private class SingleFlightAuthGate {
        private val mutex = Mutex()
        val generation = AtomicLong(0L)
        @Volatile
        private var lastResult: Boolean = false

        suspend fun handleUnauthorized(
            seenGeneration: Long,
            action: suspend () -> Boolean,
        ): Boolean = mutex.withLock {
            if (generation.get() != seenGeneration) {
                return@withLock lastResult
            }
            val result = action()
            lastResult = result
            generation.incrementAndGet()
            result
        }
    }

    @Serializable
    private data class KbDecideProposalRequestDto(
        val decision: String,
        val note: String? = null,
    )

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
