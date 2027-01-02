import FDBCore
import Foundation

public enum PairURIRejectionReason: String, Sendable, Equatable, Hashable {
    case malformedURI
    case unsupportedScheme
    case unsupportedHost
    case unsupportedVersion
    case missingOrigin
    case missingCode
    case invalidCodeFormat
    case missingHostID
    case invalidHostID
    case missingHostSigningKey
    case invalidHostSigningKey
    case insecureOriginScheme
    case userinfoNotAllowed
    case originHasPathOrQuery
    case invalidOriginHost
    case invalidOriginPort
    case invalidSPKIPin
}

public enum PairRouteKind: String, Sendable, Equatable, Hashable, CaseIterable {
    case tailscale
    case lan
    case directWss
    case relay
}

/// Structured confirmation card metadata extracted from a validated `fdb://pair` URI
/// so UI layers MUST show an explicit confirmation card before connecting (anti-ClawJacked).
public struct PairConfirmationMetadata: Sendable, Equatable, Hashable {
    public let protocolVersion: Int, hostID: String?, hostIdShortFingerprint: String, relayHostDisplay: String?, directOriginsCount: Int, requiresExplicitUserConfirmation: Bool
    public init(protocolVersion: Int, hostID: String?, hostIdShortFingerprint: String, relayHostDisplay: String?, directOriginsCount: Int, requiresExplicitUserConfirmation: Bool = true) {
        self.protocolVersion = protocolVersion; self.hostID = hostID; self.hostIdShortFingerprint = hostIdShortFingerprint
        self.relayHostDisplay = relayHostDisplay; self.directOriginsCount = max(0, directOriginsCount); self.requiresExplicitUserConfirmation = requiresExplicitUserConfirmation
    }
}

public struct ParsedPairURI: Sendable, Equatable, Hashable, CustomStringConvertible {
    public let protocolVersion: Int
    public let origin: String
    public let code: String
    public let spkiPin: String?
    public let lanOrigin: String?
    public let tailscaleOrigin: String?
    public let hostID: String?
    public let hostSigningPublicKey: String?
    public let directOrigins: [String]
    public let relayOrigin: String?
    public let confirmationMetadata: PairConfirmationMetadata

    public init(
        origin: String,
        code: String,
        spkiPin: String? = nil,
        lanOrigin: String? = nil,
        tailscaleOrigin: String? = nil,
        protocolVersion: Int = 1,
        hostID: String? = nil,
        hostSigningPublicKey: String? = nil,
        directOrigins: [String]? = nil,
        relayOrigin: String? = nil
    ) {
        self.protocolVersion = protocolVersion
        self.origin = origin
        self.code = code
        self.spkiPin = spkiPin
        self.lanOrigin = lanOrigin
        self.tailscaleOrigin = tailscaleOrigin
        self.hostID = hostID
        self.hostSigningPublicKey = hostSigningPublicKey
        self.relayOrigin = relayOrigin
        let resolvedDirect = directOrigins ?? Self.collectDirectOrigins(ts: tailscaleOrigin, lan: lanOrigin, origin: origin, relay: relayOrigin)
        self.directOrigins = resolvedDirect
        self.confirmationMetadata = PairCodeURIValidator.buildConfirmationMetadata(
            protocolVersion: protocolVersion,
            hostID: hostID,
            hostSigningPublicKey: hostSigningPublicKey,
            primaryOrigin: origin,
            directOrigins: resolvedDirect,
            relayOrigin: relayOrigin
        )
    }

    private static func collectDirectOrigins(ts: String?, lan: String?, origin: String, relay: String?) -> [String] {
        var list: [String] = []
        var seen: Set<String> = []
        if let ts, seen.insert(ts).inserted { list.append(ts) }
        if let lan, seen.insert(lan).inserted { list.append(lan) }
        if origin != relay, seen.insert(origin).inserted { list.append(origin) }
        return list
    }

    public var description: String {
        let spkiSummary = spkiPin == nil ? "nil" : "[PRESENT]"
        let skSummary = hostSigningPublicKey == nil ? "nil" : "[PRESENT]"
        return "ParsedPairURI(v=\(protocolVersion), id=\(hostID ?? "nil"), origin=\(origin), code=[REDACTED], sk=\(skSummary), spkiPin=\(spkiSummary), lan=\(lanOrigin ?? "nil"), tailscale=\(tailscaleOrigin ?? "nil"), relay=\(relayOrigin ?? "nil"))"
    }

