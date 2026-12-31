package com.fdbase.mobile.core.tone

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.fdbase.mobile.core.model.ThemeMode
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h1200dp-xxhdpi")
class TonePrimitivesRoborazziTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val crossPlatformOptions = RoborazziOptions(
        compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.03f),
    )

    @Test
    fun tonePrimitivesLight() {
        capturePrimitives(
            themeMode = ThemeMode.LIGHT,
            fontScale = 1.0f,
            fileName = "tone_primitives_light.png",
        )
    }

    @Test
    fun tonePrimitivesDark() {
        capturePrimitives(
            themeMode = ThemeMode.DARK,
            fontScale = 1.0f,
            fileName = "tone_primitives_dark.png",
        )
    }

    @Test
    fun tonePrimitivesFontScale150() {
        capturePrimitives(
            themeMode = ThemeMode.LIGHT,
            fontScale = 1.5f,
            fileName = "tone_primitives_fontscale_1_5.png",
        )
    }

    private fun capturePrimitives(
        themeMode: ThemeMode,
        fontScale: Float,
        fileName: String,
    ) {
        composeRule.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(
                LocalDensity provides Density(density = baseDensity.density, fontScale = fontScale),
            ) {
                ToneTheme(themeMode = themeMode, reducedMotion = true) {
                    TonePrimitivesShowcase()
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onRoot().captureRoboImage(
            filePath = "src/test/snapshots/images/$fileName",
            roborazziOptions = crossPlatformOptions,
        )
    }
}

@Composable
private fun TonePrimitivesShowcase() {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bg)
            .padding(spacing.space4),
        verticalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        ToneTopBar(
            title = "Tone UI 原语",
            subtitle = "无 Material 3 零硬编码色值",
        )

        ToneCard(elevated = true, modifier = Modifier.fillMaxWidth()) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                ToneText(text = "操作按钮矩阵", style = ToneTheme.typography.lg, color = colors.ink)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    ToneButton(
                        label = "主操作",
                        onClick = {},
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier.weight(1f),
                    )
                    ToneButton(
                        label = "次操作",
                        onClick = {},
                        variant = ToneButtonVariant.Secondary,
                        modifier = Modifier.weight(1f),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    ToneButton(
                        label = "幽灵按钮",
                        onClick = {},
                        variant = ToneButtonVariant.Ghost,
                        modifier = Modifier.weight(1f),
                    )
                    ToneButton(
                        label = "拒绝操作",
                        onClick = {},
                        variant = ToneButtonVariant.DangerOutline,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        ToneCard(modifier = Modifier.fillMaxWidth()) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                Row(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                    ToneBadge(label = "常规", tone = ToneSemanticTone.Neutral)
                    ToneBadge(label = "待处理", tone = ToneSemanticTone.Warning)
                    ToneBadge(label = "已通过", tone = ToneSemanticTone.Success)
                    ToneBadge(label = "高风险", tone = ToneSemanticTone.Danger)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                    ToneChip(label = "全部", selected = true, onClick = {})
                    ToneChip(label = "待审批", selected = false, onClick = {})
                    ToneChip(label = "已归档", selected = false, onClick = {})
                }
                ToneDivider(subtle = true)
                ToneCheckbox(checked = true, onCheckedChange = {}, label = "启用零泄露推送唤醒")
                ToneSwitch(checked = true, onCheckedChange = {}, label = "高风险审批生物识别校验")
                ToneTextField(
                    value = "PO-2026-0841",
                    onValueChange = {},
                    label = "业务单号",
                    singleLine = true,
                )
            }
        }

        ToneInlineBanner(
            title = "离线缓存已就绪",
            message = "当前网络受限，恢复连接后将自动同步未发送的本地草稿。",
            tone = ToneSemanticTone.Info,
            actionLabel = "立即同步",
            onAction = {},
        )

        ToneL2Disclosure(title = "工程诊断详情") {
            ToneText(text = "仅用于 L2 折叠层展示", style = ToneTheme.typography.code, color = colors.inkMuted)
        }
    }
}
