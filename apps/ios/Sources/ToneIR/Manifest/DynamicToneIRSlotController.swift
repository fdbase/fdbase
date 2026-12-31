import FDBCore
import Foundation
import SwiftUI
import ToneUI

/// Lifecycle state for a dynamically fetched `tone_ir_endpoint` plugin slot.
public enum DynamicToneIRSlotState: Sendable, Equatable {
    case idle
    case loading
    case loaded(document: ToneIRDocument, isRefreshing: Bool)
    case degraded(error: HumanError)

    public var loadedDocument: ToneIRDocument? {
        if case let .loaded(document, _) = self {
            return document
        }
        return nil
    }
}

/// `@MainActor` controller that fetches live `tone.blocks/v1` payloads from a plugin's
/// `tone_ir_endpoint`, validates them through `DefaultToneIRValidator`, wires real
/// `ToneIRCallbacks` via `ToneIRActionSession`, and gracefully degrades to a static
/// summary card with retry + human-readable messaging when offline or failing.
@Observable
@MainActor
public final class DynamicToneIRSlotController {
    public let slot: UIManifestSlot
    public let endpointPath: String
    public let fallback: MobileFallbackPolicy
    public let safeEntryURL: String?

    public var state: DynamicToneIRSlotState = .idle
    public let actionSession: ToneIRActionSession
    public let ontologyRuntime: ToneIROntologyRuntime

    private let endpoint: ServerEndpoint
    private let apiClient: any FDBAPIClientProtocol
    private let validator: any ToneIRValidator
    private let defaultSpaceSlugProvider: @MainActor () -> String?
    private let locale: ErrorLocale
    private let onOpenDeepLink: (@MainActor (String) -> Void)?
    private let onOpenExternalURL: (@MainActor (String) -> Void)?
    private let onPendingApprovalCreated: (@MainActor (String?) -> Void)?
    private let onSessionExpired: (@MainActor () -> Void)?

    @ObservationIgnored private var activeFilterQuery: [String: String] = [:]

    public init(
        slot: UIManifestSlot,
        endpointPath: String,
        fallback: MobileFallbackPolicy? = nil,
        safeEntryURL: String? = nil,
        endpoint: ServerEndpoint,
        apiClient: any FDBAPIClientProtocol,
        validator: any ToneIRValidator = DefaultToneIRValidator.shared,
        locale: ErrorLocale = .zh,
        defaultSpaceSlug: @escaping @MainActor () -> String? = { nil },
        onOpenDeepLink: (@MainActor (String) -> Void)? = nil,
        onOpenExternalURL: (@MainActor (String) -> Void)? = nil,
        onPendingApprovalCreated: (@MainActor (String?) -> Void)? = nil,
        onSessionExpired: (@MainActor () -> Void)? = nil
    ) {
        self.slot = slot
        self.endpointPath = endpointPath
        self.fallback = fallback ?? slot.meta?.mobileFallback ?? MobileFallbackPolicy(mode: .summaryCard)
        self.safeEntryURL = safeEntryURL ?? slot.effectiveEntryURL
        self.endpoint = endpoint
        self.apiClient = apiClient
        self.validator = validator
        self.locale = locale
        self.defaultSpaceSlugProvider = defaultSpaceSlug
        self.onOpenDeepLink = onOpenDeepLink
        self.onOpenExternalURL = onOpenExternalURL
        self.onPendingApprovalCreated = onPendingApprovalCreated
        self.onSessionExpired = onSessionExpired
        let runtime = ToneIROntologyRuntime(
            endpoint: endpoint,
            apiClient: apiClient,
            defaultSpaceSlugProvider: defaultSpaceSlug,
            locale: locale
        )
        self.ontologyRuntime = runtime
        self.actionSession = ToneIRActionSession(
            endpoint: endpoint,
            apiClient: apiClient,
            locale: locale,
            ontologyRuntime: runtime,
            refreshesOntologyOnSuccess: false
        )
    }

