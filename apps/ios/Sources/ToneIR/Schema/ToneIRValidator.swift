import FDBCore
import Foundation
import os

/// Protocol for validating L1 Tone IR (`tone.blocks/v1`) documents.
public protocol ToneIRValidator: Sendable {
    func validate(_ document: ToneIRDocument) -> ToneIRValidationResult
}

/// Combined decode + security validation outcome for raw JSON Tone IR payloads.
public enum ToneIRParseResult: Sendable, Equatable {
    case valid(document: ToneIRDocument, blockCount: Int, maxDepth: Int)
    case invalid(issues: [ToneIRValidationIssue])

    public var isValid: Bool {
        if case .valid = self { return true }
        return false
    }
}

public struct ToneIRValidationError: Error, Sendable, Equatable, Hashable {
    public let issues: [ToneIRValidationIssue]

    public init(issues: [ToneIRValidationIssue]) {
        self.issues = issues
    }
}

/// Immutable proof token that a `ToneIRDocument` has passed schema and XSS validation,
/// allowing SwiftUI views to render without re-walking the AST on body re-evaluations.
public struct ToneIRValidatedDocument: Sendable, Equatable, Hashable {
    public let document: ToneIRDocument
    public let blockCount: Int
    public let maxDepth: Int

    fileprivate init(document: ToneIRDocument, blockCount: Int, maxDepth: Int) {
        self.document = document
        self.blockCount = blockCount
        self.maxDepth = maxDepth
    }

    public static func validate(
        _ document: ToneIRDocument,
        using validator: any ToneIRValidator = DefaultToneIRValidator.shared
    ) -> Result<ToneIRValidatedDocument, ToneIRValidationError> {
        switch validator.validate(document) {
        case let .valid(blockCount, maxDepth):
            return .success(ToneIRValidatedDocument(document: document, blockCount: blockCount, maxDepth: maxDepth))
        case let .invalid(issues):
            return .failure(ToneIRValidationError(issues: issues))
        }
    }
}

/// Static security and schema validator for L1 Tone IR (`tone.blocks/v1`),
/// 100% isomorphic with `server/pkg/extsdk/tone_ir.go` and `contracts/tone-ir-golden.json`.
public struct DefaultToneIRValidator: ToneIRValidator, Sendable {
    public static let shared = DefaultToneIRValidator()

    public static let fieldKeyPattern = #"^fld_[a-zA-Z0-9_]{1,60}$"#
    public static let ontologyURIPattern = #"^ontology://(?:[a-z0-9][a-z0-9_-]{0,63}/)?[a-z][a-z0-9_-]{0,63}/[a-z][a-z0-9_-]{0,63}$"#
    public static let actionURIPattern = #"^action://[a-z][a-z0-9_]{0,63}/[a-z][a-z0-9_]{0,63}$"#
    public static let allowedPaperSizes: Set<String> = ["A4", "Letter"]
    public static let maxRawJSONDepth: Int = ToneIRDocument.maxBlockDepth + 8
    public static let maxMemoizedDocuments: Int = 128

    private static let fieldKeyRegex = try? NSRegularExpression(pattern: fieldKeyPattern)
    private static let ontologyURIRegex = try? NSRegularExpression(pattern: ontologyURIPattern)
    private static let actionURIRegex = try? NSRegularExpression(pattern: actionURIPattern)

    private static let singleFieldKeyNames: Set<String> = [
        "field_key",
        "x_field_key",
        "y_field_key",
        "group_by_field_key",
    ]
    private static let listFieldKeyNames: Set<String> = [
        "field_keys",
        "filter_fields",
        "context_fields",
    ]

    private static let xssPatterns: [String] = [
        #"<\s*/?\s*(script|svg|iframe|object|embed|style|math|link|meta)\b"#,
        #"(javascript|vbscript)\s*:"#,
        #"data\s*:\s*(text/html|image/svg\+xml|application/xhtml\+xml)"#,
        #"(^|[\s"'`<>/;])on[a-z]{2,20}\s*="#,
        #"\bsrcdoc\s*="#,
        #"\bexpression\s*\("#,
    ]
    private static let xssRegexes: [NSRegularExpression] = xssPatterns.compactMap {
        try? NSRegularExpression(pattern: $0, options: [.caseInsensitive])
    }

