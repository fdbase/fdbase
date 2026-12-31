import Foundation
import SwiftUI

/// WCAG 2.1 relative luminance and contrast helpers operating purely on `ToneColorValue`
/// without hardcoded color literals.
public enum ToneContrast: Sendable {
    public static let minTextContrast: Double = 4.5
    public static let minNonTextContrast: Double = 3.0

    public static func relativeLuminance(of color: ToneColorValue) -> Double {
        let r = linearizeChannel(color.srgbRed)
        let g = linearizeChannel(color.srgbGreen)
        let b = linearizeChannel(color.srgbBlue)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    public static func contrastRatio(
        foreground: ToneColorValue,
        background: ToneColorValue
    ) -> Double {
        let effectiveFg: ToneColorValue
        if foreground.alpha < 1.0 {
            effectiveFg = compositeOver(foreground: foreground, background: background)
        } else {
            effectiveFg = foreground
        }
        let l1 = relativeLuminance(of: effectiveFg)
        let l2 = relativeLuminance(of: background)
        let lighter = max(l1, l2)
        let darker = min(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    /// Picks the higher-contrast Tone ink (`#FFFFFF` vs `#09090B`) for a given solid background.
    public static func bestInk(on background: ToneColorValue) -> ToneColorValue {
        let lightInk = ToneTokens.Colors.inkOnPrimary.light
        let darkInk = ToneTokens.Colors.ink.light
        let lightContrast = contrastRatio(foreground: lightInk, background: background)
        let darkContrast = contrastRatio(foreground: darkInk, background: background)
        return lightContrast >= darkContrast ? lightInk : darkInk
    }

    private static func linearizeChannel(_ channel: Double) -> Double {
        let clamped = min(max(channel, 0.0), 1.0)
        if clamped <= 0.04045 {
            return clamped / 12.92
        }
        return pow((clamped + 0.055) / 1.055, 2.4)
    }

    private static func compositeOver(
        foreground: ToneColorValue,
        background: ToneColorValue
    ) -> ToneColorValue {
        let a = min(max(foreground.alpha, 0.0), 1.0)
        let invA = 1.0 - a
        let r = min(max(foreground.srgbRed * a + background.srgbRed * invA, 0.0), 1.0)
        let g = min(max(foreground.srgbGreen * a + background.srgbGreen * invA, 0.0), 1.0)
        let b = min(max(foreground.srgbBlue * a + background.srgbBlue * invA, 0.0), 1.0)
        return ToneColorValue(
            hex: ToneColorParser.formatHex(red: r, green: g, blue: b, alpha: 1.0),
            srgbRed: r,
            srgbGreen: g,
            srgbBlue: b,
            alpha: 1.0
        )
    }
}

/// Strict CSS color allowlist parser aligned with `server/internal/core/brand/inject.go`
/// and `docs/TONE_UI_MOBILE_SPEC.md` §5.3.
///
/// Accepts ONLY:
/// - `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`
/// - `rgb(...)`, `rgba(...)`, `hsl(...)`, `hsla(...)`, `oklch(...)`
public enum ToneColorParser: Sendable {
    private static let hexAllowlistPattern = #"^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"#
    private static let funcAllowlistPattern = #"^(oklch|rgb|rgba|hsl|hsla)\([0-9a-zA-Z.,%\s/+-]{1,64}\)$"#
    private static let hexAllowlistRegex = try? NSRegularExpression(pattern: hexAllowlistPattern)
    private static let funcAllowlistRegex = try? NSRegularExpression(pattern: funcAllowlistPattern)

    public static func isAllowlisted(_ raw: String?) -> Bool {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return false
        }
        return matches(trimmed, regex: hexAllowlistRegex)
            || matches(trimmed.lowercased(), regex: funcAllowlistRegex)
    }

    public static func parse(_ raw: String?) -> ToneColorValue? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              isAllowlisted(trimmed) else {
            return nil
        }
        if trimmed.hasPrefix("#") {
            return parseHex(trimmed)
        }
        let lower = trimmed.lowercased()
        guard let openIdx = lower.firstIndex(of: "("),
              let closeIdx = lower.lastIndex(of: ")"),
              openIdx > lower.startIndex,
              lower.index(after: closeIdx) == lower.endIndex else {
            return nil
        }
        let fn = String(lower[..<openIdx])
        let args = String(lower[lower.index(after: openIdx)..<closeIdx])
            .trimmingCharacters(in: .whitespacesAndNewlines)

        switch fn {
        case "rgb", "rgba":
            return parseRGB(args)
        case "hsl", "hsla":
            return parseHSL(args)
        case "oklch":
            return parseOKLCH(args)
        default:
            return nil
        }
    }

    static func formatHex(red: Double, green: Double, blue: Double, alpha: Double) -> String {
        let r = Int((min(max(red, 0.0), 1.0) * 255.0).rounded())
        let g = Int((min(max(green, 0.0), 1.0) * 255.0).rounded())
        let b = Int((min(max(blue, 0.0), 1.0) * 255.0).rounded())
        let a = Int((min(max(alpha, 0.0), 1.0) * 255.0).rounded())
        if a >= 255 {
            return String(format: "#%02X%02X%02X", r, g, b)
        }
        return String(format: "#%02X%02X%02X%02X", r, g, b, a)
    }

    // MARK: - Private Parsers

    private static func matches(_ text: String, regex: NSRegularExpression?) -> Bool {
        guard let regex else { return false }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }

    private static func parseHex(_ hex: String) -> ToneColorValue? {
        let digits = Array(hex.dropFirst())
        switch digits.count {
        case 3:
            guard let r = expandNibble(digits[0]),
                  let g = expandNibble(digits[1]),
                  let b = expandNibble(digits[2]) else { return nil }
            return makeValue(r: r, g: g, b: b, a: 1.0)
        case 4:
            guard let r = expandNibble(digits[0]),
                  let g = expandNibble(digits[1]),
                  let b = expandNibble(digits[2]),
                  let a = expandNibble(digits[3]) else { return nil }
            return makeValue(r: r, g: g, b: b, a: a)
        case 6:
            guard let r = parseByte(digits[0], digits[1]),
                  let g = parseByte(digits[2], digits[3]),
                  let b = parseByte(digits[4], digits[5]) else { return nil }
            return makeValue(r: r, g: g, b: b, a: 1.0)
        case 8:
            guard let r = parseByte(digits[0], digits[1]),
                  let g = parseByte(digits[2], digits[3]),
                  let b = parseByte(digits[4], digits[5]),
                  let a = parseByte(digits[6], digits[7]) else { return nil }
            return makeValue(r: r, g: g, b: b, a: a)
        default:
            return nil
        }
    }

    private static func expandNibble(_ ch: Character) -> Double? {
        guard let v = Int(String(ch), radix: 16) else { return nil }
        return Double((v << 4) | v) / 255.0
    }

    private static func parseByte(_ hi: Character, _ lo: Character) -> Double? {
        guard let v = Int(String([hi, lo]), radix: 16) else { return nil }
        return Double(v) / 255.0
    }

    private static func splitComponentsAndAlpha(_ args: String) -> ([String], String?)? {
        if args.contains(",") {
            if args.contains("/") { return nil }
            let parts = args
                .split(separator: ",", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            if parts.contains(where: \.isEmpty) { return nil }
            switch parts.count {
            case 3:
                return (parts, nil)
            case 4:
                return (Array(parts.prefix(3)), parts[3])
            default:
                return nil
            }
        }
        let slashParts = args.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if slashParts.count > 2 { return nil }
        let comps = slashParts[0]
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        if comps.count != 3 { return nil }
        if slashParts.count == 2 {
            let alpha = slashParts[1].trimmingCharacters(in: .whitespacesAndNewlines)
            if alpha.isEmpty { return nil }
            return (comps, alpha)
        }
        return (comps, nil)
    }

    private static func parseAlpha(_ token: String?) -> Double? {
        guard let token else { return 1.0 }
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            return min(max(pct / 100.0, 0.0), 1.0)
        }
        guard let raw = Double(token), raw.isFinite else { return nil }
        return min(max(raw, 0.0), 1.0)
    }

    private static func parseRGB(_ args: String) -> ToneColorValue? {
        guard let (comps, alphaToken) = splitComponentsAndAlpha(args),
              let r = parseRGBChannel(comps[0]),
              let g = parseRGBChannel(comps[1]),
              let b = parseRGBChannel(comps[2]),
              let a = parseAlpha(alphaToken) else {
            return nil
        }
        return makeValue(r: r, g: g, b: b, a: a)
    }

    private static func parseRGBChannel(_ token: String) -> Double? {
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            return min(max(pct / 100.0, 0.0), 1.0)
        }
        guard let value = Double(token), value.isFinite else { return nil }
        return min(max(value / 255.0, 0.0), 1.0)
    }

