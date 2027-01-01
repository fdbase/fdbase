import Foundation

// MARK: - Button Action, AI Auto-Fill, BI Aggregation & View Config DTOs

/// Request payload for `POST /api/v1/tables/{id}/records/{record_id}/button/{field_key}`.
public struct TriggerTableButtonRequest: Sendable, Codable, Equatable, Hashable {
    public let params: AnyJSONValue?

    public init(params: AnyJSONValue? = nil) {
        self.params = params
    }
}

/// Response payload for `POST /api/v1/tables/{id}/records/{record_id}/button/{field_key}`.
public struct TriggerTableButtonResponse: Sendable, Codable, Equatable, Hashable {
    public let ok: Bool
    public let actionType: String
    public let resolvedURL: String?
    public let runID: String?
    public let statusCode: Int?
    public let record: TableRecord?
    public let message: String?

    public init(
        ok: Bool,
        actionType: String,
        resolvedURL: String? = nil,
        runID: String? = nil,
        statusCode: Int? = nil,
        record: TableRecord? = nil,
        message: String? = nil
    ) {
        self.ok = ok
        self.actionType = actionType
        self.resolvedURL = resolvedURL
        self.runID = runID
        self.statusCode = statusCode
        self.record = record
        self.message = message
    }

    enum CodingKeys: String, CodingKey {
        case ok
        case actionType = "action_type"
        case resolvedURL = "resolved_url"
        case runID = "run_id"
        case statusCode = "status_code"
        case record, message
    }
}

/// Response payload for `POST /api/v1/tables/{id}/records/{record_id}/ai-fill/{field_key}`.
public struct AiFillRecordResponse: Sendable, Codable, Equatable, Hashable {
    public let record: TableRecord
    public let fieldKey: String
    public let value: AnyJSONValue

    public init(record: TableRecord, fieldKey: String, value: AnyJSONValue) {
        self.record = record
        self.fieldKey = fieldKey
        self.value = value
    }

    enum CodingKeys: String, CodingKey {
        case record
        case fieldKey = "field_key"
        case value
    }
}

/// Request payload for `POST /api/v1/tables/{id}/ai-fill/{field_key}` (max 50 records).
public struct BatchAiFillRequest: Sendable, Codable, Equatable, Hashable {
    public let recordIDs: [String]

    public init(recordIDs: [String]) {
        self.recordIDs = recordIDs
    }

    enum CodingKeys: String, CodingKey {
        case recordIDs = "record_ids"
    }
}

public struct BatchAiFillFailure: Sendable, Codable, Equatable, Hashable {
    public let recordID: String
    public let error: String

    public init(recordID: String, error: String) {
        self.recordID = recordID
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case recordID = "record_id"
        case error
    }
}

/// Response payload for `POST /api/v1/tables/{id}/ai-fill/{field_key}`.
public struct BatchAiFillResponse: Sendable, Codable, Equatable, Hashable {
    public let fieldKey: String
    public let updated: [TableRecord]
    public let failed: [BatchAiFillFailure]

    public init(fieldKey: String, updated: [TableRecord] = [], failed: [BatchAiFillFailure] = []) {
        self.fieldKey = fieldKey
        self.updated = updated
        self.failed = failed
    }

    enum CodingKeys: String, CodingKey {
        case fieldKey = "field_key"
        case updated, failed
    }
}

// MARK: - BI Aggregation (/api/v1/tables/{id}/aggregate)

public enum TableAggregateMode: String, Sendable, Codable, Equatable, Hashable {
    case grouped
    case wordcloud
    case scatter
}

public enum TableAggregateFilterOp: String, Sendable, Codable, Equatable, Hashable {
    case eq, neq, gt, gte, lt, lte, contains
}

public struct TableAggregateFilter: Sendable, Codable, Equatable, Hashable {
    public let field: String
    public let op: TableAggregateFilterOp
    public let value: AnyJSONValue

    public init(field: String, op: TableAggregateFilterOp, value: AnyJSONValue) {
        self.field = field
        self.op = op
        self.value = value
    }
}

public enum TableAggregateTimeBucket: String, Sendable, Codable, Equatable, Hashable {
    case day, week, month
}

public struct TableAggregateGroupBy: Sendable, Codable, Equatable, Hashable {
    public let field: String
    public let timeBucket: TableAggregateTimeBucket?

    public init(field: String, timeBucket: TableAggregateTimeBucket? = nil) {
        self.field = field
        self.timeBucket = timeBucket
    }

    enum CodingKeys: String, CodingKey {
        case field
        case timeBucket = "time_bucket"
    }
}

public enum TableAggregateMetricOp: String, Sendable, Codable, Equatable, Hashable {
    case count, sum, avg, min, max
}

