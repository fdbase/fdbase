package kb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultProposalListLimit = 50
	maxProposalListLimit     = 200
	maxSummaryPoints         = 3
)

// EvidenceRef points back to a verifiable source file (with optional PDF page / Excel sheet hint).
type EvidenceRef struct {
	URI     string `json:"uri"`
	RelPath string `json:"rel_path,omitempty"`
	Title   string `json:"title,omitempty"`
	SHA256  string `json:"sha256,omitempty"`
	Anchor  string `json:"anchor,omitempty"`
	Page    int    `json:"page,omitempty"`
	Sheet   string `json:"sheet,omitempty"`
	Excerpt string `json:"excerpt,omitempty"`
}

// KBProposal is the structured Living KB update suggestion stored in kb_proposals.
type KBProposal struct {
	ID               string        `json:"id"`
	OrgID            string        `json:"org_id"`
	SpaceID          string        `json:"space_id"`
	SpaceSlug        string        `json:"space_slug"`
	ProposalType     string        `json:"proposal_type"`
	TargetRelPath    string        `json:"target_rel_path"`
	TargetFileID     string        `json:"target_file_id,omitempty"`
	BaseSHA256       string        `json:"base_sha256"`
	BaseVersionNo    *int          `json:"base_version_no,omitempty"`
	Title            string        `json:"title"`
	Rationale        string        `json:"rationale"`
	SummaryPoints    []string      `json:"summary_points"`
	ProposedContent  string        `json:"proposed_content"`
	UnifiedDiff      string        `json:"unified_diff"`
	EvidenceURIs     []EvidenceRef `json:"evidence_uris"`
	ConfidenceScore  float64       `json:"confidence_score"`
	RiskLevel        string        `json:"risk_level"`
	TriggerSource    string        `json:"trigger_source"`
	TriggerEventID   string        `json:"trigger_event_id,omitempty"`
	GapID            string        `json:"gap_id,omitempty"`
	DigestBatchKey   string        `json:"digest_batch_key,omitempty"`
	ApprovalID       string        `json:"approval_id,omitempty"`
	Status           string        `json:"status"`
	ConflictReason   string        `json:"conflict_reason,omitempty"`
	SecurityAlerts   []string      `json:"security_alerts,omitempty"`
	OriginActorID    string        `json:"origin_actor_id,omitempty"`
	CreatedBy        string        `json:"created_by,omitempty"`
	CreatedByAgent   string        `json:"created_by_agent,omitempty"`
	AppliedVersionNo *int          `json:"applied_version_no,omitempty"`
	AppliedAt        *time.Time    `json:"applied_at,omitempty"`
	ExpiresAt        *time.Time    `json:"expires_at,omitempty"`
	CreatedAt        time.Time     `json:"created_at"`
	UpdatedAt        time.Time     `json:"updated_at"`
}

// CreateProposalInput configures POST /api/v1/spaces/{slug}/kb/proposals and kb.create_proposal.
type CreateProposalInput struct {
	ProposalType      string        `json:"proposal_type"`
	TargetRelPath     string        `json:"target_rel_path"`
	Title             string        `json:"title"`
	Rationale         string        `json:"rationale,omitempty"`
	SummaryPoints     []string      `json:"summary_points,omitempty"`
	ProposedContent   string        `json:"proposed_content"`
	BaseSHA256        string        `json:"base_sha256,omitempty"`
	EvidenceURIs      []EvidenceRef `json:"evidence_uris,omitempty"`
	ConfidenceScore   float64       `json:"confidence_score,omitempty"`
	TriggerSource     string        `json:"trigger_source,omitempty"`
	TriggerEventID    string        `json:"trigger_event_id,omitempty"`
	GapID             string        `json:"gap_id,omitempty"`
	DigestBatchKey    string        `json:"digest_batch_key,omitempty"`
	DedupeKey         string        `json:"dedupe_key,omitempty"`
	OriginActorID     string        `json:"origin_actor_id,omitempty"`
	CreatedBy         string        `json:"created_by,omitempty"`
	CreatedByAgent    string        `json:"created_by_agent,omitempty"`
	ExpiresAt         *time.Time    `json:"expires_at,omitempty"`
	PreDetectedAlerts []string      `json:"-"`
}

