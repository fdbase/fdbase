package com.fdbase.mobile.core.network

import app.cash.turbine.test
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class FdbSseClientTest {
    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var endpoint: ServerEndpoint

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        val baseUrl = server.url("/").toString().trimEnd('/')
        endpoint = ServerEndpoint(serverId = "srv-sse", baseUrl = baseUrl)
        vault = InMemoryCredentialVault()
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `streams frames and reconnects with Last-Event-ID and after_seq after mid-stream drop`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")

        // First stream drops cleanly after seq 10 & 11
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = buildString {
                    append(": ping\n\n")
                    append("id: 10\n")
                    append("event: text_delta\n")
                    append("data: {\"delta\":\"Hello\"}\n\n")
                    append("id: 11\n")
                    append("event: text_delta\n")
                    append("data: {\"delta\":\" world\"}\n\n")
                },
            ),
        )
        // Reconnected stream resumes at seq 12 and terminates cleanly via kill_switch
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = buildString {
                    append("id: 12\n")
                    append("event: run.completed\n")
                    append("data: {\"ok\":true}\n\n")
                    append("id: 13\n")
                    append("event: kill_switch\n")
                    append("data: {\"reason\":\"done\"}\n\n")
                },
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "conv-42").test {
            val f1 = awaitItem()
            assertEquals("10", f1.id)
            assertEquals("text_delta", f1.event)
            assertEquals(10L, f1.seq)

            val f2 = awaitItem()
            assertEquals("11", f2.id)
            assertEquals("{\"delta\":\" world\"}", f2.data)

            val f3 = awaitItem()
            assertEquals("12", f3.id)
            assertEquals("run.completed", f3.event)

            val f4 = awaitItem()
            assertEquals("kill_switch", f4.event)

            awaitComplete()
        }

        val req1 = server.takeRequest()
        assertEquals("/api/v1/ext/routes/workspace-hub-chat/conversations/conv-42/events", req1.target)
        assertEquals("Bearer fdb_sse_token", req1.headers["Authorization"])

        val req2 = server.takeRequest()
        assertEquals("/api/v1/ext/routes/workspace-hub-chat/conversations/conv-42/events?after_seq=11", req2.target)
        assertEquals("11", req2.headers["Last-Event-ID"])
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `stops immediately without reconnecting on HTTP 401`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_revoked_token")
        server.enqueue(MockResponse(code = 401, body = """{"status":401,"code":"auth.revoked"}"""))

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamAuthEvents(endpoint).test {
            val terminal = awaitItem()
            assertEquals(FdbSseClient.EVENT_AUTH_REVOKED, terminal.event)
            assertTrue(terminal.data.contains("401"))
            awaitComplete()
        }

        assertEquals(1, server.requestCount)
    }

    @Test
    fun `stops immediately on auth_revoked SSE event without reconnecting`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_live_token")
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 99\nevent: auth_revoked\ndata: {\"session_id\":\"s1\"}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamAuthEvents(endpoint).test {
            val frame = awaitItem()
            assertEquals("auth_revoked", frame.event)
            assertEquals("99", frame.id)
            awaitComplete()
        }

        assertEquals(1, server.requestCount)
    }

    @Test
    fun `full-jitter exponential backoff follows 1s to 30s ceiling`() {
        val backoff = FullJitterExponentialBackoff(
            initialDelayMs = 1_000L,
            maxDelayMs = 30_000L,
            jitterProvider = { 1.0 },
        )
        assertEquals(1_000L, backoff.nextDelayMs(0))
        assertEquals(2_000L, backoff.nextDelayMs(1))
        assertEquals(4_000L, backoff.nextDelayMs(2))
        assertEquals(8_000L, backoff.nextDelayMs(3))
        assertEquals(16_000L, backoff.nextDelayMs(4))
        assertEquals(30_000L, backoff.nextDelayMs(5))
        assertEquals(30_000L, backoff.nextDelayMs(9))

        val halfJitter = FullJitterExponentialBackoff(
            initialDelayMs = 1_000L,
            maxDelayMs = 30_000L,
            jitterProvider = { 0.5 },
        )
        assertEquals(500L, halfJitter.nextDelayMs(0))
        assertEquals(15_000L, halfJitter.nextDelayMs(6))
    }

    @Test
    fun `waits for foreground state before connecting and streams once resumed`() = runTest {
        val fg = MutableAppForegroundState(initialForeground = false)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 5\nevent: kill_switch\ndata: {}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            foregroundState = fg,
            backoff = SseReconnectBackoff { 1L },
            backgroundGracePeriodMs = 10L,
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "c-bg", initialAfterSeq = 4L).test {
            assertEquals(0, server.requestCount)
            fg.setForeground(true)
            val item = awaitItem()
            assertEquals("5", item.id)
            assertEquals("kill_switch", item.event)
            awaitComplete()
        }

        val req = server.takeRequest()
        assertEquals("/api/v1/ext/routes/workspace-hub-chat/conversations/c-bg/events?after_seq=4", req.target)
        assertEquals("4", req.headers["Last-Event-ID"])
    }

    @Test
    fun `terminates immediately with plugin_unavailable on HTTP 404 when hub-chat plugin is not installed`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")
        server.enqueue(MockResponse(code = 404, body = """{"code":"not_found","message":"plugin not mounted"}"""))

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "conv-missing").test {
            val frame = awaitItem()
            assertEquals(FdbSseClient.EVENT_PLUGIN_UNAVAILABLE, frame.event)
            assertTrue(frame.data.contains("404"))
            awaitComplete()
        }

        assertEquals(1, server.requestCount)
        assertEquals(
            "/api/v1/ext/routes/workspace-hub-chat/conversations/conv-missing/events",
            server.takeRequest().target,
        )
    }

    @Test
    fun `tracks X-Last-Event-ID header across keepalive responses and clamps wait_ms`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream", "X-Last-Event-ID", "77"),
                body = ": keepalive\n\n",
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 78\nevent: kill_switch\ndata: {}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "conv-hdr", waitMs = 99_999).test {
            val frame = awaitItem()
            assertEquals("78", frame.id)
            assertEquals("kill_switch", frame.event)
            awaitComplete()
        }

        val req1 = server.takeRequest()
        assertEquals("/api/v1/ext/routes/workspace-hub-chat/conversations/conv-hdr/events?wait_ms=5000", req1.target)
        val req2 = server.takeRequest()
        assertEquals("77", req2.headers["Last-Event-ID"])
    }

    @Test
    fun `rejects traversal conversationId or invalid pluginSlug fail-closed with zero HTTP requests`() = runTest {
        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "../admin").test {
            awaitComplete()
        }
        sseClient.streamConversationEvents(endpoint, conversationId = "c%2e%2e").test {
            awaitComplete()
        }
        sseClient.streamConversationEvents(endpoint, conversationId = "conv-1", pluginSlug = "BAD_SLUG").test {
            awaitComplete()
        }

        assertEquals(0, server.requestCount)
    }

    @Test
    fun `discards incomplete SSE frame at EOF without blank line and does not advance after_seq`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")
        // First response emits complete seq=10, then an incomplete seq=11 missing terminating \n\n
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 10\nevent: text_delta\ndata: {\"delta\":\"ok\"}\n\nid: 11\nevent: text_delta\ndata: {\"delta\":\"trun",
            ),
        )
        // Reconnect resumes from seq=10 (NOT 11!) and finishes cleanly
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 11\nevent: kill_switch\ndata: {\"done\":true}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationEvents(endpoint, conversationId = "conv-eof").test {
            val f1 = awaitItem()
            assertEquals("10", f1.id)
            assertEquals("text_delta", f1.event)

            val f2 = awaitItem()
            assertEquals("11", f2.id)
            assertEquals("kill_switch", f2.event)
            awaitComplete()
        }

        server.takeRequest()
        val req2 = server.takeRequest()
        assertEquals("10", req2.headers["Last-Event-ID"])
        assertTrue(req2.target.orEmpty().contains("after_seq=10"))
    }

    @Test
    fun `cancelling coroutine on stalled SSE stream cancels OkHttp call immediately without deadlock`() = kotlinx.coroutines.runBlocking {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")
        // Stalled SSE response: emits one frame then blocks the server writer until closed/cancelled
        val releaseServer = java.util.concurrent.CountDownLatch(1)
        server.enqueue(
            MockResponse.Builder()
                .code(200)
                .headers(headersOf("Content-Type", "text/event-stream"))
                .body(
                    object : mockwebserver3.MockResponseBody {
                        override val contentLength: Long = -1L
                        override fun writeTo(sink: okio.BufferedSink) {
                            sink.writeUtf8("id: 1\nevent: text_delta\ndata: {\"delta\":\"hi\"}\n\n")
                            sink.flush()
                            releaseServer.await(10, java.util.concurrent.TimeUnit.SECONDS)
                        }
                    },
                )
                .build(),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
            readTimeoutMs = 30_000L,
        )

        val firstFrameReceived = kotlinx.coroutines.CompletableDeferred<Unit>()
        val job = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Default).launch {
            sseClient.streamConversationEvents(endpoint, conversationId = "conv-cancel").collect { frame ->
                if (frame.id == "1") {
                    firstFrameReceived.complete(Unit)
                }
            }
        }

        try {
            kotlinx.coroutines.withTimeout(3_000L) {
                firstFrameReceived.await()
                val startMs = System.currentTimeMillis()
                job.cancel()
                job.join()
                val elapsedMs = System.currentTimeMillis() - startMs
                assertTrue(elapsedMs < 2_000L, "Expected prompt SSE cancellation, took ${elapsedMs}ms")
            }
        } finally {
            releaseServer.countDown()
            job.cancel()
        }
    }

    @Test
    fun `finite readTimeoutMs triggers clean reconnect when SSE stream goes silent`() = kotlinx.coroutines.runBlocking {
        vault.saveBearerToken("srv-sse", "fdb_sse_token")
        val releaseFirst = java.util.concurrent.CountDownLatch(1)
        server.enqueue(
            MockResponse.Builder()
                .code(200)
                .headers(headersOf("Content-Type", "text/event-stream"))
                .body(
                    object : mockwebserver3.MockResponseBody {
                        override val contentLength: Long = -1L
                        override fun writeTo(sink: okio.BufferedSink) {
                            sink.writeUtf8("id: 20\nevent: text_delta\ndata: {\"delta\":\"part1\"}\n\n")
                            sink.flush()
                            releaseFirst.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        }
                    },
                )
                .build(),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "id: 21\nevent: kill_switch\ndata: {\"resumed\":true}\n\n",
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 10L },
            readTimeoutMs = 200L,
        )

        try {
            kotlinx.coroutines.withTimeout(5_000L) {
                sseClient.streamConversationEvents(endpoint, conversationId = "conv-timeout").test {
                    val f1 = awaitItem()
                    assertEquals("20", f1.id)

                    val f2 = awaitItem()
                    assertEquals("21", f2.id)
                    assertEquals("kill_switch", f2.event)
                    awaitComplete()
                }
            }
        } finally {
            releaseFirst.countDown()
        }

        server.takeRequest()
        val req2 = server.takeRequest()
        assertEquals("20", req2.headers["Last-Event-ID"])
        assertTrue(req2.target.orEmpty().contains("after_seq=20"))
    }

    @Test
    fun `streamEvents subscribes to native Rust events stream with since rev, space_id, and reconnects with updated since`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_rust_token")

        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = buildString {
                    append("id: 41\n")
                    append("event: heartbeat\n")
                    append("data: {\"type\":\"heartbeat\",\"rev\":41,\"timestamp\":\"2026-12-31T00:00:00Z\"}\n\n")
                    append("event: conversation_updated\n")
                    append("data: {\"type\":\"conversation_updated\",\"rev\":42,\"attention_dot\":\"blue\"}\n\n")
                },
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = buildString {
                    append("id: 43\n")
                    append("event: resync_required\n")
                    append("data: {\"type\":\"resync_required\",\"rev\":43,\"current_rev\":600,\"oldest_available_rev\":88,\"requested_since\":42}\n\n")
                    append("id: 44\n")
                    append("event: kill_switch\n")
                    append("data: {\"rev\":44}\n\n")
                },
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamEvents(endpoint, initialSinceRev = 40L, spaceId = "sp-eng").test {
            val f1 = awaitItem()
            assertEquals("heartbeat", f1.event)
            assertEquals(41L, f1.seq)

            val f2 = awaitItem()
            assertEquals("conversation_updated", f2.event)
            assertEquals(42L, f2.seq)

            val f3 = awaitItem()
            assertEquals(FdbSseClient.EVENT_RESYNC_REQUIRED, f3.event)
            assertEquals(43L, f3.seq)

            val f4 = awaitItem()
            assertEquals("kill_switch", f4.event)
            awaitComplete()
        }

        val req1 = server.takeRequest()
        assertEquals("GET", req1.method)
        assertEquals("/api/v1/events/stream?space_id=sp-eng&since=40", req1.target)
        assertEquals("40", req1.headers["Last-Event-ID"])

        val req2 = server.takeRequest()
        assertEquals("GET", req2.method)
        assertEquals("/api/v1/events/stream?space_id=sp-eng&since=42", req2.target)
        assertEquals("42", req2.headers["Last-Event-ID"])
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `streamConversationMessage posts JSON to native Rust POST SSE endpoint without retrying on EOF`() = runTest {
        vault.saveBearerToken("srv-sse", "fdb_post_sse_token")

        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = buildString {
                    append("id: 1\n")
                    append("event: text.delta\n")
                    append("data: {\"delta\":\"Hello from Rust\"}\n\n")
                    append("id: 2\n")
                    append("event: message_done\n")
                    append("data: {\"done\":true}\n\n")
                },
            ),
        )

        val sseClient = FdbSseClient(
            baseHttpClient = OkHttpClient(),
            credentialVault = vault,
            backoff = SseReconnectBackoff { 1L },
        )

        sseClient.streamConversationMessage(
            endpoint = endpoint,
            conversationId = "conv-rust-1",
            request = StreamMessageRequest(
                content = "Summarize sprint risks",
                modelOverride = "default",
            ),
            idempotencyKey = "idem-post-sse-1",
        ).test {
            val f1 = awaitItem()
            assertEquals("text.delta", f1.event)
            assertTrue(f1.data.contains("Hello from Rust"))

            val f2 = awaitItem()
            assertEquals(FdbSseClient.EVENT_MESSAGE_DONE, f2.event)
            awaitComplete()
        }

        // Must NOT auto-retry POST on EOF
        assertEquals(1, server.requestCount)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/v1/conversations/conv-rust-1/messages/stream", req.target)
        assertEquals("Bearer fdb_post_sse_token", req.headers["Authorization"])
        assertEquals("idem-post-sse-1", req.headers["Idempotency-Key"])
        assertEquals("text/event-stream", req.headers["Accept"])
        val body = req.body?.utf8().orEmpty()
        assertTrue(body.contains("\"content\":\"Summarize sprint risks\""))
        assertTrue(body.contains("\"model_override\":\"default\""))

        // Unsafe conversationId rejected fail-closed with zero HTTP requests
        sseClient.streamConversationMessage(
            endpoint = endpoint,
            conversationId = "../escape",
            request = StreamMessageRequest(content = "nope"),
        ).test {
            awaitComplete()
        }
        assertEquals(1, server.requestCount)
    }
}
