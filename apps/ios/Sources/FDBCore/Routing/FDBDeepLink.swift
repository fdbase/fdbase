import Foundation

/// Canonical `fdb://` deep links shared across features and `FDBAppShell`.
/// Secrets (`code`) are strictly redacted in `description`.
public enum FDBDeepLink: Sendable, Codable, Equatable, Hashable, CustomStringConvertible {
    case pair(origin: String, code: String, spki: String? = nil)
    case authCallback(code: String?, state: String?, error: String?)
    case hub
    case chat(conversationID: String? = nil)
    case approvals
    case approvalDetail(approvalID: String)
    case spaces
    case spaceDetail(slug: String)
    case spaceFile(slug: String, path: String)
    case spaceKB(slug: String, path: String? = nil)
    case spaceTable(slug: String, tableID: String? = nil)
    case spaceOntology(slug: String, subpath: String? = nil)
    case spaceMemory(slug: String, entryID: String? = nil)
    case kb(spaceSlug: String? = nil, path: String? = nil)
    case tables(spaceSlug: String? = nil, tableID: String? = nil)
    case calendar(eventID: String? = nil)
    case ontology(spaceSlug: String? = nil, namespace: String? = nil, objectType: String? = nil, objectID: String? = nil)
    case bots(spaceID: String? = nil, threadID: String? = nil, botID: String? = nil)
    case memory(spaceSlug: String? = nil, entryID: String? = nil)
    case settings

    public var description: String {
        switch self {
        case let .pair(origin, _, spki):
            let spkiSummary = spki == nil ? "nil" : "[PRESENT]"
            return "FDBDeepLink.pair(origin=\(origin), code=[REDACTED], spki=\(spkiSummary))"
        case let .authCallback(code, state, error):
            let codeSummary = code == nil ? "nil" : "[REDACTED]"
            let stateSummary = state == nil ? "nil" : "[PRESENT]"
            return "FDBDeepLink.authCallback(code=\(codeSummary), state=\(stateSummary), error=\(error ?? "nil"))"
        case .hub:
            return "FDBDeepLink.hub"
        case let .chat(conversationID):
            return "FDBDeepLink.chat(conversationID=\(conversationID ?? "nil"))"
        case .approvals:
            return "FDBDeepLink.approvals"
        case let .approvalDetail(approvalID):
            return "FDBDeepLink.approvalDetail(approvalID=\(approvalID))"
        case .spaces:
            return "FDBDeepLink.spaces"
        case let .spaceDetail(slug):
            return "FDBDeepLink.spaceDetail(slug=\(slug))"
        case let .spaceFile(slug, path):
            return "FDBDeepLink.spaceFile(slug=\(slug), path=\(path))"
        case let .spaceKB(slug, path):
            return "FDBDeepLink.spaceKB(slug=\(slug), path=\(path ?? "nil"))"
        case let .spaceTable(slug, tableID):
            return "FDBDeepLink.spaceTable(slug=\(slug), tableID=\(tableID ?? "nil"))"
        case let .spaceOntology(slug, subpath):
            return "FDBDeepLink.spaceOntology(slug=\(slug), subpath=\(subpath ?? "nil"))"
        case let .spaceMemory(slug, entryID):
            return "FDBDeepLink.spaceMemory(slug=\(slug), entryID=\(entryID ?? "nil"))"
        case let .kb(spaceSlug, path):
            return "FDBDeepLink.kb(spaceSlug=\(spaceSlug ?? "nil"), path=\(path ?? "nil"))"
        case let .tables(spaceSlug, tableID):
            return "FDBDeepLink.tables(spaceSlug=\(spaceSlug ?? "nil"), tableID=\(tableID ?? "nil"))"
        case let .calendar(eventID):
            return "FDBDeepLink.calendar(eventID=\(eventID ?? "nil"))"
        case let .ontology(spaceSlug, namespace, objectType, objectID):
            return "FDBDeepLink.ontology(spaceSlug=\(spaceSlug ?? "nil"), namespace=\(namespace ?? "nil"), objectType=\(objectType ?? "nil"), objectID=\(objectID ?? "nil"))"
        case let .bots(spaceID, threadID, botID):
            return "FDBDeepLink.bots(spaceID=\(spaceID ?? "nil"), threadID=\(threadID ?? "nil"), botID=\(botID ?? "nil"))"
        case let .memory(spaceSlug, entryID):
            return "FDBDeepLink.memory(spaceSlug=\(spaceSlug ?? "nil"), entryID=\(entryID ?? "nil"))"
        case .settings:
            return "FDBDeepLink.settings"
        }
    }
}