    private static func parseAngleDegrees(_ token: String) -> Double? {
        if token.hasSuffix("deg") {
            return Double(token.dropLast(3)).flatMap { $0.isFinite ? $0 : nil }
        }
        if token.hasSuffix("rad") {
            return Double(token.dropLast(3)).flatMap { $0.isFinite ? $0 * 180.0 / .pi : nil }
        }
        if token.hasSuffix("turn") {
            return Double(token.dropLast(4)).flatMap { $0.isFinite ? $0 * 360.0 : nil }
        }
        if token.hasSuffix("grad") {
            return Double(token.dropLast(4)).flatMap { $0.isFinite ? $0 * 0.9 : nil }
        }
        return Double(token).flatMap { $0.isFinite ? $0 : nil }
    }

    private static func parseHSL(_ args: String) -> ToneColorValue? {
        guard let (comps, alphaToken) = splitComponentsAndAlpha(args),
              let hDeg = parseAngleDegrees(comps[0]),
              comps[1].hasSuffix("%"),
              comps[2].hasSuffix("%"),
              let rawS = Double(comps[1].dropLast()), rawS.isFinite,
              let rawL = Double(comps[2].dropLast()), rawL.isFinite,
              let a = parseAlpha(alphaToken) else {
            return nil
        }

        let s = min(max(rawS, 0.0), 100.0) / 100.0
        let l = min(max(rawL, 0.0), 100.0) / 100.0
        let h = (hDeg.truncatingRemainder(dividingBy: 360.0) + 360.0)
            .truncatingRemainder(dividingBy: 360.0)
        let c = (1.0 - abs(2.0 * l - 1.0)) * s
        let x = c * (1.0 - abs((h / 60.0).truncatingRemainder(dividingBy: 2.0) - 1.0))
        let m = l - c / 2.0

        let (rp, gp, bp): (Double, Double, Double)
        switch h {
        case ..<60.0:
            (rp, gp, bp) = (c, x, 0.0)
        case ..<120.0:
            (rp, gp, bp) = (x, c, 0.0)
        case ..<180.0:
            (rp, gp, bp) = (0.0, c, x)
        case ..<240.0:
            (rp, gp, bp) = (0.0, x, c)
        case ..<300.0:
            (rp, gp, bp) = (x, 0.0, c)
        default:
            (rp, gp, bp) = (c, 0.0, x)
        }
        return makeValue(r: rp + m, g: gp + m, b: bp + m, a: a)
    }

    private static func parseOKLCH(_ args: String) -> ToneColorValue? {
        guard let (comps, alphaToken) = splitComponentsAndAlpha(args) else { return nil }

        let l: Double
        if comps[0].hasSuffix("%") {
            guard let pct = Double(comps[0].dropLast()), pct.isFinite else { return nil }
            l = pct / 100.0
        } else {
            guard let value = Double(comps[0]), value.isFinite else { return nil }
            l = value
        }
        guard l >= 0.0, l <= 1.0 else { return nil }

        let c: Double
        if comps[1].hasSuffix("%") {
            guard let pct = Double(comps[1].dropLast()), pct.isFinite else { return nil }
            c = pct * 0.004
        } else {
            guard let value = Double(comps[1]), value.isFinite else { return nil }
            c = value
        }
        guard c >= 0.0 else { return nil }

        guard let hDeg = parseAngleDegrees(comps[2]),
              let a = parseAlpha(alphaToken) else {
            return nil
        }

        let hRad = hDeg * .pi / 180.0
        let okA = c * cos(hRad)
        let okB = c * sin(hRad)

        let lPrime = l + 0.3963377774 * okA + 0.2158037573 * okB
        let mPrime = l - 0.1055613458 * okA - 0.0638541728 * okB
        let sPrime = l - 0.0894841775 * okA - 1.2914855480 * okB

        let lCubed = lPrime * lPrime * lPrime
        let mCubed = mPrime * mPrime * mPrime
        let sCubed = sPrime * sPrime * sPrime

        let linR = +4.0767416621 * lCubed - 3.3077115913 * mCubed + 0.2309699292 * sCubed
        let linG = -1.2684380046 * lCubed + 2.6097574011 * mCubed - 0.3413193965 * sCubed
        let linB = -0.0041960863 * lCubed - 0.7034186147 * mCubed + 1.7076147010 * sCubed

        // Transform unclamped linear sRGB (D65) -> linear Display P3 (D65) so wide-gamut
        // OKLCH brand overrides retain Display P3 chroma instead of clipping to sRGB.
        let linP3R = 0.8224621 * linR + 0.1775379 * linG
        let linP3G = 0.0331941 * linR + 0.9668059 * linG
        let linP3B = 0.0170827 * linR + 0.0723974 * linG + 0.9105199 * linB

        return makeValue(
            r: linearToSRGB(linR),
            g: linearToSRGB(linG),
            b: linearToSRGB(linB),
            a: a,
            p3R: linearToSRGB(linP3R),
            p3G: linearToSRGB(linP3G),
            p3B: linearToSRGB(linP3B)
        )
    }

    private static func linearToSRGB(_ linear: Double) -> Double {
        let clamped = min(max(linear, 0.0), 1.0)
        if clamped <= 0.0031308 {
            return 12.92 * clamped
        }
        return min(max(1.055 * pow(clamped, 1.0 / 2.4) - 0.055, 0.0), 1.0)
    }

    private static func makeValue(
        r: Double,
        g: Double,
        b: Double,
        a: Double,
        p3R: Double? = nil,
        p3G: Double? = nil,
        p3B: Double? = nil
    ) -> ToneColorValue {
        let cr = min(max(r, 0.0), 1.0)
        let cg = min(max(g, 0.0), 1.0)
        let cb = min(max(b, 0.0), 1.0)
        let ca = min(max(a, 0.0), 1.0)
        return ToneColorValue(
            hex: formatHex(red: cr, green: cg, blue: cb, alpha: ca),
            srgbRed: cr,
            srgbGreen: cg,
            srgbBlue: cb,
            alpha: ca,
            p3Red: p3R.map { min(max($0, 0.0), 1.0) },
            p3Green: p3G.map { min(max($0, 0.0), 1.0) },
            p3Blue: p3B.map { min(max($0, 0.0), 1.0) }
        )
    }
}

