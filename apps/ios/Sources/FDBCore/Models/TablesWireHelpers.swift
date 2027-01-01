import Foundation

// MARK: - Multi-Dimensional Tables Wire Helpers & Query/Mutation DTOs

/// Select / multi-select option metadata matching Rust `SelectOption` (`{ label, color? }`).
public struct TableSelectOption: Sendable, Codable, Equatable, Hashable {
    public let label: String
    public let color: String?

    public init(label: String, color: String? = nil) {
        self.label = label
        self.color = color
    }
}

public extension TableField {
    /// Resolves W20 strong field semantic type (`date_range`, `member`, `relation`, `rollup`, `formula`, or base `field_type`).
    var semanticType: String {
        if let raw = ResilientDecode.nonBlank(options["semantic_type"]?.stringValue ?? options["kind"]?.stringValue) {
            return raw.lowercased()
        }
        if options["expression"] != nil { return "formula" }
        if options["relation_field"] != nil && options["agg"] != nil { return "rollup" }
        if options["target_table_id"] != nil || options["relation_target"] != nil { return "relation" }
        return type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    var dateRangeIncludesTime: Bool { options["include_time"]?.boolValue ?? false }
    var allowsMultipleValues: Bool { options["multiple"]?.boolValue ?? true }

    /// Returns whether the column is computed server-side (read-only in creation/edit forms).
    var isComputedOrReadOnly: Bool {
        let lower = semanticType
        return lower == "formula" || lower == "lookup" || lower == "rollup" || lower == "auto_number"
    }

    /// Extracts select options from `options` (`[{label, color}]` or `string[]`) or legacy `choices` + `option_colors`.
    var selectOptions: [TableSelectOption] {
        let legacyColors: [String: String] = (options["option_colors"]?.objectValue ?? [:]).reduce(into: [:]) { acc, pair in
            if let color = ResilientDecode.nonBlank(pair.value.stringValue) { acc[pair.key] = color }
        }
        func parse(_ value: AnyJSONValue?) -> [TableSelectOption] {
            guard case let .array(items) = value else { return [] }
            return items.compactMap { item in
                if let direct = ResilientDecode.nonBlank(item.stringValue) {
                    return TableSelectOption(label: direct, color: legacyColors[direct])
                }
                guard case let .object(dict) = item,
                      let label = ResilientDecode.nonBlank(
                          dict["label"]?.stringValue ?? dict["name"]?.stringValue ?? dict["value"]?.stringValue
                      ) else { return nil }
                return TableSelectOption(
                    label: label,
                    color: ResilientDecode.nonBlank(dict["color"]?.stringValue) ?? legacyColors[label]
                )
            }
        }
        let primary = parse(options["options"])
        return primary.isEmpty ? parse(options["choices"]) : primary
    }

    /// Extracts configured option choices for `select` / `single_select` / `multi_select` fields.
    var selectChoices: [String] { selectOptions.map(\.label) }
}

public extension TableRecord {
    /// Resolves a field value checking `data` first and falling back to server-derived `computed`.
    func value(for fieldKey: String) -> AnyJSONValue? {
        if let raw = data[fieldKey], raw != .null { return raw }
        if let comp = computed[fieldKey], comp != .null { return comp }
        return nil
    }

    /// Formats a field cell value cleanly for mobile card/grid display, honoring W20 strong field types.
    func formattedValue(for field: TableField) -> String {
        let effectiveType = field.semanticType
        if effectiveType == "auto_number" && value(for: field.fieldKey) == nil {
            return autoNumber > 0 ? "#\(autoNumber)" : "—"
        }
        guard let val = value(for: field.fieldKey) else { return "—" }
        return Self.formatJSONValue(val, fieldType: effectiveType)
    }