public enum FDBDeepLinkParser: Sendable {
    public static func parse(_ url: URL) -> FDBDeepLink? {
        parse(url.absoluteString)
    }

    public static func parse(_ rawURI: String) -> FDBDeepLink? {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 4096 else { return nil }
        guard !containsASCIIControlCharacters(trimmed) else { return nil }

        // Split scheme://rest manually so malformed percent-encoding in query/path
        // is strictly validated instead of silently mangled or crashed.
        guard let schemeRange = trimmed.range(of: "://") else { return nil }
        let scheme = trimmed[..<schemeRange.lowerBound].lowercased()
        guard scheme == "fdb" else { return nil }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let withoutFragment = afterScheme.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? afterScheme
        let querySplit = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let authorityAndPath = String(querySplit[0])
        let rawQuery: String? = querySplit.count > 1 ? String(querySplit[1]) : nil

        let pathSplit = authorityAndPath.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        let rawHost = String(pathSplit[0])
        guard let decodedHost = safePercentDecode(rawHost)?.lowercased(),
              isSafePathComponent(decodedHost) else {
            return nil
        }

        let rawPath = pathSplit.count > 1 ? String(pathSplit[1]) : ""
        var segments: [String] = []
        for rawSegment in rawPath.split(separator: "/", omittingEmptySubsequences: true) {
            guard let decoded = safePercentDecode(String(rawSegment)),
                  isSafePathComponent(decoded) else {
                return nil
            }
            segments.append(decoded)
        }

        guard let query = parseQuery(rawQuery) else {
            return nil
        }

        if decodedHost == "pair" {
            guard let rawOrigin = ResilientDecode.nonBlank(query["origin"] ?? query["server"]),
                  let canonicalOrigin = normalizePairOrigin(rawOrigin),
                  let code = ResilientDecode.nonBlank(query["code"]),
                  !containsASCIIControlCharacters(code) else {
                return nil
            }
            let spki = ResilientDecode.nonBlank(query["spki"])
            if let spki, containsASCIIControlCharacters(spki) {
                return nil
            }
            return .pair(origin: canonicalOrigin, code: code, spki: spki)
        }

        if decodedHost == "auth", segments.first?.lowercased() == "callback" {
            let code = ResilientDecode.nonBlank(query["code"])
            let state = ResilientDecode.nonBlank(query["state"])
            let error = ResilientDecode.nonBlank(query["error"])
            guard code != nil || error != nil else { return nil }
            return .authCallback(code: code, state: state, error: error)
        }

        // Disambiguate `fdb://spaces/<slug>/...` sub-resource paths before generic space-scoped routes
        // unless `fdb://spaces/vfs/...` explicitly addresses a space literally named `"spaces"`.
        if decodedHost == "spaces", segments.count >= 2, !isCanonicalSpaceResourceRoot(segments[0]) {
            let targetSlug = segments[0]
            let tail = Array(segments.dropFirst())
            if let scoped = parseSpaceScopedResource(spaceSlug: targetSlug, segments: tail) {
                return scoped
            }
            return .spaceFile(slug: targetSlug, path: tail.joined(separator: "/"))
        }

        // Canonical upstream space-scoped URIs:
        // fdb://<space>/vfs/file/<path...>, fdb://<space>/kb[/<path...>],
        // fdb://<space>/tables[/<id>], fdb://<space>/ontology[/<rest...>],
        // fdb://<space>/approvals/approval/<id>, fdb://<space>/chat[/<convID>]
        if let spaceScoped = parseSpaceScopedResource(spaceSlug: decodedHost, segments: segments) {
            return spaceScoped
        }

        switch decodedHost {
        case "hub":
            return segments.isEmpty ? .hub : nil

        case "chat":
            guard segments.count <= 1 else { return nil }
            return .chat(conversationID: segments.first)

        case "approvals":
            guard segments.count <= 1 else { return nil }
            if let id = segments.first {
                return .approvalDetail(approvalID: id)
            }
            return .approvals

        case "spaces":
            if let slug = segments.first {
                return .spaceDetail(slug: slug)
            }
            return .spaces

        case "kb":
            let slug = segments.first ?? ResilientDecode.nonBlank(query["space"])
            let pathFromSegments: String? = segments.count > 1 ? segments.dropFirst().joined(separator: "/") : nil
            let filePath = ResilientDecode.nonBlank(query["path"] ?? query["file"]) ?? pathFromSegments
            return .kb(spaceSlug: slug, path: filePath)

        case "tables":
            let spaceSlug = ResilientDecode.nonBlank(query["space"] ?? query["space_slug"])
            let tableID = segments.first ?? ResilientDecode.nonBlank(query["table"] ?? query["table_id"])
            return .tables(spaceSlug: spaceSlug, tableID: tableID)

        case "calendar":
            let eventID = segments.first ?? ResilientDecode.nonBlank(query["event"] ?? query["event_id"])
            return .calendar(eventID: eventID)

        case "ontology":
            let spaceSlug = segments.first ?? ResilientDecode.nonBlank(query["space"] ?? query["space_slug"])
            let namespace = (segments.count >= 2 ? segments[1] : nil) ?? ResilientDecode.nonBlank(query["namespace"])
            let objectType = (segments.count >= 3 ? segments[2] : nil) ?? ResilientDecode.nonBlank(query["object_type"])
            let objectID = (segments.count >= 4 ? segments[3] : nil) ?? ResilientDecode.nonBlank(query["object_id"])
            return .ontology(spaceSlug: spaceSlug, namespace: namespace, objectType: objectType, objectID: objectID)

        case "bots":
            let spaceID = ResilientDecode.nonBlank(query["space"] ?? query["space_id"])
            let threadID = segments.first ?? ResilientDecode.nonBlank(query["thread"] ?? query["thread_id"])
            let botID = ResilientDecode.nonBlank(query["bot"] ?? query["bot_id"])
            return .bots(spaceID: spaceID, threadID: threadID, botID: botID)

        case "memory":
            let spaceSlug = segments.first ?? ResilientDecode.nonBlank(query["space"] ?? query["space_slug"])
            let entryID = (segments.count >= 2 ? segments[1] : nil) ?? ResilientDecode.nonBlank(query["entry"] ?? query["entry_id"])
            return .memory(spaceSlug: spaceSlug, entryID: entryID)

        case "settings":
            return segments.isEmpty ? .settings : nil

        default:
            return nil
        }
    }

