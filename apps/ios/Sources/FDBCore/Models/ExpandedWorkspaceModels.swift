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

// MARK: - Workspace Calendar (/api/v1/ext/routes/workspace-calendar/*)

/// Workspace calendar descriptor returned by `GET /api/v1/ext/routes/workspace-calendar/calendars`.
public struct WorkspaceCalendarSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let spaceSlug: String
    public let name: String
    public let description: String?
    public let colorToken: String
    public let timezone: String
    public let visibility: String
    public let provider: String
    public let isReadOnly: Bool

    public init(
        id: String,
        spaceSlug: String = "",
        name: String,
        description: String? = nil,
        colorToken: String = "accent",
        timezone: String = TimeZone.current.identifier,
        visibility: String = "shared",
        provider: String = "local",
        isReadOnly: Bool = false
    ) {
        self.id = id
        self.spaceSlug = spaceSlug
        self.name = name
        self.description = description
        self.colorToken = colorToken
        self.timezone = timezone
        self.visibility = visibility
        self.provider = provider
        self.isReadOnly = isReadOnly
    }

    enum CodingKeys: String, CodingKey {
        case id
        case spaceSlug = "space_slug"
        case name
        case description
        case colorToken = "color_token"
        case timezone
        case visibility
        case provider
        case isReadOnly = "is_read_only"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        description = try container.decodeIfPresent(String.self, forKey: .description)
        colorToken = try container.decodeIfPresent(String.self, forKey: .colorToken) ?? "accent"
        timezone = try container.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        visibility = try container.decodeIfPresent(String.self, forKey: .visibility) ?? "shared"
        provider = try container.decodeIfPresent(String.self, forKey: .provider) ?? "local"
        isReadOnly = try container.decodeIfPresent(Bool.self, forKey: .isReadOnly) ?? false
    }
}

public struct CalendarAttendee: Sendable, Codable, Equatable, Hashable {
    public let email: String
    public let name: String?
    public let status: String?
    public let role: String?
    public let isExternal: Bool

    public init(
        email: String,
        name: String? = nil,
        status: String? = nil,
        role: String? = nil,
        isExternal: Bool = false
    ) {
        self.email = email
        self.name = name
        self.status = status
        self.role = role
        self.isExternal = isExternal
    }

    enum CodingKeys: String, CodingKey {
        case email
        case name
        case status
        case role
        case isExternal = "is_external"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        email = try container.decodeIfPresent(String.self, forKey: .email) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name)
        status = try container.decodeIfPresent(String.self, forKey: .status)
        role = try container.decodeIfPresent(String.self, forKey: .role)
        isExternal = try container.decodeIfPresent(Bool.self, forKey: .isExternal) ?? false
    }
}

