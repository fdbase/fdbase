package kb

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	maxUnifiedDiffBytes = 16 * 1024
	maxFTSContentRunes  = 64 * 1024
)

// DocGovernance is the full enterprise governance record anchored to space_files.id.
type DocGovernance struct {
	FileID             string          `json:"file_id"`
	SpaceID            string          `json:"space_id"`
	SpaceSlug          string          `json:"space_slug"`
	RelPath            string          `json:"rel_path"`
	CanonicalURI       string          `json:"canonical_uri"`
	LifecycleStatus    string          `json:"lifecycle_status"`
	PublishedVersionNo *int            `json:"published_version_no,omitempty"`
	PublishedSHA256    string          `json:"published_sha256,omitempty"`
	PublishedAt        *time.Time      `json:"published_at,omitempty"`
	PublishedBy        string          `json:"published_by,omitempty"`
	CandidateVersionNo *int            `json:"candidate_version_no,omitempty"`
	PendingApprovalID  string          `json:"pending_approval_id,omitempty"`
	OwnerID            string          `json:"owner_id,omitempty"`
	ReviewCycleDays    *int            `json:"review_cycle_days,omitempty"`
	LastVerifiedAt     *time.Time      `json:"last_verified_at,omitempty"`
	NextReviewAt       *time.Time      `json:"next_review_at,omitempty"`
	ReviewState        string          `json:"review_state"`
	AuthorityTier      string          `json:"authority_tier"`
	ACLScopeID         string          `json:"acl_scope_id,omitempty"`
	AllowedPrincipals  []string        `json:"allowed_principals,omitempty"`
	InjectionRisk      string          `json:"injection_risk"`
	InjectionSignals   json.RawMessage `json:"injection_signals,omitempty"`
	Tags               []FileTag       `json:"tags,omitempty"`
	UpdatedAt          time.Time       `json:"updated_at"`
}

// ListGovernanceFilter filters GET /api/v1/spaces/{slug}/kb/governance.
type ListGovernanceFilter struct {
	LifecycleStatus string
	ReviewState     string
	OwnerID         string
	Tag             string
	Limit           int
	Offset          int
}

// PatchGovernanceInput updates document governance metadata (owner, review SLA, authority tier, tags).
type PatchGovernanceInput struct {
	OwnerID         *string        `json:"owner_id,omitempty"`
	ReviewCycleDays *int           `json:"review_cycle_days,omitempty"`
	AuthorityTier   *string        `json:"authority_tier,omitempty"`
	Tags            []FileTagInput `json:"tags,omitempty"`
	ReplaceTags     bool           `json:"-"`
}

// PublishDocInput configures POST /api/v1/spaces/{slug}/files/publish.
type PublishDocInput struct {
	Path            string `json:"path"`
	PublishPolicy   string `json:"publish_policy,omitempty"` // "direct_publish" | "require_hitl_approval"
	Note            string `json:"note,omitempty"`
	ReviewCycleDays *int   `json:"review_cycle_days,omitempty"`
	AuthorityTier   string `json:"authority_tier,omitempty"`
	OwnerID         string `json:"owner_id,omitempty"`
}

// PublishDocResult is returned by PublishDocument.
type PublishDocResult struct {
	Governance      *DocGovernance `json:"governance"`
	ApprovalID      string         `json:"approval_id,omitempty"`
	Status          string         `json:"status"`
	DirectPublished bool           `json:"direct_published"`
	DiffSummary     string         `json:"diff_summary,omitempty"`
}

// VerifyDocInput configures POST /api/v1/spaces/{slug}/files/verify.
type VerifyDocInput struct {
	Path            string `json:"path"`
	Note            string `json:"note,omitempty"`
	ReviewCycleDays *int   `json:"review_cycle_days,omitempty"`
}

// DeprecateDocInput configures POST /api/v1/spaces/{slug}/files/deprecate.
type DeprecateDocInput struct {
	Path            string `json:"path"`
	TargetStatus    string `json:"target_status,omitempty"` // "deprecated" | "archived"
	Reason          string `json:"reason,omitempty"`
	RequireApproval *bool  `json:"require_approval,omitempty"`
}

// DeprecateDocResult is returned by DeprecateDocument.
type DeprecateDocResult struct {
	Governance *DocGovernance `json:"governance"`
	ApprovalID string         `json:"approval_id,omitempty"`
	Status     string         `json:"status"`
}

// SweepReviewSLAResult summarizes one multi-replica-safe SLA review sweep tick.
type SweepReviewSLAResult struct {
	DueSoonCount   int      `json:"due_soon_count"`
	OverdueCount   int      `json:"overdue_count"`
	DueSoonFileIDs []string `json:"due_soon_file_ids,omitempty"`
	OverdueFileIDs []string `json:"overdue_file_ids,omitempty"`
}

type kbPublishApprovalPayload struct {
	FileID             string `json:"file_id"`
	SpaceID            string `json:"space_id"`
	SpaceSlug          string `json:"space_slug"`
	RelPath            string `json:"rel_path"`
	CandidateVersionNo int    `json:"candidate_version_no"`
	CandidateSHA256    string `json:"candidate_sha256"`
	RequestedBy        string `json:"requested_by,omitempty"`
	Note               string `json:"note,omitempty"`
}

type kbDeprecateApprovalPayload struct {
	FileID       string `json:"file_id"`
	SpaceID      string `json:"space_id"`
	SpaceSlug    string `json:"space_slug"`
	RelPath      string `json:"rel_path"`
	TargetStatus string `json:"target_status"`
	RequestedBy  string `json:"requested_by,omitempty"`
	Reason       string `json:"reason,omitempty"`
}

// BuildDocSourceURI constructs the canonical v0.9 enterprise KB document URI.
func BuildDocSourceURI(spaceSlug, fileID string) string {
	return fmt.Sprintf("fdb://%s/kb/doc/%s", spaceSlug, fileID)
}

