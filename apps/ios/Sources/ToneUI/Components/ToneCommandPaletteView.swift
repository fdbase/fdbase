import SwiftUI

// MARK: - Command Palette Pure Models (Layer 0 ToneUI — Zero FDBCore / Infra Imports)

/// Semantic item categories inside ``ToneCommandPaletteView``.
public enum ToneCommandPaletteCategory: String, Sendable, Equatable, Hashable, CaseIterable {
    case quickAction
    case conversation
    case space
    case document
    case approval

    public var defaultTitle: String {
        switch self {
        case .quickAction:
            return "快捷指令"
        case .conversation:
            return "对话"
        case .space:
            return "空间"
        case .document:
            return "文档"
        case .approval:
            return "审批"
        }
    }

    public var defaultSystemImage: String {
        switch self {
        case .quickAction:
            return "bolt"
        case .conversation:
            return "bubble.left.and.bubble.right"
        case .space:
            return "folder"
        case .document:
            return "doc.text"
        case .approval:
            return "checkmark.square"
        }
    }
}

/// Actionable row model displayed inside ``ToneCommandPaletteView``.
public struct ToneCommandPaletteItem: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let subtitle: String?
    public let systemImage: String
    public let category: ToneCommandPaletteCategory
    public let badgeText: String?
    public let badgeTone: ToneSemanticTone
    public let shortcutHint: String?
    public let keywords: [String]

    public init(
        id: String,
        title: String,
        subtitle: String? = nil,
        systemImage: String? = nil,
        category: ToneCommandPaletteCategory = .quickAction,
        badgeText: String? = nil,
        badgeTone: ToneSemanticTone = .neutral,
        shortcutHint: String? = nil,
        keywords: [String] = []
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.systemImage = systemImage ?? category.defaultSystemImage
        self.category = category
        self.badgeText = badgeText
        self.badgeTone = badgeTone
        self.shortcutHint = shortcutHint
        self.keywords = keywords
    }

    /// Instant case- and diacritic-insensitive multi-token matcher across title, subtitle,
    /// badge, category title, and search keywords.
    public func matches(query: String) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }

        let tokens = trimmed
            .split(whereSeparator: \.isWhitespace)
            .map { Self.normalizeSearchToken(String($0)) }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return true }

        var searchableFields: [String] = [
            Self.normalizeSearchToken(title),
            Self.normalizeSearchToken(category.defaultTitle),
        ]
        if let subtitle, !subtitle.isEmpty {
            searchableFields.append(Self.normalizeSearchToken(subtitle))
        }
        if let badgeText, !badgeText.isEmpty {
            searchableFields.append(Self.normalizeSearchToken(badgeText))
        }
        for keyword in keywords where !keyword.isEmpty {
            searchableFields.append(Self.normalizeSearchToken(keyword))
        }

        return tokens.allSatisfy { token in
            searchableFields.contains { field in
                field.contains(token)
            }
        }
    }

    private static func normalizeSearchToken(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
    }
}

/// Grouped section inside ``ToneCommandPaletteView``.
public struct ToneCommandPaletteSection: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let category: ToneCommandPaletteCategory?
    public let items: [ToneCommandPaletteItem]

    public init(
        id: String,
        title: String,
        category: ToneCommandPaletteCategory? = nil,
        items: [ToneCommandPaletteItem]
    ) {
        self.id = id
        self.title = title
        self.category = category
        self.items = items
    }

    /// Groups flat command palette items by ``ToneCommandPaletteCategory`` in canonical order.
    public static func group(_ items: [ToneCommandPaletteItem]) -> [ToneCommandPaletteSection] {
        var buckets: [ToneCommandPaletteCategory: [ToneCommandPaletteItem]] = [:]
        for item in items {
            buckets[item.category, default: []].append(item)
        }
        return ToneCommandPaletteCategory.allCases.compactMap { category in
            guard let matched = buckets[category], !matched.isEmpty else { return nil }
            return ToneCommandPaletteSection(
                id: category.rawValue,
                title: category.defaultTitle,
                category: category,
                items: matched
            )
        }
    }

    /// Filters sections against `query`, dropping sections whose items become empty.
    public static func filter(
        sections: [ToneCommandPaletteSection],
        query: String
    ) -> [ToneCommandPaletteSection] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return sections.filter { !$0.items.isEmpty }
        }
        return sections.compactMap { section in
            let matchedItems = section.items.filter { $0.matches(query: trimmed) }
            guard !matchedItems.isEmpty else { return nil }
            return ToneCommandPaletteSection(
                id: section.id,
                title: section.title,
                category: section.category,
                items: matchedItems
            )
        }
    }

    /// Total visible item count across all sections.
    public static func totalItemCount(in sections: [ToneCommandPaletteSection]) -> Int {
        sections.reduce(0) { $0 + $1.items.count }
    }

    /// Resolves the active highlighted item ID, falling back to the first available item.
    public static func resolvedActiveItemID(
        in sections: [ToneCommandPaletteSection],
        preferredID: String?
    ) -> String? {
        let flat = sections.flatMap(\.items)
        guard !flat.isEmpty else { return nil }
        if let preferredID, flat.contains(where: { $0.id == preferredID }) {
            return preferredID
        }
        return flat.first?.id
    }

    /// Steps the highlighted item forward (`+1`) or backward (`-1`) across visible sections.
    public static func stepSelection(
        in sections: [ToneCommandPaletteSection],
        currentID: String?,
        delta: Int
    ) -> String? {
        let flat = sections.flatMap(\.items)
        guard !flat.isEmpty else { return nil }
        guard let currentID,
              let currentIndex = flat.firstIndex(where: { $0.id == currentID }) else {
            return delta >= 0 ? flat.first?.id : flat.last?.id
        }
        let nextIndex = min(max(0, currentIndex + delta), flat.count - 1)
        return flat[nextIndex].id
    }
}

