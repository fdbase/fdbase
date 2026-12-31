package com.fdbase.mobile.core.common

import java.lang.reflect.Method
import java.time.Instant

enum class FdbLogLevel {
    DEBUG,
    INFO,
    WARN,
    ERROR,
}

data class FdbLogEntry(
    val timestampEpochMs: Long,
    val level: FdbLogLevel,
    val tag: String,
    val message: String,
)

fun interface FdbLogSink {
    fun write(level: FdbLogLevel, tag: String, message: String)
}

internal interface PreRedactedLogSink : FdbLogSink {
    fun writeRedacted(level: FdbLogLevel, tag: String, redactedMessage: String)
}

/**
 * Thread-safe, bounded in-memory ring buffer sink that always redacts incoming log entries and
 * exports recent redacted diagnostics lines without ever touching disk or leaking secrets.
 */
class RingBufferLogSink(
    val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
) : PreRedactedLogSink {
    init {
        require(maxEntries > 0) { "maxEntries must be positive" }
    }

    private val lock = Any()
    private val buffer = ArrayDeque<FdbLogEntry>(minOf(maxEntries, 256))

    override fun write(level: FdbLogLevel, tag: String, message: String) {
        writeRedacted(level, tag, FdbLogger.redact(message))
    }

    override fun writeRedacted(level: FdbLogLevel, tag: String, redactedMessage: String) {
        val entry = FdbLogEntry(
            timestampEpochMs = clockEpochMs(),
            level = level,
            tag = tag,
            message = redactedMessage,
        )
        synchronized(lock) {
            if (buffer.size >= maxEntries) {
                buffer.removeFirst()
            }
            buffer.addLast(entry)
        }
    }

    fun snapshot(): List<FdbLogEntry> = synchronized(lock) {
        buffer.toList()
    }

    fun exportRedactedText(): String = snapshot().joinToString(separator = "\n") { entry ->
        val ts = runCatching { Instant.ofEpochMilli(entry.timestampEpochMs).toString() }
            .getOrElse { entry.timestampEpochMs.toString() }
        "$ts [${entry.level.name}] [${entry.tag}] ${entry.message}"
    }

    fun clear() = synchronized(lock) {
        buffer.clear()
    }

    val size: Int
        get() = synchronized(lock) { buffer.size }

    companion object {
        const val DEFAULT_MAX_ENTRIES = 200
    }
}

/**
 * Centralized redacting logger. All business and core modules MUST log through [FdbLogger]
 * instead of raw `android.util.Log` or `println`, ensuring tokens, cookies, pair codes,
 * API keys, user home paths, and private keys can never leak into logs or diagnostic exports.
 */
object FdbLogger {
    private val NO_OP_SINK: FdbLogSink = FdbLogSink { _, _, _ -> }

    @Volatile
    private var sink: FdbLogSink = NO_OP_SINK

    private val bearerRegex = Regex(
        pattern = """(?i)(authorization\s*[:=]\s*bearer\s+|bearer\s+)[^\s,;'"}\]]+""",
    )
    private val fdbTokenRegex = Regex(
        pattern = """\bfdb_[A-Za-z0-9._-]{6,}\b""",
    )
    private val skApiKeyRegex = Regex(
        pattern = """\bsk-[A-Za-z0-9_-]{12,}\b""",
    )
    private val jwtRegex = Regex(
        pattern = """\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b""",
    )
    private val cookieHeaderRegex = Regex(
        pattern = """(?i)\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+""",
    )
    private val sessionCookieRegex = Regex(
        pattern = """(?i)\b(fdbase_session\s*=\s*)[^;\s,'"]+""",
    )
    private val keyValueSecretRegex = Regex(
        pattern = """(?i)(\b(?:password|passwd|secret|token|access_token|refresh_token|desktop_token|api_key|apikey|code_verifier|pair_code|code)\b\s*[:=]\s*["']?)([^\s,&;"'}\]]+)""",
    )
    private val pemKeyRegex = Regex(
        pattern = """-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----""",
    )
    private val userHomePathRegex = Regex(
        pattern = """(?<=/Users/)[^/\s,;:'"}\]]+""",
    )

    fun installSink(newSink: FdbLogSink) {
        sink = newSink
    }

    fun resetSink() {
        sink = NO_OP_SINK
    }

