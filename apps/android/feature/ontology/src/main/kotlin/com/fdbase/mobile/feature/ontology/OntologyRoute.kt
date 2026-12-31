package com.fdbase.mobile.feature.ontology

import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.OntologyActionOutcome
import com.fdbase.mobile.core.model.OntologyActionParamDef
import com.fdbase.mobile.core.model.OntologyActionTypeDef
import com.fdbase.mobile.core.model.OntologyObjectInstance
import com.fdbase.mobile.core.model.OntologyObjectTypeDef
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
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneSwitch
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import kotlinx.coroutines.flow.collectLatest

@Composable
fun OntologyRoute(
    spaceSlug: String,
    initialNamespace: String?,
    viewModel: OntologyViewModel,
    onBack: () -> Unit,
    onSessionExpired: () -> Unit,
    onOpenApprovalDetail: (String) -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(spaceSlug, initialNamespace) {
        viewModel.load(spaceSlug = spaceSlug, initialNamespace = initialNamespace)
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collectLatest { effect ->
                when (effect) {
                    OntologyEffect.SessionExpired -> onSessionExpired()
                    is OntologyEffect.OpenApprovalDetail -> onOpenApprovalDetail(effect.approvalId)
                    is OntologyEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                }
            }
        }
    }

    OntologyScreen(
        state = state,
        onBack = onBack,
        onRefresh = { viewModel.load(spaceSlug, state.selectedNamespace) },
        onSelectNamespace = viewModel::selectNamespace,
        onSelectObjectType = viewModel::selectObjectType,
        onSearchQueryChanged = viewModel::onSearchQueryChanged,
        onInspectObject = viewModel::inspectObject,
        onCloseInspector = viewModel::closeInspector,
        onOpenAction = { action, obj -> viewModel.openActionRunner(action, obj) },
        onCloseAction = viewModel::closeActionRunner,
        onActionParamChanged = viewModel::onActionParamChanged,
        onDryRunChanged = viewModel::onDryRunChanged,
        onRequestExecute = viewModel::requestExecuteAction,
        onConfirmHighRisk = viewModel::confirmHighRiskAction,
        onCancelHighRisk = viewModel::cancelHighRiskConfirmation,
        onOpenApproval = viewModel::openApproval,
        onOpenSpace = viewModel::openSpaceDeepLink,
        onDismissActionError = viewModel::dismissActionError,
        onDismissDetailError = viewModel::dismissDetailError,
        modifier = modifier,
    )
}

