import Foundation

// MARK: - Multi-Dimensional Tables (/api/v1/tables/*)

/// Summary metadata for a multi-dimensional table returned by `GET /api/v1/tables`.
public struct TableSummary: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let orgID: String
    public let spaceID: String
    public let slug: String
    public let name: String
    public let description: String
    public let icon: String
    public let views: [TableViewSpec]
    public let viewsJSON: AnyJSONValue?
    public let recordCount: Int64
    public let fieldCount: Int64
    public let createdAt: String?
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
        icon: String = "",
        views: [TableViewSpec] = [],
        viewsJSON: AnyJSONValue? = nil,
        recordCount: Int64 = 0,
        fieldCount: Int64 = 0,
        createdAt: String? = nil,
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
        self.icon = icon
        self.views = views
        self.viewsJSON = viewsJSON
        self.recordCount = recordCount
        self.fieldCount = fieldCount
        self.createdAt = createdAt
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
        case icon
        case views
        case viewsJSON = "views_json"
        case recordCount = "record_count"
        case fieldCount = "field_count"
        case createdAt = "created_at"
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
        icon = try container.decodeIfPresent(String.self, forKey: .icon) ?? ""
        let decodedViews = try container.decodeIfPresent([TableViewSpec].self, forKey: .views) ?? []
        viewsJSON = try container.decodeIfPresent(AnyJSONValue.self, forKey: .viewsJSON)
        views = !decodedViews.isEmpty ? decodedViews : ((try? container.decodeIfPresent([TableViewSpec].self, forKey: .viewsJSON)) ?? [])
        recordCount = try container.decodeIfPresent(Int64.self, forKey: .recordCount) ?? 0
        fieldCount = try container.decodeIfPresent(Int64.self, forKey: .fieldCount) ?? 0
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        primaryFieldID = try container.decodeIfPresent(String.self, forKey: .primaryFieldID)
        approvalLockFields = try container.decodeIfPresent([String].self, forKey: .approvalLockFields) ?? []
        storageTier = try container.decodeIfPresent(String.self, forKey: .storageTier)
        backingMode = try container.decodeIfPresent(String.self, forKey: .backingMode)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

/// Typed field schema definition matching Rust `TableFieldView`.
public struct TableField: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tableID: String
    public let fieldKey: String
    public let name: String
    public let type: String
    public let required: Bool
    public let options: [String: AnyJSONValue]
    public let position: Int
    public let widthPx: Int
    public let indexed: Bool
    public let sensitive: Bool

    public var key: String { fieldKey }
    public var fieldType: String { type }

    public init(
        id: String,
        tableID: String = "",
        fieldKey: String,
        name: String,
        type: String = "text",
        required: Bool = false,
        options: [String: AnyJSONValue] = [:],
        position: Int = 0,
        widthPx: Int = 160,
        indexed: Bool = false,
        sensitive: Bool = false
    ) {
        self.id = id
        self.tableID = tableID
        self.fieldKey = fieldKey
        self.name = name
        self.type = type
        self.required = required
        self.options = options
        self.position = position
        self.widthPx = widthPx
        self.indexed = indexed
        self.sensitive = sensitive
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tableID = "table_id"
        case key
        case fieldKey = "field_key"
        case name
        case fieldType = "field_type"
        case type
        case required
        case optionsJSON = "options_json"
        case options
        case position
        case widthPx = "width_px"
        case indexed
        case sensitive
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        tableID = try container.decodeIfPresent(String.self, forKey: .tableID) ?? ""
        fieldKey = try ResilientDecode.firstNonBlank(from: container, keys: [.key, .fieldKey]) ?? id
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? fieldKey
        type = try ResilientDecode.firstNonBlank(from: container, keys: [.fieldType, .type]) ?? "text"
        required = try container.decodeIfPresent(Bool.self, forKey: .required) ?? false
        if let raw = try container.decodeIfPresent(AnyJSONValue.self, forKey: .optionsJSON), case let .object(dict) = raw {
            options = dict
        } else if let raw = try container.decodeIfPresent(AnyJSONValue.self, forKey: .options), case let .object(dict) = raw {
            options = dict
        } else {
            options = [:]
        }
        position = try container.decodeIfPresent(Int.self, forKey: .position) ?? 0
        widthPx = try container.decodeIfPresent(Int.self, forKey: .widthPx) ?? 160
        indexed = try container.decodeIfPresent(Bool.self, forKey: .indexed) ?? false
        sensitive = try container.decodeIfPresent(Bool.self, forKey: .sensitive) ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(tableID, forKey: .tableID)
        try container.encode(fieldKey, forKey: .key)
        try container.encode(name, forKey: .name)
        try container.encode(type, forKey: .fieldType)
        try container.encode(required, forKey: .required)
        try container.encode(options, forKey: .optionsJSON)
        try container.encode(position, forKey: .position)
        try container.encode(widthPx, forKey: .widthPx)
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
        self.views = views.isEmpty ? table.views : views
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        table = try container.decode(TableSummary.self, forKey: .table)
        fields = try container.decodeIfPresent([TableField].self, forKey: .fields) ?? []
        let topLevelViews = try container.decodeIfPresent([TableViewSpec].self, forKey: .views) ?? []
        views = !table.views.isEmpty ? table.views : topLevelViews
    }
}

