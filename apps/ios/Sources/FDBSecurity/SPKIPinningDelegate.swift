import CryptoKit
import FDBCore
import Foundation
import os
import Security

/// Metadata extracted from a DER-encoded X.509 certificate for L2 TOFU confirmation UI.
public struct CertificateInspection: Sendable, Equatable, Hashable {
    public let subject: String
    public let spkiSHA256: String
    public let notBefore: Date?
    public let notAfter: Date?
    public let isCA: Bool

    public init(
        subject: String,
        spkiSHA256: String,
        notBefore: Date? = nil,
        notAfter: Date? = nil,
        isCA: Bool = false
    ) {
        self.subject = subject
        self.spkiSHA256 = spkiSHA256
        self.notBefore = notBefore
        self.notAfter = notAfter
        self.isCA = isCA
    }
}

/// Recorded when a server with no approved pins presents a certificate untrusted by the
/// OS trust store, enabling the L2 TOFU confirmation sheet.
public struct UntrustedCertificateInfo: Sendable, Equatable, Hashable {
    public let host: String
    public let subject: String
    public let spkiSHA256: String
    public let validUntil: Date?

    public init(
        host: String,
        subject: String,
        spkiSHA256: String,
        validUntil: Date? = nil
    ) {
        self.host = host
        self.subject = subject
        self.spkiSHA256 = spkiSHA256
        self.validUntil = validUntil
    }
}

/// Recorded when a server with existing approved SPKI pins fails pin verification
/// (or attempts to smuggle an unverified forged leaf behind a pinned CA/leaf certificate).
public struct SPKIPinMismatchInfo: Sendable, Equatable, Hashable {
    public let host: String
    public let subject: String
    public let expectedPins: Set<String>
    public let actualSPKISHA256: String

    public init(
        host: String,
        subject: String,
        expectedPins: Set<String>,
        actualSPKISHA256: String
    ) {
        self.host = host
        self.subject = subject
        self.expectedPins = expectedPins
        self.actualSPKISHA256 = actualSPKISHA256
    }
}

public enum SPKIPinningError: Error, Sendable, Equatable, Hashable {
    case emptyCertificateChain(host: String)
    case invalidCertificateDER
    case expiredOrNotYetValid(host: String, spkiSHA256: String)
    case untrustedCertificate(UntrustedCertificateInfo)
    case pinMismatch(SPKIPinMismatchInfo)
}

public enum SPKIPinningOutcome: Sendable, Equatable, Hashable {
    case useCredential
    case performDefaultHandling
    case reject(SPKIPinningError)
}

/// Pure-Swift ASN.1 DER X.509 parser that extracts exact `SubjectPublicKeyInfo` TLV bytes,
/// validity timestamps (with zero per-call `DateFormatter` allocations, supporting fractional
/// `GeneralizedTime`), subject CN/O summary (including UTF-16BE `BMPString` & UTF-32BE `UniversalString`),
/// and `basicConstraints` CA flag directly from DER bytes.
public enum X509SPKIExtractor: Sendable {
    public static let pinPrefix = "sha256/"
    // OID 2.5.29.19 (id-ce-basicConstraints) DER value bytes: 0x55, 0x1D, 0x13
    private static let basicConstraintsOID: [UInt8] = [0x55, 0x1D, 0x13]
    // OID 2.5.4.3 (commonName): 0x55, 0x04, 0x03
    private static let commonNameOID: [UInt8] = [0x55, 0x04, 0x03]
    // OID 2.5.4.10 (organizationName): 0x55, 0x04, 0x0A
    private static let organizationOID: [UInt8] = [0x55, 0x04, 0x0A]

