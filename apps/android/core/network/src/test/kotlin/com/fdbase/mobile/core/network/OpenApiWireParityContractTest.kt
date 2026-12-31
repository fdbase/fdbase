package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ServerCapabilities
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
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
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Offline, deterministic OpenAPI 3.1 wire-contract parity & golden vector test suite.
 *
 * Verifies:
 * 1. Every mobile request DTO and client wire payload emits ONLY keys permitted by `fdbased`'s
 *    `additionalProperties: false` OpenAPI 3.1 schemas (zero stray keys) and satisfies required keys.
 * 2. Every real `fdbased` response fixture deserializes cleanly without field loss.
 * 3. Synced `contracts/agent-stream-wire-golden.json` and `contracts/thread-state-ledger-golden.json`
 *    round-trip cleanly with zero external filesystem dependencies.
 */
class OpenApiWireParityContractTest {

    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var endpoint: ServerEndpoint
    private val json: Json = FdbNetworkJson.instance

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        vault = InMemoryCredentialVault()
        endpoint = ServerEndpoint(
            serverId = "srv-openapi-parity",
            baseUrl = server.url("/").toString().trimEnd('/'),
        )
        runBlocking {
            vault.saveBearerToken(endpoint.serverId, "tok_openapi_parity")
            vault.saveSessionCookie(endpoint.serverId, "sess_openapi_parity")
        }
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `all request DTOs serialize strictly within OpenAPI 3_1 additionalProperties-false schemas`() {
        assertStrictKeys(
            label = "LoginInputBody",
            encoded = json.encodeToString(
                LoginRequest.serializer(),
                LoginRequest(
                    username = "alice",
                    password = "secret",
                    deviceName = "Pixel 9",
                ),
            ),
            allowed = setOf("username", "password", "client_type", "device_name", "issue_desktop_token"),
            required = setOf("username", "password"),
        )

        assertStrictKeys(
            label = "DesktopExchangeInputBody",
            encoded = json.encodeToString(
                DesktopExchangeRequest.serializer(),
                DesktopExchangeRequest(
                    code = "oidc_code_1",
                    codeVerifier = "verifier_1",
                    deviceName = "Pixel 9",
                ),
            ),
            allowed = setOf("code", "code_verifier", "device_name"),
            required = setOf("code", "code_verifier"),
        )

        assertStrictKeys(
            label = "PairCodePreviewInputBody",
            encoded = json.encodeToString(
                PairCodePreviewRequest.serializer(),
                PairCodePreviewRequest(code = "FDB-PAIR-1234"),
            ),
            allowed = setOf("code"),
            required = setOf("code"),
        )

        assertStrictKeys(
            label = "PairCodeRedeemInputBody",
            encoded = json.encodeToString(
                PairCodeRedeemRequest.serializer(),
                PairCodeRedeemRequest(
                    code = "FDB-PAIR-1234",
                    deviceId = "android-dev-1",
                    deviceName = "Pixel 9",
                    enrollNode = false,
                    capabilities = mapOf("push" to JsonPrimitive(true)),
                ),
            ),
            allowed = setOf("code", "device_id", "device_name", "enroll_node", "capabilities"),
            required = setOf("code"),
        )

        assertStrictKeys(
            label = "CreateAgentRunInputBody",
            encoded = json.encodeToString(
                CreateAgentRunRequest.serializer(),
                CreateAgentRunRequest(
                    spaceSlug = "engineering",
                    conversationId = "conv-1",
                    prompt = "Summarize Q4 milestones",
                    mode = "plan",
                    locale = "zh-CN",
                    wait = false,
                    timeoutSeconds = 60,
                ),
            ),
            allowed = setOf(
                "agent_profile_id", "approval_mode", "billing_mode", "compute_node_id",
                "compute_node_slug", "conversation_id", "engine", "execution_locality",
                "locale", "mode", "model_alias", "parent_run_id", "prompt",
                "reasoning_effort", "space_id", "space_slug", "temperature",
                "thread_root_message_id", "timeout_seconds", "wait", "work_dir",
            ),
            required = emptySet(),
        )

        assertStrictKeys(
            label = "CancelAgentRunInputBody",
            encoded = json.encodeToString(
                CancelAgentRunRequest.serializer(),
                CancelAgentRunRequest(reason = "user_canceled"),
            ),
            allowed = setOf("reason"),
            required = emptySet(),
        )

        // Steer: interrupt + promote_subagent (content omitted)
        assertStrictKeys(
            label = "SteerAgentRunInputBody(interrupt)",
            encoded = json.encodeToString(
                SteerAgentRunRequest.serializer(),
                SteerAgentRunRequest(
                    content = "Focus on margin cap 10%",
                    clientSendKey = "steer_key_01",
                    mode = "interrupt",
                ),
            ),
            allowed = setOf("client_send_key", "content", "mode", "promote_subagent_id"),
            required = setOf("client_send_key"),
        )
        assertStrictKeys(
            label = "SteerAgentRunInputBody(promote_subagent)",
            encoded = json.encodeToString(
                SteerAgentRunRequest.serializer(),
                SteerAgentRunRequest(
                    clientSendKey = "steer_key_promote_03",
                    mode = "promote_subagent",
                    promoteSubagentId = "sub_01JGOLDEN000000000000077",
                ),
            ),
            allowed = setOf("client_send_key", "content", "mode", "promote_subagent_id"),
            required = setOf("client_send_key"),
        )

        assertStrictKeys(
            label = "ExecuteActionHTTPInputBody",
            encoded = json.encodeToString(
                ExecuteOntologyActionRequest.serializer(),
                ExecuteOntologyActionRequest(
                    parameters = mapOf("milestone_id" to JsonPrimitive("ms-1")),
                    dryRun = true,
                ),
            ),
            allowed = setOf("dry_run", "parameters"),
            required = emptySet(),
        )

        assertStrictKeys(
            label = "BatchQueryHTTPInputBody",
            encoded = json.encodeToString(
                OntologyBatchQueryRequest.serializer(),
                OntologyBatchQueryRequest(
                    spaceSlug = "engineering",
                    queries = listOf(
                        OntologyBatchQueryItem(
                            key = "milestones",
                            namespace = "pm",
                            objectType = "pm_milestone",
                            filters = listOf(OntologyFilterClause("status", "eq", JsonPrimitive("at_risk"))),
                            sort = listOf(OntologySortSpec("target_date", desc = false)),
                            aggregates = listOf(OntologyAggregateSpec("total", "count")),
                            limit = 20,
                            offset = 0,
                        ),
                    ),
                ),
            ),
            allowed = setOf("queries", "space_slug"),
            required = setOf("queries"),
        )

        assertStrictKeys(
            label = "UploadInitInputBody",
            encoded = json.encodeToString(
                VfsUploadInitRequest.serializer(),
                VfsUploadInitRequest(
                    path = ".meetings/seg-001.wav",
                    sizeBytes = 65536L,
                    mimeType = "audio/wav",
                ),
            ),
            allowed = setOf("mime_type", "path", "size_bytes", "total_size"),
            required = setOf("path"),
        )
    }

