import Foundation

// MARK: - KB Governance

/// File governance metadata returned by `GET /api/v1/spaces/{slug}/files/governance?path=...`.
public struct KBFileGovernance: Sendable, Codable, Equatable, Hashable {
    public let path: String
    public let status: String
    public let ownerID: String?
    public let ownerName: String?
    public let reviewCycleDays: Int?
    public let nextReviewAt: String?
    public let tags: [String]
    public let summary: String?
    public let updatedAt: String?

    public init(
        path: String = "",
        status: String = "draft",
        ownerID: String? = nil,
        ownerName: String? = nil,
        reviewCycleDays: Int? = nil,
        nextReviewAt: String? = nil,
        tags: [String] = [],
        summary: String? = nil,
        updatedAt: String? = nil
    ) {
        self.path = path
        self.status = status
        self.ownerID = ownerID
        self.ownerName = ownerName
        self.reviewCycleDays = reviewCycleDays
        self.nextReviewAt = nextReviewAt
        self.tags = tags
        self.summary = summary
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case path
        case relPath = "rel_path"
        case status
        case lifecycleStatus = "lifecycle_status"
        case ownerID = "owner_id"
        case ownerName = "owner_name"
        case reviewCycleDays = "review_cycle_days"
        case nextReviewAt = "next_review_at"
        case tags
        case summary
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try ResilientDecode.firstNonBlank(from: container, keys: [.path, .relPath]) ?? ""
        status = try ResilientDecode.firstNonBlank(from: container, keys: [.status, .lifecycleStatus]) ?? "draft"
        ownerID = try container.decodeIfPresent(String.self, forKey: .ownerID)
        ownerName = try container.decodeIfPresent(String.self, forKey: .ownerName)
        reviewCycleDays = try container.decodeIfPresent(Int.self, forKey: .reviewCycleDays)
        nextReviewAt = try container.decodeIfPresent(String.self, forKey: .nextReviewAt)
        tags = try container.decodeIfPresent([String].self, forKey: .tags) ?? []
        summary = try container.decodeIfPresent(String.self, forKey: .summary)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(ownerID, forKey: .ownerID)
        try container.encodeIfPresent(ownerName, forKey: .ownerName)
        try container.encodeIfPresent(reviewCycleDays, forKey: .reviewCycleDays)
        try container.encodeIfPresent(nextReviewAt, forKey: .nextReviewAt)
        try container.encode(tags, forKey: .tags)
        try container.encodeIfPresent(summary, forKey: .summary)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

// MARK: - Multi-Dimensional Tables (/api/v1/tables/*)

/// Summary metadata for a multi-dimensional table returned by `GET /api/v1/tables`.
public struct TableSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let slug: String
    public let name: String
    public let description: String
    public let primaryFieldID: String?
    public let approvalLockFields: [String]
    public let storageTier: String?
    public let backingMode: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        slug: String = "",
        name: String,
        description: String = "",
        primaryFieldID: String? = nil,
        approvalLockFields: [String] = [],
        storageTier: String? = nil,
        backingMode: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.slug = slug
        self.name = name
        self.description = description
        self.primaryFieldID = primaryFieldID
        self.approvalLockFields = approvalLockFields
        self.storageTier = storageTier
        self.backingMode = backingMode
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case slug
        case name
        case description
        case primaryFieldID = "primary_field_id"
        case approvalLockFields = "approval_lock_fields"
        case storageTier = "storage_tier"
        case backingMode = "backing_mode"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        slug = try container.decodeIfPresent(String.self, forKey: .slug) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? slug
        description = try container.decodeIfPresent(String.self, forKey: .description) ?? ""
        primaryFieldID = try container.decodeIfPresent(String.self, forKey: .primaryFieldID)
        approvalLockFields = try container.decodeIfPresent([String].self, forKey: .approvalLockFields) ?? []
        storageTier = try container.decodeIfPresent(String.self, forKey: .storageTier)
        backingMode = try container.decodeIfPresent(String.self, forKey: .backingMode)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

/// Typed field schema definition matching `fdbased` `tables.Field`.
public struct TableField: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tableID: String
    public let fieldKey: String
    public let name: String
    public let type: String
    public let options: [String: AnyJSONValue]
    public let position: Int
    public let indexed: Bool
    public let sensitive: Bool

    public init(
        id: String,
        tableID: String = "",
        fieldKey: String,
        name: String,
        type: String = "text",
        options: [String: AnyJSONValue] = [:],
        position: Int = 0,
        indexed: Bool = false,
        sensitive: Bool = false
    ) {
        self.id = id
        self.tableID = tableID
        self.fieldKey = fieldKey
        self.name = name
        self.type = type
        self.options = options
        self.position = position
        self.indexed = indexed
        self.sensitive = sensitive
    }

    /// Returns whether the column is computed server-side (read-only in creation/edit forms).
    public var isComputedOrReadOnly: Bool {
        let lower = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "formula" || lower == "lookup" || lower == "rollup" || lower == "auto_number"
    }

    /// Extracts configured option choices for `single_select` / `multi_select` fields when present.
    public var selectChoices: [String] {
        guard let choicesVal = options["choices"] ?? options["options"] else { return [] }
        guard case let .array(items) = choicesVal else { return [] }
        return items.compactMap { item -> String? in
            if let direct = ResilientDecode.nonBlank(item.stringValue) {
                return direct
            }
            if case let .object(dict) = item {
                return ResilientDecode.nonBlank(dict["label"]?.stringValue ?? dict["name"]?.stringValue ?? dict["value"]?.stringValue)
            }
            return nil
        }
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tableID = "table_id"
        case fieldKey = "field_key"
        case name
        case type
        case options
        case position
        case indexed
        case sensitive
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        tableID = try container.decodeIfPresent(String.self, forKey: .tableID) ?? ""
        fieldKey = try container.decodeIfPresent(String.self, forKey: .fieldKey) ?? id
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? fieldKey
        type = try container.decodeIfPresent(String.self, forKey: .type) ?? "text"
        options = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .options) ?? [:]
        position = try container.decodeIfPresent(Int.self, forKey: .position) ?? 0
        indexed = try container.decodeIfPresent(Bool.self, forKey: .indexed) ?? false
        sensitive = try container.decodeIfPresent(Bool.self, forKey: .sensitive) ?? false
    }
}

/// View definition matching `fdbased` `tables.View`.
public struct TableViewSpec: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tableID: String
    public let name: String
    public let kind: String
    public let position: Int

    public init(
        id: String,
        tableID: String = "",
        name: String,
        kind: String = "grid",
        position: Int = 0
    ) {
        self.id = id
        self.tableID = tableID
        self.name = name
        self.kind = kind
        self.position = position
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tableID = "table_id"
        case name
        case kind
        case position
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        tableID = try container.decodeIfPresent(String.self, forKey: .tableID) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "grid"
        position = try container.decodeIfPresent(Int.self, forKey: .position) ?? 0
    }
}

