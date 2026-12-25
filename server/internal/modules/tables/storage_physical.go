package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

const (
	physicalSchemaName   = "mod_tables_data"
	physicalOverflowCol  = "_extra"
	promoteBatchSize     = 1000
	columnBackfillBatch  = 1000
)

// PromotionResult reports the outcome of PromoteTableToPhysical.
type PromotionResult struct {
	TableID           string `json:"table_id"`
	PhysicalTable     string `json:"physical_table"`
	MigratedRows      int64  `json:"migrated_rows"`
	PhysicalColumns   int    `json:"physical_columns"`
	OverflowColumns   int    `json:"overflow_columns"`
	AlreadyPromoted   bool   `json:"already_promoted"`
	ReadonlyViewSynced bool  `json:"readonly_view_synced"`
}

// PhysicalTableName deterministically derives the safe schema-qualified physical table name
// `mod_tables_data.t_<uuid_hex>` for a Tier-2 table.
func PhysicalTableName(tableID string) (string, error) {
	u, err := uuid.Parse(strings.TrimSpace(tableID))
	if err != nil {
		return "", fmt.Errorf("%w: invalid table_id %q", ErrInvalid, tableID)
	}
	rel := "t_" + strings.ReplaceAll(u.String(), "-", "")
	if err := db.ValidateIdentifier(rel); err != nil {
		return "", err
	}
	return physicalSchemaName + "." + rel, nil
}

func physicalColumnType(fieldType string) string {
	switch NormalizeFieldType(fieldType) {
	case FieldTypeNumber, FieldTypePercent:
		return "DOUBLE PRECISION"
	case FieldTypeAutoNumber:
		return "BIGINT"
	case FieldTypeCheckbox:
		return "BOOLEAN"
	case FieldTypeDate:
		return "DATE"
	case FieldTypeDateTime:
		return "TIMESTAMPTZ"
	case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
		return "TEXT"
	default:
		// currency (scalar or {amount, currency}), multi_select, link, attachment, computed fallbacks.
		return "JSONB"
	}
}

func isPhysicalDataField(f Field) bool {
	return f.Type != FieldTypeAutoNumber && !IsComputedFieldType(f.Type)
}

func isSafePhysicalColName(col string) bool {
	if col == "" || col == physicalOverflowCol {
		return false
	}
	return IsValidFieldKey(col) && db.ValidateIdentifier(col) == nil
}

// coerceValueForPhysicalCol converts an arbitrary Go JSON cell value into a pgx-compatible parameter
// matching physicalColumnType(fieldType). Invalid/empty values safely yield nil.
func coerceValueForPhysicalCol(fieldType string, raw any) any {
	if raw == nil {
		return nil
	}
	switch NormalizeFieldType(fieldType) {
	case FieldTypeNumber, FieldTypePercent:
		if n, ok := toFloat64(raw); ok {
			return n
		}
		return nil
	case FieldTypeAutoNumber:
		if n, ok := toFloat64(raw); ok {
			return int64(n)
		}
		return nil
	case FieldTypeCheckbox:
		switch v := raw.(type) {
		case bool:
			return v
		case string:
			lv := strings.ToLower(strings.TrimSpace(v))
			if lv == "true" || lv == "1" || lv == "yes" {
				return true
			}
			if lv == "false" || lv == "0" || lv == "no" {
				return false
			}
		case float64:
			return v != 0
		}
		return nil
	case FieldTypeDate:
		s := strings.TrimSpace(toStringVal(raw))
		if s == "" {
			return nil
		}
		if len(s) >= 10 {
			if t, err := time.Parse("2006-01-02", s[:10]); err == nil {
				return t
			}
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.UTC()
		}
		return nil
	case FieldTypeDateTime:
		s := strings.TrimSpace(toStringVal(raw))
		if s == "" {
			return nil
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.UTC()
		}
		if len(s) == 10 {
			if t, err := time.Parse("2006-01-02", s); err == nil {
				return t.UTC()
			}
		}
		return nil
	case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
		return toStringVal(raw)
	default:
		b, err := json.Marshal(raw)
		if err != nil {
			return nil
		}
		return b
	}
}

