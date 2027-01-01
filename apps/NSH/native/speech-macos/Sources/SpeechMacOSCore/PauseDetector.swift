import Foundation

/// Adaptive noise-floor pause detector operating strictly on sample-clock duration (16 kHz default).
/// Combines relative RMS energy against an adapting floor/peak envelope with transcript delta timing.
public struct PauseDetector: Sendable {
    public enum Event: Sendable, Equatable {
        case speech
        case silence
        case pauseBoundary
    }

    public let sampleRate: Double
    public let minPauseSeconds: Double
    public let floorMargin: Float
    public let dynamicRangeRatio: Float

    private var noiseFloor: Float = 0.01
    private var peakLevel: Float = 0.05
    private var hasSeenSpeech: Bool = false
    private var sampleClockSeconds: Double = 0
    private var lastSpeechSampleTime: Double = 0
    private var lastTextChangeSampleTime: Double = 0
    private var lastObservedText: String = ""
    private var pauseEmittedForCurrentUtterance: Bool = false

    public init(
        sampleRate: Double = 16_000,
        minPauseSeconds: Double = 0.85,
        floorMargin: Float = 0.12,
        dynamicRangeRatio: Float = 0.40
    ) {
        self.sampleRate = max(8_000, sampleRate)
        self.minPauseSeconds = max(0.2, minPauseSeconds)
        self.floorMargin = max(0.01, floorMargin)
        self.dynamicRangeRatio = min(0.9, max(0.1, dynamicRangeRatio))
    }

    public var elapsedSampleSeconds: Double {
        sampleClockSeconds
    }

    public var currentThreshold: Float {
        let relativeMargin = noiseFloor + floorMargin
        let dynamicThreshold = noiseFloor + max(0, peakLevel - noiseFloor) * dynamicRangeRatio
        return max(relativeMargin, dynamicThreshold)
    }

    public mutating func reset() {
        noiseFloor = 0.01
        peakLevel = 0.05
        hasSeenSpeech = false
        sampleClockSeconds = 0
        lastSpeechSampleTime = 0
        lastTextChangeSampleTime = 0
        lastObservedText = ""
        pauseEmittedForCurrentUtterance = false
    }

    /// Updates the text-delta track using the current sample clock (never wall-clock time).
    public mutating func observeTranscript(_ text: String) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean != lastObservedText {
            lastObservedText = clean
            lastTextChangeSampleTime = sampleClockSeconds
            if !clean.isEmpty {
                hasSeenSpeech = true
                pauseEmittedForCurrentUtterance = false
            }
        }
    }

    /// Processes a mono PCM float frame and returns whether speech, silence, or a pause boundary occurred.
    public mutating func process(samples: [Float]) -> Event {
        guard !samples.isEmpty else { return .silence }
        let frameDuration = Double(samples.count) / sampleRate
        sampleClockSeconds += frameDuration

        let rms = Self.computeRMS(samples)
        let threshold = currentThreshold

        if rms >= threshold {
            peakLevel = max(rms, peakLevel * 0.96 + rms * 0.04)
            hasSeenSpeech = true
            lastSpeechSampleTime = sampleClockSeconds
            pauseEmittedForCurrentUtterance = false
            return .speech
        }

        // Adapt noise floor smoothly during non-speech frames.
        noiseFloor = noiseFloor * 0.92 + rms * 0.08
        peakLevel = max(noiseFloor + 0.02, peakLevel * 0.995)

        guard hasSeenSpeech, !pauseEmittedForCurrentUtterance else {
            return .silence
        }

        let audioSilence = sampleClockSeconds - lastSpeechSampleTime
        let textStall = lastObservedText.isEmpty ? audioSilence : (sampleClockSeconds - lastTextChangeSampleTime)
        if audioSilence >= minPauseSeconds && textStall >= minPauseSeconds {
            pauseEmittedForCurrentUtterance = true
            return .pauseBoundary
        }
        return .silence
    }

    public static func computeRMS(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for sample in samples where sample.isFinite {
            let v = Double(sample)
            sumSq += v * v
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }
}
