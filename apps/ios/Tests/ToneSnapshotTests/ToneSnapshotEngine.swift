import CoreGraphics
import Foundation
import ImageIO
import SwiftUI
import Testing
import ToneUI

/// Canonical viewport & trait configurations matching `docs/IOS_CONSTITUTION.md` §6.2
/// (`iPhone 17` 393×852pt logical viewport across Light, Dark, and Accessibility XXL).
enum ToneSnapshotTrait: String, Sendable, CaseIterable, Codable {
    case light = "iphone17_light"
    case dark = "iphone17_dark"
    case accessibilityXXL = "iphone17_a11y_xxl"

    static let deviceName = "iPhone 17"
    static let viewportWidthPt: CGFloat = 393.0
    static let viewportHeightPt: CGFloat = 852.0
    static let renderScale: CGFloat = 1.0

    var colorScheme: ColorScheme {
        switch self {
        case .light, .accessibilityXXL:
            return .light
        case .dark:
            return .dark
        }
    }

    var dynamicTypeSize: DynamicTypeSize {
        switch self {
        case .light, .dark:
            return .large
        case .accessibilityXXL:
            return .accessibility3
        }
    }

    var dynamicTypeLabel: String {
        switch self {
        case .light, .dark:
            return "large"
        case .accessibilityXXL:
            return "accessibilityXXL"
        }
    }
}

/// Deterministic visual & layout snapshot fingerprint captured from a real SwiftUI
/// `ImageRenderer` RGBA bitmap on the `iPhone 17` (`393pt`) canvas.
struct ToneSnapshotRecord: Sendable, Codable, Equatable {
    let key: String
    let device: String
    let viewportWidthPt: Int
    let colorScheme: String
    let dynamicTypeSize: String
    let renderedWidthPx: Int
    let renderedHeightPx: Int
    /// Sampled corner background sRGB `[r, g, b]` in `0...1`.
    let backgroundRGB: [Double]
    /// Mean image sRGB `[r, g, b]` in `0...1`.
    let meanRGB: [Double]
    /// Fraction of pixels visually distinct from the canvas background (`0...1`).
    let inkCoverageRatio: Double
    /// Fraction of pixels matching Apple default system blue (`#007AFF` ± tolerance).
    let systemBluePixelRatio: Double
    /// 16×16 spatial perceptual luminance fingerprint (quantized `0...15` hex digits, 256 chars).
    let perceptualLumaGrid: String
}

/// Deterministic container for a suite's committed snapshot baselines.
struct ToneSnapshotBaselineFile: Sendable, Codable, Equatable {
    let schemaVersion: Int
    let device: String
    let viewportWidthPt: Int
    let snapshots: [String: ToneSnapshotRecord]
}

/// Native Swift 6 SwiftUI `ImageRenderer` snapshot engine with zero external dependencies,
/// perceptual cross-SDK comparison, Tone UI v1.3 polarity / zero-system-blue guards, and
/// committed baseline verification under `Tests/ToneSnapshotTests/__Snapshots__/`.
@MainActor
enum ToneSnapshotEngine {
    static let isRecordMode: Bool = ProcessInfo.processInfo.environment["FDB_RECORD_SNAPSHOTS"] == "1"
    static let shouldExportPNGs: Bool = ProcessInfo.processInfo.environment["FDB_EXPORT_SNAPSHOT_PNGS"] == "1"

    /// Captures a real SwiftUI `CGImage` rasterization of `view` inside a solid Tone UI canvas
    /// constrained to the `iPhone 17` (`393pt`) width and trait configuration.
    static func capture<V: View>(
        name: String,
        trait: ToneSnapshotTrait,
        theme: ToneTheme = .default,
        @ViewBuilder content: () -> V
    ) throws -> ToneSnapshotRecord {
        let host = SnapshotCanvasHost(
            trait: trait,
            theme: theme,
            content: content()
        )
        let renderer = ImageRenderer(content: host)
        renderer.scale = ToneSnapshotTrait.renderScale
        renderer.isOpaque = true

        guard let cgImage = renderer.cgImage else {
            throw SnapshotCaptureError.failedToRenderCGImage(name: "\(name)_\(trait.rawValue)")
        }

        if shouldExportPNGs {
            try writePNG(cgImage, fileName: "\(name)_\(trait.rawValue).png")
        }

        return try analyzeBitmap(
            cgImage: cgImage,
            key: "\(name)__\(trait.rawValue)",
            trait: trait
        )
    }

