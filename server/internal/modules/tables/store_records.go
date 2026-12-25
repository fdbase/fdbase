package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

// ValidateCellSizes enforces the 32KB single-cell hard limit to prevent 2KB TOAST write amplification in JSONB.
func ValidateCellSizes(data map[string]any) error {
	for k, v := range data {
		if v == nil {
			continue
		}
		if s, ok := v.(string); ok {
			if len(s) > MaxCellValueBytes {
				return fmt.Errorf("%w: field %q length %d bytes > %d", ErrCellValueTooLarge, k, len(s), MaxCellValueBytes)
			}
			continue
		}
		raw, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("%w: field %q invalid json: %v", ErrInvalid, k, err)
		}
		if len(raw) > MaxCellValueBytes {
			return fmt.Errorf("%w: field %q encoded size %d bytes > %d", ErrCellValueTooLarge, k, len(raw), MaxCellValueBytes)
		}
	}
	return nil
}

// UpsertRecord atomically inserts or updates a record:
//   - Inserts allocate a concurrency-safe auto_number via table_sequences ON CONFLICT DO UPDATE;
//   - Updates verify expected_data_version optimistic lock and increment data_version ONLY when data changes;
//   - Revisions are recorded in table_record_revisions in the same transaction;
//   - Computed fields (formula/lookup/rollup) are recalculated afterward without incrementing data_version.
func (s *Store) UpsertRecord(ctx context.Context, tableID string, actor Actor, in UpsertRecordInput) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if err := ValidateCellSizes(in.Data); err != nil {
		return Record{}, err
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return Record{}, fmt.Errorf("begin upsert record tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rec, err := s.upsertRecordTx(ctx, tx, schema, actor, in)
	if err != nil {
		return Record{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Record{}, fmt.Errorf("commit upsert record tx: %w", err)
	}

	// Recompute formula/lookup/rollup fields without incrementing data_version.
	if !in.SkipRecalc && hasComputedFields(schema.Fields) {
		if _, err := s.RecalculateRecords(ctx, tableID, []string{rec.ID}); err != nil {
			return Record{}, err
		}
		refreshed, err := s.GetRecord(ctx, tableID, rec.ID, true)
		if err == nil {
			rec = refreshed
		}
	}

	if !in.SkipRecalc {
		s.recalculateReverseLinkedTables(ctx, schema.Table.ID, []string{rec.ID})
	}

	s.publishRecordEvent(ctx, schema.Table, rec)
	return rec, nil
}

func (s *Store) upsertRecordTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	actor Actor,
	in UpsertRecordInput,
) (Record, error) {
	recActorType := normalizeRecordActorType(actor.Type)
	revActorType := normalizeRevisionActorType(actor.Type)
	actorUUID := validUUIDOrEmpty(actor.ID)
	runUUID := validUUIDOrEmpty(actor.RunID)
	batchUUID := validUUIDOrEmpty(in.BatchID)

	if strings.TrimSpace(in.RecordID) == "" {
		// Concurrency-safe atomic auto_number allocation.
		var autoNum int64
		if err := tx.QueryRow(ctx, `
			INSERT INTO table_sequences (table_id, last_value)
			VALUES ($1::uuid, 1)
			ON CONFLICT (table_id) DO UPDATE
				SET last_value = table_sequences.last_value + 1
			RETURNING last_value
		`, schema.Table.ID).Scan(&autoNum); err != nil {
			return Record{}, mapPGError(err)
		}

		data := cloneMap(in.Data)
		// Mirror auto_number into any auto_number field_key for convenient display/sorting.
		for _, f := range schema.Fields {
			if f.Type == FieldTypeAutoNumber {
				data[f.FieldKey] = autoNum
			}
		}
		if err := ValidateCellSizes(data); err != nil {
			return Record{}, err
		}

		sources := make(map[string]CellSource, len(in.CellSources))
		for k, v := range in.CellSources {
			sources[k] = NormalizeCellSource(v)
		}
		dataJSON, err := json.Marshal(data)
		if err != nil {
			return Record{}, err
		}
		srcJSON, err := json.Marshal(sources)
		if err != nil {
			return Record{}, err
		}
		locked := false
		if in.Locked != nil {
			locked = *in.Locked
		}

		rec, err := scanRecord(tx.QueryRow(ctx, `
			INSERT INTO table_records (
				table_id, space_id, auto_number, data, computed, cell_sources,
				recalc_status, data_version, locked, created_by, updated_by, updated_by_type
			)
			VALUES (
				$1::uuid, $2::uuid, $3, $4::jsonb, '{}'::jsonb, $5::jsonb,
				$6, 1, $7, NULLIF($8, '')::uuid, NULLIF($8, '')::uuid, $9
			)
			RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
			          cell_sources, recalc_status, data_version, locked,
			          created_by::text, updated_by::text, updated_by_type,
			          created_at, updated_at, deleted_at
		`, schema.Table.ID, schema.Table.SpaceID, autoNum, dataJSON, srcJSON, RecalcStatusIdle, locked, actorUUID, recActorType))
		if err != nil {
			return Record{}, mapPGError(err)
		}

		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, data); err != nil {
			return Record{}, err
		}

		// Record creation revision (data_version = 1, before_diff = {}).
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES (
				$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5,
				'{}'::jsonb, $6::jsonb, $7, $8
			)
		`, schema.Table.ID, rec.ID, batchUUID, runUUID, rec.DataVersion, dataJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}

		return rec, nil
	}

	// Update path: lock target row FOR UPDATE.
	existing, err := scanRecord(tx.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE id = $1::uuid AND table_id = $2::uuid AND deleted_at IS NULL
		FOR UPDATE
	`, in.RecordID, schema.Table.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, in.RecordID)
	}
	if err != nil {
		return Record{}, mapPGError(err)
	}

	if existing.Locked && (in.Locked == nil || *in.Locked) {
		return Record{}, fmt.Errorf("%w: record %s", ErrRecordLocked, existing.ID)
	}
	if in.ExpectedDataVersion > 0 && existing.DataVersion != in.ExpectedDataVersion {
		return Record{}, fmt.Errorf("%w: expected %d, actual %d", ErrVersionConflict, in.ExpectedDataVersion, existing.DataVersion)
	}

	var merged map[string]any
	if in.ReplaceData {
		merged = cloneMap(in.Data)
	} else {
		merged = cloneMap(existing.Data)
		maps.Copy(merged, in.Data)
	}
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber {
			merged[f.FieldKey] = existing.AutoNumber
		}
	}
	if err := ValidateCellSizes(merged); err != nil {
		return Record{}, err
	}

	beforeDiff, afterDiff := computeMapDiff(existing.Data, merged)
	dataChanged := len(beforeDiff) > 0 || len(afterDiff) > 0

	mergedSources := cloneCellSources(existing.CellSources)
	for k, v := range in.CellSources {
		mergedSources[k] = NormalizeCellSource(v)
	}

	newVersion := existing.DataVersion
	if dataChanged {
		newVersion++
	}
	newLocked := existing.Locked
	if in.Locked != nil {
		newLocked = *in.Locked
	}

	dataJSON, err := json.Marshal(merged)
	if err != nil {
		return Record{}, err
	}
	srcJSON, err := json.Marshal(mergedSources)
	if err != nil {
		return Record{}, err
	}

	rec, err := scanRecord(tx.QueryRow(ctx, `
		UPDATE table_records
		SET data = $1::jsonb, cell_sources = $2::jsonb, data_version = $3,
		    locked = $4, updated_by = NULLIF($5, '')::uuid, updated_by_type = $6,
		    updated_at = now()
		WHERE id = $7::uuid AND table_id = $8::uuid
		RETURNING id::text, table_id::text, space_id::text, auto_number, data, computed,
		          cell_sources, recalc_status, data_version, locked,
		          created_by::text, updated_by::text, updated_by_type,
		          created_at, updated_at, deleted_at
	`, dataJSON, srcJSON, newVersion, newLocked, actorUUID, recActorType, existing.ID, schema.Table.ID))
	if err != nil {
		return Record{}, mapPGError(err)
	}

	if dataChanged {
		if err := syncRecordLinksTx(ctx, tx, schema, rec.ID, merged); err != nil {
			return Record{}, err
		}
		beforeJSON, err := json.Marshal(beforeDiff)
		if err != nil {
			return Record{}, err
		}
		afterJSON, err := json.Marshal(afterDiff)
		if err != nil {
			return Record{}, err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_record_revisions (
				table_id, record_id, batch_id, run_id, data_version,
				before_diff, after_diff, actor_type, actor_id
			)
			VALUES (
				$1::uuid, $2::uuid, NULLIF($3, '')::uuid, NULLIF($4, '')::uuid, $5,
				$6::jsonb, $7::jsonb, $8, $9
			)
		`, schema.Table.ID, rec.ID, batchUUID, runUUID, rec.DataVersion, beforeJSON, afterJSON, revActorType, actor.ID); err != nil {
			return Record{}, mapPGError(err)
		}
	}

	return rec, nil
}

// GetRecord loads a single record and enforces server-side StripSensitive when canViewSensitive is false.
func (s *Store) GetRecord(ctx context.Context, tableID, recordID string, canViewSensitive bool) (Record, error) {
	if s.pooled == nil {
		return Record{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Record{}, err
	}
	rec, err := scanRecord(s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE id = $1::uuid AND table_id = $2::uuid AND deleted_at IS NULL
	`, recordID, tableID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Record{}, fmt.Errorf("%w: record %s", ErrNotFound, recordID)
	}
	if err != nil {
		return Record{}, mapPGError(err)
	}
	StripSensitiveRecord(schema.Fields, &rec, canViewSensitive)
	return rec, nil
}

