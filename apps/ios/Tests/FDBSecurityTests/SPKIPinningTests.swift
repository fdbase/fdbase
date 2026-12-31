import CryptoKit
import FDBCore
import FDBSecurity
import Foundation
import Security
import Testing

@Suite("SPKI Pinning & X.509 DER Parser")
struct SPKIPinningTests {
    // Minimal deterministic DER builder for X.509 v3 test fixtures
    private static func derTLV(tag: UInt8, content: [UInt8]) -> [UInt8] {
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

    private static func makeSyntheticCertDER(
        commonName: String,
        commonNameTag: UInt8 = 0x0C,
        commonNameBytesOverride: [UInt8]? = nil,
        spkiKeyBytes: [UInt8],
        validityTag: UInt8 = 0x17,
        notBeforeUTC: String = "250101000000Z",
        notAfterUTC: String = "350101000000Z",
        isCA: Bool = false
    ) -> (certDER: Data, spkiDER: Data) {
        let version = derTLV(tag: 0xA0, content: derTLV(tag: 0x02, content: [0x02]))
        let serial = derTLV(tag: 0x02, content: [0x01])
        let sigAlg = derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))
        let cnBytes = commonNameBytesOverride ?? Array(commonName.utf8)
        let cnAtv = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x55, 0x04, 0x03])
                + derTLV(tag: commonNameTag, content: cnBytes)
        )
        let nameSeq = derTLV(tag: 0x30, content: derTLV(tag: 0x31, content: cnAtv))
        let validity = derTLV(
            tag: 0x30,
            content: derTLV(tag: validityTag, content: Array(notBeforeUTC.utf8))
                + derTLV(tag: validityTag, content: Array(notAfterUTC.utf8))
        )
        let keyAlg = derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01]))
        let pubKeyBitString = derTLV(tag: 0x03, content: [0x00] + spkiKeyBytes)
        let spkiBytes = derTLV(tag: 0x30, content: keyAlg + pubKeyBitString)

        let bcValue = derTLV(tag: 0x30, content: isCA ? derTLV(tag: 0x01, content: [0xFF]) : [])
        let bcExt = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x55, 0x1D, 0x13])
                + derTLV(tag: 0x01, content: [0xFF])
                + derTLV(tag: 0x04, content: bcValue)
        )
        let extensions = derTLV(tag: 0xA3, content: derTLV(tag: 0x30, content: bcExt))

        let tbs = derTLV(
            tag: 0x30,
            content: version + serial + sigAlg + nameSeq + validity + nameSeq + spkiBytes + extensions
        )
        let signatureValue = derTLV(tag: 0x03, content: [0x00, 0xDE, 0xAD, 0xBE, 0xEF])
        let cert = derTLV(tag: 0x30, content: tbs + sigAlg + signatureValue)
        return (Data(cert), Data(spkiBytes))
    }

    /// Generates a real cryptographically signed ECDSA P-256 X.509 v3 `SecCertificate`
    /// accepted by Apple's `SecTrustEvaluateWithError` (zero mocks).
    private static func makeRealSignedP256Certificate(
        subjectCN: String,
        issuerCN: String,
        subjectKey: P256.Signing.PrivateKey,
        issuerSigner: P256.Signing.PrivateKey,
        isCA: Bool,
        notBeforeUTC: String = "250101000000Z",
        notAfterUTC: String = "260601000000Z",
        sanDNS: String? = nil
    ) throws -> SecCertificate {
        let version = derTLV(tag: 0xA0, content: derTLV(tag: 0x02, content: [0x02]))
        let serial = derTLV(tag: 0x02, content: [0x01, UInt8.random(in: 1...120)])
        let sigAlg = derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))
        let makeName: (String) -> [UInt8] = { cn in
            let atv = derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x55, 0x04, 0x03]) + derTLV(tag: 0x0C, content: Array(cn.utf8)))
            return derTLV(tag: 0x30, content: derTLV(tag: 0x31, content: atv))
        }
        let validity = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x17, content: Array(notBeforeUTC.utf8))
                + derTLV(tag: 0x17, content: Array(notAfterUTC.utf8))
        )
        let spkiAlg = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01])
                + derTLV(tag: 0x06, content: [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07])
        )
        let spki = derTLV(
            tag: 0x30,
            content: spkiAlg + derTLV(tag: 0x03, content: [0x00] + Array(subjectKey.publicKey.x963Representation))
        )
        let bcVal = derTLV(tag: 0x30, content: isCA ? derTLV(tag: 0x01, content: [0xFF]) : [])
        var exts = derTLV(
            tag: 0x30,
            content: derTLV(tag: 0x06, content: [0x55, 0x1D, 0x13])
                + derTLV(tag: 0x01, content: [0xFF])
                + derTLV(tag: 0x04, content: bcVal)
        )
        if !isCA {
            // extKeyUsage = serverAuth (1.3.6.1.5.5.7.3.1)
            let ekuVal = derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]))
            exts += derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x55, 0x1D, 0x25]) + derTLV(tag: 0x04, content: ekuVal))
        }
        if let sanDNS {
            // subjectAltName [2] dNSName
            let sanSeq = derTLV(tag: 0x30, content: derTLV(tag: 0x82, content: Array(sanDNS.utf8)))
            exts += derTLV(tag: 0x30, content: derTLV(tag: 0x06, content: [0x55, 0x1D, 0x11]) + derTLV(tag: 0x04, content: sanSeq))
        }
        let tbs = derTLV(
            tag: 0x30,
            content: version + serial + sigAlg + makeName(issuerCN) + validity + makeName(subjectCN) + spki
                + derTLV(tag: 0xA3, content: derTLV(tag: 0x30, content: exts))
        )
        let signature = try issuerSigner.signature(for: Data(tbs)).derRepresentation
        let certDER = Data(derTLV(tag: 0x30, content: tbs + sigAlg + derTLV(tag: 0x03, content: [0x00] + Array(signature))))
        return try #require(SecCertificateCreateWithData(nil, certDER as CFData))
    }

    private static func makeSecTrust(chain: [SecCertificate], host: String) throws -> SecTrust {
        let policy = SecPolicyCreateSSL(true, host as CFString)
        var trust: SecTrust?
        let status = SecTrustCreateWithCertificates(chain as CFArray, policy, &trust)
        #expect(status == errSecSuccess)
        return try #require(trust)
    }

    @Test("DER parser extracts SPKI, decodes UTF-16BE BMPString subjects, and parses fractional GeneralizedTime")
    func derParserExtractsSPKIAndBMPStringAndGeneralizedTime() throws {
        let utf16Subject = "星核企业内网 CA"
        var utf16BEBytes: [UInt8] = []
        for codeUnit in utf16Subject.utf16 {
            utf16BEBytes.append(UInt8((codeUnit >> 8) & 0xFF))
            utf16BEBytes.append(UInt8(codeUnit & 0xFF))
        }

        let (certDER, expectedSPKI) = Self.makeSyntheticCertDER(
            commonName: utf16Subject,
            commonNameTag: 0x1E, // ASN.1 BMPString (UTF-16BE)
            commonNameBytesOverride: utf16BEBytes,
            spkiKeyBytes: Array(repeating: 0x42, count: 65),
            validityTag: 0x18, // ASN.1 GeneralizedTime with fractional seconds
            notBeforeUTC: "20250101000000.250Z",
            notAfterUTC: "20350101000000.750Z",
            isCA: true
        )

        let extracted = try X509SPKIExtractor.extractSPKIDERBytes(fromCertificateDER: certDER)
        #expect(extracted == expectedSPKI)

        let expectedHash = "sha256/" + Data(SHA256.hash(data: expectedSPKI)).base64EncodedString()
        let computedPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: certDER)
        #expect(computedPin == expectedHash)
        #expect(X509SPKIExtractor.isValidSPKIPin(computedPin))

        let inspection = try X509SPKIExtractor.inspect(certificateDER: certDER)
        #expect(inspection.subject == utf16Subject)
        #expect(inspection.spkiSHA256 == expectedHash)
        #expect(inspection.isCA == true)
        #expect(inspection.notBefore != nil)
        #expect(inspection.notAfter != nil)
    }

    @Test("REAL SecTrust: Private Root CA SPKI pinning succeeds via SecTrustSetAnchorCertificates and enforces leaf SAN & cryptographic signature")
    func realSecTrustPrivateCAPinningAndLeafSANEnforcement() throws {
        let caKey = P256.Signing.PrivateKey()
        let leafKey = P256.Signing.PrivateKey()
        let rogueCAKey = P256.Signing.PrivateKey()

        let privateCA = try Self.makeRealSignedP256Certificate(
            subjectCN: "Corp Internal Root CA",
            issuerCN: "Corp Internal Root CA",
            subjectKey: caKey,
            issuerSigner: caKey,
            isCA: true,
            notAfterUTC: "350101000000Z"
        )
        let validLeaf = try Self.makeRealSignedP256Certificate(
            subjectCN: "lan.fdbase.local",
            issuerCN: "Corp Internal Root CA",
            subjectKey: leafKey,
            issuerSigner: caKey,
            isCA: false,
            notAfterUTC: "260601000000Z",
            sanDNS: "lan.fdbase.local"
        )
        let forgedLeaf = try Self.makeRealSignedP256Certificate(
            subjectCN: "lan.fdbase.local",
            issuerCN: "Corp Internal Root CA",
            subjectKey: leafKey,
            issuerSigner: rogueCAKey,
            isCA: false,
            notAfterUTC: "260601000000Z",
            sanDNS: "lan.fdbase.local"
        )

        let caPin = try X509SPKIExtractor.computeSPKISHA256Pin(from: privateCA)
        let leafPin = try X509SPKIExtractor.computeSPKISHA256Pin(from: validLeaf)
        let evalDate = Date(timeIntervalSince1970: 1_750_000_000) // June 2025

        // 1. Private Root CA SPKI pinned + authentic CA-signed leaf + matching host -> ACCEPTED
        let validCATrust = try Self.makeSecTrust(chain: [validLeaf, privateCA], host: "lan.fdbase.local")
        let caAccepted = SPKIPinningEvaluator.evaluateServerTrust(
            validCATrust,
            host: "lan.fdbase.local",
            approvedPins: [caPin],
            now: evalDate
        )
        #expect(caAccepted == .useCredential)

        // 2. Private Root CA SPKI pinned + authentic leaf presented for WRONG host (SAN mismatch) -> REJECTED
        let wrongHostTrust = try Self.makeSecTrust(chain: [validLeaf, privateCA], host: "other.fdbase.local")
        let wrongHostOutcome = SPKIPinningEvaluator.evaluateServerTrust(
            wrongHostTrust,
            host: "other.fdbase.local",
            approvedPins: [caPin],
            now: evalDate
        )
        if case .reject(.pinMismatch) = wrongHostOutcome {
            // Expected SAN mismatch rejection
        } else {
            Issue.record("Expected pinMismatch on SAN hostname mismatch, got \(wrongHostOutcome)")
        }

        // 3. Private Root CA SPKI pinned + forged leaf NOT signed by CA -> REJECTED
        let forgedTrust = try Self.makeSecTrust(chain: [forgedLeaf, privateCA], host: "lan.fdbase.local")
        let forgedOutcome = SPKIPinningEvaluator.evaluateServerTrust(
            forgedTrust,
            host: "lan.fdbase.local",
            approvedPins: [caPin],
            now: evalDate
        )
        if case .reject(.pinMismatch) = forgedOutcome {
            // Expected cryptographic signature rejection
        } else {
            Issue.record("Expected pinMismatch on forged leaf signature, got \(forgedOutcome)")
        }

        // 4. Direct Leaf SPKI pinned: matching SAN accepted, wrong SAN rejected!
        let leafGoodHost = SPKIPinningEvaluator.evaluateServerTrust(
            try Self.makeSecTrust(chain: [validLeaf], host: "lan.fdbase.local"),
            host: "lan.fdbase.local",
            approvedPins: [leafPin],
            now: evalDate
        )
        #expect(leafGoodHost == .useCredential)

        let leafBadHost = SPKIPinningEvaluator.evaluateServerTrust(
            try Self.makeSecTrust(chain: [validLeaf], host: "spoofed.fdbase.local"),
            host: "spoofed.fdbase.local",
            approvedPins: [leafPin],
            now: evalDate
        )
        if case .reject(.pinMismatch) = leafBadHost {
            // Expected leaf SAN mismatch rejection
        } else {
            Issue.record("Expected leaf SAN mismatch rejection, got \(leafBadHost)")
        }
    }

    @Test("Rejects expired and malformed-date pinned leaf certificates fail-closed")
    func rejectsExpiredAndMalformedValidityLeaf() throws {
        let (expiredDER, _) = Self.makeSyntheticCertDER(
            commonName: "expired.fdbase.local",
            spkiKeyBytes: Array(repeating: 0x22, count: 65),
            notBeforeUTC: "200101000000Z",
            notAfterUTC: "220101000000Z"
        )
        let leafPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: expiredDER)
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        let expiredOutcome = SPKIPinningEvaluator.evaluate(
            host: "expired.fdbase.local",
            certificateChainDER: [expiredDER],
            approvedPins: [leafPin],
            now: now,
            systemTrustEvaluator: { false }
        )
        #expect(expiredOutcome == .reject(.expiredOrNotYetValid(host: "expired.fdbase.local", spkiSHA256: leafPin)))

        let (malformedDER, _) = Self.makeSyntheticCertDER(
            commonName: "malformed.fdbase.local",
            spkiKeyBytes: Array(repeating: 0x33, count: 65),
            notBeforeUTC: "NOT_A_DATE",
            notAfterUTC: "ALSO_BAD"
        )
        let malformedPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: malformedDER)
        let malformedOutcome = SPKIPinningEvaluator.evaluate(
            host: "malformed.fdbase.local",
            certificateChainDER: [malformedDER],
            approvedPins: [malformedPin],
            now: now,
            systemTrustEvaluator: { false }
        )
        #expect(malformedOutcome == .reject(.expiredOrNotYetValid(host: "malformed.fdbase.local", spkiSHA256: malformedPin)))
    }

    @Test("CRITICAL ANTI-MITM: Rejects forged [attackerLeaf, victimPinnedLeafCert] chain")
    func rejectsForgedChainWithNonCAPinnedCert() throws {
        let (attackerLeaf, _) = Self.makeSyntheticCertDER(
            commonName: "attacker.evil",
            spkiKeyBytes: Array(repeating: 0xAA, count: 65),
            isCA: false
        )
        let (victimLeaf, _) = Self.makeSyntheticCertDER(
            commonName: "victim.corp.local",
            spkiKeyBytes: Array(repeating: 0xBB, count: 65),
            isCA: false
        )
        let victimPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: victimLeaf)
        let attackerPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: attackerLeaf)
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        let outcome = SPKIPinningEvaluator.evaluate(
            host: "victim.corp.local",
            certificateChainDER: [attackerLeaf, victimLeaf],
            approvedPins: [victimPin],
            now: now,
            systemTrustEvaluator: { true }
        )
        #expect(
            outcome == .reject(
                .pinMismatch(
                    SPKIPinMismatchInfo(
                        host: "victim.corp.local",
                        subject: "attacker.evil",
                        expectedPins: [victimPin],
                        actualSPKISHA256: attackerPin
                    )
                )
            )
        )
    }

    @Test("Unpinned untrusted certificate produces UntrustedCertificateInfo for TOFU prompt")
    func unpinnedUntrustedCertProducesTOFUInfo() throws {
        let (selfSigned, _) = Self.makeSyntheticCertDER(
            commonName: "selfsigned.local",
            spkiKeyBytes: Array(repeating: 0x77, count: 65)
        )
        let expectedPin = try X509SPKIExtractor.computeSPKISHA256Pin(fromCertificateDER: selfSigned)

        let outcome = SPKIPinningEvaluator.evaluate(
            host: "[FD00::99]",
            certificateChainDER: [selfSigned],
            approvedPins: [],
            systemTrustEvaluator: { false }
        )

        if case let .reject(.untrustedCertificate(info)) = outcome {
            #expect(info.host == "fd00::99")
            #expect(info.subject == "selfsigned.local")
            #expect(info.spkiSHA256 == expectedPin)
        } else {
            Issue.record("Expected untrustedCertificate rejection, got \(outcome)")
        }
    }

    @Test("SPKIPinningDelegate isolates pins by (canonicalHost, port) with host fallback, strips IPv6 brackets, and queues concurrent TLS errors")
    func delegateHostPortIsolationIPv6AndFIFOErrorQueue() async throws {
        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let delegate = SPKIPinningDelegate(credentialVault: vault)
        let pin8443 = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        let pin9443 = "sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="
        let pinFallback = "sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="

        // 1. Same IPv6 host on different ports MUST NOT collide or bleed pins
        try await delegate.registerPins([pin8443], for: "srv-8443", host: "[FD00::1]", port: 8443)
        try await delegate.registerPins([pin9443], for: "srv-9443", host: "fd00::1", port: 9443)

        #expect(delegate.approvedPins(forHost: "fd00::1", port: 8443) == [pin8443])
        #expect(delegate.approvedPins(forHost: "[fd00::1]", port: 9443) == [pin9443])
        #expect(delegate.approvedPins(forHost: "fd00::1", port: 7443).isEmpty)

        // 2. Host-level registration acts as port fallback
        try await delegate.registerPins([pinFallback], for: "srv-default", host: "LAN.FDBASE.LOCAL")
        #expect(delegate.approvedPins(forHost: "lan.fdbase.local", port: 443) == [pinFallback])
        #expect(delegate.approvedPins(forHost: "lan.fdbase.local") == [pinFallback])

        // 3. Concurrent requests hitting TLS errors consume queued errors in FIFO order without losing slots
        let e1 = SPKIPinningError.emptyCertificateChain(host: "fd00::1")
        let e2 = SPKIPinningError.invalidCertificateDER
        let e3 = SPKIPinningError.expiredOrNotYetValid(host: "fd00::1", spkiSHA256: pin8443)
        delegate.recordTLSError(e1, forHost: "[FD00::1]")
        delegate.recordTLSError(e2, forHost: "fd00::1")
        delegate.recordTLSError(e3, forHost: "[fd00::1]")

        #expect(delegate.consumeLastTLSError(forHost: "fd00::1") == e1)
        #expect(delegate.consumeLastTLSError(forHost: "[FD00::1]") == e2)
        #expect(delegate.consumeLastTLSError(forHost: "fd00::1") == e3)
        #expect(delegate.consumeLastTLSError(forHost: "fd00::1") == nil)

        // 4. Hydration from vault preserves canonical host + port
        let restored = SPKIPinningDelegate(credentialVault: vault)
        try await restored.hydratePinsFromVault(serverID: "srv-8443", host: "https://[fd00::1]:8443")
        #expect(restored.approvedPins(forHost: "fd00::1", port: 8443) == [pin8443])

        try await restored.clearPins(for: "srv-8443")
        #expect(restored.approvedPins(forHost: "fd00::1", port: 8443).isEmpty)
    }
}
