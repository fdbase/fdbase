package com.fdbase.mobile

import android.app.Application
import androidx.hilt.work.HiltWorkerFactory
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.work.Configuration
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.common.FdbLogLevel
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.common.RingBufferLogSink
import com.fdbase.mobile.core.diagnostics.FDBCrashHandler
import com.fdbase.mobile.core.network.MutableAppForegroundState
import com.fdbase.mobile.push.PushTransport
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

@HiltAndroidApp
class FDBaseApplication : Application(), Configuration.Provider {

    @Inject
    lateinit var workerFactory: HiltWorkerFactory

    @Inject
    lateinit var crashHandler: FDBCrashHandler

    @Inject
    lateinit var foregroundState: MutableAppForegroundState

    @Inject
    lateinit var ringBufferLogSink: RingBufferLogSink

    @Inject
    lateinit var runtimeConfig: AppRuntimeConfig

    @Inject
    lateinit var pushTransport: PushTransport

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder()
            .setWorkerFactory(workerFactory)
            .build()

    override fun onCreate() {
        super.onCreate()
        val logSink = if (runtimeConfig.allowDebugLoopbackHttp) {
            FdbLogger.createCompositeSink(
                ringBufferLogSink,
                FdbLogger.createAndroidLogcatSink(minLevel = FdbLogLevel.DEBUG),
            )
        } else {
            ringBufferLogSink
        }
        FdbLogger.installSink(logSink)

        crashHandler.install()
        pushTransport.initialize()
        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStart(owner: LifecycleOwner) {
                    foregroundState.setForeground(true)
                }

                override fun onStop(owner: LifecycleOwner) {
                    foregroundState.setForeground(false)
                }
            },
        )
    }
}
