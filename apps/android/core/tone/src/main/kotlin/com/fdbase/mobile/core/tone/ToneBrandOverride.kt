package com.fdbase.mobile.core.tone

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import com.fdbase.mobile.core.model.BrandPalette
import com.fdbase.mobile.core.tone.tokens.ToneColorPalette
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

/**
 * WCAG 2.1 contrast and luminance helpers derived purely from [ToneTokens] (zero hardcoded hex literals).
 */
object ToneContrast {
    const val MIN_TEXT_CONTRAST: Double = 4.5
    const val MIN_NON_TEXT_CONTRAST: Double = 3.0

    fun relativeLuminance(color: Color): Double {
        val r = linearizeChannel(color.red.toDouble())
        val g = linearizeChannel(color.green.toDouble())
        val b = linearizeChannel(color.blue.toDouble())
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    fun contrastRatio(foreground: Color, background: Color): Double {
        val effectiveFg = if (foreground.alpha < 1f) {
            compositeOver(foreground, background)
        } else {
            foreground
        }
        val l1 = relativeLuminance(effectiveFg)
        val l2 = relativeLuminance(background)
        val lighter = max(l1, l2)
        val darker = min(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    fun bestInkOn(background: Color): Color {
        val lightInk = ToneTokens.LightColors.inkOnPrimary
        val darkInk = ToneTokens.LightColors.ink
        val lightContrast = contrastRatio(lightInk, background)
        val darkContrast = contrastRatio(darkInk, background)
        return if (lightContrast >= darkContrast) lightInk else darkInk
    }

    private fun linearizeChannel(channel: Double): Double {
        val c = channel.coerceIn(0.0, 1.0)
        return if (c <= 0.04045) {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).pow(2.4)
        }
    }

    private fun compositeOver(fg: Color, bg: Color): Color {
        val a = fg.alpha.coerceIn(0f, 1f)
        val invA = 1f - a
        return Color(
            red = (fg.red * a + bg.red * invA).coerceIn(0f, 1f),
            green = (fg.green * a + bg.green * invA).coerceIn(0f, 1f),
            blue = (fg.blue * a + bg.blue * invA).coerceIn(0f, 1f),
            alpha = 1f,
        )
    }
}

/**
 * Allowlisted CSS color parser matching `server/internal/core/brand/inject.go` and
 * `docs/TONE_UI_MOBILE_SPEC.md` §5.3.
 *
 * Accepts ONLY:
 * - `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`
 * - `rgb(...)`, `rgba(...)`, `hsl(...)`, `hsla(...)`, `oklch(...)`
 */
object ToneColorParser {
    private val HEX_ALLOWLIST_REGEX = Regex("^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
    private val FUNC_ALLOWLIST_REGEX = Regex("^(oklch|rgb|rgba|hsl|hsla)\\([0-9a-zA-Z.,%\\s/+-]{1,64}\\)$")

    fun isAllowlisted(raw: String?): Boolean {
        val trimmed = raw?.trim() ?: return false
        if (trimmed.isEmpty()) return false
        return HEX_ALLOWLIST_REGEX.matches(trimmed) || FUNC_ALLOWLIST_REGEX.matches(trimmed.lowercase())
    }

    fun parseOrNull(raw: String?): Color? {
        val trimmed = raw?.trim() ?: return null
        if (!isAllowlisted(trimmed)) return null

        if (trimmed.startsWith("#")) {
            return parseHex(trimmed)
        }
        val lower = trimmed.lowercase()
        val openIdx = lower.indexOf('(')
        val closeIdx = lower.lastIndexOf(')')
        if (openIdx <= 0 || closeIdx != lower.lastIndex) return null
        val fn = lower.substring(0, openIdx)
        val args = lower.substring(openIdx + 1, closeIdx).trim()

        return when (fn) {
            "rgb", "rgba" -> parseRgb(args)
            "hsl", "hsla" -> parseHsl(args)
            "oklch" -> parseOklch(args)
            else -> null
        }
    }

    private fun parseHex(hex: String): Color? {
        val digits = hex.substring(1)
        return when (digits.length) {
            3 -> {
                val r = expandNibble(digits[0]) ?: return null
                val g = expandNibble(digits[1]) ?: return null
                val b = expandNibble(digits[2]) ?: return null
                Color(red = r, green = g, blue = b, alpha = 1f)
            }

            4 -> {
                val r = expandNibble(digits[0]) ?: return null
                val g = expandNibble(digits[1]) ?: return null
                val b = expandNibble(digits[2]) ?: return null
                val a = expandNibble(digits[3]) ?: return null
                Color(red = r, green = g, blue = b, alpha = a)
            }

            6 -> {
                val r = parseByte(digits.substring(0, 2)) ?: return null
                val g = parseByte(digits.substring(2, 4)) ?: return null
                val b = parseByte(digits.substring(4, 6)) ?: return null
                Color(red = r, green = g, blue = b, alpha = 1f)
            }

            8 -> {
                val r = parseByte(digits.substring(0, 2)) ?: return null
                val g = parseByte(digits.substring(2, 4)) ?: return null
                val b = parseByte(digits.substring(4, 6)) ?: return null
                val a = parseByte(digits.substring(6, 8)) ?: return null
                Color(red = r, green = g, blue = b, alpha = a)
            }

            else -> null
        }
    }

    private fun expandNibble(ch: Char): Float? {
        val v = ch.digitToIntOrNull(16) ?: return null
        return ((v shl 4) or v) / 255f
    }

    private fun parseByte(pair: String): Float? {
        val v = pair.toIntOrNull(16) ?: return null
        return v / 255f
    }

    private fun splitComponentsAndAlpha(args: String): Pair<List<String>, String?>? {
        if (args.contains(',')) {
            if (args.contains('/')) return null
            val parts = args.split(',').map { it.trim() }.filter { it.isNotEmpty() }
            return when (parts.size) {
                3 -> parts to null
                4 -> parts.subList(0, 3) to parts[3]
                else -> null
            }
        }
        val slashParts = args.split('/')
        if (slashParts.size > 2) return null
        val comps = slashParts[0].trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (comps.size != 3) return null
        val alpha = slashParts.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
        if (slashParts.size == 2 && alpha == null) return null
        return comps to alpha
    }

    private fun parseAlpha(token: String?): Float? {
        if (token == null) return 1f
        return if (token.endsWith("%")) {
            val pct = token.dropLast(1).toFloatOrNull() ?: return null
            (pct / 100f).coerceIn(0f, 1f)
        } else {
            val raw = token.toFloatOrNull() ?: return null
            raw.coerceIn(0f, 1f)
        }
    }

    private fun parseRgb(args: String): Color? {
        val (comps, alphaToken) = splitComponentsAndAlpha(args) ?: return null
        val r = parseRgbChannel(comps[0]) ?: return null
        val g = parseRgbChannel(comps[1]) ?: return null
        val b = parseRgbChannel(comps[2]) ?: return null
        val a = parseAlpha(alphaToken) ?: return null
        return Color(red = r, green = g, blue = b, alpha = a)
    }

    private fun parseRgbChannel(token: String): Float? = if (token.endsWith("%")) {
        val pct = token.dropLast(1).toFloatOrNull() ?: return null
        (pct / 100f).coerceIn(0f, 1f)
    } else {
        val v = token.toFloatOrNull() ?: return null
        (v / 255f).coerceIn(0f, 1f)
    }

    private fun parseAngleDegrees(token: String): Double? {
        return when {
            token.endsWith("deg") -> token.dropLast(3).toDoubleOrNull()
            token.endsWith("rad") -> token.dropLast(3).toDoubleOrNull()?.let { it * 180.0 / PI }
            token.endsWith("turn") -> token.dropLast(4).toDoubleOrNull()?.let { it * 360.0 }
            token.endsWith("grad") -> token.dropLast(4).toDoubleOrNull()?.let { it * 0.9 }
            else -> token.toDoubleOrNull()
        }
    }

    private fun parseHsl(args: String): Color? {
        val (comps, alphaToken) = splitComponentsAndAlpha(args) ?: return null
        val hDeg = parseAngleDegrees(comps[0]) ?: return null
        if (!comps[1].endsWith("%") || !comps[2].endsWith("%")) return null
        val s = (comps[1].dropLast(1).toDoubleOrNull() ?: return null).coerceIn(0.0, 100.0) / 100.0
        val l = (comps[2].dropLast(1).toDoubleOrNull() ?: return null).coerceIn(0.0, 100.0) / 100.0
        val a = parseAlpha(alphaToken) ?: return null

        val h = ((hDeg % 360.0) + 360.0) % 360.0
        val c = (1.0 - abs(2.0 * l - 1.0)) * s
        val x = c * (1.0 - abs((h / 60.0) % 2.0 - 1.0))
        val m = l - c / 2.0
        val (rp, gp, bp) = when {
            h < 60.0 -> Triple(c, x, 0.0)
            h < 120.0 -> Triple(x, c, 0.0)
            h < 180.0 -> Triple(0.0, c, x)
            h < 240.0 -> Triple(0.0, x, c)
            h < 300.0 -> Triple(x, 0.0, c)
            else -> Triple(c, 0.0, x)
        }
        return Color(
            red = (rp + m).toFloat().coerceIn(0f, 1f),
            green = (gp + m).toFloat().coerceIn(0f, 1f),
            blue = (bp + m).toFloat().coerceIn(0f, 1f),
            alpha = a,
        )
    }

    private fun parseOklch(args: String): Color? {
        val (comps, alphaToken) = splitComponentsAndAlpha(args) ?: return null
        val l = if (comps[0].endsWith("%")) {
            (comps[0].dropLast(1).toDoubleOrNull() ?: return null) / 100.0
        } else {
            comps[0].toDoubleOrNull() ?: return null
        }
        if (l < 0.0 || l > 1.0) return null

        val c = if (comps[1].endsWith("%")) {
            (comps[1].dropLast(1).toDoubleOrNull() ?: return null) * 0.004
        } else {
            comps[1].toDoubleOrNull() ?: return null
        }
        if (c < 0.0) return null

        val hDeg = parseAngleDegrees(comps[2]) ?: return null
        val a = parseAlpha(alphaToken) ?: return null

        val hRad = hDeg * PI / 180.0
        val okA = c * cos(hRad)
        val okB = c * sin(hRad)

        val lPrime = l + 0.3963377774 * okA + 0.2158037573 * okB
        val mPrime = l - 0.1055613458 * okA - 0.0638541728 * okB
        val sPrime = l - 0.0894841775 * okA - 1.2914855480 * okB

        val lCubed = lPrime * lPrime * lPrime
        val mCubed = mPrime * mPrime * mPrime
        val sCubed = sPrime * sPrime * sPrime

        val linR = +4.0767416621 * lCubed - 3.3077115913 * mCubed + 0.2309699292 * sCubed
        val linG = -1.2684380046 * lCubed + 2.6097574011 * mCubed - 0.3413193965 * sCubed
        val linB = -0.0041960863 * lCubed - 0.7034186147 * mCubed + 1.7076147010 * sCubed

        return Color(
            red = linearToSrgb(linR),
            green = linearToSrgb(linG),
            blue = linearToSrgb(linB),
            alpha = a,
        )
    }

    private fun linearToSrgb(linear: Double): Float {
        val clamped = linear.coerceIn(0.0, 1.0)
        val srgb = if (clamped <= 0.0031308) {
            12.92 * clamped
        } else {
            1.055 * clamped.pow(1.0 / 2.4) - 0.055
        }
        return srgb.toFloat().coerceIn(0f, 1f)
    }
}

/**
 * Runtime enterprise brand / personal skin override (ADR-0005 Species 3: pure declarative JSON).
 *
 * Applies all 10 [BrandPalette] slots with strict CSS allowlist validation and WCAG 2.1 AA
 * contrast circuit breakers, falling back silently to the base Tone UI token whenever an
 * override is invalid or fails contrast thresholds.
 */
@Immutable
data class ToneBrandOverride(
    val palette: BrandPalette,
) {
    fun applySafely(
        base: ToneColorPalette,
        darkTheme: Boolean,
    ): ToneColorPalette {
        val rawCanvas = if (darkTheme) palette.canvasDark else palette.canvasLight
        val rawSurface = if (darkTheme) palette.surfaceDark else palette.surfaceLight
        val rawBorder = if (darkTheme) palette.borderDark else palette.borderLight
        val rawAccent = if (darkTheme) palette.accentColorDark else palette.accentColor
        val rawInkMuted = if (darkTheme) palette.inkMutedDark else palette.inkMutedLight

        val candidateCanvas = ToneColorParser.parseOrNull(rawCanvas)?.takeIf { candidate ->
            candidate.alpha >= 0.99f &&
                ToneContrast.contrastRatio(base.ink, candidate) >= ToneContrast.MIN_TEXT_CONTRAST
        }
        val resolvedBg = candidateCanvas ?: base.bg

        val candidateSurface = ToneColorParser.parseOrNull(rawSurface)?.takeIf { candidate ->
            candidate.alpha >= 0.99f &&
                ToneContrast.contrastRatio(base.ink, candidate) >= ToneContrast.MIN_TEXT_CONTRAST
        }
        val resolvedSurface = candidateSurface ?: base.bgSurface

        val candidateBorder = ToneColorParser.parseOrNull(rawBorder)?.takeIf { candidate ->
            candidate.alpha > 0f &&
                candidate != resolvedBg &&
                candidate != resolvedSurface
        }
        val resolvedBorder = candidateBorder ?: base.border

        val candidateInkMuted = ToneColorParser.parseOrNull(rawInkMuted)?.takeIf { candidate ->
            candidate.alpha > 0f &&
                ToneContrast.contrastRatio(candidate, resolvedBg) >= ToneContrast.MIN_TEXT_CONTRAST &&
                ToneContrast.contrastRatio(candidate, resolvedSurface) >= ToneContrast.MIN_TEXT_CONTRAST
        }
        val resolvedInkMuted = candidateInkMuted ?: base.inkMuted

        val parsedAccent = ToneColorParser.parseOrNull(rawAccent)?.takeIf { candidate ->
            candidate.alpha >= 0.99f &&
                ToneContrast.contrastRatio(candidate, resolvedBg) >= ToneContrast.MIN_NON_TEXT_CONTRAST &&
                ToneContrast.contrastRatio(candidate, resolvedSurface) >= ToneContrast.MIN_NON_TEXT_CONTRAST
        }
        val resolvedAccentPair = parsedAccent?.let { accentColor ->
            val bestInk = ToneContrast.bestInkOn(accentColor)
            val inkContrast = ToneContrast.contrastRatio(bestInk, accentColor)
            if (inkContrast >= ToneContrast.MIN_TEXT_CONTRAST) {
                accentColor to bestInk
            } else {
                null
            }
        }

        val resolvedAccent = resolvedAccentPair?.first
        val resolvedInkOnAccent = resolvedAccentPair?.second
        val resolvedAccentInk = resolvedAccent?.takeIf {
            ToneContrast.contrastRatio(it, resolvedBg) >= ToneContrast.MIN_TEXT_CONTRAST &&
                ToneContrast.contrastRatio(it, resolvedSurface) >= ToneContrast.MIN_TEXT_CONTRAST
        } ?: base.accentInk

        val resolvedAccentSoft = resolvedAccent?.copy(
            alpha = if (darkTheme) 0.16f else 0.12f,
        ) ?: base.accentSoft

        val resolvedPrimaryHover = if (resolvedAccent != null && resolvedInkOnAccent != null) {
            deriveSafeInteractiveStateColor(
                accent = resolvedAccent,
                inkOnAccent = resolvedInkOnAccent,
                darkTheme = darkTheme,
                step = 0.10f,
                preferDarkenOnLight = ToneContrast.relativeLuminance(resolvedAccent) >= 0.25,
            )
        } else {
            base.primaryHover
        }

        val resolvedPrimaryActive = if (resolvedAccent != null && resolvedInkOnAccent != null) {
            deriveSafeInteractiveStateColor(
                accent = resolvedAccent,
                inkOnAccent = resolvedInkOnAccent,
                darkTheme = darkTheme,
                step = 0.16f,
                preferDarkenOnLight = true,
            )
        } else {
            base.primaryActive
        }

        return base.copy(
            bg = resolvedBg,
            canvasBase = resolvedBg,
            bgSurface = resolvedSurface,
            bgCard = candidateSurface ?: base.bgCard,
            border = resolvedBorder,
            inkMuted = resolvedInkMuted,
            accent = resolvedAccent ?: base.accent,
            accentSolid = resolvedAccent ?: base.accentSolid,
            accentSoft = resolvedAccentSoft,
            accentHover = if (resolvedAccent != null) resolvedPrimaryHover else base.accentHover,
            accentInk = resolvedAccentInk,
            primary = resolvedAccent ?: base.primary,
            primaryHover = resolvedPrimaryHover,
            primaryActive = resolvedPrimaryActive,
            inkOnPrimary = resolvedInkOnAccent ?: base.inkOnPrimary,
            inkOnAccent = resolvedInkOnAccent ?: base.inkOnAccent,
        )
    }

    private fun deriveSafeInteractiveStateColor(
        accent: Color,
        inkOnAccent: Color,
        darkTheme: Boolean,
        step: Float,
        preferDarkenOnLight: Boolean,
    ): Color {
        val lightAnchor = ToneTokens.LightColors.bg
        val darkAnchor = ToneTokens.LightColors.ink
        val primaryTarget = if (darkTheme) {
            if (ToneContrast.relativeLuminance(accent) > 0.6) darkAnchor else lightAnchor
        } else {
            if (preferDarkenOnLight) darkAnchor else lightAnchor
        }
        val secondaryTarget = if (primaryTarget == lightAnchor) darkAnchor else lightAnchor

        val firstCandidate = blendColor(accent, primaryTarget, step)
        if (ToneContrast.contrastRatio(inkOnAccent, firstCandidate) >= ToneContrast.MIN_TEXT_CONTRAST) {
            return firstCandidate
        }
        val secondCandidate = blendColor(accent, secondaryTarget, step)
        if (ToneContrast.contrastRatio(inkOnAccent, secondCandidate) >= ToneContrast.MIN_TEXT_CONTRAST) {
            return secondCandidate
        }
        return accent
    }

    private fun blendColor(from: Color, to: Color, fraction: Float): Color {
        val t = fraction.coerceIn(0f, 1f)
        val inv = 1f - t
        return Color(
            red = (from.red * inv + to.red * t).coerceIn(0f, 1f),
            green = (from.green * inv + to.green * t).coerceIn(0f, 1f),
            blue = (from.blue * inv + to.blue * t).coerceIn(0f, 1f),
            alpha = from.alpha,
        )
    }

    companion object {
        fun from(palette: BrandPalette?): ToneBrandOverride? = palette?.let(::ToneBrandOverride)
    }
}
