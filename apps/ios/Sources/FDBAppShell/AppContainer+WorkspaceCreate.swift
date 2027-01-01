import FDBCore
import Foundation

extension ShellBootstrapDeduplicatingAPIClient {
    func listWorkspaceCreateOptions(
        endpoint: ServerEndpoint,
        spaceId: String
    ) async throws -> WorkspaceCreateOptionsResponse {
        try await underlying.listWorkspaceCreateOptions(endpoint: endpoint, spaceId: spaceId)
    }

    func createWorkspaceNode(
        endpoint: ServerEndpoint,
        spaceId: String,
        request: CreateWorkspaceNodeRequest
    ) async throws -> WorkspaceNodeRecord {
        try await underlying.createWorkspaceNode(endpoint: endpoint, spaceId: spaceId, request: request)
    }
}