// MARK: - Tone UI v1.3 Command Palette Modal (`⌘K`)

/// Pure Tone UI v1.3 `⌘K` Command Palette modal supporting instant filtering across
/// conversations, spaces, documents, approvals, and quick actions, highlighted active row,
/// keyboard navigation (`↑`/`↓` selection, `Return` execute, `Esc` dismiss), `.monospacedDigit()`
/// result counts, calm empty state, and full VoiceOver accessibility.
public struct ToneCommandPaletteView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Binding private var query: String
    private let sections: [ToneCommandPaletteSection]
    private let placeholder: String
    private let isPreFiltered: Bool
    private let isSearching: Bool
    private let onSelect: (ToneCommandPaletteItem) -> Void
    private let onDismiss: () -> Void

    @State private var selectedItemID: String?
    @FocusState private var isSearchFieldFocused: Bool

    public init(
        query: Binding<String>,
        sections: [ToneCommandPaletteSection],
        placeholder: String = "搜索对话、空间、文档或快捷指令…",
        isPreFiltered: Bool = false,
        isSearching: Bool = false,
        initialSelectedItemID: String? = nil,
        onSelect: @escaping (ToneCommandPaletteItem) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self._query = query
        self.sections = sections
        self.placeholder = placeholder
        self.isPreFiltered = isPreFiltered
        self.isSearching = isSearching
        self._selectedItemID = State(initialValue: initialSelectedItemID)
        self.onSelect = onSelect
        self.onDismiss = onDismiss
    }

    private var visibleSections: [ToneCommandPaletteSection] {
        if isPreFiltered {
            return sections.filter { !$0.items.isEmpty }
        }
        return ToneCommandPaletteSection.filter(sections: sections, query: query)
    }

    private var activeItemID: String? {
        ToneCommandPaletteSection.resolvedActiveItemID(in: visibleSections, preferredID: selectedItemID)
    }

    private var activeItem: ToneCommandPaletteItem? {
        guard let activeItemID else { return nil }
        return visibleSections.lazy.flatMap(\.items).first { $0.id == activeItemID }
    }

    private var totalResultCount: Int {
        ToneCommandPaletteSection.totalItemCount(in: visibleSections)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            dragHandle
            searchHeaderBar
            ToneDivider(subtle: false)
            resultsCountStrip
            ToneDivider(subtle: true)
            resultsScrollArea
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(theme.colors.bgElevated.color(for: colorScheme))
        .presentationBackground(theme.colors.bgElevated.color(for: colorScheme))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fdb.command_palette")
        .background(keyboardShortcutsLayer)
        .onAppear {
            selectedItemID = ToneCommandPaletteSection.resolvedActiveItemID(
                in: visibleSections,
                preferredID: selectedItemID
            )
            isSearchFieldFocused = true
        }
        .onChange(of: query) { _, _ in
            selectedItemID = ToneCommandPaletteSection.resolvedActiveItemID(
                in: visibleSections,
                preferredID: nil
            )
        }
        .onChange(of: sections) { _, _ in
            selectedItemID = ToneCommandPaletteSection.resolvedActiveItemID(
                in: visibleSections,
                preferredID: selectedItemID
            )
        }
        .onKeyPress(.upArrow) {
            moveHighlight(delta: -1)
            return .handled
        }
        .onKeyPress(.downArrow) {
            moveHighlight(delta: 1)
            return .handled
        }
        .onKeyPress(.escape) {
            onDismiss()
            return .handled
        }
    }

    private var dragHandle: some View {
        HStack {
            Spacer()
            Capsule(style: .continuous)
                .fill(theme.colors.borderStrong.color(for: colorScheme))
                .frame(
                    width: ToneTokens.TouchTargets.sheetHandleWidth,
                    height: ToneTokens.TouchTargets.sheetHandleHeight
                )
                .accessibilityHidden(true)
            Spacer()
        }
        .padding(.top, ToneTokens.Spacing.space2)
        .padding(.bottom, ToneTokens.Spacing.space1)
    }

    private var searchHeaderBar: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                .accessibilityHidden(true)

            TextField(placeholder, text: $query)
                .toneInputFont()
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .focused($isSearchFieldFocused)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit {
                    executeHighlightedItem()
                }
                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                .accessibilityLabel("命令面板搜索框")
                .accessibilityIdentifier("fdb.command_palette.search")

            if isSearching {
                ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
            } else if !query.isEmpty {
                ToneIconButton(
                    systemImage: "xmark.circle.fill",
                    accessibilityLabel: "清空搜索关键词"
                ) {
                    query = ""
                }
            }

            ToneIconButton(
                systemImage: "xmark",
                accessibilityLabel: "关闭命令面板"
            ) {
                onDismiss()
            }
            .accessibilityIdentifier("fdb.command_palette.close")
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.vertical, ToneTokens.Spacing.space2)
    }

    private var resultsCountStrip: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "全部可用入口" : "实时检索结果")
                .toneFont(.xs, weight: .medium)
                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

            Spacer(minLength: ToneTokens.Spacing.space2)

            Text("\(totalResultCount) 项")
                .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                .accessibilityLabel("共 \(totalResultCount) 项结果")
                .accessibilityIdentifier("fdb.command_palette.count")
        }
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
    }

    @ViewBuilder
    private var resultsScrollArea: some View {
        if visibleSections.isEmpty {
            ScrollView {
                ToneEmptyState(
                    systemImage: "magnifyingglass",
                    title: "未找到匹配的指令或内容",
                    message: query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "当前工作区暂无可快速跳转的内容。"
                        : "请尝试更换关键词，或清空搜索查看快捷指令。",
                    actionTitle: query.isEmpty ? nil : "清空搜索"
                ) {
                    query = ""
                }
                .padding(.top, ToneTokens.Spacing.space6)
            }
            .scrollDismissesKeyboard(.interactively)
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                        ForEach(visibleSections) { section in
                            sectionBlock(section)
                        }
                    }
                    .padding(.horizontal, ToneTokens.Spacing.space4)
                    .padding(.vertical, ToneTokens.Spacing.space4)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: activeItemID) { _, nextID in
                    guard let nextID else { return }
                    ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                        proxy.scrollTo(nextID, anchor: .center)
                    }
                }
            }
        }
    }

    private func sectionBlock(_ section: ToneCommandPaletteSection) -> some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                Text(section.title)
                    .toneFont(.xs, weight: .semibold)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: ToneTokens.Spacing.space2)

                Text("\(section.items.count)")
                    .toneFont(.xs, weight: .medium, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, ToneTokens.Spacing.space1)

            VStack(spacing: ToneTokens.Spacing.space1) {
                ForEach(section.items) { item in
                    paletteRow(item, isHighlighted: item.id == activeItemID)
                        .id(item.id)
                }
            }
        }
    }

    private func paletteRow(_ item: ToneCommandPaletteItem, isHighlighted: Bool) -> some View {
        Button {
            selectedItemID = item.id
            onSelect(item)
        } label: {
            HStack(spacing: ToneTokens.Spacing.space3) {
                Image(systemName: item.systemImage)
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: isHighlighted ? .semibold : .medium))
                    .foregroundStyle(
                        isHighlighted
                            ? theme.colors.ink.color(for: colorScheme)
                            : theme.colors.inkSecondary.color(for: colorScheme)
                    )
                    .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)
                    .background(
                        isHighlighted
                            ? theme.colors.bgCard.color(for: colorScheme)
                            : theme.colors.bgSubtle.color(for: colorScheme)
                    )
                    .toneClipped(.sm)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                    Text(item.title)
                        .toneFont(.base, weight: isHighlighted ? .semibold : .medium)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)

                    if let subtitle = item.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: ToneTokens.Spacing.space2)

                if let badgeText = item.badgeText, !badgeText.isEmpty {
                    ToneBadge(badgeText, tone: item.badgeTone)
                }

                if let shortcut = item.shortcutHint, !shortcut.isEmpty {
                    shortcutKeycap(shortcut)
                } else if isHighlighted {
                    Image(systemName: "return")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, ToneTokens.Spacing.space3)
            .padding(.vertical, ToneTokens.Spacing.space2)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
            .background(
                isHighlighted
                    ? theme.colors.bgSelected.color(for: colorScheme)
                    : theme.colors.bgCard.color(for: colorScheme)
            )
            .toneClipped(.md)
            .toneBorder(
                isHighlighted
                    ? theme.colors.borderStrong.color(for: colorScheme)
                    : theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                radius: ToneTokens.Radii.md,
                lineWidth: isHighlighted ? 1.5 : 1.0
            )
            .contentShape(ToneShapes.rect(.md))
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
        .accessibilityLabel(accessibilityRowLabel(for: item))
        .accessibilityValue(isHighlighted ? "当前高亮" : "")
        .accessibilityHint("双击立即跳转")
        .accessibilityAddTraits(isHighlighted ? [.isSelected] : [])
        .accessibilityIdentifier("fdb.command_palette.item.\(item.id)")
    }

    private func shortcutKeycap(_ shortcut: String) -> some View {
        let borderColor = theme.colors.borderColor(
            subtle: true,
            for: colorScheme,
            contrast: colorSchemeContrast
        )
        return Text(shortcut)
            .toneFont(.code, weight: .medium, monospacedDigits: true)
            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            .padding(.horizontal, ToneTokens.Spacing.space2)
            .padding(.vertical, ToneTokens.Spacing.space0_5)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
            .toneClipped(.sm)
            .toneBorder(borderColor, radius: ToneTokens.Radii.sm, lineWidth: 1.0)
    }

    private var keyboardShortcutsLayer: some View {
        ZStack {
            Button("执行高亮指令") {
                executeHighlightedItem()
            }
            .keyboardShortcut(.return, modifiers: [])

            Button("关闭命令面板") {
                onDismiss()
            }
            .keyboardShortcut(.cancelAction)
        }
        .opacity(0.0)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func moveHighlight(delta: Int) {
        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
            selectedItemID = ToneCommandPaletteSection.stepSelection(
                in: visibleSections,
                currentID: activeItemID,
                delta: delta
            )
        }
    }

    private func executeHighlightedItem() {
        if let activeItem {
            onSelect(activeItem)
        }
    }

    private func accessibilityRowLabel(for item: ToneCommandPaletteItem) -> String {
        var parts = [item.category.defaultTitle, item.title]
        if let subtitle = item.subtitle, !subtitle.isEmpty {
            parts.append(subtitle)
        }
        if let badgeText = item.badgeText, !badgeText.isEmpty {
            parts.append(badgeText)
        }
        return parts.joined(separator: "，")
    }
}

