package com.fdbase.mobile.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.fdbase.mobile.core.database.OutboxSyncScheduler
import java.util.concurrent.TimeUnit

/**
 * Production [WorkManager]-backed implementation of [OutboxSyncScheduler].
 *
 * Enqueues a unique one-time work request (`fdbase_outbox_replay`) with
 * [ExistingWorkPolicy.KEEP], [NetworkType.CONNECTED] constraint, and
 * exponential backoff so rapid offline sends never stack N redundant sync jobs.
 */
class WorkManagerOutboxSyncScheduler(
    private val appContext: Context,
    private val workManagerProvider: () -> WorkManager = { WorkManager.getInstance(appContext) },
) : OutboxSyncScheduler {

    override fun scheduleReplay(serverId: String?) {
        workManagerProvider().enqueueUniqueWork(
            UNIQUE_WORK_NAME,
            ExistingWorkPolicy.KEEP,
            buildWorkRequest(serverId),
        )
    }

    companion object {
        const val UNIQUE_WORK_NAME = "fdbase_outbox_replay"
        const val KEY_SERVER_ID = "server_id"
        const val INITIAL_BACKOFF_SECONDS = 15L

        fun buildWorkRequest(serverId: String? = null): OneTimeWorkRequest {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val builder = OneTimeWorkRequestBuilder<OutboxReplayWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(
                    BackoffPolicy.EXPONENTIAL,
                    INITIAL_BACKOFF_SECONDS,
                    TimeUnit.SECONDS,
                )
            val cleanServerId = serverId?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanServerId != null) {
                builder.setInputData(workDataOf(KEY_SERVER_ID to cleanServerId))
            }
            return builder.build()
        }
    }
}
