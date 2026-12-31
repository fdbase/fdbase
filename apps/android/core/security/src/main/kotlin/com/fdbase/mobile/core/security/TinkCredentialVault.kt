package com.fdbase.mobile.core.security

import android.content.Context
import androidx.datastore.core.CorruptionException
import androidx.datastore.core.DataStore
import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.Serializer
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import com.fdbase.mobile.core.common.FdbLogger
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicLong

/**
 * Provides a Google Tink [Aead] primitive for encrypting per-server vault files.
 *
 * Production code uses [AndroidKeystoreAeadProvider]; JVM unit tests can inject a deterministic
 * in-memory Tink keyset without requiring Android Keystore hardware.
 */
fun interface AeadProvider {
    fun getAead(): Aead
}

/**
 * Optional self-healing capability implemented by [AndroidKeystoreAeadProvider] so corrupted or
 * permanently invalidated Android Keystore keys can be rotated cleanly under a lock.
 */
interface SelfHealingAeadProvider : AeadProvider {
    val recoveryEpoch: Long
        get() = 0L

    fun recoverFromKeystoreCorruption(cause: Throwable? = null): Aead
}

/**
 * Hardware-backed Android Keystore + Google Tink [AeadProvider] (`AES256_GCM`) with automatic
 * Keystore / keyset self-healing when the master key is permanently invalidated or corrupted
 * (e.g. lockscreen reset, biometric enrollment wipe, or OEM upgrade).
 */
class AndroidKeystoreAeadProvider internal constructor(
    private val keysetBuilder: () -> Aead,
    private val deleteKeystoreAlias: () -> Unit,
    private val clearKeysetPrefs: () -> Unit,
    private val wipeVaultFiles: () -> Unit,
) : SelfHealingAeadProvider {

    constructor(
        context: Context,
        keysetName: String = DEFAULT_KEYSET_NAME,
        prefFileName: String = DEFAULT_PREF_FILE_NAME,
        masterKeyUri: String = DEFAULT_MASTER_KEY_URI,
        vaultDirectory: File = TinkCredentialVault.defaultVaultDirectory(context.applicationContext.filesDir),
    ) : this(
        keysetBuilder = {
            AeadConfig.register()
            val handle = AndroidKeysetManager.Builder()
                .withSharedPref(context.applicationContext, keysetName, prefFileName)
                .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
                .withMasterKeyUri(masterKeyUri)
                .build()
                .keysetHandle
            handle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
        },
        deleteKeystoreAlias = {
            val alias = masterKeyUri.removePrefix(ANDROID_KEYSTORE_URI_PREFIX)
            if (alias.isNotBlank()) {
                runCatching {
                    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER)
                    keyStore.load(null)
                    if (keyStore.containsAlias(alias)) {
                        keyStore.deleteEntry(alias)
                    }
                }.onFailure { err ->
                    FdbLogger.w(TAG, "Failed to delete corrupted Android Keystore alias", err)
                }
            }
        },
        clearKeysetPrefs = {
            runCatching {
                context.applicationContext
                    .getSharedPreferences(prefFileName, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .commit()
            }.onFailure { err ->
                FdbLogger.w(TAG, "Failed to clear corrupted Tink keyset preferences", err)
            }
        },
        wipeVaultFiles = {
            runCatching {
                if (vaultDirectory.isDirectory) {
                    vaultDirectory.listFiles()?.forEach { file ->
                        if (file.isFile && file.name.endsWith(".enc")) {
                            file.delete()
                        }
                    }
                }
            }.onFailure { err ->
                FdbLogger.w(TAG, "Failed to wipe undecryptable encrypted vault files", err)
            }
        },
    )

    private val lock = Any()
    private val epochCounter = AtomicLong(0L)

    @Volatile
    private var cachedAead: Aead? = null

    override val recoveryEpoch: Long
        get() = epochCounter.get()

    override fun getAead(): Aead {
        cachedAead?.let { return it }
        return synchronized(lock) {
            cachedAead?.let { return@synchronized it }
            try {
                val created = keysetBuilder()
                cachedAead = created
                created
            } catch (ex: GeneralSecurityException) {
                recoverLocked(ex)
            } catch (ex: IOException) {
                recoverLocked(ex)
            }
        }
    }

    override fun recoverFromKeystoreCorruption(cause: Throwable?): Aead =
        synchronized(lock) {
            recoverLocked(cause)
        }

    private fun recoverLocked(cause: Throwable?): Aead {
        FdbLogger.w(
            TAG,
            "Android Keystore or Tink keyset corrupted/invalidated; purging broken key material and rebuilding",
            cause,
        )
        cachedAead = null
        deleteKeystoreAlias()
        clearKeysetPrefs()
        wipeVaultFiles()
        val rebuilt = keysetBuilder()
        cachedAead = rebuilt
        epochCounter.incrementAndGet()
        return rebuilt
    }

    companion object {
        private const val TAG = "AndroidKeystoreAead"
        private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val ANDROID_KEYSTORE_URI_PREFIX = "android-keystore://"
        const val DEFAULT_KEYSET_NAME = "fdbase_vault_keyset"
        const val DEFAULT_PREF_FILE_NAME = "fdbase_vault_keyset_prefs"
        const val DEFAULT_MASTER_KEY_URI = "android-keystore://fdbase_master_key"
    }
}

