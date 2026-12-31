import Foundation

/// Recursive, strictly immutable JSON value used across dynamic wire payloads
/// (Huma 422 `value`, Tone IR `props`/`items`/`rows`, approval `context_summary`/`payload`).
public enum AnyJSONValue: Sendable, Codable, Equatable, Hashable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([AnyJSONValue])
    case object([String: AnyJSONValue])

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
            return
        }
        // Decode Bool before numeric types so JSON booleans are never coerced to 0/1.
        if let boolValue = try? container.decode(Bool.self) {
            self = .bool(boolValue)
            return
        }
        if let intValue = try? container.decode(Int64.self) {
            self = .int(intValue)
            return
        }
        if let doubleValue = try? container.decode(Double.self) {
            self = .double(doubleValue)
            return
        }
        if let stringValue = try? container.decode(String.self) {
            self = .string(stringValue)
            return
        }
        if let arrayValue = try? container.decode([AnyJSONValue].self) {
            self = .array(arrayValue)
            return
        }
        if let objectValue = try? container.decode([String: AnyJSONValue].self) {
            self = .object(objectValue)
            return
        }
        throw DecodingError.dataCorruptedError(
            in: container,
            debugDescription: "Unsupported JSON value"
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case let .bool(value):
            try container.encode(value)
        case let .int(value):
            try container.encode(value)
        case let .double(value):
            try container.encode(value)
        case let .string(value):
            try container.encode(value)
        case let .array(values):
            try container.encode(values)
        case let .object(dict):
            try container.encode(dict)
        }
    }

    public var stringValue: String? {
        if case let .string(value) = self { return value }
        return nil
    }

    public var boolValue: Bool? {
        if case let .bool(value) = self { return value }
        return nil
    }

    public var intValue: Int64? {
        switch self {
        case let .int(value):
            return value
        case let .double(value) where value.rounded() == value && value >= Double(Int64.min) && value <= Double(Int64.max):
            return Int64(value)
        default:
            return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case let .double(value):
            return value
        case let .int(value):
            return Double(value)
        default:
            return nil
        }
    }

    public var arrayValue: [AnyJSONValue]? {
        if case let .array(values) = self { return values }
        return nil
    }

    public var objectValue: [String: AnyJSONValue]? {
        if case let .object(dict) = self { return dict }
        return nil
    }

    /// Non-throwing string representation suitable for structured display or key-value flattening.
    public var displayString: String {
        switch self {
        case .null:
            return ""
        case let .bool(value):
            return value ? "true" : "false"
        case let .int(value):
            return String(value)
        case let .double(value):
            return String(value)
        case let .string(value):
            return value
        case .array, .object:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            if let data = try? encoder.encode(self),
               let text = String(data: data, encoding: .utf8) {
                return text
            }
            return ""
        }
    }
}

/// Shared decoding & string-normalization helper for resilient wire DTOs and features.
public enum ResilientDecode: Sendable {
    static func stringOrInt<K: CodingKey>(
        from container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> String? {
        if let str = try? container.decodeIfPresent(String.self, forKey: key) {
            return str
        }
        if let intVal = try? container.decodeIfPresent(Int64.self, forKey: key) {
            return String(intVal)
        }
        return nil
    }

    public static func nonBlank(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    static func firstNonBlank<K: CodingKey>(
        from container: KeyedDecodingContainer<K>,
        keys: [K]
    ) throws -> String? {
        for key in keys {
            if let value = nonBlank(try container.decodeIfPresent(String.self, forKey: key)) {
                return value
            }
        }
        return nil
    }
}
