import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Outcome of resolving an inline Markdown media reference (`![alt](src)`).
public enum ToneMarkdownMediaLoadOutcome: Sendable, Equatable, Hashable {
    case loaded(ToneLoadedMedia)
    case blocked
    case failed
}

/// Pure Tone UI v1.3 native SwiftUI rich Markdown renderer supporting:
/// - Headings (`H1`..`H6`), blockquotes, unordered/ordered lists, thematic breaks, and inline styling
/// - Fenced code blocks (`IBM Plex Mono` / monospace, horizontal scroll, language badge, one-tap Copy)
/// - Compact GFM tables (horizontal scroll, column alignment, `.monospacedDigit()`, Tone UI hairlines)
/// - Authenticated inline image & PDF previews with zero-XSS URL sanitization
/// - Pre-parsed `ToneIdentifiedMarkdownBlock` streaming (`EquatableView` `O(1)/token` diff skipping) & `LazyVStack` virtualization
public struct ToneMarkdownView: View {
    public typealias MediaLoader = @Sendable (ToneMarkdownMediaReference) async -> ToneMarkdownMediaLoadOutcome

    private let identifiedBlocks: [ToneIdentifiedMarkdownBlock]
    private let isLazy: Bool
    private let onCopyCode: (@MainActor (String) -> Void)?
    private let onLoadMedia: MediaLoader?

    public init(
        content: String,
        isLazy: Bool = false,
        onCopyCode: (@MainActor (String) -> Void)? = nil,
        onLoadMedia: MediaLoader? = nil
    ) {
        self.identifiedBlocks = ToneMarkdownParser.parseIdentified(content)
        self.isLazy = isLazy
        self.onCopyCode = onCopyCode
        self.onLoadMedia = onLoadMedia
    }

    public init(
        _ markdown: String,
        isLazy: Bool = false,
        onCopyCode: (@MainActor (String) -> Void)? = nil,
        onLoadMedia: MediaLoader? = nil
    ) {
        self.identifiedBlocks = ToneMarkdownParser.parseIdentified(markdown)
        self.isLazy = isLazy
        self.onCopyCode = onCopyCode
        self.onLoadMedia = onLoadMedia
    }

    public init(
        blocks: [ToneIdentifiedMarkdownBlock],
        isLazy: Bool = false,
        onCopyCode: (@MainActor (String) -> Void)? = nil,
        onLoadMedia: MediaLoader? = nil
    ) {
        self.identifiedBlocks = blocks
        self.isLazy = isLazy
        self.onCopyCode = onCopyCode
        self.onLoadMedia = onLoadMedia
    }

    public var body: some View {
        Group {
            if isLazy {
                LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    blocksContent
                }
            } else {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    blocksContent
                }
            }
        }
        .textSelection(.enabled)
    }

    @ViewBuilder
    private var blocksContent: some View {
        ForEach(identifiedBlocks) { item in
            switch item.block {
            case let .media(reference):
                ToneMarkdownInlineMediaView(
                    reference: reference,
                    onLoadMedia: onLoadMedia
                )
            case let .codeBlock(language, code) where onCopyCode != nil:
                ToneMarkdownCodeBlockView(
                    language: language,
                    code: code,
                    onCopyCode: onCopyCode
                )
            default:
                EquatableView(content: ToneEquatableMarkdownBlockView(identifiedBlock: item))
            }
        }
    }
}

private struct ToneEquatableMarkdownBlockView: View, Equatable {
    let identifiedBlock: ToneIdentifiedMarkdownBlock

    nonisolated static func == (lhs: ToneEquatableMarkdownBlockView, rhs: ToneEquatableMarkdownBlockView) -> Bool {
        lhs.identifiedBlock == rhs.identifiedBlock
    }

    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        switch identifiedBlock.block {
        case let .heading(level, text):
            renderInline(text)
                .toneFont(headingStyle(for: level), weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .padding(.top, level <= 2 ? ToneTokens.Spacing.space2 : ToneTokens.Spacing.space1)
                .accessibilityAddTraits(.isHeader)

        case let .quote(text):
            HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                Rectangle()
                    .fill(theme.colors.borderStrong.color(for: colorScheme))
                    .frame(width: 2)
                    .accessibilityHidden(true)
                renderInline(text)
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            }
            .padding(.vertical, ToneTokens.Spacing.space1)

        case let .bullet(text):
            HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
                Text("•")
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                renderInline(text)
                    .toneFont(.base, weight: .regular)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

        case let .orderedItem(number, text):
            HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
                Text("\(number).")
                    .toneFont(.base, weight: .medium, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                renderInline(text)
                    .toneFont(.base, weight: .regular)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

        case .thematicBreak:
            ToneDivider(subtle: false)
                .padding(.vertical, ToneTokens.Spacing.space2)

        case let .codeBlock(language, code):
            ToneMarkdownCodeBlockView(
                language: language,
                code: code,
                onCopyCode: nil
            )

        case let .table(table):
            ToneMarkdownTableView(table: table)

        case let .media(reference):
            ToneMarkdownInlineMediaView(
                reference: reference,
                onLoadMedia: nil
            )

        case let .paragraph(text):
            renderInline(text)
                .toneFont(.base, weight: .regular)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
        }
    }