func (s *VFSService) hasGovernanceTables(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	s.govTablesMu.RLock()
	if s.hasGovTables {
		s.govTablesMu.RUnlock()
		return true
	}
	if !s.govTablesChecked.IsZero() && time.Since(s.govTablesChecked) < 10*time.Second {
		s.govTablesMu.RUnlock()
		return false
	}
	s.govTablesMu.RUnlock()

	var cnt int
	err := s.pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM information_schema.tables
		WHERE table_schema = current_schema()
		  AND table_name IN ('kb_doc_governance', 'kb_acl_policies', 'kb_acl_entries', 'space_file_fts')
	`).Scan(&cnt)
	hasAll := err == nil && cnt == 4

	s.govTablesMu.Lock()
	s.hasGovTables = hasAll
	s.govTablesChecked = time.Now()
	s.govTablesMu.Unlock()
	return hasAll
}

// syncGovernanceOnFileUpsert maintains the dual-track draft state when a file is created or edited.
//   - Fresh file: creates kb_doc_governance(lifecycle_status='draft', candidate_version_no=v) & space_file_fts(draft)
//     and emits kb.doc.draft_created.
//   - Existing file: transitions working status to 'draft' and updates candidate_version_no=v while
//     PRESERVING published_version_no / published_sha256 / published_at / published_by intact!
func (s *VFSService) syncGovernanceOnFileUpsert(
	ctx context.Context,
	space spaceRecord,
	sf *SpaceFile,
	rawContent []byte,
	actorID string,
	isNewFile bool,
) {
	if s == nil || s.pool == nil || sf == nil || !s.hasGovernanceTables(ctx) {
		return
	}

	scopeID, principals, aclErr := s.ComputeAllowedPrincipals(ctx, space, sf.RelPath)
	if aclErr != nil {
		principals = []string{"space:" + space.ID}
	}

	var prevStatus string
	var publishedVer sql.NullInt32
	err := s.pool.QueryRow(ctx, `
		SELECT lifecycle_status, published_version_no
		FROM kb_doc_governance
		WHERE file_id = $1::uuid
	`, sf.ID).Scan(&prevStatus, &publishedVer)

	emitDraftCreated := isNewFile
	if errors.Is(err, pgx.ErrNoRows) {
		emitDraftCreated = true
		_, _ = s.pool.Exec(ctx, `
			INSERT INTO kb_doc_governance (
				file_id, space_id, lifecycle_status, candidate_version_no,
				owner_id, acl_scope_id, updated_at
			)
			VALUES ($1::uuid, $2::uuid, 'draft', $3, $4::uuid, $5::uuid, now())
			ON CONFLICT (file_id) DO NOTHING
		`, sf.ID, space.ID, sf.VersionNo, nullableUUID(actorID), nullableUUID(scopeID))
	} else if err == nil {
		if prevStatus == LifecyclePublished || prevStatus == LifecycleDeprecated || prevStatus == LifecycleArchived {
			emitDraftCreated = true
		}
		// Keep published_version_no / published_sha256 untouched!
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_doc_governance
			SET lifecycle_status = 'draft',
			    candidate_version_no = $2,
			    pending_approval_id = NULL,
			    acl_scope_id = $3::uuid,
			    updated_at = now()
			WHERE file_id = $1::uuid
		`, sf.ID, sf.VersionNo, nullableUUID(scopeID))
	}

	// Update space_file_fts:
	// - If the doc already has a published snapshot, keep space_file_fts serving the published snapshot
	//   (only refresh rel_path / acl_scope_id / allowed_principals).
	// - Otherwise, index the current draft with lifecycle_status='draft'.
	if publishedVer.Valid {
		_, _ = s.pool.Exec(ctx, `
			UPDATE space_file_fts
			SET rel_path = $2, acl_scope_id = $3::uuid, allowed_principals = $4::text[], updated_at = now()
			WHERE file_id = $1::uuid
		`, sf.ID, sf.RelPath, nullableUUID(scopeID), principals)
	} else {
		s.upsertFileFTS(ctx, space, sf.ID, sf.RelPath, LifecycleDraft, scopeID, principals, rawContent)
	}

	if emitDraftCreated {
		s.publishGovernanceEvent(ctx, EventKBDocDraftCreated, space, sf.ID, sf.RelPath, map[string]any{
			"file_id":              sf.ID,
			"space_id":             space.ID,
			"space_slug":           space.Slug,
			"rel_path":             sf.RelPath,
			"lifecycle_status":     LifecycleDraft,
			"candidate_version_no": sf.VersionNo,
			"published_version_no": nullableInt32Ptr(publishedVer),
			"actor_id":             actorID,
		})
	}
}

func (s *VFSService) upsertFileFTS(
	ctx context.Context,
	space spaceRecord,
	fileID, relPath, lifecycleStatus, scopeID string,
	principals []string,
	content []byte,
) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return
	}
	if principals == nil {
		principals = []string{"space:" + space.ID}
	}
	title := extractDocumentTitle(relPath, content)
	bodyText := sanitizeTextForFTS(content)
	excerpt := truncatePluginSnippet(bodyText, 320)
	tokenSource := strings.TrimSpace(title + " " + relPath + " " + bodyText)

	_, _ = s.pool.Exec(ctx, `
		INSERT INTO space_file_fts (
			file_id, space_id, rel_path, title, lifecycle_status,
			acl_scope_id, allowed_principals, excerpt, search_tokens, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5,
			$6::uuid, $7::text[], $8, to_tsvector('simple', $9), now()
		)
		ON CONFLICT (file_id) DO UPDATE SET
			rel_path = EXCLUDED.rel_path,
			title = EXCLUDED.title,
			lifecycle_status = EXCLUDED.lifecycle_status,
			acl_scope_id = EXCLUDED.acl_scope_id,
			allowed_principals = EXCLUDED.allowed_principals,
			excerpt = EXCLUDED.excerpt,
			search_tokens = EXCLUDED.search_tokens,
			updated_at = now()
	`, fileID, space.ID, relPath, title, lifecycleStatus, nullableUUID(scopeID), principals, excerpt, tokenSource)
}

// GetFileGovernance returns the governance record for relPath (creating a default row if the file exists without one).
func (s *VFSService) GetFileGovernance(ctx context.Context, spaceSlug, relPath string) (*DocGovernance, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly || sf == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	return s.getOrInitDocGovernance(ctx, space, sf)
}

func (s *VFSService) getOrInitDocGovernance(ctx context.Context, space spaceRecord, sf *SpaceFile) (*DocGovernance, error) {
	gov, err := s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
	if err == nil {
		return gov, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	scopeID, principals, _ := s.ComputeAllowedPrincipals(ctx, space, sf.RelPath)
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO kb_doc_governance (file_id, space_id, lifecycle_status, owner_id, acl_scope_id, updated_at)
		VALUES ($1::uuid, $2::uuid, 'draft', $3::uuid, $4::uuid, now())
		ON CONFLICT (file_id) DO NOTHING
	`, sf.ID, space.ID, nullableUUID(sf.UpdatedBy), nullableUUID(scopeID)); err != nil {
		return nil, fmt.Errorf("kb: init kb_doc_governance: %w", err)
	}
	gov, err = s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
	if err != nil {
		return nil, err
	}
	if len(gov.AllowedPrincipals) == 0 {
		gov.AllowedPrincipals = principals
	}
	return gov, nil
}

func (s *VFSService) loadDocGovernanceByFileID(ctx context.Context, space spaceRecord, fileID, relPath string) (*DocGovernance, error) {
	var (
		gov          DocGovernance
		pubVer       sql.NullInt32
		pubAt        sql.NullTime
		candVer      sql.NullInt32
		reviewDays   sql.NullInt32
		lastVerified sql.NullTime
		nextReview   sql.NullTime
		principals   []string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT g.file_id::text, g.space_id::text, f.rel_path,
		       g.lifecycle_status, g.published_version_no, COALESCE(g.published_sha256, ''),
		       g.published_at, COALESCE(g.published_by::text, ''),
		       g.candidate_version_no, COALESCE(g.pending_approval_id::text, ''),
		       COALESCE(g.owner_id::text, ''), g.review_cycle_days,
		       g.last_verified_at, g.next_review_at, g.review_state,
		       g.authority_tier, COALESCE(g.acl_scope_id::text, ''),
		       g.injection_risk, g.injection_signals, g.updated_at,
		       COALESCE(fts.allowed_principals, '{}'::text[])
		FROM kb_doc_governance g
		JOIN space_files f ON f.id = g.file_id
		LEFT JOIN space_file_fts fts ON fts.file_id = g.file_id
		WHERE g.file_id = $1::uuid AND g.space_id = $2::uuid
	`, fileID, space.ID).Scan(
		&gov.FileID, &gov.SpaceID, &gov.RelPath,
		&gov.LifecycleStatus, &pubVer, &gov.PublishedSHA256,
		&pubAt, &gov.PublishedBy,
		&candVer, &gov.PendingApprovalID,
		&gov.OwnerID, &reviewDays,
		&lastVerified, &nextReview, &gov.ReviewState,
		&gov.AuthorityTier, &gov.ACLScopeID,
		&gov.InjectionRisk, &gov.InjectionSignals, &gov.UpdatedAt,
		&principals,
	)
	if err != nil {
		return nil, err
	}
	if gov.RelPath == "" {
		gov.RelPath = relPath
	}
	gov.SpaceSlug = space.Slug
	gov.CanonicalURI = BuildDocSourceURI(space.Slug, gov.FileID)
	gov.PublishedVersionNo = nullableInt32Ptr(pubVer)
	gov.CandidateVersionNo = nullableInt32Ptr(candVer)
	gov.ReviewCycleDays = nullableInt32Ptr(reviewDays)
	if pubAt.Valid {
		t := pubAt.Time.UTC()
		gov.PublishedAt = &t
	}
	if lastVerified.Valid {
		t := lastVerified.Time.UTC()
		gov.LastVerifiedAt = &t
	}
	if nextReview.Valid {
		t := nextReview.Time.UTC()
		gov.NextReviewAt = &t
	}
	gov.UpdatedAt = gov.UpdatedAt.UTC()
	if len(principals) == 0 {
		_, computed, _ := s.ComputeAllowedPrincipals(ctx, space, gov.RelPath)
		principals = computed
	}
	gov.AllowedPrincipals = principals
	tags, _ := s.listFileTags(ctx, gov.FileID)
	gov.Tags = tags
	return &gov, nil
}

