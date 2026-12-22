package tables

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// StoreOption configures optional Store collaborators.
type StoreOption func(*Store)

// WithDirectPool injects a dedicated Direct DSN pool for CONCURRENTLY index DDL and maintenance.
func WithDirectPool(direct *pgxpool.Pool) StoreOption {
	return func(s *Store) {
		if direct != nil {
			s.direct = direct
		}
	}
}

// WithFXProvider injects a custom FXRateProvider for formula FX() calculations.
func WithFXProvider(fx FXRateProvider) StoreOption {
	return func(s *Store) {
		if fx != nil {
			s.formula = NewFormulaEngine(fx)
		}
	}
}

// WithEventBus attaches an optional CloudEvents bus for broadcasting table mutations.
func WithEventBus(bus drivers.EventBus) StoreOption {
	return func(s *Store) {
		s.bus = bus
	}
}

// Store implements the 7-table PG17 multi-dimensional table engine with Pooled + Direct dual-pool support.
type Store struct {
	pooled  *pgxpool.Pool
	direct  *pgxpool.Pool
	formula *FormulaEngine
	bus     drivers.EventBus
}

// NewStore initializes a Store using pool for both transactional queries and direct DDL fallback.
func NewStore(pooled *pgxpool.Pool, opts ...StoreOption) *Store {
	s := &Store{
		pooled:  pooled,
		direct:  pooled,
		formula: NewFormulaEngine(DefaultFXProvider()),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.direct == nil {
		s.direct = s.pooled
	}
	return s
}

// NewStoreWithPools initializes a Store with explicit Pooled and Direct PG17 pools.
func NewStoreWithPools(pooled, direct *pgxpool.Pool, opts ...StoreOption) *Store {
	if direct == nil {
		direct = pooled
	}
	allOpts := append([]StoreOption{WithDirectPool(direct)}, opts...)
	return NewStore(pooled, allOpts...)
}

// Formula returns the sandboxed FormulaEngine used by this Store.
func (s *Store) Formula() *FormulaEngine {
	return s.formula
}

// Pool returns the underlying pooled PG17 connection pool.
func (s *Store) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pooled
}

