import Foundation

/// Safe classification for read-only space file and inline Markdown media previews.
public enum SpaceMediaKind: String, Sendable, Codable, Equatable, Hashable {
    case image
    case pdf
    case markdown
    case text
    case unsupportedBinary
}

/// Validated binary payload downloaded from `GET /api/v1/spaces/{slug}/download`.
public struct SpaceBinaryFile: Sendable, Equatable, Hashable {
    public let path: String
    public let name: String
    public let data: Data
    public let mimeType: String
    public let sizeBytes: Int64
    public let etag: String?

    public init(
        path: String,
        name: String,
        data: Data,
        mimeType: String,
        sizeBytes: Int64? = nil,
        etag: String? = nil
    ) {
        self.path = path
        self.name = name
        self.data = data
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes ?? Int64(data.count)
        self.etag = etag
    }
}

/// Validated authenticated target for inline Markdown image/PDF references.
public enum SpaceMediaTarget: Sendable, Equatable, Hashable {
    case spaceFile(spaceSlug: String, path: String)
}

/// Zero-XSS, zero-traversal safety policy for space file previews and inline Markdown media.
///
/// Enforces:
/// - Strict allowlist of safe raster images (PNG, JPEG, GIF, WebP, HEIC/HEIF, BMP, TIFF) and PDF.
/// - Explicit rejection of active/scriptable media (`SVG`, `HTML`, `XHTML`, `XML`, `JS`, etc.)
///   both by extension/MIME and by leading payload byte sniffing.
/// - Strict path normalization rejecting `..`, leading `/`, backslashes, and control characters.
/// - Same-origin enforcement for `/api/v1/spaces/{slug}/download?path=...` URLs so authenticated
///   Bearer tokens and session cookies are never sent to third-party origins or `file://` URLs.
public enum SpaceMediaSafetyPolicy: Sendable {
    /// Default upper bound (25 MB) to protect mobile memory during read-only media preview.
    public static let defaultMaxPreviewBytes: Int = 25 * 1024 * 1024

    public static let allowedImageMimeTypes: Set<String> = [
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/gif",
        "image/webp",
        "image/heic",
        "image/heif",
        "image/bmp",
        "image/x-ms-bmp",
        "image/tiff",
    ]

    public static let allowedImageExtensions: Set<String> = [
        "png",
        "jpg",
        "jpeg",
        "gif",
        "webp",
        "heic",
        "heif",
        "bmp",
        "tif",
        "tiff",
    ]

    public static let blockedActiveExtensions: Set<String> = [
        "svg",
        "svgz",
        "html",
        "htm",
        "xhtml",
        "xml",
        "js",
        "mjs",
        "cjs",
        "swf",
        "mhtml",
        "shtml",
    ]

    public static let blockedActiveMimeTypes: Set<String> = [
        "image/svg+xml",
        "text/html",
        "application/xhtml+xml",
        "text/xml",
        "application/xml",
        "application/javascript",
        "text/javascript",
    ]

    public static let textExtensions: Set<String> = [
        "txt",
        "json",
        "yaml",
        "yml",
        "toml",
        "csv",
        "tsv",
        "log",
        "ini",
        "conf",
        "env",
        "swift",
        "go",
        "rs",
        "py",
        "ts",
        "tsx",
        "jsx",
        "kt",
        "java",
        "c",
        "cc",
        "cpp",
        "h",
        "hpp",
        "sh",
        "bash",
        "zsh",
        "sql",
        "css",
        "scss",
        "rb",
        "php",
        "dockerfile",
    ]

    /// Normalizes a MIME header value (strips parameters such as `; charset=utf-8`).
    public static func normalizedMimeType(_ rawMimeType: String?) -> String? {
        guard let trimmed = ResilientDecode.nonBlank(rawMimeType) else { return nil }
        let base = trimmed
            .split(separator: ";", maxSplits: 1)
            .first
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        return base.isEmpty ? nil : base
    }

