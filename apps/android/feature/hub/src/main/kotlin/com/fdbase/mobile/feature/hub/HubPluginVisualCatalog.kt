package com.fdbase.mobile.feature.hub

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneTheme
import java.util.Locale

enum class HubPluginGlyph {
    CHAT,
    CALENDAR,
    MEETINGS,
    PROJECTS,
    EXAM,
    LEDGER,
    MIC,
    APPROVAL,
    HANDOVER,
    COCKPIT,
    DOCUMENT,
    DATABASE,
    PORTAL,
    MAIL,
    MATRIX,
    CHECKLIST,
    SANDBOX,
    TABLE,
    SLIDES,
    VIDEO,
    WHITEBOARD,
    EXTENSION,
}

data class HubPluginVisualSpec(
    val glyph: HubPluginGlyph,
    val categoryTone: ToneSemanticTone,
)

/**
 * Canonical pure-Compose vector glyph + Tone semantic color mapping covering all 21 official
 * `nav.workspace` plugins (4 `workspace-*` + 17 `ext-*`) aligned with Web `CANONICAL_APP_CATALOG`
 * and iOS `HubViewModel.canonicalPluginVisuals`.
 */
object HubPluginVisualCatalog {
    val canonicalVisuals: Map<String, HubPluginVisualSpec> = mapOf(
        // 4 core workspace-* plugins
        "workspace-hub-chat" to HubPluginVisualSpec(HubPluginGlyph.CHAT, ToneSemanticTone.Ai),
        "workspace-calendar" to HubPluginVisualSpec(HubPluginGlyph.CALENDAR, ToneSemanticTone.Danger),
        "workspace-meetings" to HubPluginVisualSpec(HubPluginGlyph.MEETINGS, ToneSemanticTone.Info),
        "workspace-projects" to HubPluginVisualSpec(HubPluginGlyph.PROJECTS, ToneSemanticTone.Success),
        // 17 official ext-* nav.workspace plugins
        "ext-ai-exam-bench" to HubPluginVisualSpec(HubPluginGlyph.EXAM, ToneSemanticTone.Ai),
        "ext-ai-ledger" to HubPluginVisualSpec(HubPluginGlyph.LEDGER, ToneSemanticTone.Ai),
        "ext-ambient-capture" to HubPluginVisualSpec(HubPluginGlyph.MIC, ToneSemanticTone.Ai),
        "ext-approval-flow" to HubPluginVisualSpec(HubPluginGlyph.APPROVAL, ToneSemanticTone.Warning),
        "ext-atomic-handover" to HubPluginVisualSpec(HubPluginGlyph.HANDOVER, ToneSemanticTone.Warning),
        "ext-ceo-cockpit" to HubPluginVisualSpec(HubPluginGlyph.COCKPIT, ToneSemanticTone.Warning),
        "ext-doc" to HubPluginVisualSpec(HubPluginGlyph.DOCUMENT, ToneSemanticTone.Info),
        "ext-erp-sync" to HubPluginVisualSpec(HubPluginGlyph.DATABASE, ToneSemanticTone.Neutral),
        "ext-external-portal" to HubPluginVisualSpec(HubPluginGlyph.PORTAL, ToneSemanticTone.Info),
        "ext-mail-archive" to HubPluginVisualSpec(HubPluginGlyph.MAIL, ToneSemanticTone.Info),
        "ext-matrix-extractor" to HubPluginVisualSpec(HubPluginGlyph.MATRIX, ToneSemanticTone.Success),
        "ext-pm" to HubPluginVisualSpec(HubPluginGlyph.CHECKLIST, ToneSemanticTone.Success),
        "ext-scenario-sandbox" to HubPluginVisualSpec(HubPluginGlyph.SANDBOX, ToneSemanticTone.Ai),
        "ext-sheet" to HubPluginVisualSpec(HubPluginGlyph.TABLE, ToneSemanticTone.Success),
        "ext-slides" to HubPluginVisualSpec(HubPluginGlyph.SLIDES, ToneSemanticTone.Warning),
        "ext-tencent-meeting" to HubPluginVisualSpec(HubPluginGlyph.VIDEO, ToneSemanticTone.Info),
        "ext-whiteboard" to HubPluginVisualSpec(HubPluginGlyph.WHITEBOARD, ToneSemanticTone.Ai),
    )

