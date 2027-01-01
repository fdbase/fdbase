import Foundation

/// Multi-dimensional tables schema, query, record CRUD, button/AI actions, and BI aggregate contract (`/api/v1/tables/*`).
public protocol TablesClientProtocol: Sendable {
    var supportsTableCreation: Bool { get }
    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary]
    func createTable(endpoint: ServerEndpoint, request: CreateTableRequest) async throws -> TableSummary
    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema
    func createTableField(endpoint: ServerEndpoint, tableID: String, request: CreateTableFieldRequest) async throws -> TableField
    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult
    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord
    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord
    func deleteTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String) async throws -> Bool
    func triggerButton(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String,
        request: TriggerTableButtonRequest
    ) async throws -> TriggerTableButtonResponse
    func aiFillRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String
    ) async throws -> AiFillRecordResponse
    func batchAiFill(
        endpoint: ServerEndpoint,
        tableID: String,
        fieldKey: String,
        request: BatchAiFillRequest
    ) async throws -> BatchAiFillResponse
    func aggregateTable(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableAggregateRequest
    ) async throws -> TableAggregateResponse
}

public extension TablesClientProtocol {
    var supportsTableCreation: Bool { false }

    func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return []
    }

    func createTable(
        endpoint: ServerEndpoint,
        request: CreateTableRequest
    ) async throws -> TableSummary {
        _ = (endpoint, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "createTable")
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        _ = (endpoint, tableID)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "fetchTableSchema")
    }

    func createTableField(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableFieldRequest
    ) async throws -> TableField {
        _ = (endpoint, tableID, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "createTableField")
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

    func triggerButton(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String,
        request: TriggerTableButtonRequest = TriggerTableButtonRequest()
    ) async throws -> TriggerTableButtonResponse {
        _ = (endpoint, tableID, recordID, fieldKey, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "triggerButton")
    }

    func aiFillRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String
    ) async throws -> AiFillRecordResponse {
        _ = (endpoint, tableID, recordID, fieldKey)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "aiFillRecord")
    }

    func batchAiFill(
        endpoint: ServerEndpoint,
        tableID: String,
        fieldKey: String,
        request: BatchAiFillRequest
    ) async throws -> BatchAiFillResponse {
        _ = (endpoint, tableID, fieldKey, request)
        throw FDBAppError.unexpected(typeName: "UnimplementedTablesAPI", detail: "batchAiFill")
    }

    func aggregateTable(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableAggregateRequest
    ) async throws -> TableAggregateResponse {
        _ = (endpoint, tableID, request)
        return TableAggregateResponse(tableID: tableID)
    }
}