public struct TableAggregateMetric: Sendable, Codable, Equatable, Hashable {
    public let alias: String
    public let op: TableAggregateMetricOp
    public let field: String?

    public init(alias: String, op: TableAggregateMetricOp, field: String? = nil) {
        self.alias = alias
        self.op = op
        self.field = field
    }
}

public enum TableAggregateSortDir: String, Sendable, Codable, Equatable, Hashable {
    case asc, desc
}

public struct TableAggregateSort: Sendable, Codable, Equatable, Hashable {
    public let by: String
    public let dir: TableAggregateSortDir?

    public init(by: String, dir: TableAggregateSortDir? = nil) {
        self.by = by
        self.dir = dir
    }
}

public struct TableAggregateRequest: Sendable, Codable, Equatable, Hashable {
    public let filters: [TableAggregateFilter]
    public let groupBy: TableAggregateGroupBy?
    public let metrics: [TableAggregateMetric]
    public let sort: TableAggregateSort?
    public let limit: Int?
    public let mode: TableAggregateMode?
    public let xField: String?
    public let yField: String?
    public let labelField: String?
    public let textField: String?

    public init(
        filters: [TableAggregateFilter] = [],
        groupBy: TableAggregateGroupBy? = nil,
        metrics: [TableAggregateMetric] = [],
        sort: TableAggregateSort? = nil,
        limit: Int? = nil,
        mode: TableAggregateMode? = nil,
        xField: String? = nil,
        yField: String? = nil,
        labelField: String? = nil,
        textField: String? = nil
    ) {
        self.filters = filters
        self.groupBy = groupBy
        self.metrics = metrics
        self.sort = sort
        self.limit = limit
        self.mode = mode
        self.xField = xField
        self.yField = yField
        self.labelField = labelField
        self.textField = textField
    }

    enum CodingKeys: String, CodingKey {
        case filters
        case groupBy = "group_by"
        case metrics, sort, limit, mode
        case xField = "x_field"
        case yField = "y_field"
        case labelField = "label_field"
        case textField = "text_field"
    }
}

public struct TableAggregateRow: Sendable, Codable, Equatable, Hashable {
    public let group: AnyJSONValue
    public let metrics: [String: AnyJSONValue]

    public init(group: AnyJSONValue, metrics: [String: AnyJSONValue]) {
        self.group = group
        self.metrics = metrics
    }
}

public struct TableAggregateScatterPoint: Sendable, Codable, Equatable, Hashable {
    public let x: Double
    public let y: Double
    public let label: String?

    public init(x: Double, y: Double, label: String? = nil) {
        self.x = x
        self.y = y
        self.label = label
    }
}

public struct TableAggregateWordFrequency: Sendable, Codable, Equatable, Hashable {
    public let word: String
    public let count: Int64

    public init(word: String, count: Int64) {
        self.word = word
        self.count = count
    }
}

public struct TableAggregateResponse: Sendable, Codable, Equatable, Hashable {
    public let tableID: String
    public let rows: [TableAggregateRow]
    public let totalGroups: Int64
    public let scatterPoints: [TableAggregateScatterPoint]?
    public let wordFrequencies: [TableAggregateWordFrequency]?

    public init(
        tableID: String = "",
        rows: [TableAggregateRow] = [],
        totalGroups: Int64 = 0,
        scatterPoints: [TableAggregateScatterPoint]? = nil,
        wordFrequencies: [TableAggregateWordFrequency]? = nil
    ) {
        self.tableID = tableID
        self.rows = rows
        self.totalGroups = totalGroups
        self.scatterPoints = scatterPoints
        self.wordFrequencies = wordFrequencies
    }

    enum CodingKeys: String, CodingKey {
        case tableID = "table_id"
        case rows
        case totalGroups = "total_groups"
        case scatterPoints = "scatter_points"
        case wordFrequencies = "word_frequencies"
    }
}

// MARK: - Form & Dashboard Config Parsers

public struct TableFormConfig: Sendable, Equatable, Hashable {
    public let title: String?
    public let description: String?
    public let visibleFieldKeys: [String]
    public let requiredFieldKeys: Set<String>
    public let submitLabel: String
    public let successMessage: String
    public let allowPublicSubmit: Bool

    public init(
        title: String? = nil,
        description: String? = nil,
        visibleFieldKeys: [String] = [],
        requiredFieldKeys: Set<String> = [],
        submitLabel: String = "提交",
        successMessage: String = "提交成功，感谢填写！",
        allowPublicSubmit: Bool = false
    ) {
        self.title = title
        self.description = description
        self.visibleFieldKeys = visibleFieldKeys
        self.requiredFieldKeys = requiredFieldKeys
        self.submitLabel = submitLabel
        self.successMessage = successMessage
        self.allowPublicSubmit = allowPublicSubmit
    }

