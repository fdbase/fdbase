package com.fdbase.mobile.core.common

/**
 * Runtime metadata and stable device identity injected into feature ViewModels via Hilt.
 */
interface AppRuntimeConfig {
    val clientVersion: String
    val apiVersion: String
    val allowDebugLoopbackHttp: Boolean
    val deviceName: String

    fun deviceId(): String
}
