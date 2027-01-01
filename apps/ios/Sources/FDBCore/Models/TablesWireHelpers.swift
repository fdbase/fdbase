import Foundation

// MARK: - Multi-Dimensional Tables Wire Helpers & Query/Mutation DTOs

/// Select / multi-select / stage option metadata matching Rust `SelectOption` (`{ label, color? }`).
public struct TableSelectOption: Sendable, Codable, Equatable, Hashable {
    public let label: String
    public let color: String?

    public init(label: String, color: String? = nil) {
        self.label = label
        self.color = color
    }
}

/// Structured attachment item inside `attachment` cells (`{ file_id?, name, url, mime_type?, size? }`).
public struct TableAttachmentItem: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { fileID ?? "\(name)|\(url)" }
    public let fileID: String?
    public let name: String
    public let url: String
    public let mimeType: String?
    public let size: Int64?

    public init(
        fileID: String? = nil,
        name: String,
        url: String,
        mimeType: String? = nil,
        size: Int64? = nil
    ) {
        self.fileID = fileID
        self.name = name
        self.url = url
        self.mimeType = mimeType
        self.size = size
    }

    enum CodingKeys: String, CodingKey {
        case fileID = "file_id"
        case name, url
        case mimeType = "mime_type"
        case size
    }

    public var isImage: Bool {
        if let mime = mimeType?.lowercased(), mime.hasPrefix("image/") { return true }
        let lowerURL = url.lowercased().split(separator: "?").first.map(String.init) ?? url.lowercased()
        let lowerName = name.lowercased()
        return [".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".bmp"].contains { ext in
            lowerURL.hasSuffix(ext) || lowerName.hasSuffix(ext)
        }
    }

    public var jsonValue: AnyJSONValue {
        var obj: [String: AnyJSONValue] = ["name": .string(name), "url": .string(url)]
        if let fileID = ResilientDecode.nonBlank(fileID) { obj["file_id"] = .string(fileID) }
        if let mimeType = ResilientDecode.nonBlank(mimeType) { obj["mime_type"] = .string(mimeType) }
        if let size { obj["size"] = .int(size) }
        return .object(obj)
    }

    public static func fromJSON(_ value: AnyJSONValue) -> TableAttachmentItem? {
        guard case let .object(dict) = value,
              let name = ResilientDecode.nonBlank(dict["name"]?.stringValue),
              let url = ResilientDecode.nonBlank(dict["url"]?.stringValue) else { return nil }
        return TableAttachmentItem(
            fileID: ResilientDecode.nonBlank(dict["file_id"]?.stringValue),
            name: name,
            url: url,
            mimeType: ResilientDecode.nonBlank(dict["mime_type"]?.stringValue),
            size: dict["size"]?.intValue
        )
    }
}

/// Structured location value inside `location` cells (`{ address, name?, lat?, lng? }`).
public struct TableLocationValue: Sendable, Codable, Equatable, Hashable {
    public let address: String
    public let name: String?
    public let lat: Double?
    public let lng: Double?

    public init(address: String, name: String? = nil, lat: Double? = nil, lng: Double? = nil) {
        self.address = address
        self.name = name
        self.lat = lat
        self.lng = lng
    }

    public var jsonValue: AnyJSONValue {
        var obj: [String: AnyJSONValue] = ["address": .string(address)]
        if let name = ResilientDecode.nonBlank(name) { obj["name"] = .string(name) }
        if let lat { obj["lat"] = .double(lat) }
        if let lng { obj["lng"] = .double(lng) }
        return .object(obj)
    }
}

public extension TableField {
    /// Resolves the canonical 31-variant `StrongFieldType` from `options_json` + `field_type`.
    var strongFieldType: StrongFieldType {
        if let raw = ResilientDecode.nonBlank(options["semantic_type"]?.stringValue ?? options["kind"]?.stringValue),
           let parsed = StrongFieldType.fromRawAlias(raw) {
            return parsed
        }
        if options["expression"] != nil { return .formula }
        if options["relation_field"] != nil && options["agg"] != nil { return .rollup }
        if options["relation_field"] != nil && options["target_field"] != nil { return .lookup }
        if options["target_table_id"] != nil || options["relation_target"] != nil {
            return options["reverse_field_key"] != nil ? .biRelation : .relation
        }
        return StrongFieldType.fromRawAlias(type) ?? .text
    }