// SoftDeleteRecord marks a record deleted_at = now() and logs a revision.
func (s *Store) SoftDeleteRecord(ctx context.Context, tableID, recordID string, actor Actor) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	existing, err := scanRecord(tx.QueryRow(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE id = $1::uuid AND table_id = $2::uuid AND deleted_at IS NULL
		FOR UPDATE
	`, recordID, tableID))
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: record %s", ErrNotFound, recordID)
	}
	if err != nil {
		return mapPGError(err)
	}
	if existing.Locked {
		return fmt.Errorf("%w: record %s", ErrRecordLocked, recordID)
	}

	nextVer := existing.DataVersion + 1
	if _, err := tx.Exec(ctx, `
		UPDATE table_records
		SET deleted_at = now(), data_version = $1, updated_by = NULLIF($2, '')::uuid,
		    updated_by_type = $3, updated_at = now()
		WHERE id = $4::uuid AND table_id = $5::uuid
	`, nextVer, validUUIDOrEmpty(actor.ID), normalizeRecordActorType(actor.Type), recordID, tableID); err != nil {
		return mapPGError(err)
	}

	beforeJSON, _ := json.Marshal(existing.Data)
	if _, err := tx.Exec(ctx, `
		INSERT INTO table_record_revisions (
			table_id, record_id, run_id, data_version, before_diff, after_diff, actor_type, actor_id
		)
		VALUES ($1::uuid, $2::uuid, NULLIF($3, '')::uuid, $4, $5::jsonb, '{}'::jsonb, $6, $7)
	`, tableID, recordID, validUUIDOrEmpty(actor.RunID), nextVer, beforeJSON, normalizeRevisionActorType(actor.Type), actor.ID); err != nil {
		return mapPGError(err)
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.recalculateReverseLinkedTables(ctx, tableID, []string{recordID})
	return nil
}

// QueryRecords executes paginated server-side filtering and sorting over table_records.data and computed,
// and strictly strips sensitive fields on the server side when CanViewSensitive is false.
//
// Performance optimizations:
//   - Fetches LIMIT+1 rows first so single-page results (offset==0, cursor=="") compute exact Total
//     without running a redundant SELECT COUNT(*), and SkipTotal=true skips COUNT(*) completely.
//   - Pushes eq/in predicates on non-indexed JSONB data columns down to `@>` to hit idx_tr_data_gin.
//   - Uses GIN FTS (idx_tr_search_tsv_gin) first for in.Search when no sensitive columns are hidden,
//     falling back to exact field substring matching only if FTS returns 0 rows.
func (s *Store) QueryRecords(ctx context.Context, tableID string, in QueryRecordsInput) (QueryRecordsResult, error) {
	if s.pooled == nil {
		return QueryRecordsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return QueryRecordsResult{}, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	hasHiddenSensitive := false
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
		if f.Sensitive && !in.CanViewSensitive {
			hasHiddenSensitive = true
		}
	}

	limit := in.Limit
	if limit <= 0 {
		limit = DefaultQueryLimit
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}
	offset := in.Offset
	if offset < 0 {
		offset = 0
	}

	orderParts := make([]string, 0, len(in.Sorts)+1)
	hasAutoNumberSort := false
	for _, srt := range in.Sorts {
		if strings.TrimSpace(srt.Field) == "auto_number" {
			hasAutoNumberSort = true
		}
		clause, err := buildSortClause(srt, fieldByKey, in.CanViewSensitive)
		if err != nil {
			return QueryRecordsResult{}, err
		}
		orderParts = append(orderParts, clause)
	}
	if !hasAutoNumberSort {
		orderParts = append(orderParts, `auto_number DESC`)
	}
	orderSQL := strings.Join(orderParts, ", ")

	// Prefer GIN FTS search fast-path when searching non-sensitive tables with indexable tokens.
	kw := strings.TrimSpace(in.Search)
	tryFTS := kw != "" && !hasHiddenSensitive && buildRecordFTSPrefixQuery(kw) != ""

	runQuery := func(useFTS bool) ([]Record, bool, string, []any, error) {
		whereB, err := buildRecordWhereSQLMode(schema.Table.ID, schema.Fields, in, useFTS)
		if err != nil {
			return nil, false, "", nil, err
		}
		whereSQL, whereArgs := whereB.Build()

		fetchLimit := limit + 1
		dataArgs := make([]any, len(whereArgs)+2)
		copy(dataArgs, whereArgs)
		dataArgs[len(whereArgs)] = fetchLimit
		dataArgs[len(whereArgs)+1] = offset

		querySQL := fmt.Sprintf(`
			SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
			       cell_sources, recalc_status, data_version, locked,
			       created_by::text, updated_by::text, updated_by_type,
			       created_at, updated_at, deleted_at
			FROM table_records
			%s
			ORDER BY %s
			LIMIT $%d OFFSET $%d
		`, whereSQL, orderSQL, len(whereArgs)+1, len(whereArgs)+2)

		rows, err := s.pooled.Query(ctx, querySQL, dataArgs...)
		if err != nil {
			return nil, false, "", nil, mapPGError(err)
		}
		defer rows.Close()

		items := make([]Record, 0, limit)
		for rows.Next() {
			rec, err := scanRecord(rows)
			if err != nil {
				return nil, false, "", nil, err
			}
			items = append(items, rec)
		}
		if err := rows.Err(); err != nil {
			return nil, false, "", nil, err
		}

		hasMore := len(items) > limit
		if hasMore {
			items = items[:limit]
		}
		return items, hasMore, whereSQL, whereArgs, nil
	}

	items, hasMore, whereSQL, whereArgs, err := runQuery(tryFTS)
	if err != nil {
		return QueryRecordsResult{}, err
	}
	// If GIN prefix FTS returned 0 rows (e.g., mid-word or CJK substring query), fall back cleanly.
	if tryFTS && len(items) == 0 && offset == 0 && strings.TrimSpace(in.Cursor) == "" {
		items, hasMore, whereSQL, whereArgs, err = runQuery(false)
		if err != nil {
			return QueryRecordsResult{}, err
		}
	}

	var total int64
	if !hasMore && offset == 0 && strings.TrimSpace(in.Cursor) == "" {
		// Exact total known without an extra SELECT COUNT(*) round-trip!
		total = int64(len(items))
	} else if in.SkipTotal {
		total = -1
	} else {
		if err := s.pooled.QueryRow(ctx, `SELECT COUNT(*) FROM table_records `+whereSQL, whereArgs...).Scan(&total); err != nil {
			return QueryRecordsResult{}, mapPGError(err)
		}
	}

	// Strict server-side column-level sensitive stripping.
	items = StripSensitive(schema.Fields, items, in.CanViewSensitive)

	nextCursor := ""
	if len(items) > 0 && (hasMore || (!in.SkipTotal && len(items) == limit && int64(offset+len(items)) < total)) {
		nextCursor = strconv.FormatInt(items[len(items)-1].AutoNumber, 10)
	}

	return QueryRecordsResult{
		Items:      items,
		Total:      total,
		Fields:     schema.Fields,
		NextCursor: nextCursor,
	}, nil
}
