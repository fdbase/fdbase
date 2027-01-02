import CryptoKit
import Foundation

extension PairCodeURIValidator {
    static func routeKindRank(_ kind: PairRouteKind) -> Int {
        switch kind { case .tailscale: return 0; case .lan: return 1; case .directWss: return 2; case .relay: return 3 }
    }

    static func validateV2(params: [String: String], allowDebugLoopbackHTTP: Bool) -> PairURIValidationResult {
        guard let rawHostID = params["id"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawHostID.isEmpty else { return .invalid(.missingHostID) }
        guard isValidHostID(rawHostID) else { return .invalid(.invalidHostID) }
        guard let sk = params["sk"]?.trimmingCharacters(in: .whitespacesAndNewlines), !sk.isEmpty else { return .invalid(.missingHostSigningKey) }
        guard decodeEd25519PublicKeyBytes(sk) != nil else { return .invalid(.invalidHostSigningKey) }
        guard let code = params["code"]?.trimmingCharacters(in: .whitespacesAndNewlines), !code.isEmpty else { return .invalid(.missingCode) }
        guard isValidPairCode(code) else { return .invalid(.invalidCodeFormat) }
        var spki: String?
        if let rawSPKI = params["spki"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawSPKI.isEmpty {
            guard X509SPKIExtractor.isValidSPKIPin(rawSPKI) else { return .invalid(.invalidSPKIPin) }
            spki = rawSPKI
        }
        var rawDirect: [String] = []
        if let rawURLs = params["urls"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawURLs.isEmpty {
            for part in rawURLs.split(separator: ",", omittingEmptySubsequences: false) {
                let item = String(part).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !item.isEmpty else { return .invalid(.malformedURI) }
                rawDirect.append(item)
            }
        }
        if let extra = (params["origin"] ?? params["server"])?.trimmingCharacters(in: .whitespacesAndNewlines), !extra.isEmpty { rawDirect.append(extra) }
        var directOrigins: [String] = [], seen: Set<String> = []
        for rawItem in rawDirect {
            switch validateOrigin(rawItem, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: true) {
            case let .valid(norm):
                if let host = URLComponents(string: norm)?.host, isContainerBridgeHost(host) { continue }
                if seen.insert(norm).inserted { directOrigins.append(norm) }
            case let .invalid(reason): return .invalid(reason)
            }
        }
        for key in ["lan", "lan_origin", "tailscale", "ts_origin"] {
            if let c = validateOptionalCandidateOrigin(params[key], allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: true), seen.insert(c).inserted { directOrigins.append(c) }
        }
        var relay: String?
        if let rawRelay = params["relay"]?.trimmingCharacters(in: .whitespacesAndNewlines), !rawRelay.isEmpty {
            switch validateOrigin(rawRelay, allowDebugLoopbackHTTP: allowDebugLoopbackHTTP, allowE2EEWebSocket: true) {
            case let .valid(norm): relay = norm
            case let .invalid(reason): return .invalid(reason)
            }
        }
        guard !directOrigins.isEmpty || relay != nil else { return .invalid(.missingOrigin) }
        let sorted = directOrigins.sorted { l, r in let lr = routeKindRank(classifyRouteKind(origin: l)), rr = routeKindRank(classifyRouteKind(origin: r)); return lr != rr ? lr < rr : l < r }
        return .valid(ParsedPairURI(
            origin: sorted.first ?? relay ?? "", code: code, spkiPin: spki,
            lanOrigin: sorted.first { classifyRouteKind(origin: $0) == .lan }, tailscaleOrigin: sorted.first { classifyRouteKind(origin: $0) == .tailscale },
            protocolVersion: 2, hostID: rawHostID, hostSigningPublicKey: sk, directOrigins: sorted, relayOrigin: relay
        ))
    }

    public static func buildConfirmationMetadata(
        protocolVersion: Int, hostID: String?, hostSigningPublicKey: String?, primaryOrigin: String, directOrigins: [String], relayOrigin: String?
    ) -> PairConfirmationMetadata {
        PairConfirmationMetadata(
            protocolVersion: protocolVersion, hostID: hostID,
            hostIdShortFingerprint: computeHostShortFingerprint(hostID: hostID, hostSigningPublicKey: hostSigningPublicKey, fallbackOrigin: primaryOrigin),
            relayHostDisplay: relayOrigin.flatMap(formatHostDisplay(fromOrigin:)),
            directOriginsCount: directOrigins.count, requiresExplicitUserConfirmation: true
        )
    }

    public static func computeHostShortFingerprint(hostID: String?, hostSigningPublicKey: String?, fallbackOrigin: String) -> String {
        var mat = Data()
        if let hostID, !hostID.isEmpty {
            mat.append(Data(hostID.utf8))
            if let sk = hostSigningPublicKey, let skBytes = decodeEd25519PublicKeyBytes(sk) { mat.append(0x00); mat.append(skBytes) }
        } else { mat.append(Data(fallbackOrigin.utf8)) }
        let h = Array(SHA256.hash(data: mat)).prefix(8).map { String(format: "%02X", $0) }
        return "\(h[0])\(h[1])-\(h[2])\(h[3])-\(h[4])\(h[5])-\(h[6])\(h[7])"
    }

    public static func decodeEd25519PublicKeyBytes(_ raw: String) -> Data? {
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.count <= 128 else { return nil }
        if t.count == 64 {
            var out: [UInt8] = []; var idx = t.startIndex
            while idx < t.endIndex {
                let next = t.index(idx, offsetBy: 2)
                guard let b = UInt8(t[idx..<next], radix: 16) else { out.removeAll(); break }
                out.append(b); idx = next
            }
            if out.count == 32 { return Data(out) }
        }
        var b64 = t.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = b64.count % 4; if rem == 1 { return nil }
        if rem > 0 { b64.append(String(repeating: "=", count: 4 - rem)) }
        guard let decoded = Data(base64Encoded: b64), decoded.count == 32 else { return nil }
        return decoded
    }

    private static func formatHostDisplay(fromOrigin origin: String) -> String? {
        guard let c = URLComponents(string: origin), let rawHost = c.host, !rawHost.isEmpty else { return nil }
        let host = canonicalHost(rawHost), fmt = host.contains(":") ? "[\(host)]" : host
        return c.port.map { "\(fmt):\($0)" } ?? fmt
    }

    private static func isValidHostID(_ hostID: String) -> Bool {
        guard (4...128).contains(hostID.count), !hostID.contains("..") else { return false }
        return hostID.unicodeScalars.allSatisfy {
            let v = $0.value
            return (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) || (0x30...0x39).contains(v) || v == 0x2D || v == 0x5F || v == 0x2E || v == 0x3A
        }
    }
}
