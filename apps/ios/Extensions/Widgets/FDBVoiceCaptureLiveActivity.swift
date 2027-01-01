import ActivityKit
import AppIntents
import FDBSystemIntegrations
import SwiftUI
import ToneUI
import WidgetKit

/// In-place Live Activity action allowing users to stop active voice capture directly
/// from the Lock Screen or Dynamic Island without forcing the main app to foreground.
public struct StopVoiceCaptureLiveActivityIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "停止录音"
    public static let description = IntentDescription("在锁屏或灵动岛中直接结束当前 FDBase 会议录音。")

    @Parameter(title: "Server ID")
    public var serverID: String

    public init() {
        self.serverID = ""
    }

    public init(serverID: String) {
        self.serverID = serverID
    }

    public func perform() async throws -> some IntentResult {
        NotificationCenter.default.post(
            name: Notification.Name("com.fdbase.mobile.liveActivity.stopVoiceCapture"),
            object: nil,
            userInfo: ["serverID": serverID]
        )
        for activity in Activity<FDBVoiceCaptureActivityAttributes>.activities where serverID.isEmpty || activity.attributes.serverID == serverID {
            let finalState = FDBVoiceCaptureLiveState(
                workspaceName: activity.content.state.workspaceName,
                durationSeconds: activity.content.state.durationSeconds,
                isVoiceDetected: false,
                pendingUploadCount: activity.content.state.pendingUploadCount,
                isInterrupted: false,
                startedAt: activity.content.state.startedAt,
                isFinished: true
            )
            let finalContent = ActivityContent(
                state: finalState,
                staleDate: Date().addingTimeInterval(SystemLiveActivityController.staleInterval)
            )
            await activity.end(
                finalContent,
                dismissalPolicy: .after(Date().addingTimeInterval(SystemLiveActivityController.terminalDismissalInterval))
            )
        }
        return .result()
    }
}

/// Zero-leak Dynamic Island & Lock Screen Live Activity for meeting voice capture.
/// - Never displays spoken transcript text, server URLs, or session IDs.
/// - Never applies `.fixedSize()` to `.timer` Text (prevents iOS Lock Screen black-card crash).
/// - Uses explicit surface background + `.activityBackgroundTint` for light/dark legibility.
struct FDBVoiceCaptureLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FDBVoiceCaptureActivityAttributes.self) { context in
            VoiceCaptureLockScreenBanner(
                workspaceName: context.state.workspaceName,
                state: context.state,
                serverID: context.attributes.serverID,
                isStale: context.isStale
            )
            .activityBackgroundTint(ToneTokens.Colors.bgElevated.color(for: .dark))
            .activitySystemActionForegroundColor(ToneTokens.Colors.ink.color(for: .dark))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Circle()
                            .fill(stageTint(for: context.state, isStale: context.isStale))
                            .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
                        Text(stageLabel(for: context.state, isStale: context.isStale))
                            .toneFont(.xs, weight: .semibold)
                            .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.state.isFinished {
                        Text("已结束")
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(ToneTokens.Colors.inkMuted.color(for: .dark))
                            .lineLimit(1)
                    } else {
                        Text(context.state.startedAt, style: .timer)
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(alignment: .center, spacing: ToneTokens.Spacing.space3) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                            Text(context.state.workspaceName.isEmpty ? "FDBase 会议录音" : context.state.workspaceName)
                                .toneFont(.sm, weight: .semibold)
                                .foregroundStyle(ToneTokens.Colors.ink.color(for: .dark))
                                .lineLimit(1)
                            VoiceStageCapsuleRow(state: context.state, isStale: context.isStale)
                        }
                        Spacer(minLength: ToneTokens.Spacing.space2)
                        if !context.state.isFinished {
                            Button(intent: StopVoiceCaptureLiveActivityIntent(serverID: context.attributes.serverID)) {
                                Text("停止")
                                    .toneFont(.xs, weight: .semibold)
                                    .foregroundStyle(ToneTokens.Colors.inkOnPrimary.color(for: .dark))
                                    .padding(.horizontal, ToneTokens.Spacing.space3)
                                    .padding(.vertical, ToneTokens.Spacing.space1_5)
                                    .background(ToneTokens.Colors.danger.color(for: .dark))
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.isInterrupted ? "mic.slash.fill" : "waveform")
                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                    .foregroundStyle(stageTint(for: context.state, isStale: context.isStale))
            } compactTrailing: {
                if context.state.isFinished {
                    Text("完成")
                        .toneFont(.xs, weight: .medium)
                        .lineLimit(1)
                } else {
                    Text(context.state.startedAt, style: .timer)
                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                        .lineLimit(1)
                }
            } minimal: {
                Circle()
                    .fill(stageTint(for: context.state, isStale: context.isStale))
                    .frame(width: ToneTokens.Spacing.space2_5, height: ToneTokens.Spacing.space2_5)
            }
        }
    }
}

