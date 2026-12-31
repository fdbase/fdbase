package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.model.ApprovalDecision
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import okhttp3.Request
import okio.Buffer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FdbHttpHardeningTest {

    @Test
    fun `FdbHttpClientFactory injects User-Agent and strips Authorization and Cookie on cross-origin 302`() {
        val originServer = MockWebServer()
        val externalServer = MockWebServer()
        originServer.start()
        externalServer.start()

        try {
            val externalTarget = externalServer.url("/steal").toString()
            // 1. Cross-origin 302 redirect from originServer -> externalServer
            originServer.enqueue(
                MockResponse(
                    code = 302,
                    headers = headersOf("Location", externalTarget),
                ),
            )
            externalServer.enqueue(MockResponse(code = 200, body = "external-ok"))

            // 2. Same-origin 302 redirect within originServer
            originServer.enqueue(
                MockResponse(
                    code = 302,
                    headers = headersOf("Location", "/same-origin-target"),
                ),
            )
            originServer.enqueue(MockResponse(code = 200, body = "same-origin-ok"))

            val httpClient = FdbHttpClientFactory.createBaseClient(appVersion = "2.1.0")

            // Cross-origin test
            val crossReq = Request.Builder()
                .url(originServer.url("/api/v1/auth/me"))
                .header("Authorization", "Bearer fdb_secret_bearer_token")
                .header("Cookie", "fdbase_session=sess_secret_123")
                .header("Origin", originServer.url("/").toString().trimEnd('/'))
                .build()
            httpClient.newCall(crossReq).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("external-ok", resp.body.string())
            }

            val firstHop = originServer.takeRequest()
            assertTrue(
                firstHop.headers["User-Agent"].orEmpty().startsWith("FDBase-Android/2.1.0 (Android "),
                "Unexpected User-Agent: ${firstHop.headers["User-Agent"]}",
            )
            assertEquals("Bearer fdb_secret_bearer_token", firstHop.headers["Authorization"])
            assertEquals("fdbase_session=sess_secret_123", firstHop.headers["Cookie"])

            val secondHop = externalServer.takeRequest()
            assertNull(secondHop.headers["Authorization"], "Authorization MUST be stripped on cross-origin redirect")
            assertNull(secondHop.headers["Cookie"], "Manual Cookie header MUST be stripped on cross-origin redirect")
            assertNull(secondHop.headers["Origin"], "Origin header MUST be stripped on cross-origin redirect")
            assertTrue(secondHop.headers["User-Agent"].orEmpty().startsWith("FDBase-Android/2.1.0 "))

            // Same-origin test preserves credentials
            val sameReq = Request.Builder()
                .url(originServer.url("/old-endpoint"))
                .header("Authorization", "Bearer fdb_same_origin_tok")
                .header("Cookie", "fdbase_session=sess_same_1")
                .build()
            httpClient.newCall(sameReq).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("same-origin-ok", resp.body.string())
            }
            originServer.takeRequest()
            val sameHop = originServer.takeRequest()
            assertEquals("/same-origin-target", sameHop.target)
            assertEquals("Bearer fdb_same_origin_tok", sameHop.headers["Authorization"])
            assertEquals("fdbase_session=sess_same_1", sameHop.headers["Cookie"])
        } finally {
            originServer.close()
            externalServer.close()
        }
    }

    @Test
    fun `fetchSpaceFile enforces 2 MiB streaming truncation cap and blocks binary MIME and NUL payloads`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val endpoint = ServerEndpoint(serverId = "srv-file", baseUrl = baseUrl)
            val vault = InMemoryCredentialVault().apply {
                saveBearerToken("srv-file", "fdb_file_tok")
            }
            val api = OkHttpFdbaseApiClient(
                httpClient = FdbHttpClientFactory.createBaseClient(),
                credentialVault = vault,
                errorLocale = ErrorLocale.ZH,
            )

            // 1. Binary MIME type rejected cleanly without decoding garbled text
            server.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/pdf"),
                    body = "%PDF-1.7 binary content",
                ),
            )
            val pdfRes = api.fetchSpaceFile(endpoint, "docs", "report.pdf")
            assertTrue(pdfRes is AppResult.Failure)
            assertTrue((pdfRes as AppResult.Failure).error.diagnostic.orEmpty().contains("binary_file_unsupported"))

            // 2. NUL-byte binary payload disguised as text/plain rejected
            val nulBytes = byteArrayOf(0x48, 0x65, 0x00, 0x6c, 0x6f)
            server.enqueue(
                MockResponse.Builder()
                    .code(200)
                    .headers(headersOf("Content-Type", "text/plain"))
                    .body(Buffer().write(nulBytes))
                    .build(),
            )
            val nulRes = api.fetchSpaceFile(endpoint, "docs", "mystery.dat")
            assertTrue(nulRes is AppResult.Failure)
            assertTrue((nulRes as AppResult.Failure).error.diagnostic.orEmpty().contains("binary_file_unsupported"))

            // 3. Oversized plain text (> 2 MiB) truncated safely at 2 MiB with truncated = true
            val oversizedLen = OkHttpFdbaseApiClient.MAX_SPACE_FILE_BYTES + 1024
            val bigText = "A".repeat(oversizedLen)
            server.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "text/plain; charset=utf-8"),
                    body = bigText,
                ),
            )
            val bigRes = api.fetchSpaceFile(endpoint, "docs", "huge.log")
            assertTrue(bigRes is AppResult.Success)
            val fileContent = (bigRes as AppResult.Success).value
            assertTrue(fileContent.truncated)
            assertEquals(OkHttpFdbaseApiClient.MAX_SPACE_FILE_BYTES, fileContent.content.length)
            assertEquals(oversizedLen.toLong(), fileContent.sizeBytes)

            // 4. Oversized JSON envelope (> 2 MiB) returns 413 HumanError instead of corrupt JSON parse
            val bigJson = "{\"content\":\"" + "B".repeat(OkHttpFdbaseApiClient.MAX_SPACE_FILE_BYTES + 512) + "\"}"
            server.enqueue(
                MockResponse(
                    code = 200,
                    headers = headersOf("Content-Type", "application/json"),
                    body = bigJson,
                ),
            )
            val bigJsonRes = api.fetchSpaceFile(endpoint, "docs", "huge.json")
            assertTrue(bigJsonRes is AppResult.Failure)
            assertNotNull((bigJsonRes as AppResult.Failure).error.diagnostic)
            assertTrue(bigJsonRes.error.diagnostic.orEmpty().contains("413"))
        } finally {
            server.close()
        }
    }

    @Test
    fun `all dynamic path segment endpoints reject traversal inputs with zero HTTP requests`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val endpoint = ServerEndpoint(serverId = "srv-seg", baseUrl = baseUrl)
            val vault = InMemoryCredentialVault().apply {
                saveBearerToken("srv-seg", "fdb_seg_tok")
            }
            val api = OkHttpFdbaseApiClient(
                httpClient = FdbHttpClientFactory.createBaseClient(),
                credentialVault = vault,
                errorLocale = ErrorLocale.EN,
            )

            val hostileSegments = listOf("../admin", "..", "a/b", "id%2e%2e", "id?x=1", "   ")
            for (bad in hostileSegments) {
                assertTrue(api.revokeAuthSession(endpoint, bad) is AppResult.Failure)
                assertTrue(api.fetchSpaceTree(endpoint, bad) is AppResult.Failure)
                assertTrue(api.fetchSpaceFile(endpoint, bad, "readme.md") is AppResult.Failure)
                assertTrue(api.fetchSpaceFileBytes(endpoint, bad, "diagram.png") is AppResult.Failure)
                assertTrue(api.fetchApproval(endpoint, bad) is AppResult.Failure)
                assertTrue(api.fetchApprovalTimeline(endpoint, bad) is AppResult.Failure)
                assertTrue(
                    api.decideApproval(
                        endpoint = endpoint,
                        approvalId = bad,
                        decision = ApprovalDecision(decision = ApprovalDecisionAction.APPROVE),
                        idempotencyKey = "idem-1",
                    ) is AppResult.Failure,
                )
            }

            assertFalse(server.requestCount > 0, "Hostile path segments MUST NOT emit any HTTP request")
        } finally {
            server.close()
        }
    }

    @Test
    fun `fetchSpaceFileBytes streams binary payloads within budget and returns 413 when exceeding cap`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val endpoint = ServerEndpoint(serverId = "srv-bin", baseUrl = baseUrl)
            val vault = InMemoryCredentialVault().apply {
                saveBearerToken("srv-bin", "fdb_bin_tok")
            }
            val api = OkHttpFdbaseApiClient(
                httpClient = FdbHttpClientFactory.createBaseClient(),
                credentialVault = vault,
                errorLocale = ErrorLocale.ZH,
            )

            // 1. Valid PNG bytes within limit
            val pngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
            server.enqueue(
                MockResponse.Builder()
                    .code(200)
                    .headers(headersOf("Content-Type", "image/png", "ETag", "\"png-1\""))
                    .body(Buffer().write(pngBytes))
                    .build(),
            )
            val okRes = api.fetchSpaceFileBytes(endpoint, "design", "assets/logo.png", maxBytes = 1024)
            assertTrue(okRes is AppResult.Success)
            val binary = (okRes as AppResult.Success).value
            assertEquals("assets/logo.png", binary.path)
            assertEquals("logo.png", binary.name)
            assertEquals("image/png", binary.mimeType)
            assertEquals(pngBytes.size.toLong(), binary.sizeBytes)
            assertTrue(pngBytes.contentEquals(binary.bytes))

            // 2. Oversized PDF (> maxBytes) returns 413 HumanError
            val oversizedPdf = ByteArray(2048) { 0x25 }
            server.enqueue(
                MockResponse.Builder()
                    .code(200)
                    .headers(headersOf("Content-Type", "application/pdf"))
                    .body(Buffer().write(oversizedPdf))
                    .build(),
            )
            val tooLargeRes = api.fetchSpaceFileBytes(endpoint, "docs", "big.pdf", maxBytes = 512)
            assertTrue(tooLargeRes is AppResult.Failure)
            assertTrue((tooLargeRes as AppResult.Failure).error.diagnostic.orEmpty().contains("413"))
        } finally {
            server.close()
        }
    }
}
