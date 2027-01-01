import Foundation

/// Enterprise white-label 10-slot color palette matching `TONE_UI_MOBILE_SPEC.md` §5
/// and `web/src/lib/brand.ts` (exact camelCase wire keys).
public struct BrandPalette: Sendable, Codable, Equatable, Hashable {
    public let canvasLight: String?
    public let canvasDark: String?
    public let surfaceLight: String?
    public let surfaceDark: String?
    public let borderLight: String?
    public let borderDark: String?
    public let accentColor: String?
    public let accentColorDark: String?
    public let inkMutedLight: String?
    public let inkMutedDark: String?

    public init(
        canvasLight: String? = nil,
        canvasDark: String? = nil,
        surfaceLight: String? = nil,
        surfaceDark: String? = nil,
        borderLight: String? = nil,
        borderDark: String? = nil,
        accentColor: String? = nil,
        accentColorDark: String? = nil,
        inkMutedLight: String? = nil,
        inkMutedDark: String? = nil
    ) {
        self.canvasLight = canvasLight
        self.canvasDark = canvasDark
        self.surfaceLight = surfaceLight
        self.surfaceDark = surfaceDark
        self.borderLight = borderLight
        self.borderDark = borderDark
        self.accentColor = accentColor
        self.accentColorDark = accentColorDark
        self.inkMutedLight = inkMutedLight
        self.inkMutedDark = inkMutedDark
    }
}

/// Brand visual asset URLs matching live `fdbased` `brand.Assets` keys
/// (`iconLight`, `iconDark`, `markLight`, `markDark`, `wordmarkLight`, `wordmarkDark`, `favicon`)
/// while remaining backward-compatible with legacy `logoUrl`/`logoDarkUrl`/`markUrl`/`faviconUrl` aliases.
public struct BrandAssets: Sendable, Codable, Equatable, Hashable {
    public let iconLight: String?
    public let iconDark: String?
    public let markLight: String?
    public let markDark: String?
    public let wordmarkLight: String?
    public let wordmarkDark: String?
    public let favicon: String?

    public var logoURL: String? { wordmarkLight ?? iconLight }
    public var logoDarkURL: String? { wordmarkDark ?? iconDark }
    public var markURL: String? { markLight }
    public var faviconURL: String? { favicon }

    public init(
        iconLight: String? = nil,
        iconDark: String? = nil,
        markLight: String? = nil,
        markDark: String? = nil,
        wordmarkLight: String? = nil,
        wordmarkDark: String? = nil,
        favicon: String? = nil
    ) {
        self.iconLight = iconLight
        self.iconDark = iconDark
        self.markLight = markLight
        self.markDark = markDark
        self.wordmarkLight = wordmarkLight
        self.wordmarkDark = wordmarkDark
        self.favicon = favicon
    }

    enum CodingKeys: String, CodingKey {
        case iconLight
        case iconDark
        case markLight
        case markDark
        case wordmarkLight
        case wordmarkDark
        case favicon
        // Legacy aliases
        case logoUrl
        case logoDarkUrl
        case markUrl
        case faviconUrl
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        iconLight = try ResilientDecode.firstNonBlank(from: container, keys: [.iconLight, .logoUrl])
        iconDark = try ResilientDecode.firstNonBlank(from: container, keys: [.iconDark, .logoDarkUrl])
        markLight = try ResilientDecode.firstNonBlank(from: container, keys: [.markLight, .markUrl])
        markDark = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .markDark))
        wordmarkLight = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .wordmarkLight))
        wordmarkDark = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .wordmarkDark))
        favicon = try ResilientDecode.firstNonBlank(from: container, keys: [.favicon, .faviconUrl])
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(iconLight, forKey: .iconLight)
        try container.encodeIfPresent(iconDark, forKey: .iconDark)
        try container.encodeIfPresent(markLight, forKey: .markLight)
        try container.encodeIfPresent(markDark, forKey: .markDark)
        try container.encodeIfPresent(wordmarkLight, forKey: .wordmarkLight)
        try container.encodeIfPresent(wordmarkDark, forKey: .wordmarkDark)
        try container.encodeIfPresent(favicon, forKey: .favicon)
    }
}

public struct BrandConfig: Sendable, Codable, Equatable, Hashable {
    public let brandName: String
    public let brandNameZh: String?
    public let tagline: String?
    public let defaultLocale: String?
    public let palette: BrandPalette?
    public let assets: BrandAssets?

