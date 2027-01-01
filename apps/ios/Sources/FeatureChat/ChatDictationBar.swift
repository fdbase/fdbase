import FDBCore
import Observation
import SwiftUI
import ToneUI

/// Lifecycle state for inline voice dictation inside the chat composer.
public enum ChatDictationPhase: String, Sendable, Equatable {
    case idle
    case downloadingModel
    case listening
    case error
}

/// Optional platform bridge hooks injected by the app shell (`FDBVoiceCapture`) so `FeatureChat`
/// stays decoupled from audio/speech frameworks per the strict iOS module DAG.
public struct ChatDictationHooks: Sendable {
    public typealias DictationUpdateHandler = @MainActor @Sendable (_ text: String, _ isFinal: Bool, _ generation: UInt64) -> Void
    public typealias DictationPhaseHandler = @MainActor @Sendable (_ phase: ChatDictationPhase, _ message: String?, _ generation: UInt64) -> Void

    public var start: (@MainActor @Sendable (_ generation: UInt64, _ onUpdate: @escaping DictationUpdateHandler, _ onPhase: @escaping DictationPhaseHandler) async -> Void)?
    public var stop: (@MainActor @Sendable (_ generation: UInt64) async -> Void)?
    public var cancel: (@MainActor @Sendable (_ generation: UInt64) async -> Void)?

    public init(
        start: (@MainActor @Sendable (_ generation: UInt64, _ onUpdate: @escaping DictationUpdateHandler, _ onPhase: @escaping DictationPhaseHandler) async -> Void)? = nil,
        stop: (@MainActor @Sendable (_ generation: UInt64) async -> Void)? = nil,
        cancel: (@MainActor @Sendable (_ generation: UInt64) async -> Void)? = nil
    ) {
        self.start = start
        self.stop = stop
        self.cancel = cancel
    }
}

/// Observable dictation state machine for `ChatRootView` preserving concurrent manual typing,
/// `X` undo restoration, and monotonic `generation` stale-event filtering.
@MainActor
@Observable
public final class ChatDictationSession {
    public private(set) var phase: ChatDictationPhase = .idle
    public private(set) var statusMessage: String?
    public private(set) var generation: UInt64 = 0
    public private(set) var isApplyingProgrammaticEdit: Bool = false

    private var prefix: String = ""
    private var dictatedSegment: String = ""
    private var suffix: String = ""
    private var committed: String = ""
    private let hooks: ChatDictationHooks

    public var isActive: Bool {
        phase == .listening || phase == .downloadingModel
    }

    public init(hooks: ChatDictationHooks = ChatDictationHooks()) {
        self.hooks = hooks
    }

    public func toggle(currentDraft: String, applyDraft: @escaping @MainActor (String) -> Void) {
        if isActive {
            confirm(applyDraft: applyDraft)
        } else {
            begin(currentDraft: currentDraft, applyDraft: applyDraft)
        }
    }

    public func begin(currentDraft: String, applyDraft: @escaping @MainActor (String) -> Void) {
        generation &+= 1
        let activeGen = generation
        prefix = currentDraft
        dictatedSegment = ""
        suffix = ""
        committed = currentDraft
        statusMessage = nil
        phase = .listening

        guard let startHook = hooks.start else {
            return
        }
        Task { @MainActor [weak self] in
            await startHook(
                activeGen,
                { [weak self] words, isFinal, gen in
                    guard let self else { return }
                    if let updated = self.applyDictatedWords(words, isFinal: isFinal, generation: gen) {
                        self.writeDraft(updated, applyDraft: applyDraft)
                    }
                },
                { [weak self] nextPhase, message, gen in
                    guard let self, gen == self.generation else { return }
                    self.phase = nextPhase
                    self.statusMessage = message
                }
            )
        }
    }

    @discardableResult
    public func applyDictatedWords(_ words: String, isFinal: Bool, generation eventGen: UInt64) -> String? {
        guard eventGen == generation, isActive else { return nil }
        dictatedSegment = words
        committed = Self.joinSegments(prefix: prefix, middle: dictatedSegment, suffix: suffix)
        if isFinal {
            prefix = committed
            dictatedSegment = ""
            suffix = ""
        }
        return committed
    }

