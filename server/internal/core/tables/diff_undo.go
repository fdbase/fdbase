package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ProposeUpsertBatch stages a batch of AI or bulk record upserts without writing to the database.
// It validates cell sizes and field types, dry-runs formulas (including FX()), and detects
// exception cells (low confidence < 0.8, negative/low margin, required fields missing)
// to power FDBase's "Exception-Only Review" workflow.
func (s *Store) ProposeUpsertBatch(
	ctx context.Context,
	tableID string,
	actor Actor,
	rows []BatchRowInput,
) (BatchProposal, error) {
	if s.pooled == nil {
		return BatchProposal{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return BatchProposal{}, err
	}

	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFields(schema.Fields)
	if err != nil {
		return BatchProposal{}, err
	}

	// Preload existing rows referenced by RecordID.
	existingByID := make(map[string]Record)
	var updateIDs []string
	for _, r := range rows {
		if id := strings.TrimSpace(r.RecordID); id != "" {
			updateIDs = append(updateIDs, id)
		}
	}
	if len(updateIDs) > 0 {
		qRows, err := s.pooled.Query(ctx, `
			SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
			       cell_sources, recalc_status, data_version, locked,
			       created_by::text, updated_by::text, updated_by_type,
			       created_at, updated_at, deleted_at
			FROM table_records
			WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
		`, schema.Table.ID, updateIDs)
		if err != nil {
			return BatchProposal{}, mapPGError(err)
		}
		for qRows.Next() {
			rec, err := scanRecord(qRows)
			if err != nil {
				qRows.Close()
				return BatchProposal{}, err
			}
			existingByID[rec.ID] = rec
		}
		qRows.Close()
		if err := qRows.Err(); err != nil {
			return BatchProposal{}, err
		}
	}

	proposal := BatchProposal{
		ProposalID: uuid.NewString(),
		TableID:    schema.Table.ID,
		Rows:       make([]ProposedRow, 0, len(rows)),
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	for idx, row := range rows {
		recID := strings.TrimSpace(row.RecordID)
		action := "insert"
		beforeData := map[string]any{}
		afterData := cloneMap(row.Data)
		dataVersion := 0
		var autoNum int64

		if recID != "" {
			existing, ok := existingByID[recID]
			if !ok {
				return BatchProposal{}, fmt.Errorf("%w: record %s", ErrNotFound, recID)
			}
			action = "update"
			beforeData = cloneMap(existing.Data)
			afterData = cloneMap(existing.Data)
			maps.Copy(afterData, row.Data)
			dataVersion = existing.DataVersion
			autoNum = existing.AutoNumber
			proposal.Summary.UpdateCount++
		} else {
			proposal.Summary.InsertCount++
		}

		sources := cloneCellSources(row.CellSources)
		exceptions := make([]CellException, 0)

		// 1. Validate cell sizes and field types.
		for k, v := range row.Data {
			if v == nil {
				continue
			}
			if err := ValidateCellSizes(map[string]any{k: v}); err != nil {
				exceptions = append(exceptions, CellException{
					RowIndex:  idx,
					RecordID:  recID,
					FieldKey:  k,
					FieldName: fieldNameOrKey(fieldByKey, k),
					Code:      "value_too_large",
					Severity:  "error",
					Message:   err.Error(),
				})
				continue
			}
			if f, known := fieldByKey[k]; known {
				if msg := validateCellType(f, v); msg != "" {
					exceptions = append(exceptions, CellException{
						RowIndex:  idx,
						RecordID:  recID,
						FieldKey:  f.FieldKey,
						FieldName: f.Name,
						Code:      "type_mismatch",
						Severity:  "error",
						Message:   msg,
						Value:     v,
					})
				}
			}
		}

		// 2. Check required fields.
		for _, f := range schema.Fields {
			if isFieldRequired(f) && isCellValueEmpty(afterData[f.FieldKey]) {
				exceptions = append(exceptions, CellException{
					RowIndex:  idx,
					RecordID:  recID,
					FieldKey:  f.FieldKey,
					FieldName: f.Name,
					Code:      "required_missing",
					Severity:  "error",
					Message:   fmt.Sprintf("required field %q is missing", f.Name),
				})
			}
		}

		// 3. Check cell_sources AI extraction confidence (< 0.8 threshold).
		for k, src := range sources {
			if src.Confidence > 0 && src.Confidence < DefaultLowConfidenceThreshold {
				exceptions = append(exceptions, CellException{
					RowIndex:   idx,
					RecordID:   recID,
					FieldKey:   k,
					FieldName:  fieldNameOrKey(fieldByKey, k),
					Code:       "low_confidence",
					Severity:   "warning",
					Message:    fmt.Sprintf("AI extraction confidence %.2f is below %.2f", src.Confidence, DefaultLowConfidenceThreshold),
					Value:      afterData[k],
					Confidence: src.Confidence,
				})
			}
		}

		// 4. Dry-run computed formulas and inspect margin / threshold anomalies.
		previewComputed, evalErrs := s.formula.EvaluateRecordComputed(
			schema.Fields,
			sortedComputed,
			programs,
			autoNum,
			afterData,
			nil,
		)
		for fKey, evalErr := range evalErrs {
			exceptions = append(exceptions, CellException{
				RowIndex:  idx,
				RecordID:  recID,
				FieldKey:  fKey,
				FieldName: fieldNameOrKey(fieldByKey, fKey),
				Code:      "formula_error",
				Severity:  "error",
				Message:   evalErr.Error(),
			})
		}

		exceptions = append(exceptions, detectBusinessThresholdExceptions(idx, recID, schema.Fields, afterData, previewComputed)...)

		hasExc := len(exceptions) > 0
		if hasExc {
			proposal.Summary.ExceptionRows++
			proposal.Summary.ExceptionCells += len(exceptions)
		}

		proposal.Rows = append(proposal.Rows, ProposedRow{
			RowIndex:        idx,
			Action:          action,
			RecordID:        recID,
			DataVersion:     dataVersion,
			BeforeData:      beforeData,
			AfterData:       afterData,
			PreviewComputed: previewComputed,
			CellSources:     sources,
			Exceptions:      exceptions,
			HasException:    hasExc,
		})
	}

	proposal.Summary.TotalRows = len(rows)
	proposal.ExceptionCount = proposal.Summary.ExceptionCells
	return proposal, nil
}

// CommitBatch atomically upserts all rows in a single transaction, tagging every revision
// in table_record_revisions with the shared batch_id for 1-second batch Undo.
func (s *Store) CommitBatch(
	ctx context.Context,
	tableID string,
	actor Actor,
	batchID string,
	rows []BatchRowInput,
) (BatchCommitResult, error) {
	if s.pooled == nil {
		return BatchCommitResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(rows) == 0 {
		return BatchCommitResult{}, fmt.Errorf("%w: batch rows cannot be empty", ErrInvalid)
	}

	bID := strings.TrimSpace(batchID)
	if bID == "" {
		bID = uuid.NewString()
	} else if _, err := uuid.Parse(bID); err != nil {
		return BatchCommitResult{}, fmt.Errorf("%w: invalid batch_id", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return BatchCommitResult{}, err
	}

	// Pre-evaluate anomalies (non-blocking warnings for caller visibility) while rejecting oversize values.
	proposal, err := s.ProposeUpsertBatch(ctx, tableID, actor, rows)
	if err != nil {
		return BatchCommitResult{}, err
	}
	allExceptions := make([]CellException, 0)
	for _, pr := range proposal.Rows {
		for _, exc := range pr.Exceptions {
			if exc.Code == "value_too_large" {
				return BatchCommitResult{}, fmt.Errorf("%w: row %d field %s", ErrCellValueTooLarge, exc.RowIndex, exc.FieldKey)
			}
			allExceptions = append(allExceptions, exc)
		}
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BatchCommitResult{}, fmt.Errorf("begin commit batch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	result := BatchCommitResult{
		BatchID:    bID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: allExceptions,
	}

	for _, row := range rows {
		isInsert := strings.TrimSpace(row.RecordID) == ""
		rec, err := s.upsertRecordTx(ctx, tx, schema, actor, UpsertRecordInput{
			RecordID:            row.RecordID,
			ExpectedDataVersion: row.ExpectedDataVersion,
			Data:                row.Data,
			CellSources:         row.CellSources,
			BatchID:             bID,
			SkipRecalc:          true,
		})
		if err != nil {
			return BatchCommitResult{}, err
		}
		if isInsert {
			result.Inserted++
		} else {
			result.Updated++
		}
		result.RecordIDs = append(result.RecordIDs, rec.ID)
	}

	if err := tx.Commit(ctx); err != nil {
		return BatchCommitResult{}, fmt.Errorf("commit batch tx: %w", err)
	}

	// Recalculate computed fields for all touched records (never increments data_version).
	if hasComputedFields(schema.Fields) && len(result.RecordIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, result.RecordIDs); err != nil {
			return BatchCommitResult{}, err
		}
	}

	return result, nil
}

// UndoBatch atomically reverses all revisions associated with batchID in reverse chronological order:
//   - Newly inserted rows (data_version = 1 and empty before_diff) are soft-deleted (deleted_at = now());
//   - Modified rows are restored using before_diff;
//   - Each reversed row writes a new audit revision under a fresh UndoBatchID.
func (s *Store) UndoBatch(
	ctx context.Context,
	tableID string,
	actor Actor,
	batchID string,
) (BatchUndoResult, error) {
	if s.pooled == nil {
		return BatchUndoResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(batchID)); err != nil {
		return BatchUndoResult{}, fmt.Errorf("%w: invalid batch_id", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return BatchUndoResult{}, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BatchUndoResult{}, fmt.Errorf("begin undo batch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, `
		SELECT id, record_id::text, data_version, before_diff, after_diff
		FROM table_record_revisions
		WHERE table_id = $1::uuid AND batch_id = $2::uuid
		ORDER BY id DESC
	`, schema.Table.ID, batchID)
	if err != nil {
		return BatchUndoResult{}, mapPGError(err)
	}

	type revItem struct {
		id          int64
		recordID    string
		dataVersion int
		beforeDiff  map[string]any
		afterDiff   map[string]any
	}
	var revs []revItem
	for rows.Next() {
		var it revItem
		var beforeRaw, afterRaw []byte
		if err := rows.Scan(&it.id, &it.recordID, &it.dataVersion, &beforeRaw, &afterRaw); err != nil {
			rows.Close()
			return BatchUndoResult{}, err
		}
		it.beforeDiff = decodeJSONMap(beforeRaw)
		it.afterDiff = decodeJSONMap(afterRaw)
		revs = append(revs, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return BatchUndoResult{}, err
	}
	if len(revs) == 0 {
		return BatchUndoResult{}, fmt.Errorf("%w: batch %s", ErrNotFound, batchID)
	}

	undoBatchID := uuid.NewString()
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)

	res := BatchUndoResult{
		BatchID:     batchID,
		UndoBatchID: undoBatchID,
	}
	var recalcIDs []string

	for _, rev := range revs {
		curr, err := scanRecord(tx.QueryRow(ctx, `
			SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
			       cell_sources, recalc_status, data_version, locked,
			       created_by::text, updated_by::text, updated_by_type,
			       created_at, updated_at, deleted_at
			FROM table_records
			WHERE id = $1::uuid AND table_id = $2::uuid
			FOR UPDATE
		`, rev.recordID, schema.Table.ID))
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return BatchUndoResult{}, mapPGError(err)
		}

		isOriginalInsert := rev.dataVersion == 1 && len(rev.beforeDiff) == 0
		nextVer := curr.DataVersion + 1

		if isOriginalInsert {
			if _, err := tx.Exec(ctx, `
				UPDATE table_records
				SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
				    updated_by_type = $3, updated_at = now()
				WHERE id = $4::uuid AND table_id = $5::uuid
			`, nextVer, actorUUID, recActorType, curr.ID, schema.Table.ID); err != nil {
				return BatchUndoResult{}, mapPGError(err)
			}

			beforeJSON, _ := json.Marshal(curr.Data)
			if _, err := tx.Exec(ctx, `
				INSERT INTO table_record_revisions (
					table_id, record_id, batch_id, run_id, data_version,
					before_diff, after_diff, actor_type, actor_id
				)
				VALUES ($1::uuid, $2::uuid, $3::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, '{}'::jsonb, $7, $8)
			`, schema.Table.ID, curr.ID, undoBatchID, runUUID, nextVer, beforeJSON, revActorType, actor.ID); err != nil {
				return BatchUndoResult{}, mapPGError(err)
			}
			res.Deleted++
			res.RevisionsCreated++
			continue
		}

		// Restore modified row by replaying before_diff onto current data.
		restored := cloneMap(curr.Data)
		for k, prevVal := range rev.beforeDiff {
			if prevVal == nil {
				delete(restored, k)
			} else {
				restored[k] = prevVal
			}
		}
		// Remove keys introduced in after_diff that were absent from before_diff.
		for k := range rev.afterDiff {
			if _, existedInBefore := rev.beforeDiff[k]; !existedInBefore {
				delete(restored, k)
			}
		}

		undoBeforeDiff, undoAfterDiff := computeMapDiff(curr.Data, restored)
		restoredJSON, err := json.Marshal(restored)
		if err != nil {
			return BatchUndoResult{}, err
		}
		undoBeforeJSON, err := json.Marshal(undoBeforeDiff)
		if err != nil {
			return BatchUndoResult{}, err
		}
		undoAfterJSON, err := json.Marshal(undoAfterDiff)
		if err != nil {
			return BatchUndoResult{}, err
		}

		if _, err := tx.Exec(ctx, `
			UPDATE table_records
			SET data = $1::jsonb, deleted_at = NULL, data_version = $2,
			    updated_by = NULLIF($3, '')::uuid, updated_by_type = $4, updated_at = now()
			WHERE id = $5::uuid AND table_id = $6::uuid
		`, restoredJSON, nextVer, actorUUID, recActorType, curr.ID, schema.Table.ID); err != nil {
			return BatchUndoResult{}, mapPGError(err)
		}

		if err := syncRecordLinksTx(ctx, tx, schema, curr.ID, restored); err != nil {
			return BatchUndoResult{}, err
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES ($1::uuid, $2::uuid, $3::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, $7::jsonb, $8, $9)
		`, schema.Table.ID, curr.ID, undoBatchID, runUUID, nextVer, undoBeforeJSON, undoAfterJSON, revActorType, actor.ID); err != nil {
			return BatchUndoResult{}, mapPGError(err)
		}

		res.Restored++
		res.RevisionsCreated++
		recalcIDs = append(recalcIDs, curr.ID)
	}

	if err := tx.Commit(ctx); err != nil {
		return BatchUndoResult{}, fmt.Errorf("commit undo batch tx: %w", err)
	}

	// Recompute computed columns for restored active records without incrementing data_version.
	if hasComputedFields(schema.Fields) && len(recalcIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, recalcIDs); err != nil {
			return BatchUndoResult{}, err
		}
	}

	return res, nil
}

// --- Proposal Validation & Exception Detection Helpers ---

func validateCellType(f Field, val any) string {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
		if _, ok := toFloat64(val); !ok {
			return fmt.Sprintf("field %q (%s) expects a numeric value", f.Name, f.Type)
		}
	case FieldTypeCheckbox:
		if _, ok := val.(bool); !ok {
			return fmt.Sprintf("field %q (checkbox) expects a boolean value", f.Name)
		}
	case FieldTypeDate:
		s, ok := val.(string)
		if !ok || len(strings.TrimSpace(s)) < 10 {
			return fmt.Sprintf("field %q (date) expects an ISO date string (YYYY-MM-DD)", f.Name)
		}
	case FieldTypeSingleSelect:
		s, ok := val.(string)
		if !ok {
			return fmt.Sprintf("field %q (single_select) expects a string option", f.Name)
		}
		if choices := extractChoices(f.Options); len(choices) > 0 {
			if _, valid := choices[s]; !valid {
				return fmt.Sprintf("field %q value %q is not in allowed choices", f.Name, s)
			}
		}
	case FieldTypeMultiSelect:
		switch val.(type) {
		case []any, []string:
		default:
			return fmt.Sprintf("field %q (multi_select) expects a string array", f.Name)
		}
	}
	return ""
}

func extractChoices(opts map[string]any) map[string]struct{} {
	if opts == nil {
		return nil
	}
	raw, ok := opts["choices"]
	if !ok {
		return nil
	}
	out := make(map[string]struct{})
	switch list := raw.(type) {
	case []string:
		for _, c := range list {
			out[c] = struct{}{}
		}
	case []any:
		for _, elem := range list {
			switch x := elem.(type) {
			case string:
				out[x] = struct{}{}
			case map[string]any:
				if v, ok := x["value"].(string); ok {
					out[v] = struct{}{}
				} else if v, ok := x["name"].(string); ok {
					out[v] = struct{}{}
				}
			}
		}
	}
	return out
}

func isFieldRequired(f Field) bool {
	if f.Options == nil {
		return false
	}
	req, _ := f.Options["required"].(bool)
	return req
}

func isCellValueEmpty(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x) == ""
	case []any:
		return len(x) == 0
	case []string:
		return len(x) == 0
	default:
		return false
	}
}

func detectBusinessThresholdExceptions(
	rowIdx int,
	recID string,
	fields []Field,
	data map[string]any,
	computed map[string]any,
) []CellException {
	var out []CellException
	for _, f := range fields {
		var val any
		if IsComputedFieldType(f.Type) {
			val = computed[f.FieldKey]
		} else {
			val = data[f.FieldKey]
		}
		if val == nil {
			continue
		}
		num, ok := toFloat64(val)
		if !ok {
			continue
		}

		lowerKey := strings.ToLower(f.FieldKey + " " + f.Name)
		isMarginField := strings.Contains(lowerKey, "margin") || strings.Contains(f.Name, "毛利")

		var hasCustomMin bool
		var minThresh float64
		if f.Options != nil {
			if mt, exists := f.Options["min_threshold"]; exists {
				if v, ok := toFloat64(mt); ok {
					hasCustomMin = true
					minThresh = v
				}
			}
			if mt, exists := f.Options["min_margin_pct"]; exists {
				if v, ok := toFloat64(mt); ok {
					hasCustomMin = true
					minThresh = v
				}
			}
		}

		if isMarginField && num < 0 {
			out = append(out, CellException{
				RowIndex:  rowIdx,
				RecordID:  recID,
				FieldKey:  f.FieldKey,
				FieldName: f.Name,
				Code:      "negative_margin",
				Severity:  "error",
				Message:   fmt.Sprintf("negative margin %.2f detected on %q", num, f.Name),
				Value:     num,
			})
			continue
		}

		if hasCustomMin && num < minThresh {
			out = append(out, CellException{
				RowIndex:  rowIdx,
				RecordID:  recID,
				FieldKey:  f.FieldKey,
				FieldName: f.Name,
				Code:      "below_threshold",
				Severity:  "warning",
				Message:   fmt.Sprintf("%q value %.2f is below minimum threshold %.2f", f.Name, num, minThresh),
				Value:     num,
			})
		} else if isMarginField && !hasCustomMin && num < DefaultMinMarginPct {
			out = append(out, CellException{
				RowIndex:  rowIdx,
				RecordID:  recID,
				FieldKey:  f.FieldKey,
				FieldName: f.Name,
				Code:      "below_threshold",
				Severity:  "warning",
				Message:   fmt.Sprintf("margin %q %.2f%% is below default threshold %.2f%%", f.Name, num, DefaultMinMarginPct),
				Value:     num,
			})
		}

		if f.Options != nil {
			if mx, exists := f.Options["max_threshold"]; exists {
				if maxVal, ok := toFloat64(mx); ok && num > maxVal {
					out = append(out, CellException{
						RowIndex:  rowIdx,
						RecordID:  recID,
						FieldKey:  f.FieldKey,
						FieldName: f.Name,
						Code:      "above_threshold",
						Severity:  "warning",
						Message:   fmt.Sprintf("%q value %.2f exceeds maximum threshold %.2f", f.Name, num, maxVal),
						Value:     num,
					})
				}
			}
		}
	}
	return out
}

func fieldNameOrKey(byKey map[string]Field, key string) string {
	if f, ok := byKey[key]; ok && f.Name != "" {
		return f.Name
	}
	return key
}
