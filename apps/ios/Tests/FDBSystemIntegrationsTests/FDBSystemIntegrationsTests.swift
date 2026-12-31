import FDBCore
import FDBSystemIntegrations
import Foundation
import Testing
#if canImport(AppIntents)
import AppIntents
#endif

@Suite("FDBSystemIntegrations — App Intents, CoreSpotlight Isolation & Zero-Leak Live Activities")
struct FDBSystemIntegrationsTests {
    @Test("FDBSystemDeepLinkBridge parses fdb://voice/start, validates space slugs, queues cold-start routes, and streams live")
    func systemDeepLinkBridgeQueueAndStream() async throws {
        let bridge = FDBSystemDeepLinkBridge()

        #expect(FDBSystemDeepLinkBridge.parseSystemURI("fdb://voice/start") == .startVoiceCapture)
        #expect(FDBSystemDeepLinkBridge.parseSystemURI("FDB://VOICE/START/") == .startVoiceCapture)
        #expect(FDBSystemDeepLinkBridge.parseSystemURI("fdb://approvals") == .deepLink(.approvals, quickAskPrompt: nil))
        #expect(
            FDBSystemDeepLinkBridge.parseSystemURI("fdb://hub", quickAskPrompt: "  帮我汇总今日进展  ")
                == .deepLink(.hub, quickAskPrompt: "帮我汇总今日进展")
        )

        // Path traversal / control characters in space slug must be rejected
        #expect(FDBSystemDeepLinkBridge.spaceURI(slug: "../admin") == nil)
        #expect(FDBSystemDeepLinkBridge.spaceURI(slug: "a/b") == nil)
        #expect(FDBSystemDeepLinkBridge.spaceURI(slug: "engineering") == "fdb://spaces/engineering")

        // Cold-start queue before observer attaches
        #expect(bridge.dispatch(uri: "fdb://voice/start") == true)
        #expect(bridge.dispatch(uri: "fdb://spaces/engineering") == true)
        #expect(bridge.dispatch(uri: "https://evil.example.com") == false)

        let stream = bridge.routesStream()
        var iterator = stream.makeAsyncIterator()
        let first = await iterator.next()
        let second = await iterator.next()
        #expect(first == .startVoiceCapture)
        #expect(second == .deepLink(.spaceDetail(slug: "engineering"), quickAskPrompt: nil))