/// Aggregated schema payload returned by `GET /api/v1/tables/{id}`.
public struct TableWithSchema: Sendable, Codable, Equatable, Hashable {
    public let table: TableSummary
    public let fields: [TableField]
    public let views: [TableViewSpec]

    public init(
        table: TableSummary,
        fields: [TableField] = [],
        views: [TableViewSpec] = []
    ) {
        self.table = table
        self.fields = fields
        self.views = views
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        table = try container.decode(TableSummary.self, forKey: .table)
        fields = try container.decodeIfPresent([TableField].self, forKey: .fields) ?? []
        views = try container.decodeIfPresent([TableViewSpec].self, forKey: .views) ?? []
    }
}

/// Single multi-dimensional table record matching `fdbased` `tables.Record`.
public struct TableRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tableID: String
    public let spaceID: String
    public let autoNumber: Int64
    public let data: [String: AnyJSONValue]
    public let computed: [String: AnyJSONValue]
    public let recalcStatus: String
    public let dataVersion: Int
    public let locked: Bool
    public let updatedAt: String?

    public init(
        id: String,
        tableID: String = "",
        spaceID: String = "",
        autoNumber: Int64 = 0,
        data: [String: AnyJSONValue] = [:],
        computed: [String: AnyJSONValue] = [:],
        recalcStatus: String = "idle",
        dataVersion: Int = 1,
        locked: Bool = false,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.tableID = tableID
        self.spaceID = spaceID
        self.autoNumber = autoNumber
        self.data = data
        self.computed = computed
        self.recalcStatus = recalcStatus
        self.dataVersion = dataVersion
        self.locked = locked
        self.updatedAt = updatedAt
    }

    /// Resolves a field value checking `data` first and falling back to server-derived `computed`.
    public func value(for fieldKey: String) -> AnyJSONValue? {
        if let raw = data[fieldKey], raw != .null {
            return raw
        }
        if let comp = computed[fieldKey], comp != .null {
            return comp
        }
        return nil
    }

    /// Formats a field cell value cleanly for mobile card/grid display.
    public func formattedValue(for field: TableField) -> String {
        if field.type.lowercased() == "auto_number" && value(for: field.fieldKey) == nil {
            return autoNumber > 0 ? "#\(autoNumber)" : "—"
        }
        guard let val = value(for: field.fieldKey) else { return "—" }
        return Self.formatJSONValue(val, fieldType: field.type)
    }

    public static func formatJSONValue(_ value: AnyJSONValue, fieldType: String = "text") -> String {
        switch value {
        case .null:
            return "—"
        case let .bool(flag):
            return flag ? "是" : "否"
        case let .int(num):
            if fieldType.lowercased() == "percent" {
                return "\(num)%"
            }
            return "\(num)"
        case let .double(num):
            if fieldType.lowercased() == "percent" {
                return String(format: "%.1f%%", num)
            }
            if num.rounded() == num && abs(num) < 1_000_000_000 {
                return "\(Int64(num))"
            }
            return String(format: "%.2f", num)
        case let .string(text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "—" : trimmed
        case let .array(items):
            let parts = items.compactMap { item -> String? in
                let formatted = formatJSONValue(item)
                return formatted == "—" ? nil : formatted
            }
            return parts.isEmpty ? "—" : parts.joined(separator: "、")
        case let .object(dict):
            if let title = dict["title"]?.stringValue ?? dict["name"]?.stringValue ?? dict["label"]?.stringValue {
                return title
            }
            return "\(dict.count) 项"
        }
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tableID = "table_id"
        case spaceID = "space_id"
        case autoNumber = "auto_number"
        case data
        case computed
        case recalcStatus = "recalc_status"
        case dataVersion = "data_version"
        case locked
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        tableID = try container.decodeIfPresent(String.self, forKey: .tableID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        autoNumber = try container.decodeIfPresent(Int64.self, forKey: .autoNumber) ?? 0
        data = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .data) ?? [:]
        computed = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .computed) ?? [:]
        recalcStatus = try container.decodeIfPresent(String.self, forKey: .recalcStatus) ?? "idle"
        dataVersion = try container.decodeIfPresent(Int.self, forKey: .dataVersion) ?? 1
        locked = try container.decodeIfPresent(Bool.self, forKey: .locked) ?? false
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct TableQueryFilter: Sendable, Codable, Equatable, Hashable {
    public let field: String
    public let op: String
    public let value: AnyJSONValue?

    public init(field: String, op: String, value: AnyJSONValue? = nil) {
        self.field = field
        self.op = op
        self.value = value
    }
}

public struct TableQuerySort: Sendable, Codable, Equatable, Hashable {
    public let field: String
    public let desc: Bool

    public init(field: String, desc: Bool = false) {
        self.field = field
        self.desc = desc
    }
}

public struct TableQueryRequest: Sendable, Codable, Equatable, Hashable {
    public let limit: Int
    public let offset: Int
    public let cursor: String?
    public let search: String?
    public let filterConjunction: String?
    public let filters: [TableQueryFilter]
    public let sorts: [TableQuerySort]

    public init(
        limit: Int = 50,
        offset: Int = 0,
        cursor: String? = nil,
        search: String? = nil,
        filterConjunction: String? = nil,
        filters: [TableQueryFilter] = [],
        sorts: [TableQuerySort] = []
    ) {
        self.limit = limit
        self.offset = offset
        self.cursor = cursor
        self.search = search
        self.filterConjunction = filterConjunction
        self.filters = filters
        self.sorts = sorts
    }

    enum CodingKeys: String, CodingKey {
        case limit
        case offset
        case cursor
        case search
        case filterConjunction = "filter_conjunction"
        case filters
        case sorts
    }
}

public struct TableQueryResult: Sendable, Codable, Equatable, Hashable {
    public let items: [TableRecord]
    public let total: Int64
    public let fields: [TableField]
    public let nextCursor: String?

    public init(
        items: [TableRecord] = [],
        total: Int64 = 0,
        fields: [TableField] = [],
        nextCursor: String? = nil
    ) {
        self.items = items
        self.total = total
        self.fields = fields
        self.nextCursor = nextCursor
    }

    enum CodingKeys: String, CodingKey {
        case items
        case total
        case fields
        case nextCursor = "next_cursor"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        items = try container.decodeIfPresent([TableRecord].self, forKey: .items) ?? []
        total = try container.decodeIfPresent(Int64.self, forKey: .total) ?? Int64(items.count)
        fields = try container.decodeIfPresent([TableField].self, forKey: .fields) ?? []
        nextCursor = try container.decodeIfPresent(String.self, forKey: .nextCursor)
    }
}

public struct CreateTableRecordRequest: Sendable, Codable, Equatable, Hashable {
    public let data: [String: AnyJSONValue]

    public init(data: [String: AnyJSONValue]) {
        self.data = data
    }
}

public struct UpdateTableRecordRequest: Sendable, Codable, Equatable, Hashable {
    public let data: [String: AnyJSONValue]
    public let expectedDataVersion: Int?

    public init(data: [String: AnyJSONValue], expectedDataVersion: Int? = nil) {
        self.data = data
        self.expectedDataVersion = expectedDataVersion
    }

    enum CodingKeys: String, CodingKey {
        case data
        case expectedDataVersion = "expected_data_version"
    }
}

// MARK: - Core Calendar (/api/v1/calendar/*)

/// Calendar transparency controlling whether an occurrence blocks free/busy availability.
public enum CalendarEventTransparency: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case opaque
    case transparent

    public var displayTitle: String { self == .opaque ? "忙碌" : "空闲" }

    public static func fromWire(_ raw: String?) -> CalendarEventTransparency {
        raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "transparent" ? .transparent : .opaque
    }
}