    private static let utcCalendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        if let gmt = TimeZone(secondsFromGMT: 0) {
            cal.timeZone = gmt
        }
        return cal
    }()

    private struct DERElement {
        let tag: UInt8
        let fullRange: Range<Int>
        let contentRange: Range<Int>
    }

    public static func isValidSPKIPin(_ pin: String) -> Bool {
        let trimmed = pin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(pinPrefix) else { return false }
        let b64 = String(trimmed.dropFirst(pinPrefix.count))
        guard b64.count == 44, b64.hasSuffix("=") else { return false }
        guard let decoded = Data(base64Encoded: b64), decoded.count == 32 else { return false }
        return true
    }

    public static func computeSPKISHA256Pin(fromCertificateDER der: Data) throws -> String {
        let spki = try extractSPKIDERBytes(fromCertificateDER: der)
        return computeSPKISHA256Pin(fromSPKIDER: spki)
    }

    public static func computeSPKISHA256Pin(fromSPKIDER spkiDER: Data) -> String {
        let digest = SHA256.hash(data: spkiDER)
        return pinPrefix + Data(digest).base64EncodedString()
    }

    public static func computeSPKISHA256Pin(from certificate: SecCertificate) throws -> String {
        let der = SecCertificateCopyData(certificate) as Data
        return try computeSPKISHA256Pin(fromCertificateDER: der)
    }

    public static func extractSPKIDERBytes(fromCertificateDER der: Data) throws -> Data {
        let parsed = try parseCertificate(der)
        return parsed.spkiDER
    }

    public static func inspect(certificateDER der: Data, fallbackSubject: String? = nil) throws -> CertificateInspection {
        let parsed = try parseCertificate(der)
        let pin = computeSPKISHA256Pin(fromSPKIDER: parsed.spkiDER)
        let subject = parsed.subjectSummary ?? fallbackSubject ?? "Unknown"
        return CertificateInspection(
            subject: subject,
            spkiSHA256: pin,
            notBefore: parsed.notBefore,
            notAfter: parsed.notAfter,
            isCA: parsed.isCA
        )
    }

    public static func inspect(certificate: SecCertificate) throws -> CertificateInspection {
        let der = SecCertificateCopyData(certificate) as Data
        let summary = SecCertificateCopySubjectSummary(certificate) as String?
        return try inspect(certificateDER: der, fallbackSubject: summary)
    }

    // MARK: - Internal DER Parsing

    private struct ParsedCertificate {
        let spkiDER: Data
        let subjectSummary: String?
        let notBefore: Date?
        let notAfter: Date?
        let isCA: Bool
    }

    private static func parseCertificate(_ der: Data) throws -> ParsedCertificate {
        let bytes = Array(der)
        let certSeq = try readElement(in: bytes, at: 0, limit: bytes.count)
        guard certSeq.tag == 0x30 else {
            throw SPKIPinningError.invalidCertificateDER
        }

        let tbs = try readElement(in: bytes, at: certSeq.contentRange.lowerBound, limit: certSeq.contentRange.upperBound)
        guard tbs.tag == 0x30 else {
            throw SPKIPinningError.invalidCertificateDER
        }

        var cursor = tbs.contentRange.lowerBound
        let tbsEnd = tbs.contentRange.upperBound

        // 1. Optional version [0] EXPLICIT (tag 0xA0)
        var element = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        if element.tag == 0xA0 {
            cursor = element.fullRange.upperBound
            element = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        }

        // 2. serialNumber (INTEGER 0x02)
        guard element.tag == 0x02 else { throw SPKIPinningError.invalidCertificateDER }
        cursor = element.fullRange.upperBound

        // 3. signature AlgorithmIdentifier (SEQUENCE 0x30)
        let sigAlg = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        guard sigAlg.tag == 0x30 else { throw SPKIPinningError.invalidCertificateDER }
        cursor = sigAlg.fullRange.upperBound

        // 4. issuer Name (SEQUENCE 0x30)
        let issuer = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        guard issuer.tag == 0x30 else { throw SPKIPinningError.invalidCertificateDER }
        cursor = issuer.fullRange.upperBound

        // 5. validity Validity (SEQUENCE 0x30 { notBefore, notAfter })
        let validity = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        guard validity.tag == 0x30 else { throw SPKIPinningError.invalidCertificateDER }
        let (notBefore, notAfter) = parseValidity(in: bytes, range: validity.contentRange)
        cursor = validity.fullRange.upperBound

        // 6. subject Name (SEQUENCE 0x30)
        let subject = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        guard subject.tag == 0x30 else { throw SPKIPinningError.invalidCertificateDER }
        let subjectSummary = parseSubjectSummary(in: bytes, range: subject.contentRange)
        cursor = subject.fullRange.upperBound

        // 7. subjectPublicKeyInfo SubjectPublicKeyInfo (SEQUENCE 0x30)
        let spki = try readElement(in: bytes, at: cursor, limit: tbsEnd)
        guard spki.tag == 0x30 else { throw SPKIPinningError.invalidCertificateDER }
        let spkiDER = Data(bytes[spki.fullRange])
        cursor = spki.fullRange.upperBound

        // Optional trailing fields: issuerUniqueID [1], subjectUniqueID [2], extensions [3] (0xA3)
        var isCA = false
        while cursor < tbsEnd {
            guard let next = try? readElement(in: bytes, at: cursor, limit: tbsEnd) else {
                break
            }
            if next.tag == 0xA3 {
                isCA = parseBasicConstraintsCA(in: bytes, extensionsWrapperRange: next.contentRange)
            }
            cursor = next.fullRange.upperBound
        }

        return ParsedCertificate(
            spkiDER: spkiDER,
            subjectSummary: subjectSummary,
            notBefore: notBefore,
            notAfter: notAfter,
            isCA: isCA
        )
    }

    private static func readElement(in bytes: [UInt8], at offset: Int, limit: Int) throws -> DERElement {
        guard offset < limit, offset + 1 < limit else {
            throw SPKIPinningError.invalidCertificateDER
        }
        let tag = bytes[offset]
        let lengthByte = bytes[offset + 1]
        var contentStart = offset + 2
        let contentLength: Int

        if (lengthByte & 0x80) == 0 {
            contentLength = Int(lengthByte)
        } else {
            let numOctets = Int(lengthByte & 0x7F)
            guard numOctets >= 1, numOctets <= 4, contentStart + numOctets <= limit else {
                throw SPKIPinningError.invalidCertificateDER
            }
            var len = 0
            for idx in 0..<numOctets {
                len = (len << 8) | Int(bytes[contentStart + idx])
            }
            contentStart += numOctets
            contentLength = len
        }

        let contentEnd = contentStart + contentLength
        guard contentEnd <= limit, contentStart <= contentEnd else {
            throw SPKIPinningError.invalidCertificateDER
        }
        return DERElement(
            tag: tag,
            fullRange: offset..<contentEnd,
            contentRange: contentStart..<contentEnd
        )
    }

    private static func parseValidity(in bytes: [UInt8], range: Range<Int>) -> (Date?, Date?) {
        guard let first = try? readElement(in: bytes, at: range.lowerBound, limit: range.upperBound),
              let second = try? readElement(in: bytes, at: first.fullRange.upperBound, limit: range.upperBound) else {
            return (nil, nil)
        }
        return (
            parseASN1Time(tag: first.tag, bytes: Array(bytes[first.contentRange])),
            parseASN1Time(tag: second.tag, bytes: Array(bytes[second.contentRange]))
        )
    }

    /// Allocation-free RFC 5280 ASN.1 UTCTime (`0x17`) & GeneralizedTime (`0x18`, with optional fractional seconds) parser.
    private static func parseASN1Time(tag: UInt8, bytes: [UInt8]) -> Date? {
        guard let raw = String(bytes: bytes, encoding: .ascii),
              raw.hasSuffix("Z") else {
            return nil
        }
        let body = raw.dropLast() // strip trailing 'Z'
        let parts = body.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        let mainDigits = String(parts[0])
        var fractionalSeconds: TimeInterval = 0
        if parts.count == 2 {
            let fracStr = String(parts[1])
            guard !fracStr.isEmpty, fracStr.allSatisfy(\.isNumber) else { return nil }
            let padded = String((fracStr + "000000000").prefix(9))
            if let nanos = Double(padded) {
                fractionalSeconds = nanos / 1_000_000_000.0
            }
        }

        let year: Int
        let cursorDigits: Substring
        if tag == 0x17 {
            // UTCTime: YYMMDDHHMMSSZ (RFC 5280: 50..99 => 1950..1999, 00..49 => 2000..2049)
            guard mainDigits.count == 12,
                  parts.count == 1,
                  let yy = Int(mainDigits.prefix(2)) else {
                return nil
            }
            year = (yy >= 50 ? 1900 : 2000) + yy
            cursorDigits = mainDigits.dropFirst(2)
        } else if tag == 0x18 {
            // GeneralizedTime: YYYYMMDDHHMMSS[.fff]Z
            guard mainDigits.count == 14,
                  let yyyy = Int(mainDigits.prefix(4)) else {
                return nil
            }
            year = yyyy
            cursorDigits = mainDigits.dropFirst(4)
        } else {
            return nil
        }

        let chars = Array(cursorDigits)
        guard chars.count == 10,
              let month = Int(String(chars[0..<2])), (1...12).contains(month),
              let day = Int(String(chars[2..<4])), (1...31).contains(day),
              let hour = Int(String(chars[4..<6])), (0...23).contains(hour),
              let minute = Int(String(chars[6..<8])), (0...59).contains(minute),
              let second = Int(String(chars[8..<10])), (0...60).contains(second) else {
            return nil
        }

        var dc = DateComponents()
        dc.year = year
        dc.month = month
        dc.day = day
        dc.hour = hour
        dc.minute = minute
        dc.second = min(second, 59)
        dc.timeZone = TimeZone(secondsFromGMT: 0)
        guard let baseDate = utcCalendar.date(from: dc) else { return nil }
        // Reject calendar rollover (e.g. Feb 31 -> Mar 3)
        let check = utcCalendar.dateComponents([.year, .month, .day], from: baseDate)
        guard check.year == year, check.month == month, check.day == day else {
            return nil
        }
        return fractionalSeconds > 0 ? baseDate.addingTimeInterval(fractionalSeconds) : baseDate
    }

    private static func decodeDirectoryString(tag: UInt8, bytes: ArraySlice<UInt8>) -> String? {
        let data = Data(bytes)
        switch tag {
        case 0x1E: // BMPString (UTF-16BE, common in Windows AD CS enterprise PKI)
            guard data.count.isMultiple(of: 2) else { return nil }
            return String(data: data, encoding: .utf16BigEndian)
        case 0x1C: // UniversalString (UTF-32BE)
            guard data.count.isMultiple(of: 4) else { return nil }
            return String(data: data, encoding: .utf32BigEndian)
        case 0x14: // TeletexString / T61String
            return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1)
        default: // UTF8String (0x0C), PrintableString (0x13), IA5String (0x16)
            return String(data: data, encoding: .utf8)
        }
    }

    private static func parseSubjectSummary(in bytes: [UInt8], range: Range<Int>) -> String? {
        var cursor = range.lowerBound
        var commonName: String?
        var orgName: String?

        while cursor < range.upperBound {
            guard let rdnSet = try? readElement(in: bytes, at: cursor, limit: range.upperBound) else {
                break
            }
            cursor = rdnSet.fullRange.upperBound
            guard rdnSet.tag == 0x31 else { continue } // SET

            var atvCursor = rdnSet.contentRange.lowerBound
            while atvCursor < rdnSet.contentRange.upperBound {
                guard let atvSeq = try? readElement(in: bytes, at: atvCursor, limit: rdnSet.contentRange.upperBound) else {
                    break
                }
                atvCursor = atvSeq.fullRange.upperBound
                guard atvSeq.tag == 0x30,
                      let oidElem = try? readElement(in: bytes, at: atvSeq.contentRange.lowerBound, limit: atvSeq.contentRange.upperBound),
                      oidElem.tag == 0x06,
                      let valElem = try? readElement(in: bytes, at: oidElem.fullRange.upperBound, limit: atvSeq.contentRange.upperBound) else {
                    continue
                }
                let oidBytes = Array(bytes[oidElem.contentRange])
                let valString = decodeDirectoryString(tag: valElem.tag, bytes: bytes[valElem.contentRange])?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if oidBytes == commonNameOID, let valString, !valString.isEmpty {
                    commonName = valString
                } else if oidBytes == organizationOID, let valString, !valString.isEmpty {
                    orgName = valString
                }
            }
        }
        return commonName ?? orgName
    }

    private static func parseBasicConstraintsCA(in bytes: [UInt8], extensionsWrapperRange: Range<Int>) -> Bool {
        guard let extSeq = try? readElement(in: bytes, at: extensionsWrapperRange.lowerBound, limit: extensionsWrapperRange.upperBound),
              extSeq.tag == 0x30 else {
            return false
        }
        var cursor = extSeq.contentRange.lowerBound
        while cursor < extSeq.contentRange.upperBound {
            guard let ext = try? readElement(in: bytes, at: cursor, limit: extSeq.contentRange.upperBound) else {
                break
            }
            cursor = ext.fullRange.upperBound
            guard ext.tag == 0x30,
                  let oidElem = try? readElement(in: bytes, at: ext.contentRange.lowerBound, limit: ext.contentRange.upperBound),
                  oidElem.tag == 0x06 else {
                continue
            }
            if Array(bytes[oidElem.contentRange]) != basicConstraintsOID {
                continue
            }
            var innerCursor = oidElem.fullRange.upperBound
            guard var nextElem = try? readElement(in: bytes, at: innerCursor, limit: ext.contentRange.upperBound) else {
                return false
            }
            if nextElem.tag == 0x01 {
                innerCursor = nextElem.fullRange.upperBound
                guard let octets = try? readElement(in: bytes, at: innerCursor, limit: ext.contentRange.upperBound) else {
                    return false
                }
                nextElem = octets
            }
            guard nextElem.tag == 0x04,
                  let bcSeq = try? readElement(in: bytes, at: nextElem.contentRange.lowerBound, limit: nextElem.contentRange.upperBound),
                  bcSeq.tag == 0x30,
                  bcSeq.contentRange.lowerBound < bcSeq.contentRange.upperBound,
                  let caBool = try? readElement(in: bytes, at: bcSeq.contentRange.lowerBound, limit: bcSeq.contentRange.upperBound),
                  caBool.tag == 0x01,
                  let firstByte = bytes[caBool.contentRange].first else {
                return false
            }
            return firstByte != 0x00
        }
        return false
    }
}

