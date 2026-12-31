package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.model.CaptureAudioSegmentInfo
import com.fdbase.mobile.core.model.CaptureSessionInfo
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.security.CredentialVault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Stage 3B Control Plane & KB VFS synchronization client for cross-device meeting capture sessions,
 * real WAV binary VFS uploads, and explicit `personal-*` promotion gate.
 */
interface CaptureSessionSyncClient {
    suspend fun createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest,
    ): AppResult<CaptureSessionInfo>

    suspend fun uploadCaptureSegment(
        endpoint: ServerEndpoint,
        sessionId: String,
        request: UploadCaptureSegmentRequest,
        idempotencyKey: String? = null,
    ): AppResult<CaptureAudioSegmentInfo>

    suspend fun finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionId: String,
        request: FinalizeCaptureSessionRequest = FinalizeCaptureSessionRequest(),
    ): AppResult<CaptureSessionInfo>

    suspend fun fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionId: String,
    ): AppResult<CaptureSessionInfo>

    suspend fun promoteMeeting(
        endpoint: ServerEndpoint,
        meetingId: String,
        request: PromoteMeetingRequest,
        idempotencyKey: String? = null,
    ): AppResult<PromotedMeetingInfo>

    /**
     * Uploads a local WAV audio segment into the target Space VFS via the 3-step resumable
     * protocol (`uploads/init` -> `PUT uploads/{upload_id}/parts/{1..N}` -> `uploads/{upload_id}/complete`)
     * and returns the authoritative server `vfs_file_id`.
     */
    suspend fun uploadAudioSegmentFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        relPath: String,
        audioFile: File,
        mimeType: String = "audio/wav",
    ): AppResult<UploadedAudioBlobInfo> = AppResult.Failure(
        NetworkErrorMapper.toHumanError(
            UnsupportedOperationException("Audio binary upload is not implemented by this sync client"),
        ),
    )
}

/**
 * Reflection-free OkHttp 5 + Kotlinx Serialization implementation of [CaptureSessionSyncClient].
 *
 * Routes meeting capture control-plane calls through the Stage 3B sidecar proxy
 * (`/api/v1/ext/routes/workspace-meetings/...`) and audio binary blobs through the Space VFS
 * chunked upload endpoints (`/api/v1/spaces/{slug}/uploads/...`).
 *
 * Reads Bearer token / Session Cookie solely from hardware-backed [CredentialVault] and translates
 * all HTTP/RFC 9457/network failures through [NetworkErrorMapper] into L0-safe `HumanError`.
 */
