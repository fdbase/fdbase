package com.fdbase.mobile.feature.kb

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposal
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.model.KbTaxonomyTerm
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

enum class KbProposalDecisionAction {
    APPROVE,
    REJECT,
}

@Immutable
data class KbInlineDocPreview(
    val title: String,
    val subtitle: String,
    val markdownContent: String,
    val sourcePath: String? = null,
)

@Immutable
data class KbUiState(
    val spaceSlug: String = "",
    val isLoading: Boolean = false,
    val isSearching: Boolean = false,
    val decidingProposalId: String? = null,
    val decidingAction: KbProposalDecisionAction? = null,
    val health: KbHealthOverview? = null,
    val taxonomy: ImmutableList<KbTaxonomyTerm> = persistentListOf(),
    val selectedTaxonomySlug: String? = null,
    val searchQuery: String = "",
    val searchHits: ImmutableList<KbSearchHit> = persistentListOf(),
    val hasSearched: Boolean = false,
    val proposals: ImmutableList<KbProposal> = persistentListOf(),
    val previewDoc: KbInlineDocPreview? = null,
    val statusNotice: String? = null,
    val statusNoticeIsConflict: Boolean = false,
    val error: HumanError? = null,
)

sealed interface KbEffect {
    data class OpenDeepLink(val uri: String) : KbEffect
    data object SessionExpired : KbEffect
}
