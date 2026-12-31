import FDBCore
import SwiftUI
import ToneUI

// MARK: - 10. FormBlock (L0 <= 4 fields + ToneL2Disclosure for advanced, >= 16pt inputs, numeric & optional date validation)

/// Pure validation & payload builder for `FormBlock` (directly unit-testable).
public enum ToneFormValidationEngine: Sendable {
    public static func validateAndBuildPayload(
        fields: [ToneIRFormField],
        textValues: [String: String],
        boolValues: [String: Bool],
        dateValues: [String: Date],
        touchedDateFields: Set<String>
    ) -> (payload: [String: String], errors: [String: String]) {
        var nextErrors: [String: String] = [:]
        var payload: [String: String] = [:]
        let dateFormatter = ISO8601DateFormatter()
        dateFormatter.formatOptions = [.withFullDate]

        for field in fields {
            let fieldType = field.type.lowercased()
            switch fieldType {
            case "checkbox":
                let val = boolValues[field.fieldKey] ?? field.defaultValue?.boolValue ?? false
                payload[field.fieldKey] = val ? "true" : "false"

            case "date":
                if touchedDateFields.contains(field.fieldKey), let picked = dateValues[field.fieldKey] {
                    payload[field.fieldKey] = dateFormatter.string(from: picked)
                } else if let defaultDateStr = field.defaultValue?.stringValue,
                          !defaultDateStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    payload[field.fieldKey] = defaultDateStr.trimmingCharacters(in: .whitespacesAndNewlines)
                } else if field.required {
                    if let fallbackDate = dateValues[field.fieldKey] {
                        payload[field.fieldKey] = dateFormatter.string(from: fallbackDate)
                    } else {
                        nextErrors[field.fieldKey] = "请选择\(field.label)"
                    }
                }

            case "number":
                let val = (textValues[field.fieldKey] ?? field.defaultValue?.displayString ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if val.isEmpty {
                    if field.required {
                        nextErrors[field.fieldKey] = "请填写\(field.label)"
                    }
                } else if Double(val) == nil {
                    nextErrors[field.fieldKey] = "请输入有效的数字"
                } else {
                    payload[field.fieldKey] = val
                }

            default:
                let val = (textValues[field.fieldKey] ?? field.defaultValue?.displayString ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if field.required && val.isEmpty {
                    nextErrors[field.fieldKey] = "请填写\(field.label)"
                } else if !val.isEmpty || field.required {
                    payload[field.fieldKey] = val
                }
            }
        }

        return (payload, nextErrors)
    }
}

struct ToneFormBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.toneIRDemotePrimaryActions) private var demotePrimaryActions

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var textValues: [String: String] = [:]
    @State private var boolValues: [String: Bool] = [:]
    @State private var dateValues: [String: Date] = [:]
    @State private var touchedDateFields: Set<String> = []
    @State private var fieldErrors: [String: String] = [:]

    var body: some View {
        let fields = block.binding?.formFields ?? []
        let primaryFields = Array(fields.prefix(4))
        let advancedFields = fields.count > 4 ? Array(fields.dropFirst(4)) : []

        ToneIRBlockSurface {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                if let title = block.title, !title.isEmpty {
                    Text(title)
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }

                if fields.isEmpty {
                    ToneEmptyState(systemImage: "doc.text", title: "暂无可填写的表单项")
                } else {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.fieldGap) {
                        ForEach(primaryFields, id: \.fieldKey) { field in
                            formFieldView(field)
                        }
                    }

                    if !advancedFields.isEmpty {
                        ToneL2Disclosure(title: "更多填写项") {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.fieldGap) {
                                ForEach(advancedFields, id: \.fieldKey) { field in
                                    formFieldView(field)
                                }
                            }
                        }
                    }

                    ToneButton(
                        block.action?.submitLabel ?? "提交表单",
                        variant: demotePrimaryActions ? .secondary : .primary,
                        fullWidth: true
                    ) {
                        submitForm(fields: fields)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func formFieldView(_ field: ToneIRFormField) -> some View {
        let fieldType = field.type.lowercased()
        let errorText = fieldErrors[field.fieldKey]

        switch fieldType {
        case "checkbox":
            Toggle(isOn: boolBinding(for: field)) {
                Text(field.label)
                    .toneFont(.base, weight: .regular)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)

        case "select":
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                Text(field.required ? "\(field.label) *" : field.label)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                Menu {
                    ForEach(field.options, id: \.value) { opt in
                        Button(opt.label) {
                            textValues[field.fieldKey] = opt.value
                            fieldErrors.removeValue(forKey: field.fieldKey)
                        }
                    }
                } label: {
                    HStack {
                        Text(selectedOptionLabel(for: field))
                            .toneInputFont()
                            .foregroundStyle(
                                (textValues[field.fieldKey]?.isEmpty ?? true)
                                    ? theme.colors.inkFaint.color(for: colorScheme)
                                    : theme.colors.ink.color(for: colorScheme)
                            )
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    }
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .background(theme.colors.bgInput.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(
                        theme.colors.controlBorderColor(
                            hasError: errorText != nil,
                            for: colorScheme,
                            contrast: colorSchemeContrast
                        ),
                        radius: ToneTokens.Radii.md,
                        lineWidth: 1.0
                    )
                }

                if let errorText {
                    Text(errorText)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
                }
            }

        case "date":
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                if field.required || touchedDateFields.contains(field.fieldKey) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        DatePicker(
                            field.required ? "\(field.label) *" : field.label,
                            selection: dateBinding(for: field),
                            displayedComponents: [.date]
                        )
                        .toneInputFont()
                        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)

                        if !field.required {
                            ToneButton("清除", variant: .ghost) {
                                touchedDateFields.remove(field.fieldKey)
                                dateValues.removeValue(forKey: field.fieldKey)
                            }
                        }
                    }
                } else {
                    HStack {
                        Text(field.label)
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        Spacer()
                        ToneButton("选择日期", systemImage: "calendar", variant: .secondary) {
                            let initial = dateValues[field.fieldKey] ?? Date()
                            dateValues[field.fieldKey] = initial
                            touchedDateFields.insert(field.fieldKey)
                            fieldErrors.removeValue(forKey: field.fieldKey)
                        }
                    }
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                }

                if let errorText {
                    Text(errorText)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
                }
            }

        case "number":
            ToneTextField(
                label: field.required ? "\(field.label) *" : field.label,
                placeholder: field.placeholder ?? "",
                text: textBinding(for: field),
                errorMessage: errorText
            )
            #if os(iOS)
            .keyboardType(.decimalPad)
            #endif

        case "textarea":
            ToneTextField(
                label: field.required ? "\(field.label) *" : field.label,
                placeholder: field.placeholder ?? "",
                text: textBinding(for: field),
                errorMessage: errorText,
                isMultiline: true
            )

        default:
            ToneTextField(
                label: field.required ? "\(field.label) *" : field.label,
                placeholder: field.placeholder ?? "",
                text: textBinding(for: field),
                errorMessage: errorText
            )
        }
    }

    private func textBinding(for field: ToneIRFormField) -> Binding<String> {
        Binding(
            get: { textValues[field.fieldKey] ?? field.defaultValue?.displayString ?? "" },
            set: { newValue in
                textValues[field.fieldKey] = newValue
                fieldErrors.removeValue(forKey: field.fieldKey)
            }
        )
    }

    private func boolBinding(for field: ToneIRFormField) -> Binding<Bool> {
        Binding(
            get: { boolValues[field.fieldKey] ?? field.defaultValue?.boolValue ?? false },
            set: { newValue in
                boolValues[field.fieldKey] = newValue
            }
        )
    }

    private func dateBinding(for field: ToneIRFormField) -> Binding<Date> {
        Binding(
            get: { dateValues[field.fieldKey] ?? Date() },
            set: { newValue in
                dateValues[field.fieldKey] = newValue
                touchedDateFields.insert(field.fieldKey)
                fieldErrors.removeValue(forKey: field.fieldKey)
            }
        )
    }

    private func selectedOptionLabel(for field: ToneIRFormField) -> String {
        let current = textValues[field.fieldKey] ?? field.defaultValue?.displayString ?? ""
        if let matched = field.options.first(where: { $0.value == current }) {
            return matched.label
        }
        return field.placeholder ?? "请选择"
    }

    private func submitForm(fields: [ToneIRFormField]) {
        var effectiveTouched = touchedDateFields
        var effectiveDates = dateValues
        for field in fields where field.type.lowercased() == "date" && field.required {
            if effectiveDates[field.fieldKey] == nil {
                effectiveDates[field.fieldKey] = Date()
            }
            effectiveTouched.insert(field.fieldKey)
        }

        let result = ToneFormValidationEngine.validateAndBuildPayload(
            fields: fields,
            textValues: textValues,
            boolValues: boolValues,
            dateValues: effectiveDates,
            touchedDateFields: effectiveTouched
        )
        fieldErrors = result.errors
        guard result.errors.isEmpty else { return }
        callbacks.onFormSubmit(block.id ?? "form", block.action?.actionURI, result.payload)
    }
}

