package com.fdbase.mobile

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.fdbase.mobile.core.diagnostics.DiagnosticsRoute
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.feature.approvals.ApprovalFilter
import com.fdbase.mobile.feature.approvals.ApprovalsListScreen
import com.fdbase.mobile.feature.approvals.ApprovalsUiState
import com.fdbase.mobile.feature.hub.HubChatAvailability
import com.fdbase.mobile.feature.hub.HubScreen
import com.fdbase.mobile.feature.hub.HubUiState
import com.fdbase.mobile.feature.onboarding.OnboardingScreen
import com.fdbase.mobile.feature.onboarding.OnboardingUiState
import com.fdbase.mobile.feature.settings.SettingsScreen
import com.fdbase.mobile.feature.settings.SettingsUiState
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.collections.immutable.persistentListOf
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Golden screenshot regression suite for core Feature screens (Onboarding, Hub, Approvals,
 * Settings) across Light, Dark, and `fontScale = 1.5f`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h915dp-xxhdpi")
class CoreFeaturesRoborazziTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val crossPlatformOptions = RoborazziOptions(
        compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.03f),
    )

    // --- Onboarding ---
    @Test
    fun onboardingLight() = captureScreen(ThemeMode.LIGHT, 1.0f, "feature_onboarding_light.png") {
        SampleOnboarding()
    }

    @Test
    fun onboardingDark() = captureScreen(ThemeMode.DARK, 1.0f, "feature_onboarding_dark.png") {
        SampleOnboarding()
    }

    @Test
    fun onboardingFontScale150() = captureScreen(ThemeMode.LIGHT, 1.5f, "feature_onboarding_fontscale_1_5.png") {
        SampleOnboarding()
    }

    // --- Hub ---
    @Test
    fun hubLight() = captureScreen(ThemeMode.LIGHT, 1.0f, "feature_hub_light.png") {
        SampleHub()
    }

    @Test
    fun hubDark() = captureScreen(ThemeMode.DARK, 1.0f, "feature_hub_dark.png") {
        SampleHub()
    }

    @Test
    fun hubFontScale150() = captureScreen(ThemeMode.LIGHT, 1.5f, "feature_hub_fontscale_1_5.png") {
        SampleHub()
    }

    // --- Approvals ---
    @Test
    fun approvalsLight() = captureScreen(ThemeMode.LIGHT, 1.0f, "feature_approvals_light.png") {
        SampleApprovals()
    }

    @Test
    fun approvalsDark() = captureScreen(ThemeMode.DARK, 1.0f, "feature_approvals_dark.png") {
        SampleApprovals()
    }

    @Test
    fun approvalsFontScale150() = captureScreen(ThemeMode.LIGHT, 1.5f, "feature_approvals_fontscale_1_5.png") {
        SampleApprovals()
    }

    // --- Settings ---
    @Test
    fun settingsLight() = captureScreen(ThemeMode.LIGHT, 1.0f, "feature_settings_light.png") {
        SampleSettings()
    }

    @Test
    fun settingsDark() = captureScreen(ThemeMode.DARK, 1.0f, "feature_settings_dark.png") {
        SampleSettings()
    }

    @Test
    fun settingsFontScale150() = captureScreen(ThemeMode.LIGHT, 1.5f, "feature_settings_fontscale_1_5.png") {
        SampleSettings()
    }

    private fun captureScreen(
        themeMode: ThemeMode,
        fontScale: Float,
        fileName: String,
        content: @Composable () -> Unit,
    ) {
        composeRule.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(
                LocalDensity provides Density(density = baseDensity.density, fontScale = fontScale),
            ) {
                ToneTheme(themeMode = themeMode, reducedMotion = true) {
                    content()
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onRoot().captureRoboImage(
            filePath = "src/test/snapshots/images/$fileName",
            roborazziOptions = crossPlatformOptions,
        )
    }

    @Composable
    private fun SampleOnboarding() {
        OnboardingScreen(
            state = OnboardingUiState(
                serverUrlInput = "workspace.fdbase.invalid",
                diagnosticsConsentEnabled = false,
            ),
            onServerUrlChanged = {},
            onProbeServer = {},
            onDismissSkewWarning = {},
            onUsernameChanged = {},
            onPasswordChanged = {},
            onSubmitPasswordLogin = {},
            onStartOidcLogin = {},
            onPairCodeChanged = {},
            onPreviewPairCode = {},
            onConfirmPairRedeem = {},
            onCancelPairConfirmation = {},
            onConfirmTrustCertificate = {},
            onDismissTrustCertificate = {},
            onDiagnosticsConsentChanged = {},
            onClearError = {},
        )
    }

    @Composable
    private fun SampleHub() {
        HubScreen(
            state = HubUiState(
                workspaceName = "华东交付中心",
                userDisplayName = "林致远",
                pendingApprovalsCount = 2,
                chatAvailability = HubChatAvailability.AVAILABLE,
                spaces = persistentListOf(
                    SpaceSummary(id = "sp_1", slug = "ops", name = "运营空间"),
                ),
                conversations = persistentListOf(
                    ConversationSummary(
                        id = "conv_1",
                        title = "Q4 供应商交付风险复盘",
                        lastMessagePreview = "已完成 3 项关键里程碑核对",
                        unreadCount = 1,
                        updatedAt = "2026-12-26T09:30:00Z",
                    ),
                    ConversationSummary(
                        id = "conv_2",
                        title = "华东产线排班优化建议",
                        lastMessagePreview = "建议将二号产线窗口提前两天",
                        unreadCount = 0,
                        updatedAt = "2026-12-25T18:10:00Z",
                    ),
                ),
            ),
            onRefresh = {},
            onCreateConversation = {},
            onConversationClick = {},
            onApprovalsClick = {},
            onOpenExternalUrl = {},
            onOpenDeepLink = {},
        )
    }

    @Composable
    private fun SampleApprovals() {
        ApprovalsListScreen(
            state = ApprovalsUiState(
                filter = ApprovalFilter.PENDING,
                items = persistentListOf(
                    ApprovalItem(
                        id = "apr_1",
                        title = "华东大区季度特批折扣",
                        status = ApprovalStatus.PENDING,
                        riskLevel = ApprovalRiskLevel.L2,
                        contextSummary = "涉及 12 份年度框架协议，需复核毛利底线。",
                        requestedByName = "周明",
                    ),
                    ApprovalItem(
                        id = "apr_2",
                        title = "紧急切换备用冷链承运商",
                        status = ApprovalStatus.PENDING,
                        riskLevel = ApprovalRiskLevel.L3,
                        contextSummary = "临时变更物流通道，预计缩短交期 18 小时。",
                        requestedByName = "陈曦",
                    ),
                ),
            ),
            onRefresh = {},
            onSelectFilter = {},
            onOpenApproval = {},
        )
    }

    @Composable
    private fun SampleSettings() {
        val active = ServerProfile(
            id = "srv_1",
            name = "华东生产工作区",
            baseUrl = "https://workspace.fdbase.invalid",
        )
        SettingsScreen(
            state = SettingsUiState(
                activeServer = active,
                servers = persistentListOf(active),
                themeMode = ThemeMode.LIGHT,
                requireBiometricConfirmation = true,
                appVersion = "0.1.0",
                serverVersion = "2.4.0",
                apiVersion = "v1",
                diagnosticsRoute = DiagnosticsRoute.WORKSPACE_SERVER,
                installIdPreview = "fdb_9a1c",
            ),
            onSelectThemeMode = {},
            onSwitchServer = {},
            onAddServer = {},
            onRevokeSession = {},
            onLogout = {},
            onCopyDiagnostic = {},
            onRefresh = {},
        )
    }
}
