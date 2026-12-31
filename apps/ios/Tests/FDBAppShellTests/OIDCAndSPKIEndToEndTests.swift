import CryptoKit
import FDBAppShell
import FDBCore
import FDBNetworking
import FDBPersistence
import FDBSecurity
import FeatureOnboarding
import Foundation
import os
import Testing

// MARK: - Parallel-Safe End-to-End HTTP & TLS Harness

private struct E2EHTTPResponse: Sendable {
    let statusCode: Int
    let headers: [String: String]
    let body: Data
    let error: (any Error)?

    static func json(
        _ text: String,
        statusCode: Int = 200,
        headers: [String: String] = [:]
    ) -> E2EHTTPResponse {
        var merged = ["Content-Type": "application/json"]
        for (k, v) in headers {
            merged[k] = v
        }
        return E2EHTTPResponse(statusCode: statusCode, headers: merged, body: Data(text.utf8), error: nil)
    }

    static func failure(_ error: any Error) -> E2EHTTPResponse {
        E2EHTTPResponse(statusCode: 0, headers: [:], body: Data(), error: error)
    }
}

private struct E2ECapturedRequest: Sendable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data

    var bodyString: String {
        String(decoding: body, as: UTF8.self)
    }
}

/// Host-isolated `URLProtocol` for parallel-safe end-to-end tests exercising the real
/// `URLSessionFDBAPIClient`, `OIDCAuthenticator`, `SPKIPinningDelegate`, `KeychainStore`,
/// `SQLiteOfflineCacheStore`, `OnboardingViewModel`, and `FDBAppShellRouter` stack.
private final class E2EStubURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (E2ECapturedRequest) -> E2EHTTPResponse

    private static let handlers = OSAllocatedUnfairLock<[String: Handler]>(initialState: [:])

    static func register(host: String, handler: @escaping Handler) {
        handlers.withLock { $0[host.lowercased()] = handler }
    }

    static func unregister(host: String) {
        _ = handlers.withLock { $0.removeValue(forKey: host.lowercased()) }
    }

    static func makeSession(delegate: (any URLSessionDelegate)? = nil) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [E2EStubURLProtocol.self]
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host?.lowercased() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let handler = Self.handlers.withLock { $0[host] }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }

        let captured = E2ECapturedRequest(
            method: request.httpMethod ?? "GET",
            url: url,
            headers: request.allHTTPHeaderFields ?? [:],
            body: Self.readBody(from: request)
        )
        let stub = handler(captured)
        if let error = stub.error {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        guard let httpResponse = HTTPURLResponse(
            url: url,
            statusCode: stub.statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: stub.headers
        ) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: httpResponse, cacheStoragePolicy: .notAllowed)
        if !stub.body.isEmpty {
            client?.urlProtocol(self, didLoad: stub.body)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data {
        if let body = request.httpBody {
            return body
        }
        guard let stream = request.httpBodyStream else {
            return Data()
        }
        stream.open()
        defer { stream.close() }
        var out = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count > 0 {
                out.append(buffer, count: count)
            } else {
                break
            }
        }
        return out
    }
}

// MARK: - Synthetic X.509 v3 DER Certificate Builder (for Self-Signed LAN TOFU & Rotation E2E)

private enum SyntheticX509Builder {
    static func derTLV(tag: UInt8, content: [UInt8]) -> [UInt8] {
        var out: [UInt8] = [tag]
        let len = content.count
        if len < 0x80 {
            out.append(UInt8(len))
        } else if len <= 0xFF {
            out.append(0x81)
            out.append(UInt8(len))
        } else {
            out.append(0x82)
            out.append(UInt8((len >> 8) & 0xFF))
            out.append(UInt8(len & 0xFF))
        }
        out.append(contentsOf: content)
        return out
    }

