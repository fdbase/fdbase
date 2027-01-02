import FDBCore
import FDBSecurity
import Foundation
import Testing

@Suite("OIDC PKCE & PairCodeURIValidator")
struct OIDCAndPairURITests {
    @Test("RFC 7636 Appendix B S256 PKCE test vector matches exactly")
    func rfc7636AppendixBTestVector() throws {
        let coordinator = OIDCPKCECoordinator()
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        let challenge = try coordinator.computeS256CodeChallenge(codeVerifier: verifier)
        #expect(challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    @Test("OIDC PKCE session generates high-entropy values and strictly verifies callback scheme/host/path & state")
    func oidcSessionAndCallbackVerification() throws {
        let coordinator = OIDCPKCECoordinator()
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)
        let session = try coordinator.createSession(providerSlug: "okta-corp", now: t0)

        #expect((43...128).contains(session.codeVerifier.count))
        #expect(!session.codeVerifier.contains("="))
        #expect(!session.codeVerifier.contains("+"))
        #expect(!session.codeVerifier.contains("/"))
        #expect(session.codeChallengeMethod == "S256")
        #expect(try coordinator.computeS256CodeChallenge(codeVerifier: session.codeVerifier) == session.codeChallenge)
        #expect(!session.description.contains(session.codeVerifier))
        #expect(!session.description.contains(session.state))

        let authURL = try coordinator.buildAuthorizationURL(
            baseURL: "https://fdbase.corp.example:8443",
            redirectURI: "fdb://auth/callback",
            session: session
        )
        #expect(authURL.absoluteString.hasPrefix("https://fdbase.corp.example:8443/api/v1/auth/oidc/okta-corp/start?"))
        #expect(authURL.absoluteString.contains("code_challenge_method=S256"))

        // Valid callback matching fdb://auth/callback
        let validCallback = "fdb://auth/callback?code=auth_code_999&state=\(session.state)"
        let verified = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: validCallback,
            now: t0.addingTimeInterval(30)
        )
        #expect(
            verified == .verified(
                OIDCAuthResult(code: "auth_code_999", state: session.state, codeVerifier: session.codeVerifier)
            )
        )

        // Wrong callback scheme / host / path / userinfo MUST be rejected as malformedCallback
        for invalidTarget in [
            "evil://auth/callback?code=auth_code_999&state=\(session.state)",
            "fdb://evil/callback?code=auth_code_999&state=\(session.state)",
            "fdb://auth/wrong-path?code=auth_code_999&state=\(session.state)",
            "fdb://attacker@auth/callback?code=auth_code_999&state=\(session.state)",
        ] {
            let res = coordinator.verifyCallback(
                expectedSession: session,
                callbackURL: invalidTarget,
                now: t0.addingTimeInterval(30)
            )
            #expect(res == .malformedCallback, "Expected \(invalidTarget) to fail target validation")
        }

        // Wrong state rejected
        let wrongState = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: "fdb://auth/callback?code=auth_code_999&state=forged_state",
            now: t0.addingTimeInterval(30)
        )
        #expect(wrongState == .stateMismatch)

        // Malformed percent-encoding (%ZZ) rejected
        let malformed = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: "fdb://auth/callback?code=abc%ZZ&state=\(session.state)",
            now: t0.addingTimeInterval(30)
        )
        #expect(malformed == .malformedCallback)

        // Expired session rejected
        let expired = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: validCallback,
            now: t0.addingTimeInterval(601)
        )
        #expect(expired == .sessionExpired)

        // Provider error surfaced cleanly
        let providerErr = coordinator.verifyCallback(
            expectedSession: session,
            callbackURL: "fdb://auth/callback?error=access_denied&error_description=User%20cancelled&state=\(session.state)",
            now: t0.addingTimeInterval(10)
        )
        #expect(providerErr == .providerError(error: "access_denied", description: "User cancelled"))
    }

    @Test("OIDCAuthenticator enforces single-flight concurrency guard and allows sequential retries")
    func oidcAuthenticatorSingleFlightAndEndToEnd() async throws {
        let authenticator = OIDCAuthenticator { authURL, scheme in
            #expect(scheme == "fdb")
            try await Task.sleep(nanoseconds: 40_000_000)
            let components = URLComponents(url: authURL, resolvingAgainstBaseURL: false)
            let state = components?.queryItems?.first(where: { $0.name == "state" })?.value ?? ""
            return try #require(URL(string: "fdb://auth/callback?code=exch_code_123&state=\(state)"))
        }

        async let firstCall = authenticator.authenticate(
            baseURL: "https://fdbase.corp.example",
            providerSlug: "azure-ad",
            callbackScheme: "fdb"
        )
        try await Task.sleep(nanoseconds: 10_000_000)
        #expect(authenticator.isAuthenticationInFlight == true)

        // Concurrent overlapping launch MUST fail closed immediately instead of stacking sheets
        await #expect(throws: OIDCAuthenticatorError.sessionFailed("oidc_session_already_in_progress")) {
            _ = try await authenticator.authenticate(
                baseURL: "https://fdbase.corp.example",
                providerSlug: "azure-ad",
                callbackScheme: "fdb"
            )
        }

        let firstResult = try await firstCall
        #expect(firstResult.code == "exch_code_123")
        #expect(!firstResult.codeVerifier.isEmpty)
        #expect(authenticator.isAuthenticationInFlight == false)

        // Sequential retry after completion succeeds cleanly
        let secondResult = try await authenticator.authenticate(
            baseURL: "https://fdbase.corp.example",
            providerSlug: "azure-ad",
            callbackScheme: "fdb"
        )
        #expect(secondResult.code == "exch_code_123")
    }

    @Test("PairCodeURIValidator & OIDC handle IPv6 loopback and private-LAN literals without double brackets")
    func ipv6OriginNormalizationWithoutDoubleBrackets() throws {
        // 1. HTTPS private-LAN IPv6 with custom port
        let lanIPv6 = PairCodeURIValidator.validateOrigin("https://[fd00:1234::1]:8443")
        #expect(lanIPv6 == .valid("https://[fd00:1234::1]:8443"))

        // 2. HTTPS IPv6 default port 443 strips redundant :443 while keeping single brackets
        let httpsDefaultIPv6 = PairCodeURIValidator.validateOrigin("https://[::1]:443")
        #expect(httpsDefaultIPv6 == .valid("https://[::1]"))

        // 3. HTTP loopback IPv6 permitted ONLY when allowDebugLoopbackHTTP == true
        #expect(PairCodeURIValidator.validateOrigin("http://[::1]:8080", allowDebugLoopbackHTTP: false) == .invalid(.insecureOriginScheme))
        #expect(PairCodeURIValidator.validateOrigin("http://[::1]:8080", allowDebugLoopbackHTTP: true) == .valid("http://[::1]:8080"))

        // 4. Full fdb://pair URI with percent-encoded IPv6 origin
        let pairURI = "fdb://pair?origin=https%3A%2F%2F%5Bfd00%3A%3A42%5D%3A8443&code=IPV6_PAIR_99"
        let parsedPair = PairCodeURIValidator.validate(pairURI)
        #expect(parsedPair == .valid(ParsedPairURI(origin: "https://[fd00::42]:8443", code: "IPV6_PAIR_99")))

        // 5. OIDC buildAuthorizationURL produces valid single-bracket IPv6 URL
        let coordinator = OIDCPKCECoordinator()
        let session = try coordinator.createSession(providerSlug: "keycloak")
        let authURL = try coordinator.buildAuthorizationURL(
            baseURL: "http://[::1]:8080",
            redirectURI: "fdb://auth/callback",
            session: session,
            allowDebugLoopbackHTTP: true
        )
        #expect(authURL.absoluteString.hasPrefix("http://[::1]:8080/api/v1/auth/oidc/keycloak/start?"))
        #expect(!authURL.absoluteString.contains("[["))
    }

    @Test("PairCodeURIValidator accepts valid HTTPS pair URIs and blocks injection vectors")
    func pairCodeURIValidatorSecurity() throws {
        let validSPKI = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let encodedOrigin = "https%3A%2F%2Ffdbase.corp.example%3A443"
        let encodedSPKI = try #require(validSPKI.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed))
        let valid = PairCodeURIValidator.validate("fdb://pair?origin=\(encodedOrigin)&code=PAIR_CODE_98765&spki=\(encodedSPKI)")
        #expect(
            valid == .valid(
                ParsedPairURI(
                    origin: "https://fdbase.corp.example",
                    code: "PAIR_CODE_98765",
                    spkiPin: validSPKI
                )
            )
        )

        #expect(PairCodeURIValidator.validate("javascript:alert(1)") == .invalid(.unsupportedScheme))
        #expect(PairCodeURIValidator.validate("data:text/html,<h1>hi</h1>") == .invalid(.unsupportedScheme))
        #expect(
            PairCodeURIValidator.validate("fdb://pair?origin=http%3A%2F%2Fpublic.example.com&code=PAIR_CODE_98765")
                == .invalid(.insecureOriginScheme)
        )
        #expect(
            PairCodeURIValidator.validate("fdb://pair?origin=https%3A%2F%2Fevil%40good.example.com&code=PAIR_CODE_98765")
                == .invalid(.userinfoNotAllowed)
        )
        #expect(
            PairCodeURIValidator.validate("fdb://pair?origin=https%3A%2F%2Fgood.example.com%2Fadmin&code=PAIR_CODE_98765")
                == .invalid(.originHasPathOrQuery)
        )
        #expect(
            PairCodeURIValidator.validate("fdb://pair?origin=https%3A%2F%2Fgood.example.com&code=bad%ZZcode")
                == .invalid(.malformedURI)
        )
        #expect(
            PairCodeURIValidator.validate("fdb://pair?origin=https%3A%2F%2Fgood.example.com&code=123")
                == .invalid(.invalidCodeFormat)
        )

        let loopbackURI = "fdb://pair?origin=http%3A%2F%2F127.0.0.1%3A8080&code=DEV_PAIR_12345"
        #expect(PairCodeURIValidator.validate(loopbackURI, allowDebugLoopbackHTTP: false) == .invalid(.insecureOriginScheme))
        #expect(
            PairCodeURIValidator.validate(loopbackURI, allowDebugLoopbackHTTP: true)
                == .valid(ParsedPairURI(origin: "http://127.0.0.1:8080", code: "DEV_PAIR_12345"))
        )
    }

    @Test("PairCodeURIValidator classifies 4-tier routes and strips container bridges")
    func pairCodeURIValidatorRouteClassificationAndBridgeFiltering() throws {
        #expect(PairCodeURIValidator.isContainerBridgeHost("172.17.0.1") == true)
        #expect(PairCodeURIValidator.isContainerBridgeHost("192.168.64.2") == true)
        #expect(PairCodeURIValidator.isContainerBridgeHost("169.254.10.20") == true)
        #expect(PairCodeURIValidator.isContainerBridgeHost("192.168.1.42") == false)
        #expect(PairCodeURIValidator.isTailscaleHost("100.88.12.3") == true)
        #expect(PairCodeURIValidator.isTailscaleHost("mac-studio.tail1234.ts.net") == true)
        #expect(PairCodeURIValidator.classifyRouteKind(origin: "https://100.88.12.3:8443") == .tailscale)
        #expect(PairCodeURIValidator.classifyRouteKind(origin: "https://192.168.1.42:8443") == .lan)
        #expect(PairCodeURIValidator.classifyRouteKind(origin: "https://fdbase.example.com") == .directWss)
        #expect(PairCodeURIValidator.classifyRouteKind(origin: "wss://relay.fdbase.com", isRelay: true) == .relay)

        let bridgeRes = PairCodeURIValidator.validateDirectRouteOrigin("https://172.17.0.1:8443")
        #expect(bridgeRes == .invalid(.invalidOriginHost))

        let uri = "fdb://pair?origin=https%3A%2F%2Ffdbase.example.com&lan=https%3A%2F%2F192.168.1.42%3A8443&tailscale=https%3A%2F%2F100.88.12.3%3A8443&code=MULTI_ROUTE_99"
        let parsed = PairCodeURIValidator.validate(uri)
        #expect(
            parsed == .valid(
                ParsedPairURI(
                    origin: "https://fdbase.example.com",
                    code: "MULTI_ROUTE_99",
                    spkiPin: nil,
                    lanOrigin: "https://192.168.1.42:8443",
                    tailscaleOrigin: "https://100.88.12.3:8443"
                )
            )
        )
    }

    @Test("PairCodeURIValidator v2 supports pinned sk E2EE ws://, blocks cleartext http://, extracts confirmation metadata & verifies Info.plist")
    func pairCodeURIValidatorV2AndInfoPlist() throws {
        let skB64URL = RemoteSigningKeyPair().publicKeyBase64URL
        let encodedURLs = try #require("ws://192.168.1.42:8443,wss://100.88.12.3:8443,ws://172.17.0.1:8443,wss://home.fdbase.example".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed))
        let result = PairCodeURIValidator.validate("fdb://pair?v=2&id=host_studio_01&sk=\(skB64URL)&code=PAIR_V2_987654&urls=\(encodedURLs)&relay=wss%3A%2F%2Frelay.fdbase.com%3A443")
        guard case let .valid(parsed) = result else { Issue.record("Expected valid v2 URI, got \(result)"); return }

        #expect(parsed.protocolVersion == 2 && parsed.hostID == "host_studio_01" && parsed.hostSigningPublicKey == skB64URL)
        #expect(parsed.tailscaleOrigin == "wss://100.88.12.3:8443" && parsed.lanOrigin == "ws://192.168.1.42:8443" && parsed.relayOrigin == "wss://relay.fdbase.com")
        #expect(parsed.directOrigins == ["wss://100.88.12.3:8443", "ws://192.168.1.42:8443", "wss://home.fdbase.example"])
        #expect(parsed.candidateOrigins.map(\.kind) == [.tailscale, .lan, .directWss, .relay])

        let meta = parsed.confirmationMetadata
        #expect(meta.protocolVersion == 2 && meta.hostID == "host_studio_01" && meta.hostIdShortFingerprint.count == 19)
        #expect(meta.relayHostDisplay == "relay.fdbase.com" && meta.directOriginsCount == 3 && meta.requiresExplicitUserConfirmation)
        #expect(PairCodeURIValidator.computeHostShortFingerprint(hostID: "host_studio_01", hostSigningPublicKey: RemoteSigningKeyPair().publicKeyBase64URL, fallbackOrigin: parsed.origin) != meta.hostIdShortFingerprint)

        // v1 rejects ws://; v2 rejects missing/invalid sk, cleartext http://, and unsupported versions
        #expect(PairCodeURIValidator.validate("fdb://pair?origin=ws%3A%2F%2F192.168.1.42%3A8443&code=PAIR_V1_123456") == .invalid(.insecureOriginScheme))
        #expect(PairCodeURIValidator.validate("fdb://pair?v=2&id=host_studio_01&code=PAIR_V2_123456&urls=ws%3A%2F%2F192.168.1.42%3A8443") == .invalid(.missingHostSigningKey))
        #expect(PairCodeURIValidator.validate("fdb://pair?v=2&id=host_studio_01&sk=not_32_bytes&code=PAIR_V2_123456&urls=ws%3A%2F%2F192.168.1.42%3A8443") == .invalid(.invalidHostSigningKey))
        #expect(PairCodeURIValidator.validate("fdb://pair?v=2&id=host_studio_01&sk=\(skB64URL)&code=PAIR_V2_123456&urls=http%3A%2F%2F192.168.1.42%3A8080") == .invalid(.insecureOriginScheme))
        #expect(PairCodeURIValidator.validate("fdb://pair?v=3&id=host_studio_01&sk=\(skB64URL)&code=PAIR_V2_123456&relay=wss%3A%2F%2Frelay.fdbase.com") == .invalid(.unsupportedVersion))

        // Info.plist declares NSLocalNetworkUsageDescription & _fdbase._tcp Bonjour service
        let plistURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("App/Resources/Info.plist")
        let dict = try #require(try PropertyListSerialization.propertyList(from: try Data(contentsOf: plistURL), options: [], format: nil) as? [String: Any])
        #expect(!(try #require(dict["NSLocalNetworkUsageDescription"] as? String)).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        #expect((try #require(dict["NSBonjourServices"] as? [String])).contains("_fdbase._tcp"))
    }
}
