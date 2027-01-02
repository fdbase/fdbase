import FDBCore
import SwiftUI
import ToneUI

public struct ToneThinkingStreamBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    private let block: ToneIRBlock
    @State private var isExpanded: Bool

    public init(block: ToneIRBlock) {
        self.block = block
        let status = block.props?["status"]?.stringValue?.lowercased() ?? "done"
        _isExpanded = State(initialValue: !(block.props?["collapsed_by_default"]?.boolValue ?? (status == "done")))
    }

    public var body: some View {
        let status = block.props?["status"]?.stringValue?.lowercased() ?? "done"
        let markdown = block.props?["content_markdown"]?.stringValue ?? ""
        ToneIRBlockSurface {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                Button { isExpanded.toggle() } label: {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        if status == "streaming" { ToneSpinner(size: ToneTokens.TouchTargets.iconSm) } else {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: ToneTokens.TouchTargets.iconXs, weight: .medium))
                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        }
                        Text(block.props?["summary"]?.stringValue ?? block.title ?? "推演思路").toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme)).frame(maxWidth: .infinity, alignment: .leading)
                        ToneBadge(status == "streaming" ? "推演中" : "已推演", tone: .neutral)
                    }.frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                }.buttonStyle(.plain)
                if isExpanded && !markdown.isEmpty {
                    ToneDivider(subtle: true)
                    Text(markdown).toneFont(.sm, weight: .regular).foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}

public struct ToneInquiryOption: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let recommended: Bool
    public let tradeoff: String?

    public static func parseList(from block: ToneIRBlock) -> [ToneInquiryOption] {
        (block.props?["options"]?.arrayValue ?? []).enumerated().compactMap { idx, item in
            guard let o = item.objectValue, let label = o["label"]?.stringValue, !label.isEmpty else { return nil }
            return ToneInquiryOption(id: o["id"]?.stringValue ?? "opt_\(idx)", label: label,
                description: o["description"]?.stringValue, recommended: o["recommended"]?.boolValue ?? false, tradeoff: o["tradeoff"]?.stringValue)
        }
    }
}

public enum ToneQuestionSubmissionBuilder: Sendable {
    public static func buildPayload(
        block: ToneIRBlock, inputMode: String, selectedIDs: [String], scaleValue: Int?, rankedIDs: [String], freeformText: String
    ) -> [String: String] {
        var payload: [String: String] = ["input_mode": inputMode]
        if let qid = block.props?["question_id"]?.stringValue { payload["question_id"] = qid }
        if let tid = block.props?["turn_id"]?.stringValue { payload["turn_id"] = tid }
        if inputMode == "single_select", let first = selectedIDs.first { payload["selected_id"] = first }
        else if inputMode == "multi_select" { payload["selected_ids"] = selectedIDs.joined(separator: ",") }
        else if inputMode == "scale", let scaleValue { payload["scale_value"] = String(scaleValue) }
        else if inputMode == "rank" { payload["ranked_ids"] = rankedIDs.joined(separator: ",") }
        let trimmed = freeformText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { payload["freeform"] = trimmed }
        return payload
    }
}

