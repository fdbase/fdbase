import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import QuickLook
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Media kinds rendered natively by Tone UI read-only previewers.
public enum TonePreviewMediaKind: String, Sendable, Equatable, Hashable {
    case image
    case pdf
}

/// Validated read-only media payload handed to ``ToneImagePreviewView`` or ``TonePDFPreviewView``.
public struct ToneLoadedMedia: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { "\(kind.rawValue):\(filename):\(sizeBytes)" }
    public let kind: TonePreviewMediaKind
    public let title: String
    public let filename: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let data: Data

    public init(
        kind: TonePreviewMediaKind,
        title: String,
        filename: String,
        mimeType: String,
        sizeBytes: Int64? = nil,
        data: Data
    ) {
        self.kind = kind
        self.title = title
        self.filename = filename
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes ?? Int64(data.count)
        self.data = data
    }
}

/// Memory-safe native image downsampler powered by `ImageIO` (`CGImageSourceCreateThumbnailAtIndex`).
/// Strictly restricts decoding to safe raster image UTIs (excluding SVG/HTML/XML).
public enum ToneImageDownsampler: Sendable {
    public static let defaultInlineMaxPixelSize: CGFloat = 1200
    public static let defaultDetailMaxPixelSize: CGFloat = 1800
    public static let defaultFullscreenMaxPixelSize: CGFloat = 3200

    public static let allowedRasterUTIs: Set<String> = [
        "public.png",
        "public.jpeg",
        "com.compuserve.gif",
        "org.webmproject.webp",
        "public.heic",
        "public.heif",
        "com.microsoft.bmp",
        "public.tiff",
    ]

    /// Downsamples encoded raster image bytes directly to a bounded `CGImage` without decoding
    /// the full uncompressed bitmap into RAM.
    public static func downsample(
        data: Data,
        maxPixelSize: CGFloat = defaultDetailMaxPixelSize
    ) -> CGImage? {
        guard !data.isEmpty else { return nil }
        let boundedMax = max(64, Int(maxPixelSize.rounded()))
        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return nil
        }
        guard let uti = CGImageSourceGetType(source) as String?,
              allowedRasterUTIs.contains(uti.lowercased()) else {
            return nil
        }

        let thumbnailOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: boundedMax,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary)
    }

    /// Reads intrinsic pixel dimensions from image headers without allocating full pixel buffers.
    public static func imageDimensions(data: Data) -> CGSize? {
        guard !data.isEmpty else { return nil }
        let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, options as CFDictionary),
              let uti = CGImageSourceGetType(source) as String?,
              allowedRasterUTIs.contains(uti.lowercased()),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? CGFloat,
              let height = properties[kCGImagePropertyPixelHeight] as? CGFloat,
              width > 0,
              height > 0 else {
            return nil
        }
        return CGSize(width: width, height: height)
    }
}

/// Summary metadata extracted natively by `PDFKit` without leaking raw system internals.
public struct TonePDFSummary: Sendable, Equatable, Hashable {
    public let pageCount: Int
    public let firstPageAspectRatio: CGFloat

    public init(pageCount: Int, firstPageAspectRatio: CGFloat) {
        self.pageCount = pageCount
        self.firstPageAspectRatio = firstPageAspectRatio
    }
}

