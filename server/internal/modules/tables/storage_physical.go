package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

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

var reservedPhysicalSystemCols = map[string]bool{
	"id": true, "auto_number": true, "row_order": true, "computed": true,
	"_extra": true, "recalc_status": true, "data_version": true, "locked": true,
	"created_by": true, "updated_by": true, "updated_by_type": true,
	"created_at": true, "updated_at": true, "deleted_at": true,
	// PostgreSQL system columns (PG 42701 even when double-quoted).
	"ctid": true, "tableoid": true, "xmin": true, "cmin": true, "xmax": true, "cmax": true, "oid": true,
}

var reservedPGKeywords = map[string]bool{
	"all": true, "analyse": true, "analyze": true, "and": true, "any": true, "array": true,
	"as": true, "asc": true, "asymmetric": true, "authorization": true, "between": true,
	"binary": true, "both": true, "case": true, "cast": true, "check": true, "collate": true,
	"collation": true, "column": true, "concurrently": true, "constraint": true, "create": true,
	"cross": true, "current_catalog": true, "current_date": true, "current_role": true,
	"current_schema": true, "current_time": true, "current_timestamp": true, "current_user": true,
	"default": true, "deferrable": true, "desc": true, "distinct": true, "do": true, "drop": true,
	"else": true, "end": true, "except": true, "false": true, "fetch": true, "for": true,
	"foreign": true, "freeze": true, "from": true, "full": true, "grant": true, "group": true,
	"having": true, "ilike": true, "in": true, "index": true, "initially": true, "inner": true,
	"intersect": true, "into": true, "is": true, "isnull": true, "join": true, "lateral": true,
	"leading": true, "left": true, "like": true, "limit": true, "localtime": true,
	"localtimestamp": true, "natural": true, "not": true, "notnull": true, "null": true,
	"offset": true, "on": true, "only": true, "or": true, "order": true, "outer": true,
	"overlaps": true, "placing": true, "primary": true, "references": true, "returning": true,
	"revoke": true, "right": true, "select": true, "session_user": true, "similar": true,
	"some": true, "symmetric": true, "system_user": true, "table": true, "then": true, "to": true,
	"trailing": true, "true": true, "union": true, "unique": true, "user": true, "using": true,
	"values": true, "variadic": true, "verbose": true, "when": true, "where": true, "window": true,
	"with": true, "alter": true,
}

func isSafePhysicalColName(col string) bool {
	if col == "" || col == physicalOverflowCol {
		return false
	}
	if reservedPhysicalSystemCols[strings.ToLower(col)] {
		return false
	}
	return IsValidFieldKey(col) && db.ValidateIdentifier(col) == nil
}

// quotePhysicalIdent double-quotes a validated PostgreSQL column/alias identifier.
func quotePhysicalIdent(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}

func physicalColBaseName(fieldKey string) string {
	raw := strings.TrimSpace(fieldKey)
	lower := strings.ToLower(raw)
	needsPrefix := lower == "" || strings.HasPrefix(lower, "_") || raw != lower ||
		reservedPhysicalSystemCols[lower] || reservedPGKeywords[lower]
	base := lower
	if needsPrefix {
		trimmed := strings.TrimLeft(lower, "_")
		if trimmed == "" {
			trimmed = "col"
		}
		base = "f_" + trimmed
	}
	if len(base) > 54 {
		base = base[:54]
	}
	return base
}

func assignPhysicalColName(fieldKey, existingCol string, used map[string]bool) string {
	if isSafePhysicalColName(existingCol) && !reservedPGKeywords[strings.ToLower(existingCol)] && !used[existingCol] {
		used[existingCol] = true
		return existingCol
	}
	base := physicalColBaseName(fieldKey)
	if isSafePhysicalColName(base) && !used[base] {
		used[base] = true
		return base
	}
	for n := 2; n <= 2000; n++ {
		cand := fmt.Sprintf("%s_%d", base, n)
		if isSafePhysicalColName(cand) && !used[cand] {
			used[cand] = true
			return cand
		}
	}
	return physicalOverflowCol
}

func physicalTableAdvisoryLockKey(tableID string) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte("fdbase:tables:physical:" + strings.TrimSpace(tableID)))
	return int64(h.Sum64())
}

func (s *Store) acquirePhysicalTableLock(ctx context.Context, tableID string) (*pgxpool.Conn, func(), error) {
	lockPool := s.directPool(nil)
	conn, err := lockPool.Acquire(ctx)
	if err != nil {
		return nil, nil, err
	}
	key := physicalTableAdvisoryLockKey(tableID)
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, key); err != nil {
		conn.Release()
		return nil, nil, mapPGError(err)
	}
	release := func() {
		uCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = conn.Exec(uCtx, `SELECT pg_advisory_unlock($1)`, key)
		conn.Release()
	}
	return conn, release, nil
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

