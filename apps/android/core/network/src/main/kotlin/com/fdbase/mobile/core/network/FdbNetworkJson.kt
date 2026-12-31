package com.fdbase.mobile.core.network

import kotlinx.serialization.json.Json

/**
 * Reflection-free Kotlinx Serialization configuration shared across `:core:network`.
 */
object FdbNetworkJson {
    val instance: Json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
    }
}
