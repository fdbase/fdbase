import Foundation
#if canImport(Accelerate)
import Accelerate
#endif

/// Pure-Swift cross-platform 32-bin RMS energy envelope fingerprint (`env32:v1`)
/// matching FDBase Go (`fdbase`), `ext-webhook-ingest` Go (`fdbase-plugins`),
/// and `fdbase-android` Kotlin character-for-character.
///
/// Locked specification:
/// - Input: mono `Float` samples `samples[0..<n]`. Non-finite values (`NaN`/`±Inf`)
///   are treated as `0.0`; finite values are NOT clamped so relative peak normalization
///   is scale-invariant.
/// - Empty input (`n == 0`) or `maxRMS <= 0.0` returns `"env32:v1:"` followed by 32 zeros.
/// - For each bin `i` in `0..<32`:
///   - `start = (i * n) / 32`, `end = ((i + 1) * n) / 32`.
///   - If `end <= start` (only when `0 < n < 32`), `rms[i] = abs(sanitized(samples[min(start, n - 1)]))`.
///   - Otherwise `rms[i] = sqrt(sum(s * s) / Double(end - start))` in IEEE-754 `Double` (`Float64`).
/// - Quantization: `bin[i] = min(255, max(0, Int(floor((rms[i] / maxRMS) * 255.0 + 0.5))))`.
public enum AudioFingerprint: Sendable {
    public static let binCount: Int = 32
    public static let prefix: String = "env32:v1:"
    public static let zeroFingerprint: String =
        "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"

    /// Computes canonical `"env32:v1:b0,b1,...,b31"` from mono `Float` samples.
    public static func computeEnv32V1(samples: [Float]) -> String {
        let count = samples.count
        guard count > 0 else {
            return zeroFingerprint
        }

        var rmsValues = [Double](repeating: 0.0, count: binCount)
        var maxRMS: Double = 0.0

        for binIndex in 0..<binCount {
            let start = (binIndex * count) / binCount
            let end = ((binIndex + 1) * count) / binCount

            let rms: Double
            if end <= start {
                let idx = min(start, count - 1)
                let val = sanitizeSample(Double(samples[idx]))
                rms = abs(val)
            } else {
                let sumSquares = Self.sumSquaresSlice(samples, start: start, end: end)
                rms = Foundation.sqrt(sumSquares / Double(end - start))
            }

            rmsValues[binIndex] = rms
            if rms > maxRMS {
                maxRMS = rms
            }
        }

        guard maxRMS > 0.0 else {
            return zeroFingerprint
        }

        var encodedBins: [String] = []
        encodedBins.reserveCapacity(binCount)
        for rms in rmsValues {
            let scaled = (rms / maxRMS) * 255.0
            let quantized = min(255, max(0, Int(Foundation.floor(scaled + 0.5))))
            encodedBins.append(String(quantized))
        }
        return prefix + encodedBins.joined(separator: ",")
    }

    /// Computes canonical `"env32:v1:..."` from mono signed 16-bit PCM samples (`int16 / 32768.0`).
    public static func computeEnv32V1(pcm16Samples: [Int16]) -> String {
        guard !pcm16Samples.isEmpty else {
            return zeroFingerprint
        }
        let floats = pcm16Samples.map { Float(Double($0) / 32768.0) }
        return computeEnv32V1(samples: floats)
    }

    /// Mixes interleaved multi-channel samples down to mono by per-frame average and computes `env32:v1`.
    public static func computeEnv32V1(interleavedSamples: [Float], channelCount: Int) -> String {
        guard channelCount > 1 else {
            return computeEnv32V1(samples: interleavedSamples)
        }
        let frameCount = interleavedSamples.count / channelCount
        guard frameCount > 0 else {
            return zeroFingerprint
        }
        var mono: [Float] = []
        mono.reserveCapacity(frameCount)
        for frame in 0..<frameCount {
            let base = frame * channelCount
            var sum: Double = 0.0
            for ch in 0..<channelCount {
                sum += sanitizeSample(Double(interleavedSamples[base + ch]))
            }
            mono.append(Float(sum / Double(channelCount)))
        }
        return computeEnv32V1(samples: mono)
    }

    /// Parses and validates an `"env32:v1:b0,...,b31"` fingerprint string into 32 integers in `0...255`.
    public static func parseEnv32V1(_ raw: String) -> [Int]? {
        guard raw.hasPrefix(prefix) else {
            return nil
        }
        let payload = raw.dropFirst(prefix.count)
        let parts = payload.split(separator: ",", omittingEmptySubsequences: false)
        guard parts.count == binCount else {
            return nil
        }
        var result: [Int] = []
        result.reserveCapacity(binCount)
        for part in parts {
            guard !part.isEmpty,
                  let value = Int(part),
                  (0...255).contains(value) else {
                return nil
            }
            result.append(value)
        }
        return result
    }

    /// Computes cosine similarity in `[0.0, 1.0]` between two valid `env32:v1` fingerprints.
    /// Returns `nil` if either string is malformed. Returns `0.0` if either vector is all-zero.
    public static func cosineSimilarity(_ lhs: String, _ rhs: String) -> Double? {
        guard let a = parseEnv32V1(lhs), let b = parseEnv32V1(rhs) else {
            return nil
        }
        var dot: Double = 0.0
        var normA: Double = 0.0
        var normB: Double = 0.0
        for i in 0..<binCount {
            let va = Double(a[i])
            let vb = Double(b[i])
            dot += va * vb
            normA += va * va
            normB += vb * vb
        }
        let denom = Foundation.sqrt(normA) * Foundation.sqrt(normB)
        guard denom > 0.0 else {
            return 0.0
        }
        return min(1.0, max(0.0, dot / denom))
    }

    private static func sanitizeSample(_ value: Double) -> Double {
        value.isFinite ? value : 0.0
    }

    private static func sumSquaresSlice(_ samples: [Float], start: Int, end: Int) -> Double {
        let len = end - start
        guard len > 0 else { return 0.0 }
        #if canImport(Accelerate)
        if len >= 16 {
            var doubles = [Double](repeating: 0.0, count: len)
            var vdspSum: Double = .nan
            samples.withUnsafeBufferPointer { src in
                guard let srcBase = src.baseAddress else { return }
                let slicePtr = srcBase.advanced(by: start)
                doubles.withUnsafeMutableBufferPointer { dst in
                    guard let dstBase = dst.baseAddress else { return }
                    vDSP_vspdp(slicePtr, 1, dstBase, 1, vDSP_Length(len))
                    var acc: Double = 0.0
                    vDSP_svesqD(dstBase, 1, &acc, vDSP_Length(len))
                    vdspSum = acc
                }
            }
            if vdspSum.isFinite {
                return vdspSum
            }
        }
        #endif
        var sumSquares: Double = 0.0
        for sampleIndex in start..<end {
            let val = sanitizeSample(Double(samples[sampleIndex]))
            sumSquares += val * val
        }
        return sumSquares
    }
}
