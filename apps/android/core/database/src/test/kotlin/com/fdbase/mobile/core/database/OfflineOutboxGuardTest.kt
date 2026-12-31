package com.fdbase.mobile.core.database

import org.junit.jupiter.api.Assertions.assertDoesNotThrow
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class OfflineOutboxGuardTest {

    @Test
    fun `accepts safe draft and read-cursor mutations`() {
        val safeTypes = listOf(
            OutboxMutationType.SEND_CHAT_DRAFT,
            OutboxMutationType.MARK_READ,
            OutboxMutationType.DRAFT_NOTE,
        )
        for (type in safeTypes) {
            assertTrue(OfflineOutboxGuard.isAllowed(type))
            assertTrue(OfflineOutboxGuard.isAllowed(type.wireName))
            assertTrue(OfflineOutboxGuard.isAllowed(type.wireName.lowercase()))
            assertDoesNotThrow { OfflineOutboxGuard.requireAllowed(type) }
            assertEquals(type, OfflineOutboxGuard.requireAllowed(type.wireName))
        }
    }

    @Test
    fun `strictly rejects high-risk approval, delete, permission, and unknown mutations`() {
        val forbiddenTypes = listOf(
            OutboxMutationType.APPROVAL_DECIDE,
            OutboxMutationType.DELETE_RESOURCE,
            OutboxMutationType.PERMISSION_CHANGE,
        )
        for (type in forbiddenTypes) {
            assertFalse(OfflineOutboxGuard.isAllowed(type))
            assertFalse(OfflineOutboxGuard.isAllowed(type.wireName))
            val ex = assertThrows(ForbiddenOfflineMutationException::class.java) {
                OfflineOutboxGuard.requireAllowed(type)
            }
            assertEquals(type.wireName, ex.mutationType)
        }

        // Fail-closed on unknown or blank raw mutation types
        assertFalse(OfflineOutboxGuard.isAllowed("UNKNOWN_OP"))
        assertFalse(OfflineOutboxGuard.isAllowed(""))
        assertThrows(ForbiddenOfflineMutationException::class.java) {
            OfflineOutboxGuard.requireAllowed("EXECUTE_ONTOLOGY_ACTION")
        }
    }
}