internal class ServerCredentialsEncryptedSerializer(
    private val serverId: String,
    private val aeadProvider: AeadProvider,
    private val json: Json,
) : Serializer<ServerCredentials?> {
    override val defaultValue: ServerCredentials? = null

    override suspend fun readFrom(input: InputStream): ServerCredentials? {
        val ciphertext = input.readBytes()
        if (ciphertext.isEmpty()) return null
        return try {
            val plaintext = aeadProvider.getAead().decrypt(
                ciphertext,
                associatedDataFor(serverId),
            )
            if (plaintext.isEmpty()) {
                null
            } else {
                json.decodeFromString(ServerCredentials.serializer(), plaintext.decodeToString())
            }
        } catch (e: GeneralSecurityException) {
            throw CorruptionException("Failed to decrypt credential vault for server", e)
        } catch (e: SerializationException) {
            throw CorruptionException("Corrupted credential payload for server", e)
        } catch (e: IllegalArgumentException) {
            throw CorruptionException("Invalid credential payload for server", e)
        }
    }

    override suspend fun writeTo(t: ServerCredentials?, output: OutputStream) {
        if (t == null) {
            return
        }
        val plaintext = json.encodeToString(ServerCredentials.serializer(), t).encodeToByteArray()
        val ciphertext = try {
            aeadProvider.getAead().encrypt(
                plaintext,
                associatedDataFor(serverId),
            )
        } catch (e: GeneralSecurityException) {
            if (aeadProvider is SelfHealingAeadProvider) {
                aeadProvider.recoverFromKeystoreCorruption(e).encrypt(
                    plaintext,
                    associatedDataFor(serverId),
                )
            } else {
                throw e
            }
        }
        output.write(ciphertext)
    }

    companion object {
        fun associatedDataFor(serverId: String): ByteArray =
            "fdbase:vault:v1:$serverId".encodeToByteArray()
    }
}

