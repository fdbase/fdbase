import Foundation

/// All 18 canonical L1 Tone IR block types (14 v1 core blocks + 4 v2 InquiryBlocks matching
/// `docs/contracts/tone-ir-v2.json`).
public enum ToneIRBlockType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case appPage = "AppPage"
    case splitMasterDetail = "SplitMasterDetail"
    case tabsContainer = "TabsContainer"
    case propertyDrawer = "PropertyDrawer"
    case metricStrip = "MetricStrip"
    case chartBlock = "ChartBlock"
    case dataGridBlock = "DataGridBlock"
    case kanbanBlock = "KanbanBlock"
    case filterBarBlock = "FilterBarBlock"
    case formBlock = "FormBlock"
    case diffReviewBlock = "DiffReviewBlock"
    case approvalActionCard = "ApprovalActionCard"
    case exportDocButton = "ExportDocButton"
    case runAgentButton = "RunAgentButton"
    case thinkingStreamBlock = "ThinkingStreamBlock"
    case questionCardBlock = "QuestionCardBlock"
    case visualContextBlock = "VisualContextBlock"
    case branchNavigatorBlock = "BranchNavigatorBlock"

    /// Original 14 `tone.blocks/v1` core block types.
    public static let v1CoreCases: [ToneIRBlockType] = [
        .appPage,
        .splitMasterDetail,
        .tabsContainer,
        .propertyDrawer,
        .metricStrip,
        .chartBlock,
        .dataGridBlock,
        .kanbanBlock,
        .filterBarBlock,
        .formBlock,
        .diffReviewBlock,
        .approvalActionCard,
        .exportDocButton,
        .runAgentButton,
    ]

    /// Four `tone.blocks/v2` InquiryBlocks added by ADR-0013.
    public static let inquiryCases: [ToneIRBlockType] = [
        .thinkingStreamBlock,
        .questionCardBlock,
        .visualContextBlock,
        .branchNavigatorBlock,
    ]
}

/// All 9 canonical Tone UI L3 chart types matching `contracts/tone-ir-golden.json`.
public enum ToneIRChartType: String, Sendable, Codable, Equatable, Hashable, CaseIterable {
    case lineArea = "LineArea"
    case bar = "Bar"
    case combo = "Combo"
    case donut = "Donut"
    case funnel = "Funnel"
    case heatmap = "Heatmap"
    case matrixHeatmap = "MatrixHeatmap"
    case radialGauge = "RadialGauge"
    case breakdownBar = "BreakdownBar"
}

public struct ToneIRDocument: Sendable, Codable, Equatable, Hashable {
    public static let currentSchemaVersion = "tone.blocks/v1"
    public static let supportedSchemaVersions: Set<String> = [
        "tone.blocks/v1",
        "tone.blocks/v2",
    ]
    public static let maxBlockDepth = 16
    public static let maxBlockCount = 200
    public static let maxRawBytes = 524_288

    public let schemaVersion: String
    public let title: String?
    public let description: String?
    public let root: ToneIRBlock?
    public let blocks: [ToneIRBlock]

    public init(
        schemaVersion: String = ToneIRDocument.currentSchemaVersion,
        title: String? = nil,
        description: String? = nil,
        root: ToneIRBlock? = nil,
        blocks: [ToneIRBlock] = []
    ) {
        self.schemaVersion = schemaVersion
        self.title = title
        self.description = description
        self.root = root
        self.blocks = blocks
    }

    public var topLevelBlocks: [ToneIRBlock] {
        var result: [ToneIRBlock] = []
        if let root {
            result.append(root)
        }
        result.append(contentsOf: blocks)
        return result
    }

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case title
        case description
        case root
        case blocks
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try container.decodeIfPresent(String.self, forKey: .schemaVersion)
            ?? ToneIRDocument.currentSchemaVersion
        title = try container.decodeIfPresent(String.self, forKey: .title)
        description = try container.decodeIfPresent(String.self, forKey: .description)
        root = try container.decodeIfPresent(ToneIRBlock.self, forKey: .root)
        blocks = try container.decodeIfPresent([ToneIRBlock].self, forKey: .blocks) ?? []
    }
}

public struct ToneIRBlock: Sendable, Codable, Equatable, Hashable {
    public let id: String?
    public let type: String
    public let title: String?
    public let description: String?
    public let riskLevel: String?
    public let scope: [String]
    public let binding: ToneIRBinding?
    public let chart: ToneIRChartSpec?
    public let action: ToneIRAction?
    public let items: [[String: AnyJSONValue]]
    public let columns: [ToneIRColumn]
    public let rows: [[AnyJSONValue]]
    public let parameters: [ToneIRParameter]
    public let props: [String: AnyJSONValue]?
    public let children: [ToneIRBlock]
    /// Captures unrecognized keys (for example XSS-bearing keys in negative golden fixtures)
    /// so `ToneIR` validators can reject them even after Codable decoding.
    public let unknownFields: [String: AnyJSONValue]