    /// Verifies a suite's captured snapshots against the committed JSON baseline file
    /// (or writes the baseline when `FDB_RECORD_SNAPSHOTS=1`).
    static func verifySuite(
        suiteFileName: String,
        records: [ToneSnapshotRecord]
    ) throws {
        let baselineURL = snapshotsDirectory().appendingPathComponent(suiteFileName)
        var map: [String: ToneSnapshotRecord] = [:]
        for record in records {
            map[record.key] = record
        }

        // Always enforce universal Tone UI v1.3 rendered pixel invariants on every capture
        for record in records {
            try assertPixelInvariants(record)
        }

        if isRecordMode {
            let dir = snapshotsDirectory()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = ToneSnapshotBaselineFile(
                schemaVersion: 1,
                device: ToneSnapshotTrait.deviceName,
                viewportWidthPt: Int(ToneSnapshotTrait.viewportWidthPt),
                snapshots: map
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(file)
            try data.write(to: baselineURL, options: .atomic)
            return
        }

        guard FileManager.default.fileExists(atPath: baselineURL.path) else {
            Issue.record("Missing snapshot baseline file at \(baselineURL.lastPathComponent). Run with FDB_RECORD_SNAPSHOTS=1 to record.")
            return
        }

        let baselineData = try Data(contentsOf: baselineURL)
        let baseline = try JSONDecoder().decode(ToneSnapshotBaselineFile.self, from: baselineData)

        #expect(baseline.device == ToneSnapshotTrait.deviceName)
        #expect(baseline.viewportWidthPt == Int(ToneSnapshotTrait.viewportWidthPt))
        #expect(
            Set(baseline.snapshots.keys) == Set(map.keys),
            "Snapshot baseline key mismatch in \(suiteFileName)"
        )

        for key in map.keys.sorted() {
            guard let actual = map[key], let expected = baseline.snapshots[key] else { continue }
            compare(actual: actual, expected: expected)
        }
    }

