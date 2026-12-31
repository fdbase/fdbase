import FDBCore
import Foundation
import SwiftUI

/// Single resolved KPI metric entry produced by `ToneIROntologyRuntime` from server-side
/// `POST /api/v1/ontology/batch-query` aggregations.
public struct ToneIRResolvedMetricEntry: Sendable, Equatable, Hashable {
    public let label: String
    public let value: String
    public let delta: String?

    public init(label: String, value: String, delta: String? = nil) {
        self.label = label
        self.value = value
        self.delta = delta
    }
}

/// Mobile dynamic Ontology data-binding runtime for Tone IR (`tone.blocks/v1`).
///
/// Inspects Tone IR blocks with `binding.ontology_uri` / `binding.source` (`ontology://...`)
/// and `binding.metrics`, executes consolidated single-RTT `POST /api/v1/ontology/batch-query`
/// requests (bounded to `OntologyBatchQueryRequest.maxBatchQueryItems`), projects server-side
/// aggregations and object rows into `ToneIRDataBlocks`, and executes Kinetic Actions via
/// `POST /api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute`
/// with automatic post-action revalidation.
@Observable
@MainActor
public final class ToneIROntologyRuntime {
    public private(set) var isLoading: Bool = false
    public private(set) var lastError: HumanError?
    public private(set) var resolvedMetricsByBlockKey: [String: [ToneIRResolvedMetricEntry]] = [:]
    public private(set) var resolvedRowsByBlockKey: [String: [[AnyJSONValue]]] = [:]
    public private(set) var resolvedObjectsByBlockKey: [String: [OntologyObjectInstance]] = [:]

    @ObservationIgnored private let endpoint: ServerEndpoint
    @ObservationIgnored private let apiClient: any FDBAPIClientProtocol
    @ObservationIgnored private let defaultSpaceSlugProvider: @MainActor () -> String
    @ObservationIgnored private let locale: ErrorLocale
    @ObservationIgnored private let actionDispatcher: ToneIRActionDispatcher

    @ObservationIgnored private var lastDocument: ToneIRDocument?
    @ObservationIgnored private var lastFilters: [String: String] = [:]
    @ObservationIgnored private var trackedDocuments: [(document: ToneIRDocument, filters: [String: String])] = []
    private static let maxTrackedDocuments: Int = 16

