package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ProposeMemory creates a new structured memory proposal.
// Governance invariant: status is ALWAYS forced to 'proposed' and never auto-activated.
func (s *Service) ProposeMemory(ctx context.Context, in ProposeMemoryInput) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if !IsValidMemoryKind(kind) {
		return nil, fmt.Errorf("%w: invalid memory kind %q", ErrInvalidInput, in.Kind)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	contentMD := strings.TrimSpace(in.ContentMD)
	if contentMD == "" {
		return nil, fmt.Errorf("%w: content_md is required", ErrInvalidInput)
	}

	authority := strings.ToLower(strings.TrimSpace(in.Authority))
	if authority == "" {
		authority = AuthorityAgent
	}
	if !IsValidAuthority(authority) {
		return nil, fmt.Errorf("%w: invalid authority %q", ErrInvalidInput, in.Authority)
	}

	confidence := float32(0.5)
	if in.Confidence != nil {
		if *in.Confidence < 0 || *in.Confidence > 1 {
			return nil, fmt.Errorf("%w: confidence must be in [0, 1]", ErrInvalidInput)
		}
		confidence = *in.Confidence
	}

	cleanSources := make([]string, 0, len(in.SourceLinks))
	seenSources := make(map[string]struct{}, len(in.SourceLinks))
	for _, rawURI := range in.SourceLinks {
		uri := strings.TrimSpace(rawURI)
		if uri == "" {
			continue
		}
		if err := ValidateTargetURI(uri); err != nil {
			return nil, fmt.Errorf("%w: source_links item %q: %v", ErrInvalidInput, rawURI, err)
		}
		if _, dup := seenSources[uri]; !dup {
			seenSources[uri] = struct{}{}
			cleanSources = append(cleanSources, uri)
		}
	}
	sourcesJSON, err := json.Marshal(cleanSources)
	if err != nil {
		return nil, fmt.Errorf("projects: marshal source_links: %w", err)
	}

	var proposedByArg any
	if pb := strings.TrimSpace(in.ProposedBy); pb != "" {
		if _, err := uuid.Parse(pb); err != nil {
			return nil, fmt.Errorf("%w: invalid proposed_by", ErrInvalidInput)
		}
		proposedByArg = pb
	}

	var orgID, spaceID, spaceSlug string
	var allowCrossRef bool
	if err := s.pool.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug, sp.allow_cross_ref
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
	`, in.ProjectID).Scan(&orgID, &spaceID, &spaceSlug, &allowCrossRef); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lookup project for propose memory: %w", err)
	}

	for _, uri := range cleanSources {
		if strings.HasPrefix(uri, extsdk.URIScheme) {
			parsed, parseErr := extsdk.ParseURI(uri)
			if parseErr != nil {
				return nil, fmt.Errorf("%w: invalid source_links URI %q: %v", ErrInvalidInput, uri, parseErr)
			}
			if parsed.Space != spaceSlug && !allowCrossRef {
				return nil, fmt.Errorf("%w: cross-space source link from space %q to %q is disallowed", ErrForbidden, spaceSlug, parsed.Space)
			}
		}
	}

	version := 1
	var supersedesArg any
	if sid := strings.TrimSpace(in.SupersedesID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid supersedes_id", ErrInvalidInput)
		}
		var prevVersion int
		if err := s.pool.QueryRow(ctx, `
			SELECT version FROM project_memory
			WHERE id = $1::uuid AND project_id = $2::uuid
		`, sid, in.ProjectID).Scan(&prevVersion); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, fmt.Errorf("%w: superseded memory %q not found in project", ErrNotFound, sid)
			}
			return nil, fmt.Errorf("projects: lookup superseded memory: %w", err)
		}
		supersedesArg = sid
		version = prevVersion + 1
	}

	parts := db.SplitSearchQuery(title + "\n" + contentMD)

	mem, err := scanMemory(s.pool.QueryRow(ctx, `
		INSERT INTO project_memory (
			org_id, project_id, kind, title, content_md,
			status, authority, confidence, source_links,
			supersedes_id, version, stale, stale_reason,
			search_tokens, proposed_by, expires_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5,
			'proposed', $6, $7, $8::jsonb,
			$9::uuid, $10, false, '',
			to_tsvector('simple', $11) || to_tsvector('english', $12),
			$13::uuid, $14
		)
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, orgID, in.ProjectID, kind, title, contentMD,
		authority, confidence, string(sourcesJSON),
		supersedesArg, version, parts.SimpleTerms, parts.EnglishTerms,
		proposedByArg, in.ExpiresAt))
	if err != nil {
		return nil, mapPGError("propose memory", err)
	}

	s.publishEvent(ctx, "ext.projects.memory.proposed", orgID, spaceID,
		memoryResourceURI(spaceSlug, mem.ID), map[string]any{
			"project_id": mem.ProjectID,
			"memory_id":  mem.ID,
			"kind":       mem.Kind,
			"status":     mem.Status,
		})

	return mem, nil
}

