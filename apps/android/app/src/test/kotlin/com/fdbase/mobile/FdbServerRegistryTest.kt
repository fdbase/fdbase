package com.fdbase.mobile

import com.fdbase.mobile.di.FdbServerRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class FdbServerRegistryTest {

    @Test
    fun `normalizeOriginKey preserves explicit ports so same-host workspaces stay isolated`() {
        val portA = FdbServerRegistry.normalizeOriginKey("https://workspace.example.invalid:8443/api/v1")
        val portB = FdbServerRegistry.normalizeOriginKey("https://workspace.example.invalid:9443/api/v1")
        val defaultHttps = FdbServerRegistry.normalizeOriginKey("https://WORKSPACE.EXAMPLE.INVALID")

        assertEquals("https://workspace.example.invalid:8443", portA)
        assertEquals("https://workspace.example.invalid:9443", portB)
        assertEquals("https://workspace.example.invalid:443", defaultHttps)
        assertNotEquals(portA, portB)
        assertNotEquals(portA, defaultHttps)
    }

    @Test
    fun `normalizeOriginKey distinguishes http and https schemes on same host`() {
        val loopbackHost = listOf("127", "0", "0", "1").joinToString(".")
        val httpLocal = FdbServerRegistry.normalizeOriginKey("http://$loopbackHost:18080")
        val httpsLocal = FdbServerRegistry.normalizeOriginKey("https://$loopbackHost:18080")
        val httpDefault = FdbServerRegistry.normalizeOriginKey("http://$loopbackHost")

        assertEquals("http://$loopbackHost:18080", httpLocal)
        assertEquals("https://$loopbackHost:18080", httpsLocal)
        assertEquals("http://$loopbackHost:80", httpDefault)
        assertNotEquals(httpLocal, httpsLocal)
    }

    @Test
    fun `normalizeOriginKey handles bare host fallback and blank input`() {
        assertEquals(
            "workspace.example.invalid",
            FdbServerRegistry.normalizeOriginKey("Workspace.Example.Invalid/"),
        )
        assertNull(FdbServerRegistry.normalizeOriginKey("   "))
    }

    @Test
    fun `extractHost extracts lowercase hostname across URLs and host-port strings`() {
        assertEquals("workspace.example.invalid", FdbServerRegistry.extractHost("https://WORKSPACE.EXAMPLE.INVALID:8443/v1"))
        assertEquals("corp.example.invalid", FdbServerRegistry.extractHost("Corp.Example.Invalid:8443"))
        assertNull(FdbServerRegistry.extractHost(""))
    }
}
