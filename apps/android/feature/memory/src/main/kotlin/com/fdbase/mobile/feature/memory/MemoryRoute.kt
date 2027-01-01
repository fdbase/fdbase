package com.fdbase.mobile.feature.memory

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar

/**
 * Minimal Tone-compliant placeholder route for Space memory on Android.
 *
 * Follows the thin-placeholder roadmap strategy: keeps navigation, deep-link, and contract
 * boundaries aligned while avoiding local persistence of sensitive memory entries.
 */
@Composable
fun MemoryRoute(
    spaceSlug: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val subtitle = spaceSlug.trim().takeIf { it.isNotEmpty() }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding(),
    ) {
        ToneTopBar(
            title = "记忆核验",
            subtitle = subtitle,
        )
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            contentAlignment = Alignment.Center,
        ) {
            ToneEmptyState(
                title = "移动端暂未开放完整记忆交互",
                description = "当前版本仅保留路由占位，请前往桌面端或网页端查看、检索与遗忘空间记忆。",
                actionLabel = "返回",
                onAction = onBack,
            )
        }
    }
}
