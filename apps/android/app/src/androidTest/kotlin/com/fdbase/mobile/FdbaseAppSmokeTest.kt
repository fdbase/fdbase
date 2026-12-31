package com.fdbase.mobile

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * On-device / emulator instrumentation tests verifying clean cold launch,
 * Onboarding URL validation & editing, diagnostic consent default-off and toggling,
 * and QR pair entry presence.
 */
@RunWith(AndroidJUnit4::class)
class FdbaseAppSmokeTest {
    @get:Rule
    @Suppress("DEPRECATION")
    val composeRule = createAndroidComposeRule<MainActivity>()

    @Test
    fun coldLaunchShowsOnboardingAndEnablesConnectAfterUrlInput() {
        composeRule.waitForIdle()

        composeRule.onNodeWithText("接入您的 FDBase 工作区").assertIsDisplayed()
        composeRule.onNodeWithTag("onboarding_server_url").assertIsDisplayed()
        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsDisplayed()
        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsNotEnabled()

        composeRule.onNode(
            hasSetTextAction() and hasAnyAncestor(hasTestTag("onboarding_server_url")),
        ).performTextInput("https://workspace.example.invalid")
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsEnabled()
    }

    @Test
    fun onboardingRejectsInvalidNonLoopbackHttpUrl() {
        composeRule.waitForIdle()

        composeRule.onNode(
            hasSetTextAction() and hasAnyAncestor(hasTestTag("onboarding_server_url")),
        ).performTextInput("http://insecure.example.invalid")
        composeRule.waitForIdle()

        composeRule.onNodeWithTag("onboarding_connect_btn").performClick()
        composeRule.waitForIdle()

        composeRule.onNodeWithText("工作区地址格式不正确").assertIsDisplayed()
        composeRule.onNodeWithText("请使用加密连接地址，确保账号与资料传输安全。").assertIsDisplayed()
    }

    @Test
    fun onboardingServerUrlEditingUpdatesConnectButtonAndClearsError() {
        composeRule.waitForIdle()

        val urlInput = composeRule.onNode(
            hasSetTextAction() and hasAnyAncestor(hasTestTag("onboarding_server_url")),
        )
        urlInput.performTextInput("http://insecure.example.invalid")
        composeRule.onNodeWithTag("onboarding_connect_btn").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("工作区地址格式不正确").assertIsDisplayed()

        urlInput.performTextClearance()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsNotEnabled()

        urlInput.performTextInput("https://team.example.invalid")
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsEnabled()
    }

    @Test
    fun onboardingDiagnosticsConsentDefaultsToOffAndTogglesCleanly() {
        composeRule.waitForIdle()

        val consentToggle = composeRule.onNode(
            isToggleable() and hasAnyAncestor(hasTestTag("onboarding_diagnostics_consent")),
        )
        composeRule.onNodeWithTag("onboarding_diagnostics_consent").assertIsDisplayed()
        consentToggle.assertIsOff()

        consentToggle.performClick()
        composeRule.waitForIdle()
        consentToggle.assertIsOn()

        consentToggle.performClick()
        composeRule.waitForIdle()
        consentToggle.assertIsOff()
    }

    @Test
    fun onboardingDisplaysQrPairEntryPoint() {
        composeRule.waitForIdle()

        composeRule.onNodeWithText("扫码配对").assertIsDisplayed()
        composeRule.onNodeWithTag("onboarding_connect_btn").assertIsDisplayed()
    }
}