/// Background actor performing `ImageIO` downsampling and `PDFKit` thumbnail/metadata inspection
/// off the main actor under Swift 6 strict concurrency.
public actor ToneMediaDecoder {
    public static let shared = ToneMediaDecoder()

    public func downsampleImage(data: Data, maxPixelSize: CGFloat) -> CGImage? {
        ToneImageDownsampler.downsample(data: data, maxPixelSize: maxPixelSize)
    }

    public func inspectPDF(data: Data) -> TonePDFSummary? {
        guard let doc = PDFDocument(data: data), doc.pageCount > 0 else {
            return nil
        }
        let aspect: CGFloat
        if let firstPage = doc.page(at: 0) {
            let bounds = firstPage.bounds(for: .mediaBox)
            if bounds.width > 0 && bounds.height > 0 {
                aspect = bounds.width / bounds.height
            } else {
                aspect = 0.75
            }
        } else {
            aspect = 0.75
        }
        return TonePDFSummary(pageCount: doc.pageCount, firstPageAspectRatio: aspect)
    }

    public func renderPDFFirstPageThumbnail(data: Data, maxDimension: CGFloat = 900) -> CGImage? {
        guard let doc = PDFDocument(data: data),
              let page = doc.page(at: 0) else {
            return nil
        }
        let mediaBounds = page.bounds(for: .mediaBox)
        guard mediaBounds.width > 0, mediaBounds.height > 0 else { return nil }
        let scale = min(maxDimension / max(mediaBounds.width, mediaBounds.height), 2.0)
        let targetWidth = max(64, Int((mediaBounds.width * scale).rounded()))
        let targetHeight = max(64, Int((mediaBounds.height * scale).rounded()))

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(
            data: nil,
            width: targetWidth,
            height: targetHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }

        // Crisp paper backing from ToneTokens.Colors.bg.light for transparent PDF pages
        let paper = ToneTokens.Colors.bg.light
        context.setFillColor(red: paper.srgbRed, green: paper.srgbGreen, blue: paper.srgbBlue, alpha: paper.alpha)
        context.fill(CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight))
        context.scaleBy(x: CGFloat(targetWidth) / mediaBounds.width, y: CGFloat(targetHeight) / mediaBounds.height)
        page.draw(with: .mediaBox, to: context)
        return context.makeImage()
    }
}

/// Manages sandboxed ephemeral QuickLook files and ensures cleanup on dismiss.
public enum ToneQuickLookTempStore: Sendable {
    public static func writeTemporaryFile(for media: ToneLoadedMedia) -> URL? {
        guard !media.data.isEmpty else { return nil }
        let baseTemp = FileManager.default.temporaryDirectory
            .appendingPathComponent("FDBaseQuickLook", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: baseTemp, withIntermediateDirectories: true)
            let safeName = sanitizedSingleFilename(media.filename, kind: media.kind)
            let fileURL = baseTemp.appendingPathComponent(safeName, isDirectory: false)
            #if os(iOS)
            try media.data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try media.data.write(to: fileURL, options: [.atomic])
            #endif
            return fileURL
        } catch {
            try? FileManager.default.removeItem(at: baseTemp)
            return nil
        }
    }

    public static func removeTemporaryFile(at url: URL?) {
        guard let url else { return }
        let parent = url.deletingLastPathComponent()
        if parent.deletingLastPathComponent().lastPathComponent == "FDBaseQuickLook" {
            try? FileManager.default.removeItem(at: parent)
        } else {
            try? FileManager.default.removeItem(at: url)
        }
    }

    public static func sanitizedSingleFilename(_ raw: String, kind: TonePreviewMediaKind) -> String {
        let base = raw.split(separator: "/").last.map(String.init) ?? ""
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let cleaned = String(base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" })
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let fallbackExt = kind == .pdf ? "pdf" : "png"
        if cleaned.isEmpty {
            return "preview.\(fallbackExt)"
        }
        if !cleaned.contains(".") {
            return "\(cleaned).\(fallbackExt)"
        }
        return cleaned
    }
}

/// Small floating control button strictly overlaid on image/PDF media canvases using `.toneGlassMedia()`.
public struct ToneMediaOverlayButton: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let systemImage: String
    private let accessibilityLabelText: String
    private let action: () -> Void

    public init(
        systemImage: String,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) {
        self.systemImage = systemImage
        self.accessibilityLabelText = accessibilityLabel
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .frame(
                    minWidth: ToneTokens.TouchTargets.iosMinPt,
                    minHeight: ToneTokens.TouchTargets.iosMinPt
                )
                .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)
                .contentShape(ToneShapes.capsule)
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleIcon))
        .accessibilityLabel(accessibilityLabelText)
    }
}