/// Resilient calendar event/occurrence DTO matching `workspace-calendar` `Event` & `EventOccurrence`.
public struct CalendarEventItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let eventID: String
    public let calendarID: String
    public let calendarName: String?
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
    public let status: String
    public let transparency: String
    public let attendees: [CalendarAttendee]
    public let linkedURIs: [String]
    public let uri: String?

    public init(
        id: String,
        eventID: String? = nil,
        calendarID: String,
        calendarName: String? = nil,
        colorToken: String = "accent",
        spaceSlug: String? = nil,
        title: String,
        description: String? = nil,
        location: String? = nil,
        conferenceURL: String? = nil,
        startUTC: String,
        endUTC: String,
        startLocal: String? = nil,
        endLocal: String? = nil,
        startDate: String? = nil,
        endDate: String? = nil,
        startTZ: String = "UTC",
        endTZ: String = "UTC",
        isAllDay: Bool = false,
        isRecurring: Bool = false,
        status: String = "confirmed",
        transparency: String = "opaque",
        attendees: [CalendarAttendee] = [],
        linkedURIs: [String] = [],
        uri: String? = nil
    ) {
        self.id = id
        self.eventID = eventID ?? id
        self.calendarID = calendarID
        self.calendarName = calendarName
        self.colorToken = colorToken
        self.spaceSlug = spaceSlug
        self.title = title
        self.description = description
        self.location = location
        self.conferenceURL = conferenceURL
        self.startUTC = startUTC
        self.endUTC = endUTC
        self.startLocal = startLocal
        self.endLocal = endLocal
        self.startDate = startDate
        self.endDate = endDate
        self.startTZ = startTZ
        self.endTZ = endTZ
        self.isAllDay = isAllDay
        self.isRecurring = isRecurring
        self.status = status
        self.transparency = transparency
        self.attendees = attendees
        self.linkedURIs = linkedURIs
        self.uri = uri
    }

    enum CodingKeys: String, CodingKey {
        case id
        case occurrenceID = "occurrence_id"
        case eventID = "event_id"
        case calendarID = "calendar_id"
        case calendarName = "calendar_name"
        case colorToken = "color_token"
        case spaceSlug = "space_slug"
        case title
        case description
        case location
        case conferenceURL = "conference_url"
        case startUTC = "start_utc"
        case endUTC = "end_utc"
        case startLocal = "start_local"
        case endLocal = "end_local"
        case dtstartLocal = "dtstart_local"
        case dtendLocal = "dtend_local"
        case startDate = "start_date"
        case endDate = "end_date"
        case startTZ = "start_tz"
        case endTZ = "end_tz"
        case isAllDay = "is_all_day"
        case isRecurring = "is_recurring"
        case rrule
        case status
        case transparency
        case attendees
        case linkedURIs = "linked_uris"
        case uri
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawID = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        let rawOccID = try container.decodeIfPresent(String.self, forKey: .occurrenceID)
        let rawEventID = try container.decodeIfPresent(String.self, forKey: .eventID)
        id = ResilientDecode.nonBlank(rawOccID) ?? ResilientDecode.nonBlank(rawID) ?? rawEventID ?? ""
        eventID = ResilientDecode.nonBlank(rawEventID) ?? ResilientDecode.nonBlank(rawID) ?? id
        calendarID = try container.decodeIfPresent(String.self, forKey: .calendarID) ?? ""
        calendarName = try container.decodeIfPresent(String.self, forKey: .calendarName)
        colorToken = try container.decodeIfPresent(String.self, forKey: .colorToken) ?? "accent"
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug)
        title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try container.decodeIfPresent(String.self, forKey: .description)
        location = try container.decodeIfPresent(String.self, forKey: .location)
        conferenceURL = try container.decodeIfPresent(String.self, forKey: .conferenceURL)
        startUTC = try container.decodeIfPresent(String.self, forKey: .startUTC) ?? ""
        endUTC = try container.decodeIfPresent(String.self, forKey: .endUTC) ?? ""
        startLocal = try ResilientDecode.firstNonBlank(from: container, keys: [.startLocal, .dtstartLocal])
        endLocal = try ResilientDecode.firstNonBlank(from: container, keys: [.endLocal, .dtendLocal])
        startDate = try container.decodeIfPresent(String.self, forKey: .startDate)
        endDate = try container.decodeIfPresent(String.self, forKey: .endDate)
        startTZ = try container.decodeIfPresent(String.self, forKey: .startTZ) ?? "UTC"
        endTZ = try container.decodeIfPresent(String.self, forKey: .endTZ) ?? startTZ
        isAllDay = try container.decodeIfPresent(Bool.self, forKey: .isAllDay) ?? false
        let rawRRule = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .rrule))
        isRecurring = (try container.decodeIfPresent(Bool.self, forKey: .isRecurring)) ?? (rawRRule != nil)
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "confirmed"
        transparency = try container.decodeIfPresent(String.self, forKey: .transparency) ?? "opaque"
        attendees = try container.decodeIfPresent([CalendarAttendee].self, forKey: .attendees) ?? []
        linkedURIs = try container.decodeIfPresent([String].self, forKey: .linkedURIs) ?? []
        uri = try container.decodeIfPresent(String.self, forKey: .uri)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(eventID, forKey: .eventID)
        try container.encode(calendarID, forKey: .calendarID)
        try container.encodeIfPresent(calendarName, forKey: .calendarName)
        try container.encode(colorToken, forKey: .colorToken)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encode(title, forKey: .title)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encodeIfPresent(location, forKey: .location)
        try container.encodeIfPresent(conferenceURL, forKey: .conferenceURL)
        try container.encode(startUTC, forKey: .startUTC)
        try container.encode(endUTC, forKey: .endUTC)
        try container.encodeIfPresent(startLocal, forKey: .startLocal)
        try container.encodeIfPresent(endLocal, forKey: .endLocal)
        try container.encodeIfPresent(startDate, forKey: .startDate)
        try container.encodeIfPresent(endDate, forKey: .endDate)
        try container.encode(startTZ, forKey: .startTZ)
        try container.encode(endTZ, forKey: .endTZ)
        try container.encode(isAllDay, forKey: .isAllDay)
        try container.encode(isRecurring, forKey: .isRecurring)
        try container.encode(status, forKey: .status)
        try container.encode(transparency, forKey: .transparency)
        try container.encode(attendees, forKey: .attendees)
        try container.encode(linkedURIs, forKey: .linkedURIs)
        try container.encodeIfPresent(uri, forKey: .uri)
    }
}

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

    public init(
        calendarID: String,
        title: String,
        description: String? = nil,
        location: String? = nil,
        start: String,
        end: String,
        startTZ: String = TimeZone.current.identifier,
        endTZ: String? = nil,
        isAllDay: Bool = false
    ) {
        self.calendarID = calendarID
        self.title = title
        self.description = description
        self.location = location
        self.start = start
        self.end = end
        self.startTZ = startTZ
        self.endTZ = endTZ ?? startTZ
        self.isAllDay = isAllDay
    }

    enum CodingKeys: String, CodingKey {
        case calendarID = "calendar_id"
        case title
        case description
        case location
        case start
        case end
        case startTZ = "start_tz"
        case endTZ = "end_tz"
        case isAllDay = "is_all_day"
    }
}

/// Opaque busy interval returned by `POST /api/v1/ext/routes/workspace-calendar/freebusy`.
public struct CalendarBusyInterval: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(startUTC)__\(endUTC)" }
    public let startUTC: String
    public let endUTC: String

    public init(startUTC: String, endUTC: String) {
        self.startUTC = startUTC
        self.endUTC = endUTC
    }

    enum CodingKeys: String, CodingKey {
        case startUTC = "start_utc"
        case endUTC = "end_utc"
    }
}

