package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.SseFrame
import com.fdbase.mobile.core.model.WorkspaceCapabilityDiscovery
import com.fdbase.mobile.core.security.CredentialVault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedReader
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * Exposes application foreground/background state so [FdbSseClient] can suspend
 * streaming after a grace period in background and resume with `Last-Event-ID`.
 */
interface AppForegroundState {
    val isForeground: StateFlow<Boolean>
}

class MutableAppForegroundState(initialForeground: Boolean = true) : AppForegroundState {
    private val _isForeground = MutableStateFlow(initialForeground)
    override val isForeground: StateFlow<Boolean> = _isForeground.asStateFlow()

    fun setForeground(foreground: Boolean) {
        _isForeground.value = foreground
    }
}

/**
 * Computes reconnect delay (in milliseconds) for a 0-based retry [attempt].
 */
fun interface SseReconnectBackoff {
    fun nextDelayMs(attempt: Int): Long
}

/**
 * Full-jitter exponential backoff (`1s -> 2s -> 4s -> 8s -> max 30s`).
 */
class FullJitterExponentialBackoff(
    private val initialDelayMs: Long = 1_000L,
    private val maxDelayMs: Long = 30_000L,
    private val jitterProvider: () -> Double = { Random.nextDouble(0.5, 1.0) },
) : SseReconnectBackoff {
    override fun nextDelayMs(attempt: Int): Long {
        val safeAttempt = attempt.coerceIn(0, 10)
        val raw = initialDelayMs * 2.0.pow(safeAttempt.toDouble())
        val capped = min(maxDelayMs.toDouble(), raw)
        val factor = jitterProvider().coerceIn(0.0, 1.0)
        return (capped * factor).toLong().coerceAtLeast(1L)
    }
}

/**
 * Lifecycle-aware HTTP SSE engine for FDBase real-time event streams
 * (`/api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events` and `/api/v1/auth/events`).
 *
 * Guarantees:
 * - Tracks `Last-Event-ID`, `X-Last-Event-ID`, and `after_seq` across reconnects.
 * - Full-jitter exponential backoff (`1s -> 2s -> 4s -> 8s -> max 30s`).
 * - Immediately terminates without retry on HTTP 401/403 or `auth_revoked` / `kill_switch` events.
 * - Immediately terminates without retry on HTTP 404/501 for optional plugin routes (emitting
 *   [EVENT_PLUGIN_UNAVAILABLE]) so clients degrade gracefully when `workspace-hub-chat` is absent.
 * - Disconnects after [backgroundGracePeriodMs] (default 15s) in background and resumes
 *   immediately on foreground return with `Last-Event-ID`.
 */