func (s *Store) directPool(override *pgxpool.Pool) *pgxpool.Pool {
	if override != nil {
		return override
	}
	if s.direct != nil {
		return s.direct
	}
	return s.pooled
}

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
		          primary_field_id::text, approval_lock_fields, created_by::text, created_at, updated_at
	`, orgID, spaceID, slug, name, strings.TrimSpace(in.Description), lockFields, validUUIDOrEmpty(in.CreatedBy)).Scan(
		&tbl.ID, &tbl.OrgID, &tbl.SpaceID, &tbl.Slug, &tbl.Name, &tbl.Description,
		&primaryFieldID, &tbl.ApprovalLockFields, &createdBy, &tbl.CreatedAt, &tbl.UpdatedAt,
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

	// Validate formula expressions and detect cycles across initial fields.
	if len(fields) > 0 {
		if _, _, err := s.formula.ValidateAndSortComputedFields(fields); err != nil {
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

	return TableWithSchema{
		Table:  tbl,
		Fields: fields,
		Views:  []View{defaultView},
	}, nil
}

// ListTables returns tables matching the filter. Always returns a non-nil slice.
func (s *Store) ListTables(ctx context.Context, filter ListTablesFilter) ([]Table, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	b := db.NewBuilder()
	b.WriteString(`
		SELECT t.id::text, t.org_id::text, t.space_id::text, t.slug, t.name, t.description,
		       t.primary_field_id::text, t.approval_lock_fields, t.created_by::text, t.created_at, t.updated_at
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
	b.WriteString(` ORDER BY t.created_at ASC `)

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
func (s *Store) GetTableWithSchema(ctx context.Context, tableID string) (TableWithSchema, error) {
	if s.pooled == nil {
		return TableWithSchema{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(tableID)); err != nil {
		return TableWithSchema{}, fmt.Errorf("%w: invalid table_id", ErrInvalid)
	}

	tbl, err := scanTable(s.pooled.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, slug, name, description,
		       primary_field_id::text, approval_lock_fields, created_by::text, created_at, updated_at
		FROM tables
		WHERE id = $1::uuid
	`, tableID))
	if errors.Is(err, pgx.ErrNoRows) {
		return TableWithSchema{}, fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
	if err != nil {
		return TableWithSchema{}, mapPGError(err)
	}

	fields, err := s.listFields(ctx, s.pooled, tbl.ID)
	if err != nil {
		return TableWithSchema{}, err
	}
	views, err := s.listViews(ctx, s.pooled, tbl.ID)
	if err != nil {
		return TableWithSchema{}, err
	}

	return TableWithSchema{
		Table:  tbl,
		Fields: fields,
		Views:  views,
	}, nil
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

// DeleteTable permanently deletes a table and cascades fields, views, records, revisions, links, and sequences.
func (s *Store) DeleteTable(ctx context.Context, tableID string) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	tag, err := s.pooled.Exec(ctx, `DELETE FROM tables WHERE id = $1::uuid`, tableID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: table %s", ErrNotFound, tableID)
	}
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
	return v, nil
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

	// Verify table exists and lock existing fields for consistent cycle validation.
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM tables WHERE id = $1::uuid)`, tableID).Scan(&exists); err != nil {
		return Field{}, mapPGError(err)
	}
	if !exists {
		return Field{}, fmt.Errorf("%w: table %s", ErrNotFound, tableID)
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

	if err := tx.Commit(ctx); err != nil {
		return Field{}, fmt.Errorf("commit add field tx: %w", err)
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
		nt := strings.TrimSpace(*in.Type)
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
		updated.Options = in.Options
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

	optsJSON, err := json.Marshal(updated.Options)
	if err != nil {
		return Field{}, err
	}
	var aiPreset *string
	if updated.AIBlockPreset != "" {
		p := updated.AIBlockPreset
		aiPreset = &p
	}

	var out Field
	var outPreset *string
	var outOptsRaw []byte
	err = tx.QueryRow(ctx, `
		UPDATE table_fields
		SET name = $1, type = $2, ai_block_preset = $3, options = $4::jsonb,
		    position = $5, sensitive = $6, updated_at = now()
		WHERE id = $7::uuid AND table_id = $8::uuid
		RETURNING id::text, table_id::text, field_key, name, type, ai_block_preset,
		          options, position, indexed, sensitive, created_at, updated_at
	`, updated.Name, updated.Type, aiPreset, optsJSON, updated.Position, updated.Sensitive, fieldID, tableID).Scan(
		&out.ID, &out.TableID, &out.FieldKey, &out.Name, &out.Type, &outPreset,
		&outOptsRaw, &out.Position, &out.Indexed, &out.Sensitive, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return Field{}, mapPGError(err)
	}
	if outPreset != nil {
		out.AIBlockPreset = *outPreset
	}
	out.Options = decodeJSONMap(outOptsRaw)

	if err := tx.Commit(ctx); err != nil {
		return Field{}, fmt.Errorf("commit update field tx: %w", err)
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
	for _, f := range schema.Fields {
		if f.ID == fieldID {
			wasIndexed = f.Indexed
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
	return nil
}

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

		sources := in.CellSources
		if sources == nil {
			sources = map[string]CellSource{}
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
		mergedSources[k] = v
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

	return tx.Commit(ctx)
}

// QueryRecords executes paginated server-side filtering and sorting over table_records.data and computed,
// and strictly strips sensitive fields on the server side when CanViewSensitive is false.
func (s *Store) QueryRecords(ctx context.Context, tableID string, in QueryRecordsInput) (QueryRecordsResult, error) {
	if s.pooled == nil {
		return QueryRecordsResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return QueryRecordsResult{}, err
	}

	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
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

	whereB := db.NewBuilder()
	whereB.WriteString(` WHERE table_id = `)
	whereB.WriteArg(schema.Table.ID)
	whereB.WriteString(`::uuid `)
	if !in.IncludeDeleted {
		whereB.WriteString(` AND deleted_at IS NULL `)
	}

	if cur := strings.TrimSpace(in.Cursor); cur != "" {
		curNum, err := strconv.ParseInt(cur, 10, 64)
		if err != nil || curNum < 0 {
			return QueryRecordsResult{}, fmt.Errorf("%w: invalid cursor %q", ErrInvalid, cur)
		}
		whereB.WriteString(` AND auto_number < `)
		whereB.WriteArg(curNum)
		whereB.WriteString(` `)
	}

	for _, flt := range in.Filters {
		if err := appendFilterSQL(whereB, flt, fieldByKey, in.CanViewSensitive); err != nil {
			return QueryRecordsResult{}, err
		}
	}

	whereSQL, whereArgs := whereB.Build()

	var total int64
	if err := s.pooled.QueryRow(ctx, `SELECT COUNT(*) FROM table_records `+whereSQL, whereArgs...).Scan(&total); err != nil {
		return QueryRecordsResult{}, mapPGError(err)
	}

	orderParts := make([]string, 0, len(in.Sorts)+1)
	for _, srt := range in.Sorts {
		clause, err := buildSortClause(srt, fieldByKey, in.CanViewSensitive)
		if err != nil {
			return QueryRecordsResult{}, err
		}
		orderParts = append(orderParts, clause)
	}
	if len(orderParts) == 0 {
		orderParts = append(orderParts, `auto_number DESC`)
	} else {
		orderParts = append(orderParts, `auto_number DESC`)
	}

	// Build final paginated query reusing whereArgs.
	dataArgs := make([]any, len(whereArgs)+2)
	copy(dataArgs, whereArgs)
	dataArgs[len(whereArgs)] = limit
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
	`, whereSQL, strings.Join(orderParts, ", "), len(whereArgs)+1, len(whereArgs)+2)

	rows, err := s.pooled.Query(ctx, querySQL, dataArgs...)
	if err != nil {
		return QueryRecordsResult{}, mapPGError(err)
	}
	defer rows.Close()

	items := make([]Record, 0)
	for rows.Next() {
		rec, err := scanRecord(rows)
		if err != nil {
			return QueryRecordsResult{}, err
		}
		items = append(items, rec)
	}
	if err := rows.Err(); err != nil {
		return QueryRecordsResult{}, err
	}

	// Strict server-side column-level sensitive stripping.
	items = StripSensitive(schema.Fields, items, in.CanViewSensitive)

	nextCursor := ""
	if len(items) == limit && int64(offset+len(items)) < total {
		nextCursor = strconv.FormatInt(items[len(items)-1].AutoNumber, 10)
	}

	return QueryRecordsResult{
		Items:      items,
		Total:      total,
		Fields:     schema.Fields,
		NextCursor: nextCursor,
	}, nil
}

// ListRevisions returns revisions for a table (when recordID is empty) or a specific record, ordered newest-first.
func (s *Store) ListRevisions(ctx context.Context, tableID, recordID string, limit int) ([]RecordRevision, error) {
	if s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	recordID = strings.TrimSpace(recordID)
	var (
		rows pgx.Rows
		err  error
	)
	if recordID == "" {
		rows, err = s.pooled.Query(ctx, `
			SELECT id, table_id::text, record_id::text, batch_id::text, run_id::text,
			       data_version, before_diff, after_diff, actor_type, actor_id, created_at
			FROM table_record_revisions
			WHERE table_id = $1::uuid
			ORDER BY id DESC
			LIMIT $2
		`, tableID, limit)
	} else {
		rows, err = s.pooled.Query(ctx, `
			SELECT id, table_id::text, record_id::text, batch_id::text, run_id::text,
			       data_version, before_diff, after_diff, actor_type, actor_id, created_at
			FROM table_record_revisions
			WHERE table_id = $1::uuid AND record_id = $2::uuid
			ORDER BY id DESC
			LIMIT $3
		`, tableID, recordID, limit)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]RecordRevision, 0)
	for rows.Next() {
		var rev RecordRevision
		var batchID, runID *string
		var beforeRaw, afterRaw []byte
		if err := rows.Scan(
			&rev.ID, &rev.TableID, &rev.RecordID, &batchID, &runID,
			&rev.DataVersion, &beforeRaw, &afterRaw, &rev.ActorType, &rev.ActorID, &rev.CreatedAt,
		); err != nil {
			return nil, err
		}
		if batchID != nil {
			rev.BatchID = *batchID
		}
		if runID != nil {
			rev.RunID = *runID
		}
		rev.BeforeDiff = decodeJSONMap(beforeRaw)
		rev.AfterDiff = decodeJSONMap(afterRaw)
		out = append(out, rev)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// StripSensitive strictly removes all keys belonging to sensitive=true fields from each record's
// data, computed, and cell_sources maps on the server side when canViewSensitive is false.
func StripSensitive(fields []Field, records []Record, canViewSensitive bool) []Record {
	if records == nil {
		return []Record{}
	}
	if canViewSensitive {
		return records
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return records
	}
	out := make([]Record, len(records))
	for i := range records {
		rec := records[i]
		rec.Data = stripMapKeys(rec.Data, sensitiveKeys)
		rec.Computed = stripMapKeys(rec.Computed, sensitiveKeys)
		rec.CellSources = stripCellSourceKeys(rec.CellSources, sensitiveKeys)
		out[i] = rec
	}
	return out
}

// StripSensitiveRecord removes sensitive=true field keys from a single record in place.
func StripSensitiveRecord(fields []Field, rec *Record, canViewSensitive bool) {
	if rec == nil || canViewSensitive {
		return
	}
	sensitiveKeys := collectSensitiveKeys(fields)
	if len(sensitiveKeys) == 0 {
		return
	}
	rec.Data = stripMapKeys(rec.Data, sensitiveKeys)
	rec.Computed = stripMapKeys(rec.Computed, sensitiveKeys)
	rec.CellSources = stripCellSourceKeys(rec.CellSources, sensitiveKeys)
}

func collectSensitiveKeys(fields []Field) map[string]struct{} {
	keys := make(map[string]struct{})
	for _, f := range fields {
		if f.Sensitive {
			keys[f.FieldKey] = struct{}{}
			if f.Name != "" {
				keys[f.Name] = struct{}{}
			}
		}
	}
	return keys
}

func stripMapKeys(src map[string]any, forbidden map[string]struct{}) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		if _, blocked := forbidden[k]; blocked {
			continue
		}
		dst[k] = v
	}
	return dst
}

func stripCellSourceKeys(src map[string]CellSource, forbidden map[string]struct{}) map[string]CellSource {
	dst := make(map[string]CellSource, len(src))
	for k, v := range src {
		if _, blocked := forbidden[k]; blocked {
			continue
		}
		dst[k] = v
	}
	return dst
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

// ToggleFieldIndex creates or drops a dynamic CONCURRENTLY partial B-Tree expression index on table_records
// using the Direct DSN pool (never inside a transaction, with SET lock_timeout = '5s').
// Enforces a hard cap of MaxIndexedFieldsPerTable (6) indexed columns per table.
func (s *Store) ToggleFieldIndex(
	ctx context.Context,
	directPool *pgxpool.Pool,
	tableID, fieldID string,
	enable bool,
) (string, error) {
	if s.pooled == nil {
		return "", fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	ddlPool := s.directPool(directPool)
	if ddlPool == nil {
		return "", fmt.Errorf("%w: direct pool is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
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

	idxName, err := DynamicIndexName(schema.Table.ID, target.ID)
	if err != nil {
		return "", err
	}

	if enable {
		if !target.Indexed && indexedCount >= MaxIndexedFieldsPerTable {
			return "", fmt.Errorf("%w: table %s already has %d indexed fields", ErrIndexLimitExceeded, schema.Table.ID, indexedCount)
		}
		exprSQL := buildIndexExpression(*target)
		ddl := fmt.Sprintf(
			`CREATE INDEX CONCURRENTLY IF NOT EXISTS %s ON table_records (%s) WHERE table_id = '%s'::uuid AND deleted_at IS NULL`,
			idxName,
			exprSQL,
			schema.Table.ID,
		)
		if err := execConcurrentDDL(ctx, ddlPool, ddl); err != nil {
			return "", fmt.Errorf("create concurrent index %s: %w", idxName, err)
		}
		if _, err := s.pooled.Exec(ctx, `
			UPDATE table_fields SET indexed = true, updated_at = now()
			WHERE id = $1::uuid AND table_id = $2::uuid
		`, target.ID, schema.Table.ID); err != nil {
			return "", mapPGError(err)
		}
		return idxName, nil
	}

	ddl := fmt.Sprintf(`DROP INDEX CONCURRENTLY IF EXISTS %s`, idxName)
	if err := execConcurrentDDL(ctx, ddlPool, ddl); err != nil {
		return "", fmt.Errorf("drop concurrent index %s: %w", idxName, err)
	}
	if _, err := s.pooled.Exec(ctx, `
		UPDATE table_fields SET indexed = false, updated_at = now()
		WHERE id = $1::uuid AND table_id = $2::uuid
	`, target.ID, schema.Table.ID); err != nil {
		return "", mapPGError(err)
	}
	return idxName, nil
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
	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	// FieldKey is strictly validated against ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$.
	jsonAccess := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent, FieldTypeAutoNumber:
		return fmt.Sprintf("(fdbase_jsonb_num(%s))", jsonAccess)
	case FieldTypeDate:
		return fmt.Sprintf("(fdbase_jsonb_iso_utc(%s)) COLLATE \"C\"", jsonAccess)
	case FieldTypeFormula, FieldTypeRollup:
		if f.Options != nil {
			if rt, ok := f.Options["return_type"].(string); ok {
				switch rt {
				case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
					return fmt.Sprintf("(fdbase_jsonb_num(%s))", jsonAccess)
				case FieldTypeDate:
					return fmt.Sprintf("(fdbase_jsonb_iso_utc(%s)) COLLATE \"C\"", jsonAccess)
				}
			}
		}
		return fmt.Sprintf("(fdbase_jsonb_num(%s))", jsonAccess)
	default:
		return fmt.Sprintf("(fdbase_jsonb_text(%s))", jsonAccess)
	}
}

// --- Filter & Sort SQL Builders (strictly whitelisted against table schema) ---

func appendFilterSQL(b *db.Builder, flt QueryFilter, fieldByKey map[string]Field, canViewSensitive bool) error {
	key := strings.TrimSpace(flt.Field)
	op := strings.ToLower(strings.TrimSpace(flt.Op))
	if key == "" {
		return fmt.Errorf("%w: filter field is required", ErrInvalid)
	}

	// Support system column auto_number directly.
	if key == "auto_number" {
		num, ok := toFloat64(flt.Value)
		if !ok && op != "is_empty" && op != "not_empty" {
			return fmt.Errorf("%w: auto_number filter requires numeric value", ErrInvalid)
		}
		switch op {
		case "eq", "=":
			b.WriteString(` AND auto_number = `).WriteArg(int64(num))
		case "neq", "!=":
			b.WriteString(` AND auto_number <> `).WriteArg(int64(num))
		case "gt", ">":
			b.WriteString(` AND auto_number > `).WriteArg(int64(num))
		case "gte", ">=":
			b.WriteString(` AND auto_number >= `).WriteArg(int64(num))
		case "lt", "<":
			b.WriteString(` AND auto_number < `).WriteArg(int64(num))
		case "lte", "<=":
			b.WriteString(` AND auto_number <= `).WriteArg(int64(num))
		default:
			return fmt.Errorf("%w: unsupported operator %q for auto_number", ErrInvalid, flt.Op)
		}
		return nil
	}

	f, ok := fieldByKey[key]
	if !ok {
		return fmt.Errorf("%w: unknown filter field %q", ErrInvalid, key)
	}
	if !IsValidFieldKey(f.FieldKey) {
		return fmt.Errorf("%w: invalid field_key %q", ErrInvalid, f.FieldKey)
	}
	if f.Sensitive && !canViewSensitive {
		return fmt.Errorf("%w: cannot filter on sensitive field %q", ErrForbidden, f.FieldKey)
	}

	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	jsonExpr := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)

	switch op {
	case "is_empty":
		b.WriteString(fmt.Sprintf(` AND (%s IS NULL OR %s = 'null'::jsonb OR fdbase_jsonb_text(%s) = '') `, jsonExpr, jsonExpr, jsonExpr))
		return nil
	case "not_empty":
		b.WriteString(fmt.Sprintf(` AND (%s IS NOT NULL AND %s <> 'null'::jsonb AND COALESCE(fdbase_jsonb_text(%s), 'x') <> '') `, jsonExpr, jsonExpr, jsonExpr))
		return nil
	}

	isNumeric := isNumericFilterField(f, flt.Value)
	isDate := f.Type == FieldTypeDate

	if isNumeric {
		num, ok := toFloat64(flt.Value)
		if !ok {
			return fmt.Errorf("%w: numeric value required for field %q", ErrInvalid, f.FieldKey)
		}
		numExpr := fmt.Sprintf("fdbase_jsonb_num(%s)", jsonExpr)
		if f.Type == FieldTypeCurrency {
			numExpr = fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", jsonExpr, jsonExpr)
		}
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(" AND %s %s ", numExpr, sqlOp)).WriteArg(num).WriteString(" ")
		return nil
	}

	if isDate {
		dateStr := strings.TrimSpace(toStringVal(flt.Value))
		dateExpr := fmt.Sprintf("fdbase_jsonb_iso_utc(%s)", jsonExpr)
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(" AND %s %s ", dateExpr, sqlOp)).WriteArg(dateStr).WriteString(" ")
		return nil
	}

	textExpr := fmt.Sprintf("fdbase_jsonb_text(%s)", jsonExpr)
	valStr := toStringVal(flt.Value)
	switch op {
	case "eq", "=":
		b.WriteString(fmt.Sprintf(" AND %s = ", textExpr)).WriteArg(valStr).WriteString(" ")
	case "neq", "!=":
		b.WriteString(fmt.Sprintf(" AND %s <> ", textExpr)).WriteArg(valStr).WriteString(" ")
	case "contains":
		b.WriteString(fmt.Sprintf(" AND %s ILIKE ", textExpr)).WriteArg("%" + escapeLike(valStr) + "%").WriteString(" ")
	case "gt", ">", "gte", ">=", "lt", "<", "lte", "<=":
		sqlOp, _ := mapComparisonOp(op)
		b.WriteString(fmt.Sprintf(" AND %s %s ", textExpr, sqlOp)).WriteArg(valStr).WriteString(" ")
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, flt.Op)
	}
	return nil
}

func buildSortClause(srt QuerySort, fieldByKey map[string]Field, canViewSensitive bool) (string, error) {
	key := strings.TrimSpace(srt.Field)
	dir := "ASC"
	if srt.Desc {
		dir = "DESC"
	}

	switch key {
	case "auto_number":
		return "auto_number " + dir, nil
	case "created_at":
		return "created_at " + dir, nil
	case "updated_at":
		return "updated_at " + dir, nil
	}

	f, ok := fieldByKey[key]
	if !ok {
		return "", fmt.Errorf("%w: unknown sort field %q", ErrInvalid, key)
	}
	if !IsValidFieldKey(f.FieldKey) {
		return "", fmt.Errorf("%w: invalid field_key %q", ErrInvalid, f.FieldKey)
	}
	if f.Sensitive && !canViewSensitive {
		return "", fmt.Errorf("%w: cannot sort on sensitive field %q", ErrForbidden, f.FieldKey)
	}

	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	jsonExpr := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)

	switch f.Type {
	case FieldTypeNumber, FieldTypePercent, FieldTypeAutoNumber:
		return fmt.Sprintf("fdbase_jsonb_num(%s) %s NULLS LAST", jsonExpr, dir), nil
	case FieldTypeCurrency:
		return fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount')) %s NULLS LAST", jsonExpr, jsonExpr, dir), nil
	case FieldTypeDate:
		return fmt.Sprintf("fdbase_jsonb_iso_utc(%s) COLLATE \"C\" %s NULLS LAST", jsonExpr, dir), nil
	case FieldTypeFormula, FieldTypeRollup:
		if f.Options != nil {
			if rt, ok := f.Options["return_type"].(string); ok && rt == FieldTypeText {
				return fmt.Sprintf("fdbase_jsonb_text(%s) %s NULLS LAST", jsonExpr, dir), nil
			}
		}
		return fmt.Sprintf("fdbase_jsonb_num(%s) %s NULLS LAST", jsonExpr, dir), nil
	default:
		return fmt.Sprintf("fdbase_jsonb_text(%s) %s NULLS LAST", jsonExpr, dir), nil
	}
}

func isNumericFilterField(f Field, val any) bool {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent, FieldTypeAutoNumber:
		return true
	case FieldTypeFormula, FieldTypeRollup:
		_, ok := toFloat64(val)
		return ok
	default:
		return false
	}
}

func mapComparisonOp(op string) (string, error) {
	switch op {
	case "eq", "=":
		return "=", nil
	case "neq", "!=":
		return "<>", nil
	case "gt", ">":
		return ">", nil
	case "gte", ">=":
		return ">=", nil
	case "lt", "<":
		return "<", nil
	case "lte", "<=":
		return "<=", nil
	default:
		return "", fmt.Errorf("%w: unsupported operator %q", ErrInvalid, op)
	}
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// --- Internal DB Helpers ---

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func resolveSpaceAndOrgTx(ctx context.Context, tx pgx.Tx, orgID, spaceID, spaceSlug string) (string, string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)

	switch {
	case spaceID != "":
		var resolvedOrg string
		err := tx.QueryRow(ctx, `SELECT org_id::text FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&resolvedOrg)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", fmt.Errorf("%w: space %s", ErrNotFound, spaceID)
		}
		if err != nil {
			return "", "", mapPGError(err)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		return orgID, spaceID, nil
	case spaceSlug != "":
		var resolvedID, resolvedOrg string
		err := tx.QueryRow(ctx, `SELECT id::text, org_id::text FROM spaces WHERE slug = $1 LIMIT 1`, spaceSlug).Scan(&resolvedID, &resolvedOrg)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", fmt.Errorf("%w: space slug %s", ErrNotFound, spaceSlug)
		}
		if err != nil {
			return "", "", mapPGError(err)
		}
		if orgID == "" {
			orgID = resolvedOrg
		}
		return orgID, resolvedID, nil
	default:
		return "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalid)
	}
}

func insertFieldTx(ctx context.Context, tx pgx.Tx, tableID string, in AddFieldInput, pos int) (Field, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return Field{}, fmt.Errorf("%w: field name is required", ErrInvalid)
	}
	ft := strings.TrimSpace(in.Type)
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
		          options, position, indexed, sensitive, created_at, updated_at
	`, tableID, fk, name, ft, aiPreset, optsJSON, pos, in.Sensitive).Scan(
		&out.ID, &out.TableID, &out.FieldKey, &out.Name, &out.Type, &outPreset,
		&outOptsRaw, &out.Position, &out.Indexed, &out.Sensitive, &out.CreatedAt, &out.UpdatedAt,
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

func (s *Store) listFields(ctx context.Context, q querier, tableID string) ([]Field, error) {
	rows, err := q.Query(ctx, `
		SELECT id::text, table_id::text, field_key, name, type, ai_block_preset,
		       options, position, indexed, sensitive, created_at, updated_at
		FROM table_fields
		WHERE table_id = $1::uuid
		ORDER BY position ASC, created_at ASC
	`, tableID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	fields := make([]Field, 0)
	for rows.Next() {
		var f Field
		var aiPreset *string
		var rawOpts []byte
		if err := rows.Scan(
			&f.ID, &f.TableID, &f.FieldKey, &f.Name, &f.Type, &aiPreset,
			&rawOpts, &f.Position, &f.Indexed, &f.Sensitive, &f.CreatedAt, &f.UpdatedAt,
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

func syncRecordLinksTx(ctx context.Context, tx pgx.Tx, schema TableWithSchema, fromRecordID string, data map[string]any) error {
	for _, f := range schema.Fields {
		if f.Type != FieldTypeLink {
			continue
		}
		targetTableID, _ := f.Options["target_table_id"].(string)
		if _, err := uuid.Parse(strings.TrimSpace(targetTableID)); err != nil {
			continue
		}
		rawVal, exists := data[f.FieldKey]
		if !exists {
			continue
		}
		if _, err := tx.Exec(ctx, `
			DELETE FROM table_record_links WHERE field_id = $1::uuid AND from_record_id = $2::uuid
		`, f.ID, fromRecordID); err != nil {
			return mapPGError(err)
		}

		targetIDs := extractStringSlice(rawVal)
		for pos, toID := range targetIDs {
			if _, err := uuid.Parse(toID); err != nil {
				continue
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO table_record_links (field_id, from_record_id, to_record_id, from_table_id, to_table_id, position)
				VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6)
				ON CONFLICT (field_id, from_record_id, to_record_id) DO UPDATE SET position = EXCLUDED.position
			`, f.ID, fromRecordID, toID, schema.Table.ID, targetTableID, pos); err != nil {
				return mapPGError(err)
			}
		}
	}
	return nil
}