// MARK: - 11. DiffReviewBlock (strikethrough before -> after, neutral hairline)

public struct ToneDiffReviewBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let block: ToneIRBlock

    public init(block: ToneIRBlock) {
        self.block = block
    }

    public var body: some View {
        ToneIRBlockSurface(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                if let title = block.title, !title.isEmpty {
                    Text(title)
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }

                if block.items.isEmpty {
                    Text("暂无变更对比")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(block.items.enumerated()), id: \.offset) { idx, item in
                            let label = item["label"]?.displayString ?? item["field_key"]?.displayString ?? "变更项"
                            let before = item["before"]?.displayString ?? "—"
                            let after = item["after"]?.displayString ?? "—"

                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                Text(label)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                                HStack(spacing: ToneTokens.Spacing.space2) {
                                    Text(before)
                                        .toneFont(.sm, weight: .regular, monospacedDigits: true)
                                        .strikethrough(true, color: theme.colors.inkMuted.color(for: colorScheme))
                                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                                    Image(systemName: "arrow.right")
                                        .font(.system(size: ToneTokens.TouchTargets.iconXs, weight: .medium))
                                        .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                                        .accessibilityHidden(true)

                                    Text(after)
                                        .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                }
                            }
                            .padding(.vertical, ToneTokens.Spacing.rowPaddingY)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel("\(label)，由 \(before) 变更为 \(after)")

                            if idx < block.items.count - 1 {
                                ToneDivider(subtle: true)
                            }
                        }
                    }
                }
            }
        }
    }
}

