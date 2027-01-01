package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.model.ServerCapabilities
import com.fdbase.mobile.core.model.VersionSkewState
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

class OkHttpFdbaseApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var client: OkHttpFdbaseApiClient
    private lateinit var baseUrl: String
    private lateinit var endpoint: ServerEndpoint

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        baseUrl = server.url("/").toString().trimEnd('/')
        endpoint = ServerEndpoint(serverId = "srv-1", baseUrl = baseUrl)
        vault = InMemoryCredentialVault()
        client = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            errorLocale = ErrorLocale.EN,
        )
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `capabilities supports ETag 304 and version skew evaluation`() = runTest {
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json", "ETag", "\"cap-v1\""),
                body = """
                    {
                      "server_version": "0.5.0",
                      "api_version": "v1",
                      "ws_protocol_version": 2,
                      "min_desktop_version": "0.4.0",
                      "hard_block_below": "0.2.0",
                      "password_login_enabled": true,
                      "oidc_enabled": true,
                      "features": ["capabilities", "pair_codes", "sessions"]
                    }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse(
                code = 304,
                headers = headersOf("ETag", "\"cap-v1\""),
                body = "",
            ),
        )

        val first = client.fetchCapabilitiesWithEtag(baseUrl)
        assertTrue(first is AppResult.Success)
        val cached = (first as AppResult.Success).value
        assertFalse(cached.notModified)
        assertEquals("\"cap-v1\"", cached.etag)
        val caps = cached.value
        assertNotNull(caps)
        assertEquals("0.5.0", caps?.serverVersion)
        assertTrue(caps?.oidcEnabled == true)

        assertEquals(VersionSkewState.Compatible, client.evaluateVersionSkew("0.5.0", caps ?: ServerCapabilities()))
        assertTrue(client.evaluateVersionSkew("0.3.1", caps ?: ServerCapabilities()) is VersionSkewState.Warn)
        assertTrue(client.evaluateVersionSkew("0.1.9", caps ?: ServerCapabilities()) is VersionSkewState.HardBlock)

        val second = client.fetchCapabilitiesWithEtag(baseUrl, ifNoneMatch = "\"cap-v1\"")
        assertTrue(second is AppResult.Success)
        val notModified = (second as AppResult.Success).value
        assertTrue(notModified.notModified)
        assertNull(notModified.value)

        val req1 = server.takeRequest()
        val req2 = server.takeRequest()
        assertEquals("/api/v1/capabilities", req1.target)
        assertEquals("\"cap-v1\"", req2.headers["If-None-Match"])
    }

    @Test
    fun `fetchCapabilitiesForSpace sends Android platform headers and decodes min_client_version and enabled_plugins`() = runTest {
        vault.saveBearerToken("srv-1", "fdb_cap_tok")
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "server_version": "0.8.0",
                      "api_version": "v1",
                      "min_client_version": {"desktop": "0.8.0", "ios": "0.8.0", "android": "0.9.0"},
                      "enabled_plugins": ["core.chat", "core.workspace", "core.tables", "core.calendar"],
                      "features": ["sse_rev", "post_message_stream"]
                    }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "text/event-stream"),
                body = "event: text.delta\ndata: {\"delta\":\"Hi Rust\"}\n\nevent: message_done\ndata: {\"rev\":9}\n\n",
            ),
        )

        val capsRes = client.fetchCapabilitiesForSpace(endpoint, spaceId = "sp-main", clientVersion = "0.8.5")
        assertTrue(capsRes is AppResult.Success)
        val caps = (capsRes as AppResult.Success).value
        assertEquals("0.9.0", caps.minClientVersion?.android)
        assertTrue(caps.isPluginEnabled("core.workspace"))
        assertTrue(caps.isPluginEnabled("core.calendar"))
        assertFalse(caps.isPluginEnabled("core.meetings"))
        assertTrue(client.evaluateVersionSkew("0.8.5", caps) is VersionSkewState.Warn)
        assertEquals(VersionSkewState.Compatible, client.evaluateVersionSkew("0.9.0", caps))

        val capReq = server.takeRequest()
        assertEquals("/api/v1/capabilities?space_id=sp-main", capReq.target)
        assertEquals("android", capReq.headers["X-Client-Platform"])
        assertEquals("0.8.5", capReq.headers["X-Client-Version"])

        // Verify sendMessage decodes native text/event-stream responses cleanly
        val sendSseRes = client.sendMessage(endpoint, "conv-rust", SendMessageRequest(content = "Ping"))
        assertTrue(sendSseRes is AppResult.Success)
        val sent = (sendSseRes as AppResult.Success).value
        assertEquals("Hi Rust", sent.run?.output)
        assertEquals(9L, sent.lastSeq)
    }

    @Test
    fun `shell bootstrap falls back cleanly to parallel endpoints on 404`() = runTest {
        vault.saveBearerToken("srv-1", "fdb_boot_token")

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.target) {
                    "/api/v1/shell/bootstrap" -> MockResponse(code = 404, body = """{"status":404}""")
                    "/api/v1/brand" -> MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"brandName":"Acme Workspace"}""",
                    )
                    "/api/v1/auth/me" -> MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"user":{"id":"u1","username":"alice","display_name":"Alice"},"auth_method":"bearer"}""",
                    )
                    "/api/v1/spaces" -> MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"items":[{"id":"sp1","slug":"eng","name":"Engineering"}]}""",
                    )
                    "/api/v1/approvals/count?status=pending" -> MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"count":3,"pending":3}""",
                    )
                    "/api/v1/extensions/ui-manifest" -> MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"slots":[],"allowed_entry_origins":["https://acme.example"]}""",
                    )
                    else -> MockResponse(code = 404)
                }
            }
        }

        val res = client.fetchShellBootstrap(endpoint)
        assertTrue(res is AppResult.Success)
        val bootstrap = (res as AppResult.Success).value.value
        assertNotNull(bootstrap)
        assertEquals("Acme Workspace", bootstrap?.brand?.brandName)
        assertEquals("alice", bootstrap?.me?.user?.username)
        assertEquals(1, bootstrap?.spaces?.size)
        assertEquals(3, bootstrap?.pendingApprovalsCount)
        assertEquals(listOf("https://acme.example"), bootstrap?.uiManifest?.allowedEntryOrigins)
    }

    @Test
    fun `login captures Set-Cookie and authenticated calls prefer Bearer over Cookie`() = runTest {
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf(
                    "Content-Type",
                    "application/json",
                    "Set-Cookie",
                    "fdbase_session=sess_cookie_abc; Path=/; HttpOnly; SameSite=Lax",
                ),
                body = """
                    {
                      "session_id": "sid_99",
                      "desktop_token": "fdb_tok_login_1",
                      "user": {"id": "u1", "username": "alice", "display_name": "Alice"}
                    }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"user":{"id":"u1","username":"alice"},"auth_method":"cookie"}""",
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"user":{"id":"u1","username":"alice"},"auth_method":"bearer"}""",
            ),
        )

        val loginRes = client.login(endpoint, LoginRequest(username = "alice", password = "secret"))
        assertTrue(loginRes is AppResult.Success)
        val loginBody = (loginRes as AppResult.Success).value
        assertEquals("sess_cookie_abc", loginBody.sessionCookie)
        assertEquals("fdb_tok_login_1", loginBody.desktopToken)
        assertFalse(loginBody.toString().contains("sess_cookie_abc"))
        assertFalse(loginBody.toString().contains("fdb_tok_login_1"))

        // Cookie only in vault -> sends Cookie + Origin
        vault.saveCredentials("srv-1", ServerCredentials(sessionCookie = "sess_cookie_abc"))
        assertTrue(client.fetchAuthMe(endpoint) is AppResult.Success)

        // Both Bearer and Cookie -> prefers Bearer
        vault.saveCredentials(
            "srv-1",
            ServerCredentials(bearerToken = "fdb_tok_login_1", sessionCookie = "sess_cookie_abc"),
        )
        assertTrue(client.fetchAuthMe(endpoint) is AppResult.Success)

        server.takeRequest() // login
        val cookieReq = server.takeRequest()
        assertNull(cookieReq.headers["Authorization"])
        assertEquals("fdbase_session=sess_cookie_abc", cookieReq.headers["Cookie"])
        assertEquals(baseUrl, cookieReq.headers["Origin"])

        val bearerReq = server.takeRequest()
        assertEquals("Bearer fdb_tok_login_1", bearerReq.headers["Authorization"])
        assertNull(bearerReq.headers["Cookie"])
    }

    @Test
    fun `pair code preview is non-consuming and redeem defaults enroll_node to false`() = runTest {
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "org_name": "Acme Corp",
                      "origin": "https://fdbase.acme.example",
                      "username": "bob",
                      "display_name": "Bob",
                      "expires_at": "2026-12-25T00:02:00Z"
                    }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf(
                    "Content-Type",
                    "application/json",
                    "Set-Cookie",
                    "fdbase_session=pair_sess_777; HttpOnly",
                ),
                body = """
                    {
                      "desktop_token": "fdb_paired_token_42",
                      "desktop_token_id": "tok_42",
                      "session_id": "sess_42",
                      "user": {"id": "u2", "username": "bob", "display_name": "Bob"},
                      "org": {"id": "o1", "name": "Acme Corp", "slug": "acme"}
                    }
                """.trimIndent(),
            ),
        )

        val previewRes = client.previewPairCode(baseUrl, "PAIR_123456")
        assertTrue(previewRes is AppResult.Success)
        assertEquals("Acme Corp", (previewRes as AppResult.Success).value.orgName)

        val redeemRes = client.redeemPairCode(
            baseUrl,
            PairCodeRedeemRequest(
                code = "PAIR_123456",
                deviceId = "dev-android-1",
                deviceName = "Pixel 9",
            ),
        )
        assertTrue(redeemRes is AppResult.Success)
        val redeemed = (redeemRes as AppResult.Success).value
        assertEquals("fdb_paired_token_42", redeemed.result.desktopToken)
        assertEquals("pair_sess_777", redeemed.sessionCookie)

        val previewReq = server.takeRequest()
        assertEquals("/api/v1/auth/pair-codes/preview", previewReq.target)
        assertTrue(previewReq.body?.utf8().orEmpty().contains("\"code\":\"PAIR_123456\""))

        val redeemReq = server.takeRequest()
        assertEquals("/api/v1/auth/pair-codes/redeem", redeemReq.target)
        val redeemBody = redeemReq.body?.utf8().orEmpty()
        assertTrue(redeemBody.contains("\"enroll_node\":false"))
        assertTrue(redeemBody.contains("\"device_id\":\"dev-android-1\""))
    }

    @Test
    fun `parses RFC 9457 and Huma 422 problem+json into safe HumanError without leaking raw detail`() = runTest {
        server.enqueue(
            MockResponse(
                code = 422,
                headers = headersOf("Content-Type", "application/problem+json"),
                body = """
                    {
                      "type": "about:blank",
                      "title": "Unprocessable Entity",
                      "status": 422,
                      "code": "validation_failed",
                      "detail": "sqlstate 23505 internal stack trace leak",
                      "errors": [
                        {"location": "body.email", "message": "must be a valid email address"},
                        {"location": "body.title", "message": "field is required"}
                      ]
                    }
                """.trimIndent(),
            ),
        )

        val res = client.createConversation(endpoint, CreateConversationRequest(title = ""))
        assertTrue(res is AppResult.Failure)
        val human = (res as AppResult.Failure).error
        assertEquals(ErrorRecoveryAction.FIX_INPUT, human.recoveryAction)
        assertFalse(human.title.contains("sqlstate"))
        assertFalse(human.message.contains("sqlstate"))
        assertEquals(2, human.fieldErrors.size)
        assertEquals("email", human.fieldErrors[0].field)
        assertEquals("title", human.fieldErrors[1].field)
        assertTrue(human.diagnostic.orEmpty().contains("validation_failed"))
    }

    @Test
    fun `single-flight 401 handler triggers once for concurrent requests and retries cleanly`() = runTest {
        val refreshCalls = AtomicInteger(0)
        vault.saveBearerToken("srv-1", "fdb_expired_token")

        val singleFlightClient = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            errorLocale = ErrorLocale.EN,
            unauthorizedHandler = UnauthorizedHandler { serverId ->
                refreshCalls.incrementAndGet()
                vault.saveBearerToken(serverId, "fdb_fresh_token")
                true
            },
        )

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return if (request.headers["Authorization"] == "Bearer fdb_fresh_token") {
                    MockResponse(
                        code = 200,
                        headers = headersOf("Content-Type", "application/json"),
                        body = """{"items":[]}""",
                    )
                } else {
                    MockResponse(
                        code = 401,
                        headers = headersOf("Content-Type", "application/problem+json"),
                        body = """{"status":401,"code":"auth.token_expired"}""",
                    )
                }
            }
        }

        val results = listOf(
            async { singleFlightClient.listSpaces(endpoint) },
            async { singleFlightClient.listSpaces(endpoint) },
            async { singleFlightClient.listSpaces(endpoint) },
        ).awaitAll()

        assertTrue(results.all { it is AppResult.Success })
        assertEquals(1, refreshCalls.get())
    }

    @Test
    fun `spaces, tree, search, conversations, and approval decide with Idempotency-Key work end-to-end`() = runTest {
        vault.saveBearerToken("srv-1", "fdb_work_token")

        // 1. Space tree with real OpenAPI TreeListing shape
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "space_slug": "eng",
                      "path": "",
                      "entries": [
                        {"name": "docs", "rel_path": "docs", "is_dir": true},
                        {"name": "readme.md", "rel_path": "readme.md", "is_dir": false, "size_bytes": 512}
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 2. Search
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"items":[{"id":"h1","space_slug":"eng","title":"Architecture","snippet":"Tone UI"}]}""",
            ),
        )
        // 3. Send conversation message (202 Accepted)
        server.enqueue(
            MockResponse(
                code = 202,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "run": {"id": "run_1", "status": "running"},
                      "user_message": {"id": 101, "conversation_id": "conv_1", "role": "user", "content_md": "Hello"}
                    }
                """.trimIndent(),
            ),
        )
        // 4. Decide approval with Idempotency-Key
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"id":"appr_7","status":"approved"}""",
            ),
        )

        val treeRes = client.fetchSpaceTree(endpoint, "eng")
        assertTrue(treeRes is AppResult.Success)
        val nodes = (treeRes as AppResult.Success).value
        assertEquals(2, nodes.size)
        assertEquals(FileTreeNodeKind.DIRECTORY, nodes[0].kind)
        assertEquals("readme.md", nodes[1].path)

        val searchRes = client.search(endpoint, query = "Tone", spaceSlug = "eng", limit = 10)
        assertTrue(searchRes is AppResult.Success)
        assertEquals("Architecture", (searchRes as AppResult.Success).value.first().title)

        val sendRes = client.sendMessage(endpoint, "conv_1", SendMessageRequest(content = "Hello"))
        assertTrue(sendRes is AppResult.Success)
        val sent = (sendRes as AppResult.Success).value
        assertEquals("run_1", sent.run?.id)
        assertEquals("Hello", sent.userMessage?.content)

        val decideRes = client.decideApproval(
            endpoint = endpoint,
            approvalId = "appr_7",
            decision = ApprovalDecision(decision = ApprovalDecisionAction.APPROVE, note = "Looks good"),
            idempotencyKey = "idem-uuidv7-001",
        )
        assertTrue(decideRes is AppResult.Success)
        assertEquals(ApprovalStatus.APPROVED, (decideRes as AppResult.Success).value.status)

        server.takeRequest() // tree
        val searchReq = server.takeRequest()
        assertEquals("/api/v1/search?q=Tone&space_id=eng&limit=10", searchReq.target)
        val sendReq = server.takeRequest()
        assertEquals("/api/v1/conversations/conv_1/messages/stream", sendReq.target)
        val sendBody = sendReq.body?.utf8().orEmpty()
        assertTrue(sendBody.contains("\"content\":\"Hello\""), "Expected content in native Rust message body: $sendBody")
        val decideReq = server.takeRequest()
        assertEquals("/api/v1/approvals/appr_7/decide", decideReq.target)
        assertEquals("idem-uuidv7-001", decideReq.headers["Idempotency-Key"])
        val decideBody = decideReq.body?.utf8().orEmpty()
        assertFalse(decideBody.contains("idempotency_key"), "idempotency_key must be sent as header only for Huma strict schema")
    }

    @Test
    fun `live fdbased wire parity decodes sessions cookie auth, approvals object context, timeline, search rel_path, file rel_path, and agent messages`() = runTest {
        vault.saveCredentials(
            "srv-1",
            ServerCredentials(bearerToken = "fdb_desktop_tok", sessionCookie = "sess_cookie_live"),
        )

        // 1. /auth/sessions (must prefer Cookie over Bearer and parse client_label/ip_addr/current)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "items": [
                        {
                          "id": "sess-1",
                          "ip_addr": "127.0.0.1",
                          "client_kind": "mobile",
                          "client_label": "Android · Pixel",
                          "current": true,
                          "last_seen_at": "2026-12-25T08:32:29+08:00"
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 2. /approvals (lowercase risk_level + object context_summary + payload)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "items": [
                        {
                          "id": "appr-live-1",
                          "title": "Promote release",
                          "risk_level": "medium",
                          "status": "pending",
                          "context_summary": {
                            "title": "Promote release",
                            "action": "deploy.release",
                            "environment": "staging"
                          },
                          "payload": {
                            "target": "staging",
                            "change_id": "CHG-1"
                          },
                          "requested_by_name": "Lin Chen"
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 3. /approvals/{id}/timeline (integer id, action instead of event, no approval_id)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "items": [
                        {
                          "id": 7,
                          "action": "approval.created",
                          "actor_type": "user",
                          "actor_name": "Lin Chen",
                          "detail": {"note": "Requested via CLI"},
                          "created_at": "2026-12-25T08:32:14+08:00"
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 4. /spaces/{slug}/file (rel_path instead of path)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "rel_path": "docs/architecture.md",
                      "name": "architecture.md",
                      "size_bytes": 220,
                      "mime_type": "text/markdown; charset=utf-8",
                      "content": "# Architecture"
                    }
                """.trimIndent(),
            ),
        )
        // 5. /search (uri + meta.rel_path)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "items": [
                        {
                          "id": "doc-1",
                          "title": "README.md",
                          "snippet": "Welcome",
                          "space_slug": "engineering",
                          "uri": "fdb://engineering/vfs/file/doc-1",
                          "route_hint": "/spaces/engineering?file=README.md",
                          "meta": {"rel_path": "README.md"}
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 6. /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages (messages array, sent_at, content_md)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "messages": [
                        {
                          "id": 2,
                          "conversation_id": "conv-live",
                          "seq": 2,
                          "sender_type": "agent",
                          "content_md": "Summary ready",
                          "sent_at": "2026-12-25T10:00:00Z",
                          "tool_meta": {
                            "tool_calls": [
                              {
                                "tool_call_id": "tc-1",
                                "tool_name": "kb_search",
                                "status": "ok",
                                "summary": "Matched 2 docs"
                              }
                            ]
                          }
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )

        val sessionsRes = client.listAuthSessions(endpoint)
        assertTrue(sessionsRes is AppResult.Success)
        val session = (sessionsRes as AppResult.Success).value.single()
        assertEquals("Android · Pixel", session.deviceName)
        assertEquals("127.0.0.1", session.ipAddress)
        assertTrue(session.isCurrent)

        val approvalsRes = client.listApprovals(endpoint, status = "pending")
        assertTrue(approvalsRes is AppResult.Success)
        val approval = (approvalsRes as AppResult.Success).value.single()
        assertEquals(ApprovalRiskLevel.L2, approval.riskLevel)
        assertTrue(approval.contextSummary.contains("deploy.release"))
        assertEquals("staging", approval.parameters["target"])

        val timelineRes = client.fetchApprovalTimeline(endpoint, "appr-live-1")
        assertTrue(timelineRes is AppResult.Success)
        val tl = (timelineRes as AppResult.Success).value.single()
        assertEquals("7", tl.id)
        assertEquals("appr-live-1", tl.approvalId)
        assertEquals("发起审批申请", tl.event)
        assertEquals("Requested via CLI", tl.note)

        val fileRes = client.fetchSpaceFile(endpoint, "engineering", "docs/architecture.md")
        assertTrue(fileRes is AppResult.Success)
        assertEquals("docs/architecture.md", (fileRes as AppResult.Success).value.path)

        val searchRes = client.search(endpoint, query = "README")
        assertTrue(searchRes is AppResult.Success)
        val hit = (searchRes as AppResult.Success).value.single()
        assertEquals("README.md", hit.path)
        assertEquals("fdb://engineering/vfs/file/doc-1", hit.resourceUri)

        val msgsRes = client.listMessages(endpoint, "conv-live")
        assertTrue(msgsRes is AppResult.Success)
        val msg = (msgsRes as AppResult.Success).value.single()
        assertEquals("2", msg.id)
        assertEquals(2L, msg.seq)
        assertEquals(ChatMessageRole.ASSISTANT, msg.role)
        assertEquals("Summary ready", msg.content)
        assertEquals("2026-12-25T10:00:00Z", msg.createdAt)
        assertEquals(1, msg.toolSteps.size)
        assertEquals(ChatToolStepStatus.COMPLETED, msg.toolSteps.single().status)

        val sessionsReq = server.takeRequest()
        assertEquals("fdbase_session=sess_cookie_live", sessionsReq.headers["Cookie"])
        assertNull(sessionsReq.headers["Authorization"])
    }

    @Test
    fun `extension proxy routes resolve canonically, forward auth headers, and block traversal or spoofing`() = runTest {
        assertEquals(
            listOf("api", "v1", "ext", "routes", "ext-pm", "boards", "b-1", "milestones"),
            OkHttpFdbaseApiClient.resolveExtensionRouteSegments("ext-pm", "/boards/b-1/milestones/"),
        )

        val invalidRoutes = listOf(
            "" to "/boards",
            "EXT-PM" to "/boards",
            "../admin" to "/boards",
            "ext_pm" to "/boards",
            "ext-pm" to "/../../admin/users",
            "ext-pm" to "/boards/%2e%2e/secret",
            "ext-pm" to "/boards/%252e%252e/secret",
            "ext-pm" to "/boards\\..\\secret",
            "ext-pm" to "/boards?injected=1",
            "ext-pm" to "/boards/%ZZbad",
        )
        for ((badSlug, badPath) in invalidRoutes) {
            val res = client.invokeExtensionRoute(endpoint, slug = badSlug, path = badPath)
            assertTrue(res is AppResult.Failure, "Expected invalid route ($badSlug, $badPath) to fail")
        }

        vault.saveBearerToken("srv-1", "fdb_pm_bearer_001")
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"items":[{"id":"ms-1","title":"M1 接口联调封板","status":"at_risk"}]}""",
            ),
        )
        server.enqueue(
            MockResponse(
                code = 202,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"status":"pending_approval","approval_id":"apr_pm_1"}""",
            ),
        )

        val getRes = client.invokeExtensionRoute(
            endpoint = endpoint,
            slug = "ext-pm",
            path = "/boards/b-1/milestones",
            method = "GET",
            queryParams = mapOf("status" to "at_risk"),
            extraHeaders = mapOf(
                "Authorization" to "Bearer spoofed_token",
                "Cookie" to "fdbase_session=spoofed_cookie",
                "X-Fdbase-User-Id" to "spoofed-admin",
                "If-Match" to "\"etag-v1\"",
            ),
        )
        assertTrue(getRes is AppResult.Success)
        assertTrue((getRes as AppResult.Success).value.contains("ms-1"))

        // Cookie-only fallback + Idempotency-Key forwarding on mutation
        vault.saveCredentials("srv-1", ServerCredentials(bearerToken = null, sessionCookie = "pm_cookie_sess_9"))
        val postRes = client.invokeExtensionRoute(
            endpoint = endpoint,
            slug = "ext-pm",
            path = "items/item-1/transition",
            method = "POST",
            bodyJson = """{"target_status":"in_review"}""",
            idempotencyKey = "idem-pm-transition-01",
        )
        assertTrue(postRes is AppResult.Success)
        assertTrue((postRes as AppResult.Success).value.contains("apr_pm_1"))

        val getReq = server.takeRequest()
        assertEquals("/api/v1/ext/routes/ext-pm/boards/b-1/milestones?status=at_risk", getReq.target)
        assertEquals("Bearer fdb_pm_bearer_001", getReq.headers["Authorization"])
        assertNull(getReq.headers["Cookie"])
        assertNull(getReq.headers["X-Fdbase-User-Id"])
        assertEquals("\"etag-v1\"", getReq.headers["If-Match"])
        assertEquals(baseUrl, getReq.headers["Origin"])

        val postReq = server.takeRequest()
        assertEquals("/api/v1/ext/routes/ext-pm/items/item-1/transition", postReq.target)
        assertEquals("fdbase_session=pm_cookie_sess_9", postReq.headers["Cookie"])
        assertNull(postReq.headers["Authorization"])
        assertEquals("idem-pm-transition-01", postReq.headers["Idempotency-Key"])
        assertEquals(baseUrl, postReq.headers["Origin"])
    }

    @Test
    fun `workspace-hub-chat plugin proxy routes match upstream contracts and reject unsafe conversation_id`() = runTest {
        vault.saveBearerToken("srv-1", "fdb_hub_token")

        // 1. GET /api/v1/ext/routes/workspace-hub-chat/conversations
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "conversations": [
                        {
                          "id": "conv-a1",
                          "space_slug": "eng",
                          "title": "#architecture",
                          "topic": "Stage 3 migration",
                          "pinned": true,
                          "last_seq": 7,
                          "last_message_at": "2026-12-25T11:30:00Z"
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 2. POST /api/v1/ext/routes/workspace-hub-chat/conversations
        server.enqueue(
            MockResponse(
                code = 201,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"id":"conv-new","space_slug":"eng","title":"Design Review","pinned":false}""",
            ),
        )
        // 3. GET /api/v1/ext/routes/workspace-hub-chat/conversations/unread-summary
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "total_unread": 3,
                      "conversations": [
                        {"conversation_id":"conv-a1","space_slug":"eng","title":"#architecture","last_seq":7,"last_read_seq":4,"unread_count":3}
                      ]
                    }
                """.trimIndent(),
            ),
        )
        // 4. POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/messages (direct 201 Message DTO)
        server.enqueue(
            MockResponse(
                code = 201,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "id": 44,
                      "conversation_id": "conv-a1",
                      "seq": 8,
                      "sender_type": "user",
                      "sender_id": "u-1",
                      "content_md": "Ship it",
                      "status": "complete",
                      "sent_at": "2026-12-25T11:31:00Z"
                    }
                """.trimIndent(),
            ),
        )
        // 5. POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/trigger-run (202 TriggerAgentRunResult)
        server.enqueue(
            MockResponse(
                code = 202,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "run": {"run_id": "run-hc-9", "status": "queued", "summary": ""},
                      "visibility_scope": {
                        "conversation_visibility": "space",
                        "guard_policy": "dec20_public_channel_intersection",
                        "effective_principals": ["space:sp-eng"],
                        "stripped_private_acl": true
                      },
                      "message": {
                        "id": 45,
                        "conversation_id": "conv-a1",
                        "seq": 9,
                        "sender_type": "agent",
                        "content_md": "",
                        "run_id": "run-hc-9",
                        "status": "streaming"
                      }
                    }
                """.trimIndent(),
            ),
        )
        // 6. POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/stop (StopRoomResult)
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"conversation_id":"conv-a1","cancelled_count":1,"runs_cancelled":1,"all_stopped":true}""",
            ),
        )
        // 7. POST /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/read
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"unread_count":0}""",
            ),
        )

        val listRes = client.listConversations(endpoint, spaceSlug = "eng", limit = 20)
        assertTrue(listRes is AppResult.Success)
        val conv = (listRes as AppResult.Success).value.single()
        assertEquals("conv-a1", conv.id)
        assertEquals("Stage 3 migration", conv.lastMessagePreview)
        assertTrue(conv.isPinned)
        assertEquals("2026-12-25T11:30:00Z", conv.updatedAt)

        val createdRes = client.createConversation(
            endpoint,
            CreateConversationRequest(title = "Design Review", spaceSlug = "eng", kind = "channel", visibility = "space"),
        )
        assertTrue(createdRes is AppResult.Success)
        assertEquals("conv-new", (createdRes as AppResult.Success).value.id)

        val unreadRes = client.fetchUnreadSummary(endpoint, spaceSlug = "eng")
        assertTrue(unreadRes is AppResult.Success)
        assertEquals(3, (unreadRes as AppResult.Success).value.totalUnread)
        assertEquals("conv-a1", unreadRes.value.items.single().conversationId)

        val sentRes = client.sendMessage(endpoint, "conv-a1", SendMessageRequest(content = "Ship it"))
        assertTrue(sentRes is AppResult.Success)
        val sent = (sentRes as AppResult.Success).value
        assertEquals("44", sent.userMessage?.id)
        assertEquals(8L, sent.lastSeq)
        assertNull(sent.run)

        val triggerRes = client.triggerConversationRun(
            endpoint,
            "conv-a1",
            TriggerConversationRunRequest(prompt = "Ship it", agentSlug = "architect"),
        )
        assertTrue(triggerRes is AppResult.Success)
        val triggered = (triggerRes as AppResult.Success).value
        assertEquals("run-hc-9", triggered.run?.id)
        assertEquals("dec20_public_channel_intersection", triggered.visibilityScope?.guardPolicy)
        assertTrue(triggered.message?.isStreaming == true)

        val stopRes = client.stopConversation(endpoint, "conv-a1")
        assertTrue(stopRes is AppResult.Success && stopRes.value)

        val readRes = client.markConversationRead(endpoint, "conv-a1", lastReadSeq = 9L)
        assertTrue(readRes is AppResult.Success && readRes.value)

        // Verify exact native Rust wire paths & strict DTOs
        assertEquals("/api/v1/conversations?space_id=eng&limit=20", server.takeRequest().target)
        assertEquals("/api/v1/conversations", server.takeRequest().target)
        assertEquals("/api/v1/conversations/unread-summary?space_id=eng", server.takeRequest().target)
        val postMsgReq = server.takeRequest()
        assertEquals("/api/v1/conversations/conv-a1/messages/stream", postMsgReq.target)
        val postMsgBody = postMsgReq.body?.utf8().orEmpty()
        assertTrue(postMsgBody.contains("\"content\":\"Ship it\""))
        assertFalse(postMsgBody.contains("sender_type"))
        assertFalse(postMsgBody.contains("sender_id"))
        val triggerReq = server.takeRequest()
        assertEquals("/api/v1/conversations/conv-a1/trigger-run", triggerReq.target)
        assertTrue(triggerReq.body?.utf8().orEmpty().contains("\"agent_slug\":\"architect\""))
        assertEquals("/api/v1/conversations/conv-a1/stop", server.takeRequest().target)
        val readReq = server.takeRequest()
        assertEquals("/api/v1/conversations/conv-a1/read", readReq.target)
        assertTrue(readReq.body?.utf8().orEmpty().contains("\"last_read_seq\":9"))

        // Traversal / unsafe conversation_id MUST fail closed with zero network requests
        val requestCountBefore = server.requestCount
        for (badId in listOf("", "..", "../admin", "a/b", "c%2e%2e", "%252e%252e", "c?x=1", "c\\x")) {
            assertTrue(client.listMessages(endpoint, badId) is AppResult.Failure, "Expected failure for $badId")
            assertTrue(client.sendMessage(endpoint, badId, SendMessageRequest(content = "hi")) is AppResult.Failure)
            assertTrue(client.triggerConversationRun(endpoint, badId, TriggerConversationRunRequest(prompt = "hi")) is AppResult.Failure)
            assertTrue(client.stopConversation(endpoint, badId) is AppResult.Failure)
            assertTrue(client.markConversationRead(endpoint, badId, 1L) is AppResult.Failure)
        }
        assertEquals(requestCountBefore, server.requestCount)
    }

    @Test
    fun `host Headless Agent Run API routes match server agent routes and sanitize run_id`() = runTest {
        vault.saveBearerToken("srv-1", "fdb_agent_token")

        // 1. POST /api/v1/agent/runs
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "run": {
                        "id": "run-headless-101",
                        "org_id": "org-1",
                        "space_id": "sp-1",
                        "conversation_id": "conv-a1",
                        "engine": "pi",
                        "model_alias": "balanced",
                        "mode": "execute",
                        "status": "completed"
                      },
                      "output": "Migration summary complete.",
                      "timed_out": false
                    }
                """.trimIndent(),
            ),
        )
        // 2. GET /api/v1/agent/runs
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"items":[{"id":"run-headless-101","space_id":"sp-1","status":"completed"}]}""",
            ),
        )
        // 3. GET /api/v1/agent/runs/{run_id}
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"run":{"id":"run-headless-101","status":"completed"},"output":"Migration summary complete."}""",
            ),
        )
        // 4. POST /api/v1/agent/runs/{run_id}/cancel
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"run":{"id":"run-headless-101","status":"aborted"},"canceled":true}""",
            ),
        )

        val createRes = client.createAgentRun(
            endpoint,
            CreateAgentRunRequest(
                spaceSlug = "eng",
                conversationId = "conv-a1",
                prompt = "Summarize architecture",
                mode = "execute",
                wait = true,
                timeoutSeconds = 30,
            ),
        )
        assertTrue(createRes is AppResult.Success)
        assertEquals("run-headless-101", (createRes as AppResult.Success).value.run.id)
        assertEquals("Migration summary complete.", createRes.value.output)

        val listRes = client.listAgentRuns(endpoint, spaceSlug = "eng", conversationId = "conv-a1", limit = 10)
        assertTrue(listRes is AppResult.Success)
        assertEquals("run-headless-101", (listRes as AppResult.Success).value.single().id)

        val getRes = client.getAgentRun(endpoint, "run-headless-101")
        assertTrue(getRes is AppResult.Success)
        assertEquals("completed", (getRes as AppResult.Success).value.run.status)

        val cancelRes = client.cancelAgentRun(endpoint, "run-headless-101", reason = "user_stopped")
        assertTrue(cancelRes is AppResult.Success)
        assertTrue((cancelRes as AppResult.Success).value.canceled)

        assertEquals("/api/v1/agent/runs", server.takeRequest().target)
        assertEquals("/api/v1/agent/runs?space_slug=eng&conversation_id=conv-a1&limit=10", server.takeRequest().target)
        assertEquals("/api/v1/agent/runs/run-headless-101", server.takeRequest().target)
        val cancelReq = server.takeRequest()
        assertEquals("/api/v1/agent/runs/run-headless-101/cancel", cancelReq.target)
        assertTrue(cancelReq.body?.utf8().orEmpty().contains("\"reason\":\"user_stopped\""))

        // Unsafe run_id must be rejected fail-closed with zero HTTP requests
        val countBefore = server.requestCount
        for (badRunId in listOf("", "../other", "r/1", "%2e%2e", "r?a=1")) {
            assertTrue(client.getAgentRun(endpoint, badRunId) is AppResult.Failure)
            assertTrue(client.cancelAgentRun(endpoint, badRunId) is AppResult.Failure)
        }
        assertEquals(countBefore, server.requestCount)
    }
}

internal class InMemoryCredentialVault : CredentialVault {
    private val store = ConcurrentHashMap<String, ServerCredentials>()

    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) {
        store[serverId] = credentials
    }

    override suspend fun readCredentials(serverId: String): ServerCredentials? = store[serverId]

    override suspend fun saveBearerToken(serverId: String, token: String) {
        val current = store[serverId] ?: ServerCredentials()
        store[serverId] = current.copy(bearerToken = token)
    }

    override suspend fun readBearerToken(serverId: String): String? = store[serverId]?.bearerToken

    override suspend fun saveSessionCookie(serverId: String, cookie: String) {
        val current = store[serverId] ?: ServerCredentials()
        store[serverId] = current.copy(sessionCookie = cookie)
    }

    override suspend fun readSessionCookie(serverId: String): String? = store[serverId]?.sessionCookie

    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) {
        val current = store[serverId] ?: ServerCredentials()
        store[serverId] = current.copy(spkiPins = pins)
    }

    override suspend fun readSpkiPins(serverId: String): Set<String> = store[serverId]?.spkiPins.orEmpty()

    override suspend fun clearServer(serverId: String) {
        store.remove(serverId)
    }
}
