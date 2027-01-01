import FDBCore
import SwiftUI
import ToneUI

/// Restrained Tone UI empty-page template starter strip displayed when an opened editable
/// `page` has empty markdown content. Automatically hides once content is entered or applied.
struct KBEmptyPageStarterView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let templates: [WorkspacePageTemplate]
    let isApplying: Bool
    let onApplyTemplate: (WorkspacePageTemplate) -> Void

    private let columns: [GridItem] = [
        GridItem(.flexible(), spacing: ToneTokens.Spacing.space2),
        GridItem(.flexible(), spacing: ToneTokens.Spacing.space2),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack(spacing: ToneTokens.Spacing.space1_5) {
                Image(systemName: "sparkles")
                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))

                Text("选择模板快速开始，或直接在下方输入正文")
                    .toneFont(.xs, weight: .medium)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    .lineLimit(2)

                Spacer(minLength: ToneTokens.Spacing.space2)

                if isApplying {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconSm)
                }
            }

            LazyVGrid(columns: columns, spacing: ToneTokens.Spacing.space2) {
                ForEach(templates) { template in
                    templateTile(template)
                }
            }
        }
        .padding(ToneTokens.Spacing.space3)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
        .accessibilityIdentifier("kb_empty_page_starter")
    }

    private func templateTile(_ template: WorkspacePageTemplate) -> some View {
        Button {
            onApplyTemplate(template)
        } label: {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                HStack(spacing: ToneTokens.Spacing.space1_5) {
                    Image(systemName: template.sfSymbolName)
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    Text(template.displayTitle)
                        .toneFont(.sm, weight: .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                }

                if !template.displayDescription.isEmpty {
                    Text(template.displayDescription)
                        .toneFont(.xs, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(ToneTokens.Spacing.space3)
            .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .topLeading)
            .background(theme.colors.bgSurface.color(for: colorScheme))
            .toneClipped(.md)
            .toneBorder(
                theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                radius: ToneTokens.Radii.md,
                lineWidth: 1.0
            )
            .contentShape(ToneShapes.rect(.md))
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleButton))
        .disabled(isApplying)
        .accessibilityLabel(template.displayTitle)
        .accessibilityIdentifier("kb_empty_starter_template_\(template.id)")
    }
}

/// Inline editable Markdown page body pairing title input, empty-page template starter strip,
/// and multiline content input (automatically hiding the starter strip once content is entered).
struct KBEditablePageBodyView: View {
    @Binding var title: String
    @Binding var content: String
    let templates: [WorkspacePageTemplate]
    let showEmptyPageStarter: Bool
    let isApplyingTemplate: Bool
    let onApplyTemplate: (WorkspacePageTemplate) -> Void
    let onBeginTyping: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            ToneTextField(label: "文档标题", placeholder: "输入页面标题", text: $title, accessibilityIdentifier: "kb_doc_title_input")
            if showEmptyPageStarter && !templates.isEmpty {
                KBEmptyPageStarterView(templates: templates, isApplying: isApplyingTemplate, onApplyTemplate: onApplyTemplate)
            }
            ToneTextField(label: "正文内容", placeholder: "开始输入 Markdown 正文…", text: $content, isMultiline: true, accessibilityIdentifier: "kb_doc_content_input")
                .onChange(of: content) { _, nextValue in
                    if !nextValue.isEmpty { onBeginTyping() }
                }
        }
    }
}
