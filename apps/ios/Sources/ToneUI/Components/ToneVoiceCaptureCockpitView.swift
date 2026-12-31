import SwiftUI

// MARK: - Voice Capture Cockpit Pure Visual Models (Layer 0 ToneUI — Zero FDBCore Imports)

/// Timestamped live on-device `SFSpeechRecognizer` transcript line displayed in ``ToneVoiceCaptureCockpitView``.
public struct ToneVoiceTranscriptSegment: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let timestampLabel: String
    public let speakerLabel: String?
    public let text: String
    public let isFinal: Bool

    public init(
        id: String,
        timestampLabel: String,
        speakerLabel: String? = nil,
        text: String,
        isFinal: Bool = true
    ) {
        self.id = id
        self.timestampLabel = timestampLabel
        self.speakerLabel = speakerLabel
        self.text = text
        self.isFinal = isFinal
    }
}

/// Queued atomic audio segment awaiting control-plane sync in ``ToneVoiceCaptureCockpitView``.
public struct ToneVoicePendingSegmentItem: Identifiable, Sendable, Equatable, Hashable {
    public let id: String
    public let sequenceNumber: Int
    public let durationSeconds: Int
    public let sizeLabel: String
    public let statusLabel: String

    public init(
        id: String,
        sequenceNumber: Int,
        durationSeconds: Int = 30,
        sizeLabel: String = "960 KB",
        statusLabel: String = "待联网同步"
    ) {
        self.id = id
        self.sequenceNumber = max(1, sequenceNumber)
        self.durationSeconds = max(1, durationSeconds)
        self.sizeLabel = sizeLabel
        self.statusLabel = statusLabel
    }
}

/// Immutable display model driving ``ToneVoiceCaptureCockpitView``.
public struct ToneVoiceCaptureCockpitModel: Sendable, Equatable, Hashable {
    public static let defaultWaveformBarCount: Int = 24

    public let workspaceName: String
    public let sessionTitle: String
    public let status: ToneVoiceCaptureStatusBarModel
    public let audioLevels: [Double]
    public let transcriptSegments: [ToneVoiceTranscriptSegment]
    public let livePartialTranscript: String?
    public let isOnDeviceRecognitionAvailable: Bool
    public let pendingSegments: [ToneVoicePendingSegmentItem]
    public let promotionCard: ToneMeetingPromotionCardModel?

    public init(
        workspaceName: String = "当前工作区",
        sessionTitle: String = "随手录音纪要",
        status: ToneVoiceCaptureStatusBarModel = ToneVoiceCaptureStatusBarModel(),
        audioLevels: [Double] = [],
        transcriptSegments: [ToneVoiceTranscriptSegment] = [],
        livePartialTranscript: String? = nil,
        isOnDeviceRecognitionAvailable: Bool = true,
        pendingSegments: [ToneVoicePendingSegmentItem] = [],
        promotionCard: ToneMeetingPromotionCardModel? = nil
    ) {
        self.workspaceName = workspaceName
        self.sessionTitle = sessionTitle
        self.status = status
        self.audioLevels = audioLevels
        self.transcriptSegments = transcriptSegments
        self.livePartialTranscript = livePartialTranscript
        self.isOnDeviceRecognitionAvailable = isOnDeviceRecognitionAvailable
        self.pendingSegments = pendingSegments
        self.promotionCard = promotionCard
    }

    public var effectivePendingUploadCount: Int {
        max(status.pendingUploadCount, pendingSegments.count)
    }

    /// Computes normalized `[0.12 ... 1.0]` waveform bar amplitudes.
    ///
    /// When `reduceMotion` is `true` or recording is inactive, returns deterministic static bar heights
    /// with zero temporal phase modulation (`TONE-IOS-004`).
    public static func normalizedWaveformBars(
        levels: [Double],
        barCount: Int = defaultWaveformBarCount,
        phase: ToneVoiceCapturePhase,
        isVoiceDetected: Bool,
        reduceMotion: Bool,
        phaseSeconds: Double = 0.0
    ) -> [Double] {
        let count = max(4, barCount)
        let minBar: Double = 0.14

        return (0..<count).map { index in
            let sampledLevel: Double
            if levels.isEmpty {
                let centerDistance = abs(Double(index) - Double(count - 1) / 2.0) / max(1.0, Double(count) / 2.0)
                let envelope = max(0.0, 1.0 - centerDistance * 0.65)
                sampledLevel = (phase == .recording && isVoiceDetected) ? (0.48 * envelope) : (0.20 * envelope)
            } else {
                let mappedIdx = min(levels.count - 1, (index * levels.count) / count)
                let raw = levels[mappedIdx]
                sampledLevel = raw.isFinite ? min(1.0, max(0.0, raw)) : 0.0
            }

            guard phase == .recording else {
                return min(1.0, max(minBar, sampledLevel * 0.35 + minBar))
            }

            if reduceMotion {
                return min(1.0, max(minBar, sampledLevel * 0.82 + minBar))
            }

            let waveFactor = isVoiceDetected ? 0.16 : 0.04
            let ripple = sin(phaseSeconds * 5.2 + Double(index) * 0.55) * waveFactor
            return min(1.0, max(minBar, sampledLevel + ripple))
        }
    }
}

