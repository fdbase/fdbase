import SwiftUI
import Testing
import ToneUI

@Suite("ToneUI Voice Capture Status Bar & Explicit Promotion Confirmation Card")
struct ToneVoiceCaptureUITests {
    @Test("Formats elapsed time cleanly and exposes semantic phase tones and pending upload badge")
    func statusBarModelFormattingAndSemantics() {
        let idle = ToneVoiceCaptureStatusBarModel(phase: .idle)
        #expect(idle.formattedElapsedTime == "00:00")
        #expect(idle.pendingUploadBadgeText == nil)
        #expect(idle.phase.semanticTone == .neutral)

        let recording = ToneVoiceCaptureStatusBarModel(
            phase: .recording,
            elapsedSeconds: 125,
            routeLabel: "蓝牙耳机",
            pendingUploadCount: 2,
            isVoiceDetected: true
        )
        #expect(recording.formattedElapsedTime == "02:05")
        #expect(recording.pendingUploadBadgeText == "待上传 2 段")
        #expect(recording.phase.semanticTone == .danger)

        let longSession = ToneVoiceCaptureStatusBarModel(phase: .interrupted, elapsedSeconds: 3_725, canResume: true)
        #expect(longSession.formattedElapsedTime == "01:02:05")
        #expect(longSession.phase.semanticTone == .warning)
        #expect(ToneVoiceCapturePhase.reconnecting.semanticTone == .info)
        #expect(ToneVoiceCapturePhase.finalizing.semanticTone == .ai)
    }

    @Test("Resolves liveTranscriptPreview only while actively recording and non-empty")
    func liveTranscriptPreviewResolution() {
        let explicitRecording = ToneVoiceCaptureStatusBarModel(
            phase: .recording,
            elapsedSeconds: 42,
            statusDetail: "fallback detail",
            liveTranscriptPreview: "  正在讨论一季度交付节奏  "
        )
        #expect(explicitRecording.activeLiveTranscriptPreview == "正在讨论一季度交付节奏")

        // Bridge compatibility: statusDetail serves as live transcript preview during active recording
        let bridgeRecording = ToneVoiceCaptureStatusBarModel(
            phase: .recording,
            elapsedSeconds: 42,
            statusDetail: "请确认审批队列状态"
        )
        #expect(bridgeRecording.activeLiveTranscriptPreview == "请确认审批队列状态")

        // Blank transcript suppressed cleanly
        let blankRecording = ToneVoiceCaptureStatusBarModel(
            phase: .recording,
            elapsedSeconds: 10,
            statusDetail: "   ",
            liveTranscriptPreview: "\n"
        )
        #expect(blankRecording.activeLiveTranscriptPreview == nil)

        // Non-recording phases must never display live transcript preview
        for nonRecordingPhase in [ToneVoiceCapturePhase.idle, .interrupted, .reconnecting, .finalizing, .error] {
            let model = ToneVoiceCaptureStatusBarModel(
                phase: nonRecordingPhase,
                statusDetail: "麦克风暂时不可用",
                liveTranscriptPreview: "不应展示的草稿"
            )
            #expect(model.activeLiveTranscriptPreview == nil)
        }
    }

    @Test("Promotion draft requires explicit target space selection before allowing confirmation")
    func promotionDraftExplicitConfirmationGate() {
        var draft = ToneMeetingPromotionDraft()
        #expect(!draft.canConfirm)
        #expect(!draft.stripRawAudio)
        #expect(!draft.redactSpeakers)
        #expect(!draft.includeVoiceprintMatches)

        draft.selectedSpaceID = "   "
        #expect(!draft.canConfirm)

        draft.selectedSpaceID = "sp_team_1"
        draft.stripRawAudio = true
        draft.redactSpeakers = true
        #expect(draft.canConfirm)
    }

    @Test("Instantiates ToneVoiceCaptureStatusBar and ToneMeetingPromotionCard cleanly under ToneTheme")
    @MainActor
    func instantiatesViewsWithoutHardcodedColors() {
        let statusView = ToneVoiceCaptureStatusBar(
            model: ToneVoiceCaptureStatusBarModel(
                phase: .interrupted,
                elapsedSeconds: 95,
                routeLabel: "内置麦克风",
                pendingUploadCount: 3,
                statusDetail: "来电结束后将自动续录",
                canResume: true
            ),
            onStart: {},
            onStop: {},
            onResume: {},
            onRetryUploads: {}
        )
        .toneTheme(ToneTheme())
        _ = statusView

        var draft = ToneMeetingPromotionDraft(selectedSpaceID: "sp_eng", stripRawAudio: true, redactSpeakers: true)
        let binding = Binding(get: { draft }, set: { draft = $0 })
        let promotionView = ToneMeetingPromotionCard(
            model: ToneMeetingPromotionCardModel(
                meetingTitle: "产品评审会",
                sourceSpaceName: "个人空间",
                targetSpaces: [
                    TonePromotionSpaceOption(id: "sp_eng", slug: "engineering", name: "研发团队"),
                    TonePromotionSpaceOption(id: "sp_prod", slug: "product", name: "产品团队"),
                ]
            ),
            draft: binding,
            onConfirm: {},
            onCancel: {}
        )
        .toneTheme(ToneTheme())
        _ = promotionView
    }
}
