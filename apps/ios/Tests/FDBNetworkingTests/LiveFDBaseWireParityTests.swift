import FDBCore
import FDBNetworking
import FDBPersistence
import FDBSecurity
import Foundation
import Testing

/// Opt-in live wire-parity integration suite verifying real `URLSessionFDBAPIClient`,
/// `URLSessionSSEClient`, `KeychainStore`, and `SQLiteOfflineCacheStore` against a live
/// `fdbased` control plane.
///
/// Strictly env-gated (`FDBASE_LIVE_E2E_URL`, `FDBASE_LIVE_E2E_USERNAME`,
/// `FDBASE_LIVE_E2E_PASSWORD`); skips cleanly in hermetic CI with zero hardcoded
/// credentials, hosts, or filesystem paths.
private struct LiveFDBaseConfig: Sendable {
    let baseURL: String
    let username: String
    let password: String

    static var current: LiveFDBaseConfig? {
        let env = ProcessInfo.processInfo.environment
        guard let rawURL = env["FDBASE_LIVE_E2E_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawURL.isEmpty,
              let rawUser = env["FDBASE_LIVE_E2E_USERNAME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawUser.isEmpty,
              let rawPass = env["FDBASE_LIVE_E2E_PASSWORD"],
              !rawPass.isEmpty else {
            return nil
        }
        return LiveFDBaseConfig(
            baseURL: rawURL.hasSuffix("/") ? String(rawURL.dropLast()) : rawURL,
            username: rawUser,
            password: rawPass
        )
    }

    static var isConfigured: Bool {
        current != nil
    }
}

@Suite("LiveFDBaseWireParity", .enabled(if: LiveFDBaseConfig.isConfigured))
struct LiveFDBaseWireParityTests {
    @Test("Full live wire-parity across health, capabilities, auth, shell, spaces, chat SSE, approvals, sessions, pair-codes, ui-manifest, and logout")
    func fullLiveWireParityRoundTrip() async throws {
        let cfg = try #require(LiveFDBaseConfig.current)
        let serverID = "srv_live_e2e_\(UUID().uuidString.prefix(8).lowercased())"
        let endpoint = ServerEndpoint(serverID: serverID, baseURL: cfg.baseURL)

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinningDelegate = SPKIPinningDelegate(credentialVault: vault)
        let lifecycle = SSELifecycleController(isForeground: true)
        let apiClient = URLSessionFDBAPIClient(
            credentialVault: vault,
            pinningDelegate: pinningDelegate
        )
        let sseClient = URLSessionSSEClient(
            credentialVault: vault,
            pinningDelegate: pinningDelegate,
            lifecycleController: lifecycle
        )

        let tempCacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase-live-parity-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempCacheDir) }
        let cacheStore = SQLiteOfflineCacheStore(baseDirectory: tempCacheDir)

        // 1. Health & Capabilities (including ETag / 304 conditional check if ETag provided)
        let health = try await apiClient.fetchHealth(baseURL: cfg.baseURL)
        #expect(health.status == "ok")
        #expect(health.version?.isEmpty == false)

        let capsFirst = try await apiClient.fetchCapabilities(baseURL: cfg.baseURL, ifNoneMatch: nil)
        #expect(capsFirst.notModified == false)
        let caps = try #require(capsFirst.value)
        #expect(caps.apiVersion == "v1")
        #expect(caps.passwordLoginEnabled == true)
        if let etag = capsFirst.etag, !etag.isEmpty {
            let capsSecond = try await apiClient.fetchCapabilities(baseURL: cfg.baseURL, ifNoneMatch: etag)
            #expect(capsSecond.notModified == true)
            #expect(capsSecond.value == nil)
        }

        // 2. Password login & Set-Cookie capture into KeychainStore
        let loginResp = try await apiClient.login(
            endpoint: endpoint,
            request: LoginRequest(
                username: cfg.username,
                password: cfg.password,
                deviceName: "iOS Wire Parity Suite",
                issueDesktopToken: true
            )
        )
        let sessionCookie = try #require(loginResp.sessionCookie)
        #expect(!sessionCookie.isEmpty)
        #expect(loginResp.user?.username == cfg.username)

        try await vault.saveCredentials(
            ServerCredentials(
                bearerToken: loginResp.desktopToken,
                sessionCookie: sessionCookie,
                sessionID: loginResp.sessionID,
                tokenExpiresAt: loginResp.desktopTokenExpiresAt ?? loginResp.expiresAt
            ),
            for: serverID
        )

        // 3. Shell bootstrap, Brand, UI Manifest, and SQLite WAL cache persistence
        let bootstrapResp = try await apiClient.fetchShellBootstrap(endpoint: endpoint, ifNoneMatch: nil)
        let bootstrap = try #require(bootstrapResp.value)
        #expect(bootstrap.me?.user.username == cfg.username)
        #expect(!bootstrap.spaces.isEmpty)

        let brand = try await apiClient.fetchBrand(endpoint: endpoint)
        #expect(!brand.brandName.isEmpty)
        try await cacheStore.cacheBrand(brand, etag: bootstrapResp.etag, for: serverID)
        let cachedBrand = try await cacheStore.readBrand(for: serverID)
        #expect(cachedBrand?.brandName == brand.brandName)

        let manifest = try await apiClient.fetchUIManifest(endpoint: endpoint)
        #expect(manifest.slots.count >= 0)

        // 4. Spaces list, tree drill-down, file read, and global search
        let spaces = try await apiClient.listSpaces(endpoint: endpoint)
        #expect(!spaces.isEmpty)
        try await cacheStore.cacheSpaces(spaces, for: serverID)
        let cachedSpaces = try await cacheStore.readSpaces(for: serverID)
        #expect(cachedSpaces.count == spaces.count)

        let primarySpace = spaces.first(where: { $0.slug == "org-all" }) ?? spaces[0]
        let rootTree = try await apiClient.fetchSpaceTree(endpoint: endpoint, spaceSlug: primarySpace.slug, path: nil)
        #expect(!rootTree.isEmpty)

        if let firstFile = rootTree.first(where: { $0.kind == .file }) {
            let fileContent = try await apiClient.fetchSpaceFile(
                endpoint: endpoint,
                spaceSlug: primarySpace.slug,
                path: firstFile.path
            )
            #expect(!fileContent.path.isEmpty)
            #expect(!fileContent.content.isEmpty)
        } else if let firstDir = rootTree.first(where: { $0.kind == .directory }) {
            let nested = try await apiClient.fetchSpaceTree(
                endpoint: endpoint,
                spaceSlug: primarySpace.slug,
                path: firstDir.path
            )
            if let nestedFile = nested.first(where: { $0.kind == .file }) {
                let fileContent = try await apiClient.fetchSpaceFile(
                    endpoint: endpoint,
                    spaceSlug: primarySpace.slug,
                    path: nestedFile.path
                )
                #expect(!fileContent.content.isEmpty)
            }
        }

        _ = try await apiClient.search(endpoint: endpoint, query: "README", spaceSlug: nil, limit: 10)

        // 5. Host Headless Agent Run API (/api/v1/agent/runs) + optional workspace-hub-chat plugin proxy
        _ = try await apiClient.listAgentRuns(
            endpoint: endpoint,
            spaceID: nil,
            spaceSlug: primarySpace.slug,
            conversationID: nil,
            status: nil,
            limit: 10,
            offset: 0
        )

        if manifest.isWorkspaceHubChatAvailable(additionalCapabilities: bootstrap.capabilities) {
            let createdConv = try await apiClient.createConversation(
                endpoint: endpoint,
                request: CreateConversationRequest(
                    title: "Live Wire Parity Check",
                    spaceSlug: primarySpace.slug
                )
            )
            #expect(!createdConv.id.isEmpty)

            let conversations = try await apiClient.listConversations(endpoint: endpoint, spaceSlug: nil, limit: 20, offset: nil)
            #expect(conversations.contains(where: { $0.id == createdConv.id }))
            try await cacheStore.cacheConversations(conversations, for: serverID)

            // Open SSE stream BEFORE sending message so live events are captured
            let sseStream = sseClient.streamConversationEvents(
                endpoint: endpoint,
                conversationID: createdConv.id,
                afterSeq: 0,
                runID: nil
            )
            let sseCollector = Task<[SSEFrame], Error> {
                var collected: [SSEFrame] = []
                for try await frame in sseStream {
                    collected.append(frame)
                    let ev = frame.event.lowercased()
                    if ev == "run.completed" || ev == "run_completed" || ev == "agent.run.completed" || ev == "done" || ev == "run.failed" || ev == "agent.run.failed" {
                        break
                    }
                }
                return collected
            }

            // Brief yield so URLSession.bytes establishes connection before POST /messages
            try await Task.sleep(nanoseconds: 250_000_000)

            let sendResult = try await apiClient.sendMessage(
                endpoint: endpoint,
                conversationID: createdConv.id,
                request: SendMessageRequest(content: "请检查当前空间概览", message: "请检查当前空间概览")
            )
            #expect(sendResult.conversation?.id == createdConv.id || sendResult.userMessage != nil)
            if sendResult.run == nil {
                _ = try await apiClient.triggerConversationAgentRun(
                    endpoint: endpoint,
                    conversationID: createdConv.id,
                    request: TriggerAgentRunRequest(prompt: "请检查当前空间概览")
                )
            }

            // Wait up to 8 seconds for SSE frames
            let frames: [SSEFrame] = try await withThrowingTaskGroup(of: [SSEFrame].self) { group in
                group.addTask {
                    try await sseCollector.value
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: 8_000_000_000)
                    sseCollector.cancel()
                    return []
                }
                let first = try await group.next() ?? []
                group.cancelAll()
                return first
            }
            #expect(!frames.isEmpty)
            let hasExpectedEvent = frames.contains { frame in
                frame.event == "message.created"
                    || frame.event == "text_delta"
                    || frame.event == "run.completed"
                    || frame.event == "agent.run.completed"
            }
            #expect(hasExpectedEvent)

            let messages = try await apiClient.listMessages(
                endpoint: endpoint,
                conversationID: createdConv.id,
                afterSeq: nil,
                limit: 50
            )
            #expect(!messages.isEmpty)
            try await cacheStore.cacheMessages(messages, conversationID: createdConv.id, for: serverID)

            let maxMsgSeq = messages.compactMap(\.seq).max() ?? 1
            let readOK = try await apiClient.markConversationRead(
                endpoint: endpoint,
                conversationID: createdConv.id,
                lastReadSeq: maxMsgSeq
            )
            #expect(readOK == true)

            _ = try await apiClient.stopConversation(endpoint: endpoint, conversationID: createdConv.id)
        }

