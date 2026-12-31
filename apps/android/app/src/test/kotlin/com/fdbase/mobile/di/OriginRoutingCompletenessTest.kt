package com.fdbase.mobile.di

import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.FdbaseApiClient
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.lang.reflect.Method
import java.lang.reflect.Modifier

/**
 * Reflection completeness regression test ensuring [OriginRoutingFdbaseApiClient] and
 * [OriginRoutingExpandedWorkspaceApiClient] explicitly declare/override 100% of methods
 * on [FdbaseApiClient] (including superinterfaces) and [ExpandedWorkspaceApiClient].
 */
class OriginRoutingCompletenessTest {

    @Test
    fun `OriginRoutingFdbaseApiClient explicitly overrides every FdbaseApiClient method`() {
        assertAllInterfaceMethodsDeclared(
            interfaceClass = FdbaseApiClient::class.java,
            proxyClass = OriginRoutingFdbaseApiClient::class.java,
        )
    }

    @Test
    fun `OriginRoutingExpandedWorkspaceApiClient explicitly overrides every ExpandedWorkspaceApiClient method`() {
        assertAllInterfaceMethodsDeclared(
            interfaceClass = ExpandedWorkspaceApiClient::class.java,
            proxyClass = OriginRoutingExpandedWorkspaceApiClient::class.java,
        )
    }

    private fun assertAllInterfaceMethodsDeclared(
        interfaceClass: Class<*>,
        proxyClass: Class<*>,
    ) {
        val objectMethodSignatures = Any::class.java.methods
            .map { signatureOf(it) }
            .toSet()

        val requiredSignatures = collectInterfaceMethods(interfaceClass)
            .filter { method ->
                !method.isSynthetic &&
                    !method.isBridge &&
                    !Modifier.isStatic(method.modifiers) &&
                    !method.name.endsWith("\$default") &&
                    signatureOf(method) !in objectMethodSignatures
            }
            .map { signatureOf(it) }
            .toSortedSet()

        assertTrue(
            requiredSignatures.isNotEmpty(),
            "Expected non-empty method set on ${interfaceClass.simpleName}",
        )

        val declaredProxySignatures = proxyClass.declaredMethods
            .filter { method ->
                !method.isSynthetic &&
                    !method.isBridge &&
                    !Modifier.isStatic(method.modifiers) &&
                    !method.name.endsWith("\$default")
            }
            .map { signatureOf(it) }
            .toSet()

        val missing = requiredSignatures - declaredProxySignatures
        assertTrue(
            missing.isEmpty(),
            "${proxyClass.simpleName} is missing explicit proxy overrides for ${interfaceClass.simpleName} methods:\n" +
                missing.joinToString("\n") { "  - $it" },
        )
    }

    private fun collectInterfaceMethods(interfaceClass: Class<*>): List<Method> {
        val methods = mutableListOf<Method>()
        methods.addAll(interfaceClass.declaredMethods)
        for (superInterface in interfaceClass.interfaces) {
            methods.addAll(collectInterfaceMethods(superInterface))
        }
        return methods
    }

    private fun signatureOf(method: Method): String {
        val params = method.parameterTypes.joinToString(", ") { it.name }
        return "${method.name}($params)"
    }
}
