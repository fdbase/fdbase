import Foundation

/// Canonical slugs and capability identifiers for optional FDBase Workspace Suite plugins
/// discovered via `GET /api/v1/extensions/ui-manifest`.
public enum FDBExtensionSlugs {
    public static let workspaceHubChat = "workspace-hub-chat"
    public static let workspaceHubChatExtensionID = "fdbase.workspace-hub-chat"
    public static let workspaceHubChatCapability = "cap.workspace.hub-chat/v1"

    public static let workspaceMeetings = "workspace-meetings"
    public static let workspaceMeetingsExtensionID = "fdbase.workspace-meetings"
    public static let workspaceMeetingsCapability = "cap.workspace.meetings/v1"

    public static let coreCalendar = "core.calendar"
    public static let workspaceCalendar = "workspace-calendar"
    public static let workspaceCalendarExtensionID = "fdbase.workspace-calendar"
    public static let workspaceCalendarCapability = "cap.workspace.calendar/v1"
}

public enum MobileFallbackMode: String, Sendable, Codable, Equatable, Hashable {
    case hide
    case summaryCard = "summary_card"
    case link
    case toneIRCompact = "tone_ir_compact"

    public static func fromWire(_ raw: String?) -> MobileFallbackMode {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "summary_card":
            return .summaryCard
        case "link":
            return .link
        case "tone_ir", "tone_ir_compact":
            return .toneIRCompact
        case "hide", "hidden":
            return .hide
        default:
            return .hide
        }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try? container.decode(String.self)
        self = MobileFallbackMode.fromWire(raw)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct MobileFallbackPolicy: Sendable, Codable, Equatable, Hashable {
    public let mode: MobileFallbackMode
    public let titleZh: String?
    public let titleEn: String?
    public let hintZh: String?
    public let hintEn: String?
    public let actionLabelZh: String?
    public let actionLabelEn: String?

    public init(
        mode: MobileFallbackMode = .hide,
        titleZh: String? = nil,
        titleEn: String? = nil,
        hintZh: String? = nil,
        hintEn: String? = nil,
        actionLabelZh: String? = nil,
        actionLabelEn: String? = nil
    ) {
        self.mode = mode
        self.titleZh = titleZh
        self.titleEn = titleEn
        self.hintZh = hintZh
        self.hintEn = hintEn
        self.actionLabelZh = actionLabelZh
        self.actionLabelEn = actionLabelEn
    }

    enum CodingKeys: String, CodingKey {
        case mode
        case titleZh = "title_zh"
        case titleEn = "title_en"
        case hintZh = "hint_zh"
        case hintEn = "hint_en"
        case actionLabelZh = "action_label_zh"
        case actionLabelEn = "action_label_en"
    }

    public init(from decoder: any Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let shorthand = try? single.decode(String.self) {
            mode = MobileFallbackMode.fromWire(shorthand)
            titleZh = nil
            titleEn = nil
            hintZh = nil
            hintEn = nil
            actionLabelZh = nil
            actionLabelEn = nil
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mode = try container.decodeIfPresent(MobileFallbackMode.self, forKey: .mode) ?? .hide
        titleZh = try container.decodeIfPresent(String.self, forKey: .titleZh)
        titleEn = try container.decodeIfPresent(String.self, forKey: .titleEn)
        hintZh = try container.decodeIfPresent(String.self, forKey: .hintZh)
        hintEn = try container.decodeIfPresent(String.self, forKey: .hintEn)
        actionLabelZh = try container.decodeIfPresent(String.self, forKey: .actionLabelZh)
        actionLabelEn = try container.decodeIfPresent(String.self, forKey: .actionLabelEn)
    }
}

public struct UIManifestSlotMeta: Sendable, Codable, Equatable, Hashable {
    public let platforms: [String]
    public let mobileFallback: MobileFallbackPolicy?
    public let toneIR: ToneIRDocument?
    public let renderMode: String?
    public let renderTier: String?
    public let toneIREndpoint: String?
    public let entry: String?

    public init(
        platforms: [String] = [],
        mobileFallback: MobileFallbackPolicy? = nil,
        toneIR: ToneIRDocument? = nil,
        renderMode: String? = nil,
        renderTier: String? = nil,
        toneIREndpoint: String? = nil,
        entry: String? = nil
    ) {
        self.platforms = platforms
        self.mobileFallback = mobileFallback
        self.toneIR = toneIR
        self.renderMode = renderMode
        self.renderTier = renderTier
        self.toneIREndpoint = toneIREndpoint
        self.entry = entry
    }

    enum CodingKeys: String, CodingKey {
        case platforms
        case mobileFallback = "mobile_fallback"
        case toneIR = "tone_ir"
        case renderMode = "render_mode"
        case renderTier = "render_tier"
        case toneIREndpoint = "tone_ir_endpoint"
        case entry
        case entryURL = "entry_url"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        platforms = try container.decodeIfPresent([String].self, forKey: .platforms) ?? []
        mobileFallback = try container.decodeIfPresent(MobileFallbackPolicy.self, forKey: .mobileFallback)
        toneIR = try container.decodeIfPresent(ToneIRDocument.self, forKey: .toneIR)
        renderMode = try container.decodeIfPresent(String.self, forKey: .renderMode)
        renderTier = try container.decodeIfPresent(String.self, forKey: .renderTier)
        toneIREndpoint = try container.decodeIfPresent(String.self, forKey: .toneIREndpoint)
        entry = try ResilientDecode.firstNonBlank(from: container, keys: [.entryURL, .entry])
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if !platforms.isEmpty {
            try container.encode(platforms, forKey: .platforms)
        }
        try container.encodeIfPresent(mobileFallback, forKey: .mobileFallback)
        try container.encodeIfPresent(toneIR, forKey: .toneIR)
        try container.encodeIfPresent(renderMode, forKey: .renderMode)
        try container.encodeIfPresent(renderTier, forKey: .renderTier)
        try container.encodeIfPresent(toneIREndpoint, forKey: .toneIREndpoint)
        try container.encodeIfPresent(entry, forKey: .entry)
    }

    public static func merged(primary: UIManifestSlotMeta?, secondary: UIManifestSlotMeta?) -> UIManifestSlotMeta? {
        switch (primary, secondary) {
        case (nil, nil):
            return nil
        case let (p?, nil):
            return p
        case let (nil, s?):
            return s
        case let (p?, s?):
            return UIManifestSlotMeta(
                platforms: p.platforms.isEmpty ? s.platforms : p.platforms,
                mobileFallback: p.mobileFallback ?? s.mobileFallback,
                toneIR: p.toneIR ?? s.toneIR,
                renderMode: ResilientDecode.nonBlank(p.renderMode) ?? ResilientDecode.nonBlank(s.renderMode),
                renderTier: ResilientDecode.nonBlank(p.renderTier) ?? ResilientDecode.nonBlank(s.renderTier),
                toneIREndpoint: ResilientDecode.nonBlank(p.toneIREndpoint) ?? ResilientDecode.nonBlank(s.toneIREndpoint),
                entry: ResilientDecode.nonBlank(p.entry) ?? ResilientDecode.nonBlank(s.entry)
            )
        }
    }
}

public struct UIManifestSlot: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let slot: String
    public let extensionID: String
    public let title: String
    public let titleZh: String?
    public let icon: String?
    public let path: String?
    public let uriPattern: String?
    public let order: Int
    public let renderTier: String
    public let renderMode: String?
    public let entryURL: String?
    public let toneIREndpoint: String?
    public let meta: UIManifestSlotMeta?

    public init(
        id: String,
        slot: String,
        extensionID: String,
        title: String,
        titleZh: String? = nil,
        icon: String? = nil,
        path: String? = nil,
        uriPattern: String? = nil,
        order: Int = 0,
        renderTier: String? = nil,
        entryURL: String? = nil,
        meta: UIManifestSlotMeta? = nil,
        renderMode: String? = nil,
        toneIREndpoint: String? = nil
    ) {
        self.id = id
        self.slot = slot
        self.extensionID = extensionID
        self.title = title
        self.titleZh = titleZh
        self.icon = icon
        self.path = path
        self.uriPattern = uriPattern
        self.order = order
        let resolvedEntryURL = ResilientDecode.nonBlank(entryURL) ?? ResilientDecode.nonBlank(meta?.entry)
        let resolvedRenderMode = ResilientDecode.nonBlank(renderMode) ?? ResilientDecode.nonBlank(meta?.renderMode)
        let resolvedToneIREndpoint = ResilientDecode.nonBlank(toneIREndpoint) ?? ResilientDecode.nonBlank(meta?.toneIREndpoint)
        self.entryURL = resolvedEntryURL
        self.renderMode = resolvedRenderMode
        self.toneIREndpoint = resolvedToneIREndpoint
        self.meta = meta
        self.renderTier = Self.inferEffectiveRenderTier(
            explicitRenderTier: ResilientDecode.nonBlank(renderTier) ?? ResilientDecode.nonBlank(meta?.renderTier),
            renderMode: resolvedRenderMode,
            entryURL: resolvedEntryURL,
            hasEmbeddedToneIR: meta?.toneIR != nil
        )
    }

    public var effectiveRenderMode: String? {
        ResilientDecode.nonBlank(renderMode) ?? ResilientDecode.nonBlank(meta?.renderMode)
    }

    public var effectiveEntryURL: String? {
        ResilientDecode.nonBlank(entryURL) ?? ResilientDecode.nonBlank(meta?.entry)
    }

    public var effectiveToneIREndpoint: String? {
        ResilientDecode.nonBlank(toneIREndpoint) ?? ResilientDecode.nonBlank(meta?.toneIREndpoint)
    }

    /// Normalizes `extensionID` (e.g. `"fdbase.workspace-calendar"` or `"workspace-calendar"`)
    /// to its canonical plugin slug for route scoping and UI display.
    public var normalizedExtensionSlug: String {
        Self.normalizeExtensionSlug(extensionID)
    }

    /// Canonical compact mobile Tone IR summary endpoint derived from `normalizedExtensionSlug`
    /// when a slot requests `mobile_fallback == "tone_ir_compact"` without an explicit `tone_ir_endpoint`.
    public var defaultCompactToneIREndpoint: String? {
        let slug = normalizedExtensionSlug
        guard !slug.isEmpty else { return nil }
        return "/api/v1/ext/plugins/\(slug)/http?path=/mobile/summary"
    }

    public static func normalizeExtensionSlug(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.hasPrefix("fdbase.") {
            return String(trimmed.dropFirst("fdbase.".count))
        }
        return trimmed
    }

    /// Derives the canonical `render_tier` when `render_tier` is absent, preserving compatibility
    /// with manifests that declare `render_mode == "trusted_esm"` / `"iframe"` or
    /// `/api/v1/ext/trusted-esm/...` / `/apps/...` entry paths.
    public static func inferEffectiveRenderTier(
        explicitRenderTier: String?,
        renderMode: String?,
        entryURL: String?,
        hasEmbeddedToneIR: Bool
    ) -> String {
        if let explicit = ResilientDecode.nonBlank(explicitRenderTier) {
            return explicit
        }
        let normalizedMode = renderMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalizedMode == "trusted_esm" {
            return "trusted_esm"
        }
        if normalizedMode == "iframe" {
            return "l2_iframe"
        }
        if let entry = ResilientDecode.nonBlank(entryURL), !hasEmbeddedToneIR {
            let lowerEntry = entry.lowercased()
            if lowerEntry.hasPrefix("/apps/") {
                return "l2_iframe"
            }
            if lowerEntry.contains("trusted-esm/") {
                return "trusted_esm"
            }
        }
        return "l1_block"
    }

    enum CodingKeys: String, CodingKey {
        case id
        case slot
        case extensionID = "extension"
        case title
        case titleZh = "title_zh"
        case icon
        case path
        case uriPattern = "uri_pattern"
        case order
        case renderTier = "render_tier"
        case renderMode = "render_mode"
        case entryURL = "entry_url"
        case entry
        case toneIREndpoint = "tone_ir_endpoint"
        case mobileFallback = "mobile_fallback"
        case platforms
        case meta
        case props
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        slot = try container.decode(String.self, forKey: .slot)
        extensionID = try container.decodeIfPresent(String.self, forKey: .extensionID) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        titleZh = try container.decodeIfPresent(String.self, forKey: .titleZh)
        icon = try container.decodeIfPresent(String.self, forKey: .icon)
        path = try container.decodeIfPresent(String.self, forKey: .path)
        uriPattern = try container.decodeIfPresent(String.self, forKey: .uriPattern)
        order = try container.decodeIfPresent(Int.self, forKey: .order) ?? 0

        let decodedMeta = try container.decodeIfPresent(UIManifestSlotMeta.self, forKey: .meta)
        let decodedProps = try container.decodeIfPresent(UIManifestSlotMeta.self, forKey: .props)
        let topLevelFallback = try container.decodeIfPresent(MobileFallbackPolicy.self, forKey: .mobileFallback)
        let topLevelPlatforms = try container.decodeIfPresent([String].self, forKey: .platforms) ?? []
        let topLevelRenderMode = try container.decodeIfPresent(String.self, forKey: .renderMode)
        let topLevelRenderTier = try container.decodeIfPresent(String.self, forKey: .renderTier)
        let topLevelToneIREndpoint = try container.decodeIfPresent(String.self, forKey: .toneIREndpoint)
        let topLevelEntry = try ResilientDecode.firstNonBlank(from: container, keys: [.entryURL, .entry])

        let baseMeta = UIManifestSlotMeta.merged(primary: decodedMeta, secondary: decodedProps)
        let mergedMeta: UIManifestSlotMeta?
        if baseMeta != nil || topLevelFallback != nil || !topLevelPlatforms.isEmpty
            || topLevelRenderMode != nil || topLevelToneIREndpoint != nil {
            mergedMeta = UIManifestSlotMeta(
                platforms: baseMeta?.platforms.isEmpty == false ? (baseMeta?.platforms ?? []) : topLevelPlatforms,
                mobileFallback: baseMeta?.mobileFallback ?? topLevelFallback,
                toneIR: baseMeta?.toneIR,
                renderMode: ResilientDecode.nonBlank(topLevelRenderMode) ?? ResilientDecode.nonBlank(baseMeta?.renderMode),
                renderTier: ResilientDecode.nonBlank(topLevelRenderTier) ?? ResilientDecode.nonBlank(baseMeta?.renderTier),
                toneIREndpoint: ResilientDecode.nonBlank(topLevelToneIREndpoint) ?? ResilientDecode.nonBlank(baseMeta?.toneIREndpoint),
                entry: topLevelEntry ?? ResilientDecode.nonBlank(baseMeta?.entry)
            )
        } else {
            mergedMeta = nil
        }

        let resolvedEntryURL = topLevelEntry ?? ResilientDecode.nonBlank(mergedMeta?.entry)
        let resolvedRenderMode = ResilientDecode.nonBlank(topLevelRenderMode) ?? ResilientDecode.nonBlank(mergedMeta?.renderMode)
        let resolvedToneIREndpoint = ResilientDecode.nonBlank(topLevelToneIREndpoint) ?? ResilientDecode.nonBlank(mergedMeta?.toneIREndpoint)

        meta = mergedMeta
        entryURL = resolvedEntryURL
        renderMode = resolvedRenderMode
        toneIREndpoint = resolvedToneIREndpoint
        renderTier = Self.inferEffectiveRenderTier(
            explicitRenderTier: ResilientDecode.nonBlank(topLevelRenderTier) ?? ResilientDecode.nonBlank(mergedMeta?.renderTier),
            renderMode: resolvedRenderMode,
            entryURL: resolvedEntryURL,
            hasEmbeddedToneIR: mergedMeta?.toneIR != nil
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(slot, forKey: .slot)
        try container.encode(extensionID, forKey: .extensionID)
        try container.encode(title, forKey: .title)
        try container.encodeIfPresent(titleZh, forKey: .titleZh)
        try container.encodeIfPresent(icon, forKey: .icon)
        try container.encodeIfPresent(path, forKey: .path)
        try container.encodeIfPresent(uriPattern, forKey: .uriPattern)
        try container.encode(order, forKey: .order)
        try container.encode(renderTier, forKey: .renderTier)
        try container.encodeIfPresent(renderMode, forKey: .renderMode)
        try container.encodeIfPresent(entryURL, forKey: .entryURL)
        try container.encodeIfPresent(toneIREndpoint, forKey: .toneIREndpoint)
        try container.encodeIfPresent(meta, forKey: .meta)
    }
}

/// Activation state and advertised capabilities of an extension in `GET /api/v1/extensions/ui-manifest`.
public struct UIManifestExtension: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { slug }
    public let slug: String
    public let enabled: Bool
    public let status: String?
    public let capabilities: [String]

    public init(
        slug: String,
        enabled: Bool = true,
        status: String? = "ready",
        capabilities: [String] = []
    ) {
        self.slug = slug
        self.enabled = enabled
        self.status = status
        self.capabilities = capabilities
    }

    enum CodingKeys: String, CodingKey {
        case slug
        case enabled
        case status
        case capabilities
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        slug = try container.decodeIfPresent(String.self, forKey: .slug) ?? ""
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        status = try container.decodeIfPresent(String.self, forKey: .status)
        capabilities = try container.decodeIfPresent([String].self, forKey: .capabilities) ?? []
    }

    public var isActive: Bool {
        guard enabled else { return false }
        let normalizedStatus = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if ["disabled", "stopped", "uninstalled", "offline"].contains(normalizedStatus) {
            return false
        }
        return true
    }
}

/// Installed, official Ed25519-signed Tier 1.5 Trusted ESM plugin descriptor returned in
/// `GET /api/v1/extensions/ui-manifest` (`trusted_esm[]`). Pure-native mobile clients NEVER
/// execute ESM bundles directly and instead route mobile views via `mobile_fallback` / Tone IR.
public struct UIManifestTrustedESMPlugin: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { pluginID }
    public let pluginID: String
    public let version: String
    public let sha256: String
    public let entry: String
    public let entryURL: String
    public let slots: [String]
    public let sdkVersion: String
    public let mobileFallback: MobileFallbackPolicy?
    public let officialSigned: Bool
    public let renderMode: String

