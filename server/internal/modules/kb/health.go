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

// HealthSecurityAlert highlights a published/wider-scope document whose referenced source
// had its ACL tightened and now requires human desensitization review (ADR-0007 S1).
type HealthSecurityAlert struct {
	FileID    string    `json:"file_id"`
	RelPath   string    `json:"rel_path"`
	Name      string    `json:"name"`
	Reason    string    `json:"reason"`
	UpdatedAt time.Time `json:"updated_at"`
}

// SpaceKBHealth is the single-query aggregated health summary returned by GET /api/v1/spaces/{slug}/kb/health.
type SpaceKBHealth struct {
	SpaceSlug             string                `json:"space_slug"`
	TotalDocs             int                   `json:"total_docs"`
	PublishedDocs         int                   `json:"published_docs"`
	DraftDocs             int                   `json:"draft_docs"`
	InReviewDocs          int                   `json:"in_review_docs"`
	DeprecatedDocs        int                   `json:"deprecated_docs"`
	FreshnessRate         int                   `json:"freshness_rate"`
	ReviewDueCount        int                   `json:"review_due_count"`
	ReviewOverdueCount    int                   `json:"review_overdue_count"`
	OpenGapsCount         int                   `json:"open_gaps_count"`
	PendingProposalsCount int                   `json:"pending_proposals_count"`
	SecurityAlertsCount   int                   `json:"security_alerts_count"`
	AttentionDocs         []HealthAttentionDoc  `json:"attention_docs"`
	SecurityAlerts        []HealthSecurityAlert `json:"security_alerts"`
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
	// Preload space restricted ACL policies ONCE for the entire health summary (eliminates 70+ redundant DB lookups).
	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
	if err != nil {
		return nil, err
	}
	if normPath != "" {
		if len(policies) > 0 {
			eff, _ := evaluatePathWithPolicies(policies, normPath, true, caller, l1SpacePerm)
			if aclPermRank(eff) < aclPermRank(ACLPermRead) {
				return nil, ErrACLForbidden
			}
		} else if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermRead) {
			return nil, ErrACLForbidden
		}
	}

	isAdmin := aclPermRank(l1SpacePerm) >= aclPermRank(ACLPermAdmin)
	out := &SpaceKBHealth{
		SpaceSlug:      space.Slug,
		FreshnessRate:  100,
		AttentionDocs:  []HealthAttentionDoc{},
		SecurityAlerts: []HealthSecurityAlert{},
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
		if len(policies) > 0 {
			eff, _ := evaluatePathWithPolicies(policies, doc.RelPath, false, caller, l1SpacePerm)
			if aclPermRank(eff) < aclPermRank(ACLPermRead) {
				continue
			}
		} else if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermRead) {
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

	// Count pending proposals (ACL-filtered) & query S1 desensitization security alerts (ACL-filtered).
	if s.hasProposalsTable(ctx) {
		if len(policies) == 0 {
			if normPath == "" {
				_ = s.pool.QueryRow(ctx, `
					SELECT COUNT(*)::int FROM kb_proposals
					WHERE space_id = $1::uuid AND status = 'pending'
				`, space.ID).Scan(&out.PendingProposalsCount)
			} else {
				likePrefix := escapeLikePrefix(normPath) + "/%"
				_ = s.pool.QueryRow(ctx, `
					SELECT COUNT(*)::int FROM kb_proposals
					WHERE space_id = $1::uuid AND status = 'pending'
					  AND (target_rel_path = $2 OR target_rel_path LIKE $3 ESCAPE '\')
				`, space.ID, normPath, likePrefix).Scan(&out.PendingProposalsCount)
			}
		} else {
			var pRows pgx.Rows
			var pErr error
			if normPath == "" {
				pRows, pErr = s.pool.Query(ctx, `
					SELECT target_rel_path FROM kb_proposals
					WHERE space_id = $1::uuid AND status = 'pending'
				`, space.ID)
			} else {
				likePrefix := escapeLikePrefix(normPath) + "/%"
				pRows, pErr = s.pool.Query(ctx, `
					SELECT target_rel_path FROM kb_proposals
					WHERE space_id = $1::uuid AND status = 'pending'
					  AND (target_rel_path = $2 OR target_rel_path LIKE $3 ESCAPE '\')
				`, space.ID, normPath, likePrefix)
			}
			if pErr == nil {
				defer pRows.Close()
				for pRows.Next() {
					var tp string
					if err := pRows.Scan(&tp); err != nil {
						continue
					}
					eff, _ := evaluatePathWithPolicies(policies, tp, false, caller, l1SpacePerm)
					if aclPermRank(eff) >= aclPermRank(ACLPermRead) {
						out.PendingProposalsCount++
					}
				}
			}
		}
	}

	secRows, secErr := s.pool.Query(ctx, `
		SELECT sf.id::text, sf.rel_path, COALESCE(g.security_review_reason, ''), g.updated_at
		FROM kb_doc_governance g
		JOIN space_files sf ON sf.id = g.file_id
		WHERE g.space_id = $1::uuid
		  AND sf.deleted_at IS NULL
		  AND g.security_review_required = true
		ORDER BY g.updated_at DESC
		LIMIT 20
	`, space.ID)
	if secErr == nil {
		defer secRows.Close()
		for secRows.Next() {
			var a HealthSecurityAlert
			if scanErr := secRows.Scan(&a.FileID, &a.RelPath, &a.Reason, &a.UpdatedAt); scanErr != nil {
				continue
			}
			if len(policies) > 0 {
				eff, _ := evaluatePathWithPolicies(policies, a.RelPath, false, caller, l1SpacePerm)
				if aclPermRank(eff) < aclPermRank(ACLPermRead) {
					continue
				}
			} else if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermRead) {
				continue
			}
			a.Name = path.Base(a.RelPath)
			a.UpdatedAt = a.UpdatedAt.UTC()
			out.SecurityAlerts = append(out.SecurityAlerts, a)
		}
		out.SecurityAlertsCount = len(out.SecurityAlerts)
	}

	return out, nil
}