// PromoteTableToPhysical performs a concurrency-safe online hot migration from Tier-1 JSONB (`table_records`)
// to a strongly typed Tier-2 physical table (`mod_tables_data.t_<uuid_hex>`).
// Guarantees zero silent write loss during the migration window via:
//  1. Table-level PG Advisory Lock serializing concurrent promotion/DDL attempts;
//  2. Temporary per-table changelog table + AFTER INSERT/UPDATE/DELETE trigger on `table_records`;
//  3. Keyset-batched snapshot copy + online trigger changelog catch-up;
//  4. Atomic cutover under `LOCK TABLE table_records IN SHARE ROW EXCLUSIVE MODE` with exact
//     row-count & data_version-sum parity verification before flipping storage_tier = 'physical'.
func (s *Store) PromoteTableToPhysical(ctx context.Context, tableID string) (PromotionResult, error) {
	if s.pooled == nil {
		return PromotionResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	// Serialize concurrent promotion / physical schema mutations on this table.
	_, unlock, err := s.acquirePhysicalTableLock(ctx, tableID)
	if err != nil {
		return PromotionResult{}, err
	}
	defer unlock()

	s.InvalidateTableSchema(tableID)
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

	// 1. Create physical table and assign safe physical_col for each data field (with 1000-col overflow protection)
	//    plus PG17 GENERATED ALWAYS AS (...) STORED columns for deterministic Track A formulas.
	colAssignments, sqlExprAssignments, physCols, overCols, err := s.createPhysicalTableDDL(ctx, physName, schema.Fields)
	if err != nil {
		return PromotionResult{}, err
	}

	// Persist physical_col and Track A sql_expr assignments in table_fields.
	txMeta, err := s.pooled.Begin(ctx)
	if err != nil {
		return PromotionResult{}, err
	}
	defer func() { _ = txMeta.Rollback(ctx) }()
	for i := range schema.Fields {
		col, hasCol := colAssignments[schema.Fields[i].ID]
		sqlExpr, hasExpr := sqlExprAssignments[schema.Fields[i].ID]
		if hasCol && hasExpr {
			schema.Fields[i].PhysicalCol = col
			schema.Fields[i].SQLExpr = sqlExpr
			if _, err := txMeta.Exec(ctx, `
				UPDATE table_fields SET physical_col = $1, sql_expr = $2, updated_at = now()
				WHERE id = $3::uuid AND table_id = $4::uuid
			`, col, sqlExpr, schema.Fields[i].ID, schema.Table.ID); err != nil {
				return PromotionResult{}, mapPGError(err)
			}
		} else if hasCol {
			schema.Fields[i].PhysicalCol = col
			if _, err := txMeta.Exec(ctx, `
				UPDATE table_fields SET physical_col = $1, updated_at = now()
				WHERE id = $2::uuid AND table_id = $3::uuid
			`, col, schema.Fields[i].ID, schema.Table.ID); err != nil {
				return PromotionResult{}, mapPGError(err)
			}
		} else if hasExpr {
			// Formula degraded to Track B Go VM: clear physical_col and sql_expr.
			schema.Fields[i].PhysicalCol = ""
			schema.Fields[i].SQLExpr = sqlExpr
			if _, err := txMeta.Exec(ctx, `
				UPDATE table_fields SET physical_col = '', sql_expr = $1, updated_at = now()
				WHERE id = $2::uuid AND table_id = $3::uuid
			`, sqlExpr, schema.Fields[i].ID, schema.Table.ID); err != nil {
				return PromotionResult{}, mapPGError(err)
			}
		}
	}
	if err := txMeta.Commit(ctx); err != nil {
		return PromotionResult{}, err
	}

	// 2. Install temporary changelog table + trigger capturing concurrent INSERT/UPDATE/DELETE
	//    on table_records for this table_id during the entire backfill window.
	relBase := strings.TrimPrefix(physName, physicalSchemaName+".")
	chgTable := physicalSchemaName + "." + relBase + "_chg"
	chgFunc := physicalSchemaName + ".fn_" + relBase + "_chg"
	chgTrig := "trg_" + relBase + "_chg"

	ddlPool := s.directPool(nil)
	if err := s.installPromotionChangelogTrigger(ctx, ddlPool, schema.Table.ID, chgTable, chgFunc, chgTrig); err != nil {
		return PromotionResult{}, err
	}
	triggerDropped := false
	defer func() {
		if !triggerDropped {
			cCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, _ = ddlPool.Exec(cCtx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON table_records`, chgTrig))
			_, _ = ddlPool.Exec(cCtx, fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, chgFunc))
			_, _ = ddlPool.Exec(cCtx, fmt.Sprintf(`DROP TABLE IF EXISTS %s`, chgTable))
		}
	}()

	// 3. Stream snapshot records from table_records -> physical table in 1,000-row keyset batches.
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
			if err := upsertPhysicalRowTx(ctx, txCopy, physName, schema.Fields, rec); err != nil {
				_ = txCopy.Rollback(ctx)
				return PromotionResult{}, err
			}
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
		cursorID = batch[len(batch)-1].ID
	}

	// 4. Online catch-up loop: drain and delete ONLY visible committed changelog rows so uncommitted
	//    lower BIGSERIAL seqs under MVCC are never skipped before final cutover.
	for round := 0; round < 32; round++ {
		txCatchup, err := s.pooled.Begin(ctx)
		if err != nil {
			return PromotionResult{}, err
		}
		applied, err := drainPromotionChangelogTx(ctx, txCatchup, schema.Table.ID, physName, chgTable, schema.Fields, promoteBatchSize)
		if err != nil {
			_ = txCatchup.Rollback(ctx)
			return PromotionResult{}, err
		}
		if err := txCatchup.Commit(ctx); err != nil {
			return PromotionResult{}, err
		}
		if applied < 100 {
			break
		}
	}

	// 5. Atomic cutover: acquire EXCLUSIVE lock on table_records (blocks ROW SHARE SELECT FOR UPDATE
	//    and ROW EXCLUSIVE INSERT/UPDATE/DELETE, preventing row-lock AB-BA deadlocks with concurrent
	//    UPDATEs while still permitting plain SELECTs), lock tables row FOR NO KEY UPDATE (compatible
	//    with FK FOR KEY SHARE locks from concurrent inserts), drain remaining changelog, verify exact
	//    count + data_version sum parity, flip storage_tier = 'physical', and clean Tier-1 rows.
	txCutover, err := ddlPool.Begin(ctx)
	if err != nil {
		return PromotionResult{}, err
	}
	defer func() { _ = txCutover.Rollback(ctx) }()

	if _, err := txCutover.Exec(ctx, `SET LOCAL lock_timeout = '10s'`); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if _, err := txCutover.Exec(ctx, `LOCK TABLE table_records IN EXCLUSIVE MODE`); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	var curTier string
	if err := txCutover.QueryRow(ctx, `SELECT storage_tier FROM tables WHERE id = $1::uuid FOR NO KEY UPDATE`, schema.Table.ID).Scan(&curTier); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if curTier == StorageTierPhysical {
		return PromotionResult{
			TableID:         schema.Table.ID,
			PhysicalTable:   physName,
			PhysicalColumns: physCols,
			OverflowColumns: overCols,
			AlreadyPromoted: true,
		}, nil
	}

	for {
		applied, err := drainPromotionChangelogTx(ctx, txCutover, schema.Table.ID, physName, chgTable, schema.Fields, promoteBatchSize)
		if err != nil {
			return PromotionResult{}, err
		}
		if applied == 0 {
			break
		}
	}

	var srcCount, dstCount, srcVerSum, dstVerSum int64
	if err := txCutover.QueryRow(ctx, `
		SELECT COUNT(*), COALESCE(SUM(data_version), 0)
		FROM table_records WHERE table_id = $1::uuid
	`, schema.Table.ID).Scan(&srcCount, &srcVerSum); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if err := txCutover.QueryRow(ctx, fmt.Sprintf(`
		SELECT COUNT(*), COALESCE(SUM(data_version), 0)
		FROM %s
	`, physName)).Scan(&dstCount, &dstVerSum); err != nil {
		return PromotionResult{}, mapPGError(err)
	}
	if dstCount != srcCount || dstVerSum != srcVerSum {
		return PromotionResult{}, fmt.Errorf("%w: physical migration parity mismatch (src=%d/vsum=%d, dst=%d/vsum=%d)", ErrConflict, srcCount, srcVerSum, dstCount, dstVerSum)
	}

	if _, err := txCutover.Exec(ctx, `
		UPDATE tables SET storage_tier = $1, updated_at = now()
		WHERE id = $2::uuid
	`, StorageTierPhysical, schema.Table.ID); err != nil {
		return PromotionResult{}, mapPGError(err)
	}

	// Suppress changelog trigger during cutover cleanup delete (avoids lock upgrade to ACCESS EXCLUSIVE inside txCutover).
	if _, err := txCutover.Exec(ctx, `SELECT set_config('fdbase.skip_promo_chg', '1', true)`); err != nil {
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

	// Invalidate schema cache immediately so subsequent writes route to Tier-2 physical table.
	s.InvalidateTableSchema(schema.Table.ID)

	// Drop temporary promotion trigger/function/table outside txCutover so ACCESS EXCLUSIVE is acquired standalone.
	if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON table_records`, chgTrig)); err == nil {
		_, _ = ddlPool.Exec(ctx, fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, chgFunc))
		_, _ = ddlPool.Exec(ctx, fmt.Sprintf(`DROP TABLE IF EXISTS %s`, chgTable))
		triggerDropped = true
	}

	// Sweep any stale-cache Tier-1 writes that were queued behind LOCK TABLE table_records
	// before schemaCache invalidation took effect.
	if swept, sweepErr := s.sweepStrayTier1RowsAfterCutover(ctx, ddlPool, schema.Table.ID, physName, schema.Fields); sweepErr == nil && swept > 0 {
		dstCount += swept
	}

	viewSynced := false
	if schema.Table.ReadonlyViewEnabled {
		if _, err := s.SyncReadonlyView(ctx, schema.Table.ID); err == nil {
			viewSynced = true
		}
	}

	return PromotionResult{
		TableID:            schema.Table.ID,
		PhysicalTable:      physName,
		MigratedRows:       dstCount,
		PhysicalColumns:    physCols,
		OverflowColumns:    overCols,
		AlreadyPromoted:    false,
		ReadonlyViewSynced: viewSynced,
	}, nil
}

func (s *Store) installPromotionChangelogTrigger(ctx context.Context, ddlPool *pgxpool.Pool, tableID, chgTable, chgFunc, chgTrig string) error {
	if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`
		CREATE TABLE IF NOT EXISTS %s (
			seq BIGSERIAL PRIMARY KEY,
			record_id UUID NOT NULL,
			op TEXT NOT NULL
		)
	`, chgTable)); err != nil {
		return mapPGError(err)
	}
	if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`TRUNCATE TABLE %s`, chgTable)); err != nil {
		return mapPGError(err)
	}
	fnSQL := fmt.Sprintf(`
		CREATE OR REPLACE FUNCTION %s() RETURNS trigger AS $$
		BEGIN
			IF current_setting('fdbase.skip_promo_chg', true) = '1' THEN
				RETURN NULL;
			END IF;
			IF TG_OP = 'DELETE' THEN
				IF OLD.table_id = '%s'::uuid THEN
					INSERT INTO %s (record_id, op) VALUES (OLD.id, 'D');
				END IF;
				RETURN OLD;
			ELSE
				IF NEW.table_id = '%s'::uuid THEN
					INSERT INTO %s (record_id, op) VALUES (NEW.id, left(TG_OP, 1));
				END IF;
				RETURN NEW;
			END IF;
		END;
		$$ LANGUAGE plpgsql
	`, chgFunc, tableID, chgTable, tableID, chgTable)
	if _, err := ddlPool.Exec(ctx, fnSQL); err != nil {
		return mapPGError(err)
	}
	if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON table_records`, chgTrig)); err != nil {
		return mapPGError(err)
	}
	if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`
		CREATE TRIGGER %s
		AFTER INSERT OR UPDATE OR DELETE ON table_records
		FOR EACH ROW
		EXECUTE FUNCTION %s()
	`, chgTrig, chgFunc)); err != nil {
		return mapPGError(err)
	}
	return nil
}

func drainPromotionChangelogTx(
	ctx context.Context,
	tx pgx.Tx,
	tableID, physName, chgTable string,
	fields []Field,
	limit int,
) (int, error) {
	rows, err := tx.Query(ctx, fmt.Sprintf(`
		SELECT seq, record_id::text
		FROM %s
		ORDER BY seq ASC
		LIMIT $1
		FOR UPDATE SKIP LOCKED
	`, chgTable), limit)
	if err != nil {
		return 0, mapPGError(err)
	}
	var (
		seqs   []int64
		seen   = make(map[string]struct{})
		recIDs []string
	)
	for rows.Next() {
		var seq int64
		var rid string
		if scanErr := rows.Scan(&seq, &rid); scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		seqs = append(seqs, seq)
		if _, dup := seen[rid]; !dup {
			seen[rid] = struct{}{}
			recIDs = append(recIDs, rid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(seqs) == 0 {
		return 0, nil
	}

	// Fetch authoritative current rows from table_records for all touched IDs.
	curRows, err := tx.Query(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE table_id = $1::uuid AND id = ANY($2::uuid[])
	`, tableID, recIDs)
	if err != nil {
		return 0, mapPGError(err)
	}
	found := make(map[string]Record, len(recIDs))
	for curRows.Next() {
		rec, scanErr := scanRecord(curRows)
		if scanErr != nil {
			curRows.Close()
			return 0, scanErr
		}
		found[rec.ID] = rec
	}
	curRows.Close()
	if err := curRows.Err(); err != nil {
		return 0, err
	}

	for _, rid := range recIDs {
		rec, exists := found[rid]
		if !exists {
			if _, err := tx.Exec(ctx, fmt.Sprintf(`DELETE FROM %s WHERE id = $1::uuid`, physName), rid); err != nil {
				return 0, mapPGError(err)
			}
			continue
		}
		if err := upsertPhysicalRowTx(ctx, tx, physName, fields, rec); err != nil {
			return 0, err
		}
		if len(rec.CellSources) > 0 {
			if err := upsertCellProvenanceTx(ctx, tx, tableID, rec.ID, "", rec.CellSources); err != nil {
				return 0, err
			}
		}
	}
	if _, err := tx.Exec(ctx, fmt.Sprintf(`DELETE FROM %s WHERE seq = ANY($1::bigint[])`, chgTable), seqs); err != nil {
		return 0, mapPGError(err)
	}
	return len(seqs), nil
}

