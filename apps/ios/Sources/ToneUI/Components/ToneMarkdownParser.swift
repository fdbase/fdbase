import Foundation

/// Column alignment parsed from a GFM Markdown table separator row.
public enum ToneMarkdownColumnAlignment: String, Sendable, Equatable, Hashable {
    case leading
    case center
    case trailing
}

/// Structured GFM pipe table AST node.
public struct ToneMarkdownTable: Sendable, Equatable, Hashable {
    public let headers: [String]
    public let alignments: [ToneMarkdownColumnAlignment]
    public let rows: [[String]]

    public init(
        headers: [String],
        alignments: [ToneMarkdownColumnAlignment],
        rows: [[String]]
    ) {
        self.headers = headers
        self.alignments = alignments
        self.rows = rows
    }
}

/// Standalone inline media reference parsed from Markdown `![alt](source)`.
public struct ToneMarkdownMediaReference: Sendable, Equatable, Hashable {
    public let alt: String
    public let source: String
    public let title: String?

    public init(alt: String, source: String, title: String? = nil) {
        self.alt = alt
        self.source = source
        self.title = title
    }
}

/// Block-level AST produced by ``ToneMarkdownParser``.
public enum ToneMarkdownBlock: Sendable, Equatable, Hashable {
    case heading(level: Int, text: String)
    case quote(String)
    case bullet(String)
    case orderedItem(number: Int, text: String)
    case thematicBreak
    case codeBlock(language: String?, code: String)
    case table(ToneMarkdownTable)
    case media(ToneMarkdownMediaReference)
    case paragraph(String)
}

/// Stable `Identifiable` + `Equatable` Markdown block keyed by its invariant UTF-8 start offset
/// so SwiftUI `ForEach` + `EquatableView` skip `O(N)` diffing on frozen blocks during 120Hz streaming.
public struct ToneIdentifiedMarkdownBlock: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let startUTF8Offset: Int
    public let consumedUTF8Bytes: Int
    public let isClosedFence: Bool
    public let block: ToneMarkdownBlock

    public init(
        id: String? = nil,
        startUTF8Offset: Int,
        consumedUTF8Bytes: Int,
        isClosedFence: Bool = true,
        block: ToneMarkdownBlock
    ) {
        self.id = id ?? "md_blk_\(startUTF8Offset)"
        self.startUTF8Offset = startUTF8Offset
        self.consumedUTF8Bytes = consumedUTF8Bytes
        self.isClosedFence = isClosedFence
        self.block = block
    }
}

/// Incremental `O(1)/token` Markdown block accumulator for 120Hz SSE streaming.
///
/// Closed upstream blocks are permanently frozen in `frozenBlocks` with invariant UTF-8 offset IDs;
/// each `append(_:)` only re-parses the trailing `tailBuffer` (`O(|activeBlock|)`).
public struct StreamingMarkdownAccumulator: Sendable, Equatable {
    public private(set) var rawText: String = ""
    public private(set) var frozenBlocks: [ToneIdentifiedMarkdownBlock] = []
    public private(set) var activeTailBlocks: [ToneIdentifiedMarkdownBlock] = []
    public private(set) var lastReparsedUTF8Bytes: Int = 0

    private var tailBuffer: String = ""
    private var tailBaseUTF8Offset: Int = 0

    public var blocks: [ToneIdentifiedMarkdownBlock] {
        frozenBlocks + activeTailBlocks
    }

    public init(initialText: String = "") {
        if !initialText.isEmpty {
            append(initialText)
        }
    }

    public mutating func reset(to text: String = "") {
        rawText = ""
        frozenBlocks = []
        activeTailBlocks = []
        tailBuffer = ""
        tailBaseUTF8Offset = 0
        lastReparsedUTF8Bytes = 0
        if !text.isEmpty {
            append(text)
        }
    }

