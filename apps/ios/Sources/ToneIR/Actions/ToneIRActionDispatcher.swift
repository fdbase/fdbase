import FDBCore
import Foundation
import SwiftUI
import ToneUI

/// Executes real interactive actions dispatched from L1 Tone IR blocks (`RunAgentButton`,
/// `FormBlock`, `ApprovalActionCard`, `ExportDocButton`) against the authenticated host API:
/// - `action://<namespace>/<action_type>` -> `POST /api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute`
/// - `/api/v1/ext/routes/<slug>/...` -> controlled plugin proxy `POST` validated by `ToneIREndpointValidator`
/// - Direct approval decisions (`onApprove` / `onReject`) -> `POST /api/v1/approvals/{id}/decide` when no custom URI is attached
public struct ToneIRActionDispatcher: Sendable {
    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let locale: ErrorLocale

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        locale: ErrorLocale = .zh
    ) {
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.locale = locale
    }

    public func executeAction(
        actionURI: String,
        params: [String: String] = [:],
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil
    ) async -> ToneIRActionOutcome {
        let trimmed = actionURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failed(
                error: HumanError(
                    title: locale == .zh ? "暂无法执行此操作" : "Action unavailable",
                    message: locale == .zh
                        ? "当前按钮未绑定可执行的动作地址。"
                        : "This button does not have a valid action target.",
                    recoveryAction: .dismiss,
                    diagnostic: "empty_action_uri"
                )
            )
        }

        if let parsedOntology = OntologyActionURI.parse(trimmed) {
            return await executeOntology(
                uri: parsedOntology,
                params: params,
                defaultSpaceSlug: defaultSpaceSlug
            )
        }

        if trimmed.hasPrefix("/") {
            return await executeExtensionRoute(
                rawRoute: trimmed,
                params: params,
                expectedExtensionID: expectedExtensionID
            )
        }

        return .failed(
            error: HumanError(
                title: locale == .zh ? "已拦截不安全的操作" : "Unsafe action blocked",
                message: locale == .zh
                    ? "该操作地址不符合移动端安全规范。"
                    : "This action target is not allowed on mobile.",
                recoveryAction: .dismiss,
                diagnostic: "unsupported_action_target"
            )
        )
    }

    public func executeApprovalDecision(
        blockID: String,
        actionURI: String?,
        approved: Bool,
        note: String?,
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil
    ) async -> ToneIRActionOutcome {
        let trimmedURI = actionURI?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmedURI.isEmpty {
            var params: [String: String] = [
                "block_id": blockID,
                "decision": approved ? "approve" : "reject",
            ]
            if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                params["note"] = note.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return await executeAction(
                actionURI: trimmedURI,
                params: params,
                defaultSpaceSlug: defaultSpaceSlug,
                expectedExtensionID: expectedExtensionID
            )
        }

        let trimmedID = blockID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedID.isEmpty else {
            return .failed(
                error: HumanError(
                    title: locale == .zh ? "无法提交审批" : "Unable to submit approval",
                    message: locale == .zh ? "缺少审批记录标识。" : "Missing approval identifier.",
                    recoveryAction: .dismiss,
                    diagnostic: "missing_approval_id"
                )
            )
        }

        do {
            let decision = ApprovalDecision(
                decision: approved ? .approve : .reject,
                note: note
            )
            _ = try await apiClient.decideApproval(
                endpoint: endpoint,
                approvalID: trimmedID,
                decision: decision,
                idempotencyKey: UUID().uuidString
            )
            let message = approved
                ? (locale == .zh ? "已批准该操作。" : "Action approved.")
                : (locale == .zh ? "已拒绝该操作。" : "Action rejected.")
            return .succeeded(message: message)
        } catch {
            return .failed(error: HumanError.present(anyError: error, locale: locale))
        }
    }

    public func executeFormSubmit(
        blockID: String,
        actionURI: String?,
        values: [String: String],
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil
    ) async -> ToneIRActionOutcome {
        let trimmedURI = actionURI?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmedURI.isEmpty else {
            return .failed(
                error: HumanError(
                    title: locale == .zh ? "表单暂无法提交" : "Form submission unavailable",
                    message: locale == .zh
                        ? "当前表单未配置提交地址。"
                        : "This form does not specify a submission target.",
                    recoveryAction: .dismiss,
                    diagnostic: "form_missing_action_uri:\(blockID)"
                )
            )
        }
        return await executeAction(
            actionURI: trimmedURI,
            params: values,
            defaultSpaceSlug: defaultSpaceSlug,
            expectedExtensionID: expectedExtensionID
        )
    }

    // MARK: - Private Executors

    private func executeOntology(
        uri: OntologyActionURI,
        params: [String: String],
        defaultSpaceSlug: String?
    ) async -> ToneIRActionOutcome {
        let spaceSlug = Self.resolveSpaceSlug(params: params, defaultSpaceSlug: defaultSpaceSlug)
        var jsonParams: [String: AnyJSONValue] = [:]
        for (key, value) in params where key != "space_slug" && key != "space" {
            jsonParams[key] = .string(value)
        }

        do {
            let response = try await apiClient.executeOntologyAction(
                endpoint: endpoint,
                spaceSlug: spaceSlug,
                namespace: uri.namespace,
                actionType: uri.actionType,
                request: OntologyActionExecuteRequest(parameters: jsonParams, dryRun: false)
            )

            if response.isPendingApproval {
                let message = locale == .zh
                    ? "操作已提交审批确认，请前往审批中心处理。"
                    : "Submitted for approval confirmation. Review it in Approvals."
                return .pendingApproval(approvalID: response.approvalID, message: message)
            }

            let normalizedStatus = response.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalizedStatus == "rejected" || normalizedStatus == "failed" {
                return .failed(
                    error: HumanError(
                        title: locale == .zh ? "操作未能执行" : "Action could not be completed",
                        message: locale == .zh
                            ? "服务端校验未通过或当前状态不允许执行该操作。"
                            : "The server rejected this action. Please review the details and try again.",
                        recoveryAction: .fixInput,
                        diagnostic: response.error ?? "ontology_action_\(normalizedStatus)"
                    )
                )
            }

            let message = locale == .zh ? "操作已执行完成。" : "Action completed."
            return .succeeded(message: message)
        } catch {
            return .failed(error: HumanError.present(anyError: error, locale: locale))
        }
    }

    private func executeExtensionRoute(
        rawRoute: String,
        params: [String: String],
        expectedExtensionID: String?
    ) async -> ToneIRActionOutcome {
        let validatedRoute: ValidatedToneIREndpoint
        switch ToneIREndpointValidator.validate(rawRoute, expectedExtensionID: expectedExtensionID) {
        case let .valid(route):
            validatedRoute = route
        case let .invalid(reason):
            return .failed(
                error: HumanError(
                    title: locale == .zh ? "已拦截不安全的操作" : "Unsafe route blocked",
                    message: locale == .zh
                        ? "扩展动作路径未通过安全校验，已停止执行。"
                        : "The extension action route did not pass security validation.",
                    recoveryAction: .dismiss,
                    diagnostic: reason
                )
            )
        }

        let lowerSubpath = validatedRoute.subpath.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let explicitMethod = params["method"]?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let isMobileReadOnly = lowerSubpath == "mobile" || lowerSubpath.hasPrefix("mobile/")
        let useGET = isMobileReadOnly || explicitMethod == "GET"

        var queryItems = validatedRoute.queryParams.map { URLQueryItem(name: $0.name, value: $0.value) }
        let bodyData: Data?
        let idempotencyKey: String?

        if useGET {
            for key in params.keys.sorted() {
                if key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "method" {
                    continue
                }
                guard let rawValue = params[key] else { continue }
                let trimmedVal = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedVal.isEmpty else { continue }
                queryItems.append(URLQueryItem(name: key, value: trimmedVal))
            }
            bodyData = nil
            idempotencyKey = nil
        } else {
            var jsonBody: [String: AnyJSONValue] = [:]
            for (k, v) in params {
                if k.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "method" {
                    continue
                }
                jsonBody[k] = .string(v)
            }
            if jsonBody.isEmpty {
                bodyData = Data("{}".utf8)
            } else {
                bodyData = try? JSONEncoder().encode(jsonBody)
            }
            idempotencyKey = UUID().uuidString
        }

        do {
            let data = try await apiClient.invokeExtensionRoute(
                endpoint: endpoint,
                slug: validatedRoute.slug,
                path: validatedRoute.subpath,
                method: useGET ? "GET" : "POST",
                queryItems: queryItems,
                bodyData: bodyData,
                idempotencyKey: idempotencyKey,
                extraHeaders: [:]
            )

            if let responseObj = Self.decodeJSONObject(data) {
                if useGET && Self.isToneIRDocumentPayload(responseObj) {
                    switch DefaultToneIRValidator.shared.parseAndValidate(data) {
                    case let .valid(doc, _, _):
                        let message = locale == .zh ? "视图已更新。" : "View updated."
                        return .loadedDocument(document: doc, message: message)
                    case let .invalid(issues):
                        let diag = issues.map { "\($0.code) @ \($0.path)" }.joined(separator: "; ")
                        return .failed(
                            error: HumanError(
                                title: locale == .zh ? "视图内容未通过安全校验" : "View failed security validation",
                                message: locale == .zh
                                    ? "返回的扩展视图存在不安全内容，已自动拦截。"
                                    : "The returned extension view did not pass mobile security checks.",
                                recoveryAction: .dismiss,
                                diagnostic: diag.isEmpty ? "tone_ir_validation_failed" : diag
                            )
                        )
                    }
                }

                let status = responseObj["status"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                let requiresApproval = responseObj["requires_approval"]?.boolValue ?? false
                let approvalID = responseObj["approval_id"]?.displayString
                if requiresApproval || status == "pending_approval" {
                    let message = locale == .zh
                        ? "操作已提交审批确认，请前往审批中心处理。"
                        : "Submitted for approval confirmation. Review it in Approvals."
                    return .pendingApproval(approvalID: approvalID, message: message)
                }
                if let customMessage = responseObj["message"]?.stringValue,
                   !customMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   !DefaultToneIRValidator.containsXSSVector(customMessage) {
                    return .succeeded(message: customMessage)
                }
            }

            return .succeeded(message: locale == .zh ? "操作已执行完成。" : "Action completed.")
        } catch {
            return .failed(error: HumanError.present(anyError: error, locale: locale))
        }
    }

    private static func isToneIRDocumentPayload(_ object: [String: AnyJSONValue]) -> Bool {
        if let schemaVersion = object["schema_version"]?.stringValue,
           !schemaVersion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        return object["root"] != nil || object["blocks"] != nil
    }

    private static func resolveSpaceSlug(params: [String: String], defaultSpaceSlug: String?) -> String {
        let candidates = [
            params["space_slug"],
            params["space"],
            defaultSpaceSlug,
        ]
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return "org-all"
    }

    private static func decodeJSONObject(_ data: Data) -> [String: AnyJSONValue]? {
        guard !data.isEmpty,
              let decoded = try? JSONDecoder().decode(AnyJSONValue.self, from: data),
              case let .object(dict) = decoded else {
            return nil
        }
        return dict
    }
}