    private struct ValidationCacheState: Sendable {
        var entries: [ToneIRDocument: ToneIRValidationResult] = [:]
        var insertionOrder: [ToneIRDocument] = []
        var hits: Int = 0
        var misses: Int = 0
    }

    private static let validationCache = OSAllocatedUnfairLock(initialState: ValidationCacheState())
    private let instanceCache: OSAllocatedUnfairLock<ValidationCacheState>

    public static var validationCacheStats: (hits: Int, misses: Int) {
        validationCache.withLock { ($0.hits, $0.misses) }
    }

    public static func resetValidationCache() {
        validationCache.withLock { state in
            state.entries.removeAll(keepingCapacity: false)
            state.insertionOrder.removeAll(keepingCapacity: false)
            state.hits = 0
            state.misses = 0
        }
    }

    public var cacheStats: (hits: Int, misses: Int) {
        instanceCache.withLock { ($0.hits, $0.misses) }
    }

    public func resetCache() {
        instanceCache.withLock { state in
            state.entries.removeAll(keepingCapacity: false)
            state.insertionOrder.removeAll(keepingCapacity: false)
            state.hits = 0
            state.misses = 0
        }
    }

    public init(isolatedCache: Bool = false) {
        self.instanceCache = isolatedCache
            ? OSAllocatedUnfairLock(initialState: ValidationCacheState())
            : Self.validationCache
    }

    public static func containsXSSVector(_ raw: String) -> Bool {
        guard !raw.isEmpty else { return false }
        let range = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        for regex in xssRegexes {
            if regex.firstMatch(in: raw, range: range) != nil {
                return true
            }
        }
        return false
    }

    public func validate(_ document: ToneIRDocument) -> ToneIRValidationResult {
        if let cached = instanceCache.withLock({ state -> ToneIRValidationResult? in
            if let hit = state.entries[document] {
                state.hits += 1
                return hit
            }
            return nil
        }) {
            return cached
        }

        let computed = performUncachedValidation(document)
        instanceCache.withLock { state in
            state.misses += 1
            if state.entries[document] == nil {
                if state.insertionOrder.count >= Self.maxMemoizedDocuments,
                   let evicted = state.insertionOrder.first {
                    state.insertionOrder.removeFirst()
                    state.entries.removeValue(forKey: evicted)
                }
                state.insertionOrder.append(document)
            }
            state.entries[document] = computed
        }
        return computed
    }

    private func performUncachedValidation(_ document: ToneIRDocument) -> ToneIRValidationResult {
        var issues: [ToneIRValidationIssue] = []

        if !ToneIRDocument.supportedSchemaVersions.contains(document.schemaVersion) {
            issues.append(
                ToneIRValidationIssue(
                    path: "schema_version",
                    code: "invalid_schema_version",
                    message: "Unsupported schema_version '\(document.schemaVersion)'; expected 'tone.blocks/v1' or 'tone.blocks/v2'"
                )
            )
        }

        if let title = document.title {
            checkStringXSS(path: "title", value: title, issues: &issues)
        }
        if let description = document.description {
            checkStringXSS(path: "description", value: description, issues: &issues)
        }

        if document.topLevelBlocks.isEmpty {
            issues.append(
                ToneIRValidationIssue(
                    path: "root",
                    code: "empty_document",
                    message: "Tone IR document must contain a root block or non-empty blocks list"
                )
            )
        }

        var state = WalkState()
        if let rootBlock = document.root {
            walkBlock(rootBlock, path: "root", depth: 1, state: &state, issues: &issues)
        }
        for (idx, block) in document.blocks.enumerated() {
            walkBlock(block, path: "blocks[\(idx)]", depth: 1, state: &state, issues: &issues)
        }

        if issues.isEmpty {
            return .valid(blockCount: state.blockCount, maxDepth: state.maxDepth)
        }
        return .invalid(issues: issues)
    }

    public func validateRawJSON(_ rawString: String) -> ToneIRValidationResult {
        validateRawJSON(Data(rawString.utf8))
    }