    public init(
        brandName: String = "FDBase",
        brandNameZh: String? = nil,
        tagline: String? = nil,
        defaultLocale: String? = nil,
        palette: BrandPalette? = nil,
        assets: BrandAssets? = nil
    ) {
        self.brandName = brandName
        self.brandNameZh = brandNameZh
        self.tagline = tagline
        self.defaultLocale = defaultLocale
        self.palette = palette
        self.assets = assets
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        brandName = try container.decodeIfPresent(String.self, forKey: .brandName) ?? "FDBase"
        brandNameZh = try container.decodeIfPresent(String.self, forKey: .brandNameZh)
        tagline = try container.decodeIfPresent(String.self, forKey: .tagline)
        defaultLocale = try container.decodeIfPresent(String.self, forKey: .defaultLocale)
        palette = try container.decodeIfPresent(BrandPalette.self, forKey: .palette)
        assets = try container.decodeIfPresent(BrandAssets.self, forKey: .assets)
    }
}

public struct ShellSetupStatus: Sendable, Codable, Equatable, Hashable {
    public let initialized: Bool
    public let setupTokenRequired: Bool
    public let mode: String?
    public let defaultLocale: String?

    public init(
        initialized: Bool = true,
        setupTokenRequired: Bool = false,
        mode: String? = nil,
        defaultLocale: String? = nil
    ) {
        self.initialized = initialized
        self.setupTokenRequired = setupTokenRequired
        self.mode = mode
        self.defaultLocale = defaultLocale
    }

    enum CodingKeys: String, CodingKey {
        case initialized
        case setupTokenRequired = "setup_token_required"
        case mode
        case defaultLocale = "default_locale"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        initialized = try container.decodeIfPresent(Bool.self, forKey: .initialized) ?? true
        setupTokenRequired = try container.decodeIfPresent(Bool.self, forKey: .setupTokenRequired) ?? false
        mode = try container.decodeIfPresent(String.self, forKey: .mode)
        defaultLocale = try container.decodeIfPresent(String.self, forKey: .defaultLocale)
    }
}

public struct ShellAuthMe: Sendable, Codable, Equatable, Hashable {
    public let user: UserProfile
    public let org: OrgSummary?
    public let authMethod: AuthMethod
    public let sessionID: String?
    public let hasPassword: Bool
    public let mustChangePassword: Bool
    public let scopes: [String]

    public init(
        user: UserProfile,
        org: OrgSummary? = nil,
        authMethod: AuthMethod = .bearer,
        sessionID: String? = nil,
        hasPassword: Bool = false,
        mustChangePassword: Bool = false,
        scopes: [String] = []
    ) {
        self.user = user
        self.org = org
        self.authMethod = authMethod
        self.sessionID = sessionID
        self.hasPassword = hasPassword
        self.mustChangePassword = mustChangePassword
        self.scopes = scopes
    }

    enum CodingKeys: String, CodingKey {
        case user
        case org
        case authMethod = "auth_method"
        case sessionID = "session_id"
        case hasPassword = "has_password"
        case mustChangePassword = "must_change_password"
        case scopes
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        user = try container.decode(UserProfile.self, forKey: .user)
        org = try container.decodeIfPresent(OrgSummary.self, forKey: .org)
        authMethod = try container.decodeIfPresent(AuthMethod.self, forKey: .authMethod) ?? .bearer
        sessionID = try container.decodeIfPresent(String.self, forKey: .sessionID)
        hasPassword = try container.decodeIfPresent(Bool.self, forKey: .hasPassword) ?? false
        mustChangePassword = try container.decodeIfPresent(Bool.self, forKey: .mustChangePassword) ?? false
        scopes = try container.decodeIfPresent([String].self, forKey: .scopes) ?? []
    }
}

/// Reference to the L4 Fit-Out base layer for `fdbase.os_layout/v2`.
public struct OSLayoutBaseRef: Sendable, Codable, Equatable, Hashable {
    public let orgMode: String?
    public let fitoutSlug: String?
    public let fitoutVersion: String?
    public let presetID: String?

    public init(
        orgMode: String? = nil,
        fitoutSlug: String? = nil,
        fitoutVersion: String? = nil,
        presetID: String? = nil
    ) {
        self.orgMode = orgMode
        self.fitoutSlug = fitoutSlug
        self.fitoutVersion = fitoutVersion
        self.presetID = presetID
    }

    enum CodingKeys: String, CodingKey {
        case orgMode = "org_mode"
        case fitoutSlug = "fitout_slug"
        case fitoutVersion = "fitout_version"
        case presetID = "preset_id"
    }
}

/// Lightweight wallpaper source descriptor (`preset` / `solid` / `asset`) decoded for schema parity.
/// Mobile never downloads or renders desktop wallpaper images.
public struct OSLayoutWallpaperSource: Sendable, Codable, Equatable, Hashable {
    public let kind: String
    public let id: String?
    public let token: String?
    public let assetID: String?

