package kb

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"path"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	maxHealthAttentionDocs      = 10
	attentionDocCandidateBuffer = 50
)

// HealthAttentionDoc represents a document due soon or overdue for review that the caller can read.
type HealthAttentionDoc struct {
	FileID          string     `json:"file_id"`
	RelPath         string     `json:"rel_path"`
	Name            string     `json:"name"`
	LifecycleStatus string     `json:"lifecycle_status"`
	ReviewState     string     `json:"review_state"`
	AuthorityTier   string     `json:"authority_tier"`
	OwnerID         string     `json:"owner_id,omitempty"`
	NextReviewAt    *time.Time `json:"next_review_at,omitempty"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

// SpaceKBHealth is the single-query aggregated health summary returned by GET /api/v1/spaces/{slug}/kb/health.
type SpaceKBHealth struct {
	SpaceSlug          string               `json:"space_slug"`
	TotalDocs          int                  `json:"total_docs"`
	PublishedDocs      int                  `json:"published_docs"`
	DraftDocs          int                  `json:"draft_docs"`
	InReviewDocs       int                  `json:"in_review_docs"`
	DeprecatedDocs     int                  `json:"deprecated_docs"`
	FreshnessRate      int                  `json:"freshness_rate"`
	ReviewDueCount     int                  `json:"review_due_count"`
	ReviewOverdueCount int                  `json:"review_overdue_count"`
	OpenGapsCount      int                  `json:"open_gaps_count"`
	AttentionDocs      []HealthAttentionDoc `json:"attention_docs"`
}

// GetSpaceKBHealth computes aggregated document health metrics for a space (or folder subtree)
// in a single PostgreSQL FILTER aggregate query, plus up to 10 ACL-filtered attention documents.
//
// Security invariants:
//   - open_gaps_count is non-zero ONLY for callers with Space PermAdmin (k-anonymized unique_askers >= 3);
//     regular members always receive 0.
//   - attention_docs strictly enforces EnforcePathACL per document so restricted files never leak.
func (s *VFSService) GetSpaceKBHealth(
	ctx context.Context,
	spaceSlug, folderPath string,
	caller CallerIdentity,
	l1SpacePerm string,
) (*SpaceKBHealth, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	normPath, err := normalizeParentPath(folderPath)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if normPath != "" {
		if _, err := s.EnforcePathACL(ctx, space.ID, normPath, true, caller, l1SpacePerm, ACLPermRead); err != nil {
			return nil, err
		}
	}

	isAdmin := aclPermRank(l1SpacePerm) >= aclPermRank(ACLPermAdmin)
	out := &SpaceKBHealth{
		SpaceSlug:     space.Slug,
		FreshnessRate: 100,
		AttentionDocs: []HealthAttentionDoc{},
	}

	// Single aggregated SQL query for all counts + admin-gated k-anonymous open_gaps_count.
	if normPath == "" {
		err = s.pool.QueryRow(ctx, `
			SELECT
				COUNT(*)::int AS total_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'published')::int AS published_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'draft')::int AS draft_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'in_review')::int AS in_review_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') IN ('deprecated', 'archived'))::int AS deprecated_docs,
				COUNT(*) FILTER (
					WHERE COALESCE(g.review_state, 'ok') = 'due_soon'
					  AND COALESCE(g.lifecycle_status, 'published') NOT IN ('deprecated', 'archived')
				)::int AS review_due_count,
				COUNT(*) FILTER (
					WHERE COALESCE(g.review_state, 'ok') = 'overdue'
					  AND COALESCE(g.lifecycle_status, 'published') NOT IN ('deprecated', 'archived')
				)::int AS review_overdue_count,
				CASE WHEN $2 THEN (
					SELECT COUNT(*)::int
					FROM kb_knowledge_gaps kg
					WHERE kg.space_id = $1::uuid
					  AND kg.status = 'open'
					  AND kg.unique_askers >= $3
				) ELSE 0 END AS open_gaps_count
			FROM space_files sf
			LEFT JOIN kb_doc_governance g ON g.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
		`, space.ID, isAdmin, KAnonymityMinAskers).Scan(
			&out.TotalDocs,
			&out.PublishedDocs,
			&out.DraftDocs,
			&out.InReviewDocs,
			&out.DeprecatedDocs,
			&out.ReviewDueCount,
			&out.ReviewOverdueCount,
			&out.OpenGapsCount,
		)
	} else {
		likePrefix := escapeLikePrefix(normPath) + "/%"
		err = s.pool.QueryRow(ctx, `
			SELECT
				COUNT(*)::int AS total_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'published')::int AS published_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'draft')::int AS draft_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') = 'in_review')::int AS in_review_docs,
				COUNT(*) FILTER (WHERE COALESCE(g.lifecycle_status, 'published') IN ('deprecated', 'archived'))::int AS deprecated_docs,
				COUNT(*) FILTER (
					WHERE COALESCE(g.review_state, 'ok') = 'due_soon'
					  AND COALESCE(g.lifecycle_status, 'published') NOT IN ('deprecated', 'archived')
				)::int AS review_due_count,
				COUNT(*) FILTER (
					WHERE COALESCE(g.review_state, 'ok') = 'overdue'
					  AND COALESCE(g.lifecycle_status, 'published') NOT IN ('deprecated', 'archived')
				)::int AS review_overdue_count,
				CASE WHEN $4 THEN (
					SELECT COUNT(*)::int
					FROM kb_knowledge_gaps kg
					WHERE kg.space_id = $1::uuid
					  AND kg.status = 'open'
					  AND kg.unique_askers >= $5
				) ELSE 0 END AS open_gaps_count
			FROM space_files sf
			LEFT JOIN kb_doc_governance g ON g.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND (sf.parent_path = $2 OR sf.rel_path LIKE $3 ESCAPE '\')
		`, space.ID, normPath, likePrefix, isAdmin, KAnonymityMinAskers).Scan(
			&out.TotalDocs,
			&out.PublishedDocs,
			&out.DraftDocs,
			&out.InReviewDocs,
			&out.DeprecatedDocs,
			&out.ReviewDueCount,
			&out.ReviewOverdueCount,
			&out.OpenGapsCount,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: aggregate space health: %w", err)
	}

	activeDocs := out.TotalDocs - out.DeprecatedDocs
	if activeDocs <= 0 {
		out.FreshnessRate = 100
	} else {
		freshDocs := activeDocs - out.ReviewDueCount - out.ReviewOverdueCount
		if freshDocs < 0 {
			freshDocs = 0
		}
		rate := int(math.Round(float64(freshDocs) * 100.0 / float64(activeDocs)))
		if rate < 0 {
			rate = 0
		}
		if rate > 100 {
			rate = 100
		}
		out.FreshnessRate = rate
	}

	// Fetch top review attention candidates and filter by caller's path ACL (capped at 10).
	var rows pgx.Rows
	if normPath == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.rel_path,
			       COALESCE(g.lifecycle_status, 'published'),
			       COALESCE(g.review_state, 'ok'),
			       COALESCE(g.authority_tier, 'standard'),
			       COALESCE(g.owner_id::text, ''),
			       g.next_review_at,
			       sf.updated_at
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND g.review_state IN ('overdue', 'due_soon')
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			ORDER BY CASE g.review_state WHEN 'overdue' THEN 0 ELSE 1 END,
			         g.next_review_at ASC NULLS LAST,
			         sf.updated_at ASC
			LIMIT $2
		`, space.ID, attentionDocCandidateBuffer)
	} else {
		likePrefix := escapeLikePrefix(normPath) + "/%"
		rows, err = s.pool.Query(ctx, `
			SELECT sf.id::text, sf.rel_path,
			       COALESCE(g.lifecycle_status, 'published'),
			       COALESCE(g.review_state, 'ok'),
			       COALESCE(g.authority_tier, 'standard'),
			       COALESCE(g.owner_id::text, ''),
			       g.next_review_at,
			       sf.updated_at
			FROM space_files sf
			JOIN kb_doc_governance g ON g.file_id = sf.id
			WHERE sf.space_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND (sf.parent_path = $2 OR sf.rel_path LIKE $3 ESCAPE '\')
			  AND g.review_state IN ('overdue', 'due_soon')
			  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
			ORDER BY CASE g.review_state WHEN 'overdue' THEN 0 ELSE 1 END,
			         g.next_review_at ASC NULLS LAST,
			         sf.updated_at ASC
			LIMIT $4
		`, space.ID, normPath, likePrefix, attentionDocCandidateBuffer)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: query attention docs: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		if len(out.AttentionDocs) >= maxHealthAttentionDocs {
			break
		}
		var doc HealthAttentionDoc
		var nextRev sql.NullTime
		if err := rows.Scan(
			&doc.FileID, &doc.RelPath, &doc.LifecycleStatus,
			&doc.ReviewState, &doc.AuthorityTier, &doc.OwnerID,
			&nextRev, &doc.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan attention doc: %w", err)
		}
		if _, aclErr := s.EnforcePathACL(ctx, space.ID, doc.RelPath, false, caller, l1SpacePerm, ACLPermRead); aclErr != nil {
			continue
		}
		doc.Name = path.Base(doc.RelPath)
		doc.UpdatedAt = doc.UpdatedAt.UTC()
		if nextRev.Valid {
			t := nextRev.Time.UTC()
			doc.NextReviewAt = &t
		}
		out.AttentionDocs = append(out.AttentionDocs, doc)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate attention docs: %w", err)
	}

	return out, nil
}