/// Standalone 10-slot enterprise brand / personal skin override matching `BrandPalette`
/// while keeping `ToneUI` 100% independent of `FDBCore`.
public struct ToneBrandOverride: Sendable, Equatable, Hashable {
    public let canvasLight: String?
    public let canvasDark: String?
    public let surfaceLight: String?
    public let surfaceDark: String?
    public let borderLight: String?
    public let borderDark: String?
    public let accentColor: String?
    public let accentColorDark: String?
    public let inkMutedLight: String?
    public let inkMutedDark: String?

    public init(
        canvasLight: String? = nil,
        canvasDark: String? = nil,
        surfaceLight: String? = nil,
        surfaceDark: String? = nil,
        borderLight: String? = nil,
        borderDark: String? = nil,
        accentColor: String? = nil,
        accentColorDark: String? = nil,
        inkMutedLight: String? = nil,
        inkMutedDark: String? = nil
    ) {
        self.canvasLight = canvasLight
        self.canvasDark = canvasDark
        self.surfaceLight = surfaceLight
        self.surfaceDark = surfaceDark
        self.borderLight = borderLight
        self.borderDark = borderDark
        self.accentColor = accentColor
        self.accentColorDark = accentColorDark
        self.inkMutedLight = inkMutedLight
        self.inkMutedDark = inkMutedDark
    }

    public func applySafely(to base: ToneColorPalette = .default) -> ToneColorPalette {
        let lightResolved = resolveScheme(
            baseBg: base.bg.light,
            baseSurface: base.bgSurface.light,
            baseCard: base.bgCard.light,
            baseBorder: base.border.light,
            baseInk: base.ink.light,
            baseInkMuted: base.inkMuted.light,
            baseAccent: base.accent.light,
            baseAccentSolid: base.accentSolid.light,
            baseAccentInk: base.accentInk.light,
            basePrimary: base.primary.light,
            baseInkOnPrimary: base.inkOnPrimary.light,
            baseInkOnAccent: base.inkOnAccent.light,
            rawCanvas: canvasLight,
            rawSurface: surfaceLight,
            rawBorder: borderLight,
            rawAccent: accentColor,
            rawInkMuted: inkMutedLight
        )

        let darkResolved = resolveScheme(
            baseBg: base.bg.dark,
            baseSurface: base.bgSurface.dark,
            baseCard: base.bgCard.dark,
            baseBorder: base.border.dark,
            baseInk: base.ink.dark,
            baseInkMuted: base.inkMuted.dark,
            baseAccent: base.accent.dark,
            baseAccentSolid: base.accentSolid.dark,
            baseAccentInk: base.accentInk.dark,
            basePrimary: base.primary.dark,
            baseInkOnPrimary: base.inkOnPrimary.dark,
            baseInkOnAccent: base.inkOnAccent.dark,
            rawCanvas: canvasDark,
            rawSurface: surfaceDark,
            rawBorder: borderDark,
            rawAccent: accentColorDark,
            rawInkMuted: inkMutedDark
        )

        return base.applyingBrandOverrides(
            bg: ToneAdaptiveColor(light: lightResolved.bg, dark: darkResolved.bg),
            canvasBase: ToneAdaptiveColor(light: lightResolved.bg, dark: darkResolved.bg),
            bgSurface: ToneAdaptiveColor(light: lightResolved.surface, dark: darkResolved.surface),
            bgCard: ToneAdaptiveColor(light: lightResolved.card, dark: darkResolved.card),
            border: ToneAdaptiveColor(light: lightResolved.border, dark: darkResolved.border),
            inkMuted: ToneAdaptiveColor(light: lightResolved.inkMuted, dark: darkResolved.inkMuted),
            accent: ToneAdaptiveColor(light: lightResolved.accent, dark: darkResolved.accent),
            accentSolid: ToneAdaptiveColor(light: lightResolved.accentSolid, dark: darkResolved.accentSolid),
            accentInk: ToneAdaptiveColor(light: lightResolved.accentInk, dark: darkResolved.accentInk),
            primary: ToneAdaptiveColor(light: lightResolved.primary, dark: darkResolved.primary),
            inkOnPrimary: ToneAdaptiveColor(light: lightResolved.inkOnPrimary, dark: darkResolved.inkOnPrimary),
            inkOnAccent: ToneAdaptiveColor(light: lightResolved.inkOnAccent, dark: darkResolved.inkOnAccent)
        )
    }

    private struct SchemeResolution {
        let bg: ToneColorValue
        let surface: ToneColorValue
        let card: ToneColorValue
        let border: ToneColorValue
        let inkMuted: ToneColorValue
        let accent: ToneColorValue
        let accentSolid: ToneColorValue
        let accentInk: ToneColorValue
        let primary: ToneColorValue
        let inkOnPrimary: ToneColorValue
        let inkOnAccent: ToneColorValue
    }

    private func resolveScheme(
        baseBg: ToneColorValue,
        baseSurface: ToneColorValue,
        baseCard: ToneColorValue,
        baseBorder: ToneColorValue,
        baseInk: ToneColorValue,
        baseInkMuted: ToneColorValue,
        baseAccent: ToneColorValue,
        baseAccentSolid: ToneColorValue,
        baseAccentInk: ToneColorValue,
        basePrimary: ToneColorValue,
        baseInkOnPrimary: ToneColorValue,
        baseInkOnAccent: ToneColorValue,
        rawCanvas: String?,
        rawSurface: String?,
        rawBorder: String?,
        rawAccent: String?,
        rawInkMuted: String?
    ) -> SchemeResolution {
        let parsedCustomInkMuted = ToneColorParser.parse(rawInkMuted)
        let candidateCanvas = ToneColorParser.parse(rawCanvas).flatMap { candidate -> ToneColorValue? in
            let inkToCheck = parsedCustomInkMuted ?? baseInkMuted
            guard candidate.alpha >= 0.99,
                  ToneContrast.contrastRatio(foreground: baseInk, background: candidate) >= ToneContrast.minTextContrast,
                  ToneContrast.contrastRatio(foreground: inkToCheck, background: candidate) >= ToneContrast.minTextContrast else {
                return nil
            }
            return candidate
        }
        let resolvedBg = candidateCanvas ?? baseBg

        let candidateSurface = ToneColorParser.parse(rawSurface).flatMap { candidate -> ToneColorValue? in
            let inkToCheck = parsedCustomInkMuted ?? baseInkMuted
            guard candidate.alpha >= 0.99,
                  ToneContrast.contrastRatio(foreground: baseInk, background: candidate) >= ToneContrast.minTextContrast,
                  ToneContrast.contrastRatio(foreground: inkToCheck, background: candidate) >= ToneContrast.minTextContrast else {
                return nil
            }
            return candidate
        }
        let resolvedSurface = candidateSurface ?? baseSurface
        let resolvedCard = candidateSurface ?? baseCard

        let candidateBorder = ToneColorParser.parse(rawBorder).flatMap { candidate -> ToneColorValue? in
            guard candidate.alpha > 0.0,
                  !isVisuallySameSRGB(candidate, resolvedBg),
                  !isVisuallySameSRGB(candidate, resolvedSurface) else {
                return nil
            }
            return candidate
        }
        let resolvedBorder = candidateBorder ?? baseBorder

        let candidateInkMuted = ToneColorParser.parse(rawInkMuted).flatMap { candidate -> ToneColorValue? in
            guard candidate.alpha > 0.0,
                  ToneContrast.contrastRatio(foreground: candidate, background: resolvedBg) >= ToneContrast.minTextContrast,
                  ToneContrast.contrastRatio(foreground: candidate, background: resolvedSurface) >= ToneContrast.minTextContrast else {
                return nil
            }
            return candidate
        }
        let resolvedInkMuted = candidateInkMuted ?? baseInkMuted

        let resolvedAccentPair: (ToneColorValue, ToneColorValue)? = ToneColorParser.parse(rawAccent).flatMap { candidate in
            guard candidate.alpha >= 0.99,
                  ToneContrast.contrastRatio(foreground: candidate, background: resolvedBg) >= ToneContrast.minNonTextContrast,
                  ToneContrast.contrastRatio(foreground: candidate, background: resolvedSurface) >= ToneContrast.minNonTextContrast else {
                return nil
            }
            let bestInk = ToneContrast.bestInk(on: candidate)
            guard ToneContrast.contrastRatio(foreground: bestInk, background: candidate) >= ToneContrast.minTextContrast else {
                return nil
            }
            return (candidate, bestInk)
        }

        let resolvedAccent = resolvedAccentPair?.0
        let resolvedInkOnAccent = resolvedAccentPair?.1
        let resolvedAccentInk: ToneColorValue
        if let accent = resolvedAccent,
           ToneContrast.contrastRatio(foreground: accent, background: resolvedBg) >= ToneContrast.minTextContrast,
           ToneContrast.contrastRatio(foreground: accent, background: resolvedSurface) >= ToneContrast.minTextContrast {
            resolvedAccentInk = accent
        } else {
            resolvedAccentInk = baseAccentInk
        }

        return SchemeResolution(
            bg: resolvedBg,
            surface: resolvedSurface,
            card: resolvedCard,
            border: resolvedBorder,
            inkMuted: resolvedInkMuted,
            accent: resolvedAccent ?? baseAccent,
            accentSolid: resolvedAccent ?? baseAccentSolid,
            accentInk: resolvedAccentInk,
            primary: resolvedAccent ?? basePrimary,
            inkOnPrimary: resolvedInkOnAccent ?? baseInkOnPrimary,
            inkOnAccent: resolvedInkOnAccent ?? baseInkOnAccent
        )
    }