/// Shareable document export artifact produced by `ToneIRActionSession` / `ExportDocButton`.
public struct ToneIRExportPayload: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let filename: String
    public let format: String
    public let paperSize: String
    public let content: String

    public init(
        id: String = UUID().uuidString,
        filename: String,
        format: String,
        paperSize: String,
        content: String
    ) {
        self.id = id
        self.filename = filename
        self.format = format
        self.paperSize = paperSize
        self.content = content
    }
}

/// Stateful `@MainActor` session coordinating live `ToneIRCallbacks` execution, in-flight
/// progress, HITL approval handoffs, and calm result feedback banners.
@Observable
@MainActor
public final class ToneIRActionSession {
    public var isExecuting: Bool = false
    public var outcome: ToneIRActionOutcome?
    public var exportedPayload: ToneIRExportPayload?

    @ObservationIgnored private let dispatcher: ToneIRActionDispatcher
    @ObservationIgnored private weak var ontologyRuntime: ToneIROntologyRuntime?
    @ObservationIgnored private let refreshesOntologyOnSuccess: Bool

    public init(
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        locale: ErrorLocale = .zh,
        ontologyRuntime: ToneIROntologyRuntime? = nil,
        refreshesOntologyOnSuccess: Bool = true
    ) {
        self.dispatcher = ToneIRActionDispatcher(
            endpoint: endpoint,
            apiClient: apiClient,
            locale: locale
        )
        self.ontologyRuntime = ontologyRuntime
        self.refreshesOntologyOnSuccess = refreshesOntologyOnSuccess
    }

