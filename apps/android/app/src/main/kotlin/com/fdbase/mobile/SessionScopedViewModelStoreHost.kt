package com.fdbase.mobile

import androidx.lifecycle.HasDefaultViewModelProviderFactory
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.CreationExtras
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject

/**
 * Session-scoped [ViewModelStoreOwner] that delegates default factory and creation extras
 * to the currently active host [HasDefaultViewModelProviderFactory] (e.g. `MainActivity`),
 * so `hiltViewModel()` works seamlessly across configuration changes without retaining a
 * destroyed Activity reference.
 */
class SessionScopedViewModelStoreOwner internal constructor(
    override val viewModelStore: ViewModelStore,
    private val delegate: HasDefaultViewModelProviderFactory?,
) : ViewModelStoreOwner, HasDefaultViewModelProviderFactory {

    override val defaultViewModelProviderFactory: ViewModelProvider.Factory
        get() = delegate?.defaultViewModelProviderFactory ?: ViewModelProvider.NewInstanceFactory()

    override val defaultViewModelCreationExtras: CreationExtras
        get() = delegate?.defaultViewModelCreationExtras ?: CreationExtras.Empty
}

data class SessionStoreHandle(
    val owner: SessionScopedViewModelStoreOwner,
    val epoch: Long,
)

/**
 * Activity-scoped `@HiltViewModel` host that maintains physically isolated per-server
 * [ViewModelStore] instances and monotonic session epochs (P0-2 cross-account isolation).
 *
 * - Survives configuration changes (screen rotation) so active session ViewModels retain state.
 * - [clearSession] immediately invokes [ViewModelStore.clear] (triggering `onCleared()` on all
 *   session ViewModels and Navigation 3 entry ViewModels) and increments the server's epoch so a
 *   subsequent login to the same `serverId` starts with a 100% blank in-memory state.
 */
@HiltViewModel
class SessionScopedViewModelStoreHost @Inject constructor() : ViewModel() {

    private data class SessionStoreEntry(
        val store: ViewModelStore,
        val epoch: Long,
    )

    private val lock = Any()
    private val entriesByServerId = mutableMapOf<String, SessionStoreEntry>()
    private val epochsByServerId = mutableMapOf<String, Long>()

    fun sessionEpochFor(serverId: String): Long = synchronized(lock) {
        val key = normalizeServerKey(serverId)
        epochsByServerId[key] ?: 0L
    }

    fun acquireSession(
        serverId: String,
        factoryDelegate: HasDefaultViewModelProviderFactory? = null,
    ): SessionStoreHandle {
        val entry = synchronized(lock) {
            val key = normalizeServerKey(serverId)
            entriesByServerId.getOrPut(key) {
                val epoch = epochsByServerId.getOrPut(key) { 0L }
                SessionStoreEntry(
                    store = ViewModelStore(),
                    epoch = epoch,
                )
            }
        }
        return SessionStoreHandle(
            owner = SessionScopedViewModelStoreOwner(
                viewModelStore = entry.store,
                delegate = factoryDelegate,
            ),
            epoch = entry.epoch,
        )
    }

    fun clearSession(serverId: String): Long {
        val (removed, nextEpoch) = synchronized(lock) {
            val key = normalizeServerKey(serverId)
            val entry = entriesByServerId.remove(key)
            val updatedEpoch = (epochsByServerId[key] ?: 0L) + 1L
            epochsByServerId[key] = updatedEpoch
            entry to updatedEpoch
        }
        removed?.store?.clear()
        return nextEpoch
    }

    override fun onCleared() {
        val storesToClear = synchronized(lock) {
            val list = entriesByServerId.values.map { it.store }
            entriesByServerId.clear()
            list
        }
        storesToClear.forEach { it.clear() }
        super.onCleared()
    }

    private fun normalizeServerKey(serverId: String): String =
        serverId.trim().ifEmpty { DEFAULT_SERVER_KEY }

    companion object {
        private const val DEFAULT_SERVER_KEY = "_default"
    }
}
