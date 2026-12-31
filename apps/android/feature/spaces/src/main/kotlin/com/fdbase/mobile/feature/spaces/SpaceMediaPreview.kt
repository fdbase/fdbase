package com.fdbase.mobile.feature.spaces

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.network.SpaceFileBinary
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

internal interface PdfDocumentBackend<T> {
    val pageCount: Int
    fun renderPage(pageIndex: Int, backgroundArgb: Int, maxWidthPx: Int): T?
    fun close()
}

internal object PdfPaginationMath {
    fun clampPage(pageIndex: Int, pageCount: Int): Int {
        if (pageCount <= 0) return 0
        return pageIndex.coerceIn(0, pageCount - 1)
    }

    fun previousPage(currentPage: Int, pageCount: Int): Int {
        if (pageCount <= 0) return 0
        return (clampPage(currentPage, pageCount) - 1).coerceAtLeast(0)
    }

    fun nextPage(currentPage: Int, pageCount: Int): Int {
        if (pageCount <= 0) return 0
        return (clampPage(currentPage, pageCount) + 1).coerceAtMost(pageCount - 1)
    }
}

internal class PdfPreviewSession<T>(
    private val backend: PdfDocumentBackend<T>,
    private val tempFile: File?,
    private val serialDispatcher: CoroutineDispatcher,
) {
    private val mutex = Mutex()
    val pageCount: Int = backend.pageCount

    @Volatile
    private var closed: Boolean = false

    val isClosed: Boolean
        get() = closed

    suspend fun renderPage(
        pageIndex: Int,
        backgroundArgb: Int,
        maxWidthPx: Int = MAX_PDF_RENDER_WIDTH_PX,
    ): T? = withContext(serialDispatcher) {
        mutex.withLock {
            if (closed || pageIndex !in 0 until pageCount) return@withLock null
            runCatching {
                backend.renderPage(
                    pageIndex = pageIndex,
                    backgroundArgb = backgroundArgb,
                    maxWidthPx = maxWidthPx,
                )
            }.getOrNull()
        }
    }

    suspend fun close() {
        withContext(NonCancellable + serialDispatcher) {
            mutex.withLock {
                if (closed) return@withLock
                closed = true
                runCatching { backend.close() }
                runCatching { tempFile?.delete() }
            }
        }
    }

    companion object {
        internal const val MAX_PDF_RENDER_WIDTH_PX = 1440

        @OptIn(ExperimentalCoroutinesApi::class)
        fun createSerialDispatcher(): CoroutineDispatcher =
            Dispatchers.IO.limitedParallelism(1)

        suspend fun open(
            cacheDir: File,
            bytes: ByteArray,
            serialDispatcher: CoroutineDispatcher = createSerialDispatcher(),
        ): PdfPreviewSession<Bitmap>? = withContext(serialDispatcher) {
            var tempFile: File? = null
            var pfd: ParcelFileDescriptor? = null
            var renderer: PdfRenderer? = null
            try {
                val createdFile = File(cacheDir, "fdb_pdf_${UUID.randomUUID()}.pdf").apply {
                    writeBytes(bytes)
                }
                tempFile = createdFile
                val openedPfd = ParcelFileDescriptor.open(createdFile, ParcelFileDescriptor.MODE_READ_ONLY)
                pfd = openedPfd
                val openedRenderer = PdfRenderer(openedPfd)
                renderer = openedRenderer

                PdfPreviewSession(
                    backend = AndroidPdfDocumentBackend(
                        fileDescriptor = openedPfd,
                        renderer = openedRenderer,
                    ),
                    tempFile = createdFile,
                    serialDispatcher = serialDispatcher,
                )
            } catch (t: Throwable) {
                runCatching { renderer?.close() }
                runCatching { pfd?.close() }
                runCatching { tempFile?.delete() }
                if (t is CancellationException) throw t
                null
            }
        }
    }
}