    public func clearOutcome() {
        outcome = nil
        exportedPayload = nil
    }

    @discardableResult
    public func runAction(
        actionURI: String,
        params: [String: String] = [:],
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)? = nil,
        onActionSucceeded: (@MainActor () async -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) async -> ToneIRActionOutcome? {
        let trimmed = actionURI.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("fdb://") {
            onOpenDeepLink?(trimmed)
            return nil
        }

        guard !isExecuting else { return nil }
        isExecuting = true
        outcome = nil

        let result: ToneIRActionOutcome
        let alreadyRefreshedOntology: Bool
        if let ontologyRuntime, OntologyActionURI.parse(trimmed) != nil {
            result = await ontologyRuntime.executeAction(
                actionURI: trimmed,
                params: params,
                spaceSlug: defaultSpaceSlug,
                autoRefresh: refreshesOntologyOnSuccess
            )
            alreadyRefreshedOntology = refreshesOntologyOnSuccess
        } else {
            result = await dispatcher.executeAction(
                actionURI: trimmed,
                params: params,
                defaultSpaceSlug: defaultSpaceSlug,
                expectedExtensionID: expectedExtensionID
            )
            alreadyRefreshedOntology = false
        }
        await finish(
            result: result,
            alreadyRefreshedOntology: alreadyRefreshedOntology,
            onDocumentUpdated: onDocumentUpdated,
            onActionSucceeded: onActionSucceeded,
            onPendingApprovalCreated: onPendingApprovalCreated,
            onSessionExpired: onSessionExpired
        )
        return result
    }

