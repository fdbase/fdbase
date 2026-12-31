package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.ToneIrBinding
import com.fdbase.mobile.core.model.ToneIrBlock
import com.fdbase.mobile.core.model.ToneIrColumn
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrMetricSpec
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

class OntologyBatchQueryClientTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpFdbaseApiClient
    private lateinit var endpoint: ServerEndpoint
    private lateinit var vault: InMemoryCredentialVault

    @BeforeEach
    fun setUp() {
        server = MockWebServer()
        server.start()
        endpoint = ServerEndpoint(
            serverId = "srv-ont",
            baseUrl = server.url("/").toString().trimEnd('/'),
        )
        vault = InMemoryCredentialVault().apply {
            runBlocking { saveBearerToken("srv-ont", "fdb_test_token") }
        }
        client = OkHttpFdbaseApiClient(
            httpClient = OkHttpClient(),
            credentialVault = vault,
        )
    }

    @AfterEach
    fun tearDown() {
        server.close()
    }

    @Test
    fun `batchQueryOntology posts to canonical endpoint and decodes OSP-PSP results and per-item errors`() = runTest {
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "results": [
                        {
                          "key": "orders_grid",
                          "index": 0,
                          "result": {
                            "ontology_uri": "ontology://trade/Order",
                            "namespace": "trade",
                            "object_type": "Order",
                            "backing_kind": "native_table",
                            "items": [
                              {
                                "uri": "fdb://ops/ontology/Order/trade:ord_1",
                                "ontology_uri": "ontology://trade/Order",
                                "namespace": "trade",
                                "object_type": "Order",
                                "id": "ord_1",
                                "title": "PO-1001",
                                "backing_kind": "native_table",
                                "properties": {
                                  "fld_order_no": "PO-1001",
                                  "fld_amount": 12800
                                }
                              }
                            ],
                            "total": 1,
                            "has_more": false,
                            "aggregations": {
                              "fld_total_amount": 12800
                            }
                          }
                        },
                        {
                          "key": "restricted_hr",
                          "index": 1,
                          "error": "ontology: forbidden",
                          "code": "FORBIDDEN"
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )

        val request = OntologyBatchQueryRequest(
            spaceSlug = "ops",
            queries = listOf(
                OntologyBatchQueryItem(
                    key = "orders_grid",
                    namespace = "trade",
                    objectType = "Order",
                    filters = listOf(OntologyFilterClause("fld_status", "eq", JsonPrimitive("open"))),
                    aggregates = listOf(OntologyAggregateSpec("fld_total_amount", "sum", "fld_amount")),
                    limit = 20,
                ),
                OntologyBatchQueryItem(
                    key = "restricted_hr",
                    spaceSlug = "hr-private",
                    namespace = "hr",
                    objectType = "Salary",
                ),
            ),
        )

        val res = client.batchQueryOntology(endpoint, request)
        assertTrue(res is AppResult.Success, "Expected success, got $res")
        val body = (res as AppResult.Success).value
        assertEquals(2, body.results.size)

        val first = body.results[0]
        assertEquals("orders_grid", first.key)
        assertEquals(1, first.result?.total)
        assertEquals("PO-1001", first.result?.items?.single()?.title)
        assertEquals("12800", (first.result?.aggregations?.get("fld_total_amount") as? JsonPrimitive)?.contentOrNull)

        val second = body.results[1]
        assertEquals("restricted_hr", second.key)
        assertNull(second.result)
        assertEquals("FORBIDDEN", second.code)

        val recorded = server.takeRequest()
        assertEquals("POST", recorded.method)
        assertEquals("/api/v1/ontology/batch-query", recorded.target)
        assertEquals("Bearer fdb_test_token", recorded.headers["Authorization"])
        val sentJson = Json.parseToJsonElement(recorded.body?.utf8().orEmpty()).jsonObject
        assertEquals("ops", sentJson["space_slug"]?.jsonPrimitive?.content)
        assertEquals(2, sentJson["queries"]?.jsonArray?.size)
    }

    @Test
    fun `batchQueryOntology rejects empty, oversized, or traversal queries client-side`() = runTest {
        val empty = client.batchQueryOntology(endpoint, OntologyBatchQueryRequest(spaceSlug = "ops", queries = emptyList()))
        assertTrue(empty is AppResult.Failure)

        val tooMany = client.batchQueryOntology(
            endpoint,
            OntologyBatchQueryRequest(
                spaceSlug = "ops",
                queries = List(33) { idx ->
                    OntologyBatchQueryItem(key = "q$idx", namespace = "trade", objectType = "Order")
                },
            ),
        )
        assertTrue(tooMany is AppResult.Failure)

        val traversal = client.batchQueryOntology(
            endpoint,
            OntologyBatchQueryRequest(
                spaceSlug = "ops",
                queries = listOf(OntologyBatchQueryItem(namespace = "../admin", objectType = "Order")),
            ),
        )
        assertTrue(traversal is AppResult.Failure)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `OntologyBindingClient hydrates MetricStrip and DataGridBlock in a single batch-query RTT`() = runTest {
        server.enqueue(
            MockResponse(
                code = 200,
                headers = headersOf("Content-Type", "application/json"),
                body = """
                    {
                      "results": [
                        {
                          "key": "kpi_strip",
                          "index": 0,
                          "result": {
                            "ontology_uri": "ontology://trade/Order",
                            "namespace": "trade",
                            "object_type": "Order",
                            "items": [],
                            "total": 42,
                            "aggregations": {
                              "fld_amount": 98500
                            }
                          }
                        },
                        {
                          "key": "orders_table",
                          "index": 1,
                          "result": {
                            "ontology_uri": "ontology://trade/Order",
                            "namespace": "trade",
                            "object_type": "Order",
                            "items": [
                              {
                                "id": "ord_1",
                                "title": "PO-2026-01",
                                "properties": {
                                  "fld_no": "PO-2026-01",
                                  "fld_amount": 45000
                                }
                              },
                              {
                                "id": "ord_2",
                                "title": "PO-2026-02",
                                "properties": {
                                  "fld_no": "PO-2026-02",
                                  "fld_amount": 53500
                                }
                              }
                            ],
                            "total": 2
                          }
                        }
                      ]
                    }
                """.trimIndent(),
            ),
        )

        val doc = ToneIrDocument(
            title = "履约看板",
            root = ToneIrBlock(
                id = "page_root",
                type = "AppPage",
                children = listOf(
                    ToneIrBlock(
                        id = "kpi_strip",
                        type = "MetricStrip",
                        binding = ToneIrBinding(
                            ontologyUri = "ontology://trade/Order",
                            metrics = listOf(
                                ToneIrMetricSpec(fieldKey = "fld_amount", aggregate = "sum", label = "总金额"),
                                ToneIrMetricSpec(fieldKey = "fld_count", aggregate = "count", label = "订单数"),
                            ),
                        ),
                    ),
                    ToneIrBlock(
                        id = "orders_table",
                        type = "DataGridBlock",
                        columns = listOf(
                            ToneIrColumn(fieldKey = "fld_no", label = "单号"),
                            ToneIrColumn(fieldKey = "fld_amount", label = "金额"),
                        ),
                        binding = ToneIrBinding(
                            ontologyUri = "ontology://trade/Order",
                            fieldKeys = listOf("fld_no", "fld_amount"),
                        ),
                    ),
                ),
            ),
        )

        val bindingClient = OntologyBindingClient(client)
        val outcome = bindingClient.hydrateDocument(
            endpoint = endpoint,
            spaceSlug = "ops",
            document = doc,
        )
        assertTrue(outcome is AppResult.Success, "Expected hydration success, got $outcome")
        val hydrated = (outcome as AppResult.Success).value
        assertEquals(2, hydrated.boundBlockCount)
        assertTrue(hydrated.errorsByKey.isEmpty())
        assertEquals(1, server.requestCount, "Both blocks must hydrate in a single batch-query HTTP RTT")

        val children = hydrated.document.root?.children.orEmpty()
        val kpiItems: List<JsonObject> = children[0].items
        assertEquals(2, kpiItems.size)
        assertEquals("98500", (kpiItems[0]["value"] as? JsonPrimitive)?.contentOrNull)
        assertEquals("42", (kpiItems[1]["value"] as? JsonPrimitive)?.contentOrNull)

        val rows = children[1].rows
        assertEquals(2, rows.size)
        assertEquals("PO-2026-01", (rows[0][0] as? JsonPrimitive)?.contentOrNull)
        assertEquals("53500", (rows[1][1] as? JsonPrimitive)?.contentOrNull)
    }

    @Test
    fun `OntologyBindingClient parses valid ontology URIs and rejects unsafe ones`() {
        assertEquals(
            ParsedOntologyUri("trade", "Order"),
            OntologyBindingClient.parseOntologyUri("ontology://trade/Order"),
        )
        assertEquals(
            ParsedOntologyUri("pm", "WorkItem"),
            OntologyBindingClient.parseOntologyUri("pm/WorkItem"),
        )
        assertNull(OntologyBindingClient.parseOntologyUri("https://evil.example/a/b"))
        assertNull(OntologyBindingClient.parseOntologyUri("ontology://../admin"))
        assertNull(OntologyBindingClient.parseOntologyUri("ontology://onlyone"))
    }
}
