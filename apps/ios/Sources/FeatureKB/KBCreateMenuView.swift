import FDBCore
import SwiftUI
import ToneUI

/// Unified `+` creation SwiftUI `Menu` driven by `WorkspaceCreateOptionsResponse`.
/// Supports instant blank page creation (no blocking title alert), a From Template submenu
/// with the starter templates, and New Table when `core.tables` is enabled and supported.
struct KBCreateMenuView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let createOptions: WorkspaceCreateOptionsResponse
    let parentContextLabel: String?
    let canCreatePage: Bool
    let canCreateTable: Bool
    let isDisabled: Bool
    let onCreateBlankPage: () -> Void
    let onCreateFromTemplate: (WorkspacePageTemplate) -> Void
    let onCreateTable: () -> Void

    var body: some View {
        Menu {
            Section { Text(contextHeaderText) }
            if canCreatePage {
                let pageOption = createOptions.pageOption
                Button(action: onCreateBlankPage) {
                    Label(pageOption?.displayTitle ?? "空白文档", systemImage: pageOption?.sfSymbolName ?? "doc.text")
                }
                .accessibilityIdentifier("kb_create_blank_page_item")

                if !createOptions.pageTemplates.isEmpty {
                    Menu {
                        ForEach(createOptions.pageTemplates) { template in
                            Button { onCreateFromTemplate(template) } label: {
                                Label(template.displayTitle, systemImage: template.sfSymbolName)
                            }
                            .accessibilityIdentifier("kb_create_template_\(template.id)")
                        }
                    } label: {
                        Label("从模板新建", systemImage: "sparkles")
                    }
                    .accessibilityIdentifier("kb_create_from_template_menu")
                }
            }
            if canCreateTable {
                let tableOption = createOptions.tableOption
                Button(action: onCreateTable) {
                    Label(tableOption?.displayTitle ?? "多维表格", systemImage: tableOption?.sfSymbolName ?? "tablecells")
                }
                .accessibilityIdentifier("kb_create_table_item")
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                .foregroundStyle(isDisabled ? theme.colors.inkDisabled.color(for: colorScheme) : theme.colors.ink.color(for: colorScheme))
                .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
                .contentShape(Rectangle())
        }
        .disabled(isDisabled || (!canCreatePage && !canCreateTable))
        .accessibilityLabel("新建")
        .accessibilityIdentifier("kb_create_menu_btn")
    }

    private var contextHeaderText: String {
        if let parentContextLabel, !parentContextLabel.isEmpty {
            return "在「\(parentContextLabel)」下新建"
        }
        return "在空间根目录新建"
    }
}