/// Space calendar summary returned by `GET /api/v1/calendar/calendars` and `POST /api/v1/calendar/calendars/ensure-default`.
public struct WorkspaceCalendarSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let spaceSlug: String
    public let name: String
    public let description: String?
    public let colorToken: String
    public let timezone: String
    public let isDefault: Bool
    public let visibility: String
    public let provider: String
    public let isReadOnly: Bool
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String, orgID: String = "", spaceID: String = "", spaceSlug: String = "",
        name: String, description: String? = nil, colorToken: String = "accent",
        timezone: String = TimeZone.current.identifier, isDefault: Bool = false,
        visibility: String = "shared", provider: String = "local", isReadOnly: Bool = false,
        createdAt: String? = nil, updatedAt: String? = nil
    ) {
        self.id = id; self.orgID = orgID; self.spaceID = spaceID; self.spaceSlug = spaceSlug
        self.name = name; self.description = description; self.colorToken = colorToken
        self.timezone = timezone; self.isDefault = isDefault; self.visibility = visibility
        self.provider = provider; self.isReadOnly = isReadOnly
        self.createdAt = createdAt; self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, name, description, color, timezone, visibility, provider
        case orgID = "org_id", spaceID = "space_id", spaceSlug = "space_slug"
        case colorToken = "color_token", isDefault = "is_default", isReadOnly = "is_read_only"
        case createdAt = "created_at", updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: c, forKey: .id) ?? ""
        orgID = try c.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        spaceSlug = try c.decodeIfPresent(String.self, forKey: .spaceSlug) ?? spaceID
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description)
        colorToken = try ResilientDecode.firstNonBlank(from: c, keys: [.colorToken, .color]) ?? "accent"
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        isDefault = try c.decodeIfPresent(Bool.self, forKey: .isDefault) ?? false
        visibility = try c.decodeIfPresent(String.self, forKey: .visibility) ?? "shared"
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? "local"
        isReadOnly = try c.decodeIfPresent(Bool.self, forKey: .isReadOnly) ?? false
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id); try c.encode(orgID, forKey: .orgID)
        try c.encode(spaceID, forKey: .spaceID); try c.encode(spaceSlug, forKey: .spaceSlug)
        try c.encode(name, forKey: .name); try c.encodeIfPresent(description, forKey: .description)
        try c.encode(colorToken, forKey: .color); try c.encode(timezone, forKey: .timezone)
        try c.encode(isDefault, forKey: .isDefault); try c.encode(visibility, forKey: .visibility)
        try c.encode(provider, forKey: .provider); try c.encode(isReadOnly, forKey: .isReadOnly)
        try c.encodeIfPresent(createdAt, forKey: .createdAt); try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

/// Request payload for `POST /api/v1/calendar/calendars/ensure-default`.
public struct EnsureDefaultCalendarRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public init(spaceID: String) { self.spaceID = spaceID }
    enum CodingKeys: String, CodingKey { case spaceID = "space_id" }
}

public struct CalendarAttendee: Sendable, Codable, Equatable, Hashable {
    public let email: String
    public let name: String?
    public let status: String?
    public let role: String?
    public let isExternal: Bool

    public init(email: String, name: String? = nil, status: String? = nil, role: String? = nil, isExternal: Bool = false) {
        self.email = email; self.name = name; self.status = status; self.role = role; self.isExternal = isExternal
    }

    enum CodingKeys: String, CodingKey {
        case email, name, status, role
        case isExternal = "is_external"
    }

    public init(from decoder: any Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let rawEmail = try? single.decode(String.self) {
            email = rawEmail.trimmingCharacters(in: .whitespacesAndNewlines)
            name = nil; status = nil; role = nil; isExternal = false
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        email = try c.decodeIfPresent(String.self, forKey: .email) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        role = try c.decodeIfPresent(String.self, forKey: .role)
        isExternal = try c.decodeIfPresent(Bool.self, forKey: .isExternal) ?? false
    }
}

/// Resilient calendar event/occurrence DTO matching `core.calendar` `CalendarEventSummary` & `CalendarEventOccurrence`.
public struct CalendarEventItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let eventID: String
    public let calendarID: String
    public let orgID: String?
    public let spaceID: String?
    public var calendarName: String?
    public let colorToken: String
    public let spaceSlug: String?
    public let title: String
    public let description: String?
    public let location: String?
    public let conferenceURL: String?
    public let startUTC: String
    public let endUTC: String
    public let startLocal: String?
    public let endLocal: String?
    public let startDate: String?
    public let endDate: String?
    public let startTZ: String
    public let endTZ: String
    public let isAllDay: Bool
    public let isRecurring: Bool
    public let rrule: String?
    public let exdates: [String]
    public let status: String
    public let transparency: String
    public let attendees: [CalendarAttendee]
    public let linkedURIs: [String]
    public let externalUID: String?
    public let createdAt: String?
    public let updatedAt: String?
    public let uri: String?

