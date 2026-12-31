// GENERATED FILE — DO NOT HAND-EDIT.
// Source: contracts/tone-tokens.json (Tone UI v1.3.0 / TN-BRAND-111)
// Regenerate with: python3 scripts/generate-tone-tokens.py

import CoreGraphics
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct ToneColorValue: Sendable, Hashable {
    public let hex: String
    public let srgbRed: Double
    public let srgbGreen: Double
    public let srgbBlue: Double
    public let alpha: Double
    public let p3Red: Double?
    public let p3Green: Double?
    public let p3Blue: Double?

    public init(
        hex: String,
        srgbRed: Double,
        srgbGreen: Double,
        srgbBlue: Double,
        alpha: Double = 1.0,
        p3Red: Double? = nil,
        p3Green: Double? = nil,
        p3Blue: Double? = nil
    ) {
        self.hex = hex
        self.srgbRed = srgbRed
        self.srgbGreen = srgbGreen
        self.srgbBlue = srgbBlue
        self.alpha = alpha
        self.p3Red = p3Red
        self.p3Green = p3Green
        self.p3Blue = p3Blue
    }

    public var color: Color {
        if let r = p3Red, let g = p3Green, let b = p3Blue {
            return Color(.displayP3, red: r, green: g, blue: b, opacity: alpha)
        }
        return srgbColor
    }

    public var srgbColor: Color {
        Color(.sRGB, red: srgbRed, green: srgbGreen, blue: srgbBlue, opacity: alpha)
    }
}

public struct ToneAdaptiveColor: Sendable, Hashable {
    public let light: ToneColorValue
    public let dark: ToneColorValue

    public init(light: ToneColorValue, dark: ToneColorValue) {
        self.light = light
        self.dark = dark
    }

    public func value(for colorScheme: ColorScheme) -> ToneColorValue {
        colorScheme == .dark ? dark : light
    }

    public func color(for colorScheme: ColorScheme) -> Color {
        colorScheme == .dark ? dark.color : light.color
    }

    public func color(
        for colorScheme: ColorScheme,
        contrast: ColorSchemeContrast,
        highContrast fallbackHighContrast: ToneAdaptiveColor
    ) -> Color {
        let target = contrast == .increased ? fallbackHighContrast : self
        return target.color(for: colorScheme)
    }

    #if canImport(UIKit)
    public var adaptiveColor: Color {
        adaptiveColor(highContrast: nil)
    }

    public func adaptiveColor(highContrast: ToneAdaptiveColor?) -> Color {
        let lightValue = light
        let darkValue = dark
        let hcLight = highContrast?.light
        let hcDark = highContrast?.dark
        return Color(UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let active: ToneColorValue
            if traits.accessibilityContrast == .high,
               let hc = (isDark ? hcDark : hcLight) {
                active = hc
            } else {
                active = isDark ? darkValue : lightValue
            }
            if traits.displayGamut == .P3,
               let r = active.p3Red,
               let g = active.p3Green,
               let b = active.p3Blue {
                return UIColor(displayP3Red: r, green: g, blue: b, alpha: active.alpha)
            }
            return UIColor(
                red: active.srgbRed,
                green: active.srgbGreen,
                blue: active.srgbBlue,
                alpha: active.alpha
            )
        })
    }
    #endif
}

public struct ToneTypeScaleSpec: Sendable, Hashable {
    public let size: CGFloat
    public let lineHeight: CGFloat
    public let weight: Int
    public let letterSpacingEm: CGFloat

    public init(size: CGFloat, lineHeight: CGFloat, weight: Int, letterSpacingEm: CGFloat) {
        self.size = size
        self.lineHeight = lineHeight
        self.weight = weight
        self.letterSpacingEm = letterSpacingEm
    }
}

public struct ToneElevationSpec: Sendable, Hashable {
    public let lightShadowAlpha: Double
    public let darkShadowAlpha: Double
    public let blurRadius: CGFloat
    public let offsetY: CGFloat

    public init(
        lightShadowAlpha: Double,
        darkShadowAlpha: Double,
        blurRadius: CGFloat,
        offsetY: CGFloat
    ) {
        self.lightShadowAlpha = lightShadowAlpha
        self.darkShadowAlpha = darkShadowAlpha
        self.blurRadius = blurRadius
        self.offsetY = offsetY
    }
}

public struct ToneSpringPreset: Sendable, Hashable {
    public let response: Double
    public let dampingFraction: Double
    public let bounce: Double
    public let stiffness: Double
    public let damping: Double
    public let settleMs: Int

    public init(
        response: Double,
        dampingFraction: Double,
        bounce: Double,
        stiffness: Double,
        damping: Double,
        settleMs: Int
    ) {
        self.response = response
        self.dampingFraction = dampingFraction
        self.bounce = bounce
        self.stiffness = stiffness
        self.damping = damping
        self.settleMs = settleMs
    }

    public var animation: Animation {
        .spring(response: response, dampingFraction: dampingFraction)
    }
}

public enum ToneTokens: Sendable {
    public static let specVersion: String = "1.3.0"
    public static let brandCode: String = "TN-BRAND-111"
    public static let superellipseExponent: CGFloat = 1.75
    public static let cornerSmoothing: CGFloat = 0.65