internal class OidcPkceSessionEncryptedSerializer(
    private val aeadProvider: AeadProvider,
    private val json: Json,
) : Serializer<OidcPkceSession?> {
    override val defaultValue: OidcPkceSession? = null

    override suspend fun readFrom(input: InputStream): OidcPkceSession? {
        val ciphertext = input.readBytes()
        if (ciphertext.isEmpty()) return null
        return try {
            val plaintext = aeadProvider.getAead().decrypt(ciphertext, AAD)
            if (plaintext.isEmpty()) {
                null
            } else {
                json.decodeFromString(OidcPkceSession.serializer(), plaintext.decodeToString())
            }
        } catch (e: GeneralSecurityException) {
            throw CorruptionException("Failed to decrypt pending OIDC PKCE session", e)
        } catch (e: SerializationException) {
            throw CorruptionException("Corrupted pending OIDC PKCE session payload", e)
        } catch (e: IllegalArgumentException) {
            throw CorruptionException("Invalid pending OIDC PKCE session payload", e)
        }
    }

    override suspend fun writeTo(t: OidcPkceSession?, output: OutputStream) {
        if (t == null) return
        val plaintext = json.encodeToString(OidcPkceSession.serializer(), t).encodeToByteArray()
        val ciphertext = try {
            aeadProvider.getAead().encrypt(plaintext, AAD)
        } catch (e: GeneralSecurityException) {
            if (aeadProvider is SelfHealingAeadProvider) {
                aeadProvider.recoverFromKeystoreCorruption(e).encrypt(plaintext, AAD)
            } else {
                throw e
            }
        }
        output.write(ciphertext)
    }

    companion object {
        val AAD: ByteArray = "fdbase:vault:v1:oidc_pkce_session".encodeToByteArray()
    }
}

/**
 * Per-server encrypted credential vault backed by Jetpack DataStore and Google Tink AEAD.
 *
 * Each `serverId` is stored in an isolated file and authenticated with associated data
 * `"fdbase:vault:v1:$serverId"`. Corrupted ciphertext or invalidated Keystore keysets
 * are safely self-healed so the app never enters a crash loop or bricks future saves.
 */
