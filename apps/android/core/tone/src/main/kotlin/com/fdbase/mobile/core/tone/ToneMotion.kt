package com.fdbase.mobile.core.tone

import android.content.ContentResolver
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.foundation.IndicationNodeFactory
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.DelegatableNode
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.node.invalidateDraw
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Constraints
import com.fdbase.mobile.core.tone.tokens.ToneSpringPreset
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Single-source physics motion wrapper over [ToneTokens.Motion].
 *
 * Automatically degrades every spring to [snap] when [reducedMotion] is enabled
 * (including when system `ANIMATOR_DURATION_SCALE == 0f`).
 */
@Immutable
data class ToneMotion(
    val reducedMotion: Boolean = false,
    val snappy: ToneSpringPreset = ToneTokens.Motion.snappy,
    val pressRelease: ToneSpringPreset = ToneTokens.Motion.pressRelease,
    val fluid: ToneSpringPreset = ToneTokens.Motion.fluid,
    val tactile: ToneSpringPreset = ToneTokens.Motion.tactile,
    val gentle: ToneSpringPreset = ToneTokens.Motion.gentle,
    val pressScaleButton: Float = ToneTokens.Motion.PressScale.button,
    val pressScaleIcon: Float = ToneTokens.Motion.PressScale.icon,
    val pressScaleCard: Float = ToneTokens.Motion.PressScale.card,
) {
    fun <T> snappySpec(): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else snappy.toComposeSpring()

    fun <T> pressReleaseSpec(): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else pressRelease.toComposeSpring()

    fun <T> fluidSpec(): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else fluid.toComposeSpring()

    fun <T> tactileSpec(): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else tactile.toComposeSpring()

    fun <T> gentleSpec(): FiniteAnimationSpec<T> =
        if (reducedMotion) snap() else gentle.toComposeSpring()

    companion object {
        val Default: ToneMotion = ToneMotion(reducedMotion = false)
        val Reduced: ToneMotion = ToneMotion(reducedMotion = true)
    }
}

internal fun readSystemReducedMotion(contentResolver: ContentResolver): Boolean =
    runCatching {
        Settings.Global.getFloat(
            contentResolver,
            Settings.Global.ANIMATOR_DURATION_SCALE,
            1f,
        ) == 0f
    }.getOrDefault(false)

/**
 * Observes `Settings.Global.ANIMATOR_DURATION_SCALE` live via [ContentObserver] and
 * unregisters automatically on [DisposableEffect.onDispose].
 */
@Composable
fun rememberSystemReducedMotion(): Boolean {
    val context = LocalContext.current
    val contentResolver = context.contentResolver
    var reducedMotion by remember(contentResolver) {
        mutableStateOf(readSystemReducedMotion(contentResolver))
    }

    DisposableEffect(contentResolver) {
        val uri = Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reducedMotion = readSystemReducedMotion(contentResolver)
            }
        }
        reducedMotion = readSystemReducedMotion(contentResolver)
        val registered = runCatching {
            if (uri != null) {
                contentResolver.registerContentObserver(uri, false, observer)
                true
            } else {
                false
            }
        }.getOrDefault(false)

        onDispose {
            if (registered) {
                runCatching { contentResolver.unregisterContentObserver(observer) }
            }
        }
    }

    return reducedMotion
}

/**
 * Subtle neutral press overlay replacing Material 3 circular ripples.
 */
object TonePressIndication : IndicationNodeFactory {
    override fun create(interactionSource: InteractionSource): DelegatableNode =
        TonePressIndicationNode(interactionSource)

    override fun equals(other: Any?): Boolean = other === this

    override fun hashCode(): Int = 111_013
}

private class TonePressIndicationNode(
    private val interactionSource: InteractionSource,
) : Modifier.Node(), DrawModifierNode, CompositionLocalConsumerModifierNode {
    private var isPressed: Boolean = false

    override fun onAttach() {
        coroutineScope.launch {
            var pressCount = 0
            interactionSource.interactions.collect { interaction ->
                when (interaction) {
                    is PressInteraction.Press -> pressCount++
                    is PressInteraction.Release, is PressInteraction.Cancel -> {
                        if (pressCount > 0) pressCount--
                    }
                }
                val pressed = pressCount > 0
                if (pressed != isPressed) {
                    isPressed = pressed
                    invalidateDraw()
                }
            }
        }
    }

    override fun ContentDrawScope.draw() {
        drawContent()
        if (isPressed) {
            val colors = currentValueOf(LocalToneColors)
            drawRect(color = colors.bgActive)
        }
    }
}

