import Foundation

/// Resolves the best supported speech locale strictly from `Locale.preferredLanguages`
/// (never `Locale.current`), ensuring unsupported locales are never passed to `SpeechAnalyzer`.
public enum SpeechLocaleSelector: Sendable {
    public static func selectLocale(
        preferredLanguages: [String] = Locale.preferredLanguages,
        supportedLocales: [Locale],
        explicitOverride: String? = nil
    ) -> Locale? {
        guard !supportedLocales.isEmpty else { return nil }

        var candidates: [String] = []
        if let override = explicitOverride?.trimmingCharacters(in: .whitespacesAndNewlines), !override.isEmpty {
            candidates.append(override)
        }
        candidates.append(contentsOf: preferredLanguages)

        for candidate in candidates {
            if let exact = matchLocale(identifier: candidate, in: supportedLocales) {
                return exact
            }
        }
        return supportedLocales.first
    }

    private static func matchLocale(identifier: String, in supported: [Locale]) -> Locale? {
        let normalized = canonicalTag(identifier)
        guard !normalized.isEmpty else { return nil }

        // 1. Exact canonical identifier match
        if let exact = supported.first(where: { canonicalTag($0.identifier) == normalized }) {
            return exact
        }

        // 2. Language + script match (e.g. zh-Hans-CN -> zh-Hans)
        let candidateLocale = Locale(identifier: identifier)
        let candLang = candidateLocale.language.languageCode?.identifier.lowercased()
        let candScript = candidateLocale.language.script?.identifier.lowercased()
        let candRegion = candidateLocale.region?.identifier.lowercased()

        if let candLang, let candScript {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == candLang
                    && $0.language.script?.identifier.lowercased() == candScript
            }) {
                return match
            }
        }

        // 3. Language + region match
        if let candLang, let candRegion {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == candLang
                    && $0.region?.identifier.lowercased() == candRegion
            }) {
                return match
            }
        }

        // 4. Language-only fallback
        if let candLang {
            if let match = supported.first(where: {
                $0.language.languageCode?.identifier.lowercased() == candLang
            }) {
                return match
            }
        }

        return nil
    }

    private static func canonicalTag(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: "-")
            .lowercased()
    }
}
