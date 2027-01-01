package com.fdbase.mobile.navigation

import androidx.navigation3.runtime.NavKey
import androidx.savedstate.serialization.SavedStateConfiguration
import com.fdbase.mobile.core.model.FdbRoute
import kotlinx.serialization.Serializable
import kotlinx.serialization.modules.SerializersModule
import kotlinx.serialization.modules.polymorphic

/**
 * Navigation 3 [NavKey] definitions mirroring [FdbRoute] for authenticated shell destinations.
 */
@Serializable
sealed interface FdbNavKey : NavKey {
    @Serializable
    data object Hub : FdbNavKey

    @Serializable
    data class Chat(val conversationId: String? = null) : FdbNavKey

    @Serializable
    data object Approvals : FdbNavKey

    @Serializable
    data class ApprovalDetail(val approvalId: String) : FdbNavKey

    @Serializable
    data object Spaces : FdbNavKey

    @Serializable
    data class SpaceDetail(val slug: String) : FdbNavKey

    @Serializable
    data object Settings : FdbNavKey

    @Serializable
    data object VoiceCapture : FdbNavKey

    @Serializable
    data class ExtensionView(
        val pluginSlug: String,
        val slotId: String? = null,
    ) : FdbNavKey

    @Serializable
    data class KnowledgeBase(val spaceSlug: String) : FdbNavKey

    @Serializable
    data class Tables(
        val spaceSlug: String,
        val tableId: String? = null,
    ) : FdbNavKey

    @Serializable
    data class Calendar(val spaceSlug: String? = null) : FdbNavKey

    @Serializable
    data class Ontology(
        val spaceSlug: String,
        val namespace: String? = null,
    ) : FdbNavKey

    @Serializable
    data class Memory(val spaceSlug: String) : FdbNavKey
}

/**
 * Explicit zero-reflection polymorphic [SerializersModule] registering every [FdbNavKey] subtype
 * under [NavKey] so Navigation 3 process-death restoration stays 100% safe under R8 fullMode.
 */
val FdbNavKeySerializersModule: SerializersModule = SerializersModule {
    polymorphic(NavKey::class) {
        subclass(FdbNavKey.Hub::class, FdbNavKey.Hub.serializer())
        subclass(FdbNavKey.Chat::class, FdbNavKey.Chat.serializer())
        subclass(FdbNavKey.Approvals::class, FdbNavKey.Approvals.serializer())
        subclass(FdbNavKey.ApprovalDetail::class, FdbNavKey.ApprovalDetail.serializer())
        subclass(FdbNavKey.Spaces::class, FdbNavKey.Spaces.serializer())
        subclass(FdbNavKey.SpaceDetail::class, FdbNavKey.SpaceDetail.serializer())
        subclass(FdbNavKey.Settings::class, FdbNavKey.Settings.serializer())
        subclass(FdbNavKey.VoiceCapture::class, FdbNavKey.VoiceCapture.serializer())
        subclass(FdbNavKey.ExtensionView::class, FdbNavKey.ExtensionView.serializer())
        subclass(FdbNavKey.KnowledgeBase::class, FdbNavKey.KnowledgeBase.serializer())
        subclass(FdbNavKey.Tables::class, FdbNavKey.Tables.serializer())
        subclass(FdbNavKey.Calendar::class, FdbNavKey.Calendar.serializer())
        subclass(FdbNavKey.Ontology::class, FdbNavKey.Ontology.serializer())
        subclass(FdbNavKey.Memory::class, FdbNavKey.Memory.serializer())
    }
}

val FdbNavSavedStateConfiguration: SavedStateConfiguration = SavedStateConfiguration {
    serializersModule = FdbNavKeySerializersModule
}

fun FdbRoute.toShellNavKey(): FdbNavKey? = when (this) {
    FdbRoute.Hub -> FdbNavKey.Hub
    is FdbRoute.Chat -> FdbNavKey.Chat(conversationId = conversationId)
    FdbRoute.Approvals -> FdbNavKey.Approvals
    is FdbRoute.ApprovalDetail -> FdbNavKey.ApprovalDetail(approvalId = approvalId)
    FdbRoute.Spaces -> FdbNavKey.Spaces
    is FdbRoute.SpaceDetail -> FdbNavKey.SpaceDetail(slug = slug)
    FdbRoute.Settings -> FdbNavKey.Settings
    FdbRoute.VoiceCapture -> FdbNavKey.VoiceCapture
    is FdbRoute.ExtensionView -> FdbNavKey.ExtensionView(pluginSlug = pluginSlug, slotId = slotId)
    is FdbRoute.KnowledgeBase -> FdbNavKey.KnowledgeBase(spaceSlug = spaceSlug)
    is FdbRoute.Tables -> FdbNavKey.Tables(spaceSlug = spaceSlug, tableId = tableId)
    is FdbRoute.Calendar -> FdbNavKey.Calendar(spaceSlug = spaceSlug)
    is FdbRoute.Ontology -> FdbNavKey.Ontology(spaceSlug = spaceSlug, namespace = namespace)
    is FdbRoute.Memory -> FdbNavKey.Memory(spaceSlug = spaceSlug)
    FdbRoute.Onboarding,
    is FdbRoute.PairConfirm,
    is FdbRoute.AuthCallback -> null
}
