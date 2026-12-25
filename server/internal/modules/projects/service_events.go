package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// HandleDomainEvent processes subscribed CloudEvents (vfs.file.upserted, kb.source.indexed,
// vfs.file.deleted, vfs.entry.deleted, vfs.file.moved, vfs.entry.moved):
//   - On upsert/index/delete: marks all active project memories citing either UUID-based or path-based
//     URIs for that resource (or folder subtree) as stale without rewriting content.
//   - On move/rename: rewrites matching path-based URIs in project_links and project_memory.source_links
//     when old_path/from_path is present, and otherwise marks affected memories stale.
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if evt == nil || s == nil {
		return nil
	}
	switch evt.Type {
	case extsdk.EventVFSFileUpserted, extsdk.EventKBSourceIndexed, extsdk.EventVFSFileDeleted, "vfs.entry.deleted":
		uris := s.extractEventCandidateURIs(ctx, evt)
		primaryURI := ""
		if len(uris) > 0 {
			primaryURI = uris[0]
		}
		reason := buildStaleReason(evt, primaryURI)
		for _, u := range uris {
			if _, err := s.MarkStaleBySourceURI(ctx, u, reason); err != nil {
				return err
			}
		}
		if evt.Type == extsdk.EventVFSFileDeleted || evt.Type == "vfs.entry.deleted" {
			for _, prefixURI := range extractDeletedFolderPrefixes(evt) {
				if _, err := s.MarkStaleBySourceURIPrefix(ctx, prefixURI, buildStaleReason(evt, prefixURI)); err != nil {
					return err
				}
			}
		}
		return nil
	case "vfs.file.moved", "vfs.entry.moved":
		rewritten, err := s.rewriteMovedPathURIs(ctx, evt)
		if err != nil {
			return err
		}
		if !rewritten {
			// Fallback when event does not include old_path: mark referencing active memories stale.
			uris := s.extractEventCandidateURIs(ctx, evt)
			if len(uris) > 0 {
				reason := buildStaleReason(evt, uris[0])
				for _, u := range uris {
					_, _ = s.MarkStaleBySourceURI(ctx, u, reason)
				}
			}
		}
		return nil
	default:
		return nil
	}
}

func encodeVFSRelPathForURI(relPath string) string {
	clean := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	if clean == "" {
		return ""
	}
	segs := strings.Split(clean, "/")
	for i, seg := range segs {
		segs[i] = url.PathEscape(seg)
	}
	return strings.Join(segs, "/")
}

func buildPathFileURIs(spaceSlug, relPath string) []string {
	spaceSlug = strings.TrimSpace(spaceSlug)
	clean := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	if spaceSlug == "" || clean == "" {
		return nil
	}
	rawURI := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, clean)
	encPath := encodeVFSRelPathForURI(clean)
	encURI := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, encPath)
	if encURI == rawURI {
		return []string{rawURI}
	}
	return []string{rawURI, encURI}
}