    @discardableResult
    public func submitForm(
        blockID: String,
        actionURI: String?,
        values: [String: String],
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)? = nil,
        onActionSucceeded: (@MainActor () async -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) async -> ToneIRActionOutcome? {
        guard !isExecuting else { return nil }
        isExecuting = true
        outcome = nil

        let result = await dispatcher.executeFormSubmit(
            blockID: blockID,
            actionURI: actionURI,
            values: values,
            defaultSpaceSlug: defaultSpaceSlug,
            expectedExtensionID: expectedExtensionID
        )
        await finish(
            result: result,
            onDocumentUpdated: onDocumentUpdated,
            onActionSucceeded: onActionSucceeded,
            onPendingApprovalCreated: onPendingApprovalCreated,
            onSessionExpired: onSessionExpired
        )
        return result
    }

    @discardableResult
    public func decideApproval(
        blockID: String,
        actionURI: String?,
        approved: Bool,
        note: String?,
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)? = nil,
        onActionSucceeded: (@MainActor () async -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) async -> ToneIRActionOutcome? {
        guard !isExecuting else { return nil }
        isExecuting = true
        outcome = nil

        let result = await dispatcher.executeApprovalDecision(
            blockID: blockID,
            actionURI: actionURI,
            approved: approved,
            note: note,
            defaultSpaceSlug: defaultSpaceSlug,
            expectedExtensionID: expectedExtensionID
        )
        await finish(
            result: result,
            onDocumentUpdated: onDocumentUpdated,
            onActionSucceeded: onActionSucceeded,
            onPendingApprovalCreated: onPendingApprovalCreated,
            onSessionExpired: onSessionExpired
        )
        return result
    }