    /// Asserts Light vs Dark visual divergence and Accessibility XXL non-collapse for a named component.
    static func assertTraitMatrixCoherence(
        name: String,
        recordsByTrait: [ToneSnapshotTrait: ToneSnapshotRecord],
        expectA11yHeightGrowth: Bool = true
    ) {
        guard let light = recordsByTrait[.light],
              let dark = recordsByTrait[.dark],
              let a11y = recordsByTrait[.accessibilityXXL] else {
            Issue.record("Missing required Light/Dark/AccessibilityXXL snapshots for '\(name)'")
            return
        }

        // Light vs Dark must flip both canvas background polarity AND spatial perceptual pixels
        // (note: full-bleed inverted buttons have similar global mean luma, so spatial grid MAE
        // is the true polarity divergence metric).
        let lightBgLuma = relativeLuma(rgb: light.backgroundRGB)
        let darkBgLuma = relativeLuma(rgb: dark.backgroundRGB)
        #expect(
            lightBgLuma - darkBgLuma >= 0.75,
            "'\(name)' Light/Dark canvas background delta too small (light=\(lightBgLuma), dark=\(darkBgLuma))"
        )
        let spatialDelta = perceptualGridMAE(light.perceptualLumaGrid, dark.perceptualLumaGrid)
        #expect(
            spatialDelta >= 0.40,
            "'\(name)' Light/Dark spatial pixel divergence too small (MAE=\(spatialDelta))"
        )

        // Accessibility XXL must never shrink below Default Dynamic Type
        if expectA11yHeightGrowth {
            #expect(
                a11y.renderedHeightPx >= light.renderedHeightPx,
                "'\(name)' Accessibility XXL height (\(a11y.renderedHeightPx)) unexpectedly shrank below Light (\(light.renderedHeightPx))"
            )
        }
    }

    // MARK: - Private Analysis & Comparison

    private static func assertPixelInvariants(_ record: ToneSnapshotRecord) throws {
        #expect(record.renderedWidthPx >= 390 && record.renderedWidthPx <= 398,
                "Snapshot '\(record.key)' overflowed iPhone 17 viewport width: \(record.renderedWidthPx)px")
        #expect(record.renderedHeightPx >= 24,
                "Snapshot '\(record.key)' collapsed vertically: \(record.renderedHeightPx)px")
        #expect(record.inkCoverageRatio > 0.002,
                "Snapshot '\(record.key)' rendered blank (inkCoverageRatio=\(record.inkCoverageRatio))")
        #expect(record.systemBluePixelRatio < 0.002,
                "Snapshot '\(record.key)' leaked system blue #007AFF pixels (ratio=\(record.systemBluePixelRatio))")

        let bgLuma = relativeLuma(rgb: record.backgroundRGB)
        if record.colorScheme == "dark" {
            #expect(bgLuma <= 0.16, "Dark snapshot '\(record.key)' background luminance too bright (\(bgLuma))")
        } else {
            #expect(bgLuma >= 0.85, "Light snapshot '\(record.key)' background luminance too dark (\(bgLuma))")
        }
    }

    private static func compare(actual: ToneSnapshotRecord, expected: ToneSnapshotRecord) {
        #expect(actual.device == expected.device, "[\(actual.key)] device mismatch")
        #expect(actual.colorScheme == expected.colorScheme, "[\(actual.key)] colorScheme mismatch")
        #expect(actual.dynamicTypeSize == expected.dynamicTypeSize, "[\(actual.key)] dynamicTypeSize mismatch")

        #expect(
            abs(actual.renderedWidthPx - expected.renderedWidthPx) <= 4,
            "[\(actual.key)] width drifted: actual=\(actual.renderedWidthPx), expected=\(expected.renderedWidthPx)"
        )

        let maxHeightDrift = max(24, Int(Double(expected.renderedHeightPx) * 0.22))
        #expect(
            abs(actual.renderedHeightPx - expected.renderedHeightPx) <= maxHeightDrift,
            "[\(actual.key)] height drifted: actual=\(actual.renderedHeightPx), expected=\(expected.renderedHeightPx)"
        )

        for idx in 0..<3 {
            let diff = abs(actual.meanRGB[idx] - expected.meanRGB[idx])
            #expect(
                diff <= 0.08,
                "[\(actual.key)] meanRGB[\(idx)] drifted: actual=\(actual.meanRGB[idx]), expected=\(expected.meanRGB[idx])"
            )
        }

        let gridMAE = perceptualGridMAE(actual.perceptualLumaGrid, expected.perceptualLumaGrid)
        #expect(
            gridMAE <= 0.14,
            "[\(actual.key)] perceptual 16x16 luma grid MAE exceeded tolerance: \(gridMAE)"
        )
    }

    private static func analyzeBitmap(
        cgImage: CGImage,
        key: String,
        trait: ToneSnapshotTrait
    ) throws -> ToneSnapshotRecord {
        let width = cgImage.width
        let height = cgImage.height
        guard width > 0, height > 0 else {
            throw SnapshotCaptureError.emptyImage(name: key)
        }

        let bytesPerPixel = 4
        let bytesPerRow = width * bytesPerPixel
        var pixels = [UInt8](repeating: 0, count: height * bytesPerRow)

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        guard let context = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            throw SnapshotCaptureError.failedToCreateContext(name: key)
        }

        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

        // Sample top-left corner pixel as canvas background reference
        let bgR = Double(pixels[0]) / 255.0
        let bgG = Double(pixels[1]) / 255.0
        let bgB = Double(pixels[2]) / 255.0

        var sumR = 0.0
        var sumG = 0.0
        var sumB = 0.0
        var inkPixels = 0
        var systemBluePixels = 0
        let totalPixels = width * height

        let gridDim = 16
        var cellLumaSums = [Double](repeating: 0.0, count: gridDim * gridDim)
        var cellCounts = [Int](repeating: 0, count: gridDim * gridDim)

        for y in 0..<height {
            let cellY = min(gridDim - 1, (y * gridDim) / height)
            let rowOffset = y * bytesPerRow
            for x in 0..<width {
                let offset = rowOffset + x * bytesPerPixel
                let r = Double(pixels[offset]) / 255.0
                let g = Double(pixels[offset + 1]) / 255.0
                let b = Double(pixels[offset + 2]) / 255.0

                sumR += r
                sumG += g
                sumB += b

                let deltaBg = abs(r - bgR) + abs(g - bgG) + abs(b - bgB)
                if deltaBg > 0.08 {
                    inkPixels += 1
                }

                // Detect Apple system blue (#007AFF -> r~0.0, g~0.478, b~1.0)
                if r < 0.05 && abs(g - 0.478) < 0.05 && b > 0.94 {
                    systemBluePixels += 1
                }

                let cellX = min(gridDim - 1, (x * gridDim) / width)
                let cellIdx = cellY * gridDim + cellX
                cellLumaSums[cellIdx] += (0.2126 * r + 0.7152 * g + 0.0722 * b)
                cellCounts[cellIdx] += 1
            }
        }

        let hexDigits = Array("0123456789abcdef")
        var gridChars: [Character] = []
        gridChars.reserveCapacity(gridDim * gridDim)
        for idx in 0..<(gridDim * gridDim) {
            let avg = cellCounts[idx] > 0 ? cellLumaSums[idx] / Double(cellCounts[idx]) : 0.0
            let bucket = max(0, min(15, Int((avg * 15.0).rounded())))
            gridChars.append(hexDigits[bucket])
        }

        func round4(_ v: Double) -> Double {
            (v * 10_000.0).rounded() / 10_000.0
        }

        return ToneSnapshotRecord(
            key: key,
            device: ToneSnapshotTrait.deviceName,
            viewportWidthPt: Int(ToneSnapshotTrait.viewportWidthPt),
            colorScheme: trait.colorScheme == .dark ? "dark" : "light",
            dynamicTypeSize: trait.dynamicTypeLabel,
            renderedWidthPx: width,
            renderedHeightPx: height,
            backgroundRGB: [round4(bgR), round4(bgG), round4(bgB)],
            meanRGB: [
                round4(sumR / Double(totalPixels)),
                round4(sumG / Double(totalPixels)),
                round4(sumB / Double(totalPixels)),
            ],
            inkCoverageRatio: round4(Double(inkPixels) / Double(totalPixels)),
            systemBluePixelRatio: round4(Double(systemBluePixels) / Double(totalPixels)),
            perceptualLumaGrid: String(gridChars)
        )
    }

    private static func relativeLuma(rgb: [Double]) -> Double {
        guard rgb.count == 3 else { return 0 }
        return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
    }

    private static func perceptualGridMAE(_ lhs: String, _ rhs: String) -> Double {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count, !a.isEmpty else { return 1.0 }
        var totalDiff = 0.0
        for idx in 0..<a.count {
            let av = Double(hexVal(a[idx])) / 15.0
            let bv = Double(hexVal(b[idx])) / 15.0
            totalDiff += abs(av - bv)
        }
        return totalDiff / Double(a.count)
    }

    private static func hexVal(_ byte: UInt8) -> Int {
        switch byte {
        case 0x30...0x39: return Int(byte - 0x30)
        case 0x61...0x66: return Int(byte - 0x61 + 10)
        case 0x41...0x46: return Int(byte - 0x41 + 10)
        default: return 0
        }
    }

    private static func snapshotsDirectory() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("__Snapshots__", isDirectory: true)
    }

    private static func writePNG(_ image: CGImage, fileName: String) throws {
        let pngDir = snapshotsDirectory().appendingPathComponent("PNGs", isDirectory: true)
        try FileManager.default.createDirectory(at: pngDir, withIntermediateDirectories: true)
        let url = pngDir.appendingPathComponent(fileName)
        guard let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
            throw SnapshotCaptureError.failedToWritePNG(name: fileName)
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else {
            throw SnapshotCaptureError.failedToWritePNG(name: fileName)
        }
    }
}

private enum SnapshotCaptureError: Error {
    case failedToRenderCGImage(name: String)
    case emptyImage(name: String)
    case failedToCreateContext(name: String)
    case failedToWritePNG(name: String)
}

/// Fixed-width `iPhone 17` solid Tone UI canvas wrapper ensuring deterministic typography,
/// color scheme, Dynamic Type, and reduced motion.
private struct SnapshotCanvasHost<Content: View>: View {
    let trait: ToneSnapshotTrait
    let theme: ToneTheme
    let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content
        }
        .padding(ToneTokens.Spacing.space4)
        .frame(width: ToneSnapshotTrait.viewportWidthPt, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(theme.colors.bg.color(for: trait.colorScheme))
        .toneTheme(theme)
        .environment(\.colorScheme, trait.colorScheme)
        .environment(\.dynamicTypeSize, trait.dynamicTypeSize)
    }
}