// decodePhysicalColValue normalizes a scanned PG value back into the JSON-compatible Go value shape
// expected by Record.Data (100% parity with Tier-1 JSONB).
func decodePhysicalColValue(fieldType string, val any) (any, bool) {
	if val == nil {
		return nil, false
	}
	switch NormalizeFieldType(fieldType) {
	case FieldTypeDate:
		if t, ok := val.(time.Time); ok {
			return t.UTC().Format("2006-01-02"), true
		}
		return toStringVal(val), true
	case FieldTypeDateTime:
		if t, ok := val.(time.Time); ok {
			return t.UTC().Format(time.RFC3339Nano), true
		}
		return toStringVal(val), true
	case FieldTypeNumber, FieldTypePercent:
		if n, ok := toFloat64(val); ok {
			return n, true
		}
		return val, true
	case FieldTypeCheckbox:
		if b, ok := val.(bool); ok {
			return b, true
		}
		return val, true
	case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
		return toStringVal(val), true
	default:
		switch v := val.(type) {
		case []byte:
			var out any
			if err := json.Unmarshal(v, &out); err == nil {
				return out, true
			}
			return string(v), true
		case string:
			var out any
			if err := json.Unmarshal([]byte(v), &out); err == nil {
				return out, true
			}
			return v, true
		default:
			return v, true
		}
	}
}