    /// Stable per-occurrence identity key (`event_id::starts_at`) aligned with cross-client conflict tracking.
    public var occurrenceKey: String { "\(eventID)::\(startUTC)" }
    public var isTransparent: Bool { CalendarEventTransparency.fromWire(transparency) == .transparent }
    public var isCancelled: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "cancelled" || lower == "canceled"
    }

    public init(
        id: String, eventID: String? = nil, calendarID: String, orgID: String? = nil, spaceID: String? = nil,
        calendarName: String? = nil, colorToken: String = "accent", spaceSlug: String? = nil,
        title: String, description: String? = nil, location: String? = nil, conferenceURL: String? = nil,
        startUTC: String, endUTC: String, startLocal: String? = nil, endLocal: String? = nil,
        startDate: String? = nil, endDate: String? = nil, startTZ: String = "UTC", endTZ: String = "UTC",
        isAllDay: Bool = false, isRecurring: Bool = false, rrule: String? = nil, exdates: [String] = [],
        status: String = "confirmed", transparency: String = "opaque",
        attendees: [CalendarAttendee] = [], linkedURIs: [String] = [],
        externalUID: String? = nil, createdAt: String? = nil, updatedAt: String? = nil, uri: String? = nil
    ) {
        self.id = id; self.eventID = eventID ?? id; self.calendarID = calendarID
        self.orgID = orgID; self.spaceID = spaceID; self.calendarName = calendarName
        self.colorToken = colorToken; self.spaceSlug = spaceSlug; self.title = title
        self.description = description; self.location = location; self.conferenceURL = conferenceURL
        self.startUTC = startUTC; self.endUTC = endUTC; self.startLocal = startLocal; self.endLocal = endLocal
        self.startDate = startDate; self.endDate = endDate; self.startTZ = startTZ; self.endTZ = endTZ
        self.isAllDay = isAllDay; self.rrule = ResilientDecode.nonBlank(rrule)
        self.isRecurring = isRecurring || self.rrule != nil; self.exdates = exdates
        self.status = status; self.transparency = transparency; self.attendees = attendees
        self.linkedURIs = linkedURIs; self.externalUID = externalUID
        self.createdAt = createdAt; self.updatedAt = updatedAt; self.uri = uri
    }

    public func withCalendarName(_ name: String?) -> CalendarEventItem {
        guard ResilientDecode.nonBlank(calendarName) == nil, let resolved = ResilientDecode.nonBlank(name) else { return self }
        var copy = self
        copy.calendarName = resolved
        return copy
    }

    enum CodingKeys: String, CodingKey {
        case id, title, description, location, timezone, rrule, exdates, status, transparency, attendees, uri
        case occurrenceID = "occurrence_id", eventID = "event_id", calendarID = "calendar_id"
        case orgID = "org_id", spaceID = "space_id", calendarName = "calendar_name"
        case colorToken = "color_token", spaceSlug = "space_slug", conferenceURL = "conference_url"
        case startsAt = "starts_at", endsAt = "ends_at", startUTC = "start_utc", endUTC = "end_utc"
        case startLocal = "start_local", endLocal = "end_local", dtstartLocal = "dtstart_local", dtendLocal = "dtend_local"
        case startDate = "start_date", endDate = "end_date", startTZ = "start_tz", endTZ = "end_tz"
        case allDay = "all_day", isAllDay = "is_all_day", isRecurring = "is_recurring"
        case linkedURIs = "linked_uris", externalUID = "external_uid"
        case createdAt = "created_at", updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedStart = try ResilientDecode.firstNonBlank(from: c, keys: [.startsAt, .startUTC]) ?? ""
        let resolvedEnd = try ResilientDecode.firstNonBlank(from: c, keys: [.endsAt, .endUTC]) ?? ""
        let rawID = ResilientDecode.nonBlank(ResilientDecode.stringOrInt(from: c, forKey: .id))
        let rawOccID = ResilientDecode.nonBlank(try c.decodeIfPresent(String.self, forKey: .occurrenceID))
        let rawEventID = ResilientDecode.nonBlank(try c.decodeIfPresent(String.self, forKey: .eventID))
        let resolvedEventID = rawEventID ?? rawID ?? rawOccID ?? ""
        eventID = resolvedEventID
        if let occID = rawOccID {
            id = occID
        } else if let directID = rawID {
            id = directID
        } else if !resolvedEventID.isEmpty && !resolvedStart.isEmpty {
            id = "\(resolvedEventID)::\(resolvedStart)"
        } else {
            id = resolvedEventID
        }
        calendarID = try c.decodeIfPresent(String.self, forKey: .calendarID) ?? ""
        orgID = try c.decodeIfPresent(String.self, forKey: .orgID)
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID)
        calendarName = try c.decodeIfPresent(String.self, forKey: .calendarName)
        colorToken = try c.decodeIfPresent(String.self, forKey: .colorToken) ?? "accent"
        spaceSlug = try c.decodeIfPresent(String.self, forKey: .spaceSlug)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description)
        location = try c.decodeIfPresent(String.self, forKey: .location)
        conferenceURL = try c.decodeIfPresent(String.self, forKey: .conferenceURL)
        startUTC = resolvedStart; endUTC = resolvedEnd
        startLocal = try ResilientDecode.firstNonBlank(from: c, keys: [.startLocal, .dtstartLocal])
        endLocal = try ResilientDecode.firstNonBlank(from: c, keys: [.endLocal, .dtendLocal])
        startDate = try c.decodeIfPresent(String.self, forKey: .startDate)
        endDate = try c.decodeIfPresent(String.self, forKey: .endDate)
        let resolvedTZ = try ResilientDecode.firstNonBlank(from: c, keys: [.timezone, .startTZ]) ?? "UTC"
        startTZ = resolvedTZ
        endTZ = try ResilientDecode.firstNonBlank(from: c, keys: [.endTZ, .timezone, .startTZ]) ?? resolvedTZ
        let wireAllDay = try c.decodeIfPresent(Bool.self, forKey: .allDay)
        isAllDay = try wireAllDay ?? c.decodeIfPresent(Bool.self, forKey: .isAllDay) ?? false
        rrule = ResilientDecode.nonBlank(try c.decodeIfPresent(String.self, forKey: .rrule))
        isRecurring = (try c.decodeIfPresent(Bool.self, forKey: .isRecurring)) ?? (rrule != nil)
        exdates = try c.decodeIfPresent([String].self, forKey: .exdates) ?? []
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "confirmed"
        transparency = try c.decodeIfPresent(String.self, forKey: .transparency) ?? "opaque"
        attendees = try c.decodeIfPresent([CalendarAttendee].self, forKey: .attendees) ?? []
        linkedURIs = try c.decodeIfPresent([String].self, forKey: .linkedURIs) ?? []
        externalUID = try c.decodeIfPresent(String.self, forKey: .externalUID)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
        uri = try c.decodeIfPresent(String.self, forKey: .uri)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id); try c.encode(eventID, forKey: .eventID)
        try c.encode(calendarID, forKey: .calendarID); try c.encodeIfPresent(orgID, forKey: .orgID)
        try c.encodeIfPresent(spaceID, forKey: .spaceID); try c.encodeIfPresent(calendarName, forKey: .calendarName)
        try c.encode(colorToken, forKey: .colorToken); try c.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try c.encode(title, forKey: .title); try c.encodeIfPresent(description, forKey: .description)
        try c.encodeIfPresent(location, forKey: .location); try c.encodeIfPresent(conferenceURL, forKey: .conferenceURL)
        try c.encode(startUTC, forKey: .startsAt); try c.encode(endUTC, forKey: .endsAt)
        try c.encodeIfPresent(startLocal, forKey: .startLocal); try c.encodeIfPresent(endLocal, forKey: .endLocal)
        try c.encodeIfPresent(startDate, forKey: .startDate); try c.encodeIfPresent(endDate, forKey: .endDate)
        try c.encode(startTZ, forKey: .timezone); try c.encode(isAllDay, forKey: .allDay)
        try c.encode(isRecurring, forKey: .isRecurring); try c.encodeIfPresent(rrule, forKey: .rrule)
        try c.encode(exdates, forKey: .exdates); try c.encode(status, forKey: .status)
        try c.encode(transparency, forKey: .transparency); try c.encode(attendees, forKey: .attendees)
        try c.encode(linkedURIs, forKey: .linkedURIs); try c.encodeIfPresent(externalUID, forKey: .externalUID)
        try c.encodeIfPresent(createdAt, forKey: .createdAt); try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(uri, forKey: .uri)
    }
}

