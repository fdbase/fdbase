import FDBCore
import Foundation
import Testing

@Suite("SpaceMediaSafetyPolicy & Binary Preview Security")
struct SpaceMediaSafetyTests {
    @Test("Classifies safe raster images, PDF, Markdown, text, and blocks active SVG/HTML")
    func classifiesFilesAndBlocksActiveFormats() {
        #expect(SpaceMediaSafetyPolicy.classify(path: "assets/arch.png", mimeType: "image/png") == .image)
        #expect(SpaceMediaSafetyPolicy.classify(path: "photos/board.JPG", mimeType: nil) == .image)
        #expect(SpaceMediaSafetyPolicy.classify(path: "shots/capture.webp", mimeType: "image/webp") == .image)
        #expect(SpaceMediaSafetyPolicy.classify(path: "shots/mobile.heic", mimeType: "image/heic") == .image)
        #expect(SpaceMediaSafetyPolicy.classify(path: "reports/q4.pdf", mimeType: "application/pdf") == .pdf)
        #expect(SpaceMediaSafetyPolicy.classify(path: "docs/spec.md", mimeType: "text/markdown; charset=utf-8") == .markdown)
        #expect(SpaceMediaSafetyPolicy.classify(path: "notes/plan.txt", mimeType: "text/plain") == .text)

        // Active / scriptable formats must NEVER be classified as previewable image/pdf
        #expect(SpaceMediaSafetyPolicy.classify(path: "evil/xss.svg", mimeType: "image/svg+xml") == .unsupportedBinary)
        #expect(SpaceMediaSafetyPolicy.classify(path: "evil/xss.svg", mimeType: "image/png") == .unsupportedBinary)
        #expect(SpaceMediaSafetyPolicy.classify(path: "evil/page.html", mimeType: "text/html") == .unsupportedBinary)
        #expect(SpaceMediaSafetyPolicy.classify(path: "evil/payload.xml", mimeType: "application/xml") == .unsupportedBinary)
        #expect(SpaceMediaSafetyPolicy.classify(path: "evil/script.js", mimeType: "application/javascript") == .unsupportedBinary)
    }

    @Test("Resolves relative paths inside space root and blocks traversal or schemes")
    func resolvesRelativePathsSafely() {
        #expect(
            SpaceMediaSafetyPolicy.resolveRelativePath("assets/arch.png", relativeTo: "docs/spec.md")
                == "docs/assets/arch.png"
        )
        #expect(
            SpaceMediaSafetyPolicy.resolveRelativePath("./diagram.png", relativeTo: "docs/spec.md")
                == "docs/diagram.png"
        )
        #expect(
            SpaceMediaSafetyPolicy.resolveRelativePath("../shared/chart.png", relativeTo: "docs/specs/v1.md")
                == "docs/shared/chart.png"
        )
        #expect(
            SpaceMediaSafetyPolicy.resolveRelativePath("report.pdf#page=2", relativeTo: "docs/index.md")
                == "docs/report.pdf"
        )

        // Escapes above space root or uses unsafe schemes
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("../../etc/passwd", relativeTo: "docs/spec.md") == nil)
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("/etc/passwd", relativeTo: "docs/spec.md") == nil)
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("file:///etc/passwd", relativeTo: "docs/spec.md") == nil)
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("javascript:alert(1)", relativeTo: "docs/spec.md") == nil)
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("data:image/png;base64,AAA", relativeTo: "docs/spec.md") == nil)
        #expect(SpaceMediaSafetyPolicy.resolveRelativePath("assets\\evil.png", relativeTo: "docs/spec.md") == nil)
    }

    @Test("Enforces same-origin allowlist for authenticated space media downloads")
    func enforcesSameOriginAllowlist() {
        let baseURL = "https://team.example.com"

        let relativeTarget = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
            rawSource: "images/arch.png",
            allowedBaseURL: baseURL,
            activeSpaceSlug: "eng",
            documentPath: "docs/design.md"
        )
        #expect(relativeTarget == .spaceFile(spaceSlug: "eng", path: "docs/images/arch.png"))

        let rootRelativeDownload = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
            rawSource: "/api/v1/spaces/eng/download?path=reports%2Fq4.pdf",
            allowedBaseURL: baseURL
        )
        #expect(rootRelativeDownload == .spaceFile(spaceSlug: "eng", path: "reports/q4.pdf"))

        let sameOriginFullURL = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
            rawSource: "https://team.example.com/api/v1/spaces/eng/download?path=charts%2Fq4.png",
            allowedBaseURL: baseURL
        )
        #expect(sameOriginFullURL == .spaceFile(spaceSlug: "eng", path: "charts/q4.png"))

        // Blocked targets: cross-origin, non-HTTPS, file://, data:, SVG, traversal, protocol-relative
        let blockedSources = [
            "https://evil.example.net/api/v1/spaces/eng/download?path=charts/q4.png",
            "http://team.example.com/api/v1/spaces/eng/download?path=charts/q4.png",
            "//evil.example.net/chart.png",
            "file:///tmp/secret.png",
            "data:image/png;base64,iVBORw0KGgo=",
            "javascript:alert(1)",
            "/api/v1/spaces/eng/download?path=../../etc/passwd",
            "/api/v1/spaces/eng/download?path=evil/xss.svg",
            "evil/xss.svg",
            "https://user:pass@team.example.com/api/v1/spaces/eng/download?path=a.png",
        ]
        for bad in blockedSources {
            let target = SpaceMediaSafetyPolicy.resolveAuthorizedMediaTarget(
                rawSource: bad,
                allowedBaseURL: baseURL,
                activeSpaceSlug: "eng",
                documentPath: "docs/design.md"
            )
            #expect(target == nil, "Expected \(bad) to be blocked")
        }
    }

    @Test("Validates magic bytes and rejects disguised SVG/HTML and oversized payloads")
    func validatesMagicBytesAndRejectsSpoofedPayloads() {
        let pngHeader = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: pngHeader,
                declaredMimeType: "image/png",
                path: "a.png"
            ) == .image
        )

        let jpegHeader = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: jpegHeader,
                declaredMimeType: "image/jpeg",
                path: "photo.jpg"
            ) == .image
        )

        let pdfHeader = Data("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n".utf8)
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: pdfHeader,
                declaredMimeType: "application/pdf",
                path: "manual.pdf"
            ) == .pdf
        )

        // Disguised SVG/HTML pretending to be PNG must be rejected
        let disguisedSVG = Data(#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>"#.utf8)
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: disguisedSVG,
                declaredMimeType: "image/png",
                path: "innocent.png"
            ) == nil
        )

        let disguisedHTML = Data("<!DOCTYPE html><html><script>alert(1)</script></html>".utf8)
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: disguisedHTML,
                declaredMimeType: "application/pdf",
                path: "fake.pdf"
            ) == nil
        )

        // Size cap enforcement
        #expect(
            SpaceMediaSafetyPolicy.validateSafeBinaryPayload(
                data: pngHeader,
                declaredMimeType: "image/png",
                path: "a.png",
                maxBytes: 4
            ) == nil
        )
    }
}