func (s *Service) extractEventCandidateURIs(ctx context.Context, evt *extsdk.DomainEvent) []string {
	seen := make(map[string]struct{})
	out := make([]string, 0, 4)
	add := func(u string) {
		u = strings.TrimSpace(u)
		if u == "" {
			return
		}
		if _, ok := seen[u]; ok {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}

	add(evt.SubjectURI)
	add(evt.Subject)

	var spaceSlug, fileID, relPath string
	var deletedFileIDs, deletedFileURIs, deletedRelPaths []string
	if len(evt.Data) > 0 {
		var payload struct {
			SourceURI       string   `json:"source_uri"`
			TargetURI       string   `json:"target_uri"`
			URI             string   `json:"uri"`
			SpaceSlug       string   `json:"space_slug"`
			FileID          string   `json:"file_id"`
			RelPath         string   `json:"rel_path"`
			Path            string   `json:"path"`
			DeletedFileIDs  []string `json:"deleted_file_ids"`
			DeletedFileURIs []string `json:"deleted_file_uris"`
			DeletedRelPaths []string `json:"deleted_rel_paths"`
		}
		if json.Unmarshal(evt.Data, &payload) == nil {
			add(payload.SourceURI)
			add(payload.TargetURI)
			add(payload.URI)
			spaceSlug = strings.TrimSpace(payload.SpaceSlug)
			fileID = strings.TrimSpace(payload.FileID)
			relPath = strings.TrimSpace(payload.RelPath)
			if relPath == "" {
				relPath = strings.TrimSpace(payload.Path)
			}
			deletedFileIDs = payload.DeletedFileIDs
			deletedFileURIs = payload.DeletedFileURIs
			deletedRelPaths = payload.DeletedRelPaths
		}
	}

	// Derive spaceSlug / fileID from SubjectURI if not in Data.
	for _, candidate := range out {
		if parsed, err := extsdk.ParseURI(candidate); err == nil && parsed.Provider == "vfs" && parsed.Kind == "file" {
			if spaceSlug == "" {
				spaceSlug = parsed.Space
			}
			if fileID == "" {
				if _, err := uuid.Parse(parsed.ResourceID); err == nil {
					fileID = parsed.ResourceID
				}
			}
			break
		}
	}

	// Best-effort lookup of rel_path via ProjectVFSBridge (or ResolverRegistry fallback)
	// when only a UUID SubjectURI was emitted (graceful no-op when VFS brick is absent).
	if relPath == "" && fileID != "" {
		if vb := s.resolveVFSBridge(); vb != nil {
			if dbRelPath, dbSlug, found, err := vb.LookupVFSFileRelPathByID(ctx, fileID); err == nil && found {
				relPath = strings.TrimSpace(dbRelPath)
				if spaceSlug == "" {
					spaceSlug = strings.TrimSpace(dbSlug)
				}
			}
		} else if rr := s.resolveResolverRegistry(); rr != nil && spaceSlug != "" {
			if res, err := rr.Resolve(ctx, extsdk.Principal{OrgID: evt.OrgID}, extsdk.ResourceURI{
				Space:      spaceSlug,
				Provider:   "vfs",
				Kind:       "file",
				ResourceID: fileID,
			}); err == nil && res != nil {
				if rp, ok := res.Metadata["rel_path"].(string); ok {
					relPath = strings.TrimSpace(rp)
				}
			}
		}
	}

	if spaceSlug != "" && fileID != "" {
		add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fileID))
	}
	if spaceSlug != "" && relPath != "" {
		for _, u := range buildPathFileURIs(spaceSlug, relPath) {
			add(u)
		}
	}
	for _, u := range deletedFileURIs {
		add(u)
	}
	if spaceSlug != "" {
		for _, fid := range deletedFileIDs {
			if fid = strings.TrimSpace(fid); fid != "" {
				add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fid))
			}
		}
		for _, rp := range deletedRelPaths {
			for _, u := range buildPathFileURIs(spaceSlug, rp) {
				add(u)
			}
		}
	}
	return out
}

