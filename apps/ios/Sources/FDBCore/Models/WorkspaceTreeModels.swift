import Foundation

public enum FileTreeNodeKind: String, Sendable, Codable, Equatable, Hashable {
    case file
    case directory
}

/// Wire-level `core.workspace` node kinds returned by `GET /api/v1/spaces/{space_id}/workspace/nodes`.
public enum WorkspaceNodeKind: String, Sendable, Codable, Equatable, Hashable {
    case folder
    case page
    case file
    case table
    case memoryProjectionFolder = "memory_projection_folder"
    case memoryProjectionFile = "memory_projection_file"
    case unknown

    public init(rawWireValue: String?) {
        switch rawWireValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "folder", "dir", "directory":
            self = .folder
        case "page", "pages", "doc", "document":
            self = .page
        case "file", "files", "attachment", "blob":
            self = .file
        case "table", "tables":
            self = .table
        case "memory_projection_folder":
            self = .memoryProjectionFolder
        case "memory_projection_file":
            self = .memoryProjectionFile
        default:
            self = .unknown
        }
    }

    /// True for pure container kinds that should always drill down in the tree.
    public var isContainerKind: Bool {
        self == .folder || self == .memoryProjectionFolder
    }

    /// True for node kinds backed by `/api/v1/kb/documents/{id}`.
    public var isKBDocumentKind: Bool {
        self == .page || self == .file
    }

    /// True for read-only virtual memory projection nodes (`memory/` and `memory/topics/`).
    public var isVirtualMemoryProjection: Bool {
        self == .memoryProjectionFolder || self == .memoryProjectionFile
    }
}

/// Safe parser for `core.workspace` `target_uri` values (`fdb://<space>/<kind>/<id>` and legacy `kb://...`).
public enum WorkspaceTargetURI: Sendable {
    private static let kbLeafResourceSegments: Set<String> = [
        "page", "pages", "file", "files", "doc", "docs", "document", "documents",
    ]
    private static let tableResourceSegments: Set<String> = ["table", "tables"]

    /// Extracts the backing KB `document_id` from a canonical `fdb://` page/file/kb URI,
    /// e.g. `fdb://<space>/page/<doc_id>`, `fdb://<space>/file/<doc_id>`,
    /// `fdb://<space>/kb/doc/<doc_id>`, `fdb://<space>/kb/<doc_id>`, or `fdb://kb/doc/<doc_id>`.
    /// Returns `nil` for non-KB URIs (`table`, `memory-projection`, `folder`, external URLs, or traversal inputs).
    public static func extractKBDocumentID(from rawURI: String?) -> String? {
        guard let parsed = parseFDBSegments(rawURI) else { return nil }
        let segments = parsed.segments
        guard !segments.isEmpty else { return nil }

        // Host-scoped `fdb://kb/doc/<doc_id>` or `fdb://kb/<doc_id>`
        if parsed.host == "kb" {
            if segments.count == 2,
               kbLeafResourceSegments.contains(segments[0].lowercased()),
               isSafeSingleSegment(segments[1]) {
                return segments[1]
            }
            if segments.count == 1,
               !kbLeafResourceSegments.contains(segments[0].lowercased()),
               isSafeSingleSegment(segments[0]) {
                return segments[0]
            }
            return nil
        }

        // Space-scoped `fdb://<space>/page/<doc_id>`, `fdb://<space>/file/<doc_id>`,
        // `fdb://<space>/kb/doc/<doc_id>`, or `fdb://<space>/kb/<doc_id>`.
        if segments.count == 2 {
            let head = segments[0].lowercased()
            let candidate = segments[1]
            if (head == "page" || head == "pages" || head == "file" || head == "files" || head == "kb"),
               !kbLeafResourceSegments.contains(candidate.lowercased()),
               isSafeSingleSegment(candidate) {
                return candidate
            }
            return nil
        }

        if segments.count == 3,
           segments[0].lowercased() == "kb",
           kbLeafResourceSegments.contains(segments[1].lowercased()),
           isSafeSingleSegment(segments[2]) {
            return segments[2]
        }

        return nil
    }

    /// Extracts a validated relative path from legacy `kb://<rel_path>` test/compat URIs.
    public static func extractLegacyKBPath(from rawURI: String?) -> String? {
        guard let trimmed = ResilientDecode.nonBlank(rawURI),
              trimmed.lowercased().hasPrefix("kb://") else {
            return nil
        }
        let remainder = String(trimmed.dropFirst("kb://".count))
        let withoutFragment = remainder.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? remainder
        let withoutQuery = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? withoutFragment
        return SpaceMediaSafetyPolicy.normalizeSpacePath(withoutQuery)
    }

    /// Extracts the backing `table_id` from `fdb://<space>/table/<id>`, `fdb://<space>/tables/<id>`, or `fdb://tables/<id>`.
    public static func extractTableID(from rawURI: String?) -> String? {
        guard let parsed = parseFDBSegments(rawURI) else { return nil }
        let segments = parsed.segments
        if parsed.host == "tables" || parsed.host == "table" {
            if segments.count == 1, isSafeSingleSegment(segments[0]) {
                return segments[0]
            }
            return nil
        }
        if segments.count == 2,
           tableResourceSegments.contains(segments[0].lowercased()),
           isSafeSingleSegment(segments[1]) {
            return segments[1]
        }
        return nil
    }