// MARK: - Full-Screen Tone UI v1.3 Voice Capture Cockpit

/// Full-screen Tone UI v1.3 Voice Capture Cockpit presenting:
/// - Live animated audio level waveform bars (respecting `accessibilityReduceMotion` with calm static bars)
/// - Active audio route chip & `.monospacedDigit()` tabular elapsed timer
/// - Live on-device `SFSpeechRecognizer` transcript preview scroll area
/// - Pending atomic segment upload queue with manual 1-tap retry trigger
/// - Integrated 1-tap ``ToneMeetingPromotionCard`` for explicit personal-to-team space sharing
public struct ToneVoiceCaptureCockpitView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let model: ToneVoiceCaptureCockpitModel
    @Binding private var promotionDraft: ToneMeetingPromotionDraft
    private let onStart: (() -> Void)?
    private let onStop: (() -> Void)?
    private let onResume: (() -> Void)?
    private let onRetryUploads: (() -> Void)?
    private let onConfirmPromotion: (() -> Void)?
    private let onCancelPromotion: (() -> Void)?
    private let onClose: (() -> Void)?

    @State private var transcriptScrollPosition = ScrollPosition(edge: .bottom)

    public init(
        model: ToneVoiceCaptureCockpitModel,
        promotionDraft: Binding<ToneMeetingPromotionDraft> = .constant(ToneMeetingPromotionDraft()),
        onStart: (() -> Void)? = nil,
        onStop: (() -> Void)? = nil,
        onResume: (() -> Void)? = nil,
        onRetryUploads: (() -> Void)? = nil,
        onConfirmPromotion: (() -> Void)? = nil,
        onCancelPromotion: (() -> Void)? = nil,
        onClose: (() -> Void)? = nil
    ) {
        self.model = model
        self._promotionDraft = promotionDraft
        self.onStart = onStart
        self.onStop = onStop
        self.onResume = onResume
        self.onRetryUploads = onRetryUploads
        self.onConfirmPromotion = onConfirmPromotion
        self.onCancelPromotion = onCancelPromotion
        self.onClose = onClose
    }

    public var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: model.sessionTitle,
                subtitle: model.workspaceName,
                leading: {
                    if let onClose {
                        ToneIconButton(
                            systemImage: "chevron.down",
                            accessibilityLabel: "收起录音驾驶舱",
                            action: onClose
                        )
                    }
                },
                trailing: {
                    ToneChip(
                        model.status.routeLabel,
                        systemImage: routeSystemImage,
                        isSelected: model.status.phase == .recording
                    ) {}
                    .allowsHitTesting(false)
                    .accessibilityLabel("当前音频输入：\(model.status.routeLabel)")
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.sectionGap) {
                    heroWaveformStageCard
                    liveTranscriptCard

                    if model.effectivePendingUploadCount > 0 {
                        pendingUploadQueueCard
                    }

                    if let promotion = model.promotionCard, let onConfirmPromotion {
                        ToneMeetingPromotionCard(
                            model: promotion,
                            draft: $promotionDraft,
                            onConfirm: onConfirmPromotion,
                            onCancel: onCancelPromotion
                        )
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space5)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fdb.voice.cockpit")
    }

    // MARK: - Hero Stage (Timer + Route + Waveform + Controls)

    private var heroWaveformStageCard: some View {
        ToneCard(elevation: .elevated) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                    ToneBadge(model.status.phase.badgeTitle, tone: model.status.phase.semanticTone)

                    if model.status.phase == .recording {
                        ToneBadge(
                            model.status.isVoiceDetected ? "检测到人声" : "静音降噪保护中",
                            tone: model.status.isVoiceDetected ? .success : .neutral
                        )
                    }

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    Text("本地分片加密落盘")
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }

                VStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                    Text(model.status.formattedElapsedTime)
                        .toneFont(.display3xl, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .accessibilityLabel("已录制时长 \(model.status.formattedElapsedTime)")
                        .accessibilityIdentifier("fdb.voice.cockpit.timer")

                    Text("输入通道：\(model.status.routeLabel)")
                        .toneFont(.caption, weight: .regular)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
                .frame(maxWidth: .infinity)

                waveformVisualizer
                    .frame(height: 68)
                    .padding(.horizontal, ToneTokens.Spacing.space3)
                    .padding(.vertical, ToneTokens.Spacing.space2)
                    .background(theme.colors.bgRecessed.color(for: colorScheme))
                    .toneClipped(.md)
                    .toneBorder(
                        theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                        radius: ToneTokens.Radii.md,
                        lineWidth: 1.0
                    )

                if let statusBanner = statusNoticeBanner {
                    ToneInlineBanner(
                        title: statusBanner.title,
                        message: statusBanner.message,
                        tone: statusBanner.tone
                    )
                }

                cockpitActionButtons
            }
        }
    }

    private var waveformVisualizer: some View {
        let isAnimated = !reduceMotion && model.status.phase == .recording
        return TimelineView(.animation(minimumInterval: 1.0 / 24.0, paused: !isAnimated)) { context in
            let phaseSeconds = isAnimated ? context.date.timeIntervalSinceReferenceDate : 0.0
            let bars = ToneVoiceCaptureCockpitModel.normalizedWaveformBars(
                levels: model.audioLevels,
                phase: model.status.phase,
                isVoiceDetected: model.status.isVoiceDetected,
                reduceMotion: reduceMotion,
                phaseSeconds: phaseSeconds
            )

            GeometryReader { geo in
                let totalSpacing = CGFloat(max(0, bars.count - 1)) * ToneTokens.Spacing.space1
                let barWidth = max(3.0, (geo.size.width - totalSpacing) / CGFloat(max(1, bars.count)))

                HStack(alignment: .center, spacing: ToneTokens.Spacing.space1) {
                    ForEach(Array(bars.enumerated()), id: \.offset) { _, amplitude in
                        Capsule(style: .continuous)
                            .fill(waveformBarColor(amplitude: amplitude))
                            .frame(
                                width: barWidth,
                                height: max(6.0, geo.size.height * CGFloat(amplitude))
                            )
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("实时音频电平波形")
        .accessibilityValue(waveformAccessibilityValue)
        .accessibilityIdentifier("fdb.voice.cockpit.waveform")
    }

    private func waveformBarColor(amplitude: Double) -> Color {
        switch model.status.phase {
        case .recording:
            if model.status.isVoiceDetected && amplitude >= 0.35 {
                return theme.colors.dangerSolid.color(for: colorScheme)
            }
            return theme.colors.inkSecondary.color(for: colorScheme)
        case .interrupted:
            return theme.colors.warningInk.color(for: colorScheme)
        default:
            return theme.colors.borderStrong.color(for: colorScheme)
        }
    }

    private var waveformAccessibilityValue: String {
        switch model.status.phase {
        case .recording:
            return model.status.isVoiceDetected ? "正在采集人声" : "环境静音"
        case .interrupted:
            return "已暂停采集"
        default:
            return model.status.phase.badgeTitle
        }
    }

    @ViewBuilder
    private var cockpitActionButtons: some View {
        HStack(spacing: ToneTokens.Spacing.space3) {
            switch model.status.phase {
            case .idle, .error:
                ToneButton(
                    "开始录音",
                    systemImage: "mic.fill",
                    variant: .primary,
                    isDisabled: onStart == nil,
                    fullWidth: true,
                    accessibilityIdentifier: "fdb.voice.cockpit.start"
                ) {
                    onStart?()
                }

            case .recording:
                ToneButton(
                    "结束并保存纪要",
                    systemImage: "stop.fill",
                    variant: .danger,
                    isDisabled: onStop == nil,
                    fullWidth: true,
                    accessibilityIdentifier: "fdb.voice.cockpit.stop"
                ) {
                    onStop?()
                }

            case .interrupted:
                if model.status.canResume {
                    ToneButton(
                        "继续录音",
                        systemImage: "play.fill",
                        variant: .primary,
                        isDisabled: onResume == nil,
                        fullWidth: true,
                        accessibilityIdentifier: "fdb.voice.cockpit.resume"
                    ) {
                        onResume?()
                    }
                }
                ToneButton(
                    "结束保存",
                    systemImage: "stop.fill",
                    variant: .secondary,
                    isDisabled: onStop == nil,
                    fullWidth: true,
                    accessibilityIdentifier: "fdb.voice.cockpit.stop"
                ) {
                    onStop?()
                }

            case .reconnecting:
                ToneButton(
                    "结束并保存",
                    systemImage: "stop.fill",
                    variant: .secondary,
                    isDisabled: onStop == nil,
                    fullWidth: true,
                    accessibilityIdentifier: "fdb.voice.cockpit.stop"
                ) {
                    onStop?()
                }

            case .finalizing:
                ToneButton(
                    "正在封存录音分片",
                    variant: .secondary,
                    isLoading: true,
                    fullWidth: true,
                    accessibilityIdentifier: "fdb.voice.cockpit.finalizing"
                ) {}
            }
        }
    }

    // MARK: - Live On-Device Transcript Preview

    private var liveTranscriptCard: some View {
        let partial = model.livePartialTranscript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasContent = !model.transcriptSegments.isEmpty || !partial.isEmpty

        return ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text("实时转写预览")
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    ToneBadge(
                        model.isOnDeviceRecognitionAvailable ? "本机离线识别" : "云端归档转写",
                        tone: .neutral
                    )
                }

                if !hasContent {
                    Text(
                        model.status.phase == .recording
                            ? "正在聆听发言，实时文字草稿将在此自动滚动显示…"
                            : "开启录音后，本机语音识别引擎将实时生成文字预览（音频未上传前仅保存在本机）。"
                    )
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    .padding(.vertical, ToneTokens.Spacing.space2)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                            ForEach(model.transcriptSegments) { segment in
                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                    HStack(spacing: ToneTokens.Spacing.space2) {
                                        Text(segment.timestampLabel)
                                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                                        if let speaker = segment.speakerLabel, !speaker.isEmpty {
                                            Text(speaker)
                                                .toneFont(.xs, weight: .medium)
                                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        }
                                    }

                                    Text(segment.text)
                                        .toneFont(.base, weight: .regular)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                        .textSelection(.enabled)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }

                            if !partial.isEmpty {
                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                    Text("实时识别中")
                                        .toneFont(.xs, weight: .medium)
                                        .foregroundStyle(theme.colors.aiInk.color(for: colorScheme))

                                    Text(partial)
                                        .toneFont(.base, weight: .regular)
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 220)
                    .defaultScrollAnchor(.bottom)
                    .scrollPosition($transcriptScrollPosition)
                    .onChange(of: model.transcriptSegments.count) { _, _ in
                        transcriptScrollPosition.scrollTo(edge: .bottom)
                    }
                    .onChange(of: partial) { _, _ in
                        transcriptScrollPosition.scrollTo(edge: .bottom)
                    }
                }
            }
        }
        .accessibilityIdentifier("fdb.voice.cockpit.transcript")
    }

    // MARK: - Pending Segment Upload Queue

    private var pendingUploadQueueCard: some View {
        let count = model.effectivePendingUploadCount
        return ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text("分片同步队列")
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                    Spacer(minLength: ToneTokens.Spacing.space2)

                    ToneBadge("待同步 \(count) 段", tone: .warning)
                }

                Text("所有分片均已通过原子写入与校验指纹保存在本机，弱网或离线恢复后可无损续传。")
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                if !model.pendingSegments.isEmpty {
                    VStack(spacing: ToneTokens.Spacing.space2) {
                        ForEach(model.pendingSegments) { item in
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                Text("第 \(item.sequenceNumber) 段")
                                    .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                                Text("\(item.durationSeconds) 秒")
                                    .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                                Text(item.sizeLabel)
                                    .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))

                                Spacer(minLength: ToneTokens.Spacing.space2)

                                Text(item.statusLabel)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.warningInk.color(for: colorScheme))
                            }
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .padding(.vertical, ToneTokens.Spacing.space2)
                            .background(theme.colors.bgSubtle.color(for: colorScheme))
                            .toneClipped(.sm)
                        }
                    }
                }

                if let onRetryUploads {
                    ToneButton(
                        "立即同步待传分片",
                        systemImage: "arrow.triangle.2.circlepath",
                        variant: .secondary,
                        isDisabled: model.status.phase == .finalizing,
                        fullWidth: true,
                        accessibilityIdentifier: "fdb.voice.cockpit.retry_uploads",
                        action: onRetryUploads
                    )
                }
            }
        }
        .accessibilityIdentifier("fdb.voice.cockpit.queue")
    }

    private var routeSystemImage: String {
        let label = model.status.routeLabel
        if label.contains("蓝牙") {
            return "airpodspro"
        }
        if label.contains("耳机") || label.contains("外接") {
            return "headphones"
        }
        return "mic.fill"
    }

    private var statusNoticeBanner: (title: String, message: String, tone: ToneSemanticTone)? {
        switch model.status.phase {
        case .interrupted:
            return (
                title: "系统音频打断，已自动封存当前分片",
                message: model.status.statusDetail ?? "通话或系统提醒结束后可一键续录，之前录制的分片不会丢失。",
                tone: .warning
            )
        case .reconnecting:
            return (
                title: "正在热切换音频输入设备",
                message: model.status.statusDetail ?? "蓝牙或耳机切换期间录音会话保持连续。",
                tone: .info
            )
        case .error:
            return (
                title: "录音设备暂时不可用",
                message: model.status.statusDetail ?? "请检查麦克风权限后重试，已录制分片已安全保存在本机。",
                tone: .danger
            )
        default:
            return nil
        }
    }
}