    public init(
        pluginID: String,
        version: String = "",
        sha256: String = "",
        entry: String = "",
        entryURL: String = "",
        slots: [String] = [],
        sdkVersion: String = "",
        mobileFallback: MobileFallbackPolicy? = nil,
        officialSigned: Bool = false,
        renderMode: String = "trusted_esm"
    ) {
        self.pluginID = pluginID
        self.version = version
        self.sha256 = sha256
        self.entry = entry
        self.entryURL = entryURL
        self.slots = slots
        self.sdkVersion = sdkVersion
        self.mobileFallback = mobileFallback
        self.officialSigned = officialSigned
        self.renderMode = renderMode
    }

    enum CodingKeys: String, CodingKey {
        case pluginID = "plugin_id"
        case version
        case sha256
        case entry
        case entryURL = "entry_url"
        case slots
        case sdkVersion = "sdk_version"
        case mobileFallback = "mobile_fallback"
        case officialSigned = "official_signed"
        case renderMode = "render_mode"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pluginID = try container.decodeIfPresent(String.self, forKey: .pluginID) ?? ""
        version = try container.decodeIfPresent(String.self, forKey: .version) ?? ""
        sha256 = try container.decodeIfPresent(String.self, forKey: .sha256) ?? ""
        entry = try container.decodeIfPresent(String.self, forKey: .entry) ?? ""
        entryURL = try container.decodeIfPresent(String.self, forKey: .entryURL) ?? ""
        slots = try container.decodeIfPresent([String].self, forKey: .slots) ?? []
        sdkVersion = try container.decodeIfPresent(String.self, forKey: .sdkVersion) ?? ""
        mobileFallback = try container.decodeIfPresent(MobileFallbackPolicy.self, forKey: .mobileFallback)
        officialSigned = try container.decodeIfPresent(Bool.self, forKey: .officialSigned) ?? false
        renderMode = try container.decodeIfPresent(String.self, forKey: .renderMode) ?? "trusted_esm"
    }
}

