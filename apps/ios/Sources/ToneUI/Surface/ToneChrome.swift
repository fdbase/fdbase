import SwiftUI
#if os(iOS) && canImport(UIKit)
import UIKit
#endif

/// Solid-first navigation header bar (`52pt`, opaque `bg` + `0.5pt` hairline bottom border),
/// explicitly decoupled from iOS 27 Liquid Glass refraction.
public struct ToneHeaderBar<Leading: View, Trailing: View>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let title: String
    private let subtitle: String?
    private let leading: Leading
    private let trailing: Trailing

    public init(
        title: String,
        subtitle: String? = nil,
        @ViewBuilder leading: () -> Leading = { EmptyView() },
        @ViewBuilder trailing: () -> Trailing = { EmptyView() }
    ) {
        self.title = title
        self.subtitle = subtitle
        self.leading = leading()
        self.trailing = trailing()
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: ToneTokens.Spacing.space3) {
                leading
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                    Text(title)
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        .lineLimit(1)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: ToneTokens.Spacing.space2)
                trailing
            }
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .frame(minHeight: ToneTokens.TouchTargets.mobileHeaderHeight)
            .background(theme.colors.bg.color(for: colorScheme))

            Rectangle()
                .fill(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                .frame(height: 0.5)
        }
    }
}

/// Semantic single-dot notification state (`needsYou > failed > unread`, zero numeric badges).
public enum ToneNotificationDot: String, Sendable, Hashable, Comparable {
    case unread
    case failed
    case needsYou

    public var priority: Int {
        switch self {
        case .unread: 1
        case .failed: 2
        case .needsYou: 3
        }
    }

    public static func < (lhs: ToneNotificationDot, rhs: ToneNotificationDot) -> Bool {
        lhs.priority < rhs.priority
    }

    /// Resolves the highest-priority single dot across multiple states (`needsYou > failed > unread`).
    public static func highestPriority(_ dots: [ToneNotificationDot]) -> ToneNotificationDot? {
        dots.max()
    }

    /// Coral red (`#C4503E` light / `#E07A66` dark) distinct from destructive `--danger`.
    public static let failedDotColor = ToneAdaptiveColor(
        light: ToneColorValue(
            hex: "#C4503E",
            srgbRed: 196.0 / 255.0,
            srgbGreen: 80.0 / 255.0,
            srgbBlue: 62.0 / 255.0
        ),
        dark: ToneColorValue(
            hex: "#E07A66",
            srgbRed: 224.0 / 255.0,
            srgbGreen: 122.0 / 255.0,
            srgbBlue: 102.0 / 255.0
        )
    )

    func fillColor(in theme: ToneTheme, for colorScheme: ColorScheme) -> Color {
        switch self {
        case .needsYou:
            theme.colors.warning.color(for: colorScheme)
        case .failed:
            Self.failedDotColor.color(for: colorScheme)
        case .unread:
            theme.colors.primary.color(for: colorScheme)
        }
    }

    var accessibilityDescription: String {
        switch self {
        case .needsYou: "Needs attention"
        case .failed: "Failed"
        case .unread: "Unread"
        }
    }
}

/// Tab item descriptor for `ToneTabBar`.
public struct ToneTabItem: Identifiable, Sendable, Hashable {
    public let id: String
    public let title: String
    public let systemImage: String
    public let dot: ToneNotificationDot?
    public let accessibilityIdentifier: String?

    public init(
        id: String,
        title: String,
        systemImage: String,
        dot: ToneNotificationDot? = nil,
        accessibilityIdentifier: String? = nil
    ) {
        self.id = id
        self.title = title
        self.systemImage = systemImage
        self.dot = dot
        self.accessibilityIdentifier = accessibilityIdentifier
    }

    /// Legacy compatibility initializer mapping any positive count to a semantic `.needsYou` dot (zero numeric pills).
    public init(
        id: String,
        title: String,
        systemImage: String,
        badgeCount: Int,
        accessibilityIdentifier: String? = nil
    ) {
        self.init(
            id: id,
            title: title,
            systemImage: systemImage,
            dot: badgeCount > 0 ? .needsYou : nil,
            accessibilityIdentifier: accessibilityIdentifier
        )
    }
}

/// Solid-first bottom tab bar (`56pt`, opaque `bgSurface` + `0.5pt` top hairline),
/// strictly `>= 44×44pt` per tab and decoupled from Liquid Glass.
public struct ToneTabBar: View {
    private static let dotDiameter: CGFloat = 8

    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let items: [ToneTabItem]
    @Binding private var selectedID: String

    public init(items: [ToneTabItem], selectedID: Binding<String>) {
        self.items = items
        self._selectedID = selectedID
    }

    public var body: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                .frame(height: 0.5)