func (s *Store) sweepStrayTier1RowsAfterCutover(ctx context.Context, ddlPool *pgxpool.Pool, tableID, physName string, fields []Field) (int64, error) {
	tx, err := ddlPool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '5s'`); err != nil {
		return 0, mapPGError(err)
	}
	if _, err := tx.Exec(ctx, `LOCK TABLE table_records IN EXCLUSIVE MODE`); err != nil {
		return 0, mapPGError(err)
	}
	rows, err := tx.Query(ctx, `
		SELECT id::text, table_id::text, space_id::text, auto_number, data, computed,
		       cell_sources, recalc_status, data_version, locked,
		       created_by::text, updated_by::text, updated_by_type,
		       created_at, updated_at, deleted_at
		FROM table_records
		WHERE table_id = $1::uuid
	`, tableID)
	if err != nil {
		return 0, mapPGError(err)
	}
	var stray []Record
	for rows.Next() {
		rec, scanErr := scanRecord(rows)
		if scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		stray = append(stray, rec)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(stray) == 0 {
		return 0, tx.Commit(ctx)
	}
	for _, rec := range stray {
		if err := upsertPhysicalRowTx(ctx, tx, physName, fields, rec); err != nil {
			return 0, err
		}
		if len(rec.CellSources) > 0 {
			if err := upsertCellProvenanceTx(ctx, tx, tableID, rec.ID, "", rec.CellSources); err != nil {
				return 0, err
			}
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM table_records WHERE table_id = $1::uuid`, tableID); err != nil {
		return 0, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return int64(len(stray)), nil
}

