package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/expr-lang/expr/vm"
	"github.com/jackc/pgx/v5"
)

const (
	// recalcStreamBatchSize bounds peak Go heap memory during full-table recalculation (< 32 MB).
	recalcStreamBatchSize = 1000
)

// FormulaCellError represents a structured formula/rollup evaluation fault stored in computed JSONB
// so a single bad cell (e.g., division by zero or invalid reference) never fails the entire batch.
type FormulaCellError struct {
	IsError bool   `json:"#error"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

func makeStructuredCellError(code, msg string) map[string]any {
	return map[string]any{
		"#error":  true,
		"code":    code,
		"message": msg,
	}
}

type rawRecalcRow struct {
	id         string
	autoNumber int64
	data       map[string]any
}

// recalculateTableStreaming streams active records in 1,000-row keyset batches (`id > $cursor ORDER BY id LIMIT 1000`),
// eliminating full-table Go heap loads (OOM) and the double-write amplification of toggling recalc_status='calculating'.
// Strictly NEVER increments data_version.
func (s *Store) recalculateTableStreaming(ctx context.Context, tableID string) (int, error) {
	if s.pooled == nil {
		return 0, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return 0, err
	}
	if schema.Table.StorageTier == StorageTierPhysical {
		if synced, sErr := s.syncPhysicalGeneratedFormulaColumns(ctx, schema); sErr == nil {
			schema = synced
		}
	}
	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
	if err != nil {
		return 0, err
	}
	if len(sortedComputed) == 0 || !hasTrackBComputedFields(schema) {
		return 0, nil
	}

	// Track B fast path: push pure SUM/COUNT/AVG/MIN/MAX Rollups down to a single PG17 LATERAL CTE UPDATE.
	if plans, ok := s.buildRollupSQLPlans(ctx, schema, sortedComputed); ok {
		return s.executeRollupSQLPushdown(ctx, schema, plans, nil)
	}

	return s.recalculateTableGoStreaming(ctx, schema, sortedComputed, programs, false)
}

func (s *Store) recalculateTableGoStreaming(
	ctx context.Context,
	schema TableWithSchema,
	sortedComputed []Field,
	programs map[string]*vm.Program,
	emitStructuredErrors bool,
) (int, error) {
	var (
		totalUpdated int
		cursorID     string
	)
	for {
		recs, err := s.loadNextRecalcBatch(ctx, schema, cursorID, recalcStreamBatchSize)
		if err != nil {
			return totalUpdated, err
		}
		if len(recs) == 0 {
			break
		}
		updated, err := s.evaluateAndWriteRecalcBatch(ctx, schema, sortedComputed, programs, recs, emitStructuredErrors)
		if err != nil {
			return totalUpdated, err
		}
		totalUpdated += updated
		cursorID = recs[len(recs)-1].id
	}
	return totalUpdated, nil
}

// recalculateRecordsChunked recomputes `computed` JSONB for recordIDs in bounded 1,000-row chunks.
// Single write-back per batch (no recalc_status='calculating' double-write) and strictly NEVER increments data_version.
func (s *Store) recalculateRecordsChunked(
	ctx context.Context,
	tableID string,
	recordIDs []string,
	emitStructuredErrors bool,
) (int, error) {
	if s.pooled == nil {
		return 0, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(recordIDs) == 0 {
		return 0, nil
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return 0, err
	}
	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
	if err != nil {
		return 0, err
	}
	if len(sortedComputed) == 0 || !hasTrackBComputedFields(schema) {
		return 0, nil
	}

	// Track B fast path: single PG17 LATERAL CTE UPDATE for dirty-row Rollup recalculation.
	if plans, ok := s.buildRollupSQLPlans(ctx, schema, sortedComputed); ok {
		return s.executeRollupSQLPushdown(ctx, schema, plans, recordIDs)
	}

	totalUpdated := 0
	for start := 0; start < len(recordIDs); start += recalcStreamBatchSize {
		end := start + recalcStreamBatchSize
		if end > len(recordIDs) {
			end = len(recordIDs)
		}
		recs, err := s.loadRecalcRowsByIDs(ctx, schema, recordIDs[start:end])
		if err != nil {
			return totalUpdated, err
		}
		if len(recs) == 0 {
			continue
		}
		updated, err := s.evaluateAndWriteRecalcBatch(ctx, schema, sortedComputed, programs, recs, emitStructuredErrors)
		if err != nil {
			return totalUpdated, err
		}
		totalUpdated += updated
	}
	return totalUpdated, nil
}

func (s *Store) loadNextRecalcBatch(
	ctx context.Context,
	schema TableWithSchema,
	cursorID string,
	limit int,
) ([]rawRecalcRow, error) {
	if schema.Table.StorageTier == StorageTierPhysical {
		physName, err := PhysicalTableName(schema.Table.ID)
		if err != nil {
			return nil, err
		}
		selCols, physFields := physicalSelectList(schema.Fields)
		var rows pgx.Rows
		if cursorID == "" {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT %s FROM %s WHERE deleted_at IS NULL ORDER BY id ASC LIMIT $1`, selCols, physName,
			), limit)
		} else {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT %s FROM %s WHERE deleted_at IS NULL AND id > $1::uuid ORDER BY id ASC LIMIT $2`, selCols, physName,
			), cursorID, limit)
		}
		if err != nil {
			return nil, mapPGError(err)
		}
		defer rows.Close()
		out := make([]rawRecalcRow, 0, limit)
		for rows.Next() {
			rec, scanErr := scanPhysicalRecord(rows, schema, physFields)
			if scanErr != nil {
				return nil, scanErr
			}
			out = append(out, rawRecalcRow{id: rec.ID, autoNumber: rec.AutoNumber, data: rec.Data})
		}
		return out, rows.Err()
	}

	var rows pgx.Rows
	var err error
	if cursorID == "" {
		rows, err = s.pooled.Query(ctx, `
			SELECT id::text, auto_number, data
			FROM table_records
			WHERE table_id = $1::uuid AND deleted_at IS NULL
			ORDER BY id ASC
			LIMIT $2
		`, schema.Table.ID, limit)
	} else {
		rows, err = s.pooled.Query(ctx, `
			SELECT id::text, auto_number, data
			FROM table_records
			WHERE table_id = $1::uuid AND deleted_at IS NULL AND id > $2::uuid
			ORDER BY id ASC
			LIMIT $3
		`, schema.Table.ID, cursorID, limit)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]rawRecalcRow, 0, limit)
	for rows.Next() {
		var r rawRecalcRow
		var dataRaw []byte
		if err := rows.Scan(&r.id, &r.autoNumber, &dataRaw); err != nil {
			return nil, err
		}
		r.data = decodeJSONMap(dataRaw)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) loadRecalcRowsByIDs(
	ctx context.Context,
	schema TableWithSchema,
	recordIDs []string,
) ([]rawRecalcRow, error) {
	if schema.Table.StorageTier == StorageTierPhysical {
		physName, err := PhysicalTableName(schema.Table.ID)
		if err != nil {
			return nil, err
		}
		selCols, physFields := physicalSelectList(schema.Fields)
		rows, err := s.pooled.Query(ctx, fmt.Sprintf(
			`SELECT %s FROM %s WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, selCols, physName,
		), recordIDs)
		if err != nil {
			return nil, mapPGError(err)
		}
		defer rows.Close()
		out := make([]rawRecalcRow, 0, len(recordIDs))
		for rows.Next() {
			rec, scanErr := scanPhysicalRecord(rows, schema, physFields)
			if scanErr != nil {
				return nil, scanErr
			}
			out = append(out, rawRecalcRow{id: rec.ID, autoNumber: rec.AutoNumber, data: rec.Data})
		}
		return out, rows.Err()
	}

	rows, err := s.pooled.Query(ctx, `
		SELECT id::text, auto_number, data
		FROM table_records
		WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
	`, schema.Table.ID, recordIDs)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]rawRecalcRow, 0, len(recordIDs))
	for rows.Next() {
		var r rawRecalcRow
		var dataRaw []byte
		if err := rows.Scan(&r.id, &r.autoNumber, &dataRaw); err != nil {
			return nil, err
		}
		r.data = decodeJSONMap(dataRaw)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) evaluateAndWriteRecalcBatch(
	ctx context.Context,
	schema TableWithSchema,
	sortedComputed []Field,
	programs map[string]*vm.Program,
	recs []rawRecalcRow,
	emitStructuredErrors bool,
) (int, error) {
	if len(recs) == 0 {
		return 0, nil
	}
	batchIDs := make([]string, len(recs))
	for i, r := range recs {
		batchIDs[i] = r.id
	}
	lookupByRecord, err := s.loadLookupValuesHybrid(ctx, schema.Table.ID, schema.Fields, batchIDs)
	if err != nil {
		return 0, err
	}

	compJSONs := make([]string, len(recs))
	for i, r := range recs {
		computed, evalErrs := s.formula.EvaluateRecordComputed(
			schema.Fields,
			sortedComputed,
			programs,
			r.autoNumber,
			r.data,
			lookupByRecord[r.id],
		)
		if emitStructuredErrors && len(evalErrs) > 0 {
			for fk, ferr := range evalErrs {
				computed[fk] = makeStructuredCellError("FORMULA_EVAL_ERROR", ferr.Error())
			}
		}
		compJSON, err := json.Marshal(computed)
		if err != nil {
			return 0, err
		}
		compJSONs[i] = string(compJSON)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("begin recalc tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Single write-back via driver.BatchUpdateComputedTx (never increments data_version).
	driver := s.driverFor(schema.Table)
	updated, err := driver.BatchUpdateComputedTx(ctx, tx, schema, batchIDs, compJSONs)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("commit recalc tx: %w", err)
	}
	return updated, nil
}

// loadLookupValuesHybrid resolves linked target record values for lookup/rollup fields,
// transparently supporting both Tier-1 JSONB (`table_records`) and Tier-2 physical target tables.
func (s *Store) loadLookupValuesHybrid(
	ctx context.Context,
	tableID string,
	fields []Field,
	recordIDs []string,
) (map[string]map[string][]any, error) {
	result := make(map[string]map[string][]any)

	fieldByKey := make(map[string]Field, len(fields))
	var lookupFields []Field
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
		if f.Type == FieldTypeLookup || f.Type == FieldTypeRollup {
			lookupFields = append(lookupFields, f)
		}
	}
	if len(lookupFields) == 0 {
		return result, nil
	}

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

		// Detect whether target table uses Tier-2 physical storage.
		targetIsPhysical := false
		var targetSchema TableWithSchema
		if targetTableID != "" {
			if ts, tErr := s.GetTableWithSchema(ctx, targetTableID); tErr == nil {
				targetSchema = ts
				targetIsPhysical = ts.Table.StorageTier == StorageTierPhysical
			}
		}

		if targetIsPhysical {
			linkRows, err := s.pooled.Query(ctx, `
				SELECT from_record_id::text, to_record_id::text
				FROM table_record_links
				WHERE from_table_id = $1::uuid
				  AND field_id = $2::uuid
				  AND from_record_id = ANY($3::uuid[])
				ORDER BY position ASC
			`, tableID, linkField.ID, recordIDs)
			if err != nil {
				if errors.Is(err, context.Canceled) {
					return nil, err
				}
				return nil, mapPGError(err)
			}
			type linkPair struct{ fromID, toID string }
			var pairs []linkPair
			toIDSet := make(map[string]struct{})
			toIDs := make([]string, 0)
			for linkRows.Next() {
				var p linkPair
				if err := linkRows.Scan(&p.fromID, &p.toID); err == nil {
					pairs = append(pairs, p)
					if _, dup := toIDSet[p.toID]; !dup {
						toIDSet[p.toID] = struct{}{}
						toIDs = append(toIDs, p.toID)
					}
				}
			}
			linkRows.Close()
			if err := linkRows.Err(); err != nil {
				return nil, err
			}
			if len(toIDs) == 0 {
				continue
			}

			// Load all linked Tier-2 target records in unbounded chunks (never clamped by MaxQueryLimit=500).
			byToID, err := s.loadPhysicalRecordsByIDs(ctx, targetSchema, toIDs)
			if err != nil {
				return nil, err
			}
			for _, p := range pairs {
				tr, ok := byToID[p.toID]
				if !ok {
					continue
				}
				val, exists := tr.Data[targetFieldKey]
				if !exists {
					val = tr.Computed[targetFieldKey]
				}
				if result[p.fromID] == nil {
					result[p.fromID] = make(map[string][]any)
				}
				result[p.fromID][lf.FieldKey] = append(result[p.fromID][lf.FieldKey], val)
			}
			continue
		}

		rows, err := s.pooled.Query(ctx, `
			SELECT l.from_record_id::text, r.data, r.computed
			FROM table_record_links l
			JOIN table_records r ON r.id = l.to_record_id AND r.table_id = l.to_table_id AND r.deleted_at IS NULL
			WHERE l.from_table_id = $1::uuid
			  AND l.field_id = $2::uuid
			  AND l.from_record_id = ANY($3::uuid[])
			ORDER BY l.position ASC
		`, tableID, linkField.ID, recordIDs)
		if err != nil {
			if errors.Is(err, context.Canceled) {
				return nil, err
			}
			return nil, mapPGError(err)
		}

		for rows.Next() {
			var fromID string
			var targetDataRaw, targetCompRaw []byte
			if err := rows.Scan(&fromID, &targetDataRaw, &targetCompRaw); err != nil {
				rows.Close()
				return nil, err
			}
			targetData := decodeJSONMap(targetDataRaw)
			targetComp := decodeJSONMap(targetCompRaw)
			val, exists := targetData[targetFieldKey]
			if !exists {
				val = targetComp[targetFieldKey]
			}
			if result[fromID] == nil {
				result[fromID] = make(map[string][]any)
			}
			result[fromID][lf.FieldKey] = append(result[fromID][lf.FieldKey], val)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// loadPhysicalRecordsByIDs fetches all active records by UUID from a Tier-2 physical table in
// recalcStreamBatchSize (1,000) chunks without being truncated by QueryRecords's MaxQueryLimit (500).
func (s *Store) loadPhysicalRecordsByIDs(ctx context.Context, schema TableWithSchema, recordIDs []string) (map[string]Record, error) {
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return nil, err
	}
	selCols, physFields := physicalSelectList(schema.Fields)
	byID := make(map[string]Record, len(recordIDs))
	for start := 0; start < len(recordIDs); start += recalcStreamBatchSize {
		end := start + recalcStreamBatchSize
		if end > len(recordIDs) {
			end = len(recordIDs)
		}
		rows, err := s.pooled.Query(ctx, fmt.Sprintf(
			`SELECT %s FROM %s WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, selCols, physName,
		), recordIDs[start:end])
		if err != nil {
			return nil, mapPGError(err)
		}
		for rows.Next() {
			rec, scanErr := scanPhysicalRecord(rows, schema, physFields)
			if scanErr != nil {
				rows.Close()
				return nil, scanErr
			}
			byID[rec.ID] = rec
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return byID, nil
}
