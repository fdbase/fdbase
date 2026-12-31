package com.fdbase.mobile.core.diagnostics

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.DefaultAppDispatchers
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.common.HumanErrorPresenter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/**
 * Pure-native OkHttp dual-channel (3B) diagnostics, feedback, and 24h-throttled telemetry client
 * with default-OFF consent gating and hard offline circuit-breaker (`ADR-0009`).
 *
 * Channel rules:
 * - [DiagnosticsRoute.WORKSPACE_SERVER] (default): Submits crashes and feedback strictly to the
 *   authenticated workspace server (`/api/v1/ops/crashes`, `/api/v1/ops/feedback`) via its
 *   SPKI-pinned [OkHttpClient] & auth headers. Never leaks to public cloud.
 * - [DiagnosticsRoute.PUBLIC_CLOUD]: Used ONLY when explicitly selected by the user; submits to
 *   `ingestBaseUrl` (`/v1/crashes`, `/v1/feedback`, `/v1/telemetry`).
 * - Before `consentConfirmed && enabled`, background [sendTelemetryIfDue] and [flushPendingCrashes]
 *   are strict no-ops emitting zero network packets.
 */
class DiagnosticsClient(
    private val preferences: DiagnosticsPreferences,
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val isOnlineProvider: () -> Boolean = { true },
    private val dispatchers: AppDispatchers = DefaultAppDispatchers(),
    private val appVersion: String = "0.1.0",
    private val osVersion: String = "Android",
    private val nowIsoProvider: () -> String = { Instant.now().toString() },
    private val workspaceServerProvider: () -> DiagnosticsWorkspaceServerConfig? = { null },
) : DiagnosticsService {

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    override suspend fun loadPreferences(): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.load() }

    override suspend fun setCrashReportingEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.setCrashReportingEnabled(enabled) }

    override suspend fun setTelemetryEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.setTelemetryEnabled(enabled) }

    override suspend fun setOnboardingConsent(enabled: Boolean): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.setOnboardingConsent(enabled) }

    override suspend fun setRoute(route: DiagnosticsRoute): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.setRoute(route) }

    override suspend fun resetInstallId(): DiagnosticsPreferencesSnapshot =
        withContext(dispatchers.io) { preferences.resetInstallId() }

    override suspend fun listPendingCrashes(): List<PendingCrashReport> =
        withContext(dispatchers.io) { preferences.listPendingCrashes() }

    override suspend fun discardPendingCrash(id: String) {
        withContext(dispatchers.io) { preferences.removePendingCrash(id) }
    }

    override suspend fun flushPendingCrashes(): Int =
        withContext(dispatchers.io) {
            if (!isOnlineProvider()) return@withContext 0
            val prefs = preferences.load()
            if (!prefs.consentConfirmed || !prefs.crashReportingEnabled) {
                return@withContext 0
            }
            var flushed = 0
            for (report in preferences.listPendingCrashes()) {
                val res = sendPendingCrash(report.id, userNote = null)
                if (res is AppResult.Success) {
                    flushed++
                }
            }
            flushed
        }

    override suspend fun sendPendingCrash(id: String, userNote: String?): AppResult<Unit> =
        withContext(dispatchers.io) {
            if (!isOnlineProvider()) {
                return@withContext AppResult.Failure(offlineHumanError())
            }
            val report = preferences.readPendingCrash(id) ?: return@withContext AppResult.Success(Unit)
            val prefs = preferences.load()
            val cleanedNote = userNote?.trim()?.takeIf { it.isNotEmpty() }?.let(DiagnosticsRedactor::redact)

            val redactedFrames = report.frames.map { frame ->
                WorkspaceCrashFrame(
                    file = frame.file?.let(DiagnosticsRedactor::redact),
                    fn = frame.fn?.let(DiagnosticsRedactor::redact),
                    line = frame.line,
                    col = frame.col,
                )
            }.takeIf { it.isNotEmpty() }
            val errorDetail = WorkspaceCrashErrorDetail(
                type = DiagnosticsRedactor.redact(report.exceptionType?.takeIf { it.isNotBlank() } ?: report.kind),
                message = DiagnosticsRedactor.redact(report.summary),
                frames = redactedFrames,
            )

            val result = when (prefs.route) {
                DiagnosticsRoute.WORKSPACE_SERVER -> {
                    val server = workspaceServerProvider()
                        ?: return@withContext AppResult.Failure(workspaceServerUnavailableError())
                    val workspacePayload = WorkspaceCrashReportInput(
                        crashId = report.id,
                        client = "android",
                        appVersion = report.appVersion,
                        os = "android",
                        osVersion = DiagnosticsRedactor.redact(report.osVersion),
                        fatal = true,
                        source = DiagnosticsRedactor.redact(report.kind),
                        error = errorDetail,
                        userNote = cleanedNote,
                        triggeredBy = "user",
                    )
                    val authHeaders = try {
                        server.authHeadersProvider()
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Throwable) {
                        emptyMap()
                    }
                    val request = buildWorkspaceRequest(
                        baseUrl = server.baseUrl,
                        path = WORKSPACE_CRASHES_PATH,
                        payloadJson = json.encodeToString(workspacePayload),
                        authHeaders = authHeaders,
                    )
                    executeRequest(server.httpClient, request)
                }

                DiagnosticsRoute.PUBLIC_CLOUD -> {
                    val wirePayload = DiagnosticsWireCrashPayload(
                        crashId = report.id,
                        installId = prefs.installId,
                        reportId = report.id,
                        platform = report.platform,
                        appVersion = report.appVersion,
                        osVersion = DiagnosticsRedactor.redact(report.osVersion),
                        kind = DiagnosticsRedactor.redact(report.kind),
                        occurredAt = report.occurredAtIso8601,
                        summary = DiagnosticsRedactor.redact(report.summary),
                        error = errorDetail,
                        payloadJson = DiagnosticsRedactor.redact(report.redactedPayloadJson),
                        userNote = cleanedNote,
                    )
                    val request = buildWireRequest(
                        baseUrl = prefs.ingestBaseUrl,
                        path = CLOUD_CRASHES_PATH,
                        payloadJson = json.encodeToString(wirePayload),
                    )
                    executeRequest(httpClient, request)
                }
            }

            when (result) {
                is AppResult.Success -> {
                    preferences.removePendingCrash(id)
                    AppResult.Success(Unit)
                }
                is AppResult.Failure -> result
            }
        }

    override suspend fun submitFeedback(submission: FeedbackSubmission): AppResult<FeedbackTicketReceipt> =
        withContext(dispatchers.io) {
            if (!isOnlineProvider()) {
                return@withContext AppResult.Failure(offlineHumanError())
            }
            val trimmedDesc = submission.description.trim()
            if (trimmedDesc.isEmpty()) {
                return@withContext AppResult.Failure(
                    HumanError(
                        title = "请填写问题描述",
                        message = "简要描述您遇到的问题或建议后再提交。",
                        recoveryAction = ErrorRecoveryAction.FIX_INPUT,
                        diagnostic = "empty_feedback_description",
                    ),
                )
            }

            val prefs = preferences.load()
            val redactedDesc = DiagnosticsRedactor.redact(trimmedDesc)
            val redactedContact = submission.contact?.trim()?.takeIf { it.isNotEmpty() }?.let(DiagnosticsRedactor::redact)
            val redactedDiag = if (submission.includeDiagnostics) {
                submission.diagnosticsSummary?.trim()?.takeIf { it.isNotEmpty() }?.let(DiagnosticsRedactor::redact)
            } else {
                null
            }

            val result = when (prefs.route) {
                DiagnosticsRoute.WORKSPACE_SERVER -> {
                    val server = workspaceServerProvider()
                        ?: return@withContext AppResult.Failure(workspaceServerUnavailableError())
                    val descriptionWithDiag = if (redactedDiag != null) {
                        "$redactedDesc\n\n[Diagnostics]\n$redactedDiag"
                    } else {
                        redactedDesc
                    }
                    val workspacePayload = WorkspaceFeedbackInput(
                        feedbackId = UUID.randomUUID().toString().lowercase(),
                        client = "android",
                        category = mapWorkspaceFeedbackCategory(submission.category),
                        title = submission.category.displayName,
                        description = descriptionWithDiag,
                        contact = redactedContact,
                        appVersion = appVersion,
                        os = "android",
                        includeDiagnostics = submission.includeDiagnostics,
                    )
                    val authHeaders = try {
                        server.authHeadersProvider()
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Throwable) {
                        emptyMap()
                    }
                    val request = buildWorkspaceRequest(
                        baseUrl = server.baseUrl,
                        path = WORKSPACE_FEEDBACK_PATH,
                        payloadJson = json.encodeToString(workspacePayload),
                        authHeaders = authHeaders,
                    )
                    executeRequest(server.httpClient, request)
                }

                DiagnosticsRoute.PUBLIC_CLOUD -> {
                    val wirePayload = DiagnosticsWireFeedbackPayload(
                        installId = prefs.installId,
                        platform = "android",
                        appVersion = appVersion,
                        osVersion = DiagnosticsRedactor.redact(osVersion),
                        category = submission.category.wireValue,
                        description = redactedDesc,
                        contact = redactedContact,
                        diagnosticsSummary = redactedDiag,
                    )
                    val request = buildWireRequest(
                        baseUrl = prefs.ingestBaseUrl,
                        path = CLOUD_FEEDBACK_PATH,
                        payloadJson = json.encodeToString(wirePayload),
                    )
                    executeRequest(httpClient, request)
                }
            }

            when (result) {
                is AppResult.Success -> {
                    // Never fabricate a fake FDB-XXXX ticket code if server omits ticket_code
                    val parsed = runCatching {
                        json.decodeFromString<FeedbackTicketReceipt>(result.value)
                    }.getOrNull()
                    val cleanTicket = parsed?.ticketCode?.trim()?.takeIf { it.isNotEmpty() }
                    AppResult.Success(
                        FeedbackTicketReceipt(
                            ticketCode = cleanTicket,
                            receivedAt = parsed?.receivedAt,
                        ),
                    )
                }
                is AppResult.Failure -> result
            }
        }

    override suspend fun sendTelemetryIfDue(appVersion: String, osVersion: String): Boolean =
        withContext(dispatchers.io) {
            if (!isOnlineProvider()) return@withContext false
            val prefs = preferences.load()
            if (!prefs.consentConfirmed || !prefs.telemetryEnabled) return@withContext false
            if (prefs.route != DiagnosticsRoute.PUBLIC_CLOUD) return@withContext false
            if (!preferences.shouldSendTelemetryNow()) return@withContext false

            val wirePayload = DiagnosticsWireTelemetryPayload(
                installId = prefs.installId,
                platform = "android",
                appVersion = appVersion,
                osVersion = DiagnosticsRedactor.redact(osVersion),
                sentAt = nowIsoProvider(),
            )
            val request = buildWireRequest(
                baseUrl = prefs.ingestBaseUrl,
                path = CLOUD_TELEMETRY_PATH,
                payloadJson = json.encodeToString(wirePayload),
            )
            when (executeRequest(httpClient, request)) {
                is AppResult.Success -> {
                    preferences.markTelemetrySent()
                    true
                }
                is AppResult.Failure -> false
            }
        }

    suspend fun sendTelemetry(appVersion: String = this.appVersion, osVersion: String = this.osVersion): Boolean =
        sendTelemetryIfDue(appVersion = appVersion, osVersion = osVersion)

    fun buildWireRequest(
        baseUrl: String,
        path: String,
        payloadJson: String,
    ): Request {
        val cleanBase = baseUrl.trim().trimEnd('/')
        return Request.Builder()
            .url("$cleanBase$path")
            .header("Accept", "application/json")
            .header("X-FDB-Wire-Version", "v1")
            .post(payloadJson.toRequestBody(JSON_MEDIA_TYPE))
            .build()
    }

    private fun buildWorkspaceRequest(
        baseUrl: String,
        path: String,
        payloadJson: String,
        authHeaders: Map<String, String>,
    ): Request {
        val cleanBase = baseUrl.trim().trimEnd('/')
        val builder = Request.Builder()
            .url("$cleanBase$path")
            .header("Accept", "application/json, application/problem+json")
            .post(payloadJson.toRequestBody(JSON_MEDIA_TYPE))
        cleanBase.toHttpUrlOrNull()?.let { parsed ->
            val defaultPort = (parsed.scheme == "https" && parsed.port == 443) ||
                (parsed.scheme == "http" && parsed.port == 80)
            val origin = if (defaultPort) "${parsed.scheme}://${parsed.host}" else "${parsed.scheme}://${parsed.host}:${parsed.port}"
            builder.header("Origin", origin)
        }
        for ((k, v) in authHeaders) {
            if (k.isNotBlank() && v.isNotBlank()) {
                builder.header(k, v)
            }
        }
        return builder.build()
    }

    private fun mapWorkspaceFeedbackCategory(category: FeedbackCategory): String = when (category) {
        FeedbackCategory.BUG -> "bug"
        FeedbackCategory.FEATURE -> "feature"
        FeedbackCategory.PERFORMANCE -> "ux"
        FeedbackCategory.OTHER -> "help"
    }

    private fun executeRequest(client: OkHttpClient, request: Request): AppResult<String> {
        return try {
            client.newCall(request).execute().use { response ->
                val bodyStr = response.body.string()
                if (response.isSuccessful) {
                    AppResult.Success(bodyStr)
                } else {
                    AppResult.Failure(HumanErrorPresenter.present(ErrorCause.HttpStatus(response.code)))
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (ex: SocketTimeoutException) {
            AppResult.Failure(HumanErrorPresenter.present(ErrorCause.Timeout(ex.message)))
        } catch (ex: SSLException) {
            AppResult.Failure(HumanErrorPresenter.present(ErrorCause.TlsError(ex.message)))
        } catch (ex: IOException) {
            AppResult.Failure(HumanErrorPresenter.present(ErrorCause.NetworkUnavailable(ex.message)))
        } catch (throwable: Throwable) {
            AppResult.Failure(HumanErrorPresenter.present(ErrorCause.Unexpected(throwable)))
        }
    }

    private fun offlineHumanError(): HumanError = HumanError(
        title = "当前处于离线状态",
        message = "请连接网络后再发送报告或反馈，您的内容已安全保留。",
        recoveryAction = ErrorRecoveryAction.CHECK_NETWORK,
        diagnostic = "offline_circuit_breaker",
    )

    private fun workspaceServerUnavailableError(): HumanError = HumanError(
        title = "未连接到工作区服务器",
        message = "当前诊断上报已限定为企业工作区通道，请先登录工作区服务器或在设置中切换上报通道。",
        recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
        diagnostic = "workspace_server_not_configured",
    )

    companion object {
        const val WORKSPACE_CRASHES_PATH = "/api/v1/ops/crashes"
        const val WORKSPACE_FEEDBACK_PATH = "/api/v1/ops/feedback"
        const val CLOUD_CRASHES_PATH = "/v1/crashes"
        const val CLOUD_FEEDBACK_PATH = "/v1/feedback"
        const val CLOUD_TELEMETRY_PATH = "/v1/telemetry"

        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .build()

        fun isDeviceOnline(context: Context): Boolean {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return true
            val network = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(network) ?: return false
            return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        }
    }
}
