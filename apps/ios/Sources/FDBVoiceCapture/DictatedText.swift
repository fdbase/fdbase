import Foundation

/// Concurrent-editing dictation buffer splitting composer content into:
/// - `head`: draft text present before dictation started
/// - `words`: live dictated transcript span (updated in-place without clobbering `head`/`tail`)
/// - `tail`: text typed manually by the user while dictation is active
///
/// Monotonic `generation` prevents stale async recognition callbacks from bleeding across sessions.
public struct DictatedText: Sendable, Equatable, Hashable {
    public private(set) var head: String
    public private(set) var words: String
    public private(set) var tail: String
    public private(set) var generation: UInt64
    public private(set) var isActive: Bool

    public init(initialText: String = "", generation: UInt64 = 0) {
        self.head = initialText
        self.words = ""
        self.tail = ""
        self.generation = generation
        self.isActive = false
    }

    public var composedText: String {
        let parts = [head, words, tail].filter { !$0.isEmpty }
        guard let first = parts.first else { return "" }
        var out = first
        for next in parts.dropFirst() {
            let prevEndsWithSpace = out.last?.isWhitespace == true
            let nextStartsWithSpace = next.first?.isWhitespace == true
            let needsSpace = !prevEndsWithSpace
                && !nextStartsWithSpace
                && (out.last?.isASCII == true && (out.last?.isLetter == true || out.last?.isNumber == true))
                && (next.first?.isASCII == true && (next.first?.isLetter == true || next.first?.isNumber == true))
            out = needsSpace ? "\(out) \(next)" : "\(out)\(next)"
        }
        return out
    }

    @discardableResult
    public mutating func begin(currentText: String) -> UInt64 {
        generation &+= 1
        head = currentText
        words = ""
        tail = ""
        isActive = true
        return generation
    }

    /// Updates ONLY `words` when `isActive` and `eventGeneration == generation`.
    @discardableResult
    public mutating func applyWords(_ text: String, generation eventGeneration: UInt64) -> Bool {
        guard isActive, eventGeneration == generation else { return false }
        words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return true
    }

    /// Reconciles concurrent manual edits while preserving the `words` anchor if still present.
    public mutating func applyManualEdit(_ editedText: String) {
        guard isActive else {
            head = editedText
            words = ""
            tail = ""
            return
        }

        if words.isEmpty {
            if editedText.hasPrefix(head) {
                tail = String(editedText.dropFirst(head.count))
            } else {
                head = editedText
                tail = ""
            }
            return
        }

        let searchStart = editedText.hasPrefix(head)
            ? editedText.index(editedText.startIndex, offsetBy: head.count)
            : editedText.startIndex
        if let range = editedText.range(of: words, range: searchStart..<editedText.endIndex) {
            head = String(editedText[..<range.lowerBound])
            tail = String(editedText[range.upperBound...])
        } else {
            head = editedText
            words = ""
            tail = ""
        }
    }

    /// Discards dictated `words` (`X` undo), restoring `head` + concurrent manual `tail` and bumping `generation`.
    @discardableResult
    public mutating func discardDictation() -> String {
        words = ""
        let restored = composedText
        head = restored
        tail = ""
        isActive = false
        generation &+= 1
        return restored
    }

    /// Commits `composedText` and ends dictation, bumping `generation` to reject late callbacks.
    @discardableResult
    public mutating func commit() -> String {
        let finalText = composedText
        head = finalText
        words = ""
        tail = ""
        isActive = false
        generation &+= 1
        return finalText
    }
}
