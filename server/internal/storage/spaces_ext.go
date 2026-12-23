package storage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

// TableRecordSearcher executes federated search over table records owned by core/tables.
type TableRecordSearcher func(ctx context.Context, allowedSpaceIDs []string, query string, limit int, canSensitive bool) ([]TableRecordHit, error)

// TableRecordSearcherFactory builds a TableRecordSearcher for a pgxpool.Pool.
type TableRecordSearcherFactory func(pool *pgxpool.Pool) TableRecordSearcher

var (
	tableSearcherFactoryMu sync.RWMutex
	tableSearcherFactory   TableRecordSearcherFactory
)

// RegisterTableRecordSearcherFactory allows core/tables to provide federated record search
// without storage executing direct SQL against table_records / table_fields / tables.
func RegisterTableRecordSearcherFactory(factory TableRecordSearcherFactory) {
	tableSearcherFactoryMu.Lock()
	tableSearcherFactory = factory
	tableSearcherFactoryMu.Unlock()
}

// SpaceDetail extends Space with space-level governance policy fields.
type SpaceDetail struct {
	ID            string    `json:"id"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Kind          string    `json:"kind"`
	Description   string    `json:"description"`
	MountPath     string    `json:"mount_path"`
	ModelPolicy   string    `json:"model_policy"`
	AllowCrossRef bool      `json:"allow_cross_ref"`
	CreatedAt     time.Time `json:"created_at"`
}

// UpdateSpaceInput describes mutable space attributes.
type UpdateSpaceInput struct {
	Name          *string
	Description   *string
	ModelPolicy   *string
	AllowCrossRef *bool
}

// SpaceFileMeta describes basic indexed metadata for a space_files row.
type SpaceFileMeta struct {
	ID             string
	RelPath        string
	MimeType       string
	SizeBytes      int64
	SHA256         string
	RefineryStatus string
}

// TableRecordHit represents a federated search match against table_records.
type TableRecordHit struct {
	RecordID   string
	TableID    string
	SpaceID    string
	TableName  string
	TableSlug  string
	AutoNumber int64
	Data       map[string]any
	UpdatedAt  time.Time
}

// ExtendedStore exposes space governance, file lookup, and cross-table search queries
// without requiring higher layers (`internal/server`, `internal/compose`, `internal/api`)
// to hold or query `*pgxpool.Pool` directly.
type ExtendedStore interface {
	Store
	GetSpaceDetail(ctx context.Context, spaceID string) (SpaceDetail, error)
	UpdateSpace(ctx context.Context, spaceID string, in UpdateSpaceInput) (SpaceDetail, error)
	DeleteSpace(ctx context.Context, spaceID, orgID string) error
	GetSpaceModelPolicy(ctx context.Context, spaceID string) (string, error)
	ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool)
	LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool)
	ListAccessibleSpaces(ctx context.Context, orgID, userID string, deptID *string, isAdminOrOwner bool, minPermRank int) ([]Space, error)
	ReconcilePlaceholderPersonalSpace(ctx context.Context, orgID string)
	SearchTableRecords(ctx context.Context, allowedSpaceIDs []string, query string, limit int, canSensitive bool) ([]TableRecordHit, error)
	LookupDocumentChunkByURI(ctx context.Context, spaceID, canonicalURI, baseURI string) (content string, anchorMeta map[string]any, ok bool)
}

var _ ExtendedStore = (*PostgresStore)(nil)

func (s *PostgresStore) GetSpaceDetail(ctx context.Context, spaceID string) (SpaceDetail, error) {
	if s == nil || s.pool == nil {
		return SpaceDetail{}, ErrNotFound
	}
	var view SpaceDetail
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''),
		       COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false), created_at
		FROM spaces
		WHERE id = $1::uuid
	`, spaceID).Scan(
		&view.ID, &view.Slug, &view.Name, &view.Kind, &view.Description, &view.MountPath,
		&view.ModelPolicy, &view.AllowCrossRef, &view.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SpaceDetail{}, ErrNotFound
	}
	return view, err
}

