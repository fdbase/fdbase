import FDBCore
import Foundation
import SwiftUI
import ToneUI

/// Result of validating a `ui-manifest` `entry_url`.
public enum UIEntryURLValidationResult: Sendable, Equatable {
    case valid(normalizedURL: String)
    case invalid(reason: String)

    public var isValid: Bool {
        if case .valid = self { return true }
        return false
    }
}

/// Resolution outcome for a `/api/v1/extensions/ui-manifest` slot on mobile (`TONE_UI_MOBILE_SPEC.md` §4).
public enum UIManifestSlotDecision: Sendable, Equatable {
    case renderNativeL1(slot: UIManifestSlot, document: ToneIRDocument)
    case renderDynamicToneIR(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy?,
        safeEntryURL: String?
    )
    case renderSummaryCard(slot: UIManifestSlot, fallback: MobileFallbackPolicy, safeEntryURL: String?)
    case hideSlot
    case rejected(reason: String)
}

/// Evaluates `ui-manifest` slot contributions for native iOS rendering and graceful
/// `platforms` / `mobile_fallback` degradation without embedding arbitrary iframes.
public enum SlotDegrader: Sendable {
    /// Canonical 9 `snake_case` `UiSlot` identifiers aligned with `fdbase-ext-schema` / Web / NSH (ADR-0013).
    public static let canonicalUISlots: Set<String> = [
        "context_action",
        "file_renderer",
        "table_view",
        "chat_artifact",
        "inspector",
        "standalone_page",
        "home_widget",
        "workspace_node",
        "editor_embed",
    ]

    /// Legacy 13 dot-namespaced UI manifest slots retained for 100% backward compatibility.
    public static let standardUISlots: Set<String> = [
        "nav.workspace",
        "nav.operations",
        "view.route",
        "space.rightPanel",
        "space.previewTab",
        "space.fileBadge",
        "space.fileAction",
        "resource.drawer",
        "hub.toolRenderer",
        "hub.contextProvider",
        "command.provider",
        "settings.opsSection",
        "desktop.widget",
    ]

    /// Maps each legacy dot-namespaced UI slot to its canonical ADR-0013 `snake_case` `UiSlot`.
    public static let legacyToCanonicalSlotMap: [String: String] = [
        "nav.workspace": "workspace_node",
        "nav.operations": "standalone_page",
        "view.route": "standalone_page",
        "space.rightPanel": "inspector",
        "space.previewTab": "file_renderer",
        "space.fileBadge": "context_action",
        "space.fileAction": "context_action",
        "resource.drawer": "inspector",
        "hub.toolRenderer": "chat_artifact",
        "hub.contextProvider": "chat_artifact",
        "command.provider": "context_action",
        "settings.opsSection": "standalone_page",
        "desktop.widget": "home_widget",
    ]

    /// Resolves either a canonical `snake_case` `UiSlot` or a legacy dot-namespaced alias to
    /// its canonical `snake_case` slot name, returning `nil` for unknown slots.
    public static func canonicalSlot(for rawSlot: String) -> String? {
        if canonicalUISlots.contains(rawSlot) {
            return rawSlot
        }
        return legacyToCanonicalSlotMap[rawSlot]
    }

    /// Canonical Tier 1.5 Trusted ESM in-table slots (`fdbase/fdbase:server/internal/ext/contract/schema.go`).
    public static let trustedESMSlots: Set<String> = [
        "table.fieldRenderer",
        "table.view",
        "table.recordSidebar",
        "table.dataSource",
    ]

    private static let forbiddenSchemes: Set<String> = [
        "http",
        "javascript",
        "data",
        "vbscript",
        "file",
        "blob",
    ]

    public static func validateUIEntryURL(
        _ entryURL: String?,
        allowedEntryOrigins: [String] = []
    ) -> UIEntryURLValidationResult {
        guard let raw = entryURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return .invalid(reason: "entry_url is empty")
        }

        // Iteratively strict-decode up to 3 rounds so single/double-encoded control chars,
        // backslashes (%5c), or path traversal (%2e%2e / %252e%252e) can never slip past.
        var variants: [String] = [raw]
        var current = raw
        for _ in 0..<3 {
            guard let decoded = strictPercentDecode(current) else {
                return .invalid(reason: "entry_url contains malformed percent-encoding")
            }
            if decoded == current {
                break
            }
            variants.append(decoded)
            current = decoded
        }
        if let extraDecode = strictPercentDecode(current), extraDecode != current {
            return .invalid(reason: "entry_url contains excessive nested percent-encoding")
        }