/**
 * Zero-allocation [Modifier.Node] tactile press scale modifier using Tone UI's single-source
 * `pressRelease` spring (`<= 250ms`), automatically honoring [LocalToneMotion] reduced-motion.
 */
fun Modifier.tonePressScale(
    interactionSource: InteractionSource,
    pressedScale: Float = ToneTokens.Motion.PressScale.button,
    enabled: Boolean = true,
): Modifier = this then TonePressScaleElement(
    interactionSource = interactionSource,
    pressedScale = pressedScale,
    enabled = enabled,
)

private data class TonePressScaleElement(
    val interactionSource: InteractionSource,
    val pressedScale: Float,
    val enabled: Boolean,
) : ModifierNodeElement<TonePressScaleNode>() {
    override fun create(): TonePressScaleNode = TonePressScaleNode(
        interactionSource = interactionSource,
        pressedScale = pressedScale,
        enabled = enabled,
    )

    override fun update(node: TonePressScaleNode) {
        node.update(
            interactionSource = interactionSource,
            pressedScale = pressedScale,
            enabled = enabled,
        )
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "tonePressScale"
        properties["interactionSource"] = interactionSource
        properties["pressedScale"] = pressedScale
        properties["enabled"] = enabled
    }
}

private class TonePressScaleNode(
    private var interactionSource: InteractionSource,
    private var pressedScale: Float,
    private var enabled: Boolean,
) : Modifier.Node(), LayoutModifierNode, CompositionLocalConsumerModifierNode {
    private val scaleAnimatable = Animatable(1f)
    private var isPressed: Boolean = false
    private var collectJob: Job? = null
    private var animateJob: Job? = null

    override fun onAttach() {
        startCollectingInteractions()
    }

    override fun onDetach() {
        collectJob?.cancel()
        collectJob = null
        animateJob?.cancel()
        animateJob = null
        isPressed = false
    }

    fun update(
        interactionSource: InteractionSource,
        pressedScale: Float,
        enabled: Boolean,
    ) {
        val sourceChanged = this.interactionSource != interactionSource
        val paramsChanged = this.pressedScale != pressedScale || this.enabled != enabled
        this.interactionSource = interactionSource
        this.pressedScale = pressedScale
        this.enabled = enabled

        if (sourceChanged) {
            isPressed = false
            if (isAttached) {
                startCollectingInteractions()
                animateToTarget()
            }
        } else if (paramsChanged && isAttached) {
            animateToTarget()
        }
    }

    private fun startCollectingInteractions() {
        collectJob?.cancel()
        collectJob = coroutineScope.launch {
            var pressCount = 0
            interactionSource.interactions.collect { interaction ->
                when (interaction) {
                    is PressInteraction.Press -> pressCount++
                    is PressInteraction.Release, is PressInteraction.Cancel -> {
                        if (pressCount > 0) pressCount--
                    }
                }
                val pressed = pressCount > 0
                if (pressed != isPressed) {
                    isPressed = pressed
                    animateToTarget()
                }
            }
        }
    }

    private fun animateToTarget() {
        if (!isAttached) return
        val motion = currentValueOf(LocalToneMotion)
        val target = if (enabled && isPressed && !motion.reducedMotion) pressedScale else 1f
        animateJob?.cancel()
        animateJob = coroutineScope.launch {
            if (motion.reducedMotion) {
                scaleAnimatable.snapTo(target)
            } else {
                scaleAnimatable.animateTo(
                    targetValue = target,
                    animationSpec = motion.pressReleaseSpec(),
                )
            }
        }
    }

    override fun MeasureScope.measure(
        measurable: Measurable,
        constraints: Constraints,
    ): MeasureResult {
        val placeable = measurable.measure(constraints)
        return layout(placeable.width, placeable.height) {
            placeable.placeWithLayer(0, 0) {
                val scale = scaleAnimatable.value
                scaleX = scale
                scaleY = scale
            }
        }
    }
}
