package com.fdbase.mobile.feature.kb

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.KbAttentionDoc
import com.fdbase.mobile.core.model.KbHealthOverview
import com.fdbase.mobile.core.model.KbProposal
import com.fdbase.mobile.core.model.KbSearchHit
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneMarkdownText
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import kotlinx.coroutines.flow.collectLatest
import kotlin.math.roundToInt

@Composable
fun KbRoute(
    spaceSlug: String,
    viewModel: KbViewModel,
    onBack: () -> Unit,
    onSessionExpired: () -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(spaceSlug) {
        viewModel.load(spaceSlug)
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collectLatest { effect ->
                when (effect) {
                    KbEffect.SessionExpired -> onSessionExpired()
                    is KbEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                }
            }
        }
    }

    KbScreen(
        state = state,
        onBack = onBack,
        onRefresh = { viewModel.load(spaceSlug) },
        onSelectTaxonomy = viewModel::selectTaxonomy,
        onSearchQueryChanged = viewModel::onSearchQueryChanged,
        onSubmitSearch = viewModel::submitSearch,
        onDecideProposal = { id, approve -> viewModel.decideProposal(id, approve) },
        onOpenHitPreview = viewModel::openHitPreview,
        onOpenProposalPreview = viewModel::openProposalPreview,
        onOpenAttentionDocPreview = viewModel::openAttentionDocPreview,
        onClosePreview = viewModel::closePreview,
        onDismissStatusNotice = viewModel::dismissStatusNotice,
        onOpenSpace = viewModel::openSpaceDeepLink,
        modifier = modifier,
    )
}

