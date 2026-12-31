package com.fdbase.mobile.feature.onboarding

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@Composable
fun PairQrScannerSheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    onPairQrScanned: (origin: String, code: String) -> Unit,
    modifier: Modifier = Modifier,
    allowDebugLoopbackHttp: Boolean = false,
    onSwitchToManualPairCode: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    var hasCameraPermission by remember(visible) {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var permissionRequested by remember(visible) { mutableStateOf(false) }
    var cameraUnavailable by remember(visible) { mutableStateOf(false) }
    var invalidQrHint by remember(visible) { mutableStateOf<String?>(null) }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasCameraPermission = granted
        permissionRequested = true
    }

    LaunchedEffect(visible) {
        if (visible && !hasCameraPermission && !permissionRequested) {
            permissionRequested = true
            permissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    ToneBottomSheet(
        visible = visible,
        onDismissRequest = onDismiss,
        title = "扫码配对工作区",
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            when {
                !hasCameraPermission -> {
                    ToneInlineBanner(
                        title = "需要相机权限",
                        message = "授予相机权限后即可扫描电脑端生成的配对二维码；您也可以直接手动输入配对码。",
                        tone = ToneSemanticTone.Neutral,
                    )
                    ToneButton(
                        label = "授予相机权限",
                        onClick = { permissionLauncher.launch(Manifest.permission.CAMERA) },
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "qr_request_permission_btn" },
                    )
                }

                cameraUnavailable -> {
                    ToneInlineBanner(
                        title = "当前设备无法启动相机",
                        message = "未检测到可用摄像头或相机正被其他应用占用，请改为手动输入配对码完成绑定。",
                        tone = ToneSemanticTone.Neutral,
                    )
                }

                else -> {
                    ToneText(
                        text = "将电脑端工作区显示的配对二维码置于取景框内，识别后将进入二次确认。",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.sm,
                    )

                    CameraXQrPreviewBox(
                        allowDebugLoopbackHttp = allowDebugLoopbackHttp,
                        onValidPair = { origin, code ->
                            invalidQrHint = null
                            onPairQrScanned(origin, code)
                        },
                        onInvalidQr = { hint ->
                            invalidQrHint = hint
                        },
                        onCameraUnavailable = {
                            cameraUnavailable = true
                        },
                    )

                    invalidQrHint?.let { hint ->
                        ToneInlineBanner(
                            title = "未能识别配对码",
                            message = hint,
                            tone = ToneSemanticTone.Danger,
                        )
                    }
                }
            }

            ToneButton(
                label = "改为手动输入配对码",
                onClick = { onSwitchToManualPairCode?.invoke() ?: onDismiss() },
                variant = ToneButtonVariant.Secondary,
                modifier = Modifier
                    .fillMaxWidth()
                    .semantics { testTag = "qr_fallback_manual_btn" },
            )
            Spacer(modifier = Modifier.height(spacing.space1))
        }
    }
}

