package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/mail"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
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

	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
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

		sources := make(map[string]CellSource, len(row.CellSources))
		for k, src := range row.CellSources {
			sources[k] = NormalizeCellSource(src)
		}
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

		// 4. Dry-run computed formulas (with live lookup/rollup values resolved from target tables) and inspect anomalies.
		rowLookups := s.loadProposalLookupValues(ctx, schema.Fields, afterData)
		previewComputed, evalErrs := s.formula.EvaluateRecordComputed(
			schema.Fields,
			sortedComputed,
			programs,
			autoNum,
			afterData,
			rowLookups,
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

	// Fail fast on oversize cells (>32KB) before opening a DB transaction.
	// Avoid redundantly re-running ProposeUpsertBatch (which duplicates schema/row reads,
	// N+1 lookup loads, and formula dry-runs that RecalculateRecords performs once after commit).
	for idx, row := range rows {
		if err := ValidateCellSizes(row.Data); err != nil {
			return BatchCommitResult{}, fmt.Errorf("row %d: %w", idx, err)
		}
	}

	// Enforce approval_lock_fields / HITL rules before committing the batch.
	if err := s.checkAndStageApprovalIfRequired(ctx, schema, actor, rows); err != nil {
		return BatchCommitResult{}, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BatchCommitResult{}, fmt.Errorf("begin commit batch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	result := BatchCommitResult{
		BatchID:    bID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: make([]CellException, 0),
	}

	for idx, row := range rows {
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
		result.Exceptions = append(result.Exceptions, collectCommitRowExceptions(idx, rec.ID, schema.Fields, fieldByKey, row.Data, rec.Data, row.CellSources)...)
	}

	notifyEnv, err := s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
		TableID: schema.Table.ID,
		Op:      RealtimeOpRecordUpsert,
		RowIDs:  result.RecordIDs,
		ActorID: actor.ID,
		BatchID: bID,
	})
	if err != nil {
		return BatchCommitResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return BatchCommitResult{}, fmt.Errorf("commit batch tx: %w", err)
	}

	s.dispatchRealtimeAfterCommit(notifyEnv)

	// Recalculate computed fields for all touched records (never increments data_version).
	if hasComputedFields(schema.Fields) && len(result.RecordIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, result.RecordIDs); err != nil {
			return BatchCommitResult{}, err
		}
	}
	if len(result.RecordIDs) > 0 {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, result.RecordIDs)
	}

	return result, nil
}

type undoRevItem struct {
	id          int64
	recordID    string
	dataVersion int
	beforeDiff  map[string]any
	afterDiff   map[string]any
}

