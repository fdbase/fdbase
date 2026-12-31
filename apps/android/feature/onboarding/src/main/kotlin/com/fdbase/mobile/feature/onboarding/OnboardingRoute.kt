package com.fdbase.mobile.feature.onboarding

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.OidcProvider
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.VersionSkewState
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneCheckbox
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView

@Composable
fun OnboardingRoute(
    viewModel: OnboardingViewModel,
    onAuthenticated: (ServerProfile) -> Unit,
    onLaunchCustomTab: (String) -> Unit,
    modifier: Modifier = Modifier,
    canNavigateBack: Boolean = false,
    onNavigateBack: () -> Unit = {},
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(viewModel) {
        viewModel.refreshDiagnosticsPreferencesIfUnmodified()
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    is OnboardingEffect.Authenticated -> onAuthenticated(effect.serverProfile)
                    is OnboardingEffect.LaunchCustomTab -> onLaunchCustomTab(effect.authorizationUrl)
                }
            }
        }
    }

    OnboardingScreen(
        state = state,
        onServerUrlChanged = viewModel::onServerUrlChanged,
        onProbeServer = viewModel::probeServer,
        onDismissSkewWarning = viewModel::dismissSkewWarning,
        onUsernameChanged = viewModel::onUsernameChanged,
        onPasswordChanged = viewModel::onPasswordChanged,
        onSubmitPasswordLogin = viewModel::submitPasswordLogin,
        onStartOidcLogin = viewModel::startOidcLogin,
        onPairCodeChanged = viewModel::onPairCodeChanged,
        onPreviewPairCode = { viewModel.previewPairCode() },
        onPairQrScanned = viewModel::handlePairDeepLink,
        onConfirmPairRedeem = viewModel::confirmPairRedeem,
        onCancelPairConfirmation = viewModel::cancelPairConfirmation,
        onConfirmTrustCertificate = viewModel::confirmTrustCertificate,
        onDismissTrustCertificate = viewModel::dismissTrustCertificate,
        onDiagnosticsConsentChanged = viewModel::onDiagnosticsConsentChanged,
        onClearError = viewModel::clearError,
        allowDebugLoopbackHttp = viewModel.allowDebugLoopbackHttpEnabled,
        canNavigateBack = canNavigateBack,
        onNavigateBack = onNavigateBack,
        modifier = modifier,
    )
}