class OkHttpCaptureSessionSyncClient(
    private val httpClient: OkHttpClient,
    private val credentialVault: CredentialVault,
    private val json: Json = FdbNetworkJson.instance,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val errorLocale: ErrorLocale = ErrorLocale.ZH,
    private val unauthorizedHandler: UnauthorizedHandler = UnauthorizedHandler { false },
) : CaptureSessionSyncClient {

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

    override suspend fun createCaptureSession(
        endpoint: ServerEndpoint,
        request: CreateCaptureSessionRequest,
    ): AppResult<CaptureSessionInfo> =
        executeAuthenticatedJson(
            endpoint = endpoint,
            pathSegments = meetingsExtPath("capture-sessions"),
            method = "POST",
            bodyJson = json.encodeToString(CreateCaptureSessionRequest.serializer(), request),
            responseSerializer = CaptureSessionInfo.serializer(),
        )

    override suspend fun uploadCaptureSegment(
        endpoint: ServerEndpoint,
        sessionId: String,
        request: UploadCaptureSegmentRequest,
        idempotencyKey: String?,
    ): AppResult<CaptureAudioSegmentInfo> {
        val cleanId = sanitizePathSegment(sessionId, "sessionId")
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return executeAuthenticatedJson(
            endpoint = endpoint,
            pathSegments = meetingsExtPath("capture-sessions", cleanId, "segments"),
            method = "POST",
            bodyJson = json.encodeToString(UploadCaptureSegmentRequest.serializer(), request),
            extraHeaders = headers,
            responseSerializer = CaptureAudioSegmentInfo.serializer(),
        )
    }

    override suspend fun finalizeCaptureSession(
        endpoint: ServerEndpoint,
        sessionId: String,
        request: FinalizeCaptureSessionRequest,
    ): AppResult<CaptureSessionInfo> {
        val cleanId = sanitizePathSegment(sessionId, "sessionId")
        return executeAuthenticatedJson(
            endpoint = endpoint,
            pathSegments = meetingsExtPath("capture-sessions", cleanId, "finalize"),
            method = "POST",
            bodyJson = json.encodeToString(FinalizeCaptureSessionRequest.serializer(), request),
            responseSerializer = CaptureSessionInfo.serializer(),
        )
    }

    override suspend fun fetchCaptureSession(
        endpoint: ServerEndpoint,
        sessionId: String,
    ): AppResult<CaptureSessionInfo> {
        val cleanId = sanitizePathSegment(sessionId, "sessionId")
        return executeAuthenticatedJson(
            endpoint = endpoint,
            pathSegments = meetingsExtPath("capture-sessions", cleanId),
            method = "GET",
            bodyJson = null,
            responseSerializer = CaptureSessionInfo.serializer(),
        )
    }

    override suspend fun promoteMeeting(
        endpoint: ServerEndpoint,
        meetingId: String,
        request: PromoteMeetingRequest,
        idempotencyKey: String?,
    ): AppResult<PromotedMeetingInfo> {
        val cleanId = sanitizePathSegment(meetingId, "meetingId")
        val headers = buildMap {
            idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("Idempotency-Key", it) }
        }
        return executeAuthenticatedJson(
            endpoint = endpoint,
            pathSegments = meetingsExtPath("meetings", cleanId, "promote"),
            method = "POST",
            bodyJson = json.encodeToString(PromoteMeetingRequest.serializer(), request),
            extraHeaders = headers,
            responseSerializer = PromotedMeetingInfo.serializer(),
        )
    }

    override suspend fun uploadAudioSegmentFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        relPath: String,
        audioFile: File,
        mimeType: String,
    ): AppResult<UploadedAudioBlobInfo> = withContext(ioDispatcher) {
        try {
            val cleanSlug = sanitizePathSegment(spaceSlug, "spaceSlug")
            val cleanRelPath = relPath.trim().trimStart('/')
            require(cleanRelPath.isNotEmpty() && !cleanRelPath.contains("..")) {
                "relPath must be a valid relative VFS path"
            }
            if (!audioFile.isFile || !audioFile.canRead()) {
                return@withContext AppResult.Failure(
                    NetworkErrorMapper.toHumanError(
                        IOException("Local audio segment file is missing or unreadable"),
                        errorLocale,
                    ),
                )
            }
            val fileSize = audioFile.length()
            if (fileSize <= 0L) {
                return@withContext AppResult.Failure(
                    NetworkErrorMapper.toHumanError(
                        IOException("Local audio segment file is empty"),
                        errorLocale,
                    ),
                )
            }

            // Step 1: POST /api/v1/spaces/{slug}/uploads/init
            val initResult = executeAuthenticatedJson(
                endpoint = endpoint,
                pathSegments = listOf("api", "v1", "spaces", cleanSlug, "uploads", "init"),
                method = "POST",
                bodyJson = json.encodeToString(
                    VfsUploadInitRequest.serializer(),
                    VfsUploadInitRequest(
                        path = cleanRelPath,
                        sizeBytes = fileSize,
                        mimeType = mimeType.ifBlank { "audio/wav" },
                    ),
                ),
                responseSerializer = VfsUploadInitResponse.serializer(),
            )
            val initResp = when (initResult) {
                is AppResult.Success -> initResult.value
                is AppResult.Failure -> return@withContext initResult
            }
            val uploadId = initResp.uploadId.trim()
            if (uploadId.isEmpty()) {
                return@withContext AppResult.Failure(
                    NetworkErrorMapper.toHumanError(
                        IOException("Server returned empty upload_id from uploads/init"),
                        errorLocale,
                    ),
                )
            }

            // Step 2: PUT /api/v1/spaces/{slug}/uploads/{upload_id}/parts/{1..totalParts}
            val partSize = initResp.effectivePartSizeBytes().coerceAtLeast(1L)
            val partSizeInt = partSize.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            var partNumber = 1
            var totalRead = 0L

            FileInputStream(audioFile).use { fis ->
                while (totalRead < fileSize) {
                    val remaining = fileSize - totalRead
                    val chunkTarget = minOf(remaining, partSizeInt.toLong()).toInt()
                    val chunk = readExactBytes(fis, chunkTarget)
                    if (chunk.isEmpty()) break

                    val partFailure = executeAuthenticatedBinaryPut(
                        endpoint = endpoint,
                        pathSegments = listOf(
                            "api",
                            "v1",
                            "spaces",
                            cleanSlug,
                            "uploads",
                            uploadId,
                            "parts",
                            partNumber.toString(),
                        ),
                        bytes = chunk,
                        mediaType = OCTET_STREAM_MEDIA_TYPE,
                    )
                    if (partFailure != null) {
                        return@withContext partFailure
                    }
                    totalRead += chunk.size.toLong()
                    partNumber++
                }
            }

            if (totalRead != fileSize) {
                return@withContext AppResult.Failure(
                    NetworkErrorMapper.toHumanError(
                        IOException("Audio file size changed during upload ($totalRead != $fileSize)"),
                        errorLocale,
                    ),
                )
            }

            // Step 3: POST /api/v1/spaces/{slug}/uploads/{upload_id}/complete
            val completeResult = executeAuthenticatedJson(
                endpoint = endpoint,
                pathSegments = listOf("api", "v1", "spaces", cleanSlug, "uploads", uploadId, "complete"),
                method = "POST",
                bodyJson = "{}",
                responseSerializer = VfsUploadCompleteResponse.serializer(),
            )
            when (completeResult) {
                is AppResult.Failure -> completeResult
                is AppResult.Success -> {
                    val complete = completeResult.value
                    val vfsFileId = complete.file?.id?.trim().orEmpty()
                    if (vfsFileId.isEmpty()) {
                        AppResult.Failure(
                            NetworkErrorMapper.toHumanError(
                                IOException("Server returned empty file.id from uploads/complete"),
                                errorLocale,
                            ),
                        )
                    } else {
                        AppResult.Success(
                            UploadedAudioBlobInfo(
                                vfsFileId = vfsFileId,
                                spaceSlug = complete.file?.spaceSlug?.takeIf { it.isNotBlank() } ?: cleanSlug,
                                relPath = complete.relPath?.takeIf { it.isNotBlank() }
                                    ?: complete.file?.relPath?.takeIf { it.isNotBlank() }
                                    ?: cleanRelPath,
                                sizeBytes = complete.sizeBytes.takeIf { it > 0L }
                                    ?: complete.file?.sizeBytes?.takeIf { it > 0L }
                                    ?: fileSize,
                                sha256 = complete.sha256 ?: complete.file?.sha256,
                            ),
                        )
                    }
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            AppResult.Failure(NetworkErrorMapper.toHumanError(t, errorLocale))
        }
    }

    private suspend fun executeAuthenticatedBinaryPut(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        bytes: ByteArray,
        mediaType: okhttp3.MediaType,
    ): AppResult.Failure? {
        val url = buildUrl(endpoint.baseUrl, pathSegments)
        val gate = authGateFor(endpoint.serverId)
        var attempt = 0
        while (true) {
            val generation = gate.generation.get()
            val request = buildAuthenticatedRequest(
                url = url,
                method = "PUT",
                requestBody = bytes.toRequestBody(mediaType),
                endpoint = endpoint,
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
                val bodyText = response.body.string()
                if (response.isSuccessful) {
                    return null
                }
                val failure = NetworkErrorMapper.parseHttpFailure(
                    status = status,
                    contentType = response.header("Content-Type"),
                    body = bodyText,
                    json = json,
                )
                return AppResult.Failure(NetworkErrorMapper.toHumanError(failure, errorLocale))
            }
        }
    }

    private suspend fun <T> executeAuthenticatedJson(
        endpoint: ServerEndpoint,
        pathSegments: List<String>,
        method: String,
        bodyJson: String?,
        extraHeaders: Map<String, String> = emptyMap(),
        responseSerializer: KSerializer<T>,
    ): AppResult<T> = withContext(ioDispatcher) {
        try {
            val url = buildUrl(endpoint.baseUrl, pathSegments)
            val gate = authGateFor(endpoint.serverId)
            var attempt = 0
            while (true) {
                val generation = gate.generation.get()
                val requestBody = bodyJson?.toRequestBody(JSON_MEDIA_TYPE)
                val request = buildAuthenticatedRequest(
                    url = url,
                    method = method,
                    requestBody = requestBody,
                    endpoint = endpoint,
                    extraHeaders = extraHeaders,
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
                        val parsed = json.decodeFromString(responseSerializer, bodyText)
                        return@withContext AppResult.Success(parsed)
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

    private fun authGateFor(serverId: String): SingleFlightAuthGate =
        authLocks.computeIfAbsent(serverId) { SingleFlightAuthGate() }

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

    private suspend fun buildAuthenticatedRequest(
        url: HttpUrl,
        method: String,
        requestBody: RequestBody?,
        endpoint: ServerEndpoint,
        extraHeaders: Map<String, String>,
    ): Request {
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json, application/problem+json")

        val origin = buildOriginHeader(url)
        if (origin != null) {
            builder.header("Origin", origin)
        }

        val creds = credentialVault.readCredentials(endpoint.serverId)
        val bearer = creds?.bearerToken?.trim()?.takeIf { it.isNotEmpty() }
        val cookie = creds?.sessionCookie?.trim()?.takeIf { it.isNotEmpty() }
        when {
            bearer != null -> builder.header("Authorization", "Bearer $bearer")
            cookie != null -> builder.header("Cookie", formatSessionCookieHeader(cookie))
        }

        for ((k, v) in extraHeaders) {
            builder.header(k, v)
        }

        when (method.uppercase()) {
            "GET" -> builder.get()
            "POST" -> builder.post(requestBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> builder.put(requestBody ?: ByteArray(0).toRequestBody(OCTET_STREAM_MEDIA_TYPE))
            else -> builder.method(method.uppercase(), requestBody)
        }
        return builder.build()
    }

    private fun readExactBytes(fis: FileInputStream, maxBytes: Int): ByteArray {
        val buffer = ByteArray(maxBytes)
        var offset = 0
        while (offset < maxBytes) {
            val read = fis.read(buffer, offset, maxBytes - offset)
            if (read <= 0) break
            offset += read
        }
        return if (offset == maxBytes) buffer else buffer.copyOf(offset)
    }

    private fun sanitizePathSegment(raw: String, fieldName: String): String {
        val cleaned = raw.trim()
        require(
            cleaned.isNotEmpty() &&
                !cleaned.contains('/') &&
                !cleaned.contains('\\') &&
                cleaned != "." &&
                cleaned != "..",
        ) {
            "$fieldName must be a non-empty path segment"
        }
        return cleaned
    }

    private fun meetingsExtPath(vararg subSegments: String): List<String> =
        listOf("api", "v1", "ext", "routes", WORKSPACE_MEETINGS_PLUGIN_SLUG) + subSegments.toList()

    private fun formatSessionCookieHeader(raw: String): String =
        if (raw.contains("=")) raw else "$SESSION_COOKIE_NAME=$raw"

    private fun buildUrl(baseUrl: String, pathSegments: List<String>): HttpUrl {
        val parsed = baseUrl.trim().trimEnd('/').toHttpUrlOrNull()
            ?: throw IOException("Invalid server URL")
        val builder = parsed.newBuilder()
        for (segment in pathSegments) {
            builder.addPathSegment(segment)
        }
        return builder.build()
    }

    private fun buildOriginHeader(url: HttpUrl): String? {
        val defaultPort = (url.scheme == "https" && url.port == 443) ||
            (url.scheme == "http" && url.port == 80)
        return if (defaultPort) {
            "${url.scheme}://${url.host}"
        } else {
            "${url.scheme}://${url.host}:${url.port}"
        }
    }

    companion object {
        const val WORKSPACE_MEETINGS_PLUGIN_SLUG = "workspace-meetings"
        private const val SESSION_COOKIE_NAME = "fdbase_session"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val OCTET_STREAM_MEDIA_TYPE = "application/octet-stream".toMediaType()
    }
}