/// Deterministic SPKI pinning policy evaluator enforcing anti-MITM invariants:
/// 1. When no pins exist for `(host, port)`, evaluates standard OS CA trust + SSL SAN hostname;
///    if untrusted, rejects with ``UntrustedCertificateInfo`` for L2 TOFU confirmation.
/// 2. When approved pins exist for `(host, port)`:
///    - Leaf pin match (`chain[0]`): enforces validity window AND `SecPolicyCreateSSL(true, host)` SAN verification.
///    - Non-leaf private CA pin match (`chain[idx]`, `idx >= 1`): enforces `basicConstraints.cA == true` +
///      validity window on every intermediate AND injects the matched CA certificate via
///      `SecTrustSetAnchorCertificates` + `SecTrustSetAnchorCertificatesOnly(_, true)` +
///      `SecPolicyCreateSSL(true, host)` to verify full cryptographic chain signatures & leaf SAN!
public enum SPKIPinningEvaluator: Sendable {
    public static func evaluate(
        host: String,
        certificateChainDER: [Data],
        approvedPins: Set<String>,
        now: Date = Date(),
        systemTrustEvaluator: () -> Bool,
        leafHostnameValidator: (() -> Bool)? = nil,
        anchoredCATrustEvaluator: ((Int) -> Bool)? = nil
    ) -> SPKIPinningOutcome {
        let canonicalHost = PairCodeURIValidator.canonicalHost(host)
        guard let leafDER = certificateChainDER.first else {
            return .reject(.emptyCertificateChain(host: canonicalHost))
        }

        let leafInfo: CertificateInspection
        do {
            leafInfo = try X509SPKIExtractor.inspect(certificateDER: leafDER)
        } catch {
            return .reject(.invalidCertificateDER)
        }

        let normalizedPins = Set(
            approvedPins
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )

        if !normalizedPins.isEmpty {
            // 1. Exact leaf SPKI match: check leaf validity window AND SSL SAN hostname policy.
            if normalizedPins.contains(leafInfo.spkiSHA256) {
                guard isWithinValidityWindow(leafInfo, at: now) else {
                    return .reject(.expiredOrNotYetValid(host: canonicalHost, spkiSHA256: leafInfo.spkiSHA256))
                }
                if let leafHostnameValidator, !leafHostnameValidator() {
                    return .reject(
                        .pinMismatch(
                            SPKIPinMismatchInfo(
                                host: canonicalHost,
                                subject: leafInfo.subject,
                                expectedPins: normalizedPins,
                                actualSPKISHA256: leafInfo.spkiSHA256
                            )
                        )
                    )
                }
                return .useCredential
            }

            // 2. Non-leaf CA SPKI match: require CA basicConstraints + validity on every intermediate up to
            // the pinned CA AND cryptographic chain + SAN trust anchored strictly at the matched CA.
            var matchedCAIndex: Int?
            var allIntermediatesValidCA = true
            for (offset, certDER) in certificateChainDER.dropFirst().enumerated() {
                let chainIndex = offset + 1
                guard let info = try? X509SPKIExtractor.inspect(certificateDER: certDER),
                      info.isCA,
                      isWithinValidityWindow(info, at: now) else {
                    allIntermediatesValidCA = false
                    break
                }
                if normalizedPins.contains(info.spkiSHA256) {
                    if allIntermediatesValidCA {
                        matchedCAIndex = chainIndex
                    }
                    break
                }
            }

            if let caIndex = matchedCAIndex, isWithinValidityWindow(leafInfo, at: now) {
                let trustPassed = anchoredCATrustEvaluator?(caIndex) ?? systemTrustEvaluator()
                if trustPassed {
                    return .useCredential
                }
            }

            return .reject(
                .pinMismatch(
                    SPKIPinMismatchInfo(
                        host: canonicalHost,
                        subject: leafInfo.subject,
                        expectedPins: normalizedPins,
                        actualSPKISHA256: leafInfo.spkiSHA256
                    )
                )
            )
        }

        // No pins configured for host: evaluate standard OS trust store.
        if systemTrustEvaluator() {
            return .performDefaultHandling
        }

        return .reject(
            .untrustedCertificate(
                UntrustedCertificateInfo(
                    host: canonicalHost,
                    subject: leafInfo.subject,
                    spkiSHA256: leafInfo.spkiSHA256,
                    validUntil: leafInfo.notAfter
                )
            )
        )
    }