/// Native read-only image previewer backed by `CGImageSourceCreateThumbnailAtIndex` downsampling,
/// interactive zoom, fullscreen presentation, QuickLook handoff, and `.toneGlassMedia()` overlay controls.
public struct ToneImagePreviewView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let media: ToneLoadedMedia
    private let maxHeight: CGFloat
    private let maxPixelSize: CGFloat

    @State private var cgImage: CGImage?
    @State private var isDecoding: Bool = true
    @State private var isFullscreenPresented: Bool = false
    @State private var quickLookURL: URL?

    public init(
        media: ToneLoadedMedia,
        maxHeight: CGFloat = 340,
        maxPixelSize: CGFloat = ToneImageDownsampler.defaultDetailMaxPixelSize
    ) {
        self.media = media
        self.maxHeight = maxHeight
        self.maxPixelSize = maxPixelSize
    }

    public var body: some View {
        ZStack {
            if let cgImage {
                ZStack(alignment: .topTrailing) {
                    Image(decorative: cgImage, scale: 1.0)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: maxHeight)
                        .background(theme.colors.bgRecessed.color(for: colorScheme))
                        .toneClipped(.md)
                        .toneBorder(
                            theme.colors.border.color(for: colorScheme),
                            radius: ToneTokens.Radii.md,
                            lineWidth: 1.0
                        )
                        .onTapGesture {
                            isFullscreenPresented = true
                        }
                        .accessibilityLabel(media.title.isEmpty ? "图片预览" : media.title)
                        .accessibilityAddTraits(.isImage)

                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        ToneMediaOverlayButton(
                            systemImage: "doc.viewfinder",
                            accessibilityLabel: "系统预览"
                        ) {
                            openQuickLook()
                        }

                        ToneMediaOverlayButton(
                            systemImage: "arrow.up.left.and.arrow.down.right",
                            accessibilityLabel: "全屏查看图片"
                        ) {
                            isFullscreenPresented = true
                        }
                    }
                    .padding(ToneTokens.Spacing.space2)
                }
            } else if isDecoding {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在生成安全缩略图…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
                .frame(maxWidth: .infinity, minHeight: 120)
                .background(theme.colors.bgRecessed.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
            } else {
                ToneInlineBanner(
                    title: "无法解码图片",
                    message: "该文件不是受支持的安全位图格式。",
                    tone: .neutral
                )
            }
        }
        .task(id: media.id) {
            isDecoding = true
            cgImage = await ToneMediaDecoder.shared.downsampleImage(
                data: media.data,
                maxPixelSize: maxPixelSize
            )
            isDecoding = false
        }
        .quickLookPreview($quickLookURL)
        .onChange(of: quickLookURL) { oldValue, newValue in
            if newValue == nil, let oldValue {
                ToneQuickLookTempStore.removeTemporaryFile(at: oldValue)
            }
        }
        .onDisappear {
            ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
            quickLookURL = nil
        }
        #if os(iOS)
        .fullScreenCover(isPresented: $isFullscreenPresented) {
            ToneFullscreenImageViewer(media: media, reduceMotion: reduceMotion) {
                isFullscreenPresented = false
            }
        }
        #else
        .sheet(isPresented: $isFullscreenPresented) {
            ToneFullscreenImageViewer(media: media, reduceMotion: reduceMotion) {
                isFullscreenPresented = false
            }
            .frame(minWidth: 560, minHeight: 460)
        }
        #endif
    }

    private func openQuickLook() {
        ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
        quickLookURL = ToneQuickLookTempStore.writeTemporaryFile(for: media)
    }
}

/// Pure aspect-fit & bounded pan math for ``ToneFullscreenImageViewer`` (directly unit-testable).
public enum ToneImageZoomGeometry: Sendable {
    public static let minScale: CGFloat = 1.0
    public static let maxScale: CGFloat = 4.0

    public static func clampedScale(_ raw: CGFloat) -> CGFloat {
        guard raw.isFinite else { return minScale }
        return min(max(raw, minScale), maxScale)
    }

    public static func fittedSize(imageSize: CGSize, in viewportSize: CGSize) -> CGSize {
        guard imageSize.width > 0,
              imageSize.height > 0,
              viewportSize.width > 0,
              viewportSize.height > 0 else {
            return .zero
        }
        let imageAspect = imageSize.width / imageSize.height
        let viewportAspect = viewportSize.width / viewportSize.height
        if imageAspect > viewportAspect {
            return CGSize(width: viewportSize.width, height: viewportSize.width / imageAspect)
        }
        return CGSize(width: viewportSize.height * imageAspect, height: viewportSize.height)
    }