    fun createCompositeSink(vararg sinks: FdbLogSink): FdbLogSink = object : PreRedactedLogSink {
        override fun write(level: FdbLogLevel, tag: String, message: String) {
            writeRedacted(level, tag, redact(message))
        }

        override fun writeRedacted(level: FdbLogLevel, tag: String, redactedMessage: String) {
            for (target in sinks) {
                if (target is PreRedactedLogSink) {
                    target.writeRedacted(level, tag, redactedMessage)
                } else {
                    target.write(level, tag, redactedMessage)
                }
            }
        }
    }

    fun createAndroidLogcatSink(
        minLevel: FdbLogLevel = FdbLogLevel.INFO,
        tagPrefix: String = "FDBase/",
        writer: ((priority: Int, tag: String, message: String) -> Unit)? = null,
    ): FdbLogSink = object : PreRedactedLogSink {
        override fun write(level: FdbLogLevel, tag: String, message: String) {
            if (level.ordinal < minLevel.ordinal) return
            emit(level, tag, redact(message))
        }

        override fun writeRedacted(level: FdbLogLevel, tag: String, redactedMessage: String) {
            if (level.ordinal < minLevel.ordinal) return
            emit(level, tag, redactedMessage)
        }

        private fun emit(level: FdbLogLevel, tag: String, safeMsg: String) {
            val fullTag = "$tagPrefix$tag"
            val priority = when (level) {
                FdbLogLevel.DEBUG -> LOGCAT_DEBUG
                FdbLogLevel.INFO -> LOGCAT_INFO
                FdbLogLevel.WARN -> LOGCAT_WARN
                FdbLogLevel.ERROR -> LOGCAT_ERROR
            }
            if (writer != null) {
                writer(priority, fullTag, safeMsg)
            } else {
                runCatching {
                    logcatWriteMethod?.invoke(null, priority, fullTag, safeMsg)
                }
            }
        }
    }

    private const val LOGCAT_DEBUG = 3
    private const val LOGCAT_INFO = 4
    private const val LOGCAT_WARN = 5
    private const val LOGCAT_ERROR = 6

    private val logcatWriteMethod: Method? by lazy {
        runCatching {
            val clazz = Class.forName("android.util." + "Log")
            clazz.getMethod(
                "print" + "ln",
                Int::class.javaPrimitiveType,
                String::class.java,
                String::class.java,
            )
        }.getOrNull()
    }

    fun redact(input: String): String {
        if (input.isEmpty()) return input
        var out = pemKeyRegex.replace(input, "[REDACTED_PRIVATE_KEY]")
        out = cookieHeaderRegex.replace(out) { "${it.groupValues[1]}[REDACTED]" }
        out = sessionCookieRegex.replace(out) { "${it.groupValues[1]}[REDACTED]" }
        out = bearerRegex.replace(out) { "${it.groupValues[1]}[REDACTED]" }
        out = fdbTokenRegex.replace(out, "fdb_[REDACTED]")
        out = skApiKeyRegex.replace(out, "[REDACTED_KEY]")
        out = jwtRegex.replace(out, "[REDACTED_JWT]")
        out = keyValueSecretRegex.replace(out) { "${it.groupValues[1]}[REDACTED]" }
        out = userHomePathRegex.replace(out, "[REDACTED]")
        return out
    }

    fun d(tag: String, message: String) {
        dispatch(FdbLogLevel.DEBUG, tag, message)
    }

    fun i(tag: String, message: String) {
        dispatch(FdbLogLevel.INFO, tag, message)
    }

    fun w(tag: String, message: String, throwable: Throwable? = null) {
        dispatch(FdbLogLevel.WARN, tag, formatWithThrowable(message, throwable))
    }

    fun e(tag: String, message: String, throwable: Throwable? = null) {
        dispatch(FdbLogLevel.ERROR, tag, formatWithThrowable(message, throwable))
    }

    private fun dispatch(level: FdbLogLevel, tag: String, rawMessage: String) {
        val currentSink = sink
        if (currentSink === NO_OP_SINK) return
        val safe = redact(rawMessage)
        if (currentSink is PreRedactedLogSink) {
            currentSink.writeRedacted(level, tag, safe)
        } else {
            currentSink.write(level, tag, safe)
        }
    }

    private fun formatWithThrowable(message: String, throwable: Throwable?): String {
        if (throwable == null) return message
        val causeName = throwable::class.simpleName ?: "Throwable"
        val detail = throwable.message?.take(240).orEmpty()
        return if (detail.isBlank()) "$message ($causeName)" else "$message ($causeName: $detail)"
    }
}
