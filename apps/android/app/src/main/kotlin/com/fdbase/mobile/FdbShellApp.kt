package com.fdbase.mobile

import android.content.Context
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.DEFAULT_ARGS_KEY
import androidx.lifecycle.HasDefaultViewModelProviderFactory
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.CreationExtras
import androidx.lifecycle.viewmodel.MutableCreationExtras
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.runtime.NavBackStack
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberNavBackStack
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.diagnostics.DiagnosticsService
import com.fdbase.mobile.core.diagnostics.FDBCrashHandler
import com.fdbase.mobile.core.diagnostics.PendingCrashReport
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.DynamicPluginEntry
import com.fdbase.mobile.core.model.FdbDeepLinkParser
import com.fdbase.mobile.core.model.FdbRoute
import com.fdbase.mobile.core.model.OsLayoutChangedEvent
import com.fdbase.mobile.core.model.ServerProfile
import com.fdbase.mobile.core.model.ShellNavigationPolicy
import com.fdbase.mobile.core.model.ShellTabKind
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.network.FdbSseClient
import com.fdbase.mobile.core.network.MutableActiveServerSessionProvider
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.tone.LocalToneContentColor
import com.fdbase.mobile.core.tone.ToneBottomBar
import com.fdbase.mobile.core.tone.ToneBottomBarItem
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneBrandOverride
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneNavigationRail
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import com.fdbase.mobile.di.FdbServerRegistry
import com.fdbase.mobile.feature.approvals.ApprovalsRoute
import com.fdbase.mobile.feature.approvals.ApprovalsViewModel
import com.fdbase.mobile.feature.calendar.CalendarRoute
import com.fdbase.mobile.feature.calendar.CalendarViewModel
import com.fdbase.mobile.feature.chat.ChatRoute
import com.fdbase.mobile.feature.chat.ChatViewModel
import com.fdbase.mobile.feature.hub.HubRoute
import com.fdbase.mobile.feature.hub.HubViewModel
import com.fdbase.mobile.feature.kb.KbRoute
import com.fdbase.mobile.feature.kb.KbViewModel
import com.fdbase.mobile.feature.onboarding.OnboardingRoute
import com.fdbase.mobile.feature.onboarding.OnboardingViewModel
import com.fdbase.mobile.feature.memory.MemoryRoute
import com.fdbase.mobile.feature.ontology.OntologyRoute
import com.fdbase.mobile.feature.ontology.OntologyViewModel
import com.fdbase.mobile.feature.settings.SettingsRoute
import com.fdbase.mobile.feature.settings.SettingsViewModel
import com.fdbase.mobile.feature.spaces.SpacesPane
import com.fdbase.mobile.feature.spaces.SpacesRoute
import com.fdbase.mobile.feature.spaces.SpacesViewModel
import com.fdbase.mobile.feature.tables.TablesRoute
import com.fdbase.mobile.feature.tables.TablesViewModel
import com.fdbase.mobile.feature.voicecapture.VoiceCaptureRoute
import com.fdbase.mobile.feature.voicecapture.VoiceCaptureViewModel
import com.fdbase.mobile.navigation.FdbNavKey
import com.fdbase.mobile.navigation.FdbNavSavedStateConfiguration
import com.fdbase.mobile.navigation.toShellNavKey
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class FdbShellDependencies @Inject constructor(
    @ApplicationContext val appContext: Context,
    val dispatchers: AppDispatchers,
    val runtimeConfig: AppRuntimeConfig,
    val offlineCacheStore: OfflineCacheStore,
    val credentialVault: CredentialVault,
    val diagnosticsService: DiagnosticsService,
    val crashHandler: FDBCrashHandler,
    val activeServerSessionProvider: MutableActiveServerSessionProvider,
    val serverRegistry: FdbServerRegistry,
)

/**
 * Activity-retained Hilt state holder preserving critical shell state across configuration
 * changes / screen rotation so rotation never flashes a blank loading screen or drops
 * pending post-auth deep links.
 */
@HiltViewModel
class FdbShellStateHolder @Inject constructor() : ViewModel() {
    var isRestoringSession by mutableStateOf(true)
    var hasCompletedInitialRestore by mutableStateOf(false)
    var activeServer by mutableStateOf<ServerProfile?>(null)
    var brandConfig by mutableStateOf<BrandConfig?>(null)
    var orgMode by mutableStateOf<String?>(null)
    var pendingApprovalsCount by mutableIntStateOf(0)
    var pendingPostAuthNavKey by mutableStateOf<FdbNavKey?>(null)
    var allowedEntryOrigins by mutableStateOf<List<String>>(emptyList())
}

private enum class MainTab(
    val kind: ShellTabKind,
    val id: String,
    val label: String,
    val navKey: FdbNavKey,
) {
    HUB(ShellTabKind.HUB, "hub", "指挥中心", FdbNavKey.Hub),
    APPROVALS(ShellTabKind.APPROVALS, "approvals", "审批", FdbNavKey.Approvals),
    SPACES(ShellTabKind.SPACES, "spaces", "空间", FdbNavKey.Spaces),
    SETTINGS(ShellTabKind.SETTINGS, "settings", "设置", FdbNavKey.Settings),
    ;

    companion object {
        fun fromKind(kind: ShellTabKind): MainTab = when (kind) {
            ShellTabKind.HUB -> HUB
            ShellTabKind.APPROVALS -> APPROVALS
            ShellTabKind.SPACES -> SPACES
            ShellTabKind.SETTINGS -> SETTINGS
        }
    }
}