    fun resolve(slug: String, iconHint: String? = null): HubPluginVisualSpec {
        val normSlug = slug.trim().lowercase(Locale.ROOT).removePrefix("fdbase.")
        canonicalVisuals[normSlug]?.let { return it }

        val normIcon = iconHint?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when {
            "calendar" in normSlug || "calendar" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.CALENDAR, ToneSemanticTone.Danger)
            "meeting" in normSlug || "video" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.VIDEO, ToneSemanticTone.Info)
            "project" in normSlug || "pm" in normSlug || "kanban" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.CHECKLIST, ToneSemanticTone.Success)
            "chat" in normSlug || "message" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.CHAT, ToneSemanticTone.Ai)
            "approval" in normSlug || "check" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.APPROVAL, ToneSemanticTone.Warning)
            "mail" in normSlug || "mail" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.MAIL, ToneSemanticTone.Info)
            "slide" in normSlug || "presentation" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.SLIDES, ToneSemanticTone.Warning)
            "whiteboard" in normSlug || "board" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.WHITEBOARD, ToneSemanticTone.Ai)
            "doc" in normSlug || "office" in normSlug || "file" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.DOCUMENT, ToneSemanticTone.Info)
            "table" in normSlug || "sheet" in normSlug || "table" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.TABLE, ToneSemanticTone.Success)
            "ai" in normSlug || "sparkle" in normIcon ->
                HubPluginVisualSpec(HubPluginGlyph.EXAM, ToneSemanticTone.Ai)
            else ->
                HubPluginVisualSpec(HubPluginGlyph.EXTENSION, ToneSemanticTone.Neutral)
        }
    }
}

@Composable
internal fun HubPluginIconTile(
    spec: HubPluginVisualSpec,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val (tint, container) = when (spec.categoryTone) {
        ToneSemanticTone.Info -> colors.infoInk to colors.infoSoft
        ToneSemanticTone.Success -> colors.successInk to colors.successSoft
        ToneSemanticTone.Warning -> colors.warningInk to colors.warningSoft
        ToneSemanticTone.Danger -> colors.dangerInk to colors.dangerSoft
        ToneSemanticTone.Ai -> colors.aiInk to colors.aiSoft
        ToneSemanticTone.Neutral -> colors.inkSecondary to colors.bgSubtle
    }

    Box(
        modifier = modifier
            .size(36.dp)
            .clip(ToneTheme.shapes.md)
            .background(container),
        contentAlignment = Alignment.Center,
    ) {
        HubPluginGlyphVector(
            glyph = spec.glyph,
            tint = tint,
            modifier = Modifier.size(20.dp),
        )
    }
}