/// Request payload for `POST /api/v1/calendar/events`.
public struct CreateCalendarEventRequest: Sendable, Codable, Equatable, Hashable {
    public let calendarID: String
    public let title: String
    public let description: String?
    public let location: String?
    public let start: String
    public let end: String
    public let startTZ: String
    public let endTZ: String
    public let isAllDay: Bool
    public let rrule: String?
    public let status: String?
    public let transparency: String?
    public let exdates: [String]?
    public let attendees: [String]?
    public let linkedURIs: [String]?

    public init(
        calendarID: String, title: String, description: String? = nil, location: String? = nil,
        start: String, end: String, startTZ: String = TimeZone.current.identifier, endTZ: String? = nil,
        isAllDay: Bool = false, rrule: String? = nil, status: String? = nil, transparency: String? = nil,
        exdates: [String]? = nil, attendees: [String]? = nil, linkedURIs: [String]? = nil
    ) {
        self.calendarID = calendarID; self.title = title; self.description = description; self.location = location
        self.start = start; self.end = end; self.startTZ = startTZ; self.endTZ = endTZ ?? startTZ
        self.isAllDay = isAllDay; self.rrule = ResilientDecode.nonBlank(rrule)
        self.status = ResilientDecode.nonBlank(status); self.transparency = ResilientDecode.nonBlank(transparency)
        self.exdates = exdates; self.attendees = attendees; self.linkedURIs = linkedURIs
    }

    enum CodingKeys: String, CodingKey {
        case title, description, location, timezone, rrule, status, transparency, exdates, attendees
        case calendarID = "calendar_id", startsAt = "starts_at", endsAt = "ends_at"
        case allDay = "all_day", linkedURIs = "linked_uris"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        calendarID = try c.decode(String.self, forKey: .calendarID)
        title = try c.decode(String.self, forKey: .title)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        location = try c.decodeIfPresent(String.self, forKey: .location)
        start = try c.decode(String.self, forKey: .startsAt)
        end = try c.decode(String.self, forKey: .endsAt)
        let tz = try c.decodeIfPresent(String.self, forKey: .timezone) ?? TimeZone.current.identifier
        startTZ = tz; endTZ = tz
        isAllDay = try c.decodeIfPresent(Bool.self, forKey: .allDay) ?? false
        rrule = try c.decodeIfPresent(String.self, forKey: .rrule)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        transparency = try c.decodeIfPresent(String.self, forKey: .transparency)
        exdates = try c.decodeIfPresent([String].self, forKey: .exdates)
        attendees = try c.decodeIfPresent([String].self, forKey: .attendees)
        linkedURIs = try c.decodeIfPresent([String].self, forKey: .linkedURIs)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(calendarID, forKey: .calendarID); try c.encode(title, forKey: .title)
        try c.encodeIfPresent(description, forKey: .description); try c.encodeIfPresent(location, forKey: .location)
        try c.encode(start, forKey: .startsAt); try c.encode(end, forKey: .endsAt)
        try c.encode(isAllDay, forKey: .allDay); try c.encode(startTZ, forKey: .timezone)
        try c.encodeIfPresent(rrule, forKey: .rrule); try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(transparency, forKey: .transparency); try c.encodeIfPresent(exdates, forKey: .exdates)
        try c.encodeIfPresent(attendees, forKey: .attendees); try c.encodeIfPresent(linkedURIs, forKey: .linkedURIs)
    }
}

/// Request payload for `PATCH /api/v1/calendar/events/{id}`.
public struct UpdateCalendarEventRequest: Sendable, Codable, Equatable, Hashable {
    public let calendarID: String?
    public let title: String?
    public let description: String?
    public let location: String?
    public let startsAt: String?
    public let endsAt: String?
    public let allDay: Bool?
    public let timezone: String?
    public let rrule: String?
    public let clearRRule: Bool
    public let status: String?
    public let transparency: String?
    public let exdates: [String]?
    public let attendees: [String]?
    public let linkedURIs: [String]?

    public init(
        calendarID: String? = nil, title: String? = nil, description: String? = nil, location: String? = nil,
        startsAt: String? = nil, endsAt: String? = nil, allDay: Bool? = nil, timezone: String? = nil,
        rrule: String? = nil, clearRRule: Bool = false, status: String? = nil, transparency: String? = nil,
        exdates: [String]? = nil, attendees: [String]? = nil, linkedURIs: [String]? = nil
    ) {
        self.calendarID = ResilientDecode.nonBlank(calendarID); self.title = title
        self.description = description; self.location = location
        self.startsAt = ResilientDecode.nonBlank(startsAt); self.endsAt = ResilientDecode.nonBlank(endsAt)
        self.allDay = allDay; self.timezone = ResilientDecode.nonBlank(timezone)
        self.rrule = ResilientDecode.nonBlank(rrule); self.clearRRule = clearRRule
        self.status = ResilientDecode.nonBlank(status); self.transparency = ResilientDecode.nonBlank(transparency)
        self.exdates = exdates; self.attendees = attendees; self.linkedURIs = linkedURIs
    }

    enum CodingKeys: String, CodingKey {
        case title, description, location, timezone, rrule, status, transparency, exdates, attendees
        case calendarID = "calendar_id", startsAt = "starts_at", endsAt = "ends_at"
        case allDay = "all_day", linkedURIs = "linked_uris"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        calendarID = try c.decodeIfPresent(String.self, forKey: .calendarID)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        location = try c.decodeIfPresent(String.self, forKey: .location)
        startsAt = try c.decodeIfPresent(String.self, forKey: .startsAt)
        endsAt = try c.decodeIfPresent(String.self, forKey: .endsAt)
        allDay = try c.decodeIfPresent(Bool.self, forKey: .allDay)
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone)
        if c.contains(.rrule) {
            rrule = ResilientDecode.nonBlank(try c.decodeIfPresent(String.self, forKey: .rrule))
            clearRRule = rrule == nil
        } else {
            rrule = nil; clearRRule = false
        }
        status = try c.decodeIfPresent(String.self, forKey: .status)
        transparency = try c.decodeIfPresent(String.self, forKey: .transparency)
        exdates = try c.decodeIfPresent([String].self, forKey: .exdates)
        attendees = try c.decodeIfPresent([String].self, forKey: .attendees)
        linkedURIs = try c.decodeIfPresent([String].self, forKey: .linkedURIs)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(calendarID, forKey: .calendarID); try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(description, forKey: .description); try c.encodeIfPresent(location, forKey: .location)
        try c.encodeIfPresent(startsAt, forKey: .startsAt); try c.encodeIfPresent(endsAt, forKey: .endsAt)
        try c.encodeIfPresent(allDay, forKey: .allDay); try c.encodeIfPresent(timezone, forKey: .timezone)
        if clearRRule { try c.encodeNil(forKey: .rrule) } else if let rrule { try c.encode(rrule, forKey: .rrule) }
        try c.encodeIfPresent(status, forKey: .status); try c.encodeIfPresent(transparency, forKey: .transparency)
        try c.encodeIfPresent(exdates, forKey: .exdates); try c.encodeIfPresent(attendees, forKey: .attendees)
        try c.encodeIfPresent(linkedURIs, forKey: .linkedURIs)
    }
}