public struct CalendarFreeBusyRequest: Sendable, Codable, Equatable, Hashable {
    public let calendarIDs: [String]
    public let start: String
    public let end: String
    public let timezone: String

    public init(
        calendarIDs: [String] = [],
        start: String,
        end: String,
        timezone: String = TimeZone.current.identifier
    ) {
        self.calendarIDs = calendarIDs
        self.start = start
        self.end = end
        self.timezone = timezone
    }

    enum CodingKeys: String, CodingKey {
        case calendarIDs = "calendar_ids"
        case start
        case end
        case timezone
    }
}

public struct CalendarFreeBusyResult: Sendable, Codable, Equatable, Hashable {
    public let start: String
    public let end: String
    public let timezone: String
    public let calendars: [String: [CalendarBusyInterval]]
    public let mergedBusy: [CalendarBusyInterval]

    public init(
        start: String = "",
        end: String = "",
        timezone: String = "UTC",
        calendars: [String: [CalendarBusyInterval]] = [:],
        mergedBusy: [CalendarBusyInterval] = []
    ) {
        self.start = start
        self.end = end
        self.timezone = timezone
        self.calendars = calendars
        self.mergedBusy = mergedBusy
    }

    enum CodingKeys: String, CodingKey {
        case start
        case end
        case timezone
        case calendars
        case mergedBusy = "merged_busy"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        start = try container.decodeIfPresent(String.self, forKey: .start) ?? ""
        end = try container.decodeIfPresent(String.self, forKey: .end) ?? ""
        timezone = try container.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        calendars = try container.decodeIfPresent([String: [CalendarBusyInterval]].self, forKey: .calendars) ?? [:]
        mergedBusy = try container.decodeIfPresent([CalendarBusyInterval].self, forKey: .mergedBusy) ?? []
    }
}

public struct CalendarFindSlotsRequest: Sendable, Codable, Equatable, Hashable {
    public let calendarIDs: [String]
    public let start: String
    public let end: String
    public let durationMinutes: Int
    public let timezone: String
    public let workdayStart: String?
    public let workdayEnd: String?
    public let weekdaysOnly: Bool?
    public let maxResults: Int

    public init(
        calendarIDs: [String] = [],
        start: String,
        end: String,
        durationMinutes: Int = 30,
        timezone: String = TimeZone.current.identifier,
        workdayStart: String? = "09:00",
        workdayEnd: String? = "18:00",
        weekdaysOnly: Bool? = true,
        maxResults: Int = 6
    ) {
        self.calendarIDs = calendarIDs
        self.start = start
        self.end = end
        self.durationMinutes = durationMinutes
        self.timezone = timezone
        self.workdayStart = workdayStart
        self.workdayEnd = workdayEnd
        self.weekdaysOnly = weekdaysOnly
        self.maxResults = maxResults
    }

    enum CodingKeys: String, CodingKey {
        case calendarIDs = "calendar_ids"
        case start
        case end
        case durationMinutes = "duration_minutes"
        case timezone
        case workdayStart = "workday_start"
        case workdayEnd = "workday_end"
        case weekdaysOnly = "weekdays_only"
        case maxResults = "max_results"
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

    public init(
        startUTC: String,
        endUTC: String,
        startLocal: String,
        endLocal: String,
        timezone: String = "UTC",
        weekday: String = ""
    ) {
        self.startUTC = startUTC
        self.endUTC = endUTC
        self.startLocal = startLocal
        self.endLocal = endLocal
        self.timezone = timezone
        self.weekday = weekday
    }

    enum CodingKeys: String, CodingKey {
        case startUTC = "start_utc"
        case endUTC = "end_utc"
        case startLocal = "start_local"
        case endLocal = "end_local"
        case timezone
        case weekday
    }
}

public struct CalendarFindSlotsResult: Sendable, Codable, Equatable, Hashable {
    public let timezone: String
    public let durationMinutes: Int
    public let slots: [CalendarAvailableSlot]

    public init(
        timezone: String = "UTC",
        durationMinutes: Int = 30,
        slots: [CalendarAvailableSlot] = []
    ) {
        self.timezone = timezone
        self.durationMinutes = durationMinutes
        self.slots = slots
    }

    enum CodingKeys: String, CodingKey {
        case timezone
        case durationMinutes = "duration_minutes"
        case slots
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        timezone = try container.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        durationMinutes = try container.decodeIfPresent(Int.self, forKey: .durationMinutes) ?? 30
        slots = try container.decodeIfPresent([CalendarAvailableSlot].self, forKey: .slots) ?? []
    }
}

// MARK: - Ontology (/api/v1/ontology/spaces/{slug}/*)

public struct OntologyPropertyDef: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { key }
    public let key: String
    public let displayName: [String: String]
    public let description: String?
    public let type: String
    public let required: Bool
    public let sensitivity: String?
    public let enumValues: [String]

    public init(
        key: String,
        displayName: [String: String] = [:],
        description: String? = nil,
        type: String = "string",
        required: Bool = false,
        sensitivity: String? = nil,
        enumValues: [String] = []
    ) {
        self.key = key
        self.displayName = displayName
        self.description = description
        self.type = type
        self.required = required
        self.sensitivity = sensitivity
        self.enumValues = enumValues
    }