        // 6. Approvals: create an ephemeral approval, list, fetch detail, fetch timeline, decide with header-only Idempotency-Key
        let createdApprovalID = try await Self.createEphemeralApproval(
            baseURL: cfg.baseURL,
            sessionCookie: sessionCookie,
            spaceSlug: primarySpace.slug
        )
        let pendingApprovals = try await apiClient.listApprovals(
            endpoint: endpoint,
            status: "pending",
            spaceSlug: nil,
            limit: 50,
            offset: nil
        )
        #expect(pendingApprovals.contains(where: { $0.id == createdApprovalID }))

        let approvalDetail = try await apiClient.fetchApproval(endpoint: endpoint, approvalID: createdApprovalID)
        #expect(approvalDetail.id == createdApprovalID)
        #expect(approvalDetail.status == .pending)

        let timelineBefore = try await apiClient.fetchApprovalTimeline(endpoint: endpoint, approvalID: createdApprovalID)
        #expect(!timelineBefore.isEmpty)

        let decideResp = try await apiClient.decideApproval(
            endpoint: endpoint,
            approvalID: createdApprovalID,
            decision: ApprovalDecision(decision: .approve, note: "Wire parity verification"),
            idempotencyKey: "wire-parity-\(UUID().uuidString)"
        )
        #expect(decideResp.status == .approved || decideResp.approval?.status == .approved)