func (s *PostgresStore) UpdateSpace(ctx context.Context, spaceID string, in UpdateSpaceInput) (SpaceDetail, error) {
	if s == nil || s.pool == nil {
		return SpaceDetail{}, ErrNotFound
	}
	var curName, curDesc, curModelPolicy string
	var curAllowCrossRef bool
	if err := s.pool.QueryRow(ctx, `
		SELECT name, COALESCE(description, ''), COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false)
		FROM spaces WHERE id = $1::uuid
	`, spaceID).Scan(&curName, &curDesc, &curModelPolicy, &curAllowCrossRef); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return SpaceDetail{}, ErrNotFound
		}
		return SpaceDetail{}, err
	}

	newName := curName
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" || len(trimmed) > 100 {
			return SpaceDetail{}, fmt.Errorf("%w: space name must be 1-100 characters", ErrInvalid)
		}
		newName = trimmed
	}
	newDesc := curDesc
	if in.Description != nil {
		newDesc = strings.TrimSpace(*in.Description)
	}
	newModelPolicy := curModelPolicy
	if in.ModelPolicy != nil && strings.TrimSpace(*in.ModelPolicy) != "" {
		mp := strings.ToLower(strings.TrimSpace(*in.ModelPolicy))
		if mp != "any" && mp != "local_only" {
			return SpaceDetail{}, fmt.Errorf("%w: model_policy must be 'any' or 'local_only'", ErrInvalid)
		}
		newModelPolicy = mp
	}
	newAllowCrossRef := curAllowCrossRef
	if in.AllowCrossRef != nil {
		newAllowCrossRef = *in.AllowCrossRef
	}

	var view SpaceDetail
	err := s.pool.QueryRow(ctx, `
		UPDATE spaces
		SET name = $2,
		    description = $3,
		    model_policy = $4,
		    allow_cross_ref = $5,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''),
		          COALESCE(model_policy, 'any'), COALESCE(allow_cross_ref, false), created_at
	`, spaceID, newName, newDesc, newModelPolicy, newAllowCrossRef).Scan(
		&view.ID, &view.Slug, &view.Name, &view.Kind, &view.Description, &view.MountPath,
		&view.ModelPolicy, &view.AllowCrossRef, &view.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SpaceDetail{}, ErrNotFound
	}
	return view, err
}

func (s *PostgresStore) DeleteSpace(ctx context.Context, spaceID, orgID string) error {
	if s == nil || s.pool == nil {
		return ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM spaces WHERE id = $1::uuid AND org_id = $2::uuid`, spaceID, orgID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *PostgresStore) GetSpaceModelPolicy(ctx context.Context, spaceID string) (string, error) {
	if s == nil || s.pool == nil {
		return "any", nil
	}
	var policy string
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(model_policy, 'any') FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&policy)
	if errors.Is(err, pgx.ErrNoRows) {
		return "any", ErrNotFound
	}
	if err != nil {
		return "any", err
	}
	if strings.TrimSpace(policy) == "" {
		return "any", nil
	}
	return strings.TrimSpace(policy), nil
}

func (s *PostgresStore) ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	if s == nil || s.pool == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(candidate)
	if _, err := uuid.Parse(trimmed); err != nil {
		return "", false
	}
	var relPath string
	if err := s.pool.QueryRow(ctx, `
		SELECT rel_path
		FROM space_files
		WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, trimmed).Scan(&relPath); err != nil || strings.TrimSpace(relPath) == "" {
		return "", false
	}
	return relPath, true
}