    public func validateRawJSON(_ rawData: Data) -> ToneIRValidationResult {
        if rawData.count > ToneIRDocument.maxRawBytes {
            return .invalid(issues: [
                ToneIRValidationIssue(
                    path: "$",
                    code: "max_raw_bytes_exceeded",
                    message: "Tone IR document size (\(rawData.count) bytes) exceeds maxRawBytes (\(ToneIRDocument.maxRawBytes))"
                ),
            ])
        }
        guard let jsonValue = try? JSONDecoder().decode(AnyJSONValue.self, from: rawData) else {
            return .invalid(issues: [
                ToneIRValidationIssue(
                    path: "$",
                    code: "invalid_json",
                    message: "Malformed JSON payload for Tone IR document"
                ),
            ])
        }
        return validateJSONValue(jsonValue, rawByteSize: rawData.count)
    }

    public func parseAndValidate(_ rawString: String) -> ToneIRParseResult {
        parseAndValidate(Data(rawString.utf8))
    }

    public func parseAndValidate(_ rawData: Data) -> ToneIRParseResult {
        let validation = validateRawJSON(rawData)
        switch validation {
        case let .invalid(issues):
            return .invalid(issues: issues)
        case let .valid(blockCount, maxDepth):
            guard let document = try? JSONDecoder().decode(ToneIRDocument.self, from: rawData) else {
                return .invalid(issues: [
                    ToneIRValidationIssue(
                        path: "$",
                        code: "decode_failed",
                        message: "Failed to decode validated Tone IR document"
                    ),
                ])
            }
            return .valid(document: document, blockCount: blockCount, maxDepth: maxDepth)
        }
    }

    public func validateJSONValue(
        _ value: AnyJSONValue,
        rawByteSize: Int? = nil
    ) -> ToneIRValidationResult {
        var issues: [ToneIRValidationIssue] = []

        let encodedData = try? JSONEncoder().encode(value)
        let effectiveBytes = rawByteSize ?? encodedData?.count ?? 0
        if effectiveBytes > ToneIRDocument.maxRawBytes {
            return .invalid(issues: [
                ToneIRValidationIssue(
                    path: "$",
                    code: "max_raw_bytes_exceeded",
                    message: "Tone IR document size (\(effectiveBytes) bytes) exceeds maxRawBytes (\(ToneIRDocument.maxRawBytes))"
                ),
            ])
        }

        guard case let .object(rootObj) = value else {
            return .invalid(issues: [
                ToneIRValidationIssue(
                    path: "$",
                    code: "invalid_root",
                    message: "Tone IR document root must be a JSON object"
                ),
            ])
        }

        // 1. Walk raw JSON keys & values first so unknown keys (e.g. XSS object keys) cannot bypass validation.
        walkRawJSON(value, path: "$", issues: &issues)

        if let schemaEl = rootObj["schema_version"] {
            let schemaStr = schemaEl.stringValue ?? ""
            if !ToneIRDocument.supportedSchemaVersions.contains(schemaStr) {
                issues.append(
                    ToneIRValidationIssue(
                        path: "schema_version",
                        code: "invalid_schema_version",
                        message: "Unsupported schema_version '\(schemaStr)'; expected 'tone.blocks/v1' or 'tone.blocks/v2'"
                    )
                )
            }
        }

        var state = WalkState()
        let rawRoot = rootObj["root"]
        let rawBlocks = rootObj["blocks"]?.arrayValue

        if rawRoot == nil && (rawBlocks == nil || rawBlocks?.isEmpty == true) {
            issues.append(
                ToneIRValidationIssue(
                    path: "root",
                    code: "empty_document",
                    message: "Tone IR document must contain a root block or non-empty blocks list"
                )
            )
        }

        if let rawRoot {
            if case let .object(rootBlockObj) = rawRoot {
                walkJSONBlock(rootBlockObj, path: "root", depth: 1, state: &state, issues: &issues)
            } else if case .null = rawRoot {
                if rawBlocks == nil || rawBlocks?.isEmpty == true {
                    issues.append(
                        ToneIRValidationIssue(
                            path: "root",
                            code: "empty_document",
                            message: "Tone IR document must contain a root block or non-empty blocks list"
                        )
                    )
                }
            } else {
                issues.append(
                    ToneIRValidationIssue(
                        path: "root",
                        code: "invalid_block",
                        message: "root must be a JSON object"
                    )
                )
            }
        }

        if let rawBlocks {
            for (idx, child) in rawBlocks.enumerated() {
                if case let .object(blockObj) = child {
                    walkJSONBlock(blockObj, path: "blocks[\(idx)]", depth: 1, state: &state, issues: &issues)
                } else {
                    issues.append(
                        ToneIRValidationIssue(
                            path: "blocks[\(idx)]",
                            code: "invalid_block",
                            message: "blocks[\(idx)] must be a JSON object"
                        )
                    )
                }
            }
        }

        if issues.isEmpty, let encodedData {
            if let decoded = try? JSONDecoder().decode(ToneIRDocument.self, from: encodedData) {
                if case let .invalid(typedIssues) = validate(decoded) {
                    issues.append(contentsOf: typedIssues)
                }
            } else {
                issues.append(
                    ToneIRValidationIssue(
                        path: "$",
                        code: "decode_failed",
                        message: "Tone IR document failed typed model decoding"
                    )
                )
            }
        }

        if issues.isEmpty {
            return .valid(blockCount: state.blockCount, maxDepth: state.maxDepth)
        }
        return .invalid(issues: issues)
    }