    public static func clampedOffset(
        _ proposed: CGSize,
        imageSize: CGSize,
        viewportSize: CGSize,
        scale: CGFloat
    ) -> CGSize {
        let effectiveScale = clampedScale(scale)
        guard effectiveScale > 1.001 else { return .zero }
        let base = fittedSize(imageSize: imageSize, in: viewportSize)
        guard base.width > 0, base.height > 0 else { return .zero }

        let maxX = max(0.0, (base.width * effectiveScale - viewportSize.width) / 2.0)
        let maxY = max(0.0, (base.height * effectiveScale - viewportSize.height) / 2.0)
        let clampedX = proposed.width.isFinite ? min(max(proposed.width, -maxX), maxX) : 0.0
        let clampedY = proposed.height.isFinite ? min(max(proposed.height, -maxY), maxY) : 0.0
        return CGSize(width: clampedX, height: clampedY)
    }
}

private struct ToneFullscreenImageViewer: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let media: ToneLoadedMedia
    let reduceMotion: Bool
    let onClose: () -> Void

    @State private var cgImage: CGImage?
    @State private var zoomScale: CGFloat = 1.0
    @State private var gestureScale: CGFloat = 1.0
    @State private var panOffset: CGSize = .zero
    @State private var gestureOffset: CGSize = .zero
    @State private var quickLookURL: URL?

    var body: some View {
        ZStack {
            theme.colors.bg.color(for: colorScheme)
                .ignoresSafeArea()

            if let cgImage {
                let imageSize = CGSize(width: CGFloat(cgImage.width), height: CGFloat(cgImage.height))
                let effectiveScale = ToneImageZoomGeometry.clampedScale(zoomScale * gestureScale)

                GeometryReader { geo in
                    let viewportSize = geo.size
                    let fitted = ToneImageZoomGeometry.fittedSize(imageSize: imageSize, in: viewportSize)
                    let proposedOffset = CGSize(
                        width: panOffset.width + gestureOffset.width,
                        height: panOffset.height + gestureOffset.height
                    )
                    let clampedOffset = ToneImageZoomGeometry.clampedOffset(
                        proposedOffset,
                        imageSize: imageSize,
                        viewportSize: viewportSize,
                        scale: effectiveScale
                    )

                    ZStack {
                        Image(decorative: cgImage, scale: 1.0)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(
                                width: max(fitted.width, 1.0),
                                height: max(fitted.height, 1.0)
                            )
                            .scaleEffect(effectiveScale)
                            .offset(clampedOffset)
                    }
                    .frame(width: viewportSize.width, height: viewportSize.height)
                    .contentShape(Rectangle())
                    .clipped()
                    .gesture(
                        DragGesture(minimumDistance: 2)
                            .onChanged { value in
                                guard effectiveScale > 1.001 else {
                                    gestureOffset = .zero
                                    return
                                }
                                gestureOffset = value.translation
                            }
                            .onEnded { value in
                                let finalScale = ToneImageZoomGeometry.clampedScale(zoomScale * gestureScale)
                                let combined = CGSize(
                                    width: panOffset.width + value.translation.width,
                                    height: panOffset.height + value.translation.height
                                )
                                panOffset = ToneImageZoomGeometry.clampedOffset(
                                    combined,
                                    imageSize: imageSize,
                                    viewportSize: viewportSize,
                                    scale: finalScale
                                )
                                gestureOffset = .zero
                            }
                    )
                    .simultaneousGesture(
                        MagnifyGesture()
                            .onChanged { value in
                                gestureScale = value.magnification
                            }
                            .onEnded { value in
                                let clamped = ToneImageZoomGeometry.clampedScale(zoomScale * value.magnification)
                                let nextPan = ToneImageZoomGeometry.clampedOffset(
                                    panOffset,
                                    imageSize: imageSize,
                                    viewportSize: viewportSize,
                                    scale: clamped
                                )
                                ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                                    zoomScale = clamped
                                    gestureScale = 1.0
                                    panOffset = nextPan
                                    gestureOffset = .zero
                                }
                            }
                    )
                    .onTapGesture(count: 2) {
                        let nextScale: CGFloat = zoomScale > 1.2 ? 1.0 : 2.5
                        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                            zoomScale = nextScale
                            gestureScale = 1.0
                            panOffset = .zero
                            gestureOffset = .zero
                        }
                    }
                }
            } else {
                ToneSpinner(size: ToneTokens.TouchTargets.iconLg)
            }
        }
        .overlay(alignment: .top) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                Text(media.title.isEmpty ? media.filename : media.title)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .lineLimit(1)
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)

                Spacer(minLength: ToneTokens.Spacing.space2)

                if zoomScale > 1.05 {
                    Button {
                        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                            zoomScale = 1.0
                            gestureScale = 1.0
                            panOffset = .zero
                            gestureOffset = .zero
                        }
                    } label: {
                        Text("\(Int((zoomScale * 100).rounded()))%")
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                            .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("重置缩放比例")
                }

                ToneMediaOverlayButton(
                    systemImage: "doc.viewfinder",
                    accessibilityLabel: "使用系统预览打开"
                ) {
                    ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
                    quickLookURL = ToneQuickLookTempStore.writeTemporaryFile(for: media)
                }

                ToneMediaOverlayButton(
                    systemImage: "xmark",
                    accessibilityLabel: "关闭全屏预览",
                    action: onClose
                )
            }
            .padding(ToneTokens.Spacing.space4)
        }
        .task(id: media.id) {
            cgImage = await ToneMediaDecoder.shared.downsampleImage(
                data: media.data,
                maxPixelSize: ToneImageDownsampler.defaultFullscreenMaxPixelSize
            )
        }
        .quickLookPreview($quickLookURL)
        .onChange(of: quickLookURL) { oldValue, newValue in
            if newValue == nil, let oldValue {
                ToneQuickLookTempStore.removeTemporaryFile(at: oldValue)
            }
        }
        .onDisappear {
            ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
            quickLookURL = nil
        }
    }
}