            HStack(spacing: 0) {
                ForEach(items) { item in
                    let isSelected = item.id == selectedID
                    Button {
                        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                            selectedID = item.id
                        }
                    } label: {
                        VStack(spacing: ToneTokens.Spacing.space1) {
                            ZStack(alignment: .topTrailing) {
                                Image(systemName: item.systemImage)
                                    .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: isSelected ? .semibold : .regular))
                                    .frame(width: ToneTokens.TouchTargets.iconXl, height: ToneTokens.TouchTargets.iconXl)

                                if let dot = item.dot {
                                    Circle()
                                        .fill(dot.fillColor(in: theme, for: colorScheme))
                                        .frame(width: Self.dotDiameter, height: Self.dotDiameter)
                                        .overlay(
                                            Circle()
                                                .stroke(theme.colors.bgSurface.color(for: colorScheme), lineWidth: 1.5)
                                        )
                                        .offset(x: 3, y: -1)
                                }
                            }
                            Text(item.title)
                                .toneFont(.xs, weight: isSelected ? .semibold : .medium)
                                .lineLimit(1)
                        }
                        .foregroundStyle(
                            isSelected
                                ? theme.colors.ink.color(for: colorScheme)
                                : theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)
                        )
                        .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.mobileTabBarHeight)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.title)
                    .accessibilityValue(item.dot?.accessibilityDescription ?? "")
                    .accessibilityIdentifier(item.accessibilityIdentifier ?? "fdb.tab.\(item.id)")
                    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                }
            }
            .background(theme.colors.bgSurface.color(for: colorScheme))
        }
    }
}

private struct ToneGlassMediaModifier: ViewModifier {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        content
            .background {
                ZStack {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .fill(.ultraThinMaterial)
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .fill(theme.colors.glassMediaBg.color(for: colorScheme))
                }
            }
            .toneClipped(cornerRadius)
            .toneBorder(
                theme.colors.glassMediaBorder.color(for: colorScheme),
                radius: cornerRadius,
                lineWidth: 0.5
            )
    }
}

private struct ToneSolidNavigationChromeModifier: ViewModifier {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .toolbarBackground(theme.colors.bg.color(for: colorScheme), for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
        #else
        content
        #endif
    }
}

#if os(iOS) && canImport(UIKit)
private final class ToneInteractivePopProxyViewController: UIViewController {
    private final class PopGestureDelegate: NSObject, UIGestureRecognizerDelegate {
        weak var navigationController: UINavigationController?

        init(navigationController: UINavigationController) {
            self.navigationController = navigationController
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let nav = navigationController else { return false }
            return nav.viewControllers.count > 1 && nav.transitionCoordinator == nil
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            false
        }
    }

    private var popDelegate: PopGestureDelegate?
    private weak var configuredNavigationController: UINavigationController?
    private weak var originalDelegate: (any UIGestureRecognizerDelegate)?

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        enableInteractivePopIfNeeded()
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent == nil {
            restoreOriginalDelegateIfNeeded()
        } else {
            enableInteractivePopIfNeeded()
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        restoreOriginalDelegateIfNeeded()
    }

    private func enableInteractivePopIfNeeded() {
        guard let nav = navigationController,
              let recognizer = nav.interactivePopGestureRecognizer else {
            return
        }
        recognizer.isEnabled = true
        if configuredNavigationController !== nav {
            restoreOriginalDelegateIfNeeded()
            configuredNavigationController = nav
            if !(recognizer.delegate is PopGestureDelegate) {
                originalDelegate = recognizer.delegate
            }
            let delegate = PopGestureDelegate(navigationController: nav)
            popDelegate = delegate
            recognizer.delegate = delegate
        } else if let popDelegate {
            recognizer.delegate = popDelegate
        }
    }

    private func restoreOriginalDelegateIfNeeded() {
        guard let nav = configuredNavigationController,
              let recognizer = nav.interactivePopGestureRecognizer else {
            return
        }
        if let popDelegate, recognizer.delegate === popDelegate {
            recognizer.delegate = originalDelegate
        }
        configuredNavigationController = nil
        originalDelegate = nil
        popDelegate = nil
    }
}

private struct ToneInteractivePopEnabler: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> ToneInteractivePopProxyViewController {
        let controller = ToneInteractivePopProxyViewController()
        controller.view.isUserInteractionEnabled = false
        controller.view.backgroundColor = .clear
        return controller
    }

    func updateUIViewController(_ uiViewController: ToneInteractivePopProxyViewController, context: Context) {}
}
#endif

public extension View {
    /// Controlled translucent surface strictly reserved for small floating controls
    /// directly overlaid on photo, map, or video media canvases (`P0-04` / `TONE-IOS-003`).
    func toneGlassMedia(cornerRadius: CGFloat = ToneTokens.Radii.pill) -> some View {
        modifier(ToneGlassMediaModifier(cornerRadius: cornerRadius))
    }

    /// Configures system navigation bars to use an opaque Tone `bg` surface.
    func toneSolidNavigationChrome() -> some View {
        modifier(ToneSolidNavigationChromeModifier())
    }

    /// Re-enables iOS edge swipe-back (`interactivePopGestureRecognizer`) on screens
    /// that hide the system navigation bar in favor of ``ToneHeaderBar``. No-op on macOS.
    func toneInteractivePopEnabled() -> some View {
        #if os(iOS) && canImport(UIKit)
        background(
            ToneInteractivePopEnabler()
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        )
        #else
        self
        #endif
    }
}
