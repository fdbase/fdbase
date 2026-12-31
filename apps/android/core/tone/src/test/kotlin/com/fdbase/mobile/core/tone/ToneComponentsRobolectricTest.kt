package com.fdbase.mobile.core.tone

import android.provider.Settings
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ToneComponentsRobolectricTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun toneCheckboxAndSwitchExposeToggleableSemanticsAndToggleOnClick() {
        var checkedBox by mutableStateOf(false)
        var checkedSwitch by mutableStateOf(false)

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column {
                    ToneCheckbox(
                        checked = checkedBox,
                        onCheckedChange = { checkedBox = it },
                        label = "加急排产",
                    )
                    ToneSwitch(
                        checked = checkedSwitch,
                        onCheckedChange = { checkedSwitch = it },
                        label = "自动同步",
                    )
                }
            }
        }

        val checkboxNode = composeRule.onNodeWithText("加急排产")
        checkboxNode.assertIsToggleable()
        checkboxNode.assertIsOff()
        checkboxNode.performClick()
        composeRule.waitForIdle()
        assertTrue(checkedBox)
        checkboxNode.assertIsOn()

        val switchNode = composeRule.onNodeWithText("自动同步")
        switchNode.assertIsToggleable()
        switchNode.assertIsOff()
        switchNode.performClick()
        composeRule.waitForIdle()
        assertTrue(checkedSwitch)
        switchNode.assertIsOn()
    }

    @Test
    fun toneTextFieldWiresLabelAndErrorSemanticsAndChineseDisclosureState() {
        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column {
                    ToneTextField(
                        value = "",
                        onValueChange = {},
                        label = "订单号",
                        errorText = "请填写订单号",
                    )
                    ToneL2Disclosure(title = "技术详情") {
                        ToneText(text = "内部明细内容")
                    }
                }
            }
        }

        composeRule.onNodeWithContentDescription("订单号")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Error, "请填写订单号"))

        val disclosureHeader = composeRule.onNodeWithText("技术详情")
        disclosureHeader.assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "已折叠"),
        )
        disclosureHeader.performClick()
        composeRule.waitForIdle()
        disclosureHeader.assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "已展开"),
        )
        composeRule.onNodeWithText("内部明细内容").assertIsDisplayed()
    }

    @Test
    fun toneToastSupportsUndoActionAndDangerOutlineButtonInvokesCallback() {
        var undoClicked = 0
        var dismissClicked = 0
        var rejectClicked = 0

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column {
                    ToneButton(
                        label = "拒绝申请",
                        onClick = { rejectClicked += 1 },
                        variant = ToneButtonVariant.DangerOutline,
                    )
                    ToneToast(
                        visible = true,
                        message = "已归档 1 项记录",
                        actionLabel = "撤销",
                        onAction = { undoClicked += 1 },
                        onDismiss = { dismissClicked += 1 },
                        durationMillis = 0L,
                    )
                }
            }
        }

        composeRule.onNodeWithText("拒绝申请").performClick()
        assertEquals(1, rejectClicked)

        composeRule.onNodeWithText("已归档 1 项记录").assertIsDisplayed()
        composeRule.onNodeWithText("撤销").performClick()
        assertEquals(1, undoClicked)
        assertEquals(1, dismissClicked)
    }

    @Test
    fun toneBottomSheetEntersAndExitsCleanlyAndElevatedLightCardRenders() {
        var sheetVisible by mutableStateOf(true)
        var dismissCount = 0

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                Column {
                    ToneCard(elevated = false) {
                        ToneText(text = "平面卡片")
                    }
                    ToneCard(elevated = true) {
                        ToneText(text = "海拔卡片")
                    }
                    ToneBottomSheet(
                        visible = sheetVisible,
                        onDismissRequest = {
                            dismissCount += 1
                            sheetVisible = false
                        },
                        title = "操作选项",
                    ) {
                        ToneText(text = "底部面板内容")
                    }
                }
            }
        }

        composeRule.onNodeWithText("平面卡片").assertIsDisplayed()
        composeRule.onNodeWithText("海拔卡片").assertIsDisplayed()
        composeRule.onNodeWithText("操作选项").assertIsDisplayed()
        composeRule.onNodeWithText("底部面板内容").assertIsDisplayed()

        composeRule.onNodeWithContentDescription("关闭面板手柄").performClick()
        composeRule.waitForIdle()
        assertEquals(1, dismissCount)
        assertFalse(sheetVisible)
    }

    @Test
    fun rememberSystemReducedMotionReactsToAnimatorDurationScaleChanges() {
        val context = RuntimeEnvironment.getApplication()
        val resolver = context.contentResolver
        Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)

        var observedReduced = false
        composeRule.setContent {
            observedReduced = rememberSystemReducedMotion()
        }
        composeRule.waitForIdle()
        assertFalse(observedReduced)

        Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        resolver.notifyChange(Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), null)
        composeRule.waitForIdle()
        assertTrue(observedReduced)
    }

    @Test
    fun toneSquircleShapeCachesGenericPathAndSupportsTopOnlySuperellipse() {
        val density = Density(density = 2f, fontScale = 1f)
        val box = Size(width = 200f, height = 100f)

        val mdOutline = ToneSquircleShape(ToneTokens.Radii.md).createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(mdOutline is Outline.Generic)

        ToneSquirclePathCache.clearForTest()
        val cached1 = ToneSquircleShape(ToneTokens.Radii.lg).createOutline(box, LayoutDirection.Ltr, density) as Outline.Generic
        val cached2 = ToneSquircleShape(ToneTokens.Radii.lg).createOutline(box, LayoutDirection.Ltr, density) as Outline.Generic
        assertTrue(cached1.path === cached2.path)
        assertEquals(1, ToneSquirclePathCache.sizeForTest())

        val topOnly = toneTopSquircleShape(ToneTokens.Radii.xl).createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(topOnly is Outline.Generic)

        val topOnlyFastPath = toneTopSquircleShape(ToneTokens.Radii.sm).createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(topOnlyFastPath is Outline.Rounded)
    }

    @Test
    fun toneNavigationRailRendersVerticalDestinationsBadgesAndSelectedSemantics() {
        var selectedIdx by mutableStateOf(0)
        val items = listOf(
            ToneBottomBarItem(id = "hub", label = "指挥中心"),
            ToneBottomBarItem(id = "approvals", label = "审批", badgeCount = 3),
            ToneBottomBarItem(id = "settings", label = "设置"),
        )

        composeRule.setContent {
            ToneTheme(themeMode = ThemeMode.LIGHT, reducedMotion = true) {
                ToneNavigationRail(
                    items = items,
                    selectedIndex = selectedIdx,
                    onSelect = { selectedIdx = it },
                )
            }
        }

        composeRule.onNodeWithText("指挥中心")
            .assertIsDisplayed()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, true))
        composeRule.onNodeWithText("审批")
            .assertIsDisplayed()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
        composeRule.onNodeWithText("3").assertIsDisplayed()

        composeRule.onNodeWithText("审批").performClick()
        composeRule.waitForIdle()
        assertEquals(1, selectedIdx)
        composeRule.onNodeWithText("审批")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, true))
    }
}