    /// Evaluates a live Apple `SecTrust` handshake object with real `SecPolicyCreateSSL(true, host)`
    /// SAN hostname checking and `SecTrustSetAnchorCertificates` private-CA anchoring.
    public static func evaluateServerTrust(
        _ serverTrust: SecTrust,
        host: String,
        approvedPins: Set<String>,
        now: Date? = nil
    ) -> SPKIPinningOutcome {
        let canonicalHost = PairCodeURIValidator.canonicalHost(host)
        guard let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate],
              !chain.isEmpty else {
            return .reject(.emptyCertificateChain(host: canonicalHost))
        }
        let chainDER = chain.map { SecCertificateCopyData($0) as Data }
        let evaluationDate = now ?? Date()

        return evaluate(
            host: canonicalHost,
            certificateChainDER: chainDER,
            approvedPins: approvedPins,
            now: evaluationDate,
            systemTrustEvaluator: {
                evaluateSSLTrust(
                    certificates: chain,
                    anchors: nil,
                    host: canonicalHost,
                    verifyDate: now
                )
            },
            leafHostnameValidator: {
                evaluateSSLTrust(
                    certificates: [chain[0]],
                    anchors: [chain[0]],
                    host: canonicalHost,
                    verifyDate: now
                )
            },
            anchoredCATrustEvaluator: { caIndex in
                guard caIndex < chain.count else { return false }
                let subChain = Array(chain[0...caIndex])
                let anchorCA = chain[caIndex]
                return evaluateSSLTrust(
                    certificates: subChain,
                    anchors: [anchorCA],
                    host: canonicalHost,
                    verifyDate: now
                )
            }
        )
    }

    private static func evaluateSSLTrust(
        certificates: [SecCertificate],
        anchors: [SecCertificate]?,
        host: String,
        verifyDate: Date?
    ) -> Bool {
        let sslPolicy = SecPolicyCreateSSL(true, host as CFString)
        var scopedTrust: SecTrust?
        let createStatus = SecTrustCreateWithCertificates(
            certificates as CFArray,
            sslPolicy,
            &scopedTrust
        )
        guard createStatus == errSecSuccess, let trust = scopedTrust else {
            return false
        }
        if let anchors {
            guard SecTrustSetAnchorCertificates(trust, anchors as CFArray) == errSecSuccess,
                  SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess else {
                return false
            }
        }
        if let verifyDate {
            _ = SecTrustSetVerifyDate(trust, verifyDate as CFDate)
        }
        return SecTrustEvaluateWithError(trust, nil)
    }

    private static func isWithinValidityWindow(_ info: CertificateInspection, at now: Date) -> Bool {
        guard let notBefore = info.notBefore, let notAfter = info.notAfter else {
            return false
        }
        return now >= notBefore && now <= notAfter
    }
}