// PromoteTableToPhysical performs an online hot migration from Tier-1 JSONB (`table_records`)
// to a strongly typed Tier-2 physical table (`mod_tables_data.t_<uuid_hex>`).
// Because 0003 softened row-level FKs on table_record_revisions and table_record_links,
// cleaning up migrated rows from table_records preserves 100% of historical revisions and links.
func (s *Store) PromoteTableToPhysical(ctx context.Context, tableID string) (PromotionResult, error) {
	if s.pooled == nil {
		return PromotionResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return PromotionResult{}, err
	}
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return PromotionResult{}, err
	}
	if schema.Table.StorageTier == StorageTierPhysical {
		physCols, overCols := countPhysicalColumnAssignments(schema.Fields)
		return PromotionResult{
			TableID:         schema.Table.ID,
			PhysicalTable:   physName,
			PhysicalColumns: physCols,
			OverflowColumns: overCols,
			AlreadyPromoted: true,
		}, nil
	}

	// 1. Create physical table and assign physical_col for each data field (with 1000-col overflow protection).
	colAssignments, physCols, overCols, err := s.createPhysicalTableDDL(ctx, physName, schema.Fields)
	if err != nil {
		return PromotionResult{}, err
	}

	// Persist physical_col assignments in table_fields.
	txMeta, err := s.pooled.Begin(ctx)
	if err != nil {
		return PromotionResult{}, err
	}
	defer func() { _ = txMeta.Rollback(ctx) }()
	for i := range schema.Fields {
		if col, ok := colAssignments[schema.Fields[i].ID]; ok {
			schema.Fields[i].PhysicalCol = col
			if _, err := txMeta.Exec(ctx, `
				UPDATE table_fields SET physical_col = $1, updated_at = now()
				WHERE id = $2::uuid AND table_id = $3::uuid
			`, col, schema.Fields[i].ID, schema.Table.ID); err != nil {
				return PromotionResult{}, mapPGError(err)
			}
		}
	}
	if err := txMeta.Commit(ctx); err != nil {
		return PromotionResult{}, err
	}

	// 2. Stream records from table_records -> physical table in 1,000-row keyset batches.
	var totalMigrated int64
	var cursorID string
	for {
		var rows pgx.Rows
		if cursorID == "" {
			rows, err = s.pooled.Query(ctx, `
				SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
				       cell_sources, recalc_status, data_version, locked,
				       created_by::text, updated_by::text, updated_by_type,
				       created_at, updated_at, deleted_at
				FROM table_records
				WHERE table_id = $1::uuid
				ORDER BY id ASC
				LIMIT $2
			`, schema.Table.ID, promoteBatchSize)
		} else {
			rows, err = s.pooled.Query(ctx, `
				SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
				       cell_sources, recalc_status, data_version, locked,
				       created_by::text, updated_by::text, updated_by_type,
				       created_at, updated_at, deleted_at
				FROM table_records
				WHERE table_id = $1::uuid AND id > $2::uuid
				ORDER BY id ASC
				LIMIT $3
			`, schema.Table.ID, cursorID, promoteBatchSize)
		}
		if err != nil {
			return PromotionResult{}, mapPGError(err)
		}

		batch := make([]Record, 0, promoteBatchSize)
		for rows.Next() {
			rec, scanErr := scanRecord(rows)
			if scanErr != nil {
				rows.Close()
				return PromotionResult{}, scanErr
			}
			batch = append(batch, rec)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return PromotionResult{}, err
		}
		if len(batch) == 0 {
			break
		}

		txCopy, err := s.pooled.Begin(ctx)
		if err != nil {
			return PromotionResult{}, err
		}
		for _, rec := range batch {
			if err := insertPhysicalRowTx(ctx, txCopy, physName, schema.Fields, rec); err != nil {
				_ = txCopy.Rollback(ctx)
				return PromotionResult{}, err
			}
			// Preserve any legacy inline cell_sources in table_cell_provenance before cleanup.
			if len(rec.CellSources) > 0 {
				if err := upsertCellProvenanceTx(ctx, txCopy, schema.Table.ID, rec.ID, "", rec.CellSources); err != nil {
					_ = txCopy.Rollback(ctx)
					return PromotionResult{}, err
				}
			}
		}
		if err := txCopy.Commit(ctx); err != nil {
			return PromotionResult{}, err
		}

		totalMigrated += int64(len(batch))
		cursorID = batch[len(batch)-1].ID
	}

	// 3. Verify row count parity and atomically flip tables.storage_tier = 'physical', then clean old JSONB rows.
	txCutover, err := s.pooled.Begin(ctx)
	if err != nil {
		return PromotionResult{}, err
	}
	defer func() { _ = txCutover.Rollback(ctx) }()

	var srcCount, dstCount int64
	if err := txCutover.QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE table_id = $1::uuid`, schema.Table.ID).Scan(&srcCount); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if err := txCutover.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*) FROM %s`, physName)).Scan(&dstCount); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if dstCount < srcCount {
		return PromotionResult{}, fmt.Errorf("%w: physical migration parity mismatch (src=%d, dst=%d)", ErrConflict, srcCount, dstCount)
	}

	if _, err := txCutover.Exec(ctx, `
		UPDATE tables SET storage_tier = $1, updated_at = now()
		WHERE id = $2::uuid
	`, StorageTierPhysical, schema.Table.ID); err != nil {
		return PromotionResult{}, mapPGError(err)
	}

	// Safe cleanup: 0003 removed row-level FKs from table_record_revisions & table_record_links,
	// so deleting migrated rows from table_records retains 100% of revisions and links.
	if _, err := txCutover.Exec(ctx, `DELETE FROM table_records WHERE table_id = $1::uuid`, schema.Table.ID); err != nil {
		return PromotionResult{}, mapPGError(err)
	}

	if err := txCutover.Commit(ctx); err != nil {
		return PromotionResult{}, err
	}

	s.InvalidateTableSchema(schema.Table.ID)

	viewSynced := false
	if schema.Table.ReadonlyViewEnabled {
		if _, err := s.SyncReadonlyView(ctx, schema.Table.ID); err == nil {
			viewSynced = true
		}
	}

	return PromotionResult{
		TableID:            schema.Table.ID,
		PhysicalTable:      physName,
		MigratedRows:       totalMigrated,
		PhysicalColumns:    physCols,
		OverflowColumns:    overCols,
		AlreadyPromoted:    false,
		ReadonlyViewSynced: viewSynced,
	}, nil
}

