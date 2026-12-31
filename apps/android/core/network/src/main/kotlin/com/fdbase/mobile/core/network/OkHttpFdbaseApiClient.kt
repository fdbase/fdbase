package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ApprovalTimelineEntry
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ChatMessage
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStep
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DashboardOverview
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.PairCodePreview
import com.fdbase.mobile.core.model.PairCodeRedeemResult
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.ShellAuthMe
import com.fdbase.mobile.core.model.ShellBootstrap
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.WorkspaceCapabilityDiscovery
import com.fdbase.mobile.core.security.CredentialVault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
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
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Callback invoked single-flight when an authenticated request receives HTTP 401.
 *
 * Returning `true` indicates credentials were refreshed in [CredentialVault] and the
 * failed request should be retried once; returning `false` surfaces the 401 failure.
 */
fun interface UnauthorizedHandler {
    suspend fun onUnauthorized(serverId: String): Boolean
}

/**
 * OkHttp 5 + Kotlinx Serialization implementation of [FdbaseApiClient].
 */
class OkHttpFdbaseApiClient(
    private val httpClient: OkHttpClient,
    private val credentialVault: CredentialVault,
    private val json: Json = FdbNetworkJson.instance,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val errorLocale: ErrorLocale = ErrorLocale.ZH,
    private val unauthorizedHandler: UnauthorizedHandler = UnauthorizedHandler { false },
) : FdbaseApiClient {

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

    // --- Discovery & Shell ---

    override suspend fun fetchHealth(baseUrl: String): AppResult<ServerHealthResponse> =
        executeUnauthenticated(
            baseUrl = baseUrl,
            pathSegments = listOf("healthz"),
            method = "GET",
            parser = { body, _ -> decodeJson(ServerHealthResponse.serializer(), body) },
        )

    override suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities> =
        when (val res = fetchCapabilitiesWithEtag(baseUrl, ifNoneMatch = null)) {
            is AppResult.Success -> {
                val value = res.value.value
                if (value != null) {
                    AppResult.Success(value)
                } else {
                    AppResult.Failure(
                        NetworkErrorMapper.toHumanError(
                            UnexpectedHttpStatusException(304, null),
                            errorLocale,
                        ),
                    )
                }
            }
            is AppResult.Failure -> res
        }

    override suspend fun fetchCapabilitiesWithEtag(
        baseUrl: String,
        ifNoneMatch: String?,
    ): AppResult<CachedResponse<ServerCapabilities>> =
        executeConditional(
            endpoint = null,
            baseUrl = baseUrl,
            pathSegments = listOf("api", "v1", "capabilities"),
            ifNoneMatch = ifNoneMatch,
            serializer = ServerCapabilities.serializer(),
        )

    override suspend fun fetchCapabilitiesForSpace(
        endpoint: ServerEndpoint,
        spaceId: String?,
        clientVersion: String?,
    ): AppResult<ServerCapabilities> {
        val cleanSpaceId = spaceId?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            try {
                sanitizePathSegment(raw, "space_id")
            } catch (ex: IllegalArgumentException) {
                return validationFailure("Invalid space_id", ex.message)
            }
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "capabilities"),
            queryParams = buildMap {
                if (cleanSpaceId != null) put("space_id", cleanSpaceId)
            },
            method = "GET",
            extraHeaders = buildMap {
                put("X-Client-Platform", "android")
                clientVersion?.trim()?.takeIf { it.isNotEmpty() }?.let { put("X-Client-Version", it) }
            },
            parser = { body, _ -> decodeJson(ServerCapabilities.serializer(), body) },
        )
    }

    override suspend fun fetchShellBootstrap(
        endpoint: ServerEndpoint,
        ifNoneMatch: String?,
    ): AppResult<CachedResponse<ShellBootstrap>> {
        val primary = executeConditional(
            endpoint = endpoint,
            baseUrl = endpoint.baseUrl,
            pathSegments = listOf("api", "v1", "shell", "bootstrap"),
            ifNoneMatch = ifNoneMatch,
            serializer = ShellBootstrap.serializer(),
            returnRawStatusOnError = true,
        )
        return when (primary) {
            is RawConditionalOutcome.Success -> AppResult.Success(primary.cached)
            is RawConditionalOutcome.HttpError -> {
                if (primary.status == 404 || primary.status == 405) {
                    FdbLogger.i(TAG, "shell/bootstrap returned ${primary.status}; falling back to parallel endpoints")
                    fallbackShellBootstrap(endpoint)
                } else {
                    AppResult.Failure(NetworkErrorMapper.toHumanError(primary.exception, errorLocale))
                }
            }
            is RawConditionalOutcome.Failure -> AppResult.Failure(primary.error)
        }
    }

    private suspend fun fallbackShellBootstrap(
        endpoint: ServerEndpoint,
    ): AppResult<CachedResponse<ShellBootstrap>> = coroutineScope {
        val brandDeferred = async { fetchBrand(endpoint) }
        val meDeferred = async { fetchAuthMe(endpoint) }
        val spacesDeferred = async { listSpaces(endpoint) }
        val approvalCountDeferred = async { fetchApprovalCount(endpoint, status = "pending") }
        val manifestDeferred = async { fetchUiManifest(endpoint) }

        val meResult = meDeferred.await()
        if (meResult is AppResult.Failure) {
            return@coroutineScope AppResult.Failure(meResult.error)
        }

        val brand = brandDeferred.await().getOrNull() ?: BrandConfig()
        val me = meResult.getOrNull()
        val spaces = spacesDeferred.await().getOrNull().orEmpty()
        val approvals = approvalCountDeferred.await().getOrNull()
        val pendingCount = approvals?.let { if (it.pending > 0) it.pending else it.count } ?: 0
        val uiManifest = manifestDeferred.await().getOrNull() ?: UiManifest()

        AppResult.Success(
            CachedResponse(
                value = ShellBootstrap(
                    brand = brand,
                    me = me,
                    spaces = spaces,
                    pendingApprovalsCount = pendingCount,
                    uiManifest = uiManifest,
                ),
                etag = null,
                notModified = false,
            ),
        )
    }

    override suspend fun fetchBrand(endpoint: ServerEndpoint): AppResult<BrandConfig> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "brand"),
            method = "GET",
            parser = { body, _ -> decodeJson(BrandConfig.serializer(), body) },
        )

    // --- Authentication & Sessions ---

    override suspend fun login(
        endpoint: ServerEndpoint,
        request: LoginRequest,
    ): AppResult<LoginResponse> =
        executeUnauthenticated(
            baseUrl = endpoint.baseUrl,
            pathSegments = listOf("api", "v1", "auth", "login"),
            method = "POST",
            bodyJson = json.encodeToString(LoginRequest.serializer(), request),
            includeOriginHeader = true,
            parser = { body, response ->
                val parsed = decodeJson(LoginResponse.serializer(), body)
                val cookie = extractSessionCookie(response)
                parsed.copy(
                    desktopToken = parsed.desktopToken ?: parsed.token,
                    sessionCookie = cookie,
                )
            },
        )

    override suspend fun fetchAuthMe(endpoint: ServerEndpoint): AppResult<ShellAuthMe> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "auth", "me"),
            method = "GET",
            parser = { body, _ -> decodeJson(ShellAuthMe.serializer(), body) },
        )

    override suspend fun listAuthSessions(endpoint: ServerEndpoint): AppResult<List<ActiveAuthSession>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "auth", "sessions"),
            method = "GET",
            preferSessionCookie = true,
            parser = { body, _ -> decodeActiveAuthSessions(body) },
        )

    override suspend fun revokeAuthSession(
        endpoint: ServerEndpoint,
        sessionId: String,
    ): AppResult<Boolean> {
        val cleanSessionId = try {
            sanitizePathSegment(sessionId, "session_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid session_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "auth", "sessions", cleanSessionId),
            method = "DELETE",
            preferSessionCookie = true,
            parser = { body, _ -> parseBooleanFlag(body, key = "deleted", default = true) },
        )
    }

    override suspend fun logout(endpoint: ServerEndpoint): AppResult<Boolean> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "auth", "logout"),
            method = "POST",
            bodyJson = "{}",
            parser = { body, _ -> parseBooleanFlag(body, key = "ok", default = true) },
        )

    override suspend fun previewPairCode(
        baseUrl: String,
        code: String,
    ): AppResult<PairCodePreview> =
        executeUnauthenticated(
            baseUrl = baseUrl,
            pathSegments = listOf("api", "v1", "auth", "pair-codes", "preview"),
            method = "POST",
            bodyJson = json.encodeToString(PairCodePreviewRequest.serializer(), PairCodePreviewRequest(code)),
            includeOriginHeader = true,
            parser = { body, _ -> decodeJson(PairCodePreview.serializer(), body) },
        )

    override suspend fun redeemPairCode(
        baseUrl: String,
        request: PairCodeRedeemRequest,
    ): AppResult<PairCodeRedeemResponse> =
        executeUnauthenticated(
            baseUrl = baseUrl,
            pathSegments = listOf("api", "v1", "auth", "pair-codes", "redeem"),
            method = "POST",
            bodyJson = json.encodeToString(PairCodeRedeemRequest.serializer(), request),
            includeOriginHeader = true,
            parser = { body, response ->
                val parsed = decodeJson(PairCodeRedeemResult.serializer(), body)
                val normalized = parsed.copy(
                    desktopToken = parsed.desktopToken.ifBlank { parsed.token.orEmpty() },
                )
                val cookie = extractSessionCookie(response)
                PairCodeRedeemResponse(result = normalized, sessionCookie = cookie)
            },
        )

    override suspend fun listOidcProviders(baseUrl: String): AppResult<List<OidcProvider>> =
        executeUnauthenticated(
            baseUrl = baseUrl,
            pathSegments = listOf("api", "v1", "auth", "oidc", "providers"),
            method = "GET",
            parser = { body, _ -> decodeOidcProviders(body) },
        )

    override suspend fun exchangeDesktopOidcCode(
        baseUrl: String,
        request: DesktopExchangeRequest,
    ): AppResult<LoginResponse> =
        executeUnauthenticated(
            baseUrl = baseUrl,
            pathSegments = listOf("api", "v1", "auth", "desktop", "exchange"),
            method = "POST",
            bodyJson = json.encodeToString(DesktopExchangeRequest.serializer(), request),
            includeOriginHeader = true,
            parser = { body, response ->
                val parsed = decodeJson(LoginResponse.serializer(), body)
                val cookie = extractSessionCookie(response)
                parsed.copy(
                    desktopToken = parsed.desktopToken ?: parsed.token,
                    sessionCookie = cookie,
                )
            },
        )

    // --- Spaces, Files & Search ---

    override suspend fun listSpaces(endpoint: ServerEndpoint): AppResult<List<SpaceSummary>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "spaces"),
            method = "GET",
            parser = { body, _ -> decodeItemsList(SpaceSummary.serializer(), body) },
        )

    override suspend fun fetchSpaceTree(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String?,
    ): AppResult<List<FileTreeNode>> {
        val cleanSlug = try {
            sanitizePathSegment(spaceSlug, "space_slug")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid space_slug", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "spaces", cleanSlug, "tree"),
            queryParams = buildMap {
                if (!path.isNullOrBlank()) put("path", path)
            },
            method = "GET",
            parser = { body, _ -> decodeTreeNodes(body) },
        )
    }

    override suspend fun fetchSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
    ): AppResult<SpaceFileContent> {
        val cleanSlug = try {
            sanitizePathSegment(spaceSlug, "space_slug")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid space_slug", ex.message)
        }
        return executeAuthenticatedBoundedFile(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "spaces", cleanSlug, "file"),
            queryParams = mapOf("path" to path),
            requestedPath = path,
            maxBytes = MAX_SPACE_FILE_BYTES,
        )
    }

    override suspend fun fetchSpaceFileBytes(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int,
    ): AppResult<SpaceFileBinary> {
        val cleanSlug = try {
            sanitizePathSegment(spaceSlug, "space_slug")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid space_slug", ex.message)
        }
        if (maxBytes <= 0) {
            return validationFailure("Invalid maxBytes", "maxBytes must be positive")
        }
        return executeAuthenticatedBoundedBinaryFile(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "spaces", cleanSlug, "file"),
            queryParams = mapOf("path" to path),
            requestedPath = path,
            maxBytes = maxBytes,
        )
    }

    override suspend fun search(
        endpoint: ServerEndpoint,
        query: String,
        spaceSlug: String?,
        limit: Int?,
    ): AppResult<List<SearchHit>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "search"),
            queryParams = buildMap {
                put("q", query)
                if (!spaceSlug.isNullOrBlank()) put("space_id", spaceSlug)
                if (limit != null) put("limit", limit.toString())
            },
            method = "GET",
            parser = { body, _ -> decodeSearchHits(body) },
        )

    // --- Native FDBase Rust Conversations (`/api/v1/conversations*`) ---

    override suspend fun listConversations(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<ConversationSummary>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations"),
            queryParams = buildMap {
                if (!spaceSlug.isNullOrBlank()) put("space_id", spaceSlug)
                if (limit != null) put("limit", limit.toString())
                if (offset != null) put("offset", offset.toString())
            },
            method = "GET",
            parser = { body, _ -> decodeConversations(body) },
        )

    override suspend fun createConversation(
        endpoint: ServerEndpoint,
        request: CreateConversationRequest,
    ): AppResult<ConversationSummary> {
        val wirePayload = RustCreateConversationRequest(
            spaceId = request.spaceId?.trim()?.takeIf { it.isNotEmpty() }
                ?: request.spaceSlug?.trim().orEmpty(),
            title = request.title,
            agentName = request.agentName,
            agentColor = request.agentColor,
            providerId = request.providerId,
            modelOverride = request.modelOverride,
        )
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations"),
            method = "POST",
            bodyJson = json.encodeToString(RustCreateConversationRequest.serializer(), wirePayload),
            parser = { body, _ -> decodeConversation(body) },
        )
    }

    override suspend fun fetchUnreadSummary(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
    ): AppResult<ConversationUnreadSummary> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", "unread-summary"),
            queryParams = buildMap {
                if (!spaceSlug.isNullOrBlank()) put("space_id", spaceSlug)
            },
            method = "GET",
            parser = { body, _ -> decodeUnreadSummary(body) },
        )

    override suspend fun listMessages(
        endpoint: ServerEndpoint,
        conversationId: String,
        afterSeq: Long?,
        limit: Int?,
    ): AppResult<List<ChatMessage>> {
        val cleanId = try {
            sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid conversation_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanId, "messages"),
            queryParams = buildMap {
                if (afterSeq != null) put("after_seq", afterSeq.toString())
                if (limit != null) put("limit", limit.toString())
            },
            method = "GET",
            parser = { body, _ -> decodeMessages(body, cleanId) },
        )
    }

    override suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
    ): AppResult<SendMessageResult> =
        sendMessage(endpoint, conversationId, request, idempotencyKey = null)

    override suspend fun sendMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: SendMessageRequest,
        idempotencyKey: String?,
    ): AppResult<SendMessageResult> {
        val cleanId = try {
            sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid conversation_id", ex.message)
        }
        val content = request.content.takeIf { it.isNotBlank() }
            ?: request.contentMd?.takeIf { it.isNotBlank() }
            ?: request.message.orEmpty()
        val wirePayload = StreamMessageRequest(
            content = content,
            providerId = request.providerId,
            modelOverride = request.modelOverride ?: request.modelAlias,
            replyToId = request.replyToId,
            referencedDocIds = request.referencedDocIds.takeIf { it.isNotEmpty() },
        )
        val headers = buildMap {
            put("Accept", "text/event-stream, application/json, application/problem+json")
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanId, "messages", "stream"),
            method = "POST",
            bodyJson = json.encodeToString(StreamMessageRequest.serializer(), wirePayload),
            extraHeaders = headers,
            parser = { body, response -> decodeSendMessageResult(body, cleanId, response.header("Content-Type")) },
        )
    }

    override suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
    ): AppResult<TriggerConversationRunResult> =
        triggerConversationRun(endpoint, conversationId, request, idempotencyKey = null)

    override suspend fun triggerConversationRun(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: TriggerConversationRunRequest,
        idempotencyKey: String?,
    ): AppResult<TriggerConversationRunResult> {
        val cleanId = try {
            sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid conversation_id", ex.message)
        }
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanId, "trigger-run"),
            method = "POST",
            bodyJson = json.encodeToString(TriggerConversationRunRequest.serializer(), request),
            extraHeaders = headers,
            parser = { body, _ -> decodeTriggerConversationRunResult(body, cleanId) },
        )
    }

    override suspend fun stopConversation(
        endpoint: ServerEndpoint,
        conversationId: String,
    ): AppResult<Boolean> {
        val cleanId = try {
            sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid conversation_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanId, "stop"),
            method = "POST",
            bodyJson = "{}",
            parser = { body, _ -> parseStopConversationFlag(body) },
        )
    }

    override suspend fun markConversationRead(
        endpoint: ServerEndpoint,
        conversationId: String,
        lastReadSeq: Long,
    ): AppResult<Boolean> {
        val cleanId = try {
            sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid conversation_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanId, "read"),
            method = "POST",
            bodyJson = json.encodeToString(
                MarkReadRequest.serializer(),
                MarkReadRequest(lastReadSeq = lastReadSeq),
            ),
            parser = { _, _ -> true },
        )
    }

    // --- Host Headless Agent Run API (`/api/v1/agent/runs`) ---

    override suspend fun createAgentRun(
        endpoint: ServerEndpoint,
        request: CreateAgentRunRequest,
    ): AppResult<StartAgentRunResult> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs"),
            method = "POST",
            bodyJson = json.encodeToString(CreateAgentRunRequest.serializer(), request),
            parser = { body, _ -> decodeJson(StartAgentRunResult.serializer(), body) },
        )

    override suspend fun listAgentRuns(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        conversationId: String?,
        status: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<HeadlessAgentRun>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs"),
            queryParams = buildMap {
                if (!spaceSlug.isNullOrBlank()) put("space_slug", spaceSlug)
                if (!conversationId.isNullOrBlank()) put("conversation_id", conversationId)
                if (!status.isNullOrBlank()) put("status", status)
                if (limit != null) put("limit", limit.toString())
                if (offset != null) put("offset", offset.toString())
            },
            method = "GET",
            parser = { body, _ -> decodeItemsList(HeadlessAgentRun.serializer(), body) },
        )

    override suspend fun getAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
    ): AppResult<GetAgentRunResult> {
        val cleanRunId = try {
            sanitizePathSegment(runId, "run_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid run_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs", cleanRunId),
            method = "GET",
            parser = { body, _ -> decodeJson(GetAgentRunResult.serializer(), body) },
        )
    }

    override suspend fun cancelAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        reason: String?,
    ): AppResult<CancelAgentRunResult> {
        val cleanRunId = try {
            sanitizePathSegment(runId, "run_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid run_id", ex.message)
        }
        val reqBody = CancelAgentRunRequest(reason = reason?.takeIf { it.isNotBlank() } ?: "user_canceled")
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs", cleanRunId, "cancel"),
            method = "POST",
            bodyJson = json.encodeToString(CancelAgentRunRequest.serializer(), reqBody),
            parser = { body, _ -> decodeJson(CancelAgentRunResult.serializer(), body) },
        )
    }

    override suspend fun steerAgentRun(
        endpoint: ServerEndpoint,
        runId: String,
        request: SteerAgentRunRequest,
        idempotencyKey: String?,
    ): AppResult<SteerAgentRunResult> {
        val cleanRunId = try {
            sanitizePathSegment(runId, "run_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid run_id", ex.message)
        }
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs", cleanRunId, "steer"),
            method = "POST",
            bodyJson = json.encodeToString(SteerAgentRunRequest.serializer(), request),
            extraHeaders = headers,
            parser = { body, _ ->
                if (body.isBlank()) {
                    SteerAgentRunResult(queued = true, clientSendKey = request.clientSendKey)
                } else {
                    decodeJson(SteerAgentRunResult.serializer(), body)
                }
            },
        )
    }

    override suspend fun submitAgentClarification(
        endpoint: ServerEndpoint,
        runId: String,
        questionId: String,
        request: SubmitClarificationRequest,
        idempotencyKey: String?,
    ): AppResult<SubmitClarificationResult> {
        val cleanRunId = try {
            sanitizePathSegment(runId, "run_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid run_id", ex.message)
        }
        val cleanQuestionId = try {
            sanitizePathSegment(questionId, "question_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid question_id", ex.message)
        }
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        val wirePayload = ClarifyAgentRunWirePayload(
            answers = buildClarifyAnswersMap(cleanQuestionId, request),
        )
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs", cleanRunId, "clarify", cleanQuestionId),
            method = "POST",
            bodyJson = json.encodeToString(ClarifyAgentRunWirePayload.serializer(), wirePayload),
            extraHeaders = headers,
            parser = { body, _ ->
                if (body.isBlank()) {
                    SubmitClarificationResult(accepted = true, runId = cleanRunId, questionId = cleanQuestionId)
                } else {
                    decodeJson(SubmitClarificationResult.serializer(), body)
                }
            },
        )
    }

    // --- HITL Approvals ---

    override suspend fun listApprovals(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?,
    ): AppResult<List<ApprovalItem>> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals"),
            queryParams = buildMap {
                if (!status.isNullOrBlank()) put("status", status)
                if (!spaceSlug.isNullOrBlank()) put("space_id", spaceSlug)
                if (limit != null) put("limit", limit.toString())
                if (offset != null) put("offset", offset.toString())
            },
            method = "GET",
            parser = { body, _ -> decodeApprovalItems(body) },
        )

    override suspend fun fetchApprovalCount(
        endpoint: ServerEndpoint,
        status: String?,
        spaceSlug: String?,
    ): AppResult<ApprovalCountSummary> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals", "count"),
            queryParams = buildMap {
                if (!status.isNullOrBlank()) put("status", status)
                if (!spaceSlug.isNullOrBlank()) put("space_id", spaceSlug)
            },
            method = "GET",
            parser = { body, _ -> decodeJson(ApprovalCountSummary.serializer(), body) },
        )

    override suspend fun fetchApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
    ): AppResult<ApprovalItem> {
        val cleanId = try {
            sanitizePathSegment(approvalId, "approval_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid approval_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals", cleanId),
            method = "GET",
            parser = { body, _ -> decodeApprovalItem(body) },
        )
    }

    override suspend fun fetchApprovalTimeline(
        endpoint: ServerEndpoint,
        approvalId: String,
    ): AppResult<List<ApprovalTimelineEntry>> {
        val cleanId = try {
            sanitizePathSegment(approvalId, "approval_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid approval_id", ex.message)
        }
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals", cleanId, "timeline"),
            method = "GET",
            parser = { body, _ -> decodeApprovalTimeline(body, fallbackApprovalId = cleanId) },
        )
    }

    override suspend fun decideApproval(
        endpoint: ServerEndpoint,
        approvalId: String,
        decision: ApprovalDecision,
        idempotencyKey: String,
    ): AppResult<DecideApprovalResponse> {
        require(idempotencyKey.isNotBlank()) { "Idempotency-Key must not be blank for approval decisions" }
        val cleanId = try {
            sanitizePathSegment(approvalId, "approval_id")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid approval_id", ex.message)
        }
        // Send Idempotency-Key strictly as an HTTP header (fdbased Huma schema rejects unknown body fields)
        val wireDecision = decision.copy(idempotencyKey = null)
        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "approvals", cleanId, "decide"),
            method = "POST",
            bodyJson = json.encodeToString(ApprovalDecision.serializer(), wireDecision),
            extraHeaders = mapOf("Idempotency-Key" to idempotencyKey.trim()),
            parser = { body, _ -> decodeDecideApprovalResponse(body) },
        )
    }

    // --- Dashboard & Extensions ---

    override suspend fun fetchDashboardOverview(
        endpoint: ServerEndpoint,
        days: Int?,
        spaceSlug: String?,
    ): AppResult<DashboardOverview> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "dashboard", "overview"),
            queryParams = buildMap {
                if (days != null) put("days", days.toString())
                if (!spaceSlug.isNullOrBlank()) put("space_slug", spaceSlug)
            },
            method = "GET",
            parser = { body, _ -> decodeJson(DashboardOverview.serializer(), body) },
        )

    override suspend fun fetchUiManifest(endpoint: ServerEndpoint): AppResult<UiManifest> =
        executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "extensions", "ui-manifest"),
            method = "GET",
            parser = { body, _ -> decodeJson(UiManifest.serializer(), body) },
        )

    /**
     * Invokes a control-plane authenticated extension proxy route (`/api/v1/ext/routes/<slug>/<subpath>`),
     * forwarding hardware-stored Bearer or Session Cookie credentials, `Origin`, and optional
     * `Idempotency-Key` headers while blocking caller spoofing of auth or `X-Fdbase-*` identity headers.
     */
    override suspend fun invokeExtensionRoute(
        endpoint: ServerEndpoint,
        slug: String,
        path: String,
        method: String,
        queryParams: Map<String, String>,
        bodyJson: String?,
        idempotencyKey: String?,
        extraHeaders: Map<String, String>,
    ): AppResult<String> {
        val normalizedMethod = method.trim().uppercase()
        if (normalizedMethod !in ALLOWED_EXTENSION_METHODS) {
            return AppResult.Failure(
                NetworkErrorMapper.toHumanError(
                    ApiProblemException(
                        ProblemError(
                            code = "validation_failed",
                            status = 422,
                            title = "Unsupported HTTP method",
                            detail = "Unsupported extension route method",
                        ),
                    ),
                    errorLocale,
                ),
            )
        }

        val pathSegments = try {
            resolveExtensionRouteSegments(slug = slug, path = path)
        } catch (ex: IllegalArgumentException) {
            return AppResult.Failure(
                NetworkErrorMapper.toHumanError(
                    ApiProblemException(
                        ProblemError(
                            code = "validation_failed",
                            status = 422,
                            title = "Invalid extension route",
                            detail = ex.message,
                        ),
                    ),
                    errorLocale,
                ),
            )
        }

        val sanitizedHeaders = buildMap {
            for ((k, v) in extraHeaders) {
                val lower = k.trim().lowercase()
                if (lower.isEmpty() || lower == "authorization" || lower == "cookie" || lower.startsWith("x-fdbase-")) {
                    continue
                }
                put(k, v)
            }
            val trimmedKey = idempotencyKey?.trim()
            if (!trimmedKey.isNullOrEmpty()) {
                put("Idempotency-Key", trimmedKey)
            }
        }

        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = pathSegments,
            method = normalizedMethod,
            queryParams = queryParams,
            bodyJson = bodyJson,
            extraHeaders = sanitizedHeaders,
            parser = { body, _ -> body },
        )
    }

    override suspend fun executeOntologyAction(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        namespace: String,
        actionType: String,
        request: ExecuteOntologyActionRequest,
        idempotencyKey: String?,
    ): AppResult<OntologyActionExecuteResponse> {
        val cleanSpace = try {
            sanitizePathSegment(spaceSlug, "space_slug")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid space_slug", ex.message)
        }
        val cleanNamespace = try {
            sanitizePathSegment(namespace, "namespace")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid namespace", ex.message)
        }
        val cleanActionType = try {
            sanitizePathSegment(actionType, "action_type")
        } catch (ex: IllegalArgumentException) {
            return validationFailure("Invalid action_type", ex.message)
        }

        val headers = buildMap {
            val trimmedKey = idempotencyKey?.trim()
            if (!trimmedKey.isNullOrEmpty()) {
                put("Idempotency-Key", trimmedKey)
            }
        }

        val targetObjectId = request.parameters["target_object_id"]?.asStringOrNull()
            ?: request.parameters["object_id"]?.asStringOrNull()
            ?: ""
        val wirePayload = RustExecuteOntologyActionRequest(
            targetObjectId = targetObjectId,
            paramsJson = JsonObject(request.parameters),
            note = request.parameters["note"]?.asStringOrNull(),
        )

        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf(
                "api",
                "v1",
                "ontology",
                "action-types",
                cleanActionType,
                "execute",
            ),
            method = "POST",
            bodyJson = json.encodeToString(RustExecuteOntologyActionRequest.serializer(), wirePayload),
            extraHeaders = headers,
            parser = { body, response ->
                val parsed = if (body.isBlank()) {
                    OntologyActionExecuteResponse(
                        status = if (response.code == 202) "pending_approval" else "succeeded",
                    )
                } else {
                    decodeJson(OntologyActionExecuteResponse.serializer(), body)
                }
                if (parsed.status.isBlank() && response.code == 202) {
                    parsed.copy(status = "pending_approval")
                } else {
                    parsed
                }
            },
        )
    }

    override suspend fun batchQueryOntology(
        endpoint: ServerEndpoint,
        request: OntologyBatchQueryRequest,
    ): AppResult<OntologyBatchQueryResponse> {
        if (request.queries.isEmpty()) {
            return validationFailure("Empty batch query", "queries must not be empty")
        }
        if (request.queries.size > MAX_ONTOLOGY_BATCH_QUERY_ITEMS) {
            return validationFailure(
                "Batch query limit exceeded",
                "queries count ${request.queries.size} exceeds max $MAX_ONTOLOGY_BATCH_QUERY_ITEMS",
            )
        }
        val defaultSpace = request.spaceSlug?.trim()?.takeIf { it.isNotEmpty() }
        if (defaultSpace != null) {
            try {
                sanitizePathSegment(defaultSpace, "space_slug")
            } catch (ex: IllegalArgumentException) {
                return validationFailure("Invalid space_slug", ex.message)
            }
        }
        for ((idx, item) in request.queries.withIndex()) {
            val itemSpace = item.spaceSlug?.trim()?.takeIf { it.isNotEmpty() } ?: defaultSpace
            if (itemSpace == null) {
                return validationFailure("Missing space_slug", "queries[$idx] requires space_slug")
            }
            try {
                sanitizePathSegment(itemSpace, "queries[$idx].space_slug")
                sanitizePathSegment(item.namespace, "queries[$idx].namespace")
                sanitizePathSegment(item.objectType, "queries[$idx].object_type")
            } catch (ex: IllegalArgumentException) {
                return validationFailure("Invalid batch query item", ex.message)
            }
        }

        return executeAuthenticated(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "ontology", "batch-query"),
            method = "POST",
            bodyJson = json.encodeToString(OntologyBatchQueryRequest.serializer(), request),
            parser = { body, _ -> decodeJson(OntologyBatchQueryResponse.serializer(), body) },
        )
    }

    // --- Execution Core ---

    private sealed interface RawConditionalOutcome<out T> {
        data class Success<T>(val cached: CachedResponse<T>) : RawConditionalOutcome<T>
        data class HttpError(val status: Int, val exception: IOException) : RawConditionalOutcome<Nothing>
        data class Failure(val error: com.fdbase.mobile.core.common.HumanError) : RawConditionalOutcome<Nothing>
    }

    private suspend fun <T> executeConditional(
        endpoint: ServerEndpoint?,
        baseUrl: String,
        pathSegments: List<String>,
        ifNoneMatch: String?,
        serializer: KSerializer<T>,
    ): AppResult<CachedResponse<T>> =
        when (val outcome = executeConditional(endpoint, baseUrl, pathSegments, ifNoneMatch, serializer, returnRawStatusOnError = false)) {
            is RawConditionalOutcome.Success -> AppResult.Success(outcome.cached)
            is RawConditionalOutcome.HttpError -> AppResult.Failure(
                NetworkErrorMapper.toHumanError(outcome.exception, errorLocale),
            )
            is RawConditionalOutcome.Failure -> AppResult.Failure(outcome.error)
        }

    private suspend fun <T> executeConditional(
        endpoint: ServerEndpoint?,
        baseUrl: String,
        pathSegments: List<String>,
        ifNoneMatch: String?,
        serializer: KSerializer<T>,
        @Suppress("UNUSED_PARAMETER") returnRawStatusOnError: Boolean,
    ): RawConditionalOutcome<T> = withContext(ioDispatcher) {
        val extraHeaders = buildMap {
            if (!ifNoneMatch.isNullOrBlank()) {
                put("If-None-Match", ifNoneMatch.trim())
            }
        }
        try {
            val url = buildUrl(baseUrl, pathSegments, emptyMap())
            var attempt = 0
            while (true) {
                val gate = endpoint?.let { authGateFor(it.serverId) }
                val generation = gate?.generation?.get() ?: 0L
                val request = buildRequest(
                    url = url,
                    method = "GET",
                    bodyJson = null,
                    endpoint = endpoint,
                    includeOriginHeader = endpoint != null,
                    extraHeaders = extraHeaders,
                )
                httpClient.newCall(request).execute().use { response ->
                    val status = response.code
                    val etag = response.header("ETag")
                    if (status == 304) {
                        return@withContext RawConditionalOutcome.Success(
                            CachedResponse(value = null, etag = etag ?: ifNoneMatch, notModified = true),
                        )
                    }
                    if (status == 401 && endpoint != null && gate != null && attempt == 0) {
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
                        val parsed = decodeJson(serializer, bodyText)
                        return@withContext RawConditionalOutcome.Success(
                            CachedResponse(value = parsed, etag = etag, notModified = false),
                        )
                    }
                    val problemEx = NetworkErrorMapper.parseHttpFailure(
                        status = status,
                        contentType = response.header("Content-Type"),
                        body = bodyText,
                        json = json,
                    )
                    return@withContext RawConditionalOutcome.HttpError(status, problemEx)
                }
            }
            @Suppress("UNREACHABLE_CODE")
            RawConditionalOutcome.Failure(
                NetworkErrorMapper.toHumanError(IllegalStateException("Unreachable"), errorLocale),
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            RawConditionalOutcome.Failure(NetworkErrorMapper.toHumanError(t, errorLocale))
        }
    }

    private suspend fun <T> executeUnauthenticated(
        baseUrl: String,
        pathSegments: List<String>,
        method: String,
        queryParams: Map<String, String> = emptyMap(),
        bodyJson: String? = null,
        includeOriginHeader: Boolean = false,
        extraHeaders: Map<String, String> = emptyMap(),
        parser: (String, Response) -> T,
    ): AppResult<T> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(baseUrl, pathSegments, queryParams)
            val request = buildRequest(
                url = url,
                method = method,
                bodyJson = bodyJson,
                endpoint = null,
                includeOriginHeader = includeOriginHeader,
                extraHeaders = extraHeaders,
            )
            httpClient.newCall(request).execute().use { response ->
                val bodyText = response.body.string()
                if (response.isSuccessful) {
                    AppResult.Success(parser(bodyText, response))
                } else {
                    val failure = NetworkErrorMapper.parseHttpFailure(
                        status = response.code,
                        contentType = response.header("Content-Type"),
                        body = bodyText,
                        json = json,
                    )
                    AppResult.Failure(NetworkErrorMapper.toHumanError(failure, errorLocale))
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            AppResult.Failure(NetworkErrorMapper.toHumanError(t, errorLocale))
        }
    }

    private suspend fun executeAuthenticatedBoundedFile(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        queryParams: Map<String, String>,
        requestedPath: String,
        maxBytes: Int,
    ): AppResult<SpaceFileContent> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(endpoint.baseUrl, pathSegments, queryParams)
            val gate = authGateFor(endpoint.serverId)
            var attempt = 0
            while (true) {
                val generation = gate.generation.get()
                val request = buildRequest(
                    url = url,
                    method = "GET",
                    bodyJson = null,
                    endpoint = endpoint,
                    includeOriginHeader = true,
                    extraHeaders = emptyMap(),
                )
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

                    val contentType = response.header("Content-Type").orEmpty()
                    val mimeType = contentType.substringBefore(";").trim().lowercase()
                    if (!response.isSuccessful) {
                        val errorBytes = readBoundedBytes(response, MAX_ERROR_BODY_BYTES).bytes
                        val failure = NetworkErrorMapper.parseHttpFailure(
                            status = status,
                            contentType = contentType,
                            body = errorBytes.toString(Charsets.UTF_8),
                            json = json,
                        )
                        return@withContext AppResult.Failure(NetworkErrorMapper.toHumanError(failure, errorLocale))
                    }

                    if (isBinaryMimeType(mimeType)) {
                        return@withContext AppResult.Failure(binaryFileHumanError(mimeType))
                    }

                    val readResult = readBoundedBytes(response, maxBytes)
                    if (containsNulByte(readResult.bytes)) {
                        return@withContext AppResult.Failure(binaryFileHumanError(mimeType.ifBlank { "application/octet-stream" }))
                    }

                    val text = decodeUtf8Safely(readResult.bytes, wasTruncated = readResult.truncated)
                    val looksLikeJson = mimeType.contains("json") || text.trimStart().startsWith("{")
                    if (looksLikeJson) {
                        if (readResult.truncated) {
                            return@withContext AppResult.Failure(
                                NetworkErrorMapper.toHumanError(
                                    UnexpectedHttpStatusException(413, "space_file_json_exceeds_limit"),
                                    errorLocale,
                                ),
                            )
                        }
                        val decoded = decodeSpaceFileContent(text, requestedPath = requestedPath, response = response)
                        val decodedMime = decoded.mimeType.orEmpty().substringBefore(";").trim().lowercase()
                        if (isBinaryMimeType(decodedMime) || decoded.content.indexOf('\u0000') >= 0) {
                            return@withContext AppResult.Failure(binaryFileHumanError(decodedMime.ifBlank { "binary" }))
                        }
                        return@withContext AppResult.Success(decoded)
                    }

                    val declaredSize = response.header("Content-Length")?.toLongOrNull()
                    return@withContext AppResult.Success(
                        SpaceFileContent(
                            path = requestedPath,
                            content = text,
                            mimeType = mimeType.ifBlank { "text/plain" },
                            sizeBytes = declaredSize ?: readResult.bytes.size.toLong(),
                            etag = response.header("ETag"),
                            truncated = readResult.truncated,
                        ),
                    )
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

    private data class BoundedReadResult(
        val bytes: ByteArray,
        val truncated: Boolean,
    )

    private suspend fun executeAuthenticatedBoundedBinaryFile(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        queryParams: Map<String, String>,
        requestedPath: String,
        maxBytes: Int,
    ): AppResult<SpaceFileBinary> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(endpoint.baseUrl, pathSegments, queryParams)
            val gate = authGateFor(endpoint.serverId)
            var attempt = 0
            while (true) {
                val generation = gate.generation.get()
                val request = buildRequest(
                    url = url,
                    method = "GET",
                    bodyJson = null,
                    endpoint = endpoint,
                    includeOriginHeader = true,
                    extraHeaders = mapOf("Accept" to "*/*"),
                )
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

                    val contentType = response.header("Content-Type").orEmpty()
                    val mimeType = contentType.substringBefore(";").trim().lowercase()
                    if (!response.isSuccessful) {
                        val errorBytes = readBoundedBytes(response, MAX_ERROR_BODY_BYTES).bytes
                        val failure = NetworkErrorMapper.parseHttpFailure(
                            status = status,
                            contentType = contentType,
                            body = errorBytes.toString(Charsets.UTF_8),
                            json = json,
                        )
                        return@withContext AppResult.Failure(NetworkErrorMapper.toHumanError(failure, errorLocale))
                    }

                    val declaredLength = response.header("Content-Length")?.toLongOrNull()
                    if (declaredLength != null && declaredLength > maxBytes.toLong()) {
                        return@withContext AppResult.Failure(
                            NetworkErrorMapper.toHumanError(
                                UnexpectedHttpStatusException(413, "space_file_binary_exceeds_limit"),
                                errorLocale,
                            ),
                        )
                    }

                    val readResult = readBoundedBytes(response, maxBytes)
                    if (readResult.truncated) {
                        return@withContext AppResult.Failure(
                            NetworkErrorMapper.toHumanError(
                                UnexpectedHttpStatusException(413, "space_file_binary_exceeds_limit"),
                                errorLocale,
                            ),
                        )
                    }

                    return@withContext AppResult.Success(
                        SpaceFileBinary(
                            path = requestedPath,
                            name = requestedPath.substringAfterLast('/'),
                            bytes = readResult.bytes,
                            mimeType = mimeType.ifBlank { null },
                            sizeBytes = readResult.bytes.size.toLong(),
                            etag = response.header("ETag"),
                        ),
                    )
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

    private fun readBoundedBytes(response: Response, maxBytes: Int): BoundedReadResult {
        val source = response.body.source()
        val buffer = java.io.ByteArrayOutputStream(minOf(maxBytes, 16 * 1024))
        val chunk = ByteArray(8 * 1024)
        var remaining = maxBytes
        var truncated = false
        while (remaining > 0) {
            val toRead = minOf(chunk.size, remaining)
            val count = source.read(chunk, 0, toRead)
            if (count <= 0) break
            buffer.write(chunk, 0, count)
            remaining -= count
        }
        if (remaining == 0) {
            // Probe one extra byte to check if payload actually exceeded maxBytes
            if (source.read(chunk, 0, 1) > 0) {
                truncated = true
            }
        }
        return BoundedReadResult(bytes = buffer.toByteArray(), truncated = truncated)
    }

    private fun decodeUtf8Safely(bytes: ByteArray, wasTruncated: Boolean): String {
        if (!wasTruncated || bytes.isEmpty()) {
            return bytes.toString(Charsets.UTF_8)
        }
        // Trim any trailing incomplete multi-byte UTF-8 sequence caused by byte-boundary truncation
        var end = bytes.size
        var continuationCount = 0
        while (end > 0 && continuationCount < 4) {
            val b = bytes[end - 1].toInt() and 0xFF
            if ((b and 0x80) == 0) {
                break // ASCII byte -> clean boundary
            }
            if ((b and 0xC0) == 0x80) {
                continuationCount++
                end--
            } else {
                // Leading byte of multi-byte char: check if full sequence fit
                val expectedLen = when {
                    (b and 0xE0) == 0xC0 -> 2
                    (b and 0xF0) == 0xE0 -> 3
                    (b and 0xF8) == 0xF0 -> 4
                    else -> 1
                }
                if (continuationCount + 1 < expectedLen) {
                    end-- // Drop incomplete leading byte + continuations
                } else {
                    end = bytes.size // Sequence was complete
                }
                break
            }
        }
        return String(bytes, 0, end.coerceAtLeast(0), Charsets.UTF_8)
    }

    private fun containsNulByte(bytes: ByteArray): Boolean {
        val sampleLimit = minOf(bytes.size, BINARY_SNIFF_BYTES)
        for (i in 0 until sampleLimit) {
            if (bytes[i] == 0.toByte()) return true
        }
        return false
    }

    private fun isBinaryMimeType(mimeType: String): Boolean {
        if (mimeType.isEmpty()) return false
        if (mimeType.startsWith("image/") ||
            mimeType.startsWith("audio/") ||
            mimeType.startsWith("video/") ||
            mimeType.startsWith("font/")
        ) {
            return true
        }
        return mimeType in BINARY_MIME_TYPES || mimeType.startsWith("application/vnd.")
    }

    private fun binaryFileHumanError(mimeType: String): HumanError =
        when (errorLocale) {
            ErrorLocale.ZH -> HumanError(
                title = "暂不支持直接预览此文件",
                message = "该文件为二进制格式，请在桌面端或使用外部应用查看。",
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = "binary_file_unsupported: $mimeType",
            )
            ErrorLocale.EN -> HumanError(
                title = "File preview unavailable",
                message = "This file is binary and cannot be previewed as text on mobile.",
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = "binary_file_unsupported: $mimeType",
            )
        }

    private suspend fun <T> executeAuthenticated(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        method: String,
        queryParams: Map<String, String> = emptyMap(),
        bodyJson: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        preferSessionCookie: Boolean = false,
        parser: (String, Response) -> T,
    ): AppResult<T> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(endpoint.baseUrl, pathSegments, queryParams)
            val gate = authGateFor(endpoint.serverId)
            var attempt = 0
            while (true) {
                val generation = gate.generation.get()
                val request = buildRequest(
                    url = url,
                    method = method,
                    bodyJson = bodyJson,
                    endpoint = endpoint,
                    includeOriginHeader = true,
                    extraHeaders = extraHeaders,
                    preferSessionCookie = preferSessionCookie,
                )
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
        endpoint: ServerEndpoint?,
        includeOriginHeader: Boolean,
        extraHeaders: Map<String, String>,
        preferSessionCookie: Boolean = false,
    ): Request {
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json, application/problem+json")

        if (includeOriginHeader) {
            builder.header("Origin", extractOrigin(url))
        }

        if (endpoint != null) {
            val credentials = credentialVault.readCredentials(endpoint.serverId)
            val bearer = credentials?.bearerToken?.trim()?.takeIf { it.isNotEmpty() }
            val cookie = credentials?.sessionCookie?.trim()?.takeIf { it.isNotEmpty() }
            when {
                preferSessionCookie && cookie != null ->
                    builder.header("Cookie", formatSessionCookieHeader(cookie))
                bearer != null -> builder.header("Authorization", "Bearer $bearer")
                cookie != null -> builder.header("Cookie", formatSessionCookieHeader(cookie))
            }
        }

        for ((k, v) in extraHeaders) {
            builder.header(k, v)
        }

        val requestBody = bodyJson?.toRequestBody(JSON_MEDIA_TYPE)
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> if (requestBody != null) builder.delete(requestBody) else builder.delete()
            "POST" -> builder.post(requestBody ?: "".toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> builder.put(requestBody ?: "".toRequestBody(JSON_MEDIA_TYPE))
            "PATCH" -> builder.patch(requestBody ?: "".toRequestBody(JSON_MEDIA_TYPE))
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
        return if (defaultPort) {
            "${url.scheme}://${url.host}"
        } else {
            "${url.scheme}://${url.host}:${url.port}"
        }
    }

    private fun formatSessionCookieHeader(raw: String): String =
        if (raw.contains("=")) raw else "$SESSION_COOKIE_NAME=$raw"

    private fun extractSessionCookie(response: Response): String? {
        for (header in response.headers("Set-Cookie")) {
            val cookiePair = header.substringBefore(";").trim()
            if (cookiePair.startsWith("$SESSION_COOKIE_NAME=", ignoreCase = true)) {
                return cookiePair.substringAfter("=").trim().takeIf { it.isNotEmpty() }
            }
        }
        return null
    }

    private fun authGateFor(serverId: String): SingleFlightAuthGate =
        authLocks.computeIfAbsent(serverId) { SingleFlightAuthGate() }

    private fun <T> decodeJson(serializer: KSerializer<T>, raw: String): T =
        json.decodeFromString(serializer, raw)

    private fun <T> decodeItemsList(serializer: KSerializer<T>, raw: String): List<T> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        return when (element) {
            is JsonArray -> json.decodeFromJsonElement(ListSerializer(serializer), element)
            is JsonObject -> {
                val items = element["items"] ?: element["entries"] ?: return emptyList()
                if (items is JsonArray) {
                    json.decodeFromJsonElement(ListSerializer(serializer), items)
                } else {
                    emptyList()
                }
            }
            else -> emptyList()
        }
    }

    private fun decodeOidcProviders(raw: String): List<OidcProvider> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> element["items"] as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val slug = obj["slug"]?.asStringOrNull() ?: return@mapNotNull null
            val displayName = obj["display_name"]?.asStringOrNull() ?: slug
            val issuer = obj["issuer"]?.asStringOrNull() ?: obj["issuer_url"]?.asStringOrNull()
            val iconUrl = obj["icon_url"]?.asStringOrNull()
            OidcProvider(
                slug = slug,
                displayName = displayName,
                issuer = issuer,
                iconUrl = iconUrl,
            )
        }
    }

    private fun decodeTreeNodes(raw: String): List<FileTreeNode> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["entries"] ?: element["items"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { parseTreeNodeElement(it) }
    }

    private fun parseTreeNodeElement(element: JsonElement): FileTreeNode? {
        val obj = element as? JsonObject ?: return null
        val path = obj["path"]?.asStringOrNull() ?: obj["rel_path"]?.asStringOrNull() ?: return null
        val name = obj["name"]?.asStringOrNull() ?: path.substringAfterLast('/')
        val isDir = obj["is_dir"]?.asBooleanOrNull()
        val kindStr = obj["kind"]?.asStringOrNull()?.lowercase()
        val kind = when {
            isDir == true || kindStr == "directory" || kindStr == "dir" || kindStr == "folder" ->
                FileTreeNodeKind.DIRECTORY
            else -> FileTreeNodeKind.FILE
        }
        val children = (obj["children"] as? JsonArray)?.mapNotNull { parseTreeNodeElement(it) }.orEmpty()
        return FileTreeNode(
            path = path,
            name = name,
            kind = kind,
            sizeBytes = obj["size_bytes"]?.asLongOrNull() ?: 0L,
            mimeType = obj["mime_type"]?.asStringOrNull(),
            updatedAt = obj["updated_at"]?.asStringOrNull(),
            children = children,
        )
    }

    private fun decodeActiveAuthSessions(raw: String): List<ActiveAuthSession> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["items"] ?: element["sessions"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val id = obj["id"]?.asStringOrNull() ?: return@mapNotNull null
            ActiveAuthSession(
                id = id,
                deviceName = obj["device_name"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                    ?: obj["client_label"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
                clientType = obj["client_type"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                    ?: obj["client_kind"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
                ipAddress = obj["ip_address"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                    ?: obj["ip_addr"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
                userAgent = obj["user_agent"]?.asStringOrNull(),
                createdAt = obj["created_at"]?.asStringOrNull(),
                lastSeenAt = obj["last_seen_at"]?.asStringOrNull(),
                expiresAt = obj["expires_at"]?.asStringOrNull(),
                isCurrent = obj["is_current"]?.asBooleanOrNull()
                    ?: obj["current"]?.asBooleanOrNull()
                    ?: false,
            )
        }
    }

    private fun decodeSpaceFileContent(
        raw: String,
        requestedPath: String,
        response: Response,
    ): SpaceFileContent {
        val obj = json.parseToJsonElement(raw.trim()) as? JsonObject
            ?: return decodeJson(SpaceFileContent.serializer(), raw)
        val resolvedPath = obj["path"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
            ?: obj["rel_path"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
            ?: requestedPath
        return SpaceFileContent(
            path = resolvedPath,
            name = obj["name"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: resolvedPath.substringAfterLast('/'),
            content = obj["content"]?.asStringOrNull() ?: "",
            mimeType = obj["mime_type"]?.asStringOrNull(),
            sizeBytes = obj["size_bytes"]?.asLongOrNull() ?: 0L,
            etag = obj["etag"]?.asStringOrNull() ?: response.header("ETag"),
            updatedAt = obj["updated_at"]?.asStringOrNull(),
            sha256 = obj["sha256"]?.asStringOrNull(),
        )
    }

    private fun decodeSearchHits(raw: String): List<SearchHit> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["hits"] ?: element["items"] ?: element["entries"]) as? JsonArray
                ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val id = obj["id"]?.asStringOrNull()
                ?: obj["resource_id"]?.asStringOrNull()
                ?: return@mapNotNull null
            val title = obj["title"]?.asStringOrNull() ?: return@mapNotNull null
            val meta = obj["meta"] as? JsonObject
            val routeHint = obj["route_hint"]?.asStringOrNull()
            val pathFromRouteHint = routeHint?.substringAfter("file=", missingDelimiterValue = "")
                ?.substringBefore("&")
                ?.takeIf { it.isNotBlank() }
            val resolvedPath = obj["path"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: meta?.get("rel_path")?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: pathFromRouteHint
            SearchHit(
                id = id,
                spaceSlug = obj["space_slug"]?.asStringOrNull()
                    ?: obj["space_id"]?.asStringOrNull()
                    ?: "",
                path = resolvedPath,
                title = title,
                snippet = obj["snippet"]?.asStringOrNull()
                    ?: obj["excerpt"]?.asStringOrNull()
                    ?: "",
                resourceUri = obj["resource_uri"]?.asStringOrNull() ?: obj["uri"]?.asStringOrNull(),
                score = obj["score"]?.asDoubleOrNull()
                    ?: obj["rank"]?.asDoubleOrNull()
                    ?: 0.0,
                updatedAt = obj["updated_at"]?.asStringOrNull(),
            )
        }
    }

    private fun decodeApprovalItems(raw: String): List<ApprovalItem> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["items"] ?: element["entries"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { parseApprovalElement(it) }
    }

    private fun decodeApprovalItem(raw: String): ApprovalItem {
        val element = json.parseToJsonElement(raw.trim())
        return parseApprovalElement(element)
            ?: throw IllegalStateException("Invalid approval payload")
    }

    private fun decodeDecideApprovalResponse(raw: String): DecideApprovalResponse {
        val obj = json.parseToJsonElement(raw.trim()) as? JsonObject
            ?: return DecideApprovalResponse()
        val approval = obj["approval"]?.let { parseApprovalElement(it) }
        val status = obj["status"]?.asStringOrNull()?.let(::parseApprovalStatus) ?: approval?.status
        return DecideApprovalResponse(
            id = obj["id"]?.asStringOrNull() ?: approval?.id,
            status = status,
            approval = approval,
        )
    }

    private fun parseApprovalElement(element: JsonElement): ApprovalItem? {
        val obj = element as? JsonObject ?: return null
        val id = obj["id"]?.asStringOrNull() ?: return null
        val title = obj["title"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
            ?: (obj["context_summary"] as? JsonObject)?.get("title")?.asStringOrNull()
            ?: obj["action"]?.asStringOrNull()
            ?: obj["action_kind"]?.asStringOrNull()
            ?: "待处理审批"
        val contextSummary = parseApprovalContextSummary(obj["context_summary"], title)
            .ifBlank { obj["summary"]?.asStringOrNull().orEmpty() }
        val riskLevel = parseApprovalRiskLevel(obj["risk_level"]?.asStringOrNull())
        val status = parseApprovalStatus(obj["status"]?.asStringOrNull()) ?: ApprovalStatus.PENDING
        val scope = (obj["scope"] as? JsonArray)?.mapNotNull { it.asStringOrNull() }.orEmpty()
        val parameters = parseStringMap(obj["parameters"] as? JsonObject)
            .ifEmpty { parseStringMap(obj["payload"] as? JsonObject) }
            .ifEmpty { parseStringMap(obj["payload_json"] as? JsonObject) }

        return ApprovalItem(
            id = id,
            title = title,
            contextSummary = contextSummary,
            riskLevel = riskLevel,
            status = status,
            requestedByName = obj["requested_by_name"]?.asStringOrNull()
                ?: obj["requested_by"]?.asStringOrNull(),
            spaceSlug = obj["space_slug"]?.asStringOrNull()
                ?: obj["space_id"]?.asStringOrNull(),
            actionUri = obj["action_uri"]?.asStringOrNull()
                ?: obj["action_kind"]?.asStringOrNull()
                ?: (obj["context_summary"] as? JsonObject)?.get("action")?.asStringOrNull(),
            scope = scope,
            parameters = parameters,
            createdAt = obj["created_at"]?.asStringOrNull(),
            expiresAt = obj["expires_at"]?.asStringOrNull(),
        )
    }

    private fun parseApprovalContextSummary(element: JsonElement?, title: String): String = when (element) {
        is JsonPrimitive -> element.contentOrNull.orEmpty()
        is JsonObject -> {
            val summary = element["summary"]?.asStringOrNull()?.takeIf { it.isNotBlank() && it != title }
                ?: element["description"]?.asStringOrNull()?.takeIf { it.isNotBlank() && it != title }
            if (summary != null) {
                summary
            } else {
                val extras = element.entries
                    .filter { (k, v) -> k != "title" && k != "summary" && v is JsonPrimitive && !v.contentOrNull.isNullOrBlank() }
                    .map { (k, v) -> "$k: ${v.asStringOrNull()}" }
                if (extras.isNotEmpty()) {
                    extras.joinToString(" · ")
                } else {
                    element["summary"]?.asStringOrNull().orEmpty()
                }
            }
        }
        else -> ""
    }

    private fun parseApprovalRiskLevel(raw: String?): ApprovalRiskLevel = when (raw?.trim()?.lowercase()) {
        "l0", "low" -> ApprovalRiskLevel.L0
        "l1" -> ApprovalRiskLevel.L1
        "l2", "medium", "moderate" -> ApprovalRiskLevel.L2
        "l3", "high", "critical" -> ApprovalRiskLevel.L3
        else -> ApprovalRiskLevel.L2
    }

    private fun parseApprovalStatus(raw: String?): ApprovalStatus? = when (raw?.trim()?.lowercase()) {
        "pending" -> ApprovalStatus.PENDING
        "approved" -> ApprovalStatus.APPROVED
        "rejected" -> ApprovalStatus.REJECTED
        "cancelled", "canceled" -> ApprovalStatus.CANCELLED
        "expired" -> ApprovalStatus.EXPIRED
        else -> null
    }

    private fun parseStringMap(obj: JsonObject?): Map<String, String> {
        if (obj == null) return emptyMap()
        return buildMap {
            for ((k, v) in obj) {
                val str = when (v) {
                    is JsonPrimitive -> v.contentOrNull
                    else -> v.toString()
                }
                if (!str.isNullOrBlank()) {
                    put(k, str)
                }
            }
        }
    }

    private fun decodeApprovalTimeline(raw: String, fallbackApprovalId: String): List<ApprovalTimelineEntry> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["items"] ?: element["entries"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { item ->
            val obj = item as? JsonObject ?: return@mapNotNull null
            val id = obj["id"]?.asStringOrNull() ?: return@mapNotNull null
            val approvalId = obj["approval_id"]?.asStringOrNull() ?: fallbackApprovalId
            val actorName = obj["actor_name"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["actor_type"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: "系统"
            val rawEvent = obj["event"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["action"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: "updated"
            val displayEvent = when (rawEvent.lowercase()) {
                "approval.created" -> "发起审批申请"
                "approval.approved" -> "已批准"
                "approval.rejected" -> "已拒绝"
                "approval.decided" -> "已完成审批"
                "approval.hitl_resumed" -> "已恢复后续执行"
                "approval.cancelled" -> "已撤销"
                "approval.expired" -> "已过期"
                else -> rawEvent
            }
            val detailObj = obj["detail"] as? JsonObject
            val note = obj["note"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: detailObj?.get("note")?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: detailObj?.get("decision_note")?.asStringOrNull()?.takeIf { it.isNotBlank() }
            val createdAt = obj["created_at"]?.asStringOrNull() ?: ""
            ApprovalTimelineEntry(
                id = id,
                approvalId = approvalId,
                actorName = actorName,
                event = displayEvent,
                note = note,
                createdAt = createdAt,
            )
        }
    }

    private fun validationFailure(title: String, detail: String?): AppResult.Failure =
        AppResult.Failure(
            NetworkErrorMapper.toHumanError(
                ApiProblemException(
                    ProblemError(
                        code = "validation_failed",
                        status = 422,
                        title = title,
                        detail = detail,
                    ),
                ),
                errorLocale,
            ),
        )

    private fun decodeConversations(raw: String): List<ConversationSummary> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["conversations"] ?: element["items"] ?: element["entries"]) as? JsonArray
                ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull(::parseConversationElement)
    }

    private fun decodeConversation(raw: String): ConversationSummary {
        val element = json.parseToJsonElement(raw.trim())
        val target = (element as? JsonObject)?.get("conversation") ?: element
        return parseConversationElement(target)
            ?: throw IllegalStateException("Invalid conversation payload")
    }

    private fun parseConversationElement(element: JsonElement): ConversationSummary? {
        val obj = element as? JsonObject ?: return null
        val id = obj["id"]?.asStringOrNull() ?: return null
        val title = obj["title"]?.asStringOrNull() ?: ""
        return ConversationSummary(
            id = id,
            title = title,
            spaceSlug = obj["space_slug"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["space_id"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
            lastMessagePreview = obj["last_message_preview"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["topic"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
            unreadCount = obj["unread_count"]?.asIntOrNull()
                ?: obj["pending_approval_count"]?.asIntOrNull()
                ?: 0,
            updatedAt = obj["updated_at"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["last_message_at"]?.asStringOrNull()?.takeIf { it.isNotBlank() },
            isPinned = obj["is_pinned"]?.asBooleanOrNull()
                ?: obj["pinned"]?.asBooleanOrNull()
                ?: false,
        )
    }

    private fun decodeUnreadSummary(raw: String): ConversationUnreadSummary {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ConversationUnreadSummary()
        val obj = json.parseToJsonElement(trimmed) as? JsonObject ?: return ConversationUnreadSummary()
        val arr = (obj["conversations"] ?: obj["items"]) as? JsonArray
        val items = arr?.mapNotNull { item ->
            runCatching { json.decodeFromJsonElement(ConversationUnreadItem.serializer(), item) }.getOrNull()
        }.orEmpty()
        return ConversationUnreadSummary(
            totalUnread = obj["total_unread"]?.asIntOrNull() ?: items.sumOf { it.unreadCount },
            totalUnreadMentions = obj["total_unread_mentions"]?.asIntOrNull() ?: items.sumOf { it.unreadMentionsCount },
            items = items,
        )
    }

    private fun decodeMessages(raw: String, fallbackConversationId: String): List<ChatMessage> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val element = json.parseToJsonElement(trimmed)
        val array = when (element) {
            is JsonArray -> element
            is JsonObject -> (element["messages"] ?: element["items"]) as? JsonArray ?: return emptyList()
            else -> return emptyList()
        }
        return array.mapNotNull { parseChatMessageElement(it, fallbackConversationId) }
    }

    private fun decodeSendMessageResult(
        raw: String,
        fallbackConversationId: String,
        contentType: String? = null,
    ): SendMessageResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return SendMessageResult()
        if (contentType?.contains("text/event-stream", ignoreCase = true) == true ||
            trimmed.startsWith("event:") ||
            trimmed.startsWith("data:")
        ) {
            return decodeSendMessageSseStream(trimmed, fallbackConversationId)
        }
        val obj = json.parseToJsonElement(trimmed) as? JsonObject ?: return SendMessageResult()
        val convObj = obj["conversation"] as? JsonObject
        val conversation = convObj?.let(::parseConversationElement)
        val run = (obj["run"] as? JsonObject)?.let(::parseAgentRunSummary)
        val userMsg = obj["user_message"]?.let { parseChatMessageElement(it, fallbackConversationId) }
            ?: obj["message"]?.let { parseChatMessageElement(it, fallbackConversationId) }
            ?: if (obj.containsKey("content_md") || obj.containsKey("sender_type")) {
                parseChatMessageElement(obj, fallbackConversationId)
            } else {
                null
            }
        val lastSeq = userMsg?.seq
            ?: convObj?.get("last_seq")?.asLongOrNull()
            ?: obj["last_seq"]?.asLongOrNull()
            ?: obj["seq"]?.asLongOrNull()
        return SendMessageResult(
            conversation = conversation,
            run = run,
            userMessage = userMsg,
            lastSeq = lastSeq,
        )
    }

    private fun decodeSendMessageSseStream(
        rawSse: String,
        fallbackConversationId: String,
    ): SendMessageResult {
        var userMsg: ChatMessage? = null
        var runSummary: AgentRunSummary? = null
        var lastSeq: Long? = null
        val assistantText = StringBuilder()

        for (line in rawSse.lineSequence()) {
            val clean = line.trim()
            if (!clean.startsWith("data:")) continue
            val payload = clean.removePrefix("data:").trim()
            if (!payload.startsWith("{")) continue
            val obj = runCatching { json.parseToJsonElement(payload) as? JsonObject }.getOrNull() ?: continue
            val seq = obj["rev"]?.asLongOrNull() ?: obj["seq"]?.asLongOrNull()
            if (seq != null) lastSeq = seq
            if (userMsg == null) {
                obj["user_message"]?.let { userMsg = parseChatMessageElement(it, fallbackConversationId) }
            }
            val delta = obj["delta"]?.asStringOrNull() ?: obj["text"]?.asStringOrNull()
            if (!delta.isNullOrEmpty()) {
                assistantText.append(delta)
            }
            val msgObj = obj["message"] as? JsonObject
            if (msgObj != null) {
                val parsed = parseChatMessageElement(msgObj, fallbackConversationId)
                if (parsed?.role == ChatMessageRole.USER && userMsg == null) {
                    userMsg = parsed
                } else if (parsed?.role == ChatMessageRole.ASSISTANT) {
                    runSummary = AgentRunSummary(
                        id = parsed.runId ?: parsed.id,
                        status = "completed",
                        output = parsed.content.ifBlank { assistantText.toString() },
                    )
                }
            }
            if (runSummary == null && obj["run_id"]?.asStringOrNull() != null) {
                runSummary = AgentRunSummary(
                    id = obj["run_id"]?.asStringOrNull().orEmpty(),
                    status = obj["status"]?.asStringOrNull() ?: "completed",
                    output = assistantText.toString().takeIf { it.isNotEmpty() },
                )
            }
        }
        if (runSummary == null && assistantText.isNotEmpty()) {
            runSummary = AgentRunSummary(
                id = "stream_$fallbackConversationId",
                status = "completed",
                output = assistantText.toString(),
            )
        }
        return SendMessageResult(
            run = runSummary,
            userMessage = userMsg,
            lastSeq = lastSeq ?: userMsg?.seq,
        )
    }

    private fun decodeTriggerConversationRunResult(
        raw: String,
        fallbackConversationId: String,
    ): TriggerConversationRunResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return TriggerConversationRunResult()
        val obj = json.parseToJsonElement(trimmed) as? JsonObject ?: return TriggerConversationRunResult()
        val run = (obj["run"] as? JsonObject)?.let(::parseAgentRunSummary)
        val scope = obj["visibility_scope"]?.let {
            runCatching { json.decodeFromJsonElement(VisibilityScopeDto.serializer(), it) }.getOrNull()
        }
        val message = obj["message"]?.let { parseChatMessageElement(it, fallbackConversationId) }
        return TriggerConversationRunResult(
            run = run,
            visibilityScope = scope,
            message = message,
        )
    }

    private fun parseAgentRunSummary(obj: JsonObject): AgentRunSummary? {
        val id = obj["id"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
            ?: obj["run_id"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
            ?: return null
        return AgentRunSummary(
            id = id,
            status = obj["status"]?.asStringOrNull()?.takeIf { it.isNotBlank() } ?: "running",
            startedAt = obj["started_at"]?.asStringOrNull(),
            summary = obj["summary"]?.asStringOrNull(),
            output = obj["output"]?.asStringOrNull(),
        )
    }

    private fun parseStopConversationFlag(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return true
        val obj = runCatching { json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
            ?: return true
        return obj["all_stopped"]?.asBooleanOrNull()
            ?: obj["aborted"]?.asBooleanOrNull()
            ?: obj["canceled"]?.asBooleanOrNull()
            ?: true
    }

    private fun parseChatMessageElement(
        element: JsonElement,
        fallbackConversationId: String,
    ): ChatMessage? {
        val obj = element as? JsonObject ?: return null
        val resolvedSenderName = extractChatSenderName(obj)
        // Try direct model decode first if canonical fields (content + role) are present
        val direct = runCatching {
            if (obj.containsKey("content") && obj.containsKey("role") && obj["id"] is JsonPrimitive) {
                json.decodeFromJsonElement(ChatMessage.serializer(), obj)
            } else {
                null
            }
        }.getOrNull()
        if (direct != null) {
            return if (direct.senderName.isNullOrBlank() && resolvedSenderName != null) {
                direct.copy(senderName = resolvedSenderName)
            } else {
                direct
            }
        }

        val id = obj["id"]?.asStringOrNull() ?: return null
        val convId = obj["conversation_id"]?.asStringOrNull() ?: fallbackConversationId
        val roleStr = (obj["role"]?.asStringOrNull() ?: obj["sender_type"]?.asStringOrNull())?.lowercase()
        val role = when (roleStr) {
            "assistant", "agent" -> ChatMessageRole.ASSISTANT
            "system" -> ChatMessageRole.SYSTEM
            "tool" -> ChatMessageRole.TOOL
            else -> ChatMessageRole.USER
        }
        val content = obj["content"]?.asStringOrNull()
            ?: obj["content_md"]?.asStringOrNull()
            ?: ""
        val isStreaming = obj["is_streaming"]?.asBooleanOrNull()
            ?: (obj["status"]?.asStringOrNull()?.equals("streaming", ignoreCase = true) == true)
        val toolSteps = parseToolSteps(obj)
        return ChatMessage(
            id = id,
            conversationId = convId,
            role = role,
            content = content,
            thinking = obj["thinking"]?.asStringOrNull(),
            toolSteps = toolSteps,
            createdAt = obj["created_at"]?.asStringOrNull() ?: obj["sent_at"]?.asStringOrNull(),
            runId = obj["run_id"]?.asStringOrNull(),
            isStreaming = isStreaming,
            seq = obj["seq"]?.asLongOrNull(),
            senderName = resolvedSenderName,
        )
    }

    private fun extractChatSenderName(obj: JsonObject): String? {
        val directCandidates = listOf(
            obj["sender_name"],
            obj["agent_name"],
            obj["author_display_name"],
            obj["sender_display_name"],
            obj["agent_display_name"],
            obj["agent_slug"],
        )
        for (candidate in directCandidates) {
            val text = candidate?.asStringOrNull()?.trim()
            if (!text.isNullOrEmpty()) return text
        }
        val senderObj = obj["sender"] as? JsonObject
        if (senderObj != null) {
            val nested = senderObj["display_name"]?.asStringOrNull()?.trim()
                ?: senderObj["name"]?.asStringOrNull()?.trim()
            if (!nested.isNullOrEmpty()) return nested
        }
        return null
    }

    private fun parseToolSteps(obj: JsonObject): List<ChatToolStep> {
        val directSteps = obj["tool_steps"] as? JsonArray
        if (directSteps != null) {
            return runCatching {
                json.decodeFromJsonElement(ListSerializer(ChatToolStep.serializer()), directSteps)
            }.getOrDefault(emptyList())
        }
        val toolCalls = (obj["tool_meta"] as? JsonObject)?.get("tool_calls") as? JsonArray ?: return emptyList()
        return toolCalls.mapIndexedNotNull { idx, item ->
            val call = item as? JsonObject ?: return@mapIndexedNotNull null
            val toolName = call["tool_name"]?.asStringOrNull() ?: "tool"
            val id = call["tool_call_id"]?.asStringOrNull() ?: "tool_${idx + 1}"
            val statusStr = call["status"]?.asStringOrNull()?.lowercase()
            val status = when (statusStr) {
                "failed", "error" -> ChatToolStepStatus.FAILED
                "running", "pending" -> ChatToolStepStatus.RUNNING
                else -> ChatToolStepStatus.COMPLETED
            }
            val summary = call["summary"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: call["human_summary"]?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: "查阅工作区资料"
            ChatToolStep(
                id = id,
                toolName = toolName,
                humanSummary = summary,
                status = status,
                durationMs = call["duration_ms"]?.asLongOrNull(),
            )
        }
    }

    private fun parseBooleanFlag(raw: String, key: String, default: Boolean): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return default
        val obj = runCatching { json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
            ?: return default
        return obj[key]?.asBooleanOrNull() ?: default
    }

    private fun JsonElement.asStringOrNull(): String? =
        (this as? JsonPrimitive)?.contentOrNull

    private fun JsonElement.asBooleanOrNull(): Boolean? =
        (this as? JsonPrimitive)?.booleanOrNull

    private fun JsonElement.asIntOrNull(): Int? =
        (this as? JsonPrimitive)?.intOrNull

    private fun JsonElement.asLongOrNull(): Long? =
        (this as? JsonPrimitive)?.longOrNull

    private fun JsonElement.asDoubleOrNull(): Double? =
        (this as? JsonPrimitive)?.doubleOrNull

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

    private fun buildClarifyAnswersMap(
        questionId: String,
        request: SubmitClarificationRequest,
    ): Map<String, JsonElement> {
        request.answers?.let { return it }
        val cleanSelected = request.selectedOptions.map { it.trim() }.filter { it.isNotEmpty() }
        val cleanText = request.text?.trim()?.takeIf { it.isNotEmpty() }
        val cleanAnswer = request.answer?.trim()?.takeIf { it.isNotEmpty() }
        val value: JsonElement? = when {
            cleanSelected.isNotEmpty() && cleanText != null -> JsonObject(
                mapOf(
                    "selected_options" to JsonArray(cleanSelected.map { JsonPrimitive(it) }),
                    "text" to JsonPrimitive(cleanText),
                ),
            )
            cleanSelected.isNotEmpty() -> {
                if (cleanSelected.size == 1) {
                    JsonPrimitive(cleanSelected.first())
                } else {
                    JsonArray(cleanSelected.map { JsonPrimitive(it) })
                }
            }
            cleanText != null -> JsonPrimitive(cleanText)
            cleanAnswer != null -> JsonPrimitive(cleanAnswer)
            else -> null
        }
        return if (value != null) mapOf(questionId to value) else emptyMap()
    }

    @Serializable
    private data class ClarifyAgentRunWirePayload(
        val answers: Map<String, JsonElement>,
    )

    companion object {
        private const val TAG = "OkHttpFdbaseApiClient"
        const val SESSION_COOKIE_NAME = "fdbase_session"
        const val HUB_CHAT_PLUGIN_SLUG = WorkspaceCapabilityDiscovery.HUB_CHAT_PLUGIN_SLUG
        const val MAX_SPACE_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB streaming cap
        const val MAX_ONTOLOGY_BATCH_QUERY_ITEMS = 32
        private const val MAX_ERROR_BODY_BYTES = 64 * 1024
        private const val BINARY_SNIFF_BYTES = 8 * 1024
        private const val MAX_PATH_SEGMENT_LEN = 128
        private val BINARY_MIME_TYPES = setOf(
            "application/octet-stream",
            "application/pdf",
            "application/zip",
            "application/gzip",
            "application/x-gzip",
            "application/x-tar",
            "application/x-7z-compressed",
            "application/x-rar-compressed",
            "application/wasm",
            "application/java-archive",
        )
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val EXTENSION_SLUG_REGEX = Regex("^[a-z][a-z0-9-]{0,63}$")
        private val ALLOWED_EXTENSION_METHODS = setOf("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD")

        /**
         * Validates and normalizes a single untrusted path segment (e.g., `conversation_id`, `run_id`),
         * rejecting empty values, slashes, backslashes, dot traversal (`..`, `%2e%2e`, `%252e%252e`),
         * query/fragment delimiters, control characters, and malformed percent-encoding.
         */
        fun sanitizePathSegment(raw: String, label: String = "path segment"): String {
            val trimmed = raw.trim()
            require(trimmed.isNotEmpty() && trimmed.length <= MAX_PATH_SEGMENT_LEN) {
                "$label must be 1..$MAX_PATH_SEGMENT_LEN characters"
            }
            require(!trimmed.contains('?') && !trimmed.contains('#') && !trimmed.contains('%')) {
                "$label must not contain query, fragment, or percent-encoded sequences"
            }

            val variants = mutableListOf(trimmed)
            var current = trimmed
            repeat(3) {
                val decoded = strictPercentDecode(current)
                    ?: throw IllegalArgumentException("$label contains malformed percent-encoding or control characters")
                if (decoded == current) return@repeat
                variants.add(decoded)
                current = decoded
            }
            val extra = strictPercentDecode(current)
            require(extra != null && extra == current) {
                "$label contains excessive nested percent-encoding"
            }

            for (candidate in variants) {
                require(
                    candidate.isNotEmpty() &&
                        candidate != "." &&
                        !candidate.contains("..") &&
                        !candidate.contains('/') &&
                        !candidate.contains('\\') &&
                        candidate.none { it.code < 0x20 || it.code == 0x7F },
                ) {
                    "$label contains an unsafe path segment"
                }
            }
            return current
        }

        /**
         * Resolves and validates a canonical control-plane extension proxy route:
         * `/api/v1/ext/routes/<slug>/<subpath>`.
         *
         * Rejects non-canonical plugin slugs, path traversal (`..`, `%2e%2e`, `%252e%252e`),
         * backslashes, control characters, malformed percent-encoding, and query/fragment delimiters.
         */
        fun resolveExtensionRouteSegments(slug: String, path: String): List<String> {
            val trimmedSlug = slug.trim()
            require(EXTENSION_SLUG_REGEX.matches(trimmedSlug)) {
                "Extension slug must match ^[a-z][a-z0-9-]{0,63}$"
            }

            val trimmedPath = path.trim()
            require(!trimmedPath.contains('?') && !trimmedPath.contains('#')) {
                "Extension route path must not contain query or fragment delimiters"
            }

            val variants = mutableListOf(trimmedPath)
            var current = trimmedPath
            repeat(3) {
                val decoded = strictPercentDecode(current)
                    ?: throw IllegalArgumentException("Extension route path contains malformed percent-encoding or control characters")
                if (decoded == current) return@repeat
                variants.add(decoded)
                current = decoded
            }
            val extra = strictPercentDecode(current)
            require(extra != null && extra == current) {
                "Extension route path contains excessive nested percent-encoding"
            }

            for (candidate in variants) {
                require(!candidate.contains('\\') && candidate.none { it.code < 0x20 || it.code == 0x7F }) {
                    "Extension route path contains illegal characters"
                }
                for (seg in candidate.split('/')) {
                    require(seg != "." && seg != "..") {
                        "Extension route path must not contain dot segments"
                    }
                }
            }

            val subSegments = trimmedPath
                .split('/')
                .filter { it.isNotEmpty() }
                .map { rawSeg ->
                    val decoded = strictPercentDecode(rawSeg)
                        ?: throw IllegalArgumentException("Extension route contains malformed segment")
                    require(
                        decoded.isNotEmpty() &&
                            decoded != "." &&
                            decoded != ".." &&
                            !decoded.contains('/') &&
                            !decoded.contains('\\'),
                    ) {
                        "Extension route contains an unsafe path segment"
                    }
                    decoded
                }

            return listOf("api", "v1", "ext", "routes", trimmedSlug) + subSegments
        }

        private fun strictPercentDecode(input: String): String? {
            val bytes = ArrayList<Byte>(input.length)
            val utf8 = input.toByteArray(Charsets.UTF_8)
            var idx = 0
            while (idx < utf8.size) {
                val b = utf8[idx].toInt() and 0xFF
                if (b == 0x25) { // '%'
                    if (idx + 2 >= utf8.size) return null
                    val hi = hexNibble(utf8[idx + 1].toInt() and 0xFF) ?: return null
                    val lo = hexNibble(utf8[idx + 2].toInt() and 0xFF) ?: return null
                    bytes.add(((hi shl 4) or lo).toByte())
                    idx += 3
                } else {
                    bytes.add(b.toByte())
                    idx += 1
                }
            }
            val decoded = String(bytes.toByteArray(), Charsets.UTF_8)
            if (decoded.any { it.code < 0x20 || it.code == 0x7F }) return null
            return decoded
        }

        private fun hexNibble(byte: Int): Int? = when (byte) {
            in 0x30..0x39 -> byte - 0x30
            in 0x41..0x46 -> byte - 0x41 + 10
            in 0x61..0x66 -> byte - 0x61 + 10
            else -> null
        }
    }
}
