package com.fdbase.mobile.di

import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import com.fdbase.mobile.core.common.AppDispatchers
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.common.DefaultAppDispatchers
import com.fdbase.mobile.core.common.RingBufferLogSink
import com.fdbase.mobile.core.database.FdbaseDatabase
import com.fdbase.mobile.core.database.OfflineCacheStore
import com.fdbase.mobile.core.database.OutboxSyncScheduler
import com.fdbase.mobile.core.database.RoomOfflineCacheStore
import com.fdbase.mobile.core.diagnostics.DiagnosticsClient
import com.fdbase.mobile.core.diagnostics.DiagnosticsPreferences
import com.fdbase.mobile.core.diagnostics.DiagnosticsService
import com.fdbase.mobile.core.diagnostics.FDBCrashHandler
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.ExpandedWorkspaceApiClient
import com.fdbase.mobile.core.network.FdbSseClientProvider
import com.fdbase.mobile.core.network.FdbaseApiClient
import com.fdbase.mobile.core.network.MutableActiveServerSessionProvider
import com.fdbase.mobile.core.network.MutableAppForegroundState
import com.fdbase.mobile.core.security.BiometricPreferenceStore
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.OidcPkceCoordinator
import com.fdbase.mobile.core.security.SpkiPinApprovalHandler
import com.fdbase.mobile.core.security.TinkCredentialVault
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngineProvider
import com.fdbase.mobile.feature.settings.DataStoreThemePreferenceStore
import com.fdbase.mobile.feature.settings.ThemePreferenceStore
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.io.File
import java.util.UUID
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object AppModule {

    @Provides
    @Singleton
    fun provideAppDispatchers(): AppDispatchers = DefaultAppDispatchers()

    @Provides
    @Singleton
    fun provideRingBufferLogSink(): RingBufferLogSink = RingBufferLogSink()

    @Provides
    @Singleton
    fun provideAppRuntimeConfig(
        @ApplicationContext context: Context,
    ): AppRuntimeConfig = AndroidAppRuntimeConfig(context)

    @Provides
    @Singleton
    fun provideMutableAppForegroundState(): MutableAppForegroundState =
        MutableAppForegroundState(initialForeground = true)

    @Provides
    @Singleton
    fun provideMutableActiveServerSessionProvider(): MutableActiveServerSessionProvider =
        MutableActiveServerSessionProvider()

    @Provides
    @Singleton
    fun provideActiveServerSessionProvider(
        mutable: MutableActiveServerSessionProvider,
    ): ActiveServerSessionProvider = mutable

    @Provides
    @Singleton
    fun provideOidcPkceCoordinator(): OidcPkceCoordinator = OidcPkceCoordinator()

    @Provides
    @Singleton
    fun provideOfflineCacheStore(
        @ApplicationContext context: Context,
    ): OfflineCacheStore = RoomOfflineCacheStore.fromDatabase(FdbaseDatabase.create(context))

    @Provides
    @Singleton
    fun provideOutboxSyncScheduler(
        @ApplicationContext context: Context,
    ): OutboxSyncScheduler = com.fdbase.mobile.sync.WorkManagerOutboxSyncScheduler(context)

    @Provides
    @Singleton
    fun provideCredentialVault(
        @ApplicationContext context: Context,
    ): CredentialVault = TinkCredentialVault(context)

    @Provides
    @Singleton
    fun provideDataStoreThemePreferenceStore(
        @ApplicationContext context: Context,
    ): DataStoreThemePreferenceStore = DataStoreThemePreferenceStore(context)

    @Provides
    @Singleton
    fun provideThemePreferenceStore(
        store: DataStoreThemePreferenceStore,
    ): ThemePreferenceStore = store

    @Provides
    @Singleton
    fun provideBiometricPreferenceStore(
        store: DataStoreThemePreferenceStore,
    ): BiometricPreferenceStore = store

    @Provides
    @Singleton
    fun provideDiagnosticsPreferences(
        @ApplicationContext context: Context,
    ): DiagnosticsPreferences = DiagnosticsPreferences(baseDir = context.filesDir)

    @Provides
    @Singleton
    fun provideCrashHandler(
        preferences: DiagnosticsPreferences,
        runtimeConfig: AppRuntimeConfig,
    ): FDBCrashHandler = FDBCrashHandler(
        preferences = preferences,
        appVersion = runtimeConfig.clientVersion,
        previousHandler = Thread.getDefaultUncaughtExceptionHandler(),
    )

    @Provides
    @Singleton
    fun provideServerRegistry(
        @ApplicationContext context: Context,
        credentialVault: CredentialVault,
        dispatchers: AppDispatchers,
        foregroundState: MutableAppForegroundState,
        activeServerSessionProvider: ActiveServerSessionProvider,
        runtimeConfig: AppRuntimeConfig,
    ): FdbServerRegistry = FdbServerRegistry(
        appContext = context,
        credentialVault = credentialVault,
        dispatchers = dispatchers,
        foregroundState = foregroundState,
        activeServerSessionProvider = activeServerSessionProvider,
        clientVersion = runtimeConfig.clientVersion,
    )

    @Provides
    @Singleton
    fun provideFdbaseApiClient(
        registry: FdbServerRegistry,
    ): FdbaseApiClient = registry.apiClient

    @Provides
    @Singleton
    fun provideExpandedWorkspaceApiClient(
        registry: FdbServerRegistry,
    ): ExpandedWorkspaceApiClient = registry.expandedWorkspaceApiClient

    @Provides
    @Singleton
    fun provideFdbSseClientProvider(
        registry: FdbServerRegistry,
    ): FdbSseClientProvider = registry

    @Provides
    @Singleton
    fun provideSpkiPinApprovalHandler(
        registry: FdbServerRegistry,
    ): SpkiPinApprovalHandler = registry

    @Provides
    @Singleton
    fun provideVoiceCaptureEngineProvider(
        registry: FdbServerRegistry,
    ): VoiceCaptureEngineProvider = registry

    @Provides
    @Singleton
    fun provideDiagnosticsService(
        @ApplicationContext context: Context,
        preferences: DiagnosticsPreferences,
        serverRegistry: FdbServerRegistry,
        dispatchers: AppDispatchers,
        runtimeConfig: AppRuntimeConfig,
    ): DiagnosticsService = DiagnosticsClient(
        preferences = preferences,
        httpClient = serverRegistry.baseHttpClient,
        isOnlineProvider = { DiagnosticsClient.isDeviceOnline(context) },
        dispatchers = dispatchers,
        appVersion = runtimeConfig.clientVersion,
        osVersion = "Android ${Build.VERSION.RELEASE ?: "unknown"} (API ${Build.VERSION.SDK_INT})",
        workspaceServerProvider = serverRegistry::workspaceDiagnosticsConfig,
    )
}