func countPhysicalColumnAssignments(fields []Field) (physCols, overCols int) {
	for _, f := range fields {
		if !isPhysicalDataField(f) {
			continue
		}
		if f.PhysicalCol == physicalOverflowCol {
			overCols++
		} else if f.PhysicalCol != "" {
			physCols++
		}
	}
	return physCols, overCols
}

func (s *Store) createPhysicalTableDDL(ctx context.Context, physName string, fields []Field) (map[string]string, int, int, error) {
	var colDefs []string
	colDefs = append(colDefs,
		`id UUID PRIMARY KEY DEFAULT gen_random_uuid()`,
		`auto_number BIGINT NOT NULL UNIQUE`,
		`row_order TEXT NOT NULL DEFAULT ''`,
		`computed JSONB NOT NULL DEFAULT '{}'::jsonb`,
		`_extra JSONB NOT NULL DEFAULT '{}'::jsonb`,
		`recalc_status TEXT NOT NULL DEFAULT 'idle'`,
		`data_version INT NOT NULL DEFAULT 1`,
		`locked BOOLEAN NOT NULL DEFAULT false`,
		`created_by UUID`,
		`updated_by UUID`,
		`updated_by_type TEXT NOT NULL DEFAULT 'user'`,
		`created_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
		`updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
		`deleted_at TIMESTAMPTZ`,
	)

	assignments := make(map[string]string)
	physCount := 0
	overCount := 0
	for _, f := range fields {
		if !isPhysicalDataField(f) {
			continue
		}
		if physCount >= MaxPhysicalColumnsPerTable {
			assignments[f.ID] = physicalOverflowCol
			overCount++
			continue
		}
		colName := f.PhysicalCol
		if !isSafePhysicalColName(colName) {
			colName = f.FieldKey
		}
		if !isSafePhysicalColName(colName) {
			assignments[f.ID] = physicalOverflowCol
			overCount++
			continue
		}
		colDefs = append(colDefs, fmt.Sprintf(`%s %s`, colName, physicalColumnType(f.Type)))
		assignments[f.ID] = colName
		physCount++
	}

	ddl := fmt.Sprintf(`CREATE TABLE IF NOT EXISTS %s (%s)`, physName, strings.Join(colDefs, ", "))
	if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
		return nil, 0, 0, mapPGError(err)
	}
	// Ensure active-row auto_number index exists on the physical table.
	idxName := "idx_" + strings.TrimPrefix(physName, physicalSchemaName+".") + "_active"
	if err := db.ValidateIdentifier(idxName); err == nil {
		_, _ = s.directPool(nil).Exec(ctx, fmt.Sprintf(
			`CREATE INDEX IF NOT EXISTS %s ON %s (auto_number DESC) WHERE deleted_at IS NULL`,
			idxName, physName,
		))
	}
	return assignments, physCount, overCount, nil
}

