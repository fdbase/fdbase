package com.fdbase.mobile.feature.voicecapture

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar

/**
 * Pure-native Tone UI v1.3 Route composable hosting [VoiceCaptureStatusBar],
 * [VoiceCaptureControlPanel], and [MeetingPromotionSheet], wired with Android runtime
 * permission requests (`RECORD_AUDIO` and API 33+ `POST_NOTIFICATIONS`).
 */
@Composable
fun VoiceCaptureRoute(
    viewModel: VoiceCaptureViewModel,
    availableTargetSpaces: List<SpaceSummary> = emptyList(),
    hasAudioPermission: Boolean? = null,
    onRequestAudioPermission: (() -> Unit)? = null,
    isMeetingsPluginInstalled: Boolean = true,
    onNavigateBack: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val context = LocalContext.current

    var grantedAudioPermission by remember(context, hasAudioPermission) {
        mutableStateOf(
            hasAudioPermission ?: (
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.RECORD_AUDIO,
                ) == PackageManager.PERMISSION_GRANTED
                ),
        )
    }
    var pendingStartAfterPermission by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        val micGranted = results[Manifest.permission.RECORD_AUDIO] == true ||
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.RECORD_AUDIO,
            ) == PackageManager.PERMISSION_GRANTED
        grantedAudioPermission = micGranted
        if (micGranted) {
            viewModel.refreshInputDevices()
            if (pendingStartAfterPermission) {
                pendingStartAfterPermission = false
                viewModel.startRecording(hasMicrophonePermission = true)
            }
        } else {
            pendingStartAfterPermission = false
        }
    }

    val effectiveHasAudioPermission = hasAudioPermission ?: grantedAudioPermission
    val requestPermissionsAction: () -> Unit = onRequestAudioPermission ?: {
        val requested = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }.toTypedArray()
        permissionLauncher.launch(requested)
    }

    LaunchedEffect(isMeetingsPluginInstalled) {
        viewModel.setMeetingsPluginInstalled(isMeetingsPluginInstalled)
    }

    LaunchedEffect(effectiveHasAudioPermission) {
        if (effectiveHasAudioPermission) {
            viewModel.refreshInputDevices()
            if (pendingStartAfterPermission) {
                pendingStartAfterPermission = false
                viewModel.startRecording(hasMicrophonePermission = true)
            }
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding()
            .imePadding()
            .testTag("voice_capture_screen"),
    ) {
        if (onNavigateBack != null) {
            ToneTopBar(
                title = "语音采集",
                navigationIcon = {
                    ToneIconButton(
                        onClick = onNavigateBack,
                        contentDescription = "返回",
                        modifier = Modifier.testTag("voice_capture_back_button"),
                    ) {
                        ToneText(text = "←", style = ToneTheme.typography.lg, color = colors.ink)
                    }
                },
            )
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(spacing.space4),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            VoiceCaptureStatusBar(uiState = uiState)
            VoiceCaptureControlPanel(
                uiState = uiState,
                hasAudioPermission = effectiveHasAudioPermission,
                onRequestAudioPermission = {
                    pendingStartAfterPermission = false
                    requestPermissionsAction()
                },
                onStartRecording = {
                    if (effectiveHasAudioPermission) {
                        viewModel.startRecording(hasMicrophonePermission = true)
                    } else {
                        pendingStartAfterPermission = true
                        requestPermissionsAction()
                    }
                },
                onResumeRecording = viewModel::resumeRecording,
                onFinalizeRecording = { viewModel.finalizeRecording() },
                onFlushOfflineQueue = viewModel::flushOfflineQueue,
                onRetryPermanentFailedUploads = viewModel::retryPermanentFailedUploads,
                onSelectInputDevice = viewModel::selectInputDevice,
                onOpenPromotion = {
                    val meetingId = uiState.activeMeetingId
                    if (!meetingId.isNullOrBlank()) {
                        viewModel.openPromotionSheet(
                            meetingId = meetingId,
                            targetSpaces = availableTargetSpaces,
                        )
                    }
                },
                onDismissError = viewModel::dismissError,
            )
        }
    }

    MeetingPromotionSheet(
        draft = uiState.promotionDraft,
        onSelectTargetSpace = viewModel::selectPromotionTarget,
        onToggleStripRawAudio = viewModel::toggleStripRawAudio,
        onToggleRedactSpeakers = viewModel::toggleRedactSpeakers,
        onToggleIncludeVoiceprintMatches = viewModel::toggleIncludeVoiceprintMatches,
        onNoteChange = viewModel::updatePromotionNote,
        onConfirm = viewModel::confirmExplicitPromotion,
        onDismiss = viewModel::dismissPromotionSheet,
    )
}