func countPhysicalColumnAssignments(fields []Field) (physCols, overCols int) {
	for _, f := range fields {
		if !isPhysicalDataField(f) && !isPhysicalGeneratedFormulaField(f) {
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

func (s *Store) createPhysicalTableDDL(ctx context.Context, physName string, fields []Field) (map[string]string, map[string]string, int, int, error) {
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
	sqlExprAssignments := make(map[string]string)
	usedCols := make(map[string]bool, len(fields))
	workFields := make([]Field, len(fields))
	copy(workFields, fields)

	physCount := 0
	overCount := 0
	for i := range workFields {
		f := workFields[i]
		if !isPhysicalDataField(f) {
			continue
		}
		if physCount >= MaxPhysicalColumnsPerTable {
			assignments[f.ID] = physicalOverflowCol
			workFields[i].PhysicalCol = physicalOverflowCol
			overCount++
			continue
		}
		colName := assignPhysicalColName(f.FieldKey, f.PhysicalCol, usedCols)
		if colName == physicalOverflowCol {
			assignments[f.ID] = physicalOverflowCol
			workFields[i].PhysicalCol = physicalOverflowCol
			overCount++
			continue
		}
		colDefs = append(colDefs, fmt.Sprintf(`%s %s`, quotePhysicalIdent(colName), physicalColumnType(f.Type)))
		assignments[f.ID] = colName
		workFields[i].PhysicalCol = colName
		physCount++
	}

	// Pass 2: Track A PG17 GENERATED ALWAYS AS (...) STORED columns for deterministic IMMUTABLE formulas.
	// Non-deterministic / external-dependency formulas (NOW/TODAY/FX/LOOKUP/ROLLUP) cleanly stay on Track B.
	var pendingGenFormulas []struct {
		fieldID string
		colName string
		pgType  string
		sqlExpr string
	}
	for i := range workFields {
		f := workFields[i]
		if f.Type != FieldTypeFormula {
			continue
		}
		compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(f), workFields, StorageTierPhysical)
		if cErr != nil || compiled.PGType == "" || physCount >= MaxPhysicalColumnsPerTable {
			sqlExprAssignments[f.ID] = ""
			continue
		}
		colName := assignPhysicalColName(f.FieldKey, f.PhysicalCol, usedCols)
		if colName == physicalOverflowCol {
			sqlExprAssignments[f.ID] = ""
			continue
		}
		pendingGenFormulas = append(pendingGenFormulas, struct {
			fieldID string
			colName string
			pgType  string
			sqlExpr string
		}{fieldID: f.ID, colName: colName, pgType: compiled.PGType, sqlExpr: compiled.SQL})
		physCount++
	}

	// Create base physical table first, then attach GENERATED columns individually so any unforeseen
	// PG17 immutability rejection degrades ONLY that formula to Track B without blocking promotion.
	ddl := fmt.Sprintf(`CREATE TABLE IF NOT EXISTS %s (%s)`, physName, strings.Join(colDefs, ", "))
	if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
		return nil, nil, 0, 0, mapPGError(err)
	}
	for _, gf := range pendingGenFormulas {
		addGenDDL := fmt.Sprintf(
			`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s GENERATED ALWAYS AS (%s) STORED`,
			physName, quotePhysicalIdent(gf.colName), gf.pgType, gf.sqlExpr,
		)
		if _, err := s.directPool(nil).Exec(ctx, addGenDDL); err != nil {
			if isPGGeneratedColFallbackErr(err) {
				sqlExprAssignments[gf.fieldID] = ""
				physCount--
				continue
			}
			return nil, nil, 0, 0, mapPGError(err)
		}
		assignments[gf.fieldID] = gf.colName
		sqlExprAssignments[gf.fieldID] = gf.sqlExpr
	}

	// Ensure active-row auto_number index exists on the physical table.
	idxName := "idx_" + strings.TrimPrefix(physName, physicalSchemaName+".") + "_active"
	if err := db.ValidateIdentifier(idxName); err == nil {
		_, _ = s.directPool(nil).Exec(ctx, fmt.Sprintf(
			`CREATE INDEX IF NOT EXISTS %s ON %s (auto_number DESC) WHERE deleted_at IS NULL`,
			idxName, physName,
		))
	}
	return assignments, sqlExprAssignments, physCount, overCount, nil
}

// AddPhysicalColumn adds a new column to a Tier-2 physical table (metadata-only instant ADD COLUMN
// for writable fields, or PG17 `GENERATED ALWAYS AS (...) STORED` for Track A deterministic formulas),
// automatically routing to _extra JSONB once MaxPhysicalColumnsPerTable (1000) is reached and safely
// degrading non-deterministic formulas (NOW/TODAY/FX/LOOKUP/ROLLUP) to Track B Go VM.
func (s *Store) AddPhysicalColumn(ctx context.Context, tableID string, f Field) (string, error) {
	if !isPhysicalDataField(f) && f.Type != FieldTypeFormula {
		return "", nil
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}
	if schema.Table.StorageTier != StorageTierPhysical {
		return "", nil
	}
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return "", err
	}
	physCols, _ := countPhysicalColumnAssignments(schema.Fields)
	usedCols := make(map[string]bool, len(schema.Fields))
	for _, ef := range schema.Fields {
		if ef.ID != f.ID && ef.PhysicalCol != "" && ef.PhysicalCol != physicalOverflowCol {
			usedCols[ef.PhysicalCol] = true
		}
	}

	if f.Type == FieldTypeFormula {
		compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(f), schema.Fields, StorageTierPhysical)
		if cErr != nil || compiled.PGType == "" || physCols >= MaxPhysicalColumnsPerTable {
			_, _ = s.pooled.Exec(ctx, `
				UPDATE table_fields SET physical_col = '', sql_expr = '', updated_at = now()
				WHERE id = $1::uuid AND table_id = $2::uuid
			`, f.ID, schema.Table.ID)
			s.InvalidateTableSchema(schema.Table.ID)
			return "", nil
		}
		colName := assignPhysicalColName(f.FieldKey, f.PhysicalCol, usedCols)
		if colName == physicalOverflowCol {
			return "", nil
		}
		ddl := fmt.Sprintf(
			`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s GENERATED ALWAYS AS (%s) STORED`,
			physName, quotePhysicalIdent(colName), compiled.PGType, compiled.SQL,
		)
		if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
			if isPGGeneratedColFallbackErr(err) {
				_, _ = s.pooled.Exec(ctx, `
					UPDATE table_fields SET physical_col = '', sql_expr = '', updated_at = now()
					WHERE id = $1::uuid AND table_id = $2::uuid
				`, f.ID, schema.Table.ID)
				s.InvalidateTableSchema(schema.Table.ID)
				return "", nil
			}
			return "", mapPGError(err)
		}
		if _, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET physical_col = $1, sql_expr = $2, updated_at = now()
			WHERE id = $3::uuid AND table_id = $4::uuid
		`, colName, compiled.SQL, f.ID, schema.Table.ID); err != nil {
			return "", mapPGError(err)
		}
		s.InvalidateTableSchema(schema.Table.ID)
		return colName, nil
	}

	colName := physicalOverflowCol
	if physCols < MaxPhysicalColumnsPerTable {
		colName = assignPhysicalColName(f.FieldKey, "", usedCols)
	}
	if colName == physicalOverflowCol {
		_, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET physical_col = $1, updated_at = now()
			WHERE id = $2::uuid AND table_id = $3::uuid
		`, physicalOverflowCol, f.ID, schema.Table.ID)
		return physicalOverflowCol, mapPGError(err)
	}

	ddl := fmt.Sprintf(`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s`, physName, quotePhysicalIdent(colName), physicalColumnType(f.Type))
	if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
		return "", mapPGError(err)
	}
	if _, err := s.pooled.Exec(ctx, `
		UPDATE table_fields SET physical_col = $1, updated_at = now()
		WHERE id = $2::uuid AND table_id = $3::uuid
	`, colName, f.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	s.InvalidateTableSchema(schema.Table.ID)
	return colName, nil
}

