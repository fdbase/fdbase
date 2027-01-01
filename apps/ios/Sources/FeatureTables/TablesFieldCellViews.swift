import FDBCore
import SwiftUI
import ToneUI

/// Renders any of the 31 `StrongFieldType` cells cleanly in Tone UI v1.3 across Cards, Grid, and Detail views.
struct TablesFieldCellView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    let record: TableRecord
    let field: TableField
    let compact: Bool
    let isBusy: Bool
    var onTriggerButton: (() -> Void)?
    var onAiFill: (() -> Void)?
    var onUpdateRating: ((Int) -> Void)?

    var body: some View {
        switch field.strongFieldType {
        case .currency:
            Text(record.formattedValue(for: field))
                .toneFont(compact ? .sm : .base, weight: .semibold, monospacedDigits: true)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .lineLimit(1)

        case .progress:
            progressCell

        case .rating:
            ratingCell

        case .phone:
            phoneCell

        case .barcode:
            barcodeCell

        case .location:
            locationCell

        case .attachment:
            attachmentCell

        case .stage:
            stageCell

        case .group:
            badgeCell(icon: "person.2", text: record.formattedValue(for: field), tone: .info)

        case .biRelation, .relation:
            badgeCell(
                icon: field.strongFieldType == .biRelation ? "arrow.left.arrow.right" : "arrow.up.right",
                text: record.formattedValue(for: field),
                tone: .neutral
            )

        case .lookup, .rollup, .formula:
            badgeCell(icon: field.strongFieldType.systemImage, text: record.formattedValue(for: field), tone: .neutral)

        case .createdTime, .updatedTime, .createdBy, .updatedBy, .autoNumber:
            HStack(spacing: ToneTokens.Spacing.space1) {
                if !compact {
                    Image(systemName: field.strongFieldType.systemImage)
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .regular))
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        .accessibilityHidden(true)
                }
                Text(record.formattedValue(for: field))
                    .toneFont(compact ? .xs : .sm, weight: .regular, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    .lineLimit(1)
            }

        case .button:
            buttonCell

        case .aiField:
            aiFieldCell

        case .select:
            let display = record.formattedValue(for: field)
            if display == "—" {
                placeholderText
            } else {
                ToneBadge(display, tone: badgeTone(for: display))
            }

        case .multiSelect:
            let tags = multiSelectDisplayTags
            if tags.isEmpty {
                placeholderText
            } else {
                HStack(spacing: ToneTokens.Spacing.space1) {
                    ForEach(Array(tags.prefix(compact ? 2 : 5)), id: \.self) { tag in
                        ToneBadge(tag, tone: badgeTone(for: tag))
                    }
                    if compact && tags.count > 2 {
                        Text("+\(tags.count - 2)")
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
            }

        case .boolean:
            let flag = record.value(for: field.fieldKey)?.boolValue ?? false
            HStack(spacing: ToneTokens.Spacing.space1) {
                Image(systemName: flag ? "checkmark.square.fill" : "square")
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    .foregroundStyle(
                        flag
                            ? theme.colors.successInk.color(for: colorScheme)
                            : theme.colors.inkFaint.color(for: colorScheme)
                    )
                    .accessibilityHidden(true)
                if !compact {
                    Text(flag ? "是" : "否")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }
            }

        default:
            Text(record.formattedValue(for: field))
                .toneFont(compact ? .sm : .base, weight: .regular, monospacedDigits: true)
                .foregroundStyle(
                    record.formattedValue(for: field) == "—"
                        ? theme.colors.inkMuted.color(for: colorScheme)
                        : theme.colors.ink.color(for: colorScheme)
                )
                .lineLimit(compact ? 1 : 4)
        }
    }

    private var placeholderText: some View {
        Text("—")
            .toneFont(compact ? .sm : .base, weight: .regular)
            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
    }

    private var progressCell: some View {
        let raw = record.value(for: field.fieldKey)?.doubleValue
        let span = max(field.progressMax - field.progressMin, 1.0)
        let ratio = raw.map { min(max(($0 - field.progressMin) / span, 0), 1) } ?? 0
        return Group {
            if raw == nil {
                placeholderText
            } else {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ProgressView(value: ratio, total: 1.0)
                        .tint(theme.colors.successSolid.color(for: colorScheme))
                        .frame(maxWidth: compact ? 76 : 160)
                    Text(String(format: "%.0f%%", ratio * 100))
                        .toneFont(.xs, weight: .medium, monospacedDigits: true)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                }
            }
        }
    }

    private var ratingCell: some View {
        let current = Int(record.value(for: field.fieldKey)?.intValue ?? 0)
        let maxRating = field.ratingMax
        let iconBase = field.ratingIcon
        return HStack(spacing: ToneTokens.Spacing.space1) {
            ForEach(1...maxRating, id: \.self) { star in
                let filled = star <= current
                if let onUpdateRating, !compact {
                    Button {
                        onUpdateRating(star == current ? 0 : star)
                    } label: {
                        Image(systemName: filled ? "\(iconBase).fill" : iconBase)
                            .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                            .foregroundStyle(
                                filled
                                    ? theme.colors.warning.color(for: colorScheme)
                                    : theme.colors.inkFaint.color(for: colorScheme)
                            )
                            .frame(minWidth: 36, minHeight: ToneTokens.TouchTargets.iosMinPt)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(field.name) \(star) 分")
                } else {
                    Image(systemName: filled ? "\(iconBase).fill" : iconBase)
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(
                            filled
                                ? theme.colors.warning.color(for: colorScheme)
                                : theme.colors.inkFaint.color(for: colorScheme)
                        )
                        .accessibilityHidden(true)
                }
            }
        }
    }

    private var phoneCell: some View {
        let raw = record.formattedValue(for: field)
        let cleaned = raw.filter { $0.isNumber || $0 == "+" }
        return Group {
            if raw == "—" {
                placeholderText
            } else if !compact, let telURL = URL(string: "tel:\(cleaned)"), !cleaned.isEmpty {
                Button {
                    openURL(telURL)
                } label: {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Image(systemName: "phone.fill")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        Text(raw)
                            .toneFont(.sm, weight: .medium, monospacedDigits: true)
                    }
                    .foregroundStyle(theme.colors.infoInk.color(for: colorScheme))
                    .padding(.horizontal, ToneTokens.Spacing.space2)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                    .background(theme.colors.infoSoft.color(for: colorScheme))
                    .toneClippedCapsule()
                }
                .buttonStyle(.plain)
            } else {
                badgeCell(icon: "phone", text: raw, tone: .info)
            }
        }
    }

    private var barcodeCell: some View {
        let raw = record.formattedValue(for: field)
        return Group {
            if raw == "—" {
                placeholderText
            } else {
                HStack(spacing: ToneTokens.Spacing.space1) {
                    Image(systemName: "barcode")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .accessibilityHidden(true)
                    Text(raw)
                        .font(.system(size: 13, weight: .medium, design: .monospaced))
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                }
                .padding(.horizontal, ToneTokens.Spacing.space2)
                .padding(.vertical, ToneTokens.Spacing.space1)
                .background(theme.colors.bgSubtle.color(for: colorScheme))
                .toneClipped(.sm)
            }
        }
    }

    private var locationCell: some View {
        let loc = record.locationValue(for: field.fieldKey)
        return Group {
            if let loc {
                HStack(spacing: ToneTokens.Spacing.space1) {
                    Image(systemName: "mappin.and.ellipse")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
                        .accessibilityHidden(true)
                    Text(loc.address)
                        .toneFont(compact ? .xs : .sm, weight: .regular)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(compact ? 1 : 2)
                }
            } else {
                placeholderText
            }
        }
    }

    private var attachmentCell: some View {
        let items = record.attachments(for: field.fieldKey)
        return Group {
            if items.isEmpty {
                placeholderText
            } else if compact {
                HStack(spacing: ToneTokens.Spacing.space1) {
                    Image(systemName: "paperclip")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .accessibilityHidden(true)
                    Text(items.count == 1 ? items[0].name : "\(items.count) 个附件")
                        .toneFont(.xs, weight: .medium, monospacedDigits: true)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .lineLimit(1)
                }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ForEach(items) { item in
                            HStack(spacing: ToneTokens.Spacing.space1_5) {
                                if item.isImage, let url = URL(string: item.url) {
                                    AsyncImage(url: url) { image in
                                        image.resizable().scaledToFill()
                                    } placeholder: {
                                        Image(systemName: "photo")
                                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                    }
                                    .frame(width: 28, height: 28)
                                    .toneClipped(.sm)
                                } else {
                                    Image(systemName: "doc")
                                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                }
                                Text(item.name)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, ToneTokens.Spacing.space2)
                            .padding(.vertical, ToneTokens.Spacing.space1_5)
                            .background(theme.colors.bgSubtle.color(for: colorScheme))
                            .toneClipped(.sm)
                            .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.sm, lineWidth: 1.0)
                        }
                    }
                }
            }
        }
    }

    private var stageCell: some View {
        let current = record.formattedValue(for: field)
        let choices = field.selectChoices
        return Group {
            if current == "—" {
                placeholderText
            } else if compact || choices.isEmpty {
                badgeCell(icon: "flag.fill", text: current, tone: badgeTone(for: current))
            } else {
                let currentIdx = choices.firstIndex(of: current) ?? 0
                HStack(spacing: ToneTokens.Spacing.space1) {
                    ForEach(Array(choices.enumerated()), id: \.offset) { idx, label in
                        let passed = idx <= currentIdx
                        Text(label)
                            .toneFont(.xs, weight: idx == currentIdx ? .semibold : .regular)
                            .foregroundStyle(
                                idx == currentIdx
                                    ? theme.colors.inkOnPrimary.color(for: colorScheme)
                                    : (passed ? theme.colors.ink.color(for: colorScheme) : theme.colors.inkMuted.color(for: colorScheme))
                            )
                            .padding(.horizontal, ToneTokens.Spacing.space2)
                            .padding(.vertical, ToneTokens.Spacing.space1)
                            .background(
                                idx == currentIdx
                                    ? theme.colors.primary.color(for: colorScheme)
                                    : (passed ? theme.colors.bgSelected.color(for: colorScheme) : theme.colors.bgSubtle.color(for: colorScheme))
                            )
                            .toneClippedCapsule()
                    }
                }
            }
        }
    }

    private var buttonCell: some View {
        Group {
            if let onTriggerButton {
                ToneButton(
                    field.buttonLabel,
                    systemImage: "hand.tap",
                    variant: .secondary,
                    isLoading: isBusy,
                    accessibilityIdentifier: "table_btn_\(record.id)_\(field.fieldKey)"
                ) {
                    onTriggerButton()
                }
            } else {
                ToneBadge(field.buttonLabel, tone: .info)
            }
        }
    }

    private var aiFieldCell: some View {
        let display = record.formattedValue(for: field)
        return HStack(spacing: ToneTokens.Spacing.space2) {
            Text(display)
                .toneFont(compact ? .sm : .base, weight: .regular)
                .foregroundStyle(
                    display == "—"
                        ? theme.colors.inkMuted.color(for: colorScheme)
                        : theme.colors.ink.color(for: colorScheme)
                )
                .lineLimit(compact ? 1 : 4)
            if let onAiFill, !compact {
                Spacer(minLength: ToneTokens.Spacing.space1)
                ToneButton(
                    "AI 填充",
                    systemImage: "sparkles",
                    variant: .secondary,
                    isLoading: isBusy,
                    accessibilityIdentifier: "table_ai_fill_\(record.id)_\(field.fieldKey)"
                ) {
                    onAiFill()
                }
            }
        }
    }

    private func badgeCell(icon: String, text: String, tone: ToneSemanticTone) -> some View {
        Group {
            if text == "—" {
                placeholderText
            } else {
                HStack(spacing: ToneTokens.Spacing.space1) {
                    Image(systemName: icon)
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .accessibilityHidden(true)
                    ToneBadge(text, tone: tone)
                }
            }
        }
    }

    private var multiSelectDisplayTags: [String] {
        guard case let .array(items) = record.value(for: field.fieldKey) else { return [] }
        return items.compactMap { ResilientDecode.nonBlank($0.stringValue) }
    }

    private func badgeTone(for label: String) -> ToneSemanticTone {
        let color = field.selectOptions.first(where: { $0.label == label })?.color?.lowercased() ?? ""
        switch color {
        case "green", "emerald", "teal": return .success
        case "amber", "yellow", "orange": return .warning
        case "red", "rose", "crimson": return .danger
        case "blue", "sky", "cyan": return .info
        case "purple", "indigo", "violet": return .ai
        default: return .neutral
        }
    }
}