/// `URLSessionDelegate` implementing per-server `(canonicalHost, port)` SPKI SHA-256 pinning,
/// private-CA `SecTrust` anchoring, leaf SAN hostname verification, and thread-safe FIFO
/// per-host TLS rejection queueing for concurrent requests.
// safety-audit: NSObject subclass required by URLSessionDelegate; all mutable state is guarded by OSAllocatedUnfairLock.
public final class SPKIPinningDelegate: NSObject, URLSessionDelegate, SPKIPinRegistrarProtocol, @unchecked Sendable {
    private struct HostPortKey: Sendable, Hashable {
        let host: String
        let port: Int
    }

    private struct EndpointBinding: Sendable, Hashable {
        let host: String
        let port: Int?
    }

    private struct State: Sendable {
        var pinsByServerID: [String: Set<String>] = [:]
        var endpointByServerID: [String: EndpointBinding] = [:]
        var pinsByHostPort: [HostPortKey: Set<String>] = [:]
        var pinsByHostFallback: [String: Set<String>] = [:]
        var errorQueueByHost: [String: [SPKIPinningError]] = [:]
    }

    private static let maxQueuedErrorsPerHost = 32

    private let state = OSAllocatedUnfairLock<State>(initialState: State())
    private let credentialVault: (any CredentialVaultProtocol)?