        // Live dispatch while observer is active
        #expect(bridge.dispatch(uri: "fdb://approvals") == true)
        let third = await iterator.next()
        #expect(third == .deepLink(.approvals, quickAskPrompt: nil))
        bridge.reset()
    }

    #if canImport(AppIntents)
    @Test("iOS 18 AppIntent perform() actions route canonical fdb:// URIs through FDBSystemDeepLinkBridge")
    func appIntentsPerformRouting() async throws {
        FDBSystemDeepLinkBridge.shared.reset()
        defer { FDBSystemDeepLinkBridge.shared.reset() }

        _ = try await StartMeetingCaptureIntent().perform()
        _ = try await OpenPendingApprovalsIntent().perform()
        _ = try await QuickAskFDBaseIntent(prompt: "检查部署状态").perform()
        _ = try await OpenWorkspaceSpaceIntent(spaceSlug: "platform-team").perform()
        // Malicious slug falls back safely to fdb://spaces
        _ = try await OpenWorkspaceSpaceIntent(spaceSlug: "../etc/passwd").perform()

        let drained = FDBSystemDeepLinkBridge.shared.drainPendingRoutes()
        #expect(drained.count == 5)
        #expect(drained[0] == .startVoiceCapture)
        #expect(drained[1] == .deepLink(.approvals, quickAskPrompt: nil))
        #expect(drained[2] == .deepLink(.hub, quickAskPrompt: "检查部署状态"))
        #expect(drained[3] == .deepLink(.spaceDetail(slug: "platform-team"), quickAskPrompt: nil))
        #expect(drained[4] == .deepLink(.spaces, quickAskPrompt: nil))
    }
    #endif

    @Test("CoreSpotlight indexer isolates domains per serverID, redacts accidental secrets, resolves NSUserActivity, and purges atomically")
    func spotlightPerServerIsolationRedactionAndUserActivity() async throws {
        let indexer = InMemorySpotlightIndexer()

        try await indexer.indexWorkspaceContent(
            serverID: "srv_alpha",
            workspaceName: "星核研发空间",
            conversations: [
                ConversationSummary(
                    id: "conv_101",
                    title: "架构评审 Bearer fdb_accidental_token_999999999",
                    lastMessagePreview: "这段敏感正文绝不能进入 Spotlight 索引"
                ),
            ],
            spaces: [
                SpaceSummary(id: "sp_1", slug: "engineering", name: "工程空间"),
            ]
        )
        try await indexer.indexWorkspaceContent(
            serverID: "srv_beta",
            workspaceName: "合作伙伴空间",
            conversations: [
                ConversationSummary(id: "conv_202", title: "季度计划"),
            ],
            spaces: []
        )

        let alphaRecords = await indexer.records(forServerID: "srv_alpha")
        #expect(alphaRecords.count == 2)
        #expect(alphaRecords.allSatisfy { $0.domainIdentifier == "com.fdbase.ios.server.srv_alpha" })

        // Verify zero message body leakage and automatic secret redaction in title
        let encodedBlob = try String(decoding: JSONEncoder().encode(alphaRecords), as: UTF8.self)
        #expect(!encodedBlob.contains("这段敏感正文绝不能进入"))
        #expect(!encodedBlob.contains("fdb_accidental_token_999999999"))

        // Verify NSUserActivity -> FDBSpotlightSelection resolution for both Conversation and Space
        let convRecord = try #require(alphaRecords.first(where: { $0.kind == .conversation }))
        let convActivity = NSUserActivity(activityType: FDBSpotlightCodec.searchableActivityType)
        convActivity.userInfo = [FDBSpotlightCodec.searchableIdentifierUserInfoKey: convRecord.uniqueIdentifier]
        let resolvedConv = FDBSpotlightCodec.resolveSelection(from: convActivity)
        #expect(resolvedConv == FDBSpotlightSelection(serverID: "srv_alpha", deepLink: .chat(conversationID: "conv_101")))

        let spaceRecord = try #require(alphaRecords.first(where: { $0.kind == .space }))
        let spaceActivity = NSUserActivity(activityType: FDBSpotlightCodec.searchableActivityType)
        spaceActivity.userInfo = [FDBSpotlightCodec.searchableIdentifierUserInfoKey: spaceRecord.uniqueIdentifier]
        let resolvedSpace = FDBSpotlightCodec.resolveSelection(from: spaceActivity)
        #expect(resolvedSpace == FDBSpotlightSelection(serverID: "srv_alpha", deepLink: .spaceDetail(slug: "engineering")))

        // Atomic per-server purge wipes srv_alpha while keeping srv_beta untouched
        try await indexer.purgeServer(serverID: "srv_alpha")
        #expect(await indexer.records(forServerID: "srv_alpha").isEmpty)
        #expect(await indexer.records(forServerID: "srv_beta").count == 1)
        #expect(await indexer.purgedDomains() == ["com.fdbase.ios.server.srv_alpha"])
    }

    @Test("LiveActivity contracts enforce zero-leak payloads and clean start/update/end lifecycle")
    func liveActivityZeroLeakLifecycle() async throws {
        let controller = MockLiveActivityController()

        let voiceState = FDBVoiceCaptureLiveState(
            workspaceName: "星核演示空间",
            durationSeconds: 42,
            isVoiceDetected: true,
            pendingUploadCount: 1,
            isInterrupted: false
        )
        let voiceJSON = try String(decoding: JSONEncoder().encode(voiceState), as: UTF8.self)
        #expect(!voiceJSON.contains("transcript"))
        #expect(voiceJSON.contains("durationSeconds"))

        await controller.syncVoiceCaptureActivity(
            serverID: "srv_1",
            workspaceName: "星核演示空间",
            state: voiceState
        )
        #expect(await controller.activeVoiceState(for: "srv_1")?.durationSeconds == 42)

        let approvalState = FDBApprovalCountdownLiveState(
            workspaceName: "星核演示空间",
            pendingCount: 3,
            highestRiskTier: .high,
            nearestExpiryEpochSeconds: 1_800_000_000
        )
        let approvalJSON = try String(decoding: JSONEncoder().encode(approvalState), as: UTF8.self)
        #expect(!approvalJSON.contains("payload"))
        #expect(!approvalJSON.contains("parameters"))

        await controller.syncApprovalCountdownActivity(
            serverID: "srv_1",
            workspaceName: "星核演示空间",
            state: approvalState
        )
        #expect(await controller.activeApprovalState(for: "srv_1")?.pendingCount == 3)

        // Pending count dropping to 0 ends approval activity automatically
        await controller.syncApprovalCountdownActivity(
            serverID: "srv_1",
            workspaceName: "星核演示空间",
            state: FDBApprovalCountdownLiveState(workspaceName: "星核演示空间", pendingCount: 0)
        )
        #expect(await controller.activeApprovalState(for: "srv_1") == nil)

        // Logout / session expiry ends all remaining activities for srv_1
        await controller.endAllActivities(forServerID: "srv_1")
        #expect(await controller.activeVoiceState(for: "srv_1") == nil)
    }
}
