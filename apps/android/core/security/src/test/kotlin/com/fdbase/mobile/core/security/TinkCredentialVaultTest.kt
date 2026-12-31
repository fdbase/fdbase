package com.fdbase.mobile.core.security

import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeysetHandle
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.aead.PredefinedAeadParameters
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.file.Path
import java.security.GeneralSecurityException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class TinkCredentialVaultTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun registerTink() {
            AeadConfig.register()
        }

        private fun newAead(): Aead =
            KeysetHandle.generateNew(PredefinedAeadParameters.AES256_GCM)
                .getPrimitive(RegistryConfiguration.get(), Aead::class.java)

        private suspend fun CoroutineScope.closeAndWait() {
            coroutineContext[Job]?.cancelAndJoin() ?: cancel()
        }
    }

    @Test
    fun `encrypts and decrypts full ServerCredentials round-trip without leaking plaintext`(@TempDir tempDir: Path) =
        runTest {
            val aead = newAead()
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope,
                )
                val creds = ServerCredentials(
                    bearerToken = "fdb_super_secret_token_999",
                    sessionCookie = "sess_cookie_xyz_888",
                    refreshHint = "refresh_hint_777",
                    sessionId = "sid_123456",
                    tokenExpiresAt = "2027-01-01T00:00:00Z",
                    spkiPins = setOf("sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="),
                )

                vault.saveCredentials("srv-prod", creds)
                val restored = vault.readCredentials("srv-prod")

                assertEquals(creds, restored)
                assertEquals("fdb_super_secret_token_999", vault.readBearerToken("srv-prod"))
                assertEquals("sess_cookie_xyz_888", vault.readSessionCookie("srv-prod"))
                assertEquals(creds.spkiPins, vault.readSpkiPins("srv-prod"))

                // Verify ciphertext on disk contains no plaintext secrets
                val rawOnDisk = vault.vaultFileFor("srv-prod").readText(Charsets.ISO_8859_1)
                assertFalse(rawOnDisk.contains("fdb_super_secret_token_999"))
                assertFalse(rawOnDisk.contains("sess_cookie_xyz_888"))

                // Verify toString() redacts all secrets
                val redacted = creds.toString()
                assertFalse(redacted.contains("fdb_super_secret_token_999"))
                assertFalse(redacted.contains("sess_cookie_xyz_888"))
                assertFalse(redacted.contains("refresh_hint_777"))
                assertFalse(redacted.contains("sid_123456"))
                assertTrue(redacted.contains("[REDACTED]"))
            } finally {
                scope.closeAndWait()
            }
        }

    @Test
    fun `AndroidKeystoreAeadProvider self-heals on GeneralSecurityException under lock and wipes broken material`() {
        val buildAttempts = AtomicInteger(0)
        val aliasDeleted = AtomicInteger(0)
        val prefsCleared = AtomicInteger(0)
        val filesWiped = AtomicInteger(0)
        val healthyAead = newAead()

        val provider = AndroidKeystoreAeadProvider(
            keysetBuilder = {
                val attempt = buildAttempts.incrementAndGet()
                if (attempt == 1) {
                    throw GeneralSecurityException("Simulated KeyPermanentlyInvalidatedException")
                }
                healthyAead
            },
            deleteKeystoreAlias = { aliasDeleted.incrementAndGet() },
            clearKeysetPrefs = { prefsCleared.incrementAndGet() },
            wipeVaultFiles = { filesWiped.incrementAndGet() },
        )

        // Concurrent callers racing on corrupted keystore must synchronize and heal exactly once
        val threadCount = 6
        val pool = Executors.newFixedThreadPool(threadCount)
        val startLatch = CountDownLatch(1)
        val results = mutableListOf<Aead>()
        try {
            val futures = (1..threadCount).map {
                pool.submit<Aead> {
                    startLatch.await()
                    provider.getAead()
                }
            }
            startLatch.countDown()
            for (f in futures) {
                results.add(f.get())
            }
        } finally {
            pool.shutdownNow()
        }

        assertEquals(threadCount, results.size)
        assertTrue(results.all { it === healthyAead })
        assertEquals(1, aliasDeleted.get())
        assertEquals(1, prefsCleared.get())
        assertEquals(1, filesWiped.get())
        assertEquals(2, buildAttempts.get())
    }

    @Test
    fun `saveCredentials recovers automatically when AEAD encrypt throws mid-session GeneralSecurityException`(
        @TempDir tempDir: Path,
    ) = runTest {
        val freshAead = newAead()
        val brokenAead = object : Aead {
            override fun encrypt(plaintext: ByteArray, associatedData: ByteArray?): ByteArray {
                throw GeneralSecurityException("Key permanently invalidated")
            }
            override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray?): ByteArray {
                throw GeneralSecurityException("Key permanently invalidated")
            }
        }
        val buildCount = AtomicInteger(0)
        val recoveredCount = AtomicInteger(0)
        val provider = AndroidKeystoreAeadProvider(
            keysetBuilder = {
                if (buildCount.incrementAndGet() == 1) brokenAead else freshAead
            },
            deleteKeystoreAlias = { recoveredCount.incrementAndGet() },
            clearKeysetPrefs = {},
            wipeVaultFiles = {},
        )

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val vault = TinkCredentialVault(
                vaultDirectory = tempDir.toFile(),
                aeadProvider = provider,
                scope = scope,
            )
            // First getAead() returns brokenAead; writeTo catches GeneralSecurityException, triggers self-heal, and succeeds!
            vault.saveCredentials("srv-heal", ServerCredentials(bearerToken = "fdb_healed_token_123"))
            assertEquals(1, recoveredCount.get())
            assertEquals("fdb_healed_token_123", vault.readBearerToken("srv-heal"))

            // Triggering another keystore recovery evicts stale cached stores
            provider.recoverFromKeystoreCorruption(GeneralSecurityException("Simulated rotation"))
            assertEquals(null, vault.readCredentials("srv-stale-other"))
            assertEquals(1, vault.cachedStoreCountForTesting())
        } finally {
            scope.closeAndWait()
        }
    }

    @Test
    fun `persists and restores OidcPkceSession encrypted in TinkCredentialVault across restarts`(@TempDir tempDir: Path) =
        runTest {
            val aead = newAead()
            val coordinator = OidcPkceCoordinator(
                clockEpochMs = { 1_700_000_000_000L },
                monotonicClockMs = { 12_345L },
            )
            val session = coordinator.createSession(
                providerSlug = "okta-sso",
                serverOrigin = "https://corp.fdbase.example",
            )

            val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val sessionFile: File
            try {
                val vault1 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope1,
                )
                coordinator.persistSession(vault1, session)
                sessionFile = vault1.oidcSessionFile()
                assertTrue(sessionFile.exists())
                val rawOnDisk = sessionFile.readText(Charsets.ISO_8859_1)
                assertFalse(rawOnDisk.contains(session.codeVerifier))
                assertFalse(rawOnDisk.contains(session.state))
            } finally {
                scope1.closeAndWait()
            }

            // Simulate fresh process restart reading from encrypted disk file
            val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault2 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope2,
                )
                val restored = coordinator.restoreSession(vault2)
                assertEquals(session, restored)

                coordinator.clearPersistedSession(vault2)
                assertNull(coordinator.restoreSession(vault2))
            } finally {
                scope2.closeAndWait()
            }
        }

    @Test
    fun `detects tampered ciphertext, wipes vault cleanly, and returns null without crashing`(@TempDir tempDir: Path) =
        runTest {
            val aead = newAead()
            val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val vaultFile: File
            try {
                val vault1 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope1,
                )
                vault1.saveBearerToken("srv-tamper", "fdb_original_secret_123")
                vaultFile = vault1.vaultFileFor("srv-tamper")
                assertTrue(vaultFile.exists())
            } finally {
                scope1.closeAndWait()
            }

            // Flip a byte in the ciphertext on disk to trigger AEADBadTagException
            val bytes = vaultFile.readBytes()
            bytes[bytes.lastIndex] = (bytes[bytes.lastIndex].toInt() xor 0xFF).toByte()
            vaultFile.writeBytes(bytes)

            val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault2 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope2,
                )
                assertNull(vault2.readCredentials("srv-tamper"))

                // Vault remains usable after recovery
                vault2.saveBearerToken("srv-tamper", "fdb_recovered_secret_456")
                assertEquals("fdb_recovered_secret_456", vault2.readBearerToken("srv-tamper"))
            } finally {
                scope2.closeAndWait()
            }
        }

    @Test
    fun `recovers cleanly when keyset is invalidated after OEM upgrade`(@TempDir tempDir: Path) =
        runTest {
            val oldAead = newAead()
            val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault1 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { oldAead },
                    scope = scope1,
                )
                vault1.saveBearerToken("srv-oem", "fdb_before_upgrade_001")
            } finally {
                scope1.closeAndWait()
            }

            // Simulate invalidated Android Keystore master key by switching to a brand new keyset
            val rotatedAead = newAead()
            val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault2 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { rotatedAead },
                    scope = scope2,
                )
                assertNull(vault2.readCredentials("srv-oem"))

                vault2.saveBearerToken("srv-oem", "fdb_after_re_pair_002")
                assertEquals("fdb_after_re_pair_002", vault2.readBearerToken("srv-oem"))
            } finally {
                scope2.closeAndWait()
            }
        }

    @Test
    fun `default vault directory resides inside datastore backup-excluded path`(@TempDir tempDir: Path) {
        val fakeFilesDir = tempDir.toFile()
        val vaultDir = TinkCredentialVault.defaultVaultDirectory(fakeFilesDir)
        val relativePath = vaultDir.relativeTo(fakeFilesDir).invariantSeparatorsPath

        assertTrue(
            relativePath.startsWith("datastore/"),
            "Vault directory ($relativePath) MUST reside under datastore/ to match data_extraction_rules.xml exclusion",
        )
        assertEquals(TinkCredentialVault.DEFAULT_VAULT_SUBPATH, relativePath)
    }

    @Test
    fun `enforces strict multi-server isolation and AAD binding across serverIds`(@TempDir tempDir: Path) =
        runTest {
            val aead = newAead()
            val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val fileA: File
            val fileB: File
            try {
                val vault = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope1,
                )
                vault.saveBearerToken("srv-alpha", "fdb_alpha_token")
                vault.saveBearerToken("srv-beta", "fdb_beta_token")

                assertEquals("fdb_alpha_token", vault.readBearerToken("srv-alpha"))
                assertEquals("fdb_beta_token", vault.readBearerToken("srv-beta"))

                vault.clearServer("srv-alpha")
                assertNull(vault.readCredentials("srv-alpha"))
                assertEquals("fdb_beta_token", vault.readBearerToken("srv-beta"))

                // Re-save alpha so we can test cross-server ciphertext swap attack
                vault.saveBearerToken("srv-alpha", "fdb_alpha_rebound")
                fileA = vault.vaultFileFor("srv-alpha")
                fileB = vault.vaultFileFor("srv-beta")
            } finally {
                scope1.closeAndWait()
            }

            // Copy srv-alpha ciphertext into srv-beta's file slot -> AAD ("fdbase:vault:v1:srv-beta") MUST fail!
            fileA.copyTo(fileB, overwrite = true)

            val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val vault2 = TinkCredentialVault(
                    vaultDirectory = tempDir.toFile(),
                    aeadProvider = AeadProvider { aead },
                    scope = scope2,
                )
                assertNotNull(vault2.readCredentials("srv-alpha"))
                assertNull(vault2.readCredentials("srv-beta"))
            } finally {
                scope2.closeAndWait()
            }
        }
}