/// Detected overlapping interval between two calendar event occurrences from `GET /api/v1/calendar/freebusy`.
public struct CalendarConflictItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(eventA.occurrenceKey)__\(eventB.occurrenceKey)__\(overlapStart)" }
    public let eventA: CalendarEventItem
    public let eventB: CalendarEventItem
    public let overlapStart: String
    public let overlapEnd: String

    public init(eventA: CalendarEventItem, eventB: CalendarEventItem, overlapStart: String, overlapEnd: String) {
        self.eventA = eventA; self.eventB = eventB; self.overlapStart = overlapStart; self.overlapEnd = overlapEnd
    }

    enum CodingKeys: String, CodingKey {
        case eventA = "event_a", eventB = "event_b", overlapStart = "overlap_start", overlapEnd = "overlap_end"
    }
}

/// Opaque busy interval derived from `GET /api/v1/calendar/freebusy`.
public struct CalendarBusyInterval: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(startUTC)__\(endUTC)" }
    public let startUTC: String
    public let endUTC: String

    public init(startUTC: String, endUTC: String) { self.startUTC = startUTC; self.endUTC = endUTC }

    enum CodingKeys: String, CodingKey {
        case startsAt = "starts_at", endsAt = "ends_at", startUTC = "start_utc", endUTC = "end_utc"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        startUTC = try ResilientDecode.firstNonBlank(from: c, keys: [.startsAt, .startUTC]) ?? ""
        endUTC = try ResilientDecode.firstNonBlank(from: c, keys: [.endsAt, .endUTC]) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(startUTC, forKey: .startsAt); try c.encode(endUTC, forKey: .endsAt)
    }
}

public struct CalendarFreeBusyRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let calendarIDs: [String]
    public let start: String
    public let end: String
    public let timezone: String

    public init(
        spaceID: String? = nil, calendarIDs: [String] = [],
        start: String, end: String, timezone: String = TimeZone.current.identifier
    ) {
        self.spaceID = ResilientDecode.nonBlank(spaceID); self.calendarIDs = calendarIDs
        self.start = start; self.end = end; self.timezone = timezone
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id", calendarIDs = "calendar_ids", start, end, timezone
    }
}

public struct CalendarFreeBusyResult: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let start: String
    public let end: String
    public let timezone: String
    public let occurrences: [CalendarEventItem]
    public let conflicts: [CalendarConflictItem]
    public let truncated: Bool
    public let calendars: [String: [CalendarBusyInterval]]
    public let mergedBusy: [CalendarBusyInterval]

    public init(
        spaceID: String? = nil, start: String = "", end: String = "", timezone: String = "UTC",
        occurrences: [CalendarEventItem] = [], conflicts: [CalendarConflictItem] = [], truncated: Bool = false,
        calendars: [String: [CalendarBusyInterval]]? = nil, mergedBusy: [CalendarBusyInterval]? = nil
    ) {
        self.spaceID = spaceID; self.start = start; self.end = end; self.timezone = timezone
        self.occurrences = occurrences; self.conflicts = conflicts; self.truncated = truncated
        self.calendars = calendars ?? Self.busyByCalendar(from: occurrences)
        self.mergedBusy = mergedBusy ?? Self.mergeBusyIntervals(from: occurrences)
    }

    enum CodingKeys: String, CodingKey {
        case start, end, timezone, occurrences, conflicts, truncated, calendars
        case spaceID = "space_id", rangeStart = "range_start", rangeEnd = "range_end", mergedBusy = "merged_busy"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID)
        start = try ResilientDecode.firstNonBlank(from: c, keys: [.rangeStart, .start]) ?? ""
        end = try ResilientDecode.firstNonBlank(from: c, keys: [.rangeEnd, .end]) ?? ""
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        let occs = try c.decodeIfPresent([CalendarEventItem].self, forKey: .occurrences) ?? []
        occurrences = occs
        conflicts = try c.decodeIfPresent([CalendarConflictItem].self, forKey: .conflicts) ?? []
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        calendars = try c.decodeIfPresent([String: [CalendarBusyInterval]].self, forKey: .calendars) ?? Self.busyByCalendar(from: occs)
        mergedBusy = try c.decodeIfPresent([CalendarBusyInterval].self, forKey: .mergedBusy) ?? Self.mergeBusyIntervals(from: occs)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(spaceID, forKey: .spaceID); try c.encode(start, forKey: .rangeStart)
        try c.encode(end, forKey: .rangeEnd); try c.encode(timezone, forKey: .timezone)
        try c.encode(occurrences, forKey: .occurrences); try c.encode(conflicts, forKey: .conflicts)
        try c.encode(truncated, forKey: .truncated); try c.encode(calendars, forKey: .calendars)
        try c.encode(mergedBusy, forKey: .mergedBusy)
    }

    public static func busyByCalendar(from occurrences: [CalendarEventItem]) -> [String: [CalendarBusyInterval]] {
        var grouped: [String: [CalendarBusyInterval]] = [:]
        for occ in occurrences where !occ.isCancelled && !occ.isTransparent && !occ.startUTC.isEmpty && !occ.endUTC.isEmpty {
            grouped[occ.calendarID, default: []].append(CalendarBusyInterval(startUTC: occ.startUTC, endUTC: occ.endUTC))
        }
        return grouped
    }

    public static func mergeBusyIntervals(from occurrences: [CalendarEventItem]) -> [CalendarBusyInterval] {
        typealias Span = (sDate: Date?, eDate: Date?, sRaw: String, eRaw: String)
        let spans: [Span] = occurrences.compactMap { occ in
            guard !occ.isCancelled, !occ.isTransparent, !occ.startUTC.isEmpty, !occ.endUTC.isEmpty else { return nil }
            return (HumanFormat.parseISO8601(occ.startUTC), HumanFormat.parseISO8601(occ.endUTC), occ.startUTC, occ.endUTC)
        }.sorted { lhs, rhs in
            if let l = lhs.sDate, let r = rhs.sDate, l != r { return l < r }
            return lhs.sRaw < rhs.sRaw
        }
        guard let first = spans.first else { return [] }
        var merged: [Span] = [first]
        for next in spans.dropFirst() {
            guard let current = merged.last else { merged.append(next); continue }
            let overlaps = (current.eDate != nil && next.sDate != nil)
                ? (next.sDate ?? .distantFuture) <= (current.eDate ?? .distantPast)
                : next.sRaw <= current.eRaw
            if overlaps {
                let extends = (current.eDate != nil && next.eDate != nil)
                    ? (next.eDate ?? .distantPast) > (current.eDate ?? .distantPast)
                    : next.eRaw > current.eRaw
                if extends {
                    merged[merged.count - 1] = (current.sDate, next.eDate, current.sRaw, next.eRaw)
                }
            } else {
                merged.append(next)
            }
        }
        return merged.map { CalendarBusyInterval(startUTC: $0.sRaw, endUTC: $0.eRaw) }
    }
}