@Composable
fun KbScreen(
    state: KbUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSelectTaxonomy: (String?) -> Unit,
    onSearchQueryChanged: (String) -> Unit,
    onSubmitSearch: () -> Unit,
    onDecideProposal: (String, Boolean) -> Unit,
    onOpenHitPreview: (KbSearchHit) -> Unit,
    onOpenProposalPreview: (KbProposal) -> Unit,
    onOpenAttentionDocPreview: (KbAttentionDoc) -> Unit,
    onClosePreview: () -> Unit,
    onDismissStatusNotice: () -> Unit,
    onOpenSpace: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding()
            .imePadding()
            .testTag("kb_screen"),
    ) {
        ToneTopBar(
            title = "知识库",
            subtitle = "文档检索与知识治理",
            navigationIcon = {
                ToneIconButton(
                    onClick = onBack,
                    contentDescription = "返回",
                    modifier = Modifier.testTag("kb_back_button"),
                ) {
                    ToneText(text = "←", style = typography.lg, color = colors.ink)
                }
            },
            actions = {
                ToneIconButton(
                    onClick = onRefresh,
                    contentDescription = "刷新",
                    modifier = Modifier.testTag("kb_refresh_button"),
                ) {
                    ToneText(text = "↻", style = typography.lg, color = colors.ink)
                }
            },
        )

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .testTag("kb_list"),
            contentPadding = PaddingValues(
                horizontal = spacing.space4,
                vertical = spacing.space4,
            ),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            state.statusNotice?.let { notice ->
                item(key = "status_notice", contentType = "status_banner") {
                    ToneInlineBanner(
                        title = if (state.statusNoticeIsConflict) "提案存在冲突" else "操作已完成",
                        message = notice,
                        tone = if (state.statusNoticeIsConflict) ToneSemanticTone.Warning else ToneSemanticTone.Success,
                        actionLabel = if (state.statusNoticeIsConflict) "刷新核对" else "知道了",
                        onAction = if (state.statusNoticeIsConflict) onRefresh else onDismissStatusNotice,
                        modifier = Modifier.testTag("kb_status_banner"),
                    )
                }
            }

            if (state.isLoading && state.health == null && state.proposals.isEmpty()) {
                item(key = "loading", contentType = "loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = spacing.space8),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneSpinner(contentDescription = "正在加载知识库")
                    }
                }
            } else if (state.error != null && state.health == null && state.proposals.isEmpty()) {
                item(key = "error", contentType = "error") {
                    ToneHumanErrorView(
                        error = state.error,
                        onAction = onRefresh,
                    )
                }
            } else {
                state.health?.let { health ->
                    item(key = "health_overview", contentType = "health_card") {
                        KbHealthCard(health = health, onOpenSpace = onOpenSpace)
                    }
                }

                if (state.taxonomy.isNotEmpty()) {
                    item(key = "taxonomy_row", contentType = "taxonomy_row") {
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            ToneText(
                                text = "知识分类",
                                style = typography.sm,
                                color = colors.inkSecondary,
                            )
                            LazyRow(
                                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                            ) {
                                items(
                                    items = state.taxonomy,
                                    key = { it.id },
                                    contentType = { "taxonomy_chip" },
                                ) { term ->
                                    ToneChip(
                                        label = term.name.ifBlank { "未命名分类" },
                                        selected = state.selectedTaxonomySlug == term.slug,
                                        onClick = { onSelectTaxonomy(term.slug) },
                                        modifier = Modifier.testTag("kb_taxonomy_chip_${term.slug}"),
                                    )
                                }
                            }
                        }
                    }
                }

                item(key = "search_bar", contentType = "search_bar") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ToneTextField(
                            value = state.searchQuery,
                            onValueChange = onSearchQueryChanged,
                            placeholder = "搜索知识库片段、制度或操作手册",
                            singleLine = true,
                            onSubmit = onSubmitSearch,
                            modifier = Modifier
                                .weight(1f)
                                .testTag("kb_search_input"),
                        )
                        ToneButton(
                            label = "搜索",
                            onClick = onSubmitSearch,
                            variant = ToneButtonVariant.Primary,
                            loading = state.isSearching,
                            enabled = state.searchQuery.isNotBlank() && !state.isSearching,
                            modifier = Modifier.testTag("kb_search_submit"),
                        )
                    }
                }

                if (state.error != null) {
                    item(key = "inline_error", contentType = "inline_error") {
                        ToneHumanErrorView(
                            error = state.error,
                            onAction = onRefresh,
                        )
                    }
                }

                if (state.hasSearched) {
                    item(key = "search_header", contentType = "section_header") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneText(
                                text = "检索结果",
                                style = typography.lg,
                                color = colors.ink,
                            )
                            ToneBadge(
                                label = "${state.searchHits.size} 条",
                                tone = ToneSemanticTone.Info,
                                tabular = true,
                            )
                        }
                    }
                    if (state.searchHits.isEmpty()) {
                        item(key = "search_empty", contentType = "empty_state") {
                            ToneEmptyState(
                                title = "未找到相关知识片段",
                                description = "可以换个关键词重试，或点击上方分类标签浏览。",
                            )
                        }
                    } else {
                        items(
                            items = state.searchHits,
                            key = { it.chunkId },
                            contentType = { "search_hit" },
                        ) { hit ->
                            KbSearchHitCard(hit = hit, onClick = { onOpenHitPreview(hit) })
                        }
                    }
                }

                item(key = "proposals_header", contentType = "section_header") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ToneText(
                            text = "待治理提案",
                            style = typography.lg,
                            color = colors.ink,
                        )
                        ToneBadge(
                            label = "${state.proposals.size} 项",
                            tone = if (state.proposals.isNotEmpty()) ToneSemanticTone.Warning else ToneSemanticTone.Neutral,
                            tabular = true,
                        )
                    }
                }

                if (state.proposals.isEmpty()) {
                    item(key = "proposals_empty", contentType = "empty_state") {
                        ToneEmptyState(
                            title = "暂无待审批的知识提案",
                            description = "知识库当前状态平稳，有新的修订建议时会出现在这里。",
                        )
                    }
                } else {
                    items(
                        items = state.proposals,
                        key = { it.id },
                        contentType = { "proposal_card" },
                    ) { proposal ->
                        val activeAction = if (state.decidingProposalId == proposal.id) {
                            state.decidingAction
                        } else {
                            null
                        }
                        KbProposalCard(
                            proposal = proposal,
                            decidingAction = activeAction,
                            onPreview = { onOpenProposalPreview(proposal) },
                            onApprove = { onDecideProposal(proposal.id, true) },
                            onReject = { onDecideProposal(proposal.id, false) },
                        )
                    }
                }

                val attentionDocs = state.health?.attentionDocs.orEmpty()
                if (attentionDocs.isNotEmpty()) {
                    item(key = "attention_header", contentType = "section_header") {
                        ToneText(
                            text = "需关注文档",
                            style = typography.lg,
                            color = colors.ink,
                        )
                    }
                    items(
                        items = attentionDocs,
                        key = { it.fileId.ifBlank { it.relPath } },
                        contentType = { "attention_doc" },
                    ) { doc ->
                        KbAttentionDocCard(
                            doc = doc,
                            onClick = { onOpenAttentionDocPreview(doc) },
                        )
                    }
                }
            }
        }
    }

    val preview = state.previewDoc
    ToneBottomSheet(
        visible = preview != null,
        onDismissRequest = onClosePreview,
        title = preview?.title.orEmpty(),
    ) {
        if (preview != null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                if (preview.subtitle.isNotBlank()) {
                    ToneText(
                        text = preview.subtitle,
                        style = typography.caption,
                        color = colors.inkMuted,
                    )
                }
                ToneDivider(subtle = true)
                ToneMarkdownText(
                    markdown = preview.markdownContent,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(modifier = Modifier.height(spacing.space2))
                ToneButton(
                    label = "关闭",
                    onClick = onClosePreview,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("kb_preview_close"),
                )
            }
        }
    }
}