    public var localizedLabel: String {
        ResilientDecode.nonBlank(displayName["zh-CN"])
            ?? ResilientDecode.nonBlank(displayName["zh"])
            ?? ResilientDecode.nonBlank(displayName["en"])
            ?? key
    }

    enum CodingKeys: String, CodingKey {
        case key
        case displayName
        case description
        case type
        case required
        case sensitivity
        case enumValues
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = try container.decodeIfPresent(String.self, forKey: .key) ?? ""
        displayName = try container.decodeIfPresent([String: String].self, forKey: .displayName) ?? [:]
        description = try container.decodeIfPresent(String.self, forKey: .description)
        type = try container.decodeIfPresent(String.self, forKey: .type) ?? "string"
        required = try container.decodeIfPresent(Bool.self, forKey: .required) ?? false
        sensitivity = try container.decodeIfPresent(String.self, forKey: .sensitivity)
        enumValues = try container.decodeIfPresent([String].self, forKey: .enumValues) ?? []
    }
}

public struct OntologyObjectTypeDef: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: [String: String]
    public let description: String?
    public let primaryKey: String?
    public let titleProperty: String?
    public let backingKind: String?
    public let properties: [OntologyPropertyDef]

    public init(
        id: String,
        displayName: [String: String] = [:],
        description: String? = nil,
        primaryKey: String? = nil,
        titleProperty: String? = nil,
        backingKind: String? = nil,
        properties: [OntologyPropertyDef] = []
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.primaryKey = primaryKey
        self.titleProperty = titleProperty
        self.backingKind = backingKind
        self.properties = properties
    }

    public var localizedTitle: String {
        ResilientDecode.nonBlank(displayName["zh-CN"])
            ?? ResilientDecode.nonBlank(displayName["zh"])
            ?? ResilientDecode.nonBlank(displayName["en"])
            ?? id
    }

    private struct BackingEnvelope: Codable {
        let kind: String?
    }

    enum CodingKeys: String, CodingKey {
        case id
        case displayName
        case description
        case primaryKey
        case titleProperty
        case backing
        case backingKind = "backing_kind"
        case properties
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        displayName = try container.decodeIfPresent([String: String].self, forKey: .displayName) ?? [:]
        description = try container.decodeIfPresent(String.self, forKey: .description)
        primaryKey = try container.decodeIfPresent(String.self, forKey: .primaryKey)
        titleProperty = try container.decodeIfPresent(String.self, forKey: .titleProperty)
        let backingObj = try container.decodeIfPresent(BackingEnvelope.self, forKey: .backing)
        let flatBackingKind = try container.decodeIfPresent(String.self, forKey: .backingKind)
        backingKind = backingObj?.kind ?? flatBackingKind
        properties = try container.decodeIfPresent([OntologyPropertyDef].self, forKey: .properties) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(displayName, forKey: .displayName)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encodeIfPresent(primaryKey, forKey: .primaryKey)
        try container.encodeIfPresent(titleProperty, forKey: .titleProperty)
        try container.encodeIfPresent(backingKind, forKey: .backingKind)
        try container.encode(properties, forKey: .properties)
    }
}

public struct OntologyLinkTypeDef: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: [String: String]
    public let description: String?
    public let from: String
    public let to: String
    public let cardinality: String?

    public init(
        id: String,
        displayName: [String: String] = [:],
        description: String? = nil,
        from: String,
        to: String,
        cardinality: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.from = from
        self.to = to
        self.cardinality = cardinality
    }

    public var localizedTitle: String {
        ResilientDecode.nonBlank(displayName["zh-CN"])
            ?? ResilientDecode.nonBlank(displayName["zh"])
            ?? ResilientDecode.nonBlank(displayName["en"])
            ?? id
    }

    enum CodingKeys: String, CodingKey {
        case id
        case displayName
        case description
        case from
        case to
        case cardinality
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        displayName = try container.decodeIfPresent([String: String].self, forKey: .displayName) ?? [:]
        description = try container.decodeIfPresent(String.self, forKey: .description)
        from = try container.decodeIfPresent(String.self, forKey: .from) ?? ""
        to = try container.decodeIfPresent(String.self, forKey: .to) ?? ""
        cardinality = try container.decodeIfPresent(String.self, forKey: .cardinality)
    }
}

public struct OntologyActionParamDef: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { name }
    public let name: String
    public let displayName: [String: String]
    public let description: String?
    public let type: String
    public let objectType: String?
    public let required: Bool
    public let defaultValue: AnyJSONValue?

    public init(
        name: String,
        displayName: [String: String] = [:],
        description: String? = nil,
        type: String = "string",
        objectType: String? = nil,
        required: Bool = false,
        defaultValue: AnyJSONValue? = nil
    ) {
        self.name = name
        self.displayName = displayName
        self.description = description
        self.type = type
        self.objectType = objectType
        self.required = required
        self.defaultValue = defaultValue
    }

    public var localizedLabel: String {
        ResilientDecode.nonBlank(displayName["zh-CN"])
            ?? ResilientDecode.nonBlank(displayName["zh"])
            ?? ResilientDecode.nonBlank(displayName["en"])
            ?? name
    }

    enum CodingKeys: String, CodingKey {
        case name
        case displayName
        case description
        case type
        case objectType
        case required
        case defaultValue = "default"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        displayName = try container.decodeIfPresent([String: String].self, forKey: .displayName) ?? [:]
        description = try container.decodeIfPresent(String.self, forKey: .description)
        type = try container.decodeIfPresent(String.self, forKey: .type) ?? "string"
        objectType = try container.decodeIfPresent(String.self, forKey: .objectType)
        required = try container.decodeIfPresent(Bool.self, forKey: .required) ?? false
        defaultValue = try container.decodeIfPresent(AnyJSONValue.self, forKey: .defaultValue)
    }
}

