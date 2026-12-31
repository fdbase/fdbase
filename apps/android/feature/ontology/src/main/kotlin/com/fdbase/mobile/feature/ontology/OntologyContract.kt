package com.fdbase.mobile.feature.ontology

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyActionTypeDef
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologySchemaSummary
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.ImmutableMap
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.persistentMapOf

@Immutable
data class OntologyUiState(
    val spaceSlug: String = "",
    val isLoading: Boolean = false,
    val isQueryingObjects: Boolean = false,
    val isLoadingDetail: Boolean = false,
    val isExecutingAction: Boolean = false,
    val schemas: ImmutableList<OntologySchemaSummary> = persistentListOf(),
    val selectedNamespace: String? = null,
    val selectedObjectType: String? = null,
    val searchQuery: String = "",
    val objects: ImmutableList<OntologyObjectInstance> = persistentListOf(),
    val totalObjects: Int = 0,
    val inspectedObject: OntologyObjectInstance? = null,
    val detailError: HumanError? = null,
    val activeAction: OntologyActionTypeDef? = null,
    val actionParams: ImmutableMap<String, String> = persistentMapOf(),
    val dryRun: Boolean = true,
    val pendingHighRiskConfirmation: Boolean = false,
    val lastActionOutcome: OntologyActionOutcome? = null,
    val actionError: HumanError? = null,
    val error: HumanError? = null,
) {
    val activeSchema: OntologySchemaSummary?
        get() = schemas.firstOrNull { it.namespace == selectedNamespace } ?: schemas.firstOrNull()

    val filteredObjects: List<OntologyObjectInstance>
        get() {
            val q = searchQuery.trim()
            if (q.isEmpty()) return objects
            return objects.filter { obj ->
                obj.title.contains(q, ignoreCase = true) ||
                    obj.id.contains(q, ignoreCase = true) ||
                    obj.properties.values.any { v -> v.contains(q, ignoreCase = true) }
            }
        }
}

sealed interface OntologyEffect {
    data object SessionExpired : OntologyEffect
    data class OpenApprovalDetail(val approvalId: String) : OntologyEffect
    data class OpenDeepLink(val uri: String) : OntologyEffect
}