@Composable
private fun KbHealthCard(
    health: KbHealthOverview,
    onOpenSpace: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography

    ToneCard(modifier = Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = "健康概览",
                    style = typography.lg,
                    color = colors.ink,
                )
                ToneButton(
                    label = "查看空间",
                    onClick = onOpenSpace,
                    variant = ToneButtonVariant.Ghost,
                    modifier = Modifier.testTag("kb_open_space_button"),
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                MetricCell(label = "文档总数", value = health.totalDocs.toString())
                MetricCell(label = "新鲜度", value = "${health.freshnessRate}%")
                MetricCell(label = "待审提案", value = health.pendingProposalsCount.toString())
                MetricCell(label = "逾期复核", value = health.reviewOverdueCount.toString())
            }
        }
    }
}

@Composable
private fun MetricCell(label: String, value: String) {
    val colors = ToneTheme.colors
    val typography = ToneTheme.typography
    Column(horizontalAlignment = Alignment.Start) {
        ToneText(
            text = value,
            style = typography.xl.tabularNums(),
            color = colors.ink,
        )
        ToneText(
            text = label,
            style = typography.xs,
            color = colors.inkMuted,
        )
    }
}

@Composable
private fun KbSearchHitCard(
    hit: KbSearchHit,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val pct = (hit.score * 100.0).roundToInt().coerceIn(0, 100)

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .testTag("kb_search_hit_${hit.chunkId}"),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = hit.headingPath.ifBlank { hit.sourceUri.substringAfterLast('/').ifBlank { "知识片段" } },
                    style = typography.base,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (pct > 0) {
                    ToneBadge(
                        label = "$pct%",
                        tone = ToneSemanticTone.Info,
                        tabular = true,
                    )
                }
            }
            if (hit.snippet.isNotBlank()) {
                ToneText(
                    text = hit.snippet,
                    style = typography.caption,
                    color = colors.inkSecondary,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun KbProposalCard(
    proposal: KbProposal,
    decidingAction: KbProposalDecisionAction?,
    onPreview: () -> Unit,
    onApprove: () -> Unit,
    onReject: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val isDeciding = decidingAction != null
    val (riskLabel, riskTone) = formatRiskLevel(proposal.riskLevel)

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onPreview)
            .testTag("kb_proposal_card_${proposal.id}"),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = proposal.title.ifBlank { "知识修订建议" },
                    style = typography.base,
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                ToneBadge(
                    label = riskLabel,
                    tone = riskTone,
                )
            }
            if (!proposal.conflictReason.isNullOrBlank()) {
                ToneBadge(
                    label = "存在内容冲突，需核对",
                    tone = ToneSemanticTone.Warning,
                )
            }
            if (proposal.rationale.isNotBlank()) {
                ToneText(
                    text = proposal.rationale,
                    style = typography.caption,
                    color = colors.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (proposal.targetRelPath.isNotBlank()) {
                ToneText(
                    text = proposal.targetRelPath,
                    style = typography.xs,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                ToneButton(
                    label = "查看详情",
                    onClick = onPreview,
                    variant = ToneButtonVariant.Ghost,
                    enabled = !isDeciding,
                )
                Spacer(modifier = Modifier.weight(1f))
                ToneButton(
                    label = "忽略",
                    onClick = onReject,
                    variant = ToneButtonVariant.Secondary,
                    loading = decidingAction == KbProposalDecisionAction.REJECT,
                    enabled = !isDeciding,
                    modifier = Modifier.testTag("kb_proposal_reject_${proposal.id}"),
                )
                ToneButton(
                    label = "批准",
                    onClick = onApprove,
                    variant = ToneButtonVariant.Secondary,
                    loading = decidingAction == KbProposalDecisionAction.APPROVE,
                    enabled = !isDeciding,
                    modifier = Modifier.testTag("kb_proposal_approve_${proposal.id}"),
                )
            }
        }
    }
}

@Composable
private fun KbAttentionDocCard(
    doc: KbAttentionDoc,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val reviewLabel = KbViewModel.formatReviewState(doc.reviewState)

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .testTag("kb_attention_doc_${doc.fileId.ifBlank { doc.relPath }}"),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(spacing.space1),
            ) {
                ToneText(
                    text = doc.name.ifBlank { doc.relPath.substringAfterLast('/') },
                    style = typography.base,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                ToneText(
                    text = doc.relPath,
                    style = typography.xs,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            ToneBadge(
                label = reviewLabel,
                tone = if (reviewLabel == "已逾期") ToneSemanticTone.Danger else ToneSemanticTone.Warning,
            )
        }
    }
}

private fun formatRiskLevel(raw: String): Pair<String, ToneSemanticTone> = when (raw.trim().lowercase()) {
    "l3", "high", "critical" -> "高风险" to ToneSemanticTone.Danger
    "l2", "medium", "moderate" -> "中风险" to ToneSemanticTone.Warning
    "l1", "low" -> "低风险" to ToneSemanticTone.Info
    else -> "常规修订" to ToneSemanticTone.Neutral
}