// MARK: - 12. ApprovalActionCard (`bgElevated`, single Primary Approve + Danger Outline Reject + server-authoritative status)

/// Pure approval identifier & calm L0 scope copy resolver for `ApprovalActionCard` (directly unit-testable).
public enum ToneApprovalCardResolver: Sendable {
    public static func resolvedApprovalID(for block: ToneIRBlock) -> String {
        let candidates: [String?] = [
            block.props?["approval_id"]?.stringValue,
            block.props?["approval_id"]?.displayString,
            block.unknownFields["approval_id"]?.stringValue,
            block.unknownFields["approval_id"]?.displayString,
            block.action?.params?["approval_id"]?.stringValue,
            block.action?.params?["approval_id"]?.displayString,
            block.id,
        ]
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmed.isEmpty {
                return trimmed
            }
        }
        return "approval"
    }

    public static func humanizedScopes(from rawScopes: [String]) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for raw in rawScopes {
            let label = humanizeScope(raw)
            guard !label.isEmpty, !seen.contains(label) else { continue }
            seen.insert(label)
            result.append(label)
        }
        return result
    }

    public static func humanizeScope(_ rawScope: String) -> String {
        let trimmed = rawScope.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let hasMachineDelimiters = trimmed.contains(":") || trimmed.contains(".") || trimmed.contains("_") || trimmed.contains("/")
        let containsNonASCII = trimmed.unicodeScalars.contains { !$0.isASCII }
        if containsNonASCII && !hasMachineDelimiters {
            return trimmed
        }

        let tokens = trimmed
            .lowercased()
            .split { $0 == ":" || $0 == "." || $0 == "/" || $0 == "-" }
            .map(String.init)
            .filter { !$0.isEmpty }

        guard !tokens.isEmpty else { return "受控操作权限" }

        var verbLabel: String?
        var domainLabels: [String] = []

        for (index, token) in tokens.enumerated() {
            let isLast = index == tokens.count - 1
            if isLast, let mappedVerb = verbDictionary[token] {
                verbLabel = mappedVerb
                continue
            }
            if let mappedDomain = domainDictionary[token] {
                if !domainLabels.contains(mappedDomain) {
                    domainLabels.append(mappedDomain)
                }
                continue
            }
            let subTokens = token.split(separator: "_").map(String.init)
            if subTokens.count > 1 {
                for sub in subTokens {
                    if let mappedSub = domainDictionary[sub], !domainLabels.contains(mappedSub) {
                        domainLabels.append(mappedSub)
                    } else if verbLabel == nil, let mappedVerb = verbDictionary[sub] {
                        verbLabel = mappedVerb
                    }
                }
            } else if verbLabel == nil, let mappedVerb = verbDictionary[token] {
                verbLabel = mappedVerb
            }
        }

        let compactDomains = Array(domainLabels.prefix(2)).joined()
        if !compactDomains.isEmpty, let verbLabel {
            if compactDomains.hasSuffix(verbLabel) {
                return compactDomains
            }
            return "\(compactDomains)\(verbLabel)"
        }
        if !compactDomains.isEmpty {
            return "\(compactDomains)权限"
        }
        if let verbLabel {
            return "\(verbLabel)权限"
        }
        return "受控操作权限"
    }

    private static let verbDictionary: [String: String] = [
        "read": "查看",
        "list": "查看",
        "view": "查看",
        "get": "查看",
        "write": "变更",
        "update": "变更",
        "edit": "变更",
        "mutate": "变更",
        "patch": "变更",
        "create": "新建",
        "add": "新建",
        "delete": "删除",
        "remove": "删除",
        "drop": "删除",
        "approve": "审批",
        "decide": "审批",
        "review": "审批",
        "execute": "执行",
        "run": "执行",
        "invoke": "执行",
        "trigger": "执行",
        "export": "导出",
        "download": "导出",
        "admin": "管理",
        "manage": "管理",
        "publish": "发布",
        "deploy": "发布",
        "release": "发布",
    ]

    private static let domainDictionary: [String: String] = [
        "foreign_trade": "外贸",
        "trade": "贸易",
        "order": "订单",
        "orders": "订单",
        "discount": "折扣",
        "finance": "财务",
        "gateway": "网关",
        "route": "路由",
        "routes": "路由",
        "approval": "审批",
        "approvals": "审批",
        "space": "空间",
        "spaces": "空间",
        "file": "文件",
        "files": "文件",
        "vfs": "文件",
        "table": "数据表",
        "tables": "数据表",
        "record": "记录",
        "records": "记录",
        "calendar": "日程",
        "event": "日程",
        "events": "日程",
        "meeting": "会议",
        "meetings": "会议",
        "ontology": "业务对象",
        "object": "对象",
        "objects": "对象",
        "action": "操作",
        "actions": "操作",
        "user": "成员",
        "users": "成员",
        "member": "成员",
        "members": "成员",
        "role": "角色",
        "roles": "角色",
        "config": "配置",
        "setting": "配置",
        "settings": "配置",
        "workflow": "工作流",
        "workflows": "工作流",
        "agent": "智能体",
        "agents": "智能体",
        "ticket": "工单",
        "tickets": "工单",
        "contract": "合同",
        "contracts": "合同",
        "invoice": "发票",
        "invoices": "发票",
        "payment": "付款",
        "payments": "付款",
        "quote": "报价",
        "quotes": "报价",
        "schedule": "排期",
        "cycle": "迭代",
        "project": "项目",
        "projects": "项目",
    ]
}

