import FDBCore
import Foundation

public enum PairURIRejectionReason: String, Sendable, Equatable, Hashable {
    case malformedURI
    case unsupportedScheme
    case unsupportedHost
    case missingOrigin
    case missingCode
    case invalidCodeFormat
    case insecureOriginScheme
    case userinfoNotAllowed
    case originHasPathOrQuery
    case invalidOriginHost
    case invalidOriginPort
    case invalidSPKIPin
}

public struct ParsedPairURI: Sendable, Equatable, Hashable, CustomStringConvertible {
    public let origin: String
    public let code: String
    public let spkiPin: String?

    public init(origin: String, code: String, spkiPin: String? = nil) {
        self.origin = origin
        self.code = code
        self.spkiPin = spkiPin
    }

    public var description: String {
        let spkiSummary = spkiPin == nil ? "nil" : "[PRESENT]"
        return "ParsedPairURI(origin=\(origin), code=[REDACTED], spkiPin=\(spkiSummary))"
    }
}

public enum OriginValidationResult: Sendable, Equatable, Hashable {
    case valid(String)
    case invalid(PairURIRejectionReason)
}

public enum PairURIValidationResult: Sendable, Equatable, Hashable {
    case valid(ParsedPairURI)
    case invalid(PairURIRejectionReason)
}

/// Validates `fdb://pair?origin=...&code=...` deep links and server origins against
/// scheme injection (`javascript:`, `data:`), userinfo spoofing (`https://evil@good`),
/// malformed percent-encoding (`%ZZ`), IPv6 bracket corruption, and cleartext HTTP
/// (permitted only for explicit debug loopback hosts).
public enum PairCodeURIValidator: Sendable {
    private static let loopbackHosts: Set<String> = [
        "127.0.0.1",
        "10.0.2.2",
        "localhost",
        "::1",
        "0:0:0:0:0:0:0:1",
    ]

    private static let forbiddenSchemePrefixes: [String] = [
        "javascript:",
        "data:",
        "file:",
        "vbscript:",
        "intent:",
    ]

    /// Strips any outer RFC 3986 IPv6 brackets (`[...]`) and lowercases the host string
    /// so IPv6 literals from `URLComponents.host` (`"[::1]"`) and `URL.host` (`"::1"`)
    /// normalize to the exact same canonical representation (`"::1"`).
    public static func canonicalHost(_ rawHost: String) -> String {
        var cleaned = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if cleaned.hasPrefix("[") && cleaned.hasSuffix("]"), cleaned.count >= 2 {
            cleaned.removeFirst()
            cleaned.removeLast()
        }
        return cleaned
    }