@Composable
fun OntologyScreen(
    state: OntologyUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSelectNamespace: (String) -> Unit,
    onSelectObjectType: (String) -> Unit,
    onSearchQueryChanged: (String) -> Unit,
    onInspectObject: (OntologyObjectInstance) -> Unit,
    onCloseInspector: () -> Unit,
    onOpenAction: (OntologyActionTypeDef, OntologyObjectInstance?) -> Unit,
    onCloseAction: () -> Unit,
    onActionParamChanged: (String, String) -> Unit,
    onDryRunChanged: (Boolean) -> Unit,
    onRequestExecute: () -> Unit,
    onConfirmHighRisk: () -> Unit,
    onCancelHighRisk: () -> Unit,
    onOpenApproval: (String) -> Unit,
    onOpenSpace: () -> Unit,
    modifier: Modifier = Modifier,
    onDismissActionError: () -> Unit = {},
    onDismissDetailError: () -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val activeSchema = state.activeSchema
    val visibleObjects = remember(state.objects, state.searchQuery) { state.filteredObjects }
    val selectedObjectTypeLabel = remember(activeSchema, state.selectedObjectType) {
        activeSchema?.objectTypes
            ?.firstOrNull { it.name == state.selectedObjectType }
            ?.let { displayObjectTypeName(it) }
            ?: "空间本体"
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding()
            .imePadding(),
    ) {
        ToneTopBar(
            title = "本体对象",
            subtitle = selectedObjectTypeLabel,
            navigationIcon = {
                ToneIconButton(
                    onClick = onBack,
                    contentDescription = "返回",
                    modifier = Modifier.semantics { testTag = "ontology_back_button" },
                ) {
                    OntologyBackIcon()
                }
            },
            actions = {
                ToneIconButton(
                    onClick = onRefresh,
                    contentDescription = "刷新本体对象",
                    modifier = Modifier.semantics { testTag = "ontology_refresh_button" },
                ) {
                    OntologyRefreshIcon()
                }
            },
        )

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .semantics { testTag = "ontology_list" },
            contentPadding = PaddingValues(
                horizontal = spacing.space4,
                vertical = spacing.space4,
            ),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            if (state.isLoading && state.schemas.isEmpty()) {
                item(key = "loading", contentType = "loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = spacing.space8),
                        contentAlignment = Alignment.Center,
                    ) {
                        ToneSpinner(contentDescription = "正在加载本体模型")
                    }
                }
            } else if (state.error != null && state.schemas.isEmpty()) {
                item(key = "error", contentType = "error") {
                    ToneHumanErrorView(
                        error = state.error,
                        onAction = onRefresh,
                    )
                }
            } else if (state.schemas.isEmpty()) {
                item(key = "empty_schemas", contentType = "empty") {
                    ToneEmptyState(
                        title = "当前空间尚未配置本体模型",
                        description = "定义对象类型与受控动作后，可在这里浏览业务对象并安全触发动作。",
                        actionLabel = "返回空间",
                        onAction = onOpenSpace,
                    )
                }
            } else {
                if (state.schemas.size > 1) {
                    item(key = "namespaces", contentType = "namespaces") {
                        LazyRow(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            itemsIndexed(
                                items = state.schemas,
                                key = { _, item -> item.namespace },
                                contentType = { _, _ -> "namespace_chip" },
                            ) { idx, schema ->
                                ToneChip(
                                    label = formatNamespaceLabel(schema.namespace, idx),
                                    selected = state.selectedNamespace == schema.namespace,
                                    onClick = { onSelectNamespace(schema.namespace) },
                                    modifier = Modifier.semantics { testTag = "ontology_namespace_${schema.namespace}" },
                                )
                            }
                        }
                    }
                }

                if (activeSchema != null && activeSchema.objectTypes.isNotEmpty()) {
                    item(key = "object_types", contentType = "object_types") {
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            ToneText(
                                text = "对象类型",
                                style = typography.sm,
                                color = colors.inkSecondary,
                            )
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                                items(
                                    items = activeSchema.objectTypes,
                                    key = { it.name },
                                    contentType = { "object_type_chip" },
                                ) { objType ->
                                    ToneChip(
                                        label = displayObjectTypeName(objType),
                                        selected = state.selectedObjectType == objType.name,
                                        onClick = { onSelectObjectType(objType.name) },
                                        modifier = Modifier.semantics { testTag = "ontology_type_${objType.name}" },
                                    )
                                }
                            }
                        }
                    }
                }

                if (activeSchema != null && activeSchema.actionTypes.isNotEmpty()) {
                    item(key = "actions_section", contentType = "actions_section") {
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            ToneText(
                                text = "可执行动作",
                                style = typography.sm,
                                color = colors.inkSecondary,
                            )
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                                items(
                                    items = activeSchema.actionTypes,
                                    key = { it.name },
                                    contentType = { "action_card" },
                                ) { action ->
                                    ToneCard(
                                        modifier = Modifier
                                            .defaultMinSize(minHeight = spacing.minTouchTarget)
                                            .clickable(role = Role.Button) { onOpenAction(action, null) }
                                            .semantics { testTag = "ontology_action_chip_${action.name}" },
                                        contentPadding = PaddingValues(
                                            horizontal = spacing.space3,
                                            vertical = spacing.space2,
                                        ),
                                    ) {
                                        Row(
                                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            ToneText(
                                                text = displayActionName(action),
                                                style = typography.sm,
                                                color = colors.ink,
                                            )
                                            ToneBadge(
                                                label = if (action.isHighRisk) "高风险" else "常规",
                                                tone = if (action.isHighRisk) ToneSemanticTone.Warning else ToneSemanticTone.Info,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                item(key = "search_bar", contentType = "search_bar") {
                    ToneTextField(
                        value = state.searchQuery,
                        onValueChange = onSearchQueryChanged,
                        placeholder = "按对象名称、编号或属性值筛选",
                        singleLine = true,
                        modifier = Modifier.semantics { testTag = "ontology_search_input" },
                    )
                }

                if (state.error != null) {
                    item(key = "inline_error", contentType = "error") {
                        ToneHumanErrorView(
                            error = state.error,
                            onAction = onRefresh,
                        )
                    }
                }

                if (state.isQueryingObjects && state.objects.isEmpty()) {
                    item(key = "querying_objects", contentType = "loading") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = spacing.space6),
                            contentAlignment = Alignment.Center,
                        ) {
                            ToneSpinner(contentDescription = "正在查询对象实例")
                        }
                    }
                } else {
                    item(key = "objects_header", contentType = "objects_header") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneText(
                                text = "对象实例",
                                style = typography.lg,
                                color = colors.ink,
                            )
                            ToneBadge(
                                label = "${visibleObjects.size} / ${state.totalObjects.coerceAtLeast(visibleObjects.size)}",
                                tone = ToneSemanticTone.Neutral,
                                tabular = true,
                            )
                        }
                    }

                    if (visibleObjects.isEmpty()) {
                        item(key = "empty_objects", contentType = "empty") {
                            ToneEmptyState(
                                title = "未找到匹配的对象实例",
                                description = "可以切换对象类型或清空筛选关键词。",
                            )
                        }
                    } else {
                        items(
                            items = visibleObjects,
                            key = { it.id },
                            contentType = { "object_card" },
                        ) { instance ->
                            ObjectInstanceCard(
                                instance = instance,
                                onClick = { onInspectObject(instance) },
                            )
                        }
                    }
                }
            }
        }
    }

    val inspected = state.inspectedObject
    ToneBottomSheet(
        visible = inspected != null,
        onDismissRequest = onCloseInspector,
        title = inspected?.title?.ifBlank { "对象详情" }.orEmpty(),
    ) {
        if (inspected != null) {
            val boundActions = activeSchema?.actionTypes
                ?.filter { it.targetObjectType.isNullOrBlank() || it.targetObjectType == inspected.objectType }
                .orEmpty()
            val resolvedTypeLabel = activeSchema?.objectTypes
                ?.firstOrNull { it.name == inspected.objectType }
                ?.let { displayObjectTypeName(it) }
                ?: "业务对象"
            ObjectInspectorSheetContent(
                instance = inspected,
                objectTypeLabel = resolvedTypeLabel,
                isLoadingDetail = state.isLoadingDetail,
                detailError = state.detailError,
                boundActions = boundActions,
                onRetryDetail = { onInspectObject(inspected) },
                onDismissDetailError = onDismissDetailError,
                onTriggerAction = { action ->
                    onCloseInspector()
                    onOpenAction(action, inspected)
                },
                onDismiss = onCloseInspector,
            )
        }
    }

    val activeAction = state.activeAction
    ToneBottomSheet(
        visible = activeAction != null,
        onDismissRequest = onCloseAction,
        title = activeAction?.let(::displayActionName).orEmpty(),
    ) {
        if (activeAction != null) {
            ActionRunnerSheetContent(
                action = activeAction,
                params = state.actionParams,
                dryRun = state.dryRun,
                isExecuting = state.isExecutingAction,
                pendingHighRiskConfirmation = state.pendingHighRiskConfirmation,
                outcome = state.lastActionOutcome,
                actionError = state.actionError,
                onParamChanged = onActionParamChanged,
                onDryRunChanged = onDryRunChanged,
                onRequestExecute = onRequestExecute,
                onConfirmHighRisk = onConfirmHighRisk,
                onCancelHighRisk = onCancelHighRisk,
                onDismissActionError = onDismissActionError,
                onOpenApproval = onOpenApproval,
                onDismiss = onCloseAction,
            )
        }
    }
}