        for candidate in variants {
            for scalar in candidate.unicodeScalars {
                if scalar.value < 0x20 || scalar.value == 0x7F {
                    return .invalid(reason: "entry_url contains illegal control characters")
                }
            }
            if candidate.contains("\\") {
                return .invalid(reason: "entry_url contains illegal backslashes")
            }
            if DefaultToneIRValidator.containsXSSVector(candidate) {
                return .invalid(reason: "entry_url contains XSS payload")
            }
            if containsPathTraversal(candidate) {
                return .invalid(reason: "entry_url must not contain path traversal ('..')")
            }
        }

        let lower = raw.lowercased()
        if let colonIdx = lower.firstIndex(of: ":") {
            let slashIdx = lower.firstIndex(of: "/")
            if slashIdx == nil || colonIdx < (slashIdx ?? lower.endIndex) {
                let scheme = String(lower[..<colonIdx])
                if forbiddenSchemes.contains(scheme) {
                    return .invalid(reason: "entry_url scheme '\(scheme):' is forbidden")
                }
                if scheme != "https" {
                    return .invalid(reason: "entry_url scheme '\(scheme):' is not allowed; only https or relative paths are permitted")
                }
            }
        }

        // Same-origin relative path (e.g. "/api/v1/ext/.../editor.html")
        if raw.hasPrefix("/") {
            if raw.hasPrefix("//") {
                return .invalid(reason: "Protocol-relative entry_url '//' is forbidden")
            }
            return .valid(normalizedURL: raw)
        }

        // Block userinfo / '@' authority spoofing on raw and decoded variants
        for candidate in variants {
            if let authority = extractAuthority(from: candidate), authority.contains("@") {
                return .invalid(reason: "entry_url must not contain userinfo ('@') in authority")
            }
        }

        // Absolute HTTPS URL must match allowedEntryOrigins
        guard let components = URLComponents(string: raw),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              let host = components.host,
              !host.isEmpty else {
            return .invalid(reason: "Absolute entry_url must use https with a valid host and no userinfo")
        }
        if let port = components.port, !(1...65_535).contains(port) {
            return .invalid(reason: "entry_url port is out of valid range")
        }

        guard let normalizedOrigin = normalizeHTTPSOrigin(components) else {
            return .invalid(reason: "Unable to normalize entry_url origin")
        }

        let allowedSet = Set(
            allowedEntryOrigins.compactMap { candidate -> String? in
                let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let comps = URLComponents(string: trimmed) else { return nil }
                return normalizeHTTPSOrigin(comps)
            }
        )

        if !allowedSet.contains(normalizedOrigin) {
            return .invalid(reason: "entry_url origin '\(normalizedOrigin)' is not in allowed_entry_origins")
        }