@Composable
private fun HubPluginGlyphVector(
    glyph: HubPluginGlyph,
    tint: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(
            width = 1.75.dp.toPx(),
            cap = StrokeCap.Round,
            join = StrokeJoin.Round,
        )

        when (glyph) {
            HubPluginGlyph.CHAT -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.12f, h * 0.16f),
                    size = Size(w * 0.76f, h * 0.56f),
                    cornerRadius = CornerRadius(w * 0.18f, w * 0.18f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.30f, h * 0.72f), Offset(w * 0.22f, h * 0.88f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.22f, h * 0.88f), Offset(w * 0.44f, h * 0.72f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.CALENDAR -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.14f, h * 0.22f),
                    size = Size(w * 0.72f, h * 0.64f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.14f, h * 0.44f), Offset(w * 0.86f, h * 0.44f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.34f, h * 0.12f), Offset(w * 0.34f, h * 0.28f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.66f, h * 0.12f), Offset(w * 0.66f, h * 0.28f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.MEETINGS, HubPluginGlyph.VIDEO -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.10f, h * 0.26f),
                    size = Size(w * 0.54f, h * 0.48f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke,
                )
                val lens = Path().apply {
                    moveTo(w * 0.66f, h * 0.42f)
                    lineTo(w * 0.90f, h * 0.30f)
                    lineTo(w * 0.90f, h * 0.70f)
                    lineTo(w * 0.66f, h * 0.58f)
                    close()
                }
                drawPath(lens, color = tint, style = stroke)
            }

            HubPluginGlyph.PROJECTS -> {
                val folder = Path().apply {
                    moveTo(w * 0.12f, h * 0.26f)
                    lineTo(w * 0.42f, h * 0.26f)
                    lineTo(w * 0.50f, h * 0.36f)
                    lineTo(w * 0.88f, h * 0.36f)
                    lineTo(w * 0.88f, h * 0.82f)
                    lineTo(w * 0.12f, h * 0.82f)
                    close()
                }
                drawPath(folder, color = tint, style = stroke)
            }

            HubPluginGlyph.EXAM -> {
                val cap = Path().apply {
                    moveTo(w * 0.50f, h * 0.18f)
                    lineTo(w * 0.90f, h * 0.38f)
                    lineTo(w * 0.50f, h * 0.58f)
                    lineTo(w * 0.10f, h * 0.38f)
                    close()
                }
                drawPath(cap, color = tint, style = stroke)
                drawLine(tint, Offset(w * 0.26f, h * 0.48f), Offset(w * 0.26f, h * 0.74f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.26f, h * 0.74f), Offset(w * 0.74f, h * 0.74f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.74f, h * 0.48f), Offset(w * 0.74f, h * 0.74f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.LEDGER -> {
                drawLine(tint, Offset(w * 0.16f, h * 0.82f), Offset(w * 0.86f, h * 0.82f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.26f, h * 0.82f), Offset(w * 0.26f, h * 0.52f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.50f, h * 0.82f), Offset(w * 0.50f, h * 0.26f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.74f, h * 0.82f), Offset(w * 0.74f, h * 0.40f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.MIC -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.36f, h * 0.14f),
                    size = Size(w * 0.28f, h * 0.44f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = stroke,
                )
                drawArc(
                    color = tint,
                    startAngle = 0f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(w * 0.22f, h * 0.34f),
                    size = Size(w * 0.56f, h * 0.38f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.50f, h * 0.72f), Offset(w * 0.50f, h * 0.88f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.APPROVAL -> {
                drawCircle(color = tint, radius = w * 0.36f, center = Offset(w * 0.50f, h * 0.50f), style = stroke)
                drawLine(tint, Offset(w * 0.34f, h * 0.50f), Offset(w * 0.46f, h * 0.62f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.46f, h * 0.62f), Offset(w * 0.68f, h * 0.38f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.HANDOVER -> {
                drawLine(tint, Offset(w * 0.20f, h * 0.36f), Offset(w * 0.80f, h * 0.36f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.66f, h * 0.22f), Offset(w * 0.80f, h * 0.36f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.66f, h * 0.50f), Offset(w * 0.80f, h * 0.36f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.80f, h * 0.66f), Offset(w * 0.20f, h * 0.66f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.34f, h * 0.52f), Offset(w * 0.20f, h * 0.66f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.34f, h * 0.80f), Offset(w * 0.20f, h * 0.66f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.COCKPIT -> {
                drawArc(
                    color = tint,
                    startAngle = 160f,
                    sweepAngle = 220f,
                    useCenter = false,
                    topLeft = Offset(w * 0.14f, h * 0.20f),
                    size = Size(w * 0.72f, h * 0.72f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.50f, h * 0.60f), Offset(w * 0.68f, h * 0.38f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.DOCUMENT -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.20f, h * 0.12f),
                    size = Size(w * 0.60f, h * 0.76f),
                    cornerRadius = CornerRadius(w * 0.10f, w * 0.10f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.34f, h * 0.38f), Offset(w * 0.66f, h * 0.38f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.34f, h * 0.56f), Offset(w * 0.66f, h * 0.56f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.34f, h * 0.72f), Offset(w * 0.52f, h * 0.72f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.DATABASE -> {
                drawOval(color = tint, topLeft = Offset(w * 0.18f, h * 0.16f), size = Size(w * 0.64f, h * 0.22f), style = stroke)
                drawLine(tint, Offset(w * 0.18f, h * 0.27f), Offset(w * 0.18f, h * 0.74f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.82f, h * 0.27f), Offset(w * 0.82f, h * 0.74f), stroke.width, StrokeCap.Round)
                drawArc(
                    color = tint,
                    startAngle = 0f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(w * 0.18f, h * 0.62f),
                    size = Size(w * 0.64f, h * 0.22f),
                    style = stroke,
                )
            }

            HubPluginGlyph.PORTAL -> {
                drawCircle(color = tint, radius = w * 0.36f, center = Offset(w * 0.50f, h * 0.50f), style = stroke)
                drawLine(tint, Offset(w * 0.14f, h * 0.50f), Offset(w * 0.86f, h * 0.50f), stroke.width, StrokeCap.Round)
                drawOval(color = tint, topLeft = Offset(w * 0.32f, h * 0.14f), size = Size(w * 0.36f, h * 0.72f), style = stroke)
            }

            HubPluginGlyph.MAIL -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.12f, h * 0.22f),
                    size = Size(w * 0.76f, h * 0.56f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.16f, h * 0.28f), Offset(w * 0.50f, h * 0.54f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.84f, h * 0.28f), Offset(w * 0.50f, h * 0.54f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.MATRIX, HubPluginGlyph.TABLE -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.14f, h * 0.42f), Offset(w * 0.86f, h * 0.42f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.14f, h * 0.64f), Offset(w * 0.86f, h * 0.64f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.44f, h * 0.16f), Offset(w * 0.44f, h * 0.84f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.CHECKLIST -> {
                drawLine(tint, Offset(w * 0.18f, h * 0.30f), Offset(w * 0.28f, h * 0.38f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.42f, h * 0.34f), Offset(w * 0.84f, h * 0.34f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.18f, h * 0.56f), Offset(w * 0.28f, h * 0.64f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.42f, h * 0.60f), Offset(w * 0.84f, h * 0.60f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.42f, h * 0.80f), Offset(w * 0.70f, h * 0.80f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.SANDBOX -> {
                drawLine(tint, Offset(w * 0.16f, h * 0.30f), Offset(w * 0.84f, h * 0.30f), stroke.width, StrokeCap.Round)
                drawCircle(color = tint, radius = w * 0.08f, center = Offset(w * 0.36f, h * 0.30f))
                drawLine(tint, Offset(w * 0.16f, h * 0.54f), Offset(w * 0.84f, h * 0.54f), stroke.width, StrokeCap.Round)
                drawCircle(color = tint, radius = w * 0.08f, center = Offset(w * 0.66f, h * 0.54f))
                drawLine(tint, Offset(w * 0.16f, h * 0.78f), Offset(w * 0.84f, h * 0.78f), stroke.width, StrokeCap.Round)
                drawCircle(color = tint, radius = w * 0.08f, center = Offset(w * 0.44f, h * 0.78f))
            }

            HubPluginGlyph.SLIDES -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.12f, h * 0.18f),
                    size = Size(w * 0.76f, h * 0.50f),
                    cornerRadius = CornerRadius(w * 0.10f, w * 0.10f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.50f, h * 0.68f), Offset(w * 0.50f, h * 0.84f), stroke.width, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.32f, h * 0.84f), Offset(w * 0.68f, h * 0.84f), stroke.width, StrokeCap.Round)
            }

            HubPluginGlyph.WHITEBOARD -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke,
                )
                val curve = Path().apply {
                    moveTo(w * 0.28f, h * 0.62f)
                    quadraticTo(w * 0.44f, h * 0.30f, w * 0.56f, h * 0.54f)
                    quadraticTo(w * 0.64f, h * 0.70f, w * 0.74f, h * 0.38f)
                }
                drawPath(curve, color = tint, style = stroke)
            }

            HubPluginGlyph.EXTENSION -> {
                val gap = w * 0.12f
                val cell = (w - gap * 3f) / 2f
                val r = CornerRadius(cell * 0.28f, cell * 0.28f)
                drawRoundRect(tint, Offset(gap, gap), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(gap * 2f + cell, gap), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(gap, gap * 2f + cell), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(gap * 2f + cell, gap * 2f + cell), Size(cell, cell), r, style = stroke)
            }
        }
    }
}
