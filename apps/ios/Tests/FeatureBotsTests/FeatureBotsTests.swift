import FDBCore
import FeatureBots
import Foundation
import Testing

private actor RecordingShareTransport: ShareDirectTransport {
    var sentPayloads: [ShareDirectPayload] = []

    func sendDirect(_ payload: ShareDirectPayload) async throws {
        sentPayloads.append(payload)
    }

    func count() -> Int {
        sentPayloads.count
    }

    func last() -> ShareDirectPayload? {
        sentPayloads.last
    }
}

@Suite("FeatureBots & Share/Widget Isolation Tests")
struct FeatureBotsTests {
    @Test("Filters bots by Needs you and Group chats, and updates 4-tier notification preferences")
    @MainActor
    func filtersBotsAndUpdatesNotificationTiers() {
        let vm = BotsViewModel(bots: [
            BotSummary(
                id: "bot-ops",
                name: "发布守护机器人",
                roleDescription: "监控发布流水线",
                isGroup: false,
                status: .needsYou,
                notificationTier: .needsYou,
                pendingApprovalCount: 2
            ),
            BotSummary(
                id: "group-arch",
                name: "架构协同群",
                roleDescription: "多机器人联合评审",
                isGroup: true,
                memberNames: ["代码审查", "安全审计"],
                status: .running,
                notificationTier: .passive,
                pendingApprovalCount: 0
            ),
            BotSummary(
                id: "bot-digest",
                name: "日报汇总",
                roleDescription: "每日自动整理",
                isGroup: false,
                status: .idle,
                notificationTier: .muted,
                pendingApprovalCount: 0
            ),
        ])

        #expect(vm.needsYouBadgeCount == 2)

        vm.filter = .needsYou
        #expect(vm.filteredBots.map(\.id) == ["bot-ops"])

        vm.filter = .groups
        #expect(vm.filteredBots.map(\.id) == ["group-arch"])

        vm.setNotificationTier(.completed, for: "group-arch")
        let updated = vm.bots.first { $0.id == "group-arch" }
        #expect(updated?.notificationTier == .completed)
        // Changing a non-needsYou bot to .completed must not inflate Needs you badge count
        #expect(vm.needsYouBadgeCount == 2)
    }

    @Test("Resolves inline approval inside Bot thread and clears Needs you state")
    @MainActor
    func resolvesInlineApprovalAndClearsNeedsYou() {
        let approval = BotInlineApproval(
            id: "apr-bot-1",
            title: "执行生产构建",
            summary: "推送 v0.4.2 镜像至灰度集群",
            scopeLabel: "单次授权"
        )
        let bot = BotSummary(
            id: "bot-release",
            name: "发布助手",
            roleDescription: "CI/CD 执行",
            status: .needsYou,
            notificationTier: .needsYou,
            pendingApprovalCount: 1
        )
        let msg = BotMessage(
            botID: bot.id,
            senderName: bot.name,
            isFromUser: false,
            text: "等待你确认发布窗口。",
            approval: approval
        )

        let vm = BotsViewModel(bots: [bot], messagesByBotID: [bot.id: [msg]])
        #expect(vm.needsYouBadgeCount == 1)

        vm.resolveApproval(botID: bot.id, approvalID: approval.id, approve: true)
        #expect(vm.needsYouBadgeCount == 0)
        #expect(vm.bots.first?.status == .running)
        #expect(vm.messagesByBotID[bot.id]?.first?.approval?.state == .approved)
    }

    @Test("Enforces clientNonce idempotency, pasted isolation, and dictation generation guard")
    @MainActor
    func enforcesIdempotencyPastedIsolationAndDictationGeneration() {
        let bot = BotSummary(id: "bot-1", name: "研读助手", roleDescription: "文档问答")
        let vm = BotsViewModel(bots: [bot])

        let first = vm.sendMessage(to: bot.id, text: "请总结这份合同", clientNonce: "nonce-1", isPasted: true)
        let duplicate = vm.sendMessage(to: bot.id, text: "请总结这份合同", clientNonce: "nonce-1", isPasted: true)
        #expect(first == true)
        #expect(duplicate == false)
        #expect(vm.messagesByBotID[bot.id]?.count == 1)
        #expect(vm.messagesByBotID[bot.id]?.first?.isPastedContext == true)

        let gen1 = vm.beginDictation()
        vm.applyDictationResult("临时听写", generation: gen1, isFinal: false)
        #expect(vm.composerText == "临时听写")
        vm.cancelDictation()
        // Cancelling dictation restores pre-dictation draft and ignores late callbacks
        #expect(vm.composerText.isEmpty)
        vm.applyDictationResult("过期语音文本", generation: gen1, isFinal: true)
        #expect(vm.composerText.isEmpty)

        vm.composerText = "请处理："
        let gen2 = vm.beginDictation()
        vm.applyDictationResult("最新语音指令", generation: gen2, isFinal: true)
        #expect(vm.composerText == "请处理：最新语音指令")
        #expect(vm.dictationPhase == .idle)
    }

