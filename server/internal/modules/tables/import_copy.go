package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// upsertKeyLookupBatchSize caps how many keys are pushed down per SQL ANY($2) batch,
	// eliminating full-table Go map preloads during UpsertKeyField imports.
	upsertKeyLookupBatchSize = 1000
	// copyImportChunkSize bounds memory per pgx.CopyFrom chunk during large imports.
	copyImportChunkSize = 5000
)

type importLinkSyncItem struct {
	recordID string
	data     map[string]any
}

// resolveUpsertKeyMatches resolves normalized upsert key values to existing record UUIDs
// in bounded 1,000-key SQL `ANY($2)` batches (never scanning the whole table into Go memory).
func (s *Store) resolveUpsertKeyMatches(
	ctx context.Context,
	schema TableWithSchema,
	upsertKey string,
	rawKeys []string,
) (map[string]string, error) {
	result := make(map[string]string)
	if len(rawKeys) == 0 || upsertKey == "" {
		return result, nil
	}

	seen := make(map[string]struct{}, len(rawKeys))
	unique := make([]string, 0, len(rawKeys))
	for _, k := range rawKeys {
		norm := strings.ToLower(strings.TrimSpace(k))
		if norm == "" {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		unique = append(unique, norm)
	}
	if len(unique) == 0 {
		return result, nil
	}

	var targetField Field
	for _, f := range schema.Fields {
		if f.FieldKey == upsertKey {
			targetField = f
			break
		}
	}

	for start := 0; start < len(unique); start += upsertKeyLookupBatchSize {
		end := start + upsertKeyLookupBatchSize
		if end > len(unique) {
			end = len(unique)
		}
		chunk := unique[start:end]

		var rows pgx.Rows
		var err error
		if schema.Table.StorageTier == StorageTierPhysical {
			physName, pErr := PhysicalTableName(schema.Table.ID)
			if pErr != nil {
				return nil, pErr
			}
			expr, _ := physicalFieldExpr(targetField)
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(`
				SELECT id::text, lower(trim((%s)::text))
				FROM %s
				WHERE deleted_at IS NULL
				  AND lower(trim((%s)::text)) = ANY($1::text[])
			`, expr, physName, expr), chunk)
		} else {
			rows, err = s.pooled.Query(ctx, `
				SELECT id::text, lower(trim(fdbase_jsonb_text(data -> $2)))
				FROM table_records
				WHERE table_id = $1::uuid
				  AND deleted_at IS NULL
				  AND lower(trim(fdbase_jsonb_text(data -> $2))) = ANY($3::text[])
			`, schema.Table.ID, upsertKey, chunk)
		}
		if err != nil {
			return nil, mapPGError(err)
		}
		for rows.Next() {
			var rid string
			var normKey *string
			if rows.Scan(&rid, &normKey) == nil && normKey != nil && *normKey != "" {
				result[*normKey] = rid
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// commitImportCopyFrom commits parsed import rows in high-throughput chunks using pgx.CopyFrom
// across BOTH Tier-1 JSONB (`table_records`) and Tier-2 physical tables (`mod_tables_data.t_*`),
// preserving OSP row filters, Wave 1 `approval_lock_fields` HITL gates, sequence segment allocation,
// audit revisions (1-click UndoBatch), and async `table_calc_jobs` recalculation for large imports.
func (s *Store) commitImportCopyFrom(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
) (BatchCommitResult, error) {
	if len(rows) == 0 {
		return BatchCommitResult{BatchID: uuid.NewString(), RecordIDs: []string{}}, nil
	}
	for idx, r := range rows {
		if err := ValidateCellSizes(r.Data); err != nil {
			return BatchCommitResult{}, fmt.Errorf("row %d: %w", idx, err)
		}
	}

	// Enforce OSP rowFilter on targeted updates before approval staging or storage mutation.
	pol, _, govErr := s.resolveGovernance(ctx, schema)
	if govErr != nil {
		return BatchCommitResult{}, govErr
	}
	if pol != nil && strings.TrimSpace(pol.RowFilter) != "" {
		var updateTargets []string
		for _, r := range rows {
			if rid := strings.TrimSpace(r.RecordID); rid != "" {
				updateTargets = append(updateTargets, rid)
			}
		}
		if len(updateTargets) > 0 {
			visibleSet, oErr := s.filterRecordIDsByOSP(ctx, schema, pol, updateTargets)
			if oErr != nil {
				return BatchCommitResult{}, oErr
			}
			for _, rid := range updateTargets {
				if _, ok := visibleSet[rid]; !ok {
					return BatchCommitResult{}, fmt.Errorf("%w: record %s", ErrNotFound, rid)
				}
			}
		}
	}

	// Enforce approval_lock_fields / HITL rules across BOTH Tier-1 and Tier-2 imports.
	if err := s.checkAndStageApprovalIfRequired(ctx, schema, actor, rows); err != nil {
		return BatchCommitResult{}, err
	}

	var (
		res BatchCommitResult
		err error
	)
	if schema.Table.StorageTier == StorageTierPhysical {
		res, err = s.commitImportCopyFromPhysical(ctx, schema, actor, rows)
	} else {
		res, err = s.commitImportCopyFromJSONB(ctx, schema, actor, rows)
	}
	if err != nil {
		return BatchCommitResult{}, err
	}

	if err := s.postCommitImportRecalc(ctx, schema, res.RecordIDs); err != nil {
		return BatchCommitResult{}, err
	}
	return res, nil
}

// postCommitImportRecalc schedules Track B recalculation after bulk import:
//   - Small imports (<= SyncCalcRowThreshold) recalculate synchronously for immediate feedback;
//   - Large imports (> SyncCalcRowThreshold) enqueue into `table_calc_jobs` (which atomically triggers
//     `pg_notify('fdbase_calc_wakeup', table_id)` for zero-latency CalcWorker pickup);
//   - Tier-2 tables with only Track A GENERATED columns skip redundant Go recalculation completely.
func (s *Store) postCommitImportRecalc(ctx context.Context, schema TableWithSchema, recordIDs []string) error {
	if len(recordIDs) == 0 {
		return nil
	}
	if hasTrackBComputedFields(schema) {
		if len(recordIDs) > SyncCalcRowThreshold {
			fullScan := len(recordIDs) > CalcJobFullScanFoldThreshold
			if err := s.EnqueueCalcJob(ctx, schema.Table.ID, "*", recordIDs, fullScan, 0); err != nil {
				return err
			}
		} else {
			if _, err := s.RecalculateRecords(ctx, schema.Table.ID, recordIDs); err != nil {
				return err
			}
		}
	}
	s.recalculateReverseLinkedTables(ctx, schema.Table.ID, recordIDs)
	return nil
}

func (s *Store) commitImportCopyFromJSONB(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
) (BatchCommitResult, error) {
	batchID := uuid.NewString()
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	hasLinkFields := schemaHasLinkFields(schema.Fields)

	res := BatchCommitResult{
		BatchID:    batchID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: make([]CellException, 0),
	}

	for start := 0; start < len(rows); start += copyImportChunkSize {
		end := min(start+copyImportChunkSize, len(rows))
		chunk := rows[start:end]

		var insertCount int64
		var updateIDs []string
		for _, r := range chunk {
			if rid := strings.TrimSpace(r.RecordID); rid == "" {
				insertCount++
			} else {
				updateIDs = append(updateIDs, rid)
			}
		}

		tx, err := s.pooled.Begin(ctx)
		if err != nil {
			return BatchCommitResult{}, fmt.Errorf("begin copy import tx: %w", err)
		}

		var firstAutoNum int64
		if insertCount > 0 {
			firstAutoNum, err = s.nextAutoNumberBatch(ctx, tx, schema.Table.ID, insertCount)
			if err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		existingByID := make(map[string]Record, len(updateIDs))
		if len(updateIDs) > 0 {
			exRows, qErr := tx.Query(ctx, `
				SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
				       cell_sources, recalc_status, data_version, locked,
				       created_by::text, updated_by::text, updated_by_type,
				       created_at, updated_at, deleted_at
				FROM table_records
				WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
				FOR UPDATE
			`, schema.Table.ID, updateIDs)
			if qErr != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(qErr)
			}
			for exRows.Next() {
				rec, sErr := scanRecord(exRows)
				if sErr != nil {
					exRows.Close()
					_ = tx.Rollback(ctx)
					return BatchCommitResult{}, sErr
				}
				existingByID[rec.ID] = rec
			}
			exRows.Close()
			if err := exRows.Err(); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		if _, err := tx.Exec(ctx, `
			CREATE TEMP TABLE tmp_tbl_import (
				id           UUID NOT NULL,
				auto_number  BIGINT NOT NULL,
				data         JSONB NOT NULL,
				data_version INT NOT NULL,
				before_diff  JSONB NOT NULL,
				after_diff   JSONB NOT NULL,
				is_insert    BOOLEAN NOT NULL
			) ON COMMIT DROP
		`); err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, mapPGError(err)
		}

		copyBuf := make([][]any, 0, len(chunk))
		chunkRecIDs := make([]string, 0, len(chunk))
		var linkItems []importLinkSyncItem

		nextAuto := firstAutoNum
		for _, r := range chunk {
			rid := strings.TrimSpace(r.RecordID)
			if rid == "" {
				newID := uuid.NewString()
				autoNum := nextAuto
				nextAuto++

				data := cloneMap(r.Data)
				for _, f := range schema.Fields {
					if f.Type == FieldTypeAutoNumber {
						data[f.FieldKey] = autoNum
					}
				}
				dataJSON, err := json.Marshal(data)
				if err != nil {
					_ = tx.Rollback(ctx)
					return BatchCommitResult{}, err
				}
				copyBuf = append(copyBuf, []any{newID, autoNum, dataJSON, 1, []byte("{}"), dataJSON, true})
				chunkRecIDs = append(chunkRecIDs, newID)
				res.Inserted++
				if hasLinkFields {
					linkItems = append(linkItems, importLinkSyncItem{recordID: newID, data: data})
				}
				continue
			}

			existing, ok := existingByID[rid]
			if !ok {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, fmt.Errorf("%w: record %s", ErrNotFound, rid)
			}
			if existing.Locked {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, fmt.Errorf("%w: record %s", ErrRecordLocked, rid)
			}

			merged := cloneMap(existing.Data)
			maps.Copy(merged, r.Data)
			for _, f := range schema.Fields {
				if f.Type == FieldTypeAutoNumber {
					merged[f.FieldKey] = existing.AutoNumber
				}
			}
			if err := ValidateCellSizes(merged); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
			beforeDiff, afterDiff := computeMapDiff(existing.Data, merged)
			newVer := existing.DataVersion
			if len(beforeDiff) > 0 || len(afterDiff) > 0 {
				newVer++
			}
			mergedJSON, _ := json.Marshal(merged)
			beforeJSON, _ := json.Marshal(beforeDiff)
			afterJSON, _ := json.Marshal(afterDiff)
			copyBuf = append(copyBuf, []any{existing.ID, existing.AutoNumber, mergedJSON, newVer, beforeJSON, afterJSON, false})
			chunkRecIDs = append(chunkRecIDs, existing.ID)
			res.Updated++
			if hasLinkFields {
				linkItems = append(linkItems, importLinkSyncItem{recordID: existing.ID, data: merged})
			}
		}

		if _, err := tx.CopyFrom(
			ctx,
			pgx.Identifier{"tmp_tbl_import"},
			[]string{"id", "auto_number", "data", "data_version", "before_diff", "after_diff", "is_insert"},
			pgx.CopyFromRows(copyBuf),
		); err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, mapPGError(err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO table_records (
				id, table_id, space_id, auto_number, data, computed, cell_sources,
				recalc_status, data_version, locked, created_by, updated_by, updated_by_type
			)
			SELECT
				id, $1::uuid, $2::uuid, auto_number, data, '{}'::jsonb, '{}'::jsonb,
				$3, data_version, false, NULLIF($4, '')::uuid, NULLIF($4, '')::uuid, $5
			FROM tmp_tbl_import
			WHERE is_insert = true
		`, schema.Table.ID, schema.Table.SpaceID, RecalcStatusIdle, actorUUID, recActorType); err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, mapPGError(err)
		}

		if len(updateIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE table_records AS tr
				SET data = s.data,
				    data_version = s.data_version,
				    updated_by = NULLIF($1, '')::uuid,
				    updated_by_type = $2,
				    updated_at = now()
				FROM tmp_tbl_import AS s
				WHERE s.is_insert = false
				  AND tr.id = s.id
				  AND tr.table_id = $3::uuid
			`, actorUUID, recActorType, schema.Table.ID); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			SELECT
				$1::uuid, id, $2::uuid, NULLIF($3, '')::uuid, data_version,
				before_diff, after_diff, $4, $5
			FROM tmp_tbl_import
			WHERE is_insert = true OR before_diff <> '{}'::jsonb OR after_diff <> '{}'::jsonb
		`, schema.Table.ID, batchID, runUUID, revActorType, actor.ID); err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, mapPGError(err)
		}

		for _, li := range linkItems {
			if err := syncRecordLinksTx(ctx, tx, schema, li.recordID, li.data); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		notifyEnv, err := s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
			TableID: schema.Table.ID,
			Op:      RealtimeOpRecordUpsert,
			RowIDs:  chunkRecIDs,
			ActorID: actor.ID,
			BatchID: batchID,
		})
		if err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, err
		}

		if err := tx.Commit(ctx); err != nil {
			return BatchCommitResult{}, fmt.Errorf("commit copy import chunk: %w", err)
		}
		s.dispatchRealtimeAfterCommit(notifyEnv)
		res.RecordIDs = append(res.RecordIDs, chunkRecIDs...)
	}
	return res, nil
}

// commitImportCopyFromPhysical writes Tier-2 physical table imports directly via binary PG17 `pgx.CopyFrom`
// straight into `mod_tables_data.t_*` (strictly skipping GENERATED ALWAYS AS STORED columns), with
// bulk COPY+UPDATE for matched upsert updates and bulk COPY into `table_record_revisions` for 1-click UndoBatch.
func (s *Store) commitImportCopyFromPhysical(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
) (BatchCommitResult, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return BatchCommitResult{}, err
	}
	relName := strings.TrimPrefix(physName, physicalSchemaName+".")

	batchID := uuid.NewString()
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	hasLinkFields := schemaHasLinkFields(schema.Fields)

	var actorArg, runArg any
	if actorUUID != "" {
		actorArg = actorUUID
	}
	if runUUID != "" {
		runArg = runUUID
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	writablePhys := make([]Field, 0, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
		// Strictly skip PG17 GENERATED ALWAYS AS (...) STORED formula columns on INSERT/COPY/UPDATE.
		if isPhysicalDataField(f) && !isPhysicalGeneratedFormulaField(f) && isSafePhysicalColName(f.PhysicalCol) {
			writablePhys = append(writablePhys, f)
		}
	}

	insertCopyCols := make([]string, 0, 10+len(writablePhys))
	insertCopyCols = append(insertCopyCols,
		"id", "auto_number", "computed", "_extra", "recalc_status",
		"data_version", "locked", "created_by", "updated_by", "updated_by_type",
	)
	for _, f := range writablePhys {
		insertCopyCols = append(insertCopyCols, f.PhysicalCol)
	}

	selCols, physSelectFields := physicalSelectList(schema.Fields)

	res := BatchCommitResult{
		BatchID:    batchID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: make([]CellException, 0),
	}

	for start := 0; start < len(rows); start += copyImportChunkSize {
		end := min(start+copyImportChunkSize, len(rows))
		chunk := rows[start:end]

		var insertCount int64
		var updateIDs []string
		for _, r := range chunk {
			if rid := strings.TrimSpace(r.RecordID); rid == "" {
				insertCount++
			} else {
				updateIDs = append(updateIDs, rid)
			}
		}

		tx, err := s.pooled.Begin(ctx)
		if err != nil {
			return BatchCommitResult{}, fmt.Errorf("begin physical copy import tx: %w", err)
		}

		var firstAutoNum int64
		if insertCount > 0 {
			firstAutoNum, err = s.nextAutoNumberBatch(ctx, tx, schema.Table.ID, insertCount)
			if err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		existingByID := make(map[string]Record, len(updateIDs))
		if len(updateIDs) > 0 {
			exRows, qErr := tx.Query(ctx, fmt.Sprintf(
				`SELECT %s FROM %s WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL FOR UPDATE`,
				selCols, physName,
			), updateIDs)
			if qErr != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(qErr)
			}
			for exRows.Next() {
				rec, sErr := scanPhysicalRecord(exRows, schema, physSelectFields)
				if sErr != nil {
					exRows.Close()
					_ = tx.Rollback(ctx)
					return BatchCommitResult{}, sErr
				}
				existingByID[rec.ID] = rec
			}
			exRows.Close()
			if err := exRows.Err(); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		insertCopyBuf := make([][]any, 0, insertCount)
		updateCopyBuf := make([][]any, 0, len(updateIDs))
		revCopyBuf := make([][]any, 0, len(chunk))
		chunkRecIDs := make([]string, 0, len(chunk))
		var linkItems []importLinkSyncItem

		nextAuto := firstAutoNum
		for _, r := range chunk {
			rid := strings.TrimSpace(r.RecordID)
			if rid == "" {
				newID := uuid.NewString()
				autoNum := nextAuto
				nextAuto++

				data := cloneMap(r.Data)
				for _, f := range schema.Fields {
					if f.Type == FieldTypeAutoNumber {
						data[f.FieldKey] = autoNum
					}
				}
				extraJSON, err := marshalPhysicalOverflowJSON(data, fieldByKey)
				if err != nil {
					_ = tx.Rollback(ctx)
					return BatchCommitResult{}, err
				}
				dataJSON, err := json.Marshal(data)
				if err != nil {
					_ = tx.Rollback(ctx)
					return BatchCommitResult{}, err
				}

				rowVals := make([]any, 0, len(insertCopyCols))
				rowVals = append(rowVals,
					newID, autoNum, []byte("{}"), extraJSON, RecalcStatusIdle,
					int32(1), false, actorArg, actorArg, recActorType,
				)
				for _, f := range writablePhys {
					rowVals = append(rowVals, coerceValueForPhysicalCol(f.Type, data[f.FieldKey]))
				}
				insertCopyBuf = append(insertCopyBuf, rowVals)
				revCopyBuf = append(revCopyBuf, []any{
					schema.Table.ID, newID, batchID, runArg, int32(1),
					[]byte("{}"), dataJSON, revActorType, actor.ID,
				})
				chunkRecIDs = append(chunkRecIDs, newID)
				res.Inserted++
				if hasLinkFields {
					linkItems = append(linkItems, importLinkSyncItem{recordID: newID, data: data})
				}
				continue
			}

			existing, ok := existingByID[rid]
			if !ok {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, fmt.Errorf("%w: record %s", ErrNotFound, rid)
			}
			if existing.Locked {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, fmt.Errorf("%w: record %s", ErrRecordLocked, rid)
			}

			merged := cloneMap(existing.Data)
			maps.Copy(merged, r.Data)
			for _, f := range schema.Fields {
				if f.Type == FieldTypeAutoNumber {
					merged[f.FieldKey] = existing.AutoNumber
				}
			}
			if err := ValidateCellSizes(merged); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
			beforeDiff, afterDiff := computeMapDiff(existing.Data, merged)
			dataChanged := len(beforeDiff) > 0 || len(afterDiff) > 0
			newVer := existing.DataVersion
			if dataChanged {
				newVer++
			}
			extraJSON, err := marshalPhysicalOverflowJSON(merged, fieldByKey)
			if err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}

			updVals := make([]any, 0, 3+len(writablePhys))
			updVals = append(updVals, existing.ID, extraJSON, int32(newVer))
			for _, f := range writablePhys {
				updVals = append(updVals, coerceValueForPhysicalCol(f.Type, merged[f.FieldKey]))
			}
			updateCopyBuf = append(updateCopyBuf, updVals)
			if dataChanged {
				beforeJSON, _ := json.Marshal(beforeDiff)
				afterJSON, _ := json.Marshal(afterDiff)
				revCopyBuf = append(revCopyBuf, []any{
					schema.Table.ID, existing.ID, batchID, runArg, int32(newVer),
					beforeJSON, afterJSON, revActorType, actor.ID,
				})
			}
			chunkRecIDs = append(chunkRecIDs, existing.ID)
			res.Updated++
			if hasLinkFields {
				linkItems = append(linkItems, importLinkSyncItem{recordID: existing.ID, data: merged})
			}
		}

		// 1. Direct pgx.CopyFrom straight into Tier-2 physical table `mod_tables_data.t_*`.
		if len(insertCopyBuf) > 0 {
			if _, err := tx.CopyFrom(
				ctx,
				pgx.Identifier{physicalSchemaName, relName},
				insertCopyCols,
				pgx.CopyFromRows(insertCopyBuf),
			); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
		}

		// 2. Bulk CopyFrom into temp staging + single UPDATE for matched existing rows (skipping GENERATED cols).
		if len(updateCopyBuf) > 0 {
			tmpColsDDL := make([]string, 0, 3+len(writablePhys))
			tmpColsDDL = append(tmpColsDDL, "id UUID NOT NULL", "_extra JSONB NOT NULL", "data_version INT NOT NULL")
			updCopyCols := make([]string, 0, 3+len(writablePhys))
			updCopyCols = append(updCopyCols, "id", "_extra", "data_version")
			updSets := make([]string, 0, 5+len(writablePhys))
			updSets = append(updSets,
				"_extra = s._extra",
				"data_version = s.data_version",
				"updated_by = NULLIF($1, '')::uuid",
				"updated_by_type = $2",
				"updated_at = now()",
			)
			for _, f := range writablePhys {
				qcol := quotePhysicalIdent(f.PhysicalCol)
				tmpColsDDL = append(tmpColsDDL, fmt.Sprintf("%s %s", qcol, physicalColumnType(f.Type)))
				updCopyCols = append(updCopyCols, f.PhysicalCol)
				updSets = append(updSets, fmt.Sprintf("%s = s.%s", qcol, qcol))
			}

			if _, err := tx.Exec(ctx, fmt.Sprintf(
				`CREATE TEMP TABLE tmp_phys_import_upd (%s) ON COMMIT DROP`,
				strings.Join(tmpColsDDL, ", "),
			)); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
			if _, err := tx.CopyFrom(
				ctx,
				pgx.Identifier{"tmp_phys_import_upd"},
				updCopyCols,
				pgx.CopyFromRows(updateCopyBuf),
			); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
			if _, err := tx.Exec(ctx, fmt.Sprintf(`
				UPDATE %s AS dst
				SET %s
				FROM tmp_phys_import_upd AS s
				WHERE dst.id = s.id
			`, physName, strings.Join(updSets, ", ")), actorUUID, recActorType); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
		}

		// 3. Bulk CopyFrom audit revisions for 1-click UndoBatch parity.
		if len(revCopyBuf) > 0 {
			if _, err := tx.CopyFrom(
				ctx,
				pgx.Identifier{"table_record_revisions"},
				[]string{"table_id", "record_id", "batch_id", "run_id", "data_version", "before_diff", "after_diff", "actor_type", "actor_id"},
				pgx.CopyFromRows(revCopyBuf),
			); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, mapPGError(err)
			}
		}

		for _, li := range linkItems {
			if err := syncRecordLinksTx(ctx, tx, schema, li.recordID, li.data); err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		notifyEnv, err := s.notifyTableChangeTx(ctx, tx, RealtimeEnvelope{
			TableID: schema.Table.ID,
			Op:      RealtimeOpRecordUpsert,
			RowIDs:  chunkRecIDs,
			ActorID: actor.ID,
			BatchID: batchID,
		})
		if err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, err
		}

		if err := tx.Commit(ctx); err != nil {
			return BatchCommitResult{}, fmt.Errorf("commit physical copy import chunk: %w", err)
		}
		s.dispatchRealtimeAfterCommit(notifyEnv)
		res.RecordIDs = append(res.RecordIDs, chunkRecIDs...)
	}
	return res, nil
}

func schemaHasLinkFields(fields []Field) bool {
	for _, f := range fields {
		if f.Type == FieldTypeLink {
			return true
		}
	}
	return false
}

func marshalPhysicalOverflowJSON(data map[string]any, fieldByKey map[string]Field) ([]byte, error) {
	extraMap := make(map[string]any)
	for k, v := range data {
		f, ok := fieldByKey[k]
		if !ok || !isPhysicalDataField(f) || f.PhysicalCol == physicalOverflowCol || !isSafePhysicalColName(f.PhysicalCol) {
			extraMap[k] = v
		}
	}
	return json.Marshal(extraMap)
}
