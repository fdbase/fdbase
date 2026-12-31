package com.fdbase.mobile.push

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.fdbase.mobile.MainActivity
import com.fdbase.mobile.R
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.FdbDeepLinkParser
import com.fdbase.mobile.core.model.FdbRoute
import com.fdbase.mobile.core.model.PushPayloadSanitizer
import com.fdbase.mobile.core.model.ZeroLeakPushPayload
import dagger.hilt.android.qualifiers.ApplicationContext
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Android notification channels for zero-content-leakage push wake-up signals.
 */
enum class PushChannelSpec(
    val channelId: String,
    val displayName: String,
    val description: String,
    val importance: Int,
) {
    APPROVALS(
        channelId = "fdb_approvals",
        displayName = "待审批提醒",
        description = "高风险操作与人工审批唤醒提醒",
        importance = NotificationManager.IMPORTANCE_HIGH,
    ),
    AGENT_RUNS(
        channelId = "fdb_agent_runs",
        displayName = "协作任务进展",
        description = "智能体运行与对话唤醒提醒",
        importance = NotificationManager.IMPORTANCE_DEFAULT,
    ),
    WORKSPACE(
        channelId = "fdb_workspace",
        displayName = "工作区动态",
        description = "工作区与系统常规唤醒提醒",
        importance = NotificationManager.IMPORTANCE_DEFAULT,
    ),
}

/**
 * Opaque push wake signal routed into [ZeroLeakPushNotificationPresenter].
 *
 * Carries strictly opaque identifiers (`eventType`, `entityId`, `serverId`) — never message
 * bodies, prompts, tokens, or user PII.
 */
data class PushWakeEvent(
    val eventType: String,
    val entityId: String,
    val serverId: String,
    val targetRoute: String? = null,
    val eventId: String? = null,
)

/**
 * Sanitized, zero-PII notification descriptor produced by [ZeroLeakPushNotificationPresenter].
 */
data class PresentedPushNotification(
    val notificationId: Int,
    val channelId: String,
    val title: String,
    val body: String,
    val validatedDeepLink: String,
    val serverId: String,
)

/**
 * Zero-content-leakage Android notification presenter for both `play` and `foss` push rails.
 *
 * Invariants:
 * 1. Registers `fdb_approvals` (HIGH), `fdb_agent_runs` (DEFAULT), and `fdb_workspace` (DEFAULT)
 *    channels on API 26+.
 * 2. Maps incoming opaque [PushWakeEvent]s exclusively to fixed, static copy ("待审批事项",
 *    "协作任务有新进展", "工作区新动态") so message text, prompts, bearer tokens, or user
 *    emails NEVER appear in the OS notification shade or logs.
 * 3. Validates every `fdb://` deep link via [PushPayloadSanitizer.isSafePushWakeupRoute] and
 *    [FdbDeepLinkParser.parse] before constructing an immutable [PendingIntent] targeting
 *    [MainActivity].
 */
