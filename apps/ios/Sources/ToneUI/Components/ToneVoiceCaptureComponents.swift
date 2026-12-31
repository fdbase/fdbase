import SwiftUI

// MARK: - Pure Visual Models (Layer 0 ToneUI — Zero FDBCore / Infra Imports)

/// Visual recording phase mirrored from the capture engine lifecycle state machine.
public enum ToneVoiceCapturePhase: String, Sendable, Equatable, Hashable, CaseIterable {
    case idle
    case recording
    case interrupted
    case reconnecting
    case finalizing
    case error

    public var badgeTitle: String {
        switch self {
        case .idle:
            return "就绪"
        case .recording:
            return "录音中"
        case .interrupted:
            return "已暂停"
        case .reconnecting:
            return "正在恢复"
        case .finalizing:
            return "正在整理"
        case .error:
            return "录音异常"
        }
    }

    public var semanticTone: ToneSemanticTone {
        switch self {
        case .idle:
            return .neutral
        case .recording:
            return .danger
        case .interrupted:
            return .warning
        case .reconnecting:
            return .info
        case .finalizing:
            return .ai
        case .error:
            return .danger
        }
    }
}

/// Immutable display model for ``ToneVoiceCaptureStatusBar``.
public struct ToneVoiceCaptureStatusBarModel: Sendable, Equatable, Hashable {
    public let phase: ToneVoiceCapturePhase
    public let elapsedSeconds: Int
    public let routeLabel: String
    public let pendingUploadCount: Int
    public let isVoiceDetected: Bool
    public let statusDetail: String?
    public let liveTranscriptPreview: String?
    public let canResume: Bool

    public init(
        phase: ToneVoiceCapturePhase = .idle,
        elapsedSeconds: Int = 0,
        routeLabel: String = "内置麦克风",
        pendingUploadCount: Int = 0,
        isVoiceDetected: Bool = false,
        statusDetail: String? = nil,
        canResume: Bool = false,
        liveTranscriptPreview: String? = nil
    ) {
        self.phase = phase
        self.elapsedSeconds = max(0, elapsedSeconds)
        self.routeLabel = routeLabel
        self.pendingUploadCount = max(0, pendingUploadCount)
        self.isVoiceDetected = isVoiceDetected
        self.statusDetail = statusDetail
        self.liveTranscriptPreview = liveTranscriptPreview
        self.canResume = canResume
    }

    /// Formats elapsed recording time with zero-padded tabular digits (`MM:SS` or `HH:MM:SS`).
    public var formattedElapsedTime: String {
        let hours = elapsedSeconds / 3600
        let minutes = (elapsedSeconds % 3600) / 60
        let seconds = elapsedSeconds % 60
        if hours > 0 {
            return String(format: "%02d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%02d:%02d", minutes, seconds)
    }

    public var pendingUploadBadgeText: String? {
        guard pendingUploadCount > 0 else { return nil }
        return "待上传 \(pendingUploadCount) 段"
    }

    /// Non-empty live on-device transcript preview rendered during active `.recording`.
    /// Prefers explicit `liveTranscriptPreview` and falls back to `statusDetail` when recording
    /// so bridges forwarding transcript previews in `statusDetail` also render cleanly.
    public var activeLiveTranscriptPreview: String? {
        guard phase == .recording else { return nil }
        if let explicit = liveTranscriptPreview?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let detail = statusDetail?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            return detail
        }
        return nil
    }
}

/// Selectable target team space option for explicit meeting promotion.
public struct TonePromotionSpaceOption: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let slug: String
    public let name: String

    public init(id: String, slug: String, name: String) {
        self.id = id
        self.slug = slug
        self.name = name
    }
}

/// Explicit user-confirmed draft for promoting a personal-space meeting into a team space.
public struct ToneMeetingPromotionDraft: Sendable, Equatable, Hashable {
    public var selectedSpaceID: String?
    public var stripRawAudio: Bool
    public var redactSpeakers: Bool
    public var includeVoiceprintMatches: Bool
    public var note: String