    public var blockType: ToneIRBlockType? {
        ToneIRBlockType(rawValue: type)
    }

    public init(
        id: String? = nil,
        type: String,
        title: String? = nil,
        description: String? = nil,
        riskLevel: String? = nil,
        scope: [String] = [],
        binding: ToneIRBinding? = nil,
        chart: ToneIRChartSpec? = nil,
        action: ToneIRAction? = nil,
        items: [[String: AnyJSONValue]] = [],
        columns: [ToneIRColumn] = [],
        rows: [[AnyJSONValue]] = [],
        parameters: [ToneIRParameter] = [],
        props: [String: AnyJSONValue]? = nil,
        children: [ToneIRBlock] = [],
        unknownFields: [String: AnyJSONValue] = [:]
    ) {
        self.id = id
        self.type = type
        self.title = title
        self.description = description
        self.riskLevel = riskLevel
        self.scope = scope
        self.binding = binding
        self.chart = chart
        self.action = action
        self.items = items
        self.columns = columns
        self.rows = rows
        self.parameters = parameters
        self.props = props
        self.children = children
        self.unknownFields = unknownFields
    }

    enum CodingKeys: String, CodingKey, CaseIterable {
        case id
        case type
        case title
        case description
        case riskLevel
        case scope
        case binding
        case chart
        case action
        case items
        case columns
        case rows
        case parameters
        case props
        case children
    }

    private struct DynamicKey: CodingKey {
        let stringValue: String
        let intValue: Int?

        init?(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }

        init?(intValue: Int) {
            self.stringValue = String(intValue)
            self.intValue = intValue
        }
    }

    private static let knownKeyNames: Set<String> = Set(CodingKeys.allCases.map(\.rawValue))

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decodeIfPresent(String.self, forKey: .id)
        type = try container.decode(String.self, forKey: .type)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        description = try container.decodeIfPresent(String.self, forKey: .description)
        riskLevel = try container.decodeIfPresent(String.self, forKey: .riskLevel)
        scope = try container.decodeIfPresent([String].self, forKey: .scope) ?? []
        binding = try container.decodeIfPresent(ToneIRBinding.self, forKey: .binding)
        chart = try container.decodeIfPresent(ToneIRChartSpec.self, forKey: .chart)
        action = try container.decodeIfPresent(ToneIRAction.self, forKey: .action)
        items = try container.decodeIfPresent([[String: AnyJSONValue]].self, forKey: .items) ?? []
        columns = try container.decodeIfPresent([ToneIRColumn].self, forKey: .columns) ?? []
        rows = try container.decodeIfPresent([[AnyJSONValue]].self, forKey: .rows) ?? []
        parameters = try container.decodeIfPresent([ToneIRParameter].self, forKey: .parameters) ?? []
        props = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .props)
        children = try container.decodeIfPresent([ToneIRBlock].self, forKey: .children) ?? []

        let dynamic = try decoder.container(keyedBy: DynamicKey.self)
        var extras: [String: AnyJSONValue] = [:]
        for key in dynamic.allKeys where !Self.knownKeyNames.contains(key.stringValue) {
            if let value = try? dynamic.decode(AnyJSONValue.self, forKey: key) {
                extras[key.stringValue] = value
            }
        }
        unknownFields = extras
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(id, forKey: .id)
        try container.encode(type, forKey: .type)
        try container.encodeIfPresent(title, forKey: .title)
        try container.encodeIfPresent(description, forKey: .description)
        try container.encodeIfPresent(riskLevel, forKey: .riskLevel)
        if !scope.isEmpty { try container.encode(scope, forKey: .scope) }
        try container.encodeIfPresent(binding, forKey: .binding)
        try container.encodeIfPresent(chart, forKey: .chart)
        try container.encodeIfPresent(action, forKey: .action)
        if !items.isEmpty { try container.encode(items, forKey: .items) }
        if !columns.isEmpty { try container.encode(columns, forKey: .columns) }
        if !rows.isEmpty { try container.encode(rows, forKey: .rows) }
        if !parameters.isEmpty { try container.encode(parameters, forKey: .parameters) }
        try container.encodeIfPresent(props, forKey: .props)
        if !children.isEmpty { try container.encode(children, forKey: .children) }
        if !unknownFields.isEmpty {
            var dynamic = encoder.container(keyedBy: DynamicKey.self)
            for (key, value) in unknownFields {
                if let dynamicKey = DynamicKey(stringValue: key) {
                    try dynamic.encode(value, forKey: dynamicKey)
                }
            }
        }
    }
}