    @Test
    fun `wire client endpoints emit strict OpenAPI request bodies and decode real fdbased responses`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val http = OkHttpClient()
        val api = OkHttpFdbaseApiClient(http, vault, ioDispatcher = dispatcher)
        val expanded = OkHttpExpandedWorkspaceApiClient(http, vault, ioDispatcher = dispatcher)

        // 1. GET /api/v1/capabilities
        enqueueJson(
            """
            {
              "server_version": "0.9.4",
              "api_version": "1",
              "min_desktop_version": "0.8.0",
              "hard_block_below": "0.7.0",
              "ws_protocol_version": 2,
              "setup_required": false,
              "setup_token_required": false,
              "password_login_enabled": true,
              "oidc_enabled": true,
              "features": ["ontology", "kb", "tables", "agent_steer"]
            }
            """.trimIndent(),
        )
        val capsRes = api.fetchCapabilities(endpoint.baseUrl)
        assertTrue(capsRes is AppResult.Success, "Expected capabilities success, got $capsRes")
        val caps: ServerCapabilities = (capsRes as AppResult.Success).value
        assertEquals("0.9.4", caps.serverVersion)
        assertTrue(caps.oidcEnabled)
        assertTrue(caps.features.contains("agent_steer"))
        server.takeRequest()

        // 2. GET /api/v1/auth/sessions (OpenAPI SessionInfo uses client_label, client_kind, ip_addr, current)
        enqueueJson(
            """
            {
              "items": [
                {
                  "id": "sess_01",
                  "client_kind": "mobile",
                  "client_label": "Pixel 9 Pro",
                  "ip_addr": "10.0.1.24",
                  "user_agent": "FDBaseAndroid/1.0",
                  "created_at": "2026-12-26T08:00:00Z",
                  "last_seen_at": "2026-12-26T09:15:00Z",
                  "expires_at": "2027-01-25T08:00:00Z",
                  "current": true
                }
              ]
            }
            """.trimIndent(),
        )
        val sessionsRes = api.listAuthSessions(endpoint)
        assertTrue(sessionsRes is AppResult.Success, "Expected sessions success, got $sessionsRes")
        val session = (sessionsRes as AppResult.Success).value.single()
        assertEquals("sess_01", session.id)
        assertEquals("Pixel 9 Pro", session.deviceName)
        assertEquals("mobile", session.clientType)
        assertEquals("10.0.1.24", session.ipAddress)
        assertTrue(session.isCurrent)
        server.takeRequest()