    /// Resolves canonical semantic type string (`snake_case`).
    var semanticType: String { strongFieldType.rawValue }

    var dateRangeIncludesTime: Bool { options["include_time"]?.boolValue ?? false }
    var allowsMultipleValues: Bool { options["multiple"]?.boolValue ?? true }

    /// Returns whether the column is read-only / system / computed / button (stripped from PATCH).
    var isReadOnly: Bool { strongFieldType.isReadOnly }
    var isComputedOrReadOnly: Bool { strongFieldType.isReadOnly }

    var currencySymbol: String {
        if let sym = ResilientDecode.nonBlank(options["symbol"]?.stringValue ?? options["currency_symbol"]?.stringValue) {
            return sym
        }
        switch (options["currency_code"]?.stringValue ?? "CNY").uppercased() {
        case "USD": return "$"
        case "EUR": return "€"
        case "GBP": return "£"
        case "JPY", "CNY", "RMB": return "¥"
        case let other: return "\(other) "
        }
    }

    var currencyPrecision: Int {
        let raw = Int(options["precision"]?.intValue ?? 2)
        return min(max(raw, 0), 8)
    }

    var progressMin: Double { options["min"]?.doubleValue ?? 0 }
    var progressMax: Double { max(options["max"]?.doubleValue ?? 100, progressMin + 1) }

    var ratingMax: Int {
        let raw = Int(options["max"]?.intValue ?? 5)
        return min(max(raw, 1), 10)
    }

    var ratingIcon: String {
        let raw = (options["icon"]?.stringValue ?? "star").lowercased()
        switch raw {
        case "heart": return "heart"
        case "flame", "fire": return "flame"
        default: return "star"
        }
    }

    var buttonLabel: String {
        ResilientDecode.nonBlank(options["label"]?.stringValue) ?? (name.isEmpty ? "执行" : name)
    }

    var buttonActionType: String {
        ResilientDecode.nonBlank(options["action_type"]?.stringValue) ?? "open_url"
    }

    var aiFieldPrompt: String {
        ResilientDecode.nonBlank(options["prompt"]?.stringValue) ?? ""
    }

    /// Extracts select/stage options from `options` (`[{label, color}]` or `string[]`) or legacy `choices`.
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
        if !primary.isEmpty { return primary }
        let stages = parse(options["stages"])
        if !stages.isEmpty { return stages }
        return parse(options["choices"])
    }

    var selectChoices: [String] { selectOptions.map(\.label) }
}

public extension TableRecord {
    /// Resolves a field value checking `data` first and falling back to server-derived `computed`.
    func value(for fieldKey: String) -> AnyJSONValue? {
        if let raw = data[fieldKey], raw != .null { return raw }
        if let comp = computed[fieldKey], comp != .null { return comp }
        return nil
    }

    func attachments(for fieldKey: String) -> [TableAttachmentItem] {
        guard case let .array(items) = value(for: fieldKey) else { return [] }
        return items.compactMap { TableAttachmentItem.fromJSON($0) }
    }

    func locationValue(for fieldKey: String) -> TableLocationValue? {
        guard let val = value(for: fieldKey) else { return nil }
        switch val {
        case let .string(addr):
            guard let clean = ResilientDecode.nonBlank(addr) else { return nil }
            return TableLocationValue(address: clean)
        case let .object(dict):
            guard let addr = ResilientDecode.nonBlank(dict["address"]?.stringValue ?? dict["name"]?.stringValue) else {
                return nil
            }
            return TableLocationValue(
                address: addr,
                name: ResilientDecode.nonBlank(dict["name"]?.stringValue),
                lat: dict["lat"]?.doubleValue,
                lng: dict["lng"]?.doubleValue
            )
        default:
            return nil
        }
    }

    /// Resolves cover image URL for Gallery view: explicit `coverFieldKey` first, falling back to first image attachment URL.
    func firstImageAttachmentURL(fields: [TableField], coverFieldKey: String?) -> URL? {
        if let key = ResilientDecode.nonBlank(coverFieldKey) {
            if let field = fields.first(where: { $0.fieldKey == key }), field.strongFieldType == .attachment {
                if let img = attachments(for: key).first(where: \.isImage), let parsed = URL(string: img.url) {
                    return parsed
                }
            } else if let raw = ResilientDecode.nonBlank(value(for: key)?.stringValue), let parsed = URL(string: raw) {
                return parsed
            }
        }
        for field in fields where field.strongFieldType == .attachment {
            if let img = attachments(for: field.fieldKey).first(where: \.isImage), let parsed = URL(string: img.url) {
                return parsed
            }
        }
        return nil
    }

