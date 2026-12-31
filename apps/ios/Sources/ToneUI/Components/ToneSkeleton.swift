import SwiftUI

/// Calm solid-first skeleton placeholder respecting `accessibilityReduceMotion` (`TONE-IOS-004`).
/// When Reduce Motion is enabled, renders a completely static neutral block with zero animation.
public struct ToneSkeletonBlock: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let width: CGFloat?
    private let height: CGFloat
    private let cornerRadius: ToneCornerRadius

    public init(
        width: CGFloat? = nil,
        height: CGFloat = 16.0,
        cornerRadius: ToneCornerRadius = .sm
    ) {
        self.width = width
        self.height = height
        self.cornerRadius = cornerRadius
    }

    public var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 24.0, paused: reduceMotion)) { context in
            let opacity: Double = {
                guard !reduceMotion else { return 1.0 }
                let phase = context.date.timeIntervalSinceReferenceDate * 2.2
                return 0.65 + 0.35 * (0.5 + 0.5 * sin(phase))
            }()

            Rectangle()
                .fill(theme.colors.bgMuted.color(for: colorScheme))
                .opacity(opacity)
                .frame(width: width, height: height)
                .frame(maxWidth: width == nil ? .infinity : nil, alignment: .leading)
                .toneClipped(cornerRadius)
        }
        .accessibilityHidden(true)
    }
}

/// Structured multi-line skeleton card matching `ToneCard` geometry for zero-CLS loading states.
public struct ToneSkeletonCard: View {
    private let lineCount: Int

    public init(lineCount: Int = 3) {
        self.lineCount = max(1, lineCount)
    }

    public var body: some View {
        ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                ToneSkeletonBlock(width: 140, height: 18, cornerRadius: .sm)
                ForEach(0..<lineCount, id: \.self) { idx in
                    ToneSkeletonBlock(
                        width: idx == lineCount - 1 ? 190 : nil,
                        height: 14,
                        cornerRadius: .sm
                    )
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("正在加载内容")
    }
}