    public func handleManualEdit(_ newText: String) {
        guard isActive, !isApplyingProgrammaticEdit else { return }
        if newText == committed { return }
        if dictatedSegment.isEmpty {
            prefix = newText
            suffix = ""
            committed = newText
            return
        }
        if let range = newText.range(of: dictatedSegment) {
            prefix = String(newText[..<range.lowerBound])
            suffix = String(newText[range.upperBound...])
            committed = newText
        } else {
            prefix = newText
            dictatedSegment = ""
            suffix = ""
            committed = newText
        }
    }

    public func confirm(applyDraft: @escaping @MainActor (String) -> Void) {
        let activeGen = generation
        let finalText = Self.joinSegments(prefix: prefix, middle: dictatedSegment, suffix: suffix)
        prefix = finalText
        dictatedSegment = ""
        suffix = ""
        committed = finalText
        phase = .idle
        statusMessage = nil
        writeDraft(finalText, applyDraft: applyDraft)

        if let stopHook = hooks.stop {
            Task { @MainActor in
                await stopHook(activeGen)
            }
        }
    }

    public func cancelAndRestore(applyDraft: @escaping @MainActor (String) -> Void) {
        let activeGen = generation
        generation &+= 1
        let restored = Self.joinSegments(prefix: prefix, middle: "", suffix: suffix)
        prefix = restored
        dictatedSegment = ""
        suffix = ""
        committed = restored
        phase = .idle
        statusMessage = nil
        writeDraft(restored, applyDraft: applyDraft)

        if let cancelHook = hooks.cancel {
            Task { @MainActor in
                await cancelHook(activeGen)
            }
        }
    }

    public func dismissError() {
        if phase == .error {
            phase = .idle
            statusMessage = nil
        }
    }

    private func writeDraft(_ text: String, applyDraft: @MainActor (String) -> Void) {
        isApplyingProgrammaticEdit = true
        applyDraft(text)
        isApplyingProgrammaticEdit = false
    }

    private static func joinSegments(prefix: String, middle: String, suffix: String) -> String {
        let cleanedMiddle = middle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedMiddle.isEmpty else {
            return prefix + suffix
        }
        var result = prefix
        if let last = result.last, !last.isWhitespace,
           let first = cleanedMiddle.first, first.isASCII, last.isASCII {
            result.append(" ")
        }
        result.append(cleanedMiddle)
        if let firstSuffix = suffix.first, !firstSuffix.isWhitespace,
           let lastMiddle = cleanedMiddle.last, lastMiddle.isASCII, firstSuffix.isASCII {
            result.append(" ")
        }
        result.append(suffix)
        return result
    }
}

/// Compact native dictation bar shown directly above the chat composer when dictating.
struct ChatDictationBar: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let phase: ChatDictationPhase
    let statusMessage: String?
    let onCancel: () -> Void
    let onConfirm: () -> Void
    let onDismissError: () -> Void

    var body: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            if phase == .downloadingModel {
                ToneSpinner(size: ToneTokens.TouchTargets.iconSm)
            } else {
                Image(systemName: phase == .error ? "exclamationmark.triangle.fill" : "waveform")
                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                    .foregroundStyle(
                        phase == .error
                            ? theme.colors.danger.color(for: colorScheme)
                            : theme.colors.primary.color(for: colorScheme)
                    )
                    .accessibilityHidden(true)
            }

            Text(displayLabel)
                .toneFont(.xs, weight: .medium)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .lineLimit(2)

            Spacer(minLength: ToneTokens.Spacing.space2)

            if phase == .error {
                ToneIconButton(
                    systemImage: "xmark",
                    accessibilityLabel: "关闭听写提示",
                    action: onDismissError
                )
                .accessibilityIdentifier("chat_dictation_error_dismiss_btn")
            } else {
                ToneIconButton(
                    systemImage: "xmark",
                    accessibilityLabel: "撤销本次听写",
                    action: onCancel
                )
                .accessibilityIdentifier("chat_dictation_cancel_btn")

                ToneIconButton(
                    systemImage: "checkmark",
                    accessibilityLabel: "完成听写",
                    action: onConfirm
                )
                .accessibilityIdentifier("chat_dictation_confirm_btn")
            }
        }
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
        .padding(.horizontal, ToneTokens.Spacing.space4)
        .padding(.top, ToneTokens.Spacing.space2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat_dictation_bar")
    }

    private var displayLabel: String {
        if let statusMessage, !statusMessage.isEmpty {
            return statusMessage
        }
        switch phase {
        case .idle:
            return ""
        case .downloadingModel:
            return "正在下载本机语音模型…"
        case .listening:
            return "正在听写，可同时手动编辑…"
        case .error:
            return "本机语音听写暂不可用"
        }
    }
}
