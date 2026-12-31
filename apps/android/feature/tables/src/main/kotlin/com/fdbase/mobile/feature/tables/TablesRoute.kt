package com.fdbase.mobile.feature.tables

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.WorkspaceTableField
import com.fdbase.mobile.core.model.WorkspaceTableRecord
import com.fdbase.mobile.core.tone.LocalToneContentColor
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import kotlinx.coroutines.flow.collectLatest

@Composable
fun TablesRoute(
    spaceSlug: String,
    initialTableId: String?,
    viewModel: TablesViewModel,
    onBack: () -> Unit,
    onSessionExpired: () -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(spaceSlug, initialTableId) {
        viewModel.load(spaceSlug, initialTableId)
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collectLatest { effect ->
                when (effect) {
                    TablesEffect.SessionExpired -> onSessionExpired()
                    is TablesEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                }
            }
        }
    }

    TablesScreen(
        state = state,
        onBack = onBack,
        onRefresh = { viewModel.load(spaceSlug, state.selectedTableId) },
        onSelectTable = viewModel::selectTable,
        onSelectView = viewModel::selectView,
        onSearchQueryChanged = viewModel::onSearchQueryChanged,
        onSubmitSearch = viewModel::submitSearch,
        onSelectRecord = viewModel::inspectRecord,
        onCloseRecord = viewModel::closeRecordInspector,
        onOpenSpace = viewModel::openSpaceDeepLink,
        onSetDisplayMode = viewModel::setDisplayMode,
        onLoadMore = viewModel::loadMoreRecords,
        modifier = modifier,
    )
}

