package com.fdbase.mobile.benchmark

import androidx.benchmark.macro.CompilationMode
import androidx.benchmark.macro.FrameTimingMetric
import androidx.benchmark.macro.StartupMode
import androidx.benchmark.macro.StartupTimingMetric
import androidx.benchmark.macro.junit4.MacrobenchmarkRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Performance budgets enforced for FDBase Android releases:
 * - Cold start Time To Initial Display (TTID) < 400ms
 * - Scroll & navigation frame jank < 1.0% (frame overrun > 16.67ms at 60Hz)
 */
object PerformanceBudgetGuard {
    const val TARGET_PACKAGE = "com.fdbase.mobile"
    const val COLD_START_TTID_BUDGET_MS: Long = 400L
    const val MAX_FRAME_JANK_RATIO: Double = 0.01

    fun isColdStartWithinBudget(ttidMs: Double): Boolean =
        ttidMs.isFinite() && ttidMs >= 0.0 && ttidMs < COLD_START_TTID_BUDGET_MS.toDouble()

    fun isFrameJankWithinBudget(jankyFrames: Int, totalFrames: Int): Boolean {
        if (totalFrames <= 0 || jankyFrames < 0) return false
        return (jankyFrames.toDouble() / totalFrames.toDouble()) < MAX_FRAME_JANK_RATIO
    }

    fun assertColdStartWithinBudget(ttidMs: Double) {
        require(isColdStartWithinBudget(ttidMs)) {
            "Cold start TTID ${ttidMs}ms exceeded budget (< ${COLD_START_TTID_BUDGET_MS}ms)"
        }
    }

    fun assertFrameJankWithinBudget(jankyFrames: Int, totalFrames: Int) {
        require(isFrameJankWithinBudget(jankyFrames, totalFrames)) {
            val pct = if (totalFrames > 0) (jankyFrames * 100.0 / totalFrames) else 100.0
            "Frame jank ${"%.2f".format(pct)}% ($jankyFrames/$totalFrames) exceeded < 1.0% budget"
        }
    }
}

/**
 * Macrobenchmark suite measuring cold startup TTID (< 400ms budget) and Compose scroll/navigation
 * frame timing (< 1% frame jank budget) with ART Baseline Profile partial compilation.
 */
@RunWith(AndroidJUnit4::class)
class ColdStartAndFrameBenchmark {

    @get:Rule
    val benchmarkRule = MacrobenchmarkRule()

    @Test
    fun startupColdWithBaselineProfile() {
        benchmarkRule.measureRepeated(
            packageName = PerformanceBudgetGuard.TARGET_PACKAGE,
            metrics = listOf(StartupTimingMetric()),
            compilationMode = CompilationMode.Partial(),
            iterations = 5,
            startupMode = StartupMode.COLD,
        ) {
            pressHome()
            startActivityAndWait()
            device.waitForIdle()
        }
    }

    @Test
    fun scrollAndNavigationFrameTiming() {
        benchmarkRule.measureRepeated(
            packageName = PerformanceBudgetGuard.TARGET_PACKAGE,
            metrics = listOf(FrameTimingMetric()),
            compilationMode = CompilationMode.Partial(),
            iterations = 5,
            startupMode = StartupMode.WARM,
            setupBlock = {
                pressHome()
                startActivityAndWait()
                device.waitForIdle()
            },
        ) {
            for ((testTag, label) in PRIMARY_TABS) {
                val tab = device.wait(Until.findObject(By.res(testTag)), 600L)
                    ?: device.wait(Until.findObject(By.textContains(label)), 800L)
                if (tab != null) {
                    tab.click()
                    device.waitForIdle()
                }
            }
            val scrollable = device.wait(Until.findObject(By.scrollable(true)), 2_000L)
            if (scrollable != null) {
                scrollable.setGestureMargin(device.displayWidth / 5)
                scrollable.fling(Direction.DOWN)
                device.waitForIdle()
                scrollable.fling(Direction.UP)
                device.waitForIdle()
            }
        }
    }

    companion object {
        val PRIMARY_TABS: List<Pair<String, String>> = listOf(
            "tab_hub" to "指挥中心",
            "tab_approvals" to "审批",
            "tab_spaces" to "空间",
            "tab_settings" to "设置",
        )
    }
}