    @Test("Decodes BotTaskLiveActivityState from remote APNs enum updates without leaking content")
    func decodesBotTaskLiveActivityRemoteAPNsEnum() throws {
        let json = Data("""
        {
          "botName": "发布守护机器人",
          "phase": "needs_you",
          "completedSteps": 2,
          "totalSteps": 4,
          "updatedAt": 1735689600
        }
        """.utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let state = try decoder.decode(BotTaskLiveActivityState.self, from: json)
        #expect(state.botName == "发布守护机器人")
        #expect(state.phase == .needsYou)
        #expect(state.phase.displayLabel == "需要你确认")
        #expect(state.phase.isTerminal == false)
        #expect(state.completedSteps == 2)
        #expect(state.totalSteps == 4)
        #expect(BotTaskActivityPhase.completed.isTerminal == true)
        #expect(BotTaskActivityPhase.failed.isTerminal == true)
    }

    @Test("Share engine caps Recent targets at 3, enforces clientNonce idempotency, and uses .mappedIfSafe with bounded chunks")
    func shareEngineRecentCapIdempotencyAndMappedIfSafe() async throws {
        let transport = RecordingShareTransport()
        let engine = BotShareEngine(transport: transport)

        // Create a temporary 2MB file to verify bounded-chunk .mappedIfSafe hashing (< 80MB ceiling)
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("c15-share-\(UUID().uuidString).pdf")
        let sampleChunk = Data(repeating: 0x25, count: 512 * 1024)
        var combined = Data()
        for _ in 0..<4 {
            combined.append(sampleChunk)
        }
        try combined.write(to: tempURL)
        defer { try? FileManager.default.removeItem(at: tempURL) }

        let digest = try BotShareEngine.inspectFileMappedIfSafe(at: tempURL, chunkBytes: 256 * 1024)
        #expect(digest.byteCount == 2 * 1024 * 1024)
        #expect(digest.peakChunkBytes == 256 * 1024)
        #expect(digest.peakChunkBytes < 80 * 1024 * 1024)
        #expect(digest.sha256Hex.count == 64)

        let targets = [
            ShareTargetRef(id: "b1", displayName: "Bot 1"),
            ShareTargetRef(id: "b2", displayName: "Bot 2"),
            ShareTargetRef(id: "b3", displayName: "Bot 3"),
            ShareTargetRef(id: "b4", displayName: "Bot 4"),
        ]

        for (index, target) in targets.enumerated() {
            try await engine.submitDirect(
                serverID: "srv-1",
                target: target,
                text: "分享内容 \(index)",
                attachmentURL: index == 0 ? tempURL : nil,
                clientNonce: "share-nonce-\(index)",
                isPasted: true
            )
        }

        // Duplicate nonce must throw
        await #expect(throws: BotShareEngineError.duplicateClientNonce("share-nonce-0")) {
            _ = try await engine.submitDirect(
                serverID: "srv-1",
                target: targets[0],
                text: "重复提交",
                clientNonce: "share-nonce-0",
                isPasted: true
            )
        }

        let recent = await engine.currentRecentTargets()
        #expect(recent.count == 3)
        #expect(recent.map(\.id) == ["b4", "b3", "b2"])
        #expect(await transport.count() == 4)
        #expect(await transport.last()?.isPasted == true)
    }

    @Test("Switching server clears widget snapshot within 1s to prevent cross-server bleed")
    func serverSwitchClearsWidgetSnapshotWithinOneSecond() async {
        let coordinator = WidgetSnapshotCoordinator()
        await coordinator.publish(
            BotWidgetSnapshot(serverID: "srv-alpha", needsYouCount: 3, urgentBotName: "发布助手")
        )
        #expect(await coordinator.snapshot()?.serverID == "srv-alpha")

        let elapsed = await coordinator.handleServerSwitch(to: "srv-beta")
        #expect(elapsed < 1.0)
        #expect(await coordinator.snapshot() == nil)
    }
}
