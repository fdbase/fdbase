import Foundation

/// Multi-dimensional tables schema, query, and record CRUD contract (`/api/v1/tables/*`).
public protocol TablesClientProtocol: Sendable {
    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary]
    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema
    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult
    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord
    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord
    func deleteTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String) async throws -> Bool
}

public extension TablesClientProtocol {
    func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return []
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        _ = (endpoint, tableID)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "fetchTableSchema")
    }

    func queryTableRecords(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableQueryRequest
    ) async throws -> TableQueryResult {
        _ = (endpoint, tableID, request)
        return TableQueryResult()
    }

    func createTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableRecordRequest
    ) async throws -> TableRecord {
        _ = (endpoint, tableID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "createTableRecord")
    }

    func updateTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        request: UpdateTableRecordRequest
    ) async throws -> TableRecord {
        _ = (endpoint, tableID, recordID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "updateTableRecord")
    }

    func deleteTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String
    ) async throws -> Bool {
        _ = (endpoint, tableID, recordID)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "deleteTableRecord")
    }
}