struct ToneApprovalActionCardBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.toneIRDemotePrimaryActions) private var demotePrimaryActions

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var noteText: String = ""
    @State private var approveHapticTrigger: Int = 0
    @State private var rejectHapticTrigger: Int = 0

    var body: some View {
        let allowNote = block.props?["allow_note"]?.boolValue ?? true
        let riskTone = riskBadgeTone(block.riskLevel)
        let serverStatus = block.props?["status"]?.stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? "pending"
        let displayScopes = ToneApprovalCardResolver.humanizedScopes(from: block.scope)
        let targetApprovalID = ToneApprovalCardResolver.resolvedApprovalID(for: block)

        ToneIRBlockSurface(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
                    Text(block.title ?? "待审批操作")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Spacer(minLength: ToneTokens.Spacing.space2)
                    if let riskLevel = block.riskLevel, !riskLevel.isEmpty {
                        ToneBadge(humanizedRiskLabel(riskLevel), tone: riskTone)
                    }
                }

                if !displayScopes.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: ToneTokens.Spacing.space1_5) {
                            ForEach(displayScopes, id: \.self) { label in
                                ToneBadge(label, tone: .neutral)
                            }
                        }
                    }
                }

                if !block.parameters.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(Array(block.parameters.enumerated()), id: \.offset) { idx, param in
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                Text(param.label)
                                    .toneFont(.sm, weight: .medium)
                                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                Spacer()
                                Text(param.value)
                                    .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            }
                            .padding(.vertical, ToneTokens.Spacing.space2)
                            if idx < block.parameters.count - 1 {
                                ToneDivider(subtle: true)
                            }
                        }
                    }
                }

                switch serverStatus {
                case "approved":
                    ToneInlineBanner(title: "该审批已批准", tone: .success)

                case "rejected", "denied":
                    ToneInlineBanner(title: "该审批已拒绝", tone: .danger)

                case "expired", "cancelled", "canceled":
                    ToneInlineBanner(title: "该审批已关闭", tone: .neutral)

                default:
                    if allowNote {
                        ToneTextField(
                            label: "审批备注（可选）",
                            placeholder: "补充审批理由或限制条件",
                            text: $noteText
                        )
                    }

                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneButton(
                            "批准操作",
                            variant: demotePrimaryActions ? .secondary : .primary,
                            fullWidth: true
                        ) {
                            approveHapticTrigger += 1
                            let cleanedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
                            callbacks.onApprove(
                                targetApprovalID,
                                block.action?.actionURI,
                                cleanedNote.isEmpty ? nil : cleanedNote
                            )
                        }

                        ToneButton("拒绝操作", variant: .dangerOutline, fullWidth: true) {
                            rejectHapticTrigger += 1
                            let cleanedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
                            callbacks.onReject(
                                targetApprovalID,
                                block.action?.actionURI,
                                cleanedNote.isEmpty ? nil : cleanedNote
                            )
                        }
                    }
                }
            }
        }
        .sensoryFeedback(.success, trigger: approveHapticTrigger)
        .sensoryFeedback(.warning, trigger: rejectHapticTrigger)
    }

    private func humanizedRiskLabel(_ level: String) -> String {
        switch level.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "L3", "HIGH", "CRITICAL":
            return "高风险"
        case "L2", "MEDIUM", "MODERATE":
            return "中等风险"
        case "L1":
            return "常规风险"
        case "L0", "LOW":
            return "低风险"
        default:
            return level
        }
    }

    private func riskBadgeTone(_ level: String?) -> ToneSemanticTone {
        switch level?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "L3", "HIGH", "CRITICAL":
            return .danger
        case "L2", "MEDIUM", "MODERATE":
            return .warning
        case "L1", "LOW":
            return .info
        default:
            return .neutral
        }
    }
}

