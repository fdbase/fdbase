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
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// ReorderFields atomically updates field positions according to fieldIDs order.
func (s *Store) ReorderFields(ctx context.Context, tableID string, fieldIDs []string) ([]Field, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(fieldIDs) == 0 {
		return nil, fmt.Errorf("%w: field_ids cannot be empty", ErrInvalid)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	existing, err := s.listFields(ctx, tx, tableID)
	if err != nil {
		return nil, err
	}
	if len(existing) == 0 {
		return nil, fmt.Errorf("%w: table %s has no fields", ErrNotFound, tableID)
	}
	byID := make(map[string]Field, len(existing))
	for _, f := range existing {
		byID[f.ID] = f
	}

	seen := make(map[string]struct{}, len(fieldIDs))
	ordered := make([]string, 0, len(existing))
	for _, rawID := range fieldIDs {
		id := strings.TrimSpace(rawID)
		if _, ok := byID[id]; !ok {
			return nil, fmt.Errorf("%w: unknown field_id %q", ErrInvalid, id)
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ordered = append(ordered, id)
	}
	// Preserve any omitted fields at the tail in their existing relative order.
	for _, f := range existing {
		if _, ok := seen[f.ID]; !ok {
			ordered = append(ordered, f.ID)
		}
	}

	for pos, fid := range ordered {
		if _, err := tx.Exec(ctx, `
			UPDATE table_fields SET position = $1, updated_at = now()
			WHERE id = $2::uuid AND table_id = $3::uuid
		`, pos, fid, tableID); err != nil {
			return nil, mapPGError(err)
		}
	}

	reordered, err := s.listFields(ctx, tx, tableID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	s.InvalidateTableSchema(tableID)
	return reordered, nil
}

// AddField appends a new field to tableID, auto-generating an immutable fld_xxx field_key when omitted.
// Formula expressions are validated in the expr sandbox and checked for cycles via Kahn's algorithm.
func (s *Store) AddField(ctx context.Context, tableID string, in AddFieldInput) (Field, error) {
	if s.pooled == nil {
		return Field{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return Field{}, fmt.Errorf("begin add field tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Verify table exists and fetch storage_tier for Track A SQL pushdown compilation.
	var storageTier string
	if err := tx.QueryRow(ctx, `SELECT storage_tier FROM tables WHERE id = $1::uuid`, tableID).Scan(&storageTier); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Field{}, fmt.Errorf("%w: table %s", ErrNotFound, tableID)
		}
		return Field{}, mapPGError(err)
	}

	existingFields, err := s.listFields(ctx, tx, tableID)
	if err != nil {
		return Field{}, err
	}

	pos := len(existingFields)
	if in.Position != nil {
		pos = *in.Position
	}
	newField, err := insertFieldTx(ctx, tx, tableID, in, pos)
	if err != nil {
		return Field{}, err
	}

	allFields := append(existingFields, newField)
	if _, _, err := s.formula.ValidateAndSortComputedFields(allFields); err != nil {
		return Field{}, err
	}
	if newField.Type == FieldTypeFormula {
		if compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(newField), allFields, storageTier); cErr == nil {
			newField.SQLExpr = compiled.SQL
			if _, uErr := tx.Exec(ctx, `UPDATE table_fields SET sql_expr = $1 WHERE id = $2::uuid`, compiled.SQL, newField.ID); uErr != nil {
				return Field{}, mapPGError(uErr)
			}
		}
	}
	if err := s.SyncFieldDependenciesTx(ctx, tx, tableID, allFields); err != nil {
		return Field{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Field{}, fmt.Errorf("commit add field tx: %w", err)
	}
	s.formula.InvalidateTable(tableID)
	s.InvalidateTableSchema(tableID)
	if tblSchema, sErr := s.GetTableWithSchema(ctx, tableID); sErr == nil {
		if tblSchema.Table.StorageTier == StorageTierPhysical && isPhysicalDataField(newField) {
			if col, pErr := s.AddPhysicalColumn(ctx, tableID, newField); pErr == nil {
				newField.PhysicalCol = col
			}
		}
		if tblSchema.Table.ReadonlyViewEnabled {
			_, _ = s.SyncReadonlyView(ctx, tableID)
		}
		s.publishFieldSchemaChangedEvent(ctx, tblSchema.Table, newField, "created")
	}
	if IsComputedFieldType(newField.Type) {
		_, _ = s.RecalculateTable(ctx, tableID)
	}
	return newField, nil
}

// CheckFieldImpact inspects all formula/lookup/rollup fields and views in tableID
// that reference fieldID (by field_key, id, or name).
func (s *Store) CheckFieldImpact(ctx context.Context, tableID, fieldID string) (FieldImpact, error) {
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return FieldImpact{}, err
	}
	return computeFieldImpact(schema.Fields, schema.Views, fieldID)
}

func computeFieldImpact(fields []Field, views []View, targetFieldID string) (FieldImpact, error) {
	var target *Field
	for i := range fields {
		if fields[i].ID == targetFieldID {
			target = &fields[i]
			break
		}
	}
	if target == nil {
		return FieldImpact{}, fmt.Errorf("%w: field %s", ErrNotFound, targetFieldID)
	}

	impact := FieldImpact{
		FieldID:         target.ID,
		FieldKey:        target.FieldKey,
		DependentFields: make([]FieldDependency, 0),
		DependentViews:  make([]ViewDependency, 0),
	}

	for _, f := range fields {
		if f.ID == target.ID {
			continue
		}
		switch f.Type {
		case FieldTypeFormula:
			exprStr := GetFormulaExpression(f)
			idents, err := ExtractExpressionIdentifiers(exprStr)
			if err == nil {
				for _, id := range idents {
					if id == target.FieldKey || (target.Name != "" && id == target.Name) {
						impact.DependentFields = append(impact.DependentFields, FieldDependency{
							FieldID:  f.ID,
							FieldKey: f.FieldKey,
							Name:     f.Name,
							Type:     f.Type,
							Reason:   fmt.Sprintf("formula references %s", target.FieldKey),
						})
						break
					}
				}
			} else if strings.Contains(exprStr, target.FieldKey) {
				impact.DependentFields = append(impact.DependentFields, FieldDependency{
					FieldID:  f.ID,
					FieldKey: f.FieldKey,
					Name:     f.Name,
					Type:     f.Type,
					Reason:   fmt.Sprintf("formula references %s", target.FieldKey),
				})
			}
		case FieldTypeLookup, FieldTypeRollup:
			if optionReferencesField(f.Options, *target) {
				impact.DependentFields = append(impact.DependentFields, FieldDependency{
					FieldID:  f.ID,
					FieldKey: f.FieldKey,
					Name:     f.Name,
					Type:     f.Type,
					Reason:   fmt.Sprintf("%s depends on %s", f.Type, target.FieldKey),
				})
			}
		}
	}

	for _, v := range views {
		if configReferencesField(v.Config, *target) {
			impact.DependentViews = append(impact.DependentViews, ViewDependency{
				ViewID: v.ID,
				Name:   v.Name,
				Kind:   v.Kind,
				Reason: fmt.Sprintf("view %s (%s) references %s", v.Name, v.Kind, target.FieldKey),
			})
		}
	}

	impact.HasImpact = len(impact.DependentFields) > 0 || len(impact.DependentViews) > 0
	return impact, nil
}

func optionReferencesField(opts map[string]any, target Field) bool {
	if len(opts) == 0 {
		return false
	}
	for _, k := range []string{"link_field_key", "link_field_id", "source_field_key", "source_field_id", "target_field_key", "field_key", "field_id"} {
		if raw, ok := opts[k]; ok {
			if s, ok := raw.(string); ok {
				if s == target.FieldKey || s == target.ID {
					return true
				}
			}
		}
	}
	return false
}

func configReferencesField(cfg map[string]any, target Field) bool {
	if len(cfg) == 0 {
		return false
	}
	var walk func(any) bool
	walk = func(v any) bool {
		switch x := v.(type) {
		case string:
			return x == target.FieldKey || x == target.ID
		case []any:
			for _, elem := range x {
				if walk(elem) {
					return true
				}
			}
		case []string:
			for _, elem := range x {
				if elem == target.FieldKey || elem == target.ID {
					return true
				}
			}
		case map[string]any:
			for _, elem := range x {
				if walk(elem) {
					return true
				}
			}
		}
		return false
	}
	return walk(cfg)
}

func isDestructiveTypeChange(oldType, newType string) bool {
	if oldType == newType {
		return false
	}
	// Non-destructive promotions: number <-> currency, single_select -> text/multi_select.
	switch oldType {
	case FieldTypeNumber:
		return newType != FieldTypeCurrency && newType != FieldTypePercent && newType != FieldTypeText
	case FieldTypeCurrency:
		return newType != FieldTypeNumber
	case FieldTypePercent:
		return newType != FieldTypeNumber && newType != FieldTypeText
	case FieldTypeSingleSelect:
		return newType != FieldTypeMultiSelect && newType != FieldTypeText
	default:
		return true
	}
}

// UpdateField updates mutable properties of a field.
// field_key is immutable; destructive type changes require CheckFieldImpact clearance unless Force=true.
func (s *Store) UpdateField(ctx context.Context, tableID, fieldID string, in UpdateFieldInput) (Field, error) {
	if s.pooled == nil {
		return Field{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return Field{}, fmt.Errorf("begin update field tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	fields, err := s.listFields(ctx, tx, tableID)
	if err != nil {
		return Field{}, err
	}
	views, err := s.listViews(ctx, tx, tableID)
	if err != nil {
		return Field{}, err
	}

	idx := -1
	for i := range fields {
		if fields[i].ID == fieldID {
			idx = i
			break
		}
	}
	if idx == -1 {
		return Field{}, fmt.Errorf("%w: field %s", ErrNotFound, fieldID)
	}

	curr := fields[idx]
	if in.FieldKey != nil && strings.TrimSpace(*in.FieldKey) != "" && strings.TrimSpace(*in.FieldKey) != curr.FieldKey {
		return Field{}, fmt.Errorf("%w: field_key %q is immutable", ErrInvalid, curr.FieldKey)
	}

	updated := curr
	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if n == "" {
			return Field{}, fmt.Errorf("%w: field name cannot be empty", ErrInvalid)
		}
		updated.Name = n
	}
	if in.Type != nil {
		nt := NormalizeFieldType(*in.Type)
		if !IsValidFieldType(nt) {
			return Field{}, fmt.Errorf("%w: unsupported field type %q", ErrInvalid, nt)
		}
		if isDestructiveTypeChange(curr.Type, nt) && !in.Force {
			impact, err := computeFieldImpact(fields, views, fieldID)
			if err != nil {
				return Field{}, err
			}
			if impact.HasImpact {
				return Field{}, &FieldImpactError{Impact: impact}
			}
		}
		updated.Type = nt
	}
	if in.AIBlockPreset != nil {
		updated.AIBlockPreset = strings.TrimSpace(*in.AIBlockPreset)
	}
	if in.Options != nil {
		if in.MergeOptions {
			mergedOpts := cloneMap(curr.Options)
			maps.Copy(mergedOpts, in.Options)
			updated.Options = mergedOpts
		} else {
			updated.Options = in.Options
		}
	}
	if in.Position != nil {
		updated.Position = *in.Position
	}
	if in.Sensitive != nil {
		updated.Sensitive = *in.Sensitive
	}

	fields[idx] = updated
	if _, _, err := s.formula.ValidateAndSortComputedFields(fields); err != nil {
		return Field{}, err
	}

	var storageTier string
	_ = tx.QueryRow(ctx, `SELECT storage_tier FROM tables WHERE id = $1::uuid`, tableID).Scan(&storageTier)

	typeChanged := updated.Type != curr.Type
	if storageTier == StorageTierPhysical && typeChanged {
		if curr.Type == FieldTypeAutoNumber || updated.Type == FieldTypeAutoNumber {
			return Field{}, fmt.Errorf("%w: cannot change auto_number field type on physical table", ErrInvalid)
		}
	}
	needsPhysicalColTypeMigration := storageTier == StorageTierPhysical && typeChanged &&
		isPhysicalDataField(curr) && isPhysicalDataField(updated) &&
		physicalColumnType(curr.Type) != physicalColumnType(updated.Type)
	needsPhysicalColAdd := storageTier == StorageTierPhysical && typeChanged &&
		!isPhysicalDataField(curr) && isPhysicalDataField(updated)
	needsPhysicalColClear := storageTier == StorageTierPhysical && typeChanged &&
		isPhysicalDataField(curr) && !isPhysicalDataField(updated)

	compiledSQLExpr := ""
	if updated.Type == FieldTypeFormula {
		if compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(updated), fields, storageTier); cErr == nil {
			compiledSQLExpr = compiled.SQL
		}
	}

	optsJSON, err := json.Marshal(updated.Options)
	if err != nil {
		return Field{}, err
	}
	var aiPreset *string
	if updated.AIBlockPreset != "" {
		p := updated.AIBlockPreset
		aiPreset = &p
	}

	// Defer changing table_fields.type until MigratePhysicalColumnType backfills & swaps physical_col atomically
	// so reads/writes never observe a mismatched type vs PG column type.
	txType := updated.Type
	if needsPhysicalColTypeMigration {
		txType = curr.Type
	}
	txPhysicalCol := curr.PhysicalCol
	if needsPhysicalColClear {
		txPhysicalCol = ""
	}

	var out Field
	var outPreset *string
	var outOptsRaw []byte
	err = tx.QueryRow(ctx, `
		UPDATE table_fields
		SET name = $1, type = $2, ai_block_preset = $3, options = $4::jsonb,
		    position = $5, sensitive = $6, sql_expr = $7, physical_col = $8, updated_at = now()
		WHERE id = $9::uuid AND table_id = $10::uuid
		RETURNING id::text, table_id::text, field_key, name, type, ai_block_preset,
		          options, position, indexed, sensitive, physical_col, sql_expr, created_at, updated_at
	`, updated.Name, txType, aiPreset, optsJSON, updated.Position, updated.Sensitive, compiledSQLExpr, txPhysicalCol, fieldID, tableID).Scan(
		&out.ID, &out.TableID, &out.FieldKey, &out.Name, &out.Type, &outPreset,
		&outOptsRaw, &out.Position, &out.Indexed, &out.Sensitive, &out.PhysicalCol, &out.SQLExpr, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return Field{}, mapPGError(err)
	}
	if outPreset != nil {
		out.AIBlockPreset = *outPreset
	}
	out.Options = decodeJSONMap(outOptsRaw)
	fields[idx] = updated
	if err := s.SyncFieldDependenciesTx(ctx, tx, tableID, fields); err != nil {
		return Field{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Field{}, fmt.Errorf("commit update field tx: %w", err)
	}
	s.formula.InvalidateTable(tableID)
	s.InvalidateTableSchema(tableID)

	if needsPhysicalColTypeMigration {
		wasIndexed := curr.Indexed
		if wasIndexed {
			_, _ = s.ToggleFieldIndex(ctx, nil, tableID, fieldID, false)
		}
		newCol, mErr := s.MigratePhysicalColumnType(ctx, tableID, fieldID, updated.Type)
		if mErr != nil {
			return Field{}, mErr
		}
		out.Type = updated.Type
		out.PhysicalCol = newCol
		if wasIndexed {
			if _, iErr := s.ToggleFieldIndex(ctx, nil, tableID, fieldID, true); iErr == nil {
				out.Indexed = true
			}
		}
	} else if needsPhysicalColAdd {
		col, aErr := s.AddPhysicalColumn(ctx, tableID, out)
		if aErr != nil {
			return Field{}, aErr
		}
		out.PhysicalCol = col
	}

	if tblSchema, sErr := s.GetTableWithSchema(ctx, tableID); sErr == nil {
		if tblSchema.Table.ReadonlyViewEnabled {
			_, _ = s.SyncReadonlyView(ctx, tableID)
		}
		s.publishFieldSchemaChangedEvent(ctx, tblSchema.Table, out, "updated")
	}
	if IsComputedFieldType(out.Type) || IsComputedFieldType(curr.Type) {
		_, _ = s.RecalculateTable(ctx, tableID)
	}
	return out, nil
}

// DeleteField removes a field after running CheckFieldImpact.
// Unless force=true, deletion is rejected with FieldImpactError (wrapping ErrFieldHasDependents)
// whenever any formula/lookup/rollup field or view depends on the field.
func (s *Store) DeleteField(ctx context.Context, tableID, fieldID string, force bool) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}

	impact, err := computeFieldImpact(schema.Fields, schema.Views, fieldID)
	if err != nil {
		return err
	}
	if impact.HasImpact && !force {
		return &FieldImpactError{Impact: impact}
	}

	var wasIndexed bool
	var deletedField Field
	for _, f := range schema.Fields {
		if f.ID == fieldID {
			wasIndexed = f.Indexed
			deletedField = f
			break
		}
	}

	// Drop dynamic expression index first if enabled (outside tx for CONCURRENTLY).
	if wasIndexed {
		_, _ = s.ToggleFieldIndex(ctx, nil, tableID, fieldID, false)
	}

	tag, err := s.pooled.Exec(ctx, `
		DELETE FROM table_fields WHERE id = $1::uuid AND table_id = $2::uuid
	`, fieldID, tableID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: field %s", ErrNotFound, fieldID)
	}
	// Clean up zombie DAG edges referencing the deleted field.
	_, _ = s.pooled.Exec(ctx, `
		DELETE FROM table_field_deps
		WHERE (table_id = $1::uuid AND field_key = $2)
		   OR (depends_on_table_id = $1::uuid AND depends_on_field_key = $2)
	`, tableID, deletedField.FieldKey)
	s.formula.InvalidateTable(tableID)
	s.InvalidateTableSchema(tableID)
	if schema.Table.ReadonlyViewEnabled {
		_, _ = s.SyncReadonlyView(ctx, tableID)
	}
	s.publishFieldSchemaChangedEvent(ctx, schema.Table, deletedField, "deleted")
	return nil
}

func insertFieldTx(ctx context.Context, tx pgx.Tx, tableID string, in AddFieldInput, pos int) (Field, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return Field{}, fmt.Errorf("%w: field name is required", ErrInvalid)
	}
	ft := NormalizeFieldType(in.Type)
	if !IsValidFieldType(ft) {
		return Field{}, fmt.Errorf("%w: unsupported field type %q", ErrInvalid, ft)
	}
	fk := strings.TrimSpace(in.FieldKey)
	if fk == "" {
		fk = generateFieldKey()
	}
	if !IsValidFieldKey(fk) {
		return Field{}, fmt.Errorf("%w: invalid field_key %q", ErrInvalid, fk)
	}

	opts := in.Options
	if opts == nil {
		opts = map[string]any{}
	}
	optsJSON, err := json.Marshal(opts)
	if err != nil {
		return Field{}, err
	}

	var aiPreset *string
	if p := strings.TrimSpace(in.AIBlockPreset); p != "" {
		aiPreset = &p
	}

	var out Field
	var outPreset *string
	var outOptsRaw []byte
	err = tx.QueryRow(ctx, `
		INSERT INTO table_fields (table_id, field_key, name, type, ai_block_preset, options, position, indexed, sensitive)
		VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7, false, $8)
		RETURNING id::text, table_id::text, field_key, name, type, ai_block_preset,
		          options, position, indexed, sensitive, physical_col, sql_expr, created_at, updated_at
	`, tableID, fk, name, ft, aiPreset, optsJSON, pos, in.Sensitive).Scan(
		&out.ID, &out.TableID, &out.FieldKey, &out.Name, &out.Type, &outPreset,
		&outOptsRaw, &out.Position, &out.Indexed, &out.Sensitive, &out.PhysicalCol, &out.SQLExpr, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return Field{}, mapPGError(err)
	}
	if outPreset != nil {
		out.AIBlockPreset = *outPreset
	}
	out.Options = decodeJSONMap(outOptsRaw)
	return out, nil
}

func (s *Store) listFields(ctx context.Context, q querier, tableID string) ([]Field, error) {
	rows, err := q.Query(ctx, `
		SELECT id::text, table_id::text, field_key, name, type, ai_block_preset,
		       options, position, indexed, sensitive, physical_col, sql_expr, created_at, updated_at
		FROM table_fields
		WHERE table_id = $1::uuid
		ORDER BY position ASC, created_at ASC
	`, tableID)
	if err != nil {
		return nil, mapPGError(err)
	}
	return scanFieldRows(rows)
}

func scanFieldRows(rows pgx.Rows) ([]Field, error) {
	defer rows.Close()

	fields := make([]Field, 0)
	for rows.Next() {
		var f Field
		var aiPreset *string
		var rawOpts []byte
		if err := rows.Scan(
			&f.ID, &f.TableID, &f.FieldKey, &f.Name, &f.Type, &aiPreset,
			&rawOpts, &f.Position, &f.Indexed, &f.Sensitive, &f.PhysicalCol, &f.SQLExpr, &f.CreatedAt, &f.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if aiPreset != nil {
			f.AIBlockPreset = *aiPreset
		}
		f.Options = decodeJSONMap(rawOpts)
		fields = append(fields, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return fields, nil
}

// DynamicIndexName deterministically derives a valid PostgreSQL identifier for a field's partial B-Tree index.
func DynamicIndexName(tableID, fieldID string) (string, error) {
	tUUID, err := uuid.Parse(strings.TrimSpace(tableID))
	if err != nil {
		return "", fmt.Errorf("%w: invalid table_id", ErrInvalid)
	}
	fUUID, err := uuid.Parse(strings.TrimSpace(fieldID))
	if err != nil {
		return "", fmt.Errorf("%w: invalid field_id", ErrInvalid)
	}
	tShort := strings.ReplaceAll(tUUID.String(), "-", "")[:12]
	fShort := strings.ReplaceAll(fUUID.String(), "-", "")[:12]
	name := DynamicIndexPrefix + tShort + "_" + fShort
	if err := db.ValidateIdentifier(name); err != nil {
		return "", err
	}
	return name, nil
}

// ToggleFieldIndex creates or drops a dynamic CONCURRENTLY partial B-Tree expression index
// using the Direct DSN pool (never inside a transaction, with SET lock_timeout = '5s').
// Enforces a hard cap of MaxIndexedFieldsPerTable (16) indexed columns per table.
func (s *Store) ToggleFieldIndex(
	ctx context.Context,
	directPool *pgxpool.Pool,
	tableID, fieldID string,
	enable bool,
) (string, error) {
	advisor := NewAutoIndexAdvisor(s, MaxIndexedFieldsPerTable)
	if enable {
		return advisor.EnsureFieldIndex(ctx, directPool, tableID, fieldID)
	}
	return advisor.DropFieldIndex(ctx, directPool, tableID, fieldID)
}

// CleanupInvalidIndexes scans pg_index for invalid (indisvalid = false) zombie dynamic indexes
// left behind by interrupted CONCURRENTLY builds and drops them safely on the Direct DSN pool.
func CleanupInvalidIndexes(ctx context.Context, directPool *pgxpool.Pool) ([]string, error) {
	if directPool == nil {
		return nil, fmt.Errorf("%w: direct pool is nil", ErrInvalid)
	}

	rows, err := directPool.Query(ctx, `
		SELECT c.relname
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE NOT i.indisvalid
		  AND n.nspname = current_schema()
		  AND c.relname LIKE $1
	`, DynamicIndexPrefix+"%")
	if err != nil {
		return nil, mapPGError(err)
	}
	var zombieNames []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return nil, err
		}
		zombieNames = append(zombieNames, name)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	dropped := make([]string, 0, len(zombieNames))
	for _, name := range zombieNames {
		if err := db.ValidateIdentifier(name); err != nil {
			continue
		}
		ddl := fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s`, name)
		if err := execConcurrentDDL(ctx, directPool, ddl); err != nil {
			return dropped, fmt.Errorf("drop invalid index %s: %w", name, err)
		}
		dropped = append(dropped, name)
	}
	return dropped, nil
}

// CleanupInvalidIndexes runs zombie index cleanup using the Store's configured Direct pool.
func (s *Store) CleanupInvalidIndexes(ctx context.Context) ([]string, error) {
	return CleanupInvalidIndexes(ctx, s.directPool(nil))
}

func execConcurrentDDL(ctx context.Context, pool *pgxpool.Pool, ddl string) error {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `SET lock_timeout = '5s'`); err != nil {
		return err
	}
	defer func() {
		_, _ = conn.Exec(context.Background(), `RESET lock_timeout`)
	}()

	_, err = conn.Exec(ctx, ddl)
	return mapPGError(err)
}

func buildIndexExpression(f Field) string {
	return CompileFieldSQLExpr(f).IndexSQL()
}