    public init(credentialVault: (any CredentialVaultProtocol)? = nil) {
        self.credentialVault = credentialVault
        super.init()
    }

    public func registerPins(_ pins: Set<String>, for serverID: String, host: String) async throws {
        try await registerPins(pins, for: serverID, host: host, port: nil)
    }

    public func registerPin(host: String, port: Int?, spkiSHA256: String) async throws {
        let binding = Self.parseEndpointBinding(rawHost: host, explicitPort: port)
        let trimmedPin = spkiSHA256.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !binding.host.isEmpty, !trimmedPin.isEmpty else { return }
        let serverKey: String
        if let resolvedPort = binding.port, resolvedPort > 0 {
            serverKey = "\(binding.host):\(resolvedPort)"
        } else {
            serverKey = binding.host
        }
        var existing = (try? await pins(for: serverKey)) ?? []
        existing.insert(trimmedPin)
        try await registerPins(existing, for: serverKey, host: binding.host, port: binding.port)
    }

    public func registerPins(
        _ pins: Set<String>,
        for serverID: String,
        host: String,
        port: Int?
    ) async throws {
        let binding = Self.parseEndpointBinding(rawHost: host, explicitPort: port)
        let normalizedPins = Set(
            pins.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )

        if let credentialVault {
            try await credentialVault.saveSPKIPins(normalizedPins, for: serverID)
        }

        state.withLock { store in
            store.pinsByServerID[serverID] = normalizedPins
            store.endpointByServerID[serverID] = binding
            Self.rebuildHostIndex(&store)
        }
    }