    public func load() async {
        // Defense-in-depth: re-verify endpoint path against slot's own extension slug before any network I/O.
        let validated: ValidatedToneIREndpoint
        switch ToneIREndpointValidator.validate(endpointPath, expectedExtensionID: slot.extensionID) {
        case let .valid(route):
            validated = route
        case let .invalid(reason):
            state = .degraded(
                error: HumanError(
                    title: locale == .zh ? "此扩展视图暂不可用" : "Extension view unavailable",
                    message: locale == .zh
                        ? "扩展数据接口未通过移动端安全校验，已自动切换为摘要卡片。"
                        : "This extension endpoint failed mobile security checks. Showing summary instead.",
                    recoveryAction: .dismiss,
                    diagnostic: reason
                )
            )
            return
        }

        if case let .loaded(existingDoc, _) = state {
            state = .loaded(document: existingDoc, isRefreshing: true)
        } else {
            state = .loading
        }

        let effectivePath = Self.buildEndpointPath(base: validated, filters: activeFilterQuery)

        do {
            let rawData = try await apiClient.fetchToneIRDocument(
                endpoint: endpoint,
                toneIREndpointPath: effectivePath,
                expectedExtensionID: slot.extensionID
            )

            // Parse and validate through DefaultToneIRValidator (or injected ToneIRValidator)
            let validatedDocument: ToneIRDocument?
            if let defaultValidator = validator as? DefaultToneIRValidator {
                switch defaultValidator.parseAndValidate(rawData) {
                case let .valid(doc, _, _):
                    validatedDocument = doc
                case let .invalid(issues):
                    let diag = issues.map { "\($0.code) @ \($0.path)" }.joined(separator: "; ")
                    state = .degraded(
                        error: HumanError(
                            title: locale == .zh ? "实时视图暂不可用" : "Live view unavailable",
                            message: locale == .zh
                                ? "扩展返回的内容未通过安全校验，已为您切换为静态摘要卡片。"
                                : "The extension response did not pass security validation. Showing summary card.",
                            recoveryAction: .retry,
                            diagnostic: diag.isEmpty ? "tone_ir_validation_failed" : diag,
                            isRetryable: true
                        )
                    )
                    return
                }
            } else {
                let decoded = try JSONDecoder().decode(ToneIRDocument.self, from: rawData)
                switch validator.validate(decoded) {
                case .valid:
                    validatedDocument = decoded
                case let .invalid(issues):
                    let diag = issues.map { "\($0.code) @ \($0.path)" }.joined(separator: "; ")
                    state = .degraded(
                        error: HumanError(
                            title: locale == .zh ? "实时视图暂不可用" : "Live view unavailable",
                            message: locale == .zh
                                ? "扩展返回的内容未通过安全校验，已为您切换为静态摘要卡片。"
                                : "The extension response did not pass security validation. Showing summary card.",
                            recoveryAction: .retry,
                            diagnostic: diag.isEmpty ? "tone_ir_validation_failed" : diag,
                            isRetryable: true
                        )
                    )
                    return
                }
            }

            if let doc = validatedDocument {
                state = .loaded(document: doc, isRefreshing: false)
                if ToneIROntologyRuntime.documentHasDynamicBindings(doc) {
                    await ontologyRuntime.resolveBindings(for: doc, activeFilters: activeFilterQuery)
                }
            }
        } catch {
            let presented = HumanError.present(anyError: error, locale: locale)
            if presented.recoveryAction == .signInAgain {
                onSessionExpired?()
            }
            state = .degraded(error: presented)
        }
    }

    public func applyFilters(_ filters: [String: String]) async {
        activeFilterQuery = filters.filter { !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        await load()
    }

    public func makeCallbacks() -> ToneIRCallbacks {
        actionSession.makeCallbacks(
            defaultSpaceSlug: defaultSpaceSlugProvider,
            expectedExtensionID: slot.extensionID,
            onFilterChange: { [weak self] _, activeFilters in
                Task { @MainActor [weak self] in
                    await self?.applyFilters(activeFilters)
                }
            },
            onOpenDeepLink: onOpenDeepLink,
            onOpenExternalURL: onOpenExternalURL,
            onDocumentUpdated: { [weak self] updatedDocument in
                guard let self else { return }
                self.state = .loaded(document: updatedDocument, isRefreshing: false)
                if ToneIROntologyRuntime.documentHasDynamicBindings(updatedDocument) {
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        await self.ontologyRuntime.resolveBindings(
                            for: updatedDocument,
                            activeFilters: self.activeFilterQuery
                        )
                    }
                }
            },
            onActionSucceeded: { [weak self] in
                guard let self else { return }
                self.ontologyRuntime.invalidateCache()
                await self.load()
            },
            onPendingApprovalCreated: onPendingApprovalCreated,
            onSessionExpired: onSessionExpired
        )
    }