    private func headingStyle(for level: Int) -> ToneTextStyle {
        switch level {
        case 1:
            return .xl
        case 2:
            return .lg
        default:
            return .base
        }
    }

    private func renderInline(_ rawText: String) -> Text {
        Text(ToneMarkdownParser.sanitizedAttributedInline(rawText))
    }
}

private struct ToneMarkdownCodeBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let language: String?
    let code: String
    let onCopyCode: (@MainActor (String) -> Void)?

    @State private var didCopy: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                if let language, !language.isEmpty {
                    ToneBadge(language, tone: .neutral)
                } else {
                    Text("代码")
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                Button {
                    copyToClipboard(code)
                    onCopyCode?(code)
                    didCopy = true
                } label: {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        Text(didCopy ? "已复制" : "复制")
                            .toneFont(.xs, weight: .medium)
                            .lineLimit(1)
                    }
                    .foregroundStyle(
                        didCopy
                            ? theme.colors.successInk.color(for: colorScheme)
                            : theme.colors.inkSecondary.color(for: colorScheme)
                    )
                    .padding(.horizontal, ToneTokens.Spacing.space2)
                    .frame(
                        minWidth: ToneTokens.TouchTargets.iosMinPt,
                        minHeight: ToneTokens.TouchTargets.iosMinPt
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(didCopy ? "已复制代码" : "复制代码")
            }
            .padding(.leading, ToneTokens.Spacing.space3)
            .padding(.trailing, ToneTokens.Spacing.space1_5)
            .background(theme.colors.bgSubtle.color(for: colorScheme))

            ToneDivider(subtle: true)

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code.isEmpty ? " " : code)
                    .toneFont(.code, weight: .regular)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    .multilineTextAlignment(.leading)
                    // horizontal-scroll-overflow-ok: code block inside horizontal ScrollView
                    .fixedSize(horizontal: true, vertical: false)
                    .textSelection(.enabled)
                    .padding(ToneTokens.Spacing.space3)
            }
            .background(theme.colors.bgRecessed.color(for: colorScheme))
        }
        .toneClipped(.md)
        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
        .task(id: didCopy) {
            guard didCopy else { return }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            didCopy = false
        }
    }

    private func copyToClipboard(_ value: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = value
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
        #endif
    }
}

private struct ToneMarkdownTableView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let table: ToneMarkdownTable

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(table.headers.enumerated()), id: \.offset) { colIndex, header in
                        let alignment = columnAlignment(at: colIndex)
                        renderCell(header)
                            .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .multilineTextAlignment(textAlignment(for: alignment))
                            .frame(maxWidth: .infinity, alignment: frameAlignment(for: alignment))
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .padding(.vertical, ToneTokens.Spacing.space2)
                            .accessibilityAddTraits(.isHeader)
                    }
                }
                .background(theme.colors.bgSubtle.color(for: colorScheme))

                ToneDivider(subtle: false)
                    .gridCellUnsizedAxes(.horizontal)

                ForEach(Array(table.rows.enumerated()), id: \.offset) { rowIndex, row in
                    if rowIndex > 0 {
                        ToneDivider(subtle: true)
                            .gridCellUnsizedAxes(.horizontal)
                    }

                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { colIndex, cell in
                            let alignment = columnAlignment(at: colIndex)
                            renderCell(cell)
                                .toneFont(.sm, weight: .regular, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                .multilineTextAlignment(textAlignment(for: alignment))
                                .frame(maxWidth: .infinity, alignment: frameAlignment(for: alignment))
                                .padding(.horizontal, ToneTokens.Spacing.space3)
                                .padding(.vertical, ToneTokens.Spacing.space2)
                        }
                    }
                    .background(theme.colors.bgCard.color(for: colorScheme))
                }
            }
        }
        .background(theme.colors.bgCard.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
    }

    private func columnAlignment(at index: Int) -> ToneMarkdownColumnAlignment {
        guard index >= 0 && index < table.alignments.count else {
            return .leading
        }
        return table.alignments[index]
    }

    private func frameAlignment(for alignment: ToneMarkdownColumnAlignment) -> Alignment {
        switch alignment {
        case .leading:
            return .leading
        case .center:
            return .center
        case .trailing:
            return .trailing
        }
    }

    private func textAlignment(for alignment: ToneMarkdownColumnAlignment) -> TextAlignment {
        switch alignment {
        case .leading:
            return .leading
        case .center:
            return .center
        case .trailing:
            return .trailing
        }
    }

    private func renderCell(_ rawText: String) -> Text {
        Text(ToneMarkdownParser.sanitizedAttributedInline(rawText))
    }
}

