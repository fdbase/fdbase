import Foundation

// MARK: - Strong Field Types (31 Feishu Bitable Parity)

/// Unified field kind covering base PG17 storage types and full Feishu Bitable strong field types.
public enum StrongFieldType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    // Existing 13
    case text
    case number
    case boolean
    case date
    case select
    case multiSelect = "multi_select"
    case url
    case email
    case dateRange = "date_range"
    case member
    case relation
    case rollup
    case formula
    // New 18 Feishu parity types
    case currency
    case progress
    case rating
    case phone
    case barcode
    case location
    case attachment
    case stage
    case group
    case biRelation = "bi_relation"
    case lookup
    case createdTime = "created_time"
    case updatedTime = "updated_time"
    case createdBy = "created_by"
    case updatedBy = "updated_by"
    case autoNumber = "auto_number"
    case button
    case aiField = "ai_field"

    /// Read-only / computed / system / action fields stripped from record PATCH writes.
    public var isReadOnly: Bool {
        switch self {
        case .rollup, .formula, .lookup, .createdTime, .updatedTime,
             .createdBy, .updatedBy, .autoNumber, .button:
            return true
        default:
            return false
        }
    }

    public var isNumeric: Bool {
        switch self {
        case .number, .currency, .progress, .rating: return true
        default: return false
        }
    }

    /// Maps onto the backward-compatible PG17 storage `field_type`.
    public var storageFieldType: String {
        switch self {
        case .number, .currency, .progress, .rating: return "number"
        case .boolean: return "boolean"
        case .date, .dateRange, .createdTime, .updatedTime: return "date"
        case .select, .stage: return "select"
        case .multiSelect: return "multi_select"
        case .url: return "url"
        case .email: return "email"
        default: return "text"
        }
    }

    /// Human-readable Chinese label for field pickers and inspectors.
    public var displayName: String {
        switch self {
        case .text: return "文本"
        case .number: return "数字"
        case .boolean: return "复选框"
        case .date: return "日期"
        case .select: return "单选"
        case .multiSelect: return "多选"
        case .url: return "超链接"
        case .email: return "邮箱"
        case .dateRange: return "日期区间"
        case .member: return "成员"
        case .relation: return "单向关联"
        case .rollup: return "汇总"
        case .formula: return "公式"
        case .currency: return "货币"
        case .progress: return "进度"
        case .rating: return "评分"
        case .phone: return "电话"
        case .barcode: return "条码"
        case .location: return "地理位置"
        case .attachment: return "附件"
        case .stage: return "流程阶段"
        case .group: return "群组"
        case .biRelation: return "双向关联"
        case .lookup: return "查找引用"
        case .createdTime: return "创建时间"
        case .updatedTime: return "更新时间"
        case .createdBy: return "创建人"
        case .updatedBy: return "修改人"
        case .autoNumber: return "自动编号"
        case .button: return "按钮"
        case .aiField: return "AI 字段"
        }
    }

    public var systemImage: String {
        switch self {
        case .text: return "textformat"
        case .number: return "number"
        case .boolean: return "checkmark.square"
        case .date: return "calendar"
        case .select: return "list.bullet.circle"
        case .multiSelect: return "checklist"
        case .url: return "link"
        case .email: return "envelope"
        case .dateRange: return "calendar.badge.clock"
        case .member: return "person"
        case .relation: return "arrow.up.right.square"
        case .rollup: return "sum"
        case .formula: return "function"
        case .currency: return "yensign.circle"
        case .progress: return "chart.bar.xaxis"
        case .rating: return "star"
        case .phone: return "phone"
        case .barcode: return "barcode"
        case .location: return "mappin.and.ellipse"
        case .attachment: return "paperclip"
        case .stage: return "flag"
        case .group: return "person.2"
        case .biRelation: return "arrow.left.arrow.right.square"
        case .lookup: return "magnifyingglass.circle"
        case .createdTime, .updatedTime: return "clock"
        case .createdBy, .updatedBy: return "person.crop.circle"
        case .autoNumber: return "number.square"
        case .button: return "hand.tap"
        case .aiField: return "sparkles"
        }
    }

    public static func fromRawAlias(_ raw: String) -> StrongFieldType? {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let exact = StrongFieldType(rawValue: normalized) { return exact }
        switch normalized {
        case "checkbox", "bool": return .boolean
        case "single_select": return .select
        case "int", "integer", "float", "double", "decimal", "percent": return .number
        case "datetime", "timestamp": return .date
        case "long_text": return .text
        default: return nil
        }
    }
}

// MARK: - Table View Kind (7 Views)

/// Visual presentation mode for a structured table view matching Rust `TableViewKind`.
public enum TableViewKind: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case grid
    case kanban
    case calendar
    case gallery
    case gantt
    case form
    case dashboard

    public var title: String {
        switch self {
        case .grid: return "表格"
        case .kanban: return "看板"
        case .calendar: return "日历"
        case .gallery: return "画册"
        case .gantt: return "甘特图"
        case .form: return "表单"
        case .dashboard: return "仪表盘"
        }
    }

    public var systemImage: String {
        switch self {
        case .grid: return "tablecells"
        case .kanban: return "rectangle.split.3x1"
        case .calendar: return "calendar"
        case .gallery: return "square.grid.2x2"
        case .gantt: return "chart.bar.xaxis"
        case .form: return "list.clipboard"
        case .dashboard: return "chart.pie"
        }
    }
}
