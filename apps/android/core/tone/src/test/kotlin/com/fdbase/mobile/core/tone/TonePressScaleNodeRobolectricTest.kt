package com.fdbase.mobile.core.tone

import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TonePressScaleNodeRobolectricTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun tonePressScaleUsesModifierNodeElementWithoutComposedOverhead() {
        val source = MutableInteractionSource()
        val mod1 = Modifier.tonePressScale(
            interactionSource = source,
            pressedScale = ToneTokens.Motion.PressScale.button,
            enabled = true,
        )
        val mod2 = Modifier.tonePressScale(
            interactionSource = source,
            pressedScale = ToneTokens.Motion.PressScale.button,
            enabled = true,
        )
        val modDifferent = Modifier.tonePressScale(
            interactionSource = source,
            pressedScale = ToneTokens.Motion.PressScale.icon,
            enabled = true,
        )

        assertTrue(mod1 is ModifierNodeElement<*>)
        assertEquals(mod1, mod2)
        assertEquals(mod1.hashCode(), mod2.hashCode())
        assertNotEquals(mod1, modDifferent)
    }

    @Test
    fun tonePressScaleHandlesPressReleaseCancelAndEnabledToggleCleanly() {
        val source = MutableInteractionSource()
        var enabled by mutableStateOf(true)
        var reducedMotion by mutableStateOf(false)

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = reducedMotion) {
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .tonePressScale(
                            interactionSource = source,
                            pressedScale = ToneTokens.Motion.PressScale.icon,
                            enabled = enabled,
                        )
                        .testTag("press_target"),
                )
            }
        }

        composeRule.onNodeWithTag("press_target").assertIsDisplayed()

        // Press and release with motion enabled
        val press = PressInteraction.Press(Offset(10f, 10f))
        source.tryEmit(press)
        composeRule.waitForIdle()
        source.tryEmit(PressInteraction.Release(press))
        composeRule.waitForIdle()

        // Press then disable while pressed -> should release cleanly
        val press2 = PressInteraction.Press(Offset(10f, 10f))
        source.tryEmit(press2)
        composeRule.waitForIdle()
        enabled = false
        composeRule.waitForIdle()
        source.tryEmit(PressInteraction.Cancel(press2))
        composeRule.waitForIdle()

        // Re-enable under reducedMotion = true -> stays mounted & responsive
        reducedMotion = true
        enabled = true
        val press3 = PressInteraction.Press(Offset(10f, 10f))
        source.tryEmit(press3)
        composeRule.waitForIdle()
        source.tryEmit(PressInteraction.Release(press3))
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("press_target").assertIsDisplayed()
    }
}
