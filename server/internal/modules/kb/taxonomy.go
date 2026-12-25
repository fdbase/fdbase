package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var taxonomySlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// TaxonomyTerm represents a controlled taxonomy category node in kb_taxonomy_terms.
type TaxonomyTerm struct {
	ID          string    `json:"id"`
	SpaceID     string    `json:"space_id"`
	SpaceSlug   string    `json:"space_slug,omitempty"`
	ParentID    string    `json:"parent_id,omitempty"`
	Slug        string    `json:"slug"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	SortOrder   int       `json:"sort_order"`
	URI         string    `json:"uri"`
	CreatedAt   time.Time `json:"created_at"`
}

// CreateTaxonomyTermInput configures POST /api/v1/spaces/{slug}/kb/taxonomy.
type CreateTaxonomyTermInput struct {
	ParentID    string `json:"parent_id,omitempty"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	SortOrder   int    `json:"sort_order,omitempty"`
}

// FileTag represents a tag assigned to a file in kb_file_tags.
type FileTag struct {
	FileID    string    `json:"file_id,omitempty"`
	TermID    string    `json:"term_id,omitempty"`
	TagName   string    `json:"tag_name"`
	CreatedAt time.Time `json:"created_at,omitempty"`
}

// FileTagInput specifies a tag to attach to a document.
type FileTagInput struct {
	TermID  string `json:"term_id,omitempty"`
	TagName string `json:"tag_name"`
}

// CollectionRef summarizes a resolved taxonomy term or folder collection for fdb://<space>/kb/collection/<id>.
type CollectionRef struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // "taxonomy_term" | "folder"
	SpaceID     string `json:"space_id"`
	SpaceSlug   string `json:"space_slug"`
	Name        string `json:"name"`
	SlugOrPath  string `json:"slug_or_path"`
	Description string `json:"description,omitempty"`
	URI         string `json:"uri"`
}

// BuildCollectionURI returns the canonical fdb:// URI for a taxonomy term or folder collection.
func BuildCollectionURI(spaceSlug, termOrFolderID string) string {
	return fmt.Sprintf("fdb://%s/kb/collection/%s", spaceSlug, termOrFolderID)
}

// ListTaxonomyTerms returns all taxonomy terms in spaceSlug ordered by sort_order, name.
func (s *VFSService) ListTaxonomyTerms(ctx context.Context, spaceSlug string) ([]TaxonomyTerm, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, COALESCE(parent_id::text, ''), slug, name,
		       COALESCE(description, ''), sort_order, created_at
		FROM kb_taxonomy_terms
		WHERE space_id = $1::uuid
		ORDER BY sort_order ASC, name ASC, created_at ASC
	`, space.ID)
	if err != nil {
		return nil, fmt.Errorf("kb: list taxonomy terms: %w", err)
	}
	defer rows.Close()

	out := make([]TaxonomyTerm, 0)
	for rows.Next() {
		var t TaxonomyTerm
		if err := rows.Scan(
			&t.ID, &t.SpaceID, &t.ParentID, &t.Slug, &t.Name,
			&t.Description, &t.SortOrder, &t.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan taxonomy term: %w", err)
		}
		t.SpaceSlug = space.Slug
		t.URI = BuildCollectionURI(space.Slug, t.ID)
		t.CreatedAt = t.CreatedAt.UTC()
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateTaxonomyTerm creates a controlled taxonomy term inside spaceSlug (validating parent belongs to the same space).
func (s *VFSService) CreateTaxonomyTerm(ctx context.Context, spaceSlug string, in CreateTaxonomyTermInput) (*TaxonomyTerm, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, fmt.Errorf("%w: taxonomy term name is required", ErrInvalidInput)
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" {
		slug = deriveTaxonomySlug(name)
	}
	if !taxonomySlugPattern.MatchString(slug) {
		return nil, fmt.Errorf("%w: invalid taxonomy slug %q (expected lowercase alphanumeric, hyphen, underscore)", ErrInvalidInput, slug)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	parentID := strings.TrimSpace(in.ParentID)
	if parentID != "" {
		if _, err := uuid.Parse(parentID); err != nil {
			return nil, fmt.Errorf("%w: invalid parent_id", ErrInvalidInput)
		}
		var parentExists bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM kb_taxonomy_terms WHERE id = $1::uuid AND space_id = $2::uuid)
		`, parentID, space.ID).Scan(&parentExists); err != nil {
			return nil, fmt.Errorf("kb: check parent taxonomy term: %w", err)
		}
		if !parentExists {
			return nil, fmt.Errorf("%w: parent taxonomy term not found in space", ErrTermNotFound)
		}
	}

	var term TaxonomyTerm
	err = s.pool.QueryRow(ctx, `
		INSERT INTO kb_taxonomy_terms (space_id, parent_id, slug, name, description, sort_order)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
		RETURNING id::text, space_id::text, COALESCE(parent_id::text, ''), slug, name,
		          COALESCE(description, ''), sort_order, created_at
	`, space.ID, nullableUUID(parentID), slug, name, strings.TrimSpace(in.Description), in.SortOrder).Scan(
		&term.ID, &term.SpaceID, &term.ParentID, &term.Slug, &term.Name,
		&term.Description, &term.SortOrder, &term.CreatedAt,
	)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "duplicate key") {
			return nil, fmt.Errorf("%w: taxonomy slug %q already exists in space", ErrPathConflict, slug)
		}
		return nil, fmt.Errorf("kb: insert taxonomy term: %w", err)
	}
	term.SpaceSlug = space.Slug
	term.URI = BuildCollectionURI(space.Slug, term.ID)
	term.CreatedAt = term.CreatedAt.UTC()
	return &term, nil
}