public struct UIManifest: Sendable, Codable, Equatable, Hashable {
    public let version: UInt64?
    public let profile: String?
    public let etag: String?
    public let capabilities: [String: Bool]
    public let extensions: [UIManifestExtension]
    public let slots: [UIManifestSlot]
    public let trustedESM: [UIManifestTrustedESMPlugin]
    public let allowedEntryOrigins: [String]

    public init(
        version: UInt64? = nil,
        profile: String? = nil,
        etag: String? = nil,
        capabilities: [String: Bool] = [:],
        extensions: [UIManifestExtension] = [],
        slots: [UIManifestSlot] = [],
        trustedESM: [UIManifestTrustedESMPlugin] = [],
        allowedEntryOrigins: [String] = []
    ) {
        self.version = version
        self.profile = profile
        self.etag = etag
        self.capabilities = capabilities
        self.extensions = extensions
        self.slots = slots
        self.trustedESM = trustedESM
        self.allowedEntryOrigins = allowedEntryOrigins
    }

    enum CodingKeys: String, CodingKey {
        case version
        case profile
        case etag
        case capabilities
        case extensions
        case slots
        case trustedESM = "trusted_esm"
        case allowedEntryOrigins = "allowed_entry_origins"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = try container.decodeIfPresent(UInt64.self, forKey: .version)
        profile = try container.decodeIfPresent(String.self, forKey: .profile)
        etag = try container.decodeIfPresent(String.self, forKey: .etag)
        capabilities = try container.decodeIfPresent([String: Bool].self, forKey: .capabilities) ?? [:]
        extensions = try container.decodeIfPresent([UIManifestExtension].self, forKey: .extensions) ?? []
        slots = try container.decodeIfPresent([UIManifestSlot].self, forKey: .slots) ?? []
        trustedESM = try container.decodeIfPresent([UIManifestTrustedESMPlugin].self, forKey: .trustedESM) ?? []
        allowedEntryOrigins = try container.decodeIfPresent([String].self, forKey: .allowedEntryOrigins) ?? []
    }

