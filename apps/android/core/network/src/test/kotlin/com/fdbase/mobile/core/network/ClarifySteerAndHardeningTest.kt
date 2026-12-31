package com.fdbase.mobile.core.network

import app.cash.turbine.test
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ClarifySteerAndHardeningTest {
    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var endpoint: ServerEndpoint

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        vault = InMemoryCredentialVault()
        endpoint = ServerEndpoint(
            serverId = "srv-hardening",
            baseUrl = server.url("/").toString().trimEnd('/'),
        )
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `submitAgentClarification sends strict OpenAPI answers-only top-level payload`() = runTest {
        vault.saveBearerToken(endpoint.serverId, "tok_clarify")
        val client = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            ioDispatcher = StandardTestDispatcher(testScheduler),
        )

        repeat(4) {
            server.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/json"),
                    body = """{"accepted":true,"run_id":"run-42","question_id":"q-1"}""",
                ),
            )
        }

        // 1. Legacy single answer string
        val r1 = client.submitAgentClarification(
            endpoint = endpoint,
            runId = "run-42",
            questionId = "q-1",
            request = SubmitClarificationRequest(answer = "Proceed with deploy"),
        )
        assertTrue(r1 is AppResult.Success)
        val body1 = FdbNetworkJson.instance.parseToJsonElement(server.takeRequest().body?.utf8().orEmpty()).jsonObject
        assertEquals(setOf("answers"), body1.keys)
        assertEquals("Proceed with deploy", body1["answers"]?.jsonObject?.get("q-1")?.jsonPrimitive?.content)

        // 2. Legacy multi-select options
        val r2 = client.submitAgentClarification(
            endpoint = endpoint,
            runId = "run-42",
            questionId = "q-1",
            request = SubmitClarificationRequest(selectedOptions = listOf("opt_a", "opt_b")),
        )
        assertTrue(r2 is AppResult.Success)
        val body2 = FdbNetworkJson.instance.parseToJsonElement(server.takeRequest().body?.utf8().orEmpty()).jsonObject
        assertEquals(setOf("answers"), body2.keys)
        val arr2 = body2["answers"]?.jsonObject?.get("q-1")?.jsonArray?.map { it.jsonPrimitive.content }
        assertEquals(listOf("opt_a", "opt_b"), arr2)

        // 3. Legacy selectedOptions + free text
        val r3 = client.submitAgentClarification(
            endpoint = endpoint,
            runId = "run-42",
            questionId = "q-1",
            request = SubmitClarificationRequest(
                selectedOptions = listOf("opt_a"),
                text = "custom note",
            ),
        )
        assertTrue(r3 is AppResult.Success)
        val body3 = FdbNetworkJson.instance.parseToJsonElement(server.takeRequest().body?.utf8().orEmpty()).jsonObject
        assertEquals(setOf("answers"), body3.keys)
        val nested3 = body3["answers"]?.jsonObject?.get("q-1")?.jsonObject
        assertEquals(listOf("opt_a"), nested3?.get("selected_options")?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("custom note", nested3?.get("text")?.jsonPrimitive?.content)

        // 4. Explicit structured answers map
        val r4 = client.submitAgentClarification(
            endpoint = endpoint,
            runId = "run-42",
            questionId = "q-1",
            request = SubmitClarificationRequest(
                answers = mapOf(
                    "item_env" to JsonPrimitive("prod"),
                    "item_flags" to JsonArray(listOf(JsonPrimitive("canary"), JsonPrimitive("strict"))),
                ),
            ),
        )
        assertTrue(r4 is AppResult.Success)
        val body4 = FdbNetworkJson.instance.parseToJsonElement(server.takeRequest().body?.utf8().orEmpty()).jsonObject
        assertEquals(setOf("answers"), body4.keys)
        assertEquals("prod", body4["answers"]?.jsonObject?.get("item_env")?.jsonPrimitive?.content)
        assertEquals(
            listOf("canary", "strict"),
            body4["answers"]?.jsonObject?.get("item_flags")?.jsonArray?.map { it.jsonPrimitive.content },
        )
    }

    @Test
    fun `steerAgentRun parses real SteerRunResponse fields and mirrors accepted=false into queued`() = runTest {
        vault.saveBearerToken(endpoint.serverId, "tok_steer")
        val client = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            ioDispatcher = StandardTestDispatcher(testScheduler),
        )

        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "accepted": true,
                      "run_id": "run-steer-1",
                      "phase": "running",
                      "queue_depth": 2,
                      "deduplicated": true,
                      "cancelled_approval_ids": ["ap-1", "ap-2"]
                    }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "accepted": false,
                      "run_id": "run-steer-1",
                      "phase": "completed",
                      "queue_depth": 0,
                      "deduplicated": false,
                      "cancelled_approval_ids": null
                    }
                """.trimIndent(),
            ),
        )

        val acceptedRes = client.steerAgentRun(
            endpoint = endpoint,
            runId = "run-steer-1",
            request = SteerAgentRunRequest(content = "focus on tests", clientSendKey = "k-1"),
        )
        assertTrue(acceptedRes is AppResult.Success)
        val acceptedVal = (acceptedRes as AppResult.Success).value
        assertTrue(acceptedVal.accepted)
        assertTrue(acceptedVal.queued)
        assertEquals("run-steer-1", acceptedVal.runId)
        assertEquals("running", acceptedVal.phase)
        assertEquals(2, acceptedVal.queueDepth)
        assertTrue(acceptedVal.deduplicated)
        assertEquals(listOf("ap-1", "ap-2"), acceptedVal.cancelledApprovalIds)

        val rejectedRes = client.steerAgentRun(
            endpoint = endpoint,
            runId = "run-steer-1",
            request = SteerAgentRunRequest(content = "too late", clientSendKey = "k-2"),
        )
        assertTrue(rejectedRes is AppResult.Success)
        val rejectedVal = (rejectedRes as AppResult.Success).value
        assertFalse(rejectedVal.accepted)
        assertFalse(rejectedVal.queued)
        assertEquals("completed", rejectedVal.phase)
        assertEquals(0, rejectedVal.queueDepth)
        assertFalse(rejectedVal.deduplicated)
        assertEquals(emptyList<String>(), rejectedVal.cancelledApprovalIds)
    }

    @Test
    fun `FdbSseClient attaches Origin header in Cookie auth mode`() = kotlinx.coroutines.runBlocking {
        vault.saveSessionCookie(endpoint.serverId, "sess_cookie_val")
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 1\nevent: kill_switch\ndata: {\"ok\":true}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 10L },
        )

        withTimeout(5_000L) {
            sseClient.streamAuthEvents(endpoint).test {
                val frame = awaitItem()
                assertEquals("kill_switch", frame.event)
                awaitComplete()
            }
        }

        val req = server.takeRequest()
        assertEquals("fdbase_session=sess_cookie_val", req.headers["Cookie"])
        assertEquals(endpoint.baseUrl, req.headers["Origin"])
    }

    @Test
    fun `FdbSseClient debounce resets on rapid foreground toggle without killing active stream`() = kotlinx.coroutines.runBlocking {
        vault.saveBearerToken(endpoint.serverId, "tok_sse_debounce")
        val fgState = MutableAppForegroundState(initialForeground = true)
        val secondFrameGate = CountDownLatch(1)

        server.enqueue(
            MockResponse.Builder()
                .code(200)
                .headers(headersOf("Content-Type", "text/event-stream"))
                .body(
                    object : mockwebserver3.MockResponseBody {
                        override val contentLength: Long = -1L
                        override fun writeTo(sink: okio.BufferedSink) {
                            sink.writeUtf8("id: 1\nevent: text_delta\ndata: {\"delta\":\"a\"}\n\n")
                            sink.flush()
                            secondFrameGate.await(5, TimeUnit.SECONDS)
                            sink.writeUtf8("id: 2\nevent: kill_switch\ndata: {\"done\":true}\n\n")
                            sink.flush()
                        }
                    },
                )
                .build(),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            foregroundState = fgState,
            backoff = SseReconnectBackoff { 10L },
            backgroundGracePeriodMs = 250L,
        )

        try {
            withTimeout(5_000L) {
                sseClient.streamAuthEvents(endpoint).test {
                    val first = awaitItem()
                    assertEquals("1", first.id)

                    // Toggle background -> foreground quickly before grace period expires
                    fgState.setForeground(false)
                    delay(80L)
                    fgState.setForeground(true)
                    delay(220L)

                    // Stream must still be alive on the same HTTP connection
                    secondFrameGate.countDown()
                    val second = awaitItem()
                    assertEquals("2", second.id)
                    assertEquals("kill_switch", second.event)
                    awaitComplete()
                }
            }
        } finally {
            secondFrameGate.countDown()
        }

        assertEquals(1, server.requestCount)
    }

    @Test
    fun `CaptureSessionSyncClient invokes unauthorizedHandler on 401 during JSON and binary upload`(@TempDir tempDir: File) = runTest {
        vault.saveBearerToken(endpoint.serverId, "expired_tok")
        val refreshCalls = AtomicInteger(0)

        val client = OkHttpCaptureSessionSyncClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            ioDispatcher = StandardTestDispatcher(testScheduler),
            unauthorizedHandler = UnauthorizedHandler { serverId ->
                refreshCalls.incrementAndGet()
                vault.saveBearerToken(serverId, "fresh_tok")
                true
            },
        )

        // 1. JSON endpoint: 401 -> refresh -> 200
        server.enqueue(MockResponse(code = 401, body = """{"status":401,"code":"unauthorized","title":"Expired"}"""))
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"id":"cs-1","space_slug":"personal-u1","status":"recording"}""",
            ),
        )

        val sessionRes = client.createCaptureSession(
            endpoint = endpoint,
            request = CreateCaptureSessionRequest(spaceSlug = "personal-u1", deviceId = "android-test-1"),
        )
        assertTrue(sessionRes is AppResult.Success)
        assertEquals(1, refreshCalls.get())
        assertEquals("Bearer expired_tok", server.takeRequest().headers["Authorization"])
        assertEquals("Bearer fresh_tok", server.takeRequest().headers["Authorization"])

        // 2. Binary part PUT: init 200 -> part PUT 401 -> refresh -> part PUT 200 -> complete 200
        val wavFile = File(tempDir, "seg.wav").apply { writeBytes(ByteArray(32) { 0x11 }) }
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"upload_id":"up-1","part_size_bytes":1024}""",
            ),
        )
        server.enqueue(MockResponse(code = 401, body = """{"status":401,"code":"unauthorized"}"""))
        server.enqueue(MockResponse(code = 200, body = """{}"""))
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"file":{"id":"vfs-123","space_slug":"personal-u1","rel_path":".meetings/seg.wav","size_bytes":32}}""",
            ),
        )

        val uploadRes = client.uploadAudioSegmentFile(
            endpoint = endpoint,
            spaceSlug = "personal-u1",
            relPath = ".meetings/seg.wav",
            audioFile = wavFile,
        )
        assertTrue(uploadRes is AppResult.Success)
        assertEquals("vfs-123", (uploadRes as AppResult.Success).value.vfsFileId)
        assertEquals(2, refreshCalls.get())

        // 3. When unauthorizedHandler returns false, surfaces SIGN_IN_AGAIN cleanly
        val failingClient = OkHttpCaptureSessionSyncClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            ioDispatcher = StandardTestDispatcher(testScheduler),
            unauthorizedHandler = UnauthorizedHandler { false },
        )
        server.enqueue(MockResponse(code = 401, body = """{"status":401,"code":"unauthorized"}"""))
        val failRes = failingClient.fetchCaptureSession(endpoint, "cs-1")
        assertTrue(failRes is AppResult.Failure)
        assertEquals(ErrorRecoveryAction.SIGN_IN_AGAIN, (failRes as AppResult.Failure).error.recoveryAction)
    }
}
