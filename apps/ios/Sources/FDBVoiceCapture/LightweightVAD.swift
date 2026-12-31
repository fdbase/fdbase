import Foundation
#if canImport(Accelerate)
import Accelerate
#endif

/// Per-frame output from the zero-dependency pure-Swift energy/RMS VAD.
public struct VADFrameResult: Sendable, Equatable, Hashable {
    public let isSpeech: Bool
    public let rms: Double
    public let dbfs: Double
    public let zeroCrossingRate: Double
    public let noiseFloorRMS: Double

    public init(
        isSpeech: Bool,
        rms: Double,
        dbfs: Double,
        zeroCrossingRate: Double,
        noiseFloorRMS: Double
    ) {
        self.isSpeech = isSpeech
        self.rms = rms
        self.dbfs = dbfs
        self.zeroCrossingRate = zeroCrossingRate
        self.noiseFloorRMS = noiseFloorRMS
    }
}

/// Configuration for ``LightweightVAD``.
public struct LightweightVADConfig: Sendable, Equatable, Hashable {
    /// Minimum absolute RMS energy to consider a frame active speech (default ~ -38 dBFS).
    public let minimumSpeechRMS: Double
    /// Multiplier above adaptive noise floor required for speech onset.
    public let noiseFloorMultiplier: Double
    /// Maximum zero-crossing rate for voiced speech (filters high-frequency hiss/static).
    public let maxSpeechZeroCrossingRate: Double
    /// Consecutive speech frames needed before transitioning from silence to speech.
    public let onsetFrames: Int
    /// Hangover frames kept active after energy drops to avoid clipping word tails.
    public let hangoverFrames: Int
    /// Exponential moving average smoothing factor for background noise floor tracking.
    public let noiseFloorAlpha: Double

    public init(
        minimumSpeechRMS: Double = 0.012,
        noiseFloorMultiplier: Double = 2.2,
        maxSpeechZeroCrossingRate: Double = 0.45,
        onsetFrames: Int = 1,
        hangoverFrames: Int = 3,
        noiseFloorAlpha: Double = 0.08
    ) {
        self.minimumSpeechRMS = max(0.0001, minimumSpeechRMS)
        self.noiseFloorMultiplier = max(1.0, noiseFloorMultiplier)
        self.maxSpeechZeroCrossingRate = min(1.0, max(0.05, maxSpeechZeroCrossingRate))
        self.onsetFrames = max(1, onsetFrames)
        self.hangoverFrames = max(0, hangoverFrames)
        self.noiseFloorAlpha = min(0.5, max(0.005, noiseFloorAlpha))
    }
}

/// Pure-Swift lightweight silence & speech activity detector (zero ORT / zero ML weights).
public struct LightweightVAD: Sendable {
    public let config: LightweightVADConfig

    private var noiseFloorRMS: Double
    private var consecutiveSpeechFrames: Int = 0
    private var remainingHangoverFrames: Int = 0
    private var activeSpeech: Bool = false

    public init(config: LightweightVADConfig = LightweightVADConfig()) {
        self.config = config
        self.noiseFloorRMS = config.minimumSpeechRMS * 0.5
    }

    public mutating func reset() {
        noiseFloorRMS = config.minimumSpeechRMS * 0.5
        consecutiveSpeechFrames = 0
        remainingHangoverFrames = 0
        activeSpeech = false
    }

    /// Evaluates one frame of mono float PCM samples and updates adaptive noise floor + hangover state.
    public mutating func processFrame(_ samples: [Float]) -> VADFrameResult {
        guard !samples.isEmpty else {
            return VADFrameResult(
                isSpeech: false,
                rms: 0.0,
                dbfs: -120.0,
                zeroCrossingRate: 0.0,
                noiseFloorRMS: noiseFloorRMS
            )
        }

        let sumSquares = Self.computeSanitizedSumSquares(samples)
        var zeroCrossings: Int = 0
        var previous: Double = 0.0
        var hasPrevious = false

        for sample in samples {
            let v = sample.isFinite ? Double(sample) : 0.0
            if hasPrevious {
                if (previous >= 0.0 && v < 0.0) || (previous < 0.0 && v >= 0.0) {
                    zeroCrossings += 1
                }
            }
            previous = v
            hasPrevious = true
        }

        let rms = Foundation.sqrt(sumSquares / Double(samples.count))
        let dbfs = rms > 1e-6 ? max(-120.0, 20.0 * Foundation.log10(rms)) : -120.0
        let zcr = samples.count > 1 ? Double(zeroCrossings) / Double(samples.count - 1) : 0.0

        let dynamicThreshold = max(config.minimumSpeechRMS, noiseFloorRMS * config.noiseFloorMultiplier)
        let rawVoiceDetected = rms >= dynamicThreshold && zcr <= config.maxSpeechZeroCrossingRate

        if rawVoiceDetected {
            consecutiveSpeechFrames += 1
            if consecutiveSpeechFrames >= config.onsetFrames {
                activeSpeech = true
                remainingHangoverFrames = config.hangoverFrames
            }
        } else {
            consecutiveSpeechFrames = 0
            // Slowly adapt noise floor only during non-speech frames.
            noiseFloorRMS = (1.0 - config.noiseFloorAlpha) * noiseFloorRMS + config.noiseFloorAlpha * rms
            if activeSpeech {
                if remainingHangoverFrames > 0 {
                    remainingHangoverFrames -= 1
                } else {
                    activeSpeech = false
                }
            }
        }

        return VADFrameResult(
            isSpeech: activeSpeech,
            rms: rms,
            dbfs: dbfs,
            zeroCrossingRate: zcr,
            noiseFloorRMS: noiseFloorRMS
        )
    }

    /// Stateless convenience check for a single buffer.
    public static func speechRatio(
        in samples: [Float],
        frameSize: Int = 320,
        config: LightweightVADConfig = LightweightVADConfig()
    ) -> Double {
        guard !samples.isEmpty else { return 0.0 }
        let stride = max(1, frameSize)
        var vad = LightweightVAD(config: config)
        var totalFrames = 0
        var speechFrames = 0
        var index = 0
        while index < samples.count {
            let end = min(index + stride, samples.count)
            let frame = Array(samples[index..<end])
            let result = vad.processFrame(frame)
            totalFrames += 1
            if result.isSpeech {
                speechFrames += 1
            }
            index = end
        }
        guard totalFrames > 0 else { return 0.0 }
        return Double(speechFrames) / Double(totalFrames)
    }

    static func computeSanitizedSumSquares(_ samples: [Float]) -> Double {
        guard !samples.isEmpty else { return 0.0 }
        #if canImport(Accelerate)
        if samples.count >= 16 {
            var doubles = [Double](repeating: 0.0, count: samples.count)
            var vdspSum: Double = .nan
            samples.withUnsafeBufferPointer { src in
                guard let srcBase = src.baseAddress else { return }
                doubles.withUnsafeMutableBufferPointer { dst in
                    guard let dstBase = dst.baseAddress else { return }
                    vDSP_vspdp(srcBase, 1, dstBase, 1, vDSP_Length(samples.count))
                    var acc: Double = 0.0
                    vDSP_svesqD(dstBase, 1, &acc, vDSP_Length(samples.count))
                    vdspSum = acc
                }
            }
            if vdspSum.isFinite {
                return vdspSum
            }
        }
        #endif
        var fallback: Double = 0.0
        for sample in samples where sample.isFinite {
            let d = Double(sample)
            fallback += d * d
        }
        return fallback
    }
}