    public static func parse(from json: AnyJSONValue?) -> TableFormConfig {
        guard case let .object(dict) = json else { return TableFormConfig() }
        let visible = (dict["visible_field_keys"]?.arrayValue ?? []).compactMap { ResilientDecode.nonBlank($0.stringValue) }
        let required = Set((dict["required_field_keys"]?.arrayValue ?? []).compactMap { ResilientDecode.nonBlank($0.stringValue) })
        return TableFormConfig(
            title: ResilientDecode.nonBlank(dict["title"]?.stringValue),
            description: ResilientDecode.nonBlank(dict["description"]?.stringValue),
            visibleFieldKeys: visible,
            requiredFieldKeys: required,
            submitLabel: ResilientDecode.nonBlank(dict["submit_label"]?.stringValue) ?? "提交",
            successMessage: ResilientDecode.nonBlank(dict["success_message"]?.stringValue) ?? "提交成功，感谢填写！",
            allowPublicSubmit: dict["allow_public_submit"]?.boolValue ?? false
        )
    }
}

public struct TableDashboardWidgetSpec: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let kind: String
    public let title: String
    public let groupByField: String?
    public let timeBucket: TableAggregateTimeBucket?
    public let metricOp: TableAggregateMetricOp
    public let metricField: String?
    public let secondaryMetricOp: TableAggregateMetricOp?
    public let secondaryMetricField: String?
    public let xField: String?
    public let yField: String?
    public let labelField: String?
    public let textField: String?
    public let targetValue: Double?
    public let content: String?
    public let embeddedViewID: String?
    public let limit: Int?

    public init(
        id: String,
        kind: String,
        title: String,
        groupByField: String? = nil,
        timeBucket: TableAggregateTimeBucket? = nil,
        metricOp: TableAggregateMetricOp = .count,
        metricField: String? = nil,
        secondaryMetricOp: TableAggregateMetricOp? = nil,
        secondaryMetricField: String? = nil,
        xField: String? = nil,
        yField: String? = nil,
        labelField: String? = nil,
        textField: String? = nil,
        targetValue: Double? = nil,
        content: String? = nil,
        embeddedViewID: String? = nil,
        limit: Int? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.groupByField = groupByField
        self.timeBucket = timeBucket
        self.metricOp = metricOp
        self.metricField = metricField
        self.secondaryMetricOp = secondaryMetricOp
        self.secondaryMetricField = secondaryMetricField
        self.xField = xField
        self.yField = yField
        self.labelField = labelField
        self.textField = textField
        self.targetValue = targetValue
        self.content = content
        self.embeddedViewID = embeddedViewID
        self.limit = limit
    }

    public static func parseList(from view: TableViewSpec) -> [TableDashboardWidgetSpec] {
        let rawList: [AnyJSONValue]
        if case let .object(cfg) = view.dashboardConfig, case let .array(w) = cfg["widgets"] {
            rawList = w
        } else if case let .array(w) = view.dashboardConfig {
            rawList = w
        } else if case let .array(w) = view.legacyWidgets {
            rawList = w
        } else {
            rawList = []
        }

        return rawList.enumerated().compactMap { idx, item in
            guard case let .object(obj) = item else { return nil }
            let id = ResilientDecode.nonBlank(obj["id"]?.stringValue) ?? "w_\(idx)"
            let kind = (ResilientDecode.nonBlank(obj["kind"]?.stringValue ?? obj["type"]?.stringValue) ?? "kpi").lowercased()
            let title = ResilientDecode.nonBlank(obj["title"]?.stringValue) ?? "指标 \(idx + 1)"

            var gbField: String? = ResilientDecode.nonBlank(obj["group_by_field"]?.stringValue)
            var bucket: TableAggregateTimeBucket? = obj["time_bucket"]?.stringValue.flatMap(TableAggregateTimeBucket.init(rawValue:))
            if let gb = obj["group_by"] {
                if let s = ResilientDecode.nonBlank(gb.stringValue) {
                    gbField = gbField ?? s
                } else if case let .object(gbObj) = gb {
                    gbField = gbField ?? ResilientDecode.nonBlank(gbObj["field"]?.stringValue)
                    bucket = bucket ?? gbObj["time_bucket"]?.stringValue.flatMap(TableAggregateTimeBucket.init(rawValue:))
                }
            }

            var op = TableAggregateMetricOp(rawValue: (obj["metric_op"]?.stringValue ?? obj["agg"]?.stringValue ?? "count").lowercased()) ?? .count
            var mField = ResilientDecode.nonBlank(obj["metric_field"]?.stringValue)
            var secOp: TableAggregateMetricOp?
            var secField: String?
            if case let .array(metrics) = obj["metrics"], !metrics.isEmpty {
                if case let .object(m0) = metrics[0] {
                    op = TableAggregateMetricOp(rawValue: (m0["op"]?.stringValue ?? "count").lowercased()) ?? op
                    mField = ResilientDecode.nonBlank(m0["field"]?.stringValue) ?? mField
                }
                if metrics.count > 1, case let .object(m1) = metrics[1] {
                    secOp = TableAggregateMetricOp(rawValue: (m1["op"]?.stringValue ?? "sum").lowercased())
                    secField = ResilientDecode.nonBlank(m1["field"]?.stringValue)
                }
            }

            return TableDashboardWidgetSpec(
                id: id,
                kind: kind,
                title: title,
                groupByField: gbField,
                timeBucket: bucket,
                metricOp: op,
                metricField: mField,
                secondaryMetricOp: secOp,
                secondaryMetricField: secField,
                xField: ResilientDecode.nonBlank(obj["x_field"]?.stringValue),
                yField: ResilientDecode.nonBlank(obj["y_field"]?.stringValue),
                labelField: ResilientDecode.nonBlank(obj["label_field"]?.stringValue),
                textField: ResilientDecode.nonBlank(obj["text_field"]?.stringValue),
                targetValue: obj["target_value"]?.doubleValue ?? obj["goal"]?.doubleValue,
                content: ResilientDecode.nonBlank(obj["content"]?.stringValue ?? obj["text"]?.stringValue),
                embeddedViewID: ResilientDecode.nonBlank(obj["view_id"]?.stringValue ?? obj["embedded_view_id"]?.stringValue),
                limit: obj["limit"]?.intValue.map { Int($0) }
            )
        }
    }
}

