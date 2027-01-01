import FDBCore
import Foundation
import SwiftUI

/// Candidate surfaced in the `@mention` / `@all` autocomplete bar.
public struct BotMentionCandidate: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let slug: String
    public let displayName: String
    public let avatarEmoji: String
    public let roleDescription: String
    public let isAll: Bool

    public init(
        id: String,
        slug: String,
        displayName: String,
        avatarEmoji: String = "🤖",
        roleDescription: String = "",
        isAll: Bool = false
    ) {
        self.id = id
        self.slug = slug
        self.displayName = displayName
        self.avatarEmoji = avatarEmoji
        self.roleDescription = roleDescription
        self.isAll = isAll
    }

    public static let allMention = BotMentionCandidate(
        id: "mention:all",
        slug: "all",
        displayName: "全体智能体",
        avatarEmoji: "📣",
        roleDescription: "同时通知频道内所有成员",
        isAll: true
    )
}

/// Active `@` mention query detected at the trailing end of the composer input.
public struct ActiveMentionQuery: Sendable, Equatable, Hashable {
    public let query: String
    public let range: Range<String.Index>

    public init(query: String, range: Range<String.Index>) {
        self.query = query
        self.range = range
    }
}

/// Parser, autocomplete matcher, and highlighter for `@mention` and `@all` tokens in bot group chats.
public enum BotMentionParser: Sendable {
    /// Detects an active `@query` token at the end of `text` if preceded by start-of-string or whitespace.
    public static func detectActiveMentionQuery(in text: String) -> ActiveMentionQuery? {
        guard !text.isEmpty else { return nil }
        guard let atIndex = text.lastIndex(of: "@") else { return nil }

        // Require start of string or whitespace immediately before `@` so emails like `a@b.com` do not trigger.
        if atIndex > text.startIndex {
            let prevIndex = text.index(before: atIndex)
            let prevChar = text[prevIndex]
            if !prevChar.isWhitespace && !prevChar.isNewline {
                return nil
            }
        }

        let afterAt = text.index(after: atIndex)
        let query = String(text[afterAt...])
        // Stop matching if the user already inserted whitespace or newline after the mention token.
        if query.contains(where: { $0.isWhitespace || $0.isNewline }) {
            return nil
        }
        // Only allow slug-safe characters in active query.
        if !query.allSatisfy(isSlugCharacter) {
            return nil
        }
        return ActiveMentionQuery(query: query, range: atIndex..<text.endIndex)
    }

    /// Returns ranked autocomplete candidates (`@all` + matching enabled bots) for the active query.
    public static func autocompleteCandidates(
        for text: String,
        bots: [FDBCore.BotSummary]
    ) -> [BotMentionCandidate] {
        guard let active = detectActiveMentionQuery(in: text) else {
            return []
        }
        return filterCandidates(query: active.query, bots: bots)
    }

    /// Filters `@all` and enabled bots against a raw query string (without leading `@`).
    public static func filterCandidates(
        query: String,
        bots: [FDBCore.BotSummary]
    ) -> [BotMentionCandidate] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var results: [BotMentionCandidate] = []

        if needle.isEmpty
            || "all".hasPrefix(needle)
            || "全体".contains(needle) {
            results.append(.allMention)
        }

        let enabledBots = bots.filter(\.enabled)
        for bot in enabledBots {
            let slugLower = bot.slug.lowercased()
            let nameLower = bot.name.lowercased()
            if needle.isEmpty
                || slugLower.contains(needle)
                || nameLower.contains(needle) {
                results.append(
                    BotMentionCandidate(
                        id: bot.id,
                        slug: bot.slug,
                        displayName: bot.name,
                        avatarEmoji: bot.avatarEmoji ?? "🤖",
                        roleDescription: bot.description,
                        isAll: false
                    )
                )
            }
        }
        return results
    }

    /// Replaces the active trailing `@query` in `text` with `@<slug> `.
    public static func applyCandidate(
        _ candidate: BotMentionCandidate,
        to text: String
    ) -> String {
        guard let active = detectActiveMentionQuery(in: text) else {
            let prefix = text.isEmpty || text.hasSuffix(" ") ? text : "\(text) "
            return "\(prefix)@\(candidate.slug) "
        }
        var updated = text
        updated.replaceSubrange(active.range, with: "@\(candidate.slug) ")
        return updated
    }

    /// Extracts unique lowercased mention slugs (including `"all"`) found in `text`.
    /// When `knownSlugs` is non-empty, restricts non-`all` matches to known bot slugs.
    public static func extractMentionedSlugs(
        from text: String,
        knownSlugs: Set<String> = []
    ) -> [String] {
        let allowed = Set(knownSlugs.map { $0.lowercased() })
        var seen: Set<String> = []
        var ordered: [String] = []

        var idx = text.startIndex
        while idx < text.endIndex {
            if text[idx] == "@" {
                let validBoundary: Bool
                if idx == text.startIndex {
                    validBoundary = true
                } else {
                    let prev = text[text.index(before: idx)]
                    validBoundary = prev.isWhitespace || prev.isNewline || prev.isPunctuation
                }
                if validBoundary {
                    let start = text.index(after: idx)
                    var end = start
                    while end < text.endIndex, isSlugCharacter(text[end]) {
                        end = text.index(after: end)
                    }
                    if end > start {
                        let slug = String(text[start..<end]).lowercased()
                        let isKnown = slug == "all" || allowed.isEmpty || allowed.contains(slug)
                        if isKnown && !seen.contains(slug) {
                            seen.insert(slug)
                            ordered.append(slug)
                        }
                        idx = end
                        continue
                    }
                }
            }
            idx = text.index(after: idx)
        }
        return ordered
    }

    /// Produces a styled `AttributedString` highlighting `@mention` and `@all` tokens.
    public static func highlightedMessage(
        _ text: String,
        knownSlugs: Set<String>,
        mentionColor: Color,
        mentionBackground: Color
    ) -> AttributedString {
        var attributed = AttributedString(text)
        let allowed = Set(knownSlugs.map { $0.lowercased() })

        var idx = text.startIndex
        while idx < text.endIndex {
            if text[idx] == "@" {
                let validBoundary: Bool
                if idx == text.startIndex {
                    validBoundary = true
                } else {
                    let prev = text[text.index(before: idx)]
                    validBoundary = prev.isWhitespace || prev.isNewline || prev.isPunctuation
                }
                if validBoundary {
                    let start = text.index(after: idx)
                    var end = start
                    while end < text.endIndex, isSlugCharacter(text[end]) {
                        end = text.index(after: end)
                    }
                    if end > start {
                        let slug = String(text[start..<end]).lowercased()
                        if slug == "all" || allowed.isEmpty || allowed.contains(slug) {
                            if let lower = AttributedString.Index(idx, within: attributed),
                               let upper = AttributedString.Index(end, within: attributed) {
                                attributed[lower..<upper].foregroundColor = mentionColor
                                attributed[lower..<upper].backgroundColor = mentionBackground
                                attributed[lower..<upper].inlinePresentationIntent = .stronglyEmphasized
                            }
                        }
                        idx = end
                        continue
                    }
                }
            }
            idx = text.index(after: idx)
        }
        return attributed
    }

    private static func isSlugCharacter(_ char: Character) -> Bool {
        char.isLetter || char.isNumber || char == "_" || char == "-"
    }
}