    // MARK: - Private Walkers

    private struct WalkState {
        var blockCount: Int = 0
        var maxDepth: Int = 0
        var countExceededReported: Bool = false
    }

    private func walkJSONBlock(
        _ obj: [String: AnyJSONValue],
        path: String,
        depth: Int,
        state: inout WalkState,
        issues: inout [ToneIRValidationIssue]
    ) {
        state.blockCount += 1
        if depth > state.maxDepth { state.maxDepth = depth }

        if depth > ToneIRDocument.maxBlockDepth {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "max_depth_exceeded",
                    message: "Block nesting depth (\(depth)) exceeds maxBlockDepth (\(ToneIRDocument.maxBlockDepth))"
                )
            )
            return
        }
        if state.blockCount > ToneIRDocument.maxBlockCount {
            if !state.countExceededReported {
                state.countExceededReported = true
                issues.append(
                    ToneIRValidationIssue(
                        path: path,
                        code: "max_block_count_exceeded",
                        message: "Total block count exceeds maxBlockCount (\(ToneIRDocument.maxBlockCount))"
                    )
                )
            }
            return
        }

        let blockTypeRaw = obj["type"]?.stringValue ?? ""
        if blockTypeRaw.isEmpty || ToneIRBlockType(rawValue: blockTypeRaw) == nil {
            issues.append(
                ToneIRValidationIssue(
                    path: "\(path).type",
                    code: "disallowed_block_type",
                    message: "Block type '\(blockTypeRaw)' is disallowed in L1 Tone IR"
                )
            )
        }

        if let chartObj = obj["chart"]?.objectValue {
            let chartTypeRaw = chartObj["chart_type"]?.stringValue ?? ""
            if chartTypeRaw.isEmpty || ToneIRChartType(rawValue: chartTypeRaw) == nil {
                issues.append(
                    ToneIRValidationIssue(
                        path: "\(path).chart.chart_type",
                        code: "unsupported_chart_type",
                        message: "Unsupported chart_type '\(chartTypeRaw)'"
                    )
                )
            }
        } else if blockTypeRaw == ToneIRBlockType.chartBlock.rawValue {
            issues.append(
                ToneIRValidationIssue(
                    path: "\(path).chart",
                    code: "missing_chart_spec",
                    message: "ChartBlock requires a valid chart object with allowlisted chart_type"
                )
            )
        }

        if let children = obj["children"]?.arrayValue {
            for (idx, child) in children.enumerated() {
                if case let .object(childObj) = child {
                    walkJSONBlock(
                        childObj,
                        path: "\(path).children[\(idx)]",
                        depth: depth + 1,
                        state: &state,
                        issues: &issues
                    )
                } else {
                    issues.append(
                        ToneIRValidationIssue(
                            path: "\(path).children[\(idx)]",
                            code: "invalid_child",
                            message: "Child block must be a JSON object"
                        )
                    )
                }
            }
        }
    }

    private func walkBlock(
        _ block: ToneIRBlock,
        path: String,
        depth: Int,
        state: inout WalkState,
        issues: inout [ToneIRValidationIssue]
    ) {
        state.blockCount += 1
        if depth > state.maxDepth { state.maxDepth = depth }

        if depth > ToneIRDocument.maxBlockDepth {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "max_depth_exceeded",
                    message: "Block nesting depth (\(depth)) exceeds maxBlockDepth (\(ToneIRDocument.maxBlockDepth))"
                )
            )
            return
        }
        if state.blockCount > ToneIRDocument.maxBlockCount {
            if !state.countExceededReported {
                state.countExceededReported = true
                issues.append(
                    ToneIRValidationIssue(
                        path: path,
                        code: "max_block_count_exceeded",
                        message: "Total block count exceeds maxBlockCount (\(ToneIRDocument.maxBlockCount))"
                    )
                )
            }
            return
        }

        if block.blockType == nil {
            issues.append(
                ToneIRValidationIssue(
                    path: "\(path).type",
                    code: "disallowed_block_type",
                    message: "Block type '\(block.type)' is disallowed in L1 Tone IR"
                )
            )
        }

        if let id = block.id { checkStringXSS(path: "\(path).id", value: id, issues: &issues) }
        if let title = block.title { checkStringXSS(path: "\(path).title", value: title, issues: &issues) }
        if let description = block.description { checkStringXSS(path: "\(path).description", value: description, issues: &issues) }
        if let riskLevel = block.riskLevel { checkStringXSS(path: "\(path).riskLevel", value: riskLevel, issues: &issues) }
        for (idx, scope) in block.scope.enumerated() {
            checkStringXSS(path: "\(path).scope[\(idx)]", value: scope, issues: &issues)
        }

        if let binding = block.binding {
            if let uri = binding.ontologyURI {
                validateOntologyURI(path: "\(path).binding.ontology_uri", value: uri, issues: &issues)
            }
            if let source = binding.source {
                checkStringXSS(path: "\(path).binding.source", value: source, issues: &issues)
                if source.lowercased().hasPrefix("ontology://") {
                    validateOntologyURI(path: "\(path).binding.source", value: source, issues: &issues)
                }
            }
            for (idx, fk) in binding.fieldKeys.enumerated() {
                validateFieldKey(path: "\(path).binding.field_keys[\(idx)]", value: fk, issues: &issues)
            }
            if let xfk = binding.xFieldKey {
                validateFieldKey(path: "\(path).binding.x_field_key", value: xfk, issues: &issues)
            }
            if let yfk = binding.yFieldKey {
                validateFieldKey(path: "\(path).binding.y_field_key", value: yfk, issues: &issues)
            }
            if let gfk = binding.groupByFieldKey {
                validateFieldKey(path: "\(path).binding.group_by_field_key", value: gfk, issues: &issues)
            }
            for (idx, fk) in binding.filterFields.enumerated() {
                validateFieldKey(path: "\(path).binding.filter_fields[\(idx)]", value: fk, issues: &issues)
            }
            for (idx, metric) in binding.metrics.enumerated() {
                validateFieldKey(path: "\(path).binding.metrics[\(idx)].field_key", value: metric.fieldKey, issues: &issues)
                checkStringXSS(path: "\(path).binding.metrics[\(idx)].label", value: metric.label, issues: &issues)
                checkStringXSS(path: "\(path).binding.metrics[\(idx)].aggregate", value: metric.aggregate, issues: &issues)
            }
            for (idx, field) in binding.formFields.enumerated() {
                validateFieldKey(path: "\(path).binding.form_fields[\(idx)].field_key", value: field.fieldKey, issues: &issues)
                checkStringXSS(path: "\(path).binding.form_fields[\(idx)].label", value: field.label, issues: &issues)
                checkStringXSS(path: "\(path).binding.form_fields[\(idx)].type", value: field.type, issues: &issues)
                if let placeholder = field.placeholder {
                    checkStringXSS(path: "\(path).binding.form_fields[\(idx)].placeholder", value: placeholder, issues: &issues)
                }
                if let defaultVal = field.defaultValue {
                    walkRawJSON(defaultVal, path: "\(path).binding.form_fields[\(idx)].default", issues: &issues)
                }
                for (optIdx, opt) in field.options.enumerated() {
                    checkStringXSS(path: "\(path).binding.form_fields[\(idx)].options[\(optIdx)].value", value: opt.value, issues: &issues)
                    checkStringXSS(path: "\(path).binding.form_fields[\(idx)].options[\(optIdx)].label", value: opt.label, issues: &issues)
                }
            }
        }

        if let chart = block.chart {
            if chart.resolvedChartType == nil {
                issues.append(
                    ToneIRValidationIssue(
                        path: "\(path).chart.chart_type",
                        code: "unsupported_chart_type",
                        message: "Unsupported chart_type '\(chart.chartType)'"
                    )
                )
            }
            for (idx, pt) in chart.data.enumerated() {
                checkStringXSS(path: "\(path).chart.data[\(idx)].label", value: pt.label, issues: &issues)
                if let row = pt.row { checkStringXSS(path: "\(path).chart.data[\(idx)].row", value: row, issues: &issues) }
                if let col = pt.col { checkStringXSS(path: "\(path).chart.data[\(idx)].col", value: col, issues: &issues) }
            }
        } else if block.blockType == .chartBlock {
            issues.append(
                ToneIRValidationIssue(
                    path: "\(path).chart",
                    code: "missing_chart_spec",
                    message: "ChartBlock requires a valid chart object with allowlisted chart_type"
                )
            )
        }

        if let action = block.action {
            if let uri = action.actionURI { validateActionURI(path: "\(path).action.action_uri", value: uri, issues: &issues) }
            if let emitEvent = action.emitEvent { validateEmitEvent(path: "\(path).action.emit_event", value: emitEvent, issues: &issues) }
            if let approvalID = action.approvalID { checkStringXSS(path: "\(path).action.approval_id", value: approvalID, issues: &issues) }
            if let target = action.target {
                checkStringXSS(path: "\(path).action.target", value: target, issues: &issues)
                if target.lowercased().hasPrefix("action://") { validateActionURI(path: "\(path).action.target", value: target, issues: &issues) }
            }
            for (idx, fk) in action.contextFields.enumerated() { validateFieldKey(path: "\(path).action.context_fields[\(idx)]", value: fk, issues: &issues) }
            if let submitLabel = action.submitLabel { checkStringXSS(path: "\(path).action.submit_label", value: submitLabel, issues: &issues) }
            if let format = action.format { checkStringXSS(path: "\(path).action.format", value: format, issues: &issues) }
            if let paperSize = action.paperSize { validatePaperSize(path: "\(path).action.paper_size", value: paperSize, issues: &issues) }
            if let params = action.params { walkRawJSON(.object(params), path: "\(path).action.params", issues: &issues) }
        }

        for (idx, col) in block.columns.enumerated() {
            validateFieldKey(path: "\(path).columns[\(idx)].field_key", value: col.fieldKey, issues: &issues)
            checkStringXSS(path: "\(path).columns[\(idx)].label", value: col.label, issues: &issues)
        }
        for (idx, param) in block.parameters.enumerated() {
            checkStringXSS(path: "\(path).parameters[\(idx)].name", value: param.name, issues: &issues)
            checkStringXSS(path: "\(path).parameters[\(idx)].label", value: param.label, issues: &issues)
            checkStringXSS(path: "\(path).parameters[\(idx)].value", value: param.value, issues: &issues)
        }
        for (idx, item) in block.items.enumerated() {
            walkRawJSON(.object(item), path: "\(path).items[\(idx)]", issues: &issues)
        }
        for (rIdx, row) in block.rows.enumerated() {
            for (cIdx, cell) in row.enumerated() {
                walkRawJSON(cell, path: "\(path).rows[\(rIdx)][\(cIdx)]", issues: &issues)
            }
        }
        if let props = block.props {
            walkRawJSON(.object(props), path: "\(path).props", issues: &issues)
            validateInquiryBlockProps(blockType: block.blockType, props: props, path: "\(path).props", issues: &issues)
        }
        if !block.unknownFields.isEmpty {
            walkRawJSON(.object(block.unknownFields), path: path, issues: &issues)
        }

        for (idx, child) in block.children.enumerated() {
            walkBlock(child, path: "\(path).children[\(idx)]", depth: depth + 1, state: &state, issues: &issues)
        }
    }

    private func walkRawJSON(
        _ value: AnyJSONValue,
        path: String,
        depth: Int = 1,
        issues: inout [ToneIRValidationIssue]
    ) {
        if depth > Self.maxRawJSONDepth {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "max_depth_exceeded",
                    message: "JSON nesting depth (\(depth)) exceeds maximum allowed depth (\(Self.maxRawJSONDepth))"
                )
            )
            return
        }
        switch value {
        case .null, .bool, .int, .double:
            break
        case let .string(text):
            checkStringXSS(path: path, value: text, issues: &issues)
        case let .array(items):
            for (idx, item) in items.enumerated() {
                walkRawJSON(item, path: "\(path)[\(idx)]", depth: depth + 1, issues: &issues)
            }
        case let .object(dict):
            for key in dict.keys.sorted() {
                guard let childVal = dict[key] else { continue }
                let childPath = "\(path).\(key)"
                if Self.containsXSSVector(key) {
                    issues.append(
                        ToneIRValidationIssue(
                            path: childPath,
                            code: "xss_key",
                            message: "Potential XSS vector detected in object key"
                        )
                    )
                }
                validateKeyedJSONValue(key: key, value: childVal, path: childPath, issues: &issues)
                walkRawJSON(childVal, path: childPath, depth: depth + 1, issues: &issues)
            }
        }
    }

    private func validateKeyedJSONValue(
        key: String,
        value: AnyJSONValue,
        path: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        if Self.singleFieldKeyNames.contains(key) {
            if let str = value.stringValue {
                validateFieldKey(path: path, value: str, issues: &issues)
            }
        } else if Self.listFieldKeyNames.contains(key) {
            if let items = value.arrayValue {
                for (idx, item) in items.enumerated() {
                    if let str = item.stringValue {
                        validateFieldKey(path: "\(path)[\(idx)]", value: str, issues: &issues)
                    }
                }
            }
        } else if key == "ontology_uri" {
            if let str = value.stringValue {
                validateOntologyURI(path: path, value: str, issues: &issues)
            }
        } else if key == "action_uri" {
            if let str = value.stringValue {
                validateActionURI(path: path, value: str, issues: &issues)
            }
        } else if key == "emit_event" {
            if let str = value.stringValue {
                validateEmitEvent(path: path, value: str, issues: &issues)
            }
        } else if key == "paper_size" {
            if let str = value.stringValue {
                validatePaperSize(path: path, value: str, issues: &issues)
            }
        }
    }

    private func validateFieldKey(
        path: String,
        value: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        checkStringXSS(path: path, value: value, issues: &issues)
        if !Self.matches(value, regex: Self.fieldKeyRegex) {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "invalid_field_key",
                    message: "Field key '\(value)' must match fld_* pattern"
                )
            )
        }
    }

    private func validateOntologyURI(
        path: String,
        value: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        checkStringXSS(path: path, value: value, issues: &issues)
        if value.contains("..") || !Self.matches(value, regex: Self.ontologyURIRegex) {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "invalid_ontology_uri",
                    message: "Invalid ontology:// URI '\(value)'"
                )
            )
        }
    }

    private func validateActionURI(
        path: String,
        value: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        checkStringXSS(path: path, value: value, issues: &issues)
        if value.contains("..") || !Self.matches(value, regex: Self.actionURIRegex) {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "invalid_action_uri",
                    message: "Invalid action:// URI '\(value)'"
                )
            )
        }
    }

    private func validatePaperSize(
        path: String,
        value: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        if !Self.allowedPaperSizes.contains(value) {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "invalid_paper_size",
                    message: "Unsupported paper_size '\(value)'; allowed values: A4, Letter"
                )
            )
        }
    }

    private func checkStringXSS(
        path: String,
        value: String,
        issues: inout [ToneIRValidationIssue]
    ) {
        if Self.containsXSSVector(value) {
            issues.append(
                ToneIRValidationIssue(
                    path: path,
                    code: "xss_payload",
                    message: "Potential XSS vector detected in Tone IR payload"
                )
            )
        }
    }

    private static func matches(_ text: String, regex: NSRegularExpression?) -> Bool {
        guard let regex else { return false }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }
}
