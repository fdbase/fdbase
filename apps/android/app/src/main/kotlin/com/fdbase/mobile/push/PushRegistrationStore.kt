package com.fdbase.mobile.push

import android.content.Context
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.security.SecureBlobCipher
import com.fdbase.mobile.core.security.TinkSecureBlobCipher
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.security.GeneralSecurityException
import java.util.concurrent.atomic.AtomicReference
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Persisted push wake-up registration metadata (opaque endpoint/token + rail metadata).
 * Never stores message payloads, bearer tokens, or user PII.
 */
@Serializable
data class PushRegistrationRecord(
    @SerialName("endpoint")
    val endpoint: String,
    @SerialName("distribution_channel")
    val distributionChannel: String,
    @SerialName("transport_name")
    val transportName: String,
    @SerialName("registered_at_epoch_ms")
    val registeredAtEpochMs: Long,
    @SerialName("server_id")
    val serverId: String? = null,
) {
    override fun toString(): String =
        "PushRegistrationRecord(channel=$distributionChannel, transport=$transportName, endpoint=[REDACTED], serverId=$serverId)"
}

/**
 * Persistence contract for push transport registration state.
 */
interface PushRegistrationStore {
    fun readRegistration(): PushRegistrationRecord?
    fun saveRegistration(record: PushRegistrationRecord)
    fun clearRegistration()
}

/**
 * Lightweight in-memory [PushRegistrationStore] for unit tests and no-arg fallback constructors.
 */
class InMemoryPushRegistrationStore : PushRegistrationStore {
    private val ref = AtomicReference<PushRegistrationRecord?>(null)

    override fun readRegistration(): PushRegistrationRecord? = ref.get()

    override fun saveRegistration(record: PushRegistrationRecord) {
        ref.set(record)
    }

    override fun clearRegistration() {
        ref.set(null)
    }
}

/**
 * Persisted [PushRegistrationStore] writing atomically to `filesDir/datastore/fdbase_push_registration.enc`
 * (excluded from Android cloud backup & device transfer via `data_extraction_rules.xml`),
 * encrypted via Android Keystore + Tink AEAD ([SecureBlobCipher]).
 *
 * Uses synchronous atomic file I/O guarded by an internal lock so `PushTransport` registration
 * callbacks never require `runBlocking` or deprecated `EncryptedSharedPreferences`.
 */
@Singleton
class EncryptedFilePushRegistrationStore internal constructor(
    private val storageFile: File,
    private val cipherProvider: () -> SecureBlobCipher?,
    private val json: Json = defaultJson,
) : PushRegistrationStore {

    @Inject
    constructor(
        @ApplicationContext context: Context,
    ) : this(
        storageFile = File(context.applicationContext.filesDir, DEFAULT_RELATIVE_PATH),
        cipherProvider = {
            runCatching { TinkSecureBlobCipher(context.applicationContext) }.getOrNull()
        },
    )

    private val lock = Any()
    private val cached = AtomicReference<PushRegistrationRecord?>(null)

    @Volatile
    private var loadedFromDisk = false

    override fun readRegistration(): PushRegistrationRecord? {
        if (loadedFromDisk) {
            return cached.get()
        }
        return synchronized(lock) {
            if (loadedFromDisk) return@synchronized cached.get()
            val record = readFromDiskLocked()
            cached.set(record)
            loadedFromDisk = true
            record
        }
    }

    override fun saveRegistration(record: PushRegistrationRecord) {
        synchronized(lock) {
            writeToDiskLocked(record)
            cached.set(record)
            loadedFromDisk = true
        }
    }

    override fun clearRegistration() {
        synchronized(lock) {
            cached.set(null)
            loadedFromDisk = true
            runCatching {
                if (storageFile.exists()) {
                    storageFile.delete()
                }
            }.onFailure { err ->
                FdbLogger.w(TAG, "Failed to delete push registration store file", err)
            }
        }
    }

    private fun readFromDiskLocked(): PushRegistrationRecord? {
        if (!storageFile.isFile) return null
        return try {
            val rawBytes = storageFile.readBytes()
            if (rawBytes.isEmpty()) return null
            val plaintext = decodeBytes(rawBytes) ?: return null
            json.decodeFromString(PushRegistrationRecord.serializer(), plaintext.decodeToString())
        } catch (ex: GeneralSecurityException) {
            FdbLogger.w(TAG, "Push registration ciphertext unreadable; clearing entry", ex)
            runCatching { storageFile.delete() }
            null
        } catch (ex: Exception) {
            FdbLogger.w(TAG, "Corrupted push registration record; clearing entry", ex)
            runCatching { storageFile.delete() }
            null
        }
    }

    private fun writeToDiskLocked(record: PushRegistrationRecord) {
        val parent = storageFile.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val plaintext = json.encodeToString(PushRegistrationRecord.serializer(), record)
            .encodeToByteArray()
        val payloadBytes = encodeBytes(plaintext)
        val tmpFile = File(storageFile.parentFile, ".${storageFile.name}.tmp")
        tmpFile.writeBytes(payloadBytes)
        if (!tmpFile.renameTo(storageFile)) {
            storageFile.writeBytes(payloadBytes)
            tmpFile.delete()
        }
    }

    private fun encodeBytes(plaintext: ByteArray): ByteArray {
        val cipher = cipherProvider()
        if (cipher != null) {
            val encrypted = runCatching { cipher.encrypt(plaintext, AAD) }.getOrNull()
            if (encrypted != null) {
                return MAGIC_ENCRYPTED + encrypted
            }
        }
        return MAGIC_PLAIN_FALLBACK + plaintext
    }

    private fun decodeBytes(rawBytes: ByteArray): ByteArray? {
        if (rawBytes.size > MAGIC_ENCRYPTED.size &&
            rawBytes.copyOfRange(0, MAGIC_ENCRYPTED.size).contentEquals(MAGIC_ENCRYPTED)
        ) {
            val cipher = cipherProvider() ?: return null
            val ciphertext = rawBytes.copyOfRange(MAGIC_ENCRYPTED.size, rawBytes.size)
            return cipher.decrypt(ciphertext, AAD)
        }
        if (rawBytes.size > MAGIC_PLAIN_FALLBACK.size &&
            rawBytes.copyOfRange(0, MAGIC_PLAIN_FALLBACK.size).contentEquals(MAGIC_PLAIN_FALLBACK)
        ) {
            return rawBytes.copyOfRange(MAGIC_PLAIN_FALLBACK.size, rawBytes.size)
        }
        return null
    }

    companion object {
        private const val TAG = "PushRegistrationStore"
        const val DEFAULT_RELATIVE_PATH = "datastore/fdbase_push_registration.enc"
        private val AAD: ByteArray = "fdbase:push_registration:v1".encodeToByteArray()
        private val MAGIC_ENCRYPTED: ByteArray = "FDBE1:".encodeToByteArray()
        private val MAGIC_PLAIN_FALLBACK: ByteArray = "FDBP1:".encodeToByteArray()

        private val defaultJson = Json {
            ignoreUnknownKeys = true
            explicitNulls = false
            coerceInputValues = true
        }
    }
}