    public func pins(for serverID: String) async throws -> Set<String> {
        let cached = state.withLock { $0.pinsByServerID[serverID] }
        if let cached {
            return cached
        }
        if let credentialVault {
            let persisted = try await credentialVault.readSPKIPins(for: serverID)
            if !persisted.isEmpty {
                state.withLock { store in
                    store.pinsByServerID[serverID] = persisted
                    Self.rebuildHostIndex(&store)
                }
            }
            return persisted
        }
        return []
    }

    public func clearPins(for serverID: String) async throws {
        if let credentialVault {
            try await credentialVault.saveSPKIPins([], for: serverID)
        }
        state.withLock { store in
            store.pinsByServerID.removeValue(forKey: serverID)
            store.endpointByServerID.removeValue(forKey: serverID)
            Self.rebuildHostIndex(&store)
        }
    }

    /// Loads persisted SPKI pins for `serverID` from the credential vault into the
    /// synchronous TLS challenge lookup table for `(canonicalHost, port)`.
    public func hydratePinsFromVault(serverID: String, host: String, port: Int? = nil) async throws {
        guard let credentialVault else { return }
        let persisted = try await credentialVault.readSPKIPins(for: serverID)
        let binding = Self.parseEndpointBinding(rawHost: host, explicitPort: port)
        state.withLock { store in
            store.pinsByServerID[serverID] = persisted
            store.endpointByServerID[serverID] = binding
            Self.rebuildHostIndex(&store)
        }
    }

    public func approvedPins(forHost host: String, port: Int? = nil) -> Set<String> {
        let binding = Self.parseEndpointBinding(rawHost: host, explicitPort: port)
        return state.withLock { store in
            if let resolvedPort = binding.port, resolvedPort > 0 {
                let key = HostPortKey(host: binding.host, port: resolvedPort)
                if let exact = store.pinsByHostPort[key], !exact.isEmpty {
                    return exact
                }
            }
            if let fallback = store.pinsByHostFallback[binding.host], !fallback.isEmpty {
                return fallback
            }
            if binding.port == nil {
                // Host-only inspection query aggregates port-specific registrations when no portless rule exists
                var combined: Set<String> = []
                for (key, pins) in store.pinsByHostPort where key.host == binding.host {
                    combined.formUnion(pins)
                }
                return combined
            }
            return []
        }
    }

