package com.fdbase.mobile.core.security

import android.content.Context
import java.io.File

/**
 * Lightweight AEAD encryption bridge so modules outside `:core:security` can persist
 * small encrypted state blobs using Android Keystore + Google Tink without depending
 * directly on Tink artifacts.
 */
interface SecureBlobCipher {
    fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray
    fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray
}

/**
 * Production [SecureBlobCipher] backed by [AndroidKeystoreAeadProvider] (`AES256_GCM`).
 */
class TinkSecureBlobCipher(
    private val aeadProvider: AeadProvider,
) : SecureBlobCipher {

    constructor(
        context: Context,
        keysetName: String = DEFAULT_KEYSET_NAME,
        prefFileName: String = DEFAULT_PREF_FILE_NAME,
        masterKeyUri: String = AndroidKeystoreAeadProvider.DEFAULT_MASTER_KEY_URI,
        vaultDirectory: File = File(context.applicationContext.filesDir, "datastore/fdbase_push"),
    ) : this(
        aeadProvider = AndroidKeystoreAeadProvider(
            context = context,
            keysetName = keysetName,
            prefFileName = prefFileName,
            masterKeyUri = masterKeyUri,
            vaultDirectory = vaultDirectory,
        ),
    )

    override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
        aeadProvider.getAead().encrypt(plaintext, associatedData)

    override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
        aeadProvider.getAead().decrypt(ciphertext, associatedData)

    companion object {
        const val DEFAULT_KEYSET_NAME = "fdbase_push_keyset"
        const val DEFAULT_PREF_FILE_NAME = "fdbase_push_keyset_prefs"
    }
}