        return .valid(normalizedURL: raw)
    }

    /// Validates a slot's `tone_ir_endpoint`, requiring a strict plugin-scoped relative path
    /// `/api/v1/ext/routes/<slug>/...` matching `expectedExtensionID` (when provided).
    public static func validateToneIREndpoint(
        _ endpointPath: String?,
        expectedExtensionID: String? = nil
    ) -> ToneIREndpointValidationResult {
        ToneIREndpointValidator.validate(endpointPath, expectedExtensionID: expectedExtensionID)
    }

    public static func resolve(
        slot: UIManifestSlot,
        allowedEntryOrigins: [String] = [],
        validator: any ToneIRValidator = DefaultToneIRValidator.shared
    ) -> UIManifestSlotDecision {
        let effectiveEntryURL = slot.effectiveEntryURL
        let rawTier = slot.renderTier.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedMode = slot.effectiveRenderMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let inferredTier: String
        if rawTier.isEmpty {
            inferredTier = UIManifestSlot.inferEffectiveRenderTier(
                explicitRenderTier: nil,
                renderMode: normalizedMode,
                entryURL: effectiveEntryURL,
                hasEmbeddedToneIR: slot.meta?.toneIR != nil
            )
        } else if rawTier.lowercased() == "l1_block",
                  normalizedMode == "trusted_esm",
                  slot.meta?.toneIR == nil {
            inferredTier = "trusted_esm"
        } else if rawTier.lowercased() == "l1_block",
                  normalizedMode == "iframe",
                  slot.meta?.toneIR == nil,
                  effectiveEntryURL != nil {
            inferredTier = "l2_iframe"
        } else {
            inferredTier = rawTier
        }

        let normalizedTier = inferredTier.lowercased()
        let isTrustedESMTier = normalizedTier == "trusted_esm" || normalizedTier == "l1_5_trusted_esm"
        let isAllowedSlot = canonicalUISlots.contains(slot.slot)
            || standardUISlots.contains(slot.slot)
            || (isTrustedESMTier && trustedESMSlots.contains(slot.slot))
        guard isAllowedSlot else {
            return .rejected(reason: "Non-standard UI manifest slot '\(slot.slot)'")
        }

        let platforms = (slot.meta?.platforms ?? []).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        let explicitlyExcludesMobile = !platforms.isEmpty && !platforms.contains("mobile")
        let fallback = slot.meta?.mobileFallback

        // Widget slots (`desktop.widget` legacy alias & canonical `home_widget`): accepted without
        // rejection error logs; rendered on mobile when mobile-eligible AND `l1_block`, otherwise
        // gracefully skipped via `.hideSlot`.
        if slot.slot == "desktop.widget" || slot.slot == "home_widget" {
            let includesMobile = slot.slot == "home_widget"
                ? (platforms.isEmpty || platforms.contains("mobile"))
                : platforms.contains("mobile")
            let isL1Block = normalizedTier == "l1_block" || normalizedTier == "l1"
            guard includesMobile && isL1Block else {
                return .hideSlot
            }
            if let rawEndpoint = slot.effectiveToneIREndpoint {
                switch validateToneIREndpoint(rawEndpoint, expectedExtensionID: slot.extensionID) {
                case let .valid(validated):
                    return .renderDynamicToneIR(
                        slot: slot,
                        endpointPath: validated.normalizedPath,
                        fallback: fallback,
                        safeEntryURL: nil
                    )
                case let .invalid(reason):
                    return .rejected(reason: reason)
                }
            }
            if let doc = slot.meta?.toneIR {
                switch validator.validate(doc) {
                case .valid:
                    return .renderNativeL1(slot: slot, document: doc)
                case let .invalid(issues):
                    let firstCode = issues.first?.code ?? "validation_failed"
                    return .rejected(reason: "Invalid Tone IR in slot '\(slot.id)': \(firstCode)")
                }
            }
            return .hideSlot
        }

        // Validate tone_ir_endpoint Fail-Closed whenever declared on the slot.
        var safeToneIREndpoint: String?
        if let rawEndpoint = slot.effectiveToneIREndpoint {
            switch validateToneIREndpoint(rawEndpoint, expectedExtensionID: slot.extensionID) {
            case let .valid(validated):
                safeToneIREndpoint = validated.normalizedPath
            case let .invalid(reason):
                return .rejected(reason: reason)
            }
        }

        switch normalizedTier {
        case "l1_block", "l1":
            if explicitlyExcludesMobile {
                return fallbackDecision(
                    slot: slot,
                    fallback: fallback,
                    safeEntryURL: nil,
                    safeToneIREndpoint: safeToneIREndpoint,
                    validator: validator
                )
            }
            if let endpointPath = safeToneIREndpoint {
                return .renderDynamicToneIR(
                    slot: slot,
                    endpointPath: endpointPath,
                    fallback: fallback,
                    safeEntryURL: nil
                )
            }
            guard let doc = slot.meta?.toneIR else {
                return .rejected(reason: "L1 slot '\(slot.id)' is missing meta.tone_ir and tone_ir_endpoint")
            }
            switch validator.validate(doc) {
            case .valid:
                return .renderNativeL1(slot: slot, document: doc)
            case let .invalid(issues):
                let firstCode = issues.first?.code ?? "validation_failed"
                return .rejected(reason: "Invalid Tone IR in slot '\(slot.id)': \(firstCode)")
            }

        case "trusted_esm", "l1_5_trusted_esm":
            var safeEntryURL: String?
            if let entryURL = effectiveEntryURL,
               !entryURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                switch validateUIEntryURL(entryURL, allowedEntryOrigins: allowedEntryOrigins) {
                case let .valid(normalized):
                    safeEntryURL = normalized
                case let .invalid(reason):
                    return .rejected(reason: reason)
                }
            }
            // Pure-native iOS NEVER loads browser ESM bundles directly; route to native Tone IR
            // (`tone_ir_compact` / `tone_ir_endpoint` / embedded `meta.tone_ir`) or summary card.
            if fallback == nil {
                if let endpointPath = safeToneIREndpoint {
                    return .renderDynamicToneIR(
                        slot: slot,
                        endpointPath: endpointPath,
                        fallback: MobileFallbackPolicy(mode: .toneIRCompact),
                        safeEntryURL: safeEntryURL
                    )
                }
                if let doc = slot.meta?.toneIR {
                    switch validator.validate(doc) {
                    case .valid:
                        return .renderNativeL1(slot: slot, document: doc)
                    case let .invalid(issues):
                        let firstCode = issues.first?.code ?? "validation_failed"
                        return .rejected(reason: "Invalid Tone IR in slot '\(slot.id)': \(firstCode)")
                    }
                }
            }
            return fallbackDecision(
                slot: slot,
                fallback: fallback,
                safeEntryURL: safeEntryURL,
                safeToneIREndpoint: safeToneIREndpoint,
                validator: validator
            )

        case "l2_iframe", "l3_iframe", "l2", "l3":
            var safeEntryURL: String?
            if let entryURL = effectiveEntryURL,
               !entryURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                switch validateUIEntryURL(entryURL, allowedEntryOrigins: allowedEntryOrigins) {
                case let .valid(normalized):
                    safeEntryURL = normalized
                case let .invalid(reason):
                    return .rejected(reason: reason)
                }
            }
            return fallbackDecision(
                slot: slot,
                fallback: fallback,
                safeEntryURL: safeEntryURL,
                safeToneIREndpoint: safeToneIREndpoint,
                validator: validator
            )

        default:
            return .rejected(reason: "Unsupported render_tier '\(slot.renderTier)'")
        }
    }

    private static func fallbackDecision(
        slot: UIManifestSlot,
        fallback: MobileFallbackPolicy?,
        safeEntryURL: String?,
        safeToneIREndpoint: String?,
        validator: any ToneIRValidator
    ) -> UIManifestSlotDecision {
        switch fallback?.mode {
        case .toneIRCompact:
            if let fallback {
                if let endpointPath = safeToneIREndpoint {
                    return .renderDynamicToneIR(
                        slot: slot,
                        endpointPath: endpointPath,
                        fallback: fallback,
                        safeEntryURL: safeEntryURL
                    )
                }
                if let doc = slot.meta?.toneIR {
                    switch validator.validate(doc) {
                    case .valid:
                        return .renderNativeL1(slot: slot, document: doc)
                    case let .invalid(issues):
                        let firstCode = issues.first?.code ?? "validation_failed"
                        return .rejected(reason: "Invalid Tone IR in slot '\(slot.id)': \(firstCode)")
                    }
                }
                if let defaultCompact = slot.defaultCompactToneIREndpoint,
                   case let .valid(validated) = validateToneIREndpoint(defaultCompact, expectedExtensionID: slot.extensionID) {
                    return .renderDynamicToneIR(
                        slot: slot,
                        endpointPath: validated.normalizedPath,
                        fallback: fallback,
                        safeEntryURL: safeEntryURL
                    )
                }
                return .renderSummaryCard(slot: slot, fallback: fallback, safeEntryURL: safeEntryURL)
            }
            return .hideSlot
        case .summaryCard:
            if let fallback {
                if let endpointPath = safeToneIREndpoint {
                    return .renderDynamicToneIR(
                        slot: slot,
                        endpointPath: endpointPath,
                        fallback: fallback,
                        safeEntryURL: safeEntryURL
                    )
                }
                return .renderSummaryCard(slot: slot, fallback: fallback, safeEntryURL: safeEntryURL)
            }
            return .hideSlot
        case .link:
            if let fallback, safeEntryURL != nil {
                return .renderSummaryCard(slot: slot, fallback: fallback, safeEntryURL: safeEntryURL)
            }
            return .hideSlot
        case .hide, .none:
            return .hideSlot
        }
    }

    private static func containsPathTraversal(_ candidate: String) -> Bool {
        let pathOnly = candidate
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init)?
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init) ?? candidate
        return pathOnly == ".."
            || pathOnly.hasPrefix("../")
            || pathOnly.hasSuffix("/..")
            || pathOnly.contains("/../")
    }

    private static func strictPercentDecode(_ input: String) -> String? {
        let chars = Array(input)
        var i = 0
        while i < chars.count {
            if chars[i] == "%" {
                guard i + 2 < chars.count,
                      isHexDigit(chars[i + 1]),
                      isHexDigit(chars[i + 2]) else {
                    return nil
                }
                i += 3
            } else {
                i += 1
            }
        }
        return input.removingPercentEncoding
    }

    private static func isHexDigit(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return (scalar.value >= 0x30 && scalar.value <= 0x39)
            || (scalar.value >= 0x41 && scalar.value <= 0x46)
            || (scalar.value >= 0x61 && scalar.value <= 0x66)
    }

    private static func extractAuthority(from candidate: String) -> String? {
        guard let schemeRange = candidate.range(of: "://") else { return nil }
        let remainder = candidate[schemeRange.upperBound...]
        let endIdx = remainder.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? remainder.endIndex
        return String(remainder[..<endIdx])
    }

    private static func normalizeHTTPSOrigin(_ components: URLComponents) -> String? {
        guard components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if let port = components.port {
            guard (1...65_535).contains(port) else { return nil }
            if port != 443 {
                return "https://\(host):\(port)"
            }
        }
        return "https://\(host)"
    }
}