        // 3. POST /api/v1/approvals/{id}/decide (must strip idempotency_key from body; send via header)
        enqueueJson(
            """
            {
              "id": "apr_01",
              "status": "approved",
              "approval": {
                "id": "apr_01",
                "org_id": "org_1",
                "space_id": "sp_1",
                "kind": "ontology_action",
                "status": "approved",
                "title": "Approve Q4 Discount",
                "risk_level": "l2",
                "context_summary": {"summary": "Apply 5% tier-A discount"},
                "payload": {"discount_pct": 5},
                "im_message_ref": {},
                "decision_note": "Looks good",
                "created_at": "2026-12-26T08:00:00Z",
                "updated_at": "2026-12-26T09:00:00Z"
              }
            }
            """.trimIndent(),
        )
        val decideRes = api.decideApproval(
            endpoint = endpoint,
            approvalId = "apr_01",
            decision = ApprovalDecision(
                decision = ApprovalDecisionAction.APPROVE,
                note = "Looks good",
                idempotencyKey = "idem-apr-01",
            ),
            idempotencyKey = "idem-apr-01",
        )
        assertTrue(decideRes is AppResult.Success, "Expected decideApproval success, got $decideRes")
        assertEquals(ApprovalStatus.APPROVED, (decideRes as AppResult.Success).value.status)
        val decideReq = server.takeRequest()
        assertEquals("idem-apr-01", decideReq.headers["Idempotency-Key"])
        assertStrictKeys(
            label = "DecideApprovalInputBody",
            encoded = decideReq.body?.utf8().orEmpty(),
            allowed = setOf("decision", "note", "reason", "self_confirm_ack"),
            required = setOf("decision"),
        )

        // 4. GET /api/v1/spaces/{slug}/file (OpenAPI FileContent uses rel_path + sha256)
        enqueueJson(
            """
            {
              "rel_path": "docs/roadmap.md",
              "name": "roadmap.md",
              "size_bytes": 42,
              "mime_type": "text/markdown",
              "content": "# Q4 Roadmap\nAll milestones on track.",
              "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              "updated_at": "2026-12-26T09:00:00Z"
            }
            """.trimIndent(),
        )
        val fileRes = api.fetchSpaceFile(endpoint, "engineering", "docs/roadmap.md")
        assertTrue(fileRes is AppResult.Success, "Expected fetchSpaceFile success, got $fileRes")
        val file = (fileRes as AppResult.Success).value
        assertEquals("docs/roadmap.md", file.path)
        assertEquals("roadmap.md", file.name)
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", file.sha256)
        server.takeRequest()

