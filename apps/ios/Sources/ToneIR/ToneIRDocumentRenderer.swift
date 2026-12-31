import FDBCore
import SwiftUI
import ToneUI

/// Controls whether Tone IR blocks render standalone elevated `ToneCard` containers (`.card`)
/// or flat concentric sections (`.flat`) when embedded inside an outer card such as a chat bubble,
/// strictly preventing Card-in-Card violations (`P0-04` / `TONE-MOBILE-009`).
public enum ToneIRSurfaceStyle: Sendable, Hashable {
    case card
    case flat
}

public extension EnvironmentValues {
    @Entry var toneIRSurfaceStyle: ToneIRSurfaceStyle = .card
    @Entry var toneIRDemotePrimaryActions: Bool = false
}

public extension View {
    /// Sets the container surface style for all descendant `ToneIRDocumentView` / `ToneIRBlockView` nodes.
    func toneIRSurfaceStyle(_ style: ToneIRSurfaceStyle) -> some View {
        environment(\.toneIRSurfaceStyle, style)
    }

    /// Demotes embedded Tone IR primary action buttons to `.secondary` when the host screen
    /// already owns the viewport's single Primary CTA (`P0-05`).
    func toneIRDemotePrimaryActions(_ demote: Bool = true) -> some View {
        environment(\.toneIRDemotePrimaryActions, demote)
    }
}

/// Adaptive Tone IR block surface respecting `toneIRSurfaceStyle` (zero Card-in-Card).
struct ToneIRBlockSurface<Content: View>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.toneIRSurfaceStyle) private var surfaceStyle

    private let elevation: ToneCardElevation
    private let padding: CGFloat
    private let radius: CGFloat
    private let content: Content

    init(
        elevation: ToneCardElevation = .standard,
        padding: CGFloat = ToneTokens.Spacing.cardPadding,
        radius: CGFloat = ToneTokens.Radii.lg,
        @ViewBuilder content: () -> Content
    ) {
        self.elevation = elevation
        self.padding = padding
        self.radius = radius
        self.content = content()
    }

    var body: some View {
        switch surfaceStyle {
        case .card:
            ToneCard(elevation: elevation, padding: padding, radius: radius) {
                content
            }
        case .flat:
            let innerRadius = ToneShapes.concentricRadius(
                outer: ToneTokens.Radii.lg,
                padding: ToneTokens.Spacing.space2
            )
            content
                .padding(min(padding, ToneTokens.Spacing.space4))
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.colors.bgSubtle.color(for: colorScheme))
                .toneClipped(innerRadius)
                .toneBorder(
                    theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                    radius: innerRadius,
                    lineWidth: 1.0
                )
        }
    }
}

/// Pure SwiftUI `@ViewBuilder` dispatcher for all 14 canonical L1 Tone IR blocks
/// (ZERO `AnyView`, ZERO `UUID()` inside `body`, ZERO `WKWebView`).
public struct ToneIRBlockView: View {
    private let block: ToneIRBlock
    private let callbacks: ToneIRCallbacks

    public init(block: ToneIRBlock, callbacks: ToneIRCallbacks = ToneIRCallbacks()) {
        self.block = block
        self.callbacks = callbacks
    }

    public var body: some View {
        switch block.blockType {
        case .appPage:
            ToneAppPageBlockView(block: block, callbacks: callbacks)
        case .splitMasterDetail:
            ToneSplitMasterDetailBlockView(block: block, callbacks: callbacks)
        case .tabsContainer:
            ToneTabsContainerBlockView(block: block, callbacks: callbacks)
        case .propertyDrawer:
            TonePropertyDrawerBlockView(block: block, callbacks: callbacks)
        case .metricStrip:
            ToneMetricStripBlockView(block: block)
        case .chartBlock:
            ToneChartBlockView(block: block)
        case .dataGridBlock:
            ToneDataGridBlockView(block: block)
        case .kanbanBlock:
            ToneKanbanBlockView(block: block)
        case .filterBarBlock:
            ToneFilterBarBlockView(block: block, callbacks: callbacks)
        case .formBlock:
            ToneFormBlockView(block: block, callbacks: callbacks)
        case .diffReviewBlock:
            ToneDiffReviewBlockView(block: block)
        case .approvalActionCard:
            ToneApprovalActionCardBlockView(block: block, callbacks: callbacks)
        case .exportDocButton:
            ToneExportDocButtonBlockView(block: block, callbacks: callbacks)
        case .runAgentButton:
            ToneRunAgentButtonBlockView(block: block, callbacks: callbacks)
        case .none:
            ToneInlineBanner(
                title: "暂不支持此内容块",
                message: "当前版本无法展示该视图，请更新应用或在桌面端打开。",
                tone: .warning
            )
        }
    }
}