// AddPhysicalColumn adds a new column to a Tier-2 physical table (metadata-only instant ADD COLUMN),
// automatically routing to _extra JSONB once MaxPhysicalColumnsPerTable (1000) is reached.
func (s *Store) AddPhysicalColumn(ctx context.Context, tableID string, f Field) (string, error) {
	if !isPhysicalDataField(f) {
		return "", nil
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}
	if schema.Table.StorageTier != StorageTierPhysical {
		return "", nil
	}
	physCols, _ := countPhysicalColumnAssignments(schema.Fields)
	if physCols >= MaxPhysicalColumnsPerTable || !isSafePhysicalColName(f.FieldKey) {
		_, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET physical_col = $1, updated_at = now()
			WHERE id = $2::uuid AND table_id = $3::uuid
		`, physicalOverflowCol, f.ID, schema.Table.ID)
		return physicalOverflowCol, mapPGError(err)
	}

	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return "", err
	}
	ddl := fmt.Sprintf(`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s`, physName, f.FieldKey, physicalColumnType(f.Type))
	if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
		return "", mapPGError(err)
	}
	if _, err := s.pooled.Exec(ctx, `
		UPDATE table_fields SET physical_col = $1, updated_at = now()
		WHERE id = $2::uuid AND table_id = $3::uuid
	`, f.FieldKey, f.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	s.InvalidateTableSchema(schema.Table.ID)
	return f.FieldKey, nil
}

// MigratePhysicalColumnType changes a Tier-2 field's type with ZERO long table locks:
// ADD COLUMN <key>_v<N> <new_type> -> cursor-batched backfill -> atomic pointer swap in table_fields.
// Never runs blocking ALTER TABLE ... ALTER COLUMN TYPE.
func (s *Store) MigratePhysicalColumnType(ctx context.Context, tableID, fieldID, newType string) (string, error) {
	if s.pooled == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	nt := NormalizeFieldType(newType)
	if !IsValidFieldType(nt) || IsComputedFieldType(nt) || nt == FieldTypeAutoNumber {
		return "", fmt.Errorf("%w: unsupported physical target type %q", ErrInvalid, newType)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}
	if schema.Table.StorageTier != StorageTierPhysical {
		return "", fmt.Errorf("%w: table %s is not in physical storage tier", ErrInvalid, tableID)
	}

	var target *Field
	for i := range schema.Fields {
		if schema.Fields[i].ID == fieldID {
			target = &schema.Fields[i]
			break
		}
	}
	if target == nil {
		return "", fmt.Errorf("%w: field %s", ErrNotFound, fieldID)
	}
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return "", err
	}

	oldCol := target.PhysicalCol
	if oldCol == "" {
		oldCol = target.FieldKey
	}
	if oldCol == physicalOverflowCol {
		// Overflow columns live in _extra JSONB — metadata update only.
		if _, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET type = $1, updated_at = now()
			WHERE id = $2::uuid AND table_id = $3::uuid
		`, nt, target.ID, schema.Table.ID); err != nil {
			return "", mapPGError(err)
		}
		s.InvalidateTableSchema(schema.Table.ID)
		return physicalOverflowCol, nil
	}

	newCol := nextPhysicalColVersion(target.FieldKey, oldCol)
	if !isSafePhysicalColName(newCol) {
		return "", fmt.Errorf("%w: invalid new physical column %q", ErrInvalid, newCol)
	}

	// 1. Instant metadata-only ADD COLUMN (no ACCESS EXCLUSIVE rewrite).
	addDDL := fmt.Sprintf(`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s`, physName, newCol, physicalColumnType(nt))
	if _, err := s.directPool(nil).Exec(ctx, addDDL); err != nil {
		return "", mapPGError(err)
	}

	// 2. Cursor-batched backfill from oldCol -> newCol.
	var cursorID string
	for {
		var rows pgx.Rows
		if cursorID == "" {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT id::text, %s FROM %s ORDER BY id ASC LIMIT $1`, oldCol, physName,
			), columnBackfillBatch)
		} else {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT id::text, %s FROM %s WHERE id > $1::uuid ORDER BY id ASC LIMIT $2`, oldCol, physName,
			), cursorID, columnBackfillBatch)
		}
		if err != nil {
			return "", mapPGError(err)
		}
		type backfillItem struct {
			id  string
			val any
		}
		var batch []backfillItem
		for rows.Next() {
			var id string
			var raw any
			if scanErr := rows.Scan(&id, &raw); scanErr != nil {
				rows.Close()
				return "", scanErr
			}
			decoded, _ := decodePhysicalColValue(target.Type, raw)
			batch = append(batch, backfillItem{id: id, val: coerceValueForPhysicalCol(nt, decoded)})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return "", err
		}
		if len(batch) == 0 {
			break
		}

		tx, err := s.pooled.Begin(ctx)
		if err != nil {
			return "", err
		}
		updSQL := fmt.Sprintf(`UPDATE %s SET %s = $1 WHERE id = $2::uuid`, physName, newCol)
		for _, item := range batch {
			if _, err := tx.Exec(ctx, updSQL, item.val, item.id); err != nil {
				_ = tx.Rollback(ctx)
				return "", mapPGError(err)
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return "", err
		}
		cursorID = batch[len(batch)-1].id
	}

	// 3. Atomic pointer swap in table_fields.
	if _, err := s.pooled.Exec(ctx, `
		UPDATE table_fields SET type = $1, physical_col = $2, updated_at = now()
		WHERE id = $3::uuid AND table_id = $4::uuid
	`, nt, newCol, target.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}

	s.InvalidateTableSchema(schema.Table.ID)
	if schema.Table.ReadonlyViewEnabled {
		_, _ = s.SyncReadonlyView(ctx, schema.Table.ID)
	}
	return newCol, nil
}