@Composable
fun TablesScreen(
    state: TablesUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSelectTable: (String) -> Unit,
    onSelectView: (String) -> Unit,
    onSearchQueryChanged: (String) -> Unit,
    onSubmitSearch: () -> Unit,
    onSelectRecord: (WorkspaceTableRecord) -> Unit,
    onCloseRecord: () -> Unit,
    onOpenSpace: () -> Unit,
    modifier: Modifier = Modifier,
    onSetDisplayMode: (TablesDisplayMode) -> Unit = {},
    onLoadMore: () -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val orderedFields = remember(state.fields) { state.fields.sortedBy { it.position } }
    val headerSubtitle = state.selectedTable?.name?.takeIf { it.isNotBlank() } ?: "结构化数据"

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding()
            .imePadding(),
    ) {
        ToneTopBar(
            title = "多维表",
            subtitle = headerSubtitle,
            navigationIcon = {
                ToneIconButton(
                    onClick = onBack,
                    contentDescription = "返回",
                    modifier = Modifier.semantics { testTag = "tables_back_button" },
                ) {
                    TablesBackIcon()
                }
            },
            actions = {
                ToneIconButton(
                    onClick = onRefresh,
                    contentDescription = "刷新多维表",
                    modifier = Modifier.semantics { testTag = "tables_refresh_button" },
                ) {
                    TablesRefreshIcon()
                }
            },
        )

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .semantics { testTag = "tables_list" },
            contentPadding = PaddingValues(
                horizontal = spacing.space4,
                vertical = spacing.space4,
            ),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            if (state.isLoading && state.tables.isEmpty()) {
                item(key = "loading_tables", contentType = "loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = spacing.space8),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneSpinner(contentDescription = "正在加载数据表")
                    }
                }
            } else if (state.error != null && state.tables.isEmpty()) {
                item(key = "error_tables", contentType = "error") {
                    ToneHumanErrorView(
                        error = state.error,
                        onAction = onRefresh,
                    )
                }
            } else if (state.tables.isEmpty()) {
                item(key = "empty_tables", contentType = "empty") {
                    ToneEmptyState(
                        title = "当前空间还没有数据表",
                        description = "在桌面端创建多维表后，可在这里随时查阅与筛选记录。",
                        actionLabel = "返回空间",
                        onAction = onOpenSpace,
                    )
                }
            } else {
                item(key = "table_selector", contentType = "table_selector") {
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                        items(state.tables, key = { it.id }, contentType = { "table_chip" }) { tbl ->
                            ToneChip(
                                label = tbl.name.ifBlank { "未命名数据表" },
                                selected = state.selectedTableId == tbl.id,
                                onClick = { onSelectTable(tbl.id) },
                                modifier = Modifier.semantics { testTag = "tables_table_chip_${tbl.id}" },
                            )
                        }
                    }
                }

                if (state.views.size > 1) {
                    item(key = "view_selector", contentType = "view_selector") {
                        LazyRow(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            items(state.views, key = { it.id }, contentType = { "view_chip" }) { view ->
                                ToneChip(
                                    label = view.name.ifBlank { "默认视图" },
                                    selected = state.selectedViewId == view.id,
                                    onClick = { onSelectView(view.id) },
                                    modifier = Modifier.semantics { testTag = "tables_view_chip_${view.id}" },
                                )
                            }
                        }
                    }
                }

                item(key = "record_search", contentType = "search_bar") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ToneTextField(
                            value = state.searchQuery,
                            onValueChange = onSearchQueryChanged,
                            placeholder = "筛选表内记录关键词",
                            singleLine = true,
                            onSubmit = onSubmitSearch,
                            modifier = Modifier
                                .weight(1f)
                                .semantics { testTag = "tables_search_input" },
                        )
                        ToneButton(
                            label = "筛选",
                            onClick = onSubmitSearch,
                            variant = ToneButtonVariant.Primary,
                            loading = state.isLoadingRecords,
                            enabled = !state.isLoadingRecords,
                            modifier = Modifier.semantics { testTag = "tables_search_submit" },
                        )
                    }
                }

                if (state.error != null) {
                    item(key = "inline_error", contentType = "error") {
                        ToneHumanErrorView(
                            error = state.error,
                            onAction = onRefresh,
                        )
                    }
                }

                if (state.isLoadingRecords && state.records.isEmpty()) {
                    item(key = "loading_records", contentType = "loading") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = spacing.space6),
                            contentAlignment = Alignment.Center,
                        ) {
                            ToneSpinner(contentDescription = "正在加载记录")
                        }
                    }
                } else if (state.records.isEmpty()) {
                    item(key = "empty_records", contentType = "empty") {
                        ToneEmptyState(
                            title = "暂无匹配记录",
                            description = "可以清空筛选词或切换其他数据表查看。",
                        )
                    }
                } else {
                    item(key = "records_header", contentType = "records_header") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                modifier = Modifier.weight(1f),
                            ) {
                                ToneText(
                                    text = state.selectedView?.name?.takeIf { it.isNotBlank() }
                                        ?: state.selectedTable?.name?.ifBlank { "记录列表" }
                                        ?: "记录列表",
                                    style = typography.lg,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                ToneBadge(
                                    label = "共 ${state.totalRecords.coerceAtLeast(state.records.size)} 条",
                                    tone = ToneSemanticTone.Neutral,
                                    tabular = true,
                                )
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(spacing.space1)) {
                                ToneChip(
                                    label = "卡片",
                                    selected = state.displayMode == TablesDisplayMode.CARDS,
                                    onClick = { onSetDisplayMode(TablesDisplayMode.CARDS) },
                                    modifier = Modifier.semantics { testTag = "tables_mode_cards" },
                                )
                                ToneChip(
                                    label = "紧凑表格",
                                    selected = state.displayMode == TablesDisplayMode.COMPACT_GRID,
                                    onClick = { onSetDisplayMode(TablesDisplayMode.COMPACT_GRID) },
                                    modifier = Modifier.semantics { testTag = "tables_mode_grid" },
                                )
                            }
                        }
                    }

                    if (state.displayMode == TablesDisplayMode.COMPACT_GRID) {
                        item(key = "compact_grid", contentType = "compact_grid") {
                            CompactRecordsGrid(
                                records = state.records,
                                fields = orderedFields,
                                primaryFieldId = state.selectedTable?.primaryFieldId,
                                onSelectRecord = onSelectRecord,
                            )
                        }
                    } else {
                        items(
                            items = state.records,
                            key = { it.id },
                            contentType = { "record_card" },
                        ) { record ->
                            TableRecordCard(
                                record = record,
                                fields = orderedFields,
                                primaryFieldId = state.selectedTable?.primaryFieldId,
                                onClick = { onSelectRecord(record) },
                            )
                        }
                    }

                    if (state.hasMoreRecords) {
                        item(key = "load_more_records", contentType = "load_more") {
                            ToneButton(
                                label = "加载更多记录",
                                onClick = onLoadMore,
                                variant = ToneButtonVariant.Secondary,
                                loading = state.isLoadingMore,
                                enabled = !state.isLoadingMore && !state.isLoadingRecords,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .semantics { testTag = "tables_load_more_btn" },
                            )
                        }
                    }
                }
            }
        }
    }

    val detailRecord = state.selectedRecord
    ToneBottomSheet(
        visible = detailRecord != null,
        onDismissRequest = onCloseRecord,
        title = detailRecord?.let { rec ->
            resolveRecordTitle(rec, orderedFields, state.selectedTable?.primaryFieldId)
        }.orEmpty(),
    ) {
        if (detailRecord != null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                if (detailRecord.autoNumber > 0) {
                    ToneBadge(
                        label = "#${detailRecord.autoNumber}",
                        tone = ToneSemanticTone.Neutral,
                        tabular = true,
                    )
                }
                if (orderedFields.isNotEmpty()) {
                    orderedFields.forEachIndexed { idx, field ->
                        val rawVal = detailRecord.valueFor(field)
                        val displayVal = if (field.sensitive && rawVal.isNotBlank()) "已脱敏" else rawVal.ifBlank { "-" }
                        FieldValueRow(
                            label = displayFieldLabel(field, idx),
                            value = displayVal,
                            numeric = field.isNumeric,
                        )
                        ToneDivider(subtle = true)
                    }
                } else {
                    detailRecord.cells.entries.forEachIndexed { idx, (_, v) ->
                        FieldValueRow(label = "字段 ${idx + 1}", value = v.ifBlank { "-" }, numeric = false)
                        ToneDivider(subtle = true)
                    }
                }
                Spacer(modifier = Modifier.height(spacing.space2))
                ToneButton(
                    label = "关闭",
                    onClick = onCloseRecord,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTag = "tables_inspector_close" },
                )
            }
        }
    }
}