class TinkCredentialVault(
    private val vaultDirectory: File,
    private val aeadProvider: AeadProvider,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val json: Json = defaultVaultJson,
) : CredentialVault {

    constructor(
        context: Context,
        aeadProvider: AeadProvider = AndroidKeystoreAeadProvider(context),
        scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    ) : this(
        vaultDirectory = defaultVaultDirectory(context.applicationContext.filesDir),
        aeadProvider = aeadProvider,
        scope = scope,
    )

    private data class ManagedStore<T>(
        val dataStore: DataStore<T>,
        val job: Job,
    )

    private val mutex = Mutex()
    private val stores = mutableMapOf<String, ManagedStore<ServerCredentials?>>()
    private var oidcSessionStore: ManagedStore<OidcPkceSession?>? = null
    private var observedRecoveryEpoch: Long = (aeadProvider as? SelfHealingAeadProvider)?.recoveryEpoch ?: 0L

    override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) {
        val normalizedId = requireServerId(serverId)
        mutex.withLock {
            syncRecoveryStateLocked()
            val store = getOrCreateStoreLocked(normalizedId)
            store.updateData { credentials }
            syncRecoveryStateLocked(preserveServerId = normalizedId)
        }
    }

    override suspend fun readCredentials(serverId: String): ServerCredentials? {
        val normalizedId = requireServerId(serverId)
        return mutex.withLock {
            syncRecoveryStateLocked()
            readCredentialsLocked(normalizedId)
        }
    }

    override suspend fun saveBearerToken(serverId: String, token: String) {
        val normalizedId = requireServerId(serverId)
        mutex.withLock {
            syncRecoveryStateLocked()
            val current = readCredentialsLocked(normalizedId) ?: ServerCredentials()
            val updated = current.copy(bearerToken = token)
            getOrCreateStoreLocked(normalizedId).updateData { updated }
            syncRecoveryStateLocked(preserveServerId = normalizedId)
        }
    }

    override suspend fun readBearerToken(serverId: String): String? =
        readCredentials(serverId)?.bearerToken

    override suspend fun saveSessionCookie(serverId: String, cookie: String) {
        val normalizedId = requireServerId(serverId)
        mutex.withLock {
            syncRecoveryStateLocked()
            val current = readCredentialsLocked(normalizedId) ?: ServerCredentials()
            val updated = current.copy(sessionCookie = cookie)
            getOrCreateStoreLocked(normalizedId).updateData { updated }
            syncRecoveryStateLocked(preserveServerId = normalizedId)
        }
    }

    override suspend fun readSessionCookie(serverId: String): String? =
        readCredentials(serverId)?.sessionCookie

    override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) {
        val normalizedId = requireServerId(serverId)
        val cleanPins = pins.map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        mutex.withLock {
            syncRecoveryStateLocked()
            val current = readCredentialsLocked(normalizedId) ?: ServerCredentials()
            val updated = current.copy(spkiPins = cleanPins)
            getOrCreateStoreLocked(normalizedId).updateData { updated }
            syncRecoveryStateLocked(preserveServerId = normalizedId)
        }
    }

    override suspend fun readSpkiPins(serverId: String): Set<String> =
        readCredentials(serverId)?.spkiPins.orEmpty()

    override suspend fun clearServer(serverId: String) {
        val normalizedId = requireServerId(serverId)
        mutex.withLock {
            syncRecoveryStateLocked()
            val existing = stores[normalizedId]?.dataStore
            if (existing != null) {
                runCatching { existing.updateData { null } }
            } else {
                deleteVaultFile(normalizedId)
            }
        }
    }

    /**
     * Persists an in-flight [OidcPkceSession] encrypted in Tink DataStore so process death
     * while the user authenticates in Chrome Custom Tabs does not lose `code_verifier` or `origin`.
     */
    override suspend fun savePendingOidcSession(session: OidcPkceSession) {
        mutex.withLock {
            syncRecoveryStateLocked()
            getOrCreateOidcSessionStoreLocked().updateData { session }
            syncRecoveryStateLocked(preserveOidcStore = true)
        }
    }

    override suspend fun readPendingOidcSession(): OidcPkceSession? =
        mutex.withLock {
            syncRecoveryStateLocked()
            val store = getOrCreateOidcSessionStoreLocked()
            try {
                store.data.first()
            } catch (e: GeneralSecurityException) {
                FdbLogger.w(TAG, "Security error reading pending OIDC session; wiping entry", e)
                runCatching { store.updateData { null } }
                null
            } catch (e: CorruptionException) {
                FdbLogger.w(TAG, "Corrupted pending OIDC session detected; wiping entry", e)
                runCatching { store.updateData { null } }
                null
            } catch (e: IOException) {
                FdbLogger.w(TAG, "I/O error reading pending OIDC session; returning null", e)
                null
            }
        }

    override suspend fun clearPendingOidcSession() {
        mutex.withLock {
            syncRecoveryStateLocked()
            val existing = oidcSessionStore?.dataStore
            if (existing != null) {
                runCatching { existing.updateData { null } }
            } else {
                withContext(Dispatchers.IO) {
                    val file = oidcSessionFile()
                    if (file.exists()) {
                        file.delete()
                    }
                }
            }
        }
    }

    internal fun recoverLocked(
        preserveServerId: String? = null,
        preserveOidcStore: Boolean = false,
    ) {
        val toCancel = mutableListOf<Job>()
        val iterator = stores.entries.iterator()
        while (iterator.hasNext()) {
            val (id, managed) = iterator.next()
            if (id != preserveServerId) {
                toCancel.add(managed.job)
                iterator.remove()
            }
        }
        if (!preserveOidcStore) {
            oidcSessionStore?.let { managed ->
                toCancel.add(managed.job)
                oidcSessionStore = null
            }
        }
        for (job in toCancel) {
            job.cancel()
        }
    }

    internal fun cachedStoreCountForTesting(): Int = stores.size

    private fun syncRecoveryStateLocked(
        preserveServerId: String? = null,
        preserveOidcStore: Boolean = false,
    ) {
        val currentEpoch = (aeadProvider as? SelfHealingAeadProvider)?.recoveryEpoch ?: return
        if (currentEpoch != observedRecoveryEpoch) {
            observedRecoveryEpoch = currentEpoch
            recoverLocked(
                preserveServerId = preserveServerId,
                preserveOidcStore = preserveOidcStore,
            )
        }
    }

    internal fun oidcSessionFile(): File = File(vaultDirectory, OIDC_SESSION_FILENAME)

    internal fun vaultFileFor(serverId: String): File {
        val normalizedId = requireServerId(serverId)
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(normalizedId.encodeToByteArray())
            .joinToString(separator = "") { b -> "%02x".format(b) }
        return File(vaultDirectory, "vault_${digest.take(32)}.enc")
    }

    private suspend fun readCredentialsLocked(serverId: String): ServerCredentials? {
        val store = getOrCreateStoreLocked(serverId)
        return try {
            store.data.first()
        } catch (e: GeneralSecurityException) {
            FdbLogger.w(TAG, "Security error reading credential vault; wiping corrupted entry", e)
            wipeCorruptedLocked(serverId)
            null
        } catch (e: CorruptionException) {
            FdbLogger.w(TAG, "Corrupted credential vault detected; wiping corrupted entry", e)
            wipeCorruptedLocked(serverId)
            null
        } catch (e: IOException) {
            FdbLogger.w(TAG, "I/O error reading credential vault; returning null", e)
            null
        }
    }

    private suspend fun wipeCorruptedLocked(serverId: String) {
        val existing = stores[serverId]?.dataStore
        if (existing != null) {
            runCatching { existing.updateData { null } }
        } else {
            deleteVaultFile(serverId)
        }
    }

    private suspend fun deleteVaultFile(serverId: String) {
        withContext(Dispatchers.IO) {
            val file = vaultFileFor(serverId)
            if (file.exists()) {
                file.delete()
            }
        }
    }

    private fun newChildScope(): Pair<CoroutineScope, Job> {
        val childJob = SupervisorJob(scope.coroutineContext[Job])
        return CoroutineScope(scope.coroutineContext + childJob) to childJob
    }

    private fun getOrCreateOidcSessionStoreLocked(): DataStore<OidcPkceSession?> {
        oidcSessionStore?.let { return it.dataStore }
        if (!vaultDirectory.exists()) {
            vaultDirectory.mkdirs()
        }
        val targetFile = oidcSessionFile()
        val (childScope, childJob) = newChildScope()
        val created = DataStoreFactory.create(
            serializer = OidcPkceSessionEncryptedSerializer(
                aeadProvider = aeadProvider,
                json = json,
            ),
            corruptionHandler = ReplaceFileCorruptionHandler { ex ->
                FdbLogger.w(TAG, "Pending OIDC session ciphertext corrupted; wiping entry", ex)
                null
            },
            scope = childScope,
            produceFile = { targetFile },
        )
        oidcSessionStore = ManagedStore(created, childJob)
        return created
    }

    private fun getOrCreateStoreLocked(serverId: String): DataStore<ServerCredentials?> {
        stores[serverId]?.let { return it.dataStore }
        if (!vaultDirectory.exists()) {
            vaultDirectory.mkdirs()
        }
        val targetFile = vaultFileFor(serverId)
        val (childScope, childJob) = newChildScope()
        val created = DataStoreFactory.create(
            serializer = ServerCredentialsEncryptedSerializer(
                serverId = serverId,
                aeadProvider = aeadProvider,
                json = json,
            ),
            corruptionHandler = ReplaceFileCorruptionHandler { ex ->
                FdbLogger.w(TAG, "Vault ciphertext corrupted or keyset invalidated; wiping entry", ex)
                null
            },
            scope = childScope,
            produceFile = { targetFile },
        )
        stores[serverId] = ManagedStore(created, childJob)
        return created
    }

    private fun requireServerId(serverId: String): String {
        val trimmed = serverId.trim()
        require(trimmed.isNotEmpty()) { "serverId must not be blank" }
        return trimmed
    }

    companion object {
        private const val TAG = "TinkCredentialVault"
        private const val OIDC_SESSION_FILENAME = "vault_oidc_pkce_session.enc"

        /**
         * Stored inside `datastore/` so Android 12+ `data_extraction_rules.xml`
         * (`<exclude domain="file" path="datastore/" />`) excludes vault files from both
         * cloud-backup and device-transfer.
         */
        const val DEFAULT_VAULT_SUBPATH = "datastore/fdbase_vault"

        fun defaultVaultDirectory(filesDir: File): File = File(filesDir, DEFAULT_VAULT_SUBPATH)

        private val defaultVaultJson = Json {
            ignoreUnknownKeys = true
            explicitNulls = false
            coerceInputValues = true
        }
    }
}
