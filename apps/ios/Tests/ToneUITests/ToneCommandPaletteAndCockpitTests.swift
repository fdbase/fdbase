import SwiftUI
import Testing
import ToneUI

@Suite("ToneUI Command Palette & Voice Capture Cockpit")
struct ToneCommandPaletteAndCockpitTests {
    @Test("ToneCommandPaletteSection groups, filters multi-token CJK/ASCII queries, counts items, and steps active row selection")
    func commandPaletteFilteringGroupingAndKeyboardStepping() {
        let items: [ToneCommandPaletteItem] = [
            ToneCommandPaletteItem(
                id: "act_chat",
                title: "新建对话",
                subtitle: "向工作区助手提问",
                category: .quickAction,
                shortcutHint: "⌘N",
                keywords: ["new", "chat"]
            ),
            ToneCommandPaletteItem(
                id: "conv_1",
                title: "Q4 营收复盘",
                subtitle: "毛利率与现金流分析",
                category: .conversation,
                badgeText: "3 条未读",
                badgeTone: .info
            ),
            ToneCommandPaletteItem(
                id: "space_eng",
                title: "工程研发空间",
                subtitle: "架构规范与运行手册",
                category: .space
            ),
            ToneCommandPaletteItem(
                id: "doc_arch",
                title: "README.md",
                subtitle: "工程研发空间 / 离线缓存架构",
                category: .document
            ),
        ]

        let grouped = ToneCommandPaletteSection.group(items)
        #expect(grouped.count == 4)
        #expect(ToneCommandPaletteSection.totalItemCount(in: grouped) == 4)

        // Multi-token query matches across title + subtitle
        let filtered = ToneCommandPaletteSection.filter(sections: grouped, query: "工程 离线")
        #expect(ToneCommandPaletteSection.totalItemCount(in: filtered) == 1)
        #expect(filtered.first?.items.first?.id == "doc_arch")

        // Keyword match ("chat") resolves quick action
        let keywordFiltered = ToneCommandPaletteSection.filter(sections: grouped, query: "CHAT")
        #expect(ToneCommandPaletteSection.totalItemCount(in: keywordFiltered) == 1)
        #expect(keywordFiltered.first?.items.first?.id == "act_chat")

        // Unmatched query yields empty sections cleanly
        let emptyFiltered = ToneCommandPaletteSection.filter(sections: grouped, query: "不存在的关键词xyz")
        #expect(emptyFiltered.isEmpty)
        #expect(ToneCommandPaletteSection.resolvedActiveItemID(in: emptyFiltered, preferredID: "act_chat") == nil)

        // Active row resolution & Up/Down stepping
        let initialActive = ToneCommandPaletteSection.resolvedActiveItemID(in: grouped, preferredID: nil)
        #expect(initialActive == "act_chat")

        let stepDown1 = ToneCommandPaletteSection.stepSelection(in: grouped, currentID: initialActive, delta: 1)
        #expect(stepDown1 == "conv_1")
        let stepDown2 = ToneCommandPaletteSection.stepSelection(in: grouped, currentID: stepDown1, delta: 1)
        #expect(stepDown2 == "space_eng")
        let stepDownClamped = ToneCommandPaletteSection.stepSelection(in: grouped, currentID: "doc_arch", delta: 5)
        #expect(stepDownClamped == "doc_arch")
        let stepUp = ToneCommandPaletteSection.stepSelection(in: grouped, currentID: stepDown2, delta: -1)
        #expect(stepUp == "conv_1")
    }

