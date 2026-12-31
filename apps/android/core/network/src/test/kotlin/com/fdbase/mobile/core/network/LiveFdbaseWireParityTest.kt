package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.UiManifest
import com.fdbase.mobile.core.model.WorkspaceCapabilityDiscovery
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test

/**
 * Opt-in live wire-parity integration test exercising [OkHttpFdbaseApiClient] and
 * [FdbSseClient] directly against a running local `fdbased` instance.
 *
 * Skipped automatically in CI unless `FDBASE_LIVE_E2E_URL`, `FDBASE_LIVE_E2E_USER`,
 * and `FDBASE_LIVE_E2E_PASS` are provided via environment variables.
 */
class LiveFdbaseWireParityTest {
    @Test
    fun `live fdbased endpoints round-trip across auth, bootstrap, spaces, search, chat SSE, approvals, sessions, and pair-codes`() = runTest {
        val baseUrl = System.getenv("FDBASE_LIVE_E2E_URL")?.trim()?.takeIf { it.isNotEmpty() }
        val username = System.getenv("FDBASE_LIVE_E2E_USER")?.trim()?.takeIf { it.isNotEmpty() }
        val password = System.getenv("FDBASE_LIVE_E2E_PASS")?.takeIf { it.isNotEmpty() }
        assumeTrue(
            baseUrl != null && username != null && password != null,
            "Skipping live wire-parity test: set FDBASE_LIVE_E2E_URL, FDBASE_LIVE_E2E_USER, FDBASE_LIVE_E2E_PASS to run",
        )

        val origin = checkNotNull(baseUrl).trimEnd('/')
        val vault = InMemoryCredentialVault()
        val httpClient = OkHttpClient()
        val api = OkHttpFdbaseApiClient(
            httpClient = httpClient,
            credentialVault = vault,
            errorLocale = ErrorLocale.EN,
        )
        val sseClient = FdbSseClient(
            baseHttpClient = httpClient,
            credentialVault = vault,
        )
        val endpoint = ServerEndpoint(serverId = "live-e2e", baseUrl = origin)

        // 1. Health & Capabilities
        val health = api.fetchHealth(origin)
        assertTrue(health is AppResult.Success, "health failed: $health")
        val caps = api.fetchCapabilities(origin)
        assertTrue(caps is AppResult.Success, "capabilities failed: $caps")

        // 2. Login (captures both desktop_token + fdbase_session cookie)
        val loginRes = api.login(
            endpoint = endpoint,
            request = LoginRequest(
                username = checkNotNull(username),
                password = checkNotNull(password),
                deviceName = "Android Wire Parity",
                issueDesktopToken = true,
            ),
        )
        assertTrue(loginRes is AppResult.Success, "login failed: $loginRes")
        val loginBody = (loginRes as AppResult.Success).value
        assertNotNull(loginBody.desktopToken)
        assertNotNull(loginBody.sessionCookie)
        vault.saveCredentials(
            endpoint.serverId,
            ServerCredentials(
                bearerToken = loginBody.desktopToken,
                sessionCookie = loginBody.sessionCookie,
                sessionId = loginBody.sessionId,
            ),
        )

        // 3. Shell bootstrap, brand, ui-manifest
        val bootstrapRes = api.fetchShellBootstrap(endpoint)
        assertTrue(bootstrapRes is AppResult.Success, "shell/bootstrap failed: $bootstrapRes")
        val bootstrap = (bootstrapRes as AppResult.Success).value.value
        assertNotNull(bootstrap)
        assertNotNull(bootstrap?.me?.user)

        val brandRes = api.fetchBrand(endpoint)
        assertTrue(brandRes is AppResult.Success, "brand failed: $brandRes")

        val manifestRes = api.fetchUiManifest(endpoint)
        assertTrue(manifestRes is AppResult.Success, "ui-manifest failed: $manifestRes")
        val uiManifest = (manifestRes as AppResult.Success).value

        // 4. Spaces, tree, file, search
        val spacesRes = api.listSpaces(endpoint)
        assertTrue(spacesRes is AppResult.Success, "spaces failed: $spacesRes")
        val spaces = (spacesRes as AppResult.Success).value
        assertTrue(spaces.isNotEmpty(), "expected at least one space")

        val engSpace = spaces.firstOrNull { it.slug == "engineering" } ?: spaces.first()
        val treeRes = api.fetchSpaceTree(endpoint, engSpace.slug)
        assertTrue(treeRes is AppResult.Success, "space tree failed: $treeRes")
        val tree = (treeRes as AppResult.Success).value
        val firstFile = tree.firstOrNull { it.kind == com.fdbase.mobile.core.model.FileTreeNodeKind.FILE }
        if (firstFile != null) {
            val fileRes = api.fetchSpaceFile(endpoint, engSpace.slug, firstFile.path)
            assertTrue(fileRes is AppResult.Success, "space file failed: $fileRes")
            assertFalse((fileRes as AppResult.Success).value.path.isBlank())
        }

        val searchRes = api.search(endpoint, query = "README")
        assertTrue(searchRes is AppResult.Success, "search failed: $searchRes")

        // 5. Conversations via workspace-hub-chat proxy (only when installed in ui-manifest) + Headless Agent Runs
        val hubChatInstalled = WorkspaceCapabilityDiscovery.isHubChatInstalled(
            uiManifest = uiManifest,
            bootstrapCapabilities = bootstrap?.capabilities.orEmpty(),
        )
        if (hubChatInstalled) {
            val convsRes = api.listConversations(endpoint)
            assertTrue(convsRes is AppResult.Success, "conversations failed: $convsRes")
            val convId = (convsRes as AppResult.Success).value.firstOrNull()?.id
                ?: (api.createConversation(endpoint, CreateConversationRequest(title = "Wire Parity", spaceSlug = engSpace.slug)) as AppResult.Success).value.id

            val sendRes = api.sendMessage(endpoint, convId, SendMessageRequest(content = "Live wire parity check"))
            assertTrue(sendRes is AppResult.Success, "sendMessage failed: $sendRes")

            val msgsRes = api.listMessages(endpoint, convId)
            assertTrue(msgsRes is AppResult.Success, "listMessages failed: $msgsRes")
            val msgs = (msgsRes as AppResult.Success).value
            assertTrue(msgs.any { it.role == ChatMessageRole.USER })

            val frames = withContext(Dispatchers.Default) {
                withTimeout(5_000L) {
                    sseClient.streamConversationEvents(endpoint, convId, waitMs = 1000).take(1).toList()
                }
            }
            assertTrue(frames.isNotEmpty(), "expected live SSE frames from /api/v1/ext/routes/workspace-hub-chat/conversations/{id}/events")
        }

        val runsRes = api.listAgentRuns(endpoint, spaceSlug = engSpace.slug, limit = 5)
        assertTrue(runsRes is AppResult.Success, "listAgentRuns failed: $runsRes")

        // 6. Approvals & timeline
        val approvalsRes = api.listApprovals(endpoint)
        assertTrue(approvalsRes is AppResult.Success, "listApprovals failed: $approvalsRes")
        val firstApproval = (approvalsRes as AppResult.Success).value.firstOrNull()
        if (firstApproval != null) {
            val detailRes = api.fetchApproval(endpoint, firstApproval.id)
            assertTrue(detailRes is AppResult.Success, "fetchApproval failed: $detailRes")
            val tlRes = api.fetchApprovalTimeline(endpoint, firstApproval.id)
            assertTrue(tlRes is AppResult.Success, "fetchApprovalTimeline failed: $tlRes")
        }

        // 7. Active auth sessions (must succeed via session cookie!)
        val sessionsRes = api.listAuthSessions(endpoint)
        assertTrue(sessionsRes is AppResult.Success, "listAuthSessions failed: $sessionsRes")
        assertTrue((sessionsRes as AppResult.Success).value.isNotEmpty(), "expected active sessions")

        // 8. Pair-code preview & redeem (optional if FDBASE_LIVE_E2E_PAIR_CODE is supplied)
        val pairCode = System.getenv("FDBASE_LIVE_E2E_PAIR_CODE")?.trim()?.takeIf { it.isNotEmpty() }
        if (pairCode != null) {
            val previewRes = api.previewPairCode(origin, pairCode)
            assertTrue(previewRes is AppResult.Success, "previewPairCode failed: $previewRes")
            val redeemRes = api.redeemPairCode(
                origin,
                PairCodeRedeemRequest(
                    code = pairCode,
                    deviceId = "live-wire-parity-device",
                    deviceName = "Android Wire Parity",
                    enrollNode = false,
                ),
            )
            assertTrue(redeemRes is AppResult.Success, "redeemPairCode failed: $redeemRes")
        }

        // 9. Logout
        val logoutRes = api.logout(endpoint)
        assertTrue(logoutRes is AppResult.Success, "logout failed: $logoutRes")
    }
}