    static func formatJSONValue(_ value: AnyJSONValue, fieldType: String = "text") -> String {
        let normalizedType = fieldType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch value {
        case .null:
            return "—"
        case let .bool(flag):
            return flag ? "是" : "否"
        case let .int(num):
            return normalizedType == "percent" ? "\(num)%" : "\(num)"
        case let .double(num):
            if normalizedType == "percent" { return String(format: "%.1f%%", num) }
            if num.rounded() == num && abs(num) < 1_000_000_000 { return "\(Int64(num))" }
            return String(format: "%.2f", num)
        case let .string(text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return "—" }
            if (normalizedType == "relation" || trimmed.contains("|fdb://")),
               let range = trimmed.range(of: "|fdb://"),
               let prefix = ResilientDecode.nonBlank(String(trimmed[..<range.lowerBound])) {
                return prefix
            }
            return trimmed
        case let .array(items):
            let parts = items.compactMap { item -> String? in
                let formatted = formatJSONValue(item, fieldType: normalizedType)
                return formatted == "—" ? nil : formatted
            }
            return parts.isEmpty ? "—" : parts.joined(separator: "、")
        case let .object(dict):
            if normalizedType == "date_range" || dict["start"] != nil {
                let start = ResilientDecode.nonBlank(dict["start"]?.stringValue)
                let end = ResilientDecode.nonBlank(dict["end"]?.stringValue)
                if let start, let end, end != start { return "\(start) ~ \(end)" }
                if let single = start ?? end { return single }
            }
            let keys: [String] = switch normalizedType {
            case "member": ["display_name", "name", "username", "email", "label", "id"]
            case "relation": ["label", "title", "name", "display_name", "id"]
            default: ["display_name", "title", "name", "label", "username", "email", "value", "id"]
            }
            for key in keys {
                if let display = ResilientDecode.nonBlank(dict[key]?.stringValue) { return display }
            }
            return dict.isEmpty ? "—" : "\(dict.count) 项"
        }
    }
}

/// Paginated query response matching Rust `QueryRecordsResponse` (`{ "records": [...], "total": Int }`).
public struct TableQueryResult: Sendable, Codable, Equatable, Hashable {
    public let records: [TableRecord]
    public let total: Int64
    public let truncated: Bool
    public let fields: [TableField]
    public let nextCursor: String?

    public var items: [TableRecord] { records }

    public init(
        records: [TableRecord] = [],
        total: Int64? = nil,
        truncated: Bool = false,
        fields: [TableField] = [],
        nextCursor: String? = nil
    ) {
        self.records = records
        self.total = total ?? Int64(records.count)
        self.truncated = truncated
        self.fields = fields
        self.nextCursor = nextCursor
    }

    public init(
        items: [TableRecord],
        total: Int64? = nil,
        truncated: Bool = false,
        fields: [TableField] = [],
        nextCursor: String? = nil
    ) {
        self.init(records: items, total: total, truncated: truncated, fields: fields, nextCursor: nextCursor)
    }

    enum CodingKeys: String, CodingKey {
        case records, items, total, truncated, fields
        case nextCursor = "next_cursor"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if container.contains(.records) {
            records = try container.decodeIfPresent([TableRecord].self, forKey: .records) ?? []
        } else {
            records = try container.decodeIfPresent([TableRecord].self, forKey: .items) ?? []
        }
        total = try container.decodeIfPresent(Int64.self, forKey: .total) ?? Int64(records.count)
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        fields = try container.decodeIfPresent([TableField].self, forKey: .fields) ?? []
        nextCursor = try container.decodeIfPresent(String.self, forKey: .nextCursor)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(records, forKey: .records)
        try container.encode(total, forKey: .total)
        if truncated { try container.encode(truncated, forKey: .truncated) }
        if !fields.isEmpty { try container.encode(fields, forKey: .fields) }
        try container.encodeIfPresent(nextCursor, forKey: .nextCursor)
    }
}

public struct CreateTableRecordRequest: Sendable, Codable, Equatable, Hashable {
    public let data: [String: AnyJSONValue]
    public let bodyMarkdown: String?

    public init(data: [String: AnyJSONValue], bodyMarkdown: String? = nil) {
        self.data = data
        self.bodyMarkdown = bodyMarkdown
    }

    enum CodingKeys: String, CodingKey {
        case data
        case bodyMarkdown = "body_markdown"
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(data, forKey: .data)
        try container.encodeIfPresent(bodyMarkdown, forKey: .bodyMarkdown)
    }
}

public struct UpdateTableRecordRequest: Sendable, Codable, Equatable, Hashable {
    public let data: [String: AnyJSONValue]
    public let bodyMarkdown: String?
    public let expectedVersion: Int?

    public var expectedDataVersion: Int? { expectedVersion }

    public init(data: [String: AnyJSONValue], bodyMarkdown: String? = nil, expectedVersion: Int? = nil) {
        self.data = data
        self.bodyMarkdown = bodyMarkdown
        self.expectedVersion = expectedVersion
    }

    public init(data: [String: AnyJSONValue], expectedDataVersion: Int?) {
        self.init(data: data, bodyMarkdown: nil, expectedVersion: expectedDataVersion)
    }

    enum CodingKeys: String, CodingKey {
        case data
        case bodyMarkdown = "body_markdown"
        case expectedVersion = "expected_version"
        case expectedDataVersion = "expected_data_version"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        data = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .data) ?? [:]
        bodyMarkdown = try container.decodeIfPresent(String.self, forKey: .bodyMarkdown)
        expectedVersion = try container.decodeIfPresent(Int.self, forKey: .expectedVersion)
            ?? container.decodeIfPresent(Int.self, forKey: .expectedDataVersion)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(data, forKey: .data)
        try container.encodeIfPresent(bodyMarkdown, forKey: .bodyMarkdown)
        try container.encodeIfPresent(expectedVersion, forKey: .expectedVersion)
    }
}