    /// Extracts the relative projection path (e.g. `memory/MEMORY.md` or `memory/topics/arch.md`)
    /// from `fdb://<space>/memory-projection/<rel_path>`.
    public static func extractMemoryProjectionPath(from rawURI: String?) -> String? {
        guard let parsed = parseFDBSegments(rawURI),
              parsed.segments.count >= 2,
              parsed.segments[0].lowercased() == "memory-projection" else {
            return nil
        }
        let rel = parsed.segments.dropFirst().joined(separator: "/")
        return SpaceMediaSafetyPolicy.normalizeSpacePath(rel)
    }

    /// Resolves a canonical `fdb://` deep link for non-KB workspace nodes (such as `table` or
    /// `memory_projection_file`) so feature views can hand off cleanly to `FDBAppShell`.
    public static func canonicalDeepLink(for node: FileTreeNode, spaceSlug: String) -> String? {
        guard let safeSpace = ResilientDecode.nonBlank(spaceSlug),
              isSafeSingleSegment(safeSpace) else {
            return nil
        }
        switch node.workspaceNodeKind {
        case .table:
            if let tableID = extractTableID(from: node.targetURI) {
                return "fdb://\(safeSpace)/tables/\(tableID)"
            }
            return "fdb://\(safeSpace)/tables"
        case .memoryProjectionFile, .memoryProjectionFolder:
            return "fdb://\(safeSpace)/memory"
        case .unknown:
            if let uri = ResilientDecode.nonBlank(node.targetURI),
               FDBDeepLinkParser.parse(uri) != nil {
                return uri
            }
            return nil
        default:
            return nil
        }
    }

    private struct ParsedFDBURI {
        let host: String
        let segments: [String]
    }

    private static func parseFDBSegments(_ rawURI: String?) -> ParsedFDBURI? {
        guard let trimmed = ResilientDecode.nonBlank(rawURI),
              trimmed.count <= 4096,
              !containsControlCharacters(trimmed),
              let schemeRange = trimmed.range(of: "://") else {
            return nil
        }
        let scheme = trimmed[..<schemeRange.lowerBound].lowercased()
        guard scheme == "fdb" else { return nil }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let withoutFragment = afterScheme.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? afterScheme
        let authorityAndPath = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? withoutFragment
        let parts = authorityAndPath.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard let rawHost = parts.first,
              let decodedHost = FDBDeepLinkParser.safePercentDecode(String(rawHost))?.lowercased(),
              isSafeSingleSegment(decodedHost) else {
            return nil
        }

        let rawPath = parts.count > 1 ? String(parts[1]) : ""
        var decodedSegments: [String] = []
        for rawSeg in rawPath.split(separator: "/", omittingEmptySubsequences: true) {
            guard let decoded = FDBDeepLinkParser.safePercentDecode(String(rawSeg)),
                  isSafeSingleSegment(decoded) else {
                return nil
            }
            decodedSegments.append(decoded)
        }
        return ParsedFDBURI(host: decodedHost, segments: decodedSegments)
    }

    private static func isSafeSingleSegment(_ value: String) -> Bool {
        guard !value.isEmpty,
              !containsControlCharacters(value),
              value != ".",
              value != "..",
              !value.contains("/"),
              !value.contains("\\"),
              !value.contains("..") else {
            return false
        }
        return true
    }

    private static func containsControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }
}

public struct FileTreeNode: Sendable, Codable, Equatable, Hashable, Identifiable {
    public var id: String { workspaceNodeID ?? path }
    public let path: String
    public let name: String
    public let kind: FileTreeNodeKind
    public let sizeBytes: Int64
    public let mimeType: String?
    public let updatedAt: String?
    public let children: [FileTreeNode]
    public let workspaceNodeID: String?
    public let parentID: String?
    public let position: Double?
    public let providerPlugin: String?
    public let workspaceNodeKind: WorkspaceNodeKind?
    public let targetURI: String?
    public let backingDocumentID: String?
    public let isPinned: Bool
    public let hasChildren: Bool

    public init(
        path: String,
        name: String,
        kind: FileTreeNodeKind = .file,
        sizeBytes: Int64 = 0,
        mimeType: String? = nil,
        updatedAt: String? = nil,
        children: [FileTreeNode] = [],
        workspaceNodeID: String? = nil,
        parentID: String? = nil,
        position: Double? = nil,
        providerPlugin: String? = nil,
        workspaceNodeKind: WorkspaceNodeKind? = nil,
        targetURI: String? = nil,
        backingDocumentID: String? = nil,
        isPinned: Bool = false,
        hasChildren: Bool = false
    ) {
        self.path = path
        self.name = name
        self.kind = kind
        self.sizeBytes = sizeBytes
        self.mimeType = mimeType
        self.updatedAt = updatedAt
        self.children = children
        self.workspaceNodeID = workspaceNodeID
        self.parentID = parentID
        self.position = position
        self.providerPlugin = providerPlugin
        self.workspaceNodeKind = workspaceNodeKind
        self.targetURI = targetURI
        self.backingDocumentID = backingDocumentID
        self.isPinned = isPinned
        self.hasChildren = hasChildren
    }

