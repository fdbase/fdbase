package tables

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

const readonlyViewSchemaName = "mod_tables_views"

// ReadonlyViewName deterministically derives a valid schema-qualified PG17 view identifier
// `mod_tables_views.v_<space>_<slug>_<shortid>` (<= 63 bytes).
func ReadonlyViewName(spaceSlug, tableSlug, tableID string) (string, error) {
	u, err := uuid.Parse(strings.TrimSpace(tableID))
	if err != nil {
		return "", fmt.Errorf("%w: invalid table_id %q", ErrInvalid, tableID)
	}
	shortID := strings.ReplaceAll(u.String(), "-", "")[:8]
	sp := sanitizeViewIdentPart(spaceSlug, 16)
	if sp == "" {
		sp = "sp"
	}
	sl := sanitizeViewIdentPart(tableSlug, 24)
	if sl == "" {
		sl = "tbl"
	}
	rel := fmt.Sprintf("v_%s_%s_%s", sp, sl, shortID)
	if len(rel) > 63 {
		rel = rel[:63]
	}
	if err := db.ValidateIdentifier(rel); err != nil {
		return "", err
	}
	return readonlyViewSchemaName + "." + rel, nil
}

func sanitizeViewIdentPart(raw string, maxLen int) string {
	var sb strings.Builder
	prevUnderscore := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			prevUnderscore = false
		} else if !prevUnderscore && sb.Len() > 0 {
			sb.WriteByte('_')
			prevUnderscore = true
		}
		if sb.Len() >= maxLen {
			break
		}
	}
	return strings.Trim(sb.String(), "_")
}

