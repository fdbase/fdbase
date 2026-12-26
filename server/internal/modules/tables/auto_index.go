package tables

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// ColdIndexReport describes a dynamic table index with low or zero scan usage.
type ColdIndexReport struct {
	SchemaName string `json:"schema_name"`
	IndexName  string `json:"index_name"`
	TableName  string `json:"table_name"`
	IndexScans int64  `json:"index_scans"`
}

// AutoIndexAdvisor manages lock-free CONCURRENTLY expression/column indexes for both
// Tier-1 (`table_records`) and Tier-2 (`mod_tables_data.t_<hex>`) tables, enforcing a
// configurable per-table cap (default MaxIndexedFieldsPerTable = 16) using the single
// source of truth CompileFieldSQLExpr.
type AutoIndexAdvisor struct {
	store      *Store
	maxIndexes int
}

// NewAutoIndexAdvisor creates an AutoIndexAdvisor bound to store.
func NewAutoIndexAdvisor(store *Store, maxIndexes int) *AutoIndexAdvisor {
	if maxIndexes <= 0 {
		maxIndexes = MaxIndexedFieldsPerTable
	}
	return &AutoIndexAdvisor{
		store:      store,
		maxIndexes: maxIndexes,
	}
}

// MaxIndexes returns the per-table dynamic index limit enforced by this advisor.
func (a *AutoIndexAdvisor) MaxIndexes() int {
	if a == nil || a.maxIndexes <= 0 {
		return MaxIndexedFieldsPerTable
	}
	return a.maxIndexes
}

// EnsureFieldIndex creates a lock-free CONCURRENTLY index for fieldID if not already indexed,
// respecting the per-table quota (default 16) and supporting both Tier-1 and Tier-2 tables.
func (a *AutoIndexAdvisor) EnsureFieldIndex(ctx context.Context, directPool *pgxpool.Pool, tableID, fieldID string) (string, error) {
	if a == nil || a.store == nil || a.store.pooled == nil {
		return "", fmt.Errorf("%w: store is nil", ErrInvalid)
	}
	ddlPool := a.store.directPool(directPool)
	if ddlPool == nil {
		return "", fmt.Errorf("%w: direct pool is nil", ErrInvalid)
	}

	schema, err := a.store.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}

	var target *Field
	indexedCount := 0
	for i := range schema.Fields {
		if schema.Fields[i].Indexed {
			indexedCount++
		}
		if schema.Fields[i].ID == fieldID {
			target = &schema.Fields[i]
		}
	}
	if target == nil {
		return "", fmt.Errorf("%w: field %s", ErrNotFound, fieldID)
	}
	if !IsValidFieldKey(target.FieldKey) {
		return "", fmt.Errorf("%w: invalid field_key %q", ErrInvalid, target.FieldKey)
	}
	if !target.Indexed && indexedCount >= a.MaxIndexes() {
		return "", fmt.Errorf("%w: table %s already has %d indexed fields (max %d)", ErrIndexLimitExceeded, schema.Table.ID, indexedCount, a.MaxIndexes())
	}

	idxName, err := DynamicIndexName(schema.Table.ID, target.ID)
	if err != nil {
		return "", err
	}

	ddl, err := buildDynamicIndexDDL(schema.Table, *target, idxName)
	if err != nil {
		return "", err
	}
	if err := execConcurrentDDL(ctx, ddlPool, ddl); err != nil {
		return "", fmt.Errorf("create concurrent index %s: %w", idxName, err)
	}
	if _, err := a.store.pooled.Exec(ctx, `
		UPDATE table_fields SET indexed = true, updated_at = now()
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, target.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	a.store.InvalidateTableSchema(schema.Table.ID)
	return idxName, nil
}

// DropFieldIndex drops a field's dynamic index via DROP INDEX CONCURRENTLY and clears table_fields.indexed.
func (a *AutoIndexAdvisor) DropFieldIndex(ctx context.Context, directPool *pgxpool.Pool, tableID, fieldID string) (string, error) {
	if a == nil || a.store == nil || a.store.pooled == nil {
		return "", fmt.Errorf("%w: store is nil", ErrInvalid)
	}
	ddlPool := a.store.directPool(directPool)
	if ddlPool == nil {
		return "", fmt.Errorf("%w: direct pool is nil", ErrInvalid)
	}

	schema, err := a.store.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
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
	idxName, err := DynamicIndexName(schema.Table.ID, target.ID)
	if err != nil {
		return "", err
	}

	dropRef := idxName
	if schema.Table.StorageTier == StorageTierPhysical {
		dropRef = physicalSchemaName + "." + idxName
	}
	if err := execConcurrentDDL(ctx, ddlPool, fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s`, dropRef)); err != nil {
		return "", fmt.Errorf("drop concurrent index %s: %w", idxName, err)
	}
	if _, err := a.store.pooled.Exec(ctx, `
		UPDATE table_fields SET indexed = false, updated_at = now()
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, target.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	a.store.InvalidateTableSchema(schema.Table.ID)
	return idxName, nil
}

// FindColdIndexes inspects pg_stat_user_indexes for managed dynamic indexes (`idx_tr_dyn_*`)
// whose scan count is <= minScans.
func (a *AutoIndexAdvisor) FindColdIndexes(ctx context.Context, directPool *pgxpool.Pool, minScans int64) ([]ColdIndexReport, error) {
	if a == nil || a.store == nil {
		return nil, fmt.Errorf("%w: store is nil", ErrInvalid)
	}
	ddlPool := a.store.directPool(directPool)
	if ddlPool == nil {
		return nil, fmt.Errorf("%w: direct pool is nil", ErrInvalid)
	}
	rows, err := ddlPool.Query(ctx, `
		SELECT schemaname, indexrelname, relname, idx_scan
		FROM pg_stat_user_indexes
		WHERE indexrelname LIKE $1
		  AND idx_scan <= $2
		  AND schemaname IN (current_schema(), $3)
		ORDER BY idx_scan ASC, indexrelname ASC
	`, DynamicIndexPrefix+"%", minScans, physicalSchemaName)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]ColdIndexReport, 0)
	for rows.Next() {
		var r ColdIndexReport
		if err := rows.Scan(&r.SchemaName, &r.IndexName, &r.TableName, &r.IndexScans); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// PruneColdIndexes drops unused dynamic indexes via DROP INDEX CONCURRENTLY when dryRun is false,
// resetting table_fields.indexed = false and invalidating cached table schemas so pruned slots are freed.
func (a *AutoIndexAdvisor) PruneColdIndexes(ctx context.Context, directPool *pgxpool.Pool, minScans int64, dryRun bool) ([]ColdIndexReport, error) {
	cold, err := a.FindColdIndexes(ctx, directPool, minScans)
	if err != nil || dryRun || len(cold) == 0 {
		return cold, err
	}
	ddlPool := a.store.directPool(directPool)
	pruned := make([]ColdIndexReport, 0, len(cold))
	invalidated := make(map[string]struct{})
	for _, c := range cold {
		if err := db.ValidateIdentifier(c.SchemaName); err != nil {
			continue
		}
		if err := db.ValidateIdentifier(c.IndexName); err != nil {
			continue
		}
		if err := execConcurrentDDL(ctx, ddlPool, fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s.%s`, c.SchemaName, c.IndexName)); err != nil {
			return pruned, err
		}
		if tShort, fShort, ok := parseDynamicIndexPrefixes(c.IndexName); ok && a.store.pooled != nil {
			rows, uErr := a.store.pooled.Query(ctx, `
				UPDATE table_fields
				SET indexed = false, updated_at = now()
				WHERE indexed = true
				  AND LEFT(REPLACE(table_id::text, '-', ''), 12) = $1
				  AND LEFT(REPLACE(id::text, '-', ''), 12) = $2
				RETURNING table_id::text
			`, tShort, fShort)
			if uErr == nil {
				for rows.Next() {
					var tblID string
					if rows.Scan(&tblID) == nil && tblID != "" {
						invalidated[tblID] = struct{}{}
					}
				}
				rows.Close()
			}
		}
		pruned = append(pruned, c)
	}
	for tblID := range invalidated {
		a.store.InvalidateTableSchema(tblID)
	}
	return pruned, nil
}

