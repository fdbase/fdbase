import Foundation

/// Validated query parameter parsed from a controlled `/api/v1/ext/routes/<slug>/...` endpoint.
public struct ExtensionRouteQueryParam: Sendable, Equatable, Hashable {
    public let name: String
    public let value: String

    public init(name: String, value: String) {
        self.name = name
        self.value = value
    }
}

/// Canonical, security-validated relative plugin proxy route (`/api/v1/ext/routes/<slug>/<subpath>`).
public struct ValidatedToneIREndpoint: Sendable, Equatable, Hashable {
    public let slug: String
    public let subpath: String
    public let normalizedPath: String
    public let queryParams: [ExtensionRouteQueryParam]

    public init(
        slug: String,
        subpath: String,
        normalizedPath: String,
        queryParams: [ExtensionRouteQueryParam] = []
    ) {
        self.slug = slug
        self.subpath = subpath
        self.normalizedPath = normalizedPath
        self.queryParams = queryParams
    }
}

/// Validation outcome for `tone_ir_endpoint` or controlled plugin action proxy paths.
public enum ToneIREndpointValidationResult: Sendable, Equatable, Hashable {
    case valid(ValidatedToneIREndpoint)
    case invalid(reason: String)

    public var isValid: Bool {
        if case .valid = self { return true }
        return false
    }

    public var validated: ValidatedToneIREndpoint? {
        if case let .valid(value) = self { return value }
        return nil
    }
}

/// Shared security validator for `tone_ir_endpoint` and plugin-scoped proxy action routes.
///
/// Enforces the 6-repo mobile plugin contract:
/// - Strictly relative path under `/api/v1/ext/routes/<slug>/...` (at least one subpath segment).
/// - Rejects absolute URLs (`http:`, `https:`, `javascript:`, etc.), protocol-relative `//`,
///   backslashes, control characters, malformed/nested percent-encoding, dot-segments (`..`/`.`),
///   fragments (`#`), userinfo (`@`), and cross-plugin slug spoofing when `expectedExtensionID` is provided.
public enum ToneIREndpointValidator: Sendable {
    public static let maxLength = 2048

    private static let pluginPrefixSegments = ["api", "v1", "ext", "plugins"]
    private static let legacyPrefixTail = "routes"

    public static func validate(
        _ rawPath: String?,
        expectedExtensionID: String? = nil
    ) -> ToneIREndpointValidationResult {
        guard let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return .invalid(reason: "tone_ir_endpoint is empty")
        }
        guard trimmed.count <= maxLength else {
            return .invalid(reason: "tone_ir_endpoint exceeds maximum length")
        }
        guard !trimmed.contains("#") else {
            return .invalid(reason: "tone_ir_endpoint must not contain a fragment ('#')")
        }
        guard trimmed.hasPrefix("/") else {
            return .invalid(reason: "tone_ir_endpoint must be a relative path starting with '/api/v1/ext/plugins/'")
        }
        guard !trimmed.hasPrefix("//") else {
            return .invalid(reason: "Protocol-relative tone_ir_endpoint '//' is forbidden")
        }

        // Iteratively decode up to 3 rounds to catch single/double-encoded traversal,
        // backslashes, control chars, or scheme smuggling.
        var variants: [String] = [trimmed]
        var current = trimmed
        for _ in 0..<3 {
            guard let decoded = FDBDeepLinkParser.safePercentDecode(current) else {
                return .invalid(reason: "tone_ir_endpoint contains malformed percent-encoding or control characters")
            }
            if decoded == current {
                break
            }
            variants.append(decoded)
            current = decoded
        }
        if let extra = FDBDeepLinkParser.safePercentDecode(current), extra != current {
            return .invalid(reason: "tone_ir_endpoint contains excessive nested percent-encoding")
        }

