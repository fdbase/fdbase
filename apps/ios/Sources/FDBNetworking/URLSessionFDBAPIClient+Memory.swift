import FDBCore
import Foundation

// MARK: - Space-Scoped MemoryHub Endpoints (/api/v1/spaces/{space_id}/memory*)

extension URLSessionFDBAPIClient {
    /// Lists active memory entries in a Space, supporting `?since=rev` incremental sync.
    public func listMemoryEntries(
        endpoint: ServerEndpoint,
        spaceID: String,
        tier: MemoryTier? = nil,
        kind: MemoryKind? = nil,
        sinceRev: Int64? = nil,
        limit: Int? = nil
    ) async throws -> MemorySyncPage {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        var items: [URLQueryItem] = []
        if let tier {
            items.append(URLQueryItem(name: "tier", value: tier.rawValue))
        }
        if let kind {
            items.append(URLQueryItem(name: "kind", value: kind.rawValue))
        }
        if let sinceRev, sinceRev > 0 {
            items.append(URLQueryItem(name: "since", value: String(sinceRev)))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }

        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "memory"],
            method: "GET",
            queryItems: items
        ) { data, response in
            let headerRev = response.value(forHTTPHeaderField: "X-Memory-Rev")
                .flatMap { Int64($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            let decoded = try Self.codecPool.decode(MemorySyncPage.self, from: data)
            let resolvedRev = headerRev ?? decoded.latestRev ?? sinceRev
            return MemorySyncPage(
                entries: decoded.entries,
                removedIDs: decoded.removedIDs,
                latestRev: resolvedRev,
                isIncremental: decoded.isIncremental
            )
        }
    }

    /// Recalls ranked memory entries strictly scoped to a Space.
    public func recallMemory(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: MemoryRecallRequest
    ) async throws -> MemoryRecallResponse {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "memory", "recall"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(MemoryRecallResponse.self, from: data)
        }
    }

    /// Soft-forgets a memory entry within a Space, writing a bidirectional anti-resurrection tombstone.
    public func forgetMemoryEntry(
        endpoint: ServerEndpoint,
        spaceID: String,
        entryID: String
    ) async throws -> MemoryForgetResponse {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let safeEntryID = try Self.validateSinglePathSegment(entryID, fieldName: "entry_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "memory", safeEntryID],
            method: "DELETE"
        ) { data, _ in
            if data.isEmpty {
                return MemoryForgetResponse(forgotten: true, entryID: safeEntryID)
            }
            return try Self.codecPool.decode(MemoryForgetResponse.self, from: data)
        }
    }
}
