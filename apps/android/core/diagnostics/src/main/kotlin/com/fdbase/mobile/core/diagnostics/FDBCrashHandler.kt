package com.fdbase.mobile.core.diagnostics

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.time.Instant
import java.util.UUID

/**
 * Native uncaught exception handler & API 30+ `ApplicationExitInfo` collector (ADR-0009).
 * Persists redacted crash payloads atomically to `filesDir/fdb_crashes/pending-<id>.json`
 * before delegating to the previous `Thread.UncaughtExceptionHandler`.
 */
class FDBCrashHandler(
    private val preferences: DiagnosticsPreferences,
    private val appVersion: String,
    private val osVersion: String = "Android ${Build.VERSION.RELEASE ?: "unknown"} (API ${Build.VERSION.SDK_INT})",
    private val previousHandler: Thread.UncaughtExceptionHandler? = null,
    private val nowIsoProvider: () -> String = { Instant.now().toString() },
    private val idGenerator: () -> String = { UUID.randomUUID().toString().lowercase() },
) : Thread.UncaughtExceptionHandler {

    private val json = Json {
        encodeDefaults = true
        prettyPrint = true
    }

    @Serializable
    private data class CrashEnvelope(
        val kind: String,
        val thread: String,
        val exceptionType: String,
        val summary: String,
        val stackTrace: String,
    )

    @Volatile
    private var delegatedHandler: Thread.UncaughtExceptionHandler? = previousHandler

    fun install() {
        if (delegatedHandler == null) {
            delegatedHandler = Thread.getDefaultUncaughtExceptionHandler()
        }
        Thread.setDefaultUncaughtExceptionHandler(this)
    }

    override fun uncaughtException(thread: Thread, throwable: Throwable) {
        runCatching {
            val prefs = preferences.load()
            if (prefs.consentConfirmed && prefs.crashReportingEnabled) {
                captureThrowable(thread.name, throwable)
            }
        }
        delegatedHandler?.uncaughtException(thread, throwable)
    }

    fun captureThrowable(threadName: String, throwable: Throwable): PendingCrashReport {
        val rawSummary = "${throwable::class.java.simpleName}: ${throwable.message.orEmpty()}"
        val redactedSummary = DiagnosticsRedactor.redact(rawSummary)
        val redactedTrace = DiagnosticsRedactor.redact(throwable.stackTraceToString())
        val redactedFrames = extractRedactedFrames(throwable)
        val envelope = CrashEnvelope(
            kind = "uncaught_exception",
            thread = DiagnosticsRedactor.redact(threadName),
            exceptionType = throwable::class.java.name,
            summary = redactedSummary,
            stackTrace = redactedTrace,
        )
        val report = PendingCrashReport(
            id = idGenerator(),
            occurredAtIso8601 = nowIsoProvider(),
            platform = "android",
            appVersion = appVersion,
            osVersion = DiagnosticsRedactor.redact(osVersion),
            kind = "uncaught_exception",
            summary = redactedSummary,
            redactedPayloadJson = json.encodeToString(envelope),
            exceptionType = DiagnosticsRedactor.redact(throwable::class.java.name),
            frames = redactedFrames,
        )
        return preferences.savePendingCrash(report)
    }

    private fun extractRedactedFrames(throwable: Throwable): List<WorkspaceCrashFrame> =
        throwable.stackTrace.take(MAX_STACK_FRAMES).map { element ->
            WorkspaceCrashFrame(
                file = element.fileName?.let(DiagnosticsRedactor::redact),
                fn = DiagnosticsRedactor.redact("${element.className}.${element.methodName}"),
                line = element.lineNumber.takeIf { it > 0 },
            )
        }

    /**
     * Cold-start API 30+ `ActivityManager.getHistoricalProcessExitInfo()` inspection for
     * ANR and native crashes that bypass JVM `UncaughtExceptionHandler`.
     */
    fun collectHistoricalProcessExits(context: Context): List<PendingCrashReport> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
        val prefs = preferences.load()
        if (!prefs.consentConfirmed || !prefs.crashReportingEnabled) return emptyList()

        val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            ?: return emptyList()
        val markerFile = File(preferences.crashesDir, ".last-exit-timestamp")
        val lastProcessedTimestamp = runCatching {
            if (markerFile.isFile) markerFile.readText(Charsets.UTF_8).trim().toLongOrNull() ?: 0L else 0L
        }.getOrDefault(0L)

        val exits = runCatching {
            activityManager.getHistoricalProcessExitReasons(context.packageName, 0, 10)
        }.getOrNull().orEmpty()

        val recorded = mutableListOf<PendingCrashReport>()
        var maxTimestamp = lastProcessedTimestamp

        for (info in exits) {
            if (info.timestamp <= lastProcessedTimestamp) continue
            if (info.timestamp > maxTimestamp) {
                maxTimestamp = info.timestamp
            }
            val kind = when (info.reason) {
                ApplicationExitInfo.REASON_ANR -> "android_anr"
                ApplicationExitInfo.REASON_CRASH_NATIVE -> "android_native_crash"
                else -> continue
            }
            val rawDesc = info.description.orEmpty().ifBlank { kind }
            val redactedDesc = DiagnosticsRedactor.redact(rawDesc)
            val envelope = CrashEnvelope(
                kind = kind,
                thread = info.processName.orEmpty(),
                exceptionType = kind,
                summary = redactedDesc,
                stackTrace = "reason=${info.reason} status=${info.status} importance=${info.importance}",
            )
            val report = PendingCrashReport(
                id = "exit-${info.pid}-${info.timestamp}",
                occurredAtIso8601 = Instant.ofEpochMilli(info.timestamp).toString(),
                platform = "android",
                appVersion = appVersion,
                osVersion = DiagnosticsRedactor.redact(osVersion),
                kind = kind,
                summary = redactedDesc,
                redactedPayloadJson = json.encodeToString(envelope),
            )
            recorded.add(preferences.savePendingCrash(report))
        }

        if (maxTimestamp > lastProcessedTimestamp) {
            runCatching {
                markerFile.parentFile?.mkdirs()
                markerFile.writeText(maxTimestamp.toString(), Charsets.UTF_8)
            }
        }
        return recorded
    }

    companion object {
        private const val MAX_STACK_FRAMES = 32
    }
}