    public enum NeutralScale: Sendable {
        public static let n0 = ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        public static let n50 = ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        public static let n100 = ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604)
        public static let n150 = ToneColorValue(hex: "#EBEBEE", srgbRed: 0.9216, srgbGreen: 0.9216, srgbBlue: 0.9333, alpha: 1.0, p3Red: 0.9216, p3Green: 0.9216, p3Blue: 0.9323)
        public static let n200 = ToneColorValue(hex: "#E4E4E7", srgbRed: 0.8941, srgbGreen: 0.8941, srgbBlue: 0.9059, alpha: 1.0, p3Red: 0.8941, p3Green: 0.8941, p3Blue: 0.9048)
        public static let n300 = ToneColorValue(hex: "#D4D4D8", srgbRed: 0.8314, srgbGreen: 0.8314, srgbBlue: 0.8471, alpha: 1.0, p3Red: 0.8314, p3Green: 0.8314, p3Blue: 0.8457)
        public static let n400 = ToneColorValue(hex: "#A1A1AA", srgbRed: 0.6314, srgbGreen: 0.6314, srgbBlue: 0.6667, alpha: 1.0, p3Red: 0.6314, p3Green: 0.6314, p3Blue: 0.6636)
        public static let n500 = ToneColorValue(hex: "#71717A", srgbRed: 0.4431, srgbGreen: 0.4431, srgbBlue: 0.4784, alpha: 1.0, p3Red: 0.4431, p3Green: 0.4431, p3Blue: 0.4754)
        public static let n600 = ToneColorValue(hex: "#52525B", srgbRed: 0.3216, srgbGreen: 0.3216, srgbBlue: 0.3569, alpha: 1.0, p3Red: 0.3216, p3Green: 0.3216, p3Blue: 0.3539)
        public static let n700 = ToneColorValue(hex: "#3F3F46", srgbRed: 0.2471, srgbGreen: 0.2471, srgbBlue: 0.2745, alpha: 1.0, p3Red: 0.2471, p3Green: 0.2471, p3Blue: 0.2722)
        public static let n800 = ToneColorValue(hex: "#27272A", srgbRed: 0.1529, srgbGreen: 0.1529, srgbBlue: 0.1647, alpha: 1.0, p3Red: 0.1529, p3Green: 0.1529, p3Blue: 0.1637)
        public static let n850 = ToneColorValue(hex: "#1C1C1F", srgbRed: 0.1098, srgbGreen: 0.1098, srgbBlue: 0.1216, alpha: 1.0, p3Red: 0.1098, p3Green: 0.1098, p3Blue: 0.1206)
        public static let n900 = ToneColorValue(hex: "#141416", srgbRed: 0.0784, srgbGreen: 0.0784, srgbBlue: 0.0863, alpha: 1.0, p3Red: 0.0784, p3Green: 0.0784, p3Blue: 0.0856)
        public static let n950 = ToneColorValue(hex: "#0A0A0B", srgbRed: 0.0392, srgbGreen: 0.0392, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428)
    }

    public enum Colors: Sendable {
        public static let accent = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let accentBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#D4D4D8", srgbRed: 0.8314, srgbGreen: 0.8314, srgbBlue: 0.8471, alpha: 1.0, p3Red: 0.8314, p3Green: 0.8314, p3Blue: 0.8457),
            dark: ToneColorValue(hex: "#FAFAFA33", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 0.2, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let accentHover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#27272A", srgbRed: 0.1529, srgbGreen: 0.1529, srgbBlue: 0.1647, alpha: 1.0, p3Red: 0.1529, p3Green: 0.1529, p3Blue: 0.1637),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let accentInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let accentSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604),
            dark: ToneColorValue(hex: "#FAFAFA1A", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 0.1, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let accentSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let ai = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#5B5BD6", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 1.0, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104),
            dark: ToneColorValue(hex: "#6262D5", srgbRed: 0.3843, srgbGreen: 0.3843, srgbBlue: 0.8353, alpha: 1.0, p3Red: 0.3843, p3Green: 0.3843, p3Blue: 0.8076)
        )
        public static let aiBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#DCDEF9", srgbRed: 0.8627, srgbGreen: 0.8706, srgbBlue: 0.9765, alpha: 1.0, p3Red: 0.8641, p3Green: 0.8703, p3Blue: 0.9675),
            dark: ToneColorValue(hex: "#5B5BD657", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 0.34, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104)
        )
        public static let aiInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#524EC2", srgbRed: 0.3216, srgbGreen: 0.3059, srgbBlue: 0.7608, alpha: 1.0, p3Red: 0.3189, p3Green: 0.3064, p3Blue: 0.7341),
            dark: ToneColorValue(hex: "#B1A9FF", srgbRed: 0.6941, srgbGreen: 0.6627, srgbBlue: 1.0, alpha: 1.0, p3Red: 0.6887, p3Green: 0.6638, p3Blue: 0.9762)
        )
        public static let aiSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4FD", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9922, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9891),
            dark: ToneColorValue(hex: "#5B5BD629", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 0.16, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104)
        )
        public static let aiSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#5B5BD6", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 1.0, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104),
            dark: ToneColorValue(hex: "#5858D2", srgbRed: 0.3451, srgbGreen: 0.3451, srgbBlue: 0.8235, alpha: 1.0, p3Red: 0.3451, p3Green: 0.3451, p3Blue: 0.7951)
        )
        public static let bg = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#0A0A0B", srgbRed: 0.0392, srgbGreen: 0.0392, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428)
        )
        public static let bgActive = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B14", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.08, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF1C", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.11, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let bgBubble = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604),
            dark: ToneColorValue(hex: "#1D1D20", srgbRed: 0.1137, srgbGreen: 0.1137, srgbBlue: 0.1255, alpha: 1.0, p3Red: 0.1137, p3Green: 0.1137, p3Blue: 0.1245)
        )
        public static let bgCard = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#171719", srgbRed: 0.0902, srgbGreen: 0.0902, srgbBlue: 0.098, alpha: 1.0, p3Red: 0.0902, p3Green: 0.0902, p3Blue: 0.0974)
        )
        public static let bgDisabled = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0A", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.04, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF0B", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.045, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let bgElevated = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#222225", srgbRed: 0.1333, srgbGreen: 0.1333, srgbBlue: 0.1451, alpha: 1.0, p3Red: 0.1333, p3Green: 0.1333, p3Blue: 0.1441)
        )
        public static let bgHover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0A", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.04, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF11", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.065, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let bgInput = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#121213", srgbRed: 0.0706, srgbGreen: 0.0706, srgbBlue: 0.0745, alpha: 1.0, p3Red: 0.0706, p3Green: 0.0706, p3Blue: 0.0742)
        )
        public static let bgMuted = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.045, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF13", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.075, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let bgPopover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#1D1D20", srgbRed: 0.1137, srgbGreen: 0.1137, srgbBlue: 0.1255, alpha: 1.0, p3Red: 0.1137, p3Green: 0.1137, p3Blue: 0.1245)
        )
        public static let bgRecessed = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604),
            dark: ToneColorValue(hex: "#0F0F10", srgbRed: 0.0588, srgbGreen: 0.0588, srgbBlue: 0.0627, alpha: 1.0, p3Red: 0.0588, p3Green: 0.0588, p3Blue: 0.0624)
        )
        public static let bgSelected = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0F", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.06, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF1A", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.1, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let bgSidebar = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804),
            dark: ToneColorValue(hex: "#121213", srgbRed: 0.0706, srgbGreen: 0.0706, srgbBlue: 0.0745, alpha: 1.0, p3Red: 0.0706, p3Green: 0.0706, p3Blue: 0.0742)
        )
        public static let bgStage = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604),
            dark: ToneColorValue(hex: "#222225", srgbRed: 0.1333, srgbGreen: 0.1333, srgbBlue: 0.1451, alpha: 1.0, p3Red: 0.1333, p3Green: 0.1333, p3Blue: 0.1441)
        )
        public static let bgSubtle = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804),
            dark: ToneColorValue(hex: "#121213", srgbRed: 0.0706, srgbGreen: 0.0706, srgbBlue: 0.0745, alpha: 1.0, p3Red: 0.0706, p3Green: 0.0706, p3Blue: 0.0742)
        )
        public static let bgSurface = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#171719", srgbRed: 0.0902, srgbGreen: 0.0902, srgbBlue: 0.098, alpha: 1.0, p3Red: 0.0902, p3Green: 0.0902, p3Blue: 0.0974)
        )
        public static let border = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E8E8EB", srgbRed: 0.9098, srgbGreen: 0.9098, srgbBlue: 0.9216, alpha: 1.0, p3Red: 0.9098, p3Green: 0.9098, p3Blue: 0.9205),
            dark: ToneColorValue(hex: "#262629", srgbRed: 0.149, srgbGreen: 0.149, srgbBlue: 0.1608, alpha: 1.0, p3Red: 0.149, p3Green: 0.149, p3Blue: 0.1598)
        )
        public static let borderControl = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#8C8C91", srgbRed: 0.549, srgbGreen: 0.549, srgbBlue: 0.5686, alpha: 1.0, p3Red: 0.549, p3Green: 0.549, p3Blue: 0.5669),
            dark: ToneColorValue(hex: "#6D6D73", srgbRed: 0.4275, srgbGreen: 0.4275, srgbBlue: 0.451, alpha: 1.0, p3Red: 0.4275, p3Green: 0.4275, p3Blue: 0.4489)
        )
        public static let borderHover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#717176", srgbRed: 0.4431, srgbGreen: 0.4431, srgbBlue: 0.4627, alpha: 1.0, p3Red: 0.4431, p3Green: 0.4431, p3Blue: 0.461),
            dark: ToneColorValue(hex: "#86868D", srgbRed: 0.5255, srgbGreen: 0.5255, srgbBlue: 0.5529, alpha: 1.0, p3Red: 0.5255, p3Green: 0.5255, p3Blue: 0.5506)
        )
        public static let borderStrong = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#D4D4D8", srgbRed: 0.8314, srgbGreen: 0.8314, srgbBlue: 0.8471, alpha: 1.0, p3Red: 0.8314, p3Green: 0.8314, p3Blue: 0.8457),
            dark: ToneColorValue(hex: "#3F3F44", srgbRed: 0.2471, srgbGreen: 0.2471, srgbBlue: 0.2667, alpha: 1.0, p3Red: 0.2471, p3Green: 0.2471, p3Blue: 0.265)
        )
        public static let borderSubtle = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0E", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.055, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF0F", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.06, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let canvasBase = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#0A0A0B", srgbRed: 0.0392, srgbGreen: 0.0392, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428)
        )
        public static let chart1 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let chart2 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#52525B", srgbRed: 0.3216, srgbGreen: 0.3216, srgbBlue: 0.3569, alpha: 1.0, p3Red: 0.3216, p3Green: 0.3216, p3Blue: 0.3539),
            dark: ToneColorValue(hex: "#A1A1AA", srgbRed: 0.6314, srgbGreen: 0.6314, srgbBlue: 0.6667, alpha: 1.0, p3Red: 0.6314, p3Green: 0.6314, p3Blue: 0.6636)
        )
        public static let chart3 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#8C8C91", srgbRed: 0.549, srgbGreen: 0.549, srgbBlue: 0.5686, alpha: 1.0, p3Red: 0.549, p3Green: 0.549, p3Blue: 0.5669),
            dark: ToneColorValue(hex: "#71717A", srgbRed: 0.4431, srgbGreen: 0.4431, srgbBlue: 0.4784, alpha: 1.0, p3Red: 0.4431, p3Green: 0.4431, p3Blue: 0.4754)
        )
        public static let chart4 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E54D2E", srgbRed: 0.898, srgbGreen: 0.302, srgbBlue: 0.1804, alpha: 1.0, p3Red: 0.8309, p3Green: 0.3454, p3Blue: 0.2311),
            dark: ToneColorValue(hex: "#E54D2E", srgbRed: 0.898, srgbGreen: 0.302, srgbBlue: 0.1804, alpha: 1.0, p3Red: 0.8309, p3Green: 0.3454, p3Blue: 0.2311)
        )
        public static let chart5 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#29A383", srgbRed: 0.1608, srgbGreen: 0.6392, srgbBlue: 0.5137, alpha: 1.0, p3Red: 0.3195, p3Green: 0.6301, p3Blue: 0.5205),
            dark: ToneColorValue(hex: "#29A383", srgbRed: 0.1608, srgbGreen: 0.6392, srgbBlue: 0.5137, alpha: 1.0, p3Red: 0.3195, p3Green: 0.6301, p3Blue: 0.5205)
        )
        public static let chart6 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFC53D", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 1.0, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492),
            dark: ToneColorValue(hex: "#FFC53D", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 1.0, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492)
        )
        public static let chart7 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#5B5BD6", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 1.0, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104),
            dark: ToneColorValue(hex: "#5B5BD6", srgbRed: 0.3569, srgbGreen: 0.3569, srgbBlue: 0.8392, alpha: 1.0, p3Red: 0.3569, p3Green: 0.3569, p3Blue: 0.8104)
        )
        public static let chart8 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#0090FF", srgbRed: 0.0, srgbGreen: 0.5647, srgbBlue: 1.0, alpha: 1.0, p3Red: 0.2466, p3Green: 0.5561, p3Blue: 0.9689),
            dark: ToneColorValue(hex: "#0090FF", srgbRed: 0.0, srgbGreen: 0.5647, srgbBlue: 1.0, alpha: 1.0, p3Red: 0.2466, p3Green: 0.5561, p3Blue: 0.9689)
        )
        public static let chartDivMid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E4E4E7", srgbRed: 0.8941, srgbGreen: 0.8941, srgbBlue: 0.9059, alpha: 1.0, p3Red: 0.8941, p3Green: 0.8941, p3Blue: 0.9048),
            dark: ToneColorValue(hex: "#27272A", srgbRed: 0.1529, srgbGreen: 0.1529, srgbBlue: 0.1647, alpha: 1.0, p3Red: 0.1529, p3Green: 0.1529, p3Blue: 0.1637)
        )
        public static let chartDivNeg = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E5484D", srgbRed: 0.898, srgbGreen: 0.2824, srgbBlue: 0.302, alpha: 1.0, p3Red: 0.83, p3Green: 0.3294, p3Blue: 0.3239),
            dark: ToneColorValue(hex: "#E5484D", srgbRed: 0.898, srgbGreen: 0.2824, srgbBlue: 0.302, alpha: 1.0, p3Red: 0.83, p3Green: 0.3294, p3Blue: 0.3239)
        )
        public static let chartDivPos = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#29A383", srgbRed: 0.1608, srgbGreen: 0.6392, srgbBlue: 0.5137, alpha: 1.0, p3Red: 0.3195, p3Green: 0.6301, p3Blue: 0.5205),
            dark: ToneColorValue(hex: "#29A383", srgbRed: 0.1608, srgbGreen: 0.6392, srgbBlue: 0.5137, alpha: 1.0, p3Red: 0.3195, p3Green: 0.6301, p3Blue: 0.5205)
        )
        public static let chartSeq1 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FEEBE7", srgbRed: 0.9961, srgbGreen: 0.9216, srgbBlue: 0.9059, alpha: 1.0, p3Red: 0.9834, p3Green: 0.9242, p3Blue: 0.9087),
            dark: ToneColorValue(hex: "#3B1813", srgbRed: 0.2314, srgbGreen: 0.0941, srgbBlue: 0.0745, alpha: 1.0, p3Red: 0.2139, p3Green: 0.1017, p3Blue: 0.0811)
        )
        public static let chartSeq2 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F9C6BC", srgbRed: 0.9765, srgbGreen: 0.7765, srgbBlue: 0.7373, alpha: 1.0, p3Red: 0.945, p3Green: 0.7842, p3Blue: 0.7451),
            dark: ToneColorValue(hex: "#6E2920", srgbRed: 0.4314, srgbGreen: 0.1608, srgbBlue: 0.1255, alpha: 1.0, p3Red: 0.399, p3Green: 0.1778, p3Blue: 0.1401)
        )
        public static let chartSeq3 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#EC8E7B", srgbRed: 0.9255, srgbGreen: 0.5569, srgbBlue: 0.4824, alpha: 1.0, p3Red: 0.8745, p3Green: 0.5743, p3Blue: 0.5002),
            dark: ToneColorValue(hex: "#AC3928", srgbRed: 0.6745, srgbGreen: 0.2235, srgbBlue: 0.1569, alpha: 1.0, p3Red: 0.6234, p3Green: 0.2559, p3Blue: 0.1875)
        )
        public static let chartSeq4 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E54D2E", srgbRed: 0.898, srgbGreen: 0.302, srgbBlue: 0.1804, alpha: 1.0, p3Red: 0.8309, p3Green: 0.3454, p3Blue: 0.2311),
            dark: ToneColorValue(hex: "#E54D2E", srgbRed: 0.898, srgbGreen: 0.302, srgbBlue: 0.1804, alpha: 1.0, p3Red: 0.8309, p3Green: 0.3454, p3Blue: 0.2311)
        )
        public static let chartSeq5 = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#D13415", srgbRed: 0.8196, srgbGreen: 0.2039, srgbBlue: 0.0824, alpha: 1.0, p3Red: 0.7551, p3Green: 0.2585, p3Blue: 0.1526),
            dark: ToneColorValue(hex: "#FF977D", srgbRed: 1.0, srgbGreen: 0.5922, srgbBlue: 0.4902, alpha: 1.0, p3Red: 0.944, p3Green: 0.6117, p3Blue: 0.5129)
        )
        public static let controlThumb = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#27272A", srgbRed: 0.1529, srgbGreen: 0.1529, srgbBlue: 0.1647, alpha: 1.0, p3Red: 0.1529, p3Green: 0.1529, p3Blue: 0.1637)
        )
        public static let controlTrack = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B0E", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.055, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF14", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.08, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let danger = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#CE2D32", srgbRed: 0.8078, srgbGreen: 0.1765, srgbBlue: 0.1961, alpha: 1.0, p3Red: 0.7434, p3Green: 0.2371, p3Blue: 0.2251),
            dark: ToneColorValue(hex: "#CB3C41", srgbRed: 0.7961, srgbGreen: 0.2353, srgbBlue: 0.2549, alpha: 1.0, p3Red: 0.7348, p3Green: 0.2795, p3Blue: 0.2753)
        )
        public static let dangerBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4D1D2", srgbRed: 0.9569, srgbGreen: 0.8196, srgbBlue: 0.8235, alpha: 1.0, p3Red: 0.9344, p3Green: 0.8247, p3Blue: 0.8258),
            dark: ToneColorValue(hex: "#E5484D57", srgbRed: 0.898, srgbGreen: 0.2824, srgbBlue: 0.302, alpha: 0.34, p3Red: 0.83, p3Green: 0.3294, p3Blue: 0.3239)
        )
        public static let dangerInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#BF2328", srgbRed: 0.749, srgbGreen: 0.1373, srgbBlue: 0.1569, alpha: 1.0, p3Red: 0.6883, p3Green: 0.2014, p3Blue: 0.1878),
            dark: ToneColorValue(hex: "#FF9592", srgbRed: 1.0, srgbGreen: 0.5843, srgbBlue: 0.5725, alpha: 1.0, p3Red: 0.9433, p3Green: 0.6044, p3Blue: 0.5843)
        )
        public static let dangerSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FDF1F2", srgbRed: 0.9922, srgbGreen: 0.9451, srgbBlue: 0.949, alpha: 1.0, p3Red: 0.984, p3Green: 0.9467, p3Blue: 0.9495),
            dark: ToneColorValue(hex: "#CF2E3329", srgbRed: 0.8118, srgbGreen: 0.1804, srgbBlue: 0.2, alpha: 0.16, p3Red: 0.7471, p3Green: 0.2404, p3Blue: 0.2287)
        )
        public static let dangerSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#CE2D32", srgbRed: 0.8078, srgbGreen: 0.1765, srgbBlue: 0.1961, alpha: 1.0, p3Red: 0.7434, p3Green: 0.2371, p3Blue: 0.2251),
            dark: ToneColorValue(hex: "#C6292E", srgbRed: 0.7765, srgbGreen: 0.1608, srgbBlue: 0.1804, alpha: 1.0, p3Red: 0.7141, p3Green: 0.2214, p3Blue: 0.2095)
        )
        public static let glassMediaBg = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFFA8", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.66, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#121214AD", srgbRed: 0.0706, srgbGreen: 0.0706, srgbBlue: 0.0784, alpha: 0.68, p3Red: 0.0706, p3Green: 0.0706, p3Blue: 0.0778)
        )
        public static let glassMediaBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B24", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.14, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FFFFFF38", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 0.22, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let info = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#2563A8", srgbRed: 0.1451, srgbGreen: 0.3882, srgbBlue: 0.6588, alpha: 1.0, p3Red: 0.2132, p3Green: 0.383, p3Blue: 0.6389),
            dark: ToneColorValue(hex: "#1273C4", srgbRed: 0.0706, srgbGreen: 0.451, srgbBlue: 0.7686, alpha: 1.0, p3Red: 0.2073, p3Green: 0.4442, p3Blue: 0.7452)
        )
        public static let infoBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#D7E4F2", srgbRed: 0.8431, srgbGreen: 0.8941, srgbBlue: 0.949, alpha: 1.0, p3Red: 0.8525, p3Green: 0.8925, p3Blue: 0.9435),
            dark: ToneColorValue(hex: "#0090FF57", srgbRed: 0.0, srgbGreen: 0.5647, srgbBlue: 1.0, alpha: 0.34, p3Red: 0.2466, p3Green: 0.5561, p3Blue: 0.9689)
        )
        public static let infoInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#1D5796", srgbRed: 0.1137, srgbGreen: 0.3412, srgbBlue: 0.5882, alpha: 1.0, p3Red: 0.1793, p3Green: 0.3364, p3Blue: 0.5701),
            dark: ToneColorValue(hex: "#70B8FF", srgbRed: 0.4392, srgbGreen: 0.7216, srgbBlue: 1.0, alpha: 1.0, p3Red: 0.5046, p3Green: 0.7144, p3Blue: 0.9768)
        )
        public static let infoSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F2F6FB", srgbRed: 0.949, srgbGreen: 0.9647, srgbBlue: 0.9843, alpha: 1.0, p3Red: 0.9518, p3Green: 0.9642, p3Blue: 0.9823),
            dark: ToneColorValue(hex: "#0070CC29", srgbRed: 0.0, srgbGreen: 0.4392, srgbBlue: 0.8, alpha: 0.16, p3Red: 0.1855, p3Green: 0.4323, p3Blue: 0.7745)
        )
        public static let infoSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#006FCA", srgbRed: 0.0, srgbGreen: 0.4353, srgbBlue: 0.7922, alpha: 1.0, p3Red: 0.1836, p3Green: 0.4284, p3Blue: 0.7669),
            dark: ToneColorValue(hex: "#0068C0", srgbRed: 0.0, srgbGreen: 0.4078, srgbBlue: 0.7529, alpha: 1.0, p3Red: 0.1702, p3Green: 0.4014, p3Blue: 0.7287)
        )
        public static let ink = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let inkDisabled = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#A1A1AA", srgbRed: 0.6314, srgbGreen: 0.6314, srgbBlue: 0.6667, alpha: 1.0, p3Red: 0.6314, p3Green: 0.6314, p3Blue: 0.6636),
            dark: ToneColorValue(hex: "#52525B", srgbRed: 0.3216, srgbGreen: 0.3216, srgbBlue: 0.3569, alpha: 1.0, p3Red: 0.3216, p3Green: 0.3216, p3Blue: 0.3539)
        )
        public static let inkFaint = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#64646B", srgbRed: 0.3922, srgbGreen: 0.3922, srgbBlue: 0.4196, alpha: 1.0, p3Red: 0.3922, p3Green: 0.3922, p3Blue: 0.4172),
            dark: ToneColorValue(hex: "#94949B", srgbRed: 0.5804, srgbGreen: 0.5804, srgbBlue: 0.6078, alpha: 1.0, p3Red: 0.5804, p3Green: 0.5804, p3Blue: 0.6055)
        )
        public static let inkMuted = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#505056", srgbRed: 0.3137, srgbGreen: 0.3137, srgbBlue: 0.3373, alpha: 1.0, p3Red: 0.3137, p3Green: 0.3137, p3Blue: 0.3352),
            dark: ToneColorValue(hex: "#B4B4BA", srgbRed: 0.7059, srgbGreen: 0.7059, srgbBlue: 0.7294, alpha: 1.0, p3Red: 0.7059, p3Green: 0.7059, p3Blue: 0.7273)
        )
        public static let inkOnAccent = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#0A0A0B", srgbRed: 0.0392, srgbGreen: 0.0392, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428)
        )
        public static let inkOnAi = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let inkOnDanger = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let inkOnInfo = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let inkOnPrimary = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#0A0A0B", srgbRed: 0.0392, srgbGreen: 0.0392, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428)
        )
        public static let inkOnSecondary = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let inkOnSuccess = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let inkOnWarning = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425)
        )
        public static let inkSecondary = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#323236", srgbRed: 0.1961, srgbGreen: 0.1961, srgbBlue: 0.2118, alpha: 1.0, p3Red: 0.1961, p3Green: 0.1961, p3Blue: 0.2104),
            dark: ToneColorValue(hex: "#D4D4D8", srgbRed: 0.8314, srgbGreen: 0.8314, srgbBlue: 0.8471, alpha: 1.0, p3Red: 0.8314, p3Green: 0.8314, p3Blue: 0.8457)
        )
        public static let primary = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let primaryActive = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#000000", srgbRed: 0.0, srgbGreen: 0.0, srgbBlue: 0.0, alpha: 1.0, p3Red: 0.0, p3Green: 0.0, p3Blue: 0.0),
            dark: ToneColorValue(hex: "#FFFFFF", srgbRed: 1.0, srgbGreen: 1.0, srgbBlue: 1.0, alpha: 1.0, p3Red: 1.0, p3Green: 1.0, p3Blue: 1.0)
        )
        public static let primaryHover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#27272A", srgbRed: 0.1529, srgbGreen: 0.1529, srgbBlue: 0.1647, alpha: 1.0, p3Red: 0.1529, p3Green: 0.1529, p3Blue: 0.1637),
            dark: ToneColorValue(hex: "#E4E4E7", srgbRed: 0.8941, srgbGreen: 0.8941, srgbBlue: 0.9059, alpha: 1.0, p3Red: 0.8941, p3Green: 0.8941, p3Blue: 0.9048)
        )
        public static let scrim = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B3D", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.24, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#00000094", srgbRed: 0.0, srgbGreen: 0.0, srgbBlue: 0.0, alpha: 0.58, p3Red: 0.0, p3Green: 0.0, p3Blue: 0.0)
        )
        public static let secondary = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#F4F4F5", srgbRed: 0.9569, srgbGreen: 0.9569, srgbBlue: 0.9608, alpha: 1.0, p3Red: 0.9569, p3Green: 0.9569, p3Blue: 0.9604),
            dark: ToneColorValue(hex: "#222225", srgbRed: 0.1333, srgbGreen: 0.1333, srgbBlue: 0.1451, alpha: 1.0, p3Red: 0.1333, p3Green: 0.1333, p3Blue: 0.1441)
        )
        public static let secondaryHover = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#E8E8EB", srgbRed: 0.9098, srgbGreen: 0.9098, srgbBlue: 0.9216, alpha: 1.0, p3Red: 0.9098, p3Green: 0.9098, p3Blue: 0.9205),
            dark: ToneColorValue(hex: "#2D2D32", srgbRed: 0.1765, srgbGreen: 0.1765, srgbBlue: 0.1961, alpha: 1.0, p3Red: 0.1765, p3Green: 0.1765, p3Blue: 0.1944)
        )
        public static let selectionBg = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B1F", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 0.12, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA33", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 0.2, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let selectionInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#09090B", srgbRed: 0.0353, srgbGreen: 0.0353, srgbBlue: 0.0431, alpha: 1.0, p3Red: 0.0353, p3Green: 0.0353, p3Blue: 0.0425),
            dark: ToneColorValue(hex: "#FAFAFA", srgbRed: 0.9804, srgbGreen: 0.9804, srgbBlue: 0.9804, alpha: 1.0, p3Red: 0.9804, p3Green: 0.9804, p3Blue: 0.9804)
        )
        public static let success = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#1A7E64", srgbRed: 0.102, srgbGreen: 0.4941, srgbBlue: 0.3922, alpha: 1.0, p3Red: 0.2362, p3Green: 0.4868, p3Blue: 0.3978),
            dark: ToneColorValue(hex: "#237F66", srgbRed: 0.1373, srgbGreen: 0.498, srgbBlue: 0.4, alpha: 1.0, p3Red: 0.2516, p3Green: 0.4909, p3Blue: 0.4053)
        )
        public static let successBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#CDE8DB", srgbRed: 0.8039, srgbGreen: 0.9098, srgbBlue: 0.8588, alpha: 1.0, p3Red: 0.824, p3Green: 0.9065, p3Blue: 0.8618),
            dark: ToneColorValue(hex: "#29A38357", srgbRed: 0.1608, srgbGreen: 0.6392, srgbBlue: 0.5137, alpha: 0.34, p3Red: 0.3195, p3Green: 0.6301, p3Blue: 0.5205)
        )
        public static let successInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#156F57", srgbRed: 0.0824, srgbGreen: 0.4353, srgbBlue: 0.3412, alpha: 1.0, p3Red: 0.2041, p3Green: 0.4288, p3Blue: 0.3465),
            dark: ToneColorValue(hex: "#1FD8A4", srgbRed: 0.1216, srgbGreen: 0.8471, srgbBlue: 0.6431, alpha: 1.0, p3Red: 0.4004, p3Green: 0.8347, p3Blue: 0.6561)
        )
        public static let successSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#EEF8F3", srgbRed: 0.9333, srgbGreen: 0.9725, srgbBlue: 0.9529, alpha: 1.0, p3Red: 0.9405, p3Green: 0.9713, p3Blue: 0.954),
            dark: ToneColorValue(hex: "#1B7F6529", srgbRed: 0.1059, srgbGreen: 0.498, srgbBlue: 0.3961, alpha: 0.16, p3Red: 0.2393, p3Green: 0.4907, p3Blue: 0.4017)
        )
        public static let successSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#1A7E64", srgbRed: 0.102, srgbGreen: 0.4941, srgbBlue: 0.3922, alpha: 1.0, p3Red: 0.2362, p3Green: 0.4868, p3Blue: 0.3978),
            dark: ToneColorValue(hex: "#17785E", srgbRed: 0.0902, srgbGreen: 0.4706, srgbBlue: 0.3686, alpha: 1.0, p3Red: 0.222, p3Green: 0.4636, p3Blue: 0.3745)
        )
        public static let switchTrack = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#89898E", srgbRed: 0.5373, srgbGreen: 0.5373, srgbBlue: 0.5569, alpha: 1.0, p3Red: 0.5373, p3Green: 0.5373, p3Blue: 0.5551),
            dark: ToneColorValue(hex: "#707076", srgbRed: 0.4392, srgbGreen: 0.4392, srgbBlue: 0.4627, alpha: 1.0, p3Red: 0.4392, p3Green: 0.4392, p3Blue: 0.4607)
        )
        public static let warning = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#B87700", srgbRed: 0.7216, srgbGreen: 0.4667, srgbBlue: 0.0, alpha: 1.0, p3Red: 0.685, p3Green: 0.478, p3Blue: 0.1582),
            dark: ToneColorValue(hex: "#FFC53D", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 1.0, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492)
        )
        public static let warningBorder = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#EEDFA4", srgbRed: 0.9333, srgbGreen: 0.8745, srgbBlue: 0.6431, alpha: 1.0, p3Red: 0.9232, p3Green: 0.8765, p3Blue: 0.6697),
            dark: ToneColorValue(hex: "#FFC53D52", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 0.32, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492)
        )
        public static let warningInk = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#8A4F00", srgbRed: 0.5412, srgbGreen: 0.3098, srgbBlue: 0.0, alpha: 1.0, p3Red: 0.5095, p3Green: 0.3209, p3Blue: 0.0999),
            dark: ToneColorValue(hex: "#FFCA16", srgbRed: 1.0, srgbGreen: 0.7922, srgbBlue: 0.0863, alpha: 1.0, p3Red: 0.9673, p3Green: 0.8002, p3Blue: 0.2874)
        )
        public static let warningSoft = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FCF8E3", srgbRed: 0.9882, srgbGreen: 0.9725, srgbBlue: 0.8902, alpha: 1.0, p3Red: 0.9855, p3Green: 0.9731, p3Blue: 0.8983),
            dark: ToneColorValue(hex: "#FFC53D26", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 0.15, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492)
        )
        public static let warningSolid = ToneAdaptiveColor(
            light: ToneColorValue(hex: "#FFC53D", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 1.0, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492),
            dark: ToneColorValue(hex: "#FFC53D", srgbRed: 1.0, srgbGreen: 0.7725, srgbBlue: 0.2392, alpha: 1.0, p3Red: 0.9647, p3Green: 0.7815, p3Blue: 0.3492)
        )
    }

    public enum MediaGlass: Sendable {
        public static let blurRadius: CGFloat = 16.0
        public static let saturateLightPct: CGFloat = 145.0
        public static let saturateDarkPct: CGFloat = 135.0
    }

    public enum Spacing: Sendable {
        public static let space0_5: CGFloat = 2.0
        public static let space1: CGFloat = 4.0
        public static let space1_5: CGFloat = 6.0
        public static let space2: CGFloat = 8.0
        public static let space3: CGFloat = 12.0
        public static let space4: CGFloat = 16.0
        public static let space5: CGFloat = 20.0
        public static let space6: CGFloat = 24.0
        public static let space8: CGFloat = 32.0
        public static let space10: CGFloat = 40.0
        public static let space12: CGFloat = 48.0
        public static let space16: CGFloat = 64.0
        public static let cardPadding: CGFloat = 20.0
        public static let fieldGap: CGFloat = 12.0
        public static let gridGutter: CGFloat = 20.0
        public static let inlineGap: CGFloat = 6.0
        public static let rowPaddingY: CGFloat = 10.0
        public static let sectionGap: CGFloat = 24.0
        public static let stackGap: CGFloat = 12.0
    }

    public enum Radii: Sendable {
        public static let lg: CGFloat = 16.0
        public static let md: CGFloat = 10.0
        public static let none: CGFloat = 0.0
        public static let pill: CGFloat = 9999.0
        public static let sm: CGFloat = 6.0
        public static let xl: CGFloat = 22.0
    }

    public enum TouchTargets: Sendable {
        public static let controlHeightLg: CGFloat = 42.0
        public static let controlHeightMd: CGFloat = 36.0
        public static let controlHeightSm: CGFloat = 32.0
        public static let iconLg: CGFloat = 20.0
        public static let iconMd: CGFloat = 16.0
        public static let iconSm: CGFloat = 14.0
        public static let iconXl: CGFloat = 24.0
        public static let iconXs: CGFloat = 12.0
        public static let iconStrokePtDp: CGFloat = 1.5
        public static let iosMinPt: CGFloat = 44.0
        public static let mobileHeaderHeight: CGFloat = 52.0
        public static let mobileInteractiveMinHeight: CGFloat = 44.0
        public static let mobileTabBarHeight: CGFloat = 56.0
        public static let sheetHandleHeight: CGFloat = 4.0
        public static let sheetHandleWidth: CGFloat = 36.0
    }

    public enum Typography: Sendable {
        public static let size2xl = ToneTypeScaleSpec(size: 25.0, lineHeight: 30.5, weight: 600, letterSpacingEm: -0.018)
        public static let size3xl = ToneTypeScaleSpec(size: 31.0, lineHeight: 35.6, weight: 600, letterSpacingEm: -0.024)
        public static let base = ToneTypeScaleSpec(size: 15.0, lineHeight: 22.5, weight: 400, letterSpacingEm: -0.004)
        public static let caption = ToneTypeScaleSpec(size: 14.0, lineHeight: 20.3, weight: 400, letterSpacingEm: 0.0)
        public static let lg = ToneTypeScaleSpec(size: 17.0, lineHeight: 25.5, weight: 500, letterSpacingEm: -0.004)
        public static let sm = ToneTypeScaleSpec(size: 13.0, lineHeight: 16.9, weight: 500, letterSpacingEm: 0.0)
        public static let xl = ToneTypeScaleSpec(size: 19.0, lineHeight: 24.7, weight: 600, letterSpacingEm: -0.015)
        public static let xlPlus = ToneTypeScaleSpec(size: 21.0, lineHeight: 26.9, weight: 600, letterSpacingEm: -0.015)
        public static let xs = ToneTypeScaleSpec(size: 12.0, lineHeight: 15.6, weight: 500, letterSpacingEm: 0.0)
    }

    public enum Elevation: Sendable {
        public static let card = ToneElevationSpec(lightShadowAlpha: 0.035, darkShadowAlpha: 0.32, blurRadius: 3.0, offsetY: 1.0)
        public static let modal = ToneElevationSpec(lightShadowAlpha: 0.13, darkShadowAlpha: 0.64, blurRadius: 44.0, offsetY: 20.0)
        public static let popover = ToneElevationSpec(lightShadowAlpha: 0.11, darkShadowAlpha: 0.56, blurRadius: 28.0, offsetY: 12.0)
        public static let sm = ToneElevationSpec(lightShadowAlpha: 0.06, darkShadowAlpha: 0.42, blurRadius: 10.0, offsetY: 4.0)

        public enum ZIndex: Sendable {
            public static let base: Double = 0.0
            public static let sticky: Double = 20.0
            public static let header: Double = 30.0
            public static let dock: Double = 40.0
            public static let modal: Double = 50.0
            public static let popover: Double = 60.0
            public static let toast: Double = 70.0
            public static let tooltip: Double = 80.0
        }
    }

    public enum Motion: Sendable {
        public static let fluid = ToneSpringPreset(response: 0.283, dampingFraction: 0.9, bounce: 0.1003, stiffness: 420.0, damping: 34.0, settleMs: 260)
        public static let gentle = ToneSpringPreset(response: 0.351, dampingFraction: 0.95, bounce: 0.0497, stiffness: 320.0, damping: 34.0, settleMs: 370)
        public static let pressRelease = ToneSpringPreset(response: 0.196, dampingFraction: 0.802, bounce: 0.1982, stiffness: 720.0, damping: 36.0, settleMs: 230)
        public static let snappy = ToneSpringPreset(response: 0.261, dampingFraction: 0.878, bounce: 0.1217, stiffness: 520.0, damping: 38.0, settleMs: 240)
        public static let tactile = ToneSpringPreset(response: 0.251, dampingFraction: 0.75, bounce: 0.25, stiffness: 500.0, damping: 30.0, settleMs: 290)

        public enum Contract: Sendable {
            public static let pageEnterMs: CGFloat = 180.0
            public static let pageExitMs: CGFloat = 120.0
            public static let pageTravelPtDp: CGFloat = 14.0
            public static let uiMaxMs: CGFloat = 250.0
        }

        public enum DurationsMs: Sendable {
            public static let control: Int = 160
            public static let instant: Int = 75
            public static let micro: Int = 110
            public static let pageEnter: Int = 180
            public static let pageExit: Int = 120
            public static let panel: Int = 220
            public static let pressIn: Int = 90
            public static let pressOut: Int = 230
            public static let sheet: Int = 300
            public static let surface: Int = 220
        }

        public enum PressScale: Sendable {
            public static let button: CGFloat = 0.98
            public static let card: CGFloat = 0.99
            public static let icon: CGFloat = 0.95
        }
    }
}