    public init(kind: String, id: String? = nil, token: String? = nil, assetID: String? = nil) {
        self.kind = kind
        self.id = id
        self.token = token
        self.assetID = assetID
    }

    enum CodingKeys: String, CodingKey {
        case kind
        case id
        case token
        case assetID = "asset_id"
    }
}

/// Order-only home page item (`app` / `folder` / `widget`) in `fdbase.os_layout/v2`.
public struct OSLayoutItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let kind: String
    public let appID: String?
    public let widgetID: String?
    public let title: String?
    public let size: String?
    public let children: [OSLayoutItem]

    public init(
        id: String,
        kind: String,
        appID: String? = nil,
        widgetID: String? = nil,
        title: String? = nil,
        size: String? = nil,
        children: [OSLayoutItem] = []
    ) {
        self.id = id
        self.kind = kind
        self.appID = appID
        self.widgetID = widgetID
        self.title = title
        self.size = size
        self.children = children
    }

    enum CodingKeys: String, CodingKey {
        case id
        case kind
        case appID = "app_id"
        case widgetID = "widget_id"
        case title
        case size
        case children
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "app"
        appID = try container.decodeIfPresent(String.self, forKey: .appID)
        widgetID = try container.decodeIfPresent(String.self, forKey: .widgetID)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        size = try container.decodeIfPresent(String.self, forKey: .size)
        children = try container.decodeIfPresent([OSLayoutItem].self, forKey: .children) ?? []
    }
}

/// A home page inside `fdbase.os_layout/v2`.
public struct OSLayoutPage: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let items: [OSLayoutItem]

    public init(id: String, name: String = "", items: [OSLayoutItem] = []) {
        self.id = id
        self.name = name
        self.items = items
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        items = try container.decodeIfPresent([OSLayoutItem].self, forKey: .items) ?? []
    }
}

/// Home section of `fdbase.os_layout/v2` (ignores desktop wallpaper images).
public struct OSLayoutHome: Sendable, Codable, Equatable, Hashable {
    public let pages: [OSLayoutPage]
    public let deletedIDs: [String]

    public init(pages: [OSLayoutPage] = [], deletedIDs: [String] = []) {
        self.pages = pages
        self.deletedIDs = deletedIDs
    }

    enum CodingKeys: String, CodingKey {
        case pages
        case deletedIDs = "deleted_ids"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pages = try container.decodeIfPresent([OSLayoutPage].self, forKey: .pages) ?? []
        deletedIDs = try container.decodeIfPresent([String].self, forKey: .deletedIDs) ?? []
    }
}

/// Per-app open preference inside `shell_prefs.app_open_prefs`.
public struct OSLayoutAppOpenPref: Sendable, Codable, Equatable, Hashable {
    public let showOnHome: Bool?
    public let openMode: String?

    public init(showOnHome: Bool? = nil, openMode: String? = nil) {
        self.showOnHome = showOnHome
        self.openMode = openMode
    }

    enum CodingKeys: String, CodingKey {
        case showOnHome = "show_on_home"
        case openMode = "open_mode"
    }
}

/// Shell preferences subset relevant to mobile (`pinned_apps`, `app_open_prefs`).
public struct OSLayoutShellPrefs: Sendable, Codable, Equatable, Hashable {
    public let pinnedApps: [String]
    public let hiddenDockKeys: [String]
    public let appOpenPrefs: [String: OSLayoutAppOpenPref]

    public init(
        pinnedApps: [String] = [],
        hiddenDockKeys: [String] = [],
        appOpenPrefs: [String: OSLayoutAppOpenPref] = [:]
    ) {
        self.pinnedApps = pinnedApps
        self.hiddenDockKeys = hiddenDockKeys
        self.appOpenPrefs = appOpenPrefs
    }

    enum CodingKeys: String, CodingKey {
        case pinnedApps = "pinned_apps"
        case hiddenDockKeys = "hidden_dock_keys"
        case appOpenPrefs = "app_open_prefs"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pinnedApps = try container.decodeIfPresent([String].self, forKey: .pinnedApps) ?? []
        hiddenDockKeys = try container.decodeIfPresent([String].self, forKey: .hiddenDockKeys) ?? []
        appOpenPrefs = try container.decodeIfPresent([String: OSLayoutAppOpenPref].self, forKey: .appOpenPrefs) ?? [:]
    }
}