    private static func isCanonicalSpaceResourceRoot(_ segment: String) -> Bool {
        switch segment.lowercased() {
        case "vfs", "kb", "tables", "ontology", "memory", "approvals", "chat", "bots":
            return true
        default:
            return false
        }
    }

    private static func parseSpaceScopedResource(spaceSlug: String, segments: [String]) -> FDBDeepLink? {
        guard let head = segments.first?.lowercased() else { return nil }
        switch head {
        case "vfs":
            if segments.count >= 3, segments[1].lowercased() == "file" {
                let filePath = segments.dropFirst(2).joined(separator: "/")
                return filePath.isEmpty ? nil : .spaceFile(slug: spaceSlug, path: filePath)
            }
            if segments.count == 1 {
                return .spaceDetail(slug: spaceSlug)
            }
            if segments[1].lowercased() == "file" {
                return nil
            }
            return .spaceKB(slug: spaceSlug, path: segments.dropFirst().joined(separator: "/"))

        case "kb":
            let subpath = segments.count > 1 ? segments.dropFirst().joined(separator: "/") : nil
            return .spaceKB(slug: spaceSlug, path: subpath)

        case "tables":
            let tableID = segments.count > 1 ? segments.dropFirst().joined(separator: "/") : nil
            return .spaceTable(slug: spaceSlug, tableID: tableID)

        case "ontology":
            // Support canonical Ontology object URIs:
            // fdb://<space>/ontology/<objectType>/<namespace>:<objectID>
            if segments.count >= 3,
               !segments[1].isEmpty,
               !segments[2].isEmpty {
                let objectType = segments[1]
                let resourceParts = segments[2].split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                if resourceParts.count == 2, !resourceParts[0].isEmpty, !resourceParts[1].isEmpty {
                    return .ontology(
                        spaceSlug: spaceSlug,
                        namespace: String(resourceParts[0]),
                        objectType: objectType,
                        objectID: String(resourceParts[1])
                    )
                }
            }
            let subpath = segments.count > 1 ? segments.dropFirst().joined(separator: "/") : nil
            return .spaceOntology(slug: spaceSlug, subpath: subpath)

        case "memory":
            let entryID = segments.count > 1 ? segments.dropFirst().joined(separator: "/") : nil
            return .spaceMemory(slug: spaceSlug, entryID: entryID)

        case "workspace-calendar":
            if segments.count >= 3,
               segments[1].lowercased() == "event",
               !segments[2].isEmpty {
                return .calendar(eventID: segments[2])
            }
            return nil

        case "approvals":
            if segments.count == 3, segments[1].lowercased() == "approval", !segments[2].isEmpty {
                return .approvalDetail(approvalID: segments[2])
            }
            if segments.count == 1, spaceSlug != "approvals" {
                return .approvals
            }
            return nil

        case "chat":
            if spaceSlug != "chat" {
                guard segments.count <= 2 else { return nil }
                return .chat(conversationID: segments.count == 2 ? segments[1] : nil)
            }
            return nil

        case "bots":
            if spaceSlug != "bots" {
                guard segments.count <= 2 else { return nil }
                return .bots(spaceID: spaceSlug, threadID: segments.count == 2 ? segments[1] : nil, botID: nil)
            }
            return nil

        default:
            return nil
        }
    }

