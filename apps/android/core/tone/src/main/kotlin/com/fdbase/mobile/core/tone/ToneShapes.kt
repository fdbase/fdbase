package com.fdbase.mobile.core.tone

import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Immutable
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Concentric corner math per Tone UI v1.3 (`TN-BRAND-111`):
 * `innerRadius = max(outer - padding, 2.dp)`.
 */
fun concentricRadius(outer: Dp, padding: Dp): Dp {
    val diff = outer - padding
    return if (diff > 2.dp) diff else 2.dp
}

fun concentricShape(
    outer: Dp,
    padding: Dp,
    smoothing: Float = ToneTokens.CORNER_SMOOTHING,
): Shape = ToneSquircleShape(radius = concentricRadius(outer, padding), smoothing = smoothing)

/**
 * Top-only G² continuous superellipse shape for modal bottom sheets and docked drawers.
 */
fun toneTopSquircleShape(
    radius: Dp,
    smoothing: Float = ToneTokens.CORNER_SMOOTHING,
): Shape = ToneSquircleShape(radius = radius, smoothing = smoothing, topOnly = true)

/**
 * True G² continuous superellipse cubic Bézier corner geometry in normalized quadrant space.
 *
 * Corner origin at `(0, 0)`, entering from straight horizontal edge at `P0 = (1, 0)`:
 * - `P1 = (c1x, 0)` where `c1x = (1 + c2x) / 2`
 * - `P2 = (c2x, 0)` where `c2x = 2 * apex` and `c2y = 0`
 * - `P3 = (apex, apex)` at the 45° diagonal of `|1 - u|^p + |1 - v|^p = 1`
 *
 * Because `P0`, `P1`, `P2` lie along `v = 0` with `c2x - 2 * c1x + 1 == 0`:
 * - First derivative `B'(0) = 3 * (c1x - 1, 0)` (exact C¹ tangency to straight edge)
 * - Second derivative `B''(0) = 6 * (c2x - 2 * c1x + 1, c2y) = (0, 0)`
 * - Signed curvature `κ(0) = 0` (zero curvature jump at straight-edge join)
 * - Mirrored half-quadrant meets `P3` with matching tangent and matching curvature (`G²`).
 */
@Immutable
internal data class ToneSquircleGeometry(
    val extentX: Float,
    val extentY: Float,
    val apex: Float,
    val c1x: Float,
    val c2x: Float,
    val c2y: Float,
) {
    /**
     * Second derivative `B''(0)` in normalized quadrant coordinates at the straight-edge join `t = 0`.
     */
    fun secondDerivativeAtJoin(): Pair<Float, Float> {
        val ddx = 6f * (c2x - 2f * c1x + 1f)
        val ddy = 6f * c2y
        return ddx to ddy
    }

    /**
     * Curvature `κ(0)` in normalized quadrant coordinates at the straight-edge join `t = 0`.
     */
    fun curvatureAtJoin(): Float {
        val dx = 3f * (c1x - 1f)
        val (ddx, ddy) = secondDerivativeAtJoin()
        val speed = abs(dx)
        if (speed <= 1e-6f) return 0f
        val cross = abs(dx * ddy - 0f * ddx)
        return cross / (speed * speed * speed)
    }

    /**
     * Curvature `κ(1)` in normalized quadrant coordinates at the 45° apex `t = 1`.
     */
    fun curvatureAtApex(): Float {
        val dx = 3f * (apex - c2x)
        val dy = 3f * (apex - c2y)
        val ddx = 6f * (apex - 2f * c2x + c1x)
        val ddy = 6f * (apex - 2f * c2y)
        val speedSq = dx * dx + dy * dy
        if (speedSq <= 1e-6f) return 0f
        val cross = abs(dx * ddy - dy * ddx)
        return cross / (speedSq * sqrt(speedSq))
    }

    companion object {
        fun compute(
            width: Float,
            height: Float,
            radiusPx: Float,
            smoothing: Float,
            topOnly: Boolean = false,
        ): ToneSquircleGeometry {
            val clampedSmoothing = smoothing.coerceIn(0f, 1f)
            val exponentK = 1.0 + (ToneTokens.SUPERELLIPSE_EXPONENT - 1.0) * (clampedSmoothing / 0.65)
            val lameP = 2.0.pow(exponentK)

            // Exact 45° apex on Lame superellipse |1 - u|^p + |1 - v|^p = 1
            val m = (1.0 - 0.5.pow(1.0 / lameP)).toFloat().coerceIn(0.01f, 0.49f)
            val c2y = 0f
            val c2x = (2f * m).coerceIn(m, 0.99f)
            val c1x = ((1f + c2x) / 2f).coerceIn(c2x, 1f)

            val extentFactor = 1f + clampedSmoothing * 0.28f
            val maxExtentX = width / 2f
            val maxExtentY = if (topOnly) height else height / 2f
            val ex = min(radiusPx * extentFactor, maxExtentX)
            val ey = min(radiusPx * extentFactor, maxExtentY)

            return ToneSquircleGeometry(
                extentX = ex,
                extentY = ey,
                apex = m,
                c1x = c1x,
                c2x = c2x,
                c2y = c2y,
            )
        }
    }
}