public struct OntologyActionTypeDef: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: [String: String]
    public let description: String?
    public let riskLevel: String?
    public let parameters: [OntologyActionParamDef]
    public let alwaysRequiresApproval: Bool

    public init(
        id: String,
        displayName: [String: String] = [:],
        description: String? = nil,
        riskLevel: String? = nil,
        parameters: [OntologyActionParamDef] = [],
        alwaysRequiresApproval: Bool = false
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.riskLevel = riskLevel
        self.parameters = parameters
        self.alwaysRequiresApproval = alwaysRequiresApproval
    }

    public var localizedTitle: String {
        ResilientDecode.nonBlank(displayName["zh-CN"])
            ?? ResilientDecode.nonBlank(displayName["zh"])
            ?? ResilientDecode.nonBlank(displayName["en"])
            ?? id
    }

    private struct HITLEnvelope: Codable {
        let alwaysRequire: Bool?
    }

    enum CodingKeys: String, CodingKey {
        case id
        case displayName
        case description
        case riskLevel
        case parameters
        case hitl
        case alwaysRequiresApproval = "always_requires_approval"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
        displayName = try container.decodeIfPresent([String: String].self, forKey: .displayName) ?? [:]
        description = try container.decodeIfPresent(String.self, forKey: .description)
        riskLevel = try container.decodeIfPresent(String.self, forKey: .riskLevel)
        parameters = try container.decodeIfPresent([OntologyActionParamDef].self, forKey: .parameters) ?? []
        let hitlObj = try container.decodeIfPresent(HITLEnvelope.self, forKey: .hitl)
        let flatApproval = try container.decodeIfPresent(Bool.self, forKey: .alwaysRequiresApproval)
        alwaysRequiresApproval = hitlObj?.alwaysRequire ?? flatApproval ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(displayName, forKey: .displayName)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encodeIfPresent(riskLevel, forKey: .riskLevel)
        try container.encode(parameters, forKey: .parameters)
        try container.encode(alwaysRequiresApproval, forKey: .alwaysRequiresApproval)
    }
}

public struct OntologySchemaDefinition: Sendable, Codable, Equatable, Hashable {
    public let schemaVersion: String
    public let namespace: String
    public let description: String?
    public let objectTypes: [OntologyObjectTypeDef]
    public let linkTypes: [OntologyLinkTypeDef]
    public let actionTypes: [OntologyActionTypeDef]

    public init(
        schemaVersion: String = "fdbase.ontology/v1",
        namespace: String = "",
        description: String? = nil,
        objectTypes: [OntologyObjectTypeDef] = [],
        linkTypes: [OntologyLinkTypeDef] = [],
        actionTypes: [OntologyActionTypeDef] = []
    ) {
        self.schemaVersion = schemaVersion
        self.namespace = namespace
        self.description = description
        self.objectTypes = objectTypes
        self.linkTypes = linkTypes
        self.actionTypes = actionTypes
    }

    enum CodingKeys: String, CodingKey {
        case schemaVersion
        case namespace
        case description
        case objectTypes
        case linkTypes
        case actionTypes
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try container.decodeIfPresent(String.self, forKey: .schemaVersion) ?? "fdbase.ontology/v1"
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        description = try container.decodeIfPresent(String.self, forKey: .description)
        objectTypes = try container.decodeIfPresent([OntologyObjectTypeDef].self, forKey: .objectTypes) ?? []
        linkTypes = try container.decodeIfPresent([OntologyLinkTypeDef].self, forKey: .linkTypes) ?? []
        actionTypes = try container.decodeIfPresent([OntologyActionTypeDef].self, forKey: .actionTypes) ?? []
    }
}

