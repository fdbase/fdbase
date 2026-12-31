import SwiftUI

/// Tone UI v1.3 G² continuous corner radius tokens.
public enum ToneCornerRadius: Sendable, Hashable, CaseIterable {
    case none
    case sm
    case md
    case lg
    case xl
    case pill

    public var value: CGFloat {
        switch self {
        case .none:
            return ToneTokens.Radii.none
        case .sm:
            return ToneTokens.Radii.sm
        case .md:
            return ToneTokens.Radii.md
        case .lg:
            return ToneTokens.Radii.lg
        case .xl:
            return ToneTokens.Radii.xl
        case .pill:
            return ToneTokens.Radii.pill
        }
    }
}

/// G² continuous geometry primitives and concentric corner radius math (`TONE-IOS-004`).
public enum ToneShapes: Sendable {
    public static let minimumConcentricRadius: CGFloat = 2.0

    /// Concentric inner radius formula: `max(outer - padding, 2)`.
    public static func concentricRadius(outer: CGFloat, padding: CGFloat) -> CGFloat {
        max(outer - padding, minimumConcentricRadius)
    }

    public static func rect(_ radius: CGFloat) -> RoundedRectangle {
        RoundedRectangle(cornerRadius: max(radius, 0.0), style: .continuous)
    }

    public static func rect(_ token: ToneCornerRadius) -> RoundedRectangle {
        RoundedRectangle(cornerRadius: token.value, style: .continuous)
    }

    public static var capsule: Capsule {
        Capsule(style: .continuous)
    }
}

public extension View {
    /// Clips a view with Apple G² continuous superellipse corners (never legacy `.cornerRadius`).
    func toneClipped(_ radius: CGFloat) -> some View {
        clipShape(.rect(cornerRadius: max(radius, 0.0), style: .continuous))
    }

    /// Clips a view with a Tone UI radius token using G² continuous corners.
    func toneClipped(_ token: ToneCornerRadius) -> some View {
        clipShape(.rect(cornerRadius: token.value, style: .continuous))
    }

    /// Clips a view as a continuous capsule pill.
    func toneClippedCapsule() -> some View {
        clipShape(.capsule)
    }

    /// Overlays a crisp hairline or `1pt` continuous rounded border.
    func toneBorder(_ color: Color, radius: CGFloat, lineWidth: CGFloat = 1.0) -> some View {
        overlay(
            RoundedRectangle(cornerRadius: max(radius, 0.0), style: .continuous)
                .strokeBorder(color, lineWidth: lineWidth)
        )
    }

    /// Overlays a crisp hairline or `1pt` continuous capsule border.
    func toneCapsuleBorder(_ color: Color, lineWidth: CGFloat = 1.0) -> some View {
        overlay(
            Capsule(style: .continuous)
                .strokeBorder(color, lineWidth: lineWidth)
        )
    }
}
