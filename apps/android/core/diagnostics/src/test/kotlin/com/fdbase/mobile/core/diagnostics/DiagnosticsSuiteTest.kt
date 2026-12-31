package com.fdbase.mobile.core.diagnostics

import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class DiagnosticsSuiteTest {

    @Serializable
    private data class GoldenFile(
        @SerialName("schema_version")
        val schemaVersion: String,
        val cases: List<GoldenCase>,
    )

    @Serializable
    private data class GoldenCase(
        val id: String,
        val category: String,
        val input: String,
        val expected: String,
        @SerialName("must_not_contain")
        val mustNotContain: List<String>,
    )

    private class TestDispatchers(private val dispatcher: CoroutineDispatcher) : AppDispatchers {
        override val main: CoroutineDispatcher = dispatcher
        override val mainImmediate: CoroutineDispatcher = dispatcher
        override val io: CoroutineDispatcher = dispatcher
        override val default: CoroutineDispatcher = dispatcher
    }

    @Test
    fun `DiagnosticsRedactor passes 100 percent of contracts diagnostics-redaction-golden json vectors`() {
        val goldenFile = locateGoldenFile()
        assertTrue(goldenFile.isFile, "Expected contracts/diagnostics-redaction-golden.json at ${goldenFile.absolutePath}")

        val parsed = Json { ignoreUnknownKeys = true }.decodeFromString<GoldenFile>(goldenFile.readText(Charsets.UTF_8))
        assertEquals("fdbase.diagnostics.redaction.golden/v1", parsed.schemaVersion)
        assertEquals(8, parsed.cases.size)

        for (vector in parsed.cases) {
            val actual = DiagnosticsRedactor.redact(vector.input)
            assertEquals(vector.expected, actual, "Golden redaction case '${vector.id}' mismatch")
            for (secret in vector.mustNotContain) {
                assertFalse(actual.contains(secret), "Golden case '${vector.id}' leaked '$secret'")
            }
        }
    }

    @Test
    fun `DiagnosticsRedactor redacts session cookies, PKCE and desktop JSON tokens, OAuth query codes, and truncates huge traces`() {
        val sample = """
            Cookie: theme=dark; fdbase_session=sess_topsecret_cookie_999; Path=/
            Set-Cookie: fdbase_session=sess_setcookie_888; HttpOnly
            {"desktop_token":"dt_secret_val_111","code_verifier":"verifier_secret_222","refresh_token":"rt_secret_333"}
            redirect=fdb://auth-callback?origin=https://corp.test&code=auth_code_secret_444
            callback=https://corp.test/cb?code=first_code_555&state=ok
        """.trimIndent()

        val redacted = DiagnosticsRedactor.redact(sample)
        assertFalse(redacted.contains("sess_topsecret_cookie_999"))
        assertFalse(redacted.contains("sess_setcookie_888"))
        assertFalse(redacted.contains("dt_secret_val_111"))
        assertFalse(redacted.contains("verifier_secret_222"))
        assertFalse(redacted.contains("rt_secret_333"))
        assertFalse(redacted.contains("auth_code_secret_444"))
        assertFalse(redacted.contains("first_code_555"))
        assertTrue(redacted.contains("fdbase_session=[REDACTED]"))
        assertTrue(redacted.contains("\"desktop_token\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"code_verifier\":\"[REDACTED]\""))
        assertTrue(redacted.contains("\"refresh_token\":\"[REDACTED]\""))
        assertTrue(redacted.contains("&code=[REDACTED]"))
        assertTrue(redacted.contains("?code=[REDACTED]"))

        // Anti-ReDoS oversized stack truncation
        val hugeTrace = "at com.fdbase.Foo.bar(Foo.kt:1)\n".repeat(10_000) + "fdbase_session=should_be_cut_off"
        assertTrue(hugeTrace.length > DiagnosticsRedactor.MAX_INPUT_CHARS)
        val startMs = System.currentTimeMillis()
        val truncated = DiagnosticsRedactor.redact(hugeTrace)
        val elapsedMs = System.currentTimeMillis() - startMs
        assertTrue(truncated.endsWith(DiagnosticsRedactor.TRUNCATED_SUFFIX))
        assertTrue(truncated.length <= DiagnosticsRedactor.MAX_INPUT_CHARS + DiagnosticsRedactor.TRUNCATED_SUFFIX.length)
        assertFalse(truncated.contains("should_be_cut_off"))
        assertTrue(elapsedMs < 2_000L, "Redaction of huge trace took too long: ${elapsedMs}ms")
    }

    @Test
    fun `DiagnosticsPreferences defaults to OFF, WORKSPACE_SERVER route, unconfirmed consent, and backward-compatible load`(
        @TempDir tempDir: File,
    ) {
        val clock = AtomicLong(1_700_000_000_000L)
        val prefs = DiagnosticsPreferences(baseDir = tempDir, clockEpochMs = { clock.get() })

        val initial = prefs.load()
        assertFalse(initial.crashReportingEnabled)
        assertFalse(initial.telemetryEnabled)
        assertFalse(initial.consentConfirmed)
        assertEquals(DiagnosticsRoute.WORKSPACE_SERVER, initial.route)
        assertEquals(DiagnosticsPreferencesSnapshot.DEFAULT_INGEST_BASE_URL, initial.ingestBaseUrl)
        assertTrue(initial.installId.isNotBlank())
        assertFalse(prefs.shouldSendTelemetryNow())

        // Reset install ID generates a new UUID
        val reset = prefs.resetInstallId()
        assertNotEquals(initial.installId, reset.installId)

        // Confirm consent + opt in to telemetry -> 24h throttle active
        val optedIn = prefs.setOnboardingConsent(true)
        assertTrue(optedIn.consentConfirmed)
        assertTrue(optedIn.crashReportingEnabled)
        assertTrue(optedIn.telemetryEnabled)
        assertTrue(prefs.shouldSendTelemetryNow())

        prefs.markTelemetrySent()
        assertFalse(prefs.shouldSendTelemetryNow())
        clock.addAndGet(DiagnosticsPreferences.TELEMETRY_THROTTLE_INTERVAL_MS - 1_000L)
        assertFalse(prefs.shouldSendTelemetryNow())
        clock.addAndGet(1_000L)
        assertTrue(prefs.shouldSendTelemetryNow())

        // Backward-compatible deserialization of legacy JSON without consent_confirmed / route
        val legacyDir = File(tempDir, "legacy").apply { mkdirs() }
        File(legacyDir, "diagnostics-preferences.json").writeText(
            """{"install_id":"legacy-id-1","crash_reporting_enabled":true,"telemetry_enabled":false}""",
            Charsets.UTF_8,
        )
        val legacyLoaded = DiagnosticsPreferences(baseDir = legacyDir).load()
        assertEquals("legacy-id-1", legacyLoaded.installId)
        assertTrue(legacyLoaded.crashReportingEnabled)
        assertFalse(legacyLoaded.telemetryEnabled)
        assertFalse(legacyLoaded.consentConfirmed)
        assertEquals(DiagnosticsRoute.WORKSPACE_SERVER, legacyLoaded.route)
    }

    @Test
    fun `unconfirmed consent enforces strict No-op for sendTelemetryIfDue and flushPendingCrashes with zero network traffic`(
        @TempDir tempDir: File,
    ) = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val prefs = DiagnosticsPreferences(baseDir = tempDir)
            prefs.setIngestBaseUrl(server.url("/").toString().trimEnd('/'))
            prefs.setRoute(DiagnosticsRoute.PUBLIC_CLOUD)
            // Seed a pending crash directly (without confirming consent)
            val handler = FDBCrashHandler(preferences = prefs, appVersion = "1.0.0", osVersion = "Android 15")
            handler.captureThrowable("main", RuntimeException("pre-consent boom"))

            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = DiagnosticsClient(
                preferences = prefs,
                isOnlineProvider = { true },
                dispatchers = TestDispatchers(dispatcher),
                appVersion = "1.0.0",
                osVersion = "Android 15",
            )

            assertFalse(client.sendTelemetryIfDue("1.0.0", "Android 15"))
            assertEquals(0, client.flushPendingCrashes())
            assertEquals(0, server.requestCount, "Unconfirmed consent MUST emit 0 HTTP packets")
            assertEquals(1, prefs.listPendingCrashes().size)
        } finally {
            server.close()
        }
    }

    @Test
    fun `FDBCrashHandler respects opt-in consent, writes redacted pending crash, and delegates to original handler`(
        @TempDir tempDir: File,
    ) {
        val prefs = DiagnosticsPreferences(baseDir = tempDir)
        val delegated = AtomicBoolean(false)
        val previous = Thread.UncaughtExceptionHandler { _, _ -> delegated.set(true) }

        val handler = FDBCrashHandler(
            preferences = prefs,
            appVersion = "1.0.0",
            osVersion = "Android 15 (API 35)",
            previousHandler = previous,
            idGenerator = { "crash-test-01" },
        )

        // Default OFF -> does not record crash until opted in, still delegates
        handler.uncaughtException(Thread.currentThread(), IllegalStateException("before consent"))
        assertTrue(delegated.get())
        assertTrue(prefs.listPendingCrashes().isEmpty())

        // Opt in -> captures redacted crash
        delegated.set(false)
        prefs.setCrashReportingEnabled(true)
        val secretKey = "fdb_" + "pat_0123456789abcdef0123"
        handler.uncaughtException(
            Thread.currentThread(),
            IllegalStateException("failed with Bearer supersecretjwt12345 and $secretKey"),
        )

        assertTrue(delegated.get(), "Original UncaughtExceptionHandler must be invoked")
        val pendingFile = File(prefs.crashesDir, "pending-crash-test-01.json")
        assertTrue(pendingFile.isFile, "Expected atomic pending-<id>.json file on disk")

        val listed = prefs.listPendingCrashes()
        assertEquals(1, listed.size)
        assertFalse(listed.first().summary.contains("supersecretjwt12345"))
        assertFalse(listed.first().summary.contains(secretKey))
        assertTrue(listed.first().redactedPayloadJson.contains("[REDACTED]"))
        assertTrue(listed.first().redactedPayloadJson.contains("[REDACTED_KEY]"))

        prefs.removePendingCrash("crash-test-01")
        assertTrue(prefs.listPendingCrashes().isEmpty())
    }

    @Test
    fun `WORKSPACE_SERVER channel posts to upstream ops crashes and feedback with auth headers and never fabricates ticket_code`(
        @TempDir tempDir: File,
    ) = runTest {
        val workspaceServer = MockWebServer()
        val cloudServer = MockWebServer()
        workspaceServer.enqueue(MockResponse(code = 200, body = """{"crash_id":"c-1","saved_locally":true}"""))
        // Server intentionally omits ticket_code -> client MUST return null instead of fabricating FDB-XXXX
        workspaceServer.enqueue(MockResponse(code = 200, body = """{"ok":true,"feedback_id":"fb-1"}"""))
        workspaceServer.start()
        cloudServer.start()

        try {
            val prefs = DiagnosticsPreferences(baseDir = tempDir)
            prefs.setIngestBaseUrl(cloudServer.url("/").toString().trimEnd('/'))
            prefs.setOnboardingConsent(true)
            // Route remains default WORKSPACE_SERVER

            val handler = FDBCrashHandler(preferences = prefs, appVersion = "1.4.0", osVersion = "Android 16")
            handler.captureThrowable("main", RuntimeException("workspace crash"))

            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = DiagnosticsClient(
                preferences = prefs,
                isOnlineProvider = { true },
                dispatchers = TestDispatchers(dispatcher),
                appVersion = "1.4.0",
                osVersion = "Android 16",
                workspaceServerProvider = {
                    DiagnosticsWorkspaceServerConfig(
                        baseUrl = workspaceServer.url("/").toString().trimEnd('/'),
                        httpClient = OkHttpClient(),
                        authHeadersProvider = { mapOf("Authorization" to "Bearer fdb_enterprise_tok") },
                    )
                },
            )

            assertEquals(1, client.flushPendingCrashes())

            val fbRes = client.submitFeedback(
                FeedbackSubmission(
                    category = FeedbackCategory.PERFORMANCE,
                    description = "slow list",
                    includeDiagnostics = true,
                    diagnosticsSummary = "app=1.4.0",
                ),
            )
            assertTrue(fbRes is AppResult.Success)
            assertNull(
                (fbRes as AppResult.Success).value.ticketCode,
                "Client MUST NOT fabricate fake FDB-XXXX ticket_code when server omits it",
            )

            // Telemetry stays No-op on WORKSPACE_SERVER route (zero traffic to public cloud!)
            assertFalse(client.sendTelemetryIfDue("1.4.0", "Android 16"))

            assertEquals(0, cloudServer.requestCount, "WORKSPACE_SERVER route MUST emit 0 requests to public cloud")
            assertEquals(2, workspaceServer.requestCount)

            val r1 = workspaceServer.takeRequest()
            assertEquals("/api/v1/ops/crashes", r1.target)
            assertEquals("Bearer fdb_enterprise_tok", r1.headers["Authorization"])
            assertTrue(r1.body?.utf8().orEmpty().contains(""""client":"android""""))

            val r2 = workspaceServer.takeRequest()
            assertEquals("/api/v1/ops/feedback", r2.target)
            assertEquals("Bearer fdb_enterprise_tok", r2.headers["Authorization"])
            assertTrue(r2.body?.utf8().orEmpty().contains(""""category":"ux""""))
        } finally {
            workspaceServer.close()
            cloudServer.close()
        }
    }

    @Test
    fun `DiagnosticsClient offline circuit-breaker short-circuits without hitting network`(@TempDir tempDir: File) = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val prefs = DiagnosticsPreferences(baseDir = tempDir)
            prefs.setIngestBaseUrl(server.url("/").toString().trimEnd('/'))
            prefs.setRoute(DiagnosticsRoute.PUBLIC_CLOUD)
            prefs.setOnboardingConsent(true)
            val handler = FDBCrashHandler(preferences = prefs, appVersion = "1.0.0", osVersion = "Android 15")
            val report = handler.captureThrowable("main", RuntimeException("boom"))

            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = DiagnosticsClient(
                preferences = prefs,
                isOnlineProvider = { false },
                dispatchers = TestDispatchers(dispatcher),
                appVersion = "1.0.0",
                osVersion = "Android 15",
            )

            assertFalse(client.sendTelemetryIfDue("1.0.0", "Android 15"))
            assertEquals(0, client.flushPendingCrashes())
            val crashResult = client.sendPendingCrash(report.id, "note")
            assertTrue(crashResult is AppResult.Failure)
            val fbResult = client.submitFeedback(FeedbackSubmission(FeedbackCategory.BUG, "offline bug"))
            assertTrue(fbResult is AppResult.Failure)

            assertEquals(0, server.requestCount, "Offline circuit-breaker must emit 0 HTTP requests")
            assertEquals(1, prefs.listPendingCrashes().size)
        } finally {
            server.close()
        }
    }

    @Test
    fun `PUBLIC_CLOUD channel sends L2 Wire v1 payloads only after explicit route selection and consent`(
        @TempDir tempDir: File,
    ) = runTest {
        val server = MockWebServer()
        server.enqueue(MockResponse(code = 200, body = """{"ok":true}"""))
        server.enqueue(MockResponse(code = 200, body = """{"ticket_code":"FDB-AND-7721","received_at":"2026-12-25T15:00:00Z"}"""))
        server.enqueue(MockResponse(code = 200, body = """{"ok":true}"""))
        server.start()

        try {
            val prefs = DiagnosticsPreferences(baseDir = tempDir)
            prefs.setIngestBaseUrl(server.url("/").toString().trimEnd('/'))
            prefs.setRoute(DiagnosticsRoute.PUBLIC_CLOUD)
            prefs.setOnboardingConsent(true)

            val handler = FDBCrashHandler(preferences = prefs, appVersion = "1.3.0", osVersion = "Android 16")
            val report = handler.captureThrowable("main", RuntimeException("boom"))

            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = DiagnosticsClient(
                preferences = prefs,
                isOnlineProvider = { true },
                dispatchers = TestDispatchers(dispatcher),
                appVersion = "1.3.0",
                osVersion = "Android 16",
            )

            // 1. POST /v1/crashes
            val crashRes = client.sendPendingCrash(report.id, "note with Bearer tok_secret_987654321")
            assertTrue(crashRes is AppResult.Success)
            assertTrue(prefs.listPendingCrashes().isEmpty())

            // 2. POST /v1/feedback
            val sampleKey = "sk" + "-live9876543210abcdefghijklmnop"
            val fbRes = client.submitFeedback(
                FeedbackSubmission(
                    category = FeedbackCategory.PERFORMANCE,
                    description = "slow screen with $sampleKey",
                    contact = "dev@example.com",
                    includeDiagnostics = true,
                    diagnosticsSummary = "app_version=1.3.0",
                ),
            )
            assertTrue(fbRes is AppResult.Success)
            assertEquals("FDB-AND-7721", (fbRes as AppResult.Success).value.ticketCode)

            // 3. POST /v1/telemetry (first sends, second within 24h throttles)
            assertTrue(client.sendTelemetryIfDue("1.3.0", "Android 16"))
            assertFalse(client.sendTelemetryIfDue("1.3.0", "Android 16"))

            assertEquals(3, server.requestCount)
            val r1 = server.takeRequest()
            assertEquals("/v1/crashes", r1.target)
            assertEquals("v1", r1.headers["X-FDB-Wire-Version"])
            val body1 = r1.body?.utf8().orEmpty()
            assertFalse(body1.contains("tok_secret_987654321"))
            assertTrue(body1.contains("[REDACTED]"))

            val r2 = server.takeRequest()
            assertEquals("/v1/feedback", r2.target)
            val body2 = r2.body?.utf8().orEmpty()
            assertFalse(body2.contains(sampleKey))
            assertTrue(body2.contains("[REDACTED_KEY]"))

            val r3 = server.takeRequest()
            assertEquals("/v1/telemetry", r3.target)
            val body3 = r3.body?.utf8().orEmpty()
            assertTrue(body3.contains(""""platform":"android""""))
            assertTrue(body3.contains(""""app_version":"1.3.0""""))
        } finally {
            server.close()
        }
    }

    @Test
    fun `DiagnosticsClient rethrows CancellationException, classifies IOException as CHECK_NETWORK, and populates redacted frames`(
        @TempDir tempDir: File,
    ) = runTest {
        val prefs = DiagnosticsPreferences(baseDir = tempDir)
        prefs.setRoute(DiagnosticsRoute.PUBLIC_CLOUD)
        prefs.setOnboardingConsent(true)

        val handler = FDBCrashHandler(preferences = prefs, appVersion = "1.5.0", osVersion = "Android 16")
        val report = handler.captureThrowable("main", IllegalStateException("boom with Bearer tok_secret_12345"))
        assertTrue(report.frames.isNotEmpty(), "Crash handler must capture structured stack frames")
        assertTrue(report.frames.all { frame ->
            !(frame.fn.orEmpty().contains("tok_secret_12345")) &&
                !(frame.file.orEmpty().contains("tok_secret_12345"))
        })

        // 1. Verify Wire v1 crash payload carries schema_version, crash_id, and error with frames
        val server = MockWebServer()
        server.enqueue(MockResponse(code = 200, body = """{"ok":true}"""))
        server.start()
        try {
            prefs.setIngestBaseUrl(server.url("/").toString().trimEnd('/'))
            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = DiagnosticsClient(
                preferences = prefs,
                isOnlineProvider = { true },
                dispatchers = TestDispatchers(dispatcher),
                appVersion = "1.5.0",
                osVersion = "Android 16",
            )
            val okRes = client.sendPendingCrash(report.id)
            assertTrue(okRes is AppResult.Success)
            val reqBody = server.takeRequest().body?.utf8().orEmpty()
            assertTrue(reqBody.contains(""""schema_version":"v1""""))
            assertTrue(reqBody.contains(""""crash_id":"${report.id}""""))
            assertTrue(reqBody.contains(""""error":{"""))
            assertTrue(reqBody.contains(""""frames":["""))
        } finally {
            server.close()
        }

        // 2. Verify IOException is classified as CHECK_NETWORK (not Unexpected/RETRY)
        val ioClient = OkHttpClient.Builder()
            .addInterceptor { throw java.io.IOException("connection reset by peer") }
            .build()
        val report2 = handler.captureThrowable("main", RuntimeException("io test"))
        val dispatcher2 = StandardTestDispatcher(testScheduler)
        val netClient = DiagnosticsClient(
            preferences = prefs,
            httpClient = ioClient,
            isOnlineProvider = { true },
            dispatchers = TestDispatchers(dispatcher2),
            appVersion = "1.5.0",
            osVersion = "Android 16",
        )
        val ioRes = netClient.sendPendingCrash(report2.id)
        assertTrue(ioRes is AppResult.Failure)
        assertEquals(
            com.fdbase.mobile.core.common.ErrorRecoveryAction.CHECK_NETWORK,
            (ioRes as AppResult.Failure).error.recoveryAction,
        )

        // 3. Verify CancellationException is re-thrown and never swallowed into AppResult.Failure
        val cancelClient = OkHttpClient.Builder()
            .addInterceptor { throw kotlinx.coroutines.CancellationException("cancelled by scope") }
            .build()
        val cancelDiagClient = DiagnosticsClient(
            preferences = prefs,
            httpClient = cancelClient,
            isOnlineProvider = { true },
            dispatchers = TestDispatchers(dispatcher2),
            appVersion = "1.5.0",
            osVersion = "Android 16",
        )
        var caughtCancellation = false
        try {
            cancelDiagClient.sendPendingCrash(report2.id)
        } catch (_: kotlinx.coroutines.CancellationException) {
            caughtCancellation = true
        }
        assertTrue(caughtCancellation, "DiagnosticsClient must re-throw CancellationException")
    }

    private fun locateGoldenFile(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".")
        while (dir != null) {
            val candidate = File(dir, "contracts/diagnostics-redaction-golden.json")
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        error("Could not locate contracts/diagnostics-redaction-golden.json from ${System.getProperty("user.dir")}")
    }
}