    /// Discovers whether a given external plugin (e.g. `workspace-hub-chat`) is installed and active
    /// on the connected FDBase server based on `ui-manifest` (`extensions`, `capabilities`, `slots`)
    /// and optional top-level `ShellBootstrap.capabilities`.
    public func hasExtension(
        slug: String,
        extensionID: String? = nil,
        capability: String? = nil,
        additionalCapabilities: [String: Bool] = [:]
    ) -> Bool {
        let targetSlug = slug.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !targetSlug.isEmpty else { return false }
        let targetExtID = extensionID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetCap = capability?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // 1. Authoritative extension list check (explicit disabled/stopped wins over stale flags)
        let matchingExtensions = extensions.filter { ext in
            let extSlug = ext.slug.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if extSlug == targetSlug || (targetExtID != nil && extSlug == targetExtID) {
                return true
            }
            if let targetCap {
                return ext.capabilities.contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetCap }
            }
            return false
        }
        if !matchingExtensions.isEmpty {
            return matchingExtensions.contains(where: \.isActive)
        }

        // 2. Capability flag maps (ui-manifest.capabilities & shell/bootstrap.capabilities)
        for capMap in [capabilities, additionalCapabilities] {
            for (rawKey, enabled) in capMap where enabled {
                let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if key == targetSlug
                    || (targetExtID != nil && key == targetExtID)
                    || (targetCap != nil && key == targetCap) {
                    return true
                }
            }
        }

