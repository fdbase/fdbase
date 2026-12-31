import FDBCore
import SwiftUI
import ToneUI

/// Stable deterministic key for block arrays (never calls `UUID()` inside `body`).
/// Preserves unique `block.id` directly without appending index suffixes so SwiftUI `@State`
/// survives sibling insertions and filtering; falls back to indexed keys only on duplicates or missing IDs.
public struct IndexedToneIRBlock: Identifiable, Sendable {
    public let id: String
    public let index: Int
    public let block: ToneIRBlock

    public static func wrap(_ blocks: [ToneIRBlock], prefix: String) -> [IndexedToneIRBlock] {
        var idCounts: [String: Int] = [:]
        for block in blocks {
            if let rawID = block.id?.trimmingCharacters(in: .whitespacesAndNewlines), !rawID.isEmpty {
                idCounts[rawID, default: 0] += 1
            }
        }
        return blocks.enumerated().map { idx, block in
            let trimmedID = block.id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let stableID: String
            if !trimmedID.isEmpty {
                stableID = (idCounts[trimmedID] ?? 0) > 1 ? "\(trimmedID)_\(idx)" : trimmedID
            } else {
                stableID = "\(prefix)_\(block.type)_\(idx)"
            }
            return IndexedToneIRBlock(id: stableID, index: idx, block: block)
        }
    }
}

// MARK: - 1. AppPage

struct ToneAppPageBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    var body: some View {
        let children = IndexedToneIRBlock.wrap(block.children, prefix: block.id ?? "page")

        LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
            if (block.title?.isEmpty == false) || (block.description?.isEmpty == false) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                    if let title = block.title, !title.isEmpty {
                        Text(title)
                            .toneFont(.xlPlus, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }
                    if let description = block.description, !description.isEmpty {
                        Text(description)
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
            }

            ForEach(children) { item in
                ToneIRBlockView(block: item.block, callbacks: callbacks)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - 2. SplitMasterDetail (single-pass adaptive size-class + custom 7:5 Layout)

struct ToneSplitMasterDetailBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    var body: some View {
        let master = block.children.first
        let detail = block.children.count > 1 ? block.children[1] : nil
        let overflow = block.children.count > 2
            ? IndexedToneIRBlock.wrap(Array(block.children.dropFirst(2)), prefix: "\(block.id ?? "split")_extra")
            : []

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
            if let title = block.title, !title.isEmpty {
                Text(title)
                    .toneFont(.lg, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

            if let master, let detail {
                if horizontalSizeClass == .regular {
                    ToneProportionalSplitLayout(
                        leadingFraction: 7.0 / 12.0,
                        spacing: ToneTokens.Spacing.gridGutter
                    ) {
                        ToneIRBlockView(block: master, callbacks: callbacks)
                        ToneIRBlockView(block: detail, callbacks: callbacks)
                    }
                } else {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                        ToneIRBlockView(block: master, callbacks: callbacks)
                        ToneIRBlockView(block: detail, callbacks: callbacks)
                    }
                }
            } else if let master {
                ToneIRBlockView(block: master, callbacks: callbacks)
            }

            ForEach(overflow) { item in
                ToneIRBlockView(block: item.block, callbacks: callbacks)
            }
        }
    }
}

// MARK: - 3. TabsContainer (`ToneSegmentedControl` floating)

struct ToneTabsContainerBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var selectedIndex: Int

    init(block: ToneIRBlock, callbacks: ToneIRCallbacks) {
        self.block = block
        self.callbacks = callbacks
        let defaultIdx = Int(block.props?["defaultActiveTab"]?.intValue ?? 0)
        let clamped = block.children.isEmpty ? 0 : min(max(defaultIdx, 0), block.children.count - 1)
        self._selectedIndex = State(initialValue: clamped)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if let title = block.title, !title.isEmpty {
                Text(title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

            if block.children.isEmpty {
                ToneEmptyState(title: "暂无可切换视图")
            } else {
                let indices = Array(block.children.indices)
                ToneSegmentedControl(
                    options: indices,
                    selection: $selectedIndex
                ) { idx in
                    let child = block.children[idx]
                    return child.title ?? "视图 \(idx + 1)"
                }

                let safeIndex = min(max(selectedIndex, 0), block.children.count - 1)
                ToneIRBlockView(block: block.children[safeIndex], callbacks: callbacks)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            }
        }
    }
}

// MARK: - 4. PropertyDrawer (solid `bgElevated`, masked `••••` PSP values)

struct TonePropertyDrawerBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    var body: some View {
        let children = IndexedToneIRBlock.wrap(block.children, prefix: "\(block.id ?? "drawer")_child")

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
            ToneIRBlockSurface(elevation: .elevated) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let title = block.title, !title.isEmpty {
                        Text(title)
                            .toneFont(.base, weight: .semibold)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    }

                    if block.items.isEmpty {
                        Text("暂无属性明细")
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(block.items.enumerated()), id: \.offset) { idx, item in
                                let label = item["label"]?.displayString ?? item["field_key"]?.displayString ?? "属性"
                                let rawValue = item["value"]?.displayString ?? "—"
                                let isMasked = rawValue.contains("••••") || rawValue.contains("****")

                                HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space3) {
                                    Text(label)
                                        .toneFont(.sm, weight: .medium)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                    Spacer(minLength: ToneTokens.Spacing.space2)
                                    Text(isMasked ? "••••" : rawValue)
                                        .toneFont(.sm, weight: isMasked ? .medium : .semibold, monospacedDigits: true)
                                        .foregroundStyle(
                                            isMasked
                                                ? theme.colors.inkMuted.color(for: colorScheme)
                                                : theme.colors.ink.color(for: colorScheme)
                                        )
                                        .multilineTextAlignment(.trailing)
                                }
                                .padding(.vertical, ToneTokens.Spacing.rowPaddingY)
                                .accessibilityElement(children: .combine)
                                .accessibilityLabel(isMasked ? "\(label)，已脱敏隐藏" : "\(label)，\(rawValue)")

                                if idx < block.items.count - 1 {
                                    ToneDivider(subtle: true)
                                }
                            }
                        }
                    }
                }
            }

            // Render nested children as siblings (never nested ToneCard-in-ToneCard, P0-04)
            ForEach(children) { item in
                ToneIRBlockView(block: item.block, callbacks: callbacks)
            }
        }
    }
}
