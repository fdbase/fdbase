package com.fdbase.mobile.feature.spaces

import java.util.Locale

enum class SpacePreviewMediaKind {
    MARKDOWN,
    IMAGE,
    PDF,
    TEXT,
}

enum class MarkdownPreviewMode {
    RENDERED,
    RAW,
}

sealed interface SafeMarkdownLinkAction {
    data class OpenExternal(val url: String) : SafeMarkdownLinkAction
    data class OpenDeepLink(val uri: String) : SafeMarkdownLinkAction
    data object Blocked : SafeMarkdownLinkAction
}

internal object SpaceFilePreviewSupport {
    private val IMAGE_EXTENSIONS = setOf(".png", ".jpg", ".jpeg", ".webp", ".gif")
    private val IMAGE_MIME_TYPES = setOf(
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/webp",
        "image/gif",
    )

    fun classifyMediaKind(path: String, mimeType: String? = null): SpacePreviewMediaKind {
        val lowerPath = path.trim().lowercase(Locale.ROOT)
        val lowerMime = mimeType
            ?.substringBefore(';')
            ?.trim()
            ?.lowercase(Locale.ROOT)
            .orEmpty()

        if (isMarkdownFile(lowerPath, lowerMime)) {
            return SpacePreviewMediaKind.MARKDOWN
        }
        if (isImageFile(lowerPath, lowerMime)) {
            return SpacePreviewMediaKind.IMAGE
        }
        if (isPdfFile(lowerPath, lowerMime)) {
            return SpacePreviewMediaKind.PDF
        }
        return SpacePreviewMediaKind.TEXT
    }

    fun isMarkdownFile(path: String, mimeType: String? = null): Boolean {
        val lowerPath = path.trim().lowercase(Locale.ROOT)
        val lowerMime = mimeType
            ?.substringBefore(';')
            ?.trim()
            ?.lowercase(Locale.ROOT)
            .orEmpty()
        return lowerPath.endsWith(".md") ||
            lowerPath.endsWith(".markdown") ||
            lowerMime == "text/markdown" ||
            lowerMime == "text/x-markdown"
    }

    private fun isImageFile(lowerPath: String, lowerMime: String): Boolean {
        return IMAGE_EXTENSIONS.any { lowerPath.endsWith(it) } ||
            lowerMime in IMAGE_MIME_TYPES
    }

    private fun isPdfFile(lowerPath: String, lowerMime: String): Boolean {
        return lowerPath.endsWith(".pdf") || lowerMime == "application/pdf"
    }

    /**
     * Allows only `https://` and `fdb://` links from Markdown content.
     * Rejects `javascript:`, `data:`, `file:`, `http:`, `intent:`, and control characters.
     */
    fun classifyMarkdownLink(rawUrl: String): SafeMarkdownLinkAction {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7F }) {
            return SafeMarkdownLinkAction.Blocked
        }
        val lower = trimmed.lowercase(Locale.ROOT)
        return when {
            lower.startsWith("https://") -> {
                val remainder = trimmed.substring("https://".length)
                if (remainder.isBlank() || remainder.startsWith("/") || remainder.startsWith("@")) {
                    SafeMarkdownLinkAction.Blocked
                } else {
                    SafeMarkdownLinkAction.OpenExternal(trimmed)
                }
            }

            lower.startsWith("fdb://") -> {
                val remainder = trimmed.substring("fdb://".length)
                if (remainder.isBlank() || remainder.startsWith("/")) {
                    SafeMarkdownLinkAction.Blocked
                } else {
                    SafeMarkdownLinkAction.OpenDeepLink(trimmed)
                }
            }

            else -> SafeMarkdownLinkAction.Blocked
        }
    }

    /**
     * Computes power-of-two `BitmapFactory.Options.inSampleSize` so the decoded image
     * stays within [maxDimensionPx] to prevent OOM on large images.
     */
    fun computeInSampleSize(
        width: Int,
        height: Int,
        maxDimensionPx: Int = 2048,
    ): Int {
        if (width <= 0 || height <= 0 || maxDimensionPx <= 0) return 1
        var sampleSize = 1
        while (width / sampleSize > maxDimensionPx || height / sampleSize > maxDimensionPx) {
            sampleSize *= 2
        }
        return sampleSize
    }
}
