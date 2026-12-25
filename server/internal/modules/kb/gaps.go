package kb

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// KAnonymityMinAskers enforces Red Team S3 k-anonymity:
	// a knowledge gap's sample_query is NEVER exposed to any user (even PermAdmin)
	// until at least 3 distinct askers have triggered it in public search contexts.
	KAnonymityMinAskers = 3

	GapReasonZeroHit       = "zero_hit"
	GapReasonLowConfidence = "low_confidence"
	GapReasonAbstention    = "abstention"
	GapReasonUserDownvote  = "user_downvote"

	GapStatusOpen       = "open"
	GapStatusInProgress = "in_progress"
	GapStatusResolved   = "resolved"
	GapStatusDismissed  = "dismissed"
	GapStatusIgnored    = "ignored"

	maxGapQueryRunes    = 500
	maxPinnedAnswerSize = 16 * 1024
	defaultGapsLimit    = 50
	maxGapsLimit        = 200
)

// KnowledgeGap represents a k-anonymized knowledge gap item returned to Space Admins.
// Note: asker_hashes and query_fingerprint are intentionally omitted from JSON serialization.
type KnowledgeGap struct {
	ID                string     `json:"id"`
	SpaceID           string     `json:"space_id"`
	SampleQuery       string     `json:"sample_query"`
	Reason            string     `json:"reason"`
	HitCount          int        `json:"hit_count"`
	UniqueAskers      int        `json:"unique_askers"`
	Status            string     `json:"status"`
	ResolvedTargetURI string     `json:"resolved_target_uri"`
	PinnedAnswerMD    string     `json:"pinned_answer_md"`
	LastSeenAt        time.Time  `json:"last_seen_at"`
	ResolvedBy        string     `json:"resolved_by,omitempty"`
	ResolvedAt        *time.Time `json:"resolved_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
}

// RecordKnowledgeGapInput records a zero-hit/low-confidence search gap under S3 iron-gate rules.
type RecordKnowledgeGapInput struct {
	OrgID           string
	SpaceID         string
	SpaceSlug       string
	UserID          string
	Query           string
	Reason          string
	SampleSourceURI string
	// IsPublicContext MUST be true for the gap to be recorded.
	// Private DMs, personal spaces, and restricted folder contexts are strictly ignored.
	IsPublicContext bool
}

// RecordKnowledgeGapResult summarizes the outcome of RecordKnowledgeGap.
type RecordKnowledgeGapResult struct {
	Recorded     bool   `json:"recorded"`
	GapID        string `json:"gap_id,omitempty"`
	HitCount     int    `json:"hit_count,omitempty"`
	UniqueAskers int    `json:"unique_askers,omitempty"`
}

// ListKnowledgeGapsResult is the response payload for GET /api/v1/spaces/{slug}/kb/gaps.
type ListKnowledgeGapsResult struct {
	SpaceSlug       string         `json:"space_slug"`
	KThreshold      int            `json:"k_threshold"`
	SuppressedCount int            `json:"suppressed_count"`
	Items           []KnowledgeGap `json:"items"`
}

// PatchKnowledgeGapInput configures PATCH /api/v1/spaces/{slug}/kb/gaps/{id}.
type PatchKnowledgeGapInput struct {
	Status            *string `json:"status,omitempty"`
	ResolvedTargetURI *string `json:"resolved_target_uri,omitempty"`
	PinnedAnswerMD    *string `json:"pinned_answer_md,omitempty"`
}

// NormalizeGapQuery trims, collapses whitespace, caps length, and computes a deterministic fingerprint.
func NormalizeGapQuery(raw string) (sample string, fingerprint string) {
	fields := strings.Fields(strings.TrimSpace(raw))
	if len(fields) == 0 {
		return "", ""
	}
	sample = strings.Join(fields, " ")
	if utf8.RuneCountInString(sample) > maxGapQueryRunes {
		runes := []rune(sample)
		sample = string(runes[:maxGapQueryRunes])
	}
	norm := strings.ToLower(sample)
	sum := sha256.Sum256([]byte(norm))
	return sample, hex.EncodeToString(sum[:])
}

var (
	gapAskerHMACMu   sync.RWMutex
	gapAskerHMACOnce sync.Once
	gapAskerHMACKey  []byte
)

func resolveGapAskerHMACKey() []byte {
	gapAskerHMACOnce.Do(func() {
		gapAskerHMACMu.Lock()
		defer gapAskerHMACMu.Unlock()
		if len(gapAskerHMACKey) > 0 {
			return
		}
		for _, envName := range []string{"FDBASE_GAP_HMAC_KEY", "FDBASE_VAULT_MASTER_KEY", "FDBASE_JWT_SECRET", "FDBASE_SECRET_KEY"} {
			if val := strings.TrimSpace(os.Getenv(envName)); val != "" {
				sum := sha256.Sum256([]byte("fdbase:kb:gap-asker:" + val))
				gapAskerHMACKey = sum[:]
				return
			}
		}
		buf := make([]byte, 32)
		_, _ = rand.Read(buf)
		gapAskerHMACKey = buf
	})
	gapAskerHMACMu.RLock()
	key := gapAskerHMACKey
	gapAskerHMACMu.RUnlock()
	return key
}

// SetGapAskerHMACKey allows composition roots or tests to inject an explicit Vault-derived
// server secret key for HMAC-SHA256 asker anonymization.
func SetGapAskerHMACKey(secret []byte) {
	if len(secret) == 0 {
		return
	}
	sum := sha256.Sum256(append([]byte("fdbase:kb:gap-asker:"), secret...))
	gapAskerHMACMu.Lock()
	gapAskerHMACKey = sum[:]
	gapAskerHMACMu.Unlock()
}

// HashGapAsker computes HMAC-SHA256(serverSecret, org_id + ":" + user_id) so raw user IDs
// are never stored and cannot be inverted via offline rainbow/dictionary attacks.
func HashGapAsker(orgID, userID string) string {
	uid := strings.TrimSpace(userID)
	if uid == "" {
		return ""
	}
	oid := strings.TrimSpace(orgID)
	mac := hmac.New(sha256.New, resolveGapAskerHMACKey())
	_, _ = mac.Write([]byte(oid + ":" + uid))
	return hex.EncodeToString(mac.Sum(nil))
}

func isValidGapReason(r string) bool {
	switch r {
	case GapReasonZeroHit, GapReasonLowConfidence, GapReasonAbstention, GapReasonUserDownvote:
		return true
	default:
		return false
	}
}

func isValidGapStatus(st string) bool {
	switch st {
	case GapStatusOpen, GapStatusInProgress, GapStatusResolved, GapStatusDismissed, GapStatusIgnored:
		return true
	default:
		return false
	}
}

// RecordKnowledgeGap atomically upserts a public-context zero-hit search into kb_knowledge_gaps
// with k-anonymity deduplicated asker hashes.
//
// Red Team S3 Iron Gate:
//   - Non-public contexts (IsPublicContext == false) are strictly ignored without DB writes.
//   - NEVER probes restricted documents to decide whether to record (prevents existence oracle).
//   - Deduplicates askers via sha256(org_id + ":" + user_id) inside asker_hashes JSONB.
//   - Only emits EventKBGapDetected once unique_askers >= KAnonymityMinAskers (3).
func (s *VFSService) RecordKnowledgeGap(ctx context.Context, in RecordKnowledgeGapInput) (*RecordKnowledgeGapResult, error) {
	if !in.IsPublicContext {
		return &RecordKnowledgeGapResult{Recorded: false}, nil
	}
	if s == nil || s.pool == nil {
		return &RecordKnowledgeGapResult{Recorded: false}, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sample, fingerprint := NormalizeGapQuery(in.Query)
	if utf8.RuneCountInString(sample) < 2 || fingerprint == "" {
		return &RecordKnowledgeGapResult{Recorded: false}, nil
	}

	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = GapReasonZeroHit
	}
	if !isValidGapReason(reason) {
		return nil, fmt.Errorf("%w: invalid gap reason %q", ErrInvalidInput, reason)
	}

	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceID == "" && spaceSlug != "" {
		sp, err := s.lookupSpace(ctx, spaceSlug)
		if err != nil {
			return nil, err
		}
		spaceID = sp.ID
		if orgID == "" {
			orgID = sp.OrgID
		}
		spaceSlug = sp.Slug
	} else if spaceID != "" && (orgID == "" || spaceSlug == "") {
		sp, err := s.lookupSpaceByID(ctx, spaceID)
		if err != nil {
			return nil, err
		}
		if orgID == "" {
			orgID = sp.OrgID
		}
		if spaceSlug == "" {
			spaceSlug = sp.Slug
		}
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: valid space_id or space_slug is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}

	askerHash := HashGapAsker(orgID, in.UserID)

	var (
		gapID        string
		hitCount     int
		uniqueAskers int
		prevUnique   int
	)
	err := s.pool.QueryRow(ctx, `
		WITH prev AS (
			SELECT unique_askers
			FROM kb_knowledge_gaps
			WHERE space_id = $2::uuid AND query_fingerprint = $3
		),
		upserted AS (
			INSERT INTO kb_knowledge_gaps (
				org_id, space_id, query_fingerprint, sample_query, reason,
				hit_count, status, sample_source_uri, asker_hashes, unique_askers, last_seen_at
			)
			VALUES (
				$1::uuid, $2::uuid, $3, $4, $5,
				1, 'open', $6,
				CASE WHEN $7 <> '' THEN jsonb_build_array($7::text) ELSE '[]'::jsonb END,
				CASE WHEN $7 <> '' THEN 1 ELSE 0 END,
				now()
			)
			ON CONFLICT (space_id, query_fingerprint) DO UPDATE SET
				hit_count = kb_knowledge_gaps.hit_count + 1,
				last_seen_at = now(),
				asker_hashes = CASE
					WHEN kb_knowledge_gaps.unique_askers < $8
					 AND $7 <> ''
					 AND NOT (kb_knowledge_gaps.asker_hashes @> jsonb_build_array($7::text))
					THEN kb_knowledge_gaps.asker_hashes || jsonb_build_array($7::text)
					ELSE kb_knowledge_gaps.asker_hashes
				END,
				unique_askers = CASE
					WHEN kb_knowledge_gaps.unique_askers < $8
					 AND $7 <> ''
					 AND NOT (kb_knowledge_gaps.asker_hashes @> jsonb_build_array($7::text))
					THEN jsonb_array_length(kb_knowledge_gaps.asker_hashes) + 1
					ELSE kb_knowledge_gaps.unique_askers
				END
			RETURNING id::text, hit_count, unique_askers
		)
		SELECT u.id, u.hit_count, u.unique_askers, COALESCE((SELECT unique_askers FROM prev), 0)
		FROM upserted u
	`, orgID, spaceID, fingerprint, sample, reason, strings.TrimSpace(in.SampleSourceURI), askerHash, KAnonymityMinAskers).
		Scan(&gapID, &hitCount, &uniqueAskers, &prevUnique)
	if err != nil {
		return nil, fmt.Errorf("kb: record knowledge gap: %w", err)
	}

	// Emit EventKBGapDetected ONLY after k-anonymity threshold is reached (never leak 1-2 asker queries).
	justUnlocked := prevUnique < KAnonymityMinAskers && uniqueAskers >= KAnonymityMinAskers
	if s.eventBus != nil && uniqueAskers >= KAnonymityMinAskers && (justUnlocked || hitCount == 10) {
		payload := extsdk.KBGapDetectedPayload{
			OrgID:     orgID,
			SpaceID:   spaceID,
			SpaceSlug: spaceSlug,
			GapID:     gapID,
			Query:     sample,
			MissCount: hitCount,
			SourceURI: strings.TrimSpace(in.SampleSourceURI),
		}
		if raw, mErr := json.Marshal(payload); mErr == nil {
			_ = s.eventBus.Publish(ctx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				ID:          uuid.NewString(),
				Type:        extsdk.EventKBGapDetected,
				Source:      "/modules/kb/gaps",
				OrgID:       orgID,
				SpaceID:     spaceID,
				SubjectURI:  fmt.Sprintf("fdb://%s/kb/gap/%s", spaceSlug, gapID),
				Time:        s.now(),
				Data:        raw,
			})
		}
	}

	return &RecordKnowledgeGapResult{
		Recorded:     true,
		GapID:        gapID,
		HitCount:     hitCount,
		UniqueAskers: uniqueAskers,
	}, nil
}

// ListKnowledgeGaps returns k-anonymized knowledge gaps (unique_askers >= 3) for a space.
// Callers MUST enforce Space PermAdmin before invoking this method.
// Entries with unique_askers < 3 are NEVER returned; only their aggregate suppressed_count is reported.
func (s *VFSService) ListKnowledgeGaps(ctx context.Context, spaceSlug, status string, limit int) (*ListKnowledgeGapsResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	status = strings.TrimSpace(status)
	if status != "" && !isValidGapStatus(status) {
		return nil, fmt.Errorf("%w: invalid gap status %q", ErrInvalidInput, status)
	}
	if limit <= 0 {
		limit = defaultGapsLimit
	}
	if limit > maxGapsLimit {
		limit = maxGapsLimit
	}

	// Red Team S3: NEVER expose exact count of suppressed (< k) rows to eliminate single-user
	// differential existence side-channels; keep suppressed_count=0 in DTO for backwards compatibility.
	var rows pgx.Rows
	if status != "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, space_id::text, sample_query, reason, hit_count, unique_askers,
			       status, resolved_target_uri, pinned_answer_md, last_seen_at,
			       COALESCE(resolved_by::text, ''), resolved_at, created_at
			FROM kb_knowledge_gaps
			WHERE space_id = $1::uuid AND status = $2 AND unique_askers >= $3
			ORDER BY unique_askers DESC, hit_count DESC, last_seen_at DESC
			LIMIT $4
		`, space.ID, status, KAnonymityMinAskers, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, space_id::text, sample_query, reason, hit_count, unique_askers,
			       status, resolved_target_uri, pinned_answer_md, last_seen_at,
			       COALESCE(resolved_by::text, ''), resolved_at, created_at
			FROM kb_knowledge_gaps
			WHERE space_id = $1::uuid AND unique_askers >= $2
			ORDER BY unique_askers DESC, hit_count DESC, last_seen_at DESC
			LIMIT $3
		`, space.ID, KAnonymityMinAskers, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: list knowledge gaps: %w", err)
	}
	defer rows.Close()

	items := make([]KnowledgeGap, 0)
	for rows.Next() {
		var g KnowledgeGap
		var resolvedAt sql.NullTime
		if err := rows.Scan(
			&g.ID, &g.SpaceID, &g.SampleQuery, &g.Reason, &g.HitCount, &g.UniqueAskers,
			&g.Status, &g.ResolvedTargetURI, &g.PinnedAnswerMD, &g.LastSeenAt,
			&g.ResolvedBy, &resolvedAt, &g.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan knowledge gap: %w", err)
		}
		g.LastSeenAt = g.LastSeenAt.UTC()
		g.CreatedAt = g.CreatedAt.UTC()
		if resolvedAt.Valid {
			t := resolvedAt.Time.UTC()
			g.ResolvedAt = &t
		}
		items = append(items, g)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate knowledge gaps: %w", err)
	}

	return &ListKnowledgeGapsResult{
		SpaceSlug:       space.Slug,
		KThreshold:      KAnonymityMinAskers,
		SuppressedCount: 0,
		Items:           items,
	}, nil
}

// PatchKnowledgeGap updates status / resolved_target_uri / pinned_answer_md on a k-anonymized gap.
// Callers MUST enforce Space PermAdmin before invoking this method.
// Enforces unique_askers >= KAnonymityMinAskers so suppressed gaps cannot be probed by UUID.
func (s *VFSService) PatchKnowledgeGap(
	ctx context.Context,
	spaceSlug, gapID string,
	in PatchKnowledgeGapInput,
	actorUserID string,
) (*KnowledgeGap, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	gapID = strings.TrimSpace(gapID)
	if _, err := uuid.Parse(gapID); err != nil {
		return nil, fmt.Errorf("%w: invalid gap id", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	setClauses := make([]string, 0, 5)
	args := []any{gapID, space.ID, KAnonymityMinAskers}
	argIdx := 4

	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		if !isValidGapStatus(st) {
			return nil, fmt.Errorf("%w: invalid gap status %q", ErrInvalidInput, st)
		}
		setClauses = append(setClauses, fmt.Sprintf("status = $%d", argIdx))
		args = append(args, st)
		argIdx++

		if st == GapStatusResolved || st == GapStatusDismissed || st == GapStatusIgnored {
			setClauses = append(setClauses, fmt.Sprintf("resolved_by = $%d::uuid", argIdx), "resolved_at = now()")
			args = append(args, nullableUUID(actorUserID))
			argIdx++
		} else if st == GapStatusOpen || st == GapStatusInProgress {
			setClauses = append(setClauses, "resolved_by = NULL", "resolved_at = NULL")
		}
	}

	if in.ResolvedTargetURI != nil {
		uri := strings.TrimSpace(*in.ResolvedTargetURI)
		if uri != "" && strings.Contains(uri, "://") {
			if _, uErr := extsdk.ParseURI(uri); uErr != nil {
				return nil, fmt.Errorf("%w: invalid resolved_target_uri: %v", ErrInvalidInput, uErr)
			}
		}
		setClauses = append(setClauses, fmt.Sprintf("resolved_target_uri = $%d", argIdx))
		args = append(args, uri)
		argIdx++
	}

	if in.PinnedAnswerMD != nil {
		ans := *in.PinnedAnswerMD
		if len(ans) > maxPinnedAnswerSize {
			return nil, fmt.Errorf("%w: pinned_answer_md exceeds %d bytes", ErrInvalidInput, maxPinnedAnswerSize)
		}
		setClauses = append(setClauses, fmt.Sprintf("pinned_answer_md = $%d", argIdx))
		args = append(args, ans)
		argIdx++
	}

	if len(setClauses) == 0 {
		return nil, fmt.Errorf("%w: at least one field must be provided", ErrInvalidInput)
	}

	query := fmt.Sprintf(`
		UPDATE kb_knowledge_gaps
		SET %s
		WHERE id = $1::uuid AND space_id = $2::uuid AND unique_askers >= $3
		RETURNING id::text, space_id::text, sample_query, reason, hit_count, unique_askers,
		          status, resolved_target_uri, pinned_answer_md, last_seen_at,
		          COALESCE(resolved_by::text, ''), resolved_at, created_at
	`, strings.Join(setClauses, ", "))

	var g KnowledgeGap
	var resolvedAt sql.NullTime
	err = s.pool.QueryRow(ctx, query, args...).Scan(
		&g.ID, &g.SpaceID, &g.SampleQuery, &g.Reason, &g.HitCount, &g.UniqueAskers,
		&g.Status, &g.ResolvedTargetURI, &g.PinnedAnswerMD, &g.LastSeenAt,
		&g.ResolvedBy, &resolvedAt, &g.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrGapNotFound, gapID)
		}
		return nil, fmt.Errorf("kb: patch knowledge gap %s: %w", gapID, err)
	}
	g.LastSeenAt = g.LastSeenAt.UTC()
	g.CreatedAt = g.CreatedAt.UTC()
	if resolvedAt.Valid {
		t := resolvedAt.Time.UTC()
		g.ResolvedAt = &t
	}
	return &g, nil
}