@Composable
private fun CameraXQrPreviewBox(
    allowDebugLoopbackHttp: Boolean,
    onValidPair: (origin: String, code: String) -> Unit,
    onInvalidQr: (String) -> Unit,
    onCameraUnavailable: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val colors = ToneTheme.colors
    val shapes = ToneTheme.shapes

    val previewView = remember {
        PreviewView(context).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
    }
    val decoder = remember { ZxingQrCodeFrameDecoder() }
    val handled = remember { AtomicBoolean(false) }

    DisposableEffect(lifecycleOwner, previewView) {
        val mainExecutor = ContextCompat.getMainExecutor(context)
        val analysisExecutor = Executors.newSingleThreadExecutor()
        val bindGuard = CameraXBindGuard()
        val cameraProviderFuture = ProcessCameraProvider.getInstance(context)
        var boundProvider: ProcessCameraProvider? = null

        cameraProviderFuture.addListener(
            {
                if (bindGuard.isDisposed || analysisExecutor.isShutdown) {
                    runCatching {
                        if (cameraProviderFuture.isDone && !cameraProviderFuture.isCancelled) {
                            cameraProviderFuture.get().unbindAll()
                        }
                    }
                    return@addListener
                }
                try {
                    bindGuard.onProviderReady(
                        isExecutorShutdown = analysisExecutor.isShutdown,
                        getProvider = { cameraProviderFuture.get() },
                        unbind = { provider -> provider.unbindAll() },
                        bind = { provider ->
                            boundProvider = provider
                            val preview = Preview.Builder().build().also {
                                it.surfaceProvider = previewView.surfaceProvider
                            }
                            val imageAnalysis = ImageAnalysis.Builder()
                                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                .build()
                                .also { analysis ->
                                    analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                                        try {
                                            if (!bindGuard.isDisposed && !handled.get() && imageProxy.planes.isNotEmpty()) {
                                                val yPlane = imageProxy.planes[0]
                                                val luminance = extractYPlaneLuminance(
                                                    buffer = yPlane.buffer,
                                                    width = imageProxy.width,
                                                    height = imageProxy.height,
                                                    rowStride = yPlane.rowStride,
                                                    pixelStride = yPlane.pixelStride,
                                                )
                                                val decoded = decoder.decodeLuminance(
                                                    luminance = luminance,
                                                    width = imageProxy.width,
                                                    height = imageProxy.height,
                                                )
                                                if (decoded != null) {
                                                    when (
                                                        val outcome = PairQrPayloadValidator.parseAndValidate(
                                                            rawText = decoded,
                                                            allowDebugLoopbackHttp = allowDebugLoopbackHttp,
                                                        )
                                                    ) {
                                                        is PairQrScanOutcome.ValidPair -> {
                                                            if (!bindGuard.isDisposed && handled.compareAndSet(false, true)) {
                                                                mainExecutor.execute {
                                                                    if (!bindGuard.isDisposed) {
                                                                        onValidPair(outcome.origin, outcome.code)
                                                                    }
                                                                }
                                                            }
                                                        }

                                                        is PairQrScanOutcome.InvalidPairLink -> {
                                                            if (!bindGuard.isDisposed) {
                                                                mainExecutor.execute {
                                                                    if (!bindGuard.isDisposed) {
                                                                        onInvalidQr(outcome.message)
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        } catch (_: Exception) {
                                            // Ignore transient frame decode exceptions; finally always closes imageProxy.
                                        } finally {
                                            imageProxy.close()
                                        }
                                    }
                                }

                            provider.unbindAll()
                            provider.bindToLifecycle(
                                lifecycleOwner,
                                CameraSelector.DEFAULT_BACK_CAMERA,
                                preview,
                                imageAnalysis,
                            )
                        },
                    )
                } catch (_: Exception) {
                    if (!bindGuard.isDisposed) {
                        mainExecutor.execute {
                            if (!bindGuard.isDisposed) {
                                onCameraUnavailable()
                            }
                        }
                    }
                }
            },
            mainExecutor,
        )

        onDispose {
            bindGuard.markDisposed()
            runCatching { cameraProviderFuture.cancel(true) }
            runCatching { boundProvider?.unbindAll() }
            boundProvider = null
            analysisExecutor.shutdownNow()
        }
    }

    val shape = shapes.lg
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(280.dp)
            .clip(shape)
            .background(colors.bgMuted)
            .border(1.dp, colors.border, shape)
            .semantics { testTag = "qr_camera_preview" },
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { previewView },
            modifier = Modifier.fillMaxSize(),
        )
        Box(
            modifier = Modifier
                .size(184.dp)
                .border(2.dp, colors.accent, shapes.md)
                .padding(ToneTheme.spacing.space2),
        )
    }
}

internal class CameraXBindGuard {
    private val disposed = AtomicBoolean(false)

    val isDisposed: Boolean
        get() = disposed.get()

    fun markDisposed(): Boolean = disposed.compareAndSet(false, true)

    inline fun <T> onProviderReady(
        isExecutorShutdown: Boolean,
        getProvider: () -> T,
        unbind: (T) -> Unit,
        bind: (T) -> Unit,
    ): Boolean {
        if (isDisposed || isExecutorShutdown) {
            runCatching { unbind(getProvider()) }
            return false
        }
        val provider = getProvider()
        if (isDisposed || isExecutorShutdown) {
            runCatching { unbind(provider) }
            return false
        }
        bind(provider)
        return true
    }
}
