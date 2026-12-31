package com.fdbase.mobile.feature.voicecapture

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.model.AudioRouteKind
import com.fdbase.mobile.core.model.CaptureInterruptionReason
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.VoiceCaptureErrorCode
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSurface
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import com.fdbase.mobile.core.voicecapture.AudioInputDevice

/**
 * Pure-native Tone UI v1.3 compact recording status bar.
 *
 * Strictly obeys:
 * - Zero hardcoded colors (consumes `ToneTheme.colors.*` exclusively)
 * - Zero idle infinite animations (`rememberInfiniteTransition` forbidden)
 * - Tabular numerals (`tabularNums()`) for duration and segment counters
 */
@Composable
fun VoiceCaptureStatusBar(
    uiState: VoiceCaptureUiState,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val channelSummary = buildString {
        append(routeLabel(uiState.activeRoute))
        val deviceLabel = uiState.activeDeviceLabel.trim()
        if (deviceLabel.isNotEmpty() && deviceLabel != routeLabel(uiState.activeRoute)) {
            append(" · ")
            append(deviceLabel)
        }
    }

    ToneSurface(
        modifier = modifier
            .fillMaxWidth()
            .testTag("voice_capture_status_bar"),
        color = colors.bgSurface,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.md,
        border = BorderStroke(1.dp, colors.border),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = spacing.space3, vertical = spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
        ) {
            ToneText(
                text = channelSummary,
                color = colors.inkSecondary,
                style = ToneTheme.typography.xs,
                modifier = Modifier.weight(1f),
            )
            if (uiState.permanentFailedUploadCount > 0) {
                ToneBadge(
                    label = "失败 ${uiState.permanentFailedUploadCount}",
                    tone = ToneSemanticTone.Danger,
                    tabular = true,
                )
            } else if (uiState.pendingUploadCount > 0) {
                ToneBadge(
                    label = "待同步 ${uiState.pendingUploadCount}",
                    tone = ToneSemanticTone.Warning,
                    tabular = true,
                )
            } else if (uiState.sealedSegmentCount > 0) {
                ToneBadge(
                    label = "已封存 ${uiState.sealedSegmentCount} 段",
                    tone = ToneSemanticTone.Neutral,
                    tabular = true,
                )
            }
        }
    }
}

