import Foundation
import SpeechMacOSCore
import Testing

@Suite("SpeechMacOSCore")
struct SpeechMacOSCoreTests {
    @Test("SpeechScript normalizes CJK-Latin spacing, times, and Traditional-to-Simplified phrases")
    func speechScriptNormalization() {
        let input = "請在3:00前把FDBase的伺服器軟體設定好"
        let normalized = SpeechScript.normalize(input, localeIdentifier: "zh-Hans-CN")
        #expect(normalized.contains("3 点") || normalized.contains("3点"))
        #expect(normalized.contains("FDBase"))
        #expect(normalized.contains("服务器"))
        #expect(normalized.contains("软件"))
        #expect(normalized.contains("设置"))
        #expect(normalized.contains("前把 FDBase 的"))
    }

    @Test("SpeechLocaleSelector prefers Locale.preferredLanguages over unsupported entries")
    func localeSelectionPrefersPreferredLanguages() {
        let supported = [Locale(identifier: "en-US"), Locale(identifier: "zh-Hans-CN")]
        let selected = SpeechLocaleSelector.selectLocale(
            preferredLanguages: ["ja-JP", "zh-Hans-SG", "en-US"],
            supportedLocales: supported
        )
        #expect(selected?.identifier == "zh-Hans-CN")
    }

    @Test("PauseDetector uses adaptive noise floor and sample clock to emit pauseBoundary")
    func pauseDetectorSampleClockBoundary() {
        var detector = PauseDetector(sampleRate: 16_000, minPauseSeconds: 0.5)
        let quietFrame = [Float](repeating: 0.005, count: 1_600) // 0.1s
        let speechFrame = [Float](repeating: 0.45, count: 1_600) // 0.1s

        #expect(detector.process(samples: quietFrame) == .silence)
        #expect(detector.process(samples: speechFrame) == .speech)
        detector.observeTranscript("hello world")

        var sawBoundary = false
        for _ in 0..<8 {
            if detector.process(samples: quietFrame) == .pauseBoundary {
                sawBoundary = true
                break
            }
        }
        #expect(sawBoundary)
        #expect(detector.elapsedSampleSeconds >= 0.6)
    }

    @Test("Protocol encodes and decodes JSONL command and event payloads")
    func protocolRoundTrip() throws {
        let cmd = SpeechHelperCommand(cmd: "start", generation: 7, locale: "zh-Hans")
        let encoded = try JSONEncoder().encode(cmd)
        let decoded = try JSONDecoder().decode(SpeechHelperCommand.self, from: encoded)
        #expect(decoded == cmd)

        let ev = SpeechHelperEvent(type: "partial", generation: 7, text: "你好 FDBase")
        let line = try #require(ev.encodeJSONLine())
        #expect(line.contains("\"type\":\"partial\""))
        #expect(line.contains("\"generation\":7"))
    }
}