public struct CalendarFindSlotsRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let calendarIDs: [String]
    public let start: String
    public let end: String
    public let durationMinutes: Int
    public let timezone: String
    public let workStartHour: Int
    public let workEndHour: Int
    public let workdayStart: String?
    public let workdayEnd: String?
    public let weekdaysOnly: Bool?
    public let maxResults: Int

    public init(
        spaceID: String? = nil, calendarIDs: [String] = [], start: String, end: String,
        durationMinutes: Int = 30, timezone: String = TimeZone.current.identifier,
        workStartHour: Int? = nil, workEndHour: Int? = nil,
        workdayStart: String? = "09:00", workdayEnd: String? = "18:00",
        weekdaysOnly: Bool? = true, maxResults: Int = 12
    ) {
        self.spaceID = ResilientDecode.nonBlank(spaceID); self.calendarIDs = calendarIDs
        self.start = start; self.end = end; self.durationMinutes = durationMinutes; self.timezone = timezone
        self.workdayStart = workdayStart; self.workdayEnd = workdayEnd
        self.workStartHour = workStartHour ?? Self.parseHour(from: workdayStart) ?? 9
        self.workEndHour = workEndHour ?? Self.parseHour(from: workdayEnd) ?? 18
        self.weekdaysOnly = weekdaysOnly; self.maxResults = maxResults
    }

    private static func parseHour(from hhmm: String?) -> Int? {
        guard let raw = ResilientDecode.nonBlank(hhmm), let first = raw.split(separator: ":").first,
              let hour = Int(first), (0...23).contains(hour) else { return nil }
        return hour
    }

    enum CodingKeys: String, CodingKey {
        case start, end, timezone
        case spaceID = "space_id", calendarIDs = "calendar_ids", durationMinutes = "duration_minutes"
        case workStartHour = "work_start_hour", workEndHour = "work_end_hour"
        case workdayStart = "workday_start", workdayEnd = "workday_end"
        case weekdaysOnly = "weekdays_only", maxResults = "max_results"
    }
}

public struct CalendarAvailableSlot: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(startUTC)__\(endUTC)" }
    public let startUTC: String
    public let endUTC: String
    public let startLocal: String
    public let endLocal: String
    public let timezone: String
    public let weekday: String

    public init(startUTC: String, endUTC: String, startLocal: String, endLocal: String, timezone: String = "UTC", weekday: String = "") {
        self.startUTC = startUTC; self.endUTC = endUTC; self.startLocal = startLocal
        self.endLocal = endLocal; self.timezone = timezone; self.weekday = weekday
    }

    enum CodingKeys: String, CodingKey {
        case timezone, weekday
        case startsAt = "starts_at", endsAt = "ends_at", startUTC = "start_utc", endUTC = "end_utc"
        case startLocal = "start_local", endLocal = "end_local"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        startUTC = try ResilientDecode.firstNonBlank(from: c, keys: [.startsAt, .startUTC]) ?? ""
        endUTC = try ResilientDecode.firstNonBlank(from: c, keys: [.endsAt, .endUTC]) ?? ""
        startLocal = try c.decodeIfPresent(String.self, forKey: .startLocal) ?? ""
        endLocal = try c.decodeIfPresent(String.self, forKey: .endLocal) ?? ""
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        weekday = try c.decodeIfPresent(String.self, forKey: .weekday) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(startUTC, forKey: .startsAt); try c.encode(endUTC, forKey: .endsAt)
        try c.encode(startLocal, forKey: .startLocal); try c.encode(endLocal, forKey: .endLocal)
        try c.encode(timezone, forKey: .timezone); try c.encode(weekday, forKey: .weekday)
    }

    /// Populates localized display strings when decoded from backend `{ starts_at, ends_at }` slots.
    public func enriched(forTimeZone tzIdentifier: String) -> CalendarAvailableSlot {
        guard startLocal.isEmpty || endLocal.isEmpty || weekday.isEmpty else { return self }
        let tz = TimeZone(identifier: tzIdentifier) ?? TimeZone(identifier: timezone) ?? .current
        guard let startDate = HumanFormat.parseISO8601(startUTC) else {
            return CalendarAvailableSlot(
                startUTC: startUTC, endUTC: endUTC,
                startLocal: startLocal.isEmpty ? startUTC : startLocal,
                endLocal: endLocal.isEmpty ? endUTC : endLocal,
                timezone: tz.identifier, weekday: weekday
            )
        }
        let fmt = DateFormatter()
        fmt.timeZone = tz; fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd HH:mm"
        let startFormatted = fmt.string(from: startDate)
        fmt.dateFormat = "HH:mm"
        let endFormatted = HumanFormat.parseISO8601(endUTC).map { fmt.string(from: $0) }
        fmt.dateFormat = "EEEE"
        let resolvedWeekday = weekday.isEmpty ? fmt.string(from: startDate) : weekday
        let resolvedStartLocal = !startLocal.isEmpty ? startLocal : (endFormatted.map { "\(startFormatted)–\($0)" } ?? startFormatted)
        let resolvedEndLocal = !endLocal.isEmpty ? endLocal : (endFormatted ?? endUTC)
        return CalendarAvailableSlot(
            startUTC: startUTC, endUTC: endUTC, startLocal: resolvedStartLocal,
            endLocal: resolvedEndLocal, timezone: tz.identifier, weekday: resolvedWeekday
        )
    }
}

public struct CalendarFindSlotsResult: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String?
    public let timezone: String
    public let durationMinutes: Int
    public let slots: [CalendarAvailableSlot]

    public init(spaceID: String? = nil, timezone: String = "UTC", durationMinutes: Int = 30, slots: [CalendarAvailableSlot] = []) {
        self.spaceID = spaceID; self.timezone = timezone; self.durationMinutes = durationMinutes; self.slots = slots
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id", timezone, durationMinutes = "duration_minutes", slots
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID)
        let resolvedTZ = try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        timezone = resolvedTZ
        durationMinutes = try c.decodeIfPresent(Int.self, forKey: .durationMinutes) ?? 30
        let rawSlots = try c.decodeIfPresent([CalendarAvailableSlot].self, forKey: .slots) ?? []
        slots = rawSlots.map { $0.enriched(forTimeZone: resolvedTZ) }
    }
}