    static func makeSelfSignedLeafDER(
        commonName: String,
        keySeed: UInt8,
        notBeforeUTC: String = "250101000000Z",
        notAfterUTC: String = "350101000000Z"
    ) -> Data {
        let version = derTLV(tag: 0xA0, content: derTLV(tag: 0x02, content: [0x02]))
        let serial = derTLV(tag: 0x02, content: [keySeed == 0 ? 0x01 : keySeed])
        let sigAlg = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02])
        )
        let cnAtv = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x55, 0x04, 0x03])
                + derTLV(tag: 0x0C, content: Array(commonName.utf8))
        )
        let nameSeq = derTLV(tag: 0x30, content: derTLV(tag: 0x31, content: cnAtv))
        let validity = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x17, content: Array(notBeforeUTC.utf8))
                + derTLV(tag: 0x17, content: Array(notAfterUTC.utf8))
        )
        let keyAlg = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01])
        )
        let pubKey = derTLV(tag: 0x03, content: [0x00] + Array(repeating: keySeed, count: 65))
        let spki = derTLV(tag: 0x30, content: keyAlg + pubKey)
        let bcValue = derTLV(tag: 0x30, content: [])
        let bcExt = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x55, 0x1D, 0x13])
                + derTLV(tag: 0x01, content: [0xFF])
                + derTLV(tag: 0x04, content: bcValue)
        )
        let extensions = derTLV(tag: 0xA3, content: derTLV(tag: 0x30, content: bcExt))
        let tbs = derTLV(
            tag: 0x30,
            content: version + serial + sigAlg + nameSeq + validity + nameSeq + spki + extensions
        )
        let signature = derTLV(tag: 0x03, content: [0x00, 0xCA, 0xFE, 0xBA, 0xBE])
        return Data(derTLV(tag: 0x30, content: tbs + sigAlg + signature))
    }
}

// MARK: - End-to-End Suites

@Suite("OIDC PKCE, SPKI TOFU/Rotation & QR Scanner Full-Stack E2E")
struct OIDCAndSPKIEndToEndTests {
    @MainActor
    @Test("Live OIDC PKCE callback verification E2E verifies S256 challenge/verifier parity and rejects CSRF tampering")
    func oidcPKCEEndToEndCallbackAndCSRFVerification() async throws {
        let host = "oidc-e2e-\(UUID().uuidString.lowercased()).example.com"
        let origin = "https://\(host)"
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_oidc_e2e_\(UUID().uuidString)", isDirectory: true)
        defer {
            E2EStubURLProtocol.unregister(host: host)
            try? FileManager.default.removeItem(at: tempDir)
        }

        let capturedChallenge = OSAllocatedUnfairLock<String?>(initialState: nil)
        let exchangeCount = OSAllocatedUnfairLock<Int>(initialState: 0)

        E2EStubURLProtocol.register(host: host) { request in
            switch (request.method, request.url.path) {
            case ("GET", "/api/v1/capabilities"):
                return .json(
                    #"{"server_version":"0.8.0","password_login_enabled":false,"oidc_enabled":true}"#
                )

            case ("GET", "/api/v1/auth/oidc/providers"):
                return .json(
                    #"{"items":[{"slug":"okta-prod","display_name":"Okta Enterprise"}]}"#
                )

            case ("POST", "/api/v1/auth/desktop/exchange"):
                exchangeCount.withLock { $0 += 1 }
                guard let json = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any],
                      let code = json["code"] as? String,
                      let verifier = json["code_verifier"] as? String,
                      code == "oidc_live_auth_code_777" else {
                    return .json(
                        #"{"code":"auth.invalid_credentials","status":401,"title":"Invalid code"}"#,
                        statusCode: 401
                    )
                }

                // Server-side RFC 7636 S256 PKCE proof: SHA256(code_verifier) == code_challenge
                let expectedChallenge = capturedChallenge.withLock { $0 }
                let computedChallenge = try? OIDCPKCECoordinator().computeS256CodeChallenge(codeVerifier: verifier)
                guard let expectedChallenge, computedChallenge == expectedChallenge else {
                    return .json(
                        #"{"code":"auth.pkce_mismatch","status":401,"title":"PKCE mismatch"}"#,
                        statusCode: 401
                    )
                }

                return .json(
                    #"{"session_id":"sess_oidc_e2e","desktop_token":"fdb_oidc_e2e_tok","user":{"id":"u_oidc","username":"carol","display_name":"Carol Lin"},"org":{"id":"o_oidc","name":"星核企业","slug":"xinghe-ent"}}"#,
                    statusCode: 200,
                    headers: ["Set-Cookie": "fdbase_session=oidc_e2e_cookie; Path=/; HttpOnly; Secure"]
                )

            default:
                return .json(#"{"status":404}"#, statusCode: 404)
            }
        }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let session = E2EStubURLProtocol.makeSession(delegate: pinning)
        let apiClient = URLSessionFDBAPIClient(
            session: session,
            credentialVault: vault,
            pinningDelegate: pinning
        )
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir)
        defer { Task { await cache.closeAll() } }