/// Cross-platform `fdbase.os_layout/v2` envelope embedded in `GET /api/v1/shell/bootstrap`
/// and `GET /api/v1/shell/os-layout`. Intentionally ignores desktop-only `stage_patch`
/// and wallpaper images while preserving pinned apps, page order, and tombstone `deleted_ids`.
public struct OSLayoutEnvelope: Sendable, Codable, Equatable, Hashable {
    public static let currentSchemaVersion = "fdbase.os_layout/v2"

    public let schemaVersion: String
    public let exists: Bool
    public let revision: Int
    public let updatedAt: String?
    public let updatedByDevice: String?
    public let baseRef: OSLayoutBaseRef?
    public let home: OSLayoutHome?
    public let shellPrefs: OSLayoutShellPrefs?
    public let deletedIDs: [String]

    public init(
        schemaVersion: String = OSLayoutEnvelope.currentSchemaVersion,
        exists: Bool = false,
        revision: Int = 0,
        updatedAt: String? = nil,
        updatedByDevice: String? = nil,
        baseRef: OSLayoutBaseRef? = nil,
        home: OSLayoutHome? = nil,
        shellPrefs: OSLayoutShellPrefs? = nil,
        deletedIDs: [String] = []
    ) {
        self.schemaVersion = schemaVersion
        self.exists = exists
        self.revision = revision
        self.updatedAt = updatedAt
        self.updatedByDevice = updatedByDevice
        self.baseRef = baseRef
        self.home = home
        self.shellPrefs = shellPrefs
        self.deletedIDs = deletedIDs
    }

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case exists
        case revision
        case updatedAt = "updated_at"
        case updatedByDevice = "updated_by_device"
        case baseRef = "base_ref"
        case home
        case shellPrefs = "shell_prefs"
        case deletedIDs = "deleted_ids"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try container.decodeIfPresent(String.self, forKey: .schemaVersion) ?? Self.currentSchemaVersion
        exists = try container.decodeIfPresent(Bool.self, forKey: .exists) ?? false
        revision = try container.decodeIfPresent(Int.self, forKey: .revision) ?? 0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        updatedByDevice = try container.decodeIfPresent(String.self, forKey: .updatedByDevice)
        baseRef = try container.decodeIfPresent(OSLayoutBaseRef.self, forKey: .baseRef)
        home = try container.decodeIfPresent(OSLayoutHome.self, forKey: .home)
        shellPrefs = try container.decodeIfPresent(OSLayoutShellPrefs.self, forKey: .shellPrefs)
        deletedIDs = try container.decodeIfPresent([String].self, forKey: .deletedIDs) ?? []
    }

    /// All tombstone deleted IDs merged across top-level and `home.deleted_ids`.
    public var allDeletedIDs: Set<String> {
        Set(deletedIDs + (home?.deletedIDs ?? []))
    }

    /// Ordered app identifiers for prioritizing mobile Hub entries:
    /// starts with `shell_prefs.pinned_apps`, followed by app items from `home.pages` (including folders),
    /// filtering out tombstoned `deleted_ids`.
    public var orderedPinnedAppIDs: [String] {
        let tombstones = allDeletedIDs
        var seen: Set<String> = []
        var result: [String] = []

        func appendIfValid(_ raw: String?) {
            guard let trimmed = ResilientDecode.nonBlank(raw)?.lowercased() else { return }
            guard !tombstones.contains(trimmed), seen.insert(trimmed).inserted else { return }
            result.append(trimmed)
        }

        for app in shellPrefs?.pinnedApps ?? [] {
            appendIfValid(app)
        }
        for page in home?.pages ?? [] where !tombstones.contains(page.id) {
            for item in page.items where !tombstones.contains(item.id) {
                if item.kind == "app" {
                    appendIfValid(item.appID)
                } else if item.kind == "folder" {
                    for child in item.children where !tombstones.contains(child.id) && child.kind == "app" {
                        appendIfValid(child.appID)
                    }
                }
            }
        }
        return result
    }
}

/// SSE payload for `event: os_layout_changed` delivered on `/api/v1/auth/events`.
public struct OSLayoutChangedEvent: Sendable, Codable, Equatable, Hashable {
    public let userID: String?
    public let revision: Int
    public let updatedByDevice: String?

    public init(userID: String? = nil, revision: Int = 0, updatedByDevice: String? = nil) {
        self.userID = userID
        self.revision = revision
        self.updatedByDevice = updatedByDevice
    }

    enum CodingKeys: String, CodingKey {
        case userID = "user_id"
        case revision
        case updatedByDevice = "updated_by_device"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        userID = try container.decodeIfPresent(String.self, forKey: .userID)
        revision = try container.decodeIfPresent(Int.self, forKey: .revision) ?? 0
        updatedByDevice = try container.decodeIfPresent(String.self, forKey: .updatedByDevice)
    }
}