/// Security-gated native renderer for a complete L1 Tone IR (`tone.blocks/v1`) document.
public struct ToneIRDocumentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.toneIROntologyRuntime) private var environmentOntologyRuntime

    private let document: ToneIRDocument
    private let prevalidated: ToneIRValidatedDocument?
    private let callbacks: ToneIRCallbacks
    private let validator: any ToneIRValidator
    private let surfaceStyleOverride: ToneIRSurfaceStyle?
    private let ontologyRuntimeOverride: ToneIROntologyRuntime?
    public let autoResolveOntologyBindings: Bool

    public init(
        document: ToneIRDocument,
        callbacks: ToneIRCallbacks = ToneIRCallbacks(),
        validator: any ToneIRValidator = DefaultToneIRValidator.shared,
        surfaceStyle: ToneIRSurfaceStyle? = nil,
        ontologyRuntime: ToneIROntologyRuntime? = nil,
        autoResolveOntologyBindings: Bool = true
    ) {
        self.document = document
        self.prevalidated = nil
        self.callbacks = callbacks
        self.validator = validator
        self.surfaceStyleOverride = surfaceStyle
        self.ontologyRuntimeOverride = ontologyRuntime
        self.autoResolveOntologyBindings = autoResolveOntologyBindings
    }

    public init(
        validatedDocument: ToneIRValidatedDocument,
        callbacks: ToneIRCallbacks = ToneIRCallbacks(),
        surfaceStyle: ToneIRSurfaceStyle? = nil,
        ontologyRuntime: ToneIROntologyRuntime? = nil,
        autoResolveOntologyBindings: Bool = true
    ) {
        self.document = validatedDocument.document
        self.prevalidated = validatedDocument
        self.callbacks = callbacks
        self.validator = DefaultToneIRValidator.shared
        self.surfaceStyleOverride = surfaceStyle
        self.ontologyRuntimeOverride = ontologyRuntime
        self.autoResolveOntologyBindings = autoResolveOntologyBindings
    }

    /// Resolves dynamic `ontology://` bindings for this document when `autoResolveOntologyBindings`
    /// is enabled. Skips automatically when an outer controller (such as `DynamicToneIRSlotController`)
    /// manages filtered binding resolution.
    @MainActor
    public func performAutoResolveIfNeeded(using runtime: ToneIROntologyRuntime?) async {
        guard autoResolveOntologyBindings,
              let runtime,
              ToneIROntologyRuntime.documentHasDynamicBindings(document) else {
            return
        }
        await runtime.resolveBindings(for: document)
    }

    public var body: some View {
        let activeRuntime = ontologyRuntimeOverride ?? environmentOntologyRuntime
        let validationResult: ToneIRValidationResult = {
            if let prevalidated {
                return .valid(blockCount: prevalidated.blockCount, maxDepth: prevalidated.maxDepth)
            }
            return validator.validate(document)
        }()

        Group {
            switch validationResult {
            case .valid:
                let topLevel = IndexedToneIRBlock.wrap(document.topLevelBlocks, prefix: "doc")
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
                    if document.root == nil,
                       (document.title?.isEmpty == false) || (document.description?.isEmpty == false) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                            if let title = document.title, !title.isEmpty {
                                Text(title)
                                    .toneFont(.xlPlus, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            }
                            if let description = document.description, !description.isEmpty {
                                Text(description)
                                    .toneFont(.caption, weight: .regular)
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            }
                        }
                    }

                    ForEach(topLevel) { item in
                        ToneIRBlockView(block: item.block, callbacks: callbacks)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .toneIROntologyRuntime(activeRuntime)
                .task(id: document) {
                    await performAutoResolveIfNeeded(using: activeRuntime)
                }

            case let .invalid(issues):
                let diag = issues.map { "\($0.code) @ \($0.path): \($0.message)" }.joined(separator: "\n")
                ToneErrorView(
                    model: ToneErrorUiModel(
                        title: "此视图暂时无法展示",
                        message: "视图内容未通过安全校验，已自动拦截。",
                        diagnostic: diag
                    )
                )
            }
        }
        .modifier(OptionalToneIRSurfaceStyleModifier(styleOverride: surfaceStyleOverride))
    }
}

private struct OptionalToneIRSurfaceStyleModifier: ViewModifier {
    let styleOverride: ToneIRSurfaceStyle?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let styleOverride {
            content.toneIRSurfaceStyle(styleOverride)
        } else {
            content
        }
    }
}

/// Resolves a `UIManifestSlot` via `SlotDegrader` and renders either native L1 blocks,
/// live dynamic/compact Tone IR (`tone_ir_compact` / `tone_ir_endpoint`) via `DynamicToneIRSlotView`,
/// a graceful mobile fallback summary card when offline, or hides the slot cleanly.
public struct ToneIRSlotView: View {
    public typealias DynamicControllerProvider = @MainActor (
        UIManifestSlot,
        String,
        MobileFallbackPolicy?,
        String?
    ) -> DynamicToneIRSlotController

    private let slot: UIManifestSlot
    private let allowedEntryOrigins: [String]
    private let locale: ErrorLocale
    private let callbacks: ToneIRCallbacks
    private let dynamicControllerProvider: DynamicControllerProvider?
    private let onOpenApproval: ((String?) -> Void)?

