package com.fdbase.mobile.core.security

import android.content.Context
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

enum class BiometricCapability {
    AVAILABLE,
    NOT_ENROLLED,
    NO_HARDWARE,
    HARDWARE_UNAVAILABLE,
    UNSUPPORTED,
}

sealed interface BiometricAuthResult {
    data object Succeeded : BiometricAuthResult
    data object Cancelled : BiometricAuthResult

    /**
     * Device has no screen lock / biometric credentials enrolled or no biometric hardware.
     * Callers may explicitly choose whether to degrade gracefully.
     */
    data class NoCredentialsEnrolled(val capability: BiometricCapability) : BiometricAuthResult

    /**
     * Biometric sensor is temporarily busy, unavailable, or undergoing a transient hardware failure.
     * MUST NOT be treated as a silent pass — callers must block or ask the user to retry.
     */
    data class HardwareUnavailable(
        val errorCode: Int = BiometricPrompt.ERROR_HW_UNAVAILABLE,
    ) : BiometricAuthResult

    /**
     * Legacy generic unavailable result retained for source compatibility.
     * [BiometricPromptHelper.authenticate] never returns this for [BiometricCapability.HARDWARE_UNAVAILABLE].
     */
    data class Unavailable(val capability: BiometricCapability) : BiometricAuthResult

    data class Failed(val errorCode: Int) : BiometricAuthResult
}

/**
 * Wrapper around [BiometricManager] (`BIOMETRIC_STRONG or DEVICE_CREDENTIAL`) that strictly
 * separates [BiometricAuthResult.NoCredentialsEnrolled] from non-bypassable hardware/sensor
 * failures ([BiometricAuthResult.HardwareUnavailable] / [BiometricAuthResult.Failed]).
 */
object BiometricPromptHelper {
    val DEFAULT_AUTHENTICATORS: Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        }

    fun checkCapability(
        context: Context,
        authenticators: Int = DEFAULT_AUTHENTICATORS,
    ): BiometricCapability {
        val manager = BiometricManager.from(context)
        return mapBiometricStatus(manager.canAuthenticate(authenticators))
    }

    internal fun mapBiometricStatus(status: Int): BiometricCapability = when (status) {
        BiometricManager.BIOMETRIC_SUCCESS -> BiometricCapability.AVAILABLE
        BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> BiometricCapability.NOT_ENROLLED
        BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE -> BiometricCapability.NO_HARDWARE
        BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE -> BiometricCapability.HARDWARE_UNAVAILABLE
        else -> BiometricCapability.UNSUPPORTED
    }

    /**
     * Maps pre-authentication [BiometricCapability] to a terminal [BiometricAuthResult], or
     * returns `null` when [BiometricCapability.AVAILABLE] and prompting should proceed.
     *
     * Security invariant: [BiometricCapability.HARDWARE_UNAVAILABLE] and [BiometricCapability.UNSUPPORTED]
     * NEVER return [BiometricAuthResult.Unavailable] or [BiometricAuthResult.NoCredentialsEnrolled].
     */
    internal fun mapPreAuthCapability(capability: BiometricCapability): BiometricAuthResult? =
        when (capability) {
            BiometricCapability.AVAILABLE -> null
            BiometricCapability.NOT_ENROLLED,
            BiometricCapability.NO_HARDWARE -> BiometricAuthResult.NoCredentialsEnrolled(capability)
            BiometricCapability.HARDWARE_UNAVAILABLE ->
                BiometricAuthResult.HardwareUnavailable(BiometricPrompt.ERROR_HW_UNAVAILABLE)
            BiometricCapability.UNSUPPORTED ->
                BiometricAuthResult.Failed(BiometricPrompt.ERROR_VENDOR)
        }

    /**
     * Maps runtime [BiometricPrompt] authentication errors cleanly without allowing sensor busy or
     * hardware errors to silently bypass authentication.
     */
    internal fun mapAuthenticationError(
        errorCode: Int,
        capability: BiometricCapability,
    ): BiometricAuthResult = when (errorCode) {
        BiometricPrompt.ERROR_USER_CANCELED,
        BiometricPrompt.ERROR_NEGATIVE_BUTTON,
        BiometricPrompt.ERROR_CANCELED -> BiometricAuthResult.Cancelled

        BiometricPrompt.ERROR_HW_UNAVAILABLE ->
            BiometricAuthResult.HardwareUnavailable(errorCode)

        BiometricPrompt.ERROR_NO_BIOMETRICS,
        BiometricPrompt.ERROR_NO_DEVICE_CREDENTIAL ->
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NOT_ENROLLED)

        BiometricPrompt.ERROR_HW_NOT_PRESENT ->
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NO_HARDWARE)

        else -> {
            if (capability == BiometricCapability.HARDWARE_UNAVAILABLE) {
                BiometricAuthResult.HardwareUnavailable(errorCode)
            } else {
                BiometricAuthResult.Failed(errorCode)
            }
        }
    }

    fun authenticate(
        activity: FragmentActivity,
        title: String,
        subtitle: String? = null,
        authenticators: Int = DEFAULT_AUTHENTICATORS,
        onResult: (BiometricAuthResult) -> Unit,
    ) {
        val capability = checkCapability(activity, authenticators)
        mapPreAuthCapability(capability)?.let { earlyResult ->
            onResult(earlyResult)
            return
        }

        val executor = ContextCompat.getMainExecutor(activity)
        val callback = object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                onResult(BiometricAuthResult.Succeeded)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                val currentCapability = checkCapability(activity, authenticators)
                onResult(mapAuthenticationError(errorCode, currentCapability))
            }
        }

        val promptInfoBuilder = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setAllowedAuthenticators(authenticators)
        if (!subtitle.isNullOrBlank()) {
            promptInfoBuilder.setSubtitle(subtitle)
        }

        BiometricPrompt(activity, executor, callback).authenticate(promptInfoBuilder.build())
    }
}