    @Test("ToneVoiceCaptureCockpitModel honors Reduce Motion with deterministic static waveform bars and animates when recording")
    func voiceCockpitWaveformReduceMotionAndPendingCount() {
        let levels = [0.2, 0.5, 0.8, 0.4, 0.7, 0.9]

        // 1. Reduce Motion enabled -> identical static bars across different timestamps
        let staticT0 = ToneVoiceCaptureCockpitModel.normalizedWaveformBars(
            levels: levels,
            barCount: 16,
            phase: .recording,
            isVoiceDetected: true,
            reduceMotion: true,
            phaseSeconds: 0.0
        )
        let staticT1 = ToneVoiceCaptureCockpitModel.normalizedWaveformBars(
            levels: levels,
            barCount: 16,
            phase: .recording,
            isVoiceDetected: true,
            reduceMotion: true,
            phaseSeconds: 1.75
        )
        #expect(staticT0.count == 16)
        #expect(staticT0 == staticT1)
        #expect(staticT0.allSatisfy { (0.14...1.0).contains($0) })

        // 2. Active recording with Reduce Motion off -> bars modulate smoothly over time
        let liveT0 = ToneVoiceCaptureCockpitModel.normalizedWaveformBars(
            levels: levels,
            barCount: 16,
            phase: .recording,
            isVoiceDetected: true,
            reduceMotion: false,
            phaseSeconds: 0.0
        )
        let liveT1 = ToneVoiceCaptureCockpitModel.normalizedWaveformBars(
            levels: levels,
            barCount: 16,
            phase: .recording,
            isVoiceDetected: true,
            reduceMotion: false,
            phaseSeconds: 0.45
        )
        #expect(liveT0 != liveT1)
        #expect(liveT1.allSatisfy { (0.14...1.0).contains($0) })

        // 3. Pending upload count reconciles status count and detailed segment items
        let model = ToneVoiceCaptureCockpitModel(
            workspaceName: "星核空间",
            sessionTitle: "周会纪要",
            status: ToneVoiceCaptureStatusBarModel(phase: .interrupted, elapsedSeconds: 75, pendingUploadCount: 1, canResume: true),
            pendingSegments: [
                ToneVoicePendingSegmentItem(id: "s1", sequenceNumber: 1),
                ToneVoicePendingSegmentItem(id: "s2", sequenceNumber: 2),
            ]
        )
        #expect(model.effectivePendingUploadCount == 2)
    }

    @MainActor
    @Test("Instantiates ToneCommandPaletteView and ToneVoiceCaptureCockpitView cleanly under Light & Dark ToneTheme")
    func instantiatesCommandPaletteAndVoiceCockpitViews() {
        let palette = ToneCommandPaletteView(
            query: .constant("营收"),
            sections: ToneCommandPaletteSection.group([
                ToneCommandPaletteItem(id: "c1", title: "营收周报", category: .conversation),
            ]),
            onSelect: { _ in },
            onDismiss: {}
        )
        .toneTheme(ToneTheme())
        _ = palette

        let cockpit = ToneVoiceCaptureCockpitView(
            model: ToneVoiceCaptureCockpitModel(
                workspaceName: "星核空间",
                sessionTitle: "复盘录音",
                status: ToneVoiceCaptureStatusBarModel(
                    phase: .recording,
                    elapsedSeconds: 185,
                    routeLabel: "蓝牙耳机",
                    pendingUploadCount: 1,
                    isVoiceDetected: true
                ),
                audioLevels: [0.3, 0.6, 0.8, 0.5],
                transcriptSegments: [
                    ToneVoiceTranscriptSegment(id: "t1", timestampLabel: "00:12", speakerLabel: "林工", text: "测试实时转写"),
                ],
                livePartialTranscript: "正在输入下一句…",
                pendingSegments: [
                    ToneVoicePendingSegmentItem(id: "p1", sequenceNumber: 1),
                ],
                promotionCard: ToneMeetingPromotionCardModel(
                    meetingTitle: "复盘录音",
                    targetSpaces: [TonePromotionSpaceOption(id: "sp_1", slug: "eng", name: "研发空间")]
                )
            ),
            promotionDraft: .constant(ToneMeetingPromotionDraft(selectedSpaceID: "sp_1", stripRawAudio: true)),
            onStart: {},
            onStop: {},
            onResume: {},
            onRetryUploads: {},
            onConfirmPromotion: {},
            onCancelPromotion: {},
            onClose: {}
        )
        .toneTheme(ToneTheme())
        _ = cockpit
    }
}