func nextPhysicalColVersion(baseKey, currentCol string) string {
	ver := 2
	prefix := baseKey + "_v"
	if strings.HasPrefix(currentCol, prefix) {
		if n, err := strconv.Atoi(strings.TrimPrefix(currentCol, prefix)); err == nil && n >= 2 {
			ver = n + 1
		}
	}
	return fmt.Sprintf("%s_v%d", baseKey, ver)
}

func (s *Store) dropPhysicalTable(ctx context.Context, tableID string) error {
	physName, err := PhysicalTableName(tableID)
	if err != nil {
		return err
	}
	_, err = s.directPool(nil).Exec(ctx, fmt.Sprintf(`DROP TABLE IF EXISTS %s CASCADE`, physName))
	return mapPGError(err)
}

func insertPhysicalRowTx(ctx context.Context, tx pgx.Tx, physName string, fields []Field, rec Record) error {
	cols := []string{
		"id", "auto_number", "computed", "_extra", "recalc_status",
		"data_version", "locked", "created_by", "updated_by", "updated_by_type",
		"created_at", "updated_at", "deleted_at",
	}
	compJSON, err := json.Marshal(rec.Computed)
	if err != nil {
		return err
	}
	extraMap := make(map[string]any)
	fieldByKey := make(map[string]Field, len(fields))
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
	}
	// Preserve any unknown keys or overflow columns in _extra.
	for k, v := range rec.Data {
		f, ok := fieldByKey[k]
		if !ok || !isPhysicalDataField(f) || f.PhysicalCol == physicalOverflowCol || !isSafePhysicalColName(f.PhysicalCol) {
			extraMap[k] = v
		}
	}
	extraJSON, err := json.Marshal(extraMap)
	if err != nil {
		return err
	}

	var createdBy, updatedBy any
	if u := validUUIDOrEmpty(rec.CreatedBy); u != "" {
		createdBy = u
	}
	if u := validUUIDOrEmpty(rec.UpdatedBy); u != "" {
		updatedBy = u
	}

	args := []any{
		rec.ID, rec.AutoNumber, compJSON, extraJSON, rec.RecalcStatus,
		rec.DataVersion, rec.Locked, createdBy, updatedBy, normalizeRecordActorType(rec.UpdatedByType),
		rec.CreatedAt, rec.UpdatedAt, rec.DeletedAt,
	}

	for _, f := range fields {
		if !isPhysicalDataField(f) || !isSafePhysicalColName(f.PhysicalCol) {
			continue
		}
		cols = append(cols, f.PhysicalCol)
		args = append(args, coerceValueForPhysicalCol(f.Type, rec.Data[f.FieldKey]))
	}

	placeholders := make([]string, len(cols))
	for i := range cols {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
	}
	sqlStr := fmt.Sprintf(
		`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT (id) DO NOTHING`,
		physName, strings.Join(cols, ", "), strings.Join(placeholders, ", "),
	)
	_, err = tx.Exec(ctx, sqlStr, args...)
	return mapPGError(err)
}