    private func isVisuallySameSRGB(_ lhs: ToneColorValue, _ rhs: ToneColorValue) -> Bool {
        let eps = 0.002
        return abs(lhs.srgbRed - rhs.srgbRed) < eps
            && abs(lhs.srgbGreen - rhs.srgbGreen) < eps
            && abs(lhs.srgbBlue - rhs.srgbBlue) < eps
            && abs(lhs.alpha - rhs.alpha) < eps
    }
}

/// Complete Tone UI v1.3 (`TN-BRAND-111`) adaptive color palette backed by generated `ToneTokens`.
///
/// Storage is heap-boxed inside an immutable `Sendable` reference box so `ToneColorPalette`
/// remains 8 bytes on the stack (eliminating multi-kilobyte per-view SwiftUI environment copies).
public struct ToneColorPalette: Sendable, Hashable {
    private struct Surfaces: Sendable, Hashable {
        var bg: ToneAdaptiveColor
        var canvasBase: ToneAdaptiveColor
        var bgRecessed: ToneAdaptiveColor
        var bgSubtle: ToneAdaptiveColor
        var bgSidebar: ToneAdaptiveColor
        var bgInput: ToneAdaptiveColor
        var bgSurface: ToneAdaptiveColor
        var bgCard: ToneAdaptiveColor
        var bgPopover: ToneAdaptiveColor
        var bgElevated: ToneAdaptiveColor
        var bgStage: ToneAdaptiveColor
        var bgBubble: ToneAdaptiveColor
        var bgHover: ToneAdaptiveColor
        var bgActive: ToneAdaptiveColor
        var bgSelected: ToneAdaptiveColor
        var bgDisabled: ToneAdaptiveColor
        var bgMuted: ToneAdaptiveColor
        var scrim: ToneAdaptiveColor
    }

    private struct Inks: Sendable, Hashable {
        var ink: ToneAdaptiveColor
        var inkSecondary: ToneAdaptiveColor
        var inkMuted: ToneAdaptiveColor
        var inkFaint: ToneAdaptiveColor
        var inkDisabled: ToneAdaptiveColor
    }

    private struct Controls: Sendable, Hashable {
        var primary: ToneAdaptiveColor
        var primaryHover: ToneAdaptiveColor
        var primaryActive: ToneAdaptiveColor
        var inkOnPrimary: ToneAdaptiveColor
        var secondary: ToneAdaptiveColor
        var secondaryHover: ToneAdaptiveColor
        var inkOnSecondary: ToneAdaptiveColor
        var accent: ToneAdaptiveColor
        var accentSolid: ToneAdaptiveColor
        var accentHover: ToneAdaptiveColor
        var accentInk: ToneAdaptiveColor
        var accentSoft: ToneAdaptiveColor
        var accentBorder: ToneAdaptiveColor
        var inkOnAccent: ToneAdaptiveColor
        var border: ToneAdaptiveColor
        var borderSubtle: ToneAdaptiveColor
        var borderControl: ToneAdaptiveColor
        var borderHover: ToneAdaptiveColor
        var borderStrong: ToneAdaptiveColor
        var selectionBg: ToneAdaptiveColor
        var selectionInk: ToneAdaptiveColor
        var controlThumb: ToneAdaptiveColor
        var controlTrack: ToneAdaptiveColor
        var switchTrack: ToneAdaptiveColor
    }

    private struct Semantics: Sendable, Hashable {
        var success: ToneAdaptiveColor
        var successSolid: ToneAdaptiveColor
        var successInk: ToneAdaptiveColor
        var successBorder: ToneAdaptiveColor
        var successSoft: ToneAdaptiveColor
        var inkOnSuccess: ToneAdaptiveColor
        var warning: ToneAdaptiveColor
        var warningSolid: ToneAdaptiveColor
        var warningInk: ToneAdaptiveColor
        var warningBorder: ToneAdaptiveColor
        var warningSoft: ToneAdaptiveColor
        var inkOnWarning: ToneAdaptiveColor
        var danger: ToneAdaptiveColor
        var dangerSolid: ToneAdaptiveColor
        var dangerInk: ToneAdaptiveColor
        var dangerBorder: ToneAdaptiveColor
        var dangerSoft: ToneAdaptiveColor
        var inkOnDanger: ToneAdaptiveColor
        var info: ToneAdaptiveColor
        var infoSolid: ToneAdaptiveColor
        var infoInk: ToneAdaptiveColor
        var infoBorder: ToneAdaptiveColor
        var infoSoft: ToneAdaptiveColor
        var inkOnInfo: ToneAdaptiveColor
        var ai: ToneAdaptiveColor
        var aiSolid: ToneAdaptiveColor
        var aiInk: ToneAdaptiveColor
        var aiBorder: ToneAdaptiveColor
        var aiSoft: ToneAdaptiveColor
        var inkOnAi: ToneAdaptiveColor
        var glassMediaBg: ToneAdaptiveColor
        var glassMediaBorder: ToneAdaptiveColor
    }

    private struct Charts: Sendable, Hashable {
        var chart1: ToneAdaptiveColor
        var chart2: ToneAdaptiveColor
        var chart3: ToneAdaptiveColor
        var chart4: ToneAdaptiveColor
        var chart5: ToneAdaptiveColor
        var chart6: ToneAdaptiveColor
        var chart7: ToneAdaptiveColor
        var chart8: ToneAdaptiveColor
        var chartSeq1: ToneAdaptiveColor
        var chartSeq2: ToneAdaptiveColor
        var chartSeq3: ToneAdaptiveColor
        var chartSeq4: ToneAdaptiveColor
        var chartSeq5: ToneAdaptiveColor
        var chartDivNeg: ToneAdaptiveColor
        var chartDivMid: ToneAdaptiveColor
        var chartDivPos: ToneAdaptiveColor
    }