class FdbSseClient(
    baseHttpClient: OkHttpClient,
    private val credentialVault: CredentialVault,
    private val foregroundState: AppForegroundState = MutableAppForegroundState(true),
    private val backoff: SseReconnectBackoff = FullJitterExponentialBackoff(),
    private val backgroundGracePeriodMs: Long = DEFAULT_BACKGROUND_GRACE_MS,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val json: Json = FdbNetworkJson.instance,
    private val readTimeoutMs: Long = DEFAULT_READ_TIMEOUT_MS,
) {
    constructor(
        baseHttpClient: OkHttpClient,
        credentialVault: CredentialVault,
        dispatchers: AppDispatchers,
        foregroundState: AppForegroundState = MutableAppForegroundState(true),
        backoff: SseReconnectBackoff = FullJitterExponentialBackoff(),
        backgroundGracePeriodMs: Long = DEFAULT_BACKGROUND_GRACE_MS,
        json: Json = FdbNetworkJson.instance,
        readTimeoutMs: Long = DEFAULT_READ_TIMEOUT_MS,
    ) : this(
        baseHttpClient = baseHttpClient,
        credentialVault = credentialVault,
        foregroundState = foregroundState,
        backoff = backoff,
        backgroundGracePeriodMs = backgroundGracePeriodMs,
        ioDispatcher = dispatchers.io,
        json = json,
        readTimeoutMs = readTimeoutMs,
    )
    private val sseHttpClient: OkHttpClient = baseHttpClient.newBuilder()
        .readTimeout(readTimeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
        .retryOnConnectionFailure(false)
        .build()

    /**
     * Subscribes to the global monotonic `rev` SSE event bus (`GET /api/v1/events/stream?since=<rev>`).
     *
     * Tracks monotonic `rev` across reconnects via both `?since=<rev>` and `Last-Event-ID`.
     * Emits `resync_required` when the client cursor falls outside the 512-event server ring buffer.
     */
    fun streamEvents(
        endpoint: ServerEndpoint,
        initialSinceRev: Long? = null,
        spaceId: String? = null,
    ): Flow<SseFrame> {
        val cleanSpaceId = spaceId?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            try {
                OkHttpFdbaseApiClient.sanitizePathSegment(raw, "space_id")
            } catch (ex: IllegalArgumentException) {
                FdbLogger.w(TAG, "Rejected unsafe space_id for events stream; refusing to connect", ex)
                return emptyFlow()
            }
        }
        return stream(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "events", "stream"),
            initialLastEventId = initialSinceRev?.toString(),
            initialAfterSeq = initialSinceRev,
            queryParams = buildMap {
                if (cleanSpaceId != null) put("space_id", cleanSpaceId)
            },
            cursorQueryParam = CURSOR_PARAM_SINCE,
            terminateOnNotFound = false,
        )
    }

    /**
     * Streams a user message and assistant response over native `fdbase` POST SSE
     * (`POST /api/v1/conversations/{id}/messages/stream`).
     *
     * Never auto-retries on disconnect to guarantee at-most-once message submission.
     */
    fun streamConversationMessage(
        endpoint: ServerEndpoint,
        conversationId: String,
        request: StreamMessageRequest,
        idempotencyKey: String? = null,
    ): Flow<SseFrame> {
        val cleanConvId = try {
            OkHttpFdbaseApiClient.sanitizePathSegment(conversationId, "conversation_id")
        } catch (ex: IllegalArgumentException) {
            FdbLogger.w(TAG, "Rejected unsafe conversation_id for POST SSE message stream", ex)
            return emptyFlow()
        }
        val bodyJson = json.encodeToString(StreamMessageRequest.serializer(), request)
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return stream(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "conversations", cleanConvId, "messages", "stream"),
            cursorQueryParam = null,
            method = "POST",
            bodyJson = bodyJson,
            extraHeaders = headers,
            terminateOnNotFound = true,
            reconnectOnDisconnect = false,
        )
    }

    fun streamConversationEvents(
        endpoint: ServerEndpoint,
        conversationId: String,
        initialAfterSeq: Long? = null,
        runId: String? = null,
        pluginSlug: String = WorkspaceCapabilityDiscovery.HUB_CHAT_PLUGIN_SLUG,
        waitMs: Int? = null,
    ): Flow<SseFrame> {
        val segments = try {
            val cleanConvId = OkHttpFdbaseApiClient.sanitizePathSegment(conversationId, "conversation_id")
            OkHttpFdbaseApiClient.resolveExtensionRouteSegments(
                slug = pluginSlug,
                path = "conversations/$cleanConvId/events",
            )
        } catch (ex: IllegalArgumentException) {
            FdbLogger.w(TAG, "Rejected unsafe conversation SSE path; refusing to connect", ex)
            return emptyFlow()
        }

        return stream(
            endpoint = endpoint,
            pathSegments = segments,
            initialLastEventId = initialAfterSeq?.toString(),
            initialAfterSeq = initialAfterSeq,
            queryParams = buildMap {
                if (!runId.isNullOrBlank()) put("run_id", runId)
                if (waitMs != null && waitMs > 0) put("wait_ms", waitMs.coerceAtMost(MAX_PLUGIN_WAIT_MS).toString())
            },
            terminateOnNotFound = true,
        )
    }

    fun streamAuthEvents(
        endpoint: ServerEndpoint,
        initialLastEventId: String? = null,
    ): Flow<SseFrame> = stream(
        endpoint = endpoint,
        pathSegments = listOf("api", "v1", "auth", "events"),
        initialLastEventId = initialLastEventId,
        initialAfterSeq = initialLastEventId?.toLongOrNull(),
    )

    fun streamAgentRunEvents(
        endpoint: ServerEndpoint,
        runId: String,
        initialLastEventId: String? = null,
    ): Flow<SseFrame> {
        val cleanRunId = try {
            OkHttpFdbaseApiClient.sanitizePathSegment(runId, "run_id")
        } catch (ex: IllegalArgumentException) {
            FdbLogger.w(TAG, "Rejected unsafe agent run SSE path; refusing to connect", ex)
            return emptyFlow()
        }
        return stream(
            endpoint = endpoint,
            pathSegments = listOf("api", "v1", "agent", "runs", cleanRunId, "events"),
            initialLastEventId = initialLastEventId,
            initialAfterSeq = initialLastEventId?.toLongOrNull(),
            terminateOnNotFound = true,
        )
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    fun stream(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        initialLastEventId: String? = null,
        initialAfterSeq: Long? = null,
        queryParams: Map<String, String> = emptyMap(),
        terminateOnNotFound: Boolean = false,
        cursorQueryParam: String? = CURSOR_PARAM_AFTER_SEQ,
        method: String = "GET",
        bodyJson: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        reconnectOnDisconnect: Boolean = true,
    ): Flow<SseFrame> = channelFlow {
        var lastEventId: String? = initialLastEventId
        var lastSeq: Long? = initialAfterSeq
        var retryAttempt = 0
        var serverRetryMs: Long? = null

        while (currentCoroutineContext().isActive) {
            if (!foregroundState.isForeground.value) {
                foregroundState.isForeground.filter { it }.first()
                retryAttempt = 0
            }

            val activeCallRef = AtomicReference<Call?>(null)
            val attemptCancelled = AtomicBoolean(false)
            val suspendedForBackground = AtomicBoolean(false)

            val outcome = coroutineScope {
                val cancelWatcher = launch(start = CoroutineStart.UNDISPATCHED) {
                    try {
                        awaitCancellation()
                    } finally {
                        attemptCancelled.set(true)
                        activeCallRef.getAndSet(null)?.cancel()
                    }
                }
                val bgWatcher = launch {
                    foregroundState.isForeground.collectLatest { isFg ->
                        if (!isFg) {
                            delay(backgroundGracePeriodMs)
                            if (!foregroundState.isForeground.value) {
                                suspendedForBackground.set(true)
                                activeCallRef.getAndSet(null)?.cancel()
                            }
                        }
                    }
                }

                try {
                    withContext(ioDispatcher) {
                        connectOnce(
                            endpoint = endpoint,
                            pathSegments = pathSegments,
                            queryParams = queryParams,
                            lastEventId = lastEventId,
                            lastSeq = lastSeq,
                            cursorQueryParam = cursorQueryParam,
                            method = method,
                            bodyJson = bodyJson,
                            extraHeaders = extraHeaders,
                            terminateOnNotFound = terminateOnNotFound,
                            activeCallRef = activeCallRef,
                            attemptCancelled = attemptCancelled,
                            suspendedForBackground = suspendedForBackground,
                            onHeaderLastEventId = { headerId ->
                                val parsed = headerId.toLongOrNull()
                                val currentParsed = lastEventId?.toLongOrNull()
                                if (parsed != null && parsed > 0L && (currentParsed == null || parsed > currentParsed)) {
                                    lastEventId = headerId
                                } else if (parsed == null && lastEventId.isNullOrBlank()) {
                                    lastEventId = headerId
                                }
                            },
                            onFrame = { frame ->
                                if (!frame.id.isNullOrBlank()) {
                                    lastEventId = frame.id
                                }
                                val seq = frame.seq ?: frame.id?.toLongOrNull() ?: extractSeqFromData(frame.data)
                                if (seq != null) {
                                    lastSeq = seq
                                    val currentIdLong = lastEventId?.toLongOrNull()
                                    if (lastEventId == null || (currentIdLong != null && seq > currentIdLong)) {
                                        lastEventId = seq.toString()
                                    }
                                }
                                val frameRetry = frame.retryMs
                                if (frameRetry != null && frameRetry > 0L) {
                                    serverRetryMs = frameRetry
                                }
                                retryAttempt = 0
                                send(frame)
                            },
                        )
                    }
                } finally {
                    bgWatcher.cancel()
                    cancelWatcher.cancel()
                    activeCallRef.getAndSet(null)?.cancel()
                }
            }

            when (outcome) {
                is StreamAttemptOutcome.TerminalEvent -> break
                is StreamAttemptOutcome.AuthTerminated -> {
                    send(
                        SseFrame(
                            id = lastEventId,
                            event = EVENT_AUTH_REVOKED,
                            data = """{"status":${outcome.status}}""",
                            seq = lastSeq,
                        ),
                    )
                    break
                }
                is StreamAttemptOutcome.PluginUnavailable -> {
                    send(
                        SseFrame(
                            id = lastEventId,
                            event = EVENT_PLUGIN_UNAVAILABLE,
                            data = """{"status":${outcome.status}}""",
                            seq = lastSeq,
                        ),
                    )
                    break
                }
                is StreamAttemptOutcome.Disconnected -> {
                    if (!reconnectOnDisconnect) {
                        break
                    }
                    if (suspendedForBackground.get() || !foregroundState.isForeground.value) {
                        // Wait silently for foreground return; reconnect immediately when back
                        continue
                    }
                    val waitMs = serverRetryMs ?: backoff.nextDelayMs(retryAttempt)
                    serverRetryMs = null
                    retryAttempt++
                    delay(waitMs)
                }
            }
        }
    }

    private sealed interface StreamAttemptOutcome {
        data object TerminalEvent : StreamAttemptOutcome
        data class AuthTerminated(val status: Int) : StreamAttemptOutcome
        data class PluginUnavailable(val status: Int) : StreamAttemptOutcome
        data class Disconnected(val reason: String?) : StreamAttemptOutcome
    }

    private suspend fun connectOnce(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        queryParams: Map<String, String>,
        lastEventId: String?,
        lastSeq: Long?,
        cursorQueryParam: String?,
        method: String,
        bodyJson: String?,
        extraHeaders: Map<String, String>,
        terminateOnNotFound: Boolean,
        activeCallRef: AtomicReference<Call?>,
        attemptCancelled: AtomicBoolean,
        suspendedForBackground: AtomicBoolean,
        onHeaderLastEventId: (String) -> Unit,
        onFrame: suspend (SseFrame) -> Unit,
    ): StreamAttemptOutcome {
        val base = endpoint.baseUrl.trim().trimEnd('/').toHttpUrlOrNull()
            ?: return StreamAttemptOutcome.Disconnected("Invalid URL")
        val urlBuilder = base.newBuilder()
        for (segment in pathSegments) {
            urlBuilder.addPathSegment(segment)
        }
        for ((k, v) in queryParams) {
            urlBuilder.addQueryParameter(k, v)
        }
        if (lastSeq != null && !cursorQueryParam.isNullOrBlank()) {
            urlBuilder.addQueryParameter(cursorQueryParam, lastSeq.toString())
        }
        val url = urlBuilder.build()

        val reqBuilder = Request.Builder()
            .url(url)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")

        if (!lastEventId.isNullOrBlank()) {
            reqBuilder.header("Last-Event-ID", lastEventId)
        }
        for ((k, v) in extraHeaders) {
            reqBuilder.header(k, v)
        }

        val credentials = credentialVault.readCredentials(endpoint.serverId)
        val bearer = credentials?.bearerToken?.trim()?.takeIf { it.isNotEmpty() }
        val cookie = credentials?.sessionCookie?.trim()?.takeIf { it.isNotEmpty() }
        when {
            bearer != null -> reqBuilder.header("Authorization", "Bearer $bearer")
            cookie != null -> {
                val cookieHeader = if (cookie.contains("=")) {
                    cookie
                } else {
                    "${OkHttpFdbaseApiClient.SESSION_COOKIE_NAME}=$cookie"
                }
                reqBuilder.header("Cookie", cookieHeader)
                reqBuilder.header("Origin", extractOrigin(url))
            }
        }
        if (method.equals("POST", ignoreCase = true)) {
            reqBuilder.header("Origin", extractOrigin(url))
            reqBuilder.post((bodyJson ?: "{}").toRequestBody(JSON_MEDIA_TYPE))
        }

        val call = sseHttpClient.newCall(reqBuilder.build())
        activeCallRef.set(call)
        if (attemptCancelled.get() || !currentCoroutineContext().isActive) {
            activeCallRef.compareAndSet(call, null)
            call.cancel()
            throw CancellationException("SSE stream cancelled before connect")
        }
        if (suspendedForBackground.get()) {
            activeCallRef.compareAndSet(call, null)
            call.cancel()
            return StreamAttemptOutcome.Disconnected("Suspended for background")
        }

        return try {
            call.execute().use { response ->
                val code = response.code
                if (code == 401 || code == 403) {
                    return StreamAttemptOutcome.AuthTerminated(code)
                }
                if (terminateOnNotFound && (code == 404 || code == 501)) {
                    return StreamAttemptOutcome.PluginUnavailable(code)
                }
                if (!response.isSuccessful) {
                    return StreamAttemptOutcome.Disconnected("HTTP $code")
                }

                response.header("X-Last-Event-ID")?.trim()?.takeIf { it.isNotEmpty() }?.let {
                    onHeaderLastEventId(it)
                }

                val reader = BufferedReader(response.body.charStream())
                readFrames(reader) { frame ->
                    onFrame(frame)
                    frame.event !in TERMINAL_EVENTS
                }
            }
        } catch (ce: CancellationException) {
            call.cancel()
            throw ce
        } catch (io: IOException) {
            if (suspendedForBackground.get()) {
                return StreamAttemptOutcome.Disconnected("Suspended for background")
            }
            if (attemptCancelled.get() || !currentCoroutineContext().isActive) {
                throw CancellationException("SSE stream cancelled", io)
            }
            FdbLogger.d(TAG, "SSE stream disconnected; will evaluate reconnect")
            StreamAttemptOutcome.Disconnected(io.message)
        } finally {
            activeCallRef.compareAndSet(call, null)
        }
    }

    private fun extractOrigin(url: HttpUrl): String {
        val defaultPort = (url.scheme == "https" && url.port == 443) || (url.scheme == "http" && url.port == 80)
        return if (defaultPort) {
            "${url.scheme}://${url.host}"
        } else {
            "${url.scheme}://${url.host}:${url.port}"
        }
    }

    private suspend fun readFrames(
        reader: BufferedReader,
        onEmitAndContinue: suspend (SseFrame) -> Boolean,
    ): StreamAttemptOutcome {
        var eventName = DEFAULT_EVENT_TYPE
        var eventId: String? = null
        var retryMs: Long? = null
        val dataLines = mutableListOf<String>()

        while (currentCoroutineContext().isActive) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) {
                if (dataLines.isNotEmpty() || eventName != DEFAULT_EVENT_TYPE || eventId != null) {
                    val data = dataLines.joinToString("\n")
                    val seq = eventId?.toLongOrNull() ?: extractSeqFromData(data)
                    val frame = SseFrame(
                        id = eventId,
                        event = eventName,
                        data = data,
                        retryMs = retryMs,
                        seq = seq,
                    )
                    val shouldContinue = onEmitAndContinue(frame)
                    eventName = DEFAULT_EVENT_TYPE
                    eventId = null
                    retryMs = null
                    dataLines.clear()
                    if (!shouldContinue) {
                        return StreamAttemptOutcome.TerminalEvent
                    }
                }
                continue
            }

            if (line.startsWith(":")) {
                // SSE comment / heartbeat ping
                continue
            }

            val colonIdx = line.indexOf(':')
            val field: String
            val rawValue: String
            if (colonIdx == -1) {
                field = line
                rawValue = ""
            } else {
                field = line.substring(0, colonIdx)
                val afterColon = line.substring(colonIdx + 1)
                rawValue = if (afterColon.startsWith(" ")) afterColon.substring(1) else afterColon
            }

            when (field) {
                "event" -> if (rawValue.isNotEmpty()) eventName = rawValue
                "data" -> dataLines.add(rawValue)
                "id" -> if (!rawValue.contains('\u0000')) eventId = rawValue
                "retry" -> rawValue.toLongOrNull()?.let { retryMs = it }
            }
        }

        // Per WHATWG SSE spec, incomplete frames at EOF without a terminating blank line
        // MUST be discarded so truncated payloads are never emitted and after_seq is not corrupted.
        return StreamAttemptOutcome.Disconnected("EOF")
    }

    private fun extractSeqFromData(data: String): Long? {
        val trimmed = data.trim()
        if (!trimmed.startsWith("{")) return null
        val obj = runCatching { json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
            ?: return null
        return (obj["rev"] as? JsonPrimitive)?.longOrNull
            ?: (obj["seq"] as? JsonPrimitive)?.longOrNull
    }

    companion object {
        private const val TAG = "FdbSseClient"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        const val CURSOR_PARAM_AFTER_SEQ = "after_seq"
        const val CURSOR_PARAM_SINCE = "since"
        const val DEFAULT_EVENT_TYPE = "message"
        const val DEFAULT_BACKGROUND_GRACE_MS = 15_000L
        const val DEFAULT_READ_TIMEOUT_MS = 60_000L
        const val MAX_PLUGIN_WAIT_MS = 5_000
        const val EVENT_AUTH_REVOKED = "auth_revoked"
        const val EVENT_SESSION_REVOKED = "session_revoked"
        const val EVENT_KILL_SWITCH = "kill_switch"
        const val EVENT_PLUGIN_UNAVAILABLE = "plugin_unavailable"
        const val EVENT_OS_LAYOUT_CHANGED = "os_layout_changed"
        const val EVENT_RESYNC_REQUIRED = "resync_required"
        const val EVENT_MESSAGE_DONE = "message_done"
        const val EVENT_DONE = "done"
        val TERMINAL_EVENTS = setOf(
            EVENT_AUTH_REVOKED,
            EVENT_SESSION_REVOKED,
            EVENT_KILL_SWITCH,
            EVENT_PLUGIN_UNAVAILABLE,
        )
    }
}
