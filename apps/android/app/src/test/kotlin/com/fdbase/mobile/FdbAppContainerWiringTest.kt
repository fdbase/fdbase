package com.fdbase.mobile

import com.fdbase.mobile.core.voicecapture.AndroidPhoneCallStateObserver
import com.fdbase.mobile.core.voicecapture.NoOpPhoneCallStateObserver
import com.fdbase.mobile.core.voicecapture.PhoneCallStateObserver
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Verifies production Hilt DI wiring in [com.fdbase.mobile.di.FdbServerRegistry] and
 * [com.fdbase.mobile.di.AppModule] so voice capture never silently falls back to
 * [NoOpPhoneCallStateObserver] and ontology batch queries remain wired through the routing client.
 */
class FdbAppContainerWiringTest {

    @Test
    fun `production FdbServerRegistry injects AndroidPhoneCallStateObserver into VoiceCaptureEngine`() {
        val repoRoot = locateAndroidRoot()
        val registryFile = File(repoRoot, "app/src/main/kotlin/com/fdbase/mobile/di/FdbServerRegistry.kt")
        assertTrue(registryFile.isFile, "Expected FdbServerRegistry.kt at ${registryFile.path}")

        val source = registryFile.readText()
        assertFalse(
            source.contains("NoOpPhoneCallStateObserver"),
            "Production FdbServerRegistry must not reference NoOpPhoneCallStateObserver",
        )

        val engineBlock = extractConstructorCallBlock(source, "VoiceCaptureEngine")
        assertTrue(engineBlock != null, "Expected VoiceCaptureEngine(...) construction in FdbServerRegistry")
        assertTrue(
            engineBlock!!.contains("phoneCallObserver = AndroidPhoneCallStateObserver(appContext)"),
            "FdbServerRegistry must explicitly wire phoneCallObserver = AndroidPhoneCallStateObserver(appContext), got:\n$engineBlock",
        )
        assertTrue(
            source.contains("override suspend fun batchQueryOntology("),
            "OriginRoutingFdbaseApiClient in FdbServerRegistry must delegate batchQueryOntology",
        )
    }

    @Test
    fun `production AppModule binds FdbServerRegistry as VoiceCaptureEngineProvider and FdbaseApiClient`() {
        val repoRoot = locateAndroidRoot()
        val moduleFile = File(repoRoot, "app/src/main/kotlin/com/fdbase/mobile/di/AppModule.kt")
        assertTrue(moduleFile.isFile, "Expected AppModule.kt at ${moduleFile.path}")

        val source = moduleFile.readText()
        assertFalse(
            source.contains("NoOpPhoneCallStateObserver"),
            "Production AppModule must not reference NoOpPhoneCallStateObserver",
        )
        assertTrue(
            source.contains("fun provideVoiceCaptureEngineProvider(") &&
                source.contains("registry: FdbServerRegistry"),
            "AppModule must provide VoiceCaptureEngineProvider via FdbServerRegistry",
        )
        assertTrue(
            source.contains("fun provideFdbaseApiClient(") &&
                source.contains("registry.apiClient"),
            "AppModule must provide FdbaseApiClient via FdbServerRegistry.apiClient",
        )
    }

    @Test
    fun `AndroidPhoneCallStateObserver is a concrete PhoneCallStateObserver distinct from NoOp`() {
        assertTrue(PhoneCallStateObserver::class.java.isAssignableFrom(AndroidPhoneCallStateObserver::class.java))
        assertFalse(AndroidPhoneCallStateObserver::class.java == NoOpPhoneCallStateObserver::class.java)
    }

    private fun extractConstructorCallBlock(source: String, symbol: String): String? {
        val startIdx = source.indexOf("$symbol(")
        if (startIdx < 0) return null
        val openIdx = source.indexOf('(', startIdx)
        var depth = 0
        for (i in openIdx until source.length) {
            when (source[i]) {
                '(' -> depth++
                ')' -> {
                    depth--
                    if (depth == 0) {
                        return source.substring(openIdx + 1, i)
                    }
                }
            }
        }
        return null
    }

    private fun locateAndroidRoot(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".")
        while (dir != null) {
            if (File(dir, "settings.gradle.kts").isFile && File(dir, "build-logic").isDirectory) {
                return dir
            }
            dir = dir.parentFile
        }
        error("Could not locate repository root directory from ${System.getProperty("user.dir")}")
    }
}
