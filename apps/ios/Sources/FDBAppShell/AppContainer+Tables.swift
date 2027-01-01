import FDBCore
import Foundation

extension ShellBootstrapDeduplicatingAPIClient {
    var supportsTableCreation: Bool {
        underlying.supportsTableCreation
    }

    func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary] {
        try await underlying.listTables(endpoint: endpoint, spaceSlug: spaceSlug, limit: limit, offset: offset)
    }

    func createTable(endpoint: ServerEndpoint, request: CreateTableRequest) async throws -> TableSummary {
        try await underlying.createTable(endpoint: endpoint, request: request)
    }

    func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        try await underlying.fetchTableSchema(endpoint: endpoint, tableID: tableID)
    }

    func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        try await underlying.queryTableRecords(endpoint: endpoint, tableID: tableID, request: request)
    }

    func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        try await underlying.createTableRecord(endpoint: endpoint, tableID: tableID, request: request)
    }

    func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord {
        try await underlying.updateTableRecord(endpoint: endpoint, tableID: tableID, recordID: recordID, request: request)
    }

    func deleteTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String) async throws -> Bool {
        try await underlying.deleteTableRecord(endpoint: endpoint, tableID: tableID, recordID: recordID)
    }
}