public struct OntologySchemaRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let spaceSlug: String
    public let namespace: String
    public let version: Int
    public let schemaVersion: String
    public let status: String
    public let effectiveSchema: OntologySchemaDefinition

    public init(
        id: String,
        spaceSlug: String = "",
        namespace: String,
        version: Int = 1,
        schemaVersion: String = "fdbase.ontology/v1",
        status: String = "active",
        effectiveSchema: OntologySchemaDefinition
    ) {
        self.id = id
        self.spaceSlug = spaceSlug
        self.namespace = namespace
        self.version = version
        self.schemaVersion = schemaVersion
        self.status = status
        self.effectiveSchema = effectiveSchema
    }

    enum CodingKeys: String, CodingKey {
        case id
        case spaceSlug = "space_slug"
        case namespace
        case version
        case schemaVersion = "schema_version"
        case status
        case effectiveSchema = "effective_schema"
        case baseSchema = "base_schema"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        spaceSlug = try container.decodeIfPresent(String.self, forKey: .spaceSlug) ?? ""
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
        schemaVersion = try container.decodeIfPresent(String.self, forKey: .schemaVersion) ?? "fdbase.ontology/v1"
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "active"
        let eff = try container.decodeIfPresent(OntologySchemaDefinition.self, forKey: .effectiveSchema)
        let base = try container.decodeIfPresent(OntologySchemaDefinition.self, forKey: .baseSchema)
        effectiveSchema = eff ?? base ?? OntologySchemaDefinition(namespace: namespace)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(spaceSlug, forKey: .spaceSlug)
        try container.encode(namespace, forKey: .namespace)
        try container.encode(version, forKey: .version)
        try container.encode(schemaVersion, forKey: .schemaVersion)
        try container.encode(status, forKey: .status)
        try container.encode(effectiveSchema, forKey: .effectiveSchema)
    }
}

public struct OntologyObjectInstance: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let uri: String
    public let ontologyURI: String
    public let namespace: String
    public let objectType: String
    public let id: String
    public let title: String
    public let backingKind: String
    public let backingURI: String?
    public let properties: [String: AnyJSONValue]
    public let updatedAt: String?

    public init(
        uri: String = "",
        ontologyURI: String = "",
        namespace: String,
        objectType: String,
        id: String,
        title: String? = nil,
        backingKind: String = "native_table",
        backingURI: String? = nil,
        properties: [String: AnyJSONValue] = [:],
        updatedAt: String? = nil
    ) {
        self.uri = uri
        self.ontologyURI = ontologyURI
        self.namespace = namespace
        self.objectType = objectType
        self.id = id
        self.title = ResilientDecode.nonBlank(title) ?? id
        self.backingKind = backingKind
        self.backingURI = backingURI
        self.properties = properties
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case uri
        case ontologyURI = "ontology_uri"
        case namespace
        case objectType = "object_type"
        case id
        case title
        case backingKind = "backing_kind"
        case backingURI = "backing_uri"
        case properties
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        uri = try container.decodeIfPresent(String.self, forKey: .uri) ?? ""
        ontologyURI = try container.decodeIfPresent(String.self, forKey: .ontologyURI) ?? ""
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        objectType = try container.decodeIfPresent(String.self, forKey: .objectType) ?? ""
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        let rawTitle = try container.decodeIfPresent(String.self, forKey: .title)
        title = ResilientDecode.nonBlank(rawTitle) ?? id
        backingKind = try container.decodeIfPresent(String.self, forKey: .backingKind) ?? "native_table"
        backingURI = try container.decodeIfPresent(String.self, forKey: .backingURI)
        properties = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .properties) ?? [:]
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct OntologyQueryFilter: Sendable, Codable, Equatable, Hashable {
    public let property: String
    public let op: String
    public let value: AnyJSONValue?

    public init(property: String, op: String = "eq", value: AnyJSONValue? = nil) {
        self.property = property
        self.op = op
        self.value = value
    }
}

public struct OntologyQuerySort: Sendable, Codable, Equatable, Hashable {
    public let property: String
    public let desc: Bool

    public init(property: String, desc: Bool = false) {
        self.property = property
        self.desc = desc
    }
}

public struct OntologyQueryObjectsRequest: Sendable, Codable, Equatable, Hashable {
    public let filters: [OntologyQueryFilter]
    public let sort: [OntologyQuerySort]
    public let limit: Int
    public let offset: Int

    public init(
        filters: [OntologyQueryFilter] = [],
        sort: [OntologyQuerySort] = [],
        limit: Int = 50,
        offset: Int = 0
    ) {
        self.filters = filters
        self.sort = sort
        self.limit = limit
        self.offset = offset
    }
}

public struct OntologyAggregateSpec: Sendable, Codable, Equatable, Hashable {
    public let alias: String
    public let op: String
    public let property: String?

    public init(alias: String, op: String, property: String? = nil) {
        self.alias = alias
        self.op = op
        self.property = property
    }
}

/// Parsed canonical `ontology://<namespace>/<object_type>` (or `ontology://<space>/<namespace>/<object_type>`) URI.
public struct OntologyObjectURI: Sendable, Equatable, Hashable {
    public let spaceSlug: String?
    public let namespace: String
    public let objectType: String
    public let rawURI: String

    public init(spaceSlug: String? = nil, namespace: String, objectType: String) {
        self.spaceSlug = spaceSlug
        self.namespace = namespace
        self.objectType = objectType
        if let spaceSlug, !spaceSlug.isEmpty {
            self.rawURI = "ontology://\(spaceSlug)/\(namespace)/\(objectType)"
        } else {
            self.rawURI = "ontology://\(namespace)/\(objectType)"
        }
    }