/**
 * Runtime metadata provider with stable, locally persisted `deviceId` (never regenerating a
 * random UUID across process restarts or pairing attempts).
 */
internal class AndroidAppRuntimeConfig(
    private val appContext: Context,
) : AppRuntimeConfig {

    private val deviceIdLock = Any()

    @Volatile
    private var cachedDeviceId: String? = null

    override val clientVersion: String by lazy {
        runCatching {
            appContext.packageManager.getPackageInfo(appContext.packageName, 0).versionName
        }.getOrNull()?.takeIf { it.isNotBlank() } ?: DEFAULT_APP_VERSION
    }

    override val apiVersion: String = "v1"

    override val allowDebugLoopbackHttp: Boolean by lazy {
        (appContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    }

    override val deviceName: String by lazy {
        val model = Build.MODEL?.trim().orEmpty()
        if (model.isNotEmpty()) "Android $model" else "Android"
    }

    override fun deviceId(): String {
        cachedDeviceId?.let { return it }
        synchronized(deviceIdLock) {
            cachedDeviceId?.let { return it }
            val file = File(appContext.filesDir, DEVICE_ID_FILENAME)
            val existing = runCatching {
                if (file.isFile) file.readText(Charsets.UTF_8).trim().takeIf { it.isNotEmpty() } else null
            }.getOrNull()
            if (existing != null) {
                cachedDeviceId = existing
                return existing
            }
            val generated = "android_${UUID.randomUUID()}"
            runCatching {
                file.parentFile?.mkdirs()
                val tmp = File(file.parentFile, ".${file.name}.tmp")
                tmp.writeText(generated, Charsets.UTF_8)
                if (!tmp.renameTo(file)) {
                    file.writeText(generated, Charsets.UTF_8)
                    tmp.delete()
                }
            }
            cachedDeviceId = generated
            return generated
        }
    }

    companion object {
        private const val DEFAULT_APP_VERSION = "0.1.0"
        private const val DEVICE_ID_FILENAME = "fdbase_device_id"
    }
}