// ApproveMemory atomically approves a proposed memory inside a transaction with row locks:
//   - Sets status='active', approved_by, approved_at.
//   - If supersedes_id is set, marks the superseded active memory as 'superseded' and advances version.
//   - Increments projects.memory_version++.
func (s *Service) ApproveMemory(ctx context.Context, projectID, memoryID, approverID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	var approverArg any
	if aid := strings.TrimSpace(approverID); aid != "" {
		if _, err := uuid.Parse(aid); err != nil {
			return nil, fmt.Errorf("%w: invalid approver_id", ErrInvalidInput)
		}
		approverArg = aid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin approve memory tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Lock project first to establish deterministic lock ordering and serialize memory_version bumps.
	var orgID, spaceID, spaceSlug string
	var memVersion int
	if err := tx.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug, p.memory_version
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
		FOR UPDATE OF p
	`, projectID).Scan(&orgID, &spaceID, &spaceSlug, &memVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock project for approve: %w", err)
	}

	// Lock candidate memory row.
	var curStatus, supersedesID string
	var curVersion int
	if err := tx.QueryRow(ctx, `
		SELECT status, COALESCE(supersedes_id::text, ''), version
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
		FOR UPDATE
	`, memoryID, projectID).Scan(&curStatus, &supersedesID, &curVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock memory for approve: %w", err)
	}

	if curStatus != MemoryStatusProposed {
		return nil, fmt.Errorf("%w: memory %q is in status %q, expected %q", ErrInvalidState, memoryID, curStatus, MemoryStatusProposed)
	}

	newVersion := curVersion
	if supersedesID != "" {
		var oldVersion int
		var oldStatus string
		if err := tx.QueryRow(ctx, `
			SELECT version, status
			FROM project_memory
			WHERE id = $1::uuid AND project_id = $2::uuid
			FOR UPDATE
		`, supersedesID, projectID).Scan(&oldVersion, &oldStatus); err == nil {
			if oldVersion+1 > newVersion {
				newVersion = oldVersion + 1
			}
			if oldStatus == MemoryStatusActive {
				if _, err := tx.Exec(ctx, `
					UPDATE project_memory
					SET status = 'superseded',
					    updated_at = now()
					WHERE id = $1::uuid AND project_id = $2::uuid
				`, supersedesID, projectID); err != nil {
					return nil, fmt.Errorf("projects: supersede old memory: %w", err)
				}
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("projects: lock superseded memory: %w", err)
		}
	}

	now := time.Now().UTC()
	approved, err := scanMemory(tx.QueryRow(ctx, `
		UPDATE project_memory
		SET status = 'active',
		    version = $3,
		    approved_by = $4::uuid,
		    approved_at = $5,
		    updated_at = $5
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, memoryID, projectID, newVersion, approverArg, now))
	if err != nil {
		return nil, fmt.Errorf("projects: activate memory: %w", err)
	}

	nextProjectVersion := memVersion + 1
	if _, err := tx.Exec(ctx, `
		UPDATE projects
		SET memory_version = $2,
		    updated_at = $3
		WHERE id = $1::uuid
	`, projectID, nextProjectVersion, now); err != nil {
		return nil, fmt.Errorf("projects: increment memory_version: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit approve memory: %w", err)
	}

	s.publishEvent(ctx, "ext.projects.memory.approved", orgID, spaceID,
		memoryResourceURI(spaceSlug, approved.ID), map[string]any{
			"project_id":     projectID,
			"memory_id":      approved.ID,
			"memory_version": nextProjectVersion,
			"supersedes_id":  approved.SupersedesID,
		})

	return approved, nil
}

