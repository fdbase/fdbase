import FDBCore
import Foundation

public enum OntologyPane: String, Sendable, Equatable, Hashable {
    case objects
    case objectDetail
}

public struct OntologyLinkedGroup: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { linkType.id }
    public let linkType: OntologyLinkTypeDef
    public let objects: [OntologyObjectInstance]

    public init(linkType: OntologyLinkTypeDef, objects: [OntologyObjectInstance]) {
        self.linkType = linkType
        self.objects = objects
    }
}

@Observable
@MainActor
public final class OntologyViewModel {
    public var pane: OntologyPane = .objects
    public var spaces: [SpaceSummary] = []
    public var selectedSpaceSlug: String?
    public var schemas: [OntologySchemaRecord] = []
    public var selectedSchema: OntologySchemaRecord?
    public var selectedObjectType: OntologyObjectTypeDef?
    public var objects: [OntologyObjectInstance] = []
    public var totalObjects: Int = 0

    // Object detail & linked traversal
    public var activeObject: OntologyObjectInstance?
    public private(set) var objectHistoryStack: [OntologyObjectInstance] = []
    public var linkedGroups: [OntologyLinkedGroup] = []
    public var isLoadingLinks: Bool = false

    // Kinetic Action execution sheet & audit ledger
    public var selectedAction: OntologyActionTypeDef?
    public var actionParameterDrafts: [String: String] = [:]
    public var isExecutingAction: Bool = false
    public var actionResult: OntologyActionExecuteResponse?
    public var actionError: HumanError?
    public var recentExecutions: [OntologyActionExecutionRecord] = []

    public var isLoading: Bool = false
    public var error: HumanError?

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let onOpenDeepLink: (@MainActor (String) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?

    @ObservationIgnored
    private var linkedGroupsCache: [String: [OntologyLinkedGroup]] = [:]
    @ObservationIgnored
    private var backgroundLinksTask: Task<Void, Never>?

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.onOpenDeepLink = onOpenDeepLink
        self.onSessionExpired = onSessionExpired
    }

    public var availableObjectTypes: [OntologyObjectTypeDef] {
        selectedSchema?.effectiveSchema.objectTypes ?? []
    }

    public var availableActions: [OntologyActionTypeDef] {
        selectedSchema?.effectiveSchema.actionTypes ?? []
    }