    @discardableResult
    public func exportDocument(
        blockID: String,
        actionURI: String? = nil,
        format: String,
        paperSize: String,
        title: String? = nil,
        summaryLines: [String] = [],
        defaultSpaceSlug: String? = nil,
        expectedExtensionID: String? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)? = nil,
        onActionSucceeded: (@MainActor () async -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) async -> ToneIRActionOutcome? {
        let normalizedFormat = format.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let ext = normalizedFormat.isEmpty ? "md" : normalizedFormat
        let cleanTitle = (title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? blockID
        let filename = "\(cleanTitle)_\(paperSize).\(ext)"
        var lines: [String] = [
            "# \(cleanTitle)",
            "格式：\(ext.uppercased())（\(paperSize)）",
        ]
        lines.append(contentsOf: summaryLines.filter { !$0.isEmpty })

        if let trimmedURI = actionURI?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedURI.isEmpty {
            let actionResult = await runAction(
                actionURI: trimmedURI,
                params: [
                    "block_id": blockID,
                    "format": ext,
                    "paper_size": paperSize,
                ],
                defaultSpaceSlug: defaultSpaceSlug,
                expectedExtensionID: expectedExtensionID,
                onOpenDeepLink: onOpenDeepLink,
                onDocumentUpdated: onDocumentUpdated,
                onActionSucceeded: onActionSucceeded,
                onPendingApprovalCreated: onPendingApprovalCreated,
                onSessionExpired: onSessionExpired
            )
            if case .succeeded = actionResult {
                exportedPayload = ToneIRExportPayload(
                    filename: filename,
                    format: ext,
                    paperSize: paperSize,
                    content: lines.joined(separator: "\n")
                )
            }
            return actionResult
        }

        let payload = ToneIRExportPayload(
            filename: filename,
            format: ext,
            paperSize: paperSize,
            content: lines.joined(separator: "\n")
        )
        exportedPayload = payload
        let result = ToneIRActionOutcome.succeeded(
            message: "已生成 \(ext.uppercased())（\(paperSize)）导出内容，可点击分享或保存。"
        )
        outcome = result
        return result
    }

    /// Builds a wired `ToneIRCallbacks` instance that dispatches every interactive block event
    /// through the authenticated host network layer instead of no-op closures.
    public func makeCallbacks(
        defaultSpaceSlug: @escaping @MainActor () -> String? = { nil },
        expectedExtensionID: String? = nil,
        onFilterChange: (@MainActor (_ blockID: String, _ activeFilters: [String: String]) -> Void)? = nil,
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onOpenExternalURL: (@MainActor (String) -> Void)? = nil,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)? = nil,
        onActionSucceeded: (@MainActor () async -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) -> ToneIRCallbacks {
        ToneIRCallbacks(
            onAction: { [weak self] actionURI, params in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.runAction(
                        actionURI: actionURI,
                        params: params,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onOpenDeepLink: onOpenDeepLink,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onApprove: { [weak self] blockID, actionURI, note in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.decideApproval(
                        blockID: blockID,
                        actionURI: actionURI,
                        approved: true,
                        note: note,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onReject: { [weak self] blockID, actionURI, note in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.decideApproval(
                        blockID: blockID,
                        actionURI: actionURI,
                        approved: false,
                        note: note,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onExport: { [weak self] blockID, format, paperSize in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.exportDocument(
                        blockID: blockID,
                        actionURI: nil,
                        format: format,
                        paperSize: paperSize,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onOpenDeepLink: onOpenDeepLink,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onExportWithAction: { [weak self] blockID, actionURI, format, paperSize in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.exportDocument(
                        blockID: blockID,
                        actionURI: actionURI,
                        format: format,
                        paperSize: paperSize,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onOpenDeepLink: onOpenDeepLink,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onFormSubmit: { [weak self] blockID, actionURI, values in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.submitForm(
                        blockID: blockID,
                        actionURI: actionURI,
                        values: values,
                        defaultSpaceSlug: defaultSpaceSlug(),
                        expectedExtensionID: expectedExtensionID,
                        onDocumentUpdated: onDocumentUpdated,
                        onActionSucceeded: onActionSucceeded,
                        onPendingApprovalCreated: onPendingApprovalCreated,
                        onSessionExpired: onSessionExpired
                    )
                }
            },
            onFilterChange: { blockID, activeFilters in
                Task { @MainActor in
                    onFilterChange?(blockID, activeFilters)
                }
            },
            onOpenDeepLink: { uri in
                Task { @MainActor in
                    onOpenDeepLink?(uri)
                }
            },
            onOpenExternalURL: { url in
                Task { @MainActor in
                    onOpenExternalURL?(url)
                }
            }
        )
    }

    private func finish(
        result: ToneIRActionOutcome,
        alreadyRefreshedOntology: Bool = false,
        onDocumentUpdated: (@MainActor (ToneIRDocument) -> Void)?,
        onActionSucceeded: (@MainActor () async -> Void)?,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)?,
        onSessionExpired: (@MainActor () -> Void)?
    ) async {
        isExecuting = false
        outcome = result
        switch result {
        case .succeeded:
            if !alreadyRefreshedOntology && refreshesOntologyOnSuccess {
                await ontologyRuntime?.invalidateAndRefresh()
            }
            await onActionSucceeded?()
        case let .loadedDocument(document, _):
            onDocumentUpdated?(document)
        case let .pendingApproval(approvalID, _):
            onPendingApprovalCreated?(approvalID)
        case let .failed(error):
            if error.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
        }
    }
}

/// Restrained Tone UI v1.3 feedback strip rendered alongside interactive Tone IR blocks.
public struct ToneIRActionFeedbackBanner: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let isExecuting: Bool
    private let outcome: ToneIRActionOutcome?
    private let exportedPayload: ToneIRExportPayload?
    private let onOpenApproval: ((String?) -> Void)?
    private let onDismiss: (() -> Void)?

    public init(
        isExecuting: Bool,
        outcome: ToneIRActionOutcome?,
        exportedPayload: ToneIRExportPayload? = nil,
        onOpenApproval: ((String?) -> Void)? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        self.isExecuting = isExecuting
        self.outcome = outcome
        self.exportedPayload = exportedPayload
        self.onOpenApproval = onOpenApproval
        self.onDismiss = onDismiss
    }

    public var body: some View {
        if isExecuting {
            ToneIRBlockSurface {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在执行操作…")
                        .toneFont(.sm, weight: .medium)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    Spacer(minLength: 0)
                }
            }
        } else if let outcome {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                switch outcome {
                case let .succeeded(message):
                    ToneInlineBanner(
                        title: "操作已完成",
                        message: message,
                        tone: .success,
                        actionTitle: onDismiss == nil ? nil : "知道了",
                        action: onDismiss
                    )

                case let .loadedDocument(_, message):
                    ToneInlineBanner(
                        title: "视图已更新",
                        message: message,
                        tone: .success,
                        actionTitle: onDismiss == nil ? nil : "知道了",
                        action: onDismiss
                    )

                case let .pendingApproval(approvalID, message):
                    ToneInlineBanner(
                        title: "已提交审批确认",
                        message: message,
                        tone: .warning,
                        actionTitle: onOpenApproval == nil ? nil : "查看审批",
                        action: onOpenApproval.map { handler in { handler(approvalID) } }
                    )

                case let .failed(error):
                    ToneHumanErrorView(error: error, onAction: onDismiss)
                }

                if let exportedPayload {
                    ShareLink(
                        item: exportedPayload.content,
                        subject: Text(exportedPayload.filename)
                    ) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Image(systemName: "square.and.arrow.up")
                                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                            Text("分享或保存 \(exportedPayload.filename)")
                                .toneFont(.sm, weight: .medium)
                        }
                        .foregroundStyle(theme.colors.inkOnSecondary.color(for: colorScheme))
                        .padding(.horizontal, ToneTokens.Spacing.space4)
                        .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .background(theme.colors.secondary.color(for: colorScheme))
                        .toneClipped(.md)
                        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}
