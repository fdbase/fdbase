import Foundation

/// Unified `core.workspace` node-type creation catalog and node registration contract.
public protocol WorkspaceCreateClientProtocol: Sendable {
    func listWorkspaceCreateOptions(
        endpoint: ServerEndpoint,
        spaceId: String
    ) async throws -> WorkspaceCreateOptionsResponse

    func createWorkspaceNode(
        endpoint: ServerEndpoint,
        spaceId: String,
        request: CreateWorkspaceNodeRequest
    ) async throws -> WorkspaceNodeRecord
}

public extension WorkspaceCreateClientProtocol {
    func listWorkspaceCreateOptions(
        endpoint: ServerEndpoint,
        spaceId: String
    ) async throws -> WorkspaceCreateOptionsResponse {
        _ = (endpoint, spaceId)
        return WorkspaceCreateOptionsResponse.defaultFallback()
    }

    func createWorkspaceNode(
        endpoint: ServerEndpoint,
        spaceId: String,
        request: CreateWorkspaceNodeRequest
    ) async throws -> WorkspaceNodeRecord {
        _ = (endpoint, spaceId, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedWorkspaceAPI", detail: "createWorkspaceNode")
    }
}