    public static func parse(_ raw: String?) -> OntologyObjectURI? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        let lowerPrefix = "ontology://"
        guard trimmed.lowercased().hasPrefix(lowerPrefix) else { return nil }
        let remainder = String(trimmed.dropFirst(lowerPrefix.count))
        let pathOnly = remainder.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init) ?? remainder
        let parts = pathOnly.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if parts.count == 2 {
            let ns = parts[0]
            let obj = parts[1]
            guard isValidIdent(ns), isValidIdent(obj) else { return nil }
            return OntologyObjectURI(spaceSlug: nil, namespace: ns, objectType: obj)
        }
        if parts.count == 3 {
            let space = parts[0]
            let ns = parts[1]
            let obj = parts[2]
            guard isValidSpaceSlug(space), isValidIdent(ns), isValidIdent(obj) else { return nil }
            return OntologyObjectURI(spaceSlug: space, namespace: ns, objectType: obj)
        }
        return nil
    }

    private static func isValidIdent(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let isLetter = (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
            let isDigit = v >= 0x30 && v <= 0x39
            let isAllowedPunct = v == 0x5F || v == 0x2D
            if !isLetter && !isDigit && !isAllowedPunct {
                return false
            }
        }
        return value != "." && value != ".."
    }

    private static func isValidSpaceSlug(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let isLower = v >= 0x61 && v <= 0x7A
            let isDigit = v >= 0x30 && v <= 0x39
            let isAllowedPunct = v == 0x2D || v == 0x5F
            if !isLower && !isDigit && !isAllowedPunct {
                return false
            }
        }
        return true
    }
}

public struct OntologyBatchQueryItem: Sendable, Codable, Equatable, Hashable {
    public let key: String?
    public let spaceSlug: String?
    public let namespace: String
    public let objectType: String
    public let filters: [OntologyQueryFilter]
    public let whereClause: [String: AnyJSONValue]?
    public let sort: [OntologyQuerySort]
    public let aggregates: [OntologyAggregateSpec]
    public let limit: Int?
    public let offset: Int?

    public init(
        key: String? = nil,
        spaceSlug: String? = nil,
        namespace: String,
        objectType: String,
        filters: [OntologyQueryFilter] = [],
        whereClause: [String: AnyJSONValue]? = nil,
        sort: [OntologyQuerySort] = [],
        aggregates: [OntologyAggregateSpec] = [],
        limit: Int? = nil,
        offset: Int? = nil
    ) {
        self.key = key
        self.spaceSlug = spaceSlug
        self.namespace = namespace
        self.objectType = objectType
        self.filters = filters
        self.whereClause = whereClause
        self.sort = sort
        self.aggregates = aggregates
        self.limit = limit
        self.offset = offset
    }

    enum CodingKeys: String, CodingKey {
        case key
        case spaceSlug = "space_slug"
        case namespace
        case objectType = "object_type"
        case filters
        case whereClause = "where"
        case sort
        case aggregates
        case limit
        case offset
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(key, forKey: .key)
        try container.encodeIfPresent(spaceSlug, forKey: .spaceSlug)
        try container.encode(namespace, forKey: .namespace)
        try container.encode(objectType, forKey: .objectType)
        if !filters.isEmpty { try container.encode(filters, forKey: .filters) }
        try container.encodeIfPresent(whereClause, forKey: .whereClause)
        if !sort.isEmpty { try container.encode(sort, forKey: .sort) }
        if !aggregates.isEmpty { try container.encode(aggregates, forKey: .aggregates) }
        try container.encodeIfPresent(limit, forKey: .limit)
        try container.encodeIfPresent(offset, forKey: .offset)
    }
}

public struct OntologyBatchQueryRequest: Sendable, Codable, Equatable, Hashable {
    public static let maxBatchQueryItems = 32

    public let spaceSlug: String?
    public let queries: [OntologyBatchQueryItem]

    public init(spaceSlug: String? = nil, queries: [OntologyBatchQueryItem]) {
        self.spaceSlug = spaceSlug
        self.queries = queries
    }

    enum CodingKeys: String, CodingKey {
        case spaceSlug = "space_slug"
        case queries
    }
}

public struct OntologyBatchQueryItemResult: Sendable, Codable, Equatable, Hashable {
    public let key: String?
    public let index: Int
    public let result: OntologyQueryObjectsResult?
    public let error: String?
    public let code: String?

    public init(
        key: String? = nil,
        index: Int,
        result: OntologyQueryObjectsResult? = nil,
        error: String? = nil,
        code: String? = nil
    ) {
        self.key = key
        self.index = index
        self.result = result
        self.error = error
        self.code = code
    }

    enum CodingKeys: String, CodingKey {
        case key
        case index
        case result
        case error
        case code
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = try container.decodeIfPresent(String.self, forKey: .key)
        index = try container.decodeIfPresent(Int.self, forKey: .index) ?? 0
        result = try container.decodeIfPresent(OntologyQueryObjectsResult.self, forKey: .result)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        code = try container.decodeIfPresent(String.self, forKey: .code)
    }
}

public struct OntologyBatchQueryResult: Sendable, Codable, Equatable, Hashable {
    public let results: [OntologyBatchQueryItemResult]

    public init(results: [OntologyBatchQueryItemResult] = []) {
        self.results = results
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        results = try container.decodeIfPresent([OntologyBatchQueryItemResult].self, forKey: .results) ?? []
    }
}