    func effectiveAutoNumber(for field: TableField) -> String {
        if let existing = ResilientDecode.nonBlank(value(for: field.fieldKey)?.stringValue) {
            return existing
        }
        let seq = Int64(rowSeq ?? 0) > 0 ? Int64(rowSeq ?? 0) : autoNumber
        guard seq > 0 else { return "—" }
        let prefix = field.options["prefix"]?.stringValue ?? ""
        let suffix = field.options["suffix"]?.stringValue ?? ""
        let digits = min(max(Int(field.options["digits"]?.intValue ?? 0), 0), 12)
        if digits > 0 {
            let padded = String(format: "%0\(digits)lld", seq)
            return "\(prefix)\(padded)\(suffix)"
        }
        return prefix.isEmpty && suffix.isEmpty ? "#\(seq)" : "\(prefix)\(seq)\(suffix)"
    }

    /// Formats a field cell value cleanly across all 31 strong field types.
    func formattedValue(for field: TableField) -> String {
        switch field.strongFieldType {
        case .autoNumber:
            return effectiveAutoNumber(for: field)
        case .createdTime:
            if let raw = ResilientDecode.nonBlank(value(for: field.fieldKey)?.stringValue ?? createdAt) {
                return Self.compactTimestamp(raw)
            }
            return "—"
        case .updatedTime:
            if let raw = ResilientDecode.nonBlank(value(for: field.fieldKey)?.stringValue ?? updatedAt) {
                return Self.compactTimestamp(raw)
            }
            return "—"
        case .createdBy:
            if let val = value(for: field.fieldKey) {
                return Self.formatJSONValue(val, fieldType: "member")
            }
            return ResilientDecode.nonBlank(createdBy) ?? "—"
        case .updatedBy:
            if let val = value(for: field.fieldKey) {
                return Self.formatJSONValue(val, fieldType: "member")
            }
            return ResilientDecode.nonBlank(updatedBy) ?? "—"
        case .currency:
            guard let num = value(for: field.fieldKey)?.doubleValue else { return "—" }
            return String(format: "%@%.\(field.currencyPrecision)f", field.currencySymbol, num)
        case .progress:
            guard let num = value(for: field.fieldKey)?.doubleValue else { return "—" }
            let pct = ((num - field.progressMin) / (field.progressMax - field.progressMin)) * 100.0
            let clamped = min(max(pct, 0), 100)
            return String(format: "%.0f%%", clamped)
        case .rating:
            guard let num = value(for: field.fieldKey)?.intValue ?? value(for: field.fieldKey)?.doubleValue.map({ Int64($0.rounded()) }) else {
                return "—"
            }
            return "\(num)/\(field.ratingMax)"
        case .attachment:
            let items = attachments(for: field.fieldKey)
            guard !items.isEmpty else { return "—" }
            return items.count == 1 ? items[0].name : "\(items[0].name) 等 \(items.count) 项"
        case .location:
            return locationValue(for: field.fieldKey)?.address ?? "—"
        case .button:
            return field.buttonLabel
        default:
            guard let val = value(for: field.fieldKey) else { return "—" }
            return Self.formatJSONValue(val, fieldType: field.semanticType)
        }
    }

    private static func compactTimestamp(_ iso: String) -> String {
        if iso.count >= 16, iso.contains("T") {
            return String(iso.prefix(16)).replacingOccurrences(of: "T", with: " ")
        }
        return iso
    }

    static func formatJSONValue(_ value: AnyJSONValue, fieldType: String = "text") -> String {
        let normalizedType = fieldType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch value {
        case .null: return "—"
        case let .bool(flag): return flag ? "是" : "否"
        case let .int(num): return normalizedType == "percent" ? "\(num)%" : "\(num)"
        case let .double(num):
            if normalizedType == "percent" { return String(format: "%.1f%%", num) }
            if num.rounded() == num && abs(num) < 1_000_000_000 { return "\(Int64(num))" }
            return String(format: "%.2f", num)
        case let .string(text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return "—" }
            if (normalizedType == "relation" || normalizedType == "bi_relation" || trimmed.contains("|fdb://")),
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
            if normalizedType == "location", let addr = ResilientDecode.nonBlank(dict["address"]?.stringValue) {
                return addr
            }
            let keys: [String] = switch normalizedType {
            case "member", "group": ["display_name", "name", "username", "email", "label", "id"]
            case "relation", "bi_relation": ["label", "title", "name", "display_name", "id"]
            default: ["display_name", "title", "name", "label", "address", "username", "email", "value", "id"]
            }
            for key in keys {
                if let display = ResilientDecode.nonBlank(dict[key]?.stringValue) { return display }
            }
            return dict.isEmpty ? "—" : "\(dict.count) 项"
        }
    }
}

