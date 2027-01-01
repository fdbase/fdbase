import FDBCore
import Foundation

// MARK: - Static Draft, Coercion & PATCH Sanitization Helpers

public extension TablesViewModel {
    private static let draftDateOnlyFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone.current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    private static let draftDateTimeFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    static func formatDraftDate(_ date: Date, includeTime: Bool) -> String {
        includeTime ? draftDateTimeFormatter.string(from: date) : draftDateOnlyFormatter.string(from: date)
    }

    static func parseDraftDate(_ raw: String?) -> Date? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if let parsed = HumanFormat.parseISO8601(trimmed) { return parsed }
        return draftDateOnlyFormatter.date(from: trimmed)
    }

    static func isTruthyCheckbox(_ raw: String?) -> Bool {
        let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "true" || lower == "1" || lower == "是" || lower == "yes"
    }

    static func multiSelectValues(from raw: String?) -> [String] {
        (raw ?? "")
            .split(whereSeparator: { $0 == "," || $0 == "、" || $0 == "，" })
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    static func toggleMultiSelectChoice(_ choice: String, in raw: String?) -> String {
        var current = multiSelectValues(from: raw)
        if let idx = current.firstIndex(of: choice) {
            current.remove(at: idx)
        } else {
            current.append(choice)
        }
        return current.joined(separator: ", ")
    }

    /// Strips all read-only / system / computed / button keys and undeclared keys so PATCH never fails with 400.
    static func sanitizeWritablePayload(
        _ payload: [String: AnyJSONValue],
        fields: [TableField]
    ) -> [String: AnyJSONValue] {
        let byKey = Dictionary(uniqueKeysWithValues: fields.map { ($0.fieldKey, $0) })
        var cleaned: [String: AnyJSONValue] = [:]
        for (key, value) in payload {
            guard let field = byKey[key], !field.isReadOnly else { continue }
            cleaned[key] = value
        }
        return cleaned
    }

    static func draftValues(for field: TableField, from record: TableRecord) -> (primary: String, endDate: String?) {
        guard let val = record.value(for: field.fieldKey) else { return ("", nil) }
        switch field.strongFieldType {
        case .dateRange:
            if case let .object(dict) = val {
                return (
                    ResilientDecode.nonBlank(dict["start"]?.stringValue) ?? "",
                    ResilientDecode.nonBlank(dict["end"]?.stringValue)
                )
            }
            return (val.displayString, nil)
        case .boolean:
            if case let .bool(flag) = val { return (flag ? "true" : "false", nil) }
            return (isTruthyCheckbox(val.displayString) ? "true" : "false", nil)
        case .multiSelect:
            if case let .array(items) = val {
                return (items.compactMap { ResilientDecode.nonBlank($0.stringValue) }.joined(separator: ", "), nil)
            }
            return (val.displayString, nil)
        case .member, .relation, .biRelation, .group:
            return (extractIdentifierDraft(from: val), nil)
        case .location:
            if let loc = record.locationValue(for: field.fieldKey) {
                if let lat = loc.lat, let lng = loc.lng {
                    return ("\(loc.address) | \(lat), \(lng)", nil)
                }
                return (loc.address, nil)
            }
            return (val.displayString, nil)
        case .attachment:
            let items = record.attachments(for: field.fieldKey)
            if !items.isEmpty {
                let encoded = items.map { "\($0.name)|\($0.url)" }.joined(separator: "\n")
                return (encoded, nil)
            }
            return ("", nil)
        default:
            return (val.displayString, nil)
        }
    }

    private static func extractIdentifierDraft(from value: AnyJSONValue) -> String {
        switch value {
        case let .string(text): return text
        case let .object(dict):
            return ResilientDecode.nonBlank(dict["id"]?.stringValue)
                ?? ResilientDecode.nonBlank(dict["label"]?.stringValue)
                ?? ResilientDecode.nonBlank(dict["name"]?.stringValue) ?? ""
        case let .array(items):
            return items.compactMap { ResilientDecode.nonBlank(extractIdentifierDraft(from: $0)) }.joined(separator: ", ")
        default: return value.displayString
        }
    }

    static func parseAttachmentsDraft(_ raw: String) -> [TableAttachmentItem] {
        raw.split(whereSeparator: \.isNewline).compactMap { line -> TableAttachmentItem? in
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            if let sep = trimmed.firstIndex(of: "|") {
                let name = String(trimmed[..<sep]).trimmingCharacters(in: .whitespacesAndNewlines)
                let url = String(trimmed[trimmed.index(after: sep)...]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !url.isEmpty else { return nil }
                return TableAttachmentItem(name: name.isEmpty ? "附件" : name, url: url)
            }
            if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") || trimmed.hasPrefix("/api/v1/") {
                let name = URL(string: trimmed)?.lastPathComponent ?? "附件"
                return TableAttachmentItem(name: name.isEmpty ? "附件" : name, url: trimmed)
            }
            return nil
        }
    }

    static func parseLocationDraft(_ raw: String) -> AnyJSONValue {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let pipeIdx = trimmed.firstIndex(of: "|") {
            let address = String(trimmed[..<pipeIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            let coords = String(trimmed[trimmed.index(after: pipeIdx)...])
                .split(separator: ",")
                .compactMap { Double($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            if !address.isEmpty, coords.count == 2 {
                return TableLocationValue(address: address, lat: coords[0], lng: coords[1]).jsonValue
            }
        }
        return .object(["address": .string(trimmed)])
    }

    static func coerceDraftValue(_ raw: String, field: TableField, endDate: String? = nil) -> AnyJSONValue {
        switch field.strongFieldType {
        case .dateRange:
            var dict: [String: AnyJSONValue] = ["start": .string(raw)]
            if let end = ResilientDecode.nonBlank(endDate) { dict["end"] = .string(end) }
            return .object(dict)
        case .member, .relation, .biRelation, .group:
            let parts = multiSelectValues(from: raw)
            if !field.allowsMultipleValues || parts.count <= 1 { return .string(parts.first ?? raw) }
            return .array(parts.map { .string($0) })
        case .rating:
            let clamped = min(max(Int64(Double(raw)?.rounded() ?? 0), 0), Int64(field.ratingMax))
            return .int(clamped)
        case .progress, .currency, .number:
            if let intVal = Int64(raw) { return .int(intVal) }
            if let doubleVal = Double(raw) { return .double(doubleVal) }
            return .string(raw)
        case .location:
            return parseLocationDraft(raw)
        case .attachment:
            let items = parseAttachmentsDraft(raw)
            return .array(items.map(\.jsonValue))
        default:
            return coerceDraftValue(raw, fieldType: field.semanticType)
        }
    }

    static func coerceDraftValue(_ raw: String, fieldType: String) -> AnyJSONValue {
        switch fieldType.lowercased() {
        case "number", "currency", "progress", "percent", "int", "integer", "float", "double", "decimal":
            if let intVal = Int64(raw) { return .int(intVal) }
            if let doubleVal = Double(raw) { return .double(doubleVal) }
            return .string(raw)
        case "rating":
            if let intVal = Int64(raw) { return .int(intVal) }
            return .int(0)
        case "checkbox", "bool", "boolean":
            return .bool(isTruthyCheckbox(raw))
        case "multi_select":
            return .array(multiSelectValues(from: raw).map { .string($0) })
        case "date_range":
            return .object(["start": .string(raw)])
        default:
            return .string(raw)
        }
    }
}