func extractDeletedFolderPrefixes(evt *extsdk.DomainEvent) []string {
	if evt == nil || len(evt.Data) == 0 {
		return nil
	}
	var payload struct {
		SpaceSlug string `json:"space_slug"`
		RelPath   string `json:"rel_path"`
		Path      string `json:"path"`
		Kind      string `json:"kind"`
	}
	if json.Unmarshal(evt.Data, &payload) != nil || strings.TrimSpace(payload.Kind) != "folder" {
		return nil
	}
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)
	if spaceSlug == "" {
		if parsed, err := extsdk.ParseURI(strings.TrimSpace(evt.SubjectURI)); err == nil {
			spaceSlug = parsed.Space
		}
	}
	relPath := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(payload.RelPath), "/"), "/")
	if relPath == "" {
		relPath = strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(payload.Path), "/"), "/")
	}
	if spaceSlug == "" || relPath == "" {
		return nil
	}
	seen := make(map[string]struct{}, 4)
	out := make([]string, 0, 4)
	add := func(u string) {
		if u == "" {
			return
		}
		if _, ok := seen[u]; ok {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	for _, u := range buildPathFileURIs(spaceSlug, relPath) {
		add(u)
	}
	add(fmt.Sprintf("fdb://%s/vfs/folder/%s", spaceSlug, relPath))
	if enc := encodeVFSRelPathForURI(relPath); enc != "" {
		add(fmt.Sprintf("fdb://%s/vfs/folder/%s", spaceSlug, enc))
	}
	return out
}

var sqlLikeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func escapeSQLLike(s string) string {
	return sqlLikeEscaper.Replace(s)
}

func (s *Service) rewriteMovedPathURIs(ctx context.Context, evt *extsdk.DomainEvent) (bool, error) {
	if len(evt.Data) == 0 {
		return false, nil
	}
	var payload struct {
		SpaceID   string `json:"space_id"`
		SpaceSlug string `json:"space_slug"`
		OldPath   string `json:"old_path"`
		FromPath  string `json:"from_path"`
		NewPath   string `json:"new_path"`
		ToPath    string `json:"to_path"`
		RelPath   string `json:"rel_path"`
	}
	if json.Unmarshal(evt.Data, &payload) != nil {
		return false, nil
	}
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)
	if spaceSlug == "" {
		if parsed, err := extsdk.ParseURI(strings.TrimSpace(evt.SubjectURI)); err == nil {
			spaceSlug = parsed.Space
		}
	}
	spaceID := strings.TrimSpace(payload.SpaceID)
	if spaceID == "" {
		spaceID = strings.TrimSpace(evt.SpaceID)
	}
	var spaceParam any
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err == nil {
			spaceParam = spaceID
		}
	}

	oldPath := strings.TrimPrefix(strings.TrimSpace(payload.OldPath), "/")
	if oldPath == "" {
		oldPath = strings.TrimPrefix(strings.TrimSpace(payload.FromPath), "/")
	}
	newPath := strings.TrimPrefix(strings.TrimSpace(payload.NewPath), "/")
	if newPath == "" {
		newPath = strings.TrimPrefix(strings.TrimSpace(payload.ToPath), "/")
	}
	if newPath == "" {
		newPath = strings.TrimPrefix(strings.TrimSpace(payload.RelPath), "/")
	}
	if spaceSlug == "" || oldPath == "" || newPath == "" || oldPath == newPath {
		return false, nil
	}

	oldRaw := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, oldPath)
	oldEnc := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, encodeVFSRelPathForURI(oldPath))
	newRaw := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, newPath)
	newEnc := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, encodeVFSRelPathForURI(newPath))

	pairs := [][2]string{{oldRaw, newRaw}}
	if oldEnc != oldRaw || newEnc != newRaw {
		pairs = append(pairs, [2]string{oldEnc, newEnc})
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return false, fmt.Errorf("projects: begin move uri rewrite tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var totalUpdated int64
	for _, pair := range pairs {
		oldBase, newBase := pair[0], pair[1]
		if oldBase == newBase {
			continue
		}
		escapedOld := escapeSQLLike(oldBase)
		anchorLike := escapedOld + "#%"
		slashLike := escapedOld + "/%"

		// 1. Rewrite exact & anchored project_links.target_uri (skip rows that would violate UNIQUE).
		tag, err := tx.Exec(ctx, `
			UPDATE project_links pl
			SET target_uri = CASE
				WHEN pl.target_uri = $1 THEN $2
				ELSE $2 || substr(pl.target_uri, length($1) + 1)
			END
			WHERE (pl.target_uri = $1 OR pl.target_uri LIKE $3 ESCAPE '\' OR pl.target_uri LIKE $4 ESCAPE '\')
			  AND ($5::uuid IS NULL OR pl.space_id = $5::uuid)
			  AND NOT EXISTS (
				SELECT 1 FROM project_links dup
				WHERE dup.project_id = pl.project_id
				  AND dup.id <> pl.id
				  AND dup.target_uri = CASE
					WHEN pl.target_uri = $1 THEN $2
					ELSE $2 || substr(pl.target_uri, length($1) + 1)
				  END
			  )
		`, oldBase, newBase, anchorLike, slashLike, spaceParam)
		if err != nil {
			return false, fmt.Errorf("projects: rewrite moved project_links: %w", err)
		}
		totalUpdated += tag.RowsAffected()

		// 2. Rewrite matching elements inside project_memory.source_links JSONB arrays.
		tagMem, err := tx.Exec(ctx, `
			UPDATE project_memory pm
			SET source_links = (
				SELECT COALESCE(jsonb_agg(
					CASE
						WHEN elem = $1 THEN $2
						WHEN elem LIKE $3 ESCAPE '\' OR elem LIKE $4 ESCAPE '\' THEN $2 || substr(elem, length($1) + 1)
						ELSE elem
					END
				), '[]'::jsonb)
				FROM jsonb_array_elements_text(pm.source_links) AS elem
			),
			updated_at = now()
			WHERE ($5::uuid IS NULL OR EXISTS (
				SELECT 1 FROM projects p WHERE p.id = pm.project_id AND p.space_id = $5::uuid
			))
			  AND EXISTS (
				SELECT 1
				FROM jsonb_array_elements_text(pm.source_links) AS elem
				WHERE elem = $1 OR elem LIKE $3 ESCAPE '\' OR elem LIKE $4 ESCAPE '\'
			  )
		`, oldBase, newBase, anchorLike, slashLike, spaceParam)
		if err != nil {
			return false, fmt.Errorf("projects: rewrite moved project_memory source_links: %w", err)
		}
		totalUpdated += tagMem.RowsAffected()
	}

	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("projects: commit move uri rewrite tx: %w", err)
	}

	return totalUpdated > 0, nil
}