// DeleteTaxonomyTerm deletes a taxonomy term scoped strictly to spaceSlug.
func (s *VFSService) DeleteTaxonomyTerm(ctx context.Context, spaceSlug, termID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tid := strings.TrimSpace(termID)
	if _, err := uuid.Parse(tid); err != nil {
		return fmt.Errorf("%w: invalid term_id", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM kb_taxonomy_terms WHERE id = $1::uuid AND space_id = $2::uuid
	`, tid, space.ID)
	if err != nil {
		return fmt.Errorf("kb: delete taxonomy term: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrTermNotFound
	}
	return nil
}

// replaceFileTagsTx replaces all tags on fileID inside an open transaction, validating any term_id belongs to spaceID.
func (s *VFSService) replaceFileTagsTx(ctx context.Context, tx pgx.Tx, spaceID, fileID string, tags []FileTagInput) ([]FileTag, error) {
	if _, err := tx.Exec(ctx, `DELETE FROM kb_file_tags WHERE file_id = $1::uuid`, fileID); err != nil {
		return nil, fmt.Errorf("kb: clear file tags: %w", err)
	}
	out := make([]FileTag, 0, len(tags))
	seen := make(map[string]struct{}, len(tags))
	for _, raw := range tags {
		tid := strings.TrimSpace(raw.TermID)
		tname := strings.TrimSpace(raw.TagName)
		if tid != "" {
			if _, err := uuid.Parse(tid); err != nil {
				return nil, fmt.Errorf("%w: invalid term_id %q", ErrInvalidInput, tid)
			}
			var termName string
			err := tx.QueryRow(ctx, `
				SELECT name FROM kb_taxonomy_terms WHERE id = $1::uuid AND space_id = $2::uuid
			`, tid, spaceID).Scan(&termName)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return nil, fmt.Errorf("%w: taxonomy term %s not found in space", ErrTermNotFound, tid)
				}
				return nil, fmt.Errorf("kb: verify taxonomy term: %w", err)
			}
			if tname == "" {
				tname = termName
			}
		}
		if tname == "" {
			continue
		}
		lowerKey := strings.ToLower(tname)
		if _, dup := seen[lowerKey]; dup {
			continue
		}
		seen[lowerKey] = struct{}{}
		var saved FileTag
		if err := tx.QueryRow(ctx, `
			INSERT INTO kb_file_tags (file_id, space_id, term_id, tag_name)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
			RETURNING file_id::text, COALESCE(term_id::text, ''), tag_name, created_at
		`, fileID, spaceID, nullableUUID(tid), tname).Scan(
			&saved.FileID, &saved.TermID, &saved.TagName, &saved.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: insert kb_file_tags: %w", err)
		}
		saved.CreatedAt = saved.CreatedAt.UTC()
		out = append(out, saved)
	}
	return out, nil
}

// listFileTags returns all tags attached to fileID.
func (s *VFSService) listFileTags(ctx context.Context, fileID string) ([]FileTag, error) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return []FileTag{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT file_id::text, COALESCE(term_id::text, ''), tag_name, created_at
		FROM kb_file_tags
		WHERE file_id = $1::uuid
		ORDER BY tag_name ASC
	`, fileID)
	if err != nil {
		return nil, fmt.Errorf("kb: list file tags: %w", err)
	}
	defer rows.Close()
	out := make([]FileTag, 0)
	for rows.Next() {
		var t FileTag
		if err := rows.Scan(&t.FileID, &t.TermID, &t.TagName, &t.CreatedAt); err != nil {
			return nil, err
		}
		t.CreatedAt = t.CreatedAt.UTC()
		out = append(out, t)
	}
	return out, rows.Err()
}

// listFileTagsBatch fetches tags for a batch of file IDs in a single ANY($1::uuid[]) query
// (eliminating N+1 queries in ListSpaceGovernance).
func (s *VFSService) listFileTagsBatch(ctx context.Context, fileIDs []string) (map[string][]FileTag, error) {
	out := make(map[string][]FileTag, len(fileIDs))
	if s == nil || s.pool == nil || len(fileIDs) == 0 || !s.hasGovernanceTables(ctx) {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT file_id::text, COALESCE(term_id::text, ''), tag_name, created_at
		FROM kb_file_tags
		WHERE file_id = ANY($1::uuid[])
		ORDER BY file_id ASC, tag_name ASC
	`, fileIDs)
	if err != nil {
		return nil, fmt.Errorf("kb: batch list file tags: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var t FileTag
		if err := rows.Scan(&t.FileID, &t.TermID, &t.TagName, &t.CreatedAt); err != nil {
			return nil, err
		}
		t.CreatedAt = t.CreatedAt.UTC()
		out[t.FileID] = append(out[t.FileID], t)
	}
	return out, rows.Err()
}

// LookupCollection resolves a taxonomy term or folder collection by UUID, slug, or rel_path
// for `fdb://<space>/kb/collection/<term_or_folder_id>`.
func (s *VFSService) LookupCollection(ctx context.Context, spaceID, spaceSlug, idOrSlug string) (*CollectionRef, bool) {
	if s == nil || s.pool == nil {
		return nil, false
	}
	target := strings.TrimSpace(idOrSlug)
	if target == "" {
		return nil, false
	}
	isUUID := false
	if _, err := uuid.Parse(target); err == nil {
		isUUID = true
	}

	if s.hasGovernanceTables(ctx) {
		var id, slug, name, desc string
		var err error
		if isUUID {
			err = s.pool.QueryRow(ctx, `
				SELECT id::text, slug, name, COALESCE(description, '')
				FROM kb_taxonomy_terms
				WHERE space_id = $1::uuid AND id = $2::uuid
				LIMIT 1
			`, spaceID, target).Scan(&id, &slug, &name, &desc)
		} else {
			err = s.pool.QueryRow(ctx, `
				SELECT id::text, slug, name, COALESCE(description, '')
				FROM kb_taxonomy_terms
				WHERE space_id = $1::uuid AND slug = $2
				LIMIT 1
			`, spaceID, target).Scan(&id, &slug, &name, &desc)
		}
		if err == nil {
			return &CollectionRef{
				ID:          id,
				Kind:        "taxonomy_term",
				SpaceID:     spaceID,
				SpaceSlug:   spaceSlug,
				Name:        name,
				SlugOrPath:  slug,
				Description: desc,
				URI:         BuildCollectionURI(spaceSlug, id),
			}, true
		}
	}

	// Fallback to space_folders by id or rel_path.
	var fid, relPath string
	var err error
	if isUUID {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_folders
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
			LIMIT 1
		`, spaceID, target).Scan(&fid, &relPath)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_folders
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, spaceID, target).Scan(&fid, &relPath)
	}
	if err == nil {
		return &CollectionRef{
			ID:         fid,
			Kind:       "folder",
			SpaceID:    spaceID,
			SpaceSlug:  spaceSlug,
			Name:       relPath,
			SlugOrPath: relPath,
			URI:        BuildCollectionURI(spaceSlug, fid),
		}, true
	}
	return nil, false
}

func deriveTaxonomySlug(name string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if len(out) > 64 {
		out = strings.TrimRight(out[:64], "-")
	}
	if out == "" {
		return "term-" + uuid.NewString()[:8]
	}
	return out
}