@Composable
private fun CompactRecordsGrid(
    records: List<WorkspaceTableRecord>,
    fields: List<WorkspaceTableField>,
    primaryFieldId: String?,
    onSelectRecord: (WorkspaceTableRecord) -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val shape = ToneTheme.shapes.lg
    val scrollState = rememberScrollState()
    val visibleFields = remember(fields, primaryFieldId) {
        if (fields.isEmpty()) {
            emptyList()
        } else {
            val primary = fields.firstOrNull { it.id == primaryFieldId }
            val rest = fields.filterNot { it.id == primaryFieldId }
            if (primary != null) listOf(primary) + rest else fields
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.bgSurface, shape)
            .border(1.dp, colors.border, shape)
            .horizontalScroll(scrollState)
            .semantics { testTag = "tables_compact_grid" },
    ) {
        // Header row
        Row(
            modifier = Modifier
                .background(colors.bgSubtle)
                .padding(horizontal = spacing.space3, vertical = spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            ToneText(
                text = "编号",
                style = typography.xs.tabularNums(),
                color = colors.inkMuted,
                maxLines = 1,
                modifier = Modifier.width(56.dp),
            )
            if (visibleFields.isNotEmpty()) {
                visibleFields.forEachIndexed { idx, field ->
                    ToneText(
                        text = displayFieldLabel(field, idx),
                        style = typography.xs,
                        color = colors.inkSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.width(if (idx == 0) 152.dp else 120.dp),
                    )
                }
            } else {
                ToneText(
                    text = "记录内容",
                    style = typography.xs,
                    color = colors.inkSecondary,
                    maxLines = 1,
                    modifier = Modifier.width(200.dp),
                )
            }
        }
        ToneDivider()

        records.forEachIndexed { rowIndex, record ->
            Row(
                modifier = Modifier
                    .defaultMinSize(minHeight = spacing.minTouchTarget)
                    .clickable(role = Role.Button, onClick = { onSelectRecord(record) })
                    .padding(horizontal = spacing.space3, vertical = spacing.space2)
                    .semantics { testTag = "tables_grid_row_${record.id}" },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                ToneText(
                    text = if (record.autoNumber > 0) "#${record.autoNumber}" else "#${rowIndex + 1}",
                    style = typography.xs.tabularNums(),
                    color = colors.inkMuted,
                    maxLines = 1,
                    modifier = Modifier.width(56.dp),
                )
                if (visibleFields.isNotEmpty()) {
                    visibleFields.forEachIndexed { idx, field ->
                        val raw = record.valueFor(field)
                        val display = if (field.sensitive && raw.isNotBlank()) "已脱敏" else raw.ifBlank { "-" }
                        ToneText(
                            text = display,
                            style = if (field.isNumeric) typography.sm.tabularNums() else typography.sm,
                            color = if (idx == 0) colors.ink else colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.width(if (idx == 0) 152.dp else 120.dp),
                        )
                    }
                } else {
                    ToneText(
                        text = resolveRecordTitle(record, fields, primaryFieldId),
                        style = typography.sm,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.width(200.dp),
                    )
                }
            }
            if (rowIndex < records.lastIndex) {
                ToneDivider(subtle = true)
            }
        }
    }
}

@Composable
private fun TableRecordCard(
    record: WorkspaceTableRecord,
    fields: List<WorkspaceTableField>,
    primaryFieldId: String?,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val title = resolveRecordTitle(record, fields, primaryFieldId)
    val secondaryFields = fields.filterNot { it.id == primaryFieldId }.take(3)

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { testTag = "tables_record_card_${record.id}" },
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = title,
                    style = typography.base,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (record.autoNumber > 0) {
                    ToneBadge(
                        label = "#${record.autoNumber}",
                        tone = ToneSemanticTone.Neutral,
                        tabular = true,
                    )
                }
            }
            secondaryFields.forEachIndexed { idx, field ->
                val raw = record.valueFor(field)
                val value = if (field.sensitive && raw.isNotBlank()) "已脱敏" else raw.ifBlank { "-" }
                FieldValueRow(
                    label = displayFieldLabel(field, idx),
                    value = value,
                    numeric = field.isNumeric,
                )
            }
        }
    }
}

