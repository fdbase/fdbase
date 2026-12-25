package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// CreateTable creates a table along with its initial fields, default grid view, and table_sequences row.
func (s *Store) CreateTable(ctx context.Context, in CreateTableInput) (TableWithSchema, error) {
	if s.pooled == nil {
		return TableWithSchema{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return TableWithSchema{}, fmt.Errorf("%w: table name is required", ErrInvalid)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return TableWithSchema{}, fmt.Errorf("begin create table tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	orgID, spaceID, err := resolveSpaceAndOrgTx(ctx, tx, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return TableWithSchema{}, err
	}

	slug := strings.TrimSpace(in.Slug)
	if slug == "" {
		slug = generateTableSlug(name)
	}
	if !tableSlugPattern.MatchString(slug) {
		return TableWithSchema{}, fmt.Errorf("%w: invalid table slug %q", ErrInvalid, slug)
	}

	lockFields := in.ApprovalLockFields
	if lockFields == nil {
		lockFields = []string{}
	}

	var tbl Table
	var primaryFieldID, createdBy *string
	err = tx.QueryRow(ctx, `
		INSERT INTO tables (org_id, space_id, slug, name, description, approval_lock_fields, created_by)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, NULLIF($7, '')::uuid)
		RETURNING id::text, org_id::text, space_id::text, slug, name, description,
		          primary_field_id::text, approval_lock_fields,
		          storage_tier, backing_mode, readonly_view_enabled,
		          created_by::text, created_at, updated_at
	`, orgID, spaceID, slug, name, strings.TrimSpace(in.Description), lockFields, validUUIDOrEmpty(in.CreatedBy)).Scan(
		&tbl.ID, &tbl.OrgID, &tbl.SpaceID, &tbl.Slug, &tbl.Name, &tbl.Description,
		&primaryFieldID, &tbl.ApprovalLockFields,
		&tbl.StorageTier, &tbl.BackingMode, &tbl.ReadonlyViewEnabled,
		&createdBy, &tbl.CreatedAt, &tbl.UpdatedAt,
	)
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}
	if primaryFieldID != nil {
		tbl.PrimaryFieldID = *primaryFieldID
	}
	if createdBy != nil {
		tbl.CreatedBy = *createdBy
	}
	if tbl.ApprovalLockFields == nil {
		tbl.ApprovalLockFields = []string{}
	}

	// Initialize concurrent auto_number sequence allocator.
	if _, err := tx.Exec(ctx, `
		INSERT INTO table_sequences (table_id, last_value)
		VALUES ($1::uuid, 0)
		ON CONFLICT (table_id) DO NOTHING
	`, tbl.ID); err != nil {
		return TableWithSchema{}, mapPGError(err)
	}

	// Create default grid view.
	viewName := strings.TrimSpace(in.DefaultViewName)
	if viewName == "" {
		viewName = "Default Grid"
	}
	defaultView, err := insertViewTx(ctx, tx, tbl.ID, viewName, ViewKindGrid, map[string]any{}, 0)
	if err != nil {
		return TableWithSchema{}, err
	}

	// Insert initial fields if provided.
	fields := make([]Field, 0, len(in.Fields))
	for i, fi := range in.Fields {
		pos := i
		if fi.Position != nil {
			pos = *fi.Position
		}
		f, err := insertFieldTx(ctx, tx, tbl.ID, fi, pos)
		if err != nil {
			return TableWithSchema{}, err
		}
		fields = append(fields, f)
	}

	// Validate formula expressions, compile Track A SQL pushdown where eligible, and sync persistent DAG.
	if len(fields) > 0 {
		if _, _, err := s.formula.ValidateAndSortComputedFields(fields); err != nil {
			return TableWithSchema{}, err
		}
		for i := range fields {
			if fields[i].Type == FieldTypeFormula {
				if compiled, cErr := CompileFormulaToSQL(GetFormulaExpression(fields[i]), fields, tbl.StorageTier); cErr == nil {
					fields[i].SQLExpr = compiled.SQL
					if _, uErr := tx.Exec(ctx, `UPDATE table_fields SET sql_expr = $1 WHERE id = $2::uuid`, compiled.SQL, fields[i].ID); uErr != nil {
						return TableWithSchema{}, mapPGError(uErr)
					}
				}
			}
		}
		if err := s.SyncFieldDependenciesTx(ctx, tx, tbl.ID, fields); err != nil {
			return TableWithSchema{}, err
		}
		// Set primary_field_id to the first field.
		tbl.PrimaryFieldID = fields[0].ID
		if _, err := tx.Exec(ctx, `
			UPDATE tables SET primary_field_id = $1::uuid, updated_at = now()
			WHERE id = $2::uuid
		`, tbl.PrimaryFieldID, tbl.ID); err != nil {
			return TableWithSchema{}, mapPGError(err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return TableWithSchema{}, fmt.Errorf("commit create table tx: %w", err)
	}

	out := TableWithSchema{
		Table:  tbl,
		Fields: fields,
		Views:  []View{defaultView},
	}
	if s.schemaCache != nil {
		s.schemaCache.Put(tbl.ID, out)
	}
	return out, nil
}

// ListTables returns tables matching the filter. Always returns a non-nil slice.
func (s *Store) ListTables(ctx context.Context, filter ListTablesFilter) ([]Table, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	b := db.NewBuilder()
	b.WriteString(`
		SELECT t.id::text, t.org_id::text, t.space_id::text, t.slug, t.name, t.description,
		       t.primary_field_id::text, t.approval_lock_fields,
		       t.storage_tier, t.backing_mode, t.readonly_view_enabled,
		       t.created_by::text, t.created_at, t.updated_at
		FROM tables t
	`)
	if strings.TrimSpace(filter.SpaceSlug) != "" {
		b.WriteString(` JOIN spaces sp ON sp.id = t.space_id `)
	}
	b.WriteString(` WHERE 1=1 `)

	if v := strings.TrimSpace(filter.OrgID); v != "" {
		b.WriteString(` AND t.org_id = `)
		b.WriteArg(v)
		b.WriteString(`::uuid `)
	}
	if v := strings.TrimSpace(filter.SpaceID); v != "" {
		b.WriteString(` AND t.space_id = `)
		b.WriteArg(v)
		b.WriteString(`::uuid `)
	}
	if v := strings.TrimSpace(filter.SpaceSlug); v != "" {
		b.WriteString(` AND sp.slug = `)
		b.WriteArg(v)
	}
	if filter.RestrictSpaceAccess || len(filter.AllowedSpaceIDs) > 0 {
		allowed := make([]string, 0, len(filter.AllowedSpaceIDs))
		seenSpace := make(map[string]struct{}, len(filter.AllowedSpaceIDs))
		for _, rawID := range filter.AllowedSpaceIDs {
			spID := strings.TrimSpace(rawID)
			if spID == "" {
				continue
			}
			if _, err := uuid.Parse(spID); err != nil {
				return nil, fmt.Errorf("%w: invalid allowed_space_id %q", ErrInvalid, spID)
			}
			if _, dup := seenSpace[spID]; dup {
				continue
			}
			seenSpace[spID] = struct{}{}
			allowed = append(allowed, spID)
		}
		if len(allowed) == 0 {
			return []Table{}, nil
		}
		b.WriteString(` AND t.space_id = ANY(`)
		b.WriteArg(allowed)
		b.WriteString(`::uuid[]) `)
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = DefaultListTablesLimit
	}
	if limit > MaxListTablesLimit {
		limit = MaxListTablesLimit
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}
	b.WriteString(` ORDER BY t.created_at ASC LIMIT `)
	b.WriteArg(limit)
	b.WriteString(` OFFSET `)
	b.WriteArg(offset)

	q, args := b.Build()
	rows, err := s.pooled.Query(ctx, q, args...)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Table, 0)
	for rows.Next() {
		tbl, err := scanTable(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, tbl)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// GetTableWithSchema loads a table together with its ordered fields and views.
// Hot reads are served from the in-process LRU cache (0 DB RTT); cold misses pipeline all
// 3 metadata queries into a single pgx.Batch RTT.
func (s *Store) GetTableWithSchema(ctx context.Context, tableID string) (TableWithSchema, error) {
	trimmedID := strings.TrimSpace(tableID)
	if _, err := uuid.Parse(trimmedID); err != nil {
		return TableWithSchema{}, fmt.Errorf("%w: invalid table_id", ErrInvalid)
	}
	if s.schemaCache != nil {
		if cached, ok := s.schemaCache.Get(trimmedID); ok {
			return cached, nil
		}
	}
	if s.pooled == nil {
		return TableWithSchema{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	var batch pgx.Batch
	batch.Queue(`
		SELECT id::text, org_id::text, space_id::text, slug, name, description,
		       primary_field_id::text, approval_lock_fields,
		       storage_tier, backing_mode, readonly_view_enabled,
		       created_by::text, created_at, updated_at
		FROM tables
		WHERE id = $1::uuid
	`, trimmedID)
	batch.Queue(`
		SELECT id::text, table_id::text, field_key, name, type, ai_block_preset,
		       options, position, indexed, sensitive, physical_col, sql_expr, created_at, updated_at
		FROM table_fields
		WHERE table_id = $1::uuid
		ORDER BY position ASC, created_at ASC
	`, trimmedID)
	batch.Queue(`
		SELECT id::text, table_id::text, name, kind, config, position, created_at, updated_at
		FROM table_views
		WHERE table_id = $1::uuid
		ORDER BY position ASC, created_at ASC
	`, trimmedID)

	br := s.pooled.SendBatch(ctx, &batch)
	defer br.Close()

	tbl, err := scanTable(br.QueryRow())
	if errors.Is(err, pgx.ErrNoRows) {
		return TableWithSchema{}, fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}

	fieldRows, err := br.Query()
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}
	fields, err := scanFieldRows(fieldRows)
	if err != nil {
		return TableWithSchema{}, err
	}

	viewRows, err := br.Query()
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}
	views, err := scanViewRows(viewRows)
	if err != nil {
		return TableWithSchema{}, err
	}

	if err := br.Close(); err != nil {
		return TableWithSchema{}, mapPGError(err)
	}

	out := TableWithSchema{
		Table:  tbl,
		Fields: fields,
		Views:  views,
	}
	if s.schemaCache != nil {
		s.schemaCache.Put(trimmedID, out)
	}
	return out, nil
}

// GetTableBySlug loads a table and schema by space_id/slug and table slug.
func (s *Store) GetTableBySlug(ctx context.Context, spaceIDOrSlug, tableSlug string) (TableWithSchema, error) {
	if s.pooled == nil {
		return TableWithSchema{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	var tableID string
	var err error
	if _, parseErr := uuid.Parse(strings.TrimSpace(spaceIDOrSlug)); parseErr == nil {
		err = s.pooled.QueryRow(ctx, `
			SELECT id::text FROM tables WHERE space_id = $1::uuid AND slug = $2 LIMIT 1
		`, spaceIDOrSlug, strings.TrimSpace(tableSlug)).Scan(&tableID)
	} else {
		err = s.pooled.QueryRow(ctx, `
			SELECT t.id::text
			FROM tables t
			JOIN spaces sp ON sp.id = t.space_id
			WHERE sp.slug = $1 AND t.slug = $2
			LIMIT 1
		`, strings.TrimSpace(spaceIDOrSlug), strings.TrimSpace(tableSlug)).Scan(&tableID)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return TableWithSchema{}, fmt.Errorf("%w: table %s", ErrNotFound, tableSlug)
	}
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}
	return s.GetTableWithSchema(ctx, tableID)
}

// UpdateTable updates mutable table metadata (name, description, primary_field_id, approval_lock_fields).
func (s *Store) UpdateTable(ctx context.Context, tableID string, in UpdateTableInput) (Table, error) {
	if s.pooled == nil {
		return Table{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return Table{}, err
	}
	curr := schema.Table
	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if n == "" {
			return Table{}, fmt.Errorf("%w: table name cannot be empty", ErrInvalid)
		}
		curr.Name = n
	}
	if in.Description != nil {
		curr.Description = strings.TrimSpace(*in.Description)
	}
	if in.PrimaryFieldID != nil {
		pfID := strings.TrimSpace(*in.PrimaryFieldID)
		if pfID != "" {
			found := false
			for _, f := range schema.Fields {
				if f.ID == pfID {
					found = true
					break
				}
			}
			if !found {
				return Table{}, fmt.Errorf("%w: primary_field_id %s not found on table", ErrInvalid, pfID)
			}
		}
		curr.PrimaryFieldID = pfID
	}
	if in.ApprovalLockFields != nil {
		curr.ApprovalLockFields = in.ApprovalLockFields
	}
	if in.BackingMode != nil {
		bm := strings.TrimSpace(*in.BackingMode)
		if bm != BackingModeNativeTable && bm != BackingModeExternalProjection {
			return Table{}, fmt.Errorf("%w: invalid backing_mode %q", ErrInvalid, bm)
		}
		curr.BackingMode = bm
	}
	readonlyChanged := false
	if in.ReadonlyViewEnabled != nil && *in.ReadonlyViewEnabled != curr.ReadonlyViewEnabled {
		curr.ReadonlyViewEnabled = *in.ReadonlyViewEnabled
		readonlyChanged = true
	}

	tbl, err := scanTable(s.pooled.QueryRow(ctx, `
		UPDATE tables
		SET name = $1, description = $2, primary_field_id = NULLIF($3, '')::uuid,
		    approval_lock_fields = $4, backing_mode = $5, readonly_view_enabled = $6, updated_at = now()
		WHERE id = $7::uuid
		RETURNING id::text, org_id::text, space_id::text, slug, name, description,
		          primary_field_id::text, approval_lock_fields,
		          storage_tier, backing_mode, readonly_view_enabled,
		          created_by::text, created_at, updated_at
	`, curr.Name, curr.Description, curr.PrimaryFieldID, curr.ApprovalLockFields, curr.BackingMode, curr.ReadonlyViewEnabled, curr.ID))
	if err != nil {
		return Table{}, mapPGError(err)
	}
	s.InvalidateTableSchema(curr.ID)
	if readonlyChanged {
		_, _ = s.SyncReadonlyView(ctx, curr.ID)
	}
	return tbl, nil
}

// DeleteTable permanently deletes a table and cascades fields, views, records, revisions, links, and sequences.
func (s *Store) DeleteTable(ctx context.Context, tableID string) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, schemaErr := s.GetTableWithSchema(ctx, tableID)
	tag, err := s.pooled.Exec(ctx, `DELETE FROM tables WHERE id = $1::uuid`, tableID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
	if s.seqAlloc != nil {
		s.seqAlloc.Evict(tableID)
	}
	if schemaErr == nil {
		if schema.Table.ReadonlyViewEnabled {
			_ = s.dropReadonlyViewForTable(ctx, schema.Table)
		}
		if schema.Table.StorageTier == StorageTierPhysical {
			_ = s.dropPhysicalTable(ctx, schema.Table.ID)
		}
	}
	s.InvalidateTableSchema(tableID)
	return nil
}

// CreateView creates an additional view (grid | kanban | calendar | form) on a table.
func (s *Store) CreateView(ctx context.Context, tableID, name, kind string, config map[string]any) (View, error) {
	if s.pooled == nil {
		return View{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if !IsValidViewKind(kind) {
		return View{}, fmt.Errorf("%w: unsupported view kind %q", ErrInvalid, kind)
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return View{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var nextPos int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(MAX(position) + 1, 0) FROM table_views WHERE table_id = $1::uuid`, tableID).Scan(&nextPos); err != nil {
		return View{}, mapPGError(err)
	}
	v, err := insertViewTx(ctx, tx, tableID, name, kind, config, nextPos)
	if err != nil {
		return View{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return View{}, err
	}
	s.InvalidateTableSchema(tableID)
	return v, nil
}

// UpdateView updates a saved view's name, kind, config, or position.
func (s *Store) UpdateView(ctx context.Context, tableID, viewID string, in UpdateViewInput) (View, error) {
	if s.pooled == nil {
		return View{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(viewID)); err != nil {
		return View{}, fmt.Errorf("%w: invalid view_id", ErrInvalid)
	}

	var curr View
	var rawCfg []byte
	err := s.pooled.QueryRow(ctx, `
		SELECT id::text, table_id::text, name, kind, config, position, created_at, updated_at
		FROM table_views
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, viewID, tableID).Scan(
		&curr.ID, &curr.TableID, &curr.Name, &curr.Kind, &rawCfg, &curr.Position, &curr.CreatedAt, &curr.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return View{}, fmt.Errorf("%w: view %s", ErrNotFound, viewID)
	}
	if err != nil {
		return View{}, mapPGError(err)
	}
	curr.Config = decodeJSONMap(rawCfg)

	if in.Name != nil {
		n := strings.TrimSpace(*in.Name)
		if n == "" {
			return View{}, fmt.Errorf("%w: view name cannot be empty", ErrInvalid)
		}
		curr.Name = n
	}
	if in.Kind != nil {
		k := strings.ToLower(strings.TrimSpace(*in.Kind))
		if !IsValidViewKind(k) {
			return View{}, fmt.Errorf("%w: unsupported view kind %q", ErrInvalid, k)
		}
		curr.Kind = k
	}
	if in.Config != nil {
		curr.Config = in.Config
	}
	if in.Position != nil {
		curr.Position = *in.Position
	}

	cfgJSON, err := json.Marshal(curr.Config)
	if err != nil {
		return View{}, err
	}

	var out View
	var outCfg []byte
	err = s.pooled.QueryRow(ctx, `
		UPDATE table_views
		SET name = $1, kind = $2, config = $3::jsonb, position = $4, updated_at = now()
		WHERE id = $5::uuid AND table_id = $6::uuid
		RETURNING id::text, table_id::text, name, kind, config, position, created_at, updated_at
	`, curr.Name, curr.Kind, cfgJSON, curr.Position, viewID, tableID).Scan(
		&out.ID, &out.TableID, &out.Name, &out.Kind, &outCfg, &out.Position, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return View{}, mapPGError(err)
	}
	out.Config = decodeJSONMap(outCfg)
	s.InvalidateTableSchema(tableID)
	return out, nil
}

// DeleteView deletes a saved view while protecting the last remaining view on the table.
func (s *Store) DeleteView(ctx context.Context, tableID, viewID string) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(viewID)); err != nil {
		return fmt.Errorf("%w: invalid view_id", ErrInvalid)
	}
	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var count int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_views WHERE table_id = $1::uuid`, tableID).Scan(&count); err != nil {
		return mapPGError(err)
	}
	if count <= 1 {
		return fmt.Errorf("%w: cannot delete the last remaining view on a table", ErrInvalid)
	}

	tag, err := tx.Exec(ctx, `DELETE FROM table_views WHERE id = $1::uuid AND table_id = $2::uuid`, viewID, tableID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: view %s", ErrNotFound, viewID)
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.InvalidateTableSchema(tableID)
	return nil
}

func insertViewTx(ctx context.Context, tx pgx.Tx, tableID, name, kind string, cfg map[string]any, pos int) (View, error) {
	if cfg == nil {
		cfg = map[string]any{}
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return View{}, err
	}
	var v View
	var rawCfg []byte
	err = tx.QueryRow(ctx, `
		INSERT INTO table_views (table_id, name, kind, config, position)
		VALUES ($1::uuid, $2, $3, $4::jsonb, $5)
		RETURNING id::text, table_id::text, name, kind, config, position, created_at, updated_at
	`, tableID, strings.TrimSpace(name), kind, cfgJSON, pos).Scan(
		&v.ID, &v.TableID, &v.Name, &v.Kind, &rawCfg, &v.Position, &v.CreatedAt, &v.UpdatedAt,
	)
	if err != nil {
		return View{}, mapPGError(err)
	}
	v.Config = decodeJSONMap(rawCfg)
	return v, nil
}

func (s *Store) listViews(ctx context.Context, q querier, tableID string) ([]View, error) {
	rows, err := q.Query(ctx, `
		SELECT id::text, table_id::text, name, kind, config, position, created_at, updated_at
		FROM table_views
		WHERE table_id = $1::uuid
		ORDER BY position ASC, created_at ASC
	`, tableID)
	if err != nil {
		return nil, mapPGError(err)
	}
	return scanViewRows(rows)
}

func scanViewRows(rows pgx.Rows) ([]View, error) {
	defer rows.Close()

	views := make([]View, 0)
	for rows.Next() {
		var v View
		var rawCfg []byte
		if err := rows.Scan(
			&v.ID, &v.TableID, &v.Name, &v.Kind, &rawCfg, &v.Position, &v.CreatedAt, &v.UpdatedAt,
		); err != nil {
			return nil, err
		}
		v.Config = decodeJSONMap(rawCfg)
		views = append(views, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return views, nil
}
