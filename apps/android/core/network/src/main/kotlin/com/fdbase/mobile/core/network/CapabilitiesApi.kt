package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.ServerCapabilities

/**
 * Contract for remote FDBase L2 HTTP/SSE API clients.
 */
interface CapabilitiesApi {
    suspend fun fetchCapabilities(baseUrl: String): AppResult<ServerCapabilities>
}