// MARK: - Native fdbase Knowledge Base (/api/v1/kb/*) & Core Plugin State (/api/v1/plugins)

public struct KBFolder: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let parentID: String?
    public let name: String
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        parentID: String? = nil,
        name: String,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.parentID = parentID
        self.name = name
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case parentID = "parent_id"
        case name
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        parentID = try container.decodeIfPresent(String.self, forKey: .parentID)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct KBDocumentSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let folderID: String?
    public let title: String
    public let kind: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let version: Int
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        folderID: String? = nil,
        title: String,
        kind: String = "markdown",
        mimeType: String = "text/markdown",
        sizeBytes: Int64 = 0,
        version: Int = 1,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.folderID = folderID
        self.title = title
        self.kind = kind
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.version = version
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case folderID = "folder_id"
        case title
        case kind
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case version
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        folderID = try container.decodeIfPresent(String.self, forKey: .folderID)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "markdown"
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType) ?? "text/markdown"
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct KBDocumentDetail: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let folderID: String?
    public let title: String
    public let kind: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let contentMD: String
    public let blobKey: String?
    public let version: Int
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        orgID: String = "",
        spaceID: String = "",
        folderID: String? = nil,
        title: String,
        kind: String = "markdown",
        mimeType: String = "text/markdown",
        sizeBytes: Int64 = 0,
        contentMD: String = "",
        blobKey: String? = nil,
        version: Int = 1,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.orgID = orgID
        self.spaceID = spaceID
        self.folderID = folderID
        self.title = title
        self.kind = kind
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.contentMD = contentMD
        self.blobKey = blobKey
        self.version = version
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case orgID = "org_id"
        case spaceID = "space_id"
        case folderID = "folder_id"
        case title
        case kind
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case contentMD = "content_md"
        case content
        case blobKey = "blob_key"
        case version
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        orgID = try container.decodeIfPresent(String.self, forKey: .orgID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        folderID = try container.decodeIfPresent(String.self, forKey: .folderID)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "markdown"
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType) ?? "text/markdown"
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        contentMD = try container.decodeIfPresent(String.self, forKey: .contentMD)
            ?? container.decodeIfPresent(String.self, forKey: .content)
            ?? ""
        blobKey = try container.decodeIfPresent(String.self, forKey: .blobKey)
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(orgID, forKey: .orgID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encodeIfPresent(folderID, forKey: .folderID)
        try container.encode(title, forKey: .title)
        try container.encode(kind, forKey: .kind)
        try container.encode(mimeType, forKey: .mimeType)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encode(contentMD, forKey: .contentMD)
        try container.encodeIfPresent(blobKey, forKey: .blobKey)
        try container.encode(version, forKey: .version)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

public struct CreateKBDocumentRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let title: String
    public let folderID: String?
    public let contentMD: String?

    public init(
        spaceID: String,
        title: String,
        folderID: String? = nil,
        contentMD: String? = nil
    ) {
        self.spaceID = spaceID
        self.title = title
        self.folderID = folderID
        self.contentMD = contentMD
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case folderID = "folder_id"
        case contentMD = "content_md"
    }
}

public struct UpdateKBDocumentRequest: Sendable, Codable, Equatable, Hashable {
    public let title: String?
    public let folderID: String?
    public let contentMD: String?

    public init(
        title: String? = nil,
        folderID: String? = nil,
        contentMD: String? = nil
    ) {
        self.title = title
        self.folderID = folderID
        self.contentMD = contentMD
    }

    enum CodingKeys: String, CodingKey {
        case title
        case folderID = "folder_id"
        case contentMD = "content_md"
    }
}

public struct CreateKBFolderRequest: Sendable, Codable, Equatable, Hashable {
    public let spaceID: String
    public let name: String
    public let parentID: String?

    public init(
        spaceID: String,
        name: String,
        parentID: String? = nil
    ) {
        self.spaceID = spaceID
        self.name = name
        self.parentID = parentID
    }

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case name
        case parentID = "parent_id"
    }
}

public struct KBSearchHit: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { documentID }
    public let documentID: String
    public let spaceID: String
    public let title: String
    public let excerpt: String
    public let score: Double
    public let updatedAt: String?

    public init(
        documentID: String,
        spaceID: String = "",
        title: String,
        excerpt: String = "",
        score: Double = 0.0,
        updatedAt: String? = nil
    ) {
        self.documentID = documentID
        self.spaceID = spaceID
        self.title = title
        self.excerpt = excerpt
        self.score = score
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case documentID = "document_id"
        case id
        case spaceID = "space_id"
        case title
        case excerpt
        case snippet
        case score
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        documentID = try ResilientDecode.firstNonBlank(from: container, keys: [.documentID, .id]) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        excerpt = try ResilientDecode.firstNonBlank(from: container, keys: [.excerpt, .snippet]) ?? ""
        score = try container.decodeIfPresent(Double.self, forKey: .score) ?? 0.0
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(documentID, forKey: .documentID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encode(title, forKey: .title)
        try container.encode(excerpt, forKey: .excerpt)
        try container.encode(score, forKey: .score)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

/// Core/community plugin runtime state returned by `GET /api/v1/plugins`.
public struct PluginStateInfo: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { pluginID }
    public let pluginID: String
    public let name: String
    public let enabled: Bool
    public let spaceOverride: Bool?

    public init(
        pluginID: String,
        name: String = "",
        enabled: Bool = true,
        spaceOverride: Bool? = nil
    ) {
        self.pluginID = pluginID
        self.name = name.isEmpty ? pluginID : name
        self.enabled = enabled
        self.spaceOverride = spaceOverride
    }

    enum CodingKeys: String, CodingKey {
        case pluginID = "plugin_id"
        case id
        case name
        case enabled
        case effectiveEnabled = "effective_enabled"
        case spaceOverride = "space_override"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedID = try ResilientDecode.firstNonBlank(from: container, keys: [.pluginID, .id]) ?? ""
        pluginID = resolvedID
        name = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .name)) ?? resolvedID
        if let eff = try container.decodeIfPresent(Bool.self, forKey: .effectiveEnabled) {
            enabled = eff
        } else {
            enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        }
        spaceOverride = try container.decodeIfPresent(Bool.self, forKey: .spaceOverride)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(pluginID, forKey: .pluginID)
        try container.encode(name, forKey: .name)
        try container.encode(enabled, forKey: .enabled)
        try container.encodeIfPresent(spaceOverride, forKey: .spaceOverride)
    }
}
