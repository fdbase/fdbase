package com.fdbase.mobile.feature.settings

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.security.BiometricPreferenceStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import java.io.File
import java.io.IOException

/**
 * Persists non-sensitive UI appearance preferences (Light / Dark / System).
 * Strictly NEVER stores credentials or tokens (those live exclusively in `:core:security`).
 */
interface ThemePreferenceStore {
    val themeMode: Flow<ThemeMode>
    suspend fun setThemeMode(mode: ThemeMode)
    fun readCachedThemeModeSync(): ThemeMode = ThemeMode.SYSTEM
}

class DataStoreThemePreferenceStore(
    private val dataStore: DataStore<Preferences>,
    private val syncThemeCacheFile: File? = null,
) : ThemePreferenceStore, BiometricPreferenceStore {

    constructor(
        context: Context,
        scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    ) : this(
        dataStore = PreferenceDataStoreFactory.create(
            scope = scope,
            produceFile = { File(context.applicationContext.filesDir, PREFS_SUBPATH) },
        ),
        syncThemeCacheFile = File(context.applicationContext.filesDir, SYNC_THEME_CACHE_FILE),
    )

    override val themeMode: Flow<ThemeMode> = dataStore.data
        .catch { ex ->
            if (ex is IOException) {
                emit(androidx.datastore.preferences.core.emptyPreferences())
            } else {
                throw ex
            }
        }
        .map { prefs ->
            parseThemeMode(prefs[KEY_THEME_MODE])
        }

    override val requireBiometricConfirmation: Flow<Boolean> = dataStore.data
        .catch { ex ->
            if (ex is IOException) {
                emit(androidx.datastore.preferences.core.emptyPreferences())
            } else {
                throw ex
            }
        }
        .map { prefs ->
            prefs[KEY_REQUIRE_BIOMETRIC] ?: false
        }

    override suspend fun setThemeMode(mode: ThemeMode) {
        val wireValue = wireValueOf(mode)
        writeSyncThemeCache(wireValue)
        dataStore.edit { prefs ->
            prefs[KEY_THEME_MODE] = wireValue
        }
    }

    override suspend fun setRequireBiometricConfirmation(enabled: Boolean) {
        dataStore.edit { prefs ->
            prefs[KEY_REQUIRE_BIOMETRIC] = enabled
        }
    }

    override fun readCachedThemeModeSync(): ThemeMode {
        val file = syncThemeCacheFile ?: return ThemeMode.SYSTEM
        val raw = runCatching {
            if (file.isFile) file.readText(Charsets.UTF_8).trim() else null
        }.getOrNull()
        return parseThemeMode(raw)
    }

    private fun writeSyncThemeCache(wireValue: String) {
        val file = syncThemeCacheFile ?: return
        runCatching {
            file.parentFile?.mkdirs()
            val tmp = File(file.parentFile, ".${file.name}.tmp")
            tmp.writeText(wireValue, Charsets.UTF_8)
            if (!tmp.renameTo(file)) {
                file.writeText(wireValue, Charsets.UTF_8)
                tmp.delete()
            }
        }
    }

    companion object {
        private const val PREFS_SUBPATH = "datastore/fdbase_ui_prefs.preferences_pb"
        private const val SYNC_THEME_CACHE_FILE = "ui_theme_mode.cache"
        private val KEY_THEME_MODE = stringPreferencesKey("theme_mode")
        private val KEY_REQUIRE_BIOMETRIC = booleanPreferencesKey("require_biometric_confirmation")

        internal fun wireValueOf(mode: ThemeMode): String = when (mode) {
            ThemeMode.SYSTEM -> "system"
            ThemeMode.LIGHT -> "light"
            ThemeMode.DARK -> "dark"
        }

        internal fun parseThemeMode(raw: String?): ThemeMode = when (raw?.trim()?.lowercase()) {
            "light" -> ThemeMode.LIGHT
            "dark" -> ThemeMode.DARK
            else -> ThemeMode.SYSTEM
        }
    }
}