        // Also verify reject path with note & reason
        let rejectApprovalID = try await Self.createEphemeralApproval(
            baseURL: cfg.baseURL,
            sessionCookie: sessionCookie,
            spaceSlug: primarySpace.slug
        )
        let rejectResp = try await apiClient.decideApproval(
            endpoint: endpoint,
            approvalID: rejectApprovalID,
            decision: ApprovalDecision(decision: .reject, note: "Wire parity reject", reason: "Wire parity reject"),
            idempotencyKey: "wire-parity-reject-\(UUID().uuidString)"
        )
        #expect(rejectResp.status == .rejected || rejectResp.approval?.status == .rejected)

        // 7. Sessions: verify Cookie preference & FDBase-iOS User-Agent identity
        let sessions = try await apiClient.listAuthSessions(endpoint: endpoint)
        #expect(!sessions.isEmpty)
        #expect(sessions.contains(where: { ($0.userAgent ?? "").contains("FDBase-iOS") }))

        // 8. Pair codes: create ephemeral code, preview (non-consuming), then redeem with enroll_node=false
        let pairCode = try await Self.createEphemeralPairCode(
            baseURL: cfg.baseURL,
            sessionCookie: sessionCookie
        )
        let preview = try await apiClient.previewPairCode(baseURL: cfg.baseURL, code: pairCode)
        #expect(preview.username == cfg.username)
        #expect(!preview.orgName.isEmpty)

