package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.security.ServerCredentials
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

class OkHttpExpandedWorkspaceApiClientTest {

    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryCredentialVault
    private lateinit var client: OkHttpExpandedWorkspaceApiClient
    private lateinit var endpoint: ServerEndpoint

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        vault = InMemoryCredentialVault()
        client = OkHttpExpandedWorkspaceApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
        )
        endpoint = ServerEndpoint(
            serverId = "srv_1",
            baseUrl = server.url("/").toString().trimEnd('/'),
        )
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    private fun jsonResponse(code: Int, body: String): MockResponse = MockResponse(
        code = code,
        headers = headersOf("Content-Type", "application/json"),
        body = body,
    )

    @Test
    fun `KB endpoints use native top-level space_id routes and parse Rust documents, folders, search, and approvals cleanly`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "tok_kb"))

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"doc_1","org_id":"o1","space_id":"eng","title":"Runbook","kind":"markdown","mime_type":"text/markdown","size_bytes":120,"excerpt":"Deploy","version":1,"created_at":"2026-12-31T00:00:00Z","updated_at":"2026-12-31T00:00:00Z"}]""",
            ),
        )
        val health = client.fetchKbHealth(endpoint, "eng")
        assertTrue(health is AppResult.Success)
        assertEquals(1, (health as AppResult.Success).value.totalDocs)
        assertEquals(100, health.value.freshnessRate)
        val req1 = server.takeRequest()
        assertEquals("GET", req1.method)
        assertEquals("/api/v1/kb/documents?space_id=eng", req1.target)
        assertEquals("Bearer tok_kb", req1.headers["Authorization"])

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"fld_1","space_id":"eng","name":"运维手册","created_at":"2026-12-31T00:00:00Z"}]""",
            ),
        )
        val taxonomy = client.listKbTaxonomy(endpoint, "eng")
        assertEquals(1, (taxonomy as AppResult.Success).value.size)
        assertEquals("运维手册", taxonomy.value.first().name)
        assertEquals("/api/v1/kb/folders?space_id=eng", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                200,
                """[{"document":{"id":"doc_1","space_id":"eng","title":"Deploy Guide","kind":"markdown","excerpt":"Canary"},"snippet":"Use canary rollout","rank":0.95}]""",
            ),
        )
        val hits = client.searchKb(endpoint, "eng", "deploy", limit = 10)
        assertEquals(1, (hits as AppResult.Success).value.size)
        assertEquals("Deploy Guide", hits.value.first().headingPath)
        val searchReq = server.takeRequest()
        assertEquals("GET", searchReq.method)
        assertEquals("/api/v1/kb/search?q=deploy&space_id=eng&limit=10", searchReq.target)

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"prop_1","org_id":"o1","space_id":"eng","action_kind":"kb_edit","title":"补充发布回滚步骤","summary":"补充回滚","risk_level":"l1","status":"pending","created_at":"2026-12-31T00:00:00Z"}]""",
            ),
        )
        val proposals = client.listKbProposals(endpoint, "eng")
        assertEquals(1, (proposals as AppResult.Success).value.pendingCount)
        assertTrue(server.takeRequest().target.startsWith("/api/v1/approvals?space_id=eng"))

        server.enqueue(
            jsonResponse(
                200,
                """{"id":"prop_1","status":"approved"}""",
            ),
        )
        val decided = client.decideKbProposal(endpoint, "eng", "prop_1", "approved", "LGTM")
        assertTrue((decided as AppResult.Success).value.applied)
        val decideReq = server.takeRequest()
        assertEquals("/api/v1/approvals/prop_1/decide", decideReq.target)
        assertTrue(decideReq.body?.utf8().orEmpty().contains("\"decision\":\"approve\""))
    }

    @Test
    fun `Tables endpoints use native top-level space_id list, detail fields, and GET records query`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "tok_tbl"))

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"tbl_1","space_id":"sales","slug":"orders","name":"订单台账","description":"月度订单"}]""",
            ),
        )
        val tables = client.listTables(endpoint, "sales")
        assertEquals("订单台账", (tables as AppResult.Success).value.first().name)
        assertEquals("/api/v1/tables?space_id=sales", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                200,
                """{"table":{"id":"tbl_1","name":"订单台账"},"fields":[{"id":"f1","key":"customer","name":"客户","field_type":"text","position":0},{"id":"f2","key":"amount","name":"金额","field_type":"currency","position":1}]}""",
            ),
        )
        val detail = client.getTableDetail(endpoint, "tbl_1")
        assertEquals(2, (detail as AppResult.Success).value.fields.size)
        assertEquals("customer", detail.value.fields[0].fieldKey)
        assertEquals("currency", detail.value.fields[1].type)
        assertEquals("/api/v1/tables/tbl_1", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                200,
                """{"total":1,"records":[{"id":"rec_1","table_id":"tbl_1","space_id":"sales","data":{"customer":"星河科技","amount":4800}}]}""",
            ),
        )
        val records = client.queryTableRecords(endpoint, "tbl_1", search = "星河")
        assertEquals("4800", (records as AppResult.Success).value.items.first().cells["amount"])
        val recReq = server.takeRequest()
        assertEquals("GET", recReq.method)
        assertTrue(recReq.target.startsWith("/api/v1/tables/tbl_1/records?"))
        assertTrue(recReq.target.contains("limit=50"))
    }

    @Test
    fun `Calendar endpoints use native Rust calendar routes and degrade gracefully on 404 or 501`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "tok_cal"))

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"cal_1","space_id":"eng","name":"研发日程","color":"accent","timezone":"Asia/Shanghai"}]""",
            ),
        )
        val cals = client.listCalendars(endpoint, "eng")
        assertEquals("研发日程", (cals as AppResult.Success).value.first().name)
        assertEquals("/api/v1/calendar/calendars?space_id=eng", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"ev_1","calendar_id":"cal_1","space_id":"eng","title":"架构评审","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false}]""",
            ),
        )
        val events = client.listCalendarEvents(
            endpoint = endpoint,
            spaceSlug = "eng",
            startIso = "2026-12-26T00:00:00Z",
            endIso = "2026-12-27T00:00:00Z",
            timezone = "Asia/Shanghai",
        )
        assertEquals("架构评审", (events as AppResult.Success).value.first().title)
        assertTrue(server.takeRequest().target.startsWith("/api/v1/calendar/events?space_id=eng"))

        server.enqueue(
            jsonResponse(
                200,
                """{"space_id":"eng","range_start":"2026-12-26T00:00:00Z","range_end":"2026-12-27T00:00:00Z","occurrences":[{"event_id":"ev_1","calendar_id":"cal_1","space_id":"eng","title":"架构评审","location":"","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"status":"confirmed","is_recurring":false}],"conflicts":[]}""",
            ),
        )
        val fb = client.queryCalendarFreeBusy(
            endpoint = endpoint,
            calendarIds = listOf("cal_1"),
            startIso = "2026-12-26T00:00:00Z",
            endIso = "2026-12-27T00:00:00Z",
            timezone = "Asia/Shanghai",
        )
        assertEquals(1, (fb as AppResult.Success).value.mergedBusy.size)
        val fbReq = server.takeRequest()
        assertEquals("GET", fbReq.method)
        assertTrue(fbReq.target.startsWith("/api/v1/calendar/freebusy?"))

        // 404 plugin not installed fallback
        server.enqueue(jsonResponse(404, """{"code":"not_found"}"""))
        val missing = client.listCalendars(endpoint, "eng")
        assertTrue(missing is AppResult.Failure)
        val err = (missing as AppResult.Failure).error
        assertEquals(ErrorRecoveryAction.CONTACT_ADMIN, err.recoveryAction)
        assertTrue(err.diagnostic.orEmpty().contains(ExpandedWorkspaceApiClient.CALENDAR_PLUGIN_UNAVAILABLE_DIAGNOSTIC))
    }

    @Test
    fun `Ontology endpoints use native Rust routes and parse object types, objects, and action execution`() = runTest {
        vault.saveCredentials(endpoint.serverId, ServerCredentials(bearerToken = "tok_ont"))

        server.enqueue(
            jsonResponse(
                200,
                """[{"id":"ot_1","space_id":"sales","api_name":"Customer","display_name":"客户","primary_key_field":"id","properties":[{"name":"tier","type":"string"}]}]""",
            ),
        )
        val schemas = client.listOntologySchemas(endpoint, "sales")
        val schema = (schemas as AppResult.Success).value.first()
        assertEquals("default", schema.namespace)
        assertEquals("Customer", schema.objectTypes.first().name)
        assertEquals("/api/v1/ontology/object-types?space_id=sales", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                200,
                """{"total":1,"objects":[{"id":"cust_1","title":"北辰制造","properties":{"tier":"Pro"}}]}""",
            ),
        )
        val objects = client.queryOntologyObjects(endpoint, "sales", "crm", "Customer")
        assertEquals("北辰制造", (objects as AppResult.Success).value.items.first().title)
        val objQueryReq = server.takeRequest()
        assertEquals("/api/v1/ontology/objects/query", objQueryReq.target)
        assertTrue(objQueryReq.body?.utf8().orEmpty().contains("\"space_id\":\"sales\""))

        server.enqueue(
            jsonResponse(
                200,
                """{"id":"cust_1","title":"北辰制造","properties":{"tier":"Pro"},"lineage":{"source_system":"erp","source_table":"customers"}}""",
            ),
        )
        val detail = client.getOntologyObject(endpoint, "sales", "crm", "Customer", "cust_1")
        assertEquals("erp", (detail as AppResult.Success).value.lineage?.sourceSystem)
        assertEquals("/api/v1/ontology/objects/cust_1", server.takeRequest().target)

        server.enqueue(
            jsonResponse(
                202,
                """{"execution_id":"exec_1","status":"pending_approval","requires_approval":true,"approval_id":"apr_42"}""",
            ),
        )
        val exec = client.executeOntologyAction(
            endpoint = endpoint,
            spaceSlug = "sales",
            namespace = "crm",
            actionType = "upgrade_tier",
            parameters = mapOf("target_object_id" to "cust_1", "tier" to "Enterprise"),
            dryRun = false,
            idempotencyKey = "idem_123",
        )
        assertTrue((exec as AppResult.Success).value.isPendingApproval)
        assertEquals("apr_42", exec.value.approvalId)
        val execReq = server.takeRequest()
        assertEquals("/api/v1/ontology/action-types/upgrade_tier/execute", execReq.target)
        assertEquals("idem_123", execReq.headers["Idempotency-Key"])
        val execBody = execReq.body?.utf8().orEmpty()
        assertTrue(execBody.contains("\"target_object_id\":\"cust_1\""))
        assertTrue(execBody.contains("\"params_json\""))
    }

    @Test
    fun `path traversal segments are rejected fail-closed before HTTP call`() = runTest {
        val res = client.fetchKbHealth(endpoint, "../secret")
        assertTrue(res is AppResult.Failure)
        assertEquals(0, server.requestCount)
    }
}
