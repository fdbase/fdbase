package com.fdbase.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.security.BiometricAuthResult
import com.fdbase.mobile.core.security.BiometricPromptHelper
import com.fdbase.mobile.core.security.OidcPkceCoordinator
import com.fdbase.mobile.core.security.ScreenSecurityPolicy
import com.fdbase.mobile.feature.settings.ThemePreferenceStore
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import javax.inject.Inject

/**
 * Fail-closed biometric approval mapper: ONLY [BiometricAuthResult.Succeeded] authorizes
 * high-risk L3 actions. Devices without credentials/biometrics enrolled or with unavailable
 * hardware fail closed (`false`) so approvals can never be silently bypassed.
 */
internal fun mapBiometricAuthResultToApproval(result: BiometricAuthResult): Boolean =
    when (result) {
        BiometricAuthResult.Succeeded -> true
        is BiometricAuthResult.NoCredentialsEnrolled,
        is BiometricAuthResult.Unavailable,
        BiometricAuthResult.Cancelled,
        is BiometricAuthResult.HardwareUnavailable,
        is BiometricAuthResult.Failed -> false
    }

@AndroidEntryPoint
class MainActivity : FragmentActivity() {

    @Inject
    lateinit var shellDependencies: FdbShellDependencies

    @Inject
    lateinit var themePreferenceStore: ThemePreferenceStore

    @Inject
    lateinit var oidcCoordinator: OidcPkceCoordinator

    internal val screenSecurityPolicy: ScreenSecurityPolicy = ScreenSecurityPolicy()
    private val pendingDeepLink = MutableStateFlow<String?>(null)
    private var isThemeLoaded by mutableStateOf(false)
    private var isSessionRestored by mutableStateOf(false)
    private var initialThemeMode by mutableStateOf(ThemeMode.SYSTEM)

    override fun onCreate(savedInstanceState: Bundle?) {
        val splashScreen = installSplashScreen()
        splashScreen.setKeepOnScreenCondition { !isThemeLoaded || !isSessionRestored }
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        // Only consume launch intent on fresh creation so configuration changes do not replay deep links.
        if (savedInstanceState == null) {
            captureDeepLink(intent)
        }

        // Load cached theme off the main thread while SplashScreen holds the window to prevent white flash.
        lifecycleScope.launch {
            val cached = withContext(shellDependencies.dispatchers.io) {
                themePreferenceStore.readCachedThemeModeSync()
            }
            initialThemeMode = cached
            isThemeLoaded = true
        }

        setContent {
            val shouldSecureWindow by screenSecurityPolicy.shouldSecureWindow
                .collectAsStateWithLifecycle()
            LaunchedEffect(shouldSecureWindow) {
                applyScreenSecurityFlag(shouldSecureWindow)
            }

            val themeMode by themePreferenceStore.themeMode
                .collectAsStateWithLifecycle(initialValue = initialThemeMode)
            val darkTheme = when (themeMode) {
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
                ThemeMode.LIGHT -> false
                ThemeMode.DARK -> true
            }

            DisposableEffect(darkTheme) {
                val barStyle = if (darkTheme) {
                    SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                } else {
                    SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                }
                enableEdgeToEdge(
                    statusBarStyle = barStyle,
                    navigationBarStyle = barStyle,
                )
                onDispose {}
            }

            FdbShellApp(
                deps = shellDependencies,
                themeMode = themeMode,
                pendingDeepLinkFlow = pendingDeepLink,
                onConsumeDeepLink = { pendingDeepLink.value = null },
                onInitialRestoreComplete = { isSessionRestored = true },
                onLaunchCustomTab = { authUrl -> launchCustomTab(authUrl) },
                onOpenExternalUrl = { url -> openExternalBrowser(url) },
                onCopyText = { text -> copyToClipboard(text) },
                onRequestBiometric = { title, subtitle, onResult ->
                    BiometricPromptHelper.authenticate(
                        activity = this@MainActivity,
                        title = title,
                        subtitle = subtitle,
                    ) { result ->
                        onResult(mapBiometricAuthResultToApproval(result))
                    }
                },
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingIntent(intent)
    }

    internal fun handleIncomingIntent(intent: Intent) {
        setIntent(intent)
        captureDeepLink(intent)
    }

    /**
     * Applies or clears `WindowManager.LayoutParams.FLAG_SECURE` on the host window.
     * Driven by [screenSecurityPolicy] so standard browsing remains unaffected by default
     * while tenant/sensitive-screen policies enforce screenshot protection.
     */
    fun applyScreenSecurityFlag(secure: Boolean) {
        val currentWindow = window ?: return
        if (secure) {
            currentWindow.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            currentWindow.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

    private fun captureDeepLink(intent: Intent?) {
        val raw = intent?.dataString?.trim()
        if (!raw.isNullOrEmpty() && raw.startsWith("fdb://", ignoreCase = true)) {
            pendingDeepLink.value = raw
        }
    }

    private fun launchCustomTab(authorizationUrl: String) {
        runCatching {
            val customTabsIntent = oidcCoordinator.buildCustomTabsIntent()
            customTabsIntent.launchUrl(this, Uri.parse(authorizationUrl))
        }.onFailure { err ->
            FdbLogger.w(TAG, "Unable to open Chrome Custom Tabs; falling back to external browser", err)
            openExternalBrowser(authorizationUrl)
        }
    }

    private fun openExternalBrowser(url: String) {
        runCatching {
            val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            startActivity(viewIntent)
        }.onFailure { err ->
            FdbLogger.w(TAG, "Failed to launch external URL", err)
        }
    }

    private fun copyToClipboard(text: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText("FDBase", text))
    }

    companion object {
        private const val TAG = "MainActivity"
    }
}
