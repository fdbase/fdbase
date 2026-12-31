package com.fdbase.mobile.baselineprofile

import android.os.Build
import androidx.annotation.RequiresApi
import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Generates an ART Baseline Profile for FDBase Android (`com.fdbase.mobile`).
 *
 * Covers the critical user journeys:
 * 1. Cold start into MainActivity and splash dismissal
 * 2. Onboarding / server pairing screen layout & input focus
 * 3. Primary navigation destinations (Hub, Spaces, Approvals, Settings) when an active session is present
 */
@RunWith(AndroidJUnit4::class)
@RequiresApi(Build.VERSION_CODES.P)
class BaselineProfileGenerator {

    @get:Rule
    val baselineProfileRule = BaselineProfileRule()

    @Test
    fun generateBaselineProfile() {
        baselineProfileRule.collect(
            packageName = TARGET_PACKAGE,
            includeInStartupProfile = true,
            maxIterations = 3,
        ) {
            pressHome()
            startActivityAndWait()
            device.waitForIdle()

            // Exercise onboarding or top-level navigation tabs when visible
            for (destination in HOT_PATH_DESTINATIONS) {
                val target = device.wait(Until.findObject(By.res(destination.testTag)), 800L)
                    ?: device.wait(Until.findObject(By.textContains(destination.label)), 1_500L)
                if (target != null) {
                    target.click()
                    device.waitForIdle()
                }
            }
        }
    }

    data class HotPathDestination(
        val testTag: String,
        val label: String,
    )

    companion object {
        const val TARGET_PACKAGE = "com.fdbase.mobile"
        const val SHELL_NAVIGATION_RAIL_TAG = "shell_navigation_rail"
        val HOT_PATH_DESTINATIONS = listOf(
            HotPathDestination(testTag = "tab_hub", label = "指挥中心"),
            HotPathDestination(testTag = "tab_approvals", label = "审批"),
            HotPathDestination(testTag = "tab_spaces", label = "空间"),
            HotPathDestination(testTag = "tab_settings", label = "设置"),
        )
    }
}
