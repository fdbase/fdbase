import ActivityKit
import FDBSystemIntegrations
import SwiftUI
import ToneUI
import WidgetKit

/// Zero-leak Dynamic Island & Lock Screen Live Activity for pending HITL approvals.
/// - Intentionally omits approval titles, diffs, tool parameters, and requester names.
/// - Never applies `.fixedSize()` to `.timer` Text.
/// - Deep-links to `fdb://approvals` so high-risk approvals are always verified inside the app.
struct FDBApprovalCountdownLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FDBApprovalCountdownActivityAttributes.self) { context in
            ApprovalLockScreenBanner(state: context.state, isStale: context.isStale)
                .widgetURL(URL(string: "fdb://approvals"))
                .activityBackgroundTint(ToneTokens.Colors.bgElevated.color(for: .dark))
                .activitySystemActionForegroundColor(ToneTokens.Colors.ink.color(for: .dark))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Circle()
                            .fill(riskColor(for: context.state.highestRiskTier, isStale: context.isStale))
                            .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
                        Text(context.isStale ? "更新延迟" : "待审批")
                            .toneFont(.xs, weight: .semibold)
                            .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text("\(context.state.pendingCount) 项")
                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(alignment: .center, spacing: ToneTokens.Spacing.space3) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                            Text(context.state.workspaceName.isEmpty ? "FDBase 工作区" : context.state.workspaceName)
                                .toneFont(.sm, weight: .semibold)
                                .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                                .lineLimit(1)
                            Text("最高风险：\(riskLabel(for: context.state.highestRiskTier)) · 轻点打开核验")
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(ToneTokens.Colors.inkSecondary.color(for: .dark))
                                .lineLimit(1)
                        }
                        Spacer(minLength: ToneTokens.Spacing.space2)
                        if let expiry = context.state.nearestExpiryDate, expiry > Date() {
                            Text(expiry, style: .timer)
                                .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                                .foregroundStyle(ToneTokens.Colors.warning.color(for: .dark))
                                .lineLimit(1)
                        }
                    }
                }
            } compactLeading: {
                Circle()
                    .fill(riskColor(for: context.state.highestRiskTier, isStale: context.isStale))
                    .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
            } compactTrailing: {
                Text("\(context.state.pendingCount)")
                    .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                    .lineLimit(1)
            } minimal: {
                Circle()
                    .fill(riskColor(for: context.state.highestRiskTier, isStale: context.isStale))
                    .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
            }
            .widgetURL(URL(string: "fdb://approvals"))
        }
    }
}

private struct ApprovalLockScreenBanner: View {
    @Environment(\.colorScheme) private var colorScheme
    let state: FDBApprovalCountdownLiveState
    let isStale: Bool

    var body: some View {
        HStack(alignment: .center, spacing: ToneTokens.Spacing.space3) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                HStack(spacing: ToneTokens.Spacing.space1_5) {
                    Circle()
                        .fill(riskColor(for: state.highestRiskTier, isStale: isStale))
                        .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
                    Text(state.workspaceName.isEmpty ? "FDBase 审批中心" : state.workspaceName)
                        .toneFont(.sm, weight: .semibold)
                        .foregroundStyle(ToneTokens.Colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                }

                Text(isStale ? "状态更新延迟，请打开应用查看最新审批" : "有 \(state.pendingCount) 项待处理审批（\(riskLabel(for: state.highestRiskTier))风险）")
                    .toneFont(.xs, weight: .regular, monospacedDigits: true)
                    .foregroundStyle(ToneTokens.Colors.inkSecondary.color(for: colorScheme))
                    .lineLimit(1)
            }

            Spacer(minLength: ToneTokens.Spacing.space2)

            if let expiry = state.nearestExpiryDate, expiry > Date() {
                VStack(alignment: .trailing, spacing: ToneTokens.Spacing.space1) {
                    Text("剩余")
                        .toneFont(.xs, weight: .regular)
                        .foregroundStyle(ToneTokens.Colors.inkMuted.color(for: colorScheme))
                    Text(expiry, style: .timer)
                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(ToneTokens.Colors.warning.color(for: colorScheme))
                        .lineLimit(1)
                }
            }
        }
        .padding(ToneTokens.Spacing.space4)
        .background(ToneTokens.Colors.bgElevated.color(for: colorScheme))
    }
}

private func riskLabel(for tier: FDBApprovalRiskSummaryTier) -> String {
    switch tier {
    case .low: return "低"
    case .medium: return "中"
    case .high: return "高"
    case .critical: return "极高"
    }
}

private func riskColor(for tier: FDBApprovalRiskSummaryTier, isStale: Bool) -> Color {
    if isStale { return ToneTokens.Colors.inkMuted.color(for: .dark) }
    switch tier {
    case .low: return ToneTokens.Colors.info.color(for: .dark)
    case .medium, .high: return ToneTokens.Colors.warning.color(for: .dark)
    case .critical: return ToneTokens.Colors.danger.color(for: .dark)
    }
}
