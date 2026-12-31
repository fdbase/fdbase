import Foundation
import Synchronization

/// Lock-free Single-Producer Single-Consumer (SPSC) float PCM ring buffer designed for
/// CoreAudio `AVAudioNodeTapBlock` callbacks.
///
/// Realtime audio-thread invariants:
/// - Preallocates a power-of-two contiguous `Float` buffer once at initialization.
/// - Zero heap allocations, zero locks/mutexes, zero Objective-C message sends, and
///   zero Swift concurrency suspension/actor hops inside `write` or `writeMonoMix`.
// safety-audit: Lock-free SPSC ring buffer synchronized via acquire/release Atomic<UInt64> read/write indices over preallocated storage.
public final class SPSCAudioRingBuffer: @unchecked Sendable {
    public let capacity: Int

    private let mask: UInt64
    private let storage: UnsafeMutablePointer<Float>
    private let writeIndex = Atomic<UInt64>(0)
    private let readIndex = Atomic<UInt64>(0)
    private let droppedSamples = Atomic<UInt64>(0)

    public init(minimumCapacity: Int = 65_536) {
        let clamped = max(256, minimumCapacity)
        var pow2 = 256
        while pow2 < clamped && pow2 < (1 << 24) {
            pow2 <<= 1
        }
        self.capacity = pow2
        self.mask = UInt64(pow2 - 1)
        self.storage = UnsafeMutablePointer<Float>.allocate(capacity: pow2)
        self.storage.initialize(repeating: 0.0, count: pow2)
    }

    deinit {
        storage.deinitialize(count: capacity)
        storage.deallocate()
    }

    /// Number of mono samples currently readable by the consumer.
    public var availableToRead: Int {
        let w = writeIndex.load(ordering: .acquiring)
        let r = readIndex.load(ordering: .acquiring)
        return w >= r ? Int(min(UInt64(capacity), w - r)) : 0
    }

    /// Total number of producer samples dropped due to ring overflow.
    public var droppedSampleCount: UInt64 {
        droppedSamples.load(ordering: .relaxed)
    }

    /// Resets read/write cursors when starting or stopping capture (must not race with active IO).
    public func reset() {
        readIndex.store(0, ordering: .releasing)
        writeIndex.store(0, ordering: .releasing)
        droppedSamples.store(0, ordering: .relaxed)
    }

    /// Producer: writes up to `count` mono samples without blocking. Returns actual count written.
    @discardableResult
    public func write(_ source: UnsafePointer<Float>, count: Int) -> Int {
        guard count > 0 else { return 0 }
        let currentWrite = writeIndex.load(ordering: .relaxed)
        let currentRead = readIndex.load(ordering: .acquiring)
        let used = currentWrite - currentRead
        let freeSpace = UInt64(capacity) > used ? Int(UInt64(capacity) - used) : 0

        let toWrite = min(count, freeSpace)
        if toWrite < count {
            _ = droppedSamples.wrappingAdd(UInt64(count - toWrite), ordering: .relaxed)
        }
        guard toWrite > 0 else { return 0 }

        let firstOffset = Int(currentWrite & mask)
        let firstChunk = min(toWrite, capacity - firstOffset)
        storage.advanced(by: firstOffset).update(from: source, count: firstChunk)

        let secondChunk = toWrite - firstChunk
        if secondChunk > 0 {
            storage.update(from: source.advanced(by: firstChunk), count: secondChunk)
        }

        writeIndex.store(currentWrite &+ UInt64(toWrite), ordering: .releasing)
        return toWrite
    }

    /// Convenience producer wrapper for `[Float]` slices in tests and software pipelines.
    @discardableResult
    public func write(_ samples: [Float]) -> Int {
        guard !samples.isEmpty else { return 0 }
        return samples.withUnsafeBufferPointer { buffer in
            guard let base = buffer.baseAddress else { return 0 }
            return write(base, count: buffer.count)
        }
    }

    /// Producer: downmixes non-interleaved CoreAudio `floatChannelData` channels directly into
    /// the ring buffer on the realtime tap thread without allocating any intermediate array.
    @discardableResult
    public func writeNonInterleavedMonoMix(
        channels: UnsafePointer<UnsafeMutablePointer<Float>>,
        channelCount: Int,
        frameCount: Int
    ) -> Int {
        guard channelCount > 0, frameCount > 0 else { return 0 }
        if channelCount == 1 {
            return write(UnsafePointer(channels[0]), count: frameCount)
        }

        let currentWrite = writeIndex.load(ordering: .relaxed)
        let currentRead = readIndex.load(ordering: .acquiring)
        let used = currentWrite - currentRead
        let freeSpace = UInt64(capacity) > used ? Int(UInt64(capacity) - used) : 0

        let toWrite = min(frameCount, freeSpace)
        if toWrite < frameCount {
            _ = droppedSamples.wrappingAdd(UInt64(frameCount - toWrite), ordering: .relaxed)
        }
        guard toWrite > 0 else { return 0 }

        let invChannels = 1.0 / Float(channelCount)
        for frame in 0..<toWrite {
            var sum: Float = 0.0
            for ch in 0..<channelCount {
                let sample = channels[ch][frame]
                if sample.isFinite {
                    sum += sample
                }
            }
            let destOffset = Int((currentWrite &+ UInt64(frame)) & mask)
            storage[destOffset] = sum * invChannels
        }

        writeIndex.store(currentWrite &+ UInt64(toWrite), ordering: .releasing)
        return toWrite
    }

    /// Consumer: drains up to `maxCount` samples into a newly returned `[Float]` on a non-realtime worker task.
    public func read(maxCount: Int) -> [Float] {
        guard maxCount > 0 else { return [] }
        let currentRead = readIndex.load(ordering: .relaxed)
        let currentWrite = writeIndex.load(ordering: .acquiring)
        let available = currentWrite >= currentRead ? Int(min(UInt64(capacity), currentWrite - currentRead)) : 0
        let toRead = min(maxCount, available)
        guard toRead > 0 else { return [] }

        var output = [Float](repeating: 0.0, count: toRead)
        output.withUnsafeMutableBufferPointer { destBuf in
            guard let dest = destBuf.baseAddress else { return }
            let firstOffset = Int(currentRead & mask)
            let firstChunk = min(toRead, capacity - firstOffset)
            dest.update(from: storage.advanced(by: firstOffset), count: firstChunk)

            let secondChunk = toRead - firstChunk
            if secondChunk > 0 {
                dest.advanced(by: firstChunk).update(from: storage, count: secondChunk)
            }
        }

        readIndex.store(currentRead &+ UInt64(toRead), ordering: .releasing)
        return output
    }
}