    public mutating func append(_ delta: String) {
        guard !delta.isEmpty else { return }
        rawText.append(delta)
        tailBuffer.append(delta)
        lastReparsedUTF8Bytes = tailBuffer.utf8.count

        let parsedTail = ToneMarkdownParser.parseIdentified(tailBuffer, baseUTF8Offset: tailBaseUTF8Offset)

        // Keep at least the trailing 2 blocks in `tailBuffer` so multi-line transitions
        // (e.g., a header row becoming a GFM table once `| --- |` arrives on the next line)
        // never freeze prematurely, while all earlier closed blocks freeze permanently.
        if parsedTail.count > 2 {
            let freezeLimit = parsedTail.count - 2
            var canFreezeCount = 0
            for candidate in parsedTail.prefix(freezeLimit) {
                guard candidate.isClosedFence else { break }
                canFreezeCount += 1
            }

            if canFreezeCount > 0 {
                let bytesToDrop = parsedTail[canFreezeCount].startUTF8Offset - tailBaseUTF8Offset
                if bytesToDrop > 0 && bytesToDrop <= tailBuffer.utf8.count {
                    frozenBlocks.append(contentsOf: parsedTail.prefix(canFreezeCount))
                    let utf8View = tailBuffer.utf8
                    let newStart = utf8View.index(utf8View.startIndex, offsetBy: bytesToDrop)
                    tailBuffer = String(tailBuffer[newStart...])
                    tailBaseUTF8Offset += bytesToDrop
                    activeTailBlocks = Array(parsedTail.dropFirst(canFreezeCount))
                    return
                }
            }
        }

        activeTailBlocks = parsedTail
    }
}

/// Zero-dependency native Swift 6 GFM block parser with streaming-safe fenced code blocks,
/// aligned pipe tables, standalone inline media references, and strict inline URI sanitization.
public enum ToneMarkdownParser: Sendable {
    private static let allowedInlineLinkSchemes: Set<String> = [
        "https",
        "http",
        "mailto",
        "fdb",
    ]

    /// Parses Markdown text into an ordered array of ``ToneMarkdownBlock`` nodes.
    public static func parse(_ rawContent: String) -> [ToneMarkdownBlock] {
        parseIdentified(rawContent, baseUTF8Offset: 0).map(\.block)
    }