// ListProposalsFilter filters GET /api/v1/spaces/{slug}/kb/proposals.
type ListProposalsFilter struct {
	Status         string
	TargetPath     string
	TriggerSource  string
	DigestBatchKey string
	Limit          int
	Offset         int
}

// ListProposalsResult is returned by ListProposals.
type ListProposalsResult struct {
	SpaceSlug        string       `json:"space_slug"`
	Proposals        []KBProposal `json:"proposals"`
	Total            int          `json:"total"`
	PendingCount     int          `json:"pending_count"`
	QuarantinedCount int          `json:"quarantined_count"`
}

// DecideProposalInput configures POST /api/v1/spaces/{slug}/kb/proposals/{id}/decide.
type DecideProposalInput struct {
	Decision         string         `json:"decision"` // "approved" | "rejected" (also accepts "approve" | "reject")
	Note             string         `json:"note,omitempty"`
	EditedContent    string         `json:"edited_content,omitempty"`
	EnforceCallerACL bool           `json:"-"`
	Caller           CallerIdentity `json:"-"`
	L1SpacePerm      string         `json:"-"`
}

// DecideProposalResult is returned by DecideProposal.
type DecideProposalResult struct {
	Proposal           *KBProposal `json:"proposal"`
	Applied            bool        `json:"applied"`
	Conflict           bool        `json:"conflict"`
	PublishedVersionNo *int        `json:"published_version_no,omitempty"`
}

// BatchDecideProposalsInput configures POST /api/v1/spaces/{slug}/kb/proposals/batch-decide.
type BatchDecideProposalsInput struct {
	ProposalIDs      []string       `json:"proposal_ids"`
	Decision         string         `json:"decision"`
	Note             string         `json:"note,omitempty"`
	EnforceCallerACL bool           `json:"-"`
	Caller           CallerIdentity `json:"-"`
}

// BatchDecideProposalItem reports one item outcome in BatchDecideProposals.
type BatchDecideProposalItem struct {
	ProposalID string `json:"proposal_id"`
	ApprovalID string `json:"approval_id,omitempty"`
	OK         bool   `json:"ok"`
	Status     string `json:"status,omitempty"`
	RiskLevel  string `json:"risk_level,omitempty"`
	Error      string `json:"error,omitempty"`
}

// BatchDecideProposalsResult is returned by BatchDecideProposals.
type BatchDecideProposalsResult struct {
	Decision  string                    `json:"decision"`
	Succeeded int                       `json:"succeeded"`
	Failed    int                       `json:"failed"`
	Results   []BatchDecideProposalItem `json:"results"`
}

type kbProposalApprovalPayload struct {
	ProposalID    string `json:"proposal_id"`
	SpaceID       string `json:"space_id"`
	SpaceSlug     string `json:"space_slug"`
	TargetRelPath string `json:"target_rel_path"`
	ProposalType  string `json:"proposal_type"`
	OriginActorID string `json:"origin_actor_id,omitempty"`
	RiskLevel     string `json:"risk_level"`
}

// --- Proposal Engine CRUD & L1 HITL Lifecycle ---