#if DEBUG
private struct ToneCommandPalettePreviewHost: View {
    @State private var query: String = ""

    private let sections: [ToneCommandPaletteSection] = ToneCommandPaletteSection.group([
        ToneCommandPaletteItem(
            id: "act_new_chat",
            title: "新建工作区对话",
            subtitle: "立即向智能助手发起提问",
            systemImage: "square.and.pencil",
            category: .quickAction,
            shortcutHint: "⌘N",
            keywords: ["chat", "new"]
        ),
        ToneCommandPaletteItem(
            id: "act_voice",
            title: "开启随手录音驾驶舱",
            subtitle: "本地分片落盘与实时离线转写",
            systemImage: "mic.fill",
            category: .quickAction,
            badgeText: "就绪",
            badgeTone: .info,
            keywords: ["voice", "meeting"]
        ),
        ToneCommandPaletteItem(
            id: "conv_q4",
            title: "季度经营指标复盘",
            subtitle: "已汇总核心营收与毛利率趋势",
            category: .conversation,
            badgeText: "2 条未读",
            badgeTone: .info
        ),
        ToneCommandPaletteItem(
            id: "space_eng",
            title: "工程研发知识库",
            subtitle: "包含架构决策与发版核查清单",
            category: .space,
            badgeText: "28 项",
            badgeTone: .neutral
        ),
        ToneCommandPaletteItem(
            id: "doc_readme",
            title: "README.md",
            subtitle: "工程研发知识库 / 移动端发版规范",
            category: .document
        ),
    ])

    var body: some View {
        ToneCommandPaletteView(
            query: $query,
            sections: sections,
            onSelect: { _ in },
            onDismiss: {}
        )
        .toneTheme(ToneTheme())
    }
}

#Preview("Command Palette · Light") {
    ToneCommandPalettePreviewHost()
        .preferredColorScheme(.light)
}

#Preview("Command Palette · Dark") {
    ToneCommandPalettePreviewHost()
        .preferredColorScheme(.dark)
}
#endif