    /// Strict RFC 3986 percent-decoding that rejects malformed escape sequences such as `%ZZ` or trailing `%`.
    /// Preserves literal `+` (e.g. Base64 SPKI pins and RFC 3986 paths) without converting it to spaces.
    public static func safePercentDecode(_ input: String) -> String? {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(input.utf8.count)
        let scalars = Array(input.utf8)
        var idx = 0
        while idx < scalars.count {
            let byte = scalars[idx]
            if byte == 0x25 { // '%'
                guard idx + 2 < scalars.count,
                      let high = hexNibble(scalars[idx + 1]),
                      let low = hexNibble(scalars[idx + 2]) else {
                    return nil
                }
                bytes.append((high << 4) | low)
                idx += 3
            } else {
                bytes.append(byte)
                idx += 1
            }
        }
        guard let decoded = String(bytes: bytes, encoding: .utf8),
              !containsASCIIControlCharacters(decoded) else {
            return nil
        }
        return decoded
    }

    /// Strips surrounding RFC 3986 IPv6 brackets (`[::1]` -> `::1`) and lowercases the host
    /// so `URLComponents.host` and `URLAuthenticationChallenge.protectionSpace.host` use identical keys.
    public static func canonicalizeHost(_ rawHost: String) -> String {
        var cleaned = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if cleaned.hasPrefix("[") && cleaned.hasSuffix("]") && cleaned.count > 2 {
            cleaned.removeFirst()
            cleaned.removeLast()
        }
        return cleaned
    }

    /// Validates and canonicalizes a `fdb://pair` server origin strictly as `scheme://host[:port]`.
    /// Rejects userinfo (`@`), non-root paths, queries, fragments, control characters, and
    /// non-loopback plaintext `http://` origins.
    public static func normalizePairOrigin(_ rawOrigin: String) -> String? {
        let trimmed = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !containsASCIIControlCharacters(trimmed),
              !trimmed.contains("@"),
              !trimmed.contains("\\"),
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let rawHost = components.host?.lowercased(),
              !rawHost.isEmpty else {
            return nil
        }
        let bareHost = canonicalizeHost(rawHost)
        guard !bareHost.isEmpty,
              !bareHost.contains("["),
              !bareHost.contains("]") else {
            return nil
        }
        guard components.user == nil,
              components.password == nil,
              components.percentEncodedQuery == nil,
              components.percentEncodedFragment == nil else {
            return nil
        }
        let path = components.percentEncodedPath
        guard path.isEmpty || path == "/" else {
            return nil
        }

        if scheme == "https" {
            // Allowed for all valid HTTPS hosts.
        } else if scheme == "http" {
            guard isLoopbackHost(bareHost) else {
                return nil
            }
        } else {
            return nil
        }

        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        if let port = components.port {
            guard (1...65_535).contains(port) else { return nil }
            let isDefaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            return isDefaultPort ? "\(scheme)://\(formattedHost)" : "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    private static func parseQuery(_ rawQuery: String?) -> [String: String]? {
        guard let rawQuery, !rawQuery.isEmpty else { return [:] }
        var result: [String: String] = [:]
        for pair in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let key = safePercentDecode(String(parts[0])) else {
                return nil
            }
            let rawValue = parts.count > 1 ? String(parts[1]) : ""
            guard let value = safePercentDecode(rawValue) else {
                return nil
            }
            result[key] = value
        }
        return result
    }

    private static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30       // '0'...'9'
        case 0x41...0x46: return byte - 0x41 + 10  // 'A'...'F'
        case 0x61...0x66: return byte - 0x61 + 10  // 'a'...'f'
        default: return nil
        }
    }

    private static func containsASCIIControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    private static func isSafePathComponent(_ component: String) -> Bool {
        guard !component.isEmpty,
              !containsASCIIControlCharacters(component),
              component != ".",
              component != "..",
              !component.contains("/"),
              !component.contains("\\"),
              !component.contains("..") else {
            return false
        }
        return true
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }
}