@Composable
private fun ObjectInstanceCard(
    instance: OntologyObjectInstance,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography
    val backingLabel = formatBackingKindLabel(instance.backingKind)

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { testTag = "ontology_object_card_${instance.id}" },
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = instance.title.ifBlank { "未命名对象" },
                    style = typography.base,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (backingLabel != null) {
                    ToneBadge(
                        label = backingLabel,
                        tone = ToneSemanticTone.Neutral,
                    )
                }
            }
            val previewEntries = instance.properties.entries.take(3)
            previewEntries.forEach { (k, v) ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    ToneText(
                        text = formatPropertyKeyLabel(k),
                        style = typography.xs,
                        color = colors.inkMuted,
                    )
                    ToneText(
                        text = v.ifBlank { "-" },
                        style = typography.sm.tabularNums(),
                        color = colors.inkSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun ObjectInspectorSheetContent(
    instance: OntologyObjectInstance,
    objectTypeLabel: String,
    isLoadingDetail: Boolean,
    detailError: HumanError?,
    boundActions: List<OntologyActionTypeDef>,
    onRetryDetail: () -> Unit,
    onDismissDetailError: () -> Unit,
    onTriggerAction: (OntologyActionTypeDef) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(spacing.space2),
    ) {
        if (isLoadingDetail) {
            ToneSpinner(contentDescription = "正在加载对象详情")
        }

        if (detailError != null) {
            ToneHumanErrorView(
                error = detailError,
                onAction = onRetryDetail,
                modifier = Modifier.semantics { testTag = "ontology_detail_error" },
            )
            ToneButton(
                label = "暂不重试",
                onClick = onDismissDetailError,
                variant = ToneButtonVariant.Ghost,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        ToneBadge(label = objectTypeLabel, tone = ToneSemanticTone.Info)

        if (instance.properties.isNotEmpty()) {
            ToneText(
                text = "属性详情",
                style = typography.sm,
                color = colors.inkSecondary,
            )
            instance.properties.entries.take(12).forEach { (k, v) ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    ToneText(
                        text = formatPropertyKeyLabel(k),
                        style = typography.xs,
                        color = colors.inkMuted,
                    )
                    ToneText(
                        text = v.ifBlank { "-" },
                        style = typography.sm.tabularNums(),
                        color = colors.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        instance.lineage?.let { lineage ->
            ToneDivider(subtle = true)
            ToneText(
                text = "数据血缘",
                style = typography.sm,
                color = colors.inkSecondary,
            )
            val sourceLine = listOfNotNull(
                lineage.sourceSystem.takeIf { it.isNotBlank() },
                lineage.sourceTable.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            if (sourceLine.isNotBlank()) {
                ToneText(
                    text = "来源：$sourceLine",
                    style = typography.caption,
                    color = colors.ink,
                )
            }
            if (lineage.syncedAt.isNotBlank()) {
                ToneText(
                    text = "最近同步：${lineage.syncedAt.take(16).replace('T', ' ')}",
                    style = typography.xs.tabularNums(),
                    color = colors.inkMuted,
                )
            }
        }

        if (boundActions.isNotEmpty()) {
            ToneDivider(subtle = true)
            ToneText(
                text = "关联动作",
                style = typography.sm,
                color = colors.inkSecondary,
            )
            boundActions.take(4).forEach { action ->
                ToneButton(
                    label = displayActionName(action),
                    onClick = { onTriggerAction(action) },
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTag = "ontology_bound_action_${action.name}" },
                )
            }
        }

        Spacer(modifier = Modifier.height(spacing.space2))
        ToneButton(
            label = "关闭",
            onClick = onDismiss,
            variant = ToneButtonVariant.Ghost,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun ActionRunnerSheetContent(
    action: OntologyActionTypeDef,
    params: Map<String, String>,
    dryRun: Boolean,
    isExecuting: Boolean,
    pendingHighRiskConfirmation: Boolean,
    outcome: OntologyActionOutcome?,
    actionError: HumanError?,
    onParamChanged: (String, String) -> Unit,
    onDryRunChanged: (Boolean) -> Unit,
    onRequestExecute: () -> Unit,
    onConfirmHighRisk: () -> Unit,
    onCancelHighRisk: () -> Unit,
    onDismissActionError: () -> Unit,
    onOpenApproval: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ToneBadge(
                label = if (action.isHighRisk) "高风险动作" else "常规动作",
                tone = if (action.isHighRisk) ToneSemanticTone.Warning else ToneSemanticTone.Info,
            )
            if (dryRun) {
                ToneBadge(label = "仅预演", tone = ToneSemanticTone.Neutral)
            }
        }

        if (action.description.isNotBlank()) {
            ToneText(
                text = action.description,
                style = typography.caption,
                color = colors.inkSecondary,
            )
        }

        action.parameters.forEachIndexed { idx, param ->
            val fieldLabel = formatParamLabel(param, idx)
            ToneTextField(
                value = params[param.name].orEmpty(),
                onValueChange = { onParamChanged(param.name, it) },
                label = if (param.required) "$fieldLabel *" else fieldLabel,
                placeholder = param.description.ifBlank { "请输入$fieldLabel" },
                singleLine = true,
                modifier = Modifier.semantics { testTag = "ontology_param_${param.name}" },
            )
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .semantics(mergeDescendants = true) {},
            verticalArrangement = Arrangement.spacedBy(spacing.space1),
        ) {
            ToneSwitch(
                checked = dryRun,
                onCheckedChange = onDryRunChanged,
                label = "预演模式",
                modifier = Modifier
                    .fillMaxWidth()
                    .semantics { testTag = "ontology_dry_run_switch" },
            )
            ToneText(
                text = "开启后仅检查变更影响，不真正写入数据",
                style = typography.xs,
                color = colors.inkMuted,
            )
        }

        if (actionError != null) {
            ToneHumanErrorView(
                error = actionError,
                onAction = onRequestExecute,
                modifier = Modifier.semantics { testTag = "ontology_action_error" },
            )
            ToneButton(
                label = "忽略提示",
                onClick = onDismissActionError,
                variant = ToneButtonVariant.Ghost,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (pendingHighRiskConfirmation) {
            ToneInlineBanner(
                title = "高风险正式执行二次确认",
                message = "关闭预演后将真实修改业务数据或提交审批流程，请确认参数无误。",
                tone = ToneSemanticTone.Warning,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                ToneButton(
                    label = "取消",
                    onClick = onCancelHighRisk,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier.weight(1f),
                )
                ToneButton(
                    label = "确认执行",
                    onClick = onConfirmHighRisk,
                    variant = ToneButtonVariant.Danger,
                    loading = isExecuting,
                    enabled = !isExecuting,
                    modifier = Modifier
                        .weight(1f)
                        .semantics { testTag = "ontology_confirm_high_risk" },
                )
            }
        } else {
            ToneButton(
                label = if (dryRun) "运行预演" else "执行动作",
                onClick = onRequestExecute,
                variant = if (action.isHighRisk && !dryRun) ToneButtonVariant.Danger else ToneButtonVariant.Primary,
                loading = isExecuting,
                enabled = !isExecuting,
                modifier = Modifier
                    .fillMaxWidth()
                    .semantics { testTag = "ontology_execute_button" },
            )
        }

        outcome?.let { res ->
            ToneDivider(subtle = true)
            ActionOutcomeSection(
                outcome = res,
                onOpenApproval = onOpenApproval,
            )
        }

        ToneButton(
            label = "关闭",
            onClick = onDismiss,
            variant = ToneButtonVariant.Ghost,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun ActionOutcomeSection(
    outcome: OntologyActionOutcome,
    onOpenApproval: (String) -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val typography = ToneTheme.typography

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(spacing.space2),
    ) {
        when {
            outcome.isPendingApproval -> {
                ToneInlineBanner(
                    title = "已提交审批等待确认",
                    message = "该动作需要审批通过后才会生效。",
                    tone = ToneSemanticTone.Warning,
                )
                val approvalId = outcome.approvalId
                if (!approvalId.isNullOrBlank()) {
                    ToneButton(
                        label = "查看审批详情",
                        onClick = { onOpenApproval(approvalId) },
                        variant = ToneButtonVariant.Secondary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "ontology_open_approval" },
                    )
                }
            }
            !outcome.error.isNullOrBlank() || outcome.validationErrors.isNotEmpty() -> {
                ToneInlineBanner(
                    title = "执行未通过",
                    message = "参数校验或权限检查未通过，请核对输入项后重试。",
                    tone = ToneSemanticTone.Danger,
                )
                val diagnostics = buildString {
                    outcome.validationErrors.forEach { item ->
                        if (item.message.isNotBlank()) {
                            if (isNotEmpty()) append('\n')
                            append(item.message)
                        }
                    }
                    val rawError = outcome.error?.takeIf { it.isNotBlank() }
                    if (rawError != null) {
                        if (isNotEmpty()) append('\n')
                        append(rawError)
                    }
                }
                if (diagnostics.isNotBlank()) {
                    ToneL2Disclosure(title = "查看技术详情") {
                        ToneText(
                            text = diagnostics,
                            style = ToneTheme.typography.code,
                            color = ToneTheme.colors.inkSecondary,
                        )
                    }
                }
            }
            else -> {
                ToneInlineBanner(
                    title = if (outcome.status.equals("dry_run", ignoreCase = true)) {
                        "预演完成"
                    } else {
                        "执行成功"
                    },
                    message = "共影响 ${outcome.stagingDiff.size + outcome.effectsResult.size} 项变更。",
                    tone = ToneSemanticTone.Success,
                )
            }
        }

        if (outcome.stagingDiff.isNotEmpty()) {
            outcome.stagingDiff.take(5).forEach { diff ->
                val opLabel = formatDiffOperation(diff.operation.ifBlank { diff.kind })
                ToneText(
                    text = "$opLabel：${diff.objectId.ifBlank { "目标对象" }}",
                    style = typography.xs.tabularNums(),
                    color = colors.inkSecondary,
                )
            }
        }
    }
}

private fun formatNamespaceLabel(namespace: String, index: Int): String = when (namespace.trim().lowercase()) {
    "default", "core", "main" -> "默认业务域"
    "ops", "operations" -> "运营域"
    "finance", "billing" -> "财务域"
    "hr", "people" -> "人事域"
    "crm", "sales" -> "客户域"
    else -> if (namespace.any { it.code > 127 }) namespace else "业务域 ${index + 1}"
}

private fun displayObjectTypeName(def: OntologyObjectTypeDef): String =
    def.displayName.ifBlank { if (def.name.any { it.code > 127 }) def.name else "业务对象" }

private fun displayActionName(def: OntologyActionTypeDef): String =
    def.displayName.ifBlank { if (def.name.any { it.code > 127 }) def.name else "执行动作" }

private fun formatBackingKindLabel(kind: String): String? = when (kind.trim().lowercase()) {
    "" -> null
    "table", "tables", "database", "db", "sql" -> "数据表"
    "file", "doc", "document", "markdown" -> "文档"
    "external", "api", "webhook" -> "外部系统"
    "memory", "cache", "kv" -> "实时状态"
    else -> "托管数据源"
}

private fun formatPropertyKeyLabel(key: String): String = when (key.trim().lowercase()) {
    "status", "state" -> "状态"
    "name", "title" -> "名称"
    "region", "area" -> "区域"
    "owner", "assignee" -> "负责人"
    "amount", "price", "total" -> "金额"
    "updated_at" -> "更新时间"
    "created_at" -> "创建时间"
    "id", "object_id" -> "编号"
    else -> key
}

private fun formatParamLabel(param: OntologyActionParamDef, index: Int): String {
    if (param.description.isNotBlank() && param.description.length <= 16) {
        return param.description
    }
    return when (param.name.trim().lowercase()) {
        "id", "object_id", "target_id" -> "目标对象编号"
        "reason", "note", "comment" -> "操作说明"
        "status", "state" -> "目标状态"
        "amount" -> "金额"
        "owner", "assignee" -> "负责人"
        else -> if (param.name.any { it.code > 127 }) param.name else "参数 ${index + 1}"
    }
}

private fun formatDiffOperation(op: String): String = when (op.trim().lowercase()) {
    "create", "insert", "add" -> "新增"
    "update", "modify", "patch" -> "更新"
    "delete", "remove" -> "移除"
    else -> "变更"
}

@Composable
private fun OntologyBackIcon() {
    val tint = LocalToneContentColor.current
    Canvas(modifier = Modifier.size(18.dp)) {
        val sw = 1.5.dp.toPx()
        drawLine(tint, Offset(size.width * 0.65f, size.height * 0.2f), Offset(size.width * 0.3f, size.height * 0.5f), sw, StrokeCap.Round)
        drawLine(tint, Offset(size.width * 0.3f, size.height * 0.5f), Offset(size.width * 0.65f, size.height * 0.8f), sw, StrokeCap.Round)
    }
}

@Composable
private fun OntologyRefreshIcon() {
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