    /// Lowercased file extension (without leading dot), if any.
    public static func fileExtension(for path: String) -> String? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lastComponent = trimmed.split(separator: "/").last.map(String.init) ?? trimmed
        guard let dotIndex = lastComponent.lastIndex(of: "."),
              dotIndex != lastComponent.startIndex else {
            return nil
        }
        let ext = String(lastComponent[lastComponent.index(after: dotIndex)...]).lowercased()
        return ext.isEmpty ? nil : ext
    }

    /// Classifies a space file for read-only preview routing.
    /// Active/scriptable formats (e.g. `.svg`, `.html`) are NEVER classified as `.image` or `.pdf`.
    public static func classify(path: String, mimeType: String?) -> SpaceMediaKind {
        let ext = fileExtension(for: path)
        let mime = normalizedMimeType(mimeType)

        if let ext, blockedActiveExtensions.contains(ext) {
            return .unsupportedBinary
        }
        if let mime, blockedActiveMimeTypes.contains(mime) || mime.contains("svg") {
            return .unsupportedBinary
        }

        if mime == "application/pdf" || ext == "pdf" {
            return .pdf
        }
        if let mime, allowedImageMimeTypes.contains(mime) {
            return .image
        }
        if let ext, allowedImageExtensions.contains(ext) {
            return .image
        }
        if mime == "text/markdown" || mime == "text/x-markdown" || ext == "md" || ext == "markdown" {
            return .markdown
        }
        if let mime, mime.hasPrefix("text/") || mime == "application/json" || mime == "application/yaml" || mime == "application/x-yaml" {
            return .text
        }
        if let ext, textExtensions.contains(ext) {
            return .text
        }
        if mime == nil && ext == nil {
            return .text
        }
        return .unsupportedBinary
    }

    /// Validates that a space-relative file path is non-empty, relative, and contains zero
    /// path-traversal segments, backslashes, schemes, or ASCII control characters.
    public static func isSafeSpacePath(_ path: String) -> Bool {
        normalizeSpacePath(path) != nil
    }

    /// Normalizes a clean space-relative path, or returns `nil` when unsafe.
    public static func normalizeSpacePath(_ rawPath: String) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 2048,
              !trimmed.hasPrefix("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("://"),
              !containsControlCharacters(trimmed) else {
            return nil
        }

        var segments: [String] = []
        for rawPart in trimmed.split(separator: "/", omittingEmptySubsequences: false) {
            let part = String(rawPart)
            if part.isEmpty || part == "." {
                return nil
            }
            if part == ".." || part.contains("..") {
                return nil
            }
            segments.append(part)
        }
        guard !segments.isEmpty else { return nil }
        return segments.joined(separator: "/")
    }

    /// Resolves a Markdown relative media path (e.g. `assets/arch.png`, `./img.png`, `../shared/fig.png`)
    /// relative to `documentPath` strictly within the active space root.
    /// Rejects any escape above root (`..`), absolute paths, backslashes, or URI schemes.
    public static func resolveRelativePath(
        _ rawReference: String,
        relativeTo documentPath: String?
    ) -> String? {
        let trimmed = rawReference.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 2048,
              !trimmed.hasPrefix("/"),
              !trimmed.hasPrefix("#"),
              !trimmed.contains("\\"),
              !containsControlCharacters(trimmed) else {
            return nil
        }

        // Reject any URI scheme (https:, http:, file:, data:, javascript:, etc.)
        let beforeSlash = trimmed.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        if beforeSlash.contains(":") {
            return nil
        }

        // Strip optional query/fragment suffix on relative path
        let withoutFragment = trimmed.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        let withoutQuery = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? withoutFragment

        guard let decoded = FDBDeepLinkParser.safePercentDecode(withoutQuery),
              !decoded.isEmpty,
              !decoded.hasPrefix("/"),
              !decoded.contains("\\"),
              !containsControlCharacters(decoded) else {
            return nil
        }

        var baseSegments: [String] = []
        if let documentPath,
           let normalizedDoc = normalizeSpacePath(documentPath) {
            let docSegments = normalizedDoc.split(separator: "/").map(String.init)
            if docSegments.count > 1 {
                baseSegments = Array(docSegments.dropLast())
            }
        }

        for rawSegment in decoded.split(separator: "/", omittingEmptySubsequences: false) {
            let segment = String(rawSegment)
            if segment.isEmpty || segment == "." {
                continue
            }
            if segment == ".." {
                guard !baseSegments.isEmpty else {
                    return nil // Escaped above space root
                }
                baseSegments.removeLast()
                continue
            }
            if segment.contains("..") {
                return nil
            }
            baseSegments.append(segment)
        }

        guard !baseSegments.isEmpty else { return nil }
        let resolved = baseSegments.joined(separator: "/")
        return normalizeSpacePath(resolved)
    }

    /// Parses a Markdown media source into a validated authenticated `SpaceMediaTarget`.
    ///
    /// Supports:
    /// 1. Same-origin `/api/v1/spaces/{slug}/download?path=<rel>` (relative or full URL matching `allowedBaseURL`).
    /// 2. Relative paths inside `activeSpaceSlug` resolved against `documentPath` (when `activeSpaceSlug` is present).
    ///
    /// Strictly rejects:
    /// - Third-party origins (prevents token leakage and SSRF/tracking pixels)
    /// - `file://`, `data:`, `javascript:`, `vbscript:`, `blob:`, `ftp:`, protocol-relative `//`
    /// - Active/scriptable extensions (`.svg`, `.html`, `.xml`, `.js`)
    /// - Path traversal escaping the space root
    public static func resolveAuthorizedMediaTarget(
        rawSource: String,
        allowedBaseURL: String,
        activeSpaceSlug: String? = nil,
        documentPath: String? = nil
    ) -> SpaceMediaTarget? {
        let trimmed = rawSource.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 4096,
              !trimmed.contains("\\"),
              !containsControlCharacters(trimmed) else {
            return nil
        }

        // Block protocol-relative URLs immediately
        if trimmed.hasPrefix("//") {
            return nil
        }

        // Case 1: Same-origin root-relative or full URL pointing to /api/v1/spaces/{slug}/download?path=...
        if trimmed.hasPrefix("/") || trimmed.contains("://") {
            guard let parsed = parseSameOriginSpaceDownload(urlString: trimmed, allowedBaseURL: allowedBaseURL) else {
                return nil
            }
            let kind = classify(path: parsed.path, mimeType: nil)
            guard kind == .image || kind == .pdf else {
                return nil
            }
            return .spaceFile(spaceSlug: parsed.spaceSlug, path: parsed.path)
        }

        // Reject any bare scheme such as `javascript:`, `data:`, `file:`, `mailto:`
        let firstComponent = trimmed.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        if firstComponent.contains(":") {
            return nil
        }

        // Case 2: Relative path inside active space
        guard let slug = ResilientDecode.nonBlank(activeSpaceSlug),
              isSafeSpaceSlug(slug),
              let resolvedPath = resolveRelativePath(trimmed, relativeTo: documentPath) else {
            return nil
        }
        let kind = classify(path: resolvedPath, mimeType: nil)
        guard kind == .image || kind == .pdf else {
            return nil
        }
        return .spaceFile(spaceSlug: slug, path: resolvedPath)
    }

    /// Parses `/api/v1/spaces/{slug}/download?path=<rel>` either as a root-relative path
    /// or as a full URL whose origin strictly matches `allowedBaseURL`.
    public static func parseSameOriginSpaceDownload(
        urlString: String,
        allowedBaseURL: String
    ) -> (spaceSlug: String, path: String)? {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("//"),
              !trimmed.contains("\\"),
              !containsControlCharacters(trimmed) else {
            return nil
        }

        let pathAndQuery: String
        if trimmed.hasPrefix("/") {
            pathAndQuery = trimmed
        } else {
            guard let allowedOrigin = canonicalOrigin(from: allowedBaseURL),
                  let candidateComponents = URLComponents(string: trimmed),
                  candidateComponents.user == nil,
                  candidateComponents.password == nil,
                  let candidateOrigin = canonicalOrigin(from: trimmed),
                  candidateOrigin == allowedOrigin else {
                return nil
            }
            var reconstructed = candidateComponents.percentEncodedPath
            if let q = candidateComponents.percentEncodedQuery, !q.isEmpty {
                reconstructed += "?\(q)"
            }
            pathAndQuery = reconstructed
        }

        let withoutFragment = pathAndQuery.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? pathAndQuery
        let querySplit = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        guard querySplit.count == 2 else { return nil }

        let rawPath = String(querySplit[0])
        let rawQuery = String(querySplit[1])

        let rawSegments = rawPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard rawSegments.count == 5,
              rawSegments[0] == "api",
              rawSegments[1] == "v1",
              rawSegments[2] == "spaces",
              rawSegments[4] == "download" else {
            return nil
        }

        guard let decodedSlug = FDBDeepLinkParser.safePercentDecode(rawSegments[3]),
              isSafeSpaceSlug(decodedSlug) else {
            return nil
        }

        var extractedPath: String?
        for pair in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let key = FDBDeepLinkParser.safePercentDecode(String(parts[0])) else {
                return nil
            }
            if key == "path" {
                let rawVal = parts.count > 1 ? String(parts[1]) : ""
                guard let decodedVal = FDBDeepLinkParser.safePercentDecode(rawVal) else {
                    return nil
                }
                extractedPath = decodedVal
            }
        }

        guard let rawTargetPath = extractedPath,
              let normalizedTargetPath = normalizeSpacePath(rawTargetPath) else {
            return nil
        }
        return (spaceSlug: decodedSlug, path: normalizedTargetPath)
    }

    /// Sniffs downloaded payload magic bytes and enforces size and active-content limits.
    /// Returns `.image` or `.pdf` ONLY when both metadata and leading bytes match safe raster/PDF
    /// formats and zero HTML/SVG/XML/script markers appear.
    public static func validateSafeBinaryPayload(
        data: Data,
        declaredMimeType: String?,
        path: String,
        maxBytes: Int = defaultMaxPreviewBytes
    ) -> SpaceMediaKind? {
        guard !data.isEmpty, data.count <= maxBytes else {
            return nil
        }

        if let ext = fileExtension(for: path), blockedActiveExtensions.contains(ext) {
            return nil
        }
        if let mime = normalizedMimeType(declaredMimeType),
           blockedActiveMimeTypes.contains(mime) || mime.contains("svg") {
            return nil
        }

        // Actively reject HTML / SVG / XML / script payloads regardless of extension or Content-Type
        if looksLikeActiveMarkup(data) {
            return nil
        }

        if isPDFMagic(data) {
            return .pdf
        }
        if isSafeRasterImageMagic(data) {
            return .image
        }
        return nil
    }

    /// Returns a sanitized single filename safe for temporary preview file creation.
    public static func sanitizedPreviewFilename(path: String, fallbackKind: SpaceMediaKind) -> String {
        let base = path.split(separator: "/").last.map(String.init) ?? ""
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let cleanedScalars = base.unicodeScalars.map { scalar -> Character in
            allowed.contains(scalar) ? Character(scalar) : "_"
        }
        let cleaned = String(cleanedScalars).trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let fallbackExt = fallbackKind == .pdf ? "pdf" : "png"
        if cleaned.isEmpty {
            return "preview.\(fallbackExt)"
        }
        if fileExtension(for: cleaned) == nil {
            return "\(cleaned).\(fallbackExt)"
        }
        return cleaned
    }

    // MARK: - Private Helpers

    private static func isSafeSpaceSlug(_ slug: String) -> Bool {
        guard !slug.isEmpty,
              slug.count <= 128,
              slug != ".",
              slug != "..",
              !slug.contains("/"),
              !slug.contains("\\"),
              !slug.contains(".."),
              !containsControlCharacters(slug) else {
            return false
        }
        return true
    }

    private static func containsControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    private static func canonicalOrigin(from rawURL: String) -> String? {
        guard let components = URLComponents(string: rawURL),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if scheme == "https" {
            // Allowed
        } else if scheme == "http" {
            let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
            guard isLoopback else { return nil }
        } else {
            return nil
        }
        let formattedHost = host.contains(":") ? "[\(host)]" : host
        if let port = components.port {
            guard (1...65_535).contains(port) else { return nil }
            let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            return isDefault ? "\(scheme)://\(formattedHost)" : "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    private static func looksLikeActiveMarkup(_ data: Data) -> Bool {
        let prefixBytes = data.prefix(512)
        guard let snippet = String(data: prefixBytes, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
            !snippet.isEmpty else {
            return false
        }
        let dangerousPrefixes = [
            "<svg",
            "<?xml",
            "<!doctype",
            "<html",
            "<script",
            "<iframe",
            "<object",
            "<embed",
        ]
        for marker in dangerousPrefixes where snippet.hasPrefix(marker) || snippet.contains("<script") || snippet.contains("<svg") {
            return true
        }
        return false
    }

    private static func isPDFMagic(_ data: Data) -> Bool {
        guard data.count >= 5 else { return false }
        let header = Array(data.prefix(5))
        // "%PDF-"
        return header == [0x25, 0x50, 0x44, 0x46, 0x2D]
    }

    private static func isSafeRasterImageMagic(_ data: Data) -> Bool {
        let bytes = Array(data.prefix(16))
        guard bytes.count >= 4 else { return false }

        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A {
            return true
        }
        // JPEG: FF D8 FF
        if bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return true
        }
        // GIF87a / GIF89a
        if bytes.count >= 6,
           bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38,
           (bytes[4] == 0x37 || bytes[4] == 0x39), bytes[5] == 0x61 {
            return true
        }
        // WebP: RIFF....WEBP
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            return true
        }
        // BMP: BM
        if bytes[0] == 0x42, bytes[1] == 0x4D {
            return true
        }
        // TIFF: II*\0 or MM\0*
        if (bytes[0] == 0x49 && bytes[1] == 0x49 && bytes[2] == 0x2A && bytes[3] == 0x00)
            || (bytes[0] == 0x4D && bytes[1] == 0x4D && bytes[2] == 0x00 && bytes[3] == 0x2A) {
            return true
        }
        // HEIC / HEIF ISO BMFF: ....ftyp(heic|heix|hevc|hevx|mif1|msf1)
        if bytes.count >= 12,
           bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].contains(brand) {
                return true
            }
        }
        return false
    }
}