        for candidate in variants {
            if candidate.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) {
                return .invalid(reason: "tone_ir_endpoint contains illegal control characters")
            }
            if candidate.contains("\\") {
                return .invalid(reason: "tone_ir_endpoint contains illegal backslashes")
            }
            if candidate.contains("://") {
                return .invalid(reason: "Absolute URLs are forbidden in tone_ir_endpoint")
            }
            let lower = candidate.lowercased()
            if lower.contains("<script") || lower.contains("javascript:") || lower.contains("vbscript:") || lower.contains("data:text/html") {
                return .invalid(reason: "tone_ir_endpoint contains forbidden XSS vector")
            }
        }

        let querySplit = trimmed.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let rawPathPart = String(querySplit[0])
        let rawQueryPart: String? = querySplit.count > 1 ? String(querySplit[1]) : nil

        if rawPathPart.contains("//") || rawPathPart.contains("@") || rawPathPart.contains(":") {
            return .invalid(reason: "tone_ir_endpoint path contains forbidden delimiters")
        }

        // Inspect both raw and iteratively decoded path parts for dot-segments or empty segments.
        for candidate in variants {
            let candidatePath = candidate
                .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first
                .map(String.init) ?? candidate
            if candidatePath.contains("//") || candidatePath.contains("\\") {
                return .invalid(reason: "tone_ir_endpoint path contains forbidden slash sequence")
            }
            let body = candidatePath.hasPrefix("/") ? String(candidatePath.dropFirst()) : candidatePath
            let rawSegs = body.split(separator: "/", omittingEmptySubsequences: false)
            for seg in rawSegs {
                if seg.isEmpty || seg == "." || seg == ".." {
                    return .invalid(reason: "tone_ir_endpoint must not contain empty or traversal segments")
                }
            }
        }

        let rawPathBody = String(rawPathPart.dropFirst())
        let rawSegments = rawPathBody.split(separator: "/", omittingEmptySubsequences: false)
        var decodedSegments: [String] = []
        decodedSegments.reserveCapacity(rawSegments.count)
        for seg in rawSegments {
            guard !seg.isEmpty,
                  let decoded = FDBDeepLinkParser.safePercentDecode(String(seg)),
                  !decoded.isEmpty,
                  decoded != ".",
                  decoded != "..",
                  !decoded.contains("/"),
                  !decoded.contains("\\"),
                  !decoded.contains("?"),
                  !decoded.contains("#"),
                  !decoded.contains("@") else {
                return .invalid(reason: "tone_ir_endpoint contains an unsafe path segment")
            }
            decodedSegments.append(decoded)
        }

        // Must be /api/v1/ext/plugins/<slug>/<subpath> (also accepts legacy manifest segment 'routes')
        let prefix4 = Array(decodedSegments.prefix(4))
        let isCanonicalPrefix = prefix4 == pluginPrefixSegments
        let isLegacyManifestPrefix = decodedSegments.count >= 6
            && decodedSegments[0] == "api"
            && decodedSegments[1] == "v1"
            && decodedSegments[2] == "ext"
            && decodedSegments[3] == legacyPrefixTail
        guard decodedSegments.count >= 6, (isCanonicalPrefix || isLegacyManifestPrefix) else {
            return .invalid(reason: "tone_ir_endpoint must match /api/v1/ext/plugins/<slug>/http")
        }

        let slug = decodedSegments[4]
        guard isValidPluginSlug(slug) else {
            return .invalid(reason: "tone_ir_endpoint plugin slug '\(slug)' is invalid")
        }

        if let expectedExtensionID {
            let normalizedExpected = UIManifestSlot.normalizeExtensionSlug(expectedExtensionID)
            guard !normalizedExpected.isEmpty, slug == normalizedExpected else {
                return .invalid(
                    reason: "tone_ir_endpoint slug '\(slug)' does not match slot extension '\(normalizedExpected)'"
                )
            }
        }

        let subSegments = Array(decodedSegments.dropFirst(5))
        guard !subSegments.isEmpty else {
            return .invalid(reason: "tone_ir_endpoint must include a plugin route subpath")
        }

        var queryParams: [ExtensionRouteQueryParam] = []
        if let rawQueryPart, !rawQueryPart.isEmpty {
            for pair in rawQueryPart.split(separator: "&", omittingEmptySubsequences: true) {
                let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                guard let name = FDBDeepLinkParser.safePercentDecode(String(kv[0])),
                      !name.isEmpty else {
                    return .invalid(reason: "tone_ir_endpoint contains malformed query parameter")
                }
                let rawVal = kv.count > 1 ? String(kv[1]) : ""
                guard let val = FDBDeepLinkParser.safePercentDecode(rawVal) else {
                    return .invalid(reason: "tone_ir_endpoint contains malformed query value")
                }
                queryParams.append(ExtensionRouteQueryParam(name: name, value: val))
            }
        }

        let rawSubpath = subSegments.joined(separator: "/")
        let subpath: String
        if rawSubpath == "http",
           let pathParam = queryParams.first(where: { $0.name == "path" })?.value {
            let trimmedSub = pathParam.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            subpath = trimmedSub.isEmpty ? rawSubpath : trimmedSub
        } else {
            subpath = rawSubpath
        }
        let normalizedBase = "/api/v1/ext/plugins/\(slug)/http"
        let normalizedPath: String
        if let rawQueryPart, !rawQueryPart.isEmpty {
            normalizedPath = "\(normalizedBase)?\(rawQueryPart)"
        } else {
            normalizedPath = normalizedBase
        }

        return .valid(
            ValidatedToneIREndpoint(
                slug: slug,
                subpath: subpath,
                normalizedPath: normalizedPath,
                queryParams: queryParams
            )
        )
    }

    public static func isValidPluginSlug(_ slug: String) -> Bool {
        guard !slug.isEmpty, slug.count <= 64 else { return false }
        let scalars = Array(slug.unicodeScalars)
        guard let first = scalars.first, first.value >= 0x61 && first.value <= 0x7A else {
            return false
        }
        for scalar in scalars.dropFirst() {
            let v = scalar.value
            let isLower = v >= 0x61 && v <= 0x7A
            let isDigit = v >= 0x30 && v <= 0x39
            let isHyphen = v == 0x2D
            if !isLower && !isDigit && !isHyphen {
                return false
            }
        }
        return true
    }
}