    /// Parses Markdown text into identified blocks carrying invariant UTF-8 start offsets for `O(1)/token` streaming.
    public static func parseIdentified(
        _ rawContent: String,
        baseUTF8Offset: Int = 0
    ) -> [ToneIdentifiedMarkdownBlock] {
        let slices = splitLinesWithUTF8Offsets(rawContent)
        let lines = slices.map(\.content)

        var rawBlocks: [(startByte: Int, isClosedFence: Bool, block: ToneMarkdownBlock)] = []
        var paragraphBuffer: [String] = []
        var paragraphStartByte = 0

        func flushParagraph() {
            if !paragraphBuffer.isEmpty {
                rawBlocks.append((
                    startByte: paragraphStartByte,
                    isClosedFence: true,
                    block: .paragraph(paragraphBuffer.joined(separator: "\n"))
                ))
                paragraphBuffer.removeAll(keepingCapacity: true)
            }
        }

        var index = 0
        while index < lines.count {
            let rawLine = lines[index]
            let lineStartByte = slices[index].startByte
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                flushParagraph()
                index += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~, >= 3 markers; streaming-safe if unclosed at EOF)
            if let fence = parseOpeningFence(rawLine) {
                flushParagraph()
                var codeLines: [String] = []
                var isClosed = false
                index += 1
                while index < lines.count {
                    let candidate = lines[index]
                    if isClosingFence(candidate, marker: fence.marker, minCount: fence.count) {
                        isClosed = true
                        index += 1
                        break
                    }
                    codeLines.append(candidate)
                    index += 1
                }
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: isClosed,
                    block: .codeBlock(
                        language: fence.language,
                        code: codeLines.joined(separator: "\n")
                    )
                ))
                continue
            }

            // 2. GFM Table (header row + valid separator row)
            if index + 1 < lines.count,
               let parsedTable = parseTable(lines: lines, startIndex: index) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .table(parsedTable.table)
                ))
                index = parsedTable.nextIndex
                continue
            }

            // 3. ATX Heading (# .. ######)
            if let heading = parseHeading(trimmed) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .heading(level: heading.level, text: heading.text)
                ))
                index += 1
                continue
            }

            // 4. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .thematicBreak
                ))
                index += 1
                continue
            }

            // 5. Blockquote (coalesce consecutive `>` lines)
            if trimmed.hasPrefix(">") {
                flushParagraph()
                var quoteLines: [String] = []
                while index < lines.count {
                    let qt = lines[index].trimmingCharacters(in: .whitespaces)
                    guard qt.hasPrefix(">") else { break }
                    let body = qt.dropFirst()
                    let cleaned = body.hasPrefix(" ") ? String(body.dropFirst()) : String(body)
                    quoteLines.append(cleaned)
                    index += 1
                }
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .quote(quoteLines.joined(separator: "\n"))
                ))
                continue
            }

            // 6. Unordered bullet list item
            if let bulletText = parseBullet(trimmed) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .bullet(bulletText)
                ))
                index += 1
                continue
            }

            // 7. Ordered list item (`1. item`)
            if let ordered = parseOrderedItem(trimmed) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .orderedItem(number: ordered.number, text: ordered.text)
                ))
                index += 1
                continue
            }

            // 8. Standalone inline image/PDF reference `![alt](src)`
            if let mediaRef = parseStandaloneMedia(trimmed) {
                flushParagraph()
                rawBlocks.append((
                    startByte: lineStartByte,
                    isClosedFence: true,
                    block: .media(mediaRef)
                ))
                index += 1
                continue
            }

            // 9. Plain paragraph line
            if paragraphBuffer.isEmpty {
                paragraphStartByte = lineStartByte
            }
            paragraphBuffer.append(rawLine)
            index += 1
        }

        flushParagraph()

        let totalBytes = rawContent.utf8.count
        var identified: [ToneIdentifiedMarkdownBlock] = []
        identified.reserveCapacity(rawBlocks.count)
        for idx in 0..<rawBlocks.count {
            let entry = rawBlocks[idx]
            let nextByte = (idx + 1 < rawBlocks.count) ? rawBlocks[idx + 1].startByte : totalBytes
            let startOffset = baseUTF8Offset + entry.startByte
            identified.append(
                ToneIdentifiedMarkdownBlock(
                    startUTF8Offset: startOffset,
                    consumedUTF8Bytes: max(0, nextByte - entry.startByte),
                    isClosedFence: entry.isClosedFence,
                    block: entry.block
                )
            )
        }
        return identified
    }

    private struct LineSlice {
        let startByte: Int
        let content: String
    }

    private static func splitLinesWithUTF8Offsets(_ rawContent: String) -> [LineSlice] {
        var slices: [LineSlice] = []
        let scalars = rawContent.unicodeScalars
        var lineStart = scalars.startIndex
        var lineStartByte = 0
        var byteCursor = 0
        var idx = scalars.startIndex

        while idx < scalars.endIndex {
            let scalar = scalars[idx]
            if scalar == "\r" {
                let content = String(rawContent[lineStart..<idx])
                slices.append(LineSlice(startByte: lineStartByte, content: content))
                let nextIdx = scalars.index(after: idx)
                if nextIdx < scalars.endIndex && scalars[nextIdx] == "\n" {
                    byteCursor += 2
                    idx = scalars.index(after: nextIdx)
                } else {
                    byteCursor += 1
                    idx = nextIdx
                }
                lineStart = idx
                lineStartByte = byteCursor
            } else if scalar == "\n" {
                let content = String(rawContent[lineStart..<idx])
                slices.append(LineSlice(startByte: lineStartByte, content: content))
                byteCursor += 1
                idx = scalars.index(after: idx)
                lineStart = idx
                lineStartByte = byteCursor
            } else {
                byteCursor += scalar.utf8.count
                idx = scalars.index(after: idx)
            }
        }

        let trailing = String(rawContent[lineStart..<scalars.endIndex])
        slices.append(LineSlice(startByte: lineStartByte, content: trailing))
        return slices
    }

    /// Strips dangerous URI schemes (`javascript:`, `data:`, `file:`, `vbscript:`, `blob:`,
    /// protocol-relative `//`) from inline Markdown links `[label](url)` and CommonMark
    /// angle-bracket autolinks `<scheme:...>` while preserving literal backtick code spans untouched.
    public static func sanitizeInlineMarkdown(_ input: String) -> String {
        guard input.contains("](") || input.contains("<") else { return input }

        let chars = Array(input)
        let count = chars.count
        var output = String()
        output.reserveCapacity(count)

        var i = 0
        var inCodeSpan = false
        var codeTickCount = 0

        while i < count {
            // Preserve inline backtick code spans verbatim
            if chars[i] == "`" {
                var ticks = 0
                while i + ticks < count && chars[i + ticks] == "`" {
                    ticks += 1
                }
                if !inCodeSpan {
                    inCodeSpan = true
                    codeTickCount = ticks
                } else if ticks == codeTickCount {
                    inCodeSpan = false
                    codeTickCount = 0
                }
                output.append(contentsOf: chars[i..<(i + ticks)])
                i += ticks
                continue
            }

            if !inCodeSpan && chars[i] == "[" {
                if let match = parseInlineLink(chars: chars, openBracketIndex: i) {
                    if isSafeInlineLinkDestination(match.destination) {
                        output.append(contentsOf: chars[i..<match.endIndex])
                    } else {
                        // Neutralize unsafe link to plain label text
                        output.append(match.label)
                    }
                    i = match.endIndex
                    continue
                }
            }

            if !inCodeSpan && chars[i] == "<" {
                if let autolink = parseAngleBracketAutolink(chars: chars, openAngleIndex: i) {
                    if isSafeInlineLinkDestination(autolink.destination) {
                        output.append(contentsOf: chars[i..<autolink.endIndex])
                    } else {
                        // Strip angle brackets so CommonMark does not parse an active autolink
                        output.append(autolink.destination)
                    }
                    i = autolink.endIndex
                    continue
                }
            }

            output.append(chars[i])
            i += 1
        }

        return output
    }

    /// Parses inline Markdown into an `AttributedString` with two-layer URI sanitization:
    /// 1. Pre-sanitizes unsafe `[label](dest)` links and `<scheme:...>` autolinks.
    /// 2. Walks every parsed `AttributedString` run and clears `.link` on any URL outside the
    ///    strict allowlist (`https`/`http` with non-empty host, `mailto`, `fdb`).
    public static func sanitizedAttributedInline(_ rawText: String) -> AttributedString {
        let sanitized = sanitizeInlineMarkdown(rawText)
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
        var attributed = (try? AttributedString(markdown: sanitized, options: options)) ?? AttributedString(sanitized)

        var unsafeRanges: [Range<AttributedString.Index>] = []
        for run in attributed.runs {
            if let url = run.link, !isSafeInlineLinkURL(url) {
                unsafeRanges.append(run.range)
            }
        }
        for range in unsafeRanges {
            attributed[range].link = nil
        }
        return attributed
    }

    /// Returns `true` only when a parsed `URL` satisfies the inline link scheme allowlist.
    public static func isSafeInlineLinkURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              allowedInlineLinkSchemes.contains(scheme) else {
            return false
        }
        return isSafeInlineLinkDestination(url.absoluteString)
    }

    /// Returns `true` only when a Markdown link destination uses an explicitly allowed safe scheme.
    public static func isSafeInlineLinkDestination(_ rawDestination: String) -> Bool {
        let trimmed = rawDestination.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= 4096,
              !trimmed.hasPrefix("//"),
              !trimmed.contains("\\"),
              !containsControlCharacters(trimmed) else {
            return false
        }

        let unwrapped: String
        if trimmed.hasPrefix("<") && trimmed.hasSuffix(">") && trimmed.count >= 2 {
            unwrapped = String(trimmed.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            unwrapped = trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
        }
        guard !unwrapped.isEmpty else { return false }

        // Reject any scheme not in allowlist
        if let colonIndex = unwrapped.firstIndex(of: ":") {
            let scheme = String(unwrapped[..<colonIndex]).lowercased()
            guard allowedInlineLinkSchemes.contains(scheme) else {
                return false
            }
            if scheme == "http" || scheme == "https" {
                guard let components = URLComponents(string: unwrapped),
                      components.user == nil,
                      components.password == nil,
                      let host = components.host, !host.isEmpty else {
                    return false
                }
            }
            return true
        }

        // Bare relative paths without a scheme are not opened as arbitrary links
        return false
    }

    // MARK: - Block Helpers

    private struct OpeningFence {
        let marker: Character
        let count: Int
        let language: String?
    }

    private static func parseOpeningFence(_ rawLine: String) -> OpeningFence? {
        var leadingSpaces = 0
        var idx = rawLine.startIndex
        while idx < rawLine.endIndex && rawLine[idx] == " " && leadingSpaces < 4 {
            leadingSpaces += 1
            idx = rawLine.index(after: idx)
        }
        guard leadingSpaces < 4, idx < rawLine.endIndex else { return nil }

        let marker = rawLine[idx]
        guard marker == "`" || marker == "~" else { return nil }

        var count = 0
        while idx < rawLine.endIndex && rawLine[idx] == marker {
            count += 1
            idx = rawLine.index(after: idx)
        }
        guard count >= 3 else { return nil }

        let infoString = String(rawLine[idx...]).trimmingCharacters(in: .whitespaces)
        // Backtick info strings cannot contain backticks per CommonMark
        if marker == "`" && infoString.contains("`") {
            return nil
        }

        let rawLang = infoString.split(whereSeparator: { $0.isWhitespace }).first.map(String.init)
        let sanitizedLang = sanitizeLanguageBadge(rawLang)
        return OpeningFence(marker: marker, count: count, language: sanitizedLang)
    }

    private static func isClosingFence(_ rawLine: String, marker: Character, minCount: Int) -> Bool {
        var leadingSpaces = 0
        var idx = rawLine.startIndex
        while idx < rawLine.endIndex && rawLine[idx] == " " && leadingSpaces < 4 {
            leadingSpaces += 1
            idx = rawLine.index(after: idx)
        }
        guard leadingSpaces < 4, idx < rawLine.endIndex, rawLine[idx] == marker else {
            return false
        }
        var count = 0
        while idx < rawLine.endIndex && rawLine[idx] == marker {
            count += 1
            idx = rawLine.index(after: idx)
        }
        guard count >= minCount else { return false }
        return rawLine[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func sanitizeLanguageBadge(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_+#.-"))
        let filtered = String(raw.unicodeScalars.filter { allowed.contains($0) }.map(Character.init))
        let trimmed = String(filtered.prefix(24)).trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        var level = 0
        var idx = trimmed.startIndex
        while idx < trimmed.endIndex && trimmed[idx] == "#" && level < 6 {
            level += 1
            idx = trimmed.index(after: idx)
        }
        guard level >= 1, idx < trimmed.endIndex, trimmed[idx] == " " else {
            return nil
        }
        let text = trimmed[trimmed.index(after: idx)...].trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return (level: level, text: text)
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let compact = trimmed.filter { !$0.isWhitespace }
        guard compact.count >= 3, let first = compact.first else { return false }
        guard first == "-" || first == "*" || first == "_" else { return false }
        return compact.allSatisfy { $0 == first }
    }

    private static func parseBullet(_ trimmed: String) -> String? {
        for prefix in ["- ", "* ", "+ "] {
            if trimmed.hasPrefix(prefix) {
                return String(trimmed.dropFirst(prefix.count))
            }
        }
        return nil
    }

    private static func parseOrderedItem(_ trimmed: String) -> (number: Int, text: String)? {
        var idx = trimmed.startIndex
        var digits = ""
        while idx < trimmed.endIndex && trimmed[idx].isNumber && digits.count < 6 {
            digits.append(trimmed[idx])
            idx = trimmed.index(after: idx)
        }
        guard !digits.isEmpty,
              let number = Int(digits),
              idx < trimmed.endIndex,
              trimmed[idx] == "." || trimmed[idx] == ")" else {
            return nil
        }
        let afterPunct = trimmed.index(after: idx)
        guard afterPunct < trimmed.endIndex, trimmed[afterPunct] == " " else {
            return nil
        }
        let body = String(trimmed[trimmed.index(after: afterPunct)...])
        return (number: number, text: body)
    }

    private static func parseStandaloneMedia(_ trimmed: String) -> ToneMarkdownMediaReference? {
        guard trimmed.hasPrefix("![") else { return nil }
        let chars = Array(trimmed)
        guard let link = parseInlineLink(chars: chars, openBracketIndex: 1),
              link.endIndex == chars.count else {
            return nil
        }
        let (source, title) = splitMediaDestinationAndTitle(link.destination)
        guard !source.isEmpty else { return nil }
        return ToneMarkdownMediaReference(
            alt: link.label.trimmingCharacters(in: .whitespacesAndNewlines),
            source: source,
            title: title
        )
    }

    private static func splitMediaDestinationAndTitle(_ raw: String) -> (source: String, title: String?) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ("", nil) }

        if trimmed.hasPrefix("<"), let closeAngle = trimmed.firstIndex(of: ">") {
            let source = String(trimmed[trimmed.index(after: trimmed.startIndex)..<closeAngle])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let remainder = trimmed[trimmed.index(after: closeAngle)...].trimmingCharacters(in: .whitespacesAndNewlines)
            let title = stripSurroundingQuotes(remainder)
            return (source, title)
        }

        if let spaceIdx = trimmed.firstIndex(where: { $0.isWhitespace }) {
            let source = String(trimmed[..<spaceIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            let remainder = String(trimmed[spaceIdx...]).trimmingCharacters(in: .whitespacesAndNewlines)
            return (source, stripSurroundingQuotes(remainder))
        }

        return (trimmed, nil)
    }

    private static func stripSurroundingQuotes(_ text: String) -> String? {
        guard text.count >= 2 else { return nil }
        if (text.hasPrefix("\"") && text.hasSuffix("\"")) || (text.hasPrefix("'") && text.hasSuffix("'")) {
            let inner = String(text.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            return inner.isEmpty ? nil : inner
        }
        return nil
    }

    private struct ParsedTableResult {
        let table: ToneMarkdownTable
        let nextIndex: Int
    }

    private static func parseTable(lines: [String], startIndex: Int) -> ParsedTableResult? {
        let headerLine = lines[startIndex].trimmingCharacters(in: .whitespaces)
        let separatorLine = lines[startIndex + 1].trimmingCharacters(in: .whitespaces)

        guard headerLine.contains("|"), separatorLine.contains("|") || separatorLine.contains("-") else {
            return nil
        }

        let headers = splitTableRow(headerLine)
        let separatorCells = splitTableRow(separatorLine)
        guard !headers.isEmpty,
              headers.count == separatorCells.count else {
            return nil
        }

        var alignments: [ToneMarkdownColumnAlignment] = []
        alignments.reserveCapacity(separatorCells.count)
        for cell in separatorCells {
            guard let alignment = parseTableAlignment(cell) else {
                return nil
            }
            alignments.append(alignment)
        }

        var rows: [[String]] = []
        var idx = startIndex + 2
        while idx < lines.count {
            let candidate = lines[idx].trimmingCharacters(in: .whitespaces)
            if candidate.isEmpty
                || parseOpeningFence(lines[idx]) != nil
                || parseHeading(candidate) != nil
                || isThematicBreak(candidate)
                || candidate.hasPrefix(">")
                || !candidate.contains("|") {
                break
            }
            var cells = splitTableRow(candidate)
            if cells.count < headers.count {
                cells.append(contentsOf: Array(repeating: "", count: headers.count - cells.count))
            } else if cells.count > headers.count {
                cells = Array(cells.prefix(headers.count))
            }
            rows.append(cells)
            idx += 1
        }

        return ParsedTableResult(
            table: ToneMarkdownTable(headers: headers, alignments: alignments, rows: rows),
            nextIndex: idx
        )
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") {
            trimmed.removeFirst()
        }
        if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") {
            trimmed.removeLast()
        }

        var cells: [String] = []
        var current = ""
        let chars = Array(trimmed)
        var i = 0
        while i < chars.count {
            if chars[i] == "\\" && i + 1 < chars.count && chars[i + 1] == "|" {
                current.append("|")
                i += 2
                continue
            }
            if chars[i] == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current.removeAll(keepingCapacity: true)
                i += 1
                continue
            }
            current.append(chars[i])
            i += 1
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func parseTableAlignment(_ rawCell: String) -> ToneMarkdownColumnAlignment? {
        let cell = rawCell.trimmingCharacters(in: .whitespaces)
        guard !cell.isEmpty else { return nil }

        let startsColon = cell.hasPrefix(":")
        let endsColon = cell.hasSuffix(":")
        let innerStart = startsColon ? cell.index(after: cell.startIndex) : cell.startIndex
        let innerEnd = endsColon && cell.count > 1 ? cell.index(before: cell.endIndex) : cell.endIndex
        guard innerStart < innerEnd else { return nil }

        let dashes = cell[innerStart..<innerEnd]
        guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else {
            return nil
        }

        switch (startsColon, endsColon) {
        case (true, true):
            return .center
        case (false, true):
            return .trailing
        default:
            return .leading
        }
    }

    private struct InlineLinkMatch {
        let label: String
        let destination: String
        let endIndex: Int
    }

    private static func parseInlineLink(chars: [Character], openBracketIndex: Int) -> InlineLinkMatch? {
        let count = chars.count
        guard openBracketIndex < count, chars[openBracketIndex] == "[" else { return nil }

        var i = openBracketIndex + 1
        var bracketDepth = 1
        while i < count && bracketDepth > 0 {
            if chars[i] == "\\" && i + 1 < count {
                i += 2
                continue
            }
            if chars[i] == "[" {
                bracketDepth += 1
            } else if chars[i] == "]" {
                bracketDepth -= 1
                if bracketDepth == 0 {
                    break
                }
            }
            i += 1
        }
        guard bracketDepth == 0, i + 1 < count, chars[i + 1] == "(" else {
            return nil
        }

        let label = String(chars[(openBracketIndex + 1)..<i])
        var j = i + 2
        var parenDepth = 1
        while j < count && parenDepth > 0 {
            if chars[j] == "\\" && j + 1 < count {
                j += 2
                continue
            }
            if chars[j] == "(" {
                parenDepth += 1
            } else if chars[j] == ")" {
                parenDepth -= 1
                if parenDepth == 0 {
                    break
                }
            }
            j += 1
        }
        guard parenDepth == 0 else { return nil }

        let destination = String(chars[(i + 2)..<j])
        return InlineLinkMatch(label: label, destination: destination, endIndex: j + 1)
    }

    private struct AngleBracketAutolink {
        let destination: String
        let endIndex: Int
    }

    private static func parseAngleBracketAutolink(
        chars: [Character],
        openAngleIndex: Int
    ) -> AngleBracketAutolink? {
        let count = chars.count
        guard openAngleIndex < count, chars[openAngleIndex] == "<" else { return nil }

        var j = openAngleIndex + 1
        while j < count {
            let ch = chars[j]
            if ch == ">" {
                let inner = String(chars[(openAngleIndex + 1)..<j])
                guard isCommonMarkAutolinkURI(inner) else { return nil }
                return AngleBracketAutolink(destination: inner, endIndex: j + 1)
            }
            if ch == "<" || ch == "\n" || ch == "\r" || ch == " " || ch == "\t" {
                return nil
            }
            j += 1
        }
        return nil
    }

    private static func isCommonMarkAutolinkURI(_ candidate: String) -> Bool {
        guard let colonIdx = candidate.firstIndex(of: ":") else { return false }
        let scheme = String(candidate[..<colonIdx])
        guard scheme.count >= 2, scheme.count <= 32,
              let first = scheme.first, first.isASCII, first.isLetter else {
            return false
        }
        return scheme.allSatisfy { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "+" || ch == "." || ch == "-")
        }
    }

    private static func containsControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }
}