private struct ToneMarkdownInlineMediaView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let reference: ToneMarkdownMediaReference
    let onLoadMedia: ToneMarkdownView.MediaLoader?

    @State private var outcome: ToneMarkdownMediaLoadOutcome?
    @State private var isLoading: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            if onLoadMedia != nil {
                if isLoading || outcome == nil {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconSm)
                        Text(reference.alt.isEmpty ? "正在加载附件预览…" : "正在加载「\(reference.alt)」…")
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                    .padding(ToneTokens.Spacing.space3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
                } else if let outcome {
                    switch outcome {
                    case let .loaded(media):
                        switch media.kind {
                        case .image:
                            ToneImagePreviewView(
                                media: media,
                                maxHeight: 280,
                                maxPixelSize: ToneImageDownsampler.defaultInlineMaxPixelSize
                            )
                        case .pdf:
                            TonePDFPreviewView(media: media, compactInline: true)
                        }

                        if !reference.alt.isEmpty && media.kind == .image {
                            Text(reference.alt)
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }

                    case .blocked:
                        neutralFallbackCard(
                            systemImage: "shield.slash",
                            title: reference.alt.isEmpty ? "已拦截不安全的媒体链接" : reference.alt,
                            subtitle: "为保障安全，仅允许预览同源工作区内的安全图片与 PDF。"
                        )

                    case .failed:
                        neutralFallbackCard(
                            systemImage: "photo.badge.exclamationmark",
                            title: reference.alt.isEmpty ? "附件暂不可预览" : reference.alt,
                            subtitle: "请稍后重试或前往空间目录查看原文件。"
                        )
                    }
                }
            } else {
                neutralFallbackCard(
                    systemImage: "photo",
                    title: reference.alt.isEmpty ? "内嵌媒体" : reference.alt,
                    subtitle: "请在空间文档中打开以查看完整附件。"
                )
            }
        }
        .task(id: reference.source) {
            guard let onLoadMedia else { return }
            isLoading = true
            outcome = await onLoadMedia(reference)
            isLoading = false
        }
    }

    private func neutralFallbackCard(systemImage: String, title: String, subtitle: String) -> some View {
        HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
            Image(systemName: systemImage)
                .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .regular))
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                Text(title)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Text(subtitle)
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }
            Spacer(minLength: 0)
        }
        .padding(ToneTokens.Spacing.space3)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
    }
}

#if DEBUG
private struct ToneMarkdownPreviewShowcase: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let sampleMarkdown = """
    # 季度经营与系统巡检摘要

    > 核心工作区服务整体运行平稳，离线索引检索耗时低于 **1.0 ms**。

    | 指标项 | 上季度 | 本季度 | 变化 |
    | :--- | ---: | ---: | :---: |
    | 日均活跃会话 | 1,280 | 1,940 | +51.6% |
    | 端到端延迟 | 38 ms | 19 ms | -50.0% |

    ```swift
    struct WorkspaceSnapshot: Sendable {
        let activeSessions: Int
        let latencyMs: Double
    }
    ```
    """

    var body: some View {
        ScrollView {
            ToneCard {
                ToneMarkdownView(content: sampleMarkdown)
            }
            .padding(ToneTokens.Spacing.space4)
        }
        .background(theme.colors.bg.color(for: colorScheme))
        .toneTheme(ToneTheme())
    }
}

#Preview("Tone Markdown · Light") {
    ToneMarkdownPreviewShowcase()
        .preferredColorScheme(.light)
}

#Preview("Tone Markdown · Dark") {
    ToneMarkdownPreviewShowcase()
        .preferredColorScheme(.dark)
}
#endif