func loadBatchRevisions(ctx context.Context, q querier, tableID, batchID string) ([]undoRevItem, error) {
	rows, err := q.Query(ctx, `
		SELECT id, record_id::text, data_version, before_diff, after_diff
		FROM table_record_revisions
		WHERE table_id = $1::uuid AND batch_id = $2::uuid
		ORDER BY id DESC
	`, tableID, batchID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	var revs []undoRevItem
	for rows.Next() {
		var it undoRevItem
		var beforeRaw, afterRaw []byte
		if err := rows.Scan(&it.id, &it.recordID, &it.dataVersion, &beforeRaw, &afterRaw); err != nil {
			return nil, err
		}
		it.beforeDiff = decodeJSONMap(beforeRaw)
		it.afterDiff = decodeJSONMap(afterRaw)
		revs = append(revs, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return revs, nil
}

func computeUndoRestoredData(currData, beforeDiff, afterDiff map[string]any) map[string]any {
	restored := cloneMap(currData)
	for k, prevVal := range beforeDiff {
		if prevVal == nil {
			delete(restored, k)
		} else {
			restored[k] = prevVal
		}
	}
	for k := range afterDiff {
		if _, existedInBefore := beforeDiff[k]; !existedInBefore {
			delete(restored, k)
		}
	}
	return restored
}

// UndoBatch atomically reverses all revisions associated with batchID in reverse chronological order:
//   - Enforces OSP rowFilter, record Locked protection, and approval_lock_fields HITL gating;
//   - Newly inserted rows (data_version = 1 and empty before_diff) are soft-deleted (deleted_at = now());
//   - Modified rows are restored using before_diff;
//   - Emits PG17 LISTEN/NOTIFY realtime invalidation and writes new audit revisions under UndoBatchID.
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
	pol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return BatchUndoResult{}, err
	}

	revs, err := loadBatchRevisions(ctx, s.pooled, schema.Table.ID, batchID)
	if err != nil {
		return BatchUndoResult{}, err
	}
	if len(revs) == 0 {
		return BatchUndoResult{}, fmt.Errorf("%w: batch %s", ErrNotFound, batchID)
	}

	// Pre-validate OSP scope, locked records, and HITL approval_lock_fields before mutating storage.
	driver := s.driverFor(schema.Table)
	var approvalChanges []undoApprovalRow
	checkTx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BatchUndoResult{}, fmt.Errorf("begin undo precheck tx: %w", err)
	}
	for _, rev := range revs {
		curr, lErr := driver.LoadRecordForUpdateTx(ctx, checkTx, schema, rev.recordID, true)
		if errors.Is(lErr, ErrNotFound) {
			continue
		}
		if lErr != nil {
			_ = checkTx.Rollback(ctx)
			return BatchUndoResult{}, lErr
		}
		if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
			allowed, evalErr := policy.EvalExpr(pol.RowFilter, principal, curr.Data)
			if evalErr != nil || !allowed {
				_ = checkTx.Rollback(ctx)
				return BatchUndoResult{}, fmt.Errorf("%w: record %s outside OSP scope", ErrForbidden, curr.ID)
			}
		}
		if curr.Locked {
			_ = checkTx.Rollback(ctx)
			return BatchUndoResult{}, fmt.Errorf("%w: record %s", ErrRecordLocked, curr.ID)
		}

		isOriginalInsert := rev.dataVersion == 1 && len(rev.beforeDiff) == 0
		changedKeys := make(map[string]struct{})
		merged := cloneMap(curr.Data)
		if isOriginalInsert {
			for k, v := range curr.Data {
				if v != nil {
					changedKeys[k] = struct{}{}
				}
			}
		} else {
			restored := computeUndoRestoredData(curr.Data, rev.beforeDiff, rev.afterDiff)
			undoBefore, undoAfter := computeMapDiff(curr.Data, restored)
			for k := range undoBefore {
				changedKeys[k] = struct{}{}
			}
			for k := range undoAfter {
				changedKeys[k] = struct{}{}
			}
			merged = restored
		}
		if len(changedKeys) > 0 {
			approvalChanges = append(approvalChanges, undoApprovalRow{
				RecordID:    curr.ID,
				ChangedKeys: changedKeys,
				MergedRow:   merged,
			})
		}
	}
	_ = checkTx.Rollback(ctx)

	if err := s.checkAndStageUndoApprovalIfRequired(ctx, schema, actor, batchID, approvalChanges); err != nil {
		return BatchUndoResult{}, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return BatchUndoResult{}, fmt.Errorf("begin undo batch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	res, touchedIDs, recalcIDs, notifyEnv, err := s.executeUndoBatchTx(ctx, tx, schema, actor, batchID)
	if err != nil {
		return BatchUndoResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return BatchUndoResult{}, fmt.Errorf("commit undo batch tx: %w", err)
	}

	if notifyEnv.TableID != "" {
		s.dispatchRealtimeAfterCommit(notifyEnv)
	}

	// Recompute computed columns for restored active records without incrementing data_version.
	if hasComputedFields(schema.Fields) && len(recalcIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, recalcIDs); err != nil {
			return BatchUndoResult{}, err
		}
	}
	if len(touchedIDs) > 0 {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, touchedIDs)
	}

	return res, nil
}