        // 3. UI slot contribution fallback (e.g. nav.workspace / view.route registered by the plugin)
        let appsPrefix = "/apps/\(targetSlug)/"
        let pluginsHTTP = "/api/v1/ext/plugins/\(targetSlug)/http"
        for slot in slots {
            let slotExt = slot.extensionID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if slotExt == targetSlug || (targetExtID != nil && slotExt == targetExtID) {
                return true
            }
            if let entry = slot.entryURL?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                if entry.hasPrefix(appsPrefix) || entry == pluginsHTTP || entry.hasPrefix(pluginsHTTP + "?") {
                    return true
                }
            }
        }

        return false
    }

    /// Returns `true` when the optional `workspace-hub-chat` plugin is installed and active.
    public func isWorkspaceHubChatAvailable(additionalCapabilities: [String: Bool] = [:]) -> Bool {
        hasExtension(
            slug: FDBExtensionSlugs.workspaceHubChat,
            extensionID: FDBExtensionSlugs.workspaceHubChatExtensionID,
            capability: FDBExtensionSlugs.workspaceHubChatCapability,
            additionalCapabilities: additionalCapabilities
        )
    }

    /// Returns `true` when the optional `workspace-meetings` plugin is installed and active.
    public func isWorkspaceMeetingsAvailable(additionalCapabilities: [String: Bool] = [:]) -> Bool {
        hasExtension(
            slug: FDBExtensionSlugs.workspaceMeetings,
            extensionID: FDBExtensionSlugs.workspaceMeetingsExtensionID,
            capability: FDBExtensionSlugs.workspaceMeetingsCapability,
            additionalCapabilities: additionalCapabilities
        )
    }

    /// Returns `true` when the `core.calendar` (or legacy `workspace-calendar`) plugin is installed and active.
    public func isWorkspaceCalendarAvailable(additionalCapabilities: [String: Bool] = [:]) -> Bool {
        hasExtension(
            slug: FDBExtensionSlugs.coreCalendar,
            extensionID: FDBExtensionSlugs.coreCalendar,
            capability: FDBExtensionSlugs.workspaceCalendarCapability,
            additionalCapabilities: additionalCapabilities
        )
            || hasExtension(
                slug: FDBExtensionSlugs.workspaceCalendar,
                extensionID: FDBExtensionSlugs.workspaceCalendarExtensionID,
                capability: FDBExtensionSlugs.workspaceCalendarCapability,
                additionalCapabilities: additionalCapabilities
            )
    }
}