/**
 * Pure-native Tone UI v1.3 voice capture control panel displaying:
 * - Runtime `RECORD_AUDIO` permission status banner & guided authorization action
 * - L0 degradation notice when the workspace meetings plugin is not installed
 * - Recording lifecycle status & primary CTA (single primary CTA per card)
 * - Audio input device switcher chips (built-in mic / Bluetooth / wired / USB)
 * - Interruption / reconnecting recovery banner
 * - Lightweight VAD level meter drawn on Canvas with `ToneTheme.colors` tokens
 * - Offline segment sync counter & permanent upload failure recovery banner
 * - Collapsible L2 technical disclosure (hardware AEC/NS/AGC, route history, fingerprint)
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun VoiceCaptureControlPanel(
    uiState: VoiceCaptureUiState,
    onStartRecording: () -> Unit,
    onResumeRecording: () -> Unit,
    onFinalizeRecording: () -> Unit,
    onFlushOfflineQueue: () -> Unit,
    onOpenPromotion: () -> Unit,
    onDismissError: () -> Unit,
    hasAudioPermission: Boolean = true,
    onRequestAudioPermission: () -> Unit = {},
    onRetryPermanentFailedUploads: () -> Unit = onFlushOfflineQueue,
    onSelectInputDevice: (AudioInputDevice) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val (stateLabel, stateTone) = stateLabelAndTone(uiState.captureState)

    ToneCard(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                ToneText(
                    text = "会议收音",
                    color = colors.ink,
                    style = ToneTheme.typography.lg,
                )
                ToneText(
                    text = formatElapsedDuration(uiState.elapsedMs),
                    color = colors.inkSecondary,
                    style = ToneTheme.typography.xl.tabularNums(),
                )
            }
            ToneBadge(label = stateLabel, tone = stateTone)
        }

        Spacer(modifier = Modifier.height(spacing.space3))

        if (!hasAudioPermission) {
            ToneInlineBanner(
                title = "需要麦克风权限",
                message = "授予麦克风权限后即可开始防中断会议收音与本地分段保存。",
                tone = ToneSemanticTone.Warning,
                actionLabel = "授予权限",
                onAction = onRequestAudioPermission,
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        }

        if (!uiState.isMeetingsPluginInstalled) {
            ToneInlineBanner(
                title = "会议记录插件尚未启用",
                message = "当前工作区未安装会议插件，录音仅安全保存于本机。插件启用后可同步至云端并生成会议纪要。",
                tone = ToneSemanticTone.Info,
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        }

        VoiceActivityMeterBar(
            level = uiState.vadLevel,
            isSpeechActive = uiState.isSpeechActive,
            modifier = Modifier.fillMaxWidth(),
        )

        if (uiState.availableInputDevices.size > 1) {
            Spacer(modifier = Modifier.height(spacing.space3))
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                ToneText(
                    text = "收音设备",
                    color = colors.inkSecondary,
                    style = ToneTheme.typography.xs,
                )
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                    verticalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    uiState.availableInputDevices.forEach { device ->
                        val selected = device.kind == uiState.activeRoute &&
                            device.label == uiState.activeDeviceLabel
                        ToneChip(
                            label = device.label.ifBlank { routeLabel(device.kind) },
                            selected = selected,
                            onClick = { onSelectInputDevice(device) },
                        )
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(spacing.space3))

        if (uiState.captureState == CaptureSessionState.INTERRUPTED) {
            ToneInlineBanner(
                title = "收音已安全暂停",
                message = interruptionMessage(uiState.interruptionReason),
                tone = ToneSemanticTone.Warning,
                actionLabel = "继续录制",
                onAction = onResumeRecording,
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        } else if (uiState.captureState == CaptureSessionState.RECONNECTING) {
            ToneInlineBanner(
                title = "正在切换音频通道",
                message = "已保存当前片段，正在重连至 ${routeLabel(uiState.activeRoute)}",
                tone = ToneSemanticTone.Info,
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        }

        uiState.captureErrorCode?.let { code ->
            ToneInlineBanner(
                title = "收音遇到问题",
                message = captureErrorMessage(code),
                tone = ToneSemanticTone.Danger,
                actionLabel = if (code == VoiceCaptureErrorCode.PERMISSION_DENIED) "授予权限" else "知道了",
                onAction = if (code == VoiceCaptureErrorCode.PERMISSION_DENIED) {
                    onRequestAudioPermission
                } else {
                    onDismissError
                },
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        }

        uiState.networkError?.let { error ->
            ToneHumanErrorView(
                error = error,
                onAction = onDismissError,
            )
            Spacer(modifier = Modifier.height(spacing.space3))
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
        ) {
            when (uiState.captureState) {
                CaptureSessionState.IDLE, CaptureSessionState.ERROR -> {
                    ToneButton(
                        label = if (hasAudioPermission) "开始录音" else "授权并开始录音",
                        onClick = onStartRecording,
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_primary_cta"),
                    )
                }

                CaptureSessionState.RECORDING, CaptureSessionState.RECONNECTING -> {
                    ToneButton(
                        label = "结束并保存",
                        onClick = onFinalizeRecording,
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_finalize_button"),
                    )
                }

                CaptureSessionState.INTERRUPTED -> {
                    ToneButton(
                        label = "继续录制",
                        onClick = onResumeRecording,
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_resume_button"),
                    )
                    ToneButton(
                        label = "结束保存",
                        onClick = onFinalizeRecording,
                        variant = ToneButtonVariant.Secondary,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_finalize_button"),
                    )
                }

                CaptureSessionState.FINALIZING -> {
                    ToneButton(
                        label = "正在封存片段",
                        onClick = {},
                        variant = ToneButtonVariant.Primary,
                        loading = true,
                        enabled = false,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_finalizing_button"),
                    )
                }
            }
        }

        if (uiState.permanentFailedUploadCount > 0) {
            Spacer(modifier = Modifier.height(spacing.space3))
            ToneInlineBanner(
                title = "有 ${uiState.permanentFailedUploadCount} 段录音上传失败",
                message = "本地原始音频已完整保留，未做删除。请确认空间写入权限或网络状态后重试。",
                tone = ToneSemanticTone.Danger,
                actionLabel = if (!uiState.isMeetingsPluginInstalled) {
                    null
                } else if (uiState.isSyncingQueue) {
                    "重试中"
                } else {
                    "重新上传"
                },
                onAction = if (!uiState.isMeetingsPluginInstalled || uiState.isSyncingQueue) {
                    null
                } else {
                    onRetryPermanentFailedUploads
                },
            )
        }

        if (uiState.pendingUploadCount > 0) {
            Spacer(modifier = Modifier.height(spacing.space3))
            ToneInlineBanner(
                title = "离线待同步片段：${uiState.pendingUploadCount} 段",
                message = if (uiState.isMeetingsPluginInstalled) {
                    "已原子落盘保存，联网后可随时同步至服务端。"
                } else {
                    "已原子落盘保存在本机，待会议插件启用后即可同步。"
                },
                tone = ToneSemanticTone.Neutral,
                actionLabel = if (!uiState.isMeetingsPluginInstalled) {
                    null
                } else if (uiState.isSyncingQueue) {
                    "同步中"
                } else {
                    "立即同步"
                },
                onAction = if (!uiState.isMeetingsPluginInstalled || uiState.isSyncingQueue) {
                    null
                } else {
                    onFlushOfflineQueue
                },
            )
        }

        if (uiState.canOpenPersonalPromotion) {
            Spacer(modifier = Modifier.height(spacing.space3))
            ToneDivider(subtle = true)
            Spacer(modifier = Modifier.height(spacing.space3))
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(spacing.space1),
                ) {
                    ToneText(
                        text = "个人空间录音默认私密",
                        color = colors.ink,
                        style = ToneTheme.typography.sm,
                    )
                    ToneText(
                        text = "如需共享给团队，请手动选择目标空间与脱敏选项。",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                    )
                }
                ToneButton(
                    label = "晋升到团队",
                    onClick = onOpenPromotion,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier.testTag("voice_capture_open_promotion_button"),
                )
            }
        }

        Spacer(modifier = Modifier.height(spacing.space3))

        ToneL2Disclosure(title = "收音通道与硬件预处理详情") {
            ToneText(
                text = "当前通道：${routeLabel(uiState.activeRoute)} (${uiState.activeDeviceLabel})",
                color = colors.inkSecondary,
                style = ToneTheme.typography.xs,
            )
            ToneText(
                text = "硬件预处理：AEC=${flagText(uiState.hardwareEffects.aecEnabled)} / " +
                    "NS=${flagText(uiState.hardwareEffects.nsEnabled)} / " +
                    "AGC=${flagText(uiState.hardwareEffects.agcEnabled)}",
                color = colors.inkSecondary,
                style = ToneTheme.typography.xs.tabularNums(),
            )
            ToneText(
                text = "已封存分片：${uiState.sealedSegmentCount} · 中断恢复：${uiState.interruptionCount} 次",
                color = colors.inkMuted,
                style = ToneTheme.typography.xs.tabularNums(),
            )
            ToneText(
                text = "路由切换：${uiState.routeHistory.size} 次",
                color = colors.inkMuted,
                style = ToneTheme.typography.xs.tabularNums(),
            )
            uiState.lastFingerprint?.let { fp ->
                ToneText(
                    text = fp,
                    color = colors.inkMuted,
                    style = ToneTheme.typography.code,
                )
            }
        }
    }
}

/**
 * Pure-native Tone UI v1.3 explicit `personal-*` promotion confirmation sheet.
 *
 * Enforces ADR-0011 Step 2 privacy gate: user must explicitly pick a target team space,
 * review privacy stripping switches (`strip_raw_audio`, `redact_speakers`,
 * `include_voiceprint_matches`), and tap the explicit confirm button.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MeetingPromotionSheet(
    draft: PromotionDraftState,
    onSelectTargetSpace: (String) -> Unit,
    onToggleStripRawAudio: () -> Unit,
    onToggleRedactSpeakers: () -> Unit,
    onToggleIncludeVoiceprintMatches: () -> Unit,
    onNoteChange: (String) -> Unit,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    ToneBottomSheet(
        visible = draft.visible,
        onDismissRequest = onDismiss,
        title = "确认晋升至团队空间",
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .testTag("voice_capture_promotion_sheet"),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            ToneText(
                text = "将个人会议记录显式复制到团队空间并写入审计日志。原个人记录保持不变。",
                color = colors.inkSecondary,
                style = ToneTheme.typography.caption,
            )

            if (draft.promotedResult != null) {
                ToneInlineBanner(
                    title = "已完成显式晋升",
                    message = "目标空间已生成共享会议记录，并已记录审计日志。",
                    tone = ToneSemanticTone.Success,
                )
                ToneButton(
                    label = "完成",
                    onClick = onDismiss,
                    variant = ToneButtonVariant.Primary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("voice_capture_promotion_done_button"),
                )
            } else {
                ToneText(
                    text = "选择目标团队空间",
                    color = colors.ink,
                    style = ToneTheme.typography.sm,
                )
                if (draft.availableTargetSpaces.isEmpty()) {
                    ToneInlineBanner(
                        title = "暂无可晋升的团队空间",
                        message = "请先加入至少一个团队空间后，再将个人会议记录显式共享给团队。",
                        tone = ToneSemanticTone.Info,
                        modifier = Modifier.testTag("voice_capture_promotion_empty_spaces"),
                    )
                } else {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        verticalArrangement = Arrangement.spacedBy(spacing.space2),
                    ) {
                        draft.availableTargetSpaces.forEach { space ->
                            ToneChip(
                                label = space.name.ifBlank { space.slug },
                                selected = draft.selectedTargetSpaceSlug == space.slug,
                                onClick = { onSelectTargetSpace(space.slug) },
                                modifier = Modifier.testTag("voice_capture_target_space_${space.slug}"),
                            )
                        }
                    }
                }

                ToneDivider(subtle = true)

                ToneText(
                    text = "隐私脱敏与安全选项",
                    color = colors.ink,
                    style = ToneTheme.typography.sm,
                )
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                    verticalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    ToneChip(
                        label = "剥离原始录音",
                        selected = draft.stripRawAudio,
                        onClick = onToggleStripRawAudio,
                        modifier = Modifier.testTag("voice_capture_toggle_strip_audio"),
                    )
                    ToneChip(
                        label = "匿名化说话人",
                        selected = draft.redactSpeakers,
                        onClick = onToggleRedactSpeakers,
                        modifier = Modifier.testTag("voice_capture_toggle_redact_speakers"),
                    )
                    ToneChip(
                        label = "保留声纹匹配",
                        selected = draft.includeVoiceprintMatches,
                        onClick = onToggleIncludeVoiceprintMatches,
                        modifier = Modifier.testTag("voice_capture_toggle_voiceprint"),
                    )
                }

                ToneTextField(
                    value = draft.note,
                    onValueChange = onNoteChange,
                    label = "晋升说明（可选）",
                    placeholder = "例如：同步给研发团队作为周会结论",
                    singleLine = true,
                    modifier = Modifier.testTag("voice_capture_promotion_note_input"),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                ) {
                    ToneButton(
                        label = "取消",
                        onClick = onDismiss,
                        variant = ToneButtonVariant.Secondary,
                        enabled = !draft.isSubmitting,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_promotion_cancel_button"),
                    )
                    ToneButton(
                        label = "确认晋升",
                        onClick = onConfirm,
                        variant = ToneButtonVariant.Primary,
                        enabled = draft.canConfirmPromotion,
                        loading = draft.isSubmitting,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("voice_capture_promotion_confirm_button"),
                    )
                }
            }
        }
    }
}

@Composable
private fun VoiceActivityMeterBar(
    level: Float,
    isSpeechActive: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val clampedLevel = level.coerceIn(0f, 1f)
    val trackColor = colors.bgRecessed
    val activeColor = if (isSpeechActive) colors.primary else colors.inkMuted
    val borderColor = colors.border

    Canvas(
        modifier = modifier
            .height(10.dp)
            .semantics {
                stateDescription = if (isSpeechActive) "检测到语音" else "环境静音"
            },
    ) {
        val radius = CornerRadius(size.height / 2f, size.height / 2f)
        drawRoundRect(
            color = trackColor,
            topLeft = Offset.Zero,
            size = size,
            cornerRadius = radius,
        )
        if (clampedLevel > 0.01f) {
            drawRoundRect(
                color = activeColor,
                topLeft = Offset.Zero,
                size = Size(width = size.width * clampedLevel, height = size.height),
                cornerRadius = radius,
            )
        }
        drawRoundRect(
            color = borderColor,
            topLeft = Offset.Zero,
            size = size,
            cornerRadius = radius,
            style = androidx.compose.ui.graphics.drawscope.Stroke(width = 1.dp.toPx()),
        )
    }
}

private fun stateLabelAndTone(state: CaptureSessionState): Pair<String, ToneSemanticTone> = when (state) {
    CaptureSessionState.IDLE -> "就绪" to ToneSemanticTone.Neutral
    CaptureSessionState.RECORDING -> "录制中" to ToneSemanticTone.Danger
    CaptureSessionState.INTERRUPTED -> "已暂停" to ToneSemanticTone.Warning
    CaptureSessionState.RECONNECTING -> "重连中" to ToneSemanticTone.Info
    CaptureSessionState.FINALIZING -> "封存中" to ToneSemanticTone.Info
    CaptureSessionState.ERROR -> "异常" to ToneSemanticTone.Danger
}

private fun routeLabel(route: AudioRouteKind): String = when (route) {
    AudioRouteKind.BUILTIN_MIC -> "本机麦克风"
    AudioRouteKind.BLUETOOTH_SCO -> "蓝牙通话麦"
    AudioRouteKind.BLUETOOTH_BLE -> "蓝牙 LE 音频"
    AudioRouteKind.WIRED_HEADSET -> "有线耳机麦"
    AudioRouteKind.USB_AUDIO -> "USB 麦克风"
    AudioRouteKind.UNKNOWN -> "外接音频源"
}

private fun interruptionMessage(reason: CaptureInterruptionReason?): String = when (reason) {
    CaptureInterruptionReason.PHONE_CALL -> "检测到通话打断，当前片段已安全封存，通话结束后将自动续录。"
    CaptureInterruptionReason.AUDIOFOCUS_LOSS_TRANSIENT -> "音频焦点被临时占用，当前片段已封存，焦点恢复后将无缝续录。"
    CaptureInterruptionReason.AUDIOFOCUS_LOSS -> "其他应用占用了麦克风，当前片段已保存，您可以手动继续录制或结束。"
    CaptureInterruptionReason.ROUTE_UNAVAILABLE -> "音频输入设备暂时断开，已保存当前片段。"
    CaptureInterruptionReason.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, null -> "录制已安全暂停，已捕获的音频片段不会丢失。"
}

private fun captureErrorMessage(code: VoiceCaptureErrorCode): String = when (code) {
    VoiceCaptureErrorCode.PERMISSION_DENIED -> "请先授予麦克风权限后再开始会议收音。"
    VoiceCaptureErrorCode.AUDIO_FOCUS_DENIED -> "无法获取系统音频焦点，请关闭其他正在录音的应用后重试。"
    VoiceCaptureErrorCode.RECORDER_INIT_FAILED -> "麦克风初始化失败，请检查设备连接后重试。"
    VoiceCaptureErrorCode.LOW_STORAGE -> "设备剩余存储空间不足，已停止新录制以保护现有分片。"
    VoiceCaptureErrorCode.SEGMENT_WRITE_FAILED -> "本地音频分片写入失败，请检查存储空间。"
    VoiceCaptureErrorCode.SYNC_FAILED -> "同步至服务端暂时失败，分片已保留在离线队列中。"
    VoiceCaptureErrorCode.INVALID_STATE -> "当前状态无法执行该操作，请稍后再试。"
}

private fun flagText(enabled: Boolean): String = if (enabled) "开" else "关"

internal fun formatElapsedDuration(elapsedMs: Long): String {
    val totalSeconds = maxOf(0L, elapsedMs / 1_000L)
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    return if (hours > 0L) {
        "${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}"
    } else {
        "${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}"
    }
}