// MARK: - Hierarchy Tree Builder

/// Flattened display node for hierarchical parent-child table rows.
public struct TableHierarchyNode: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { record.id }
    public let record: TableRecord
    public let depth: Int
    public let hasChildren: Bool
    public let childCount: Int
    public let isExpanded: Bool

    public init(
        record: TableRecord,
        depth: Int,
        hasChildren: Bool,
        childCount: Int,
        isExpanded: Bool
    ) {
        self.record = record
        self.depth = depth
        self.hasChildren = hasChildren
        self.childCount = childCount
        self.isExpanded = isExpanded
    }
}

public enum TablesHierarchyBuilder: Sendable {
    /// Builds a deterministic depth-first flattened hierarchy with cycle protection.
    ///
    /// - Records whose `parentRecordID` is nil or not present in `records` become roots.
    /// - Siblings preserve their original order (or `rowSeq` order when present).
    /// - When `collapsedIDs` contains a parent ID, its descendants are hidden.
    public static func flatten(
        records: [TableRecord],
        collapsedIDs: Set<String> = [],
        maxDepth: Int = 8
    ) -> [TableHierarchyNode] {
        let byID = Dictionary(uniqueKeysWithValues: records.map { ($0.id, $0) })
        var childrenByParent: [String: [TableRecord]] = [:]
        var roots: [TableRecord] = []

        for record in records {
            if let pid = ResilientDecode.nonBlank(record.parentRecordID),
               pid != record.id,
               byID[pid] != nil {
                childrenByParent[pid, default: []].append(record)
            } else {
                roots.append(record)
            }
        }

        var result: [TableHierarchyNode] = []
        var visited: Set<String> = []

        func markSubtreeVisited(_ nodeID: String) {
            for child in childrenByParent[nodeID] ?? [] {
                if visited.insert(child.id).inserted {
                    markSubtreeVisited(child.id)
                }
            }
        }

        func walk(_ node: TableRecord, depth: Int) {
            guard !visited.contains(node.id) else { return }
            visited.insert(node.id)
            let kids = childrenByParent[node.id] ?? []
            let expanded = !collapsedIDs.contains(node.id)
            result.append(TableHierarchyNode(
                record: node,
                depth: min(depth, maxDepth),
                hasChildren: !kids.isEmpty,
                childCount: kids.count,
                isExpanded: expanded
            ))
            guard expanded, depth < maxDepth else {
                markSubtreeVisited(node.id)
                return
            }
            for child in kids {
                walk(child, depth: depth + 1)
            }
        }

        for root in roots {
            walk(root, depth: 0)
        }
        // Fallback for pure cycles with no external root
        for record in records where !visited.contains(record.id) {
            walk(record, depth: 0)
        }
        return result
    }
}
