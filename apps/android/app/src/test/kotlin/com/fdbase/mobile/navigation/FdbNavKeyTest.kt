package com.fdbase.mobile.navigation

import androidx.navigation3.runtime.NavKey
import com.fdbase.mobile.core.model.FdbDeepLinkParser
import com.fdbase.mobile.core.model.FdbRoute
import kotlinx.serialization.PolymorphicSerializer
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class FdbNavKeyTest {

    private val json = Json
    private val nav3Json = Json {
        serializersModule = FdbNavSavedStateConfiguration.serializersModule
    }

    @Test
    fun `expanded workspace routes map cleanly to shell nav keys and survive serialization`() {
        val cases = listOf(
            "fdb://kb/ops-handbook" to FdbNavKey.KnowledgeBase(spaceSlug = "ops-handbook"),
            "fdb://tables/finance/tbl_42" to FdbNavKey.Tables(spaceSlug = "finance", tableId = "tbl_42"),
            "fdb://tables/finance" to FdbNavKey.Tables(spaceSlug = "finance", tableId = null),
            "fdb://calendar" to FdbNavKey.Calendar(spaceSlug = null),
            "fdb://calendar/team-alpha" to FdbNavKey.Calendar(spaceSlug = "team-alpha"),
            "fdb://ontology/supply-chain/ops" to FdbNavKey.Ontology(spaceSlug = "supply-chain", namespace = "ops"),
            "fdb://ontology/supply-chain" to FdbNavKey.Ontology(spaceSlug = "supply-chain", namespace = null),
        )

        for ((uri, expectedKey) in cases) {
            val route = FdbDeepLinkParser.parse(uri)
            val mapped = route?.toShellNavKey()
            assertEquals(expectedKey, mapped, "Failed route->NavKey mapping for $uri")

            val encoded = json.encodeToString<FdbNavKey>(expectedKey)
            val decoded = json.decodeFromString<FdbNavKey>(encoded)
            assertEquals(expectedKey, decoded, "Failed NavKey serialization round-trip for $uri")
        }

        assertEquals(null, FdbRoute.Onboarding.toShellNavKey())
    }

    @Test
    fun `every FdbNavKey subtype round-trips polymorphically via FdbNavSavedStateConfiguration SerializersModule`() {
        val allKeys: List<FdbNavKey> = listOf(
            FdbNavKey.Hub,
            FdbNavKey.Chat(conversationId = null),
            FdbNavKey.Chat(conversationId = "conv_42"),
            FdbNavKey.Approvals,
            FdbNavKey.ApprovalDetail(approvalId = "apr_99"),
            FdbNavKey.Spaces,
            FdbNavKey.SpaceDetail(slug = "engineering"),
            FdbNavKey.Settings,
            FdbNavKey.VoiceCapture,
            FdbNavKey.ExtensionView(pluginSlug = "workspace-crm", slotId = "overview"),
            FdbNavKey.KnowledgeBase(spaceSlug = "handbook"),
            FdbNavKey.Tables(spaceSlug = "finance", tableId = "tbl_1"),
            FdbNavKey.Calendar(spaceSlug = "team-ops"),
            FdbNavKey.Ontology(spaceSlug = "supply", namespace = "core"),
        )

        // Ensure every declared sealed subtype of FdbNavKey is covered by this test & SerializersModule
        // (use Java reflection so the test does not depend on kotlin-reflect)
        val coveredClasses = allKeys.map { it.javaClass }.toSet()
        val declaredSubclasses = FdbNavKey::class.java.declaredClasses
            .filter { FdbNavKey::class.java.isAssignableFrom(it) }
            .toSet()
        assertEquals(
            declaredSubclasses,
            coveredClasses,
            "All sealed FdbNavKey subtypes must be registered in FdbNavKeySerializersModule and tested",
        )

        val serializer = PolymorphicSerializer(NavKey::class)
        for (key in allKeys) {
            val encoded = nav3Json.encodeToString(serializer, key)
            val decoded = nav3Json.decodeFromString(serializer, encoded)
            assertEquals(
                key,
                decoded,
                "Zero-reflection Nav3 polymorphic round-trip failed for ${key::class.simpleName}",
            )
        }
    }
}