private class AndroidPdfDocumentBackend(
    private val fileDescriptor: ParcelFileDescriptor,
    private val renderer: PdfRenderer,
) : PdfDocumentBackend<Bitmap> {
    override val pageCount: Int = renderer.pageCount

    override fun renderPage(pageIndex: Int, backgroundArgb: Int, maxWidthPx: Int): Bitmap? {
        return renderer.openPage(pageIndex).use { page ->
            val rawWidth = page.width.coerceAtLeast(1)
            val rawHeight = page.height.coerceAtLeast(1)
            val scale = (maxWidthPx.toFloat() / rawWidth.toFloat()).coerceIn(0.5f, 2.0f)
            val targetWidth = (rawWidth * scale).toInt().coerceAtLeast(1)
            val targetHeight = (rawHeight * scale).toInt().coerceAtLeast(1)
            val bitmap = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
            Canvas(bitmap).drawColor(backgroundArgb)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            bitmap
        }
    }

    override fun close() {
        runCatching { renderer.close() }
        runCatching { fileDescriptor.close() }
    }
}

internal fun decodeSampledImageBitmap(
    bytes: ByteArray,
    maxDimensionPx: Int = 2048,
): ImageBitmap? {
    if (bytes.isEmpty()) return null
    return runCatching {
        val bounds = BitmapFactory.Options().apply {
            inJustDecodeBounds = true
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val sampleSize = SpaceFilePreviewSupport.computeInSampleSize(
            width = bounds.outWidth,
            height = bounds.outHeight,
            maxDimensionPx = maxDimensionPx,
        )
        val decodeOptions = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOptions)?.asImageBitmap()
    }.getOrNull()
}