    private final class Storage: Sendable {
        let surfaces: Surfaces
        let inks: Inks
        let controls: Controls
        let semantics: Semantics
        let charts: Charts

        init(
            surfaces: Surfaces,
            inks: Inks,
            controls: Controls,
            semantics: Semantics,
            charts: Charts
        ) {
            self.surfaces = surfaces
            self.inks = inks
            self.controls = controls
            self.semantics = semantics
            self.charts = charts
        }
    }

    private var storage: Storage

    private init(storage: Storage) {
        self.storage = storage
    }

    private mutating func mutateSurfaces(_ update: (inout Surfaces) -> Void) {
        var next = storage.surfaces
        update(&next)
        storage = Storage(
            surfaces: next,
            inks: storage.inks,
            controls: storage.controls,
            semantics: storage.semantics,
            charts: storage.charts
        )
    }

    private mutating func mutateInks(_ update: (inout Inks) -> Void) {
        var next = storage.inks
        update(&next)
        storage = Storage(
            surfaces: storage.surfaces,
            inks: next,
            controls: storage.controls,
            semantics: storage.semantics,
            charts: storage.charts
        )
    }

    private mutating func mutateControls(_ update: (inout Controls) -> Void) {
        var next = storage.controls
        update(&next)
        storage = Storage(
            surfaces: storage.surfaces,
            inks: storage.inks,
            controls: next,
            semantics: storage.semantics,
            charts: storage.charts
        )
    }

    private mutating func mutateSemantics(_ update: (inout Semantics) -> Void) {
        var next = storage.semantics
        update(&next)
        storage = Storage(
            surfaces: storage.surfaces,
            inks: storage.inks,
            controls: storage.controls,
            semantics: next,
            charts: storage.charts
        )
    }

    private mutating func mutateCharts(_ update: (inout Charts) -> Void) {
        var next = storage.charts
        update(&next)
        storage = Storage(
            surfaces: storage.surfaces,
            inks: storage.inks,
            controls: storage.controls,
            semantics: storage.semantics,
            charts: next
        )
    }

    func applyingBrandOverrides(
        bg: ToneAdaptiveColor,
        canvasBase: ToneAdaptiveColor,
        bgSurface: ToneAdaptiveColor,
        bgCard: ToneAdaptiveColor,
        border: ToneAdaptiveColor,
        inkMuted: ToneAdaptiveColor,
        accent: ToneAdaptiveColor,
        accentSolid: ToneAdaptiveColor,
        accentInk: ToneAdaptiveColor,
        primary: ToneAdaptiveColor,
        inkOnPrimary: ToneAdaptiveColor,
        inkOnAccent: ToneAdaptiveColor
    ) -> ToneColorPalette {
        var nextSurfaces = storage.surfaces
        nextSurfaces.bg = bg
        nextSurfaces.canvasBase = canvasBase
        nextSurfaces.bgSurface = bgSurface
        nextSurfaces.bgCard = bgCard

        var nextInks = storage.inks
        nextInks.inkMuted = inkMuted

        var nextControls = storage.controls
        nextControls.border = border
        nextControls.accent = accent
        nextControls.accentSolid = accentSolid
        nextControls.accentInk = accentInk
        nextControls.primary = primary
        nextControls.inkOnPrimary = inkOnPrimary
        nextControls.inkOnAccent = inkOnAccent

        return ToneColorPalette(
            storage: Storage(
                surfaces: nextSurfaces,
                inks: nextInks,
                controls: nextControls,
                semantics: storage.semantics,
                charts: storage.charts
            )
        )
    }

    public static func == (lhs: ToneColorPalette, rhs: ToneColorPalette) -> Bool {
        if lhs.storage === rhs.storage {
            return true
        }
        return lhs.storage.surfaces == rhs.storage.surfaces
            && lhs.storage.inks == rhs.storage.inks
            && lhs.storage.controls == rhs.storage.controls
            && lhs.storage.semantics == rhs.storage.semantics
            && lhs.storage.charts == rhs.storage.charts
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(storage.surfaces)
        hasher.combine(storage.inks)
        hasher.combine(storage.controls)
        hasher.combine(storage.semantics)
        hasher.combine(storage.charts)
    }

    public var bg: ToneAdaptiveColor {
        get { storage.surfaces.bg }
        set { mutateSurfaces { $0.bg = newValue } }
    }
    public var canvasBase: ToneAdaptiveColor {
        get { storage.surfaces.canvasBase }
        set { mutateSurfaces { $0.canvasBase = newValue } }
    }
    public var bgRecessed: ToneAdaptiveColor {
        get { storage.surfaces.bgRecessed }
        set { mutateSurfaces { $0.bgRecessed = newValue } }
    }
    public var bgSubtle: ToneAdaptiveColor {
        get { storage.surfaces.bgSubtle }
        set { mutateSurfaces { $0.bgSubtle = newValue } }
    }
    public var bgSidebar: ToneAdaptiveColor {
        get { storage.surfaces.bgSidebar }
        set { mutateSurfaces { $0.bgSidebar = newValue } }
    }
    public var bgInput: ToneAdaptiveColor {
        get { storage.surfaces.bgInput }
        set { mutateSurfaces { $0.bgInput = newValue } }
    }
    public var bgSurface: ToneAdaptiveColor {
        get { storage.surfaces.bgSurface }
        set { mutateSurfaces { $0.bgSurface = newValue } }
    }
    public var bgCard: ToneAdaptiveColor {
        get { storage.surfaces.bgCard }
        set { mutateSurfaces { $0.bgCard = newValue } }
    }
    public var bgPopover: ToneAdaptiveColor {
        get { storage.surfaces.bgPopover }
        set { mutateSurfaces { $0.bgPopover = newValue } }
    }
    public var bgElevated: ToneAdaptiveColor {
        get { storage.surfaces.bgElevated }
        set { mutateSurfaces { $0.bgElevated = newValue } }
    }
    public var bgStage: ToneAdaptiveColor {
        get { storage.surfaces.bgStage }
        set { mutateSurfaces { $0.bgStage = newValue } }
    }
    public var bgBubble: ToneAdaptiveColor {
        get { storage.surfaces.bgBubble }
        set { mutateSurfaces { $0.bgBubble = newValue } }
    }
    public var bgHover: ToneAdaptiveColor {
        get { storage.surfaces.bgHover }
        set { mutateSurfaces { $0.bgHover = newValue } }
    }
    public var bgActive: ToneAdaptiveColor {
        get { storage.surfaces.bgActive }
        set { mutateSurfaces { $0.bgActive = newValue } }
    }
    public var bgSelected: ToneAdaptiveColor {
        get { storage.surfaces.bgSelected }
        set { mutateSurfaces { $0.bgSelected = newValue } }
    }
    public var bgDisabled: ToneAdaptiveColor {
        get { storage.surfaces.bgDisabled }
        set { mutateSurfaces { $0.bgDisabled = newValue } }
    }
    public var bgMuted: ToneAdaptiveColor {
        get { storage.surfaces.bgMuted }
        set { mutateSurfaces { $0.bgMuted = newValue } }
    }
    public var scrim: ToneAdaptiveColor {
        get { storage.surfaces.scrim }
        set { mutateSurfaces { $0.scrim = newValue } }
    }