func buildStaleReason(evt *extsdk.DomainEvent, sourceURI string) string {
	var rev string
	if len(evt.Data) > 0 {
		var payload struct {
			SHA256    string `json:"sha256"`
			SourceRev string `json:"source_rev"`
			Rev       string `json:"rev"`
			VersionNo int    `json:"version_no"`
		}
		if json.Unmarshal(evt.Data, &payload) == nil {
			switch {
			case strings.TrimSpace(payload.SourceRev) != "":
				rev = strings.TrimSpace(payload.SourceRev)
			case strings.TrimSpace(payload.Rev) != "":
				rev = strings.TrimSpace(payload.Rev)
			case strings.TrimSpace(payload.SHA256) != "":
				rev = strings.TrimSpace(payload.SHA256)
				if len(rev) > 12 {
					rev = rev[:12]
				}
			case payload.VersionNo > 0:
				rev = fmt.Sprintf("v%d", payload.VersionNo)
			}
		}
	}
	if rev != "" {
		return fmt.Sprintf("source changed (%s, rev=%s): %s", evt.Type, rev, sourceURI)
	}
	return fmt.Sprintf("source changed (%s): %s", evt.Type, sourceURI)
}

func (s *Service) publishEvent(ctx context.Context, evtType, orgID, spaceID, subjectURI string, data any) {
	if s == nil || s.bus == nil {
		return
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		Type:       evtType,
		Source:     "/modules/projects",
		OrgID:      orgID,
		SpaceID:    spaceID,
		SubjectURI: subjectURI,
		Data:       raw,
	})
}

func hasSpaceReadPerm(perm string) bool {
	switch strings.ToLower(strings.TrimSpace(perm)) {
	case "read", "write", "admin":
		return true
	default:
		return false
	}
}

func hasSpaceWritePerm(perm string) bool {
	switch strings.ToLower(strings.TrimSpace(perm)) {
	case "write", "admin":
		return true
	default:
		return false
	}
}

func isRecognizedUserRole(role string) bool {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner", "admin", "fde", "member", "viewer":
		return true
	default:
		return false
	}
}

func projectResourceURI(spaceSlug, projectID string) string {
	if spaceSlug == "" {
		spaceSlug = "default"
	}
	return fmt.Sprintf("fdb://%s/ext:projects/project/%s", spaceSlug, projectID)
}

func memoryResourceURI(spaceSlug, memoryID string) string {
	if spaceSlug == "" {
		spaceSlug = "default"
	}
	return fmt.Sprintf("fdb://%s/ext:projects/memory/%s", spaceSlug, memoryID)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanProject(row rowScanner) (*Project, error) {
	var p Project
	var policyRaw []byte
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.SpaceSlug, &p.Slug, &p.Name, &p.BriefMD,
		&p.Status, &p.Visibility, &p.OwnerID, &policyRaw,
		&p.MemoryVersion, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return nil, err
	}
	var policy ContextPolicy
	if len(policyRaw) > 0 {
		_ = json.Unmarshal(policyRaw, &policy)
	}
	p.ContextPolicy = policy.Normalize()
	p.CreatedAt = p.CreatedAt.UTC()
	p.UpdatedAt = p.UpdatedAt.UTC()
	return &p, nil
}

func scanMemory(row rowScanner) (*ProjectMemory, error) {
	var m ProjectMemory
	var sourcesRaw []byte
	var approvedAt, expiresAt *time.Time
	if err := row.Scan(
		&m.ID, &m.OrgID, &m.ProjectID, &m.Kind, &m.Title, &m.ContentMD,
		&m.Status, &m.Authority, &m.Confidence, &sourcesRaw, &m.SupersedesID,
		&m.Version, &m.Stale, &m.StaleReason, &m.ProposedBy,
		&m.ApprovedBy, &approvedAt, &expiresAt, &m.CreatedAt, &m.UpdatedAt,
	); err != nil {
		return nil, err
	}
	m.SourceLinks = make([]string, 0)
	if len(sourcesRaw) > 0 {
		var parsed []string
		if json.Unmarshal(sourcesRaw, &parsed) == nil && parsed != nil {
			m.SourceLinks = parsed
		}
	}
	if approvedAt != nil {
		t := approvedAt.UTC()
		m.ApprovedAt = &t
	}
	if expiresAt != nil {
		t := expiresAt.UTC()
		m.ExpiresAt = &t
	}
	m.CreatedAt = m.CreatedAt.UTC()
	m.UpdatedAt = m.UpdatedAt.UTC()
	return &m, nil
}

func mapPGError(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s (%s)", ErrConflict, op, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s referenced resource missing (%s)", ErrNotFound, op, pgErr.ConstraintName)
		case "23514", "22P02":
			return fmt.Errorf("%w: %s (%s)", ErrInvalidInput, op, pgErr.Message)
		}
	}
	return fmt.Errorf("projects: %s: %w", op, err)
}