/// Native Tone UI summary card rendered when an L2/L3 desktop-oriented manifest slot degrades
/// gracefully on mobile (`mobile_fallback.mode == "summary_card"`) or when a dynamic
/// `tone_ir_endpoint` fetch is offline/unavailable.
public struct UIManifestFallbackCard: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let slot: UIManifestSlot
    private let fallback: MobileFallbackPolicy
    private let safeEntryURL: String?
    private let locale: ErrorLocale
    private let degradedNotice: HumanError?
    private let onRetry: (() -> Void)?
    private let onOpenInBrowser: ((String) -> Void)?

    public init(
        slot: UIManifestSlot,
        fallback: MobileFallbackPolicy,
        safeEntryURL: String? = nil,
        locale: ErrorLocale = .zh,
        degradedNotice: HumanError? = nil,
        onRetry: (() -> Void)? = nil,
        onOpenInBrowser: ((String) -> Void)? = nil
    ) {
        self.slot = slot
        self.fallback = fallback
        self.safeEntryURL = safeEntryURL
        self.locale = locale
        self.degradedNotice = degradedNotice
        self.onRetry = onRetry
        self.onOpenInBrowser = onOpenInBrowser
    }

    public var body: some View {
        ToneCard(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                    Text(resolvedTitle)
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Spacer(minLength: ToneTokens.Spacing.space2)
                    ToneBadge(
                        degradedNotice == nil
                            ? (locale == .zh ? "桌面端" : "Desktop")
                            : (locale == .zh ? "摘要视图" : "Summary"),
                        tone: .neutral
                    )
                }

                if let hint = resolvedHint, !hint.isEmpty {
                    Text(hint)
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }

                if let degradedNotice {
                    ToneInlineBanner(
                        title: degradedNotice.title,
                        message: degradedNotice.message,
                        tone: .neutral
                    )
                }

                HStack(spacing: ToneTokens.Spacing.space2) {
                    if let onRetry {
                        ToneButton(
                            locale == .zh ? "重试加载" : "Retry",
                            systemImage: "arrow.clockwise",
                            variant: .secondary,
                            action: onRetry
                        )
                    }

                    if let safeEntryURL, let onOpenInBrowser {
                        ToneButton(
                            resolvedActionLabel,
                            systemImage: "arrow.up.right.square",
                            variant: .secondary
                        ) {
                            onOpenInBrowser(safeEntryURL)
                        }
                    }
                }
            }
        }
    }

    private var resolvedTitle: String {
        if locale == .zh {
            return fallback.titleZh ?? slot.titleZh ?? fallback.titleEn ?? slot.title
        }
        return fallback.titleEn ?? slot.title
    }

    private var resolvedHint: String? {
        locale == .zh ? (fallback.hintZh ?? fallback.hintEn) : (fallback.hintEn ?? fallback.hintZh)
    }

    private var resolvedActionLabel: String {
        if locale == .zh {
            return fallback.actionLabelZh ?? fallback.actionLabelEn ?? "在浏览器中打开"
        }
        return fallback.actionLabelEn ?? fallback.actionLabelZh ?? "Open in Browser"
    }
}
