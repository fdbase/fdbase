package com.fdbase.mobile.core.diagnostics

import com.fdbase.mobile.core.common.AppResult
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient

/**
 * Dual-channel diagnostics destination (ADR-0009 3B privacy architecture).
 *
 * - [WORKSPACE_SERVER]: Default route. Reports go strictly to the authenticated enterprise
 *   workspace server (`/api/v1/ops/crashes`, `/api/v1/ops/feedback`) over its SPKI-pinned TLS client.
 * - [PUBLIC_CLOUD]: Opt-in only. Reports/telemetry go to `ingest.fdbase.com` Wire v1 only when
 *   explicitly selected AND consent is confirmed.
 */
@Serializable
enum class DiagnosticsRoute {
    @SerialName("workspace_server")
    WORKSPACE_SERVER,

    @SerialName("public_cloud")
    PUBLIC_CLOUD,
}

/**
 * Runtime workspace server routing configuration supplied by the host app so [DiagnosticsClient]
 * can report to `/api/v1/ops/crashes` and `/api/v1/ops/feedback` using the server's pinned
 * [OkHttpClient] and active authentication headers.
 */
data class DiagnosticsWorkspaceServerConfig(
    val baseUrl: String,
    val httpClient: OkHttpClient,
    val authHeadersProvider: suspend () -> Map<String, String> = { emptyMap() },
)

@Serializable
data class DiagnosticsPreferencesSnapshot(
    @SerialName("install_id")
    val installId: String,
    @SerialName("crash_reporting_enabled")
    val crashReportingEnabled: Boolean = false,
    @SerialName("telemetry_enabled")
    val telemetryEnabled: Boolean = false,
    @SerialName("ingest_base_url")
    val ingestBaseUrl: String = DEFAULT_INGEST_BASE_URL,
    @SerialName("last_telemetry_sent_at_epoch_ms")
    val lastTelemetrySentAtEpochMs: Long? = null,
    @SerialName("consent_confirmed")
    val consentConfirmed: Boolean = false,
    val route: DiagnosticsRoute = DiagnosticsRoute.WORKSPACE_SERVER,
) {
    companion object {
        const val DEFAULT_INGEST_BASE_URL = "https://ingest.fdbase.com"
    }
}

@Serializable
data class PendingCrashReport(
    val id: String,
    @SerialName("occurred_at")
    val occurredAtIso8601: String,
    val platform: String = "android",
    @SerialName("app_version")
    val appVersion: String,
    @SerialName("os_version")
    val osVersion: String,
    val kind: String,
    val summary: String,
    @SerialName("redacted_payload_json")
    val redactedPayloadJson: String,
    @SerialName("exception_type")
    val exceptionType: String? = null,
    val frames: List<WorkspaceCrashFrame> = emptyList(),
)

enum class FeedbackCategory(
    val wireValue: String,
    val displayName: String,
) {
    BUG("bug", "问题反馈"),
    FEATURE("feature", "功能建议"),
    PERFORMANCE("performance", "体验卡顿"),
    OTHER("other", "其他"),
}

data class FeedbackSubmission(
    val category: FeedbackCategory,
    val description: String,
    val contact: String? = null,
    val includeDiagnostics: Boolean = true,
    val diagnosticsSummary: String? = null,
)

@Serializable
data class FeedbackTicketReceipt(
    @SerialName("ticket_code")
    val ticketCode: String? = null,
    @SerialName("received_at")
    val receivedAt: String? = null,
)

@Serializable
data class DiagnosticsWireCrashPayload(
    @SerialName("schema_version")
    val schemaVersion: String = "v1",
    @SerialName("crash_id")
    val crashId: String,
    @SerialName("install_id")
    val installId: String,
    @SerialName("report_id")
    val reportId: String = crashId,
    val platform: String = "android",
    @SerialName("app_version")
    val appVersion: String,
    @SerialName("os_version")
    val osVersion: String,
    val kind: String,
    @SerialName("occurred_at")
    val occurredAt: String,
    val summary: String,
    val error: WorkspaceCrashErrorDetail,
    @SerialName("payload_json")
    val payloadJson: String,
    @SerialName("user_note")
    val userNote: String? = null,
)

@Serializable
data class DiagnosticsWireFeedbackPayload(
    @SerialName("schema_version")
    val schemaVersion: String = "v1",
    @SerialName("install_id")
    val installId: String,
    val platform: String = "android",
    @SerialName("app_version")
    val appVersion: String,
    @SerialName("os_version")
    val osVersion: String,
    val category: String,
    val description: String,
    val contact: String? = null,
    @SerialName("diagnostics_summary")
    val diagnosticsSummary: String? = null,
)

@Serializable
data class DiagnosticsWireTelemetryPayload(
    @SerialName("schema_version")
    val schemaVersion: String = "v1",
    @SerialName("install_id")
    val installId: String,
    val platform: String = "android",
    @SerialName("app_version")
    val appVersion: String,
    @SerialName("os_version")
    val osVersion: String,
    @SerialName("sent_at")
    val sentAt: String,
)

/**
 * Upstream `fdbased` `/api/v1/ops/crashes` (`coreops.CrashFrame` & `coreops.CrashReportInput`) wire contract.
 */
@Serializable
data class WorkspaceCrashFrame(
    val file: String? = null,
    val fn: String? = null,
    val line: Int? = null,
    val col: Int? = null,
)

@Serializable
data class WorkspaceCrashErrorDetail(
    val type: String,
    val message: String,
    val frames: List<WorkspaceCrashFrame>? = null,
)

@Serializable
data class WorkspaceCrashReportInput(
    @SerialName("crash_id")
    val crashId: String,
    val client: String = "android",
    @SerialName("app_version")
    val appVersion: String,
    val os: String = "android",
    @SerialName("os_version")
    val osVersion: String,
    val fatal: Boolean = true,
    val source: String,
    val error: WorkspaceCrashErrorDetail,
    @SerialName("user_note")
    val userNote: String? = null,
    @SerialName("triggered_by")
    val triggeredBy: String = "user",
)

/**
 * Upstream `fdbased` `/api/v1/ops/feedback` (`coreops.FeedbackInput`) wire contract.
 */
@Serializable
data class WorkspaceFeedbackInput(
    @SerialName("feedback_id")
    val feedbackId: String,
    val client: String = "android",
    val category: String,
    val title: String? = null,
    val description: String,
    val contact: String? = null,
    @SerialName("app_version")
    val appVersion: String,
    val os: String = "android",
    @SerialName("include_diagnostics")
    val includeDiagnostics: Boolean = false,
)

interface DiagnosticsService {
    suspend fun loadPreferences(): DiagnosticsPreferencesSnapshot
    suspend fun setCrashReportingEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot
    suspend fun setTelemetryEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot
    suspend fun setOnboardingConsent(enabled: Boolean): DiagnosticsPreferencesSnapshot
    suspend fun setRoute(route: DiagnosticsRoute): DiagnosticsPreferencesSnapshot = loadPreferences()
    suspend fun resetInstallId(): DiagnosticsPreferencesSnapshot
    suspend fun listPendingCrashes(): List<PendingCrashReport>
    suspend fun sendPendingCrash(id: String, userNote: String? = null): AppResult<Unit>
    suspend fun flushPendingCrashes(): Int = 0
    suspend fun discardPendingCrash(id: String)
    suspend fun submitFeedback(submission: FeedbackSubmission): AppResult<FeedbackTicketReceipt>
    suspend fun sendTelemetryIfDue(appVersion: String, osVersion: String): Boolean
}