@Singleton
class ZeroLeakPushNotificationPresenter @Inject constructor(
    @ApplicationContext private val context: Context,
) {

    /**
     * Registers all required Android notification channels idempotently on API 26+.
     */
    fun ensureChannelsRegistered() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = notificationManager() ?: return
        val channels = PushChannelSpec.entries.map { spec ->
            NotificationChannel(spec.channelId, spec.displayName, spec.importance).apply {
                description = spec.description
                setShowBadge(true)
            }
        }
        manager.createNotificationChannels(channels)
    }

    /**
     * Converts an opaque [PushWakeEvent] into a sanitized [PresentedPushNotification] without
     * embedding any dynamic text, entity IDs, server IDs, tokens, or PII into title or body.
     *
     * Returns `null` if identifiers are malformed or the target `fdb://` URI fails strict
     * [FdbDeepLinkParser] / [PushPayloadSanitizer.isSafePushWakeupRoute] validation.
     */
    fun sanitizeToNotification(event: PushWakeEvent): PresentedPushNotification? {
        val cleanType = event.eventType.trim().lowercase(Locale.ROOT)
        val cleanEntityId = event.entityId.trim()
        val cleanServerId = event.serverId.trim()

        if (!SAFE_ID_REGEX.matches(cleanType)) return null
        if (!SAFE_ID_REGEX.matches(cleanEntityId)) return null
        if (!SAFE_ID_REGEX.matches(cleanServerId)) return null

        val candidateRoute = if (event.targetRoute != null) {
            event.targetRoute.trim().takeIf { it.isNotEmpty() } ?: return null
        } else {
            defaultRouteFor(cleanType, cleanEntityId) ?: return null
        }

        if (!PushPayloadSanitizer.isSafePushWakeupRoute(candidateRoute)) return null
        val parsedRoute = FdbDeepLinkParser.parse(candidateRoute) ?: return null

        val spec = resolveChannelSpec(cleanType, parsedRoute)
        val (title, body) = staticCopyFor(spec)
        val stableKey = "${cleanServerId}:${event.eventId ?: cleanEntityId}:${spec.channelId}"
        val notificationId = stableKey.hashCode() and 0x7FFFFFFF

        return PresentedPushNotification(
            notificationId = notificationId,
            channelId = spec.channelId,
            title = title,
            body = body,
            validatedDeepLink = candidateRoute,
            serverId = cleanServerId,
        )
    }

    /**
     * Builds an immutable `PendingIntent` targeting [MainActivity] ONLY if [deepLink] passes
     * strict [PushPayloadSanitizer.isSafePushWakeupRoute] and [FdbDeepLinkParser.parse] validation.
     */
    fun buildDeepLinkPendingIntent(
        deepLink: String,
        requestCode: Int,
    ): PendingIntent? {
        val cleanLink = deepLink.trim()
        if (!PushPayloadSanitizer.isSafePushWakeupRoute(cleanLink)) return null
        if (FdbDeepLinkParser.parse(cleanLink) == null) return null

        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(cleanLink), context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    /**
     * Sanitizes and posts a zero-leakage OS notification for [event].
     * Returns the presented descriptor when valid, or `null` if rejected by sanitization.
     */
    fun presentWakeEvent(event: PushWakeEvent): PresentedPushNotification? {
        val presented = sanitizeToNotification(event) ?: return null
        ensureChannelsRegistered()

        val pendingIntent = buildDeepLinkPendingIntent(
            deepLink = presented.validatedDeepLink,
            requestCode = presented.notificationId,
        ) ?: return null

        val priority = if (presented.channelId == PushChannelSpec.APPROVALS.channelId) {
            NotificationCompat.PRIORITY_HIGH
        } else {
            NotificationCompat.PRIORITY_DEFAULT
        }

        val notification = NotificationCompat.Builder(context, presented.channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(presented.title)
            .setContentText(presented.body)
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPriority(priority)
            .setCategory(
                if (presented.channelId == PushChannelSpec.APPROVALS.channelId) {
                    NotificationCompat.CATEGORY_REMINDER
                } else {
                    NotificationCompat.CATEGORY_STATUS
                },
            )
            .build()

        if (canPostNotifications()) {
            runCatching {
                notificationManager()?.notify(presented.notificationId, notification)
            }.onFailure { err ->
                FdbLogger.w(TAG, "Unable to post sanitized push notification", err)
            }
        }
        return presented
    }

    /**
     * Convenience overload bridging [ZeroLeakPushPayload] from [PushPayloadSanitizer].
     */
    fun presentPayload(payload: ZeroLeakPushPayload): PresentedPushNotification? =
        presentWakeEvent(
            PushWakeEvent(
                eventType = payload.kind,
                entityId = payload.eventId,
                serverId = payload.serverId,
                targetRoute = payload.targetRoute,
                eventId = payload.eventId,
            ),
        )

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun notificationManager(): NotificationManager? =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager

    private fun defaultRouteFor(eventType: String, entityId: String): String? =
        when (eventType) {
            "approval", "approvals", "approval_pending", "approval_requested" ->
                "fdb://approvals/$entityId"
            "agent_run", "agent_runs", "run_completed", "chat", "chat_message", "message" ->
                "fdb://chat/$entityId"
            "space", "spaces", "space_updated" ->
                "fdb://spaces/$entityId"
            "workspace", "workspace_update", "hub" ->
                "fdb://hub"
            else -> null
        }

    private fun resolveChannelSpec(eventType: String, route: FdbRoute): PushChannelSpec =
        when {
            route is FdbRoute.Approvals || route is FdbRoute.ApprovalDetail || eventType.startsWith("approval") ->
                PushChannelSpec.APPROVALS
            route is FdbRoute.Chat || eventType.startsWith("agent") || eventType.startsWith("run") || eventType.contains("chat") ->
                PushChannelSpec.AGENT_RUNS
            else ->
                PushChannelSpec.WORKSPACE
        }

    private fun staticCopyFor(spec: PushChannelSpec): Pair<String, String> =
        when (spec) {
            PushChannelSpec.APPROVALS ->
                TITLE_APPROVAL to BODY_APPROVAL
            PushChannelSpec.AGENT_RUNS ->
                TITLE_AGENT_RUN to BODY_AGENT_RUN
            PushChannelSpec.WORKSPACE ->
                TITLE_WORKSPACE to BODY_WORKSPACE
        }

    companion object {
        private const val TAG = "ZeroLeakPushPresenter"
        private val SAFE_ID_REGEX = Regex("""^[A-Za-z0-9._:-]{1,128}$""")

        const val TITLE_APPROVAL = "待审批事项"
        const val BODY_APPROVAL = "有一项操作等待您的确认，轻触打开查看详情"

        const val TITLE_AGENT_RUN = "协作任务有新进展"
        const val BODY_AGENT_RUN = "您的协作会话有新动态，轻触打开查看"

        const val TITLE_WORKSPACE = "工作区新动态"
        const val BODY_WORKSPACE = "工作区有新的更新，轻触打开查看"
    }
}