    /// Directly dispatches an interactive action on this dynamic slot (used by UI callbacks and tests),
    /// applying validated `tone.blocks/v1` GET documents in-place without re-fetching stale summaries.
    @discardableResult
    public func triggerAction(
        actionURI: String,
        params: [String: String] = [:]
    ) async -> ToneIRActionOutcome? {
        await actionSession.runAction(
            actionURI: actionURI,
            params: params,
            defaultSpaceSlug: defaultSpaceSlugProvider(),
            expectedExtensionID: slot.extensionID,
            onOpenDeepLink: onOpenDeepLink,
            onDocumentUpdated: { [weak self] updatedDocument in
                guard let self else { return }
                self.state = .loaded(document: updatedDocument, isRefreshing: false)
                if ToneIROntologyRuntime.documentHasDynamicBindings(updatedDocument) {
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        await self.ontologyRuntime.resolveBindings(
                            for: updatedDocument,
                            activeFilters: self.activeFilterQuery
                        )
                    }
                }
            },
            onActionSucceeded: { [weak self] in
                guard let self else { return }
                self.ontologyRuntime.invalidateCache()
                await self.load()
            },
            onPendingApprovalCreated: onPendingApprovalCreated,
            onSessionExpired: onSessionExpired
        )
    }

    /// Validated static embedded fallback document (if the slot carried a fallback `meta.tone_ir`).
    public var staticEmbeddedFallbackDocument: ToneIRDocument? {
        guard let embedded = slot.meta?.toneIR else { return nil }
        guard validator.validate(embedded).isValid else { return nil }
        return embedded
    }

    private static func buildEndpointPath(
        base: ValidatedToneIREndpoint,
        filters: [String: String]
    ) -> String {
        guard !filters.isEmpty else {
            return base.normalizedPath
        }
        var items = base.queryParams.map { URLQueryItem(name: $0.name, value: $0.value) }
        for key in filters.keys.sorted() {
            if let value = filters[key] {
                items.append(URLQueryItem(name: key, value: value))
            }
        }
        var comps = URLComponents()
        comps.path = "/api/v1/ext/routes/\(base.slug)/\(base.subpath)"
        comps.queryItems = items
        return comps.string ?? base.normalizedPath
    }
}

/// Pure SwiftUI native view rendering a dynamically loaded `tone_ir_endpoint` slot
/// with live Tone IR rendering, real action callbacks, and graceful offline summary fallback.
public struct DynamicToneIRSlotView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable private var controller: DynamicToneIRSlotController
    private let locale: ErrorLocale
    private let onOpenApproval: ((String?) -> Void)?
    private let onOpenExternalURL: ((String) -> Void)?

    public init(
        controller: DynamicToneIRSlotController,
        locale: ErrorLocale = .zh,
        onOpenApproval: ((String?) -> Void)? = nil,
        onOpenExternalURL: ((String) -> Void)? = nil
    ) {
        self.controller = controller
        self.locale = locale
        self.onOpenApproval = onOpenApproval
        self.onOpenExternalURL = onOpenExternalURL
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            ToneIRActionFeedbackBanner(
                isExecuting: controller.actionSession.isExecuting,
                outcome: controller.actionSession.outcome,
                exportedPayload: controller.actionSession.exportedPayload,
                onOpenApproval: onOpenApproval,
                onDismiss: {
                    controller.actionSession.clearOutcome()
                }
            )

            switch controller.state {
            case .idle, .loading:
                ToneCard {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                        Text(locale == .zh ? "正在加载实时视图…" : "Loading live view…")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        Spacer(minLength: 0)
                    }
                }

            case let .loaded(document, isRefreshing):
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if isRefreshing {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ToneSpinner(size: ToneTokens.TouchTargets.iconSm)
                            Text(locale == .zh ? "正在刷新数据…" : "Refreshing…")
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                    }

                    ToneIRDocumentView(
                        document: document,
                        callbacks: controller.makeCallbacks(),
                        ontologyRuntime: controller.ontologyRuntime,
                        autoResolveOntologyBindings: false
                    )
                }

            case let .degraded(error):
                UIManifestFallbackCard(
                    slot: controller.slot,
                    fallback: controller.fallback,
                    safeEntryURL: controller.safeEntryURL,
                    locale: locale,
                    degradedNotice: error,
                    onRetry: {
                        Task { await controller.load() }
                    },
                    onOpenInBrowser: controller.safeEntryURL == nil ? nil : { url in
                        onOpenExternalURL?(url)
                    }
                )

                if let embedded = controller.staticEmbeddedFallbackDocument {
                    ToneIRDocumentView(
                        document: embedded,
                        callbacks: controller.makeCallbacks(),
                        ontologyRuntime: controller.ontologyRuntime
                    )
                }
            }
        }
        .task(id: "\(controller.slot.id)::\(controller.endpointPath)") {
            if case .idle = controller.state {
                await controller.load()
            }
        }
    }
}