func (s *PostgresStore) LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*SpaceFileMeta, bool) {
	if s == nil || s.pool == nil {
		return nil, false
	}
	var m SpaceFileMeta
	if _, err := uuid.Parse(resourceID); err == nil {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
			FROM space_files
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
		`, spaceID, resourceID).Scan(&m.ID, &m.RelPath, &m.MimeType, &m.SizeBytes, &m.SHA256, &m.RefineryStatus)
		if err == nil {
			return &m, true
		}
		return nil, false
	}

	candidates := []string{resourceID}
	if unesc, uErr := url.PathUnescape(resourceID); uErr == nil && unesc != "" && unesc != resourceID {
		candidates = append(candidates, unesc)
	}
	for _, candidate := range candidates {
		err := s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, spaceID, candidate).Scan(&m.ID, &m.RelPath, &m.MimeType, &m.SizeBytes, &m.SHA256, &m.RefineryStatus)
		if err == nil {
			return &m, true
		}
	}
	return nil, false
}

func (s *PostgresStore) ListAccessibleSpaces(
	ctx context.Context,
	orgID, userID string,
	deptID *string,
	isAdminOrOwner bool,
	minPermRank int,
) ([]Space, error) {
	if s == nil || s.pool == nil {
		return []Space{}, nil
	}
	if isAdminOrOwner {
		rows, err := s.pool.Query(ctx, `
			SELECT id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''), created_at
			FROM spaces
			WHERE org_id = $1::uuid
			ORDER BY created_at ASC
		`, orgID)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []Space
		for rows.Next() {
			var sp Space
			if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
				return nil, err
			}
			out = append(out, sp)
		}
		return out, rows.Err()
	}

	var deptArg any
	if deptID != nil && strings.TrimSpace(*deptID) != "" {
		deptArg = *deptID
	}
	rows, err := s.pool.Query(ctx, `
		SELECT s.id::text, s.slug, s.name, s.kind, COALESCE(s.description, ''), COALESCE(s.mount_path, ''), s.created_at
		FROM spaces s
		WHERE s.org_id = $1::uuid
		  AND EXISTS (
		      SELECT 1
		      FROM space_grants g
		      WHERE g.space_id = s.id
		        AND (
		            (g.subject_type = 'user' AND g.subject_id = $2::uuid)
		            OR (g.subject_type = 'org' AND g.subject_id = $1::uuid)
		            OR ($3::uuid IS NOT NULL AND g.subject_type = 'department' AND g.subject_id = $3::uuid)
		        )
		        AND (
		            CASE g.permission
		                WHEN 'admin' THEN 3
		                WHEN 'write' THEN 2
		                WHEN 'read' THEN 1
		                ELSE 0
		            END
		        ) >= $4
		  )
		ORDER BY s.created_at ASC
	`, orgID, userID, deptArg, minPermRank)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Space
	for rows.Next() {
		var sp Space
		if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, sp)
	}
	return out, rows.Err()
}

var placeholderPersonalSpaceOptionalGuards = []struct {
	table  string
	clause string
}{
	{table: "projects", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.space_id = s.id)"},
	{table: "meetings", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.space_id = s.id)"},
	{table: "workflows", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.space_id = s.id)"},
	{table: "asset_stores", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM asset_stores a WHERE a.space_id = s.id)"},
	{table: "git_repositories", clause: "\n\t\t  AND NOT EXISTS (SELECT 1 FROM git_repositories g WHERE g.space_id = s.id)"},
}

// ReconcilePlaceholderPersonalSpace deletes the empty seeded "personal" placeholder space
// once bootstrap creates the owner's personal-<username> space.
func (s *PostgresStore) ReconcilePlaceholderPersonalSpace(ctx context.Context, orgID string) {
	if s == nil || s.pool == nil || strings.TrimSpace(orgID) == "" {
		return
	}

	probeNames := make([]string, len(placeholderPersonalSpaceOptionalGuards))
	clauseByTable := make(map[string]string, len(placeholderPersonalSpaceOptionalGuards))
	for i, g := range placeholderPersonalSpaceOptionalGuards {
		probeNames[i] = g.table
		clauseByTable[g.table] = g.clause
	}

	rows, err := s.pool.Query(
		ctx,
		`SELECT tbl
		 FROM unnest($1::text[]) AS tbl
		 WHERE to_regclass(quote_ident(tbl)) IS NOT NULL`,
		probeNames,
	)
	if err != nil {
		slog.Warn("failed to probe optional module tables before reconciling placeholder personal space",
			"org_id", orgID, "error", err)
		return
	}

	var sb strings.Builder
	sb.WriteString(`
		DELETE FROM spaces s
		WHERE s.org_id = $1::uuid
		  AND s.id = '00000000-0000-0000-0000-000000000002'::uuid
		  AND s.slug = 'personal'
		  AND NOT EXISTS (SELECT 1 FROM space_files f WHERE f.space_id = s.id)
		  AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.space_id = s.id)
		  AND NOT EXISTS (SELECT 1 FROM tables t WHERE t.space_id = s.id)`)

	for rows.Next() {
		var tbl string
		if scanErr := rows.Scan(&tbl); scanErr != nil {
			rows.Close()
			slog.Warn("failed to scan optional module table probe result",
				"org_id", orgID, "error", scanErr)
			return
		}
		if clause, ok := clauseByTable[tbl]; ok {
			sb.WriteString(clause)
		}
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		rows.Close()
		slog.Warn("failed to iterate optional module table probe rows",
			"org_id", orgID, "error", rowsErr)
		return
	}
	rows.Close()

	if _, err := s.pool.Exec(ctx, sb.String(), orgID); err != nil {
		slog.Warn("failed to reconcile empty placeholder personal space after bootstrap",
			"org_id", orgID, "error", err)
	}
}

// BuildTableRecordFTSPrefixQuery builds a safe PostgreSQL 'simple' prefix tsquery
// (e.g., "sku:* & 001:*") for GIN-indexed table_records JSONB value search.
// Returns "" when the query has no indexable tokens.
func BuildTableRecordFTSPrefixQuery(raw string) string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len(tok) > 64 {
			tok = tok[:64]
		}
		tokens = append(tokens, tok+":*")
	}
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
		if len(tokens) >= 8 {
			break
		}
	}
	flush()
	return strings.Join(tokens, " & ")
}

func (s *PostgresStore) SearchTableRecords(
	ctx context.Context,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	if s == nil {
		return nil, nil
	}
	s.extMu.RLock()
	searcher := s.tableRecordSearcher
	s.extMu.RUnlock()
	if searcher == nil && s.pool != nil {
		tableSearcherFactoryMu.RLock()
		factory := tableSearcherFactory
		tableSearcherFactoryMu.RUnlock()
		if factory != nil {
			searcher = factory(s.pool)
		}
	}
	if searcher == nil {
		return nil, nil
	}
	return searcher(ctx, allowedSpaceIDs, query, limit, canSensitive)
}

// LookupDocumentChunkByURI delegates chunk URI lookup to the active ChunkIndexStore (when enabled),
// returning false cleanly when the RAG plugin is absent or disabled.
func (s *PostgresStore) LookupDocumentChunkByURI(ctx context.Context, spaceID, canonicalURI, baseURI string) (string, map[string]any, bool) {
	if s == nil {
		return "", nil, false
	}
	s.extMu.RLock()
	ci := s.chunkIndex
	set := s.chunkIndexSet
	s.extMu.RUnlock()
	if !set {
		ci = db.OpenChunkIndex(s.pool)
	}
	if ci == nil {
		return "", nil, false
	}
	rec, ok := ci.LookupFirstByURIs(ctx, spaceID, []string{canonicalURI, baseURI})
	if !ok {
		return "", nil, false
	}
	return rec.Content, rec.AnchorMeta, true
}