// RejectMemory transitions a proposed memory to 'rejected' without bumping projects.memory_version.
func (s *Service) RejectMemory(ctx context.Context, projectID, memoryID, reviewerID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	var reviewerArg any
	if rid := strings.TrimSpace(reviewerID); rid != "" {
		if _, err := uuid.Parse(rid); err != nil {
			return nil, fmt.Errorf("%w: invalid reviewer_id", ErrInvalidInput)
		}
		reviewerArg = rid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin reject memory tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var curStatus string
	if err := tx.QueryRow(ctx, `
		SELECT status
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
		FOR UPDATE
	`, memoryID, projectID).Scan(&curStatus); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock memory for reject: %w", err)
	}
	if curStatus != MemoryStatusProposed {
		return nil, fmt.Errorf("%w: memory %q is in status %q, expected %q", ErrInvalidState, memoryID, curStatus, MemoryStatusProposed)
	}

	rejected, err := scanMemory(tx.QueryRow(ctx, `
		UPDATE project_memory
		SET status = 'rejected',
		    approved_by = COALESCE($3::uuid, approved_by),
		    updated_at = now()
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, memoryID, projectID, reviewerArg))
	if err != nil {
		return nil, fmt.Errorf("projects: reject memory: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit reject memory: %w", err)
	}
	return rejected, nil
}

// ArchiveMemory transitions an active or proposed memory to 'archived'.
// If an active memory is archived, projects.memory_version is incremented atomically so Context Packs invalidate cleanly.
func (s *Service) ArchiveMemory(ctx context.Context, projectID, memoryID, actorID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}
	if aid := strings.TrimSpace(actorID); aid != "" {
		if _, err := uuid.Parse(aid); err != nil {
			return nil, fmt.Errorf("%w: invalid actor_id", ErrInvalidInput)
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin archive memory tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var orgID, spaceID, spaceSlug string
	var memVersion int
	if err := tx.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug, p.memory_version
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
		FOR UPDATE OF p
	`, projectID).Scan(&orgID, &spaceID, &spaceSlug, &memVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock project for archive: %w", err)
	}

	var curStatus string
	if err := tx.QueryRow(ctx, `
		SELECT status
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
		FOR UPDATE
	`, memoryID, projectID).Scan(&curStatus); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock memory for archive: %w", err)
	}
	if curStatus != MemoryStatusActive && curStatus != MemoryStatusProposed {
		return nil, fmt.Errorf("%w: memory %q in status %q cannot be archived", ErrInvalidState, memoryID, curStatus)
	}

	now := time.Now().UTC()
	archived, err := scanMemory(tx.QueryRow(ctx, `
		UPDATE project_memory
		SET status = 'archived',
		    updated_at = $3
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, memoryID, projectID, now))
	if err != nil {
		return nil, fmt.Errorf("projects: archive memory: %w", err)
	}

	nextVersion := memVersion
	if curStatus == MemoryStatusActive {
		nextVersion = memVersion + 1
		if _, err := tx.Exec(ctx, `
			UPDATE projects
			SET memory_version = $2,
			    updated_at = $3
			WHERE id = $1::uuid
		`, projectID, nextVersion, now); err != nil {
			return nil, fmt.Errorf("projects: increment memory_version on archive: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit archive memory: %w", err)
	}

	s.publishEvent(ctx, "ext.projects.memory.archived", orgID, spaceID,
		memoryResourceURI(spaceSlug, archived.ID), map[string]any{
			"project_id":     projectID,
			"memory_id":      archived.ID,
			"memory_version": nextVersion,
		})

	return archived, nil
}

// GetMemory fetches a single memory entry scoped to projectID.
func (s *Service) GetMemory(ctx context.Context, projectID, memoryID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	mem, err := scanMemory(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, project_id::text, kind, title, content_md,
		       status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		       version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		       COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
	`, memoryID, projectID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: get memory: %w", err)
	}
	return mem, nil
}

// GetMemoryByID fetches a single memory entry by UUID without requiring projectID upfront.
func (s *Service) GetMemoryByID(ctx context.Context, memoryID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	mem, err := scanMemory(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, project_id::text, kind, title, content_md,
		       status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		       version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		       COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
		FROM project_memory
		WHERE id = $1::uuid
	`, memoryID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: get memory by id: %w", err)
	}
	return mem, nil
}

// ListMemories lists project memories matching filter. Always returns a non-nil slice.
func (s *Service) ListMemories(ctx context.Context, filter ListMemoriesFilter) ([]ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(filter.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	b := db.NewBuilder()
	queryParts := db.SplitSearchQuery(filter.Query)
	hasFTS := !queryParts.IsEmpty()

	if hasFTS {
		b.WriteString(`WITH lex_q AS (
			SELECT COALESCE(
				NULLIF(plainto_tsquery('simple', `)
		b.WriteArg(queryParts.SimpleTerms)
		b.WriteString(`), ''::tsquery) || NULLIF(plainto_tsquery('english', `)
		b.WriteArg(queryParts.EnglishTerms)
		b.WriteString(`), ''::tsquery),
				NULLIF(plainto_tsquery('simple', `)
		b.WriteArg(queryParts.SimpleTerms)
		b.WriteString(`), ''::tsquery),
				NULLIF(plainto_tsquery('english', `)
		b.WriteArg(queryParts.EnglishTerms)
		b.WriteString(`), ''::tsquery)
			) AS q
		) `)
	}

	b.WriteString(`
		SELECT m.id::text, m.org_id::text, m.project_id::text, m.kind, m.title, m.content_md,
		       m.status, m.authority, m.confidence, m.source_links, COALESCE(m.supersedes_id::text, ''),
		       m.version, m.stale, m.stale_reason, COALESCE(m.proposed_by::text, ''),
		       COALESCE(m.approved_by::text, ''), m.approved_at, m.expires_at, m.created_at, m.updated_at
		FROM project_memory m
	`)
	if hasFTS {
		b.WriteString(`, lex_q `)
	}
	b.WriteString(` WHERE m.project_id = `)
	b.WriteArg(filter.ProjectID)
	b.WriteString(`::uuid`)

	if status := strings.ToLower(strings.TrimSpace(filter.Status)); status != "" {
		if !IsValidMemoryStatus(status) {
			return nil, fmt.Errorf("%w: invalid memory status %q", ErrInvalidInput, filter.Status)
		}
		b.WriteString(` AND m.status = `)
		b.WriteArg(status)
	}
	if kind := strings.ToLower(strings.TrimSpace(filter.Kind)); kind != "" {
		if !IsValidMemoryKind(kind) {
			return nil, fmt.Errorf("%w: invalid memory kind %q", ErrInvalidInput, filter.Kind)
		}
		b.WriteString(` AND m.kind = `)
		b.WriteArg(kind)
	}
	if filter.StaleOnly {
		b.WriteString(` AND m.stale = true`)
	}
	if hasFTS {
		b.WriteString(` AND lex_q.q IS NOT NULL AND m.search_tokens @@ lex_q.q`)
		b.WriteString(` ORDER BY ts_rank_cd(m.search_tokens, lex_q.q) DESC, m.updated_at DESC, m.id ASC`)
	} else {
		b.WriteString(` ORDER BY m.created_at DESC, m.id ASC`)
	}

	querySQL, queryArgs := b.Build()
	rows, err := s.pool.Query(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, fmt.Errorf("projects: list memories: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectMemory, 0)
	for rows.Next() {
		mem, err := scanMemory(rows)
		if err != nil {
			return nil, fmt.Errorf("projects: scan memory: %w", err)
		}
		out = append(out, *mem)
	}
	return out, rows.Err()
}

// MarkStaleBySourceURI marks all active project_memory entries that cite sourceURI (exact or anchored)
// as stale=true with stale_reason, without EVER modifying their title or content_md.
func (s *Service) MarkStaleBySourceURI(ctx context.Context, sourceURI, reason string) (int64, error) {
	if err := s.requirePool(); err != nil {
		return 0, err
	}
	sourceURI = strings.TrimSpace(sourceURI)
	if sourceURI == "" {
		return 0, fmt.Errorf("%w: source_uri is required", ErrInvalidInput)
	}
	baseURI := stripURIAnchor(sourceURI)
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "source updated: " + sourceURI
	}

	anchorLike := escapeSQLLike(baseURI) + "#%"
	tag, err := s.pool.Exec(ctx, `
		UPDATE project_memory
		SET stale = true,
		    stale_reason = $3,
		    updated_at = now()
		WHERE status = 'active'
		  AND (
		      source_links @> jsonb_build_array($1::text)
		      OR source_links @> jsonb_build_array($2::text)
		      OR EXISTS (
		          SELECT 1
		          FROM jsonb_array_elements_text(source_links) AS elem
		          WHERE elem = $2 OR elem LIKE $4 ESCAPE '\'
		      )
		  )
	`, sourceURI, baseURI, reason, anchorLike)
	if err != nil {
		return 0, fmt.Errorf("projects: mark stale by source uri: %w", err)
	}

	affected := tag.RowsAffected()
	if affected > 0 {
		s.publishEvent(ctx, "ext.projects.memory.stale", "", "", sourceURI, map[string]any{
			"source_uri":     sourceURI,
			"reason":         reason,
			"affected_count": affected,
		})
	}
	return affected, nil
}

// MarkStaleBySourceURIPrefix marks all active project_memory entries whose source_links
// cite prefixURI or any nested path/anchor beneath it (e.g. folder soft-deletes).
func (s *Service) MarkStaleBySourceURIPrefix(ctx context.Context, prefixURI, reason string) (int64, error) {
	if err := s.requirePool(); err != nil {
		return 0, err
	}
	baseURI := strings.TrimRight(stripURIAnchor(strings.TrimSpace(prefixURI)), "/")
	if baseURI == "" {
		return 0, nil
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "source updated: " + baseURI
	}
	escapedBase := escapeSQLLike(baseURI)
	slashLike := escapedBase + "/%"
	anchorLike := escapedBase + "#%"
	tag, err := s.pool.Exec(ctx, `
		UPDATE project_memory
		SET stale = true,
		    stale_reason = $2,
		    updated_at = now()
		WHERE status = 'active'
		  AND EXISTS (
		      SELECT 1
		      FROM jsonb_array_elements_text(source_links) AS elem
		      WHERE elem = $1
		         OR elem LIKE $3 ESCAPE '\'
		         OR elem LIKE $4 ESCAPE '\'
		  )
	`, baseURI, reason, slashLike, anchorLike)
	if err != nil {
		return 0, fmt.Errorf("projects: mark stale by source uri prefix: %w", err)
	}
	affected := tag.RowsAffected()
	if affected > 0 {
		s.publishEvent(ctx, "ext.projects.memory.stale", "", "", baseURI, map[string]any{
			"source_uri":     baseURI,
			"reason":         reason,
			"affected_count": affected,
		})
	}
	return affected, nil
}