func extractStringSlice(v any) []string {
	switch x := v.(type) {
	case string:
		if strings.TrimSpace(x) == "" {
			return nil
		}
		return []string{strings.TrimSpace(x)}
	case []string:
		return x
	case []any:
		out := make([]string, 0, len(x))
		for _, elem := range x {
			if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func scanTable(row pgx.Row) (Table, error) {
	var tbl Table
	var primaryFieldID, createdBy *string
	err := row.Scan(
		&tbl.ID, &tbl.OrgID, &tbl.SpaceID, &tbl.Slug, &tbl.Name, &tbl.Description,
		&primaryFieldID, &tbl.ApprovalLockFields, &createdBy, &tbl.CreatedAt, &tbl.UpdatedAt,
	)
	if err != nil {
		return Table{}, err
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
	return tbl, nil
}

func scanRecord(row pgx.Row) (Record, error) {
	var rec Record
	var dataRaw, compRaw, srcRaw []byte
	var createdBy, updatedBy *string
	err := row.Scan(
		&rec.ID, &rec.TableID, &rec.SpaceID, &rec.AutoNumber,
		&dataRaw, &compRaw, &srcRaw,
		&rec.RecalcStatus, &rec.DataVersion, &rec.Locked,
		&createdBy, &updatedBy, &rec.UpdatedByType,
		&rec.CreatedAt, &rec.UpdatedAt, &rec.DeletedAt,
	)
	if err != nil {
		return Record{}, err
	}
	rec.Data = decodeJSONMap(dataRaw)
	rec.Computed = decodeJSONMap(compRaw)
	rec.CellSources = decodeCellSources(srcRaw)
	if createdBy != nil {
		rec.CreatedBy = *createdBy
	}
	if updatedBy != nil {
		rec.UpdatedBy = *updatedBy
	}
	return rec, nil
}

func decodeJSONMap(raw []byte) map[string]any {
	out := make(map[string]any)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = make(map[string]any)
	}
	return out
}

func decodeCellSources(raw []byte) map[string]CellSource {
	out := make(map[string]CellSource)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = make(map[string]CellSource)
	}
	return out
}

func cloneMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func cloneCellSources(src map[string]CellSource) map[string]CellSource {
	dst := make(map[string]CellSource, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

// computeMapDiff returns before_diff and after_diff covering only keys whose values changed.
// For keys newly added in after, before_diff stores explicit nil so UndoBatch knows to delete them.
func computeMapDiff(before, after map[string]any) (map[string]any, map[string]any) {
	beforeDiff := make(map[string]any)
	afterDiff := make(map[string]any)

	allKeys := make(map[string]struct{}, len(before)+len(after))
	for k := range before {
		allKeys[k] = struct{}{}
	}
	for k := range after {
		allKeys[k] = struct{}{}
	}
	for k := range allKeys {
		bv, hasB := before[k]
		av, hasA := after[k]
		if hasB == hasA && valuesEqual(bv, av) {
			continue
		}
		if hasB {
			beforeDiff[k] = bv
		} else {
			beforeDiff[k] = nil
		}
		if hasA {
			afterDiff[k] = av
		} else {
			afterDiff[k] = nil
		}
	}
	return beforeDiff, afterDiff
}

func valuesEqual(a, b any) bool {
	if fa, okA := toFloat64(a); okA {
		if fb, okB := toFloat64(b); okB {
			// Avoid false positives between int and float64 after JSON round-trip.
			_, aMap := a.(map[string]any)
			_, bMap := b.(map[string]any)
			if !aMap && !bMap {
				return fa == fb
			}
		}
	}
	return reflect.DeepEqual(a, b)
}

func hasComputedFields(fields []Field) bool {
	for _, f := range fields {
		if IsComputedFieldType(f.Type) {
			return true
		}
	}
	return false
}

func generateFieldKey() string {
	var buf [5]byte
	_, _ = rand.Read(buf[:])
	return "fld_" + hex.EncodeToString(buf[:])
}

func generateTableSlug(name string) string {
	var sb strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			prevDash = false
		} else if !prevDash && sb.Len() > 0 {
			sb.WriteByte('_')
			prevDash = true
		}
		if sb.Len() >= 32 {
			break
		}
	}
	base := strings.Trim(sb.String(), "_-")
	if base == "" {
		base = "tbl"
	}
	var buf [3]byte
	_, _ = rand.Read(buf[:])
	return base + "_" + hex.EncodeToString(buf[:])
}

func validUUIDOrEmpty(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if _, err := uuid.Parse(s); err != nil {
		return ""
	}
	return s
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.Message)
		case "22P02", "23502", "23514":
			return fmt.Errorf("%w: %s", ErrInvalid, pgErr.Message)
		case "23503":
			return fmt.Errorf("%w: %s", ErrNotFound, pgErr.Message)
		}
	}
	return err
}

func (s *Store) publishRecordEvent(ctx context.Context, tbl Table, rec Record) {
	if s.bus == nil {
		return
	}
	payload, _ := json.Marshal(map[string]any{
		"table_id":     tbl.ID,
		"space_id":     tbl.SpaceID,
		"record_id":    rec.ID,
		"auto_number":  rec.AutoNumber,
		"data_version": rec.DataVersion,
	})
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/tables",
		Type:        "table.record.upserted",
		OrgID:       tbl.OrgID,
		SpaceID:     tbl.SpaceID,
		SubjectURI:  fmt.Sprintf("fdb://%s/tables/%s/%s", tbl.SpaceID, tbl.ID, rec.ID),
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}