    private static let decimalFormatter: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.numberStyle = .decimal
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.usesGroupingSeparator = true
        formatter.groupingSeparator = ","
        formatter.maximumFractionDigits = 2
        formatter.minimumFractionDigits = 0
        return formatter
    }()

    private static let integerFormatter: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.numberStyle = .decimal
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.usesGroupingSeparator = true
        formatter.groupingSeparator = ","
        formatter.maximumFractionDigits = 0
        return formatter
    }()

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        defaultSpaceSlug: String = "org-all",
        locale: ErrorLocale = .zh
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        let normalizedDefault = defaultSpaceSlug.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackSlug = normalizedDefault.isEmpty ? "org-all" : normalizedDefault
        self.defaultSpaceSlugProvider = { fallbackSlug }
        self.locale = locale
        self.actionDispatcher = ToneIRActionDispatcher(
            endpoint: endpoint,
            apiClient: apiClient,
            locale: locale
        )
    }

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        defaultSpaceSlugProvider: @escaping @MainActor () -> String?,
        locale: ErrorLocale = .zh
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.defaultSpaceSlugProvider = {
            let candidate = defaultSpaceSlugProvider()?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return candidate.isEmpty ? "org-all" : candidate
        }
        self.locale = locale
        self.actionDispatcher = ToneIRActionDispatcher(
            endpoint: endpoint,
            apiClient: apiClient,
            locale: locale
        )
    }

    /// Returns resolved server-side metric entries for `block` when available.
    public func metrics(for block: ToneIRBlock) -> [ToneIRResolvedMetricEntry]? {
        guard let key = Self.bindingKey(for: block) else { return nil }
        return resolvedMetricsByBlockKey[key]
    }

    /// Returns resolved server-side `DataGridBlock` rows for `block` when available.
    public func rows(for block: ToneIRBlock) -> [[AnyJSONValue]]? {
        guard let key = Self.bindingKey(for: block) else { return nil }
        return resolvedRowsByBlockKey[key]
    }

    /// Returns whether `document` contains at least one dynamic `ontology://` data binding.
    public static func documentHasDynamicBindings(_ document: ToneIRDocument) -> Bool {
        var found = false
        func visit(_ block: ToneIRBlock) {
            if found { return }
            if resolveOntologyURI(for: block) != nil && needsDynamicFetch(block) {
                found = true
                return
            }
            for child in block.children {
                visit(child)
            }
        }
        for top in document.topLevelBlocks {
            visit(top)
        }
        return found
    }

    /// Deterministic lookup key matching a Tone IR block to its resolved ontology batch query result.
    public static func bindingKey(for block: ToneIRBlock) -> String? {
        guard let uri = resolveOntologyURI(for: block) else { return nil }
        if let id = block.id?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
            return "\(id)::\(uri.rawURI)"
        }
        let metricsSig = (block.binding?.metrics ?? [])
            .map { "\($0.aggregate):\($0.fieldKey):\($0.label)" }
            .joined(separator: ",")
        let colsSig = block.columns.map(\.fieldKey).joined(separator: ",")
        return "\(block.type)::\(uri.rawURI)::\(metricsSig)::\(colsSig)"
    }

    /// Resolves all dynamic `ontology://` bindings in `document` via consolidated
    /// `POST /api/v1/ontology/batch-query` requests.
    public func resolveBindings(
        for document: ToneIRDocument,
        activeFilters: [String: String] = [:]
    ) async {
        lastDocument = document
        lastFilters = activeFilters
        recordTrackedDocument(document, filters: activeFilters)

        let descriptors = Self.collectBindingDescriptors(from: document)
        guard !descriptors.isEmpty else { return }

        isLoading = true
        lastError = nil
        defer { isLoading = false }

        let defaultSpace = defaultSpaceSlugProvider()
        let filterClauses: [OntologyQueryFilter] = activeFilters
            .keys
            .sorted()
            .compactMap { key in
                guard let val = activeFilters[key]?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !val.isEmpty else {
                    return nil
                }
                return OntologyQueryFilter(property: key, op: "eq", value: .string(val))
            }

        var descriptorByKey: [String: BlockBindingDescriptor] = [:]
        var allItems: [OntologyBatchQueryItem] = []
        allItems.reserveCapacity(descriptors.count)

        for descriptor in descriptors {
            descriptorByKey[descriptor.key] = descriptor
            let aggregates: [OntologyAggregateSpec] = descriptor.metrics.enumerated().map { idx, spec in
                let normalizedOp = Self.normalizeAggregateOp(spec.aggregate)
                let prop = spec.fieldKey.trimmingCharacters(in: .whitespacesAndNewlines)
                return OntologyAggregateSpec(
                    alias: Self.metricAlias(index: idx),
                    op: normalizedOp,
                    property: prop.isEmpty ? nil : prop
                )
            }
            let effectiveLimit = descriptor.wantsRows ? 50 : 1
            allItems.append(
                OntologyBatchQueryItem(
                    key: descriptor.key,
                    spaceSlug: descriptor.uri.spaceSlug ?? defaultSpace,
                    namespace: descriptor.uri.namespace,
                    objectType: descriptor.uri.objectType,
                    filters: filterClauses,
                    aggregates: aggregates,
                    limit: effectiveLimit
                )
            )
        }

        let batchLimit = OntologyBatchQueryRequest.maxBatchQueryItems
        var cursor = 0
        while cursor < allItems.count {
            let upper = min(cursor + batchLimit, allItems.count)
            let chunk = Array(allItems[cursor..<upper])
            cursor = upper

            let request = OntologyBatchQueryRequest(
                spaceSlug: defaultSpace,
                queries: chunk
            )

            do {
                let response = try await apiClient.batchQueryOntologyObjects(
                    endpoint: endpoint,
                    request: request
                )
                for itemResult in response.results {
                    let matchedKey: String? = itemResult.key
                        ?? (itemResult.index >= 0 && itemResult.index < chunk.count ? chunk[itemResult.index].key : nil)
                    guard let key = matchedKey,
                          let descriptor = descriptorByKey[key],
                          let queryResult = itemResult.result else {
                        continue
                    }

                    if !descriptor.metrics.isEmpty {
                        let resolved = Self.extractMetricEntries(
                            specs: descriptor.metrics,
                            result: queryResult
                        )
                        resolvedMetricsByBlockKey[key] = resolved
                    }

                    if descriptor.wantsRows {
                        resolvedObjectsByBlockKey[key] = queryResult.items
                        let projected = Self.projectRows(
                            items: queryResult.items,
                            columns: descriptor.columns,
                            fieldKeys: descriptor.fieldKeys
                        )
                        resolvedRowsByBlockKey[key] = projected
                    }
                }
            } catch {
                lastError = HumanError.present(anyError: error, locale: locale)
            }
        }
    }

    /// Clears cached resolved ontology metrics and rows while retaining tracked documents
    /// so a subsequent `invalidateAndRefresh()` can re-query fresh server-side values.
    public func invalidateCache() {
        resolvedMetricsByBlockKey.removeAll(keepingCapacity: true)
        resolvedRowsByBlockKey.removeAll(keepingCapacity: true)
        resolvedObjectsByBlockKey.removeAll(keepingCapacity: true)
        lastError = nil
    }

    /// Resets all cached bindings and tracked document state (e.g. when switching server or account).
    public func reset() {
        invalidateCache()
        lastDocument = nil
        lastFilters = [:]
        trackedDocuments.removeAll(keepingCapacity: false)
    }

    /// Invalidates cached ontology bindings and re-runs `POST /api/v1/ontology/batch-query`
    /// for `document` (or all tracked dynamic documents when `document` is `nil`).
    public func invalidateAndRefresh(document: ToneIRDocument? = nil) async {
        invalidateCache()
        if let document {
            let filters = trackedDocuments.first(where: { $0.document == document })?.filters
                ?? (lastDocument == document ? lastFilters : [:])
            await resolveBindings(for: document, activeFilters: filters)
            return
        }

        let snapshot = trackedDocuments
        if !snapshot.isEmpty {
            for entry in snapshot {
                await resolveBindings(for: entry.document, activeFilters: entry.filters)
            }
        } else if let lastDocument {
            await resolveBindings(for: lastDocument, activeFilters: lastFilters)
        }
    }

    /// Executes an Ontology Kinetic Action (`action://<namespace>/<action_type>`) via
    /// `POST /api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute`
    /// and automatically invalidates & refreshes resolved document bindings on success.
    @discardableResult
    public func executeAction(
        actionURI: String,
        params: [String: String] = [:],
        spaceSlug: String? = nil,
        refreshDocument: ToneIRDocument? = nil,
        autoRefresh: Bool = true
    ) async -> ToneIRActionOutcome {
        let resolvedSpace = spaceSlug?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveSpace = (resolvedSpace?.isEmpty == false) ? resolvedSpace : defaultSpaceSlugProvider()

        let outcome = await actionDispatcher.executeAction(
            actionURI: actionURI,
            params: params,
            defaultSpaceSlug: effectiveSpace
        )

        if case .succeeded = outcome, autoRefresh {
            await invalidateAndRefresh(document: refreshDocument)
        }
        return outcome
    }

    private func recordTrackedDocument(_ document: ToneIRDocument, filters: [String: String]) {
        guard Self.documentHasDynamicBindings(document) else { return }
        if let idx = trackedDocuments.firstIndex(where: { $0.document == document }) {
            trackedDocuments[idx] = (document, filters)
        } else {
            if trackedDocuments.count >= Self.maxTrackedDocuments {
                trackedDocuments.removeFirst()
            }
            trackedDocuments.append((document, filters))
        }
    }

    // MARK: - Internal Binding Extraction & Formatting

    private struct BlockBindingDescriptor {
        let key: String
        let uri: OntologyObjectURI
        let metrics: [ToneIRMetricSpec]
        let columns: [ToneIRColumn]
        let fieldKeys: [String]
        let wantsRows: Bool
    }

    private static func resolveOntologyURI(for block: ToneIRBlock) -> OntologyObjectURI? {
        guard let binding = block.binding else { return nil }
        return OntologyObjectURI.parse(binding.ontologyURI)
            ?? OntologyObjectURI.parse(binding.source)
    }

    private static func needsDynamicFetch(_ block: ToneIRBlock) -> Bool {
        guard let binding = block.binding else { return false }
        switch block.blockType {
        case .metricStrip:
            return block.items.isEmpty && !binding.metrics.isEmpty
        case .dataGridBlock:
            return block.rows.isEmpty
        default:
            return !binding.metrics.isEmpty
        }
    }

    private static func collectBindingDescriptors(from document: ToneIRDocument) -> [BlockBindingDescriptor] {
        var result: [BlockBindingDescriptor] = []
        var seenKeys: Set<String> = []

        func visit(_ block: ToneIRBlock) {
            if let uri = resolveOntologyURI(for: block),
               needsDynamicFetch(block),
               let key = bindingKey(for: block),
               !seenKeys.contains(key) {
                seenKeys.insert(key)
                let binding = block.binding
                let wantsRows = block.blockType == .dataGridBlock && block.rows.isEmpty
                result.append(
                    BlockBindingDescriptor(
                        key: key,
                        uri: uri,
                        metrics: binding?.metrics ?? [],
                        columns: block.columns,
                        fieldKeys: binding?.fieldKeys ?? [],
                        wantsRows: wantsRows
                    )
                )
            }
            for child in block.children {
                visit(child)
            }
        }

        for top in document.topLevelBlocks {
            visit(top)
        }
        return result
    }

    static func metricAlias(index: Int) -> String {
        "m_\(index)"
    }

    private static func normalizeAggregateOp(_ raw: String) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lower {
        case "count", "sum", "avg", "min", "max":
            return lower
        default:
            return "count"
        }
    }

    static func extractMetricEntries(
        specs: [ToneIRMetricSpec],
        result: OntologyQueryObjectsResult
    ) -> [ToneIRResolvedMetricEntry] {
        specs.enumerated().map { idx, spec in
            let alias = metricAlias(index: idx)
            let op = normalizeAggregateOp(spec.aggregate)
            let field = spec.fieldKey.trimmingCharacters(in: .whitespacesAndNewlines)

            let rawValue: AnyJSONValue? = result.aggregations[alias]
                ?? result.aggregations["\(op)_\(field)"]
                ?? (!field.isEmpty ? result.aggregations[field] : nil)
                ?? (op == "count" ? .int(Int64(result.total)) : nil)

            let formatted = rawValue.map(formatMetricValue) ?? "—"
            return ToneIRResolvedMetricEntry(label: spec.label, value: formatted, delta: nil)
        }
    }

    static func projectRows(
        items: [OntologyObjectInstance],
        columns: [ToneIRColumn],
        fieldKeys: [String]
    ) -> [[AnyJSONValue]] {
        let keys: [String]
        if !columns.isEmpty {
            keys = columns.map(\.fieldKey)
        } else if !fieldKeys.isEmpty {
            keys = fieldKeys
        } else {
            return items.map { [.string($0.title)] }
        }

        return items.map { obj in
            keys.map { key in
                if let val = obj.properties[key] {
                    return val
                }
                if key == "id" {
                    return .string(obj.id)
                }
                if key == "title" {
                    return .string(obj.title)
                }
                return .null
            }
        }
    }

    public static func formatMetricValue(_ value: AnyJSONValue) -> String {
        switch value {
        case .null:
            return "—"
        case let .int(i):
            return formatInteger(Int64(i))
        case let .double(d):
            if d.isNaN || d.isInfinite {
                return "—"
            }
            if d.rounded() == d && abs(d) < 1_000_000_000_000 {
                return formatInteger(Int64(d))
            }
            return decimalFormatter.string(from: NSNumber(value: d)) ?? String(format: "%.2f", d)
        case let .string(s):
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "—" : trimmed
        case let .bool(b):
            return b ? "是" : "否"
        case let .array(arr):
            return formatInteger(Int64(arr.count))
        case let .object(dict):
            if let display = dict["display"]?.stringValue ?? dict["value"]?.displayString {
                return display
            }
            return "—"
        }
    }

    private static func formatInteger(_ value: Int64) -> String {
        integerFormatter.string(from: NSNumber(value: value)) ?? "\(value)"
    }
}

public extension EnvironmentValues {
    @Entry var toneIROntologyRuntime: ToneIROntologyRuntime? = nil
}

public extension View {
    /// Injects a `ToneIROntologyRuntime` into the SwiftUI environment so `ToneIRDocumentView`
    /// and `ToneIRDataBlocks` (`MetricStrip`, `DataGridBlock`) automatically resolve and render
    /// live server-side `ontology://` bindings via `POST /api/v1/ontology/batch-query`.
    func toneIROntologyRuntime(_ runtime: ToneIROntologyRuntime?) -> some View {
        environment(\.toneIROntologyRuntime, runtime)
    }
}