/// Single multi-dimensional table record matching Rust `TableRecordView`.
public struct TableRecord: Sendable, Codable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tableID: String
    public let spaceID: String
    public let autoNumber: Int64
    public let data: [String: AnyJSONValue]
    public let bodyMarkdown: String
    public let computed: [String: AnyJSONValue]
    public let recalcStatus: String
    public let version: Int?
    public let dataVersion: Int
    public let locked: Bool
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        tableID: String = "",
        spaceID: String = "",
        autoNumber: Int64 = 0,
        data: [String: AnyJSONValue] = [:],
        bodyMarkdown: String = "",
        computed: [String: AnyJSONValue] = [:],
        recalcStatus: String = "idle",
        version: Int? = nil,
        dataVersion: Int = 1,
        locked: Bool = false,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.tableID = tableID
        self.spaceID = spaceID
        self.autoNumber = autoNumber
        self.data = data
        self.bodyMarkdown = bodyMarkdown
        self.computed = computed
        self.recalcStatus = recalcStatus
        self.version = version
        self.dataVersion = version ?? dataVersion
        self.locked = locked
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tableID = "table_id"
        case spaceID = "space_id"
        case autoNumber = "auto_number"
        case data
        case bodyMarkdown = "body_markdown"
        case computed
        case recalcStatus = "recalc_status"
        case version
        case dataVersion = "data_version"
        case locked
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = ResilientDecode.stringOrInt(from: container, forKey: .id) ?? ""
        tableID = try container.decodeIfPresent(String.self, forKey: .tableID) ?? ""
        spaceID = try container.decodeIfPresent(String.self, forKey: .spaceID) ?? ""
        autoNumber = try container.decodeIfPresent(Int64.self, forKey: .autoNumber) ?? 0
        data = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .data) ?? [:]
        bodyMarkdown = try container.decodeIfPresent(String.self, forKey: .bodyMarkdown) ?? ""
        computed = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .computed) ?? [:]
        recalcStatus = try container.decodeIfPresent(String.self, forKey: .recalcStatus) ?? "idle"
        let rawVersion = try container.decodeIfPresent(Int.self, forKey: .version)
        let rawDataVersion = try container.decodeIfPresent(Int.self, forKey: .dataVersion)
        version = rawVersion ?? rawDataVersion
        dataVersion = rawVersion ?? rawDataVersion ?? 1
        locked = try container.decodeIfPresent(Bool.self, forKey: .locked) ?? false
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(tableID, forKey: .tableID)
        try container.encode(spaceID, forKey: .spaceID)
        try container.encode(data, forKey: .data)
        try container.encode(bodyMarkdown, forKey: .bodyMarkdown)
        try container.encodeIfPresent(version, forKey: .version)
        try container.encodeIfPresent(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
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