    public init(
        selectedSpaceID: String? = nil,
        stripRawAudio: Bool = false,
        redactSpeakers: Bool = false,
        includeVoiceprintMatches: Bool = false,
        note: String = ""
    ) {
        self.selectedSpaceID = selectedSpaceID
        self.stripRawAudio = stripRawAudio
        self.redactSpeakers = redactSpeakers
        self.includeVoiceprintMatches = includeVoiceprintMatches
        self.note = note
    }

    public var canConfirm: Bool {
        guard let selectedSpaceID else { return false }
        return !selectedSpaceID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Immutable display model for ``ToneMeetingPromotionCard``.
public struct ToneMeetingPromotionCardModel: Sendable, Equatable, Hashable {
    public let meetingTitle: String
    public let sourceSpaceName: String
    public let targetSpaces: [TonePromotionSpaceOption]
    public let isSubmitting: Bool
    public let error: ToneErrorUiModel?

    public init(
        meetingTitle: String,
        sourceSpaceName: String = "个人空间",
        targetSpaces: [TonePromotionSpaceOption],
        isSubmitting: Bool = false,
        error: ToneErrorUiModel? = nil
    ) {
        self.meetingTitle = meetingTitle
        self.sourceSpaceName = sourceSpaceName
        self.targetSpaces = targetSpaces
        self.isSubmitting = isSubmitting
        self.error = error
    }
}

// MARK: - Tone UI Voice Capture Status Bar (Solid-First, Zero Hardcoded Tokens)

/// Pure Tone UI v1.3 native voice capture status & control bar presenting:
/// - Active lifecycle status badge & calm interruption / reconnecting indicator
/// - Tabular elapsed recording timer & active audio route label
/// - Offline pending upload queue badge with manual retry trigger
/// - Primary start / stop / resume controls (`>= 44pt` touch targets, zero idle animations)
public struct ToneVoiceCaptureStatusBar: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let model: ToneVoiceCaptureStatusBarModel
    private let accessibilityIdentifier: String?
    private let onStart: (() -> Void)?
    private let onStop: (() -> Void)?
    private let onResume: (() -> Void)?
    private let onRetryUploads: (() -> Void)?

    public init(
        model: ToneVoiceCaptureStatusBarModel,
        accessibilityIdentifier: String? = "fdb.voice.bar",
        onStart: (() -> Void)? = nil,
        onStop: (() -> Void)? = nil,
        onResume: (() -> Void)? = nil,
        onRetryUploads: (() -> Void)? = nil
    ) {
        self.model = model
        self.accessibilityIdentifier = accessibilityIdentifier
        self.onStart = onStart
        self.onStop = onStop
        self.onResume = onResume
        self.onRetryUploads = onRetryUploads
    }

    public var body: some View {
        ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                    statusLeadingIndicator

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ToneBadge(model.phase.badgeTitle, tone: model.phase.semanticTone)

                            if model.phase != .idle {
                                Text(model.formattedElapsedTime)
                                    .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            }
                        }

                        Text(routeSubtitle)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            .lineLimit(1)
                    }

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    if let pendingText = model.pendingUploadBadgeText {
                        ToneBadge(pendingText, tone: .warning)
                    }
                }

                if let transcript = model.activeLiveTranscriptPreview {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                        HStack(spacing: ToneTokens.Spacing.space1_5) {
                            Image(systemName: "waveform")
                                .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                .foregroundStyle(theme.colors.aiInk.color(for: colorScheme))
                                .accessibilityHidden(true)
                            Text("实时转写预览")
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(
                                    theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)
                                )
                        }

                        Text(transcript)
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .lineLimit(3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(ToneTokens.Spacing.space3)
                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(
                        theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                        radius: ToneTokens.Radii.md,
                        lineWidth: 1.0
                    )
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("实时转写预览：\(transcript)")
                    .accessibilityIdentifier("fdb.voice.bar.transcript")
                }

                if let banner = interruptionOrStatusBanner {
                    ToneInlineBanner(
                        title: banner.title,
                        message: banner.message,
                        tone: banner.tone
                    )
                }

                HStack(spacing: ToneTokens.Spacing.space2) {
                    primaryControlButton

                    if model.pendingUploadCount > 0, let onRetryUploads {
                        ToneButton(
                            "同步待传",
                            systemImage: "arrow.triangle.2.circlepath",
                            variant: .secondary,
                            isDisabled: model.phase == .finalizing,
                            accessibilityIdentifier: "voice_capture_retry_uploads_btn",
                            action: onRetryUploads
                        )
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .modifier(OptionalAccessibilityIdentifierModifier(identifier: accessibilityIdentifier))
    }

    @ViewBuilder
    private var statusLeadingIndicator: some View {
        switch model.phase {
        case .reconnecting, .finalizing:
            ToneSpinner(
                tint: theme.colors.infoInk.color(for: colorScheme),
                size: ToneTokens.TouchTargets.iconLg
            )
        default:
            Image(systemName: statusIconName)
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                .foregroundStyle(statusIconColor)
                .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private var primaryControlButton: some View {
        switch model.phase {
        case .idle, .error:
            if let onStart {
                ToneButton(
                    "开始录音",
                    systemImage: "mic.fill",
                    variant: .primary,
                    fullWidth: model.pendingUploadCount == 0,
                    accessibilityIdentifier: "voice_capture_start_btn",
                    action: onStart
                )
            }
        case .recording:
            if let onStop {
                ToneButton(
                    "结束并保存",
                    systemImage: "stop.fill",
                    variant: .danger,
                    fullWidth: model.pendingUploadCount == 0,
                    accessibilityIdentifier: "voice_capture_stop_btn",
                    action: onStop
                )
            }
        case .interrupted:
            if model.canResume, let onResume {
                ToneButton(
                    "继续录音",
                    systemImage: "play.fill",
                    variant: .primary,
                    accessibilityIdentifier: "voice_capture_resume_btn",
                    action: onResume
                )
            }
            if let onStop {
                ToneButton(
                    "结束保存",
                    systemImage: "stop.fill",
                    variant: .secondary,
                    accessibilityIdentifier: "voice_capture_stop_btn",
                    action: onStop
                )
            }
        case .reconnecting:
            if let onStop {
                ToneButton(
                    "结束并保存",
                    systemImage: "stop.fill",
                    variant: .secondary,
                    fullWidth: model.pendingUploadCount == 0,
                    accessibilityIdentifier: "voice_capture_stop_btn",
                    action: onStop
                )
            }
        case .finalizing:
            ToneButton(
                "正在封存分片",
                variant: .secondary,
                isLoading: true,
                fullWidth: true,
                accessibilityIdentifier: "voice_capture_finalizing_btn"
            ) {}
        }
    }

    private var routeSubtitle: String {
        if model.phase == .recording && model.isVoiceDetected {
            return "\(model.routeLabel) · 检测到人声"
        }
        return model.routeLabel
    }

    private var statusIconName: String {
        switch model.phase {
        case .idle:
            return "mic"
        case .recording:
            return model.isVoiceDetected ? "waveform" : "mic.fill"
        case .interrupted:
            return "pause.circle"
        case .reconnecting:
            return "arrow.triangle.2.circlepath"
        case .finalizing:
            return "tray.and.arrow.up"
        case .error:
            return "exclamationmark.triangle"
        }
    }

    private var statusIconColor: Color {
        switch model.phase {
        case .idle:
            return theme.colors.inkSecondary.color(for: colorScheme)
        case .recording:
            return theme.colors.dangerInk.color(for: colorScheme)
        case .interrupted:
            return theme.colors.warningInk.color(for: colorScheme)
        case .reconnecting:
            return theme.colors.infoInk.color(for: colorScheme)
        case .finalizing:
            return theme.colors.aiInk.color(for: colorScheme)
        case .error:
            return theme.colors.dangerInk.color(for: colorScheme)
        }
    }

    private var interruptionOrStatusBanner: (title: String, message: String, tone: ToneSemanticTone)? {
        switch model.phase {
        case .interrupted:
            return (
                title: "系统音频打断，当前分片已安全落盘",
                message: model.statusDetail ?? "来电或语音助手结束后将自动恢复，已录制内容不会丢失。",
                tone: .warning
            )
        case .reconnecting:
            return (
                title: "正在切换音频通道并续录",
                message: model.statusDetail ?? "正在重新绑定麦克风输入源，当前会议会话保持连续。",
                tone: .info
            )
        case .error:
            return (
                title: "录音暂时中断",
                message: model.statusDetail ?? "已录制的分片已保存在本地，可重新开始录音或同步待传分片。",
                tone: .danger
            )
        default:
            return nil
        }
    }
}

// MARK: - Tone UI Explicit Personal-to-Team Promotion Confirmation Card

/// Pure Tone UI v1.3 explicit promotion confirmation card enforcing the personal-space gate:
/// never auto-promotes, requires explicit team space selection, and exposes privacy controls
/// (`strip_raw_audio`, `redact_speakers`, `include_voiceprint_matches`).
public struct ToneMeetingPromotionCard: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let model: ToneMeetingPromotionCardModel
    @Binding private var draft: ToneMeetingPromotionDraft
    private let onConfirm: () -> Void
    private let onCancel: (() -> Void)?

    public init(
        model: ToneMeetingPromotionCardModel,
        draft: Binding<ToneMeetingPromotionDraft>,
        onConfirm: @escaping () -> Void,
        onCancel: (() -> Void)? = nil
    ) {
        self.model = model
        self._draft = draft
        self.onConfirm = onConfirm
        self.onCancel = onCancel
    }

    public var body: some View {
        ToneCard(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    Text("将个人录音分享到团队空间")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    Text("\(model.sourceSpaceName) · \(model.meetingTitle)")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        .lineLimit(2)
                }

                ToneInlineBanner(
                    title: "显式确认保护",
                    message: "个人空间录音默认仅自己可见；仅在您确认后才会生成副本并同步到所选团队空间。",
                    tone: .neutral
                )

                if let error = model.error {
                    ToneErrorView(model: error)
                }

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    Text("选择目标团队空间")
                        .toneFont(.sm, weight: .medium)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                    if model.targetSpaces.isEmpty {
                        Text("暂无可写入的团队空间")
                            .toneFont(.caption, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ForEach(model.targetSpaces) { space in
                                    ToneChip(
                                        space.name,
                                        systemImage: "folder",
                                        isSelected: draft.selectedSpaceID == space.id
                                    ) {
                                        draft.selectedSpaceID = space.id
                                    }
                                }
                            }
                        }
                    }
                }

                ToneDivider(subtle: true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    Text("隐私与脱敏选项")
                        .toneFont(.sm, weight: .medium)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

                    privacyToggleRow(
                        title: "仅同步纪要并剥离原始音频",
                        subtitle: "目标空间不保留原始录音文件与原始分段",
                        isOn: $draft.stripRawAudio
                    )

                    privacyToggleRow(
                        title: "匿名化发言人姓名",
                        subtitle: "将参会人姓名统一替换为匿名编号",
                        isOn: $draft.redactSpeakers
                    )

                    privacyToggleRow(
                        title: "附带声纹匹配结果",
                        subtitle: "仅在目标组织已开启声纹策略时生效",
                        isOn: $draft.includeVoiceprintMatches
                    )
                }

                ToneTextField(
                    label: "晋升备注（可选）",
                    placeholder: "例如：周会纪要已核对，分享给研发团队",
                    text: $draft.note,
                    isDisabled: model.isSubmitting,
                    accessibilityIdentifier: "meeting_promote_note_input"
                )

                HStack(spacing: ToneTokens.Spacing.space2) {
                    if let onCancel {
                        ToneButton(
                            "取消",
                            variant: .secondary,
                            isDisabled: model.isSubmitting,
                            accessibilityIdentifier: "meeting_promote_cancel_btn",
                            action: onCancel
                        )
                    }

                    ToneButton(
                        "确认分享到团队空间",
                        systemImage: "arrow.up.forward.square",
                        variant: .primary,
                        isLoading: model.isSubmitting,
                        isDisabled: !draft.canConfirm || model.targetSpaces.isEmpty,
                        fullWidth: true,
                        accessibilityIdentifier: "meeting_promote_confirm_btn",
                        action: onConfirm
                    )
                }
            }
        }
    }

    private func privacyToggleRow(
        title: String,
        subtitle: String,
        isOn: Binding<Bool>
    ) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                Text(title)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Text(subtitle)
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }
        }
        .tint(theme.colors.accent.color(for: colorScheme))
        .disabled(model.isSubmitting)
        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
    }
}