        // 1. CSRF-tampered callback MUST fail verification before hitting /desktop/exchange
        let tamperedOIDC = OIDCAuthenticator { authURL, scheme in
            #expect(scheme == "fdb")
            let comps = URLComponents(url: authURL, resolvingAgainstBaseURL: false)
            #expect(comps?.path == "/api/v1/auth/oidc/okta-prod/login")
            return URL(string: "fdb://auth/callback?code=oidc_live_auth_code_777&state=forged_csrf_state")!
        }

        let tamperedVM = OnboardingViewModel(
            apiClient: apiClient,
            credentialVault: vault,
            offlineCacheStore: cache,
            oidcLauncher: tamperedOIDC,
            spkiPinRegistrar: pinning
        )
        tamperedVM.serverURLInput = origin
        await tamperedVM.probeServer()
        let tamperedProvider = try #require(tamperedVM.oidcProviders.first)
        #expect(tamperedVM.oidcProviders.count == 1)

        await tamperedVM.startOIDCLogin(provider: tamperedProvider)
        #expect(tamperedVM.authenticatedProfile == nil)
        #expect(tamperedVM.error != nil)
        #expect(exchangeCount.withLock { $0 } == 0)

        // 2. Valid OIDC PKCE callback exchanges code + S256 verifier, persists Keychain + SQLite, and routes to Hub
        let liveOIDC = OIDCAuthenticator { authURL, scheme in
            #expect(scheme == "fdb")
            let comps = URLComponents(url: authURL, resolvingAgainstBaseURL: false)
            let items = comps?.queryItems ?? []
            let state = items.first(where: { $0.name == "state" })?.value ?? ""
            let challenge = items.first(where: { $0.name == "code_challenge" })?.value ?? ""
            let method = items.first(where: { $0.name == "code_challenge_method" })?.value
            let redirectURI = items.first(where: { $0.name == "redirect_uri" })?.value

            #expect(method == "S256")
            #expect(redirectURI == "fdb://auth/callback")
            #expect(!state.isEmpty)
            #expect(!challenge.isEmpty)
            capturedChallenge.withLock { $0 = challenge }

            return URL(string: "fdb://auth/callback?code=oidc_live_auth_code_777&state=\(state)")!
        }

        let router = FDBAppShellRouter()
        let liveVM = OnboardingViewModel(
            apiClient: apiClient,
            credentialVault: vault,
            offlineCacheStore: cache,
            oidcLauncher: liveOIDC,
            spkiPinRegistrar: pinning,
            onAuthenticated: { profile in
                router.handleAuthenticated(profile)
            }
        )

        liveVM.serverURLInput = origin
        await liveVM.probeServer()
        let liveProvider = try #require(liveVM.oidcProviders.first)
        await liveVM.startOIDCLogin(provider: liveProvider)

        #expect(liveVM.error == nil)
        #expect(liveVM.hasPendingOIDCSession == false)
        #expect(exchangeCount.withLock { $0 } == 1)
        let profile = try #require(liveVM.authenticatedProfile)
        #expect(profile.name == "星核企业")
        #expect(router.activeServer?.id == profile.id)
        #expect(router.selectedTab == .hub)