/// Parsed canonical `action://<namespace>/<action_type>` URI for host Ontology Action execution.
public struct OntologyActionURI: Sendable, Equatable, Hashable {
    public let namespace: String
    public let actionType: String
    public let rawURI: String

    public init(namespace: String, actionType: String) {
        self.namespace = namespace
        self.actionType = actionType
        self.rawURI = "action://\(namespace)/\(actionType)"
    }

    public static func parse(_ raw: String) -> OntologyActionURI? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("action://") else { return nil }
        let remainder = String(trimmed.dropFirst("action://".count))
        let parts = remainder.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let ns = String(parts[0])
        let act = String(parts[1])
        guard isValidIdentifier(ns), isValidIdentifier(act) else { return nil }
        return OntologyActionURI(namespace: ns, actionType: act)
    }

    private static func isValidIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        let scalars = Array(value.unicodeScalars)
        guard let first = scalars.first, first.value >= 0x61 && first.value <= 0x7A else {
            return false
        }
        for scalar in scalars.dropFirst() {
            let v = scalar.value
            let isLower = v >= 0x61 && v <= 0x7A
            let isDigit = v >= 0x30 && v <= 0x39
            let isUnderscore = v == 0x5F
            if !isLower && !isDigit && !isUnderscore {
                return false
            }
        }
        return true
    }
}

/// Request DTO for `POST /api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute`.
public struct OntologyActionExecuteRequest: Sendable, Codable, Equatable, Hashable {
    public let parameters: [String: AnyJSONValue]
    public let dryRun: Bool

    public init(parameters: [String: AnyJSONValue] = [:], dryRun: Bool = false) {
        self.parameters = parameters
        self.dryRun = dryRun
    }

    enum CodingKeys: String, CodingKey {
        case parameters
        case dryRun = "dry_run"
    }
}

/// Response DTO matching `fdbased` `modontology.ActionExecuteResult`.
public struct OntologyActionExecuteResponse: Sendable, Codable, Equatable, Hashable {
    public let executionID: String
    public let actionURI: String?
    public let namespace: String?
    public let actionType: String?
    public let status: String
    public let requiresApproval: Bool
    public let approvalID: String?
    public let error: String?

    public init(
        executionID: String = "",
        actionURI: String? = nil,
        namespace: String? = nil,
        actionType: String? = nil,
        status: String = "succeeded",
        requiresApproval: Bool = false,
        approvalID: String? = nil,
        error: String? = nil
    ) {
        self.executionID = executionID
        self.actionURI = actionURI
        self.namespace = namespace
        self.actionType = actionType
        self.status = status
        self.requiresApproval = requiresApproval
        self.approvalID = approvalID
        self.error = error
    }

    public var isPendingApproval: Bool {
        requiresApproval || status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "pending_approval"
    }

    enum CodingKeys: String, CodingKey {
        case executionID = "execution_id"
        case actionURI = "action_uri"
        case namespace
        case actionType = "action_type"
        case status
        case requiresApproval = "requires_approval"
        case approvalID = "approval_id"
        case error
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        executionID = ResilientDecode.stringOrInt(from: container, forKey: .executionID) ?? ""
        actionURI = try container.decodeIfPresent(String.self, forKey: .actionURI)
        namespace = try container.decodeIfPresent(String.self, forKey: .namespace)
        actionType = try container.decodeIfPresent(String.self, forKey: .actionType)
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "succeeded"
        requiresApproval = try container.decodeIfPresent(Bool.self, forKey: .requiresApproval) ?? false
        approvalID = ResilientDecode.stringOrInt(from: container, forKey: .approvalID)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

/// Calm L0 execution outcome surfaced after dispatching a Tone IR action or form submission.
public enum ToneIRActionOutcome: Sendable, Equatable, Hashable {
    case succeeded(message: String)
    case loadedDocument(document: ToneIRDocument, message: String)
    case pendingApproval(approvalID: String?, message: String)
    case failed(error: HumanError)
}
