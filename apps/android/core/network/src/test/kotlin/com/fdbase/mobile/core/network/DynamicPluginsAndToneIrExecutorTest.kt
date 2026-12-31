package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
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

class DynamicPluginsAndToneIrExecutorTest {
    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var client: OkHttpFdbaseApiClient
    private lateinit var endpoint: ServerEndpoint
    private lateinit var executor: ToneIrActionExecutor

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        vault = InMemoryCredentialVault()
        client = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
        )
        endpoint = ServerEndpoint(
            serverId = "srv_1",
            baseUrl = server.url("/").toString().trimEnd('/'),
        )
        executor = ToneIrActionExecutor(apiClient = client)
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `fetchDynamicToneIrJson fetches authenticated relative endpoint and blocks cross-plugin or external urls`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "fdb_test_token"))
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"schema_version":"tone.blocks/v1","title":"日程摘要","blocks":[{"id":"m1","type":"MetricStrip","items":[{"label":"今日日程","value":"3"}]}]}""",
            ),
        )

        val ok = client.fetchDynamicToneIrJson(
            endpoint = endpoint,
            toneIrEndpoint = "/api/v1/ext/routes/workspace-calendar/mobile/summary",
            expectedPluginSlug = "workspace-calendar",
        )
        assertTrue(ok is AppResult.Success, "Expected success, got $ok")
        val recorded = server.takeRequest()
        assertEquals("GET", recorded.method)
        assertEquals("/api/v1/ext/routes/workspace-calendar/mobile/summary", recorded.target)
        assertEquals("Bearer fdb_test_token", recorded.headers["Authorization"])

        // Cross-plugin and external URLs must fail locally with zero network traffic
        val crossPlugin = client.fetchDynamicToneIrJson(
            endpoint = endpoint,
            toneIrEndpoint = "/api/v1/ext/routes/ext-pm/mobile/summary",
            expectedPluginSlug = "workspace-calendar",
        )
        assertTrue(crossPlugin is AppResult.Failure)

        val external = client.fetchDynamicToneIrJson(
            endpoint = endpoint,
            toneIrEndpoint = "https://evil.example/api/v1/ext/routes/workspace-calendar/mobile/summary",
            expectedPluginSlug = "workspace-calendar",
        )
        assertTrue(external is AppResult.Failure)
        assertEquals(1, server.requestCount, "Blocked endpoints must never send HTTP requests")
    }

    @Test
    fun `executeOntologyAction handles 200 succeeded and 202 pending_approval HITL responses`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "fdb_test_token"))
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"execution_id":"exec_1","status":"succeeded","message":"ok"}""",
            ),
        )
        server.enqueue(
            MockResponse(
                code = 202,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"execution_id":"exec_2","status":"pending_approval","approval_id":"apr_77"}""",
            ),
        )

        val okRes = client.executeOntologyAction(
            endpoint = endpoint,
            spaceSlug = "ops",
            namespace = "pm",
            actionType = "reschedule_work_item_cycle",
            request = ExecuteOntologyActionRequest(
                parameters = mapOf("cycle" to JsonPrimitive("2026-Q4")),
            ),
            idempotencyKey = "idem-1",
        )
        assertTrue(okRes is AppResult.Success)
        assertEquals("succeeded", (okRes as AppResult.Success).value.status)

        val req1 = server.takeRequest()
        assertEquals("POST", req1.method)
        assertEquals("/api/v1/ontology/action-types/reschedule_work_item_cycle/execute", req1.target)
        assertEquals("Bearer fdb_test_token", req1.headers["Authorization"])
        assertEquals("idem-1", req1.headers["Idempotency-Key"])

        val hitlOutcome = executor.executeAction(
            endpoint = endpoint,
            actionUri = "action://pm/reschedule_milestone",
            params = mapOf("cycle" to "2026-Q4"),
            spaceSlug = "ops",
        )
        assertTrue(hitlOutcome is ToneIrActionOutcome.PendingApproval, "Expected HITL PendingApproval, got $hitlOutcome")
        assertEquals("apr_77", (hitlOutcome as ToneIrActionOutcome.PendingApproval).approvalId)
    }

    @Test
    fun `ToneIrActionExecutor uses GET with query params for mobile routes and returns live tone_blocks_v1 payload`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "fdb_test_token"))
        val summaryDoc = """{"schema_version":"tone.blocks/v1","title":"日程摘要","blocks":[{"id":"m1","type":"MetricStrip","items":[{"label":"今日日程","value":"3"}]}]}"""
        val milestonesDoc = """{"schema_version":"tone.blocks/v1","title":"里程碑时间轴","blocks":[{"id":"m2","type":"MetricStrip","items":[{"label":"风险里程碑","value":"1"}]}]}"""
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = summaryDoc,
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = milestonesDoc,
            ),
        )
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"ok":true}""",
            ),
        )

        // 1. workspace-calendar /mobile/summary -> GET with merged non-empty query params, zero body, no Idempotency-Key
        val summaryOutcome = executor.executeAction(
            endpoint = endpoint,
            actionUri = "/api/v1/ext/routes/workspace-calendar/mobile/summary?days=7",
            params = mapOf(
                "space_slug" to "ops",
                "empty_ignored" to "   ",
                "method" to "GET",
            ),
            expectedPluginSlug = "workspace-calendar",
            idempotencyKey = "should-not-be-sent-on-get",
        )
        assertTrue(summaryOutcome is ToneIrActionOutcome.Succeeded, "Expected Succeeded, got $summaryOutcome")
        val summaryOk = summaryOutcome as ToneIrActionOutcome.Succeeded
        assertFalse(summaryOk.shouldRefresh, "Direct Tone IR GET update must not re-fetch stale slot endpoint")
        assertEquals(summaryDoc, summaryOk.updatedToneIrJson)

        val req1 = server.takeRequest()
        assertEquals("GET", req1.method)
        assertEquals("/api/v1/ext/routes/workspace-calendar/mobile/summary?days=7&space_slug=ops", req1.target)
        assertEquals("", req1.body?.utf8().orEmpty())
        assertEquals(null, req1.headers["Idempotency-Key"])

        // 2. ext-pm /mobile/milestones -> GET returning live tone.blocks/v1 document
        val milestonesOutcome = executor.executeAction(
            endpoint = endpoint,
            actionUri = "/api/v1/ext/routes/ext-pm/mobile/milestones",
            params = mapOf("board_id" to "b-1"),
            expectedPluginSlug = "ext-pm",
        )
        assertTrue(milestonesOutcome is ToneIrActionOutcome.Succeeded)
        val milestonesOk = milestonesOutcome as ToneIrActionOutcome.Succeeded
        assertFalse(milestonesOk.shouldRefresh)
        assertEquals(milestonesDoc, milestonesOk.updatedToneIrJson)

        val req2 = server.takeRequest()
        assertEquals("GET", req2.method)
        assertEquals("/api/v1/ext/routes/ext-pm/mobile/milestones?board_id=b-1", req2.target)

        // 3. Explicit params["method"] == "GET" on non-mobile route also uses GET without leaking method param
        val explicitGet = executor.executeAction(
            endpoint = endpoint,
            actionUri = "/api/v1/ext/routes/ext-pm/boards/b-1",
            params = mapOf("method" to "GET", "view" to "compact"),
            expectedPluginSlug = "ext-pm",
        )
        assertTrue(explicitGet is ToneIrActionOutcome.Succeeded)
        val req3 = server.takeRequest()
        assertEquals("GET", req3.method)
        assertEquals("/api/v1/ext/routes/ext-pm/boards/b-1?view=compact", req3.target)
    }

    @Test
    fun `ToneIrActionExecutor routes non-mobile extension proxy writes via POST with JSON body and blocks cross-plugin abuse`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "fdb_test_token"))
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """{"ok":true,"status":"succeeded"}""",
            ),
        )

        val outcome = executor.submitForm(
            endpoint = endpoint,
            actionUri = "/api/v1/ext/routes/ext-pm/actions/create-milestone",
            values = mapOf(
                "fld_title" to "Alpha Launch",
                "__proto__" to "polluted",
            ),
            expectedPluginSlug = "ext-pm",
            idempotencyKey = "idem-write-1",
        )
        assertTrue(outcome is ToneIrActionOutcome.Succeeded)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/v1/ext/routes/ext-pm/actions/create-milestone", req.target)
        assertEquals("idem-write-1", req.headers["Idempotency-Key"])
        val body = req.body?.utf8().orEmpty()
        assertTrue(body.contains("Alpha Launch"))
        assertFalse(body.contains("__proto__"))

        val blocked = executor.executeAction(
            endpoint = endpoint,
            actionUri = "/api/v1/ext/routes/workspace-meetings/actions/delete",
            expectedPluginSlug = "ext-pm",
        )
        assertTrue(blocked is ToneIrActionOutcome.Failed)
        assertEquals(1, server.requestCount, "Cross-plugin proxy action must not hit network")
    }
}