// SetReadonlyViewEnabled toggles Opt-in readonly SQL view generation for tableID and syncs the view immediately.
func (s *Store) SetReadonlyViewEnabled(ctx context.Context, tableID string, enabled bool) (string, error) {
	if s.pooled == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	tag, err := s.pooled.Exec(ctx, `
		UPDATE tables SET readonly_view_enabled = $1, updated_at = now()
		WHERE id = $2::uuid
	`, enabled, tableID)
	if err != nil {
		return "", mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return "", fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
	s.InvalidateTableSchema(tableID)
	return s.SyncReadonlyView(ctx, tableID)
}

// SyncReadonlyView creates, replaces, or drops the Opt-in readonly SQL view in `mod_tables_views`.
//   - Disabled by default (`readonly_view_enabled = false`): ensures any stale view is dropped.
//   - Enabled (`readonly_view_enabled = true`): strictly strips all `sensitive = true` columns,
//     supports both Tier-1 JSONB and Tier-2 physical backing tables, and executes
//     `DROP VIEW IF EXISTS ... CASCADE; CREATE VIEW ...` inside a single transaction so column
//     deletions and type changes never fail PG's CREATE OR REPLACE VIEW signature restrictions.
func (s *Store) SyncReadonlyView(ctx context.Context, tableID string) (string, error) {
	if s.pooled == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return "", err
	}
	spaceSlug := s.resolveSpaceSlug(ctx, schema.Table.SpaceID, "")
	viewName, err := ReadonlyViewName(spaceSlug, schema.Table.Slug, schema.Table.ID)
	if err != nil {
		return "", err
	}

	ddlPool := s.directPool(nil)
	if !schema.Table.ReadonlyViewEnabled {
		if _, err := ddlPool.Exec(ctx, fmt.Sprintf(`DROP VIEW IF EXISTS %s`, viewName)); err != nil {
			return "", mapPGError(err)
		}
		return "", nil
	}

	selectSQL, err := buildReadonlyViewSelectSQL(schema)
	if err != nil {
		return "", err
	}

	tx, err := ddlPool.Begin(ctx)
	if err != nil {
		return "", fmt.Errorf("begin sync readonly view tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Prefer non-destructive CREATE OR REPLACE VIEW first so downstream BI views stay intact;
	// fall back to DROP VIEW (without CASCADE) + CREATE VIEW only when column removal/retype requires it.
	// Always enable PG17 `WITH (security_invoker = true)` so external BI / MCP SQL roles inherit
	// underlying table privileges and Row Level Security policies.
	if _, err := tx.Exec(ctx, `SAVEPOINT sp_replace_view`); err != nil {
		return "", mapPGError(err)
	}
	if _, err := tx.Exec(ctx, buildCreateReadonlyViewSQL(viewName, selectSQL, true)); err != nil {
		if _, rbErr := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_replace_view`); rbErr != nil {
			return "", mapPGError(rbErr)
		}
		if _, dropErr := tx.Exec(ctx, fmt.Sprintf(`DROP VIEW IF EXISTS %s`, viewName)); dropErr != nil {
			return "", mapPGError(dropErr)
		}
		if _, createErr := tx.Exec(ctx, buildCreateReadonlyViewSQL(viewName, selectSQL, false)); createErr != nil {
			return "", mapPGError(createErr)
		}
	} else {
		_, _ = tx.Exec(ctx, `RELEASE SAVEPOINT sp_replace_view`)
	}
	if err := tx.Commit(ctx); err != nil {
		return "", fmt.Errorf("commit sync readonly view tx: %w", err)
	}
	return viewName, nil
}

// buildCreateReadonlyViewSQL constructs PG17 view DDL with `WITH (security_invoker = true)`
// so external BI and MCP SQL queries strictly honor caller privileges and RLS policies.
func buildCreateReadonlyViewSQL(viewName, selectSQL string, replace bool) string {
	verb := "CREATE VIEW"
	if replace {
		verb = "CREATE OR REPLACE VIEW"
	}
	return fmt.Sprintf(`%s %s WITH (security_invoker = true) AS %s`, verb, viewName, selectSQL)
}

func (s *Store) dropReadonlyViewForTable(ctx context.Context, tbl Table) error {
	spaceSlug := s.resolveSpaceSlug(ctx, tbl.SpaceID, "")
	viewName, err := ReadonlyViewName(spaceSlug, tbl.Slug, tbl.ID)
	if err != nil {
		return err
	}
	_, err = s.directPool(nil).Exec(ctx, fmt.Sprintf(`DROP VIEW IF EXISTS %s CASCADE`, viewName))
	return mapPGError(err)
}

func buildReadonlyViewSelectSQL(schema TableWithSchema) (string, error) {
	projections := []string{
		`id`,
		`auto_number`,
		`data_version`,
		`created_at`,
		`updated_at`,
	}
	usedAliases := map[string]bool{
		"id":           true,
		"auto_number":  true,
		"data_version": true,
		"created_at":   true,
		"updated_at":   true,
	}

	isPhysical := schema.Table.StorageTier == StorageTierPhysical
	for _, f := range schema.Fields {
		// Hard security invariant: sensitive=true fields are ALWAYS excluded from readonly SQL views.
		if f.Sensitive {
			continue
		}
		if !IsValidFieldKey(f.FieldKey) || db.ValidateIdentifier(f.FieldKey) != nil {
			continue
		}
		alias := f.FieldKey
		if usedAliases[alias] {
			continue
		}
		usedAliases[alias] = true

		if isPhysical {
			projections = append(projections, fmt.Sprintf(`%s AS %s`, physicalViewColExpr(f), quotePhysicalIdent(alias)))
		} else {
			projections = append(projections, fmt.Sprintf(`%s AS %s`, jsonbViewColExpr(f), quotePhysicalIdent(alias)))
		}
	}

	if isPhysical {
		physName, err := PhysicalTableName(schema.Table.ID)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf(`SELECT %s FROM %s WHERE deleted_at IS NULL`, strings.Join(projections, ", "), physName), nil
	}

	return fmt.Sprintf(
		`SELECT %s FROM table_records WHERE table_id = '%s'::uuid AND deleted_at IS NULL`,
		strings.Join(projections, ", "),
		schema.Table.ID,
	), nil
}

func jsonbViewColExpr(f Field) string {
	if f.Type == FieldTypeAutoNumber {
		return "auto_number"
	}
	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	switch NormalizeFieldType(f.Type) {
	case FieldTypeMultiSelect, FieldTypeLink, FieldTypeLookup, FieldTypeAttachment:
		return fmt.Sprintf("%s -> '%s'", col, f.FieldKey)
	case FieldTypeCheckbox:
		return fmt.Sprintf("(%s ->> '%s')::boolean", col, f.FieldKey)
	default:
		return CompileFieldSQLExpr(f).Expr
	}
}

func physicalViewColExpr(f Field) string {
	if f.Type == FieldTypeAutoNumber {
		return "auto_number"
	}
	if IsComputedFieldType(f.Type) {
		return jsonbViewColExpr(f)
	}
	if isSafePhysicalColName(f.PhysicalCol) {
		return quotePhysicalIdent(f.PhysicalCol)
	}
	return fmt.Sprintf("_extra -> '%s'", f.FieldKey)
}