func parseDynamicIndexPrefixes(indexName string) (tablePrefix, fieldPrefix string, ok bool) {
	if !strings.HasPrefix(indexName, DynamicIndexPrefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(indexName, DynamicIndexPrefix)
	parts := strings.SplitN(rest, "_", 2)
	if len(parts) != 2 || len(parts[0]) != 12 || len(parts[1]) != 12 {
		return "", "", false
	}
	return strings.ToLower(parts[0]), strings.ToLower(parts[1]), true
}

func buildDynamicIndexDDL(tbl Table, f Field, idxName string) (string, error) {
	if tbl.StorageTier == StorageTierPhysical {
		physName, err := PhysicalTableName(tbl.ID)
		if err != nil {
			return "", err
		}
		if isSafePhysicalColName(f.PhysicalCol) {
			qcol := quotePhysicalIdent(f.PhysicalCol)
			switch NormalizeFieldType(f.Type) {
			case FieldTypeCurrency:
				expr := fmt.Sprintf("(COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount')))", qcol, qcol)
				return fmt.Sprintf(`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s (%s) WHERE deleted_at IS NULL`, idxName, physName, expr), nil
			case FieldTypeMultiSelect, FieldTypeLink, FieldTypeAttachment:
				return fmt.Sprintf(`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s USING gin (%s) WHERE deleted_at IS NULL`, idxName, physName, qcol), nil
			default:
				return fmt.Sprintf(`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s (%s) WHERE deleted_at IS NULL`, idxName, physName, qcol), nil
			}
		}
		// Computed or _extra field on physical table.
		expr, _ := physicalFieldExpr(f)
		return fmt.Sprintf(`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON %s ((%s)) WHERE deleted_at IS NULL`, idxName, physName, expr), nil
	}

	// Tier-1 JSONB: single source of truth CompileFieldSQLExpr matches WHERE/ORDER BY AST on data/computed JSONB.
	exprSQL := buildIndexExpression(f)
	return fmt.Sprintf(
		`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON table_records (%s) WHERE table_id = '%s'::uuid AND deleted_at IS NULL`,
		idxName,
		exprSQL,
		tbl.ID,
	), nil
}
