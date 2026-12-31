package com.fdbase.mobile.core.voicecapture

/**
 * Provides server-isolated [VoiceCaptureEngine] instances to `:feature:voicecapture`
 * without coupling the feature module to `:app`.
 */
fun interface VoiceCaptureEngineProvider {
    fun engineFor(serverId: String, baseUrl: String): VoiceCaptureEngine
}