@Composable
fun FdbShellApp(
    deps: FdbShellDependencies,
    themeMode: ThemeMode,
    pendingDeepLinkFlow: StateFlow<String?>,
    onConsumeDeepLink: () -> Unit,
    onInitialRestoreComplete: () -> Unit = {},
    onLaunchCustomTab: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onCopyText: (String) -> Unit,
    onRequestBiometric: (title: String, subtitle: String, onResult: (Boolean) -> Unit) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val onboardingViewModel: OnboardingViewModel = hiltViewModel()
    val sessionStoreHost: SessionScopedViewModelStoreHost = hiltViewModel()
    val shellState: FdbShellStateHolder = hiltViewModel()
    val hostViewModelStoreOwner = LocalViewModelStoreOwner.current

    var isAddingServer by rememberSaveable { mutableStateOf(false) }
    var pendingCrashReport by remember { mutableStateOf<PendingCrashReport?>(null) }
    var crashNoteInput by remember { mutableStateOf("") }
    var isSendingCrash by remember { mutableStateOf(false) }
    var crashRecoveryError by remember { mutableStateOf<HumanError?>(null) }

    val backStack = rememberNavBackStack(
        configuration = FdbNavSavedStateConfiguration,
        FdbNavKey.Hub,
    )

    // Initial asynchronous session & brand restore (zero blocking main-thread I/O, zero pre-consent telemetry)
    LaunchedEffect(deps) {
        if (shellState.hasCompletedInitialRestore) {
            onInitialRestoreComplete()
            return@LaunchedEffect
        }

        val restored = withContext(deps.dispatchers.io) {
            val server = deps.offlineCacheStore.getActiveServerProfile()
                ?: deps.offlineCacheStore.listServerProfiles().firstOrNull()
            if (server != null) {
                deps.serverRegistry.hydrateSpkiPinsForServer(server.id, server.baseUrl)
                val creds = deps.credentialVault.readCredentials(server.id)
                if (creds?.hasAuthSecret == true) {
                    val cachedBrand = deps.offlineCacheStore.readBrand(server.id)
                    server to cachedBrand
                } else {
                    null
                }
            } else {
                null
            }
        }
        if (restored != null) {
            val (server, cachedBrand) = restored
            deps.activeServerSessionProvider.setActiveServer(server)
            deps.serverRegistry.resetUnauthorizedGate(server.id)
            shellState.activeServer = server
            shellState.brandConfig = cachedBrand
        } else {
            deps.activeServerSessionProvider.setActiveServer(null)
        }
        shellState.isRestoringSession = false
        shellState.hasCompletedInitialRestore = true
        onInitialRestoreComplete()

        // Single merged diagnostics preferences load: collect historical exits, check pending crashes,
        // and strictly respect 3B opt-in consent before any telemetry dispatch.
        val pendingCrash = withContext(deps.dispatchers.io) {
            runCatching { deps.crashHandler.collectHistoricalProcessExits(deps.appContext) }
            val prefs = deps.diagnosticsService.loadPreferences()
            val crash = if (prefs.consentConfirmed && prefs.crashReportingEnabled) {
                deps.diagnosticsService.listPendingCrashes().firstOrNull()
            } else {
                null
            }
            if (prefs.consentConfirmed && prefs.telemetryEnabled) {
                runCatching {
                    deps.diagnosticsService.sendTelemetryIfDue(
                        appVersion = deps.runtimeConfig.clientVersion,
                        osVersion = "Android ${Build.VERSION.RELEASE ?: "unknown"} (API ${Build.VERSION.SDK_INT})",
                    )
                }
            }
            crash
        }
        pendingCrashReport = pendingCrash
    }

    // Consume incoming `fdb://` deep links from Intent / Chrome Custom Tabs / QR scanner
    val pendingDeepLink by pendingDeepLinkFlow.collectAsStateWithLifecycle()
    LaunchedEffect(pendingDeepLink, shellState.activeServer, isAddingServer, shellState.isRestoringSession) {
        val raw = pendingDeepLink ?: return@LaunchedEffect
        if (shellState.isRestoringSession) return@LaunchedEffect
        val route = FdbDeepLinkParser.parse(raw)
        onConsumeDeepLink()
        if (route == null) return@LaunchedEffect

        when (route) {
            is FdbRoute.PairConfirm -> {
                onboardingViewModel.resetForm()
                isAddingServer = shellState.activeServer != null
                onboardingViewModel.handlePairDeepLink(route.origin, route.code)
            }

            is FdbRoute.AuthCallback -> {
                val canRestoreOidc = onboardingViewModel.hasPendingOidcSession ||
                    onboardingViewModel.hasRestorableOidcSession()
                if (shellState.activeServer == null || isAddingServer || canRestoreOidc) {
                    if (canRestoreOidc && shellState.activeServer != null) {
                        isAddingServer = true
                    }
                    onboardingViewModel.handleOidcCallback(route.rawUri)
                }
            }

            FdbRoute.Onboarding -> {
                onboardingViewModel.resetForm()
                isAddingServer = true
            }

            else -> {
                val targetKey = route.toShellNavKey() ?: return@LaunchedEffect
                if (shellState.activeServer != null) {
                    isAddingServer = false
                    navigateToNavKey(backStack, targetKey)
                } else {
                    shellState.pendingPostAuthNavKey = targetKey
                }
            }
        }
    }

    val brandOverride = remember(shellState.brandConfig) {
        shellState.brandConfig?.palette?.let(::ToneBrandOverride)
    }

    ToneTheme(
        themeMode = themeMode,
        brandOverride = brandOverride,
    ) {
        val colors = ToneTheme.colors
        val server = shellState.activeServer

        if (shellState.isRestoringSession) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.bg),
            )
            return@ToneTheme
        }

        if (server == null || isAddingServer) {
            OnboardingRoute(
                viewModel = onboardingViewModel,
                onAuthenticated = { profile ->
                    scope.launch {
                        deps.serverRegistry.hydrateSpkiPinsForServer(profile.id, profile.baseUrl)
                        deps.serverRegistry.resetUnauthorizedGate(profile.id)
                        deps.activeServerSessionProvider.setActiveServer(profile)
                        val nextBrand = withContext(deps.dispatchers.io) {
                            deps.offlineCacheStore.readBrand(profile.id)
                        }
                        sessionStoreHost.clearSession(profile.id)
                        onboardingViewModel.resetForm()
                        shellState.activeServer = profile
                        shellState.brandConfig = nextBrand
                        shellState.orgMode = null
                        shellState.pendingApprovalsCount = 0
                        shellState.allowedEntryOrigins = emptyList()
                        isAddingServer = false
                        val deferredTarget = shellState.pendingPostAuthNavKey
                        shellState.pendingPostAuthNavKey = null
                        resetBackStackTo(backStack, FdbNavKey.Hub)
                        if (deferredTarget != null && deferredTarget != FdbNavKey.Hub) {
                            navigateToNavKey(backStack, deferredTarget)
                        }
                    }
                },
                onLaunchCustomTab = onLaunchCustomTab,
                canNavigateBack = server != null && isAddingServer,
                onNavigateBack = { isAddingServer = false },
            )
        } else {
            val transitionAfterServerSignOut: (ServerProfile, Boolean) -> Unit = { signedOutServer, expired ->
                scope.launch {
                    withContext(deps.dispatchers.io) {
                        deps.offlineCacheStore.wipeServer(signedOutServer.id)
                        deps.credentialVault.clearServer(signedOutServer.id)
                        deps.serverRegistry.evictServerSession(
                            serverId = signedOutServer.id,
                            baseUrl = signedOutServer.baseUrl,
                            reason = if (expired) "session_expired" else "logout",
                        )
                    }

                    val nextActive = if (expired) {
                        null
                    } else {
                        withContext(deps.dispatchers.io) {
                            val remaining = deps.offlineCacheStore.listServerProfiles()
                                .firstOrNull { it.id != signedOutServer.id }
                            if (remaining != null) {
                                deps.serverRegistry.hydrateSpkiPinsForServer(remaining.id, remaining.baseUrl)
                                val creds = deps.credentialVault.readCredentials(remaining.id)
                                if (creds?.hasAuthSecret == true) {
                                    deps.offlineCacheStore.setActiveServer(remaining.id)
                                    remaining to deps.offlineCacheStore.readBrand(remaining.id)
                                } else {
                                    null
                                }
                            } else {
                                null
                            }
                        }
                    }

                    // P0-2: Physically clear all session-scoped ViewModels & Nav3 entry ViewModels
                    sessionStoreHost.clearSession(signedOutServer.id)
                    onboardingViewModel.resetForm()

                    if (nextActive != null) {
                        val (nextServer, nextBrand) = nextActive
                        deps.serverRegistry.resetUnauthorizedGate(nextServer.id)
                        deps.activeServerSessionProvider.setActiveServer(nextServer)
                        shellState.activeServer = nextServer
                        shellState.brandConfig = nextBrand
                    } else {
                        deps.activeServerSessionProvider.setActiveServer(null)
                        shellState.activeServer = null
                        shellState.brandConfig = null
                    }
                    shellState.orgMode = null
                    shellState.pendingApprovalsCount = 0
                    shellState.allowedEntryOrigins = emptyList()
                    isAddingServer = false
                    resetBackStackTo(backStack, FdbNavKey.Hub)
                }
            }

            val sessionEpoch = sessionStoreHost.sessionEpochFor(server.id)
            val sessionHandle = remember(server.id, sessionEpoch, hostViewModelStoreOwner) {
                sessionStoreHost.acquireSession(
                    serverId = server.id,
                    factoryDelegate = hostViewModelStoreOwner as? HasDefaultViewModelProviderFactory,
                )
            }

            key(server.id, sessionHandle.epoch) {
                CompositionLocalProvider(LocalViewModelStoreOwner provides sessionHandle.owner) {
                    AuthenticatedShell(
                        deps = deps,
                        server = server,
                        sessionEpoch = sessionHandle.epoch,
                        backStack = backStack,
                        orgMode = shellState.orgMode,
                        pendingApprovalsCount = shellState.pendingApprovalsCount,
                        allowedEntryOrigins = shellState.allowedEntryOrigins,
                        onOrgModeChanged = { shellState.orgMode = it },
                        onPendingApprovalsCountChanged = { shellState.pendingApprovalsCount = it },
                        onBrandUpdated = { updated -> shellState.brandConfig = updated },
                        onAllowedEntryOriginsUpdated = { origins -> shellState.allowedEntryOrigins = origins },
                        onOpenExternalUrl = { candidate ->
                            resolveExternalUrl(
                                serverBaseUrl = server.baseUrl,
                                candidate = candidate,
                                allowedEntryOrigins = shellState.allowedEntryOrigins,
                                allowDebugLoopbackHttp = deps.runtimeConfig.allowDebugLoopbackHttp,
                            )?.let(onOpenExternalUrl)
                        },
                        onOpenDeepLink = { uri ->
                            val parsed = FdbDeepLinkParser.parse(uri)
                            when (parsed) {
                                is FdbRoute.PairConfirm -> {
                                    onboardingViewModel.resetForm()
                                    isAddingServer = true
                                    onboardingViewModel.handlePairDeepLink(parsed.origin, parsed.code)
                                }
                                is FdbRoute.AuthCallback -> Unit
                                FdbRoute.Onboarding -> {
                                    onboardingViewModel.resetForm()
                                    isAddingServer = true
                                }
                                null -> Unit
                                else -> parsed.toShellNavKey()?.let { navigateToNavKey(backStack, it) }
                            }
                        },
                        onCopyDiagnostic = onCopyText,
                        onRequestBiometric = onRequestBiometric,
                        onSwitchServer = { nextServer ->
                            scope.launch {
                                deps.serverRegistry.abortActiveVoiceCapture(server.id, reason = "server_switched")
                                deps.serverRegistry.hydrateSpkiPinsForServer(nextServer.id, nextServer.baseUrl)
                                deps.serverRegistry.resetUnauthorizedGate(nextServer.id)
                                deps.activeServerSessionProvider.setActiveServer(nextServer)
                                val nextBrand = withContext(deps.dispatchers.io) {
                                    deps.offlineCacheStore.readBrand(nextServer.id)
                                }
                                shellState.activeServer = nextServer
                                shellState.brandConfig = nextBrand
                                shellState.orgMode = null
                                shellState.pendingApprovalsCount = 0
                                shellState.allowedEntryOrigins = emptyList()
                                resetBackStackTo(backStack, FdbNavKey.Hub)
                            }
                        },
                        onAddServer = {
                            onboardingViewModel.resetForm()
                            isAddingServer = true
                        },
                        onSessionExpired = { transitionAfterServerSignOut(server, true) },
                        onLoggedOut = { transitionAfterServerSignOut(server, false) },
                    )
                }
            }
        }

        // Next-launch calm opt-in crash recovery sheet (never auto-sends without user confirmation)
        val activeCrash = pendingCrashReport
        ToneBottomSheet(
            visible = activeCrash != null,
            onDismissRequest = {
                activeCrash?.let { report ->
                    scope.launch {
                        deps.diagnosticsService.discardPendingCrash(report.id)
                        crashNoteInput = ""
                        crashRecoveryError = null
                        pendingCrashReport = deps.diagnosticsService.listPendingCrashes().firstOrNull()
                    }
                }
            },
            title = "上次意外退出，帮我们修复它",
        ) {
            if (activeCrash != null) {
                val spacing = ToneTheme.spacing
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(spacing.space3),
                ) {
                    ToneText(
                        text = "应用已自动移除所有凭据、令牌与个人路径信息。您可以补充说明或展开预览完整脱敏报告。",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.caption,
                    )
                    crashRecoveryError?.let { err ->
                        ToneHumanErrorView(error = err, onAction = { crashRecoveryError = null })
                    }
                    ToneTextField(
                        value = crashNoteInput,
                        onValueChange = { crashNoteInput = it },
                        label = "补充说明（可选）",
                        placeholder = "例如：打开审批详情时意外退出",
                        singleLine = false,
                    )
                    ToneL2Disclosure(title = "预览脱敏诊断报告") {
                        ToneText(
                            text = activeCrash.redactedPayloadJson,
                            color = colors.inkMuted,
                            style = ToneTheme.typography.code,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                    ) {
                        ToneButton(
                            label = "忽略",
                            onClick = {
                                scope.launch {
                                    deps.diagnosticsService.discardPendingCrash(activeCrash.id)
                                    crashNoteInput = ""
                                    crashRecoveryError = null
                                    pendingCrashReport = deps.diagnosticsService.listPendingCrashes().firstOrNull()
                                }
                            },
                            variant = ToneButtonVariant.Secondary,
                            enabled = !isSendingCrash,
                            modifier = Modifier.weight(1f),
                        )
                        ToneButton(
                            label = "发送报告",
                            onClick = {
                                scope.launch {
                                    isSendingCrash = true
                                    crashRecoveryError = null
                                    val res = deps.diagnosticsService.sendPendingCrash(
                                        id = activeCrash.id,
                                        userNote = crashNoteInput.trim().takeIf { it.isNotEmpty() },
                                    )
                                    isSendingCrash = false
                                    when (res) {
                                        is AppResult.Success -> {
                                            crashNoteInput = ""
                                            pendingCrashReport = deps.diagnosticsService.listPendingCrashes().firstOrNull()
                                        }
                                        is AppResult.Failure -> {
                                            crashRecoveryError = res.error
                                        }
                                    }
                                }
                            },
                            variant = ToneButtonVariant.Primary,
                            enabled = !isSendingCrash,
                            loading = isSendingCrash,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AuthenticatedShell(
    deps: FdbShellDependencies,
    server: ServerProfile,
    sessionEpoch: Long,
    backStack: NavBackStack<NavKey>,
    orgMode: String?,
    pendingApprovalsCount: Int,
    allowedEntryOrigins: List<String>,
    onOrgModeChanged: (String?) -> Unit,
    onPendingApprovalsCountChanged: (Int) -> Unit,
    onBrandUpdated: (BrandConfig) -> Unit,
    onAllowedEntryOriginsUpdated: (List<String>) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenDeepLink: (String) -> Unit,
    onCopyDiagnostic: (String) -> Unit,
    onRequestBiometric: (title: String, subtitle: String, onResult: (Boolean) -> Unit) -> Unit,
    onSwitchServer: (ServerProfile) -> Unit,
    onAddServer: () -> Unit,
    onSessionExpired: () -> Unit,
    onLoggedOut: () -> Unit,
) {
    val endpoint = remember(server.id, server.baseUrl) {
        ServerEndpoint(serverId = server.id, baseUrl = server.baseUrl)
    }
    val sessionViewModelStoreOwner = LocalViewModelStoreOwner.current

    // Keep HubViewModel eager for the initial tab; lazily create Approvals/Spaces/Settings inside their Nav3 entry scopes.
    val hubViewModel: HubViewModel = hiltViewModel(key = "hub_${server.id}_$sessionEpoch")
    var lastVisitedSpaceSlug by rememberSaveable(server.id, sessionEpoch) { mutableStateOf<String?>(null) }

    // Load server ui-manifest allowed_entry_origins once per active server session when not yet populated
    LaunchedEffect(server.id, server.baseUrl) {
        if (allowedEntryOrigins.isEmpty()) {
            val manifest = withContext(deps.dispatchers.io) {
                runCatching { deps.serverRegistry.apiClient.fetchUiManifest(endpoint) }.getOrNull()
            }
            if (manifest is AppResult.Success && manifest.value.allowedEntryOrigins.isNotEmpty()) {
                onAllowedEntryOriginsUpdated(manifest.value.allowedEntryOrigins)
            }
        }
    }

    // P0-2: React to single-flight HTTP 401 unauthorized events
    LaunchedEffect(server.id) {
        deps.serverRegistry.unauthorizedEvents.collect { expiredServerId ->
            if (expiredServerId == server.id) {
                onSessionExpired()
            }
        }
    }

    // P0-2: Real-time auth revocation & cross-device os_layout_changed SSE stream (/api/v1/auth/events)
    LaunchedEffect(server.id, server.baseUrl) {
        var lastSeenLayoutRevision = 0
        try {
            deps.serverRegistry.sseClientFor(server.baseUrl)
                .streamAuthEvents(endpoint)
                .collect { frame ->
                    val eventName = frame.event.trim().lowercase()
                    if (eventName == FdbSseClient.EVENT_AUTH_REVOKED ||
                        eventName == FdbSseClient.EVENT_SESSION_REVOKED ||
                        eventName == FdbSseClient.EVENT_KILL_SWITCH
                    ) {
                        onSessionExpired()
                    } else {
                        val layoutEvent = OsLayoutChangedEvent.parseOrNull(frame)
                        if (layoutEvent != null &&
                            (layoutEvent.revision == 0 || layoutEvent.revision > lastSeenLayoutRevision)
                        ) {
                            if (layoutEvent.revision > lastSeenLayoutRevision) {
                                lastSeenLayoutRevision = layoutEvent.revision
                            }
                            hubViewModel.refreshForOsLayoutChange()
                        }
                    }
                }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            FdbLogger.w("AuthenticatedShell", "Auth SSE stream ended", t)
        }
    }

    val hubUiState by hubViewModel.uiState.collectAsStateWithLifecycle()
    val currentKey = (backStack.lastOrNull() as? FdbNavKey) ?: FdbNavKey.Hub

    val popBack: () -> Unit = {
        if (backStack.size > 1) {
            backStack.removeAt(backStack.lastIndex)
        } else if (currentKey != FdbNavKey.Hub) {
            resetBackStackTo(backStack, FdbNavKey.Hub)
        }
    }

    // Predictive Back handling for sub-screens & secondary tabs (internal sub-pane BackHandlers live inside their lazy Nav3 entries)
    BackHandler(enabled = backStack.size > 1 || currentKey != FdbNavKey.Hub) {
        popBack()
    }

    val showBottomBar = currentKey !is FdbNavKey.Chat &&
        currentKey !is FdbNavKey.VoiceCapture &&
        currentKey !is FdbNavKey.KnowledgeBase &&
        currentKey !is FdbNavKey.Tables &&
        currentKey !is FdbNavKey.Calendar &&
        currentKey !is FdbNavKey.Ontology &&
        currentKey !is FdbNavKey.Memory

    val visibleTabs = remember(orgMode, pendingApprovalsCount) {
        ShellNavigationPolicy.visibleTabs(
            orgMode = orgMode,
            pendingApprovalsCount = pendingApprovalsCount,
        ).map(MainTab::fromKind)
    }

    val selectedTab = when (currentKey) {
        FdbNavKey.Hub, is FdbNavKey.ExtensionView -> MainTab.HUB
        FdbNavKey.Approvals, is FdbNavKey.ApprovalDetail -> MainTab.APPROVALS
        FdbNavKey.Spaces, is FdbNavKey.SpaceDetail -> MainTab.SPACES
        FdbNavKey.Settings -> MainTab.SETTINGS
        else -> MainTab.HUB
    }

    val bottomItems = remember(visibleTabs, pendingApprovalsCount) {
        visibleTabs.map { tab ->
            ToneBottomBarItem(
                id = tab.id,
                label = tab.label,
                badgeCount = if (tab == MainTab.APPROVALS) pendingApprovalsCount else 0,
                icon = { selected ->
                    TabVectorIcon(
                        tab = tab,
                        selected = selected,
                        modifier = Modifier.semantics { testTag = "tab_${tab.id}" },
                    )
                },
            )
        }
    }

    val selectedBottomIndex = visibleTabs.indexOf(selectedTab).coerceAtLeast(0)

    val latestPopBack by rememberUpdatedState(popBack)
    val latestHubViewModel by rememberUpdatedState(hubViewModel)
    val latestHubSpaces by rememberUpdatedState(hubUiState.spaces)
    val latestHubActiveSpaceSlug by rememberUpdatedState(hubUiState.activeSpaceSlug)
    val latestInstalledPlugins by rememberUpdatedState(hubUiState.installedPlugins)
    val latestVisitedSpaceSlug by rememberUpdatedState(lastVisitedSpaceSlug)
    val latestSessionOwner by rememberUpdatedState(sessionViewModelStoreOwner)
    val latestOnOpenExternalUrl by rememberUpdatedState(onOpenExternalUrl)
    val latestOnOpenDeepLink by rememberUpdatedState(onOpenDeepLink)
    val latestOnBrandUpdated by rememberUpdatedState(onBrandUpdated)
    val latestOnOrgModeChanged by rememberUpdatedState(onOrgModeChanged)
    val latestOnPendingApprovalsCountChanged by rememberUpdatedState(onPendingApprovalsCountChanged)
    val latestOnSessionExpired by rememberUpdatedState(onSessionExpired)
    val latestOnRequestBiometric by rememberUpdatedState(onRequestBiometric)
    val latestOnLoggedOut by rememberUpdatedState(onLoggedOut)
    val latestOnSwitchServer by rememberUpdatedState(onSwitchServer)
    val latestOnAddServer by rememberUpdatedState(onAddServer)
    val latestOnCopyDiagnostic by rememberUpdatedState(onCopyDiagnostic)
    val onHostToneExport: (String, String, String) -> Unit = remember {
        { blockId, format, paperSize ->
            FdbLogger.i("AuthenticatedShell", "ToneIR export requested: block=$blockId format=$format paper=$paperSize")
        }
    }
    val onHostToneFilterChange: (String, Map<String, String>) -> Unit = remember {
        { blockId, activeFilters ->
            FdbLogger.i("AuthenticatedShell", "ToneIR filter updated: block=$blockId count=${activeFilters.size}")
        }
    }

    val navContent = remember(backStack, server.id, sessionEpoch) {
        movableContentOf {
            NavDisplay(
                backStack = backStack,
                onBack = { latestPopBack() },
                entryDecorators = listOf(
                    rememberSaveableStateHolderNavEntryDecorator(),
                    rememberViewModelStoreNavEntryDecorator(),
                ),
                entryProvider = entryProvider {
                    entry<FdbNavKey.Hub> {
                        HubRoute(
                            viewModel = latestHubViewModel,
                            onOpenConversation = { convId ->
                                backStack.add(FdbNavKey.Chat(conversationId = convId))
                            },
                            onOpenApprovals = {
                                selectTopTab(backStack, MainTab.APPROVALS)
                            },
                            onOpenApprovalDetail = { approvalId ->
                                backStack.add(FdbNavKey.ApprovalDetail(approvalId = approvalId))
                            },
                            onOpenSpace = { slug ->
                                backStack.add(FdbNavKey.SpaceDetail(slug = slug))
                            },
                            onOpenVoiceCapture = {
                                backStack.add(FdbNavKey.VoiceCapture)
                            },
                            onOpenExternalUrl = { latestOnOpenExternalUrl(it) },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                            onBrandUpdated = { latestOnBrandUpdated(it) },
                            onOrgModeChanged = { latestOnOrgModeChanged(it) },
                            onPendingApprovalsCountChanged = { latestOnPendingApprovalsCountChanged(it) },
                            onSessionExpired = { latestOnSessionExpired() },
                            onToneExport = onHostToneExport,
                            onToneFilterChange = onHostToneFilterChange,
                        )
                    }

                    entry<FdbNavKey.ExtensionView> { extKey ->
                        HubRoute(
                            viewModel = latestHubViewModel,
                            onOpenConversation = { convId ->
                                backStack.add(FdbNavKey.Chat(conversationId = convId))
                            },
                            onOpenApprovals = {
                                selectTopTab(backStack, MainTab.APPROVALS)
                            },
                            onOpenApprovalDetail = { approvalId ->
                                backStack.add(FdbNavKey.ApprovalDetail(approvalId = approvalId))
                            },
                            onOpenSpace = { slug ->
                                backStack.add(FdbNavKey.SpaceDetail(slug = slug))
                            },
                            onOpenVoiceCapture = {
                                backStack.add(FdbNavKey.VoiceCapture)
                            },
                            onOpenExternalUrl = { latestOnOpenExternalUrl(it) },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                            onBrandUpdated = { latestOnBrandUpdated(it) },
                            onOrgModeChanged = { latestOnOrgModeChanged(it) },
                            onPendingApprovalsCountChanged = { latestOnPendingApprovalsCountChanged(it) },
                            onSessionExpired = { latestOnSessionExpired() },
                            initialPluginSlug = extKey.pluginSlug,
                            onToneExport = onHostToneExport,
                            onToneFilterChange = onHostToneFilterChange,
                        )
                    }

                    entry<FdbNavKey.Chat> { chatKey ->
                        val chatViewModel: ChatViewModel = hiltViewModel(
                            key = "chat_${server.id}_${sessionEpoch}_${chatKey.conversationId.orEmpty()}",
                        )
                        DisposableEffect(chatViewModel) {
                            onDispose { chatViewModel.disconnectStream() }
                        }
                        ChatRoute(
                            viewModel = chatViewModel,
                            conversationId = chatKey.conversationId,
                            onNavigateBack = { latestPopBack() },
                            onSessionRevoked = { latestOnSessionExpired() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                            onOpenApprovalDetail = { approvalId ->
                                if (!approvalId.isNullOrBlank()) {
                                    navigateToNavKey(backStack, FdbNavKey.ApprovalDetail(approvalId))
                                } else {
                                    selectTopTab(backStack, MainTab.APPROVALS)
                                }
                            },
                            onToneExport = onHostToneExport,
                            onToneFilterChange = onHostToneFilterChange,
                        )
                    }

                    entry<FdbNavKey.Approvals> {
                        val sessionOwner = latestSessionOwner
                        val approvalsViewModel: ApprovalsViewModel = if (sessionOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = sessionOwner,
                                key = "approvals_${server.id}_$sessionEpoch",
                            )
                        } else {
                            hiltViewModel(key = "approvals_${server.id}_$sessionEpoch")
                        }
                        val approvalsUiState by approvalsViewModel.uiState.collectAsStateWithLifecycle()
                        BackHandler(enabled = approvalsUiState.selectedApproval != null) {
                            approvalsViewModel.closeDetail()
                        }
                        ApprovalsRoute(
                            viewModel = approvalsViewModel,
                            onPendingCountChanged = { latestOnPendingApprovalsCountChanged(it) },
                            onRequestBiometric = { title, subtitle, onResult ->
                                latestOnRequestBiometric(title, subtitle, onResult)
                            },
                            onSessionExpired = { latestOnSessionExpired() },
                        )
                    }

                    entry<FdbNavKey.ApprovalDetail> { detailKey ->
                        val sessionOwner = latestSessionOwner
                        val approvalsViewModel: ApprovalsViewModel = if (sessionOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = sessionOwner,
                                key = "approvals_${server.id}_$sessionEpoch",
                            )
                        } else {
                            hiltViewModel(key = "approvals_${server.id}_$sessionEpoch")
                        }
                        ApprovalsRoute(
                            viewModel = approvalsViewModel,
                            onPendingCountChanged = { latestOnPendingApprovalsCountChanged(it) },
                            onRequestBiometric = { title, subtitle, onResult ->
                                latestOnRequestBiometric(title, subtitle, onResult)
                            },
                            onSessionExpired = { latestOnSessionExpired() },
                            initialApprovalId = detailKey.approvalId,
                            onBackFromDeepLink = { latestPopBack() },
                        )
                    }

                    entry<FdbNavKey.Spaces> {
                        val sessionOwner = latestSessionOwner
                        val spacesViewModel: SpacesViewModel = if (sessionOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = sessionOwner,
                                key = "spaces_${server.id}_$sessionEpoch",
                            )
                        } else {
                            hiltViewModel(key = "spaces_${server.id}_$sessionEpoch")
                        }
                        val spacesUiState by spacesViewModel.uiState.collectAsStateWithLifecycle()
                        LaunchedEffect(spacesUiState.activeSpace?.slug) {
                            spacesUiState.activeSpace?.slug?.takeIf { it.isNotBlank() }?.let {
                                lastVisitedSpaceSlug = it
                            }
                        }
                        BackHandler(enabled = spacesUiState.pane != SpacesPane.LIST) {
                            if (!spacesViewModel.navigateUp()) {
                                latestPopBack()
                            }
                        }
                        SpacesRoute(
                            viewModel = spacesViewModel,
                            onOpenExternalUrl = { latestOnOpenExternalUrl(it) },
                            onSessionExpired = { latestOnSessionExpired() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                            onOpenApprovalDetail = { approvalId ->
                                if (!approvalId.isNullOrBlank()) {
                                    backStack.add(FdbNavKey.ApprovalDetail(approvalId = approvalId))
                                } else {
                                    selectTopTab(backStack, MainTab.APPROVALS)
                                }
                            },
                            onToneExport = onHostToneExport,
                            onToneFilterChange = onHostToneFilterChange,
                        )
                    }

                    entry<FdbNavKey.SpaceDetail> { spaceKey ->
                        val sessionOwner = latestSessionOwner
                        val spacesViewModel: SpacesViewModel = if (sessionOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = sessionOwner,
                                key = "spaces_${server.id}_$sessionEpoch",
                            )
                        } else {
                            hiltViewModel(key = "spaces_${server.id}_$sessionEpoch")
                        }
                        val spacesUiState by spacesViewModel.uiState.collectAsStateWithLifecycle()
                        LaunchedEffect(spacesUiState.activeSpace?.slug, spaceKey.slug) {
                            (spacesUiState.activeSpace?.slug ?: spaceKey.slug)
                                .takeIf { it.isNotBlank() }
                                ?.let { lastVisitedSpaceSlug = it }
                        }
                        val hasSpaceDetailInternalBack = spacesUiState.pane == SpacesPane.FILE_PREVIEW ||
                            spacesUiState.pane == SpacesPane.SEARCH ||
                            (spacesUiState.pane == SpacesPane.TREE && spacesUiState.pathStack.isNotEmpty())
                        BackHandler(enabled = hasSpaceDetailInternalBack) {
                            if (!spacesViewModel.navigateUp()) {
                                latestPopBack()
                            }
                        }
                        SpacesRoute(
                            viewModel = spacesViewModel,
                            onOpenExternalUrl = { latestOnOpenExternalUrl(it) },
                            onSessionExpired = { latestOnSessionExpired() },
                            initialSpaceSlug = spaceKey.slug,
                            onBackFromDeepLink = { latestPopBack() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                            onOpenApprovalDetail = { approvalId ->
                                if (!approvalId.isNullOrBlank()) {
                                    backStack.add(FdbNavKey.ApprovalDetail(approvalId = approvalId))
                                } else {
                                    selectTopTab(backStack, MainTab.APPROVALS)
                                }
                            },
                            onToneExport = onHostToneExport,
                            onToneFilterChange = onHostToneFilterChange,
                        )
                    }

                    entry<FdbNavKey.Settings> {
                        val sessionOwner = latestSessionOwner
                        val settingsViewModel: SettingsViewModel = if (sessionOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = sessionOwner,
                                key = "settings_${server.id}_$sessionEpoch",
                            )
                        } else {
                            hiltViewModel(key = "settings_${server.id}_$sessionEpoch")
                        }
                        SettingsRoute(
                            viewModel = settingsViewModel,
                            onLoggedOut = { latestOnLoggedOut() },
                            onSessionExpired = { latestOnSessionExpired() },
                            onServerSwitched = { latestOnSwitchServer(it) },
                            onAddServerRequested = { latestOnAddServer() },
                            onCopyDiagnostic = { latestOnCopyDiagnostic(it) },
                        )
                    }

                    entry<FdbNavKey.VoiceCapture> {
                        val availableSpaces = latestHubSpaces
                        val resolvedSourceSpaceSlug = latestVisitedSpaceSlug?.takeIf { it.isNotBlank() }
                            ?: latestHubActiveSpaceSlug?.takeIf { it.isNotBlank() }
                            ?: availableSpaces.firstOrNull {
                                it.slug.startsWith("personal-", ignoreCase = true)
                            }?.slug
                            ?: availableSpaces.firstOrNull()?.slug
                        val resolvedSourceSpaceId = availableSpaces
                            .firstOrNull { it.slug == resolvedSourceSpaceSlug }
                            ?.id
                        val meetingsInstalled = isMeetingsPluginInstalled(latestInstalledPlugins)
                        val baseOwner = latestSessionOwner
                        val voiceOwner = remember(
                            baseOwner,
                            resolvedSourceSpaceSlug,
                            resolvedSourceSpaceId,
                        ) {
                            if (baseOwner != null && resolvedSourceSpaceSlug != null) {
                                VoiceCaptureArgsViewModelStoreOwner(
                                    delegate = baseOwner,
                                    sourceSpaceSlug = resolvedSourceSpaceSlug,
                                    sourceSpaceId = resolvedSourceSpaceId,
                                )
                            } else {
                                baseOwner
                            }
                        }
                        val voiceViewModel: VoiceCaptureViewModel = if (voiceOwner != null) {
                            hiltViewModel(
                                viewModelStoreOwner = voiceOwner,
                                key = "voice_${server.id}_${sessionEpoch}_${resolvedSourceSpaceSlug.orEmpty()}",
                            )
                        } else {
                            hiltViewModel(
                                key = "voice_${server.id}_${sessionEpoch}_${resolvedSourceSpaceSlug.orEmpty()}",
                            )
                        }
                        VoiceCaptureRoute(
                            viewModel = voiceViewModel,
                            availableTargetSpaces = availableSpaces,
                            isMeetingsPluginInstalled = meetingsInstalled,
                            onNavigateBack = { latestPopBack() },
                        )
                    }

                    entry<FdbNavKey.KnowledgeBase> { kbKey ->
                        val kbViewModel: KbViewModel = hiltViewModel(
                            key = "kb_${server.id}_${sessionEpoch}_${kbKey.spaceSlug}",
                        )
                        KbRoute(
                            spaceSlug = kbKey.spaceSlug,
                            viewModel = kbViewModel,
                            onBack = { latestPopBack() },
                            onSessionExpired = { latestOnSessionExpired() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                        )
                    }

                    entry<FdbNavKey.Tables> { tablesKey ->
                        val tablesViewModel: TablesViewModel = hiltViewModel(
                            key = "tables_${server.id}_${sessionEpoch}_${tablesKey.spaceSlug}",
                        )
                        TablesRoute(
                            spaceSlug = tablesKey.spaceSlug,
                            initialTableId = tablesKey.tableId,
                            viewModel = tablesViewModel,
                            onBack = { latestPopBack() },
                            onSessionExpired = { latestOnSessionExpired() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                        )
                    }

                    entry<FdbNavKey.Calendar> { calKey ->
                        val calViewModel: CalendarViewModel = hiltViewModel(
                            key = "calendar_${server.id}_${sessionEpoch}_${calKey.spaceSlug.orEmpty()}",
                        )
                        CalendarRoute(
                            spaceSlug = calKey.spaceSlug,
                            viewModel = calViewModel,
                            onBack = { latestPopBack() },
                            onSessionExpired = { latestOnSessionExpired() },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                        )
                    }

                    entry<FdbNavKey.Ontology> { ontKey ->
                        val ontViewModel: OntologyViewModel = hiltViewModel(
                            key = "ontology_${server.id}_${sessionEpoch}_${ontKey.spaceSlug}",
                        )
                        OntologyRoute(
                            spaceSlug = ontKey.spaceSlug,
                            initialNamespace = ontKey.namespace,
                            viewModel = ontViewModel,
                            onBack = { latestPopBack() },
                            onSessionExpired = { latestOnSessionExpired() },
                            onOpenApprovalDetail = { approvalId ->
                                backStack.add(FdbNavKey.ApprovalDetail(approvalId = approvalId))
                            },
                            onOpenDeepLink = { latestOnOpenDeepLink(it) },
                        )
                    }

                    entry<FdbNavKey.Memory> { memKey ->
                        MemoryRoute(
                            spaceSlug = memKey.spaceSlug,
                            onBack = { latestPopBack() },
                        )
                    }
                },
            )
        }
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(ToneTheme.colors.bg),
    ) {
        val useNavigationRail = maxWidth >= 600.dp
        if (useNavigationRail) {
            Row(modifier = Modifier.fillMaxSize()) {
                if (showBottomBar) {
                    ToneNavigationRail(
                        items = bottomItems,
                        selectedIndex = selectedBottomIndex,
                        onSelect = { index ->
                            visibleTabs.getOrNull(index)?.let { tab ->
                                selectTopTab(backStack, tab)
                            }
                        },
                        modifier = Modifier.semantics { testTag = "shell_navigation_rail" },
                    )
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .navigationBarsPadding(),
                ) {
                    navContent()
                }
            }
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                Box(modifier = Modifier.weight(1f)) {
                    navContent()
                }
                if (showBottomBar) {
                    ToneBottomBar(
                        items = bottomItems,
                        selectedIndex = selectedBottomIndex,
                        onSelect = { index ->
                            visibleTabs.getOrNull(index)?.let { tab ->
                                selectTopTab(backStack, tab)
                            }
                        },
                    )
                }
            }
        }
    }
}

private class VoiceCaptureArgsViewModelStoreOwner(
    private val delegate: ViewModelStoreOwner,
    private val sourceSpaceSlug: String,
    private val sourceSpaceId: String?,
) : ViewModelStoreOwner, HasDefaultViewModelProviderFactory {

    override val viewModelStore: ViewModelStore
        get() = delegate.viewModelStore

    override val defaultViewModelProviderFactory: ViewModelProvider.Factory
        get() = (delegate as? HasDefaultViewModelProviderFactory)?.defaultViewModelProviderFactory
            ?: ViewModelProvider.NewInstanceFactory()

    override val defaultViewModelCreationExtras: CreationExtras
        get() {
            val base = (delegate as? HasDefaultViewModelProviderFactory)?.defaultViewModelCreationExtras
                ?: CreationExtras.Empty
            val mergedArgs = Bundle(base[DEFAULT_ARGS_KEY] ?: Bundle()).apply {
                putString(VOICE_ARG_SOURCE_SPACE_SLUG, sourceSpaceSlug)
                if (!sourceSpaceId.isNullOrBlank()) {
                    putString(VOICE_ARG_SOURCE_SPACE_ID, sourceSpaceId)
                }
            }
            return MutableCreationExtras(base).apply {
                set(DEFAULT_ARGS_KEY, mergedArgs)
            }
        }
}

internal fun isMeetingsPluginInstalled(installedPlugins: List<DynamicPluginEntry>): Boolean =
    installedPlugins.any { plugin ->
        val slug = plugin.slug.trim().lowercase(Locale.ROOT)
        slug == "workspace-meetings" || slug == "meetings" || slug == "ext-meetings"
    }

internal fun resetBackStackTo(backStack: MutableList<NavKey>, target: FdbNavKey) {
    if (backStack.size == 1 && backStack.lastOrNull() == target) {
        return
    }
    backStack.clear()
    backStack.add(target)
}

private fun selectTopTab(backStack: NavBackStack<NavKey>, tab: MainTab) {
    resetBackStackTo(backStack, tab.navKey)
}

private fun navigateToNavKey(backStack: NavBackStack<NavKey>, target: FdbNavKey) {
    when (target) {
        FdbNavKey.Hub, FdbNavKey.Approvals, FdbNavKey.Spaces, FdbNavKey.Settings -> {
            resetBackStackTo(backStack, target)
        }
        else -> {
            if (backStack.isEmpty()) {
                backStack.add(FdbNavKey.Hub)
            }
            backStack.add(target)
        }
    }
}

internal fun resolveExternalUrl(
    serverBaseUrl: String,
    candidate: String,
    allowedEntryOrigins: List<String> = emptyList(),
    allowDebugLoopbackHttp: Boolean = false,
): String? {
    val trimmed = candidate.trim()
    if (trimmed.isEmpty()) return null

    // Reject control chars, whitespace, backslashes, and percent-encoded traversal / null bytes
    for (i in trimmed.indices) {
        val ch = trimmed[i]
        val code = ch.code
        if (code <= 0x20 || code in 0x7F..0x9F || ch == '\\') {
            return null
        }
        if (ch == '%' && i + 2 < trimmed.length) {
            val b1 = trimmed[i + 1].lowercaseChar()
            val b2 = trimmed[i + 2].lowercaseChar()
            if ((b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (b1 == '0' && b2 == '0')) {
                return null
            }
        }
    }

    if (trimmed.startsWith("/")) {
        if (trimmed.startsWith("//")) return null
        val pathPart = trimmed.substringBefore('?').substringBefore('#')
        if (hasDotTraversalSegment(pathPart)) return null
        val baseOrigin = normalizeAllowedOrigin(serverBaseUrl, allowDebugLoopbackHttp) ?: return null
        return "${serverBaseUrl.trimEnd('/')}$trimmed".takeIf { baseOrigin.isNotEmpty() }
    }

    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    if (uri.rawUserInfo != null || uri.userInfo != null || rawAuthorityHasAt(trimmed)) return null

    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    val host = uri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: return null
    val schemeAllowed = when (scheme) {
        "https" -> true
        "http" -> allowDebugLoopbackHttp && isLoopbackHost(host)
        else -> false
    }
    if (!schemeAllowed) return null

    val rawPath = rawUrlPath(trimmed)
    if (hasDotTraversalSegment(uri.path.orEmpty()) ||
        hasDotTraversalSegment(uri.rawPath.orEmpty()) ||
        hasDotTraversalSegment(rawPath)
    ) {
        return null
    }

    if (allowedEntryOrigins.isNotEmpty()) {
        val candidateOrigin = normalizeUriOrigin(uri) ?: return null
        val allowedSet = buildSet {
            normalizeAllowedOrigin(serverBaseUrl, allowDebugLoopbackHttp)?.let(::add)
            allowedEntryOrigins.forEach { origin ->
                normalizeAllowedOrigin(origin, allowDebugLoopbackHttp)?.let(::add)
            }
        }
        if (candidateOrigin !in allowedSet) {
            return null
        }
    }

    return trimmed
}

private fun hasDotTraversalSegment(path: String): Boolean {
    if (path.isEmpty()) return false
    var start = 0
    val len = path.length
    while (start <= len) {
        val slash = path.indexOf('/', start)
        val end = if (slash < 0) len else slash
        val segLen = end - start
        if (segLen == 1 && path[start] == '.') return true
        if (segLen == 2 && path[start] == '.' && path[start + 1] == '.') return true
        if (slash < 0) break
        start = slash + 1
    }
    return false
}

private fun rawAuthorityHasAt(raw: String): Boolean {
    val idx = raw.indexOf("://")
    if (idx < 0) return false
    val authority = raw.substring(idx + 3)
        .substringBefore('/')
        .substringBefore('?')
        .substringBefore('#')
    return '@' in authority
}

private fun rawUrlPath(raw: String): String {
    val idx = raw.indexOf("://")
    if (idx < 0) return ""
    val afterScheme = raw.substring(idx + 3)
        .substringBefore('?')
        .substringBefore('#')
    val slash = afterScheme.indexOf('/')
    return if (slash < 0) "" else afterScheme.substring(slash)
}

private const val VOICE_ARG_SOURCE_SPACE_SLUG = "voice_source_space_slug"
private const val VOICE_ARG_SOURCE_SPACE_ID = "voice_source_space_id"
private const val LOOPBACK_IPV4 = "127.0.0.1"
private const val LOOPBACK_HOSTNAME = "localhost"
private const val LOOPBACK_IPV6 = "::1"
private const val LOOPBACK_IPV6_BRACKETED = "[::1]"
private const val LOOPBACK_EMULATOR = "10.0.2.2"

private fun isLoopbackHost(host: String): Boolean =
    host == LOOPBACK_IPV4 || host == LOOPBACK_HOSTNAME || host == LOOPBACK_IPV6 || host == LOOPBACK_IPV6_BRACKETED || host == LOOPBACK_EMULATOR

private fun normalizeAllowedOrigin(raw: String, allowDebugLoopbackHttp: Boolean): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || rawAuthorityHasAt(trimmed)) return null
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    if (uri.rawUserInfo != null || uri.userInfo != null) return null
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    val host = uri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: return null
    val allowed = when (scheme) {
        "https" -> true
        "http" -> allowDebugLoopbackHttp && isLoopbackHost(host)
        else -> false
    }
    if (!allowed) return null
    return normalizeUriOrigin(uri)
}

private fun normalizeUriOrigin(uri: URI): String? {
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    val host = uri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: return null
    val port = uri.port
    val isDefaultPort = port == -1 ||
        (scheme == "https" && port == 443) ||
        (scheme == "http" && port == 80)
    return if (isDefaultPort) "$scheme://$host" else "$scheme://$host:$port"
}

/**
 * Crisp 1.5.dp architectural vector icons for the 4 bottom tabs (obeying P0-06).
 */
@Composable
private fun TabVectorIcon(
    tab: MainTab,
    selected: Boolean,
    modifier: Modifier = Modifier,
) {
    val tint = LocalToneContentColor.current
    Canvas(modifier = modifier.size(18.dp)) {
        val strokeWidth = if (selected) 1.8.dp.toPx() else 1.5.dp.toPx()
        val stroke = Stroke(width = strokeWidth, cap = StrokeCap.Round)
        val w = size.width
        val h = size.height
        val pad = strokeWidth

        when (tab) {
            MainTab.HUB -> {
                val cell = (w - pad * 3f) / 2f
                val r = CornerRadius(2.dp.toPx(), 2.dp.toPx())
                drawRoundRect(tint, Offset(pad, pad), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(pad * 2f + cell, pad), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(pad, pad * 2f + cell), Size(cell, cell), r, style = stroke)
                drawRoundRect(tint, Offset(pad * 2f + cell, pad * 2f + cell), Size(cell, cell), r, style = stroke)
            }

            MainTab.APPROVALS -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(pad, pad),
                    size = Size(w - pad * 2f, h - pad * 2f),
                    cornerRadius = CornerRadius(3.dp.toPx(), 3.dp.toPx()),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.30f, h * 0.52f), Offset(w * 0.45f, h * 0.67f), strokeWidth, StrokeCap.Round)
                drawLine(tint, Offset(w * 0.45f, h * 0.67f), Offset(w * 0.72f, h * 0.36f), strokeWidth, StrokeCap.Round)
            }

            MainTab.SPACES -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(pad, h * 0.24f),
                    size = Size(w - pad * 2f, h * 0.64f),
                    cornerRadius = CornerRadius(2.5.dp.toPx(), 2.5.dp.toPx()),
                    style = stroke,
                )
                drawLine(tint, Offset(pad, h * 0.24f), Offset(w * 0.44f, h * 0.24f), strokeWidth, StrokeCap.Round)
                drawLine(tint, Offset(pad + 1f, h * 0.14f), Offset(w * 0.38f, h * 0.14f), strokeWidth, StrokeCap.Round)
            }

            MainTab.SETTINGS -> {
                drawLine(tint, Offset(pad, h * 0.30f), Offset(w - pad, h * 0.30f), strokeWidth, StrokeCap.Round)
                drawLine(tint, Offset(pad, h * 0.70f), Offset(w - pad, h * 0.70f), strokeWidth, StrokeCap.Round)
                drawCircle(tint, radius = 2.4.dp.toPx(), center = Offset(w * 0.36f, h * 0.30f), style = stroke)
                drawCircle(tint, radius = 2.4.dp.toPx(), center = Offset(w * 0.66f, h * 0.70f), style = stroke)
            }
        }
    }
}