// ListSpaceGovernance lists document governance rows in spaceSlug filtered by lifecycle_status/review_state/owner_id/tag
// and pruned by the caller's effective ACL.
func (s *VFSService) ListSpaceGovernance(ctx context.Context, spaceSlug string, f ListGovernanceFilter, caller *CallerIdentity, l1SpacePerm string) ([]DocGovernance, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	offset := f.Offset
	if offset < 0 {
		offset = 0
	}
	ownerFilter := strings.TrimSpace(f.OwnerID)
	if ownerFilter != "" {
		if _, err := uuid.Parse(ownerFilter); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_id", ErrInvalidInput)
		}
	}

	rows, err := s.pool.Query(ctx, `
		SELECT g.file_id::text, g.space_id::text, sf.rel_path,
		       g.lifecycle_status, g.published_version_no, COALESCE(g.published_sha256, ''),
		       g.published_at, COALESCE(g.published_by::text, ''),
		       g.candidate_version_no, COALESCE(g.pending_approval_id::text, ''),
		       COALESCE(g.owner_id::text, ''), g.review_cycle_days,
		       g.last_verified_at, g.next_review_at, g.review_state,
		       g.authority_tier, COALESCE(g.acl_scope_id::text, ''),
		       g.injection_risk, g.injection_signals, g.updated_at,
		       COALESCE(fts.allowed_principals, '{}'::text[])
		FROM kb_doc_governance g
		JOIN space_files sf ON sf.id = g.file_id AND sf.deleted_at IS NULL
		LEFT JOIN space_file_fts fts ON fts.file_id = g.file_id
		WHERE g.space_id = $1::uuid
		  AND ($2 = '' OR g.lifecycle_status = $2)
		  AND ($3 = '' OR g.review_state = $3)
		  AND ($4 = '' OR g.owner_id = $4::uuid)
		  AND (
			  $5 = '' OR EXISTS (
				  SELECT 1
				  FROM kb_file_tags t
				  LEFT JOIN kb_taxonomy_terms tm ON tm.id = t.term_id
				  WHERE t.file_id = g.file_id
				    AND (lower(t.tag_name) = lower($5) OR lower(COALESCE(tm.slug, '')) = lower($5))
			  )
		  )
		ORDER BY g.updated_at DESC
		LIMIT $6 OFFSET $7
	`, space.ID, strings.TrimSpace(f.LifecycleStatus), strings.TrimSpace(f.ReviewState), ownerFilter, strings.TrimSpace(f.Tag), limit, offset)
	if err != nil {
		return nil, fmt.Errorf("kb: list space governance: %w", err)
	}
	defer rows.Close()

	var policies []ACLPolicy
	if caller != nil {
		policies, err = s.loadSpaceRestrictedPolicies(ctx, space.ID)
		if err != nil {
			return nil, err
		}
	}

	out := make([]DocGovernance, 0)
	for rows.Next() {
		var (
			gov          DocGovernance
			pubVer       sql.NullInt32
			pubAt        sql.NullTime
			candVer      sql.NullInt32
			reviewDays   sql.NullInt32
			lastVerified sql.NullTime
			nextReview   sql.NullTime
			principals   []string
		)
		if err := rows.Scan(
			&gov.FileID, &gov.SpaceID, &gov.RelPath,
			&gov.LifecycleStatus, &pubVer, &gov.PublishedSHA256,
			&pubAt, &gov.PublishedBy,
			&candVer, &gov.PendingApprovalID,
			&gov.OwnerID, &reviewDays,
			&lastVerified, &nextReview, &gov.ReviewState,
			&gov.AuthorityTier, &gov.ACLScopeID,
			&gov.InjectionRisk, &gov.InjectionSignals, &gov.UpdatedAt,
			&principals,
		); err != nil {
			return nil, fmt.Errorf("kb: scan space governance: %w", err)
		}
		if caller != nil && len(policies) > 0 {
			eff, _ := evaluatePathWithPolicies(policies, gov.RelPath, false, *caller, l1SpacePerm)
			if aclPermRank(eff) < aclPermRank(ACLPermRead) {
				continue
			}
		}
		gov.SpaceSlug = space.Slug
		gov.CanonicalURI = BuildDocSourceURI(space.Slug, gov.FileID)
		gov.PublishedVersionNo = nullableInt32Ptr(pubVer)
		gov.CandidateVersionNo = nullableInt32Ptr(candVer)
		gov.ReviewCycleDays = nullableInt32Ptr(reviewDays)
		if pubAt.Valid {
			t := pubAt.Time.UTC()
			gov.PublishedAt = &t
		}
		if lastVerified.Valid {
			t := lastVerified.Time.UTC()
			gov.LastVerifiedAt = &t
		}
		if nextReview.Valid {
			t := nextReview.Time.UTC()
			gov.NextReviewAt = &t
		}
		gov.UpdatedAt = gov.UpdatedAt.UTC()
		gov.AllowedPrincipals = principals
		out = append(out, gov)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		tags, _ := s.listFileTags(ctx, out[i].FileID)
		out[i].Tags = tags
	}
	return out, nil
}

// PatchFileGovernance updates owner_id, review_cycle_days, authority_tier, and/or file tags.
func (s *VFSService) PatchFileGovernance(ctx context.Context, spaceSlug, relPath string, in PatchGovernanceInput) (*DocGovernance, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if in.ReviewCycleDays != nil {
		d := *in.ReviewCycleDays
		if d < MinReviewCycleDays || d > MaxReviewCycleDays {
			return nil, fmt.Errorf("%w: review_cycle_days must be between %d and %d", ErrInvalidInput, MinReviewCycleDays, MaxReviewCycleDays)
		}
	}
	if in.AuthorityTier != nil {
		tier := strings.ToLower(strings.TrimSpace(*in.AuthorityTier))
		switch tier {
		case AuthorityTierCanonical, AuthorityTierStandard, AuthorityTierReference:
		default:
			return nil, fmt.Errorf("%w: invalid authority_tier %q", ErrInvalidInput, tier)
		}
	}
	if in.OwnerID != nil && strings.TrimSpace(*in.OwnerID) != "" {
		if _, err := uuid.Parse(strings.TrimSpace(*in.OwnerID)); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_id", ErrInvalidInput)
		}
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly || sf == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	if _, err := s.getOrInitDocGovernance(ctx, space, sf); err != nil {
		return nil, err
	}

	if in.OwnerID != nil && strings.TrimSpace(*in.OwnerID) != "" {
		if err := s.verifySubjectInOrg(ctx, space.OrgID, ACLSubjectUser, strings.TrimSpace(*in.OwnerID)); err != nil {
			return nil, err
		}
	}

	now := s.now()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin patch governance tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if in.OwnerID != nil {
		if _, err := tx.Exec(ctx, `
			UPDATE kb_doc_governance SET owner_id = $2::uuid, updated_at = $3 WHERE file_id = $1::uuid
		`, sf.ID, nullableUUID(*in.OwnerID), now); err != nil {
			return nil, fmt.Errorf("kb: update owner_id: %w", err)
		}
	}
	if in.ReviewCycleDays != nil {
		days := *in.ReviewCycleDays
		nextReview := now.Add(time.Duration(days) * 24 * time.Hour)
		if _, err := tx.Exec(ctx, `
			UPDATE kb_doc_governance
			SET review_cycle_days = $2,
			    next_review_at = $3,
			    review_state = 'ok',
			    updated_at = $4
			WHERE file_id = $1::uuid
		`, sf.ID, days, nextReview, now); err != nil {
			return nil, fmt.Errorf("kb: update review_cycle_days: %w", err)
		}
	}
	if in.AuthorityTier != nil {
		tier := strings.ToLower(strings.TrimSpace(*in.AuthorityTier))
		if _, err := tx.Exec(ctx, `
			UPDATE kb_doc_governance SET authority_tier = $2, updated_at = $3 WHERE file_id = $1::uuid
		`, sf.ID, tier, now); err != nil {
			return nil, fmt.Errorf("kb: update authority_tier: %w", err)
		}
	}
	if in.ReplaceTags {
		if _, err := s.replaceFileTagsTx(ctx, tx, space.ID, sf.ID, in.Tags); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit patch governance tx: %w", err)
	}
	return s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
}