#if DEBUG
private struct ToneVoiceCaptureCockpitPreviewHost: View {
    @State private var draft = ToneMeetingPromotionDraft(
        selectedSpaceID: "sp_eng",
        stripRawAudio: true,
        redactSpeakers: false
    )

    private let model = ToneVoiceCaptureCockpitModel(
        workspaceName: "星核演示空间",
        sessionTitle: "产品架构周会录音",
        status: ToneVoiceCaptureStatusBarModel(
            phase: .recording,
            elapsedSeconds: 342,
            routeLabel: "蓝牙耳机",
            pendingUploadCount: 2,
            isVoiceDetected: true
        ),
        audioLevels: [
            0.22, 0.35, 0.58, 0.74, 0.42, 0.68, 0.88, 0.61,
            0.49, 0.79, 0.92, 0.55, 0.38, 0.66, 0.81, 0.53,
            0.41, 0.72, 0.64, 0.45, 0.31, 0.52, 0.37, 0.24,
        ],
        transcriptSegments: [
            ToneVoiceTranscriptSegment(
                id: "seg_1",
                timestampLabel: "00:18",
                speakerLabel: "林工",
                text: "本周移动端离线队列与流式对话引擎已经全部通过压力验证。"
            ),
            ToneVoiceTranscriptSegment(
                id: "seg_2",
                timestampLabel: "01:05",
                speakerLabel: "陈工",
                text: "下一步我们把会议录音的一键团队空间分享流程接入指挥中心。"
            ),
        ],
        livePartialTranscript: "同时确保锁屏实时活动绝不泄露转写正文…",
        pendingSegments: [
            ToneVoicePendingSegmentItem(id: "p1", sequenceNumber: 9, durationSeconds: 30, sizeLabel: "960 KB"),
            ToneVoicePendingSegmentItem(id: "p2", sequenceNumber: 10, durationSeconds: 30, sizeLabel: "958 KB"),
        ],
        promotionCard: ToneMeetingPromotionCardModel(
            meetingTitle: "产品架构周会录音",
            sourceSpaceName: "个人空间",
            targetSpaces: [
                TonePromotionSpaceOption(id: "sp_eng", slug: "engineering", name: "研发团队"),
                TonePromotionSpaceOption(id: "sp_prod", slug: "product", name: "产品设计"),
            ]
        )
    )

    var body: some View {
        ToneVoiceCaptureCockpitView(
            model: model,
            promotionDraft: $draft,
            onStart: {},
            onStop: {},
            onResume: {},
            onRetryUploads: {},
            onConfirmPromotion: {},
            onCancelPromotion: {},
            onClose: {}
        )
        .toneTheme(ToneTheme())
    }
}

#Preview("Voice Cockpit · Light") {
    ToneVoiceCaptureCockpitPreviewHost()
        .preferredColorScheme(.light)
}

#Preview("Voice Cockpit · Dark") {
    ToneVoiceCaptureCockpitPreviewHost()
        .preferredColorScheme(.dark)
}
#endif