func (s *VFSService) hasProposalsTable(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM information_schema.tables
			WHERE table_schema = current_schema() AND table_name = 'kb_proposals'
		)
	`).Scan(&exists)
	return err == nil && exists
}

func normalizeProposalType(raw string) (string, error) {
	t := strings.ToLower(strings.TrimSpace(raw))
	if t == "" {
		t = ProposalTypeUpdateDoc
	}
	switch t {
	case ProposalTypeUpdateDoc, ProposalTypeCreateDoc, ProposalTypeUpdateStorefront,
		ProposalTypeDeprecateDoc, ProposalTypeFillGap, ProposalTypeVerifyRenew:
		return t, nil
	default:
		return "", fmt.Errorf("%w: invalid proposal_type %q", ErrInvalidInput, raw)
	}
}

func normalizeTriggerSource(raw string) (string, error) {
	t := strings.ToLower(strings.TrimSpace(raw))
	if t == "" {
		t = TriggerSourceManual
	}
	switch t {
	case TriggerSourceManual, TriggerSourceSourceUpsert, TriggerSourceConnectorSync,
		TriggerSourceGapCluster, TriggerSourceSLAReview, TriggerSourceMeetingFeedback, TriggerSourceScheduledDigest:
		return t, nil
	default:
		return "", fmt.Errorf("%w: invalid trigger_source %q", ErrInvalidInput, raw)
	}
}

// CreateProposal validates S1 ACL Dominance, scans S5 Prompt Injection, computes deterministic S2
// risk_level (Fail-Closed), creates a paired L1 HITL approval request (unless quarantined), and
// persists the proposal in kb_proposals. Zero AUTO_APPLIED_META direct writes!
func (s *VFSService) CreateProposal(ctx context.Context, spaceSlug string, in CreateProposalInput) (*KBProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	proposalType, err := normalizeProposalType(in.ProposalType)
	if err != nil {
		return nil, err
	}
	triggerSource, err := normalizeTriggerSource(in.TriggerSource)
	if err != nil {
		return nil, err
	}
	cleanTarget, err := sanitizeRelPath(in.TargetRelPath, false)
	if err != nil {
		return nil, err
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = fmt.Sprintf("更新 %s", path.Base(cleanTarget))
	}

	// Enrich evidence_uris with resolved rel_path & sha256 if missing, then enforce S1 ACL Dominance.
	evidence := make([]EvidenceRef, 0, len(in.EvidenceURIs))
	for _, ev := range in.EvidenceURIs {
		item := ev
		item.URI = strings.TrimSpace(item.URI)
		item.RelPath = strings.TrimSpace(item.RelPath)
		if item.URI == "" && item.RelPath != "" {
			if cleanEv, cErr := sanitizeRelPath(item.RelPath, false); cErr == nil {
				if sf, del, mErr := s.lookupFileMeta(ctx, space, cleanEv); mErr == nil && !del && sf != nil {
					item.URI = BuildDocSourceURI(space.Slug, sf.ID)
					item.RelPath = sf.RelPath
					if item.Title == "" {
						item.Title = path.Base(sf.RelPath)
					}
					if item.SHA256 == "" {
						item.SHA256 = sf.SHA256
					}
				}
			}
		}
		if item.Anchor == "" {
			if item.Page > 0 {
				item.Anchor = fmt.Sprintf("page=%d", item.Page)
			} else if strings.TrimSpace(item.Sheet) != "" {
				item.Anchor = "sheet=" + strings.TrimSpace(item.Sheet)
			}
		}
		evidence = append(evidence, item)
	}

	// S1 Security Lattice check #1 (at creation time).
	if err := s.CheckACLDominance(ctx, space.ID, cleanTarget, evidence); err != nil {
		return nil, err
	}

	// Load current target file & governance state for base_sha256, diff, and deterministic risk.
	var (
		targetFileID  string
		baseSHA       = normalizeExpectedSHA256(in.BaseSHA256)
		baseVerNo     *int
		oldContent    string
		authorityTier = AuthorityTierStandard
	)
	if sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, cleanTarget); mErr == nil && !deletedOnly && sf != nil {
		targetFileID = sf.ID
		if baseSHA == "" {
			baseSHA = strings.ToLower(strings.TrimSpace(sf.SHA256))
		}
		v := sf.VersionNo
		if v > 0 {
			baseVerNo = &v
		}
		if fc, rErr := s.ReadTextFile(ctx, space.Slug, cleanTarget); rErr == nil {
			oldContent = fc.Content
		}
		if gov, gErr := s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath); gErr == nil && gov != nil {
			authorityTier = gov.AuthorityTier
		}
	}

	proposedContent := in.ProposedContent
	if proposalType == ProposalTypeVerifyRenew && strings.TrimSpace(proposedContent) == "" {
		proposedContent = oldContent
	}

	oldVer := 0
	if baseVerNo != nil {
		oldVer = *baseVerNo
	}
	unifiedDiff, diffSummary := buildUnifiedDiff(cleanTarget, oldVer, oldVer+1, oldContent, proposedContent)
	changedLines := countDiffChangedLines(unifiedDiff)

	summaryPoints := sanitizeSummaryPoints(in.SummaryPoints, in.Rationale, diffSummary, oldContent, proposedContent)

	// S2: 100% deterministic Go risk computation (never trust LLM confidence_score to downgrade!).
	riskLevel := ComputeProposalRiskLevel(space.Kind, authorityTier, proposalType, changedLines)

	// S5: Deterministic Prompt Injection detection (merged with any upstream source alerts).
	scanTexts := append([]string{title, in.Rationale, proposedContent}, summaryPoints...)
	flagged, secAlerts := DetectPromptInjection(scanTexts...)
	if len(in.PreDetectedAlerts) > 0 {
		flagged = true
		seenAlert := make(map[string]struct{}, len(secAlerts)+len(in.PreDetectedAlerts))
		for _, a := range secAlerts {
			seenAlert[a] = struct{}{}
		}
		for _, a := range in.PreDetectedAlerts {
			trimmed := strings.TrimSpace(a)
			if trimmed == "" {
				continue
			}
			if _, dup := seenAlert[trimmed]; !dup {
				seenAlert[trimmed] = struct{}{}
				secAlerts = append(secAlerts, trimmed)
			}
		}
	}

	status := ProposalStatusPending
	if flagged {
		status = ProposalStatusQuarantined
	}

	originActorID := strings.TrimSpace(in.OriginActorID)
	createdBy := strings.TrimSpace(in.CreatedBy)
	if originActorID == "" && createdBy != "" {
		originActorID = createdBy
	}
	createdByAgent := strings.TrimSpace(in.CreatedByAgent)

	dedupeFP := strings.TrimSpace(in.DedupeKey)
	if dedupeFP == "" {
		h := sha256.Sum256([]byte(proposalType + "|" + cleanTarget + "|" + proposedContent + "|" + strings.TrimSpace(in.DigestBatchKey)))
		dedupeFP = hex.EncodeToString(h[:16])
	}

	conf := in.ConfidenceScore
	if conf < 0 {
		conf = 0
	}
	if conf > 1 {
		conf = 1
	}

	evJSON, _ := json.Marshal(evidence)
	spJSON, _ := json.Marshal(summaryPoints)
	alertsJSON, _ := json.Marshal(secAlerts)
	if len(secAlerts) == 0 {
		alertsJSON = []byte("[]")
	}

	var gapArg any
	if gid := strings.TrimSpace(in.GapID); gid != "" {
		if _, err := uuid.Parse(gid); err != nil {
			return nil, fmt.Errorf("%w: invalid gap_id", ErrInvalidInput)
		}
		gapArg = gid
	}

	// If an identical pending proposal already exists for (space_id, target_rel_path, dedupe_fingerprint), return it idempotently.
	if status == ProposalStatusPending && dedupeFP != "" {
		var existingID string
		if qErr := s.pool.QueryRow(ctx, `
			SELECT id::text FROM kb_proposals
			WHERE space_id = $1::uuid AND target_rel_path = $2 AND dedupe_fingerprint = $3 AND status = 'pending'
			LIMIT 1
		`, space.ID, cleanTarget, dedupeFP).Scan(&existingID); qErr == nil && existingID != "" {
			return s.getProposalByID(ctx, space, existingID)
		}
	}

	now := s.now()
	propID := uuid.NewString()

	// Create paired L1 HITL approval request ONLY for non-quarantined proposals.
	var approvalID string
	if status == ProposalStatusPending && s.approvals != nil {
		// S2: Record true human origin_actor_id as RequestedBy so L1 ErrSelfApprovalForbidden cannot be bypassed via AI!
		// Only pass a valid UUID to approvals.Create (automated SLA/background triggers leave requested_by NULL and record agent actor).
		reqBy := originActorID
		if reqBy == "" {
			reqBy = createdBy
		}
		actorType := "user"
		actorAuditID := reqBy
		if _, parseErr := uuid.Parse(reqBy); parseErr != nil {
			reqBy = ""
			actorType = "agent"
			actorAuditID = createdByAgent
			if actorAuditID == "" {
				actorAuditID = "kb-gardener"
			}
		}
		ctxSummary, _ := json.Marshal(map[string]any{
			"title":           title,
			"summary":         strings.Join(summaryPoints, "；"),
			"summary_points":  summaryPoints,
			"unified_diff":    unifiedDiff,
			"risk_level":      riskLevel,
			"proposal_id":     propID,
			"proposal_type":   proposalType,
			"target_rel_path": cleanTarget,
			"space_slug":      space.Slug,
			"origin_actor_id": originActorID,
		})
		payloadRaw, _ := json.Marshal(kbProposalApprovalPayload{
			ProposalID:    propID,
			SpaceID:       space.ID,
			SpaceSlug:     space.Slug,
			TargetRelPath: cleanTarget,
			ProposalType:  proposalType,
			OriginActorID: originActorID,
			RiskLevel:     riskLevel,
		})
		apvReq, apvErr := s.approvals.Create(ctx, approvals.CreateInput{
			OrgID:          space.OrgID,
			SpaceID:        space.ID,
			SpaceSlug:      space.Slug,
			Kind:           ApprovalKindProposalApply,
			ContextSummary: ctxSummary,
			Payload:        payloadRaw,
			RequestedBy:    reqBy,
			ActorType:      actorType,
			ActorID:        actorAuditID,
		})
		if apvErr != nil {
			return nil, fmt.Errorf("kb: create proposal approval: %w", apvErr)
		}
		approvalID = apvReq.ID
	}

	_, err = s.pool.Exec(ctx, `
		INSERT INTO kb_proposals (
			id, org_id, space_id, proposal_type, target_rel_path, target_file_id,
			base_sha256, base_version_no, title, rationale, summary_points,
			proposed_content, unified_diff, evidence_uris, confidence_score,
			risk_level, trigger_source, trigger_event_id, gap_id, digest_batch_key,
			dedupe_fingerprint, auto_publish, approval_id, status, security_alerts,
			origin_actor_id, created_by, created_by_agent, expires_at, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid,
			$7, $8, $9, $10, $11::jsonb,
			$12, $13, $14::jsonb, $15,
			$16, $17, $18, $19::uuid, $20,
			$21, false, $22::uuid, $23, $24::jsonb,
			$25::uuid, $26::uuid, $27, $28, $29, $29
		)
	`, propID, space.OrgID, space.ID, proposalType, cleanTarget, nullableUUID(targetFileID),
		baseSHA, baseVerNo, title, strings.TrimSpace(in.Rationale), spJSON,
		proposedContent, unifiedDiff, evJSON, conf,
		riskLevel, triggerSource, strings.TrimSpace(in.TriggerEventID), gapArg, strings.TrimSpace(in.DigestBatchKey),
		dedupeFP, nullableUUID(approvalID), status, alertsJSON,
		nullableUUID(originActorID), nullableUUID(createdBy), createdByAgent, in.ExpiresAt, now)
	if err != nil {
		return nil, fmt.Errorf("kb: insert kb_proposals: %w", err)
	}

	// S5: Emit extsdk.EventKBSecurityInjectionFlagged immediately on quarantine.
	if flagged {
		s.publishInjectionFlaggedEvent(ctx, space, propID, cleanTarget, secAlerts, originActorID)
	}

	return s.getProposalByID(ctx, space, propID)
}

func (s *VFSService) publishInjectionFlaggedEvent(ctx context.Context, space spaceRecord, proposalID, targetPath string, signals []string, actorID string) {
	if s.eventBus == nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"proposal_id":     proposalID,
		"space_id":        space.ID,
		"space_slug":      space.Slug,
		"target_rel_path": targetPath,
		"signals":         signals,
		"status":          ProposalStatusQuarantined,
		"actor_id":        actorID,
	})
	if err != nil {
		return
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        extsdk.EventKBSecurityInjectionFlagged,
		Source:      "/modules/kb/proposals",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  fmt.Sprintf("fdb://%s/kb/proposal/%s", space.Slug, proposalID),
		Time:        s.now(),
		Data:        payload,
	})
}

// ListProposals lists proposals in spaceSlug filtered by status/target_path/trigger_source/digest_batch_key,
// enforcing caller path ACL and restricting quarantined items to space admins.
func (s *VFSService) ListProposals(ctx context.Context, spaceSlug string, f ListProposalsFilter, caller CallerIdentity, l1SpacePerm string) (*ListProposalsResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	limit := f.Limit
	if limit <= 0 {
		limit = defaultProposalListLimit
	}
	if limit > maxProposalListLimit {
		limit = maxProposalListLimit
	}
	offset := f.Offset
	if offset < 0 {
		offset = 0
	}
	isAdmin := aclPermRank(l1SpacePerm) >= aclPermRank(ACLPermAdmin)

	var targetPrefix string
	if tp := strings.TrimSpace(f.TargetPath); tp != "" {
		if norm, nErr := normalizeParentPath(tp); nErr == nil {
			targetPrefix = norm
		}
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, proposal_type, target_rel_path,
		       COALESCE(target_file_id::text, ''), base_sha256, base_version_no,
		       title, rationale, summary_points, proposed_content, unified_diff,
		       evidence_uris, confidence_score, risk_level, trigger_source,
		       trigger_event_id, COALESCE(gap_id::text, ''), digest_batch_key,
		       COALESCE(approval_id::text, ''), status, conflict_reason, security_alerts,
		       COALESCE(origin_actor_id::text, ''), COALESCE(created_by::text, ''),
		       created_by_agent, applied_version_no, applied_at, expires_at,
		       created_at, updated_at
		FROM kb_proposals
		WHERE space_id = $1::uuid
		  AND ($2 = '' OR status = $2)
		  AND ($3 = '' OR target_rel_path = $3 OR target_rel_path LIKE $4 ESCAPE '\')
		  AND ($5 = '' OR trigger_source = $5)
		  AND ($6 = '' OR digest_batch_key = $6)
		  AND ($7 OR status <> 'quarantined')
		ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'conflict' THEN 1 ELSE 2 END, created_at DESC
		LIMIT $8 OFFSET $9
	`, space.ID, strings.TrimSpace(f.Status), targetPrefix, escapeLikePrefix(targetPrefix)+"/%",
		strings.TrimSpace(f.TriggerSource), strings.TrimSpace(f.DigestBatchKey), isAdmin, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("kb: list proposals: %w", err)
	}
	defer rows.Close()

	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
	if err != nil {
		return nil, err
	}

	out := &ListProposalsResult{
		SpaceSlug: space.Slug,
		Proposals: []KBProposal{},
	}
	for rows.Next() {
		p, scanErr := scanProposalRow(rows, space.Slug)
		if scanErr != nil {
			return nil, scanErr
		}
		if len(policies) > 0 {
			eff, _ := evaluatePathWithPolicies(policies, p.TargetRelPath, false, caller, l1SpacePerm)
			if aclPermRank(eff) < aclPermRank(ACLPermRead) {
				continue
			}
		}
		out.Proposals = append(out.Proposals, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if len(policies) == 0 {
		_ = s.pool.QueryRow(ctx, `
			SELECT
				COUNT(*) FILTER (WHERE $2 OR status <> 'quarantined')::int,
				COUNT(*) FILTER (WHERE status = 'pending')::int,
				CASE WHEN $2 THEN COUNT(*) FILTER (WHERE status = 'quarantined')::int ELSE 0 END
			FROM kb_proposals
			WHERE space_id = $1::uuid
		`, space.ID, isAdmin).Scan(&out.Total, &out.PendingCount, &out.QuarantinedCount)
	} else {
		// ACL-filtered counts so restricted proposal existence does not leak through counters.
		cRows, cErr := s.pool.Query(ctx, `
			SELECT status, target_rel_path
			FROM kb_proposals
			WHERE space_id = $1::uuid
			  AND ($2 OR status <> 'quarantined')
		`, space.ID, isAdmin)
		if cErr == nil {
			defer cRows.Close()
			for cRows.Next() {
				var st, tp string
				if err := cRows.Scan(&st, &tp); err != nil {
					continue
				}
				eff, _ := evaluatePathWithPolicies(policies, tp, false, caller, l1SpacePerm)
				if aclPermRank(eff) < aclPermRank(ACLPermRead) {
					continue
				}
				out.Total++
				if st == ProposalStatusPending {
					out.PendingCount++
				} else if st == ProposalStatusQuarantined && isAdmin {
					out.QuarantinedCount++
				}
			}
		}
	}

	return out, nil
}

// GetProposal returns a single proposal after verifying space ownership and caller path ACL.
func (s *VFSService) GetProposal(ctx context.Context, spaceSlug, proposalID string, caller CallerIdentity, l1SpacePerm string) (*KBProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(proposalID)); err != nil {
		return nil, fmt.Errorf("%w: invalid proposal id", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	prop, err := s.getProposalByID(ctx, space, proposalID)
	if err != nil {
		return nil, err
	}
	if prop.Status == ProposalStatusQuarantined && aclPermRank(l1SpacePerm) < aclPermRank(ACLPermAdmin) {
		return nil, ErrACLForbidden
	}
	if _, aclErr := s.EnforcePathACL(ctx, space.ID, prop.TargetRelPath, false, caller, l1SpacePerm, ACLPermRead); aclErr != nil {
		return nil, aclErr
	}
	return prop, nil
}

func (s *VFSService) getProposalByID(ctx context.Context, space spaceRecord, proposalID string) (*KBProposal, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, proposal_type, target_rel_path,
		       COALESCE(target_file_id::text, ''), base_sha256, base_version_no,
		       title, rationale, summary_points, proposed_content, unified_diff,
		       evidence_uris, confidence_score, risk_level, trigger_source,
		       trigger_event_id, COALESCE(gap_id::text, ''), digest_batch_key,
		       COALESCE(approval_id::text, ''), status, conflict_reason, security_alerts,
		       COALESCE(origin_actor_id::text, ''), COALESCE(created_by::text, ''),
		       created_by_agent, applied_version_no, applied_at, expires_at,
		       created_at, updated_at
		FROM kb_proposals
		WHERE id = $1::uuid AND space_id = $2::uuid
		LIMIT 1
	`, proposalID, space.ID)
	p, err := scanProposalRow(row, space.Slug)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrProposalNotFound
		}
		return nil, fmt.Errorf("kb: get proposal: %w", err)
	}
	return &p, nil
}

type proposalRowScanner interface {
	Scan(dest ...any) error
}

func scanProposalRow(row proposalRowScanner, spaceSlug string) (KBProposal, error) {
	var (
		p          KBProposal
		baseVer    sql.NullInt32
		appliedVer sql.NullInt32
		appliedAt  sql.NullTime
		expiresAt  sql.NullTime
		spRaw      []byte
		evRaw      []byte
		alertsRaw  []byte
	)
	err := row.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.ProposalType, &p.TargetRelPath,
		&p.TargetFileID, &p.BaseSHA256, &baseVer,
		&p.Title, &p.Rationale, &spRaw, &p.ProposedContent, &p.UnifiedDiff,
		&evRaw, &p.ConfidenceScore, &p.RiskLevel, &p.TriggerSource,
		&p.TriggerEventID, &p.GapID, &p.DigestBatchKey,
		&p.ApprovalID, &p.Status, &p.ConflictReason, &alertsRaw,
		&p.OriginActorID, &p.CreatedBy,
		&p.CreatedByAgent, &appliedVer, &appliedAt, &expiresAt,
		&p.CreatedAt, &p.UpdatedAt,
	)
	if err != nil {
		return KBProposal{}, err
	}
	p.SpaceSlug = spaceSlug
	p.BaseVersionNo = nullableInt32Ptr(baseVer)
	p.AppliedVersionNo = nullableInt32Ptr(appliedVer)
	if appliedAt.Valid {
		t := appliedAt.Time.UTC()
		p.AppliedAt = &t
	}
	if expiresAt.Valid {
		t := expiresAt.Time.UTC()
		p.ExpiresAt = &t
	}
	p.CreatedAt = p.CreatedAt.UTC()
	p.UpdatedAt = p.UpdatedAt.UTC()

	_ = json.Unmarshal(spRaw, &p.SummaryPoints)
	if p.SummaryPoints == nil {
		p.SummaryPoints = []string{}
	}
	_ = json.Unmarshal(evRaw, &p.EvidenceURIs)
	if p.EvidenceURIs == nil {
		p.EvidenceURIs = []EvidenceRef{}
	}
	_ = json.Unmarshal(alertsRaw, &p.SecurityAlerts)
	if p.SecurityAlerts == nil {
		p.SecurityAlerts = []string{}
	}
	return p, nil
}

func normalizeProposalDecision(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "approve", approvals.DecisionApproved:
		return approvals.DecisionApproved, nil
	case "reject", approvals.DecisionRejected:
		return approvals.DecisionRejected, nil
	default:
		return "", fmt.Errorf("%w: decision must be approved or rejected", ErrInvalidInput)
	}
}

func countDiffChangedLines(diff string) int {
	count := 0
	for _, line := range strings.Split(diff, "\n") {
		if strings.HasPrefix(line, "+++") || strings.HasPrefix(line, "---") {
			continue
		}
		if strings.HasPrefix(line, "+") || strings.HasPrefix(line, "-") {
			count++
		}
	}
	return count
}

func sanitizeSummaryPoints(provided []string, rationale, diffSummary, oldText, newText string) []string {
	var out []string
	seen := make(map[string]struct{})
	add := func(s string) {
		clean := strings.TrimSpace(strings.TrimLeft(s, "-*•0123456789.、 "))
		if clean == "" {
			return
		}
		clean = truncatePluginSnippet(clean, 140)
		if _, dup := seen[clean]; dup || len(out) >= maxSummaryPoints {
			return
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	for _, p := range provided {
		add(p)
	}
	if len(out) > 0 {
		return out
	}
	if strings.TrimSpace(rationale) != "" {
		add(rationale)
	}
	// Derive concise human-readable bullets from newly added headings or substantive lines.
	oldSet := make(map[string]struct{})
	for _, l := range splitLinesForDiff(oldText) {
		oldSet[strings.TrimSpace(l)] = struct{}{}
	}
	var addedLines []string
	for _, l := range splitLinesForDiff(newText) {
		trimmed := strings.TrimSpace(l)
		if trimmed == "" || strings.HasPrefix(trimmed, "---") || strings.HasPrefix(trimmed, "```") {
			continue
		}
		if _, exists := oldSet[trimmed]; !exists {
			addedLines = append(addedLines, trimmed)
		}
	}
	// Prefer headings first, then bullet/key lines.
	sort.SliceStable(addedLines, func(i, j int) bool {
		hi := strings.HasPrefix(addedLines[i], "#")
		hj := strings.HasPrefix(addedLines[j], "#")
		return hi && !hj
	})
	for _, l := range addedLines {
		if len(out) >= maxSummaryPoints {
			break
		}
		if strings.HasPrefix(l, "#") {
			add("更新章节：" + strings.TrimSpace(strings.TrimLeft(l, "#")))
		} else {
			add("新增内容：" + l)
		}
	}
	if len(out) == 0 && strings.TrimSpace(diffSummary) != "" {
		add(diffSummary)
	}
	return out
}
