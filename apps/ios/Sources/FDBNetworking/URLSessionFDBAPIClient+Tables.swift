import FDBCore
import Foundation

// MARK: - Multi-Dimensional Tables (/api/v1/tables/*)

extension URLSessionFDBAPIClient {
    public var supportsTableCreation: Bool { true }

    public func listTables(
        endpoint: ServerEndpoint,
        spaceSlug: String?,
        limit: Int?,
        offset: Int?
    ) async throws -> [TableSummary] {
        var items: [URLQueryItem] = []
        if let spaceID = Self.nonBlank(spaceSlug) {
            items.append(URLQueryItem(name: "space_id", value: spaceID))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if let offset {
            items.append(URLQueryItem(name: "offset", value: String(offset)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(TableSummary.self, from: data, envelopeKeys: ["tables", "items"])
        }
    }

    public func createTable(
        endpoint: ServerEndpoint,
        request: CreateTableRequest
    ) async throws -> TableSummary {
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            if let wrapped = try? Self.codecPool.decode(TableWithSchema.self, from: data),
               !wrapped.table.id.isEmpty {
                return wrapped.table
            }
            return try Self.codecPool.decode(TableSummary.self, from: data)
        }
    }

    public func fetchTableSchema(
        endpoint: ServerEndpoint,
        tableID: String
    ) async throws -> TableWithSchema {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID],
            method: "GET"
        ) { data, _ in
            try Self.codecPool.decode(TableWithSchema.self, from: data)
        }
    }

    public func createTableField(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableFieldRequest
    ) async throws -> TableField {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "fields"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableField.self, from: data)
        }
    }

    public func queryTableRecords(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableQueryRequest
    ) async throws -> TableQueryResult {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        var items: [URLQueryItem] = [
            URLQueryItem(name: "limit", value: String(request.limit)),
            URLQueryItem(name: "offset", value: String(request.offset)),
        ]
        if let search = Self.nonBlank(request.search) {
            items.append(URLQueryItem(name: "q", value: search))
        }
        if let firstFilter = request.filters.first,
           let filterField = Self.nonBlank(firstFilter.field) {
            items.append(URLQueryItem(name: "filter_field", value: filterField))
            if let filterVal = firstFilter.value, let rawVal = Self.nonBlank(filterVal.displayString) {
                items.append(URLQueryItem(name: "filter_value", value: rawVal))
            }
        }
        if let firstSort = request.sorts.first,
           let sortField = Self.nonBlank(firstSort.field) {
            items.append(URLQueryItem(name: "sort_field", value: sortField))
            items.append(URLQueryItem(name: "sort_dir", value: firstSort.desc ? "desc" : "asc"))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "records"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.codecPool.decode(TableQueryResult.self, from: data)
        }
    }

    public func createTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        request: CreateTableRecordRequest
    ) async throws -> TableRecord {
        let safeID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeID, "records"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableRecord.self, from: data)
        }
    }

    public func updateTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        request: UpdateTableRecordRequest
    ) async throws -> TableRecord {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeRecordID = try Self.validateSinglePathSegment(recordID, fieldName: "record_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "records", safeRecordID],
            method: "PATCH",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableRecord.self, from: data)
        }
    }

    public func deleteTableRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String
    ) async throws -> Bool {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeRecordID = try Self.validateSinglePathSegment(recordID, fieldName: "record_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "records", safeRecordID],
            method: "DELETE"
        ) { data, _ in
            Self.parseAnyBooleanFlag(from: data, keys: ["deleted", "ok"], defaultValue: true)
        }
    }

    public func triggerButton(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String,
        request: TriggerTableButtonRequest = TriggerTableButtonRequest()
    ) async throws -> TriggerTableButtonResponse {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeRecordID = try Self.validateSinglePathSegment(recordID, fieldName: "record_id")
        let safeFieldKey = try Self.validateSinglePathSegment(fieldKey, fieldName: "field_key")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "records", safeRecordID, "button", safeFieldKey],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TriggerTableButtonResponse.self, from: data)
        }
    }

    public func aiFillRecord(
        endpoint: ServerEndpoint,
        tableID: String,
        recordID: String,
        fieldKey: String
    ) async throws -> AiFillRecordResponse {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeRecordID = try Self.validateSinglePathSegment(recordID, fieldName: "record_id")
        let safeFieldKey = try Self.validateSinglePathSegment(fieldKey, fieldName: "field_key")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "records", safeRecordID, "ai-fill", safeFieldKey],
            method: "POST",
            bodyData: Data("{}".utf8)
        ) { data, _ in
            try Self.codecPool.decode(AiFillRecordResponse.self, from: data)
        }
    }

    public func batchAiFill(
        endpoint: ServerEndpoint,
        tableID: String,
        fieldKey: String,
        request: BatchAiFillRequest
    ) async throws -> BatchAiFillResponse {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let safeFieldKey = try Self.validateSinglePathSegment(fieldKey, fieldName: "field_key")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "ai-fill", safeFieldKey],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(BatchAiFillResponse.self, from: data)
        }
    }

    public func aggregateTable(
        endpoint: ServerEndpoint,
        tableID: String,
        request: TableAggregateRequest
    ) async throws -> TableAggregateResponse {
        let safeTableID = try Self.validateSinglePathSegment(tableID, fieldName: "table_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "tables", safeTableID, "aggregate"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(TableAggregateResponse.self, from: data)
        }
    }
}
