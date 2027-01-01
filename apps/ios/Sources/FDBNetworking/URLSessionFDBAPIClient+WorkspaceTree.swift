import FDBCore
import Foundation

extension URLSessionFDBAPIClient {
    /// Lists workspace tree nodes via live `GET /api/v1/spaces/{space_id}/workspace/nodes`
    /// and adapts flat `WorkspaceNode` payloads into parent-filtered `FileTreeNode` items.
    public func fetchSpaceTree(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String?
    ) async throws -> [FileTreeNode] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let requestedParent = ResilientDecode.nonBlank(path)
        var query: [URLQueryItem] = []
        if let requestedParent {
            query.append(URLQueryItem(name: "parent_id", value: requestedParent))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "workspace", "nodes"],
            method: "GET",
            queryItems: query
        ) { data, _ in
            if let decodedNodes = try? Self.decodeListEnvelope(
                WorkspaceTreeNodeWire.self,
                from: data,
                envelopeKeys: ["nodes", "items", "entries"]
            ),
               decodedNodes.isEmpty || decodedNodes.contains(where: { $0.isWorkspaceNodePayload }) {
                return Self.adaptWorkspaceTreeNodes(decodedNodes, requestedParentID: requestedParent)
            }
            return try Self.decodeListEnvelope(FileTreeNode.self, from: data, envelopeKeys: ["nodes", "entries", "items"])
        }
    }

    /// Fetches available workspace node creation options and starter page templates via
    /// `GET /api/v1/spaces/{space_id}/workspace/create-options`, gracefully falling back
    /// to built-in options + 4 starter templates when older servers return 404.
    public func listWorkspaceCreateOptions(
        endpoint: ServerEndpoint,
        spaceId: String
    ) async throws -> WorkspaceCreateOptionsResponse {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceId, fieldName: "space_id")
        do {
            let decoded: WorkspaceCreateOptionsResponse = try await executeAuthenticated(
                endpoint: endpoint,
                pathSegments: ["api", "v1", "spaces", safeSpaceID, "workspace", "create-options"],
                method: "GET"
            ) { data, _ in
                try Self.codecPool.decode(WorkspaceCreateOptionsResponse.self, from: data)
            }
            if decoded.nodeTypes.isEmpty && decoded.pageTemplates.isEmpty {
                return WorkspaceCreateOptionsResponse.defaultFallback()
            }
            return decoded
        } catch let appError as FDBAppError {
            if case let .httpStatus(status, _) = appError, status == 404 {
                return WorkspaceCreateOptionsResponse.defaultFallback()
            }
            if case let .problem(problem) = appError, problem.status == 404 {
                return WorkspaceCreateOptionsResponse.defaultFallback()
            }
            throw appError
        }
    }

    /// Registers a workspace tree node under a space via `POST /api/v1/spaces/{space_id}/workspace/nodes`.
    public func createWorkspaceNode(
        endpoint: ServerEndpoint,
        spaceId: String,
        request: CreateWorkspaceNodeRequest
    ) async throws -> WorkspaceNodeRecord {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceId, fieldName: "space_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "workspace", "nodes"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(WorkspaceNodeRecord.self, from: data)
        }
    }

    /// Reads a document via live `GET /api/v1/kb/documents/{id}` (adapting `KBDocumentDetail`
    /// or plain-text responses into `FileContent`).
    public func fetchSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> FileContent {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let resolved = try Self.resolveKBDocumentSegment(from: path, enforceRelativeSpacePath: false)
        let safeDocID = resolved.documentID
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", safeDocID],
            method: "GET"
        ) { data, response in
            let contentType = response.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
            let rawText = String(data: data, encoding: .utf8) ?? ""
            let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if contentType.contains("json") || trimmed.hasPrefix("{") {
                if let kbDoc = try? Self.codecPool.decode(KBDocumentDetail.self, from: data),
                   !kbDoc.id.isEmpty {
                    let resolvedContent = kbDoc.contentMD
                    return FileContent(
                        path: resolved.normalizedPath,
                        name: kbDoc.title.isEmpty ? safeDocID : kbDoc.title,
                        content: resolvedContent,
                        mimeType: kbDoc.mimeType.isEmpty ? "text/markdown" : kbDoc.mimeType,
                        sizeBytes: kbDoc.sizeBytes > 0 ? kbDoc.sizeBytes : Int64(resolvedContent.utf8.count),
                        etag: response.value(forHTTPHeaderField: "ETag"),
                        updatedAt: kbDoc.updatedAt
                    )
                }
                let decoded = try Self.codecPool.decode(FileContent.self, from: data)
                let resolvedPath = decoded.path.isEmpty ? resolved.normalizedPath : decoded.path
                let resolvedName = decoded.name ?? resolvedPath.split(separator: "/").last.map(String.init)
                return FileContent(
                    path: resolvedPath,
                    name: resolvedName,
                    content: decoded.content,
                    mimeType: decoded.mimeType,
                    sizeBytes: decoded.sizeBytes,
                    etag: decoded.etag ?? response.value(forHTTPHeaderField: "ETag"),
                    updatedAt: decoded.updatedAt
                )
            }
            let mime = contentType.split(separator: ";").first.map(String.init)
                .flatMap { $0.isEmpty ? nil : $0 } ?? "text/plain"
            return FileContent(
                path: resolved.normalizedPath,
                name: resolved.normalizedPath.split(separator: "/").last.map(String.init),
                content: rawText,
                mimeType: mime,
                sizeBytes: Int64(data.count),
                etag: response.value(forHTTPHeaderField: "ETag"),
                updatedAt: nil
            )
        }
    }

    /// Streams binary file downloads via live `GET /api/v1/kb/documents/{id}/download`, rejecting
    /// upfront when `expectedContentLength` / `Content-Length` exceeds `maxBytes`.
    public func downloadSpaceFile(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String,
        maxBytes: Int
    ) async throws -> SpaceBinaryFile {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let resolved = try Self.resolveKBDocumentSegment(from: path, enforceRelativeSpacePath: true)
        return try await downloadBinaryResource(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "kb", "documents", resolved.documentID, "download"],
            queryItems: [],
            resolvedPath: resolved.normalizedPath,
            fileName: resolved.documentID,
            maxBytes: maxBytes
        )
    }

    public func fetchFileGovernance(
        endpoint: ServerEndpoint,
        spaceSlug: String,
        path: String
    ) async throws -> KBFileGovernance? {
        _ = try Self.validateSinglePathSegment(spaceSlug, fieldName: "space_id")
        let resolved = try Self.resolveKBDocumentSegment(from: path, enforceRelativeSpacePath: false)
        let safeDocID = resolved.documentID
        do {
            return try await executeAuthenticated(
                endpoint: endpoint,
                pathSegments: ["api", "v1", "kb", "documents", safeDocID],
                method: "GET"
            ) { data, _ in
                guard !data.isEmpty else { return nil }
                return try? Self.codecPool.decode(KBFileGovernance.self, from: data)
            }
        } catch let appError as FDBAppError {
            if case let .httpStatus(status, _) = appError, status == 404 {
                return nil
            }
            if case let .problem(problem) = appError, problem.status == 404 {
                return nil
            }
            throw appError
        }
    }

    static func resolveKBDocumentSegment(
        from rawPath: String,
        enforceRelativeSpacePath: Bool
    ) throws -> (normalizedPath: String, documentID: String) {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Invalid file path",
                    detail: "empty_document_id"
                )
            )
        }

        if trimmed.contains("://") {
            if let docID = WorkspaceTargetURI.extractKBDocumentID(from: trimmed) {
                let safeID = try validateSinglePathSegment(docID, fieldName: "document_id")
                return (normalizedPath: safeID, documentID: safeID)
            }
            if let legacyPath = WorkspaceTargetURI.extractLegacyKBPath(from: trimmed) {
                let candidate = legacyPath.split(separator: "/").last.map(String.init) ?? legacyPath
                let safeID = try validateSinglePathSegment(candidate, fieldName: "document_id")
                return (normalizedPath: legacyPath, documentID: safeID)
            }
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "validation_failed",
                    status: 422,
                    title: "Unsupported workspace node",
                    detail: "non_kb_workspace_target_uri"
                )
            )
        }

        if enforceRelativeSpacePath {
            guard let normalizedPath = SpaceMediaSafetyPolicy.normalizeSpacePath(trimmed) else {
                throw FDBAppError.problem(
                    ProblemDetail(
                        code: "validation_failed",
                        status: 422,
                        title: "Invalid file path",
                        detail: "unsafe_space_file_path"
                    )
                )
            }
            let fileName = normalizedPath.split(separator: "/").last.map(String.init) ?? normalizedPath
            let safeDocID = try validateSinglePathSegment(fileName, fieldName: "document_id")
            return (normalizedPath: normalizedPath, documentID: safeDocID)
        }

        let candidateID = rawPath.split(separator: "/").last.map(String.init) ?? rawPath
        let safeDocID = try validateSinglePathSegment(candidateID, fieldName: "document_id")
        return (normalizedPath: rawPath, documentID: safeDocID)
    }

    private static func adaptWorkspaceTreeNodes(
        _ wireNodes: [WorkspaceTreeNodeWire],
        requestedParentID: String?
    ) -> [FileTreeNode] {
        // Filter out soft-archived nodes immediately so they are never surfaced or fetched.
        let activeNodes = wireNodes.filter { ResilientDecode.nonBlank($0.archivedAt) == nil }
        guard !activeNodes.isEmpty else { return [] }

        let activeNodeIDs = Set(activeNodes.compactMap { ResilientDecode.nonBlank($0.id) })
        let parentIDsWithChildren = Set(activeNodes.compactMap { ResilientDecode.nonBlank($0.parentID) })

        let filteredNodes: [WorkspaceTreeNodeWire]
        if let requestedParentID {
            let directChildren = activeNodes.filter { ResilientDecode.nonBlank($0.parentID) == requestedParentID }
            if !directChildren.isEmpty {
                filteredNodes = directChildren
            } else if activeNodeIDs.contains(requestedParentID) {
                // Known active container node in flat space list that simply has no children.
                filteredNodes = []
            } else {
                // Compatibility fallback for path-prefix fixtures where parent_id is omitted
                // and ids/paths are space-relative paths such as "docs/README.md".
                let prefix = requestedParentID.hasSuffix("/") ? requestedParentID : "\(requestedParentID)/"
                filteredNodes = activeNodes.filter { node in
                    guard ResilientDecode.nonBlank(node.parentID) == nil else { return false }
                    if let rawPath = ResilientDecode.nonBlank(node.path), rawPath.hasPrefix(prefix) {
                        return true
                    }
                    if let rawID = ResilientDecode.nonBlank(node.id), rawID.hasPrefix(prefix) {
                        return true
                    }
                    return false
                }
            }
        } else {
            filteredNodes = activeNodes.filter { ResilientDecode.nonBlank($0.parentID) == nil }
        }

        let mapped: [FileTreeNode] = filteredNodes.map { node in
            let workspaceNodeID = ResilientDecode.nonBlank(node.id)
            let parentID = ResilientDecode.nonBlank(node.parentID)
            let parsedKind = WorkspaceNodeKind(rawWireValue: node.nodeKind ?? node.kind)
            let hasChildren = workspaceNodeID.map { parentIDsWithChildren.contains($0) } ?? false
            let isDir = parsedKind.isContainerKind || hasChildren

            let extractedKBDocID: String?
            if parsedKind.isKBDocumentKind {
                extractedKBDocID = WorkspaceTargetURI.extractKBDocumentID(from: node.targetURI)
                    ?? WorkspaceTargetURI.extractLegacyKBPath(from: node.targetURI)
                    ?? ResilientDecode.nonBlank(node.path)
            } else {
                extractedKBDocID = nil
            }

            let resolvedPath: String
            if isDir {
                resolvedPath = workspaceNodeID
                    ?? ResilientDecode.nonBlank(node.path)
                    ?? ResilientDecode.nonBlank(node.targetURI)
                    ?? ""
            } else if let docID = extractedKBDocID {
                resolvedPath = docID
            } else {
                resolvedPath = ResilientDecode.nonBlank(node.targetURI)
                    ?? workspaceNodeID
                    ?? ResilientDecode.nonBlank(node.path)
                    ?? ""
            }

            let fallbackProjectionName = WorkspaceTargetURI
                .extractMemoryProjectionPath(from: node.targetURI)?
                .split(separator: "/")
                .last
                .map(String.init)
            let resolvedName = ResilientDecode.nonBlank(node.name)
                ?? ResilientDecode.nonBlank(node.titleCache)
                ?? fallbackProjectionName
                ?? resolvedPath

            return FileTreeNode(
                path: resolvedPath,
                name: resolvedName,
                kind: isDir ? .directory : .file,
                sizeBytes: node.sizeBytes ?? 0,
                mimeType: node.mimeType,
                updatedAt: node.updatedAt,
                workspaceNodeID: workspaceNodeID,
                parentID: parentID,
                position: node.position,
                providerPlugin: ResilientDecode.nonBlank(node.providerPlugin),
                workspaceNodeKind: parsedKind,
                targetURI: ResilientDecode.nonBlank(node.targetURI),
                backingDocumentID: extractedKBDocID,
                isPinned: node.isPinned ?? false,
                hasChildren: hasChildren
            )
        }

        return mapped.sorted { lhs, rhs in
            if lhs.isPinned != rhs.isPinned {
                return lhs.isPinned
            }
            if let lhsPos = lhs.position, let rhsPos = rhs.position, lhsPos != rhsPos {
                return lhsPos < rhsPos
            }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
    }
}

private struct WorkspaceTreeNodeWire: Decodable {
    let id: String?
    let parentID: String?
    let position: Double?
    let providerPlugin: String?
    let path: String?
    let name: String?
    let kind: String?
    let nodeKind: String?
    let titleCache: String?
    let targetURI: String?
    let isPinned: Bool?
    let archivedAt: String?
    let sizeBytes: Int64?
    let mimeType: String?
    let updatedAt: String?

    var isWorkspaceNodePayload: Bool {
        nodeKind != nil
            || titleCache != nil
            || targetURI != nil
            || providerPlugin != nil
            || parentID != nil
            || position != nil
            || isPinned != nil
            || archivedAt != nil
    }

    enum CodingKeys: String, CodingKey {
        case id
        case parentID = "parent_id"
        case position
        case providerPlugin = "provider_plugin"
        case path
        case name
        case kind
        case nodeKind = "node_kind"
        case titleCache = "title_cache"
        case targetURI = "target_uri"
        case isPinned = "is_pinned"
        case archivedAt = "archived_at"
        case sizeBytes = "size_bytes"
        case mimeType = "mime_type"
        case updatedAt = "updated_at"
    }
}
