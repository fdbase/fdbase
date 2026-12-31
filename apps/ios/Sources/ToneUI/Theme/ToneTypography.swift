import CoreText
import SwiftUI

/// Tone UI v1.3 typography scale (`>= 12pt` hard floor; weights strictly 400 / 500 / 600).
public enum ToneTextStyle: String, Sendable, Hashable, CaseIterable {
    case xs
    case sm
    case caption
    case base
    case lg
    case xl
    case xlPlus
    case display2xl
    case display3xl
    case code

    public var spec: ToneTypeScaleSpec {
        switch self {
        case .xs:
            return ToneTokens.Typography.xs
        case .sm:
            return ToneTokens.Typography.sm
        case .caption:
            return ToneTokens.Typography.caption
        case .base:
            return ToneTokens.Typography.base
        case .lg:
            return ToneTokens.Typography.lg
        case .xl:
            return ToneTokens.Typography.xl
        case .xlPlus:
            return ToneTokens.Typography.xlPlus
        case .display2xl:
            return ToneTokens.Typography.size2xl
        case .display3xl:
            return ToneTokens.Typography.size3xl
        case .code:
            return ToneTypeScaleSpec(size: 13.0, lineHeight: 18.2, weight: 400, letterSpacingEm: 0.0)
        }
    }

    public var design: Font.Design {
        self == .code ? .monospaced : .default
    }

    public var relativeTextStyle: Font.TextStyle {
        switch self {
        case .xs, .sm, .code:
            return .footnote
        case .caption:
            return .subheadline
        case .base:
            return .body
        case .lg:
            return .headline
        case .xl, .xlPlus:
            return .title3
        case .display2xl:
            return .title2
        case .display3xl:
            return .title
        }
    }
}

/// Allowed Tone UI v1.3 font weights (strictly 400 / 500 / 600).
public enum ToneFontWeight: Int, Sendable, Hashable, CaseIterable {
    case regular = 400
    case medium = 500
    case semibold = 600

    public var swiftUIWeight: Font.Weight {
        switch self {
        case .regular:
            return .regular
        case .medium:
            return .medium
        case .semibold:
            return .semibold
        }
    }

    public static func clamped(_ numericWeight: Int) -> ToneFontWeight {
        switch numericWeight {
        case ..<450:
            return .regular
        case 450..<550:
            return .medium
        default:
            return .semibold
        }
    }
}

public enum ToneTypography: Sendable {
    public static let minimumPointSize: CGFloat = 12.0
    public static let minimumInputPointSize: CGFloat = 16.0
    public static let preferredCodeFontFamily: String = "IBM Plex Mono"

    public static func spec(for style: ToneTextStyle) -> ToneTypeScaleSpec {
        style.spec
    }

    public static func weight(for style: ToneTextStyle) -> ToneFontWeight {
        ToneFontWeight.clamped(style.spec.weight)
    }

    /// Resolves `IBM Plex Mono` when registered in the app bundle/system font catalog,
    /// falling back seamlessly to the native system monospaced font (`SF Mono`).
    public static func resolvedCodeFont(
        size: CGFloat,
        weight: ToneFontWeight = .regular
    ) -> Font {
        let effectiveSize = max(size, minimumPointSize)
        if let customName = registeredIBMPlexMonoName(for: weight) {
            return Font.custom(customName, size: effectiveSize)
        }
        return Font.system(size: effectiveSize, weight: weight.swiftUIWeight, design: .monospaced)
    }

    public static func font(
        for style: ToneTextStyle,
        weight overrideWeight: ToneFontWeight? = nil
    ) -> Font {
        let s = style.spec
        let effectiveSize = max(s.size, minimumPointSize)
        let toneWeight = overrideWeight ?? weight(for: style)
        if style == .code {
            return resolvedCodeFont(size: effectiveSize, weight: toneWeight)
        }
        return Font.system(size: effectiveSize, weight: toneWeight.swiftUIWeight, design: style.design)
    }

    /// Input font strictly `>= 16pt` (P1-11 / mobile form readability floor).
    public static var inputFont: Font {
        Font.system(size: minimumInputPointSize, weight: .regular, design: .default)
    }

    /// Computes Dynamic Type proportional line spacing (`max(0, scaledLineHeight - effectiveSize)`).
    public static func scaledLineSpacing(
        for style: ToneTextStyle,
        effectiveSize: CGFloat? = nil
    ) -> CGFloat {
        let s = style.spec
        let baseSize = max(s.size, minimumPointSize)
        let resolvedSize = max(effectiveSize ?? baseSize, minimumPointSize)
        let ratio = resolvedSize / baseSize
        let scaledLineHeight = s.lineHeight * ratio
        return max(0.0, scaledLineHeight - resolvedSize)
    }