/// Native read-only `PDFKit` + `QuickLook` previewer with `.toneGlassMedia()` floating media controls.
public struct TonePDFPreviewView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let media: ToneLoadedMedia
    private let compactInline: Bool
    private let height: CGFloat

    @State private var summary: TonePDFSummary?
    @State private var thumbnail: CGImage?
    @State private var isLoading: Bool = true
    @State private var isFullscreenPresented: Bool = false
    @State private var quickLookURL: URL?

    public init(
        media: ToneLoadedMedia,
        compactInline: Bool = false,
        height: CGFloat = 460
    ) {
        self.media = media
        self.compactInline = compactInline
        self.height = height
    }

    public var body: some View {
        ZStack {
            if isLoading {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在解析 PDF 文档…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
                .frame(maxWidth: .infinity, minHeight: compactInline ? 120 : 220)
                .background(theme.colors.bgRecessed.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
            } else if let summary {
                if compactInline {
                    compactPDFCard(summary: summary)
                } else {
                    embeddedPDFReader(summary: summary)
                }
            } else {
                ToneInlineBanner(
                    title: "无法预览 PDF",
                    message: "该 PDF 文件可能已损坏或受密码保护。",
                    tone: .neutral
                )
            }
        }
        .task(id: media.id) {
            isLoading = true
            summary = await ToneMediaDecoder.shared.inspectPDF(data: media.data)
            if compactInline, summary != nil {
                thumbnail = await ToneMediaDecoder.shared.renderPDFFirstPageThumbnail(data: media.data)
            }
            isLoading = false
        }
        .quickLookPreview($quickLookURL)
        .onChange(of: quickLookURL) { oldValue, newValue in
            if newValue == nil, let oldValue {
                ToneQuickLookTempStore.removeTemporaryFile(at: oldValue)
            }
        }
        .onDisappear {
            ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
            quickLookURL = nil
        }
        #if os(iOS)
        .fullScreenCover(isPresented: $isFullscreenPresented) {
            ToneFullscreenPDFViewer(media: media, pageCount: summary?.pageCount ?? 0) {
                isFullscreenPresented = false
            }
        }
        #else
        .sheet(isPresented: $isFullscreenPresented) {
            ToneFullscreenPDFViewer(media: media, pageCount: summary?.pageCount ?? 0) {
                isFullscreenPresented = false
            }
            .frame(minWidth: 640, minHeight: 540)
        }
        #endif
    }

    private func embeddedPDFReader(summary: TonePDFSummary) -> some View {
        ZStack(alignment: .topTrailing) {
            TonePDFKitCanvas(data: media.data)
                .frame(maxWidth: .infinity)
                .frame(height: height)
                .background(theme.colors.bgRecessed.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)

            HStack(spacing: ToneTokens.Spacing.space1_5) {
                Text("共 \(summary.pageCount) 页")
                    .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)

                ToneMediaOverlayButton(
                    systemImage: "doc.viewfinder",
                    accessibilityLabel: "使用系统预览打开 PDF"
                ) {
                    openQuickLook()
                }

                ToneMediaOverlayButton(
                    systemImage: "arrow.up.left.and.arrow.down.right",
                    accessibilityLabel: "全屏阅读 PDF"
                ) {
                    isFullscreenPresented = true
                }
            }
            .padding(ToneTokens.Spacing.space2)
        }
    }

    private func compactPDFCard(summary: TonePDFSummary) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if let thumbnail {
                ZStack(alignment: .topTrailing) {
                    Image(decorative: thumbnail, scale: 1.0)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: 220)
                        .background(theme.colors.bgRecessed.color(for: colorScheme))
                        .onTapGesture {
                            isFullscreenPresented = true
                        }

                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Text("\(summary.pageCount) 页")
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .padding(.horizontal, ToneTokens.Spacing.space2)
                            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                            .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)

                        ToneMediaOverlayButton(
                            systemImage: "arrow.up.left.and.arrow.down.right",
                            accessibilityLabel: "全屏阅读 PDF"
                        ) {
                            isFullscreenPresented = true
                        }
                    }
                    .padding(ToneTokens.Spacing.space2)
                }

                ToneDivider(subtle: true)
            }

            HStack(spacing: ToneTokens.Spacing.space2) {
                Image(systemName: "doc.richtext")
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                    Text(media.title.isEmpty ? media.filename : media.title)
                        .toneFont(.sm, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                    Text("PDF · \(summary.pageCount) 页")
                        .toneFont(.xs, weight: .regular, monospacedDigits: true)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                ToneButton("阅读", variant: .secondary) {
                    isFullscreenPresented = true
                }
            }
            .padding(ToneTokens.Spacing.space3)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
        }
        .toneClipped(.md)
        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
    }

    private func openQuickLook() {
        ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
        quickLookURL = ToneQuickLookTempStore.writeTemporaryFile(for: media)
    }
}

