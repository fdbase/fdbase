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
	// copyImportChunkSize bounds memory per pgx.CopyFrom staging chunk during large imports.
	copyImportChunkSize = 5000
)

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

	// Deduplicate normalized keys.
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
// into a transaction-local temporary staging table, reducing 5,000-row imports from ~25,000 RTTs
// to < 10 RTTs while preserving batch_id revisions (1-click UndoBatch) and link synchronization.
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

	// Tier-2 physical tables delegate cleanly through chunked transactional batching
	// so every strongly typed physical column stays 100% consistent.
	if schema.Table.StorageTier == StorageTierPhysical {
		return s.commitImportChunkedPhysical(ctx, schema, actor, rows)
	}

	batchID := uuid.NewString()
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)

	hasLinkFields := false
	for _, f := range schema.Fields {
		if f.Type == FieldTypeLink {
			hasLinkFields = true
			break
		}
	}

	res := BatchCommitResult{
		BatchID:    batchID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: make([]CellException, 0),
	}

	for start := 0; start < len(rows); start += copyImportChunkSize {
		end := start + copyImportChunkSize
		if end > len(rows) {
			end = len(rows)
		}
		chunk := rows[start:end]

		var insertIdxs []int
		var updateIDs []string
		for i, r := range chunk {
			if strings.TrimSpace(r.RecordID) == "" {
				insertIdxs = append(insertIdxs, i)
			} else {
				updateIDs = append(updateIDs, strings.TrimSpace(r.RecordID))
			}
		}

		tx, err := s.pooled.Begin(ctx)
		if err != nil {
			return BatchCommitResult{}, fmt.Errorf("begin copy import tx: %w", err)
		}

		// Pre-allocate contiguous auto_number segment for all inserts in this chunk (1 RTT or 0 RTT).
		var firstAutoNum int64
		if len(insertIdxs) > 0 {
			firstAutoNum, err = s.nextAutoNumberBatch(ctx, tx, schema.Table.ID, int64(len(insertIdxs)))
			if err != nil {
				_ = tx.Rollback(ctx)
				return BatchCommitResult{}, err
			}
		}

		// Preload existing rows for updates in a single batch query.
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
		type linkSyncItem struct {
			recordID string
			data     map[string]any
		}
		var linkItems []linkSyncItem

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
					linkItems = append(linkItems, linkSyncItem{recordID: newID, data: data})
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
				linkItems = append(linkItems, linkSyncItem{recordID: existing.ID, data: merged})
			}
		}

		// High-throughput COPY into staging table.
		if _, err := tx.CopyFrom(
			ctx,
			pgx.Identifier{"tmp_tbl_import"},
			[]string{"id", "auto_number", "data", "data_version", "before_diff", "after_diff", "is_insert"},
			pgx.CopyFromRows(copyBuf),
		); err != nil {
			_ = tx.Rollback(ctx)
			return BatchCommitResult{}, mapPGError(err)
		}

		// Bulk INSERT new records from staging.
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

		// Bulk UPDATE modified records from staging.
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

		// Bulk INSERT audit revisions (supports 1-click UndoBatch).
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

	if hasComputedFields(schema.Fields) && len(res.RecordIDs) > 0 {
		if _, err := s.RecalculateRecords(ctx, schema.Table.ID, res.RecordIDs); err != nil {
			return BatchCommitResult{}, err
		}
	}
	if len(res.RecordIDs) > 0 {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, res.RecordIDs)
	}
	return res, nil
}

func (s *Store) commitImportChunkedPhysical(
	ctx context.Context,
	schema TableWithSchema,
	actor Actor,
	rows []BatchRowInput,
) (BatchCommitResult, error) {
	batchID := uuid.NewString()
	res := BatchCommitResult{
		BatchID:    batchID,
		RecordIDs:  make([]string, 0, len(rows)),
		Exceptions: make([]CellException, 0),
	}
	for start := 0; start < len(rows); start += copyImportChunkSize {
		end := start + copyImportChunkSize
		if end > len(rows) {
			end = len(rows)
		}
		part, err := s.CommitBatch(ctx, schema.Table.ID, actor, batchID, rows[start:end])
		if err != nil {
			return BatchCommitResult{}, err
		}
		res.Inserted += part.Inserted
		res.Updated += part.Updated
		res.RecordIDs = append(res.RecordIDs, part.RecordIDs...)
		res.Exceptions = append(res.Exceptions, part.Exceptions...)
	}
	return res, nil
}