/// 1-RTT shell bootstrap response matching real `GET /api/v1/shell/bootstrap`.
public struct ShellBootstrap: Sendable, Codable, Equatable, Hashable {
    public let setup: ShellSetupStatus
    public let brand: BrandConfig
    public let me: ShellAuthMe?
    public let spaces: [SpaceSummary]
    public let pendingApprovalsCount: Int
    public let capabilities: [String: Bool]
    public let enabledPlugins: [String]
    public let profile: String?
    public let uiManifest: UIManifest
    public let osLayout: OSLayoutEnvelope?
    public let osLayoutRevision: Int

    public init(
        setup: ShellSetupStatus = ShellSetupStatus(),
        brand: BrandConfig = BrandConfig(),
        me: ShellAuthMe? = nil,
        spaces: [SpaceSummary] = [],
        pendingApprovalsCount: Int = 0,
        capabilities: [String: Bool] = [:],
        enabledPlugins: [String] = [],
        profile: String? = nil,
        uiManifest: UIManifest = UIManifest(),
        osLayout: OSLayoutEnvelope? = nil,
        osLayoutRevision: Int = 0
    ) {
        self.setup = setup
        self.brand = brand
        self.me = me
        self.spaces = spaces
        self.pendingApprovalsCount = pendingApprovalsCount
        self.capabilities = capabilities
        self.enabledPlugins = enabledPlugins
        self.profile = profile
        self.uiManifest = uiManifest
        self.osLayout = osLayout
        self.osLayoutRevision = osLayoutRevision
    }

    enum CodingKeys: String, CodingKey {
        case setup
        case brand
        case me
        case spaces
        case pendingApprovalsCount = "pending_approvals_count"
        case capabilities
        case enabledPlugins = "enabled_plugins"
        case profile
        case uiManifest = "ui_manifest"
        case osLayout = "os_layout"
        case osLayoutRevision = "os_layout_revision"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        setup = try container.decodeIfPresent(ShellSetupStatus.self, forKey: .setup) ?? ShellSetupStatus()
        brand = try container.decodeIfPresent(BrandConfig.self, forKey: .brand) ?? BrandConfig()
        me = try container.decodeIfPresent(ShellAuthMe.self, forKey: .me)
        spaces = try container.decodeIfPresent([SpaceSummary].self, forKey: .spaces) ?? []
        pendingApprovalsCount = try container.decodeIfPresent(Int.self, forKey: .pendingApprovalsCount) ?? 0
        capabilities = try container.decodeIfPresent([String: Bool].self, forKey: .capabilities) ?? [:]
        enabledPlugins = try container.decodeIfPresent([String].self, forKey: .enabledPlugins) ?? []
        profile = try container.decodeIfPresent(String.self, forKey: .profile)
        uiManifest = try container.decodeIfPresent(UIManifest.self, forKey: .uiManifest) ?? UIManifest()
        osLayout = try container.decodeIfPresent(OSLayoutEnvelope.self, forKey: .osLayout)
        osLayoutRevision = try container.decodeIfPresent(Int.self, forKey: .osLayoutRevision) ?? osLayout?.revision ?? 0
    }

    /// Evaluates whether a plugin (`core.chat`, `core.workspace`, `workspace-hub-chat`, etc.) is enabled
    /// across `enabled_plugins` (`fdbase`), `capabilities`, and `ui_manifest`.
    public func isPluginEnabled(_ pluginID: String) -> Bool {
        let aliases = ServerCapabilities.canonicalPluginAliases(for: pluginID)
        guard !aliases.isEmpty else { return false }
        let normalizedEnabled = Set(enabledPlugins.compactMap { ResilientDecode.nonBlank($0)?.lowercased() })
        if !normalizedEnabled.isEmpty {
            return !normalizedEnabled.isDisjoint(with: aliases)
        }
        for (rawKey, enabled) in capabilities where enabled {
            if aliases.contains(rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
                return true
            }
        }
        for alias in aliases {
            if uiManifest.hasExtension(slug: alias, additionalCapabilities: capabilities) {
                return true
            }
        }
        return false
    }

    /// Resolves the effective organization operating mode (`"opc"` vs `"enterprise"`),
    /// preferring `me.org.mode` and falling back to `setup.mode`.
    public var effectiveOrgMode: String? {
        ResilientDecode.nonBlank(me?.org?.mode) ?? ResilientDecode.nonBlank(setup.mode)
    }

    /// Returns `true` when the workspace is operating in personal (`opc`) mode.
    public var isPersonalMode: Bool {
        effectiveOrgMode?.lowercased() == "opc"
    }
}
