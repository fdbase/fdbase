import FDBVoiceCapture
import Foundation
import Testing

@Suite("SpeechDictationAndScript")
struct SpeechDictationAndScriptTests {
    @Test("SpeechScript normalizes CJK-Latin spacing, whole-hour times, and Traditional-to-Simplified phrases")
    func speechScriptNormalization() {
        let raw = "請在3:00前確認FDBase伺服器軟體設定"
        let normalized = SpeechScript.normalize(raw, localeIdentifier: "zh-Hans-CN")
        #expect(normalized.contains("3 点") || normalized.contains("3点"))
        #expect(normalized.contains("FDBase"))
        #expect(normalized.contains("服务器"))
        #expect(normalized.contains("软件"))
        #expect(normalized.contains("设置"))
    }

    @Test("SpeechScript prefers Locale.preferredLanguages over unsupported locales")
    func preferredLocaleSelection() {
        let supported = [Locale(identifier: "en-US"), Locale(identifier: "zh-Hans-CN")]
        let chosen = SpeechScript.selectPreferredLocale(
            preferredLanguages: ["fr-FR", "zh-Hans-SG", "en-US"],
            supportedLocales: supported
        )
        #expect(chosen?.identifier == "zh-Hans-CN")
    }

    @Test("DictatedText preserves concurrent manual typing, supports X undo, and rejects stale generations")
    func dictatedTextConcurrentEditUndoAndGeneration() {
        var buffer = DictatedText(initialText: "标题：")
        let gen1 = buffer.begin(currentText: buffer.composedText)
        #expect(gen1 == 1)
        let applied1 = buffer.applyWords("讨论需求", generation: gen1)
        #expect(applied1)
        #expect(buffer.composedText == "标题：讨论需求")

        // Concurrent manual typing at tail
        buffer.applyManualEdit("标题：讨论需求（待确认）")
        #expect(buffer.head == "标题：")
        #expect(buffer.words == "讨论需求")
        #expect(buffer.tail == "（待确认）")

        // Subsequent partial recognition updates only `words`
        let applied2 = buffer.applyWords("讨论发布需求", generation: gen1)
        #expect(applied2)
        #expect(buffer.composedText == "标题：讨论发布需求（待确认）")

        // X discard restores head + tail and bumps generation
        let restored = buffer.discardDictation()
        #expect(restored == "标题：（待确认）")
        #expect(!buffer.isActive)

        // Late callback from gen1 is strictly ignored
        let appliedLate = buffer.applyWords("幽灵尾字", generation: gen1)
        #expect(!appliedLate)
        #expect(buffer.composedText == "标题：（待确认）")
    }

    @Test("SpeechAnalyzerTranscriber starts and stops cleanly in non-interactive test host")
    func speechAnalyzerTranscriberLifecycle() async {
        let transcriber = SpeechAnalyzerTranscriber(explicitLocaleIdentifier: "zh-Hans-CN")
        await transcriber.startTranscribing(sampleRate: 16_000) { _ in }
        await transcriber.appendAudioSamples([Float](repeating: 0.01, count: 160), sampleRate: 16_000)
        await transcriber.stopTranscribing()
        #expect(transcriber.currentBackend() == .unavailable)
    }
}