public struct ToneQuestionCardBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.toneIRDemotePrimaryActions) private var demotePrimaryActions
    private let block: ToneIRBlock
    private let callbacks: ToneIRCallbacks
    @State private var selectedIDs: [String] = []
    @State private var rankedIDs: [String]
    @State private var scaleValue: Int
    @State private var freeformText: String = ""

    public init(block: ToneIRBlock, callbacks: ToneIRCallbacks = ToneIRCallbacks()) {
        self.block = block
        self.callbacks = callbacks
        _rankedIDs = State(initialValue: ToneInquiryOption.parseList(from: block).map(\.id))
        let sMin = block.props?["scale"]?.objectValue?["min"]?.intValue.map(Int.init) ?? 1
        let sMax = block.props?["scale"]?.objectValue?["max"]?.intValue.map(Int.init) ?? 5
        _scaleValue = State(initialValue: (sMin + sMax) / 2)
    }

    public var body: some View {
        let mode = block.props?["input_mode"]?.stringValue ?? "single_select"
        let prompt = block.props?["prompt"]?.stringValue ?? block.description ?? ""
        let options = ToneInquiryOption.parseList(from: block)
        let allowFreeform = block.props?["allow_freeform"]?.boolValue ?? (mode == "short_text")
        ToneIRBlockSurface(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                if let title = block.title, !title.isEmpty { Text(title).toneFont(.base, weight: .semibold).foregroundStyle(theme.colors.ink.color(for: colorScheme)) }
                if !prompt.isEmpty { Text(prompt).toneFont(.sm, weight: .regular).foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme)) }
                if mode == "scale" { scaleSelector }
                else if mode == "rank" { rankList(options: options) }
                else if mode == "single_select" || mode == "multi_select" { optionList(options: options, isMulti: mode == "multi_select") }
                if allowFreeform || mode == "short_text" {
                    ToneTextField(label: mode == "short_text" ? "请输入回答" : "补充说明（可选）", placeholder: "输入补充背景或自定义方案…", text: $freeformText, isMultiline: true)
                }
                if block.props?["allow_attachments"]?.boolValue == true {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Image(systemName: "paperclip").font(.system(size: ToneTokens.TouchTargets.iconXs, weight: .medium))
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                        Text("支持附带上下文附件或文档引用").toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    }
                }
                ToneButton(block.action?.submitLabel ?? "提交回答", variant: demotePrimaryActions ? .secondary : .primary, fullWidth: true) { submit(mode: mode) }
            }
        }
    }

    private func optionList(options: [ToneInquiryOption], isMulti: Bool) -> some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            ForEach(options) { opt in
                let sel = selectedIDs.contains(opt.id)
                Button {
                    if isMulti { if sel { selectedIDs.removeAll { $0 == opt.id } } else { selectedIDs.append(opt.id) } } else { selectedIDs = [opt.id] }
                } label: {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Image(systemName: sel ? "checkmark.circle.fill" : "circle").font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium)).foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            Text(opt.label).toneFont(.sm, weight: .medium).foregroundStyle(theme.colors.ink.color(for: colorScheme)).frame(maxWidth: .infinity, alignment: .leading)
                            if opt.recommended { ToneBadge("推荐", tone: .info) }
                        }
                        if let desc = opt.description, !desc.isEmpty { Text(desc).toneFont(.xs, weight: .regular).foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme)) }
                        if let t = opt.tradeoff, !t.isEmpty { Text("权衡：\(t)").toneFont(.xs, weight: .regular).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)) }
                    }
                    .padding(ToneTokens.Spacing.space3).frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                    .background((sel ? theme.colors.bgSubtle : theme.colors.bg).color(for: colorScheme)).toneClipped(.md)
                    .toneBorder(theme.colors.borderColor(subtle: !sel, for: colorScheme, contrast: colorSchemeContrast), radius: ToneTokens.Radii.md, lineWidth: 1.0)
                }.buttonStyle(.plain)
            }
        }
    }

    private var scaleSelector: some View {
        let obj = block.props?["scale"]?.objectValue
        let minVal = obj?["min"]?.intValue.map(Int.init) ?? 1
        let maxVal = max(minVal + 1, obj?["max"]?.intValue.map(Int.init) ?? 5)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(minVal...maxVal, id: \.self) { step in ToneButton("\(step)", variant: scaleValue == step ? .primary : .secondary) { scaleValue = step } }
            }
            if obj?["min_label"]?.stringValue != nil || obj?["max_label"]?.stringValue != nil {
                HStack {
                    Text(obj?["min_label"]?.stringValue ?? "").toneFont(.xs, weight: .regular).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Spacer()
                    Text(obj?["max_label"]?.stringValue ?? "").toneFont(.xs, weight: .regular).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            }
        }
    }

    private func rankList(options: [ToneInquiryOption]) -> some View {
        let byID = Dictionary(uniqueKeysWithValues: options.map { ($0.id, $0) })
        let ordered = rankedIDs.compactMap { byID[$0] }
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            ForEach(Array(ordered.enumerated()), id: \.element.id) { idx, opt in
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text("\(idx + 1).").toneFont(.sm, weight: .medium, monospacedDigits: true).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Text(opt.label).toneFont(.sm, weight: .regular).foregroundStyle(theme.colors.ink.color(for: colorScheme)).frame(maxWidth: .infinity, alignment: .leading)
                    if idx > 0 { ToneButton("↑", variant: .ghost) { rankedIDs.swapAt(idx, idx - 1) } }
                    if idx < ordered.count - 1 { ToneButton("↓", variant: .ghost) { rankedIDs.swapAt(idx, idx + 1) } }
                }.padding(.vertical, ToneTokens.Spacing.space1_5)
            }
        }
    }

    private func submit(mode: String) {
        let payload = ToneQuestionSubmissionBuilder.buildPayload(block: block, inputMode: mode, selectedIDs: selectedIDs, scaleValue: mode == "scale" ? scaleValue : nil, rankedIDs: rankedIDs, freeformText: freeformText)
        if let ev = block.action?.emitEvent, !ev.isEmpty { callbacks.onEmit(block.id ?? "question", ev, payload, block.action?.requiresApproval ?? false, block.action?.approvalID) }
        else if let uri = block.action?.actionURI, !uri.isEmpty { callbacks.onAction(uri, payload) }
    }
}