func (s *Store) executeUndoBatchTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	batchID string,
) (BatchUndoResult, []string, []string, RealtimeEnvelope, error) {
	revs, err := loadBatchRevisions(ctx, tx, schema.Table.ID, batchID)
	if err != nil {
		return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
	}
	if len(revs) == 0 {
		return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, fmt.Errorf("%w: batch %s", ErrNotFound, batchID)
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
	var touchedIDs []string

	driver := s.driverFor(schema.Table)
	for _, rev := range revs {
		curr, err := driver.LoadRecordForUpdateTx(ctx, tx, schema, rev.recordID, true)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}
		if curr.Locked {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, fmt.Errorf("%w: record %s", ErrRecordLocked, curr.ID)
		}

		isOriginalInsert := rev.dataVersion == 1 && len(rev.beforeDiff) == 0
		nextVer := curr.DataVersion + 1
		touchedIDs = append(touchedIDs, curr.ID)

		if isOriginalInsert {
			if schema.Table.StorageTier == StorageTierPhysical {
				physName, pErr := PhysicalTableName(schema.Table.ID)
				if pErr != nil {
					return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, pErr
				}
				if _, err := tx.Exec(ctx, fmt.Sprintf(`
					UPDATE %s
					SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
					    updated_by_type = $3, updated_at = now()
					WHERE id = $4::uuid
				`, physName), nextVer, actorUUID, recActorType, curr.ID); err != nil {
					return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, mapPGError(err)
				}
			} else {
				if _, err := tx.Exec(ctx, `
					UPDATE table_records
					SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
					    updated_by_type = $3, updated_at = now()
					WHERE id = $4::uuid AND table_id = $5::uuid
				`, nextVer, actorUUID, recActorType, curr.ID, schema.Table.ID); err != nil {
					return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, mapPGError(err)
				}
			}

			beforeJSON, _ := json.Marshal(curr.Data)
			if _, err := tx.Exec(ctx, `
				INSERT INTO table_record_revisions (
					table_id, record_id, batch_id, run_id, data_version,
					before_diff, after_diff, actor_type, actor_id
				)
				VALUES ($1::uuid, $2::uuid, $3::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, '{}'::jsonb, $7, $8)
			`, schema.Table.ID, curr.ID, undoBatchID, runUUID, nextVer, beforeJSON, revActorType, actor.ID); err != nil {
				return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, mapPGError(err)
			}
			res.Deleted++
			res.RevisionsCreated++
			continue
		}

		restored := computeUndoRestoredData(curr.Data, rev.beforeDiff, rev.afterDiff)
		undoBeforeDiff, undoAfterDiff := computeMapDiff(curr.Data, restored)
		undoBeforeJSON, err := json.Marshal(undoBeforeDiff)
		if err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}
		undoAfterJSON, err := json.Marshal(undoAfterDiff)
		if err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}

		if err := driver.RestoreRecordTx(ctx, tx, schema, curr.ID, restored, nextVer, actor); err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}

		if err := syncRecordLinksTx(ctx, tx, schema, curr.ID, restored); err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES ($1::uuid, $2::uuid, $3::uuid, NULLIF($4, '')::uuid, $5, $6::jsonb, $7::jsonb, $8, $9)
		`, schema.Table.ID, curr.ID, undoBatchID, runUUID, nextVer, undoBeforeJSON, undoAfterJSON, revActorType, actor.ID); err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, mapPGError(err)
		}

		res.Restored++
		res.RevisionsCreated++
		recalcIDs = append(recalcIDs, curr.ID)
	}

	var notifyEnv RealtimeEnvelope
	if len(touchedIDs) > 0 {
		notifyOp := RealtimeOpBatchInvalidation
		if res.Restored == 0 && res.Deleted > 0 {
			notifyOp = RealtimeOpRecordDelete
		} else if res.Deleted == 0 && res.Restored > 0 {
			notifyOp = RealtimeOpRecordUpsert
		}
		notifyEnv, err = s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
			TableID: schema.Table.ID,
			Op:      notifyOp,
			RowIDs:  touchedIDs,
			ActorID: actor.ID,
			BatchID: undoBatchID,
		})
		if err != nil {
			return BatchUndoResult{}, nil, nil, RealtimeEnvelope{}, err
		}
	}

	return res, touchedIDs, recalcIDs, notifyEnv, nil
}

// loadProposalLookupValues resolves target record values for lookup/rollup fields based on
// link IDs inside a proposed row's afterData, enabling accurate preview_computed dry-runs.
func (s *Store) loadProposalLookupValues(
	ctx context.Context,
	fields []Field,
	afterData map[string]any,
) map[string][]any {
	if s.pooled == nil || len(afterData) == 0 {
		return nil
	}
	fieldByKey := make(map[string]Field, len(fields))
	var lookupFields []Field
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
		if f.Type == FieldTypeLookup || f.Type == FieldTypeRollup {
			lookupFields = append(lookupFields, f)
		}
	}
	if len(lookupFields) == 0 {
		return nil
	}

	out := make(map[string][]any)
	for _, lf := range lookupFields {
		if lf.Options == nil {
			continue
		}
		linkFieldKey, _ := lf.Options["link_field_key"].(string)
		targetFieldKey, _ := lf.Options["target_field_key"].(string)
		if linkFieldKey == "" || targetFieldKey == "" {
			continue
		}
		linkField, ok := fieldByKey[linkFieldKey]
		if !ok {
			continue
		}
		targetTableID, _ := linkField.Options["target_table_id"].(string)
		if _, err := uuid.Parse(strings.TrimSpace(targetTableID)); err != nil {
			continue
		}
		rawIDs := extractStringSlice(afterData[linkFieldKey])
		validIDs := make([]string, 0, len(rawIDs))
		for _, id := range rawIDs {
			if _, err := uuid.Parse(id); err == nil {
				validIDs = append(validIDs, id)
			}
		}
		if len(validIDs) == 0 {
			continue
		}
		rows, err := s.pooled.Query(ctx, `
			SELECT id::text, data, computed
			FROM table_records
			WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
		`, targetTableID, validIDs)
		if err != nil {
			continue
		}
		byID := make(map[string]any, len(validIDs))
		for rows.Next() {
			var rid string
			var dRaw, cRaw []byte
			if rows.Scan(&rid, &dRaw, &cRaw) == nil {
				d := decodeJSONMap(dRaw)
				c := decodeJSONMap(cRaw)
				val, exists := d[targetFieldKey]
				if !exists {
					val = c[targetFieldKey]
				}
				byID[rid] = val
			}
		}
		rows.Close()
		vals := make([]any, 0, len(validIDs))
		for _, id := range validIDs {
			if v, ok := byID[id]; ok {
				vals = append(vals, v)
			}
		}
		out[lf.FieldKey] = vals
	}
	return out
}

// StripSensitiveProposal removes all sensitive=true field entries from a BatchProposal in place.
func StripSensitiveProposal(fields []Field, prop *BatchProposal, canViewSensitive bool) {
	if prop == nil || canViewSensitive {
		return
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return
	}
	for i := range prop.Rows {
		row := &prop.Rows[i]
		row.BeforeData = stripMapKeys(row.BeforeData, sensitiveKeys)
		row.AfterData = stripMapKeys(row.AfterData, sensitiveKeys)
		row.PreviewComputed = stripMapKeys(row.PreviewComputed, sensitiveKeys)
		row.CellSources = stripCellSourceKeys(row.CellSources, sensitiveKeys)
		if len(row.Exceptions) > 0 {
			filtered := make([]CellException, 0, len(row.Exceptions))
			for _, exc := range row.Exceptions {
				if _, blocked := sensitiveKeys[exc.FieldKey]; blocked {
					continue
				}
				filtered = append(filtered, exc)
			}
			row.Exceptions = filtered
			row.HasException = len(filtered) > 0
		}
	}
	var excRows, excCells int
	for _, r := range prop.Rows {
		if r.HasException {
			excRows++
			excCells += len(r.Exceptions)
		}
	}
	prop.Summary.ExceptionRows = excRows
	prop.Summary.ExceptionCells = excCells
	prop.ExceptionCount = excCells
}

// --- Proposal Validation & Exception Detection Helpers ---

func validateCellType(f Field, val any) string {
	switch NormalizeFieldType(f.Type) {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
		if _, ok := toFloat64(val); !ok {
			return fmt.Sprintf("field %q (%s) expects a numeric value", f.Name, f.Type)
		}
	case FieldTypeCheckbox:
		if _, ok := val.(bool); !ok {
			return fmt.Sprintf("field %q (checkbox) expects a boolean value", f.Name)
		}
	case FieldTypeDate, FieldTypeDateTime:
		s, ok := val.(string)
		if !ok || !isValidDateOrDateTime(s) {
			return fmt.Sprintf("field %q (%s) expects a valid ISO date string (YYYY-MM-DD)", f.Name, f.Type)
		}
	case FieldTypeURL:
		s, ok := val.(string)
		if !ok {
			return fmt.Sprintf("field %q (url) expects a URL string", f.Name)
		}
		trimmed := strings.TrimSpace(s)
		if trimmed != "" {
			u, err := url.Parse(trimmed)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "fdb") || u.Host == "" {
				return fmt.Sprintf("field %q (url) expects an http(s):// or fdb:// URL", f.Name)
			}
		}
	case FieldTypeEmail:
		s, ok := val.(string)
		if !ok {
			return fmt.Sprintf("field %q (email) expects an email address", f.Name)
		}
		trimmed := strings.TrimSpace(s)
		if trimmed != "" {
			if _, err := mail.ParseAddress(trimmed); err != nil || !strings.Contains(trimmed, "@") {
				return fmt.Sprintf("field %q (email) value %q is not a valid email", f.Name, trimmed)
			}
		}
	case FieldTypeSingleSelect:
		s, ok := val.(string)
		if !ok {
			return fmt.Sprintf("field %q (single_select) expects a string option", f.Name)
		}
		if choices := extractChoices(f.Options); len(choices) > 0 && strings.TrimSpace(s) != "" {
			if _, valid := choices[s]; !valid {
				return fmt.Sprintf("field %q value %q is not in allowed choices", f.Name, s)
			}
		}
	case FieldTypeMultiSelect:
		items := extractStringSlice(val)
		switch val.(type) {
		case []any, []string:
		default:
			return fmt.Sprintf("field %q (multi_select) expects a string array", f.Name)
		}
		if choices := extractChoices(f.Options); len(choices) > 0 {
			for _, item := range items {
				if _, valid := choices[item]; !valid {
					return fmt.Sprintf("field %q value %q is not in allowed choices", f.Name, item)
				}
			}
		}
	}
	return ""
}

func isValidDateOrDateTime(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return true
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05",
		"2006-01-02 15:04",
		"2006-01-02T15:04",
		"2006-01-02",
	} {
		if _, err := time.Parse(layout, s); err == nil {
			return true
		}
	}
	return false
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

func collectCommitRowExceptions(
	rowIdx int,
	recID string,
	fields []Field,
	fieldByKey map[string]Field,
	inputData map[string]any,
	mergedData map[string]any,
	inputSources map[string]CellSource,
) []CellException {
	var exceptions []CellException
	for k, v := range inputData {
		if v == nil {
			continue
		}
		if f, known := fieldByKey[k]; known {
			if msg := validateCellType(f, v); msg != "" {
				exceptions = append(exceptions, CellException{
					RowIndex:  rowIdx,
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
	for _, f := range fields {
		if isFieldRequired(f) && isCellValueEmpty(mergedData[f.FieldKey]) {
			exceptions = append(exceptions, CellException{
				RowIndex:  rowIdx,
				RecordID:  recID,
				FieldKey:  f.FieldKey,
				FieldName: f.Name,
				Code:      "required_missing",
				Severity:  "error",
				Message:   fmt.Sprintf("required field %q is missing", f.Name),
			})
		}
	}
	for k, rawSrc := range inputSources {
		src := NormalizeCellSource(rawSrc)
		if src.Confidence > 0 && src.Confidence < DefaultLowConfidenceThreshold {
			exceptions = append(exceptions, CellException{
				RowIndex:   rowIdx,
				RecordID:   recID,
				FieldKey:   k,
				FieldName:  fieldNameOrKey(fieldByKey, k),
				Code:       "low_confidence",
				Severity:   "warning",
				Message:    fmt.Sprintf("AI extraction confidence %.2f is below %.2f", src.Confidence, DefaultLowConfidenceThreshold),
				Value:      mergedData[k],
				Confidence: src.Confidence,
			})
		}
	}
	return exceptions
}

func fieldNameOrKey(byKey map[string]Field, key string) string {
	if f, ok := byKey[key]; ok && f.Name != "" {
		return f.Name
	}
	return key
}