// MARK: - 13. ExportDocButton (real ShareLink export + wired callback, zero fake banner on no-op)

struct ToneExportDocButtonBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var generatedShareText: String?

    var body: some View {
        let format = (block.action?.format ?? "pdf").uppercased()
        let paperSize = block.action?.paperSize ?? "A4"
        let docTitle = block.title ?? "导出文档"
        let trimmedActionURI = (block.action?.actionURI ?? block.action?.target)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveActionURI = (trimmedActionURI?.isEmpty == false) ? trimmedActionURI : nil

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            if callbacks.hasExportHandler {
                ToneButton(
                    docTitle,
                    systemImage: "square.and.arrow.up",
                    variant: .secondary,
                    fullWidth: true
                ) {
                    callbacks.onExportWithAction(
                        block.id ?? "export",
                        effectiveActionURI,
                        format.lowercased(),
                        paperSize
                    )
                }
            } else if let effectiveActionURI, callbacks.hasActionHandler {
                ToneButton(
                    docTitle,
                    systemImage: "square.and.arrow.up",
                    variant: .secondary,
                    fullWidth: true
                ) {
                    callbacks.onAction(
                        effectiveActionURI,
                        [
                            "block_id": block.id ?? "export",
                            "format": format.lowercased(),
                            "paper_size": paperSize,
                        ]
                    )
                }
            } else {
                let exportText = generatedShareText ?? buildStandaloneExportText(format: format, paperSize: paperSize)
                ShareLink(
                    item: exportText,
                    subject: Text("\(docTitle) (\(format) \(paperSize))")
                ) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                        Text(docTitle)
                            .toneFont(.base, weight: .medium)
                            .lineLimit(1)
                    }
                    .foregroundStyle(theme.colors.inkOnSecondary.color(for: colorScheme))
                    .padding(.horizontal, ToneTokens.Spacing.space4)
                    .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .background(theme.colors.secondary.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(docTitle)
            }
        }
    }

    private func buildStandaloneExportText(format: String, paperSize: String) -> String {
        var lines: [String] = [
            "# \(block.title ?? "导出文档")",
            "导出规格：\(format)（\(paperSize)）",
        ]
        if let desc = block.description, !desc.isEmpty {
            lines.append(desc)
        }
        for param in block.parameters {
            lines.append("- \(param.label)：\(param.value)")
        }
        return lines.joined(separator: "\n")
    }
}

// MARK: - 14. RunAgentButton (width-locked running indicator, zero fake success on unhandled callbacks)

struct ToneRunAgentButtonBlockView: View {
    @Environment(\.toneIRDemotePrimaryActions) private var demotePrimaryActions

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var showUnboundNotice: Bool = false

    var body: some View {
        let uri = (block.action?.actionURI ?? block.action?.target ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            ToneButton(
                block.title ?? "运行智能分析",
                systemImage: "sparkles",
                variant: demotePrimaryActions ? .secondary : .primary,
                fullWidth: true
            ) {
                guard callbacks.hasActionHandler, !uri.isEmpty else {
                    showUnboundNotice = true
                    return
                }
                showUnboundNotice = false
                var params: [String: String] = [:]
                if let rawParams = block.action?.params {
                    for (k, v) in rawParams {
                        params[k] = v.displayString
                    }
                }
                callbacks.onAction(uri, params)
            }

            if showUnboundNotice {
                ToneInlineBanner(
                    title: "当前视图未绑定可执行动作",
                    message: "请在联网工作区视图中打开后再试。",
                    tone: .neutral
                )
            }
        }
    }
}