public struct ToneVisualContextBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    private let block: ToneIRBlock
    @State private var isExpanded: Bool

    public init(block: ToneIRBlock) {
        self.block = block
        _isExpanded = State(initialValue: !(block.props?["collapsible"]?.boolValue ?? false))
    }

    public var body: some View {
        let kind = block.props?["context_kind"]?.stringValue ?? "quote"
        let content = block.props?["content"]?.stringValue ?? ""
        ToneIRBlockSurface {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(block.title ?? "参考上下文").toneFont(.sm, weight: .semibold).foregroundStyle(theme.colors.ink.color(for: colorScheme)).frame(maxWidth: .infinity, alignment: .leading)
                    ToneBadge(block.props?["language"]?.stringValue ?? kind, tone: .neutral)
                    if block.props?["collapsible"]?.boolValue == true { ToneButton(isExpanded ? "收起" : "展开", variant: .ghost) { isExpanded.toggle() } }
                }
                if let uri = block.props?["source_uri"]?.stringValue, !uri.isEmpty { Text(uri).toneFont(.xs, weight: .regular).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)) }
                if isExpanded {
                    if kind == "table" && !block.columns.isEmpty {
                        VStack(spacing: ToneTokens.Spacing.space1_5) {
                            HStack(spacing: ToneTokens.Spacing.space2) { ForEach(block.columns, id: \.fieldKey) { Text($0.label).toneFont(.xs, weight: .medium).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)).frame(maxWidth: .infinity, alignment: .leading) } }
                            ToneDivider(subtle: true)
                            ForEach(Array(block.rows.enumerated()), id: \.offset) { _, row in HStack(spacing: ToneTokens.Spacing.space2) { ForEach(Array(row.enumerated()), id: \.offset) { _, cell in Text(cell.displayString).toneFont(.xs, weight: .regular, monospacedDigits: true).foregroundStyle(theme.colors.ink.color(for: colorScheme)).frame(maxWidth: .infinity, alignment: .leading) } } }
                        }
                    } else if !content.isEmpty {
                        Text(content).toneFont(.xs, weight: .regular, monospacedDigits: kind == "code").foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .padding(ToneTokens.Spacing.space3).frame(maxWidth: .infinity, alignment: .leading).background(theme.colors.bgSubtle.color(for: colorScheme)).toneClipped(.sm)
                    }
                }
            }
        }
    }
}

public struct ToneBranchNavigatorBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    private let block: ToneIRBlock
    private let callbacks: ToneIRCallbacks

    public init(block: ToneIRBlock, callbacks: ToneIRCallbacks = ToneIRCallbacks()) { self.block = block; self.callbacks = callbacks }

    public var body: some View {
        let activeIdx = block.props?["active_branch_index"]?.intValue.map(Int.init) ?? 0
        let total = max(1, block.props?["total_branches"]?.intValue.map(Int.init) ?? 1)
        let branches = block.props?["branches"]?.arrayValue ?? []
        ToneIRBlockSurface {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(block.title ?? "分支导航").toneFont(.sm, weight: .medium).foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Text("\(activeIdx + 1) / \(total)").toneFont(.xs, weight: .regular, monospacedDigits: true).foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Spacer()
                    if block.props?["is_canonical"]?.boolValue == true { ToneBadge("主分支", tone: .neutral) }
                }
                if !branches.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ForEach(Array(branches.enumerated()), id: \.offset) { idx, item in
                                let obj = item.objectValue
                                ToneButton(obj?["label"]?.stringValue ?? "分支 \(idx + 1)", variant: idx == activeIdx ? .primary : .secondary) {
                                    let payload: [String: String] = ["branch_id": obj?["branch_id"]?.stringValue ?? "br_\(idx)", "turn_id": obj?["turn_id"]?.stringValue ?? "", "branch_index": String(idx)]
                                    if let ev = block.action?.emitEvent, !ev.isEmpty { callbacks.onEmit(block.id ?? "branch", ev, payload, block.action?.requiresApproval ?? false, block.action?.approvalID) }
                                    else if let uri = block.action?.actionURI, !uri.isEmpty { callbacks.onAction(uri, payload) }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
