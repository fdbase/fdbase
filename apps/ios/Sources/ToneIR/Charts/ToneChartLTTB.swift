import CoreGraphics
import FDBCore
import Foundation
import os
import SwiftUI

/// High-throughput chart downsampling and domain math for `ToneChartView`.
public enum ToneChartLTTB: Sendable {
    public static let defaultThreshold: Int = 240
    public static let maxCachedSeries: Int = 16

    private struct CacheEntry: Sendable {
        let baseAddress: UInt
        let count: Int
        let threshold: Int
        /// Retained reference guarantees Swift COW cannot mutate or reuse `baseAddress`
        /// while this entry lives in the cache.
        let source: [ToneIRChartPoint]
        let decimated: [ToneIRChartPoint]
    }

    private struct CacheState: Sendable {
        var entries: [CacheEntry] = []
        var hits: Int = 0
        var misses: Int = 0
    }

    private static let cache = OSAllocatedUnfairLock(initialState: CacheState())

    public static var cacheStats: (hits: Int, misses: Int) {
        cache.withLock { ($0.hits, $0.misses) }
    }

    public static func resetCache() {
        cache.withLock { state in
            state.entries.removeAll(keepingCapacity: false)
            state.hits = 0
            state.misses = 0
        }
    }

    /// Memoized `decimate` avoiding repeated O(N) LTTB sweeps across SwiftUI re-renders
    /// when the same immutable `[ToneIRChartPoint]` series buffer is passed again.
    public static func decimateCached(
        _ points: [ToneIRChartPoint],
        threshold: Int = ToneChartLTTB.defaultThreshold
    ) -> [ToneIRChartPoint] {
        guard threshold >= 3, points.count > threshold else {
            return points
        }

        let baseAddress: UInt = points.withUnsafeBufferPointer { buffer in
            buffer.baseAddress.map { UInt(bitPattern: $0) } ?? 0
        }

        if baseAddress != 0,
           let cached = cache.withLock({ state -> [ToneIRChartPoint]? in
               if let hit = state.entries.first(where: {
                   $0.baseAddress == baseAddress
                       && $0.count == points.count
                       && $0.threshold == threshold
               }) {
                   state.hits += 1
                   return hit.decimated
               }
               return nil
           }) {
            return cached
        }

        let computed = decimate(points, threshold: threshold)

        if baseAddress != 0 {
            cache.withLock { state in
                state.misses += 1
                if state.entries.count >= maxCachedSeries {
                    state.entries.removeFirst()
                }
                state.entries.append(
                    CacheEntry(
                        baseAddress: baseAddress,
                        count: points.count,
                        threshold: threshold,
                        source: points,
                        decimated: computed
                    )
                )
            }
        }

        return computed
    }

    /// Deterministic Largest-Triangle-Three-Buckets (LTTB) downsampling (`O(N)` single pass).
    /// Preserves first and last samples and selects interior points that maximize perceptual
    /// triangle area so peaks, troughs, and anomalies survive decimation on 1,000+ point series.
    public static func decimate(
        _ points: [ToneIRChartPoint],
        threshold: Int = ToneChartLTTB.defaultThreshold
    ) -> [ToneIRChartPoint] {
        guard threshold >= 3, points.count > threshold else {
            return points
        }

        var sampled: [ToneIRChartPoint] = []
        sampled.reserveCapacity(threshold)
        sampled.append(points[0])

        let interiorCount = points.count - 2
        let bucketCount = threshold - 2
        let every = Double(interiorCount) / Double(bucketCount)
        var anchorIndex = 0

        for bucket in 0..<bucketCount {
            let avgRangeStart = Int(floor(Double(bucket + 1) * every)) + 1
            let avgRangeEnd = min(Int(floor(Double(bucket + 2) * every)) + 1, points.count)
            let avgSpan = max(avgRangeEnd - avgRangeStart, 1)

            var avgX = 0.0
            var avgY = 0.0
            if avgRangeStart < avgRangeEnd {
                for idx in avgRangeStart..<avgRangeEnd {
                    avgX += Double(idx)
                    avgY += points[idx].value
                }
                avgX /= Double(avgSpan)
                avgY /= Double(avgSpan)
            } else {
                let lastIdx = points.count - 1
                avgX = Double(lastIdx)
                avgY = points[lastIdx].value
            }

            let rangeOffs = Int(floor(Double(bucket) * every)) + 1
            let rawRangeTo = Int(floor(Double(bucket + 1) * every)) + 1
            let rangeTo = min(max(rawRangeTo, rangeOffs + 1), points.count - 1)

            let anchorX = Double(anchorIndex)
            let anchorY = points[anchorIndex].value

            var maxArea = -1.0
            var chosenIndex = rangeOffs

            for idx in rangeOffs..<rangeTo {
                let area = abs(
                    (anchorX - avgX) * (points[idx].value - anchorY)
                        - (anchorX - Double(idx)) * (avgY - anchorY)
                ) * 0.5
                if area > maxArea {
                    maxArea = area
                    chosenIndex = idx
                }
            }

            sampled.append(points[chosenIndex])
            anchorIndex = chosenIndex
        }

        sampled.append(points[points.count - 1])
        return sampled
    }