    private struct CachedCodeFontNames: Sendable {
        let regular: String?
        let medium: String?
        let semibold: String?
    }

    private static let cachedIBMPlexMonoNames = CachedCodeFontNames(
        regular: lookupIBMPlexMonoName(for: .regular),
        medium: lookupIBMPlexMonoName(for: .medium),
        semibold: lookupIBMPlexMonoName(for: .semibold)
    )

    private static func registeredIBMPlexMonoName(for weight: ToneFontWeight) -> String? {
        switch weight {
        case .regular:
            return cachedIBMPlexMonoNames.regular
        case .medium:
            return cachedIBMPlexMonoNames.medium
        case .semibold:
            return cachedIBMPlexMonoNames.semibold
        }
    }

    private static func lookupIBMPlexMonoName(for weight: ToneFontWeight) -> String? {
        let candidates: [String]
        switch weight {
        case .regular:
            candidates = ["IBMPlexMono", "IBMPlexMono-Regular", preferredCodeFontFamily]
        case .medium:
            candidates = ["IBMPlexMono-Medium", "IBMPlexMono", preferredCodeFontFamily]
        case .semibold:
            candidates = ["IBMPlexMono-SemiBold", "IBMPlexMono-Medium", "IBMPlexMono", preferredCodeFontFamily]
        }
        for name in candidates {
            let descriptor = CTFontDescriptorCreateWithNameAndSize(name as CFString, minimumPointSize)
            if let matched = CTFontDescriptorCreateMatchingFontDescriptor(descriptor, nil) {
                let matchedFamily = CTFontDescriptorCopyAttribute(matched, kCTFontFamilyNameAttribute) as? String
                if matchedFamily?.lowercased().contains("ibm plex mono") == true {
                    return name
                }
            }
        }
        return nil
    }
}

private struct ToneTextStyleModifier: ViewModifier {
    let style: ToneTextStyle
    let overrideWeight: ToneFontWeight?
    let monospacedDigits: Bool

    @ScaledMetric private var scaledSize: CGFloat

    init(style: ToneTextStyle, overrideWeight: ToneFontWeight?, monospacedDigits: Bool) {
        self.style = style
        self.overrideWeight = overrideWeight
        self.monospacedDigits = monospacedDigits
        let baseSize = max(style.spec.size, ToneTypography.minimumPointSize)
        _scaledSize = ScaledMetric(wrappedValue: baseSize, relativeTo: style.relativeTextStyle)
    }

    func body(content: Content) -> some View {
        let s = style.spec
        let effectiveSize = max(scaledSize, ToneTypography.minimumPointSize)
        let toneWeight = overrideWeight ?? ToneTypography.weight(for: style)
        let tracking = s.letterSpacingEm * effectiveSize
        let lineSpacing = ToneTypography.scaledLineSpacing(for: style, effectiveSize: effectiveSize)
        let baseFont: Font = style == .code
            ? ToneTypography.resolvedCodeFont(size: effectiveSize, weight: toneWeight)
            : Font.system(size: effectiveSize, weight: toneWeight.swiftUIWeight, design: style.design)
        let finalFont = monospacedDigits ? baseFont.monospacedDigit() : baseFont

        content
            .font(finalFont)
            .tracking(tracking)
            .lineSpacing(lineSpacing)
    }
}

private struct ToneInputFontModifier: ViewModifier {
    @ScaledMetric(relativeTo: .body) private var scaledInputSize: CGFloat = ToneTypography.minimumInputPointSize

    func body(content: Content) -> some View {
        let effectiveSize = max(scaledInputSize, ToneTypography.minimumInputPointSize)
        content
            .font(Font.system(size: effectiveSize, weight: .regular, design: .default))
    }
}

public extension View {
    /// Applies Tone UI v1.3 typography scale with Dynamic Type scaling, `>= 12pt` floor,
    /// proportional line-height spacing, and strict 400 / 500 / 600 weight discipline.
    func toneFont(
        _ style: ToneTextStyle,
        weight: ToneFontWeight? = nil,
        monospacedDigits: Bool = false
    ) -> some View {
        modifier(
            ToneTextStyleModifier(
                style: style,
                overrideWeight: weight,
                monospacedDigits: monospacedDigits
            )
        )
    }

    /// Applies Dynamic Type-aware input typography strictly `>= 16pt` (`P1-11`).
    func toneInputFont() -> some View {
        modifier(ToneInputFontModifier())
    }

    /// Enforces `tabular-nums` alignment for KPIs, amounts, dates, and table values.
    func toneTabularDigits() -> some View {
        monospacedDigit()
    }
}
