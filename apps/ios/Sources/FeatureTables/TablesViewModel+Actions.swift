import FDBCore
import Foundation

// MARK: - Feishu Bitable Actions, Hierarchy, Form, Field Creation & BI Aggregate

public extension TablesViewModel {
    /// Submits a new record directly from `TablesFormView`. Returns `nil` on success or a `HumanError` on failure.
    func submitFormRecord(
        values: [String: String],
        dateRangeEnds: [String: String]
    ) async -> HumanError? {
        guard let tableID = activeSchema?.table.id else {
            return HumanError.present(anyError: FDBAppError.unexpected(typeName: "NoTable", detail: "missing"))
        }
        var rawPayload: [String: AnyJSONValue] = [:]
        for field in editableFields {
            let raw = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { continue }
            rawPayload[field.fieldKey] = Self.coerceDraftValue(
                raw,
                field: field,
                endDate: ResilientDecode.nonBlank(dateRangeEnds[field.fieldKey])
            )
        }
        let payload = Self.sanitizeWritablePayload(rawPayload, fields: orderedFields)
        do {
            let created = try await apiClient.createTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                request: CreateTableRecordRequest(data: payload)
            )
            records.insert(created, at: 0)
            totalRecords += 1
            return nil
        } catch {
            return presentError(error)
        }
    }

    /// Un-nests a child record to root level (`clear_parent: true`).
    func unnestRecord(_ record: TableRecord) async {
        guard let tableID = activeSchema?.table.id, record.parentRecordID != nil else { return }
        do {
            let updated = try await apiClient.updateTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                request: UpdateTableRecordRequest(data: [:], expectedVersion: record.version, clearParent: true)
            )
            replaceRecord(updated)
            actionFeedbackMessage = "已移至顶层"
        } catch {
            self.error = presentError(error)
        }
    }

    /// Updates a single inline cell value (e.g., interactive rating control) with read-only stripping.
    func updateSingleField(record: TableRecord, field: TableField, value: AnyJSONValue) async {
        guard let tableID = activeSchema?.table.id, !field.isReadOnly else { return }
        let sanitized = Self.sanitizeWritablePayload([field.fieldKey: value], fields: orderedFields)
        guard !sanitized.isEmpty else { return }
        do {
            let updated = try await apiClient.updateTableRecord(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                request: UpdateTableRecordRequest(data: sanitized, expectedVersion: record.version)
            )
            replaceRecord(updated)
        } catch {
            self.error = presentError(error)
        }
    }

    /// Triggers a `button` column action on a single record.
    func triggerButton(record: TableRecord, field: TableField) async {
        guard let tableID = activeSchema?.table.id else { return }
        let key = cellBusyKey(recordID: record.id, fieldKey: field.fieldKey)
        guard !busyCellKeys.contains(key) else { return }
        busyCellKeys.insert(key)
        defer { busyCellKeys.remove(key) }

        do {
            let response = try await apiClient.triggerButton(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                fieldKey: field.fieldKey,
                request: TriggerTableButtonRequest()
            )
            if let updated = response.record {
                replaceRecord(updated)
            }
            if let urlStr = ResilientDecode.nonBlank(response.resolvedURL), let parsed = URL(string: urlStr) {
                pendingOpenURL = parsed
            }
            actionFeedbackMessage = ResilientDecode.nonBlank(response.message) ?? "已触发「\(field.buttonLabel)」"
        } catch {
            self.error = presentError(error)
        }
    }

    /// Triggers single-record AI auto-fill for an `ai_field` column.
    func aiFill(record: TableRecord, field: TableField) async {
        guard let tableID = activeSchema?.table.id else { return }
        let key = cellBusyKey(recordID: record.id, fieldKey: field.fieldKey)
        guard !busyCellKeys.contains(key) else { return }
        busyCellKeys.insert(key)
        defer { busyCellKeys.remove(key) }

        do {
            let response = try await apiClient.aiFillRecord(
                endpoint: endpoint,
                tableID: tableID,
                recordID: record.id,
                fieldKey: field.fieldKey
            )
            replaceRecord(response.record)
            if editingRecord?.id == response.record.id {
                let (draft, _) = Self.draftValues(for: field, from: response.record)
                editFieldValues[field.fieldKey] = draft
                syncOriginalEditDraft(fieldKey: field.fieldKey, value: draft)
            }
            actionFeedbackMessage = "已完成「\(field.name)」AI 填充"
        } catch {
            self.error = presentError(error)
        }
    }

    /// Creates a new field supporting all 31 `StrongFieldType`s.
    func createField(
        name: String,
        strongType: StrongFieldType,
        extraOptions: [String: AnyJSONValue] = [:],
        required: Bool = false
    ) async -> Bool {
        guard let tableID = activeSchema?.table.id, !isCreatingField else { return false }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        isCreatingField = true
        createFieldError = nil

        var opts = extraOptions
        if strongType.rawValue != strongType.storageFieldType {
            opts["semantic_type"] = .string(strongType.rawValue)
        }

        do {
            let created = try await apiClient.createTableField(
                endpoint: endpoint,
                tableID: tableID,
                request: CreateTableFieldRequest(
                    name: trimmed,
                    fieldType: strongType.storageFieldType,
                    required: required,
                    optionsJSON: opts.isEmpty ? nil : opts,
                    position: orderedFields.count
                )
            )
            if let existing = activeSchema {
                activeSchema = TableWithSchema(
                    table: existing.table,
                    fields: existing.fields + [created],
                    views: existing.views
                )
            }
            isCreatingField = false
            isAddFieldSheetPresented = false
            actionFeedbackMessage = "已添加字段「\(created.name)」"
            return true
        } catch {
            isCreatingField = false
            createFieldError = presentError(error)
            return false
        }
    }

    /// Runs a BI aggregation query (`grouped`, `scatter`, or `wordcloud`) for Dashboard widgets.
    func runAggregate(request: TableAggregateRequest) async throws -> TableAggregateResponse {
        guard let tableID = activeSchema?.table.id else {
            return TableAggregateResponse()
        }
        return try await apiClient.aggregateTable(endpoint: endpoint, tableID: tableID, request: request)
    }
}