    public func load(
        initialSpaceSlug: String? = nil,
        initialNamespace: String? = nil,
        initialObjectType: String? = nil,
        initialObjectID: String? = nil
    ) async {
        isLoading = true
        error = nil

        do {
            let fetchedSpaces = try await apiClient.listSpaces(endpoint: endpoint)
            spaces = fetchedSpaces
            let resolvedSlug = ResilientDecode.nonBlank(initialSpaceSlug)
                ?? selectedSpaceSlug
                ?? fetchedSpaces.first?.slug

            guard let slug = resolvedSlug else {
                isLoading = false
                return
            }

            selectedSpaceSlug = slug
            await loadSchemas(
                spaceSlug: slug,
                preferredNamespace: initialNamespace,
                preferredObjectType: initialObjectType,
                preferredObjectID: initialObjectID
            )
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func selectSpace(slug: String) async {
        selectedSpaceSlug = slug
        pane = .objects
        activeObject = nil
        objectHistoryStack = []
        linkedGroups = []
        linkedGroupsCache.removeAll(keepingCapacity: true)
        backgroundLinksTask?.cancel()
        backgroundLinksTask = nil
        await loadSchemas(spaceSlug: slug)
    }

    public func selectSchema(_ schema: OntologySchemaRecord) async {
        selectedSchema = schema
        selectedObjectType = schema.effectiveSchema.objectTypes.first
        pane = .objects
        activeObject = nil
        objectHistoryStack = []
        linkedGroups = []
        backgroundLinksTask?.cancel()
        backgroundLinksTask = nil
        await loadObjectsAndExecutions()
    }

    public func selectObjectType(_ objectType: OntologyObjectTypeDef) async {
        selectedObjectType = objectType
        pane = .objects
        activeObject = nil
        objectHistoryStack = []
        linkedGroups = []
        backgroundLinksTask?.cancel()
        backgroundLinksTask = nil
        await loadObjectsAndExecutions()
    }

    public func openObject(_ instance: OntologyObjectInstance) async {
        guard let slug = selectedSpaceSlug else { return }
        backgroundLinksTask?.cancel()
        backgroundLinksTask = nil

        if pane == .objectDetail,
           let previous = activeObject,
           previous.id != instance.id
            || previous.objectType != instance.objectType
            || previous.namespace != instance.namespace {
            objectHistoryStack.append(previous)
        }

        pane = .objectDetail
        activeObject = instance
        let cacheKey = Self.linksCacheKey(spaceSlug: slug, object: instance)
        linkedGroups = linkedGroupsCache[cacheKey] ?? []
        isLoading = true
        error = nil

        do {
            let fresh = try await apiClient.fetchOntologyObject(
                endpoint: endpoint,
                spaceSlug: slug,
                namespace: instance.namespace,
                objectType: instance.objectType,
                objectID: instance.id
            )
            activeObject = fresh
            isLoading = false
            await loadOutgoingLinks(spaceSlug: slug, object: fresh)
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    /// Refreshes the currently viewed object detail and its outgoing links without altering `objectHistoryStack`.
    public func refreshActiveObject() async {
        guard let slug = selectedSpaceSlug, let current = activeObject else { return }
        backgroundLinksTask?.cancel()
        backgroundLinksTask = nil
        isLoading = true
        error = nil

        do {
            let fresh = try await apiClient.fetchOntologyObject(
                endpoint: endpoint,
                spaceSlug: slug,
                namespace: current.namespace,
                objectType: current.objectType,
                objectID: current.id
            )
            activeObject = fresh
            isLoading = false
            await loadOutgoingLinks(spaceSlug: slug, object: fresh)
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func presentActionSheet(_ action: OntologyActionTypeDef) {
        selectedAction = action
        actionResult = nil
        actionError = nil
        var drafts: [String: String] = [:]
        for param in action.parameters {
            if let active = activeObject,
               param.objectType == active.objectType || param.name == "id" || param.name == "object_id" {
                drafts[param.name] = active.id
            } else if let defVal = param.defaultValue {
                drafts[param.name] = TableRecord.formatJSONValue(defVal)
            } else {
                drafts[param.name] = ""
            }
        }
        actionParameterDrafts = drafts
    }

    public func executeSelectedAction(dryRun: Bool) async {
        guard let slug = selectedSpaceSlug,
              let schema = selectedSchema,
              let action = selectedAction,
              !isExecutingAction else {
            return
        }

        isExecutingAction = true
        actionError = nil
        actionResult = nil

        var params: [String: AnyJSONValue] = [:]
        for param in action.parameters {
            let raw = (actionParameterDrafts[param.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if raw.isEmpty {
                if param.required {
                    isExecutingAction = false
                    actionError = HumanError(
                        title: "请补充必填参数",
                        message: "参数「\(param.localizedLabel)」不能为空。",
                        recoveryAction: .fixInput,
                        diagnostic: "ontology_action_missing_param=\(param.name)"
                    )
                    return
                }
                continue
            }
            params[param.name] = Self.coerceParamValue(raw, type: param.type)
        }

        do {
            let result = try await apiClient.executeOntologyAction(
                endpoint: endpoint,
                spaceSlug: slug,
                namespace: schema.namespace,
                actionType: action.id,
                request: OntologyActionExecuteRequest(parameters: params, dryRun: dryRun)
            )
            actionResult = result
            isExecutingAction = false

            if !dryRun {
                recentExecutions = (try? await apiClient.listOntologyActionExecutions(
                    endpoint: endpoint,
                    spaceSlug: slug,
                    namespace: schema.namespace,
                    limit: 20
                )) ?? recentExecutions
            }
        } catch {
            let presented = HumanError.present(anyError: error)
            isExecutingAction = false
            actionError = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    public func openApproval(id approvalID: String?) {
        selectedAction = nil
        if let id = ResilientDecode.nonBlank(approvalID) {
            onOpenDeepLink?("fdb://approvals/\(id)")
        } else {
            onOpenDeepLink?("fdb://approvals")
        }
    }

    @discardableResult
    public func navigateUp() -> Bool {
        if pane == .objectDetail {
            backgroundLinksTask?.cancel()
            backgroundLinksTask = nil
            error = nil

            if let previous = objectHistoryStack.popLast() {
                activeObject = previous
                if let slug = selectedSpaceSlug {
                    let cacheKey = Self.linksCacheKey(spaceSlug: slug, object: previous)
                    if let cached = linkedGroupsCache[cacheKey] {
                        linkedGroups = cached
                        isLoadingLinks = false
                    } else {
                        linkedGroups = []
                        backgroundLinksTask = Task { @MainActor [weak self] in
                            await self?.loadOutgoingLinks(spaceSlug: slug, object: previous)
                        }
                    }
                } else {
                    linkedGroups = []
                }
                return true
            }

            pane = .objects
            activeObject = nil
            linkedGroups = []
            return true
        }
        return false
    }

    /// Resolves a calm space display name instead of exposing raw technical slugs on L0 headers.
    public func spaceDisplayName(for slug: String?) -> String? {
        guard let trimmed = slug?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if let matched = spaces.first(where: { $0.slug == trimmed }), !matched.name.isEmpty {
            return matched.name
        }
        return Self.humanizeIdentifier(trimmed, fallback: "工作空间")
    }

    /// Resolves a calm L0 title for an ontology schema namespace.
    public func namespaceDisplayTitle(for schema: OntologySchemaRecord) -> String {
        let normalized = schema.namespace.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let knownNamespaces: [String: String] = [
            "default": "默认模型",
            "core": "核心模型",
            "procurement": "采购模型",
            "supply": "供应链模型",
            "supply_chain": "供应链模型",
            "crm": "客户关系",
            "sales": "销售管理",
            "finance": "财务管理",
            "hr": "人事管理",
            "ops": "运营管理",
            "operations": "运营管理",
            "engineering": "研发管理",
            "project": "项目管理",
            "projects": "项目管理",
            "support": "客户支持",
        ]
        if let mapped = knownNamespaces[normalized] {
            return mapped
        }
        if let desc = ResilientDecode.nonBlank(schema.effectiveSchema.description), desc.count <= 16 {
            return desc
        }
        return Self.humanizeIdentifier(schema.namespace, fallback: "业务模型")
    }

    /// Resolves a localized L0 display title for an object type ID across loaded schemas.
    public func objectTypeDisplayTitle(for objectTypeID: String) -> String {
        if let def = selectedSchema?.effectiveSchema.objectTypes.first(where: { $0.id == objectTypeID }) {
            let localized = def.localizedTitle
            if localized != objectTypeID {
                return localized
            }
        }
        for schema in schemas {
            if let def = schema.effectiveSchema.objectTypes.first(where: { $0.id == objectTypeID }) {
                let localized = def.localizedTitle
                if localized != objectTypeID {
                    return localized
                }
            }
        }
        return Self.humanizeIdentifier(objectTypeID, fallback: "业务实体")
    }

    /// Resolves a localized L0 display title for an action type ID across loaded schemas.
    public func actionDisplayTitle(for actionTypeID: String) -> String {
        if let def = selectedSchema?.effectiveSchema.actionTypes.first(where: { $0.id == actionTypeID }) {
            let localized = def.localizedTitle
            if localized != actionTypeID {
                return localized
            }
        }
        for schema in schemas {
            if let def = schema.effectiveSchema.actionTypes.first(where: { $0.id == actionTypeID }) {
                let localized = def.localizedTitle
                if localized != actionTypeID {
                    return localized
                }
            }
        }
        return Self.humanizeIdentifier(actionTypeID, fallback: "业务操作")
    }

    public static func isTruthyBool(_ raw: String?) -> Bool {
        let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "true" || lower == "1" || lower == "是" || lower == "yes"
    }

    private static func humanizeIdentifier(_ raw: String, fallback: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        if trimmed.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }) {
            return trimmed
        }
        let cleaned = trimmed
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: ".", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .map { $0.prefix(1).uppercased() + $0.dropFirst().lowercased() }
            .joined(separator: " ")
        return cleaned.isEmpty ? fallback : cleaned
    }

    private static func linksCacheKey(spaceSlug: String, object: OntologyObjectInstance) -> String {
        "\(spaceSlug)::\(object.namespace)::\(object.objectType)::\(object.id)"
    }

    public func propertyLabel(for key: String, objectTypeID: String) -> String {
        if let def = selectedSchema?.effectiveSchema.objectTypes.first(where: { $0.id == objectTypeID }),
           let prop = def.properties.first(where: { $0.key == key }) {
            return prop.localizedLabel
        }
        return key
    }

    public func clearError() {
        error = nil
    }

    public static func coerceParamValue(_ raw: String, type: String) -> AnyJSONValue {
        switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "int", "integer":
            if let num = Int64(raw) { return .int(num) }
            return .string(raw)
        case "number", "float", "double", "decimal":
            if let num = Double(raw) { return .double(num) }
            return .string(raw)
        case "bool", "boolean":
            let lower = raw.lowercased()
            return .bool(lower == "true" || lower == "1" || lower == "是" || lower == "yes")
        default:
            return .string(raw)
        }
    }

    public static func executionStatusLabel(_ status: String) -> String {
        switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "dry_run": return "预演通过"
        case "pending_approval": return "待审批"
        case "succeeded": return "已执行"
        case "rejected": return "已拒绝"
        case "failed": return "执行失败"
        case "rolled_back": return "已回滚"
        default: return "处理中"
        }
    }

    // MARK: - Private Helpers

    private func loadSchemas(
        spaceSlug: String,
        preferredNamespace: String? = nil,
        preferredObjectType: String? = nil,
        preferredObjectID: String? = nil
    ) async {
        isLoading = true
        error = nil

        do {
            let fetchedSchemas = try await apiClient.listOntologySchemas(endpoint: endpoint, spaceSlug: spaceSlug)
            schemas = fetchedSchemas
            let chosenSchema: OntologySchemaRecord?
            if let ns = ResilientDecode.nonBlank(preferredNamespace) {
                chosenSchema = fetchedSchemas.first { $0.namespace == ns } ?? fetchedSchemas.first
            } else {
                chosenSchema = fetchedSchemas.first
            }
            selectedSchema = chosenSchema

            if let schema = chosenSchema {
                if let typeID = ResilientDecode.nonBlank(preferredObjectType) {
                    selectedObjectType = schema.effectiveSchema.objectTypes.first { $0.id == typeID }
                        ?? schema.effectiveSchema.objectTypes.first
                } else {
                    selectedObjectType = schema.effectiveSchema.objectTypes.first
                }

                await loadObjectsAndExecutions()

                if let targetID = ResilientDecode.nonBlank(preferredObjectID),
                   let targetType = ResilientDecode.nonBlank(preferredObjectType) ?? selectedObjectType?.id {
                    let stub = objects.first { $0.id == targetID }
                        ?? OntologyObjectInstance(
                            namespace: schema.namespace,
                            objectType: targetType,
                            id: targetID
                        )
                    await openObject(stub)
                }
            } else {
                selectedObjectType = nil
                objects = []
                totalObjects = 0
                recentExecutions = []
                isLoading = false
            }
        } catch {
            let presented = HumanError.present(anyError: error)
            isLoading = false
            self.error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    private func loadObjectsAndExecutions() async {
        guard let slug = selectedSpaceSlug,
              let schema = selectedSchema,
              let objectType = selectedObjectType else {
            objects = []
            totalObjects = 0
            isLoading = false
            return
        }

        isLoading = true
        error = nil
        let currentEndpoint = endpoint
        let client = apiClient

        async let queryTask: Result<OntologyQueryObjectsResult, any Error> = {
            do {
                return .success(
                    try await client.queryOntologyObjects(
                        endpoint: currentEndpoint,
                        spaceSlug: slug,
                        namespace: schema.namespace,
                        objectType: objectType.id,
                        request: OntologyQueryObjectsRequest(limit: 50, offset: 0)
                    )
                )
            } catch {
                return .failure(error)
            }
        }()

        async let execTask: [OntologyActionExecutionRecord] = {
            (try? await client.listOntologyActionExecutions(
                endpoint: currentEndpoint,
                spaceSlug: slug,
                namespace: schema.namespace,
                limit: 15
            )) ?? []
        }()

        let queryResult = await queryTask
        recentExecutions = await execTask

        switch queryResult {
        case let .success(result):
            objects = result.items
            totalObjects = result.total
            isLoading = false
            error = nil
        case let .failure(err):
            let presented = HumanError.present(anyError: err)
            isLoading = false
            error = presented
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }

    private func loadOutgoingLinks(spaceSlug: String, object: OntologyObjectInstance) async {
        guard let schema = selectedSchema else { return }
        let outgoing = schema.effectiveSchema.linkTypes.filter { $0.from == object.objectType }
        let cacheKey = Self.linksCacheKey(spaceSlug: spaceSlug, object: object)
        guard !outgoing.isEmpty else {
            linkedGroupsCache[cacheKey] = []
            if activeObject?.id == object.id {
                linkedGroups = []
            }
            return
        }

        isLoadingLinks = true
        let currentEndpoint = endpoint
        let client = apiClient
        let groups = await withTaskGroup(of: (Int, OntologyLinkedGroup?).self) { group in
            for (index, linkType) in outgoing.enumerated() {
                group.addTask {
                    guard let result = try? await client.traverseOntologyLinks(
                        endpoint: currentEndpoint,
                        spaceSlug: spaceSlug,
                        namespace: object.namespace,
                        linkType: linkType.id,
                        request: OntologyTraverseLinksRequest(fromIDs: [object.id], limit: 20)
                    ), !result.items.isEmpty else {
                        return (index, nil)
                    }
                    return (index, OntologyLinkedGroup(linkType: linkType, objects: result.items))
                }
            }

            var indexedGroups: [(Int, OntologyLinkedGroup)] = []
            for await (index, maybeGroup) in group {
                if let resolved = maybeGroup {
                    indexedGroups.append((index, resolved))
                }
            }
            return indexedGroups.sorted { $0.0 < $1.0 }.map(\.1)
        }

        linkedGroupsCache[cacheKey] = groups
        if activeObject?.id == object.id
            && activeObject?.objectType == object.objectType
            && activeObject?.namespace == object.namespace {
            linkedGroups = groups
            isLoadingLinks = false
        }
    }
}