public struct ToneIRColumn: Sendable, Codable, Equatable, Hashable {
    public let fieldKey: String
    public let label: String

    public init(fieldKey: String, label: String) {
        self.fieldKey = fieldKey
        self.label = label
    }

    enum CodingKeys: String, CodingKey {
        case fieldKey = "field_key"
        case label
    }
}

public struct ToneIRParameter: Sendable, Codable, Equatable, Hashable {
    public let name: String
    public let label: String
    public let value: String

    public init(name: String, label: String, value: String) {
        self.name = name
        self.label = label
        self.value = value
    }
}

public struct ToneIRMetricSpec: Sendable, Codable, Equatable, Hashable {
    public let fieldKey: String
    public let aggregate: String
    public let label: String

    public init(fieldKey: String, aggregate: String, label: String) {
        self.fieldKey = fieldKey
        self.aggregate = aggregate
        self.label = label
    }

    enum CodingKeys: String, CodingKey {
        case fieldKey = "field_key"
        case aggregate
        case label
    }
}

public struct ToneIRFormOption: Sendable, Codable, Equatable, Hashable {
    public let value: String
    public let label: String

    public init(value: String, label: String) {
        self.value = value
        self.label = label
    }
}

public struct ToneIRFormField: Sendable, Codable, Equatable, Hashable {
    public let fieldKey: String
    public let label: String
    public let type: String
    public let required: Bool
    public let placeholder: String?
    public let defaultValue: AnyJSONValue?
    public let options: [ToneIRFormOption]

    public init(
        fieldKey: String,
        label: String,
        type: String,
        required: Bool = false,
        placeholder: String? = nil,
        defaultValue: AnyJSONValue? = nil,
        options: [ToneIRFormOption] = []
    ) {
        self.fieldKey = fieldKey
        self.label = label
        self.type = type
        self.required = required
        self.placeholder = placeholder
        self.defaultValue = defaultValue
        self.options = options
    }

    enum CodingKeys: String, CodingKey {
        case fieldKey = "field_key"
        case label
        case type
        case required
        case placeholder
        case defaultValue = "default"
        case options
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        fieldKey = try container.decode(String.self, forKey: .fieldKey)
        label = try container.decode(String.self, forKey: .label)
        type = try container.decode(String.self, forKey: .type)
        required = try container.decodeIfPresent(Bool.self, forKey: .required) ?? false
        placeholder = try container.decodeIfPresent(String.self, forKey: .placeholder)
        defaultValue = try container.decodeIfPresent(AnyJSONValue.self, forKey: .defaultValue)
        options = try container.decodeIfPresent([ToneIRFormOption].self, forKey: .options) ?? []
    }
}

public struct ToneIRBinding: Sendable, Codable, Equatable, Hashable {
    public let ontologyURI: String?
    public let source: String?
    public let fieldKeys: [String]
    public let xFieldKey: String?
    public let yFieldKey: String?
    public let groupByFieldKey: String?
    public let filterFields: [String]
    public let metrics: [ToneIRMetricSpec]
    public let formFields: [ToneIRFormField]

    public init(
        ontologyURI: String? = nil,
        source: String? = nil,
        fieldKeys: [String] = [],
        xFieldKey: String? = nil,
        yFieldKey: String? = nil,
        groupByFieldKey: String? = nil,
        filterFields: [String] = [],
        metrics: [ToneIRMetricSpec] = [],
        formFields: [ToneIRFormField] = []
    ) {
        self.ontologyURI = ontologyURI
        self.source = source
        self.fieldKeys = fieldKeys
        self.xFieldKey = xFieldKey
        self.yFieldKey = yFieldKey
        self.groupByFieldKey = groupByFieldKey
        self.filterFields = filterFields
        self.metrics = metrics
        self.formFields = formFields
    }