// PublishDocument initiates either direct_publish (non-enterprise spaces) or L1 HITL approval
// (kind="kb:doc_publish"), locking candidate_version_no and attaching Unified Diff in context_summary.
// Under HITL, ext-vfs ApprovalHook is the SOLE source of truth that advances the document to published.
func (s *VFSService) PublishDocument(ctx context.Context, spaceSlug, actorID string, in PublishDocInput) (*PublishDocResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanPath, err := sanitizeRelPath(in.Path, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly || sf == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	// Apply optional governance metadata updates (review_cycle_days, authority_tier, owner_id) first.
	patch := PatchGovernanceInput{}
	needPatch := false
	if in.ReviewCycleDays != nil {
		patch.ReviewCycleDays = in.ReviewCycleDays
		needPatch = true
	}
	if strings.TrimSpace(in.AuthorityTier) != "" {
		tier := strings.TrimSpace(in.AuthorityTier)
		patch.AuthorityTier = &tier
		needPatch = true
	}
	if strings.TrimSpace(in.OwnerID) != "" {
		oid := strings.TrimSpace(in.OwnerID)
		patch.OwnerID = &oid
		needPatch = true
	}
	var gov *DocGovernance
	if needPatch {
		gov, err = s.PatchFileGovernance(ctx, spaceSlug, cleanPath, patch)
	} else {
		gov, err = s.getOrInitDocGovernance(ctx, space, sf)
	}
	if err != nil {
		return nil, err
	}

	latestVer, latestSHA, err := s.lookupLatestFileVersion(ctx, sf.ID, sf.SHA256)
	if err != nil {
		return nil, err
	}

	policy := strings.ToLower(strings.TrimSpace(in.PublishPolicy))
	if policy == "" {
		if s.approvals != nil {
			policy = PublishPolicyHITL
		} else {
			policy = PublishPolicyDirect
		}
	}
	if policy != PublishPolicyDirect && policy != PublishPolicyHITL {
		return nil, fmt.Errorf("%w: publish_policy must be direct_publish or require_hitl_approval", ErrInvalidInput)
	}
	// High-risk enterprise spaces ALWAYS require L1 HITL approval (self-approval blocked by L1 ErrSelfApprovalForbidden).
	if strings.EqualFold(space.Kind, "enterprise") || gov.AuthorityTier == AuthorityTierCanonical {
		policy = PublishPolicyHITL
	}

	if policy == PublishPolicyDirect {
		updated, err := s.promoteDocumentPublished(ctx, space, sf.ID, sf.RelPath, latestVer, latestSHA, actorID, s.now())
		if err != nil {
			return nil, err
		}
		return &PublishDocResult{
			Governance:      updated,
			Status:          LifecyclePublished,
			DirectPublished: true,
		}, nil
	}

	// Require HITL approval via L1 core/approvals!
	if s.approvals == nil {
		return nil, ErrApprovalsUnavailable
	}

	// Build previous-published vs candidate unified diff for reviewers.
	var prevBytes []byte
	prevVer := 0
	if gov.PublishedVersionNo != nil && *gov.PublishedVersionNo > 0 {
		prevVer = *gov.PublishedVersionNo
		if raw, rErr := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, prevVer); rErr == nil {
			prevBytes = raw
		}
	}
	candBytes, _ := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, latestVer)
	isBinary := bytes.IndexByte(prevBytes, 0) >= 0 || bytes.IndexByte(candBytes, 0) >= 0 ||
		!utf8.Valid(prevBytes) || !utf8.Valid(candBytes)
	var unifiedDiff, diffSummary string
	if isBinary {
		diffSummary = fmt.Sprintf("Binary document %s (v%d: %d bytes -> v%d: %d bytes)", sf.RelPath, prevVer, len(prevBytes), latestVer, len(candBytes))
		unifiedDiff = diffSummary
	} else {
		unifiedDiff, diffSummary = buildUnifiedDiff(sf.RelPath, prevVer, latestVer, string(prevBytes), string(candBytes))
	}

	riskLevel := approvals.RiskMedium
	if strings.EqualFold(space.Kind, "enterprise") || gov.AuthorityTier == AuthorityTierCanonical {
		riskLevel = approvals.RiskHigh
	}

	subjectURI := BuildDocSourceURI(space.Slug, sf.ID)
	ctxSummary, _ := json.Marshal(map[string]any{
		"title":                fmt.Sprintf("Publish KB document %s (v%d)", sf.RelPath, latestVer),
		"summary":              diffSummary,
		"unified_diff":         unifiedDiff,
		"risk_level":           riskLevel,
		"space_kind":           space.Kind,
		"file_id":              sf.ID,
		"rel_path":             sf.RelPath,
		"candidate_version_no": latestVer,
		"published_version_no": prevVer,
		"subject_uri":          subjectURI,
		"note":                 strings.TrimSpace(in.Note),
	})
	payloadRaw, _ := json.Marshal(kbPublishApprovalPayload{
		FileID:             sf.ID,
		SpaceID:            space.ID,
		SpaceSlug:          space.Slug,
		RelPath:            sf.RelPath,
		CandidateVersionNo: latestVer,
		CandidateSHA256:    latestSHA,
		RequestedBy:        actorID,
		Note:               strings.TrimSpace(in.Note),
	})

	apvReq, err := s.approvals.Create(ctx, approvals.CreateInput{
		OrgID:          space.OrgID,
		SpaceID:        space.ID,
		SpaceSlug:      space.Slug,
		Kind:           ApprovalKindDocPublish,
		ContextSummary: ctxSummary,
		Payload:        payloadRaw,
		RequestedBy:    actorID,
	})
	if err != nil {
		return nil, fmt.Errorf("kb: create publish approval request: %w", err)
	}

	now := s.now()
	if _, err := s.pool.Exec(ctx, `
		UPDATE kb_doc_governance
		SET lifecycle_status = 'in_review',
		    candidate_version_no = $2,
		    pending_approval_id = $3::uuid,
		    updated_at = $4
		WHERE file_id = $1::uuid
	`, sf.ID, latestVer, apvReq.ID, now); err != nil {
		return nil, fmt.Errorf("kb: mark document in_review: %w", err)
	}

	updated, err := s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
	if err != nil {
		return nil, err
	}

	s.publishGovernanceEvent(ctx, EventKBDocReviewRequested, space, sf.ID, sf.RelPath, map[string]any{
		"file_id":              sf.ID,
		"space_id":             space.ID,
		"space_slug":           space.Slug,
		"rel_path":             sf.RelPath,
		"approval_id":          apvReq.ID,
		"candidate_version_no": latestVer,
		"risk_level":           riskLevel,
		"diff_summary":         diffSummary,
		"actor_id":             actorID,
	})

	return &PublishDocResult{
		Governance:      updated,
		ApprovalID:      apvReq.ID,
		Status:          LifecycleInReview,
		DirectPublished: false,
		DiffSummary:     diffSummary,
	}, nil
}