    /// Pops the oldest queued TLS rejection for `host` in FIFO order so concurrent failing
    /// requests each receive their exact `SPKIPinningError` without racing a single slot.
    public func consumeLastTLSError(forHost host: String) -> SPKIPinningError? {
        let canonical = PairCodeURIValidator.canonicalHost(host)
        return state.withLock { store in
            guard var queue = store.errorQueueByHost[canonical], !queue.isEmpty else {
                return nil
            }
            let first = queue.removeFirst()
            if queue.isEmpty {
                store.errorQueueByHost.removeValue(forKey: canonical)
            } else {
                store.errorQueueByHost[canonical] = queue
            }
            return first
        }
    }

    public func peekLastTLSError(forHost host: String) -> SPKIPinningError? {
        let canonical = PairCodeURIValidator.canonicalHost(host)
        return state.withLock { $0.errorQueueByHost[canonical]?.first }
    }

    public func recordTLSError(_ error: SPKIPinningError, forHost host: String) {
        let canonical = PairCodeURIValidator.canonicalHost(host)
        state.withLock { store in
            var queue = store.errorQueueByHost[canonical] ?? []
            if queue.count >= Self.maxQueuedErrorsPerHost {
                queue.removeFirst()
            }
            queue.append(error)
            store.errorQueueByHost[canonical] = queue
        }
    }

    // MARK: - URLSessionDelegate

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        let canonicalHost = PairCodeURIValidator.canonicalHost(challenge.protectionSpace.host)
        let challengePort = challenge.protectionSpace.port > 0 ? challenge.protectionSpace.port : nil
        let approved = approvedPins(forHost: canonicalHost, port: challengePort)

        let outcome = SPKIPinningEvaluator.evaluateServerTrust(
            serverTrust,
            host: canonicalHost,
            approvedPins: approved
        )

        switch outcome {
        case .useCredential:
            state.withLock { _ = $0.errorQueueByHost.removeValue(forKey: canonicalHost) }
            completionHandler(.useCredential, URLCredential(trust: serverTrust))

        case .performDefaultHandling:
            state.withLock { _ = $0.errorQueueByHost.removeValue(forKey: canonicalHost) }
            completionHandler(.performDefaultHandling, nil)

        case let .reject(pinningError):
            recordTLSError(pinningError, forHost: canonicalHost)
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    private static func parseEndpointBinding(rawHost: String, explicitPort: Int?) -> EndpointBinding {
        let trimmed = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("://"), let components = URLComponents(string: trimmed), let parsedHost = components.host {
            let resolvedPort = explicitPort ?? components.port
            return EndpointBinding(host: PairCodeURIValidator.canonicalHost(parsedHost), port: resolvedPort)
        }
        if explicitPort == nil,
           !trimmed.hasPrefix("["),
           trimmed.filter({ $0 == ":" }).count == 1 {
            let parts = trimmed.split(separator: ":", maxSplits: 1)
            if parts.count == 2, let inlinePort = Int(parts[1]), (1...65_535).contains(inlinePort) {
                return EndpointBinding(host: PairCodeURIValidator.canonicalHost(String(parts[0])), port: inlinePort)
            }
        }
        if explicitPort == nil,
           trimmed.hasPrefix("["),
           let closeBracket = trimmed.firstIndex(of: "]") {
            let inside = String(trimmed[trimmed.index(after: trimmed.startIndex)..<closeBracket])
            let remainder = trimmed[trimmed.index(after: closeBracket)...]
            if remainder.hasPrefix(":"), let inlinePort = Int(remainder.dropFirst()), (1...65_535).contains(inlinePort) {
                return EndpointBinding(host: PairCodeURIValidator.canonicalHost(inside), port: inlinePort)
            }
        }
        return EndpointBinding(host: PairCodeURIValidator.canonicalHost(trimmed), port: explicitPort)
    }

    private static func rebuildHostIndex(_ store: inout State) {
        var rebuiltPortMap: [HostPortKey: Set<String>] = [:]
        var rebuiltHostFallback: [String: Set<String>] = [:]
        for (serverID, binding) in store.endpointByServerID {
            guard !binding.host.isEmpty, let pins = store.pinsByServerID[serverID], !pins.isEmpty else {
                continue
            }
            if let port = binding.port, port > 0 {
                rebuiltPortMap[HostPortKey(host: binding.host, port: port), default: []].formUnion(pins)
            } else {
                rebuiltHostFallback[binding.host, default: []].formUnion(pins)
            }
        }
        store.pinsByHostPort = rebuiltPortMap
        store.pinsByHostFallback = rebuiltHostFallback
    }
}
