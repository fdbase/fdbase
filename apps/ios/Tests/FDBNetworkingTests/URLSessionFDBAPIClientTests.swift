import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import os
import Testing

@Suite("URLSessionFDBAPIClient")
struct URLSessionFDBAPIClientTests {
    private static func makeHarness(
        unauthorizedHandler: @escaping UnauthorizedCoordinator.Handler = { _ in false },
        handler: @escaping StubURLProtocol.Handler
    ) -> (
        host: String,
        baseURL: String,
        endpoint: ServerEndpoint,
        vault: KeychainStore,
        pinningDelegate: SPKIPinningDelegate,
        client: URLSessionFDBAPIClient
    ) {
        let host = "api-\(UUID().uuidString.lowercased()).fdbase.test"
        let baseURL = "https://\(host)"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: baseURL)
        StubURLProtocol.register(host: host, handler: handler)

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinningDelegate = SPKIPinningDelegate(credentialVault: vault)
        let session = StubURLProtocol.makeSession(delegate: pinningDelegate)
        let client = URLSessionFDBAPIClient(
            session: session,
            credentialVault: vault,
            pinningDelegate: pinningDelegate,
            unauthorizedCoordinator: UnauthorizedCoordinator(handler: unauthorizedHandler)
        )
        return (host, baseURL, endpoint, vault, pinningDelegate, client)
    }

    @Test("Capabilities supports ETag 304 Not Modified, explicit User-Agent, and VersionSkewEvaluator")
    func capabilitiesETag304AndVersionSkew() async throws {
        let capturedRequests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            capturedRequests.withLock { $0.append(req) }
            if req.header("If-None-Match") == "\"caps-v1\"" {
                return StubHTTPResponse(statusCode: 304, headers: ["ETag": "\"caps-v1\""])
            }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "application/json", "ETag": "\"caps-v1\""],
                json: """
                {
                  "server_version": "0.9.0",
                  "api_version": "v1",
                  "min_mobile_version": "0.2.0",
                  "hard_block_below": "0.1.0",
                  "password_login_enabled": true,
                  "oidc_enabled": true,
                  "features": ["capabilities", "sessions", "pair_codes"]
                }
                """
            )
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let first = try await h.client.fetchCapabilities(baseURL: h.baseURL, ifNoneMatch: nil)
        #expect(first.notModified == false)
        #expect(first.etag == "\"caps-v1\"")
        #expect(first.value?.serverVersion == "0.9.0")
        #expect(first.value?.oidcEnabled == true)

        let second = try await h.client.fetchCapabilities(baseURL: h.baseURL, ifNoneMatch: first.etag)
        #expect(second.notModified == true)
        #expect(second.value == nil)
        #expect(second.etag == "\"caps-v1\"")

        let reqs = capturedRequests.withLock { $0 }
        #expect(reqs.count == 2)
        #expect(reqs[0].header("User-Agent") == URLSessionFDBAPIClient.defaultUserAgent)
        #expect(reqs[1].header("If-None-Match") == "\"caps-v1\"")

        // VersionSkewEvaluator integration
        let caps = try #require(first.value)
        #expect(try h.client.evaluateVersionSkew(clientVersion: "0.2.0", capabilities: caps) == .compatible)
        #expect(
            try h.client.evaluateVersionSkew(clientVersion: "0.1.5", capabilities: caps)
                == .warn(clientVersion: "0.1.5", recommendedMinVersion: "0.2.0")
        )
        #expect(throws: FDBAppError.versionHardBlocked(clientVersion: "0.0.9", requiredVersion: "0.1.0")) {
            _ = try h.client.evaluateVersionSkew(clientVersion: "0.0.9", capabilities: caps)
        }
    }

    @Test("Shell bootstrap automatically falls back in parallel when /shell/bootstrap returns 404")
    func shellBootstrap404Fallback() async throws {
        let hitPaths = OSAllocatedUnfairLock<Set<String>>(initialState: [])
        let h = Self.makeHarness { req in
            let path = req.url.path
            hitPaths.withLock { _ = $0.insert(path) }
            switch path {
            case "/api/v1/shell/bootstrap":
                return StubHTTPResponse(statusCode: 404, json: #"{"status":404,"title":"Not Found"}"#)
            case "/api/v1/settings":
                return StubHTTPResponse(statusCode: 200, json: #"{"brandName":"Acme Ops","brandNameZh":"星核"}"#)
            case "/api/v1/auth/me":
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"user":{"id":"u1","username":"alice","display_name":"Alice"},"auth_method":"bearer"}"#
                )
            case "/api/v1/spaces":
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"sp1","slug":"engineering","name":"Engineering"}]}"#
                )
            case "/api/v1/approvals":
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"a1","title":"1","status":"pending"},{"id":"a2","title":"2","status":"pending"},{"id":"a3","title":"3","status":"pending"}]}"#
                )
            case "/api/v1/extensions/catalog":
                return StubHTTPResponse(statusCode: 200, json: #"{"slots":[],"allowed_entry_origins":[]}"#)
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("fdb_boot_token", for: h.endpoint.serverID)
        let res = try await h.client.fetchShellBootstrap(endpoint: h.endpoint, ifNoneMatch: nil)
        let bootstrap = try #require(res.value)

        #expect(bootstrap.brand.brandName == "Acme Ops")
        #expect(bootstrap.me?.user.username == "alice")
        #expect(bootstrap.spaces.map(\.slug) == ["engineering"])
        #expect(bootstrap.pendingApprovalsCount == 3)

        let paths = hitPaths.withLock { $0 }
        #expect(paths.contains("/api/v1/shell/bootstrap"))
        #expect(paths.contains("/api/v1/settings"))
        #expect(paths.contains("/api/v1/auth/me"))
        #expect(paths.contains("/api/v1/spaces"))
        #expect(paths.contains("/api/v1/approvals"))
        #expect(paths.contains("/api/v1/extensions/catalog"))
    }

    @Test("Login captures Set-Cookie and session management/logout prefer Cookie over Bearer")
    func loginSetCookieAndSessionCookiePreference() async throws {
        let requests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            requests.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/auth/login"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: [
                        "Content-Type": "application/json",
                        "Set-Cookie": "fdbase_session=sess_cookie_live_42; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; HttpOnly; SameSite=Lax",
                    ],
                    json: """
                    {
                      "session_id": "sid_1",
                      "desktop_token": "fdb_bearer_live_99",
                      "user": {"id": "u1", "username": "dahuang", "display_name": "Dahuang"}
                    }
                    """
                )
            case ("GET", "/api/v1/auth/me"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"user":{"id":"u1","username":"dahuang","display_name":"Dahuang"},"auth_method":"bearer"}"#
                )
            case ("GET", "/api/v1/auth/sessions"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"sessions":[{"id":"sid_1","client_label":"iPhone 17","client_kind":"mobile","current":true}]}"#
                )
            case ("DELETE", "/api/v1/auth/sessions/sid_2"):
                return StubHTTPResponse(statusCode: 200, json: #"{"deleted":true}"#)
            case ("POST", "/api/v1/auth/sessions/revoke-others"):
                return StubHTTPResponse(statusCode: 200, json: #"{"ok":true}"#)
            case ("POST", "/api/v1/auth/logout"):
                return StubHTTPResponse(statusCode: 200, json: #"{"ok":true}"#)
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let loginRes = try await h.client.login(
            endpoint: h.endpoint,
            request: LoginRequest(username: "dahuang", password: "secret", deviceName: "iPhone 17")
        )
        #expect(loginRes.desktopToken == "fdb_bearer_live_99")
        #expect(loginRes.sessionCookie == "sess_cookie_live_42")

        try await h.vault.saveCredentials(
            ServerCredentials(bearerToken: loginRes.desktopToken, sessionCookie: loginRes.sessionCookie),
            for: h.endpoint.serverID
        )

        _ = try await h.client.fetchAuthMe(endpoint: h.endpoint)
        let sessions = try await h.client.listAuthSessions(endpoint: h.endpoint)
        #expect(sessions.count == 1)
        #expect(sessions[0].clientLabel == "iPhone 17")
        #expect(sessions[0].current == true)
        #expect(try await h.client.revokeAuthSession(endpoint: h.endpoint, sessionID: "sid_2") == true)
        #expect(try await h.client.revokeOtherAuthSessions(endpoint: h.endpoint) == true)
        #expect(try await h.client.logout(endpoint: h.endpoint) == true)

        let captured = requests.withLock { $0 }
        let meReq = try #require(captured.first { $0.url.path == "/api/v1/auth/me" })
        #expect(meReq.header("Authorization") == "Bearer fdb_bearer_live_99")
        #expect(meReq.header("Cookie") == nil)

        for cookiePath in [
            "/api/v1/auth/sessions",
            "/api/v1/auth/sessions/sid_2",
            "/api/v1/auth/logout",
        ] {
            let req = try #require(captured.first { $0.url.path == cookiePath })
            #expect(req.header("Cookie") == "fdbase_session=sess_cookie_live_42")
            #expect(req.header("Authorization") == nil)
        }
    }

    @Test("Pair-code preview and redeem default enroll_node=false and capture token + Set-Cookie")
    func pairCodePreviewAndRedeem() async throws {
        let redeemBody = OSAllocatedUnfairLock<String>(initialState: "")
        let h = Self.makeHarness { req in
            switch req.url.path {
            case "/api/v1/auth/pair-codes/preview":
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "org_name": "FDBase Labs",
                      "origin": "https://fdbase.corp.example",
                      "username": "alice",
                      "display_name": "Alice",
                      "expires_at": "2026-12-31T00:00:00Z"
                    }
                    """
                )
            case "/api/v1/auth/pair-codes/redeem":
                redeemBody.withLock { $0 = req.bodyString }
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: [
                        "Content-Type": "application/json",
                        "Set-Cookie": "fdbase_session=pair_sess_777; Path=/; HttpOnly",
                    ],
                    json: """
                    {
                      "desktop_token": "fdb_paired_888",
                      "desktop_token_id": "tok_1",
                      "desktop_token_scopes": ["read", "write"],
                      "session_id": "sess_pair_1",
                      "user": {"id": "u1", "username": "alice", "display_name": "Alice"}
                    }
                    """
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let preview = try await h.client.previewPairCode(baseURL: h.baseURL, code: "ONE_TIME_CODE")
        #expect(preview.orgName == "FDBase Labs")
        #expect(preview.username == "alice")

        let redeem = try await h.client.redeemPairCode(
            baseURL: h.baseURL,
            request: PairCodeRedeemRequest(code: "ONE_TIME_CODE", deviceID: "dev-ios-1", deviceName: "iPhone 17")
        )
        #expect(redeem.result.desktopToken == "fdb_paired_888")
        #expect(redeem.sessionCookie == "pair_sess_777")
        #expect(redeemBody.withLock { $0 }.contains("\"enroll_node\":false"))
    }

    @Test("Huma 422 / RFC 9457 problem+json decodes into FDBAppError.problem and maps to HumanError")
    func problemDetailAndHuma422Mapping() async throws {
        let h = Self.makeHarness { _ in
            StubHTTPResponse(
                statusCode: 422,
                headers: ["Content-Type": "application/problem+json"],
                json: """
                {
                  "type": "about:blank",
                  "code": "validation_failed",
                  "status": 422,
                  "title": "Unprocessable Entity",
                  "detail": "validation failed",
                  "request_id": "req_422_xyz",
                  "errors": [
                    {"location": "body.title", "message": "expected length >= 1", "value": ""}
                  ]
                }
                """
            )
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        do {
            _ = try await h.client.createConversation(
                endpoint: h.endpoint,
                request: CreateConversationRequest(title: "")
            )
            Issue.record("Expected 422 problem error")
        } catch let appError as FDBAppError {
            if case let .problem(problem) = appError {
                #expect(problem.status == 422)
                #expect(problem.code == "validation_failed")
                #expect(problem.requestID == "req_422_xyz")
                #expect(problem.errors.count == 1)
                let human = HumanErrorPresenter.present(appError, locale: .zh)
                #expect(human.recoveryAction == .fixInput)
                #expect(human.fieldErrors.first?.field == "title")
                #expect(human.fieldErrors.first?.label == "标题")
                #expect(human.diagnostic.contains("req_422_xyz"))
            } else {
                Issue.record("Expected FDBAppError.problem, got \(appError)")
            }
        }
    }

    @Test("Approval decide sends Idempotency-Key strictly in HTTP header and NEVER in JSON body")
    func approvalDecideHeaderOnlyIdempotencyKey() async throws {
        let captured = OSAllocatedUnfairLock<CapturedHTTPRequest?>(initialState: nil)
        let h = Self.makeHarness { req in
            captured.withLock { $0 = req }
            return StubHTTPResponse(
                statusCode: 200,
                json: #"{"id":"apr_1","status":"approved"}"#
            )
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let key = UUID().uuidString
        let res = try await h.client.decideApproval(
            endpoint: h.endpoint,
            approvalID: "apr_1",
            decision: ApprovalDecision(decision: .approve, note: "Looks good"),
            idempotencyKey: key
        )
        #expect(res.id == "apr_1")
        #expect(res.status == .approved)

        let req = try #require(captured.withLock { $0 })
        #expect(req.header("Idempotency-Key") == key)
        #expect(!req.bodyString.contains("idempotency_key"))
        #expect(req.bodyString.contains("\"decision\":\"approve\""))
    }

    @Test("Single-flight 401 gate coalesces concurrent 401 storms into exactly one refresh call")
    func singleFlight401GateCoalescesStorm() async throws {
        let refreshCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        let vaultHolder = OSAllocatedUnfairLock<KeychainStore?>(initialState: nil)
        let serverIDHolder = OSAllocatedUnfairLock<String>(initialState: "")

        let h = Self.makeHarness(
            unauthorizedHandler: { serverID in
                refreshCalls.withLock { $0 += 1 }
                try? await Task.sleep(nanoseconds: 25_000_000)
                if let vault = vaultHolder.withLock({ $0 }) {
                    try? await vault.saveBearerToken("fdb_refreshed_token", for: serverID)
                }
                return true
            },
            handler: { req in
                if req.header("Authorization") == "Bearer fdb_refreshed_token" {
                    return StubHTTPResponse(statusCode: 200, json: #"{"items":[{"id":"s1","slug":"ops","name":"Ops"}]}"#)
                }
                return StubHTTPResponse(statusCode: 401, json: #"{"status":401,"code":"auth.token_expired"}"#)
            }
        )
        defer { StubURLProtocol.unregister(host: h.host) }

        vaultHolder.withLock { $0 = h.vault }
        serverIDHolder.withLock { $0 = h.endpoint.serverID }
        try await h.vault.saveBearerToken("fdb_expired_token", for: h.endpoint.serverID)

        let results = try await withThrowingTaskGroup(of: [SpaceSummary].self) { group in
            for _ in 0..<5 {
                group.addTask {
                    try await h.client.listSpaces(endpoint: h.endpoint)
                }
            }
            var collected: [[SpaceSummary]] = []
            for try await list in group {
                collected.append(list)
            }
            return collected
        }

        #expect(results.count == 5)
        #expect(results.allSatisfy { $0.first?.slug == "ops" })
        #expect(refreshCalls.withLock { $0 } == 1)
    }

    @Test("Spaces, tree, plain/JSON file, search, conversations, messages 202, stop, read & dashboard round-trip")
    func workspaceEndpointsRoundTrip() async throws {
        let h = Self.makeHarness { req in
            switch (req.method, req.url.path) {
            case ("GET", "/healthz"):
                return StubHTTPResponse(statusCode: 200, json: #"{"status":"ok","version":"0.9.0"}"#)
            case ("GET", "/api/v1/spaces/eng/workspace/nodes"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"nodes":[{"id":"docs/README.md","node_kind":"page","title_cache":"README.md","target_uri":"kb://docs/README.md"}]}"#
                )
            case ("GET", "/api/v1/kb/documents/README.md"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/markdown; charset=utf-8", "ETag": "\"f1\""],
                    body: Data("# Hello FDBase".utf8)
                )
            case ("GET", "/api/v1/search"):
                #expect(req.url.query?.contains("q=README") == true)
                #expect(req.url.query?.contains("space=eng") == true)
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"h1","space_slug":"eng","title":"README","meta":{"rel_path":"docs/README.md"}}]}"#
                )
            case ("GET", "/api/v1/conversations"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"conversations":[{"id":"c1","title":"Ops Chat","unread_count":2,"pinned":true}]}"#
                )
            case ("GET", "/api/v1/conversations/c1/messages"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"messages":[{"id":101,"conversation_id":"c1","sender_type":"agent","content_md":"Hi there","status":"complete","seq":5,"sent_at":"2026-12-25T10:00:00Z"}]}"#
                )
            case ("POST", "/api/v1/conversations/c1/messages/stream"):
                #expect(req.bodyString.contains("\"content\":\"Ping\""))
                return StubHTTPResponse(
                    statusCode: 201,
                    json: #"{"id":102,"conversation_id":"c1","sender_type":"user","content_md":"Ping","status":"complete","seq":6,"sent_at":"2026-12-25T10:01:00Z"}"#
                )
            case ("POST", "/api/v1/conversations/c1/stop"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"conversation_id":"c1","stopped":true}"#
                )
            case ("GET", "/api/v1/approvals"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"a1","title":"1","status":"pending"},{"id":"a2","title":"2","status":"pending"},{"id":"a3","title":"3","status":"pending"},{"id":"a4","title":"4","status":"pending"}]}"#
                )
            case ("GET", "/api/v1/spaces"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"s1","slug":"eng","name":"Eng"},{"id":"s2","slug":"ops","name":"Ops"}]}"#
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let health = try await h.client.fetchHealth(baseURL: h.baseURL)
        #expect(health.status == "ok")

        let tree = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: "eng", path: "docs")
        #expect(tree.first?.path == "docs/README.md")

        let file = try await h.client.fetchSpaceFile(endpoint: h.endpoint, spaceSlug: "eng", path: "docs/README.md")
        #expect(file.content == "# Hello FDBase")
        #expect(file.etag == "\"f1\"")

        let hits = try await h.client.search(endpoint: h.endpoint, query: "README", spaceSlug: "eng", limit: 10)
        #expect(hits.first?.path == "docs/README.md")

        let convs = try await h.client.listConversations(endpoint: h.endpoint, spaceSlug: nil, limit: 20, offset: 0)
        #expect(convs.first?.isPinned == true)

        let unread = try await h.client.fetchUnreadSummary(endpoint: h.endpoint, spaceSlug: nil)
        #expect(unread.totalUnread == 2)
        #expect(unread.items.first?.conversationID == "c1")
        #expect(unread.items.first?.unreadCount == 2)

        let msgs = try await h.client.listMessages(endpoint: h.endpoint, conversationID: "c1", afterSeq: nil, limit: 50)
        #expect(msgs.first?.id == "101")
        #expect(msgs.first?.conversationID == "c1")
        #expect(msgs.first?.role == .assistant)
        #expect(msgs.first?.content == "Hi there")
        #expect(msgs.first?.createdAt == "2026-12-25T10:00:00Z")

        let sendRes = try await h.client.sendMessage(
            endpoint: h.endpoint,
            conversationID: "c1",
            request: SendMessageRequest(content: "Ping")
        )
        #expect(sendRes.userMessage?.id == "102")
        #expect(sendRes.userMessage?.content == "Ping")
        #expect(sendRes.lastSeq == 6)

        #expect(try await h.client.stopConversation(endpoint: h.endpoint, conversationID: "c1") == true)
        #expect(try await h.client.markConversationRead(endpoint: h.endpoint, conversationID: "c1", lastReadSeq: 6) == true)

        let overview = try await h.client.fetchDashboardOverview(endpoint: h.endpoint, days: 7, spaceSlug: nil)
        #expect(overview.pendingApprovalsCount == 4)
    }

    @Test("SPKIPinningDelegate rejections map cleanly to FDBAppError.spkiPinMismatch and tlsError")
    func spkiRejectionErrorMapping() async throws {
        let h = Self.makeHarness { _ in
            StubHTTPResponse.failure(URLError(.cancelled))
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let expectedPin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let actualPin = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="
        h.pinningDelegate.recordTLSError(
            .pinMismatch(
                SPKIPinMismatchInfo(
                    host: h.host,
                    subject: "CN=mitm",
                    expectedPins: [expectedPin],
                    actualSPKISHA256: actualPin
                )
            ),
            forHost: h.host
        )

        do {
            _ = try await h.client.fetchHealth(baseURL: h.baseURL)
            Issue.record("Expected spkiPinMismatch error")
        } catch let error as FDBAppError {
            #expect(error == .spkiPinMismatch(expected: expectedPin, actual: actualPin))
            let human = HumanErrorPresenter.present(error)
            #expect(human.recoveryAction == .trustCertificate)
        }
    }

    @Test("OIDC providers, start/callback, approvals list/detail/audit, and extensions catalog round-trip")
    func oidcApprovalsAndManifestRoundTrip() async throws {
        let h = Self.makeHarness { req in
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/auth/oidc/providers"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"slug":"okta","display_name":"Okta SSO","issuer_url":"https://id.corp.example"}]}"#
                )
            case ("POST", "/api/v1/auth/oidc/okta/start"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"authorization_url":"https://id.corp.example/authorize?state=st_555","state":"st_555"}"#
                )
            case ("POST", "/api/v1/auth/oidc/okta/callback"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: [
                        "Content-Type": "application/json",
                        "Set-Cookie": "fdbase_session=oidc_sess_555; Path=/; HttpOnly",
                    ],
                    json: #"{"token":"fdb_oidc_tok_555","expires_at":"2027-01-01T00:00:00Z","user":{"id":"u9","email":"sso@corp.example","display_name":"SSO User","role":"member"}}"#
                )
            case ("GET", "/api/v1/approvals"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"apr_9","title":"Rotate key","risk_level":"high","status":"pending"}]}"#
                )
            case ("GET", "/api/v1/approvals/apr_9"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"id":"apr_9","title":"Rotate key","risk_level":"high","status":"pending"}"#
                )
            case ("GET", "/api/v1/audit"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"tl_1","actor_name":"Alice","event":"approval.created","created_at":"2026-12-25T00:00:00Z"}]}"#
                )
            case ("GET", "/api/v1/extensions/catalog"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"slots":[{"id":"slot_1","slot":"space.tab","extension":"ext.kb","title":"Docs"}],"allowed_entry_origins":["https://fdbase.corp.example"]}"#
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let providers = try await h.client.listOIDCProviders(baseURL: h.baseURL)
        #expect(providers.first?.slug == "okta")
        #expect(providers.first?.issuer == "https://id.corp.example")

        let started = try await h.client.startOIDCLogin(
            baseURL: h.baseURL,
            providerSlug: "okta",
            request: OIDCStartRequest(redirectURI: "fdb://auth/callback")
        )
        #expect(started.state == "st_555")

        let callback = try await h.client.completeOIDCCallback(
            baseURL: h.baseURL,
            providerSlug: "okta",
            request: OIDCCallbackRequest(code: "c1", state: "st_555")
        )
        #expect(callback.desktopToken == "fdb_oidc_tok_555")
        #expect(callback.token == "fdb_oidc_tok_555")
        #expect(callback.sessionCookie == "oidc_sess_555")
        #expect(callback.user?.username == "sso@corp.example")

        let approvals = try await h.client.listApprovals(endpoint: h.endpoint, status: "pending", spaceSlug: nil, limit: 20, offset: 0)
        #expect(approvals.first?.riskLevel == .l3)

        let detail = try await h.client.fetchApproval(endpoint: h.endpoint, approvalID: "apr_9")
        #expect(detail.id == "apr_9")

        let timeline = try await h.client.fetchApprovalTimeline(endpoint: h.endpoint, approvalID: "apr_9")
        #expect(timeline.first?.approvalID == "apr_9")
        #expect(timeline.first?.actorName == "Alice")

        let manifest = try await h.client.fetchUIManifest(endpoint: h.endpoint)
        #expect(manifest.slots.first?.id == "slot_1")
    }

    @Test("Wire v2 plugin HTTP proxy /api/v1/ext/plugins/<slug>/http resolves canonically, forwards auth headers, and blocks traversal/spoofing")
    func extensionProxyRouteResolutionAndAuthPassthrough() async throws {
        // 1. Canonical route segment resolution
        let segments = try URLSessionFDBAPIClient.resolveExtensionRouteSegments(
            slug: "ext-pm",
            path: "/boards/b-1/milestones/"
        )
        #expect(segments == ["api", "v1", "ext", "plugins", "ext-pm", "http"])

        // Reject invalid slugs and traversal / malformed paths
        let invalidCases: [(slug: String, path: String)] = [
            ("", "/boards"),
            ("EXT-PM", "/boards"),
            ("../admin", "/boards"),
            ("ext_pm", "/boards"),
            ("ext-pm", "/../../admin/users"),
            ("ext-pm", "/boards/%2e%2e/secret"),
            ("ext-pm", "/boards/%252e%252e/secret"),
            ("ext-pm", "/boards\\..\\secret"),
            ("ext-pm", "/boards?injected=1"),
            ("ext-pm", "/boards/%ZZbad"),
        ]
        for bad in invalidCases {
            #expect(throws: FDBAppError.self) {
                _ = try URLSessionFDBAPIClient.resolveExtensionRouteSegments(slug: bad.slug, path: bad.path)
            }
        }

        // 2. End-to-end Wire v2 plugin HTTP proxy invocation with Bearer auth & header-spoofing protection
        let capturedRequests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            capturedRequests.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/ext/plugins/ext-pm/http"):
                if req.bodyString.contains("milestones") {
                    return StubHTTPResponse(
                        statusCode: 200,
                        json: #"{"status":200,"body":"{\"items\":[{\"id\":\"ms-1\",\"title\":\"M1 接口联调封板\",\"status\":\"at_risk\"}]}"}"#
                    )
                }
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"status":202,"body":"{\"status\":\"pending_approval\",\"approval_id\":\"apr_pm_1\"}"}"#
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("fdb_pm_bearer_001", for: h.endpoint.serverID)
        let getData = try await h.client.invokeExtensionRoute(
            endpoint: h.endpoint,
            slug: "ext-pm",
            path: "/boards/b-1/milestones",
            method: "GET",
            queryItems: [URLQueryItem(name: "status", value: "at_risk")],
            extraHeaders: [
                "Authorization": "Bearer spoofed_token",
                "Cookie": "fdbase_session=spoofed_cookie",
                "X-Fdbase-User-Id": "spoofed-admin",
                "If-Match": "\"etag-v1\"",
            ]
        )
        #expect(String(data: getData, encoding: .utf8)?.contains("ms-1") == true)

        // 3. Cookie-only fallback + Idempotency-Key forwarding on mutation
        try await h.vault.saveCredentials(
            ServerCredentials(bearerToken: nil, sessionCookie: "pm_cookie_sess_9"),
            for: h.endpoint.serverID
        )
        let postData = try await h.client.invokeExtensionRoute(
            endpoint: h.endpoint,
            slug: "ext-pm",
            path: "items/item-1/transition",
            method: "POST",
            bodyData: Data(#"{"target_status":"in_review"}"#.utf8),
            idempotencyKey: "idem-pm-transition-01"
        )
        #expect(String(data: postData, encoding: .utf8)?.contains("apr_pm_1") == true)

        let reqs = capturedRequests.withLock { $0 }
        #expect(reqs.count == 2)

        let getReq = reqs[0]
        #expect(getReq.method == "POST")
        #expect(getReq.url.path == "/api/v1/ext/plugins/ext-pm/http")
        #expect(getReq.bodyString.contains("\"method\":\"GET\""))
        #expect(getReq.bodyString.contains("\"status\":\"at_risk\""))
        #expect(getReq.header("Authorization") == "Bearer fdb_pm_bearer_001")
        #expect(getReq.header("Cookie") == nil)
        #expect(getReq.header("X-Fdbase-User-Id") == nil)
        #expect(getReq.header("If-Match") == "\"etag-v1\"")
        #expect(getReq.header("Origin") == h.baseURL)
        #expect(getReq.header("User-Agent") == URLSessionFDBAPIClient.defaultUserAgent)

        let postReq = reqs[1]
        #expect(postReq.method == "POST")
        #expect(postReq.url.path == "/api/v1/ext/plugins/ext-pm/http")
        #expect(postReq.header("Cookie") == "fdbase_session=pm_cookie_sess_9")
        #expect(postReq.header("Authorization") == nil)
        #expect(postReq.header("Idempotency-Key") == "idem-pm-transition-01")
        #expect(postReq.header("Origin") == h.baseURL)
    }

    @Test("Native /api/v1/conversations/{id}/messages/stream and /stop wire parity (zero legacy /api/v1/agent/runs*)")
    func hubChatTriggerRunAndHeadlessAgentRunsWireParity() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/conversations/conv-9/messages/stream"):
                #expect(req.bodyString.contains("\"content\":\"Summarize Q4\""))
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "run": {"run_id": "run-hc-1", "status": "completed", "summary": "Done"},
                      "message": {
                        "id": 201,
                        "conversation_id": "conv-9",
                        "seq": 7,
                        "sender_type": "agent",
                        "content_md": "Summary ready"
                      }
                    }
                    """
                )
            case ("POST", "/api/v1/conversations/conv-9/stop"):
                return StubHTTPResponse(statusCode: 200, json: #"{"stopped":true}"#)
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("fdb_agent_tok", for: h.endpoint.serverID)

        let triggered = try await h.client.triggerConversationAgentRun(
            endpoint: h.endpoint,
            conversationID: "conv-9",
            request: TriggerAgentRunRequest(agentSlug: "architect", prompt: "Summarize Q4")
        )
        #expect(triggered.run.id == "run-hc-1")
        #expect(triggered.message?.seq == 7)

        let canceled = try await h.client.cancelAgentRun(
            endpoint: h.endpoint,
            runID: "conv-9",
            reason: "user_canceled"
        )
        #expect(canceled.canceled == true)
        #expect(canceled.run.status == "aborted")

        // Ensure ZERO legacy /api/v1/agent/runs* or /api/v1/ext/routes/* requests were sent
        let allPaths = captured.withLock { $0.map(\.url.path) }
        #expect(allPaths.allSatisfy { !$0.hasPrefix("/api/v1/agent/runs") && !$0.hasPrefix("/api/v1/ext/routes") })
    }

    @Test("Chat path segments reject traversal/injection with 0 network requests")
    func pathSanitizationAndPluginUnavailableMapping() async throws {
        let networkHits = OSAllocatedUnfairLock<Int>(initialState: 0)
        let h = Self.makeHarness { _ in
            networkHits.withLock { $0 += 1 }
            return StubHTTPResponse(statusCode: 404)
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let badIDs = ["", " ", "c1/../../admin", "..", "%2e%2e", "%252e%252e", "c1\\x", "c1?foo=bar", "c1#frag", "c1\n"]
        for bad in badIDs {
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.listMessages(endpoint: h.endpoint, conversationID: bad, afterSeq: nil, limit: nil)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.getAgentRun(endpoint: h.endpoint, runID: bad)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.cancelAgentRun(endpoint: h.endpoint, runID: bad, reason: nil)
            }
        }
        #expect(networkHits.withLock { $0 } == 0)
    }

    @Test("UIManifest discovers workspace-hub-chat via extensions, capabilities, and slots, and honors explicit disabled status")
    func uiManifestWorkspaceHubChatDiscovery() async throws {
        // 1. Active workspace-hub-chat extension
        let activeJSON = """
        {
          "version": 4,
          "profile": "workspace",
          "etag": "\\"m-v4\\"",
          "capabilities": {"fts": true, "wire_v2": true},
          "extensions": [
            {"slug": "workspace-hub-chat", "enabled": true, "status": "ready", "capabilities": ["cap.workspace.hub-chat/v1"]}
          ],
          "slots": []
        }
        """
        let activeManifest = try JSONDecoder().decode(UIManifest.self, from: Data(activeJSON.utf8))
        #expect(activeManifest.profile == "workspace")
        #expect(activeManifest.isWorkspaceHubChatAvailable() == true)

        // 2. Slim fde server without workspace-hub-chat
        let fdeJSON = """
        {
          "version": 2,
          "profile": "fde",
          "capabilities": {"fts": true, "native_tools": true, "wire_v2": true},
          "extensions": [
            {"slug": "ext-vfs", "enabled": true, "status": "active"},
            {"slug": "ext-tables", "enabled": true, "status": "active"}
          ],
          "slots": []
        }
        """
        let fdeManifest = try JSONDecoder().decode(UIManifest.self, from: Data(fdeJSON.utf8))
        #expect(fdeManifest.isWorkspaceHubChatAvailable() == false)

        // 3. Explicitly disabled extension overrides stale capability/slot flags
        let disabledManifest = UIManifest(
            capabilities: ["workspace-hub-chat": true],
            extensions: [UIManifestExtension(slug: "workspace-hub-chat", enabled: false, status: "stopped")],
            slots: [
                UIManifestSlot(
                    id: "workspace-hub-chat-nav",
                    slot: "nav.workspace",
                    extensionID: "workspace-hub-chat",
                    title: "Hub Chat",
                    entryURL: "/apps/workspace-hub-chat/index.html"
                ),
            ]
        )
        #expect(disabledManifest.isWorkspaceHubChatAvailable() == false)

        // 4. Capability-only discovery via cap.workspace.hub-chat/v1
        let capOnlyManifest = UIManifest(capabilities: [FDBExtensionSlugs.workspaceHubChatCapability: true])
        #expect(capOnlyManifest.isWorkspaceHubChatAvailable() == true)
    }

    @Test("fetchToneIRDocument sends authenticated GET to validated plugin route and blocks cross-plugin or traversal paths")
    func fetchToneIRDocumentSecurityAndWireParity() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "application/json"],
                json: #"{"schema_version":"tone.blocks/v1","title":"日程","blocks":[{"id":"m1","type":"MetricStrip"}]}"#
            )
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        try await h.vault.saveBearerToken("fdb_tok_toneir", for: h.endpoint.serverID)

        let data = try await h.client.fetchToneIRDocument(
            endpoint: h.endpoint,
            toneIREndpointPath: "/api/v1/ext/routes/workspace-calendar/mobile/summary?days=7",
            expectedExtensionID: "workspace-calendar"
        )
        #expect(!data.isEmpty)
        let reqs = captured.withLock { $0 }
        #expect(reqs.count == 1)
        #expect(reqs[0].method == "POST")
        #expect(reqs[0].url.path == "/api/v1/ext/plugins/workspace-calendar/http")
        #expect(reqs[0].bodyString.contains("\"days\":\"7\""))
        #expect(reqs[0].header("Authorization") == "Bearer fdb_tok_toneir")

        // Cross-plugin and absolute URL MUST throw before touching the network
        let blockedPaths = [
            "/api/v1/ext/routes/workspace-meetings/mobile/summary",
            "https://evil.example/api/v1/ext/routes/workspace-calendar/mobile/summary",
            "//evil.example/api/v1/ext/routes/workspace-calendar/mobile/summary",
            "/api/v1/ext/routes/workspace-calendar/../secret/summary",
        ]
        for bad in blockedPaths {
            do {
                _ = try await h.client.fetchToneIRDocument(
                    endpoint: h.endpoint,
                    toneIREndpointPath: bad,
                    expectedExtensionID: "workspace-calendar"
                )
                Issue.record("Expected bad tone_ir_endpoint '\(bad)' to throw")
            } catch {
                // Expected validation failure
            }
        }
        #expect(captured.withLock { $0.count } == 1)
    }

    @Test("All path-interpolated endpoints enforce validateSinglePathSegment with 0 network requests")
    func allPathSegmentsRejectTraversalBeforeNetwork() async throws {
        let networkHits = OSAllocatedUnfairLock<Int>(initialState: 0)
        let h = Self.makeHarness { _ in
            networkHits.withLock { $0 += 1 }
            return StubHTTPResponse(statusCode: 200, json: "{}")
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let badSegments = ["", " ", "..", "../admin", "%2e%2e", "%252e%252e", "seg/nested", "seg\\nested", "seg?x=1", "seg#frag"]
        for bad in badSegments {
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.revokeAuthSession(endpoint: h.endpoint, sessionID: bad)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: bad, path: nil)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.fetchSpaceFile(endpoint: h.endpoint, spaceSlug: bad, path: "README.md")
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.fetchApproval(endpoint: h.endpoint, approvalID: bad)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.fetchApprovalTimeline(endpoint: h.endpoint, approvalID: bad)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.decideApproval(
                    endpoint: h.endpoint,
                    approvalID: bad,
                    decision: ApprovalDecision(decision: .approve),
                    idempotencyKey: UUID().uuidString
                )
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.rotateAPIToken(endpoint: h.endpoint, tokenID: bad)
            }
        }
        #expect(networkHits.withLock { $0 } == 0)
    }

    @Test("HTTP 429 Retry-After and idempotent GET/Idempotency-Key transient retry without duplicating non-idempotent POST")
    func retryAfterAndIdempotentTransientRetryPolicy() async throws {
        let host = "api-retry-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("fdb_retry_tok", for: endpoint.serverID)

        let pathCounts = OSAllocatedUnfairLock<[String: Int]>(initialState: [:])
        let sleptDurations = OSAllocatedUnfairLock<[UInt64]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            let key = "\(req.method) \(req.url.path)"
            let attempt = pathCounts.withLock { dict -> Int in
                let next = (dict[key] ?? 0) + 1
                dict[key] = next
                return next
            }

            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/spaces"):
                if attempt == 1 {
                    return StubHTTPResponse(
                        statusCode: 429,
                        headers: ["Content-Type": "application/json", "Retry-After": "2"],
                        json: #"{"status":429,"title":"Too Many Requests"}"#
                    )
                }
                if attempt == 2 {
                    return StubHTTPResponse.failure(URLError(.networkConnectionLost))
                }
                return StubHTTPResponse(statusCode: 200, json: #"{"items":[{"id":"s1","slug":"eng","name":"Eng"}]}"#)

            case ("POST", "/api/v1/approvals/apr_retry/decide"):
                if attempt == 1 {
                    return StubHTTPResponse(statusCode: 503, json: #"{"status":503}"#)
                }
                return StubHTTPResponse(statusCode: 200, json: #"{"id":"apr_retry","status":"approved"}"#)

            case ("POST", "/api/v1/conversations/c1/messages/stream"):
                // Non-idempotent POST without Idempotency-Key MUST NOT auto-retry on 503
                return StubHTTPResponse(statusCode: 503, json: #"{"status":503,"title":"Service Unavailable"}"#)

            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: host) }

        let client = URLSessionFDBAPIClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            maxIdempotentRetries: 2,
            retrySleep: { ns in
                sleptDurations.withLock { $0.append(ns) }
            }
        )

        // 1. Idempotent GET recovers from 429 Retry-After: 2 + transient networkConnectionLost
        let spaces = try await client.listSpaces(endpoint: endpoint)
        #expect(spaces.map(\.slug) == ["eng"])
        #expect(pathCounts.withLock { $0["GET /api/v1/spaces"] } == 3)
        #expect(sleptDurations.withLock { $0.first } == 2_000_000_000)

        // 2. Mutation carrying explicit Idempotency-Key safely retries 503
        let approved = try await client.decideApproval(
            endpoint: endpoint,
            approvalID: "apr_retry",
            decision: ApprovalDecision(decision: .approve),
            idempotencyKey: UUID().uuidString
        )
        #expect(approved.status == .approved)
        #expect(pathCounts.withLock { $0["POST /api/v1/approvals/apr_retry/decide"] } == 2)

        // 3. Non-idempotent POST without Idempotency-Key fails immediately after 1 attempt
        await #expect(throws: FDBAppError.self) {
            _ = try await client.sendMessage(
                endpoint: endpoint,
                conversationID: "c1",
                request: SendMessageRequest(content: "Do not duplicate")
            )
        }
        #expect(pathCounts.withLock { $0["POST /api/v1/conversations/c1/messages/stream"] } == 1)
    }

    @Test("API token rotation (/api-tokens/{id}/rotate + /tokens fallback), refreshCredentials, and attachTokenRotationHandler")
    func apiTokenRotationAndAutomatic401Recovery() async throws {
        let host = "api-rotate-\(UUID().uuidString.lowercased()).fdbase.test"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: "https://\(host)")
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let coordinator = UnauthorizedCoordinator()
        let requests = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            requests.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/auth/api-tokens/tok_legacy/rotate"):
                // Simulate older server where /api-tokens/ is unmounted (plain-text 404)
                return StubHTTPResponse(
                    statusCode: 404,
                    headers: ["Content-Type": "text/plain"],
                    body: Data("404 page not found\n".utf8)
                )
            case ("POST", "/api/v1/auth/tokens/tok_legacy/rotate"):
                #expect(req.header("Cookie") == "fdbase_session=sess_cookie_rot")
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"desktop_token":"fdb_rotated_live_777","desktop_token_id":"tok_next","desktop_token_expires_at":"2027-01-01T00:00:00Z","desktop_token_scopes":["read","write"]}"#
                )
            case ("GET", "/api/v1/spaces"):
                if req.header("Authorization") == "Bearer fdb_rotated_live_777" {
                    return StubHTTPResponse(statusCode: 200, json: #"{"items":[{"id":"s1","slug":"rotated-ok","name":"Rotated"}]}"#)
                }
                return StubHTTPResponse(statusCode: 401, json: #"{"status":401}"#)
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: host) }

        let client = URLSessionFDBAPIClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault,
            unauthorizedCoordinator: coordinator,
            clientVersion: "1.3.0"
        )
        await client.attachTokenRotationHandler { serverID in
            serverID == endpoint.serverID ? endpoint : nil
        }

        try await vault.saveCredentials(
            ServerCredentials(
                bearerToken: "fdb_stale_tok_000",
                sessionCookie: "sess_cookie_rot",
                refreshHint: "tok_legacy",
                spkiPins: ["sha256/pin_preserved"]
            ),
            for: endpoint.serverID
        )

        let spaces = try await client.listSpaces(endpoint: endpoint)
        #expect(spaces.map(\.slug) == ["rotated-ok"])

        let updatedCreds = try #require(try await vault.readCredentials(for: endpoint.serverID))
        #expect(updatedCreds.bearerToken == "fdb_rotated_live_777")
        #expect(updatedCreds.refreshHint == "tok_next")
        #expect(updatedCreds.spkiPins == ["sha256/pin_preserved"])

        let captured = requests.withLock { $0 }
        #expect(captured.first?.header("User-Agent") == FDBClientUserAgent.iOS(version: "1.3.0"))
    }

    @Test("evaluateVersionSkew hard-blocks unsupported major api_version (e.g. v2)")
    func evaluateVersionSkewBlocksIncompatibleAPIVersion() async throws {
        let h = Self.makeHarness { _ in StubHTTPResponse(statusCode: 200, json: "{}") }
        defer { StubURLProtocol.unregister(host: h.host) }

        let v2Caps = ServerCapabilities(
            serverVersion: "2.0.0",
            apiVersion: "v2",
            minMobileVersion: "2.0.0",
            hardBlockBelow: "2.0.0"
        )
        #expect(throws: FDBAppError.versionHardBlocked(clientVersion: "1.0.0", requiredVersion: "2.0.0")) {
            _ = try h.client.evaluateVersionSkew(clientVersion: "1.0.0", capabilities: v2Caps)
        }
    }

    @Test("Tables, KB Governance & workspace-calendar routes match live fdbased / workspace-suite wire contracts")
    func expandedWorkspaceWireParity() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/tables"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"tbl_1","slug":"deals","name":"商机表","space_id":"sp1"}]}"#
                )
            case ("GET", "/api/v1/tables/tbl_1"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"table":{"id":"tbl_1","slug":"deals","name":"商机表"},"fields":[{"id":"f1","field_key":"title","name":"名称","type":"text","position":1}],"views":[{"id":"v1","name":"默认视图","kind":"grid"}]}"#
                )
            case ("GET", "/api/v1/tables/tbl_1/records"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"items":[{"id":"rec_1","table_id":"tbl_1","auto_number":1,"data":{"title":"华东项目"}}],"total":1,"fields":[]}"#
                )
            case ("POST", "/api/v1/tables/tbl_1/records"):
                return StubHTTPResponse(
                    statusCode: 201,
                    json: #"{"id":"rec_2","table_id":"tbl_1","auto_number":2,"data":{"title":"新增项"}}"#
                )
            case ("PATCH", "/api/v1/tables/tbl_1/records/rec_2"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"id":"rec_2","table_id":"tbl_1","auto_number":2,"data":{"title":"更新项"},"data_version":2}"#
                )
            case ("GET", "/api/v1/calendar/calendars"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"calendars":[{"id":"cal_1","name":"团队日历","timezone":"Asia/Shanghai"}]}"#
                )
            case ("GET", "/api/v1/calendar/events"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"events":[{"id":"occ_1","event_id":"ev_1","calendar_id":"cal_1","title":"评审会","start_utc":"2026-12-26T02:00:00Z","end_utc":"2026-12-26T03:00:00Z"}]}"#
                )
            case ("GET", "/api/v1/calendar/freebusy"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"space_id":"sp1","range_start":"2026-12-26T00:00:00Z","range_end":"2026-12-27T00:00:00Z","occurrences":[{"event_id":"ev_1","calendar_id":"cal_1","space_id":"sp1","title":"评审会","location":"","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"status":"confirmed","transparency":"opaque","is_recurring":false,"rrule":null}],"conflicts":[],"truncated":false}"#
                )
            case ("GET", "/api/v1/calendar/free-slots"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"space_id":"sp1","timezone":"Asia/Shanghai","duration_minutes":30,"slots":[{"starts_at":"2026-12-26T06:00:00Z","ends_at":"2026-12-26T06:30:00Z"}]}"#
                )
            case ("GET", "/api/v1/kb/documents/arch.md"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"path":"docs/arch.md","status":"published","tags":["核心"]}"#
                )
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"detail":"not found"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }
        try await h.vault.saveBearerToken("fdb_tok_m2", for: h.endpoint.serverID)

        // Tables
        let tables = try await h.client.listTables(endpoint: h.endpoint, spaceSlug: "sales", limit: 50, offset: 0)
        #expect(tables.count == 1)
        let schema = try await h.client.fetchTableSchema(endpoint: h.endpoint, tableID: "tbl_1")
        #expect(schema.fields.count == 1)
        let query = try await h.client.queryTableRecords(endpoint: h.endpoint, tableID: "tbl_1", request: TableQueryRequest())
        #expect(query.items.count == 1)
        let created = try await h.client.createTableRecord(endpoint: h.endpoint, tableID: "tbl_1", request: CreateTableRecordRequest(data: ["title": .string("新增项")]))
        #expect(created.id == "rec_2")
        let updated = try await h.client.updateTableRecord(endpoint: h.endpoint, tableID: "tbl_1", recordID: "rec_2", request: UpdateTableRecordRequest(data: ["title": .string("更新项")], expectedDataVersion: 1))
        #expect(updated.dataVersion == 2)

        // Calendar
        let cals = try await h.client.listCalendars(endpoint: h.endpoint, spaceSlug: "sp1")
        #expect(cals.first?.id == "cal_1")
        let events = try await h.client.listCalendarEvents(endpoint: h.endpoint, start: "2026-12-26T00:00:00Z", end: "2026-12-27T00:00:00Z", timezone: "Asia/Shanghai", calendarID: "cal_1", spaceSlug: "sp1", query: nil, limit: 20)
        #expect(events.first?.eventID == "ev_1")
        let fb = try await h.client.fetchCalendarFreeBusy(endpoint: h.endpoint, request: CalendarFreeBusyRequest(spaceID: "sp1", calendarIDs: ["cal_1"], start: "2026-12-26T00:00:00Z", end: "2026-12-27T00:00:00Z", timezone: "Asia/Shanghai"))
        #expect(fb.mergedBusy.count == 1)
        let slots = try await h.client.findCalendarSlots(endpoint: h.endpoint, request: CalendarFindSlotsRequest(spaceID: "sp1", calendarIDs: ["cal_1"], start: "2026-12-26T00:00:00Z", end: "2026-12-27T00:00:00Z"))
        #expect(slots.durationMinutes == 30)
        #expect(slots.slots.count == 1)

        // KB Governance
        let gov = try await h.client.fetchFileGovernance(endpoint: h.endpoint, spaceSlug: "eng", path: "docs/arch.md")
        #expect(gov?.status == "published")

        // Verify mobile User-Agent parity header across requests
        let reqs = captured.withLock { $0 }
        #expect(reqs.allSatisfy { $0.header("User-Agent") == URLSessionFDBAPIClient.defaultUserAgent })
        #expect(URLSessionFDBAPIClient.defaultUserAgent.contains("FDBase-iOS/"))
        #expect(URLSessionFDBAPIClient.defaultUserAgent.contains("iPhone"))
        #expect(URLSessionFDBAPIClient.defaultUserAgent.contains("Mobile"))
    }

    @Test("Native /api/v1/calendar/* full CRUD, ensure-default, freebusy, and free-slots wire parity")
    func coreCalendarFullWireParity() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/calendar/calendars/ensure-default"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"id":"cal_def","org_id":"org_1","space_id":"sp_1","name":"默认日历","description":"","color":"accent","timezone":"Asia/Shanghai","is_default":true,"created_at":"2026-12-26T00:00:00Z","updated_at":"2026-12-26T00:00:00Z"}"#
                )
            case ("POST", "/api/v1/calendar/events"):
                return StubHTTPResponse(
                    statusCode: 201,
                    json: #"{"id":"ev_new","calendar_id":"cal_def","org_id":"org_1","space_id":"sp_1","title":"冲刺评审","description":"演示","location":"线上","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"timezone":"Asia/Shanghai","rrule":"FREQ=WEEKLY","status":"confirmed","transparency":"opaque","exdates":[],"attendees":["alice@example.com"],"linked_uris":["fdb://eng/kb/sprint.md"]}"#
                )
            case ("GET", "/api/v1/calendar/events/ev_new"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"id":"ev_new","calendar_id":"cal_def","org_id":"org_1","space_id":"sp_1","title":"冲刺评审","description":"演示","location":"线上","starts_at":"2026-12-26T02:00:00Z","ends_at":"2026-12-26T03:00:00Z","all_day":false,"timezone":"Asia/Shanghai","rrule":"FREQ=WEEKLY","status":"confirmed","transparency":"opaque","exdates":[],"attendees":["alice@example.com"],"linked_uris":["fdb://eng/kb/sprint.md"]}"#
                )
            case ("PATCH", "/api/v1/calendar/events/ev_new"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"id":"ev_new","calendar_id":"cal_def","org_id":"org_1","space_id":"sp_1","title":"冲刺评审 v2","description":"更新说明","location":"线上","starts_at":"2026-12-26T04:00:00Z","ends_at":"2026-12-26T05:00:00Z","all_day":false,"timezone":"Asia/Shanghai","rrule":null,"status":"confirmed","transparency":"transparent","exdates":[],"attendees":[],"linked_uris":[]}"#
                )
            case ("DELETE", "/api/v1/calendar/events/ev_new"):
                return StubHTTPResponse(statusCode: 204, body: Data())
            case ("GET", "/api/v1/calendar/free-slots"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"space_id":"sp_1","timezone":"Asia/Shanghai","duration_minutes":45,"slots":[{"starts_at":"2026-12-26T06:00:00Z","ends_at":"2026-12-26T06:45:00Z"}]}"#
                )
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"detail":"not found"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }
        try await h.vault.saveBearerToken("fdb_tok_cal_full", for: h.endpoint.serverID)

        let ensured = try await h.client.ensureDefaultCalendar(endpoint: h.endpoint, spaceID: "sp_1")
        #expect(ensured.id == "cal_def")
        #expect(ensured.isDefault == true)
        #expect(ensured.spaceID == "sp_1")

        let created = try await h.client.createCalendarEvent(
            endpoint: h.endpoint,
            request: CreateCalendarEventRequest(
                calendarID: "cal_def",
                title: "冲刺评审",
                description: "演示",
                location: "线上",
                start: "2026-12-26T02:00:00Z",
                end: "2026-12-26T03:00:00Z",
                startTZ: "Asia/Shanghai",
                isAllDay: false,
                rrule: "FREQ=WEEKLY",
                transparency: "opaque",
                attendees: ["alice@example.com"],
                linkedURIs: ["fdb://eng/kb/sprint.md"]
            )
        )
        #expect(created.id == "ev_new")
        #expect(created.attendees.map(\.email) == ["alice@example.com"])

        let fetched = try await h.client.getCalendarEvent(endpoint: h.endpoint, eventID: "ev_new")
        #expect(fetched.rrule == "FREQ=WEEKLY")

        let updated = try await h.client.updateCalendarEvent(
            endpoint: h.endpoint,
            eventID: "ev_new",
            request: UpdateCalendarEventRequest(
                title: "冲刺评审 v2",
                startsAt: "2026-12-26T04:00:00Z",
                endsAt: "2026-12-26T05:00:00Z",
                clearRRule: true,
                transparency: "transparent"
            )
        )
        #expect(updated.title == "冲刺评审 v2")
        #expect(updated.isRecurring == false)
        #expect(updated.isTransparent == true)

        let deleted = try await h.client.deleteCalendarEvent(endpoint: h.endpoint, eventID: "ev_new")
        #expect(deleted == true)

        let freeSlots = try await h.client.findCalendarSlots(
            endpoint: h.endpoint,
            request: CalendarFindSlotsRequest(
                spaceID: "sp_1",
                start: "2026-12-26T00:00:00Z",
                end: "2026-12-27T00:00:00Z",
                durationMinutes: 45,
                timezone: "Asia/Shanghai",
                workStartHour: 9,
                workEndHour: 18,
                maxResults: 12
            )
        )
        #expect(freeSlots.slots.count == 1)
        #expect(freeSlots.slots[0].startUTC == "2026-12-26T06:00:00Z")

        let reqs = captured.withLock { $0 }
        let createReq = try #require(reqs.first { $0.method == "POST" && $0.url.path == "/api/v1/calendar/events" })
        let createBody = try #require(try JSONSerialization.jsonObject(with: createReq.body) as? [String: Any])
        #expect(createBody["starts_at"] as? String == "2026-12-26T02:00:00Z")
        #expect(createBody["ends_at"] as? String == "2026-12-26T03:00:00Z")
        #expect(createBody["all_day"] as? Bool == false)

        let slotsReq = try #require(reqs.first { $0.method == "GET" && $0.url.path == "/api/v1/calendar/free-slots" })
        let slotsQuery = URLComponents(url: slotsReq.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(slotsQuery.contains(URLQueryItem(name: "space_id", value: "sp_1")))
        #expect(slotsQuery.contains(URLQueryItem(name: "duration_minutes", value: "45")))
        #expect(slotsQuery.contains(URLQueryItem(name: "timezone", value: "Asia/Shanghai")))
    }

    @Test("Tables networking uses Rust wire contract: space_id query, records/total, key/field_type/options_json, expected_version, and DELETE 204")
    func rustTablesWireContract() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let spaceUUID = "33333333-3333-3333-3333-333333333333"
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/tables"):
                return StubHTTPResponse(statusCode: 200, json: #"[{"id":"tbl_rust","org_id":"org_1","space_id":"33333333-3333-3333-3333-333333333333","slug":"deals","name":"商机表","description":"","icon":"table","views":[{"id":"v1","name":"主视图","kind":"grid"}],"views_json":[],"record_count":3,"field_count":1,"created_at":"2026-05-01T00:00:00Z","updated_at":"2026-05-01T00:00:00Z"}]"#)
            case ("GET", "/api/v1/tables/tbl_rust"):
                return StubHTTPResponse(statusCode: 200, json: #"{"table":{"id":"tbl_rust","org_id":"org_1","space_id":"33333333-3333-3333-3333-333333333333","slug":"deals","name":"商机表","description":"","icon":"table","views":[{"id":"v1","name":"主视图","kind":"grid"}],"views_json":[],"record_count":3,"field_count":1,"created_at":"2026-05-01T00:00:00Z","updated_at":"2026-05-01T00:00:00Z"},"fields":[{"id":"f_uuid","table_id":"tbl_rust","key":"status","name":"状态","field_type":"select","required":true,"options_json":{"options":[{"label":"进行中","color":"blue"}]},"position":1,"width_px":140}]}"#)
            case ("GET", "/api/v1/tables/tbl_rust/records"):
                return StubHTTPResponse(statusCode: 200, json: #"{"records":[{"id":"rec_1","table_id":"tbl_rust","space_id":"33333333-3333-3333-3333-333333333333","data":{"status":"进行中"},"body_markdown":"备注正文","version":2,"created_at":"2026-05-01T00:00:00Z","updated_at":"2026-05-01T00:00:00Z"}],"total":3}"#)
            case ("PATCH", "/api/v1/tables/tbl_rust/records/rec_1"):
                return StubHTTPResponse(statusCode: 200, json: #"{"id":"rec_1","table_id":"tbl_rust","space_id":"33333333-3333-3333-3333-333333333333","data":{"status":"已完成"},"body_markdown":"更新备注","version":3,"created_at":"2026-05-01T00:00:00Z","updated_at":"2026-05-02T00:00:00Z"}"#)
            case ("DELETE", "/api/v1/tables/tbl_rust/records/rec_1"):
                return StubHTTPResponse(statusCode: 204, json: "")
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"detail":"not found"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }
        try await h.vault.saveBearerToken("fdb_tok_rust_tables", for: h.endpoint.serverID)

        let tables = try await h.client.listTables(endpoint: h.endpoint, spaceSlug: spaceUUID, limit: 50, offset: 0)
        #expect(tables.count == 1 && tables.first?.recordCount == 3)

        let schema = try await h.client.fetchTableSchema(endpoint: h.endpoint, tableID: "tbl_rust")
        #expect(schema.views.first?.id == "v1" && schema.fields.first?.fieldKey == "status" && schema.fields.first?.selectChoices == ["进行中"])

        let query = try await h.client.queryTableRecords(endpoint: h.endpoint, tableID: "tbl_rust", request: TableQueryRequest(limit: 20, offset: 10, search: "进行", sorts: [TableQuerySort(field: "status", desc: true)]))
        #expect(query.records.count == 1 && query.total == 3 && query.records.first?.version == 2 && query.records.first?.bodyMarkdown == "备注正文")

        let updated = try await h.client.updateTableRecord(endpoint: h.endpoint, tableID: "tbl_rust", recordID: "rec_1", request: UpdateTableRecordRequest(data: ["status": .string("已完成")], bodyMarkdown: "更新备注", expectedVersion: 2))
        #expect(updated.version == 3)
        #expect(try await h.client.deleteTableRecord(endpoint: h.endpoint, tableID: "tbl_rust", recordID: "rec_1"))

        let reqs = captured.withLock { $0 }
        let listReq = try #require(reqs.first { $0.method == "GET" && $0.url.path == "/api/v1/tables" })
        let listItems = URLComponents(url: listReq.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(listItems.contains(URLQueryItem(name: "space_id", value: spaceUUID)) && !listItems.contains { $0.name == "space" })

        let queryReq = try #require(reqs.first { $0.method == "GET" && $0.url.path == "/api/v1/tables/tbl_rust/records" })
        let queryItems = URLComponents(url: queryReq.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(queryItems.contains(URLQueryItem(name: "limit", value: "20")) && queryItems.contains(URLQueryItem(name: "offset", value: "10")))
        #expect(queryItems.contains(URLQueryItem(name: "q", value: "进行")) && queryItems.contains(URLQueryItem(name: "sort_field", value: "status")) && queryItems.contains(URLQueryItem(name: "sort_dir", value: "desc")))
    }

    @Test("Native /api/v1/calendar/calendars surfaces 404 when calendar plugin is disabled")
    func workspaceCalendarPluginUnavailableMapping() async throws {
        let h = Self.makeHarness { _ in
            StubHTTPResponse(statusCode: 404, json: #"{"detail":"plugin not installed"}"#)
        }
        defer { StubURLProtocol.unregister(host: h.host) }
        try await h.vault.saveBearerToken("fdb_tok_cal", for: h.endpoint.serverID)

        await #expect(throws: FDBAppError.self) {
            _ = try await h.client.listCalendars(endpoint: h.endpoint, spaceSlug: nil)
        }
    }

    @Test("fdbase native /api/v1/kb/*, /api/v1/conversations*, and /api/v1/capabilities dynamic plugin gating")
    func rustNativeKBConversationsAndCapabilitiesGating() async throws {
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])
        let h = Self.makeHarness { req in
            captured.withLock { $0.append(req) }
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/capabilities"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["ETag": "\"caps-rust-v1\""],
                    json: """
                    {
                      "server_version": "0.8.0",
                      "api_version": "v1",
                      "min_client_version": {
                        "desktop": "0.8.0",
                        "ios": "0.2.0",
                        "android": "0.2.0"
                      },
                      "enabled_plugins": ["core.chat", "core.workspace", "core.tables"],
                      "features": ["native_rust", "post_sse", "events_stream"]
                    }
                    """
                )
            case ("GET", "/api/v1/kb/folders"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"[{"id":"fld_1","org_id":"org_1","space_id":"sp_1","name":"手册"}]"#
                )
            case ("POST", "/api/v1/kb/folders"):
                return StubHTTPResponse(
                    statusCode: 201,
                    json: #"{"id":"fld_2","org_id":"org_1","space_id":"sp_1","parent_id":"fld_1","name":"SOP"}"#
                )
            case ("GET", "/api/v1/kb/documents"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"[{"id":"doc_1","org_id":"org_1","space_id":"sp_1","folder_id":"fld_1","title":"架构说明","kind":"markdown","mime_type":"text/markdown","size_bytes":128,"version":1}]"#
                )
            case ("POST", "/api/v1/kb/documents"):
                return StubHTTPResponse(
                    statusCode: 201,
                    json: ##"{"id":"doc_2","org_id":"org_1","space_id":"sp_1","title":"新文档","kind":"markdown","mime_type":"text/markdown","size_bytes":12,"content_md":"# 标题","version":1}"##
                )
            case ("GET", "/api/v1/kb/documents/doc_2"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: ##"{"id":"doc_2","org_id":"org_1","space_id":"sp_1","title":"新文档","kind":"markdown","mime_type":"text/markdown","size_bytes":12,"content_md":"# 标题","version":1}"##
                )
            case ("PATCH", "/api/v1/kb/documents/doc_2"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: ##"{"id":"doc_2","org_id":"org_1","space_id":"sp_1","title":"新文档 v2","kind":"markdown","mime_type":"text/markdown","size_bytes":16,"content_md":"# 新内容","version":2}"##
                )
            case ("GET", "/api/v1/kb/documents/doc_2/download"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "text/markdown", "ETag": "\"doc2-v2\""],
                    body: Data("# Hello KB".utf8)
                )
            case ("DELETE", "/api/v1/kb/documents/doc_2"):
                return StubHTTPResponse(statusCode: 200, json: #"{"deleted":true}"#)
            case ("GET", "/api/v1/kb/search"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"[{"document_id":"doc_1","space_id":"sp_1","title":"架构说明","excerpt":"Rust 微内核","score":0.95}]"#
                )
            case ("GET", "/api/v1/conversations"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"[{"id":"conv_r1","title":"Rust 原生对话","space_slug":"sp_1"}]"#
                )
            case ("POST", "/api/v1/conversations"):
                return StubHTTPResponse(
                    statusCode: 201,
                    json: #"{"id":"conv_r2","title":"新建对话"}"#
                )
            case ("GET", "/api/v1/conversations/conv_r2/messages"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"[{"id":"msg_1","role":"user","content":"你好"}]"#
                )
            case ("POST", "/api/v1/conversations/conv_r2/stop"):
                return StubHTTPResponse(statusCode: 200, json: #"{"stopped":true}"#)
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"detail":"not found"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }
        try await h.vault.saveBearerToken("fdb_rust_tok", for: h.endpoint.serverID)

        // 1. Authenticated space-scoped /api/v1/capabilities with X-Client-Platform/Version headers & dynamic plugin gating
        let capsResp = try await h.client.fetchCapabilities(
            endpoint: h.endpoint,
            spaceID: "sp_1",
            ifNoneMatch: nil
        )
        let caps = try #require(capsResp.value)
        #expect(caps.serverVersion == "0.8.0")
        #expect(caps.minClientVersion?.ios == "0.2.0")
        #expect(caps.minMobileVersion == "0.2.0")
        #expect(caps.isPluginEnabled("core.chat") == true)
        #expect(caps.isPluginEnabled("workspace-hub-chat") == true)
        #expect(caps.isPluginEnabled("core.workspace") == true)
        #expect(caps.isPluginEnabled("core.calendar") == false)
        #expect(VersionSkewEvaluator.evaluate(clientVersion: "0.1.0", capabilities: caps) == .warn(clientVersion: "0.1.0", recommendedMinVersion: "0.2.0"))
        #expect(try await h.client.isPluginEnabled("core.workspace", endpoint: h.endpoint, spaceID: "sp_1") == true)
        #expect(try await h.client.isPluginEnabled("core.meetings", endpoint: h.endpoint, spaceID: "sp_1") == false)

        // 2. Native /api/v1/kb/* CRUD + search + bounded download
        let folders = try await h.client.listKBFolders(endpoint: h.endpoint, spaceID: "sp_1")
        #expect(folders.first?.name == "手册")
        let createdFolder = try await h.client.createKBFolder(
            endpoint: h.endpoint,
            request: CreateKBFolderRequest(spaceID: "sp_1", name: "SOP", parentID: "fld_1")
        )
        #expect(createdFolder.id == "fld_2")

        let docs = try await h.client.listKBDocuments(endpoint: h.endpoint, spaceID: "sp_1", folderID: "fld_1")
        #expect(docs.first?.id == "doc_1")
        let createdDoc = try await h.client.createKBDocument(
            endpoint: h.endpoint,
            request: CreateKBDocumentRequest(spaceID: "sp_1", title: "新文档", contentMD: "# 标题")
        )
        #expect(createdDoc.id == "doc_2")
        let fetchedDoc = try await h.client.fetchKBDocument(endpoint: h.endpoint, documentID: "doc_2")
        #expect(fetchedDoc.contentMD == "# 标题")
        let updatedDoc = try await h.client.updateKBDocument(
            endpoint: h.endpoint,
            documentID: "doc_2",
            request: UpdateKBDocumentRequest(title: "新文档 v2", contentMD: "# 新内容")
        )
        #expect(updatedDoc.version == 2)
        let downloaded = try await h.client.downloadKBDocument(endpoint: h.endpoint, documentID: "doc_2", maxBytes: 1_024)
        #expect(String(data: downloaded.data, encoding: .utf8) == "# Hello KB")
        #expect(downloaded.etag == "\"doc2-v2\"")
        #expect(try await h.client.deleteKBDocument(endpoint: h.endpoint, documentID: "doc_2") == true)

        let hits = try await h.client.searchKB(endpoint: h.endpoint, query: "微内核", spaceID: "sp_1", limit: 10)
        #expect(hits.first?.documentID == "doc_1")

        // 3. Native /api/v1/conversations* REST endpoints
        let convs = try await h.client.listNativeConversations(endpoint: h.endpoint, spaceID: "sp_1", query: nil)
        #expect(convs.first?.id == "conv_r1")
        let newConv = try await h.client.createNativeConversation(
            endpoint: h.endpoint,
            request: NativeCreateConversationRequest(spaceID: "sp_1", title: "新建对话")
        )
        #expect(newConv.id == "conv_r2")
        let msgs = try await h.client.listNativeMessages(endpoint: h.endpoint, conversationID: "conv_r2", limit: 20, before: nil)
        #expect(msgs.first?.conversationID == "conv_r2")
        #expect(try await h.client.stopNativeConversation(endpoint: h.endpoint, conversationID: "conv_r2") == true)

        // Verify capability request headers & space_id query param
        let capsReq = try #require(captured.withLock { $0.first { $0.url.path == "/api/v1/capabilities" } })
        #expect(capsReq.header("X-Client-Platform") == "ios")
        #expect(capsReq.header("X-Client-Version") == FDBVersion.current)
        #expect(capsReq.header("Authorization") == "Bearer fdb_rust_tok")
        #expect(capsReq.url.query?.contains("space_id=sp_1") == true)
    }

    @Test("P1-I1 regression: all 3 auth flows match live fdbased DTOs (email/token login, token pair-redeem, oidc start+callback)")
    func liveFDBasedThreeAuthFlowsParity() async throws {
        let loginPayload = OSAllocatedUnfairLock<String>(initialState: "")
        let h = Self.makeHarness { req in
            switch (req.method, req.url.path) {
            case ("POST", "/api/v1/auth/login"):
                loginPayload.withLock { $0 = req.bodyString }
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "token": "fdb_live_pw_token_001",
                      "expires_at": "2027-01-02T00:00:00Z",
                      "user": {
                        "id": "u-1",
                        "org_id": "org-1",
                        "email": "alice@example.com",
                        "display_name": "Alice",
                        "role": "owner",
                        "status": "active",
                        "avatar_color": "#2563EB",
                        "created_at": "2026-01-01T00:00:00Z"
                      },
                      "org": {
                        "id": "org-1",
                        "slug": "acme",
                        "name": "Acme",
                        "brand_json": {},
                        "created_at": "2026-01-01T00:00:00Z"
                      }
                    }
                    """
                )
            case ("POST", "/api/v1/auth/pair-codes/redeem"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "token": "fdb_live_pair_token_002",
                      "expires_at": "2027-01-03T00:00:00Z",
                      "user": {
                        "id": "u-2",
                        "org_id": "org-1",
                        "email": "bob@example.com",
                        "display_name": "Bob",
                        "role": "member",
                        "status": "active",
                        "avatar_color": "#10B981",
                        "created_at": "2026-01-01T00:00:00Z"
                      },
                      "org": {
                        "id": "org-1",
                        "slug": "acme",
                        "name": "Acme",
                        "brand_json": {},
                        "created_at": "2026-01-01T00:00:00Z"
                      }
                    }
                    """
                )
            case ("POST", "/api/v1/auth/oidc/okta/start"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: #"{"authorization_url":"https://idp.example.com/auth?state=s99","state":"s99"}"#
                )
            case ("POST", "/api/v1/auth/oidc/okta/callback"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "token": "fdb_live_oidc_token_003",
                      "expires_at": "2027-01-04T00:00:00Z",
                      "user": {
                        "id": "u-3",
                        "org_id": "org-1",
                        "email": "carol@example.com",
                        "display_name": "Carol",
                        "role": "member",
                        "status": "active",
                        "avatar_color": "#6366F1",
                        "created_at": "2026-01-01T00:00:00Z"
                      },
                      "org": {
                        "id": "org-1",
                        "slug": "acme",
                        "name": "Acme",
                        "brand_json": {},
                        "created_at": "2026-01-01T00:00:00Z"
                      }
                    }
                    """
                )
            default:
                return StubHTTPResponse(statusCode: 404)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        // 1. Password login sends "email" (not "username") and decodes "token"
        let pwRes = try await h.client.login(
            endpoint: h.endpoint,
            request: LoginRequest(email: "alice@example.com", password: "pw")
        )
        let sentLoginBody = loginPayload.withLock { $0 }
        #expect(sentLoginBody.contains("\"email\":\"alice@example.com\""))
        #expect(!sentLoginBody.contains("\"username\":"))
        #expect(pwRes.desktopToken == "fdb_live_pw_token_001")
        #expect(pwRes.token == "fdb_live_pw_token_001")
        #expect(pwRes.user?.username == "alice@example.com")

        // 2. Pair-code redeem decodes "token" & "expires_at" without requiring "desktop_token"
        let pairRes = try await h.client.redeemPairCode(
            baseURL: h.baseURL,
            request: PairCodeRedeemRequest(code: "fdb_pc_demo", deviceID: "dev1", deviceName: "iPhone")
        )
        #expect(pairRes.result.desktopToken == "fdb_live_pair_token_002")
        #expect(pairRes.result.token == "fdb_live_pair_token_002")
        #expect(pairRes.result.desktopTokenExpiresAt == "2027-01-03T00:00:00Z")
        #expect(pairRes.result.user.username == "bob@example.com")

        // 3. OIDC start + callback decodes "token"
        let startRes = try await h.client.startOIDCLogin(
            baseURL: h.baseURL,
            providerSlug: "okta",
            request: OIDCStartRequest(redirectURI: "fdb://auth/callback")
        )
        #expect(startRes.state == "s99")
        let oidcRes = try await h.client.completeOIDCCallback(
            baseURL: h.baseURL,
            providerSlug: "okta",
            request: OIDCCallbackRequest(code: "auth_code_1", state: "s99")
        )
        #expect(oidcRes.desktopToken == "fdb_live_oidc_token_003")
        #expect(oidcRes.user?.username == "carol@example.com")
    }

    @Test("Workspace target_uri extracts backing KB document IDs across page, file, and kb/doc formats without 404ing on workspace node UUIDs")
    func workspaceTargetURIExtractsBackingDocumentIDsAcrossFormats() async throws {
        let spaceID = "11111111-1111-4111-8111-111111111111"
        let pageNodeID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        let fileNodeID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        let kbDocNodeID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        let pageDocID = "22222222-2222-4222-8222-222222222222"
        let fileDocID = "33333333-3333-4333-8333-333333333333"
        let kbDocID = "44444444-4444-4444-8444-444444444444"

        let requestedPaths = OSAllocatedUnfairLock<[String]>(initialState: [])
        let pdfBytes = Data("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n".utf8)

        let h = Self.makeHarness { req in
            requestedPaths.withLock { $0.append(req.url.path) }
            switch (req.method, req.url.path) {
            case ("GET", "/api/v1/spaces/\(spaceID)/workspace/nodes"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {
                      "nodes": [
                        {
                          "id": "\(pageNodeID)",
                          "parent_id": null,
                          "position": 100.0,
                          "provider_plugin": "core.workspace",
                          "node_kind": "page",
                          "target_uri": "fdb://\(spaceID)/page/\(pageDocID)",
                          "title_cache": "Product Spec",
                          "is_pinned": false,
                          "archived_at": null
                        },
                        {
                          "id": "\(fileNodeID)",
                          "parent_id": null,
                          "position": 200.0,
                          "provider_plugin": "core.workspace",
                          "node_kind": "file",
                          "target_uri": "fdb://\(spaceID)/file/\(fileDocID)",
                          "title_cache": "Launch Deck.pdf",
                          "is_pinned": false,
                          "archived_at": null
                        },
                        {
                          "id": "\(kbDocNodeID)",
                          "parent_id": null,
                          "position": 300.0,
                          "provider_plugin": "core.kb",
                          "node_kind": "page",
                          "target_uri": "fdb://\(spaceID)/kb/doc/\(kbDocID)",
                          "title_cache": "Legacy KB Doc",
                          "is_pinned": true,
                          "archived_at": null
                        }
                      ]
                    }
                    """
                )
            case ("GET", "/api/v1/kb/documents/\(pageDocID)"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {"id":"\(pageDocID)","title":"Product Spec","content_md":"# Spec","mime_type":"text/markdown","size_bytes":6}
                    """
                )
            case ("GET", "/api/v1/kb/documents/\(kbDocID)"):
                return StubHTTPResponse(
                    statusCode: 200,
                    json: """
                    {"id":"\(kbDocID)","title":"Legacy KB Doc","content_md":"# Legacy","mime_type":"text/markdown","size_bytes":8}
                    """
                )
            case ("GET", "/api/v1/kb/documents/\(fileDocID)/download"):
                return StubHTTPResponse(
                    statusCode: 200,
                    headers: ["Content-Type": "application/pdf", "ETag": "\"pdf-1\""],
                    body: pdfBytes
                )
            default:
                return StubHTTPResponse(statusCode: 404, json: #"{"status":404,"code":"not_found"}"#)
            }
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        let rootNodes = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: nil)
        #expect(rootNodes.count == 3)
        // Pinned node sorted first
        #expect(rootNodes[0].workspaceNodeID == kbDocNodeID)
        #expect(rootNodes[0].isPinned == true)
        #expect(rootNodes[0].path == kbDocID)
        #expect(rootNodes[0].resolvedKBDocumentID == kbDocID)

        let pageNode = try #require(rootNodes.first(where: { $0.workspaceNodeID == pageNodeID }))
        #expect(pageNode.kind == .file)
        #expect(pageNode.path == pageDocID)
        #expect(pageNode.path != pageNodeID)
        #expect(pageNode.backingDocumentID == pageDocID)

        let fileNode = try #require(rootNodes.first(where: { $0.workspaceNodeID == fileNodeID }))
        #expect(fileNode.kind == .file)
        #expect(fileNode.path == fileDocID)
        #expect(fileNode.path != fileNodeID)
        #expect(fileNode.backingDocumentID == fileDocID)

        let pageContent = try await h.client.fetchSpaceFile(endpoint: h.endpoint, spaceSlug: spaceID, path: pageNode.path)
        #expect(pageContent.content == "# Spec")

        let kbDocContent = try await h.client.fetchSpaceFile(endpoint: h.endpoint, spaceSlug: spaceID, path: rootNodes[0].path)
        #expect(kbDocContent.content == "# Legacy")

        // Direct target_uri passed to downloadSpaceFile also resolves to the real document_id
        let downloaded = try await h.client.downloadSpaceFile(
            endpoint: h.endpoint,
            spaceSlug: spaceID,
            path: "fdb://\(spaceID)/file/\(fileDocID)"
        )
        #expect(downloaded.data == pdfBytes)

        // Verify ZERO requests used any workspace_nodes.id UUID
        let recorded = requestedPaths.withLock { $0 }
        #expect(!recorded.contains("/api/v1/kb/documents/\(pageNodeID)"))
        #expect(!recorded.contains("/api/v1/kb/documents/\(fileNodeID)"))
        #expect(!recorded.contains("/api/v1/kb/documents/\(kbDocNodeID)"))
        #expect(recorded.contains("/api/v1/kb/documents/\(pageDocID)"))
        #expect(recorded.contains("/api/v1/kb/documents/\(kbDocID)"))
        #expect(recorded.contains("/api/v1/kb/documents/\(fileDocID)/download"))

        // Verify non-KB target_uris are rejected client-side without issuing doomed 404 requests
        let countBeforeBlocked = requestedPaths.withLock { $0.count }
        for nonKBURI in [
            "fdb://\(spaceID)/memory-projection/memory/MEMORY.md",
            "fdb://\(spaceID)/table/tbl-roadmap",
            "fdb://\(spaceID)/page/..",
            "https://evil.example.com/page/\(pageDocID)",
        ] {
            #expect(WorkspaceTargetURI.extractKBDocumentID(from: nonKBURI) == nil)
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.fetchSpaceFile(endpoint: h.endpoint, spaceSlug: spaceID, path: nonKBURI)
            }
            await #expect(throws: FDBAppError.self) {
                _ = try await h.client.downloadSpaceFile(endpoint: h.endpoint, spaceSlug: spaceID, path: nonKBURI)
            }
        }
        #expect(requestedPaths.withLock { $0.count } == countBeforeBlocked)
    }

    @Test("Workspace flat node list filters client-side by parent_id, excludes archived nodes, and handles virtual memory projections")
    func workspaceTreeClientSideHierarchyAndVirtualMemoryProjection() async throws {
        let spaceID = "sp-flat-1"
        let folderID = "node-folder-1"
        let emptyFolderID = "node-folder-empty"
        let parentPageID = "node-page-parent"
        let parentPageDocID = "doc-parent-1"
        let childPageID = "node-page-child"
        let childPageDocID = "doc-child-1"
        let tableNodeID = "node-table-1"
        let memRootID = "node-mem-root"
        let memHotID = "node-mem-hot"
        let memTopicsID = "node-mem-topics"
        let memColdID = "node-mem-cold"
        let archivedNodeID = "node-archived-1"

        // Simulate live backend behavior: ALWAYS returns the full flat list regardless of parent_id query param.
        let flatPayload = """
        {
          "nodes": [
            {
              "id": "\(folderID)",
              "parent_id": null,
              "position": 100.0,
              "provider_plugin": "core.workspace",
              "node_kind": "folder",
              "target_uri": "fdb://\(spaceID)/folder/\(folderID)",
              "title_cache": "Architecture",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(emptyFolderID)",
              "parent_id": null,
              "position": 150.0,
              "provider_plugin": "core.workspace",
              "node_kind": "folder",
              "target_uri": "fdb://\(spaceID)/folder/\(emptyFolderID)",
              "title_cache": "Empty Folder",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(parentPageID)",
              "parent_id": "\(folderID)",
              "position": 200.0,
              "provider_plugin": "core.workspace",
              "node_kind": "page",
              "target_uri": "fdb://\(spaceID)/page/\(parentPageDocID)",
              "title_cache": "System Overview",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(childPageID)",
              "parent_id": "\(parentPageID)",
              "position": 100.0,
              "provider_plugin": "core.workspace",
              "node_kind": "page",
              "target_uri": "fdb://\(spaceID)/page/\(childPageDocID)",
              "title_cache": "Sub Spec",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(tableNodeID)",
              "parent_id": "\(parentPageID)",
              "position": 200.0,
              "provider_plugin": "core.tables",
              "node_kind": "table",
              "target_uri": "fdb://\(spaceID)/table/tbl-roadmap",
              "title_cache": "Q1 Roadmap",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(memRootID)",
              "parent_id": null,
              "position": 1000.0,
              "provider_plugin": "core.workspace",
              "node_kind": "memory_projection_folder",
              "target_uri": "fdb://\(spaceID)/memory-projection/memory",
              "title_cache": "memory",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(memHotID)",
              "parent_id": "\(memRootID)",
              "position": 1100.0,
              "provider_plugin": "core.workspace",
              "node_kind": "memory_projection_file",
              "target_uri": "fdb://\(spaceID)/memory-projection/memory/MEMORY.md",
              "title_cache": "MEMORY.md",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(memTopicsID)",
              "parent_id": "\(memRootID)",
              "position": 1200.0,
              "provider_plugin": "core.workspace",
              "node_kind": "memory_projection_folder",
              "target_uri": "fdb://\(spaceID)/memory-projection/memory/topics",
              "title_cache": "topics",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(memColdID)",
              "parent_id": "\(memTopicsID)",
              "position": 1300.0,
              "provider_plugin": "core.workspace",
              "node_kind": "memory_projection_file",
              "target_uri": "fdb://\(spaceID)/memory-projection/memory/topics/arch.md",
              "title_cache": "arch.md",
              "is_pinned": false,
              "archived_at": null
            },
            {
              "id": "\(archivedNodeID)",
              "parent_id": null,
              "position": 50.0,
              "provider_plugin": "core.workspace",
              "node_kind": "page",
              "target_uri": "fdb://\(spaceID)/page/doc-archived",
              "title_cache": "Deleted Page",
              "is_pinned": true,
              "archived_at": "2026-04-01T00:00:00Z"
            }
          ]
        }
        """

        let h = Self.makeHarness { req in
            if req.method == "GET", req.url.path == "/api/v1/spaces/\(spaceID)/workspace/nodes" {
                return StubHTTPResponse(statusCode: 200, json: flatPayload)
            }
            return StubHTTPResponse(statusCode: 404)
        }
        defer { StubURLProtocol.unregister(host: h.host) }

        // 1. Root level: only active root nodes (archived node excluded, children excluded)
        let root = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: nil)
        #expect(root.map(\.workspaceNodeID) == [folderID, emptyFolderID, memRootID])
        #expect(!root.contains(where: { $0.workspaceNodeID == archivedNodeID }))
        #expect(root[2].kind == .directory)
        #expect(root[2].workspaceNodeKind == .memoryProjectionFolder)
        #expect(root[2].isVirtualMemoryProjection == true)
        #expect(root[2].resolvedKBDocumentID == nil)

        // 2. Drill into empty folder -> empty array (not all root nodes)
        let emptyChildren = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: emptyFolderID)
        #expect(emptyChildren.isEmpty)

        // 3. Drill into Architecture folder -> parentPage is navigable directory AND retains backingDocumentID!
        let folderChildren = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: folderID)
        #expect(folderChildren.count == 1)
        let parentPage = try #require(folderChildren.first)
        #expect(parentPage.workspaceNodeID == parentPageID)
        #expect(parentPage.kind == .directory)
        #expect(parentPage.path == parentPageID)
        #expect(parentPage.hasChildren == true)
        #expect(parentPage.workspaceNodeKind == .page)
        #expect(parentPage.backingDocumentID == parentPageDocID)
        #expect(parentPage.resolvedKBDocumentID == parentPageDocID)

        // 4. Drill into parentPage -> leaf child page (with real doc_id) + table node (no KB doc ID)
        let nestedChildren = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: parentPage.path)
        #expect(nestedChildren.count == 2)
        let childPage = try #require(nestedChildren.first(where: { $0.workspaceNodeID == childPageID }))
        #expect(childPage.kind == .file)
        #expect(childPage.path == childPageDocID)
        #expect(childPage.resolvedKBDocumentID == childPageDocID)

        let tableNode = try #require(nestedChildren.first(where: { $0.workspaceNodeID == tableNodeID }))
        #expect(tableNode.kind == .file)
        #expect(tableNode.workspaceNodeKind == .table)
        #expect(tableNode.resolvedKBDocumentID == nil)
        #expect(WorkspaceTargetURI.extractTableID(from: tableNode.targetURI) == "tbl-roadmap")

        // 5. Drill into virtual memory projection folder -> MEMORY.md + topics/ -> arch.md
        let memChildren = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: memRootID)
        #expect(memChildren.map(\.name) == ["MEMORY.md", "topics"])
        #expect(memChildren[0].kind == .file)
        #expect(memChildren[0].workspaceNodeKind == .memoryProjectionFile)
        #expect(memChildren[0].resolvedKBDocumentID == nil)
        #expect(memChildren[1].kind == .directory)
        #expect(memChildren[1].workspaceNodeKind == .memoryProjectionFolder)

        let topicChildren = try await h.client.fetchSpaceTree(endpoint: h.endpoint, spaceSlug: spaceID, path: memChildren[1].path)
        #expect(topicChildren.count == 1)
        #expect(topicChildren[0].name == "arch.md")
        #expect(topicChildren[0].workspaceNodeKind == .memoryProjectionFile)
        #expect(topicChildren[0].resolvedKBDocumentID == nil)
    }
}
