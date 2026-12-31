package com.fdbase.mobile.core.security

import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class OidcPkceAndPairUriTest {

    @Test
    fun `matches RFC 7636 Appendix B S256 code challenge test vector`() {
        val coordinator = OidcPkceCoordinator()
        // Official RFC 7636 Appendix B test vector
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        val expectedChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

        assertEquals(expectedChallenge, coordinator.computeS256CodeChallenge(verifier))
    }

    @Test
    fun `creates high-entropy PKCE session, builds desktop login URL, and verifies callback state strictly`() {
        var now = 1_000_000L
        var mono = 5_000L
        val coordinator = OidcPkceCoordinator(
            clockEpochMs = { now },
            monotonicClockMs = { mono },
        )

        val session1 = coordinator.createSession("okta-corp")
        val session2 = coordinator.createSession("okta-corp")

        assertEquals(86, session1.codeVerifier.length) // 64 bytes Base64URL without padding
        assertFalse(session1.codeVerifier.contains("="))
        assertNotEquals(session1.codeVerifier, session2.codeVerifier)
        assertNotEquals(session1.state, session2.state)
        assertEquals(
            coordinator.computeS256CodeChallenge(session1.codeVerifier),
            session1.codeChallenge,
        )
        assertFalse(session1.toString().contains(session1.codeVerifier))
        assertFalse(session1.toString().contains(session1.state))

        val authUrl = coordinator.buildAuthorizationUrl(
            serverOrigin = "https://fdbase.corp.example",
            session = session1,
        )
        assertTrue(authUrl.startsWith("https://fdbase.corp.example/api/v1/auth/oidc/okta-corp/login?"))
        assertTrue(authUrl.contains("client=desktop"), "Expected client=desktop in authUrl: $authUrl")
        assertTrue(authUrl.contains("redirect_uri=fdb%3A%2F%2Fauth-callback"))
        assertTrue(authUrl.contains("code_challenge_method=S256"))
        assertTrue(authUrl.contains("code_challenge=${session1.codeChallenge}"))

        // Valid legacy callback URI with state
        val ok = coordinator.verifyCallback(
            expectedSession = session1,
            callbackUri = "fdb://auth/callback?code=auth_code_42&state=${session1.state}",
        )
        assertEquals(
            OidcCallbackVerification.Verified(
                code = "auth_code_42",
                codeVerifier = session1.codeVerifier,
                providerSlug = "okta-corp",
            ),
            ok,
        )

        // CSRF state mismatch when state is present
        val badState = coordinator.verifyCallback(
            expectedSession = session1,
            callbackUri = "fdb://auth/callback?code=auth_code_42&state=tampered_state",
        )
        assertEquals(OidcCallbackVerification.StateMismatch, badState)

        // Malformed percent-encoding in untrusted callback intent MUST NOT throw uncaught exception
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = session1,
                callbackUri = "fdb://auth/callback?state=%ZZ&code=123",
            ),
        )
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = session1,
                callbackUri = "fdb://auth/callback?state=${session1.state}&code=%GG",
            ),
        )

        // Provider error with RFC 3986 %20 decoding
        val providerErr = coordinator.verifyCallback(
            expectedSession = session1,
            callbackUri = "fdb://auth-callback?error=access_denied&error_description=User%20cancelled&state=${session1.state}",
        )
        assertEquals(
            OidcCallbackVerification.ProviderError("access_denied", "User cancelled"),
            providerErr,
        )

        // Session expired via wall clock
        now += OidcPkceCoordinator.DEFAULT_MAX_SESSION_AGE_MS + 1L
        val expired = coordinator.verifyCallback(
            expectedSession = session1,
            callbackUri = "fdb://auth-callback?code=auth_code_42&state=${session1.state}",
        )
        assertEquals(OidcCallbackVerification.SessionExpired, expired)
    }

    @Test
    fun `upstream desktop callback without state verifies origin binding, preserves plus sign, and enforces monotonic TTL`() {
        var wall = 2_000_000L
        var mono = 10_000L
        val coordinator = OidcPkceCoordinator(
            clockEpochMs = { wall },
            monotonicClockMs = { mono },
        )

        val session = coordinator.createSession(
            providerSlug = "azure-ad",
            serverOrigin = "https://workspace.corp.example:443",
        )
        assertEquals("https://workspace.corp.example", session.serverOrigin)

        // Upstream fdbased emits fdb://auth-callback?origin=...&code=... without `state`.
        // RFC 3986 percent-decoding MUST preserve literal `+` in code!
        val verified = coordinator.verifyCallback(
            expectedSession = session,
            callbackUri = "fdb://auth-callback?origin=https%3A%2F%2Fworkspace.corp.example&code=tok+part1%2Bpart2",
        )
        assertEquals(
            OidcCallbackVerification.Verified(
                code = "tok+part1+part2",
                codeVerifier = session.codeVerifier,
                providerSlug = "azure-ad",
            ),
            verified,
        )

        // Mismatched origin MUST be rejected even when state is omitted
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = session,
                callbackUri = "fdb://auth-callback?origin=https%3A%2F%2Fevil.example&code=tok123",
            ),
        )

        // Missing origin when session is bound to serverOrigin and state is omitted MUST be rejected
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = session,
                callbackUri = "fdb://auth-callback?code=tok123",
            ),
        )

        // Wrong callback URI host MUST be rejected
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = session,
                callbackUri = "fdb://pair?origin=https%3A%2F%2Fworkspace.corp.example&code=tok123",
            ),
        )

        // Wall-clock rollback attack MUST NOT bypass monotonic expiration
        wall -= 60_000L
        mono += OidcPkceCoordinator.DEFAULT_MAX_SESSION_AGE_MS + 1L
        assertEquals(
            OidcCallbackVerification.SessionExpired,
            coordinator.verifyCallback(
                expectedSession = session,
                callbackUri = "fdb://auth-callback?origin=https%3A%2F%2Fworkspace.corp.example&code=tok123",
            ),
        )
    }

    @Test
    fun `verifyCallback fails closed when both state and expectedOrigin are missing and rejects loopback HTTP by default`() {
        val coordinator = OidcPkceCoordinator(
            clockEpochMs = { 1_700_000_000_000L },
            monotonicClockMs = { 5_000L },
        )

        // Session without serverOrigin + callback without state -> MUST reject fail-closed
        val unboundSession = coordinator.createSession(providerSlug = "okta-corp")
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = unboundSession,
                callbackUri = "fdb://auth-callback?code=stolen_code",
            ),
        )

        // Loopback HTTP origin rejected by default (allowDebugLoopbackHttp = false)
        val loopbackOrigin = "http" + "://127.0.0.1:18080"
        val loopbackSession = coordinator.createSession(
            providerSlug = "dev-oidc",
            serverOrigin = loopbackOrigin,
            allowDebugLoopbackHttp = true,
        )
        assertEquals(
            OidcCallbackVerification.StateMismatch,
            coordinator.verifyCallback(
                expectedSession = loopbackSession,
                callbackUri = "fdb://auth-callback?origin=http%3A%2F%2F127.0.0.1%3A18080&code=dev_code",
            ),
        )
        // Explicit allowDebugLoopbackHttp = true succeeds for loopback
        assertEquals(
            OidcCallbackVerification.Verified(
                code = "dev_code",
                codeVerifier = loopbackSession.codeVerifier,
                providerSlug = "dev-oidc",
            ),
            coordinator.verifyCallback(
                expectedSession = loopbackSession,
                callbackUri = "fdb://auth-callback?origin=http%3A%2F%2F127.0.0.1%3A18080&code=dev_code",
                allowDebugLoopbackHttp = true,
            ),
        )
    }

    @Test
    fun `OidcPkceSession serializes and deserializes losslessly for process-death recovery`() {
        val coordinator = OidcPkceCoordinator(
            clockEpochMs = { 1_700_000_000_000L },
            monotonicClockMs = { 42_000L },
        )
        val session = coordinator.createSession(
            providerSlug = "corp-oidc",
            serverOrigin = "https://team.example.com:8443",
        )
        val raw = coordinator.serializeSession(session)
        val restored = coordinator.deserializeSession(raw)
        assertNotNull(restored)
        assertEquals(session, restored)
    }

    @Test
    fun `PairCodeUriValidator accepts valid HTTPS and debug loopback URIs and rejects hostile inputs`() {
        val validHttps = PairCodeUriValidator.validate(
            "fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example%3A443&code=PAIR_abc-123",
        )
        assertEquals(
            PairUriValidationResult.Valid(
                ParsedPairUri(origin = "https://fdbase.corp.example", code = "PAIR_abc-123"),
            ),
            validHttps,
        )
        assertFalse((validHttps as PairUriValidationResult.Valid).parsed.toString().contains("PAIR_abc-123"))

        // Custom HTTPS port preserved
        val validPort = PairCodeUriValidator.validate(
            "fdb://pair?origin=https%3A%2F%2Flan.fdbase.local%3A8443&code=PAIR_port_99",
        )
        assertEquals(
            PairUriValidationResult.Valid(
                ParsedPairUri(origin = "https://lan.fdbase.local:8443", code = "PAIR_port_99"),
            ),
            validPort,
        )

        // Cleartext HTTP rejected by default
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME),
            PairCodeUriValidator.validate(
                "fdb://pair?origin=http%3A%2F%2F127.0.0.1%3A18080&code=PAIR_local_01",
                allowDebugLoopbackHttp = false,
            ),
        )

        // Cleartext HTTP allowed for loopback when debug flag enabled
        assertEquals(
            PairUriValidationResult.Valid(
                ParsedPairUri(origin = "http://10.0.2.2:18080", code = "PAIR_local_02"),
            ),
            PairCodeUriValidator.validate(
                "fdb://pair?origin=http%3A%2F%2F10.0.2.2%3A18080&code=PAIR_local_02",
                allowDebugLoopbackHttp = true,
            ),
        )

        // Non-loopback HTTP STILL rejected even in debug mode
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME),
            PairCodeUriValidator.validate(
                "fdb://pair?origin=http%3A%2F%2Fevil.example.com&code=PAIR_evil_01",
                allowDebugLoopbackHttp = true,
            ),
        )

        // Reject javascript:, data:, userinfo injection, and path traversal
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.UNSUPPORTED_SCHEME),
            PairCodeUriValidator.validate("javascript:alert(1)"),
        )
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME),
            PairCodeUriValidator.validate("fdb://pair?origin=javascript%3Aalert(1)&code=PAIR_123456"),
        )
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME),
            PairCodeUriValidator.validate("fdb://pair?origin=data%3Atext%2Fhtml%2C%3Cscript%3E&code=PAIR_123456"),
        )
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.USERINFO_NOT_ALLOWED),
            PairCodeUriValidator.validate(
                "fdb://pair?origin=https%3A%2F%2Fattacker%3Apass%40fdbase.corp.example&code=PAIR_123456",
            ),
        )
        assertEquals(
            PairUriValidationResult.Invalid(PairUriRejectionReason.ORIGIN_HAS_PATH_OR_QUERY),
            PairCodeUriValidator.validate(
                "fdb://pair?origin=https%3A%2F%2Ffdbase.corp.example%2F..%2Fadmin&code=PAIR_123456",
            ),
        )
    }

    @Test
    fun `BiometricPromptHelper distinguishes NoCredentialsEnrolled from non-bypassable HardwareUnavailable`() {
        assertEquals(
            BiometricCapability.AVAILABLE,
            BiometricPromptHelper.mapBiometricStatus(BiometricManager.BIOMETRIC_SUCCESS),
        )
        assertEquals(
            BiometricCapability.NOT_ENROLLED,
            BiometricPromptHelper.mapBiometricStatus(BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED),
        )
        assertEquals(
            BiometricCapability.NO_HARDWARE,
            BiometricPromptHelper.mapBiometricStatus(BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE),
        )
        assertEquals(
            BiometricCapability.HARDWARE_UNAVAILABLE,
            BiometricPromptHelper.mapBiometricStatus(BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE),
        )
        assertEquals(
            BiometricCapability.UNSUPPORTED,
            BiometricPromptHelper.mapBiometricStatus(BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED),
        )

        // Pre-auth mapping: HARDWARE_UNAVAILABLE MUST NOT return Unavailable or NoCredentialsEnrolled
        assertEquals(null, BiometricPromptHelper.mapPreAuthCapability(BiometricCapability.AVAILABLE))
        assertEquals(
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NOT_ENROLLED),
            BiometricPromptHelper.mapPreAuthCapability(BiometricCapability.NOT_ENROLLED),
        )
        assertEquals(
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NO_HARDWARE),
            BiometricPromptHelper.mapPreAuthCapability(BiometricCapability.NO_HARDWARE),
        )
        assertEquals(
            BiometricAuthResult.HardwareUnavailable(BiometricPrompt.ERROR_HW_UNAVAILABLE),
            BiometricPromptHelper.mapPreAuthCapability(BiometricCapability.HARDWARE_UNAVAILABLE),
        )
        assertTrue(
            BiometricPromptHelper.mapPreAuthCapability(BiometricCapability.UNSUPPORTED) is BiometricAuthResult.Failed,
        )

        // Runtime prompt callback mapping
        assertEquals(
            BiometricAuthResult.HardwareUnavailable(BiometricPrompt.ERROR_HW_UNAVAILABLE),
            BiometricPromptHelper.mapAuthenticationError(
                BiometricPrompt.ERROR_HW_UNAVAILABLE,
                BiometricCapability.HARDWARE_UNAVAILABLE,
            ),
        )
        assertEquals(
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NOT_ENROLLED),
            BiometricPromptHelper.mapAuthenticationError(
                BiometricPrompt.ERROR_NO_BIOMETRICS,
                BiometricCapability.NOT_ENROLLED,
            ),
        )
        assertEquals(
            BiometricAuthResult.NoCredentialsEnrolled(BiometricCapability.NO_HARDWARE),
            BiometricPromptHelper.mapAuthenticationError(
                BiometricPrompt.ERROR_HW_NOT_PRESENT,
                BiometricCapability.NO_HARDWARE,
            ),
        )
        assertEquals(
            BiometricAuthResult.Cancelled,
            BiometricPromptHelper.mapAuthenticationError(
                BiometricPrompt.ERROR_USER_CANCELED,
                BiometricCapability.AVAILABLE,
            ),
        )
        assertEquals(
            BiometricAuthResult.Failed(BiometricPrompt.ERROR_LOCKOUT),
            BiometricPromptHelper.mapAuthenticationError(
                BiometricPrompt.ERROR_LOCKOUT,
                BiometricCapability.AVAILABLE,
            ),
        )
    }
}
