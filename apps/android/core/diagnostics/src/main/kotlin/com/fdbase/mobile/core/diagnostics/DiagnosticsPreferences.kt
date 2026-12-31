package com.fdbase.mobile.core.diagnostics

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.util.UUID

/**
 * Atomic file-backed diagnostics preferences & pending crash store (strictly obeys
 * TONE-ANDROID-007 by avoiding `SharedPreferences` outside `:core:security`).
 *
 * First-install defaults are strictly privacy-first (3B dual-channel default-OFF):
 * `crashReportingEnabled = false`, `telemetryEnabled = false`, `consentConfirmed = false`,
 * `route = DiagnosticsRoute.WORKSPACE_SERVER`.
 */
class DiagnosticsPreferences(
    private val baseDir: File,
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
    private val uuidGenerator: () -> String = { UUID.randomUUID().toString().lowercase() },
) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        prettyPrint = true
    }

    private val lock = Any()
    private val preferencesFile: File = File(baseDir, "diagnostics-preferences.json")
    val crashesDir: File = File(baseDir, "fdb_crashes")

    @Volatile
    private var cached: DiagnosticsPreferencesSnapshot? = null

    fun load(): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        cached?.let { return it }
        val loaded = runCatching {
            if (preferencesFile.isFile) {
                json.decodeFromString<DiagnosticsPreferencesSnapshot>(preferencesFile.readText(Charsets.UTF_8))
            } else {
                null
            }
        }.getOrNull()?.takeIf { it.installId.isNotBlank() }

        if (loaded != null) {
            cached = loaded
            return loaded
        }

        val initial = DiagnosticsPreferencesSnapshot(
            installId = uuidGenerator(),
            crashReportingEnabled = false,
            telemetryEnabled = false,
            ingestBaseUrl = DiagnosticsPreferencesSnapshot.DEFAULT_INGEST_BASE_URL,
            lastTelemetrySentAtEpochMs = null,
            consentConfirmed = false,
            route = DiagnosticsRoute.WORKSPACE_SERVER,
        )
        persistLocked(initial)
        cached = initial
        initial
    }

    fun setCrashReportingEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(
            crashReportingEnabled = enabled,
            consentConfirmed = true,
        )
        persistLocked(updated)
        cached = updated
        updated
    }

    fun setTelemetryEnabled(enabled: Boolean): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(
            telemetryEnabled = enabled,
            consentConfirmed = true,
        )
        persistLocked(updated)
        cached = updated
        updated
    }

    fun setOnboardingConsent(enabled: Boolean): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(
            crashReportingEnabled = enabled,
            telemetryEnabled = enabled,
            consentConfirmed = true,
        )
        persistLocked(updated)
        cached = updated
        updated
    }

    fun setRoute(route: DiagnosticsRoute): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(route = route)
        persistLocked(updated)
        cached = updated
        updated
    }

    fun setIngestBaseUrl(baseUrl: String): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val clean = baseUrl.trim().ifEmpty { DiagnosticsPreferencesSnapshot.DEFAULT_INGEST_BASE_URL }
        val updated = load().copy(ingestBaseUrl = clean)
        persistLocked(updated)
        cached = updated
        updated
    }

    fun resetInstallId(): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(
            installId = uuidGenerator(),
            lastTelemetrySentAtEpochMs = null,
        )
        persistLocked(updated)
        cached = updated
        updated
    }

    fun shouldSendTelemetryNow(): Boolean = synchronized(lock) {
        val prefs = load()
        if (!prefs.consentConfirmed || !prefs.telemetryEnabled) return false
        val lastSent = prefs.lastTelemetrySentAtEpochMs ?: return true
        (clockEpochMs() - lastSent) >= TELEMETRY_THROTTLE_INTERVAL_MS
    }

    fun markTelemetrySent(): DiagnosticsPreferencesSnapshot = synchronized(lock) {
        val updated = load().copy(lastTelemetrySentAtEpochMs = clockEpochMs())
        persistLocked(updated)
        cached = updated
        updated
    }

    fun savePendingCrash(report: PendingCrashReport): PendingCrashReport = synchronized(lock) {
        crashesDir.mkdirs()
        val safeId = sanitizeId(report.id)
        val sanitized = report.copy(
            id = safeId,
            kind = DiagnosticsRedactor.redact(report.kind),
            summary = DiagnosticsRedactor.redact(report.summary),
            redactedPayloadJson = DiagnosticsRedactor.redact(report.redactedPayloadJson),
        )
        val target = crashFile(safeId)
        writeAtomically(target, json.encodeToString(sanitized))
        sanitized
    }

    fun listPendingCrashes(): List<PendingCrashReport> = synchronized(lock) {
        val files = crashesDir.listFiles { file ->
            file.isFile && file.name.startsWith("pending-") && file.name.endsWith(".json")
        } ?: return emptyList()

        files.mapNotNull { file ->
            runCatching {
                json.decodeFromString<PendingCrashReport>(file.readText(Charsets.UTF_8))
            }.getOrNull()
        }.sortedByDescending { it.occurredAtIso8601 }
    }

    fun readPendingCrash(id: String): PendingCrashReport? = synchronized(lock) {
        val file = crashFile(sanitizeId(id))
        if (!file.isFile) return null
        runCatching {
            json.decodeFromString<PendingCrashReport>(file.readText(Charsets.UTF_8))
        }.getOrNull()
    }

    fun removePendingCrash(id: String) = synchronized(lock) {
        crashFile(sanitizeId(id)).delete()
    }

    private fun crashFile(safeId: String): File = File(crashesDir, "pending-$safeId.json")

    private fun sanitizeId(raw: String): String =
        raw.filter { it.isLetterOrDigit() || it == '-' || it == '_' }
            .ifEmpty { uuidGenerator() }

    private fun persistLocked(snapshot: DiagnosticsPreferencesSnapshot) {
        baseDir.mkdirs()
        writeAtomically(preferencesFile, json.encodeToString(snapshot))
    }

    private fun writeAtomically(target: File, content: String) {
        target.parentFile?.mkdirs()
        val temp = File(target.parentFile, ".${target.name}.tmp-${UUID.randomUUID()}")
        temp.writeText(content, Charsets.UTF_8)
        if (!temp.renameTo(target)) {
            target.writeText(content, Charsets.UTF_8)
            temp.delete()
        }
    }

    companion object {
        const val TELEMETRY_THROTTLE_INTERVAL_MS: Long = 24L * 60L * 60L * 1_000L
    }
}