    public var ink: ToneAdaptiveColor {
        get { storage.inks.ink }
        set { mutateInks { $0.ink = newValue } }
    }
    public var inkSecondary: ToneAdaptiveColor {
        get { storage.inks.inkSecondary }
        set { mutateInks { $0.inkSecondary = newValue } }
    }
    public var inkMuted: ToneAdaptiveColor {
        get { storage.inks.inkMuted }
        set { mutateInks { $0.inkMuted = newValue } }
    }
    public var inkFaint: ToneAdaptiveColor {
        get { storage.inks.inkFaint }
        set { mutateInks { $0.inkFaint = newValue } }
    }
    public var inkDisabled: ToneAdaptiveColor {
        get { storage.inks.inkDisabled }
        set { mutateInks { $0.inkDisabled = newValue } }
    }

    public var primary: ToneAdaptiveColor {
        get { storage.controls.primary }
        set { mutateControls { $0.primary = newValue } }
    }
    public var primaryHover: ToneAdaptiveColor {
        get { storage.controls.primaryHover }
        set { mutateControls { $0.primaryHover = newValue } }
    }
    public var primaryActive: ToneAdaptiveColor {
        get { storage.controls.primaryActive }
        set { mutateControls { $0.primaryActive = newValue } }
    }
    public var inkOnPrimary: ToneAdaptiveColor {
        get { storage.controls.inkOnPrimary }
        set { mutateControls { $0.inkOnPrimary = newValue } }
    }

    public var secondary: ToneAdaptiveColor {
        get { storage.controls.secondary }
        set { mutateControls { $0.secondary = newValue } }
    }
    public var secondaryHover: ToneAdaptiveColor {
        get { storage.controls.secondaryHover }
        set { mutateControls { $0.secondaryHover = newValue } }
    }
    public var inkOnSecondary: ToneAdaptiveColor {
        get { storage.controls.inkOnSecondary }
        set { mutateControls { $0.inkOnSecondary = newValue } }
    }

    public var accent: ToneAdaptiveColor {
        get { storage.controls.accent }
        set { mutateControls { $0.accent = newValue } }
    }
    public var accentSolid: ToneAdaptiveColor {
        get { storage.controls.accentSolid }
        set { mutateControls { $0.accentSolid = newValue } }
    }
    public var accentHover: ToneAdaptiveColor {
        get { storage.controls.accentHover }
        set { mutateControls { $0.accentHover = newValue } }
    }
    public var accentInk: ToneAdaptiveColor {
        get { storage.controls.accentInk }
        set { mutateControls { $0.accentInk = newValue } }
    }
    public var accentSoft: ToneAdaptiveColor {
        get { storage.controls.accentSoft }
        set { mutateControls { $0.accentSoft = newValue } }
    }
    public var accentBorder: ToneAdaptiveColor {
        get { storage.controls.accentBorder }
        set { mutateControls { $0.accentBorder = newValue } }
    }
    public var inkOnAccent: ToneAdaptiveColor {
        get { storage.controls.inkOnAccent }
        set { mutateControls { $0.inkOnAccent = newValue } }
    }

    public var border: ToneAdaptiveColor {
        get { storage.controls.border }
        set { mutateControls { $0.border = newValue } }
    }
    public var borderSubtle: ToneAdaptiveColor {
        get { storage.controls.borderSubtle }
        set { mutateControls { $0.borderSubtle = newValue } }
    }
    public var borderControl: ToneAdaptiveColor {
        get { storage.controls.borderControl }
        set { mutateControls { $0.borderControl = newValue } }
    }
    public var borderHover: ToneAdaptiveColor {
        get { storage.controls.borderHover }
        set { mutateControls { $0.borderHover = newValue } }
    }
    public var borderStrong: ToneAdaptiveColor {
        get { storage.controls.borderStrong }
        set { mutateControls { $0.borderStrong = newValue } }
    }

    public var selectionBg: ToneAdaptiveColor {
        get { storage.controls.selectionBg }
        set { mutateControls { $0.selectionBg = newValue } }
    }
    public var selectionInk: ToneAdaptiveColor {
        get { storage.controls.selectionInk }
        set { mutateControls { $0.selectionInk = newValue } }
    }
    public var controlThumb: ToneAdaptiveColor {
        get { storage.controls.controlThumb }
        set { mutateControls { $0.controlThumb = newValue } }
    }
    public var controlTrack: ToneAdaptiveColor {
        get { storage.controls.controlTrack }
        set { mutateControls { $0.controlTrack = newValue } }
    }
    public var switchTrack: ToneAdaptiveColor {
        get { storage.controls.switchTrack }
        set { mutateControls { $0.switchTrack = newValue } }
    }

    public var success: ToneAdaptiveColor {
        get { storage.semantics.success }
        set { mutateSemantics { $0.success = newValue } }
    }
    public var successSolid: ToneAdaptiveColor {
        get { storage.semantics.successSolid }
        set { mutateSemantics { $0.successSolid = newValue } }
    }
    public var successInk: ToneAdaptiveColor {
        get { storage.semantics.successInk }
        set { mutateSemantics { $0.successInk = newValue } }
    }
    public var successBorder: ToneAdaptiveColor {
        get { storage.semantics.successBorder }
        set { mutateSemantics { $0.successBorder = newValue } }
    }
    public var successSoft: ToneAdaptiveColor {
        get { storage.semantics.successSoft }
        set { mutateSemantics { $0.successSoft = newValue } }
    }
    public var inkOnSuccess: ToneAdaptiveColor {
        get { storage.semantics.inkOnSuccess }
        set { mutateSemantics { $0.inkOnSuccess = newValue } }
    }

    public var warning: ToneAdaptiveColor {
        get { storage.semantics.warning }
        set { mutateSemantics { $0.warning = newValue } }
    }
    public var warningSolid: ToneAdaptiveColor {
        get { storage.semantics.warningSolid }
        set { mutateSemantics { $0.warningSolid = newValue } }
    }
    public var warningInk: ToneAdaptiveColor {
        get { storage.semantics.warningInk }
        set { mutateSemantics { $0.warningInk = newValue } }
    }
    public var warningBorder: ToneAdaptiveColor {
        get { storage.semantics.warningBorder }
        set { mutateSemantics { $0.warningBorder = newValue } }
    }
    public var warningSoft: ToneAdaptiveColor {
        get { storage.semantics.warningSoft }
        set { mutateSemantics { $0.warningSoft = newValue } }
    }
    public var inkOnWarning: ToneAdaptiveColor {
        get { storage.semantics.inkOnWarning }
        set { mutateSemantics { $0.inkOnWarning = newValue } }
    }

    public var danger: ToneAdaptiveColor {
        get { storage.semantics.danger }
        set { mutateSemantics { $0.danger = newValue } }
    }
    public var dangerSolid: ToneAdaptiveColor {
        get { storage.semantics.dangerSolid }
        set { mutateSemantics { $0.dangerSolid = newValue } }
    }
    public var dangerInk: ToneAdaptiveColor {
        get { storage.semantics.dangerInk }
        set { mutateSemantics { $0.dangerInk = newValue } }
    }
    public var dangerBorder: ToneAdaptiveColor {
        get { storage.semantics.dangerBorder }
        set { mutateSemantics { $0.dangerBorder = newValue } }
    }
    public var dangerSoft: ToneAdaptiveColor {
        get { storage.semantics.dangerSoft }
        set { mutateSemantics { $0.dangerSoft = newValue } }
    }
    public var inkOnDanger: ToneAdaptiveColor {
        get { storage.semantics.inkOnDanger }
        set { mutateSemantics { $0.inkOnDanger = newValue } }
    }