    /// True when this node is a read-only virtual memory projection folder or file.
    public var isVirtualMemoryProjection: Bool {
        workspaceNodeKind?.isVirtualMemoryProjection == true
            || WorkspaceTargetURI.extractMemoryProjectionPath(from: targetURI) != nil
    }

    /// Resolves the backing KB `document_id` (or legacy relative path) safe to pass to
    /// `GET /api/v1/kb/documents/{id}`. Always returns `nil` for non-KB nodes such as
    /// `table`, `folder`, `memory_projection_folder`, `memory_projection_file`, or unlinked nodes.
    public var resolvedKBDocumentID: String? {
        if let docID = ResilientDecode.nonBlank(backingDocumentID) {
            return docID
        }
        guard let workspaceNodeKind else {
            return kind == .file ? ResilientDecode.nonBlank(path) : nil
        }
        guard workspaceNodeKind.isKBDocumentKind else {
            return nil
        }
        return WorkspaceTargetURI.extractKBDocumentID(from: targetURI)
            ?? WorkspaceTargetURI.extractLegacyKBPath(from: targetURI)
    }

    enum CodingKeys: String, CodingKey {
        case path
        case relPath = "rel_path"
        case name
        case kind
        case isDir = "is_dir"
        case sizeBytes = "size_bytes"
        case mimeType = "mime_type"
        case updatedAt = "updated_at"
        case children
        case workspaceNodeID = "workspace_node_id"
        case parentID = "parent_id"
        case position
        case providerPlugin = "provider_plugin"
        case workspaceNodeKind = "node_kind"
        case targetURI = "target_uri"
        case backingDocumentID = "backing_document_id"
        case isPinned = "is_pinned"
        case hasChildren = "has_children"
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedPath = try ResilientDecode.firstNonBlank(from: container, keys: [.path, .relPath]) ?? ""
        path = resolvedPath
        let fallbackName = resolvedPath.split(separator: "/").last.map(String.init) ?? resolvedPath
        name = ResilientDecode.nonBlank(try container.decodeIfPresent(String.self, forKey: .name)) ?? fallbackName
        let isDir = try container.decodeIfPresent(Bool.self, forKey: .isDir) ?? false
        let rawKind = (try container.decodeIfPresent(String.self, forKey: .kind))?.lowercased()
        let rawNodeKind = try container.decodeIfPresent(String.self, forKey: .workspaceNodeKind)
        let parsedNodeKind = rawNodeKind.map { WorkspaceNodeKind(rawWireValue: $0) }
        workspaceNodeKind = parsedNodeKind
        if isDir
            || rawKind == "directory"
            || rawKind == "dir"
            || rawKind == "folder"
            || parsedNodeKind?.isContainerKind == true {
            kind = .directory
        } else {
            kind = .file
        }
        sizeBytes = try container.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
        mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        children = try container.decodeIfPresent([FileTreeNode].self, forKey: .children) ?? []
        workspaceNodeID = try container.decodeIfPresent(String.self, forKey: .workspaceNodeID)
        parentID = try container.decodeIfPresent(String.self, forKey: .parentID)
        position = try container.decodeIfPresent(Double.self, forKey: .position)
        providerPlugin = try container.decodeIfPresent(String.self, forKey: .providerPlugin)
        targetURI = try container.decodeIfPresent(String.self, forKey: .targetURI)
        backingDocumentID = try container.decodeIfPresent(String.self, forKey: .backingDocumentID)
        isPinned = try container.decodeIfPresent(Bool.self, forKey: .isPinned) ?? false
        hasChildren = try container.decodeIfPresent(Bool.self, forKey: .hasChildren) ?? !children.isEmpty
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(name, forKey: .name)
        try container.encode(kind, forKey: .kind)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encodeIfPresent(mimeType, forKey: .mimeType)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try container.encode(children, forKey: .children)
        try container.encodeIfPresent(workspaceNodeID, forKey: .workspaceNodeID)
        try container.encodeIfPresent(parentID, forKey: .parentID)
        try container.encodeIfPresent(position, forKey: .position)
        try container.encodeIfPresent(providerPlugin, forKey: .providerPlugin)
        try container.encodeIfPresent(workspaceNodeKind, forKey: .workspaceNodeKind)
        try container.encodeIfPresent(targetURI, forKey: .targetURI)
        try container.encodeIfPresent(backingDocumentID, forKey: .backingDocumentID)
        if isPinned {
            try container.encode(isPinned, forKey: .isPinned)
        }
        if hasChildren {
            try container.encode(hasChildren, forKey: .hasChildren)
        }
    }
}