        let creds = try await vault.readCredentials(for: profile.id)
        #expect(creds?.bearerToken == "fdb_oidc_e2e_tok")
        #expect(creds?.sessionCookie == "oidc_e2e_cookie")
        #expect(try await cache.getActiveServerProfile()?.id == profile.id)
    }

    @MainActor
    @Test("Self-signed LAN certificate SPKI TOFU + pin rotation E2E exercises DER extraction, Keychain persistence, and stale pin replacement")
    func selfSignedLANSPKITOFUAndRotationEndToEnd() async throws {
        let host = "lan-tofu-\(UUID().uuidString.lowercased()).local"
        let origin = "https://\(host)"
        let serverID = OnboardingViewModel.deriveServerID(origin)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_spki_e2e_\(UUID().uuidString)", isDirectory: true)
        defer {
            E2EStubURLProtocol.unregister(host: host)
            try? FileManager.default.removeItem(at: tempDir)
        }

        // Real ASN.1 DER X.509 v3 self-signed certificates (Cert A -> rotated Cert B -> expired Cert C)
        let certA = SyntheticX509Builder.makeSelfSignedLeafDER(commonName: "FDBase LAN Primary", keySeed: 0x31)
        let certB = SyntheticX509Builder.makeSelfSignedLeafDER(commonName: "FDBase LAN Rotated", keySeed: 0x62)
        let expiredCert = SyntheticX509Builder.makeSelfSignedLeafDER(
            commonName: "FDBase LAN Expired",
            keySeed: 0x93,
            notBeforeUTC: "200101000000Z",
            notAfterUTC: "220101000000Z"
        )
        let pinA = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: certA)
        let pinB = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: certB)
        #expect(pinA != pinB)

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let presentedCert = OSAllocatedUnfairLock<Data>(initialState: certA)
        let evalDate = Date(timeIntervalSince1970: 1_800_000_000) // ~2027 (inside certA/certB window, after expiredCert)

        // Simulate real TLS handshake evaluation via SPKIPinningEvaluator + SPKIPinningDelegate
        E2EStubURLProtocol.register(host: host) { request in
            let currentCert = presentedCert.withLock { $0 }
            let approved = pinning.approvedPins(forHost: host)
            let outcome = SPKIPinningEvaluator.evaluate(
                host: host,
                certificateChainDER: [currentCert],
                approvedPins: approved,
                now: evalDate,
                systemTrustEvaluator: { false } // Self-signed private LAN cert is NOT in OS trust store
            )

            switch outcome {
            case .useCredential, .performDefaultHandling:
                if request.url.path == "/api/v1/capabilities" {
                    return .json(#"{"server_version":"0.8.5","password_login_enabled":true,"oidc_enabled":false}"#)
                }
                return .json(#"{"status":404}"#, statusCode: 404)

            case let .reject(pinningError):
                pinning.recordTLSError(pinningError, forHost: host)
                return .failure(URLError(.serverCertificateUntrusted))
            }
        }

        let session = E2EStubURLProtocol.makeSession(delegate: pinning)
        let apiClient = URLSessionFDBAPIClient(
            session: session,
            credentialVault: vault,
            pinningDelegate: pinning
        )
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir)
        defer { Task { await cache.closeAll() } }

        let vm = OnboardingViewModel(
            apiClient: apiClient,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: pinning
        )

        // Phase 1: Initial connection to unpinned self-signed LAN server triggers TOFU confirmation
        vm.serverURLInput = origin
        await vm.probeServer()

        let tofuPrompt = try #require(vm.untrustedCertificate)
        #expect(tofuPrompt.isPinMismatch == false)
        #expect(tofuPrompt.host == host)
        #expect(tofuPrompt.subject == "FDBase LAN Primary")
        #expect(tofuPrompt.actualFingerprint == pinA)
        #expect(vm.capabilities == nil)
        #expect(vm.error == nil)

        // User confirms TOFU -> persists pinA in Keychain & SPKIPinningDelegate -> retries & succeeds
        await vm.confirmTrustCertificate()

        #expect(vm.untrustedCertificate == nil)
        #expect(vm.error == nil)
        #expect(vm.capabilities?.serverVersion == "0.8.5")
        #expect(try await vault.readSPKIPins(for: serverID) == [pinA])
        #expect(pinning.approvedPins(forHost: host) == [pinA])

        // Phase 2: Server rotates self-signed certificate to Cert B -> pinMismatch shows ONLY new actual pinB
        presentedCert.withLock { $0 = certB }
        await vm.probeServer()

        let rotationPrompt = try #require(vm.untrustedCertificate)
        #expect(rotationPrompt.isPinMismatch == true)
        #expect(rotationPrompt.actualFingerprint == pinB)
        #expect(rotationPrompt.actualFingerprint != pinA)
        #expect(vm.capabilities == nil)

        // User confirms pin rotation -> stale pinA replaced cleanly with pinB -> retries & succeeds
        await vm.confirmTrustCertificate()

        #expect(vm.untrustedCertificate == nil)
        #expect(vm.capabilities?.serverVersion == "0.8.5")
        #expect(try await vault.readSPKIPins(for: serverID) == [pinB])
        #expect(pinning.approvedPins(forHost: host) == [pinB])

        // Replaying old Cert A after rotation MUST be rejected as pinMismatch
        presentedCert.withLock { $0 = certA }
        await vm.probeServer()
        #expect(vm.untrustedCertificate?.isPinMismatch == true)
        #expect(vm.untrustedCertificate?.actualFingerprint == pinA)
        vm.dismissTrustCertificate()

        // Phase 3: Expired pinned leaf fails closed as calm HumanError without offering TOFU bypass
        let expiredPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: expiredCert)
        try await pinning.registerPins([expiredPin], for: serverID, host: host)
        presentedCert.withLock { $0 = expiredCert }
        await vm.probeServer()

        #expect(vm.untrustedCertificate == nil)
        #expect(vm.error?.title == "安全连接未通过校验")
        #expect(vm.error?.recoveryAction == .trustCertificate)
    }

    @MainActor
    @Test("In-app QR scanner -> PairCodeURIValidator -> self-signed LAN TOFU -> /preview -> confirm -> /redeem full E2E")
    func qrScannerWithSelfSignedLANTOFUAndAntiCSRFRedeemEndToEnd() async throws {
        let host = "qr-lan-\(UUID().uuidString.lowercased()).local"
        let origin = "https://\(host)"
        let serverID = OnboardingViewModel.deriveServerID(origin)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("fdbase_qr_e2e_\(UUID().uuidString)", isDirectory: true)
        defer {
            E2EStubURLProtocol.unregister(host: host)
            try? FileManager.default.removeItem(at: tempDir)
        }

        let lanCert = SyntheticX509Builder.makeSelfSignedLeafDER(commonName: "FDBase QR LAN", keySeed: 0x55)
        let lanPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: lanCert)
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let pinning = SPKIPinningDelegate(credentialVault: vault)
        let evalDate = Date(timeIntervalSince1970: 1_800_000_000)

        let previewCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        let redeemCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        let lastEnrollNode = OSAllocatedUnfairLock<Bool?>(initialState: nil)

        E2EStubURLProtocol.register(host: host) { request in
            let approved = pinning.approvedPins(forHost: host)
            let outcome = SPKIPinningEvaluator.evaluate(
                host: host,
                certificateChainDER: [lanCert],
                approvedPins: approved,
                now: evalDate,
                systemTrustEvaluator: { false }
            )
            if case let .reject(pinningError) = outcome {
                pinning.recordTLSError(pinningError, forHost: host)
                return .failure(URLError(.serverCertificateUntrusted))
            }

            switch (request.method, request.url.path) {
            case ("POST", "/api/v1/auth/pair-codes/preview"):
                previewCalls.withLock { $0 += 1 }
                return .json(
                    #"{"org_name":"私部署工作区","origin":"\#(origin)","username":"eva","display_name":"Eva Chen","expires_at":"2026-12-26T20:00:00Z"}"#
                )

            case ("POST", "/api/v1/auth/pair-codes/redeem"):
                redeemCalls.withLock { $0 += 1 }
                if let obj = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any],
                   let enroll = obj["enroll_node"] as? Bool {
                    lastEnrollNode.withLock { $0 = enroll }
                }
                return .json(
                    #"{"desktop_token":"fdb_lan_qr_tok","session_id":"sess_lan_qr","user":{"id":"u_eva","username":"eva","display_name":"Eva Chen"},"org":{"id":"o_lan","name":"私部署工作区","slug":"private-lan"}}"#,
                    statusCode: 200,
                    headers: ["Set-Cookie": "fdbase_session=lan_qr_cookie; Path=/; HttpOnly; Secure"]
                )

            default:
                return .json(#"{"status":404}"#, statusCode: 404)
            }
        }

        let session = E2EStubURLProtocol.makeSession(delegate: pinning)
        let apiClient = URLSessionFDBAPIClient(
            session: session,
            credentialVault: vault,
            pinningDelegate: pinning
        )
        let cache = SQLiteOfflineCacheStore(baseDirectory: tempDir)
        defer { Task { await cache.closeAll() } }

        let router = FDBAppShellRouter()
        let vm = OnboardingViewModel(
            apiClient: apiClient,
            credentialVault: vault,
            offlineCacheStore: cache,
            spkiPinRegistrar: pinning,
            pairURIValidator: { rawURI, allowLoopback in
                switch PairCodeURIValidator.validate(rawURI, allowDebugLoopbackHTTP: allowLoopback) {
                case let .valid(parsed):
                    return .valid(origin: parsed.origin, code: parsed.code, spkiPin: parsed.spkiPin)
                case let .invalid(reason):
                    return .invalid(reason: reason.rawValue)
                }
            },
            onAuthenticated: { profile in
                router.handleAuthenticated(profile)
            }
        )

        let encodedOrigin = try #require(origin.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed))
        let encodedPin = try #require(lanPin.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed))
        let scannedQR = "fdb://pair?origin=\(encodedOrigin)&code=LAN_QR_CODE_42&spki=\(encodedPin)"

        vm.openQRScanner()
        await vm.handleScannedQRPayload(scannedQR)

        // Scanning MUST NOT auto-trust the unconfirmed QR SPKI pin or auto-redeem:
        // First hits TOFU prompt so user explicitly verifies self-signed cert fingerprint!
        #expect(vm.isPresentingQRScanner == false)
        #expect(vm.untrustedCertificate?.actualFingerprint == lanPin)
        #expect(vm.pairConfirmation == nil)
        #expect(previewCalls.withLock { $0 } == 0)
        #expect(redeemCalls.withLock { $0 } == 0)

        // Confirming TOFU registers pin and automatically retries non-consuming /preview ONLY
        await vm.confirmTrustCertificate()

        #expect(vm.untrustedCertificate == nil)
        #expect(previewCalls.withLock { $0 } == 1)
        #expect(redeemCalls.withLock { $0 } == 0)
        #expect(vm.pairConfirmation?.preview.orgName == "私部署工作区")
        #expect(vm.pairConfirmation?.preview.displayName == "Eva Chen")

        // Explicit confirm CTA redeems with enroll_node = false and saves token + SPKI pin
        await vm.confirmPairRedeem()

        #expect(redeemCalls.withLock { $0 } == 1)
        #expect(lastEnrollNode.withLock { $0 } == false)
        #expect(router.activeServer?.id == serverID)
        let saved = try await vault.readCredentials(for: serverID)
        #expect(saved?.bearerToken == "fdb_lan_qr_tok")
        #expect(saved?.sessionCookie == "lan_qr_cookie")
        #expect(saved?.spkiPins == [lanPin])
    }
}