@Composable
fun OnboardingScreen(
    state: OnboardingUiState,
    onServerUrlChanged: (String) -> Unit,
    onProbeServer: () -> Unit,
    onDismissSkewWarning: () -> Unit,
    onUsernameChanged: (String) -> Unit,
    onPasswordChanged: (String) -> Unit,
    onSubmitPasswordLogin: () -> Unit,
    onStartOidcLogin: (OidcProvider) -> Unit,
    onPairCodeChanged: (String) -> Unit,
    onPreviewPairCode: () -> Unit,
    onConfirmPairRedeem: () -> Unit,
    onCancelPairConfirmation: () -> Unit,
    onConfirmTrustCertificate: () -> Unit,
    onDismissTrustCertificate: () -> Unit,
    onDiagnosticsConsentChanged: (Boolean) -> Unit,
    onClearError: () -> Unit,
    modifier: Modifier = Modifier,
    onPairQrScanned: (origin: String, code: String) -> Unit = { _, _ -> },
    allowDebugLoopbackHttp: Boolean = false,
    canNavigateBack: Boolean = false,
    onNavigateBack: () -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val scrollState = rememberScrollState()
    var showQrScanner by rememberSaveable { mutableStateOf(false) }
    var showManualPairCodeCard by rememberSaveable { mutableStateOf(false) }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .navigationBarsPadding()
            .imePadding(),
    ) {
        ToneTopBar(
            title = "连接工作区",
            navigationIcon = if (canNavigateBack) {
                {
                    ToneIconButton(
                        onClick = onNavigateBack,
                        contentDescription = "返回",
                    ) {
                        ToneText(text = "←", style = ToneTheme.typography.lg)
                    }
                }
            } else {
                null
            },
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(scrollState)
                .padding(horizontal = spacing.space4, vertical = spacing.space5),
            verticalArrangement = Arrangement.spacedBy(spacing.sectionGap),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space1_5)) {
                ToneText(
                    text = "接入您的 FDBase 工作区",
                    color = colors.ink,
                    style = ToneTheme.typography.xlPlus,
                )
                ToneText(
                    text = "输入团队或私有部署的工作区地址，核验连接后即可登录。",
                    color = colors.inkMuted,
                    style = ToneTheme.typography.base,
                )
            }

            // Server address discovery card
            ToneCard(modifier = Modifier.fillMaxWidth()) {
                Column(verticalArrangement = Arrangement.spacedBy(spacing.fieldGap)) {
                    ToneTextField(
                        value = state.serverUrlInput,
                        onValueChange = onServerUrlChanged,
                        label = "工作区地址",
                        placeholder = "输入工作区网址",
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Uri,
                            imeAction = ImeAction.Go,
                        ),
                        onSubmit = onProbeServer,
                        modifier = Modifier.semantics { testTag = "onboarding_server_url" },
                    )

                    ToneButton(
                        label = "连接工作区",
                        onClick = onProbeServer,
                        variant = if (state.isServerReady) ToneButtonVariant.Secondary else ToneButtonVariant.Primary,
                        enabled = state.serverUrlInput.isNotBlank() && !state.isProbing,
                        loading = state.isProbing,
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "onboarding_connect_btn" },
                    )

                    ToneButton(
                        label = "扫码配对",
                        onClick = { showQrScanner = true },
                        variant = ToneButtonVariant.Secondary,
                        enabled = !state.isProbing && !state.isPreviewingPair,
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "onboarding_scan_qr_btn" },
                    )
                }
            }

            // Version skew banners
            when (val skew = state.versionSkew) {
                is VersionSkewState.HardBlock -> {
                    ToneInlineBanner(
                        title = "请升级应用后再继续",
                        message = "当前应用版本过旧，无法与此工作区兼容。请更新至最新版本（需 ${skew.hardBlockBelow} 及以上）。",
                        tone = ToneSemanticTone.Danger,
                    )
                }

                is VersionSkewState.Warn -> {
                    if (!state.skewWarningDismissed) {
                        ToneInlineBanner(
                            title = "建议更新应用版本",
                            message = "该工作区推荐客户端版本 ${skew.recommendedMinVersion} 及以上，当前版本仍可继续使用。",
                            tone = ToneSemanticTone.Neutral,
                            actionLabel = "知道了",
                            onAction = onDismissSkewWarning,
                        )
                    }
                }

                VersionSkewState.Compatible, null -> Unit
            }

            // Calm human error presenter
            state.error?.let { humanError ->
                ToneHumanErrorView(
                    error = humanError,
                    onAction = onClearError,
                )
            }

            // Authentication options once capabilities succeeded and not hard-blocked
            if (state.isServerReady) {
                val capabilities = state.capabilities
                if (capabilities?.passwordLoginEnabled == true) {
                    ToneCard(modifier = Modifier.fillMaxWidth()) {
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.fieldGap)) {
                            ToneText(
                                text = "账号密码登录",
                                color = colors.ink,
                                style = ToneTheme.typography.lg,
                            )

                            ToneTextField(
                                value = state.usernameInput,
                                onValueChange = onUsernameChanged,
                                label = "账号",
                                placeholder = "输入用户名或邮箱",
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Email,
                                    imeAction = ImeAction.Next,
                                ),
                                modifier = Modifier.semantics { testTag = "onboarding_username" },
                            )

                            ToneTextField(
                                value = state.passwordInput,
                                onValueChange = onPasswordChanged,
                                label = "密码",
                                placeholder = "输入登录密码",
                                singleLine = true,
                                visualTransformation = PasswordVisualTransformation(),
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Password,
                                    imeAction = ImeAction.Done,
                                ),
                                onSubmit = {
                                    if (state.canSubmitPasswordLogin) onSubmitPasswordLogin()
                                },
                                modifier = Modifier.semantics { testTag = "onboarding_password" },
                            )

                            ToneButton(
                                label = "登录工作区",
                                onClick = onSubmitPasswordLogin,
                                variant = ToneButtonVariant.Primary,
                                enabled = state.canSubmitPasswordLogin,
                                loading = state.isAuthenticating,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .semantics { testTag = "onboarding_login_btn" },
                            )
                        }
                    }
                }

                if (state.oidcProviders.isNotEmpty()) {
                    ToneCard(modifier = Modifier.fillMaxWidth()) {
                        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                            ToneText(
                                text = "企业单点登录",
                                color = colors.ink,
                                style = ToneTheme.typography.lg,
                            )
                            ToneText(
                                text = "将打开系统安全浏览器完成身份验证，应用不会保存第三方密码。",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.caption,
                            )
                            state.oidcProviders.forEach { provider ->
                                ToneButton(
                                    label = "使用 ${provider.displayName} 登录",
                                    onClick = { onStartOidcLogin(provider) },
                                    variant = ToneButtonVariant.Secondary,
                                    enabled = !state.isAuthenticating,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    }
                }

            }

            // Pair code entry (shown once server is ready OR when user switches from QR scanner to manual input)
            if (state.isServerReady || showManualPairCodeCard) {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.fieldGap)) {
                        ToneText(
                            text = "使用配对码快速绑定",
                            color = colors.ink,
                            style = ToneTheme.typography.lg,
                        )
                        ToneText(
                            text = if (state.isServerReady) {
                                "在电脑端工作区生成一次性配对码，核对身份信息后即可安全绑定本机。"
                            } else {
                                "请先在上方填写工作区地址，再输入电脑端生成的一次性配对码完成核对绑定。"
                            },
                            color = colors.inkMuted,
                            style = ToneTheme.typography.caption,
                        )
                        ToneTextField(
                            value = state.pairCodeInput,
                            onValueChange = onPairCodeChanged,
                            label = "配对码",
                            placeholder = "粘贴或输入配对码",
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                            onSubmit = {
                                if (state.canPreviewPairCode) onPreviewPairCode()
                            },
                            modifier = Modifier.semantics { testTag = "onboarding_pair_code" },
                        )
                        ToneButton(
                            label = "核对配对信息",
                            onClick = onPreviewPairCode,
                            variant = ToneButtonVariant.Secondary,
                            enabled = state.canPreviewPairCode,
                            loading = state.isPreviewingPair,
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "onboarding_pair_preview_btn" },
                        )
                        ToneButton(
                            label = "扫码配对",
                            onClick = { showQrScanner = true },
                            variant = ToneButtonVariant.Ghost,
                            enabled = !state.isPreviewingPair,
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "onboarding_pair_card_scan_qr_btn" },
                        )
                    }
                }
            }


            ToneCard(modifier = Modifier.fillMaxWidth()) {
                Column(verticalArrangement = Arrangement.spacedBy(spacing.space1_5)) {
                    ToneCheckbox(
                        checked = state.diagnosticsConsentEnabled,
                        onCheckedChange = onDiagnosticsConsentChanged,
                        label = "启用匿名崩溃报告与基础诊断（默认关闭）",
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "onboarding_diagnostics_consent" },
                    )
                    ToneText(
                        text = "默认仅留存本地，登录工作区后可随时在「设置 → 诊断与遥测」中切换工作区通道或关闭。绝不包含任何业务数据或账号凭据。",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                    )
                }
            }

            Spacer(modifier = Modifier.height(spacing.space6))
        }
    }

    // Step 2 Anti-CSRF Pair Confirmation Sheet
    val pairState = state.pairConfirmation
    ToneBottomSheet(
        visible = pairState != null,
        onDismissRequest = onCancelPairConfirmation,
        title = "确认连接工作区",
    ) {
        if (pairState != null) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                ToneText(
                    text = "请核对以下配对信息，确认由您本人发起后再继续。",
                    color = colors.inkSecondary,
                    style = ToneTheme.typography.base,
                )
                ToneDivider(subtle = true)
                PairMetaRow(label = "工作区", value = pairState.preview.orgName)
                PairMetaRow(label = "账号名称", value = pairState.preview.displayName)
                PairMetaRow(
                    label = "有效期至",
                    value = pairState.preview.expiresAt.take(16).replace("T", " "),
                    tabular = true,
                )
                Spacer(modifier = Modifier.height(spacing.space2))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                ) {
                    ToneButton(
                        label = "取消",
                        onClick = onCancelPairConfirmation,
                        variant = ToneButtonVariant.Secondary,
                        enabled = !pairState.isRedeeming,
                        modifier = Modifier.weight(1f),
                    )
                    ToneButton(
                        label = "确认连接",
                        onClick = onConfirmPairRedeem,
                        variant = ToneButtonVariant.Primary,
                        enabled = !pairState.isRedeeming,
                        loading = pairState.isRedeeming,
                        modifier = Modifier
                            .weight(1f)
                            .semantics { testTag = "onboarding_pair_confirm_btn" },
                    )
                }
            }
        }
    }

    // TOFU Self-Signed Certificate Confirmation Sheet
    val certPrompt = state.untrustedCertificate
    ToneBottomSheet(
        visible = certPrompt != null,
        onDismissRequest = onDismissTrustCertificate,
        title = if (certPrompt?.isPinMismatch == true) "服务器证书已变更" else "确认私有服务器证书",
    ) {
        if (certPrompt != null) {
            Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                ToneText(
                    text = if (certPrompt.isPinMismatch) {
                        "该工作区的安全证书与此前记录不一致。请先与管理员核实指纹，确认无误后再信任新证书。"
                    } else {
                        "此工作区使用私有签发的安全证书。若确认属于您信任的内部服务器，可查看指纹并确认信任。"
                    },
                    color = colors.inkSecondary,
                    style = ToneTheme.typography.base,
                )

                ToneL2Disclosure(title = "查看安全证书详情") {
                    ToneText(
                        text = "Host: ${certPrompt.host}",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.code,
                    )
                    ToneText(
                        text = "Subject: ${certPrompt.subjectDn}",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.code,
                    )
                    ToneText(
                        text = "Fingerprint: ${certPrompt.spkiSha256}",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.code,
                    )
                }

                Spacer(modifier = Modifier.height(spacing.space2))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                ) {
                    ToneButton(
                        label = "取消",
                        onClick = onDismissTrustCertificate,
                        variant = ToneButtonVariant.Secondary,
                        modifier = Modifier.weight(1f),
                    )
                    ToneButton(
                        label = "信任此证书",
                        onClick = onConfirmTrustCertificate,
                        variant = ToneButtonVariant.Primary,
                        modifier = Modifier
                            .weight(1f)
                            .semantics { testTag = "onboarding_trust_cert_btn" },
                    )
                }
            }
        }
    }

    PairQrScannerSheet(
        visible = showQrScanner,
        onDismiss = { showQrScanner = false },
        onPairQrScanned = { origin, code ->
            showQrScanner = false
            onPairQrScanned(origin, code)
        },
        allowDebugLoopbackHttp = allowDebugLoopbackHttp,
        onSwitchToManualPairCode = {
            showQrScanner = false
            showManualPairCodeCard = true
        },
    )
}

@Composable
private fun PairMetaRow(
    label: String,
    value: String,
    tabular: Boolean = false,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        ToneText(
            text = label,
            color = colors.inkMuted,
            style = ToneTheme.typography.sm,
        )
        Spacer(modifier = Modifier.padding(horizontal = spacing.space2))
        ToneText(
            text = value,
            color = colors.ink,
            style = if (tabular) ToneTheme.typography.sm.tabularNums() else ToneTheme.typography.sm,
        )
    }
}