// syncPhysicalGeneratedFormulaColumns ensures all Track A eligible formula fields on a Tier-2
// physical table have up-to-date PG17 `GENERATED ALWAYS AS (...) STORED` columns (handling newly
// added formulas, edited formula expressions via zero-lock versioned columns, and Track B fallbacks).
func (s *Store) syncPhysicalGeneratedFormulaColumns(ctx context.Context, schema TableWithSchema) (TableWithSchema, error) {
	if schema.Table.StorageTier != StorageTierPhysical {
		return schema, nil
	}
	physName, err := PhysicalTableName(schema.Table.ID)
	if err != nil {
		return schema, err
	}

	usedCols := make(map[string]bool, len(schema.Fields))
	for _, f := range schema.Fields {
		if f.PhysicalCol != "" && f.PhysicalCol != physicalOverflowCol {
			usedCols[f.PhysicalCol] = true
		}
	}

	changed := false
	for _, f := range schema.Fields {
		if f.Type != FieldTypeFormula {
			continue
		}
		compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(f), schema.Fields, StorageTierPhysical)
		if cErr != nil || compiled.PGType == "" {
			if f.PhysicalCol != "" || f.SQLExpr != "" {
				if _, err := s.pooled.Exec(ctx, `
					UPDATE table_fields SET physical_col = '', sql_expr = '', updated_at = now()
					WHERE id = $1::uuid AND table_id = $2::uuid
				`, f.ID, schema.Table.ID); err != nil {
					return schema, mapPGError(err)
				}
				changed = true
			}
			continue
		}

		if f.PhysicalCol == "" {
			if _, err := s.AddPhysicalColumn(ctx, schema.Table.ID, f); err != nil {
				return schema, err
			}
			changed = true
			continue
		}

		// Verify whether the physical column actually exists and matches the current expression.
		var attGenerated string
		qErr := s.directPool(nil).QueryRow(ctx, `
			SELECT COALESCE(a.attgenerated::text, '')
			FROM pg_attribute a
			JOIN pg_class c ON c.oid = a.attrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1
			  AND c.relname = $2
			  AND a.attname = $3
			  AND a.attnum > 0
			  AND NOT a.attisdropped
		`, physicalSchemaName, strings.TrimPrefix(physName, physicalSchemaName+"."), f.PhysicalCol).Scan(&attGenerated)

		if qErr == nil && attGenerated == "s" && strings.TrimSpace(f.SQLExpr) == compiled.SQL {
			continue
		}

		// Formula expression changed (or column missing): allocate a new versioned generated column cleanly.
		newCol := f.PhysicalCol
		if qErr == nil {
			newCol = nextPhysicalColVersion(f.FieldKey, f.PhysicalCol)
			for usedCols[newCol] || newCol == f.PhysicalCol {
				newCol = nextPhysicalColVersion(f.FieldKey, newCol)
			}
		}
		if !isSafePhysicalColName(newCol) {
			continue
		}
		usedCols[newCol] = true
		ddl := fmt.Sprintf(
			`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s GENERATED ALWAYS AS (%s) STORED`,
			physName, quotePhysicalIdent(newCol), compiled.PGType, compiled.SQL,
		)
		if _, err := s.directPool(nil).Exec(ctx, ddl); err != nil {
			if isPGGeneratedColFallbackErr(err) {
				_, _ = s.pooled.Exec(ctx, `
					UPDATE table_fields SET physical_col = '', sql_expr = '', updated_at = now()
					WHERE id = $1::uuid AND table_id = $2::uuid
				`, f.ID, schema.Table.ID)
				changed = true
				continue
			}
			return schema, mapPGError(err)
		}
		if _, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET physical_col = $1, sql_expr = $2, updated_at = now()
			WHERE id = $3::uuid AND table_id = $4::uuid
		`, newCol, compiled.SQL, f.ID, schema.Table.ID); err != nil {
			return schema, mapPGError(err)
		}
		changed = true
	}

	if !changed {
		return schema, nil
	}
	s.InvalidateTableSchema(schema.Table.ID)
	return s.GetTableWithSchema(ctx, schema.Table.ID)
}

// MigratePhysicalColumnType changes a Tier-2 field's type with ZERO long table locks:
// ADD COLUMN "<col>_v<N>" <new_type> -> cursor-batched backfill -> atomic pointer swap in table_fields.
// Never runs blocking ALTER TABLE ... ALTER COLUMN TYPE.
func (s *Store) MigratePhysicalColumnType(ctx context.Context, tableID, fieldID, newType string) (string, error) {
	if s.pooled == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	nt := NormalizeFieldType(newType)
	if !IsValidFieldType(nt) || IsComputedFieldType(nt) || nt == FieldTypeAutoNumber {
		return "", fmt.Errorf("%w: unsupported physical target type %q", ErrInvalid, newType)
	}

	_, unlock, err := s.acquirePhysicalTableLock(ctx, tableID)
	if err != nil {
		return "", err
	}
	defer unlock()

	s.InvalidateTableSchema(tableID)
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}
	if schema.Table.StorageTier != StorageTierPhysical {
		return "", fmt.Errorf("%w: table %s is not in physical storage tier", ErrInvalid, tableID)
	}

	var target *Field
	usedCols := make(map[string]bool, len(schema.Fields))
	for i := range schema.Fields {
		if schema.Fields[i].ID == fieldID {
			target = &schema.Fields[i]
		} else if schema.Fields[i].PhysicalCol != "" && schema.Fields[i].PhysicalCol != physicalOverflowCol {
			usedCols[schema.Fields[i].PhysicalCol] = true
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
	if oldCol == physicalOverflowCol || !isSafePhysicalColName(oldCol) {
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
	for usedCols[newCol] || newCol == oldCol {
		newCol = nextPhysicalColVersion(target.FieldKey, newCol)
	}
	if !isSafePhysicalColName(newCol) {
		return "", fmt.Errorf("%w: invalid new physical column %q", ErrInvalid, newCol)
	}
	qOldCol := quotePhysicalIdent(oldCol)
	qNewCol := quotePhysicalIdent(newCol)

	// 1. Instant metadata-only ADD COLUMN (no ACCESS EXCLUSIVE rewrite).
	addDDL := fmt.Sprintf(`ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s %s`, physName, qNewCol, physicalColumnType(nt))
	if _, err := s.directPool(nil).Exec(ctx, addDDL); err != nil {
		return "", mapPGError(err)
	}

	// 2. Cursor-batched backfill from oldCol -> newCol.
	backfillStartedAt := time.Now().UTC().Add(-2 * time.Second)
	var cursorID string
	for {
		var rows pgx.Rows
		if cursorID == "" {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT id::text, %s FROM %s ORDER BY id ASC LIMIT $1`, qOldCol, physName,
			), columnBackfillBatch)
		} else {
			rows, err = s.pooled.Query(ctx, fmt.Sprintf(
				`SELECT id::text, %s FROM %s WHERE id > $1::uuid ORDER BY id ASC LIMIT $2`, qOldCol, physName,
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
		updSQL := fmt.Sprintf(`UPDATE %s SET %s = $1 WHERE id = $2::uuid`, physName, qNewCol)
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

	// 3. Atomic catch-up for rows modified during backfill + pointer swap in table_fields.
	txSwap, err := s.directPool(nil).Begin(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = txSwap.Rollback(ctx) }()
	if _, err := txSwap.Exec(ctx, fmt.Sprintf(`LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE`, physName)); err != nil {
		return "", mapPGError(err)
	}
	deltaRows, err := txSwap.Query(ctx, fmt.Sprintf(
		`SELECT id::text, %s FROM %s WHERE updated_at >= $1`, qOldCol, physName,
	), backfillStartedAt)
	if err != nil {
		return "", mapPGError(err)
	}
	type deltaItem struct {
		id  string
		val any
	}
	var deltas []deltaItem
	for deltaRows.Next() {
		var id string
		var raw any
		if scanErr := deltaRows.Scan(&id, &raw); scanErr != nil {
			deltaRows.Close()
			return "", scanErr
		}
		decoded, _ := decodePhysicalColValue(target.Type, raw)
		deltas = append(deltas, deltaItem{id: id, val: coerceValueForPhysicalCol(nt, decoded)})
	}
	deltaRows.Close()
	if err := deltaRows.Err(); err != nil {
		return "", err
	}
	updSQL := fmt.Sprintf(`UPDATE %s SET %s = $1 WHERE id = $2::uuid`, physName, qNewCol)
	for _, d := range deltas {
		if _, err := txSwap.Exec(ctx, updSQL, d.val, d.id); err != nil {
			return "", mapPGError(err)
		}
	}
	if _, err := txSwap.Exec(ctx, `
		UPDATE table_fields SET type = $1, physical_col = $2, updated_at = now()
		WHERE id = $3::uuid AND table_id = $4::uuid
	`, nt, newCol, target.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	if err := txSwap.Commit(ctx); err != nil {
		return "", err
	}

	s.InvalidateTableSchema(schema.Table.ID)
	if schema.Table.ReadonlyViewEnabled {
		_, _ = s.SyncReadonlyView(ctx, schema.Table.ID)
	}
	return newCol, nil
}

func nextPhysicalColVersion(baseKey, currentCol string) string {
	base := physicalColBaseName(baseKey)
	ver := 2
	prefix := base + "_v"
	if strings.HasPrefix(currentCol, prefix) {
		if n, err := strconv.Atoi(strings.TrimPrefix(currentCol, prefix)); err == nil && n >= 2 {
			ver = n + 1
		}
	}
	return fmt.Sprintf("%s_v%d", base, ver)
}

func (s *Store) dropPhysicalTable(ctx context.Context, tableID string) error {
	physName, err := PhysicalTableName(tableID)
	if err != nil {
		return err
	}
	_, err = s.directPool(nil).Exec(ctx, fmt.Sprintf(`DROP TABLE IF EXISTS %s CASCADE`, physName))
	return mapPGError(err)
}

func upsertPhysicalRowTx(ctx context.Context, tx pgx.Tx, physName string, fields []Field, rec Record) error {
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
		if !isPhysicalDataField(f) || isPhysicalGeneratedFormulaField(f) || !isSafePhysicalColName(f.PhysicalCol) {
			continue
		}
		cols = append(cols, quotePhysicalIdent(f.PhysicalCol))
		args = append(args, coerceValueForPhysicalCol(f.Type, rec.Data[f.FieldKey]))
	}

	placeholders := make([]string, len(cols))
	updateSets := make([]string, 0, len(cols)-1)
	for i, c := range cols {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
		if c != "id" {
			updateSets = append(updateSets, fmt.Sprintf("%s = EXCLUDED.%s", c, c))
		}
	}
	sqlStr := fmt.Sprintf(
		`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT (id) DO UPDATE SET %s WHERE %s.data_version <= EXCLUDED.data_version`,
		physName, strings.Join(cols, ", "), strings.Join(placeholders, ", "), strings.Join(updateSets, ", "), physName,
	)
	_, err = tx.Exec(ctx, sqlStr, args...)
	return mapPGError(err)
}

