package com.fdbase.mobile.core.database

import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class OutboxErrorClassifierTest {

    private fun humanError(
        diagnostic: String? = null,
        recoveryAction: ErrorRecoveryAction = ErrorRecoveryAction.RETRY,
    ): HumanError = HumanError(
        title = "Error",
        message = "Detail",
        recoveryAction = recoveryAction,
        diagnostic = diagnostic,
    )

    @Test
    fun `HTTP 401 and SIGN_IN_AGAIN never permanently drop offline drafts`() {
        val err401 = humanError(
            diagnostic = "http_status_401: unauthorized",
            recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
        )
        assertTrue(OutboxErrorClassifier.isAuthPauseError(err401))
        assertEquals(OutboxFailureDisposition.RETRY, OutboxErrorClassifier.classifyReplayFailure(err401))
        // Even past MAX_OUTBOX_ATTEMPTS, auth expiry must not delete user's offline draft
        assertEquals(
            OutboxFailureDisposition.RETRY,
            OutboxErrorClassifier.classifyReplayFailure(err401, attemptCount = OutboxErrorClassifier.MAX_OUTBOX_ATTEMPTS + 3),
        )

        val errSignInOnly = humanError(
            diagnostic = "session_expired",
            recoveryAction = ErrorRecoveryAction.SIGN_IN_AGAIN,
        )
        assertTrue(OutboxErrorClassifier.isAuthPauseError(errSignInOnly))
        assertEquals(OutboxFailureDisposition.RETRY, OutboxErrorClassifier.classifyReplayFailure(errSignInOnly))
    }

    @Test
    fun `other 4xx errors drop permanently while 408 429 5xx retry up to MAX_OUTBOX_ATTEMPTS`() {
        for (status in listOf(400, 403, 404, 422)) {
            val err = humanError(diagnostic = "status=$status")
            assertFalse(OutboxErrorClassifier.isAuthPauseError(err))
            assertEquals(
                OutboxFailureDisposition.PERMANENT_DROP,
                OutboxErrorClassifier.classifyReplayFailure(err, attemptCount = 0),
                "Expected PERMANENT_DROP for HTTP $status",
            )
        }

        for (status in listOf(408, 429, 500, 502, 503)) {
            val err = humanError(diagnostic = "status_$status")
            assertEquals(
                OutboxFailureDisposition.RETRY,
                OutboxErrorClassifier.classifyReplayFailure(err, attemptCount = 0),
                "Expected RETRY for HTTP $status at attempt 0",
            )
            assertEquals(
                OutboxFailureDisposition.RETRY,
                OutboxErrorClassifier.classifyReplayFailure(err, attemptCount = OutboxErrorClassifier.MAX_OUTBOX_ATTEMPTS - 1),
                "Expected RETRY for HTTP $status before ceiling",
            )
            assertEquals(
                OutboxFailureDisposition.PERMANENT_DROP,
                OutboxErrorClassifier.classifyReplayFailure(err, attemptCount = OutboxErrorClassifier.MAX_OUTBOX_ATTEMPTS),
                "Expected PERMANENT_DROP for HTTP $status at attempt ceiling",
            )
        }

        assertFalse(OutboxErrorClassifier.hasExceededMaxAttempts(OutboxErrorClassifier.MAX_OUTBOX_ATTEMPTS - 1))
        assertTrue(OutboxErrorClassifier.hasExceededMaxAttempts(OutboxErrorClassifier.MAX_OUTBOX_ATTEMPTS))
    }
}