    public var info: ToneAdaptiveColor {
        get { storage.semantics.info }
        set { mutateSemantics { $0.info = newValue } }
    }
    public var infoSolid: ToneAdaptiveColor {
        get { storage.semantics.infoSolid }
        set { mutateSemantics { $0.infoSolid = newValue } }
    }
    public var infoInk: ToneAdaptiveColor {
        get { storage.semantics.infoInk }
        set { mutateSemantics { $0.infoInk = newValue } }
    }
    public var infoBorder: ToneAdaptiveColor {
        get { storage.semantics.infoBorder }
        set { mutateSemantics { $0.infoBorder = newValue } }
    }
    public var infoSoft: ToneAdaptiveColor {
        get { storage.semantics.infoSoft }
        set { mutateSemantics { $0.infoSoft = newValue } }
    }
    public var inkOnInfo: ToneAdaptiveColor {
        get { storage.semantics.inkOnInfo }
        set { mutateSemantics { $0.inkOnInfo = newValue } }
    }

    public var ai: ToneAdaptiveColor {
        get { storage.semantics.ai }
        set { mutateSemantics { $0.ai = newValue } }
    }
    public var aiSolid: ToneAdaptiveColor {
        get { storage.semantics.aiSolid }
        set { mutateSemantics { $0.aiSolid = newValue } }
    }
    public var aiInk: ToneAdaptiveColor {
        get { storage.semantics.aiInk }
        set { mutateSemantics { $0.aiInk = newValue } }
    }
    public var aiBorder: ToneAdaptiveColor {
        get { storage.semantics.aiBorder }
        set { mutateSemantics { $0.aiBorder = newValue } }
    }
    public var aiSoft: ToneAdaptiveColor {
        get { storage.semantics.aiSoft }
        set { mutateSemantics { $0.aiSoft = newValue } }
    }
    public var inkOnAi: ToneAdaptiveColor {
        get { storage.semantics.inkOnAi }
        set { mutateSemantics { $0.inkOnAi = newValue } }
    }

    public var glassMediaBg: ToneAdaptiveColor {
        get { storage.semantics.glassMediaBg }
        set { mutateSemantics { $0.glassMediaBg = newValue } }
    }
    public var glassMediaBorder: ToneAdaptiveColor {
        get { storage.semantics.glassMediaBorder }
        set { mutateSemantics { $0.glassMediaBorder = newValue } }
    }

    public var chart1: ToneAdaptiveColor {
        get { storage.charts.chart1 }
        set { mutateCharts { $0.chart1 = newValue } }
    }
    public var chart2: ToneAdaptiveColor {
        get { storage.charts.chart2 }
        set { mutateCharts { $0.chart2 = newValue } }
    }
    public var chart3: ToneAdaptiveColor {
        get { storage.charts.chart3 }
        set { mutateCharts { $0.chart3 = newValue } }
    }
    public var chart4: ToneAdaptiveColor {
        get { storage.charts.chart4 }
        set { mutateCharts { $0.chart4 = newValue } }
    }
    public var chart5: ToneAdaptiveColor {
        get { storage.charts.chart5 }
        set { mutateCharts { $0.chart5 = newValue } }
    }
    public var chart6: ToneAdaptiveColor {
        get { storage.charts.chart6 }
        set { mutateCharts { $0.chart6 = newValue } }
    }
    public var chart7: ToneAdaptiveColor {
        get { storage.charts.chart7 }
        set { mutateCharts { $0.chart7 = newValue } }
    }
    public var chart8: ToneAdaptiveColor {
        get { storage.charts.chart8 }
        set { mutateCharts { $0.chart8 = newValue } }
    }
    public var chartSeq1: ToneAdaptiveColor {
        get { storage.charts.chartSeq1 }
        set { mutateCharts { $0.chartSeq1 = newValue } }
    }
    public var chartSeq2: ToneAdaptiveColor {
        get { storage.charts.chartSeq2 }
        set { mutateCharts { $0.chartSeq2 = newValue } }
    }
    public var chartSeq3: ToneAdaptiveColor {
        get { storage.charts.chartSeq3 }
        set { mutateCharts { $0.chartSeq3 = newValue } }
    }
    public var chartSeq4: ToneAdaptiveColor {
        get { storage.charts.chartSeq4 }
        set { mutateCharts { $0.chartSeq4 = newValue } }
    }
    public var chartSeq5: ToneAdaptiveColor {
        get { storage.charts.chartSeq5 }
        set { mutateCharts { $0.chartSeq5 = newValue } }
    }
    public var chartDivNeg: ToneAdaptiveColor {
        get { storage.charts.chartDivNeg }
        set { mutateCharts { $0.chartDivNeg = newValue } }
    }
    public var chartDivMid: ToneAdaptiveColor {
        get { storage.charts.chartDivMid }
        set { mutateCharts { $0.chartDivMid = newValue } }
    }
    public var chartDivPos: ToneAdaptiveColor {
        get { storage.charts.chartDivPos }
        set { mutateCharts { $0.chartDivPos = newValue } }
    }

    public var chartSeries: [ToneAdaptiveColor] {
        [chart1, chart2, chart3, chart4, chart5, chart6, chart7, chart8]
    }

    public var chartSequential: [ToneAdaptiveColor] {
        [chartSeq1, chartSeq2, chartSeq3, chartSeq4, chartSeq5]
    }

    /// Resolves structural border token with automatic step-up when iOS Increase Contrast is enabled.
    public func resolvedBorderToken(
        subtle: Bool = false,
        contrast: ColorSchemeContrast = .standard
    ) -> ToneAdaptiveColor {
        if contrast == .increased {
            return subtle ? border : borderStrong
        }
        return subtle ? borderSubtle : border
    }

    public func borderColor(
        subtle: Bool = false,
        for colorScheme: ColorScheme,
        contrast: ColorSchemeContrast = .standard
    ) -> Color {
        resolvedBorderToken(subtle: subtle, contrast: contrast).color(for: colorScheme)
    }

    public func controlBorderColor(
        hasError: Bool = false,
        for colorScheme: ColorScheme,
        contrast: ColorSchemeContrast = .standard
    ) -> Color {
        if hasError {
            return danger.color(for: colorScheme)
        }
        return (contrast == .increased ? borderStrong : borderControl).color(for: colorScheme)
    }

    public func mutedInkColor(
        for colorScheme: ColorScheme,
        contrast: ColorSchemeContrast = .standard
    ) -> Color {
        (contrast == .increased ? inkSecondary : inkMuted).color(for: colorScheme)
    }