    enum CodingKeys: String, CodingKey {
        case ontologyURI = "ontology_uri"
        case source
        case fieldKeys = "field_keys"
        case xFieldKey = "x_field_key"
        case yFieldKey = "y_field_key"
        case groupByFieldKey = "group_by_field_key"
        case filterFields = "filter_fields"
        case metrics
        case formFields = "form_fields"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ontologyURI = try container.decodeIfPresent(String.self, forKey: .ontologyURI)
        source = try container.decodeIfPresent(String.self, forKey: .source)
        fieldKeys = try container.decodeIfPresent([String].self, forKey: .fieldKeys) ?? []
        xFieldKey = try container.decodeIfPresent(String.self, forKey: .xFieldKey)
        yFieldKey = try container.decodeIfPresent(String.self, forKey: .yFieldKey)
        groupByFieldKey = try container.decodeIfPresent(String.self, forKey: .groupByFieldKey)
        filterFields = try container.decodeIfPresent([String].self, forKey: .filterFields) ?? []
        metrics = try container.decodeIfPresent([ToneIRMetricSpec].self, forKey: .metrics) ?? []
        formFields = try container.decodeIfPresent([ToneIRFormField].self, forKey: .formFields) ?? []
    }
}

public struct ToneIRChartPoint: Sendable, Codable, Equatable, Hashable {
    public let label: String
    public let value: Double
    public let secondary: Double?
    public let row: String?
    public let col: String?

    public init(
        label: String,
        value: Double,
        secondary: Double? = nil,
        row: String? = nil,
        col: String? = nil
    ) {
        self.label = label
        self.value = value
        self.secondary = secondary
        self.row = row
        self.col = col
    }
}

public struct ToneIRChartSpec: Sendable, Codable, Equatable, Hashable {
    public let chartType: String
    public let data: [ToneIRChartPoint]

    public var resolvedChartType: ToneIRChartType? {
        ToneIRChartType(rawValue: chartType)
    }

    public init(chartType: String, data: [ToneIRChartPoint] = []) {
        self.chartType = chartType
        self.data = data
    }

    enum CodingKeys: String, CodingKey {
        case chartType = "chart_type"
        case data
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        chartType = try container.decode(String.self, forKey: .chartType)
        data = try container.decodeIfPresent([ToneIRChartPoint].self, forKey: .data) ?? []
    }
}

public struct ToneIRAction: Sendable, Codable, Equatable, Hashable {
    public let actionURI: String?
    public let target: String?
    public let emitEvent: String?
    public let requiresApproval: Bool?
    public let approvalID: String?
    public let contextFields: [String]
    public let params: [String: AnyJSONValue]?
    public let submitLabel: String?
    public let format: String?
    public let paperSize: String?

    public init(
        actionURI: String? = nil,
        target: String? = nil,
        emitEvent: String? = nil,
        requiresApproval: Bool? = nil,
        approvalID: String? = nil,
        contextFields: [String] = [],
        params: [String: AnyJSONValue]? = nil,
        submitLabel: String? = nil,
        format: String? = nil,
        paperSize: String? = nil
    ) {
        self.actionURI = actionURI
        self.target = target
        self.emitEvent = emitEvent
        self.requiresApproval = requiresApproval
        self.approvalID = approvalID
        self.contextFields = contextFields
        self.params = params
        self.submitLabel = submitLabel
        self.format = format
        self.paperSize = paperSize
    }

    enum CodingKeys: String, CodingKey {
        case actionURI = "action_uri"
        case target
        case emitEvent = "emit_event"
        case requiresApproval = "requires_approval"
        case approvalID = "approval_id"
        case contextFields = "context_fields"
        case params
        case submitLabel = "submit_label"
        case format
        case paperSize = "paper_size"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        actionURI = try container.decodeIfPresent(String.self, forKey: .actionURI)
        target = try container.decodeIfPresent(String.self, forKey: .target)
        emitEvent = try container.decodeIfPresent(String.self, forKey: .emitEvent)
        requiresApproval = try container.decodeIfPresent(Bool.self, forKey: .requiresApproval)
        approvalID = try container.decodeIfPresent(String.self, forKey: .approvalID)
        contextFields = try container.decodeIfPresent([String].self, forKey: .contextFields) ?? []
        params = try container.decodeIfPresent([String: AnyJSONValue].self, forKey: .params)
        submitLabel = try container.decodeIfPresent(String.self, forKey: .submitLabel)
        format = try container.decodeIfPresent(String.self, forKey: .format)
        paperSize = try container.decodeIfPresent(String.self, forKey: .paperSize)
    }
}

public struct ToneIRValidationIssue: Sendable, Codable, Equatable, Hashable {
    public let path: String
    public let code: String
    public let message: String

    public init(path: String, code: String, message: String) {
        self.path = path
        self.code = code
        self.message = message
    }
}

public enum ToneIRValidationResult: Sendable, Codable, Equatable, Hashable {
    case valid(blockCount: Int, maxDepth: Int)
    case invalid(issues: [ToneIRValidationIssue])

    public var isValid: Bool {
        if case .valid = self { return true }
        return false
    }
}
