package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.model.ServerProfile
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Exposes the currently active workspace server to `@HiltViewModel` feature ViewModels
 * without introducing circular dependencies on `:app`.
 */
interface ActiveServerSessionProvider {
    val activeServer: StateFlow<ServerProfile?>

    val activeEndpoint: ServerEndpoint?
        get() = activeServer.value?.let { ServerEndpoint(serverId = it.id, baseUrl = it.baseUrl) }

    val activeWorkspaceName: String
        get() = activeServer.value?.name.orEmpty()
}

class MutableActiveServerSessionProvider(
    initialServer: ServerProfile? = null,
) : ActiveServerSessionProvider {
    private val _activeServer = MutableStateFlow(initialServer)
    override val activeServer: StateFlow<ServerProfile?> = _activeServer.asStateFlow()

    fun setActiveServer(server: ServerProfile?) {
        _activeServer.value = server
    }
}

/**
 * Resolves origin-bucketed [FdbSseClient] instances for chat and auth event streaming.
 */
fun interface FdbSseClientProvider {
    fun sseClientFor(baseUrl: String): FdbSseClient
}