private struct ToneFullscreenPDFViewer: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let media: ToneLoadedMedia
    let pageCount: Int
    let onClose: () -> Void

    @State private var quickLookURL: URL?

    var body: some View {
        ZStack(alignment: .top) {
            TonePDFKitCanvas(data: media.data)
                .ignoresSafeArea(edges: .bottom)

            HStack(spacing: ToneTokens.Spacing.space2) {
                Text(media.title.isEmpty ? media.filename : media.title)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .lineLimit(1)
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)

                if pageCount > 0 {
                    Text("共 \(pageCount) 页")
                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .padding(.horizontal, ToneTokens.Spacing.space2)
                        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .toneGlassMedia(cornerRadius: ToneTokens.Radii.pill)
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                ToneMediaOverlayButton(
                    systemImage: "doc.viewfinder",
                    accessibilityLabel: "使用系统预览打开 PDF"
                ) {
                    ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
                    quickLookURL = ToneQuickLookTempStore.writeTemporaryFile(for: media)
                }

                ToneMediaOverlayButton(
                    systemImage: "xmark",
                    accessibilityLabel: "关闭全屏 PDF 预览",
                    action: onClose
                )
            }
            .padding(ToneTokens.Spacing.space4)
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .quickLookPreview($quickLookURL)
        .onChange(of: quickLookURL) { oldValue, newValue in
            if newValue == nil, let oldValue {
                ToneQuickLookTempStore.removeTemporaryFile(at: oldValue)
            }
        }
        .onDisappear {
            ToneQuickLookTempStore.removeTemporaryFile(at: quickLookURL)
            quickLookURL = nil
        }
    }
}

#if canImport(UIKit)
private struct TonePDFKitCanvas: UIViewRepresentable {
    let data: Data

    final class Coordinator {
        var lastData: Data?
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = .clear
        context.coordinator.lastData = data
        view.document = PDFDocument(data: data)
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if context.coordinator.lastData != data {
            context.coordinator.lastData = data
            uiView.document = PDFDocument(data: data)
        }
    }
}
#elseif canImport(AppKit)
private struct TonePDFKitCanvas: NSViewRepresentable {
    let data: Data

    final class Coordinator {
        var lastData: Data?
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = .clear
        context.coordinator.lastData = data
        view.document = PDFDocument(data: data)
        return view
    }

    func updateNSView(_ nsView: PDFView, context: Context) {
        if context.coordinator.lastData != data {
            context.coordinator.lastData = data
            nsView.document = PDFDocument(data: data)
        }
    }
}
#endif