    /// Returns all validated candidate origins ordered by 4-tier preference (Tailscale -> LAN -> Direct WSS -> Relay).
    public var candidateOrigins: [(origin: String, kind: PairRouteKind)] {
        var result: [(String, PairRouteKind)] = []
        var seen: Set<String> = []
        for item in ([tailscaleOrigin, lanOrigin].compactMap { $0 } + directOrigins + (origin != relayOrigin ? [origin] : [])) {
            if seen.insert(item).inserted {
                result.append((item, PairCodeURIValidator.classifyRouteKind(origin: item, isRelay: false)))
            }
        }
        if let relay = relayOrigin, seen.insert(relay).inserted {
            result.append((relay, .relay))
        }
        return result.sorted { PairCodeURIValidator.routeKindRank($0.1) < PairCodeURIValidator.routeKindRank($1.1) }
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

        if let rawVersion = params["v"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawVersion.isEmpty {
            if rawVersion == "2" {
                return validateV2(params: params, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP)
            }
            guard rawVersion == "1" else {
                return .invalid(.unsupportedVersion)
            }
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
            let validatedLAN = validateOptionalCandidateOrigin(
                params["lan"] ?? params["lan_origin"],
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
            )
            let validatedTailscale = validateOptionalCandidateOrigin(
                params["tailscale"] ?? params["ts_origin"],
                allowDebugLoopbackHTTP: allowDebugLoopbackHTTP
            )
            return .valid(
                ParsedPairURI(
                    origin: normalizedOrigin,
                    code: rawCode,
                    spkiPin: validatedSPKI,
                    lanOrigin: validatedLAN,
                    tailscaleOrigin: validatedTailscale
                )
            )
        case let .invalid(reason):
            return .invalid(reason)
        }
    }

    /// Returns true if `host` is a container/VM virtual bridge IPv4 address (Docker/Podman/Colima/Lima/
    /// VirtualBox/link-local) that should be excluded from direct LAN candidate racing.
    public static func isContainerBridgeHost(_ rawHost: String) -> Bool {
        let host = canonicalHost(rawHost)
        guard let octets = parseIPv4Octets(host) else {
            return false
        }
        let a = octets.0
        let b = octets.1
        let c = octets.2
        if a == 127 || a == 0 || (a == 169 && b == 254) {
            return true
        }
        // Docker/Podman default 172.17-31.0.0/16, macOS VM 192.168.64-65.0/24, VirtualBox 10.0.2.0/24, benchmark 198.18.0.0/15
        if a == 172 && (17...31).contains(b) {
            return true
        }
        if a == 192 && b == 168 && (c == 64 || c == 65) {
            return true
        }
        if a == 10 && b == 0 && c == 2 {
            return true
        }
        if a == 198 && (b == 18 || b == 19) {
            return true
        }
        return false
    }

    /// Returns true if `host` belongs to Tailscale CGNAT (`100.64.0.0/10`), Tailscale IPv6 (`fd7a:115c:a1e0::/48`),
    /// or MagicDNS (`.ts.net`).
    public static func isTailscaleHost(_ rawHost: String) -> Bool {
        let host = canonicalHost(rawHost)
        if host.hasSuffix(".ts.net") || host.hasPrefix("fd7a:115c:a1e0:") {
            return true
        }
        guard let octets = parseIPv4Octets(host) else {
            return false
        }
        return octets.0 == 100 && (64...127).contains(octets.1)
    }

    /// Returns true if `host` is a non-bridge private LAN host (RFC 1918, `.local`, or ULA IPv6).
    public static func isPrivateLANHost(_ rawHost: String) -> Bool {
        let host = canonicalHost(rawHost)
        if isContainerBridgeHost(host) || isTailscaleHost(host) {
            return false
        }
        if host.hasSuffix(".local") {
            return true
        }
        if host.contains(":") && (host.hasPrefix("fd") || host.hasPrefix("fc")) {
            return true
        }
        guard let octets = parseIPv4Octets(host) else {
            return false
        }
        return octets.0 == 10
            || (octets.0 == 192 && octets.1 == 168)
            || (octets.0 == 172 && octets.1 == 16)
    }

    /// Classifies a validated origin string into `.tailscale`, `.lan`, `.directWss`, or `.relay`.
    public static func classifyRouteKind(origin: String, isRelay: Bool = false) -> PairRouteKind {
        if isRelay {
            return .relay
        }
        guard let components = URLComponents(string: origin),
              let rawHost = components.host else {
            return .directWss
        }
        if isTailscaleHost(rawHost) {
            return .tailscale
        }
        if isPrivateLANHost(rawHost) {
            return .lan
        }
        return .directWss
    }

    /// Validates an optional direct-route candidate origin, dropping container-bridge hosts fail-closed.
    public static func validateDirectRouteOrigin(
        _ rawOrigin: String,
        allowDebugLoopbackHTTP: Bool = false,
        allowE2EEWebSocket: Bool = false
    ) -> OriginValidationResult {
        switch validateOrigin(rawOrigin, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: allowE2EEWebSocket) {
        case let .valid(normalized):
            if let host = URLComponents(string: normalized)?.host,
               isContainerBridgeHost(host) {
                return .invalid(.invalidOriginHost)
            }
            return .valid(normalized)
        case let .invalid(reason):
            return .invalid(reason)
        }
    }

    static func validateOptionalCandidateOrigin(
        _ raw: String?,
        allowDebugLoopbackHTTP: Bool,
        allowE2EEWebSocket: Bool = false
    ) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        switch validateDirectRouteOrigin(trimmed, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: allowE2EEWebSocket) {
        case let .valid(normalized):
            return normalized
        case .invalid:
            return nil
        }
    }

    private static func parseIPv4Octets(_ host: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4,
              let a = UInt8(parts[0]),
              let b = UInt8(parts[1]),
              let c = UInt8(parts[2]),
              let d = UInt8(parts[3]) else {
            return nil
        }
        return (a, b, c, d)
    }

    public static func validateOrigin(
        _ rawOrigin: String,
        allowDebugLoopbackHTTP: Bool = false,
        allowE2EEWebSocket: Bool = false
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
        case "https", "wss":
            break
        case "ws":
            guard allowE2EEWebSocket else {
                return .invalid(.insecureOriginScheme)
            }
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
            let isDefaultPort = ((scheme == "https" || scheme == "wss") && port == 443)
                || ((scheme == "http" || scheme == "ws") && port == 80)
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

    static func isValidPairCode(_ code: String) -> Bool {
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