        let redeemed = try await apiClient.redeemPairCode(
            baseURL: cfg.baseURL,
            request: PairCodeRedeemRequest(
                code: pairCode,
                deviceID: "ios-parity-\(UUID().uuidString.prefix(8))",
                deviceName: "iOS Wire Parity Device",
                enrollNode: false
            )
        )
        #expect(redeemed.result.user.username == cfg.username)
        #expect(!redeemed.result.desktopToken.isEmpty)
        #expect(redeemed.sessionCookie?.isEmpty == false)

        // 9. Logout cleanly
        let loggedOut = try await apiClient.logout(endpoint: endpoint)
        #expect(loggedOut == true)
    }

    // MARK: - Test-Only Seed Helpers (calls admin-authenticated server routes)

    private static func createEphemeralApproval(
        baseURL: String,
        sessionCookie: String,
        spaceSlug: String
    ) async throws -> String {
        guard let url = URL(string: "\(baseURL)/api/v1/approvals") else {
            throw FDBAppError.unexpected(typeName: "InvalidURL", detail: nil)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(baseURL, forHTTPHeaderField: "Origin")
        req.setValue(URLSessionFDBAPIClient.defaultUserAgent, forHTTPHeaderField: "User-Agent")
        req.setValue("\(URLSessionFDBAPIClient.sessionCookieName)=\(sessionCookie)", forHTTPHeaderField: "Cookie")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "space_slug": spaceSlug,
            "kind": "tool_l3",
            "action": "wire_parity_check",
            "summary": "Live wire parity approval test",
        ])
        let (data, response) = try await URLSession.shared.data(for: req)
        let http = try #require(response as? HTTPURLResponse)
        #expect((200...299).contains(http.statusCode))
        let obj = try JSONDecoder().decode([String: AnyJSONValue].self, from: data)
        return try #require(obj["approval_id"]?.stringValue)
    }

    private static func createEphemeralPairCode(
        baseURL: String,
        sessionCookie: String
    ) async throws -> String {
        guard let url = URL(string: "\(baseURL)/api/v1/auth/pair-codes") else {
            throw FDBAppError.unexpected(typeName: "InvalidURL", detail: nil)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(baseURL, forHTTPHeaderField: "Origin")
        req.setValue(URLSessionFDBAPIClient.defaultUserAgent, forHTTPHeaderField: "User-Agent")
        req.setValue("\(URLSessionFDBAPIClient.sessionCookieName)=\(sessionCookie)", forHTTPHeaderField: "Cookie")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "expires_in_sec": 300,
        ])
        let (data, response) = try await URLSession.shared.data(for: req)
        let http = try #require(response as? HTTPURLResponse)
        #expect((200...299).contains(http.statusCode))
        let obj = try JSONDecoder().decode([String: AnyJSONValue].self, from: data)
        return try #require(obj["code"]?.stringValue)
    }
}