// VerifyDocument confirms a document is still valid, stamps last_verified_at,
// rolls next_review_at forward by review_cycle_days, and resets review_state='ok'.
func (s *VFSService) VerifyDocument(ctx context.Context, spaceSlug, actorID string, in VerifyDocInput) (*DocGovernance, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanPath, err := sanitizeRelPath(in.Path, false)
	if err != nil {
		return nil, err
	}
	if in.ReviewCycleDays != nil && (*in.ReviewCycleDays < MinReviewCycleDays || *in.ReviewCycleDays > MaxReviewCycleDays) {
		return nil, fmt.Errorf("%w: review_cycle_days must be between %d and %d", ErrInvalidInput, MinReviewCycleDays, MaxReviewCycleDays)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly || sf == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	gov, err := s.getOrInitDocGovernance(ctx, space, sf)
	if err != nil {
		return nil, err
	}

	now := s.now()
	cycleDays := 0
	if in.ReviewCycleDays != nil {
		cycleDays = *in.ReviewCycleDays
	} else if gov.ReviewCycleDays != nil {
		cycleDays = *gov.ReviewCycleDays
	}

	var nextReview any
	var cycleArg any
	if cycleDays > 0 {
		t := now.Add(time.Duration(cycleDays) * 24 * time.Hour)
		nextReview = t
		cycleArg = cycleDays
	}

	if _, err := s.pool.Exec(ctx, `
		UPDATE kb_doc_governance
		SET last_verified_at = $2,
		    review_cycle_days = COALESCE($3::int, review_cycle_days),
		    next_review_at = COALESCE($4::timestamptz, next_review_at),
		    review_state = 'ok',
		    updated_at = $2
		WHERE file_id = $1::uuid
	`, sf.ID, now, cycleArg, nextReview); err != nil {
		return nil, fmt.Errorf("kb: verify document: %w", err)
	}

	return s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
}

// DeprecateDocument marks a document deprecated or archived (via HITL kb:doc_deprecate hook or direct).
func (s *VFSService) DeprecateDocument(ctx context.Context, spaceSlug, actorID string, in DeprecateDocInput) (*DeprecateDocResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanPath, err := sanitizeRelPath(in.Path, false)
	if err != nil {
		return nil, err
	}
	targetStatus := strings.ToLower(strings.TrimSpace(in.TargetStatus))
	if targetStatus == "" {
		targetStatus = LifecycleDeprecated
	}
	if targetStatus != LifecycleDeprecated && targetStatus != LifecycleArchived {
		return nil, fmt.Errorf("%w: target_status must be deprecated or archived", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly || sf == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	gov, err := s.getOrInitDocGovernance(ctx, space, sf)
	if err != nil {
		return nil, err
	}

	isHighRisk := strings.EqualFold(space.Kind, "enterprise") || gov.AuthorityTier == AuthorityTierCanonical
	useHITL := isHighRisk
	if !isHighRisk && in.RequireApproval != nil {
		useHITL = *in.RequireApproval
	}

	if useHITL {
		if s.approvals == nil {
			return nil, ErrApprovalsUnavailable
		}
		riskLevel := approvals.RiskMedium
		if strings.EqualFold(space.Kind, "enterprise") || gov.AuthorityTier == AuthorityTierCanonical {
			riskLevel = approvals.RiskHigh
		}
		subjectURI := BuildDocSourceURI(space.Slug, sf.ID)
		ctxSummary, _ := json.Marshal(map[string]any{
			"title":         fmt.Sprintf("Deprecate KB document %s -> %s", sf.RelPath, targetStatus),
			"summary":       strings.TrimSpace(in.Reason),
			"risk_level":    riskLevel,
			"file_id":       sf.ID,
			"rel_path":      sf.RelPath,
			"target_status": targetStatus,
			"subject_uri":   subjectURI,
		})
		payloadRaw, _ := json.Marshal(kbDeprecateApprovalPayload{
			FileID:       sf.ID,
			SpaceID:      space.ID,
			SpaceSlug:    space.Slug,
			RelPath:      sf.RelPath,
			TargetStatus: targetStatus,
			RequestedBy:  actorID,
			Reason:       strings.TrimSpace(in.Reason),
		})
		apvReq, err := s.approvals.Create(ctx, approvals.CreateInput{
			OrgID:          space.OrgID,
			SpaceID:        space.ID,
			SpaceSlug:      space.Slug,
			Kind:           ApprovalKindDocDeprecate,
			ContextSummary: ctxSummary,
			Payload:        payloadRaw,
			RequestedBy:    actorID,
		})
		if err != nil {
			return nil, fmt.Errorf("kb: create deprecate approval request: %w", err)
		}
		if _, err := s.pool.Exec(ctx, `
			UPDATE kb_doc_governance
			SET pending_approval_id = $2::uuid, updated_at = $3
			WHERE file_id = $1::uuid
		`, sf.ID, apvReq.ID, s.now()); err != nil {
			return nil, fmt.Errorf("kb: attach deprecate approval id: %w", err)
		}
		updated, err := s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath)
		if err != nil {
			return nil, err
		}
		return &DeprecateDocResult{
			Governance: updated,
			ApprovalID: apvReq.ID,
			Status:     LifecycleInReview,
		}, nil
	}

	updated, err := s.applyDocumentDeprecated(ctx, space, sf.ID, sf.RelPath, targetStatus, actorID, in.Reason, s.now())
	if err != nil {
		return nil, err
	}
	return &DeprecateDocResult{
		Governance: updated,
		Status:     targetStatus,
	}, nil
}

// kbApprovalHook is the SOLE source of truth advancing kb:doc_publish and kb:doc_deprecate
// governance state upon L1 HITL approval decisions (registered via Scope.RegisterApprovalHook).
type kbApprovalHook struct {
	vfs *VFSService
}

func (h *kbApprovalHook) HandlesApprovalKind(kind string) bool {
	return kind == ApprovalKindDocPublish || kind == ApprovalKindDocDeprecate
}

func (h *kbApprovalHook) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if h == nil || h.vfs == nil {
		return nil
	}
	switch evt.Kind {
	case ApprovalKindDocPublish:
		return h.vfs.HandlePublishApprovalDecided(ctx, evt)
	case ApprovalKindDocDeprecate:
		return h.vfs.HandleDeprecateApprovalDecided(ctx, evt)
	default:
		return nil
	}
}

// HandlePublishApprovalDecided atomically promotes a document to published (or reverts on rejection/expiry).
func (s *VFSService) HandlePublishApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil
	}
	var payload kbPublishApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &payload)
	}
	if payload.FileID == "" {
		// Fallback lookup by pending_approval_id.
		if _, err := uuid.Parse(evt.ApprovalID); err == nil {
			_ = s.pool.QueryRow(ctx, `
				SELECT g.file_id::text, g.space_id::text, sf.rel_path,
				       COALESCE(g.candidate_version_no, 1), COALESCE(sf.sha256, '')
				FROM kb_doc_governance g
				JOIN space_files sf ON sf.id = g.file_id
				WHERE g.pending_approval_id = $1::uuid
			`, evt.ApprovalID).Scan(&payload.FileID, &payload.SpaceID, &payload.RelPath, &payload.CandidateVersionNo, &payload.CandidateSHA256)
		}
	}
	if payload.FileID == "" {
		return nil
	}

	space, err := s.lookupSpaceByID(ctx, payload.SpaceID)
	if err != nil {
		if payload.SpaceSlug != "" {
			space, err = s.lookupSpace(ctx, payload.SpaceSlug)
		}
		if err != nil {
			return err
		}
	}

	decidedAt := evt.DecidedAt
	if decidedAt.IsZero() {
		decidedAt = s.now()
	}

	if evt.Status == approvals.StatusApproved {
		// Prevent a superseded/older kb:doc_publish approval from overwriting a newer pending request.
		if trimmedID := strings.TrimSpace(evt.ApprovalID); trimmedID != "" {
			if _, parseErr := uuid.Parse(trimmedID); parseErr == nil {
				var curPending sql.NullString
				if qErr := s.pool.QueryRow(ctx, `
					SELECT pending_approval_id::text FROM kb_doc_governance WHERE file_id = $1::uuid
				`, payload.FileID).Scan(&curPending); qErr == nil && curPending.Valid && curPending.String != "" && !strings.EqualFold(curPending.String, trimmedID) {
					return nil
				}
			}
		}
		actor := strings.TrimSpace(evt.ActorID)
		if actor == "" {
			actor = payload.RequestedBy
		}
		_, err := s.promoteDocumentPublished(ctx, space, payload.FileID, payload.RelPath, payload.CandidateVersionNo, payload.CandidateSHA256, actor, decidedAt)
		return err
	}

	// Rejected / cancelled / expired -> revert working status cleanly without touching published_version_no.
	_, err = s.pool.Exec(ctx, `
		UPDATE kb_doc_governance
		SET lifecycle_status = CASE WHEN published_version_no IS NOT NULL THEN 'published' ELSE 'draft' END,
		    pending_approval_id = NULL,
		    updated_at = $3
		WHERE file_id = $1::uuid
		  AND (pending_approval_id IS NULL OR pending_approval_id = $2::uuid)
	`, payload.FileID, nullableUUID(evt.ApprovalID), decidedAt)
	return err
}