    public static let `default` = ToneColorPalette(
        storage: Storage(
            surfaces: Surfaces(
                bg: ToneTokens.Colors.bg,
                canvasBase: ToneTokens.Colors.canvasBase,
                bgRecessed: ToneTokens.Colors.bgRecessed,
                bgSubtle: ToneTokens.Colors.bgSubtle,
                bgSidebar: ToneTokens.Colors.bgSidebar,
                bgInput: ToneTokens.Colors.bgInput,
                bgSurface: ToneTokens.Colors.bgSurface,
                bgCard: ToneTokens.Colors.bgCard,
                bgPopover: ToneTokens.Colors.bgPopover,
                bgElevated: ToneTokens.Colors.bgElevated,
                bgStage: ToneTokens.Colors.bgStage,
                bgBubble: ToneTokens.Colors.bgBubble,
                bgHover: ToneTokens.Colors.bgHover,
                bgActive: ToneTokens.Colors.bgActive,
                bgSelected: ToneTokens.Colors.bgSelected,
                bgDisabled: ToneTokens.Colors.bgDisabled,
                bgMuted: ToneTokens.Colors.bgMuted,
                scrim: ToneTokens.Colors.scrim
            ),
            inks: Inks(
                ink: ToneTokens.Colors.ink,
                inkSecondary: ToneTokens.Colors.inkSecondary,
                inkMuted: ToneTokens.Colors.inkMuted,
                inkFaint: ToneTokens.Colors.inkFaint,
                inkDisabled: ToneTokens.Colors.inkDisabled
            ),
            controls: Controls(
                primary: ToneTokens.Colors.primary,
                primaryHover: ToneTokens.Colors.primaryHover,
                primaryActive: ToneTokens.Colors.primaryActive,
                inkOnPrimary: ToneTokens.Colors.inkOnPrimary,
                secondary: ToneTokens.Colors.secondary,
                secondaryHover: ToneTokens.Colors.secondaryHover,
                inkOnSecondary: ToneTokens.Colors.inkOnSecondary,
                accent: ToneTokens.Colors.accent,
                accentSolid: ToneTokens.Colors.accentSolid,
                accentHover: ToneTokens.Colors.accentHover,
                accentInk: ToneTokens.Colors.accentInk,
                accentSoft: ToneTokens.Colors.accentSoft,
                accentBorder: ToneTokens.Colors.accentBorder,
                inkOnAccent: ToneTokens.Colors.inkOnAccent,
                border: ToneTokens.Colors.border,
                borderSubtle: ToneTokens.Colors.borderSubtle,
                borderControl: ToneTokens.Colors.borderControl,
                borderHover: ToneTokens.Colors.borderHover,
                borderStrong: ToneTokens.Colors.borderStrong,
                selectionBg: ToneTokens.Colors.selectionBg,
                selectionInk: ToneTokens.Colors.selectionInk,
                controlThumb: ToneTokens.Colors.controlThumb,
                controlTrack: ToneTokens.Colors.controlTrack,
                switchTrack: ToneTokens.Colors.switchTrack
            ),
            semantics: Semantics(
                success: ToneTokens.Colors.success,
                successSolid: ToneTokens.Colors.successSolid,
                successInk: ToneTokens.Colors.successInk,
                successBorder: ToneTokens.Colors.successBorder,
                successSoft: ToneTokens.Colors.successSoft,
                inkOnSuccess: ToneTokens.Colors.inkOnSuccess,
                warning: ToneTokens.Colors.warning,
                warningSolid: ToneTokens.Colors.warningSolid,
                warningInk: ToneTokens.Colors.warningInk,
                warningBorder: ToneTokens.Colors.warningBorder,
                warningSoft: ToneTokens.Colors.warningSoft,
                inkOnWarning: ToneTokens.Colors.inkOnWarning,
                danger: ToneTokens.Colors.danger,
                dangerSolid: ToneTokens.Colors.dangerSolid,
                dangerInk: ToneTokens.Colors.dangerInk,
                dangerBorder: ToneTokens.Colors.dangerBorder,
                dangerSoft: ToneTokens.Colors.dangerSoft,
                inkOnDanger: ToneTokens.Colors.inkOnDanger,
                info: ToneTokens.Colors.info,
                infoSolid: ToneTokens.Colors.infoSolid,
                infoInk: ToneTokens.Colors.infoInk,
                infoBorder: ToneTokens.Colors.infoBorder,
                infoSoft: ToneTokens.Colors.infoSoft,
                inkOnInfo: ToneTokens.Colors.inkOnInfo,
                ai: ToneTokens.Colors.ai,
                aiSolid: ToneTokens.Colors.aiSolid,
                aiInk: ToneTokens.Colors.aiInk,
                aiBorder: ToneTokens.Colors.aiBorder,
                aiSoft: ToneTokens.Colors.aiSoft,
                inkOnAi: ToneTokens.Colors.inkOnAi,
                glassMediaBg: ToneTokens.Colors.glassMediaBg,
                glassMediaBorder: ToneTokens.Colors.glassMediaBorder
            ),
            charts: Charts(
                chart1: ToneTokens.Colors.chart1,
                chart2: ToneTokens.Colors.chart2,
                chart3: ToneTokens.Colors.chart3,
                chart4: ToneTokens.Colors.chart4,
                chart5: ToneTokens.Colors.chart5,
                chart6: ToneTokens.Colors.chart6,
                chart7: ToneTokens.Colors.chart7,
                chart8: ToneTokens.Colors.chart8,
                chartSeq1: ToneTokens.Colors.chartSeq1,
                chartSeq2: ToneTokens.Colors.chartSeq2,
                chartSeq3: ToneTokens.Colors.chartSeq3,
                chartSeq4: ToneTokens.Colors.chartSeq4,
                chartSeq5: ToneTokens.Colors.chartSeq5,
                chartDivNeg: ToneTokens.Colors.chartDivNeg,
                chartDivMid: ToneTokens.Colors.chartDivMid,
                chartDivPos: ToneTokens.Colors.chartDivPos
            )
        )
    )
}

/// Root Tone UI v1.3 theme value injected via SwiftUI `@Environment(\.toneTheme)`.
///
/// Storage is heap-boxed inside an immutable `Sendable` reference box so `ToneTheme`
/// stays 8 bytes on the stack (`MemoryLayout<ToneTheme>.size == 8`) instead of copying
/// 18.4 KB by value through every SwiftUI `@Environment(\.toneTheme)` getter.
public struct ToneTheme: Sendable, Hashable {
    private final class Storage: Sendable {
        let colors: ToneColorPalette
        let brandOverride: ToneBrandOverride?

        init(colors: ToneColorPalette, brandOverride: ToneBrandOverride?) {
            self.colors = colors
            self.brandOverride = brandOverride
        }
    }

    private static let defaultStorage = Storage(colors: .default, brandOverride: nil)

    public static let `default` = ToneTheme(storage: defaultStorage)

    private let storage: Storage

    public var colors: ToneColorPalette { storage.colors }
    public var brandOverride: ToneBrandOverride? { storage.brandOverride }

    private init(storage: Storage) {
        self.storage = storage
    }

    public init(brandOverride: ToneBrandOverride? = nil) {
        if let brandOverride {
            self.storage = Storage(
                colors: brandOverride.applySafely(to: .default),
                brandOverride: brandOverride
            )
        } else {
            self.storage = Self.defaultStorage
        }
    }

    public func applying(_ brandOverride: ToneBrandOverride?) -> ToneTheme {
        ToneTheme(brandOverride: brandOverride)
    }

    public func color(_ token: KeyPath<ToneColorPalette, ToneAdaptiveColor>, for colorScheme: ColorScheme) -> Color {
        storage.colors[keyPath: token].color(for: colorScheme)
    }

    public static func == (lhs: ToneTheme, rhs: ToneTheme) -> Bool {
        if lhs.storage === rhs.storage {
            return true
        }
        return lhs.storage.colors == rhs.storage.colors
            && lhs.storage.brandOverride == rhs.storage.brandOverride
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(storage.colors)
        hasher.combine(storage.brandOverride)
    }
}

extension EnvironmentValues {
    @Entry public var toneTheme: ToneTheme = .default
}

public extension View {
    /// Applies a `ToneTheme` (and optional enterprise `ToneBrandOverride`) to the subtree.
    func toneTheme(_ theme: ToneTheme) -> some View {
        environment(\.toneTheme, theme)
    }
}