/// Paginated query response matching Rust `QueryRecordsResponse`.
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
    public let parentRecordID: String?

    public init(data: [String: AnyJSONValue], bodyMarkdown: String? = nil, parentRecordID: String? = nil) {
        self.data = data
        self.bodyMarkdown = bodyMarkdown
        self.parentRecordID = parentRecordID
    }

    enum CodingKeys: String, CodingKey {
        case data
        case bodyMarkdown = "body_markdown"
        case parentRecordID = "parent_record_id"
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(data, forKey: .data)
        try container.encodeIfPresent(bodyMarkdown, forKey: .bodyMarkdown)
        try container.encodeIfPresent(parentRecordID, forKey: .parentRecordID)
    }
}

public struct UpdateTableRecordRequest: Sendable, Codable, Equatable, Hashable {
    public let data: [String: AnyJSONValue]
    public let bodyMarkdown: String?
    public let expectedVersion: Int?
    public let parentRecordID: String?
    public let clearParent: Bool?

    public var expectedDataVersion: Int? { expectedVersion }

    public init(
        data: [String: AnyJSONValue],
        bodyMarkdown: String? = nil,
        expectedVersion: Int? = nil,
        parentRecordID: String? = nil,
        clearParent: Bool? = nil
    ) {
        self.data = data
        self.bodyMarkdown = bodyMarkdown
        self.expectedVersion = expectedVersion
        self.parentRecordID = parentRecordID
        self.clearParent = clearParent
    }

    public init(data: [String: AnyJSONValue], expectedDataVersion: Int?) {
        self.init(data: data, bodyMarkdown: nil, expectedVersion: expectedDataVersion)
    }

    enum CodingKeys: String, CodingKey {
        case data
        case bodyMarkdown = "body_markdown"
        case expectedVersion = "expected_version"
        case expectedDataVersion = "expected_data_version"
        case parentRecordID = "parent_record_id"
        case clearParent = "clear_parent"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        data = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .data) ?? [:]
        bodyMarkdown = try container.decodeIfPresent(String.self, forKey: .bodyMarkdown)
        expectedVersion = try container.decodeIfPresent(Int.self, forKey: .expectedVersion)
            ?? container.decodeIfPresent(Int.self, forKey: .expectedDataVersion)
        parentRecordID = try container.decodeIfPresent(String.self, forKey: .parentRecordID)
        clearParent = try container.decodeIfPresent(Bool.self, forKey: .clearParent)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(data, forKey: .data)
        try container.encodeIfPresent(bodyMarkdown, forKey: .bodyMarkdown)
        try container.encodeIfPresent(expectedVersion, forKey: .expectedVersion)
        try container.encodeIfPresent(parentRecordID, forKey: .parentRecordID)
        try container.encodeIfPresent(clearParent, forKey: .clearParent)
    }
}

/// Request payload for `POST /api/v1/tables/{id}/fields`.
public struct CreateTableFieldRequest: Sendable, Codable, Equatable, Hashable {
    public let key: String?
    public let name: String
    public let fieldType: String
    public let required: Bool?
    public let optionsJSON: [String: AnyJSONValue]?
    public let position: Int?
    public let widthPx: Int?

    public init(
        key: String? = nil,
        name: String,
        fieldType: String,
        required: Bool? = nil,
        optionsJSON: [String: AnyJSONValue]? = nil,
        position: Int? = nil,
        widthPx: Int? = nil
    ) {
        self.key = key
        self.name = name
        self.fieldType = fieldType
        self.required = required
        self.optionsJSON = optionsJSON
        self.position = position
        self.widthPx = widthPx
    }

    enum CodingKeys: String, CodingKey {
        case key, name
        case fieldType = "field_type"
        case required
        case optionsJSON = "options_json"
        case position
        case widthPx = "width_px"
    }
}