private struct VoiceCaptureLockScreenBanner: View {
    @Environment(\.colorScheme) private var colorScheme
    let workspaceName: String
    let state: FDBVoiceCaptureLiveState
    let serverID: String
    let isStale: Bool

    var body: some View {
        HStack(alignment: .center, spacing: ToneTokens.Spacing.space3) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                HStack(spacing: ToneTokens.Spacing.space1_5) {
                    Circle()
                        .fill(stageTint(for: state, isStale: isStale))
                        .frame(width: ToneTokens.Spacing.space2, height: ToneTokens.Spacing.space2)
                    Text(workspaceName.isEmpty ? "FDBase 语音采集" : workspaceName)
                        .toneFont(.sm, weight: .semibold)
                        .foregroundStyle(ToneTokens.Colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                }

                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(stageLabel(for: state, isStale: isStale))
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(ToneTokens.Colors.inkSecondary.color(for: colorScheme))
                        .lineLimit(1)

                    if !state.isFinished {
                        Text(state.startedAt, style: .timer)
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(ToneTokens.Colors.ink.color(for: colorScheme))
                            .lineLimit(1)
                    }

                    if state.pendingUploadCount > 0 {
                        Text("待同步 \(state.pendingUploadCount) 段")
                            .toneFont(.xs, weight: .regular, monospacedDigits: true)
                            .foregroundStyle(ToneTokens.Colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }
                }

                VoiceStageCapsuleRow(state: state, isStale: isStale)
            }

            Spacer(minLength: ToneTokens.Spacing.space2)

            if !state.isFinished {
                Button(intent: StopVoiceCaptureLiveActivityIntent(serverID: serverID)) {
                    Text("停止录音")
                        .toneFont(.xs, weight: .semibold)
                        .foregroundStyle(ToneTokens.Colors.inkOnPrimary.color(for: colorScheme))
                        .padding(.horizontal, ToneTokens.Spacing.space3)
                        .padding(.vertical, ToneTokens.Spacing.space2)
                        .background(ToneTokens.Colors.danger.color(for: colorScheme))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(ToneTokens.Spacing.space4)
        .background(ToneTokens.Colors.bgElevated.color(for: colorScheme))
    }
}

private struct VoiceStageCapsuleRow: View {
    @Environment(\.colorScheme) private var colorScheme
    let state: FDBVoiceCaptureLiveState
    let isStale: Bool

    private var activeIndex: Int {
        if state.isFinished { return 3 }
        if state.pendingUploadCount > 0 { return 2 }
        if state.isInterrupted { return 1 }
        return 1
    }

    var body: some View {
        HStack(spacing: ToneTokens.Spacing.space1) {
            ForEach(0..<4, id: \.self) { idx in
                Capsule()
                    .fill(
                        idx <= activeIndex
                            ? stageTint(for: state, isStale: isStale)
                            : ToneTokens.Colors.bgSubtle.color(for: colorScheme)
                    )
                    .frame(height: ToneTokens.Spacing.space1)
            }
        }
    }
}

private func stageLabel(for state: FDBVoiceCaptureLiveState, isStale: Bool) -> String {
    if isStale { return "更新延迟" }
    if state.isFinished { return "录音已完成" }
    if state.isInterrupted { return "已暂停" }
    return state.isVoiceDetected ? "收音中" : "录音中"
}

private func stageTint(for state: FDBVoiceCaptureLiveState, isStale: Bool) -> Color {
    if isStale { return ToneTokens.Colors.inkMuted.color(for: .dark) }
    if state.isFinished { return ToneTokens.Colors.success.color(for: .dark) }
    if state.isInterrupted { return ToneTokens.Colors.warning.color(for: .dark) }
    return ToneTokens.Colors.danger.color(for: .dark)
}