    public init(
        slot: UIManifestSlot,
        allowedEntryOrigins: [String] = [],
        locale: ErrorLocale = .zh,
        callbacks: ToneIRCallbacks = ToneIRCallbacks(),
        dynamicControllerProvider: DynamicControllerProvider? = nil,
        onOpenApproval: ((String?) -> Void)? = nil
    ) {
        self.slot = slot
        self.allowedEntryOrigins = allowedEntryOrigins
        self.locale = locale
        self.callbacks = callbacks
        self.dynamicControllerProvider = dynamicControllerProvider
        self.onOpenApproval = onOpenApproval
    }

    public var body: some View {
        switch SlotDegrader.resolve(slot: slot, allowedEntryOrigins: allowedEntryOrigins) {
        case let .renderNativeL1(_, document):
            ToneIRDocumentView(document: document, callbacks: callbacks)
        case let .renderDynamicToneIR(resolvedSlot, endpointPath, fallback, safeEntryURL):
            if let dynamicControllerProvider {
                DynamicToneIRSlotView(
                    controller: dynamicControllerProvider(resolvedSlot, endpointPath, fallback, safeEntryURL),
                    locale: locale,
                    onOpenApproval: onOpenApproval,
                    onOpenExternalURL: safeEntryURL == nil ? nil : { url in
                        callbacks.onOpenExternalURL(url)
                    }
                )
            } else if let embedded = resolvedSlot.meta?.toneIR,
                      DefaultToneIRValidator.shared.validate(embedded).isValid {
                ToneIRDocumentView(document: embedded, callbacks: callbacks)
            } else {
                UIManifestFallbackCard(
                    slot: resolvedSlot,
                    fallback: fallback ?? MobileFallbackPolicy(mode: .toneIRCompact),
                    safeEntryURL: safeEntryURL,
                    locale: locale,
                    onOpenInBrowser: safeEntryURL == nil ? nil : { url in
                        callbacks.onOpenExternalURL(url)
                    }
                )
            }
        case let .renderSummaryCard(resolvedSlot, fallback, safeEntryURL):
            UIManifestFallbackCard(
                slot: resolvedSlot,
                fallback: fallback,
                safeEntryURL: safeEntryURL,
                locale: locale,
                onOpenInBrowser: safeEntryURL == nil ? nil : { url in
                    callbacks.onOpenExternalURL(url)
                }
            )
        case .hideSlot:
            EmptyView()
        case let .rejected(reason):
            ToneErrorView(
                model: ToneErrorUiModel(
                    title: locale == .zh ? "此扩展视图暂不可用" : "Extension view unavailable",
                    message: locale == .zh
                        ? "该扩展视图未通过移动端安全校验。"
                        : "This extension view did not pass mobile security checks.",
                    diagnostic: reason
                )
            )
        }
    }
}

#if DEBUG
private struct ToneIRDocumentPreviewShowcase: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private static var sampleDocument: ToneIRDocument {
        let payload = """
        {
          "schema_version": "tone.blocks/v1",
          "title": "经营与发版实时看板",
          "description": "原生 Tone IR 指标条、折线图与审批卡片预览",
          "blocks": [
            {
              "id": "ms_preview",
              "type": "MetricStrip",
              "items": [
                { "label": "本周发版通过率", "value": "99.4%", "delta": "+1.2%", "trend": "up" },
                { "label": "平均响应耗时", "value": "18 ms", "delta": "-6 ms", "trend": "down" }
              ]
            },
            {
              "id": "chart_preview",
              "type": "ChartBlock",
              "title": "近四日吞吐趋势",
              "chart_kind": "line",
              "series": [
                {
                  "name": "请求量",
                  "points": [
                    { "x": "周一", "y": 120 },
                    { "x": "周二", "y": 165 },
                    { "x": "周三", "y": 158 },
                    { "x": "周四", "y": 210 }
                  ]
                }
              ]
            },
            {
              "id": "appr_preview",
              "type": "ApprovalActionCard",
              "approval_id": "appr_demo_1",
              "title": "生产环境配置变更申请",
              "summary": "更新边缘网关缓存配额参数",
              "risk_level": "L2",
              "status": "pending"
            }
          ]
        }
        """
        return (try? JSONDecoder().decode(ToneIRDocument.self, from: Data(payload.utf8)))
            ?? ToneIRDocument(schemaVersion: "tone.blocks/v1", blocks: [])
    }

    var body: some View {
        ScrollView {
            ToneIRDocumentView(document: Self.sampleDocument)
                .padding(ToneTokens.Spacing.space4)
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .toneTheme(ToneTheme())
    }
}

#Preview("ToneIR Document · Light") {
    ToneIRDocumentPreviewShowcase()
        .preferredColorScheme(.light)
}

#Preview("ToneIR Document · Dark") {
    ToneIRDocumentPreviewShowcase()
        .preferredColorScheme(.dark)
}
#endif