private data class SquirclePathCacheKey(
    val widthBits: Int,
    val heightBits: Int,
    val radiusBits: Int,
    val smoothingBits: Int,
    val topOnly: Boolean,
)

internal object ToneSquirclePathCache {
    private const val MAX_ENTRIES = 64

    private val lru = object : LinkedHashMap<SquirclePathCacheKey, Path>(MAX_ENTRIES + 1, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<SquirclePathCacheKey, Path>?): Boolean =
            size > MAX_ENTRIES
    }

    fun getOrPut(
        width: Float,
        height: Float,
        radiusPx: Float,
        smoothing: Float,
        topOnly: Boolean,
        builder: () -> Path,
    ): Path {
        val key = SquirclePathCacheKey(
            widthBits = width.toRawBits(),
            heightBits = height.toRawBits(),
            radiusBits = radiusPx.toRawBits(),
            smoothingBits = smoothing.toRawBits(),
            topOnly = topOnly,
        )
        synchronized(lru) {
            val cached = lru[key]
            if (cached != null) return cached
        }
        val created = builder()
        synchronized(lru) {
            lru[key] = created
        }
        return created
    }

    fun clearForTest() {
        synchronized(lru) {
            lru.clear()
        }
    }

    fun sizeForTest(): Int = synchronized(lru) { lru.size }
}

/**
 * True G² continuous squircle corner shape matching CSS `superellipse(1.75)`
 * (`--tone-corner-smoothing: 0.65`).
 *
 * - Small radii (`<= ToneTokens.Radii.sm` / `6.dp`) and `smoothing <= 0.001f` take the fast
 *   `Outline.Rounded` path per Tone UI v1.3 spec §2.4.
 * - Full G² superellipse `Path` instances are cached by geometry key to avoid repeated allocations
 *   during scroll, press, and sheet animations.
 */