    /// Computes normalized `0.0...1.0` gauge ratio across all canonical Tone IR `RadialGauge` shapes:
    /// - Explicit `targetMax` or `points[0].secondary` denominator (`45 / 60 -> 0.75`)
    /// - Multi-slice `[used, remaining]` parts (`[68, 32] -> 0.68`, `[8.5, 1.5] -> 0.85`)
    /// - Single normalized fraction `0.0...1.0` (`[0.72] -> 0.72`)
    /// - Single percentage `> 1.0` (`[72] -> 0.72`)
    public static func radialGaugeRatio(
        for points: [ToneIRChartPoint],
        targetMax: Double? = nil
    ) -> Double {
        guard let first = points.first else { return 0.0 }
        let primaryVal = max(first.value, 0.0)
        guard primaryVal > 0.0 else { return 0.0 }

        if let explicitMax = targetMax ?? first.secondary, explicitMax > 0.0 {
            return min(max(primaryVal / explicitMax, 0.0), 1.0)
        }

        if points.count >= 2 {
            let sumTotal = points.reduce(0.0) { $0 + max($1.value, 0.0) }
            guard sumTotal > 0.0 else { return 0.0 }
            return min(max(primaryVal / sumTotal, 0.0), 1.0)
        }

        if primaryVal <= 1.0 {
            return min(max(primaryVal, 0.0), 1.0)
        }

        return min(max(primaryVal / max(primaryVal, 100.0), 0.0), 1.0)
    }
}

/// Custom single-pass proportional split `Layout` (`7:5` default on regular horizontal size class)
/// avoiding `GeometryReader` state cycles and `ViewThatFits` double subtree evaluation.
public struct ToneProportionalSplitLayout: Layout {
    private let leadingFraction: CGFloat
    private let spacing: CGFloat

    public init(leadingFraction: CGFloat = 7.0 / 12.0, spacing: CGFloat = 20.0) {
        self.leadingFraction = min(max(leadingFraction, 0.2), 0.8)
        self.spacing = max(spacing, 0.0)
    }

    public func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let totalWidth = proposal.width ?? 768.0
        if subviews.count == 1 {
            let s = subviews[0].sizeThatFits(ProposedViewSize(width: totalWidth, height: proposal.height))
            return CGSize(width: totalWidth, height: s.height)
        }

        let usableWidth = max(totalWidth - spacing, 1.0)
        let leftWidth = floor(usableWidth * leadingFraction)
        let rightWidth = max(usableWidth - leftWidth, 1.0)

        let leftSize = subviews[0].sizeThatFits(ProposedViewSize(width: leftWidth, height: proposal.height))
        let rightSize = subviews[1].sizeThatFits(ProposedViewSize(width: rightWidth, height: proposal.height))
        return CGSize(width: totalWidth, height: max(leftSize.height, rightSize.height))
    }

    public func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        guard !subviews.isEmpty else { return }
        if subviews.count == 1 {
            subviews[0].place(
                at: CGPoint(x: bounds.minX, y: bounds.minY),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: bounds.width, height: proposal.height)
            )
            return
        }

        let usableWidth = max(bounds.width - spacing, 1.0)
        let leftWidth = floor(usableWidth * leadingFraction)
        let rightWidth = max(usableWidth - leftWidth, 1.0)

        subviews[0].place(
            at: CGPoint(x: bounds.minX, y: bounds.minY),
            anchor: .topLeading,
            proposal: ProposedViewSize(width: leftWidth, height: proposal.height)
        )
        subviews[1].place(
            at: CGPoint(x: bounds.minX + leftWidth + spacing, y: bounds.minY),
            anchor: .topLeading,
            proposal: ProposedViewSize(width: rightWidth, height: proposal.height)
        )
    }
}
