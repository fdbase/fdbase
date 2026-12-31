import FDBCore
import Foundation
#if canImport(Network)
import Network
#endif

/// Zero-config LAN workspace discovered via Bonjour (`_fdbase._tcp`).
public struct DiscoveredLANWorkspace: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { origin }
    public let displayName: String
    public let hostLabel: String
    public let origin: String

    public init(displayName: String, hostLabel: String, origin: String) {
        self.displayName = displayName
        self.hostLabel = hostLabel
        self.origin = origin
    }
}

/// Testable LAN workspace discovery abstraction (`_fdbase._tcp` mDNS / Bonjour).
public protocol LANDiscoveryBrowserProtocol: Sendable {
    func discoverWorkspaces() -> AsyncStream<[DiscoveredLANWorkspace]>
}

/// Live Apple `Network` framework Bonjour browser for `_fdbase._tcp`.
public struct BonjourLANDiscoveryBrowser: LANDiscoveryBrowserProtocol, Sendable {
    public static let serviceType = "_fdbase._tcp"

    private let serviceName: String

    public init(serviceName: String = BonjourLANDiscoveryBrowser.serviceType) {
        self.serviceName = serviceName
    }

    public func discoverWorkspaces() -> AsyncStream<[DiscoveredLANWorkspace]> {
        #if canImport(Network)
        let targetService = serviceName
        return AsyncStream { continuation in
            let queue = DispatchQueue(label: "com.fdbase.ios.lan-discovery")
            let descriptor = NWBrowser.Descriptor.bonjourWithTXTRecord(type: targetService, domain: nil)
            let parameters = NWParameters.tcp
            parameters.includePeerToPeer = false
            let browser = NWBrowser(for: descriptor, using: parameters)

            browser.browseResultsChangedHandler = { results, _ in
                let mapped = Self.parseBrowseResults(results)
                continuation.yield(mapped)
            }

            browser.stateUpdateHandler = { state in
                switch state {
                case .failed, .cancelled:
                    continuation.finish()
                default:
                    break
                }
            }

            continuation.onTermination = { _ in
                browser.cancel()
            }

            browser.start(queue: queue)
        }
        #else
        return AsyncStream { continuation in
            continuation.finish()
        }
        #endif
    }

    #if canImport(Network)
    static func parseBrowseResults(_ results: Set<NWBrowser.Result>) -> [DiscoveredLANWorkspace] {
        var items: [DiscoveredLANWorkspace] = []
        var seenOrigins: Set<String> = []

        for result in results {
            guard case let .service(name, _, domain, _) = result.endpoint else {
                continue
            }

            var txtMap: [String: String] = [:]
            if case let .bonjour(txtRecord) = result.metadata {
                txtMap = txtRecord.dictionary
            }

            guard let resolved = resolveWorkspace(serviceName: name, domain: domain, txt: txtMap),
                  seenOrigins.insert(resolved.origin).inserted else {
                continue
            }
            items.append(resolved)
        }

        return items.sorted {
            if $0.displayName != $1.displayName {
                return $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending
            }
            return $0.origin < $1.origin
        }
    }
    #endif

    public static func resolveWorkspace(
        serviceName: String,
        domain: String = "local.",
        txt: [String: String]
    ) -> DiscoveredLANWorkspace? {
        let cleanTitle = (txt["org_name"] ?? txt["name"] ?? serviceName)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let candidateOrigin: String
        if let explicitOrigin = txt["origin"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicitOrigin.isEmpty {
            candidateOrigin = explicitOrigin
        } else {
            let cleanHost: String
            if let explicitHost = txt["host"]?.trimmingCharacters(in: .whitespacesAndNewlines),
               !explicitHost.isEmpty {
                cleanHost = explicitHost.trimmingCharacters(in: CharacterSet(charactersIn: "."))
            } else {
                let sanitizedService = sanitizeDNSLabel(serviceName)
                guard !sanitizedService.isEmpty else { return nil }
                let cleanDomain = domain.trimmingCharacters(in: CharacterSet(charactersIn: ". \t\n"))
                cleanHost = cleanDomain.isEmpty ? "\(sanitizedService).local" : "\(sanitizedService).\(cleanDomain)"
            }

            if let rawPort = txt["port"]?.trimmingCharacters(in: .whitespacesAndNewlines),
               let port = Int(rawPort),
               (1...65_535).contains(port),
               port != 443 {
                candidateOrigin = "https://\(cleanHost):\(port)"
            } else {
                candidateOrigin = "https://\(cleanHost)"
            }
        }

        guard let normalized = FDBDeepLinkParser.normalizePairOrigin(candidateOrigin) else {
            return nil
        }
        let hostLabel = URLComponents(string: normalized)?.host?.lowercased() ?? normalized
        let displayName = cleanTitle.isEmpty ? hostLabel : cleanTitle
        return DiscoveredLANWorkspace(
            displayName: displayName,
            hostLabel: hostLabel,
            origin: normalized
        )
    }

    private static func sanitizeDNSLabel(_ raw: String) -> String {
        let allowed = raw.lowercased().map { ch -> Character in
            if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-") {
                return ch
            }
            return "-"
        }
        let joined = String(allowed)
            .replacingOccurrences(of: "--", with: "-")
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return joined
    }
}