    public static func validate(
        _ rawURI: String,
        allowDebugLoopbackHTTP: Bool = false
    ) -> PairURIValidationResult {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 4096, !containsControlCharacters(trimmed) else {
            return .invalid(.malformedURI)
        }

        let lowered = trimmed.lowercased()
        if forbiddenSchemePrefixes.contains(where: { lowered.hasPrefix($0) }) {
            return .invalid(.unsupportedScheme)
        }

        guard let schemeRange = trimmed.range(of: "://") else {
            return .invalid(.malformedURI)
        }
        let scheme = trimmed[..<schemeRange.lowerBound].lowercased()
        guard scheme == "fdb" else {
            return .invalid(.unsupportedScheme)
        }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let withoutFragment = afterScheme.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? afterScheme
        let queryParts = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let authorityAndPath = String(queryParts[0])
        if authorityAndPath.contains("@") {
            return .invalid(.userinfoNotAllowed)
        }

        let hostParts = authorityAndPath.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard let decodedHost = FDBDeepLinkParser.safePercentDecode(String(hostParts[0]))?.lowercased(),
              decodedHost == "pair" else {
            return .invalid(.unsupportedHost)
        }

        let rawQuery: String? = queryParts.count > 1 ? String(queryParts[1]) : nil
        guard let params = parseStrictQuery(rawQuery) else {
            return .invalid(.malformedURI)
        }

        let rawOrigin = (params["origin"] ?? params["server"])?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let rawOrigin, !rawOrigin.isEmpty else {
            return .invalid(.missingOrigin)
        }

        let rawCode = params["code"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let rawCode, !rawCode.isEmpty else {
            return .invalid(.missingCode)
        }
        guard isValidPairCode(rawCode) else {
            return .invalid(.invalidCodeFormat)
        }

        var validatedSPKI: String?
        if let rawSPKI = params["spki"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawSPKI.isEmpty {
            guard X509SPKIExtractor.isValidSPKIPin(rawSPKI) else {
                return .invalid(.invalidSPKIPin)
            }
            validatedSPKI = rawSPKI
        }

        switch validateOrigin(rawOrigin, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP) {
        case let .valid(normalizedOrigin):
            return .valid(ParsedPairURI(origin: normalizedOrigin, code: rawCode, spkiPin: validatedSPKI))
        case let .invalid(reason):
            return .invalid(reason)
        }
    }

    public static func validateOrigin(
        _ rawOrigin: String,
        allowDebugLoopbackHTTP: Bool = false
    ) -> OriginValidationResult {
        let trimmed = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !containsControlCharacters(trimmed),
              !trimmed.contains(where: { $0.isWhitespace }),
              !trimmed.contains("\\") else {
            return .invalid(.malformedURI)
        }

        let lowered = trimmed.lowercased()
        if forbiddenSchemePrefixes.contains(where: { lowered.hasPrefix($0) }) {
            return .invalid(.insecureOriginScheme)
        }
        if trimmed.contains("@") {
            return .invalid(.userinfoNotAllowed)
        }

        guard let components = URLComponents(string: trimmed) else {
            return .invalid(.malformedURI)
        }

        if components.user != nil || components.password != nil {
            return .invalid(.userinfoNotAllowed)
        }
        if components.percentEncodedQuery != nil || components.percentEncodedFragment != nil {
            return .invalid(.originHasPathOrQuery)
        }
        let path = components.percentEncodedPath
        if !path.isEmpty && path != "/" {
            return .invalid(.originHasPathOrQuery)
        }
        if path.contains("..") {
            return .invalid(.originHasPathOrQuery)
        }

        guard let scheme = components.scheme?.lowercased(), !scheme.isEmpty else {
            return .invalid(.insecureOriginScheme)
        }
        guard let rawHost = components.host, !rawHost.isEmpty else {
            return .invalid(.invalidOriginHost)
        }

        let bareHost = canonicalHost(rawHost)
        guard !bareHost.isEmpty,
              !bareHost.contains("["),
              !bareHost.contains("]") else {
            return .invalid(.invalidOriginHost)
        }

        switch scheme {
        case "https":
            break
        case "http":
            guard allowDebugLoopbackHTTP, loopbackHosts.contains(bareHost) else {
                return .invalid(.insecureOriginScheme)
            }
        default:
            return .invalid(.insecureOriginScheme)
        }

        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        if let port = components.port {
            guard (1...65_535).contains(port) else {
                return .invalid(.invalidOriginPort)
            }
            let isDefaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            let normalized = isDefaultPort
                ? "\(scheme)://\(formattedHost)"
                : "\(scheme)://\(formattedHost):\(port)"
            return .valid(normalized)
        }
        return .valid("\(scheme)://\(formattedHost)")
    }

    private static func parseStrictQuery(_ rawQuery: String?) -> [String: String]? {
        guard let rawQuery, !rawQuery.isEmpty else { return [:] }
        var map: [String: String] = [:]
        for pair in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let key = FDBDeepLinkParser.safePercentDecode(String(parts[0])) else {
                return nil
            }
            let rawValue = parts.count > 1 ? String(parts[1]) : ""
            guard let value = FDBDeepLinkParser.safePercentDecode(rawValue) else {
                return nil
            }
            map[key] = value
        }
        return map
    }

    private static func isValidPairCode(_ code: String) -> Bool {
        guard (6...256).contains(code.count) else { return false }
        for scalar in code.unicodeScalars {
            let v = scalar.value
            let isUpper = (0x41...0x5A).contains(v)
            let isLower = (0x61...0x7A).contains(v)
            let isDigit = (0x30...0x39).contains(v)
            let isAllowedPunct = v == 0x2E || v == 0x5F || v == 0x7E || v == 0x2D // . _ ~ -
            if !(isUpper || isLower || isDigit || isAllowedPunct) {
                return false
            }
        }
        return true
    }

    private static func containsControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }
}
