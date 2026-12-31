package com.fdbase.mobile.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import kotlinx.coroutines.delay
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.diagnostics.FeedbackCategory
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneCheckbox
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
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

@Composable
fun SettingsRoute(
    viewModel: SettingsViewModel,
    onLoggedOut: () -> Unit,
    onServerSwitched: (ServerProfile) -> Unit,
    onAddServerRequested: () -> Unit,
    onCopyDiagnostic: (String) -> Unit,
    modifier: Modifier = Modifier,
    onSessionExpired: () -> Unit = {},
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(viewModel) {
        viewModel.load()
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    SettingsEffect.LoggedOut -> onLoggedOut()
                    SettingsEffect.SessionExpired -> onSessionExpired()
                    is SettingsEffect.ServerSwitched -> onServerSwitched(effect.server)
                    SettingsEffect.AddServerRequested -> onAddServerRequested()
                    is SettingsEffect.CopyDiagnostic -> onCopyDiagnostic(effect.summary)
                }
            }
        }
    }

    SettingsScreen(
        state = state,
        onSelectThemeMode = viewModel::selectThemeMode,
        onBiometricConfirmationChanged = viewModel::onBiometricConfirmationChanged,
        onSwitchServer = viewModel::switchServer,
        onAddServer = viewModel::requestAddServer,
        onRevokeSession = viewModel::revokeSession,
        onLogout = viewModel::logout,
        onCopyDiagnostic = viewModel::copyDiagnosticSummary,
        onRefresh = viewModel::load,
        onCrashReportingChanged = viewModel::onCrashReportingChanged,
        onTelemetryChanged = viewModel::onTelemetryChanged,
        onDiagnosticsRouteSelected = viewModel::onDiagnosticsRouteSelected,
        onResetInstallId = viewModel::resetAnonymousInstallId,
        onFeedbackCategorySelected = viewModel::onFeedbackCategorySelected,
        onFeedbackDescriptionChanged = viewModel::onFeedbackDescriptionChanged,
        onFeedbackContactChanged = viewModel::onFeedbackContactChanged,
        onFeedbackIncludeDiagnosticsChanged = viewModel::onFeedbackIncludeDiagnosticsChanged,
        onSubmitFeedback = viewModel::submitFeedback,
        onDismissFeedbackMessage = viewModel::dismissFeedbackMessage,
        onErrorAction = viewModel::handleErrorAction,
        modifier = modifier,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    state: SettingsUiState,
    onSelectThemeMode: (ThemeMode) -> Unit,
    onSwitchServer: (String) -> Unit,
    onAddServer: () -> Unit,
    onRevokeSession: (String) -> Unit,
    onLogout: () -> Unit,
    onCopyDiagnostic: () -> Unit,
    onRefresh: () -> Unit,
    onBiometricConfirmationChanged: (Boolean) -> Unit = {},
    onCrashReportingChanged: (Boolean) -> Unit = {},
    onTelemetryChanged: (Boolean) -> Unit = {},
    onDiagnosticsRouteSelected: (DiagnosticsRoute) -> Unit = {},
    onResetInstallId: () -> Unit = {},
    onFeedbackCategorySelected: (FeedbackCategory) -> Unit = {},
    onFeedbackDescriptionChanged: (String) -> Unit = {},
    onFeedbackContactChanged: (String) -> Unit = {},
    onFeedbackIncludeDiagnosticsChanged: (Boolean) -> Unit = {},
    onSubmitFeedback: () -> Unit = {},
    onErrorAction: () -> Unit = {},
    onClearError: () -> Unit = onErrorAction,
    onDismissFeedbackMessage: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    var showLogoutConfirmSheet by remember { mutableStateOf(false) }

    LaunchedEffect(state.feedbackMessage) {
        if (!state.feedbackMessage.isNullOrBlank()) {
            delay(4_000L)
            onDismissFeedbackMessage()
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .imePadding(),
    ) {
        ToneTopBar(title = "设置")

        state.feedbackMessage?.let { msg ->
            ToneInlineBanner(
                title = msg,
                tone = ToneSemanticTone.Success,
                actionLabel = "关闭",
                onAction = onDismissFeedbackMessage,
                modifier = Modifier
                    .padding(horizontal = spacing.space4, vertical = spacing.space2)
                    .semantics { testTag = "settings_feedback_banner" },
            )
        }

        state.error?.let { humanError ->
            ToneHumanErrorView(
                error = humanError,
                onAction = onClearError,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = spacing.space4, vertical = spacing.space4),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            // Active server & multi-server switcher (L0)
            item(key = "server_section", contentType = "server_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneText(
                            text = "当前工作区",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        state.activeServer?.let { server ->
                            Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                                ToneText(
                                    text = server.name,
                                    color = colors.ink,
                                    style = ToneTheme.typography.base,
                                )
                                ToneText(
                                    text = server.baseUrl,
                                    color = colors.inkMuted,
                                    style = ToneTheme.typography.caption,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        if (state.servers.size > 1) {
                            ToneDivider(subtle = true)
                            ToneText(
                                text = "切换工作区",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.xs,
                            )
                            state.servers.forEach { srv ->
                                val isCurrent = srv.id == state.activeServer?.id
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .defaultMinSize(minHeight = spacing.minTouchTarget)
                                        .clickable(
                                            enabled = !isCurrent,
                                            role = Role.Button,
                                            onClick = { onSwitchServer(srv.id) },
                                        )
                                        .padding(vertical = spacing.space2),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    ToneText(
                                        text = srv.name,
                                        color = if (isCurrent) colors.ink else colors.inkSecondary,
                                        style = ToneTheme.typography.sm,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (isCurrent) {
                                        ToneBadge(label = "当前", tone = ToneSemanticTone.Neutral)
                                    }
                                }
                            }
                        }

                        ToneButton(
                            label = "添加工作区",
                            onClick = onAddServer,
                            variant = ToneButtonVariant.Secondary,
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "settings_add_server_btn" },
                        )
                    }
                }
            }

            // Appearance selector (L0)
            item(key = "theme_section", contentType = "theme_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneText(
                            text = "外观模式",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            ToneChip(
                                label = "浅色",
                                selected = state.themeMode == ThemeMode.LIGHT,
                                onClick = { onSelectThemeMode(ThemeMode.LIGHT) },
                                modifier = Modifier
                                    .weight(1f)
                                    .semantics { testTag = "theme_light_btn" },
                            )
                            ToneChip(
                                label = "深色",
                                selected = state.themeMode == ThemeMode.DARK,
                                onClick = { onSelectThemeMode(ThemeMode.DARK) },
                                modifier = Modifier
                                    .weight(1f)
                                    .semantics { testTag = "theme_dark_btn" },
                            )
                            ToneChip(
                                label = "跟随系统",
                                selected = state.themeMode == ThemeMode.SYSTEM,
                                onClick = { onSelectThemeMode(ThemeMode.SYSTEM) },
                                modifier = Modifier
                                    .weight(1f)
                                    .semantics { testTag = "theme_system_btn" },
                            )
                        }
                    }
                }
            }

            // Security & Approval biometric confirmation
            item(key = "security_section", contentType = "security_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneText(
                            text = "安全与审批保护",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        SettingsSwitchRow(
                            title = "审批操作始终验证生物识别",
                            subtitle = "开启后，所有审批操作均需通过指纹、面容或锁屏密码核验；高风险审批始终强制校验。",
                            checked = state.requireBiometricConfirmation,
                            testTagName = "settings_biometric_toggle",
                            onCheckedChange = onBiometricConfirmationChanged,
                        )
                    }
                }
            }

            // Active sessions list (L0)
            item(key = "sessions_section", contentType = "sessions_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneText(
                                text = "已登录设备",
                                color = colors.ink,
                                style = ToneTheme.typography.lg,
                            )
                            if (state.isLoadingSessions) {
                                ToneSpinner(size = spacing.space4, contentDescription = "正在加载会话")
                            }
                        }

                        if (state.sessions.isEmpty() && !state.isLoadingSessions) {
                            ToneText(
                                text = "暂无活跃设备记录",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.caption,
                            )
                        } else {
                            state.sessions.forEachIndexed { idx, session ->
                                if (idx > 0) ToneDivider(subtle = true)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .defaultMinSize(minHeight = spacing.minTouchTarget),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(spacing.space1),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                        ) {
                                            ToneText(
                                                text = session.deviceName?.takeIf { it.isNotBlank() } ?: "已认证设备",
                                                color = colors.ink,
                                                style = ToneTheme.typography.sm,
                                            )
                                            if (session.isCurrent) {
                                                ToneBadge(label = "本机", tone = ToneSemanticTone.Info)
                                            }
                                        }
                                        session.lastSeenAt?.takeIf { it.isNotBlank() }?.let { seen ->
                                            ToneText(
                                                text = "最近活跃：${seen.take(16).replace("T", " ")}",
                                                color = colors.inkMuted,
                                                style = ToneTheme.typography.xs.tabularNums(),
                                            )
                                        }
                                    }
                                    if (!session.isCurrent) {
                                        Spacer(modifier = Modifier.width(spacing.space2))
                                        ToneButton(
                                            label = "下线",
                                            onClick = { onRevokeSession(session.id) },
                                            variant = ToneButtonVariant.Ghost,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Help & Feedback (L0 <= 4 fields)
            item(key = "help_feedback_section", contentType = "help_feedback_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneText(
                            text = "帮助与问题反馈",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                            verticalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            FeedbackCategory.entries.forEach { category ->
                                ToneChip(
                                    label = category.displayName,
                                    selected = state.feedbackCategory == category,
                                    onClick = { onFeedbackCategorySelected(category) },
                                )
                            }
                        }
                        ToneTextField(
                            value = state.feedbackDescription,
                            onValueChange = onFeedbackDescriptionChanged,
                            label = "问题描述",
                            placeholder = "请描述您遇到的问题或改进建议",
                            singleLine = false,
                            modifier = Modifier.semantics { testTag = "settings_feedback_description" },
                        )
                        ToneTextField(
                            value = state.feedbackContact,
                            onValueChange = onFeedbackContactChanged,
                            label = "联系方式（可选）",
                            placeholder = "邮箱或企业账号，方便我们回复",
                            singleLine = true,
                            modifier = Modifier.semantics { testTag = "settings_feedback_contact" },
                        )
                        ToneCheckbox(
                            checked = state.feedbackIncludeDiagnostics,
                            onCheckedChange = onFeedbackIncludeDiagnosticsChanged,
                            label = "附带脱敏后的版本与诊断信息",
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "settings_feedback_include_diag_checkbox" },
                        )
                        ToneButton(
                            label = "提交反馈",
                            onClick = onSubmitFeedback,
                            variant = ToneButtonVariant.Primary,
                            enabled = !state.isSubmittingFeedback,
                            loading = state.isSubmittingFeedback,
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "settings_feedback_submit_btn" },
                        )
                    }
                }
            }

            // 3B Dual-Channel Diagnostics & Telemetry (default off, workspace server first)
            item(key = "telemetry_controls_section", contentType = "telemetry_controls_section") {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneText(
                            text = "诊断与遥测",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        ToneText(
                            text = "默认关闭。开启后可选择仅上报至当前企业工作区服务器，或发送至官方公网诊断端。",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.xs,
                        )
                        SettingsSwitchRow(
                            title = "匿名崩溃报告",
                            subtitle = "异常退出时本地保存脱敏报告，供您确认后发送。",
                            checked = state.crashReportingEnabled,
                            testTagName = "settings_crash_reporting_toggle",
                            onCheckedChange = onCrashReportingChanged,
                        )
                        ToneDivider(subtle = true)
                        SettingsSwitchRow(
                            title = "基础匿名遥测",
                            subtitle = "每 24 小时最多发送一次匿名版本信息，离线时自动跳过。",
                            checked = state.telemetryEnabled,
                            testTagName = "settings_telemetry_toggle",
                            onCheckedChange = onTelemetryChanged,
                        )
                        ToneDivider(subtle = true)
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            ToneText(
                                text = "诊断上报通道",
                                color = colors.ink,
                                style = ToneTheme.typography.sm,
                            )
                            FlowRow(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                verticalArrangement = Arrangement.spacedBy(spacing.space2),
                            ) {
                                ToneChip(
                                    label = "当前工作区服务器",
                                    selected = state.diagnosticsRoute == DiagnosticsRoute.WORKSPACE_SERVER,
                                    onClick = { onDiagnosticsRouteSelected(DiagnosticsRoute.WORKSPACE_SERVER) },
                                    modifier = Modifier
                                        .semantics { testTag = "settings_diag_route_workspace" },
                                )
                                ToneChip(
                                    label = "FDBase 官方公网诊断端",
                                    selected = state.diagnosticsRoute == DiagnosticsRoute.PUBLIC_CLOUD,
                                    onClick = { onDiagnosticsRouteSelected(DiagnosticsRoute.PUBLIC_CLOUD) },
                                    modifier = Modifier
                                        .semantics { testTag = "settings_diag_route_public" },
                                )
                            }
                            ToneText(
                                text = if (state.diagnosticsRoute == DiagnosticsRoute.WORKSPACE_SERVER) {
                                    "当前路由：工作区自有诊断接口（复用工作区证书校验与会话鉴权）"
                                } else {
                                    "当前路由：FDBase 官方公网诊断端（仅发送脱敏匿名诊断）"
                                },
                                color = colors.inkMuted,
                                style = ToneTheme.typography.xs,
                            )
                        }
                        ToneDivider(subtle = true)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(spacing.space1),
                            ) {
                                ToneText(
                                    text = "匿名标识",
                                    color = colors.ink,
                                    style = ToneTheme.typography.sm,
                                )
                                if (state.installIdPreview.isNotBlank()) {
                                    ToneText(
                                        text = "当前前缀：${state.installIdPreview}",
                                        color = colors.inkMuted,
                                        style = ToneTheme.typography.xs.tabularNums(),
                                    )
                                }
                            }
                            Spacer(modifier = Modifier.width(spacing.space2))
                            ToneButton(
                                label = "重置匿名 ID",
                                onClick = onResetInstallId,
                                variant = ToneButtonVariant.Secondary,
                                modifier = Modifier.semantics { testTag = "settings_reset_install_id_btn" },
                            )
                        }
                    }
                }
            }

            // Collapsible L2 engineering diagnostics
            item(key = "diagnostics_l2", contentType = "diagnostics_l2") {
                ToneL2Disclosure(title = "工程诊断信息") {
                    DiagnosticRow(label = "应用版本", value = state.appVersion)
                    DiagnosticRow(
                        label = "服务端版本",
                        value = state.serverVersion.ifBlank { "未知" },
                    )
                    DiagnosticRow(label = "接口版本", value = state.apiVersion)
                    if (state.diagnosticSummary.isNotBlank()) {
                        Spacer(modifier = Modifier.height(spacing.space2))
                        ToneText(
                            text = state.diagnosticSummary,
                            color = colors.inkMuted,
                            style = ToneTheme.typography.code,
                        )
                        Spacer(modifier = Modifier.height(spacing.space2))
                        Row(horizontalArrangement = Arrangement.spacedBy(spacing.space2)) {
                            ToneButton(
                                label = "复制诊断摘要",
                                onClick = onCopyDiagnostic,
                                variant = ToneButtonVariant.Secondary,
                            )
                            ToneButton(
                                label = "刷新状态",
                                onClick = onRefresh,
                                variant = ToneButtonVariant.Ghost,
                            )
                        }
                    }
                }
            }

            // Logout button triggering secondary confirmation sheet
            item(key = "logout_section", contentType = "logout_section") {
                ToneButton(
                    label = "退出登录",
                    onClick = { showLogoutConfirmSheet = true },
                    variant = ToneButtonVariant.Danger,
                    enabled = !state.isLoggingOut,
                    loading = state.isLoggingOut,
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTag = "settings_logout_btn" },
                )
            }

            item(key = "settings_bottom_spacer", contentType = "spacer") {
                Spacer(modifier = Modifier.height(spacing.space4))
            }
        }
    }

    ToneBottomSheet(
        visible = showLogoutConfirmSheet,
        onDismissRequest = { showLogoutConfirmSheet = false },
        title = "确认退出当前工作区？",
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            ToneText(
                text = "退出后将清除本机保存的会话凭据、离线缓存与未上传的本地录音草稿，下次使用需重新登录。",
                color = colors.inkSecondary,
                style = ToneTheme.typography.base,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                ToneButton(
                    label = "取消",
                    onClick = { showLogoutConfirmSheet = false },
                    variant = ToneButtonVariant.Secondary,
                    enabled = !state.isLoggingOut,
                    modifier = Modifier.weight(1f),
                )
                ToneButton(
                    label = "确认退出",
                    onClick = {
                        showLogoutConfirmSheet = false
                        onLogout()
                    },
                    variant = ToneButtonVariant.Danger,
                    enabled = !state.isLoggingOut,
                    loading = state.isLoggingOut,
                    modifier = Modifier
                        .weight(1f)
                        .semantics { testTag = "settings_logout_confirm_btn" },
                )
            }
        }
    }
}

@Composable
private fun DiagnosticRow(
    label: String,
    value: String,
) {
    val colors = ToneTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        ToneText(
            text = label,
            color = colors.inkMuted,
            style = ToneTheme.typography.xs,
        )
        ToneText(
            text = value,
            color = colors.inkSecondary,
            style = ToneTheme.typography.xs.tabularNums(),
        )
    }
}

@Composable
private fun SettingsSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    testTagName: String,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .semantics(mergeDescendants = true) {
                contentDescription = title
            }
            .toggleable(
                value = checked,
                role = Role.Switch,
                onValueChange = onCheckedChange,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(spacing.space1),
        ) {
            ToneText(
                text = title,
                color = colors.ink,
                style = ToneTheme.typography.sm,
            )
            ToneText(
                text = subtitle,
                color = colors.inkMuted,
                style = ToneTheme.typography.xs,
            )
        }
        Spacer(modifier = Modifier.width(spacing.space2))
        ToneSwitch(
            checked = checked,
            onCheckedChange = onCheckedChange,
            modifier = Modifier.semantics {
                testTag = testTagName
                contentDescription = title
            },
        )
    }
}
