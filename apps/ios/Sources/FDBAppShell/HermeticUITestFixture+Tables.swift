import FDBCore
import Foundation

extension HermeticUITestFixture {
    public static var demoTableSummary: TableSummary {
        TableSummary(
            id: tableID,
            orgID: demoOrg.id,
            spaceID: demoSpace.id,
            slug: "release-tracker",
            name: "版本发布追踪表",
            description: "移动端与服务端发版任务与门禁检查清单",
            primaryFieldID: "fld_title",
            updatedAt: "2026-12-26T08:00:00Z"
        )
    }

    public static var demoTableFields: [TableField] {
        [
            TableField(
                id: "fld_title",
                tableID: tableID,
                fieldKey: "title",
                name: "任务名称",
                type: "text",
                position: 0,
                indexed: true
            ),
            TableField(
                id: "fld_owner",
                tableID: tableID,
                fieldKey: "owner",
                name: "负责人",
                type: "text",
                position: 1
            ),
            TableField(
                id: "fld_status",
                tableID: tableID,
                fieldKey: "status",
                name: "状态",
                type: "single_select",
                options: [
                    "choices": .array([
                        .string("进行中"),
                        .string("已完成"),
                        .string("待评审"),
                    ]),
                ],
                position: 2
            ),
            TableField(
                id: "fld_progress",
                tableID: tableID,
                fieldKey: "progress",
                name: "完成度",
                type: "percent",
                position: 3
            ),
        ]
    }

    public static var demoTableRecords: [TableRecord] {
        [
            TableRecord(
                id: "rec_demo_1",
                tableID: tableID,
                spaceID: demoSpace.id,
                autoNumber: 1,
                data: [
                    "title": .string("v0.1.0 模拟器全量回归"),
                    "owner": .string("林架构师"),
                    "status": .string("进行中"),
                    "progress": .int(85),
                ],
                updatedAt: "2026-12-26T08:10:00Z"
            ),
            TableRecord(
                id: "rec_demo_2",
                tableID: tableID,
                spaceID: demoSpace.id,
                autoNumber: 2,
                data: [
                    "title": .string("Tone UI v1.3 视觉验收"),
                    "owner": .string("陈设计"),
                    "status": .string("已完成"),
                    "progress": .int(100),
                ],
                updatedAt: "2026-12-26T08:25:00Z"
            ),
        ]
    }
}

extension HermeticUITestAPIClient {
    // MARK: - M2 Multi-Dimensional Tables

    public func listTables(endpoint: ServerEndpoint, spaceSlug: String?, limit: Int?, offset: Int?) async throws -> [TableSummary] {
        _ = (endpoint, spaceSlug, limit, offset)
        return [HermeticUITestFixture.demoTableSummary]
    }

    public func fetchTableSchema(endpoint: ServerEndpoint, tableID: String) async throws -> TableWithSchema {
        _ = (endpoint, tableID)
        return TableWithSchema(
            table: HermeticUITestFixture.demoTableSummary,
            fields: HermeticUITestFixture.demoTableFields,
            views: [TableViewSpec(id: "view_grid", tableID: HermeticUITestFixture.tableID, name: "默认视图", kind: "grid")]
        )
    }

    public func queryTableRecords(endpoint: ServerEndpoint, tableID: String, request: TableQueryRequest) async throws -> TableQueryResult {
        _ = (endpoint, tableID)
        var filtered = tableRecords
        if let q = request.search?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            filtered = filtered.filter { rec in
                rec.data.values.contains { TableRecord.formatJSONValue($0).localizedCaseInsensitiveContains(q) }
            }
        }
        if let primarySort = request.sorts.first {
            filtered.sort { lhs, rhs in
                let lVal = lhs.value(for: primarySort.field).map { TableRecord.formatJSONValue($0) } ?? ""
                let rVal = rhs.value(for: primarySort.field).map { TableRecord.formatJSONValue($0) } ?? ""
                return primarySort.desc ? (lVal > rVal) : (lVal < rVal)
            }
        }
        return TableQueryResult(items: filtered, total: Int64(filtered.count), fields: HermeticUITestFixture.demoTableFields, nextCursor: nil)
    }

    public func createTableRecord(endpoint: ServerEndpoint, tableID: String, request: CreateTableRecordRequest) async throws -> TableRecord {
        _ = endpoint
        let nextAuto = (tableRecords.map(\.autoNumber).max() ?? 0) + 1
        let created = TableRecord(
            id: "rec_demo_\(nextAuto)", tableID: tableID, spaceID: HermeticUITestFixture.demoSpace.id,
            autoNumber: nextAuto, data: request.data, bodyMarkdown: request.bodyMarkdown ?? "", updatedAt: "2026-12-26T09:10:00Z"
        )
        tableRecords.insert(created, at: 0)
        return created
    }

    public func updateTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String, request: UpdateTableRecordRequest) async throws -> TableRecord {
        _ = (endpoint, tableID)
        if let idx = tableRecords.firstIndex(where: { $0.id == recordID }) {
            let old = tableRecords[idx]
            var merged = old.data
            for (k, v) in request.data { merged[k] = v }
            let updated = TableRecord(
                id: old.id, tableID: old.tableID, spaceID: old.spaceID, autoNumber: old.autoNumber,
                data: merged, bodyMarkdown: request.bodyMarkdown ?? old.bodyMarkdown,
                version: (old.version ?? old.dataVersion) + 1, dataVersion: old.dataVersion + 1, updatedAt: "2026-12-26T09:12:00Z"
            )
            tableRecords[idx] = updated
            return updated
        }
        return TableRecord(id: recordID, tableID: tableID, data: request.data, bodyMarkdown: request.bodyMarkdown ?? "")
    }

    public func deleteTableRecord(endpoint: ServerEndpoint, tableID: String, recordID: String) async throws -> Bool {
        _ = (endpoint, tableID)
        tableRecords.removeAll { $0.id == recordID }
        return true
    }
}