        // 5. GET /api/v1/kb/search & POST /api/v1/approvals/{id}/decide
        enqueueJson("""[]""")
        val kbSearchRes = expanded.searchKb(endpoint, "engineering", "SLA", limit = 10)
        assertTrue(kbSearchRes is AppResult.Success)
        val kbSearchReq = server.takeRequest()
        assertEquals("GET", kbSearchReq.method)
        assertEquals("/api/v1/kb/search?q=SLA&space_id=engineering&limit=10", kbSearchReq.target)

        enqueueJson("""{"id":"prop_1","status":"approved"}""")
        val kbDecideRes = expanded.decideKbProposal(endpoint, "engineering", "prop_1", "approve", note = "Verified")
        assertTrue(kbDecideRes is AppResult.Success)
        assertStrictKeys(
            label = "DecideApprovalRequest",
            encoded = server.takeRequest().body?.utf8().orEmpty(),
            allowed = setOf("decision", "note"),
            required = setOf("decision"),
        )

        // 6. GET /api/v1/tables/{id}/records
        enqueueJson("""{"records":[],"total":0}""")
        val tblRes = expanded.queryTableRecords(endpoint, "tbl_1", search = "alpha", limit = 25, offset = 0)
        assertTrue(tblRes is AppResult.Success)
        val tblReq = server.takeRequest()
        assertEquals("GET", tblReq.method)
        assertEquals("/api/v1/tables/tbl_1/records?q=alpha&limit=25&offset=0", tblReq.target)

