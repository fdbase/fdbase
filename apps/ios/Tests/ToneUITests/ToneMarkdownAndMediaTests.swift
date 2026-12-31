import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import Testing
import ToneUI
import UniformTypeIdentifiers

@Suite("ToneUI Rich Markdown Parser & Native Media Downsampler / PDFKit")
struct ToneMarkdownAndMediaTests {
    @Test("Parses fenced code blocks (backtick & tilde), language badges, and streaming unclosed fences")
    func parsesFencedCodeBlocks() {
        let md = """
        # Architecture

        ```swift
        struct Metric: Sendable {
            let value: Int
        }
        ```

        ~~~sql
        SELECT count(*) FROM spaces;
        ~~~

        ```json
        {"streaming": true
        """

        let blocks = ToneMarkdownParser.parse(md)
        #expect(blocks.count == 4)
        #expect(blocks[0] == .heading(level: 1, text: "Architecture"))
        #expect(
            blocks[1] == .codeBlock(
                language: "swift",
                code: "struct Metric: Sendable {\n    let value: Int\n}"
            )
        )
        #expect(blocks[2] == .codeBlock(language: "sql", code: "SELECT count(*) FROM spaces;"))
        #expect(blocks[3] == .codeBlock(language: "json", code: #"{"streaming": true"#))
    }

    @Test("Parses GFM tables with column alignments, escaped pipes, and normalized row widths")
    func parsesGFMTables() throws {
        let md = """
        | Metric | Q3 | Q4 | Delta |
        | :--- | :---: | ---: | --- |
        | Revenue | 120.5 | 148.2 | +23.0% |
        | Margin \\| Net | 41.0% | 44.5% |

        After table paragraph.
        """

        let blocks = ToneMarkdownParser.parse(md)
        #expect(blocks.count == 2)

        guard case let .table(table) = blocks[0] else {
            Issue.record("Expected first block to be a GFM table")
            return
        }

        #expect(table.headers == ["Metric", "Q3", "Q4", "Delta"])
        #expect(table.alignments == [.leading, .center, .trailing, .leading])
        #expect(table.rows.count == 2)
        #expect(table.rows[0] == ["Revenue", "120.5", "148.2", "+23.0%"])
        // Escaped pipe unescaped and missing trailing cell padded cleanly
        #expect(table.rows[1] == ["Margin | Net", "41.0%", "44.5%", ""])
        #expect(blocks[1] == .paragraph("After table paragraph."))
    }

    @Test("Parses standalone inline media references and lists/quotes/thematic breaks")
    func parsesMediaListsQuotesAndBreaks() {
        let md = """
        > First quote line
        > Second quote line

        1. Step one
        2. Step two

        ---

        ![Architecture Diagram](assets/arch.png "System Architecture")
        ![Q4 Report](/api/v1/spaces/eng/download?path=reports/q4.pdf)
        """

        let blocks = ToneMarkdownParser.parse(md)
        #expect(blocks.count == 6)
        #expect(blocks[0] == .quote("First quote line\nSecond quote line"))
        #expect(blocks[1] == .orderedItem(number: 1, text: "Step one"))
        #expect(blocks[2] == .orderedItem(number: 2, text: "Step two"))
        #expect(blocks[3] == .thematicBreak)
        #expect(
            blocks[4] == .media(
                ToneMarkdownMediaReference(
                    alt: "Architecture Diagram",
                    source: "assets/arch.png",
                    title: "System Architecture"
                )
            )
        )
        #expect(
            blocks[5] == .media(
                ToneMarkdownMediaReference(
                    alt: "Q4 Report",
                    source: "/api/v1/spaces/eng/download?path=reports/q4.pdf",
                    title: nil
                )
            )
        )
    }

    @Test("Sanitizes dangerous inline link schemes while keeping allowed links and code spans intact")
    func sanitizesDangerousInlineLinks() {
        let raw = """
        Click [Safe](https://example.com/docs), [Deep](fdb://spaces/eng), \
        [XSS](javascript:alert(1)), [Local](file:///etc/passwd), \
        [Data](data:text/html,<script>alert(1)</script>), \
        and literal `[KeepCode](javascript:void(0))`.
        """

        let sanitized = ToneMarkdownParser.sanitizeInlineMarkdown(raw)
        #expect(sanitized.contains("[Safe](https://example.com/docs)"))
        #expect(sanitized.contains("[Deep](fdb://spaces/eng)"))
        #expect(!sanitized.contains("javascript:alert(1)"))
        #expect(sanitized.contains("XSS"))
        #expect(!sanitized.contains("file:///etc/passwd"))
        #expect(sanitized.contains("Local"))
        #expect(!sanitized.contains("data:text/html"))
        #expect(sanitized.contains("Data"))
        #expect(sanitized.contains("`[KeepCode](javascript:void(0))`"))
    }

    @Test("sanitizedAttributedInline strips .link on unsafe CommonMark autolinks while preserving safe https and fdb links")
    func stripsUnsafeAutolinksInAttributedString() {
        let dangerousCases = [
            "<javascript:alert(1)>",
            "<file:///etc/passwd>",
            "<data:text/html,x>",
            "Check <javascript:alert(1)> and <file:///etc/passwd> and <data:text/html,x>.",
            "[XSS](javascript:alert(1)) [Local](file:///etc/passwd)",
        ]
        for input in dangerousCases {
            let attr = ToneMarkdownParser.sanitizedAttributedInline(input)
            let linkedURLs = attr.runs.compactMap(\.link)
            #expect(linkedURLs.isEmpty, "Expected zero .link runs for \(input), got \(linkedURLs)")
        }

        let safeAttr = ToneMarkdownParser.sanitizedAttributedInline(
            "Visit <https://example.com> or [ok](fdb://approvals/1) — not <javascript:alert(1)>."
        )
        let safeLinks = safeAttr.runs.compactMap { $0.link?.absoluteString }
        #expect(safeLinks.contains("https://example.com"))
        #expect(safeLinks.contains("fdb://approvals/1"))
        #expect(safeLinks.count == 2)
    }

    @Test("ToneImageDownsampler downsamples raster PNG via CGImageSourceCreateThumbnailAtIndex and rejects SVG")
    func downsamplesImageAndRejectsSVG() throws {
        let sourcePNG = try Self.makeSyntheticPNG(width: 640, height: 320)
        let dims = try #require(ToneImageDownsampler.imageDimensions(data: sourcePNG))
        #expect(dims.width == 640)
        #expect(dims.height == 320)

        let downsampled = try #require(ToneImageDownsampler.downsample(data: sourcePNG, maxPixelSize: 160))
        #expect(max(downsampled.width, downsampled.height) <= 160)
        #expect(downsampled.width == 160)
        #expect(downsampled.height == 80)

        // SVG XML data must never be decoded
        let svgData = Data(#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>"#.utf8)
        #expect(ToneImageDownsampler.downsample(data: svgData, maxPixelSize: 160) == nil)
        #expect(ToneImageDownsampler.imageDimensions(data: svgData) == nil)
    }

    @Test("ToneMediaDecoder inspects PDFKit document pages and renders first-page thumbnail; QuickLook temp file cleans up")
    func inspectsPDFAndCleansUpQuickLookTempFile() async throws {
        let pdfData = try Self.makeSyntheticPDF(pageCount: 2)
        let summary = try #require(await ToneMediaDecoder.shared.inspectPDF(data: pdfData))
        #expect(summary.pageCount == 2)
        #expect(summary.firstPageAspectRatio > 0.5)

        let thumb = try #require(await ToneMediaDecoder.shared.renderPDFFirstPageThumbnail(data: pdfData, maxDimension: 200))
        #expect(thumb.width > 0 && thumb.height > 0)
        #expect(max(thumb.width, thumb.height) <= 200)

        // QuickLook temp store writes sanitized file and removes parent dir cleanly
        let media = ToneLoadedMedia(
            kind: .pdf,
            title: "Q4 Report",
            filename: "../../evil/report.pdf",
            mimeType: "application/pdf",
            data: pdfData
        )
        let tempURL = try #require(ToneQuickLookTempStore.writeTemporaryFile(for: media))
        #expect(tempURL.lastPathComponent == "report.pdf")
        #expect(FileManager.default.fileExists(atPath: tempURL.path))

        ToneQuickLookTempStore.removeTemporaryFile(at: tempURL)
        #expect(!FileManager.default.fileExists(atPath: tempURL.path))
    }

    @Test("ToneTypography resolves code font cleanly while honoring >= 12pt floor")
    func resolvesCodeFontWithinTypographyFloor() {
        #expect(ToneTypography.preferredCodeFontFamily == "IBM Plex Mono")
        _ = ToneTypography.resolvedCodeFont(size: 8.0, weight: .regular)
        _ = ToneTypography.font(for: .code, weight: .medium)
        #expect(ToneTypography.spec(for: .code).size >= ToneTypography.minimumPointSize)
    }

    // MARK: - Synthetic Fixture Builders

    private static func makeSyntheticPNG(width: Int, height: Int) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw NSError(domain: "ToneMarkdownAndMediaTests", code: 1)
        }
        ctx.setFillColor(red: 0.1, green: 0.4, blue: 0.7, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        guard let cgImage = ctx.makeImage() else {
            throw NSError(domain: "ToneMarkdownAndMediaTests", code: 2)
        }
        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            mutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            throw NSError(domain: "ToneMarkdownAndMediaTests", code: 3)
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else {
            throw NSError(domain: "ToneMarkdownAndMediaTests", code: 4)
        }
        return mutableData as Data
    }

    private static func makeSyntheticPDF(pageCount: Int) throws -> Data {
        let mutableData = NSMutableData()
        var mediaBox = CGRect(x: 0, y: 0, width: 300, height: 400)
        guard let consumer = CGDataConsumer(data: mutableData as CFMutableData),
              let ctx = CGContext(consumer: consumer, mediaBox: &mediaBox, nil) else {
            throw NSError(domain: "ToneMarkdownAndMediaTests", code: 5)
        }
        for _ in 0..<pageCount {
            ctx.beginPDFPage(nil)
            ctx.setFillColor(red: 0.95, green: 0.95, blue: 0.96, alpha: 1.0)
            ctx.fill(mediaBox)
            ctx.endPDFPage()
        }
        ctx.closePDF()
        return mutableData as Data
    }
}
