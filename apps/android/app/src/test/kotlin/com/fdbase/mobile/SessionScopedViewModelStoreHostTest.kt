package com.fdbase.mobile

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class SessionScopedViewModelStoreHostTest {

    private class TrackingViewModel : ViewModel() {
        var cleared: Boolean = false
            private set

        var cachedSecret: String? = null

        override fun onCleared() {
            cleared = true
            cachedSecret = null
            super.onCleared()
        }
    }

    private val trackingFactory = object : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            return TrackingViewModel() as T
        }
    }

    @Test
    fun `same serverId reuses the same ViewModelStore and survives rotation`() {
        val host = SessionScopedViewModelStoreHost()

        val firstHandle = host.acquireSession("srv_alpha")
        val firstVm = ViewModelProvider(firstHandle.owner, trackingFactory)["hub", TrackingViewModel::class.java]
        firstVm.cachedSecret = "account-a-state"

        // Simulate Activity recreation / configuration change acquiring session again
        val secondHandle = host.acquireSession("srv_alpha")
        val secondVm = ViewModelProvider(secondHandle.owner, trackingFactory)["hub", TrackingViewModel::class.java]

        assertSame(firstHandle.owner.viewModelStore, secondHandle.owner.viewModelStore)
        assertEquals(firstHandle.epoch, secondHandle.epoch)
        assertSame(firstVm, secondVm)
        assertEquals("account-a-state", secondVm.cachedSecret)
        assertFalse(firstVm.cleared)
    }

    @Test
    fun `clearSession immediately triggers onCleared and next acquire returns blank ViewModel with incremented epoch`() {
        val host = SessionScopedViewModelStoreHost()

        val beforeHandle = host.acquireSession("srv_shared_origin")
        val accountAVm = ViewModelProvider(beforeHandle.owner, trackingFactory)["spaces", TrackingViewModel::class.java]
        accountAVm.cachedSecret = "account-a-preview-file"

        val nextEpoch = host.clearSession("srv_shared_origin")

        assertTrue(accountAVm.cleared)
        assertEquals(null, accountAVm.cachedSecret)
        assertEquals(beforeHandle.epoch + 1L, nextEpoch)
        assertEquals(nextEpoch, host.sessionEpochFor("srv_shared_origin"))

        // Account B logs into the exact same serverId
        val afterHandle = host.acquireSession("srv_shared_origin")
        val accountBVm = ViewModelProvider(afterHandle.owner, trackingFactory)["spaces", TrackingViewModel::class.java]

        assertNotSame(beforeHandle.owner.viewModelStore, afterHandle.owner.viewModelStore)
        assertEquals(nextEpoch, afterHandle.epoch)
        assertNotSame(accountAVm, accountBVm)
        assertFalse(accountBVm.cleared)
        assertEquals(null, accountBVm.cachedSecret)
    }

    @Test
    fun `clearSession for serverA does not affect serverB`() {
        val host = SessionScopedViewModelStoreHost()

        val handleA = host.acquireSession("srv_a")
        val handleB = host.acquireSession("srv_b")

        val vmA = ViewModelProvider(handleA.owner, trackingFactory)["hub", TrackingViewModel::class.java]
        val vmB = ViewModelProvider(handleB.owner, trackingFactory)["hub", TrackingViewModel::class.java]
        vmA.cachedSecret = "secret-a"
        vmB.cachedSecret = "secret-b"

        host.clearSession("srv_a")

        assertTrue(vmA.cleared)
        assertFalse(vmB.cleared)
        assertEquals("secret-b", vmB.cachedSecret)

        val handleBAgain = host.acquireSession("srv_b")
        val vmBAgain = ViewModelProvider(handleBAgain.owner, trackingFactory)["hub", TrackingViewModel::class.java]
        assertSame(handleB.owner.viewModelStore, handleBAgain.owner.viewModelStore)
        assertSame(vmB, vmBAgain)
        assertEquals(handleB.epoch, handleBAgain.epoch)
    }
}
