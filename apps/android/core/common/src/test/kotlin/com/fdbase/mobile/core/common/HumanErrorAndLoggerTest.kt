package com.fdbase.mobile.core.common

import com.fdbase.mobile.core.model.FieldError
import com.fdbase.mobile.core.model.ProblemError
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class HumanErrorAndLoggerTest {
    @AfterEach
    fun tearDown() {
        FdbLogger.resetSink()
    }

    @Test
    fun `FdbLogger redacts bearer tokens, fdb tokens, cookies, passwords, and PEM keys`() {
        val pemStart = "-----BEGIN " + "PRIVATE KEY-----"
        val pemEnd = "-----END " + "PRIVATE KEY-----"
        val sample = """
            Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345
            token=fdb_live_9876543210abcdef password=SuperSecret!123
            Cookie: fdbase_session=sess_abcdef123456; theme=dark
            $pemStart
            MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw
            $pemEnd
        """.trimIndent()

        val redacted = FdbLogger.redact(sample)
        assertFalse(redacted.contains("signature12345"))
        assertFalse(redacted.contains("9876543210abcdef"))
        assertFalse(redacted.contains("SuperSecret!123"))
        assertFalse(redacted.contains("sess_abcdef123456"))
        assertFalse(redacted.contains("MIIEvQIBADAN"))
        assertTrue(redacted.contains("[REDACTED]"))
        assertTrue(redacted.contains("[REDACTED_PRIVATE_KEY]"))

        val recorded = mutableListOf<String>()
        FdbLogger.installSink { _, _, msg -> recorded.add(msg) }
        FdbLogger.w("Auth", "Failed with Bearer secret_token_xyz and code=PAIR999")
        assertEquals(1, recorded.size)
        assertFalse(recorded.first().contains("secret_token_xyz"))
        assertFalse(recorded.first().contains("PAIR999"))
    }

    @Test
    fun `HumanErrorPresenter hides raw Throwable message from L0 UI and stores redacted detail in L2 diagnostic`() {
        val rawException = IllegalStateException(
            "PG17 connection refused at 127.0.0.1:5432 with Bearer fdb_topsecret_123456",
        )
        val human = HumanErrorPresenter.present(ErrorCause.Unexpected(rawException), ErrorLocale.ZH)

        assertFalse(human.title.contains("PG17"))
        assertFalse(human.message.contains("127.0.0.1"))
        assertFalse(human.message.contains("IllegalStateException"))
        assertFalse(human.message.contains("fdb_topsecret_123456"))
        assertEquals(ErrorRecoveryAction.RETRY, human.recoveryAction)

        val diagnostic = human.diagnostic
        assertNotNull(diagnostic)
        assertTrue(diagnostic!!.contains("IllegalStateException"))
        assertFalse(diagnostic.contains("fdb_topsecret_123456"))
    }

    @Test
    fun `HumanErrorPresenter maps Huma 422 ProblemError to calm field errors without raw jargon`() {
        val problem = ProblemError(
            code = "validation_failed",
            status = 422,
            title = "Unprocessable Entity",
            detail = "json schema validation error at body.discount_pct",
            errors = listOf(
                FieldError(location = "body.discount_pct", message = "expected value <= 15"),
                FieldError(location = "body.email", message = "invalid email format"),
            ),
        )

        val zh = HumanErrorPresenter.present(ErrorCause.Problem(problem), ErrorLocale.ZH)
        assertEquals(ErrorRecoveryAction.FIX_INPUT, zh.recoveryAction)
        assertEquals(2, zh.fieldErrors.size)
        assertEquals("discount_pct", zh.fieldErrors[0].field)
        assertFalse(zh.fieldErrors[0].message.contains("expected value"))
        assertEquals("email", zh.fieldErrors[1].field)
        assertFalse(zh.message.contains("422"))

        val en = HumanErrorPresenter.present(ErrorCause.Problem(problem), ErrorLocale.EN)
        assertEquals(ErrorRecoveryAction.FIX_INPUT, en.recoveryAction)
        assertFalse(en.message.contains("422"))
        assertEquals("Enter a valid email address", en.fieldErrors[1].message)
    }

    @Test
    fun `HumanErrorPresenter maps SPKI pin mismatch and HTTP 401 without exposing jargon in L0`() {
        val pinMismatch = HumanErrorPresenter.present(
            ErrorCause.SpkiPinMismatch(expectedFingerprint = "sha256/AAA", actualFingerprint = "sha256/BBB"),
            ErrorLocale.ZH,
        )
        assertEquals(ErrorRecoveryAction.TRUST_CERTIFICATE, pinMismatch.recoveryAction)
        assertFalse(pinMismatch.title.contains("SPKI"))
        assertFalse(pinMismatch.message.contains("SPKI"))
        assertFalse(pinMismatch.message.contains("sha256/AAA"))
        assertTrue(pinMismatch.diagnostic?.contains("sha256/AAA") == true)

        val unauthorized = HumanErrorPresenter.present(ErrorCause.HttpStatus(401), ErrorLocale.EN)
        assertEquals(ErrorRecoveryAction.SIGN_IN_AGAIN, unauthorized.recoveryAction)
        assertFalse(unauthorized.title.contains("401"))
        assertFalse(unauthorized.message.contains("HTTP"))
    }

    @Test
    fun `AppResult map and flatMap preserve success and failure semantics`() {
        val ok: AppResult<Int> = AppResult.Success(21)
        val doubled = ok.map { it * 2 }
        assertEquals(42, doubled.getOrNull())

        val err = HumanErrorPresenter.present(ErrorCause.NetworkUnavailable(), ErrorLocale.EN)
        val failed: AppResult<Int> = AppResult.Failure(err)
        assertTrue(failed.map { it * 2 }.isFailure)
        assertEquals(err, failed.errorOrNull())
    }

    @Test
    fun `RingBufferLogSink is thread-safe, bounded, redacts secrets, and exports diagnostic lines`() {
        val ring = RingBufferLogSink(maxEntries = 3, clockEpochMs = { 1_700_000_000_000L })
        val composite = FdbLogger.createCompositeSink(ring, FdbLogger.createAndroidLogcatSink(FdbLogLevel.WARN))
        FdbLogger.installSink(composite)

        FdbLogger.i("Net", "first entry Bearer tok_secret_111")
        FdbLogger.i("Net", "second entry")
        FdbLogger.w("Auth", "third entry fdbase_session=sess_secret_222")
        FdbLogger.e("Vault", "fourth entry evicts first")

        assertEquals(3, ring.size)
        val entries = ring.snapshot()
        assertEquals(listOf("Net", "Auth", "Vault"), entries.map { it.tag })
        assertTrue(entries[0].message.contains("second entry"))
        assertFalse(entries[1].message.contains("sess_secret_222"))
        assertTrue(entries[1].message.contains("[REDACTED]"))

        val exported = ring.exportRedactedText()
        assertTrue(exported.contains("[WARN] [Auth]"))
        assertTrue(exported.contains("[ERROR] [Vault]"))
        assertFalse(exported.contains("sess_secret_222"))

        ring.clear()
        assertEquals(0, ring.size)
    }

    @Test
    fun `HumanErrorPresenter maps 408, 412, 413, 501, disk full, and keystore corruption to calm L0 errors`() {
        for ((status, expectedAction) in listOf(
            408 to ErrorRecoveryAction.RETRY,
            412 to ErrorRecoveryAction.RETRY,
            413 to ErrorRecoveryAction.FIX_INPUT,
            501 to ErrorRecoveryAction.CONTACT_ADMIN,
        )) {
            val zh = HumanErrorPresenter.present(ErrorCause.HttpStatus(status), ErrorLocale.ZH)
            val en = HumanErrorPresenter.present(ErrorCause.HttpStatus(status), ErrorLocale.EN)
            assertEquals(expectedAction, zh.recoveryAction, "Unexpected action for HTTP $status")
            assertEquals(expectedAction, en.recoveryAction)
            assertFalse(zh.title.contains(status.toString()), "L0 title must not expose HTTP $status")
            assertFalse(zh.message.contains(status.toString()), "L0 message must not expose HTTP $status")
            assertFalse(en.title.contains(status.toString()), "L0 EN title must not expose HTTP $status")
            assertFalse(en.message.contains(status.toString()), "L0 EN message must not expose HTTP $status")
        }

        // Disk full (wrapped IOException with ENOSPC / SQLiteFullException)
        val diskFull = HumanErrorPresenter.present(
            ErrorCause.Unexpected(RuntimeException("write failed", java.io.IOException("ENOSPC: No space left on device"))),
            ErrorLocale.ZH,
        )
        assertEquals(ErrorRecoveryAction.DISMISS, diskFull.recoveryAction)
        assertTrue(diskFull.title.contains("存储空间"))
        assertFalse(diskFull.message.contains("ENOSPC"))
        assertTrue(diskFull.diagnostic.orEmpty().startsWith("storage_full"))

        // Keystore corruption (GeneralSecurityException / AEADBadTagException / KeyStoreException)
        val keystoreCorrupt = HumanErrorPresenter.present(
            ErrorCause.Unexpected(IllegalStateException("vault open", java.security.KeyStoreException("Keystore corrupted"))),
            ErrorLocale.ZH,
        )
        assertEquals(ErrorRecoveryAction.SIGN_IN_AGAIN, keystoreCorrupt.recoveryAction)
        assertFalse(keystoreCorrupt.title.contains("KeyStoreException"))
        assertFalse(keystoreCorrupt.message.contains("KeyStore"))
        assertTrue(keystoreCorrupt.diagnostic.orEmpty().startsWith("keystore_corrupted"))
    }

    @Test
    fun `FdbLogger redacts user home paths and sk API keys in single pass across composite sinks`() {
        val sampleUserPath = "/" + "Users" + "/alice_dev/workspace/secrets.json"
        val sampleSkKey = "sk" + "-proj1234567890abcdef"
        val redacted = FdbLogger.redact("path=$sampleUserPath key=$sampleSkKey")
        assertFalse(redacted.contains("alice_dev"))
        assertFalse(redacted.contains(sampleSkKey))
        assertTrue(redacted.contains("[REDACTED]"))
        assertTrue(redacted.contains("[REDACTED_KEY]"))

        val ring = RingBufferLogSink(maxEntries = 10)
        val logcatLines = mutableListOf<String>()
        val logcat = FdbLogger.createAndroidLogcatSink(
            minLevel = FdbLogLevel.DEBUG,
            writer = { _, _, msg -> logcatLines.add(msg) },
        )
        FdbLogger.installSink(FdbLogger.createCompositeSink(ring, logcat))
        FdbLogger.d("Diag", "reading $sampleUserPath with $sampleSkKey")

        assertEquals(1, ring.size)
        assertEquals(1, logcatLines.size)
        assertFalse(ring.snapshot().single().message.contains("alice_dev"))
        assertFalse(ring.snapshot().single().message.contains(sampleSkKey))
        assertEquals(ring.snapshot().single().message, logcatLines.single())
    }
}