public struct OntologyQueryObjectsResult: Sendable, Codable, Equatable, Hashable {
    public let ontologyURI: String
    public let namespace: String
    public let objectType: String
    public let backingKind: String
    public let items: [OntologyObjectInstance]
    public let total: Int
    public let hasMore: Bool
    public let aggregations: [String: AnyJSONValue]

    public init(
        ontologyURI: String = "",
        namespace: String = "",
        objectType: String = "",
        backingKind: String = "",
        items: [OntologyObjectInstance] = [],
        total: Int = 0,
        hasMore: Bool = false,
        aggregations: [String: AnyJSONValue] = [:]
    ) {
        self.ontologyURI = ontologyURI
        self.namespace = namespace
        self.objectType = objectType
        self.backingKind = backingKind
        self.items = items
        self.total = total
        self.hasMore = hasMore
        self.aggregations = aggregations
    }

    enum CodingKeys: String, CodingKey {
        case ontologyURI = "ontology_uri"
        case namespace
        case objectType = "object_type"
        case backingKind = "backing_kind"
        case items
        case total
        case hasMore = "has_more"
        case aggregations
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ontologyURI = try container.decodeIfPresent(String.self, forKey: .ontologyURI) ?? ""
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        objectType = try container.decodeIfPresent(String.self, forKey: .objectType) ?? ""
        backingKind = try container.decodeIfPresent(String.self, forKey: .backingKind) ?? ""
        items = try container.decodeIfPresent([OntologyObjectInstance].self, forKey: .items) ?? []
        total = try container.decodeIfPresent(Int.self, forKey: .total) ?? items.count
        hasMore = try container.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        aggregations = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .aggregations) ?? [:]
    }
}

public struct OntologyTraverseLinksRequest: Sendable, Codable, Equatable, Hashable {
    public let linkPath: [String]
    public let fromIDs: [String]
    public let limit: Int

    public init(linkPath: [String] = [], fromIDs: [String], limit: Int = 50) {
        self.linkPath = linkPath
        self.fromIDs = fromIDs
        self.limit = limit
    }

    enum CodingKeys: String, CodingKey {
        case linkPath = "link_path"
        case fromIDs = "from_ids"
        case limit
    }
}

public struct OntologyLinkEdge: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { "\(linkType):\(fromID)->\(toID)" }
    public let linkType: String
    public let fromID: String
    public let fromURI: String
    public let toID: String
    public let toURI: String

    public init(
        linkType: String,
        fromID: String,
        fromURI: String = "",
        toID: String,
        toURI: String = ""
    ) {
        self.linkType = linkType
        self.fromID = fromID
        self.fromURI = fromURI
        self.toID = toID
        self.toURI = toURI
    }

    enum CodingKeys: String, CodingKey {
        case linkType = "link_type"
        case fromID = "from_id"
        case fromURI = "from_uri"
        case toID = "to_id"
        case toURI = "to_uri"
    }
}

public struct OntologyTraverseLinksResult: Sendable, Codable, Equatable, Hashable {
    public let namespace: String
    public let linkPath: [String]
    public let fromObjectType: String
    public let toObjectType: String
    public let items: [OntologyObjectInstance]
    public let edges: [OntologyLinkEdge]

    public init(
        namespace: String = "",
        linkPath: [String] = [],
        fromObjectType: String = "",
        toObjectType: String = "",
        items: [OntologyObjectInstance] = [],
        edges: [OntologyLinkEdge] = []
    ) {
        self.namespace = namespace
        self.linkPath = linkPath
        self.fromObjectType = fromObjectType
        self.toObjectType = toObjectType
        self.items = items
        self.edges = edges
    }

    enum CodingKeys: String, CodingKey {
        case namespace
        case linkPath = "link_path"
        case fromObjectType = "from_object_type"
        case toObjectType = "to_object_type"
        case items
        case edges
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        linkPath = try container.decodeIfPresent([String].self, forKey: .linkPath) ?? []
        fromObjectType = try container.decodeIfPresent(String.self, forKey: .fromObjectType) ?? ""
        toObjectType = try container.decodeIfPresent(String.self, forKey: .toObjectType) ?? ""
        items = try container.decodeIfPresent([OntologyObjectInstance].self, forKey: .items) ?? []
        edges = try container.decodeIfPresent([OntologyLinkEdge].self, forKey: .edges) ?? []
    }
}

public struct OntologyActionExecutionRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let namespace: String
    public let actionType: String
    public let status: String
    public let approvalID: String?
    public let errorMessage: String?
    public let createdAt: String?

    public init(
        id: String,
        namespace: String = "",
        actionType: String,
        status: String = "succeeded",
        approvalID: String? = nil,
        errorMessage: String? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.namespace = namespace
        self.actionType = actionType
        self.status = status
        self.approvalID = approvalID
        self.errorMessage = errorMessage
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case namespace
        case actionType = "action_type"
        case status
        case approvalID = "approval_id"
        case errorMessage = "error_message"
        case createdAt = "created_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace) ?? ""
        actionType = try container.decodeIfPresent(String.self, forKey: .actionType) ?? ""
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "succeeded"
        approvalID = ResilientDecode.stringOrInt(from: container, forKey: .approvalID)
        errorMessage = try container.decodeIfPresent(String.self, forKey: .errorMessage)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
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