@Composable
internal fun NativeImagePreviewCard(
    binary: SpaceFileBinary,
    sizeLabel: String,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    var decodedBitmap by remember(binary) { mutableStateOf<ImageBitmap?>(null) }
    var decodeFailed by remember(binary) { mutableStateOf(false) }
    var scale by remember(binary) { mutableFloatStateOf(1f) }
    var offset by remember(binary) { mutableStateOf(Offset.Zero) }

    LaunchedEffect(binary) {
        decodeFailed = false
        val image = withContext(Dispatchers.Default) {
            decodeSampledImageBitmap(binary.bytes)
        }
        decodedBitmap = image
        decodeFailed = image == null
    }

    ToneCard(modifier = modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ToneBadge(label = "图片预览", tone = ToneSemanticTone.Neutral)
                    if (scale > 1.05f) {
                        ToneButton(
                            label = "还原缩放",
                            onClick = {
                                scale = 1f
                                offset = Offset.Zero
                            },
                            variant = ToneButtonVariant.Ghost,
                        )
                    }
                }
                if (binary.sizeBytes > 0L) {
                    ToneText(
                        text = sizeLabel,
                        color = colors.inkFaint,
                        style = ToneTheme.typography.xs.tabularNums(),
                    )
                }
            }

            ToneDivider(subtle = true)

            when {
                decodeFailed -> {
                    ToneInlineBanner(
                        title = "图片暂时无法显示",
                        message = "该图片格式暂不支持或文件已损坏，请在桌面端查看。",
                        tone = ToneSemanticTone.Warning,
                    )
                }

                decodedBitmap != null -> {
                    val bitmap = decodedBitmap
                    if (bitmap != null) {
                        val ratio = (bitmap.width.toFloat() / bitmap.height.coerceAtLeast(1).toFloat())
                            .coerceIn(0.5f, 2.5f)
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 220.dp, max = 480.dp)
                                .aspectRatio(ratio, matchHeightConstraintsFirst = false)
                                .clip(ToneTheme.shapes.md)
                                .background(colors.bgSubtle)
                                .clipToBounds()
                                .pointerInput(binary) {
                                    detectTapGestures(
                                        onDoubleTap = {
                                            if (scale > 1.05f) {
                                                scale = 1f
                                                offset = Offset.Zero
                                            } else {
                                                scale = 2f
                                            }
                                        },
                                    )
                                }
                                .pointerInput(binary) {
                                    awaitEachGesture {
                                        awaitFirstDown(requireUnconsumed = false)
                                        do {
                                            val event = awaitPointerEvent()
                                            val canceled = event.changes.any { it.isConsumed }
                                            if (!canceled) {
                                                val zoomChange = event.calculateZoom()
                                                val panChange = event.calculatePan()
                                                val isMultiTouch = event.changes.count { it.pressed } > 1
                                                if (isMultiTouch || scale > 1.01f || zoomChange != 1f) {
                                                    val nextScale = (scale * zoomChange).coerceIn(1f, 4f)
                                                    scale = nextScale
                                                    offset = if (nextScale <= 1.01f) {
                                                        Offset.Zero
                                                    } else {
                                                        Offset(
                                                            x = (offset.x + panChange.x).coerceIn(-600f, 600f),
                                                            y = (offset.y + panChange.y).coerceIn(-600f, 600f),
                                                        )
                                                    }
                                                    if (isMultiTouch || nextScale > 1.01f) {
                                                        event.changes.forEach { change ->
                                                            if (change.positionChanged()) {
                                                                change.consume()
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        } while (event.changes.any { it.pressed })
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Image(
                                bitmap = bitmap,
                                contentDescription = binary.name,
                                contentScale = ContentScale.Fit,
                                modifier = Modifier
                                    .fillMaxSize()
                                    .graphicsLayer {
                                        scaleX = scale
                                        scaleY = scale
                                        translationX = offset.x
                                        translationY = offset.y
                                    },
                            )
                        }
                        ToneText(
                            text = "支持双指缩放查看细节，双击可快速还原。",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.xs,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun NativePdfPreviewCard(
    binary: SpaceFileBinary,
    sizeLabel: String,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val context = LocalContext.current
    val pageBgArgb = ToneTokens.LightColors.bg.toArgb()
    val serialDispatcher = remember(binary) { PdfPreviewSession.createSerialDispatcher() }

    var session by remember(binary) { mutableStateOf<PdfPreviewSession<Bitmap>?>(null) }
    var isOpening by remember(binary) { mutableStateOf(true) }
    var openFailed by remember(binary) { mutableStateOf(false) }
    var currentPage by remember(binary) { mutableIntStateOf(0) }
    var renderedPageBitmap by remember(binary) { mutableStateOf<ImageBitmap?>(null) }
    var isRenderingPage by remember(binary) { mutableStateOf(false) }
    var pageRenderFailed by remember(binary) { mutableStateOf(false) }
    var renderAttempt by remember(binary) { mutableIntStateOf(0) }

    LaunchedEffect(binary) {
        var openedSession: PdfPreviewSession<Bitmap>? = null
        isOpening = true
        openFailed = false
        currentPage = 0
        renderedPageBitmap = null
        isRenderingPage = false
        pageRenderFailed = false
        renderAttempt = 0
        try {
            openedSession = PdfPreviewSession.open(
                cacheDir = context.cacheDir,
                bytes = binary.bytes,
                serialDispatcher = serialDispatcher,
            )
            if (openedSession != null && openedSession.pageCount > 0) {
                session = openedSession
                openFailed = false
            } else {
                openedSession?.close()
                openedSession = null
                session = null
                openFailed = true
            }
            isOpening = false
            awaitCancellation()
        } finally {
            val toClose = openedSession ?: session
            session = null
            renderedPageBitmap = null
            withContext(NonCancellable + serialDispatcher) {
                toClose?.close()
            }
        }
    }

    LaunchedEffect(session, currentPage, pageBgArgb, renderAttempt) {
        val activeSession = session ?: return@LaunchedEffect
        if (activeSession.pageCount <= 0) return@LaunchedEffect
        isRenderingPage = true
        pageRenderFailed = false
        val bitmap = activeSession.renderPage(
            pageIndex = currentPage,
            backgroundArgb = pageBgArgb,
        )?.asImageBitmap()
        if (bitmap != null) {
            renderedPageBitmap = bitmap
            pageRenderFailed = false
        } else if (!activeSession.isClosed) {
            pageRenderFailed = true
        }
        isRenderingPage = false
    }

    ToneCard(modifier = modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneBadge(label = "PDF 只读预览", tone = ToneSemanticTone.Neutral)
                val totalPages = session?.pageCount ?: 0
                if (totalPages > 0) {
                    ToneText(
                        text = "第 ${currentPage + 1} / $totalPages 页",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs.tabularNums(),
                    )
                } else if (binary.sizeBytes > 0L) {
                    ToneText(
                        text = sizeLabel,
                        color = colors.inkFaint,
                        style = ToneTheme.typography.xs.tabularNums(),
                    )
                }
            }

            ToneDivider(subtle = true)

            when {
                openFailed -> {
                    ToneInlineBanner(
                        title = "无法打开此 PDF 文件",
                        message = "文件可能受密码保护或格式异常，请在桌面端打开查看。",
                        tone = ToneSemanticTone.Warning,
                    )
                }

                isOpening -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 180.dp)
                            .clip(ToneTheme.shapes.md)
                            .background(colors.bgSubtle)
                            .padding(spacing.space4),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneText(
                            text = "正在加载 PDF 文档…",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.sm,
                        )
                    }
                }

                pageRenderFailed -> {
                    ToneInlineBanner(
                        title = "第 ${currentPage + 1} 页渲染失败",
                        message = "当前页面暂无法预览，可重试或切换其他页面查看。",
                        tone = ToneSemanticTone.Warning,
                    )
                    ToneButton(
                        label = "重试当前页",
                        onClick = { renderAttempt += 1 },
                        variant = ToneButtonVariant.Secondary,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                renderedPageBitmap != null -> {
                    val bitmap = renderedPageBitmap
                    if (bitmap != null) {
                        val ratio = (bitmap.width.toFloat() / bitmap.height.coerceAtLeast(1).toFloat())
                            .coerceIn(0.45f, 2.0f)
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .aspectRatio(ratio)
                                .clip(ToneTheme.shapes.md)
                                .background(colors.bgSubtle),
                            contentAlignment = Alignment.Center,
                        ) {
                            Image(
                                bitmap = bitmap,
                                contentDescription = "${binary.name} 第 ${currentPage + 1} 页",
                                contentScale = ContentScale.Fit,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }
                    if (isRenderingPage) {
                        ToneText(
                            text = "正在切换至第 ${currentPage + 1} 页…",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.xs.tabularNums(),
                        )
                    }
                }

                else -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 180.dp)
                            .clip(ToneTheme.shapes.md)
                            .background(colors.bgSubtle)
                            .padding(spacing.space4),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneText(
                            text = "正在渲染第 ${currentPage + 1} 页…",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.sm.tabularNums(),
                        )
                    }
                }
            }

            val totalPages = session?.pageCount ?: 0
            if (!openFailed && totalPages > 1) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ToneButton(
                        label = "上一页",
                        onClick = { currentPage = PdfPaginationMath.previousPage(currentPage, totalPages) },
                        variant = ToneButtonVariant.Secondary,
                        enabled = currentPage > 0,
                    )
                    ToneText(
                        text = "${currentPage + 1} / $totalPages",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.sm.tabularNums(),
                    )
                    ToneButton(
                        label = "下一页",
                        onClick = { currentPage = PdfPaginationMath.nextPage(currentPage, totalPages) },
                        variant = ToneButtonVariant.Secondary,
                        enabled = currentPage + 1 < totalPages,
                    )
                }
            }
        }
    }
}