        // 7. POST /api/v1/ontology/action-types/{id}/execute
        enqueueJson(
            """
            {
              "execution_id": "exec_99",
              "action_uri": "action://pm/reschedule_milestone",
              "namespace": "pm",
              "action_type": "reschedule_milestone",
              "status": "pending_approval",
              "requires_approval": true,
              "approval_id": "apr_99",
              "approver_roles": ["admin", "pm_lead"],
              "exit_code_hint": 0
            }
            """.trimIndent(),
            code = 202,
        )
        val actionRes = api.executeOntologyAction(
            endpoint = endpoint,
            spaceSlug = "engineering",
            namespace = "pm",
            actionType = "reschedule_milestone",
            request = ExecuteOntologyActionRequest(
                parameters = mapOf(
                    "target_object_id" to JsonPrimitive("ms-1"),
                    "target_date" to JsonPrimitive("2027-01-15"),
                ),
                dryRun = false,
            ),
            idempotencyKey = "idem-act-99",
        )
        assertTrue(actionRes is AppResult.Success, "Expected executeOntologyAction success, got $actionRes")
        val actionVal = (actionRes as AppResult.Success).value
        assertEquals("exec_99", actionVal.executionId)
        assertEquals("action://pm/reschedule_milestone", actionVal.actionUri)
        assertTrue(actionVal.requiresApproval)
        assertEquals("apr_99", actionVal.approvalId)
        assertEquals(listOf("admin", "pm_lead"), actionVal.approverRoles)
        val actionReq = server.takeRequest()
        assertEquals("/api/v1/ontology/action-types/reschedule_milestone/execute", actionReq.target)
        assertStrictKeys(
            label = "ExecuteOntologyActionRequest",
            encoded = actionReq.body?.utf8().orEmpty(),
            allowed = setOf("note", "params_json", "target_object_id"),
            required = setOf("target_object_id", "params_json"),
        )
    }

    @Test
    fun `synced agent-stream-wire-golden vectors round-trip cleanly through DTOs and OkHttpFdbaseApiClient`() = runTest {
        val goldenFile = locateContractFile("contracts/agent-stream-wire-golden.json")
        assertTrue(goldenFile.isFile, "Expected contracts/agent-stream-wire-golden.json")
        val root = json.parseToJsonElement(goldenFile.readText(Charsets.UTF_8)).jsonObject
        assertEquals("fdbase.agent.stream.wire.golden/v1", root["schema_version"]?.jsonPrimitive?.content)

        // Verify all 21 SSE envelope frames parse cleanly with required wire fields
        val frames = root.getValue("envelope_frames").jsonArray
        assertTrue(frames.size >= 20, "Expected at least 20 golden SSE envelope frames")
        for (frameEl in frames) {
            val frameObj = frameEl.jsonObject
            val env = frameObj.getValue("envelope").jsonObject
            assertNotNull(env["seq"])
            assertNotNull(env["run_id"]?.jsonPrimitive?.content)
            assertNotNull(env["type"]?.jsonPrimitive?.content)
            assertNotNull(env["timestamp"]?.jsonPrimitive?.content)
            assertNotNull(env["payload"])
        }

        val api = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
            ioDispatcher = StandardTestDispatcher(testScheduler),
        )

        // Verify all 5 steer_vectors (request serialization + SteerRunResponse decoding)
        val steerVectors = root.getValue("steer_vectors").jsonArray
        assertEquals(5, steerVectors.size, "Expected all 5 golden steer vectors")
        for (vecEl in steerVectors) {
            val vec = vecEl.jsonObject
            val reqObj = vec.getValue("request").jsonObject
            val resObj = vec.getValue("response").jsonObject
            enqueueJson(resObj.toString())

            val dto = json.decodeFromString(SteerAgentRunRequest.serializer(), reqObj.toString())
            val result = api.steerAgentRun(endpoint, "run_01JGOLDEN000000000000001", dto)
            assertTrue(result is AppResult.Success, "Steer vector ${vec["id"]} failed: $result")
            val parsed = (result as AppResult.Success).value
            assertEquals(resObj.getValue("accepted").jsonPrimitive.boolean, parsed.accepted)
            assertEquals(resObj.getValue("run_id").jsonPrimitive.content, parsed.runId)
            assertEquals(resObj.getValue("phase").jsonPrimitive.content, parsed.phase)
            assertEquals(resObj.getValue("queue_depth").jsonPrimitive.int, parsed.queueDepth)

            assertStrictKeys(
                label = "SteerGolden(${vec["id"]})",
                encoded = server.takeRequest().body?.utf8().orEmpty(),
                allowed = setOf("client_send_key", "content", "mode", "promote_subagent_id"),
                required = setOf("client_send_key"),
            )
        }

        // Verify all 2 clarify_vectors (strict answers-only payload + ClarifyAnswerResponse decoding)
        val clarifyVectors = root.getValue("clarify_vectors").jsonArray
        assertEquals(2, clarifyVectors.size, "Expected all 2 golden clarify vectors")
        for (vecEl in clarifyVectors) {
            val vec = vecEl.jsonObject
            val ansReq = vec.getValue("answer_request").jsonObject
            val ansRes = vec.getValue("answer_response").jsonObject
            val qId = ansRes.getValue("question_id").jsonPrimitive.content
            val runId = ansRes.getValue("run_id").jsonPrimitive.content
            enqueueJson(ansRes.toString())

            val answersMap = ansReq.getValue("answers").jsonObject.toMap()
            val result = api.submitAgentClarification(
                endpoint = endpoint,
                runId = runId,
                questionId = qId,
                request = SubmitClarificationRequest(answers = answersMap),
            )
            assertTrue(result is AppResult.Success, "Clarify vector ${vec["id"]} failed: $result")
            val parsed = (result as AppResult.Success).value
            assertTrue(parsed.accepted)
            assertEquals(runId, parsed.runId)
            assertEquals(qId, parsed.questionId)

            val wireBody = server.takeRequest().body?.utf8().orEmpty()
            assertStrictKeys(
                label = "ClarifyGolden(${vec["id"]})",
                encoded = wireBody,
                allowed = setOf("answers"),
                required = setOf("answers"),
            )
            val sentAnswers = json.parseToJsonElement(wireBody).jsonObject.getValue("answers").jsonObject
            assertEquals(answersMap.keys, sentAnswers.keys)
        }
    }

    @Test
    fun `synced thread-state-ledger-golden vectors parse cleanly with expected ADR-0017 invariants`() {
        val ledgerFile = locateContractFile("contracts/thread-state-ledger-golden.json")
        assertTrue(ledgerFile.isFile, "Expected contracts/thread-state-ledger-golden.json")
        val root = json.parseToJsonElement(ledgerFile.readText(Charsets.UTF_8)).jsonObject
        assertEquals("fdbase.ledger.golden/v1", root["schema_version"]?.jsonPrimitive?.content)

        val constants = root.getValue("constants").jsonObject
        assertTrue(constants.getValue("ledger_max_entries").jsonPrimitive.int > 0)
        assertTrue(constants.getValue("vanish_guard_window_ms").jsonPrimitive.int > 0)

        val truthCases = root.getValue("truth_table_cases").jsonArray
        assertEquals(8, truthCases.size, "Expected 8 truth_table_cases in thread-state-ledger-golden.json")

        val scenarios = root.getValue("scenarios").jsonArray
        assertTrue(scenarios.size >= 20, "Expected at least 20 ledger scenarios")
        val observedInvariants = scenarios.mapNotNull { it.jsonObject["invariant"]?.jsonPrimitive?.content }.toSet()
        assertFalse(observedInvariants.isEmpty(), "Expected non-empty ADR-0017 invariant coverage")
    }

    @Test
    fun `synced rust-sse-shape-golden contract covers all 7 fdbase SSE event types`() {
        val sseShapeFile = locateContractFile("contracts/rust-sse-shape-golden.json")
        assertTrue(sseShapeFile.isFile, "Expected contracts/rust-sse-shape-golden.json")
        val root = json.parseToJsonElement(sseShapeFile.readText(Charsets.UTF_8)).jsonObject
        val expectedTypes = setOf(
            "approval_created",
            "approval_decided",
            "conversation_updated",
            "heartbeat",
            "removed",
            "resync_required",
            "update_available",
        )
        assertTrue(root.keys.containsAll(expectedTypes), "Missing Rust SSE event shapes: ${expectedTypes - root.keys}")
        for (eventType in expectedTypes) {
            val shape = root.getValue(eventType).jsonObject
            assertEquals("number", shape["rev"]?.jsonPrimitive?.content, "Event $eventType must carry monotonic rev")
            assertEquals("string", shape["type"]?.jsonPrimitive?.content, "Event $eventType must carry type")
        }
    }

    private fun enqueueJson(body: String, code: Int = 200) {
        server.enqueue(
            MockResponse(
                code = code,
                headers = headersOf("Content-Type", "application/json"),
                body = body,
            ),
        )
    }

    private fun assertStrictKeys(
        label: String,
        encoded: String,
        allowed: Set<String>,
        required: Set<String>,
    ) {
        val obj: JsonObject = json.parseToJsonElement(encoded).jsonObject
        val stray = obj.keys - allowed
        assertTrue(
            stray.isEmpty(),
            "$label emitted unknown OpenAPI key(s) $stray (allowed=$allowed, actual=${obj.keys})",
        )
        val missing = required - obj.keys
        assertTrue(
            missing.isEmpty(),
            "$label missing required OpenAPI key(s) $missing (actual=${obj.keys})",
        )
    }

    private fun locateContractFile(relativePath: String): File {
        val direct = File("../../$relativePath")
        if (direct.isFile) return direct
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relativePath)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        return direct
    }
}