@Immutable
data class ToneSquircleShape(
    val radius: Dp,
    val smoothing: Float = ToneTokens.CORNER_SMOOTHING,
    val topOnly: Boolean = false,
) : Shape {
    override fun createOutline(
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density,
    ): Outline {
        if (size.width <= 0f || size.height <= 0f || radius <= 0.dp) {
            return Outline.Rectangle(Rect(Offset.Zero, size))
        }
        val maxCornerPx = if (topOnly) min(size.width / 2f, size.height) else min(size.width, size.height) / 2f
        val radiusPx = with(density) { radius.toPx() }.coerceAtLeast(0f)
        if (radiusPx <= 0.01f) {
            return Outline.Rectangle(Rect(Offset.Zero, size))
        }
        if (radiusPx >= maxCornerPx) {
            return Outline.Rounded(roundedRectFor(size, maxCornerPx, topOnly))
        }
        val clampedSmoothing = smoothing.coerceIn(0f, 1f)
        if (clampedSmoothing <= 0.001f || radius <= ToneTokens.Radii.sm) {
            return Outline.Rounded(roundedRectFor(size, radiusPx, topOnly))
        }

        val path = ToneSquirclePathCache.getOrPut(
            width = size.width,
            height = size.height,
            radiusPx = radiusPx,
            smoothing = clampedSmoothing,
            topOnly = topOnly,
        ) {
            buildSquirclePath(
                size = size,
                radiusPx = radiusPx,
                clampedSmoothing = clampedSmoothing,
                topOnly = topOnly,
            )
        }
        return Outline.Generic(path)
    }

    private fun roundedRectFor(size: Size, cornerPx: Float, topOnly: Boolean): RoundRect {
        val topCorner = CornerRadius(cornerPx, cornerPx)
        val bottomCorner = if (topOnly) CornerRadius.Zero else topCorner
        return RoundRect(
            left = 0f,
            top = 0f,
            right = size.width,
            bottom = size.height,
            topLeftCornerRadius = topCorner,
            topRightCornerRadius = topCorner,
            bottomRightCornerRadius = bottomCorner,
            bottomLeftCornerRadius = bottomCorner,
        )
    }

    private fun buildSquirclePath(
        size: Size,
        radiusPx: Float,
        clampedSmoothing: Float,
        topOnly: Boolean,
    ): Path {
        val geom = ToneSquircleGeometry.compute(
            width = size.width,
            height = size.height,
            radiusPx = radiusPx,
            smoothing = clampedSmoothing,
            topOnly = topOnly,
        )
        val ex = geom.extentX
        val ey = geom.extentY
        val m = geom.apex
        val c1x = geom.c1x
        val c2x = geom.c2x
        val c2y = geom.c2y

        val w = size.width
        val h = size.height

        return Path().apply {
            // Top edge start (after top-left corner) -> top-right corner
            moveTo(ex, 0f)
            lineTo(w - ex, 0f)

            // Top-right corner: local (u, v) maps to (w - u * ex, v * ey)
            cubicTo(
                w - c1x * ex, 0f,
                w - c2x * ex, c2y * ey,
                w - m * ex, m * ey,
            )
            cubicTo(
                w - c2y * ex, c2x * ey,
                w, c1x * ey,
                w, ey,
            )

            if (topOnly) {
                lineTo(w, h)
                lineTo(0f, h)
            } else {
                // Right edge -> bottom-right corner
                lineTo(w, h - ey)

                // Bottom-right corner: local (u, v) maps to (w - v * ex, h - u * ey)
                cubicTo(
                    w, h - c1x * ey,
                    w - c2y * ex, h - c2x * ey,
                    w - m * ex, h - m * ey,
                )
                cubicTo(
                    w - c2x * ex, h - c2y * ey,
                    w - c1x * ex, h,
                    w - ex, h,
                )

                // Bottom edge -> bottom-left corner
                lineTo(ex, h)

                // Bottom-left corner: local (u, v) maps to (u * ex, h - v * ey)
                cubicTo(
                    c1x * ex, h,
                    c2x * ex, h - c2y * ey,
                    m * ex, h - m * ey,
                )
                cubicTo(
                    c2y * ex, h - c2x * ey,
                    0f, h - c1x * ey,
                    0f, h - ey,
                )
            }

            // Left edge -> top-left corner
            lineTo(0f, ey)

            // Top-left corner: local (u, v) maps to (v * ex, u * ey)
            cubicTo(
                0f, c1x * ey,
                c2y * ex, c2x * ey,
                m * ex, m * ey,
            )
            cubicTo(
                c2x * ex, c2y * ey,
                c1x * ex, 0f,
                ex, 0f,
            )
            close()
        }
    }
}

@Immutable
data class ToneShapes(
    val none: Shape = RectangleShape,
    val sm: Shape = ToneSquircleShape(ToneTokens.Radii.sm),
    val md: Shape = ToneSquircleShape(ToneTokens.Radii.md),
    val lg: Shape = ToneSquircleShape(ToneTokens.Radii.lg),
    val xl: Shape = ToneSquircleShape(ToneTokens.Radii.xl),
    val pill: Shape = CircleShape,
) {
    companion object {
        val Default: ToneShapes = ToneShapes()
    }
}
