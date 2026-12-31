# ADR-0002: Keychain Trust/Session Slot Split, Real Private-CA `SecTrust` Anchoring & Fail-Closed Biometrics

- **Status**: Accepted (Landed in Wave 1 · PR #21)
- **Date**: 2026-12-26
- **Scope**: `Sources/FDBSecurity` (`KeychainStore.swift`, `SPKIPinningDelegate.swift`, `BiometricAuthHelper.swift`, `OIDCAuthenticator.swift`, `PairCodeURIValidator.swift`, `SafeLogger.swift`)

---

## 1. Context

FDBase iOS connects to both public HTTPS instances and self-hosted enterprise LAN servers using self-signed leaf certificates or private corporate Certificate Authorities (CAs). Three security hazards emerged when evaluating naive Keychain and TLS pinning implementations:

1. **TOFU Trust Downgrade on Logout or Corrupt Session**: Storing short-lived auth tokens (`bearerToken`, `sessionCookie`, `sessionID`) and long-lived server TLS SPKI pins in a single Keychain item meant that logging out, revoking a session (`auth_revoked`), or purging a corrupted session payload inadvertently wiped the server's pinned SPKI anchors—silently resetting Trust-On-First-Use (TOFU) protection on the next login.
2. **Incomplete Custom SPKI Verification**: Comparing raw public-key SHA-256 hashes alone without enforcing X.509 validity windows, Subject Alternative Name (SAN) hostname binding, or cryptographic chain signatures leaves private-CA deployments vulnerable to hostname substitution or forged intermediate chains. Furthermore, IPv6 literal hosts (`[::1]`, `[fd00::1]`) and non-default ports require canonical `(host, port)` indexing so pins cannot collide or bypass lookup.
3. **Fail-Open Biometric Checks**: Treating `LAContext` evaluation errors (e.g., cancelled prompt, lockout, unavailable biometry, or policy misconfiguration) leniently risks bypassing local App Lock or HITL approval re-authentication.

---

## 2. Decision

Harden `FDBSecurity` with physical Keychain slot separation, full Apple `SecTrust` cryptographic evaluation for leaf and private-CA pins, and fail-closed biometric gating:

1. **Physical Keychain Slot Separation (`fdbase.session.<id>` vs `fdbase.trust.<id>`)**:
   - **`fdbase.session.<serverID>`**: Stores exclusively short-lived authentication credentials (`bearerToken`, `sessionCookie`, `refreshHint`, `sessionID`, `tokenExpiresAt`). Cleared immediately on logout, `auth_revoked`, or corrupted-payload recovery.
   - **`fdbase.trust.<serverID>`**: Stores exclusively long-lived TLS SPKI trust anchors (`spkiPins`), completely decoupled from session lifecycle. Preserved across `KeychainStore.clearServer(_:)`, transient session expiry (`FDBAppShellRouter.handleSessionExpired`), and session corruption recovery; evicted **only** when the user explicitly signs out/removes the workspace (`FDBAppShellRouter.handleLoggedOut`, which calls `AppContainer.evictSPKIPins(for:)` → `spkiPinningDelegate.clearPins(for:)`) or resets trust via `KeychainStore.clearTrustPins(for:)` / `KeychainStore.deleteServerCompletely(_:)`.
   - Both slots enforce `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (never synced via iCloud Keychain) and transparently migrate legacy combined Keychain entries on read.
2. **Real `SecTrust` Evaluation, Private-CA Anchoring & Canonical `(host, port)` Indexing**:
   - `SPKIPinningDelegate` indexes pins by canonicalized `(host, port)` with RFC 3986 IPv6 bracket normalization (`[addr]`) and maintains a bounded FIFO TLS error queue for accurate `HumanError` reporting.
   - **Leaf Pin Match (`chain[0]`)**: Verifies certificate validity window AND attaches `SecPolicyCreateSSL(true, host)` to enforce RFC 6125 SAN hostname matching before accepting.
   - **Private-CA / Intermediate Pin Match (`chain[1...]`)**: Anchors the pinned CA certificate(s) via `SecTrustSetAnchorCertificates` + `SecTrustSetAnchorCertificatesOnly(_, true)` combined with `SecPolicyCreateSSL(true, host)`, then calls `SecTrustEvaluateWithError` so Apple's Security framework verifies full cryptographic chain signatures, validity periods, and leaf SAN binding—never trusting an unverified hash match alone.
   - Leaf/chain X.509 metadata extraction uses allocation-free UTC/BMPString parsing without external ASN.1 libraries.
3. **Fail-Closed `BiometricAuthHelper` & Single-Flight `OIDCAuthenticator`**:
   - `BiometricAuthHelper` enforces strict fail-closed semantics: any missing biometry, user cancellation, lockout, or unexpected `LAError` returns a denied outcome and never silently grants access.
   - `OIDCAuthenticator` serializes interactive `ASWebAuthenticationSession` PKCE (`S256`) flows as single-flight with strict `redirectURI` validation, preventing concurrent login races or open-redirect hijacking.

---

## 3. Alternatives Considered

| Option | Verdict | Rationale |
| :--- | :---: | :--- |
| **Single Keychain JSON blob per `serverID`** | Rejected | Forces logout/revocation/corruption paths to either rewrite trust pins (risking partial loss) or wipe them (downgrading TOFU protection). |
| **Hash-only SPKI comparison bypassing `SecTrustEvaluateWithError`** | Rejected | Skips leaf SAN hostname checks and full signature chain verification for private-CA pins. |
| **Allowing `NSAllowsArbitraryLoads` or `TrustAllCerts` for LAN** | Rejected | Violates ATS and exposes credentials to trivial active MITM on corporate or public Wi-Fi. |

---

## 4. Consequences

- **Positive**:
  - `KeychainStore.clearServer(_:)`, transient session expiry / remote session revocation (`GET /api/v1/auth/events` → `FDBAppShellRouter.handleSessionExpired`), and corrupted session recovery never weaken TLS pinning for a paired server.
  - Private-CA enterprise deployments get true Apple `SecTrust` signature + SAN verification without disabling ATS or requiring MDM root profile installation for initial pairing.
  - IPv6 literals and custom ports resolve deterministically without pin collisions.
- **Trade-offs**:
  - Explicit full workspace sign-out/removal (`FDBAppShellRouter.handleLoggedOut`) requires wiping the session slot (`KeychainStore.clearServer(_:)`) and explicitly evicting trust pins via `AppContainer.evictSPKIPins(for:)` (calling `spkiPinningDelegate.clearPins(for:)`) or `KeychainStore.clearTrustPins(for:)` / `KeychainStore.deleteServerCompletely(_:)` in `Sources/FDBSecurity/KeychainStore.swift` & `Sources/FDBAppShell/AppContainer.swift`; covered by contract and E2E tests in `Tests/FDBSecurityTests/KeychainStoreTests.swift`, `SPKIPinningTests.swift`, `SafeLoggerAndBiometricTests.swift`, and `Tests/FDBAppShellTests/OIDCAndSPKIEndToEndTests.swift`.
