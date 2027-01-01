import Foundation

/// On-device transcript normalizer for Chinese/English mixed dictation:
/// - Resolves preferred speech locales strictly from `Locale.preferredLanguages` (never `Locale.current`)
/// - Normalizes CJK-Latin spacing, whole-hour Chinese time expressions (`3:00` -> `3点`),
///   and phrase-aware Traditional-to-Simplified Chinese text.
public enum SpeechScript: Sendable {
    private static let phraseReplacements: [(String, String)] = [
        ("伺服器", "服务器"),
        ("軟體", "软件"),
        ("硬體", "硬件"),
        ("預設", "默认"),
        ("檔案", "文件"),
        ("資料夾", "文件夹"),
        ("資料庫", "数据库"),
        ("資料", "数据"),
        ("網路", "网络"),
        ("程式", "程序"),
        ("訊息", "消息"),
        ("設定", "设置"),
        ("專案", "项目"),
        ("螢幕", "屏幕"),
        ("記憶體", "内存"),
        ("連結", "链接"),
        ("執行", "执行"),
        ("測試", "测试"),
        ("介面", "界面"),
    ]

    /// Selects the best supported locale from `preferredLanguages` (never `Locale.current`).
    public static func selectPreferredLocale(
        preferredLanguages: [String] = Locale.preferredLanguages,
        supportedLocales: [Locale],
        explicitOverride: String? = nil
    ) -> Locale? {
        guard !supportedLocales.isEmpty else { return nil }

        var candidates: [String] = []
        if let override = explicitOverride?.trimmingCharacters(in: .whitespacesAndNewlines),
           !override.isEmpty {
            candidates.append(override)
        }
        candidates.append(contentsOf: preferredLanguages)

        for candidate in candidates {
            if let matched = matchLocale(identifier: candidate, in: supportedLocales) {
                return matched
            }
        }
        return supportedLocales.first
    }

    public static func normalize(_ raw: String, localeIdentifier: String = "zh-Hans") -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        var text = trimmed
        if isSimplifiedChineseLocale(localeIdentifier) {
            text = toSimplifiedChinese(text)
            text = normalizeChineseTimes(text)
        }
        text = normalizeCjkLatinSpacing(text)
        text = collapseRepeatedSpaces(text)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func isSimplifiedChineseLocale(_ identifier: String) -> Bool {
        let lower = identifier.lowercased().replacingOccurrences(of: "_", with: "-")
        if lower.hasPrefix("zh-hant")
            || lower.hasPrefix("zh-tw")
            || lower.hasPrefix("zh-hk")
            || lower.hasPrefix("zh-mo") {
            return false
        }
        return lower == "zh" || lower.hasPrefix("zh-hans") || lower.hasPrefix("zh-cn") || lower.hasPrefix("zh-sg")
    }

    public static func toSimplifiedChinese(_ input: String) -> String {
        var result = input
        for (traditional, simplified) in phraseReplacements {
            if result.contains(traditional) {
                result = result.replacingOccurrences(of: traditional, with: simplified)
            }
        }
        if let transformed = result.applyingTransform(
            StringTransform(rawValue: "Traditional-Simplified"),
            reverse: false
        ) {
            return transformed
        }
        return result
    }

    public static func normalizeChineseTimes(_ input: String) -> String {
        guard input.unicodeScalars.contains(where: isCJK) else { return input }
        guard let regex = try? NSRegularExpression(pattern: "(?<![0-9:])([0-2]?[0-9]):00(?![0-9:])") else {
            return input
        }
        let range = NSRange(input.startIndex..<input.endIndex, in: input)
        return regex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: "$1点")
    }

    public static func normalizeCjkLatinSpacing(_ input: String) -> String {
        let scalars = Array(input.unicodeScalars)
        guard scalars.count > 1 else { return input }

        var output = String.UnicodeScalarView()
        output.reserveCapacity(scalars.count + 8)

        for idx in 0..<scalars.count {
            let current = scalars[idx]
            if idx > 0 {
                let previous = scalars[idx - 1]
                if (isCJK(previous) && isASCIIWord(current)) || (isASCIIWord(previous) && isCJK(current)) {
                    output.append(" ")
                }
            }
            output.append(current)
        }
        return String(output)
    }

    private static func matchLocale(identifier: String, in supported: [Locale]) -> Locale? {
        let canonical = identifier
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: "-")
            .lowercased()
        guard !canonical.isEmpty else { return nil }

        if let exact = supported.first(where: {
            $0.identifier.replacingOccurrences(of: "_", with: "-").lowercased() == canonical
        }) {
            return exact
        }

        let candidate = Locale(identifier: identifier)
        let lang = candidate.language.languageCode?.identifier.lowercased()
        let script = candidate.language.script?.identifier.lowercased()
        let region = candidate.region?.identifier.lowercased()

        if let lang, let script {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == lang
                    && $0.language.script?.identifier.lowercased() == script
            }) {
                return match
            }
        }
        if let lang, let region {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == lang
                    && $0.region?.identifier.lowercased() == region
            }) {
                return match
            }
        }
        if let lang {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == lang
            }) {
                return match
            }
        }
        return nil
    }

    private static func collapseRepeatedSpaces(_ input: String) -> String {
        var result = ""
        result.reserveCapacity(input.count)
        var lastWasSpace = false
        for ch in input {
            if ch == " " || ch == "\t" {
                if !lastWasSpace {
                    result.append(" ")
                    lastWasSpace = true
                }
            } else {
                result.append(ch)
                lastWasSpace = false
            }
        }
        return result
    }

    private static func isCJK(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x4E00...0x9FFF, 0x3400...0x4DBF, 0xF900...0xFAFF:
            return true
        default:
            return false
        }
    }

    private static func isASCIIWord(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x30...0x39, 0x41...0x5A, 0x61...0x7A:
            return true
        default:
            return false
        }
    }
}
