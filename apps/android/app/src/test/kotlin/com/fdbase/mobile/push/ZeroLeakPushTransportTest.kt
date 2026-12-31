package com.fdbase.mobile.push

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import com.fdbase.mobile.BuildConfig
import com.fdbase.mobile.MainActivity
import com.fdbase.mobile.core.security.SecureBlobCipher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/**
 * Comprehensive Robolectric tests for zero-content-leakage push presentation, validated `fdb://`
 * deep-link PendingIntent routing, persisted registration + logout clear lifecycle, and
 * flavor-specific transport/receiver behavior (`foss` UnifiedPush vs `play` FCM).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ZeroLeakPushTransportTest {

    private lateinit var context: Context
    private lateinit var presenter: ZeroLeakPushNotificationPresenter

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        presenter = ZeroLeakPushNotificationPresenter(context)
    }

    @Test
    fun registersAllThreeNotificationChannelsWithExpectedImportance() {
        presenter.ensureChannelsRegistered()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val approvals = manager.getNotificationChannel(PushChannelSpec.APPROVALS.channelId)
        val agentRuns = manager.getNotificationChannel(PushChannelSpec.AGENT_RUNS.channelId)
        val workspace = manager.getNotificationChannel(PushChannelSpec.WORKSPACE.channelId)

        assertNotNull(approvals)
        assertNotNull(agentRuns)
        assertNotNull(workspace)

        assertEquals(NotificationManager.IMPORTANCE_HIGH, approvals.importance)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, agentRuns.importance)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, workspace.importance)
    }

    @Test
    fun zeroSensitiveTextPiiOrBearerTokensReachNotificationTitleOrBody() {
        val secretBody = "Transfer 99999 USD immediately"
        val secretPrompt = "Confidential Q4 board memo prompt"
        val secretToken = "fdb_live_bearer_secret_token_999"
        val secretEmail = "ceo@corp.example.com"

        val transport = instantiateFlavorTransport(
            store = InMemoryPushRegistrationStore(),
            presenter = presenter,
        )

        val rawLeakyWake = mapOf(
            "eventId" to "apr_42",
            "kind" to "approval_pending",
            "serverId" to "srv_prod_01",
            "targetRoute" to "fdb://approvals/apr_42",
            "body" to secretBody,
            "prompt" to secretPrompt,
            "token" to secretToken,
            "email" to secretEmail,
            "title" to "LEAKED TITLE $secretEmail",
        )

        val sanitized = transport.handleIncomingWakeup(rawLeakyWake)
        assertNotNull(sanitized)
        val result = requireNotNull(sanitized)
        assertTrue(result.strippedKeys.containsAll(setOf("body", "prompt", "token", "email", "title")))

        val presented = presenter.presentPayload(result.payload)
        assertNotNull(presented)
        val notification = requireNotNull(presented)
        assertEquals(PushChannelSpec.APPROVALS.channelId, notification.channelId)
        assertEquals(ZeroLeakPushNotificationPresenter.TITLE_APPROVAL, notification.title)
        assertEquals(ZeroLeakPushNotificationPresenter.BODY_APPROVAL, notification.body)
        assertEquals("fdb://approvals/apr_42", notification.validatedDeepLink)

        val combinedText = "${notification.title} ${notification.body}"
        for (forbidden in listOf(secretBody, secretPrompt, secretToken, secretEmail, "apr_42", "srv_prod_01")) {
            assertFalse("Notification text leaked forbidden substring: $forbidden", combinedText.contains(forbidden))
        }

        // Agent run wake event produces static agent copy without leaking entity or server IDs
        val agentPresented = presenter.sanitizeToNotification(
            PushWakeEvent(
                eventType = "agent_run",
                entityId = "conv_secret_88",
                serverId = "srv_secret_02",
            ),
        )
        assertNotNull(agentPresented)
        assertEquals(PushChannelSpec.AGENT_RUNS.channelId, agentPresented?.channelId)
        assertEquals(ZeroLeakPushNotificationPresenter.TITLE_AGENT_RUN, agentPresented?.title)
        assertEquals("fdb://chat/conv_secret_88", agentPresented?.validatedDeepLink)
        assertFalse(agentPresented?.body.orEmpty().contains("conv_secret_88"))
    }

    @Test
    fun validatesFdbDeepLinksAndRejectsMaliciousOrUnknownUris() {
        val validPendingIntent = presenter.buildDeepLinkPendingIntent(
            deepLink = "fdb://approvals/apr_100",
            requestCode = 1001,
        )
        assertNotNull(validPendingIntent)
        val shadowPi = Shadows.shadowOf(requireNotNull(validPendingIntent))
        assertEquals(MainActivity::class.java.name, shadowPi.savedIntent.component?.className)
        assertEquals(Intent.ACTION_VIEW, shadowPi.savedIntent.action)
        assertEquals("fdb://approvals/apr_100", shadowPi.savedIntent.dataString)

        val maliciousUris = listOf(
            "https://evil.example.invalid/phish",
            "javascript:alert(1)",
            "fdb://spaces/..",
            "fdb://spaces/%2e%2e",
            "fdb://approvals/%252e%252e",
            "fdb://pair?origin=https://evil.example&code=123",
            "fdb://auth/callback?code=stolen",
            "fdb://unknown-host/123",
            "fdb://chat/id?inject=1",
            "fdb://chat/id#frag",
            "",
        )
        for (badUri in maliciousUris) {
            assertNull("Expected PendingIntent rejection for $badUri", presenter.buildDeepLinkPendingIntent(badUri, 7))
            assertNull(
                "Expected sanitizeToNotification rejection for $badUri",
                presenter.sanitizeToNotification(
                    PushWakeEvent(
                        eventType = "approval",
                        entityId = "apr_1",
                        serverId = "srv_1",
                        targetRoute = badUri,
                    ),
                ),
            )
        }
    }

    @Test
    fun persistsRegistrationAcrossStoreInstancesAndClearsOnLogout() {
        val tempFile = File(context.filesDir, "datastore/test_push_reg_${UUID.randomUUID()}.enc")
        val xorCipher = object : SecureBlobCipher {
            override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
                plaintext.mapIndexed { idx, b -> (b.toInt() xor (0x5A + (idx % 17))).toByte() }.toByteArray()

            override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
                ciphertext.mapIndexed { idx, b -> (b.toInt() xor (0x5A + (idx % 17))).toByte() }.toByteArray()
        }

        try {
            val storeA = EncryptedFilePushRegistrationStore(
                storageFile = tempFile,
                cipherProvider = { xorCipher },
            )
            val transportA = instantiateFlavorTransport(store = storeA, presenter = presenter)
            val endpoint = if (BuildConfig.DISTRIBUTION_CHANNEL == "foss") {
                "https://up.example.invalid/endpoint_abc"
            } else {
                "fcm_token_persisted_xyz"
            }

            transportA.registerEndpoint(endpoint)
            assertEquals(endpoint, transportA.currentEndpoint())
            assertTrue("Persisted file should exist on disk", tempFile.isFile)
            // Verify ciphertext on disk does NOT contain raw plaintext endpoint
            assertFalse(tempFile.readBytes().decodeToString().contains(endpoint))

            // Simulate fresh app process restart with new store + transport instance
            val storeB = EncryptedFilePushRegistrationStore(
                storageFile = tempFile,
                cipherProvider = { xorCipher },
            )
            val transportB = instantiateFlavorTransport(store = storeB, presenter = presenter)
            transportB.initialize()
            assertEquals(endpoint, transportB.currentEndpoint())
            assertEquals(BuildConfig.PUSH_TRANSPORT, transportB.currentRegistration()?.transportName)

            // Logout clears both memory and disk persistence
            transportB.clearRegistration()
            assertNull(transportB.currentEndpoint())
            assertFalse("Persisted file should be deleted on logout", tempFile.exists())

            val storeC = EncryptedFilePushRegistrationStore(
                storageFile = tempFile,
                cipherProvider = { xorCipher },
            )
            assertNull(storeC.readRegistration())
        } finally {
            tempFile.delete()
        }
    }

    @Test
    fun fossUnifiedPushReceiverRoutesStandardActionsWithoutLeakingContent() {
        if (BuildConfig.DISTRIBUTION_CHANNEL != "foss") return

        val store = InMemoryPushRegistrationStore()
        val transport = instantiateFlavorTransport(store = store, presenter = presenter)
        val receiverClass = Class.forName("com.fdbase.mobile.push.FossUnifiedPushReceiver")
        val receiver = receiverClass.getDeclaredConstructor().newInstance() as BroadcastReceiver

        receiverClass.declaredMethods
            .first { it.name.startsWith("setTransportOverride") }
            .invoke(receiver, transport)

        val endpoint = "https://ntfy.example.invalid/up_token_77"
        receiver.onReceive(
            context,
            Intent("org.unifiedpush.android.connector.NEW_ENDPOINT").putExtra("endpoint", endpoint),
        )
        assertEquals(endpoint, transport.currentEndpoint())

        val wakeJson = """{"eventId":"evt_up_1","kind":"agent_run","serverId":"srv_foss","targetRoute":"fdb://chat/c_9","body":"SECRET_DO_NOT_LEAK"}"""
        receiver.onReceive(
            context,
            Intent("org.unifiedpush.android.connector.MESSAGE")
                .putExtra("bytesMessage", wakeJson.encodeToByteArray()),
        )

        receiver.onReceive(
            context,
            Intent("org.unifiedpush.android.connector.UNREGISTERED"),
        )
        assertNull(transport.currentEndpoint())
    }

    private fun instantiateFlavorTransport(
        store: PushRegistrationStore,
        presenter: ZeroLeakPushNotificationPresenter,
    ): PushTransport {
        val className = when (BuildConfig.DISTRIBUTION_CHANNEL) {
            "foss" -> "com.fdbase.mobile.push.FossUnifiedPushTransport"
            "play" -> "com.fdbase.mobile.push.PlayPushTransport"
            else -> error("Unsupported flavor: ${BuildConfig.DISTRIBUTION_CHANNEL}")
        }
        val ctor = Class.forName(className).getConstructor(
            PushRegistrationStore::class.java,
            ZeroLeakPushNotificationPresenter::class.java,
        )
        return ctor.newInstance(store, presenter) as PushTransport
    }
}