// HandleDeprecateApprovalDecided atomically transitions a document to deprecated/archived on approval.
func (s *VFSService) HandleDeprecateApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil
	}
	var payload kbDeprecateApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &payload)
	}
	if payload.FileID == "" {
		return nil
	}
	targetStatus := payload.TargetStatus
	if targetStatus != LifecycleDeprecated && targetStatus != LifecycleArchived {
		targetStatus = LifecycleDeprecated
	}
	space, err := s.lookupSpaceByID(ctx, payload.SpaceID)
	if err != nil {
		if payload.SpaceSlug != "" {
			space, err = s.lookupSpace(ctx, payload.SpaceSlug)
		}
		if err != nil {
			return err
		}
	}
	decidedAt := evt.DecidedAt
	if decidedAt.IsZero() {
		decidedAt = s.now()
	}
	if evt.Status == approvals.StatusApproved {
		// Prevent a superseded/older kb:doc_deprecate approval from overwriting a newer pending request.
		if trimmedID := strings.TrimSpace(evt.ApprovalID); trimmedID != "" {
			if _, parseErr := uuid.Parse(trimmedID); parseErr == nil {
				var curPending sql.NullString
				if qErr := s.pool.QueryRow(ctx, `
					SELECT pending_approval_id::text FROM kb_doc_governance WHERE file_id = $1::uuid
				`, payload.FileID).Scan(&curPending); qErr == nil && curPending.Valid && curPending.String != "" && !strings.EqualFold(curPending.String, trimmedID) {
					return nil
				}
			}
		}
		actor := strings.TrimSpace(evt.ActorID)
		if actor == "" {
			actor = payload.RequestedBy
		}
		_, err := s.applyDocumentDeprecated(ctx, space, payload.FileID, payload.RelPath, targetStatus, actor, payload.Reason, decidedAt)
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE kb_doc_governance
		SET pending_approval_id = NULL, updated_at = $3
		WHERE file_id = $1::uuid AND pending_approval_id = $2::uuid
	`, payload.FileID, nullableUUID(evt.ApprovalID), decidedAt)
	return err
}

func (s *VFSService) promoteDocumentPublished(
	ctx context.Context,
	space spaceRecord,
	fileID, relPath string,
	versionNo int,
	sha256Hex, actorID string,
	publishedAt time.Time,
) (*DocGovernance, error) {
	if versionNo <= 0 {
		v, sh, err := s.lookupLatestFileVersion(ctx, fileID, sha256Hex)
		if err != nil {
			return nil, err
		}
		versionNo = v
		if sha256Hex == "" {
			sha256Hex = sh
		}
	}
	scopeID, principals, err := s.ComputeAllowedPrincipals(ctx, space, relPath)
	if err != nil {
		principals = []string{"space:" + space.ID}
	}

	if _, err := s.pool.Exec(ctx, `
		INSERT INTO kb_doc_governance (
			file_id, space_id, lifecycle_status, published_version_no, published_sha256,
			published_at, published_by, candidate_version_no, pending_approval_id,
			last_verified_at, acl_scope_id, updated_at
		)
		VALUES ($1::uuid, $2::uuid, 'published', $3, $4, $5, $6::uuid, NULL, NULL, $5, $7::uuid, $5)
		ON CONFLICT (file_id) DO UPDATE SET
			lifecycle_status = 'published',
			published_version_no = EXCLUDED.published_version_no,
			published_sha256 = EXCLUDED.published_sha256,
			published_at = EXCLUDED.published_at,
			published_by = EXCLUDED.published_by,
			candidate_version_no = NULL,
			pending_approval_id = NULL,
			last_verified_at = EXCLUDED.published_at,
			next_review_at = CASE
				WHEN kb_doc_governance.review_cycle_days IS NOT NULL
				THEN EXCLUDED.published_at + (kb_doc_governance.review_cycle_days || ' days')::interval
				ELSE kb_doc_governance.next_review_at
			END,
			review_state = 'ok',
			acl_scope_id = EXCLUDED.acl_scope_id,
			updated_at = EXCLUDED.updated_at
	`, fileID, space.ID, versionNo, sha256Hex, publishedAt.UTC(), nullableUUID(actorID), nullableUUID(scopeID)); err != nil {
		return nil, fmt.Errorf("kb: promote document published: %w", err)
	}

	pubBytes, _ := s.ReadVersionBytes(ctx, space, fileID, relPath, versionNo)
	s.upsertFileFTS(ctx, space, fileID, relPath, LifecyclePublished, scopeID, principals, pubBytes)

	gov, err := s.loadDocGovernanceByFileID(ctx, space, fileID, relPath)
	if err != nil {
		return nil, err
	}

	s.publishGovernanceEvent(ctx, EventKBDocPublished, space, fileID, relPath, map[string]any{
		"file_id":              fileID,
		"space_id":             space.ID,
		"space_slug":           space.Slug,
		"rel_path":             relPath,
		"lifecycle_status":     LifecyclePublished,
		"published_version_no": versionNo,
		"published_sha256":     sha256Hex,
		"allowed_principals":   principals,
		"actor_id":             actorID,
	})
	return gov, nil
}

func (s *VFSService) applyDocumentDeprecated(
	ctx context.Context,
	space spaceRecord,
	fileID, relPath, targetStatus, actorID, reason string,
	at time.Time,
) (*DocGovernance, error) {
	if _, err := s.pool.Exec(ctx, `
		UPDATE kb_doc_governance
		SET lifecycle_status = $2,
		    pending_approval_id = NULL,
		    updated_at = $3
		WHERE file_id = $1::uuid
	`, fileID, targetStatus, at.UTC()); err != nil {
		return nil, fmt.Errorf("kb: mark document %s: %w", targetStatus, err)
	}
	_, _ = s.pool.Exec(ctx, `
		UPDATE space_file_fts
		SET lifecycle_status = $2, updated_at = $3
		WHERE file_id = $1::uuid
	`, fileID, targetStatus, at.UTC())

	gov, err := s.loadDocGovernanceByFileID(ctx, space, fileID, relPath)
	if err != nil {
		return nil, err
	}
	s.publishGovernanceEvent(ctx, EventKBDocDeprecated, space, fileID, relPath, map[string]any{
		"file_id":          fileID,
		"space_id":         space.ID,
		"space_slug":       space.Slug,
		"rel_path":         relPath,
		"lifecycle_status": targetStatus,
		"reason":           strings.TrimSpace(reason),
		"actor_id":         actorID,
	})
	return gov, nil
}

// SweepReviewSLA performs a multi-replica-safe SLA review sweep using s.now():
//   - Transitions ok -> due_soon for documents entering the 7-day window and emits kb.doc.review_due.
//   - Transitions ok|due_soon -> overdue for documents past next_review_at and emits kb.doc.review_overdue.
func (s *VFSService) SweepReviewSLA(ctx context.Context) (*SweepReviewSLAResult, error) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return &SweepReviewSLAResult{}, nil
	}
	now := s.now()
	dueHorizon := now.Add(DefaultReviewDueWindow)
	res := &SweepReviewSLAResult{}

	// 1. Atomic overdue sweep (only the replica that flips review_state emits the event).
	overdueRows, err := s.pool.Query(ctx, `
		UPDATE kb_doc_governance g
		SET review_state = 'overdue', updated_at = $1
		FROM space_files sf, spaces sp
		WHERE g.file_id = sf.id
		  AND sp.id = g.space_id
		  AND sf.deleted_at IS NULL
		  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
		  AND g.next_review_at IS NOT NULL
		  AND g.next_review_at <= $1
		  AND g.review_state <> 'overdue'
		RETURNING g.file_id::text, g.space_id::text, sp.org_id::text, sp.slug, sf.rel_path,
		          COALESCE(g.owner_id::text, ''), g.next_review_at
	`, now)
	if err != nil {
		return nil, fmt.Errorf("kb: sweep overdue reviews: %w", err)
	}
	for overdueRows.Next() {
		var fileID, spaceID, orgID, spaceSlug, relPath, ownerID string
		var nextAt time.Time
		if scanErr := overdueRows.Scan(&fileID, &spaceID, &orgID, &spaceSlug, &relPath, &ownerID, &nextAt); scanErr != nil {
			overdueRows.Close()
			return nil, scanErr
		}
		res.OverdueCount++
		res.OverdueFileIDs = append(res.OverdueFileIDs, fileID)
		s.publishGovernanceEvent(ctx, EventKBDocReviewOverdue, spaceRecord{ID: spaceID, OrgID: orgID, Slug: spaceSlug}, fileID, relPath, map[string]any{
			"file_id":        fileID,
			"space_id":       spaceID,
			"space_slug":     spaceSlug,
			"rel_path":       relPath,
			"owner_id":       ownerID,
			"review_state":   ReviewStateOverdue,
			"next_review_at": nextAt.UTC().Format(time.RFC3339),
		})
	}
	overdueRows.Close()
	if err := overdueRows.Err(); err != nil {
		return nil, err
	}

	// 2. Atomic due_soon sweep (next_review_at within 7 days, still > now).
	dueRows, err := s.pool.Query(ctx, `
		UPDATE kb_doc_governance g
		SET review_state = 'due_soon', updated_at = $1
		FROM space_files sf, spaces sp
		WHERE g.file_id = sf.id
		  AND sp.id = g.space_id
		  AND sf.deleted_at IS NULL
		  AND g.lifecycle_status NOT IN ('deprecated', 'archived')
		  AND g.next_review_at IS NOT NULL
		  AND g.next_review_at > $1
		  AND g.next_review_at <= $2
		  AND g.review_state = 'ok'
		RETURNING g.file_id::text, g.space_id::text, sp.org_id::text, sp.slug, sf.rel_path,
		          COALESCE(g.owner_id::text, ''), g.next_review_at
	`, now, dueHorizon)
	if err != nil {
		return nil, fmt.Errorf("kb: sweep due_soon reviews: %w", err)
	}
	for dueRows.Next() {
		var fileID, spaceID, orgID, spaceSlug, relPath, ownerID string
		var nextAt time.Time
		if scanErr := dueRows.Scan(&fileID, &spaceID, &orgID, &spaceSlug, &relPath, &ownerID, &nextAt); scanErr != nil {
			dueRows.Close()
			return nil, scanErr
		}
		res.DueSoonCount++
		res.DueSoonFileIDs = append(res.DueSoonFileIDs, fileID)
		s.publishGovernanceEvent(ctx, EventKBDocReviewDue, spaceRecord{ID: spaceID, OrgID: orgID, Slug: spaceSlug}, fileID, relPath, map[string]any{
			"file_id":        fileID,
			"space_id":       spaceID,
			"space_slug":     spaceSlug,
			"rel_path":       relPath,
			"owner_id":       ownerID,
			"review_state":   ReviewStateDueSoon,
			"next_review_at": nextAt.UTC().Format(time.RFC3339),
		})
	}
	dueRows.Close()
	if err := dueRows.Err(); err != nil {
		return nil, err
	}

	return res, nil
}

// ReadVersionBytes loads the exact immutable bytes for (fileID, versionNo) from BlobStore or local snapshot.
func (s *VFSService) ReadVersionBytes(ctx context.Context, space spaceRecord, fileID, relPath string, versionNo int) ([]byte, error) {
	if s == nil || s.pool == nil || versionNo <= 0 {
		return nil, ErrFileNotFound
	}
	var snapshotPath, blobKey, verSHA, curSHA string
	var err error
	if s.hasBlobKeyColumn(ctx) {
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(v.snapshot_path, ''), COALESCE(v.blob_key, ''),
			       COALESCE(v.sha256, ''), COALESCE(f.sha256, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.file_id = $1::uuid AND v.version_no = $2 AND f.space_id = $3::uuid
			LIMIT 1
		`, fileID, versionNo, space.ID).Scan(&snapshotPath, &blobKey, &verSHA, &curSHA)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(v.snapshot_path, ''), COALESCE(v.sha256, ''), COALESCE(f.sha256, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.file_id = $1::uuid AND v.version_no = $2 AND f.space_id = $3::uuid
			LIMIT 1
		`, fileID, versionNo, space.ID).Scan(&snapshotPath, &verSHA, &curSHA)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: version v%d", ErrFileNotFound, versionNo)
		}
		return nil, err
	}

	if blobKey != "" && s.blobStore != nil {
		return s.fetchBlobStoreBytes(ctx, blobKey)
	}
	if snapshotPath != "" {
		handle, hErr := s.getSpaceHandleForSpace(space)
		if hErr != nil {
			return nil, hErr
		}
		f, oErr := handle.root.Open(snapshotPath)
		if oErr != nil {
			if os.IsNotExist(oErr) {
				return nil, fmt.Errorf("%w: snapshot missing for v%d", ErrFileNotFound, versionNo)
			}
			return nil, oErr
		}
		defer f.Close()
		return io.ReadAll(io.LimitReader(f, maxVersionSnapshotBytes+1))
	}
	if verSHA != "" && verSHA == curSHA {
		raw, _, rErr := s.ReadFile(ctx, space.Slug, relPath)
		return raw, rErr
	}
	return nil, fmt.Errorf("%w: no immutable snapshot for v%d", ErrFileNotFound, versionNo)
}

// ReadTextFileForView returns either the published stable snapshot (for read-only viewers when a published
// snapshot exists while the workspace has an unpublished draft, or when view=="published") or the working copy.
func (s *VFSService) ReadTextFileForView(ctx context.Context, spaceSlug, relPath, effectivePerm, requestedView string) (FileContent, error) {
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return FileContent{}, fmt.Errorf("%w: %w", ErrPathEscape, err)
	}
	wantPublished := strings.EqualFold(strings.TrimSpace(requestedView), "published") ||
		aclPermRank(effectivePerm) == aclPermRank(ACLPermRead)

	if wantPublished && s.pool != nil && s.hasGovernanceTables(ctx) {
		space, sErr := s.lookupSpace(ctx, spaceSlug)
		if sErr == nil {
			sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, cleanPath)
			if mErr == nil && !deletedOnly && sf != nil {
				var pubVer sql.NullInt32
				var pubAt sql.NullTime
				if gErr := s.pool.QueryRow(ctx, `
					SELECT published_version_no, published_at
					FROM kb_doc_governance
					WHERE file_id = $1::uuid
				`, sf.ID).Scan(&pubVer, &pubAt); gErr == nil && pubVer.Valid && pubVer.Int32 > 0 {
					raw, vErr := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, int(pubVer.Int32))
					if vErr == nil {
						if int64(len(raw)) > MaxTextPreviewBytes {
							return FileContent{}, ErrTooLarge
						}
						mt := sf.MimeType
						if mt == "" {
							mt = detectMimeType(cleanPath)
						}
						updated := sf.UpdatedAt
						if pubAt.Valid {
							updated = pubAt.Time.UTC()
						}
						return FileContent{
							RelPath:   cleanPath,
							Name:      filepath.Base(cleanPath),
							SizeBytes: int64(len(raw)),
							MimeType:  mt,
							Content:   string(raw),
							UpdatedAt: updated,
						}, nil
					}
				}
			}
		}
	}
	return s.ReadTextFile(ctx, spaceSlug, cleanPath)
}

// ReadPublishedSnapshotBytesIfNeeded returns the published version bytes when caller is read-only
// and the document has a published snapshot. Returns (nil, time.Time{}, "", false, nil) if working file should be served.
func (s *VFSService) ReadPublishedSnapshotBytesIfNeeded(ctx context.Context, spaceSlug, relPath, effectivePerm string) ([]byte, time.Time, string, bool, error) {
	if aclPermRank(effectivePerm) != aclPermRank(ACLPermRead) || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil, time.Time{}, "", false, nil
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, time.Time{}, "", false, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, time.Time{}, "", false, err
	}
	sf, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil || deletedOnly || sf == nil {
		return nil, time.Time{}, "", false, err
	}
	var pubVer sql.NullInt32
	var pubAt sql.NullTime
	if err := s.pool.QueryRow(ctx, `
		SELECT published_version_no, published_at
		FROM kb_doc_governance
		WHERE file_id = $1::uuid
	`, sf.ID).Scan(&pubVer, &pubAt); err != nil || !pubVer.Valid || pubVer.Int32 <= 0 {
		return nil, time.Time{}, "", false, nil
	}
	raw, err := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, int(pubVer.Int32))
	if err != nil {
		return nil, time.Time{}, "", false, err
	}
	modTime := sf.UpdatedAt
	if pubAt.Valid {
		modTime = pubAt.Time.UTC()
	}
	mt := sf.MimeType
	if mt == "" {
		mt = detectMimeType(cleanPath)
	}
	return raw, modTime, mt, true, nil
}

func (s *VFSService) lookupLatestFileVersion(ctx context.Context, fileID, fallbackSHA string) (int, string, error) {
	var verNo int
	var sha string
	err := s.pool.QueryRow(ctx, `
		SELECT version_no, COALESCE(sha256, '')
		FROM space_file_versions
		WHERE file_id = $1::uuid
		ORDER BY version_no DESC
		LIMIT 1
	`, fileID).Scan(&verNo, &sha)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 1, fallbackSHA, nil
		}
		return 0, "", fmt.Errorf("kb: lookup latest file version: %w", err)
	}
	if sha == "" {
		sha = fallbackSHA
	}
	return verNo, sha, nil
}

func (s *VFSService) publishGovernanceEvent(ctx context.Context, evtType string, space spaceRecord, fileID, relPath string, payload map[string]any) {
	if s.eventBus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        evtType,
		Source:      "/modules/kb/governance",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  BuildDocSourceURI(space.Slug, fileID),
		Time:        s.now(),
		Data:        raw,
	})
}

func nullableInt32Ptr(v sql.NullInt32) *int {
	if !v.Valid {
		return nil
	}
	val := int(v.Int32)
	return &val
}

func extractDocumentTitle(relPath string, content []byte) string {
	for _, line := range strings.Split(string(content), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			title := strings.TrimSpace(strings.TrimLeft(trimmed, "#"))
			if title != "" {
				return truncatePluginSnippet(title, 160)
			}
		}
		if trimmed != "" {
			break
		}
	}
	return path.Base(relPath)
}

func sanitizeTextForFTS(content []byte) string {
	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 {
		return ""
	}
	s := string(content)
	runes := []rune(s)
	if len(runes) > maxFTSContentRunes {
		s = string(runes[:maxFTSContentRunes])
	}
	return s
}

// buildUnifiedDiff produces a compact standard unified diff and human-readable change summary
// comparing previous published version against candidate version for L1 HITL reviewers.
func buildUnifiedDiff(relPath string, oldVer, newVer int, oldText, newText string) (diffText string, summary string) {
	oldLines := splitLinesForDiff(oldText)
	newLines := splitLinesForDiff(newText)

	var b strings.Builder
	oldLabel := fmt.Sprintf("a/%s (v%d)", relPath, oldVer)
	if oldVer == 0 {
		oldLabel = "/dev/null"
	}
	fmt.Fprintf(&b, "--- %s\n+++ b/%s (v%d)\n@@ -1,%d +1,%d @@\n", oldLabel, relPath, newVer, len(oldLines), len(newLines))

	// Simple LCS/prefix-suffix diff bounded for review readability.
	prefix := 0
	for prefix < len(oldLines) && prefix < len(newLines) && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(oldLines)-prefix && suffix < len(newLines)-prefix &&
		oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}

	added := 0
	removed := 0
	ctxStart := prefix - 2
	if ctxStart < 0 {
		ctxStart = 0
	}
	for i := ctxStart; i < prefix; i++ {
		b.WriteString(" " + oldLines[i] + "\n")
	}
	for i := prefix; i < len(oldLines)-suffix; i++ {
		removed++
		b.WriteString("-" + oldLines[i] + "\n")
	}
	for i := prefix; i < len(newLines)-suffix; i++ {
		added++
		b.WriteString("+" + newLines[i] + "\n")
	}
	ctxEnd := len(newLines) - suffix + 2
	if ctxEnd > len(newLines) {
		ctxEnd = len(newLines)
	}
	for i := len(newLines) - suffix; i < ctxEnd; i++ {
		b.WriteString(" " + newLines[i] + "\n")
	}

	diffText = b.String()
	if len(diffText) > maxUnifiedDiffBytes {
		diffText = diffText[:maxUnifiedDiffBytes] + "\n... [diff truncated]\n"
	}
	if oldVer == 0 {
		summary = fmt.Sprintf("Initial publish of %s (v%d): +%d lines", relPath, newVer, added)
	} else {
		summary = fmt.Sprintf("Update %s (v%d -> v%d): +%d / -%d lines", relPath, oldVer, newVer, added, removed)
	}
	return diffText, summary
}

func splitLinesForDiff(s string) []string {
	if s == "" {
		return nil
	}
	normalized := strings.ReplaceAll(s, "\r\n", "\n")
	return strings.Split(strings.TrimSuffix(normalized, "\n"), "\n")
}
