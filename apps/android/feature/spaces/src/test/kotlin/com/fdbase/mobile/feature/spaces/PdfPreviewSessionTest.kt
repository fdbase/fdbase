package com.fdbase.mobile.feature.spaces

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class PdfPreviewSessionTest {

    @Test
    fun `concurrent renderPage and close stay strictly serialized, never throw IllegalStateException, and delete temp file`() = runTest {
        val tempDir = Files.createTempDirectory("pdf_session_test").toFile()
        val tempFile = File(tempDir, "sample.pdf").apply { writeBytes(byteArrayOf(0x25, 0x50, 0x44, 0x46)) }
        val activeOperations = AtomicInteger(0)
        val maxConcurrentOperations = AtomicInteger(0)
        val backendClosed = AtomicBoolean(false)
        val overlapOrClosedViolation = AtomicBoolean(false)

        val backend = object : PdfDocumentBackend<String> {
            override val pageCount: Int = 5

            override fun renderPage(pageIndex: Int, backgroundArgb: Int, maxWidthPx: Int): String {
                if (backendClosed.get()) {
                    overlapOrClosedViolation.set(true)
                    throw IllegalStateException("PdfRenderer already closed")
                }
                val concurrent = activeOperations.incrementAndGet()
                maxConcurrentOperations.accumulateAndGet(concurrent, ::maxOf)
                if (concurrent > 1) {
                    overlapOrClosedViolation.set(true)
                    throw IllegalStateException("Concurrent PdfRenderer.openPage detected")
                }
                try {
                    Thread.sleep(5)
                    return "page_$pageIndex"
                } finally {
                    activeOperations.decrementAndGet()
                }
            }

            override fun close() {
                val concurrent = activeOperations.incrementAndGet()
                maxConcurrentOperations.accumulateAndGet(concurrent, ::maxOf)
                if (concurrent > 1) {
                    overlapOrClosedViolation.set(true)
                    throw IllegalStateException("Concurrent PdfRenderer.close detected")
                }
                try {
                    backendClosed.set(true)
                } finally {
                    activeOperations.decrementAndGet()
                }
            }
        }

        val session = PdfPreviewSession(
            backend = backend,
            tempFile = tempFile,
            serialDispatcher = Dispatchers.IO.limitedParallelism(1),
        )

        try {
            val renderJobs = (0 until 12).map { idx ->
                async(Dispatchers.Default) {
                    session.renderPage(pageIndex = idx % 5, backgroundArgb = 0xFFFFFF)
                }
            }
            val closeJob = async(Dispatchers.Default) {
                Thread.sleep(10)
                session.close()
            }

            val results = renderJobs.awaitAll()
            closeJob.await()

            assertFalse(overlapOrClosedViolation.get(), "No concurrent openPage/close violation should occur")
            assertEquals(1, maxConcurrentOperations.get(), "All backend operations must execute strictly serially")
            assertTrue(session.isClosed)
            assertTrue(backendClosed.get())
            assertFalse(tempFile.exists(), "Temp PDF file must be deleted on close")
            assertTrue(results.all { it == null || it.startsWith("page_") })
            assertNull(session.renderPage(pageIndex = 0, backgroundArgb = 0xFFFFFF))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `page render failure returns null without closing session and pagination bounds never deadlock`() = runTest {
        val tempDir = Files.createTempDirectory("pdf_bounds_test").toFile()
        val tempFile = File(tempDir, "bounds.pdf").apply { writeBytes(byteArrayOf(1, 2, 3)) }

        val backend = object : PdfDocumentBackend<String> {
            override val pageCount: Int = 3

            override fun renderPage(pageIndex: Int, backgroundArgb: Int, maxWidthPx: Int): String? {
                if (pageIndex == 1) throw IllegalStateException("corrupt page 1")
                return "rendered_$pageIndex"
            }

            override fun close() = Unit
        }

        val session = PdfPreviewSession(
            backend = backend,
            tempFile = tempFile,
            serialDispatcher = Dispatchers.IO.limitedParallelism(1),
        )

        try {
            assertEquals("rendered_0", session.renderPage(0, 0))
            assertNull(session.renderPage(1, 0), "Corrupt page returns null safely")
            assertFalse(session.isClosed, "Single page failure must not close or deadlock session")
            assertEquals("rendered_2", session.renderPage(2, 0), "Subsequent pages remain renderable")
            assertNull(session.renderPage(-1, 0))
            assertNull(session.renderPage(3, 0))

            // Pagination bounds stay clamped within [0, pageCount - 1]
            assertEquals(0, PdfPaginationMath.previousPage(0, 3))
            assertEquals(1, PdfPaginationMath.nextPage(0, 3))
            assertEquals(2, PdfPaginationMath.nextPage(1, 3))
            assertEquals(2, PdfPaginationMath.nextPage(2, 3))
            assertEquals(1, PdfPaginationMath.previousPage(2, 3))
            assertEquals(0, PdfPaginationMath.clampPage(5, 0))
        } finally {
            session.close()
            assertFalse(tempFile.exists())
            tempDir.deleteRecursively()
        }
    }
}