@Composable
private fun FieldValueRow(
    label: String,
    value: String,
    numeric: Boolean,
) {
    val colors = ToneTheme.colors
    val typography = ToneTheme.typography
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ToneText(
            text = label,
            style = typography.xs,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        ToneText(
            text = value,
            style = if (numeric) typography.sm.tabularNums() else typography.sm,
            color = colors.inkSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun displayFieldLabel(field: WorkspaceTableField, index: Int): String =
    field.name.ifBlank { "字段 ${index + 1}" }

private fun resolveRecordTitle(
    record: WorkspaceTableRecord,
    fields: List<WorkspaceTableField>,
    primaryFieldId: String?,
): String {
    val primaryField = fields.firstOrNull { it.id == primaryFieldId } ?: fields.firstOrNull()
    val fromPrimary = primaryField?.let { record.valueFor(it) }?.takeIf { it.isNotBlank() }
    if (fromPrimary != null) return fromPrimary
    val firstCell = record.cells.values.firstOrNull { it.isNotBlank() }
    if (firstCell != null) return firstCell
    return if (record.autoNumber > 0) "记录 #${record.autoNumber}" else "未命名记录"
}

@Composable
private fun TablesBackIcon() {
    val tint = LocalToneContentColor.current
    Canvas(modifier = Modifier.size(18.dp)) {
        val sw = 1.5.dp.toPx()
        drawLine(tint, Offset(size.width * 0.65f, size.height * 0.2f), Offset(size.width * 0.3f, size.height * 0.5f), sw, StrokeCap.Round)
        drawLine(tint, Offset(size.width * 0.3f, size.height * 0.5f), Offset(size.width * 0.65f, size.height * 0.8f), sw, StrokeCap.Round)
    }
}

@Composable
private fun TablesRefreshIcon() {
    val tint = LocalToneContentColor.current
    Canvas(modifier = Modifier.size(18.dp)) {
        val sw = 1.5.dp.toPx()
        val inset = 2.dp.toPx()
        drawArc(
            color = tint,
            startAngle = -55f,
            sweepAngle = 290f,
            useCenter = false,
            topLeft = Offset(inset, inset),
            size = Size(size.width - inset * 2f, size.height - inset * 2f),
            style = Stroke(width = sw, cap = StrokeCap.Round),
        )
        drawLine(
            color = tint,
            start = Offset(size.width * 0.72f, size.height * 0.14f),
            end = Offset(size.width * 0.84f, size.height * 0.32f),
            strokeWidth = sw,
            cap = StrokeCap.Round,
        )
    }
}
