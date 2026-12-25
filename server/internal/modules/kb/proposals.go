package kb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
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
	SummaryOnly    bool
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

type resolvedEvidenceLink struct {
	fileID  string
	relPath string
}

// --- Proposal Engine CRUD & L1 HITL Lifecycle ---

func (s *VFSService) hasProposalsTable(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	if s.proposalsTableReady.Load() {
		return true
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT to_regclass(current_schema() || '.kb_proposals') IS NOT NULL
	`).Scan(&exists)
	if err == nil && exists {
		s.proposalsTableReady.Store(true)
		return true
	}
	return false
}

func (s *VFSService) hasProposalEvidencesTable(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	if s.proposalEvidencesTableReady.Load() {
		return true
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT to_regclass(current_schema() || '.kb_proposal_evidences') IS NOT NULL
	`).Scan(&exists)
	if err == nil && exists {
		s.proposalEvidencesTableReady.Store(true)
		return true
	}
	return false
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

// CreateProposal validates S1 ACL Dominance, scans S5 Prompt Injection (including EvidenceURIs),
// computes deterministic S2 risk_level (Fail-Closed), atomically claims the dedupe slot BEFORE
// creating a paired L1 HITL approval request (preventing orphan approvals), and persists the
// proposal + normalized kb_proposal_evidences rows. Zero AUTO_APPLIED_META direct writes!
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

	// Enrich evidence_uris with resolved rel_path & sha256 if missing (NEVER falling back from an
	// unresolvable kb/vfs URI to client rel_path, and NEVER overwriting a mismatched client rel_path
	// so CheckACLDominance rejects mismatch attempts fail-closed).
	evidence := make([]EvidenceRef, 0, len(in.EvidenceURIs))
	evidenceLinks := make([]resolvedEvidenceLink, 0, len(in.EvidenceURIs))
	for _, ev := range in.EvidenceURIs {
		item := ev
		item.URI = strings.TrimSpace(item.URI)
		item.RelPath = strings.TrimSpace(item.RelPath)
		item.SHA256 = strings.ToLower(strings.TrimSpace(item.SHA256))

		if item.URI != "" {
			if parsed, pErr := extsdk.ParseURI(item.URI); pErr == nil && strings.EqualFold(parsed.Space, space.Slug) {
				prov := strings.ToLower(strings.TrimSpace(parsed.Provider))
				if prov == "kb" || prov == "vfs" {
					var sf *SpaceFile
					if meta, ok := s.LookupSpaceFile(ctx, space.ID, parsed.ResourceID); ok && meta != nil {
						sf = &SpaceFile{ID: meta.ID, SpaceID: space.ID, RelPath: meta.RelPath, SHA256: meta.SHA256}
					} else if _, uuidErr := uuid.Parse(strings.TrimSpace(parsed.ResourceID)); uuidErr != nil {
						if cleanEv, cErr := sanitizeRelPath(parsed.ResourceID, false); cErr == nil {
							if found, del, mErr := s.lookupFileMeta(ctx, space, cleanEv); mErr == nil && !del && found != nil {
								sf = found
							}
						}
					}
					if sf != nil {
						if item.RelPath == "" {
							item.RelPath = sf.RelPath
						}
						if item.Title == "" {
							item.Title = path.Base(sf.RelPath)
						}
						if item.SHA256 == "" {
							item.SHA256 = strings.ToLower(strings.TrimSpace(sf.SHA256))
						}
						evidenceLinks = append(evidenceLinks, resolvedEvidenceLink{
							fileID:  sf.ID,
							relPath: sf.RelPath,
						})
					}
				}
			}
		} else if item.RelPath != "" {
			if cleanEv, cErr := sanitizeRelPath(item.RelPath, false); cErr == nil {
				if sf, del, mErr := s.lookupFileMeta(ctx, space, cleanEv); mErr == nil && !del && sf != nil {
					item.URI = BuildDocSourceURI(space.Slug, sf.ID)
					item.RelPath = sf.RelPath
					if item.Title == "" {
						item.Title = path.Base(sf.RelPath)
					}
					if item.SHA256 == "" {
						item.SHA256 = strings.ToLower(strings.TrimSpace(sf.SHA256))
					}
					evidenceLinks = append(evidenceLinks, resolvedEvidenceLink{
						fileID:  sf.ID,
						relPath: sf.RelPath,
					})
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

	// S1 Security Lattice check #1 (at creation time, mandatory SHA-256 + strict URI/RelPath binding).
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

	// S5: Deterministic Prompt Injection detection (title, rationale, proposed content, summary_points, AND evidence_uris).
	scanTexts := make([]string, 0, 3+len(summaryPoints)+len(evidence)*4)
	scanTexts = append(scanTexts, title, in.Rationale, proposedContent)
	scanTexts = append(scanTexts, summaryPoints...)
	scanTexts = append(scanTexts, collectEvidenceScanTexts(evidence)...)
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

	now := s.now()
	propID := uuid.NewString()

	// Atomically claim the (space_id, target_rel_path, dedupe_fingerprint) slot BEFORE creating an L1 approval
	// so concurrent duplicate requests NEVER leak orphan L1 approval_requests rows!
	var insertedID string
	err = s.pool.QueryRow(ctx, `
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
			$21, false, NULL, $22, $23::jsonb,
			$24::uuid, $25::uuid, $26, $27, $28, $28
		)
		ON CONFLICT (space_id, target_rel_path, dedupe_fingerprint)
			WHERE status = 'pending' AND dedupe_fingerprint <> ''
		DO NOTHING
		RETURNING id::text
	`, propID, space.OrgID, space.ID, proposalType, cleanTarget, nullableUUID(targetFileID),
		baseSHA, baseVerNo, title, strings.TrimSpace(in.Rationale), spJSON,
		proposedContent, unifiedDiff, evJSON, conf,
		riskLevel, triggerSource, strings.TrimSpace(in.TriggerEventID), gapArg, strings.TrimSpace(in.DigestBatchKey),
		dedupeFP, status, alertsJSON,
		nullableUUID(originActorID), nullableUUID(createdBy), createdByAgent, in.ExpiresAt, now).Scan(&insertedID)
	if errors.Is(err, pgx.ErrNoRows) {
		// Dedupe slot already claimed by an identical pending proposal — return it idempotently.
		var existingID string
		if qErr := s.pool.QueryRow(ctx, `
			SELECT id::text FROM kb_proposals
			WHERE space_id = $1::uuid AND target_rel_path = $2 AND dedupe_fingerprint = $3 AND status = 'pending'
			LIMIT 1
		`, space.ID, cleanTarget, dedupeFP).Scan(&existingID); qErr == nil && existingID != "" {
			return s.getProposalByID(ctx, space, existingID)
		}
		return nil, fmt.Errorf("kb: duplicate pending proposal conflict for %s", cleanTarget)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: insert kb_proposals: %w", err)
	}

	// Populate normalized kb_proposal_evidences index rows for O(log N) S1 reverse-invalidation.
	s.insertProposalEvidences(ctx, space.ID, propID, evidenceLinks)

	// Create paired L1 HITL approval request ONLY for non-quarantined proposals after slot claim succeeded.
	if status == ProposalStatusPending && s.approvals != nil {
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
			// Roll back the claimed proposal slot cleanly so no pending proposal exists without L1 approval.
			_, _ = s.pool.Exec(ctx, `DELETE FROM kb_proposals WHERE id = $1::uuid`, propID)
			return nil, fmt.Errorf("kb: create proposal approval: %w", apvErr)
		}
		if _, linkErr := s.pool.Exec(ctx, `
			UPDATE kb_proposals SET approval_id = $2::uuid, updated_at = now()
			WHERE id = $1::uuid
		`, propID, apvReq.ID); linkErr != nil {
			// Cancel the newly created L1 approval so no orphan approval remains.
			_, _ = s.approvals.Decide(ctx, apvReq.ID, "system:proposal-rollback", approvals.DecisionRejected, "failed to link proposal approval_id")
			_, _ = s.pool.Exec(ctx, `DELETE FROM kb_proposals WHERE id = $1::uuid`, propID)
			return nil, fmt.Errorf("kb: link proposal approval: %w", linkErr)
		}
	}

	// S5: Emit extsdk.EventKBSecurityInjectionFlagged immediately on quarantine.
	if flagged {
		s.publishInjectionFlaggedEvent(ctx, space, propID, cleanTarget, secAlerts, originActorID)
	}

	return s.getProposalByID(ctx, space, propID)
}

func (s *VFSService) insertProposalEvidences(ctx context.Context, spaceID, proposalID string, links []resolvedEvidenceLink) {
	if len(links) == 0 || !s.hasProposalEvidencesTable(ctx) {
		return
	}
	batch := &pgx.Batch{}
	seen := make(map[string]struct{}, len(links))
	for _, lk := range links {
		key := lk.fileID + "|" + lk.relPath
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		batch.Queue(`
			INSERT INTO kb_proposal_evidences (space_id, proposal_id, source_file_id, source_rel_path)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4)
		`, spaceID, proposalID, nullableUUID(lk.fileID), lk.relPath)
	}
	if batch.Len() == 0 {
		return
	}
	br := s.pool.SendBatch(ctx, batch)
	for i := 0; i < batch.Len(); i++ {
		if _, err := br.Exec(); err != nil {
			slog.Warn("kb: insert kb_proposal_evidences failed", "proposal_id", proposalID, "error", err)
		}
	}
	_ = br.Close()
}

// rewriteProposalsForMoveTx cascades file/folder renames and moves to active kb_proposals
// (both target_rel_path AND evidence_uris JSONB rel_path/path-URI) and kb_proposal_evidences
// inside the caller's move transaction (P0-C2).
func (s *VFSService) rewriteProposalsForMoveTx(ctx context.Context, tx pgx.Tx, spaceID, srcClean, dstClean string, isFolder bool) error {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil
	}
	hasEvTable := s.hasProposalEvidencesTable(ctx)
	srcPrefixLike := escapeLikePrefix(srcClean) + "/%"

	// 1. Rewrite evidence_uris JSONB on active proposals referencing the moved file/subtree BEFORE
	//    rewriting kb_proposal_evidences.source_rel_path so the index query matches the old path.
	if err := s.rewriteProposalEvidenceJSONForMoveTx(ctx, tx, spaceID, srcClean, dstClean, srcPrefixLike, isFolder, hasEvTable); err != nil {
		return err
	}

	// 2. Rewrite kb_proposals.target_rel_path and kb_proposal_evidences.source_rel_path.
	if isFolder {
		if _, err := tx.Exec(ctx, `
			UPDATE kb_proposals
			SET target_rel_path = $3 || substr(target_rel_path, char_length($2) + 1),
			    updated_at = now()
			WHERE space_id = $1::uuid
			  AND status IN ('pending', 'approved', 'conflict')
			  AND (target_rel_path = $2 OR target_rel_path LIKE $4 ESCAPE '\')
		`, spaceID, srcClean, dstClean, srcPrefixLike); err != nil {
			return fmt.Errorf("kb: rewrite kb_proposals subtree on folder move: %w", err)
		}
		if hasEvTable {
			if _, err := tx.Exec(ctx, `
				UPDATE kb_proposal_evidences
				SET source_rel_path = $3 || substr(source_rel_path, char_length($2) + 1)
				WHERE space_id = $1::uuid
				  AND (source_rel_path = $2 OR source_rel_path LIKE $4 ESCAPE '\')
			`, spaceID, srcClean, dstClean, srcPrefixLike); err != nil {
				return fmt.Errorf("kb: rewrite kb_proposal_evidences subtree on folder move: %w", err)
			}
		}
		return nil
	}

	if _, err := tx.Exec(ctx, `
		UPDATE kb_proposals
		SET target_rel_path = $3,
		    updated_at = now()
		WHERE space_id = $1::uuid
		  AND status IN ('pending', 'approved', 'conflict')
		  AND target_rel_path = $2
	`, spaceID, srcClean, dstClean); err != nil {
		return fmt.Errorf("kb: rewrite kb_proposals on file move: %w", err)
	}
	if hasEvTable {
		if _, err := tx.Exec(ctx, `
			UPDATE kb_proposal_evidences
			SET source_rel_path = $3
			WHERE space_id = $1::uuid AND source_rel_path = $2
		`, spaceID, srcClean, dstClean); err != nil {
			return fmt.Errorf("kb: rewrite kb_proposal_evidences on file move: %w", err)
		}
	}
	return nil
}

func rewriteMovedRelPath(p, srcClean, dstClean string, isFolder bool) (string, bool) {
	norm := strings.Trim(strings.TrimSpace(p), "/")
	if norm == "" {
		return p, false
	}
	if norm == srcClean {
		return dstClean, true
	}
	if isFolder && strings.HasPrefix(norm, srcClean+"/") {
		return dstClean + norm[len(srcClean):], true
	}
	return p, false
}

func (s *VFSService) rewriteProposalEvidenceJSONForMoveTx(
	ctx context.Context,
	tx pgx.Tx,
	spaceID, srcClean, dstClean, srcPrefixLike string,
	isFolder, hasEvTable bool,
) error {
	var (
		rows pgx.Rows
		err  error
	)
	if hasEvTable {
		if isFolder {
			rows, err = tx.Query(ctx, `
				SELECT p.id::text, p.evidence_uris
				FROM kb_proposals p
				WHERE p.space_id = $1::uuid
				  AND p.status IN ('pending', 'approved', 'conflict')
				  AND p.evidence_uris <> '[]'::jsonb
				  AND (
					  EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e
						  WHERE e.proposal_id = p.id
						    AND (e.source_rel_path = $2 OR e.source_rel_path LIKE $3 ESCAPE '\')
					  )
					  OR NOT EXISTS (SELECT 1 FROM kb_proposal_evidences e WHERE e.proposal_id = p.id)
				  )
			`, spaceID, srcClean, srcPrefixLike)
		} else {
			rows, err = tx.Query(ctx, `
				SELECT p.id::text, p.evidence_uris
				FROM kb_proposals p
				WHERE p.space_id = $1::uuid
				  AND p.status IN ('pending', 'approved', 'conflict')
				  AND p.evidence_uris <> '[]'::jsonb
				  AND (
					  EXISTS (
						  SELECT 1 FROM kb_proposal_evidences e
						  WHERE e.proposal_id = p.id AND e.source_rel_path = $2
					  )
					  OR NOT EXISTS (SELECT 1 FROM kb_proposal_evidences e WHERE e.proposal_id = p.id)
				  )
			`, spaceID, srcClean)
		}
	} else {
		rows, err = tx.Query(ctx, `
			SELECT id::text, evidence_uris
			FROM kb_proposals
			WHERE space_id = $1::uuid
			  AND status IN ('pending', 'approved', 'conflict')
			  AND evidence_uris <> '[]'::jsonb
		`, spaceID)
	}
	if err != nil {
		return fmt.Errorf("kb: query proposals for evidence move rewrite: %w", err)
	}
	type evUpdate struct {
		id  string
		raw []byte
	}
	var updates []evUpdate
	for rows.Next() {
		var id string
		var raw []byte
		if scanErr := rows.Scan(&id, &raw); scanErr != nil {
			rows.Close()
			return scanErr
		}
		var evs []EvidenceRef
		if json.Unmarshal(raw, &evs) != nil || len(evs) == 0 {
			continue
		}
		changed := false
		for i := range evs {
			if nextRel, ok := rewriteMovedRelPath(evs[i].RelPath, srcClean, dstClean, isFolder); ok {
				evs[i].RelPath = nextRel
				changed = true
			}
			// Also rewrite path-based vfs/file/<relPath> URIs when resource_id is not a UUID.
			if u := strings.TrimSpace(evs[i].URI); u != "" {
				if parsed, pErr := extsdk.ParseURI(u); pErr == nil && (parsed.Provider == "vfs" || parsed.Provider == "kb") {
					if _, uuidErr := uuid.Parse(strings.TrimSpace(parsed.ResourceID)); uuidErr != nil {
						if nextRes, ok := rewriteMovedRelPath(parsed.ResourceID, srcClean, dstClean, isFolder); ok {
							nextURI := fmt.Sprintf("fdb://%s/%s/%s/%s", parsed.Space, parsed.Provider, parsed.Kind, nextRes)
							if parsed.Anchor != "" {
								nextURI += "#" + parsed.Anchor
							}
							evs[i].URI = nextURI
							changed = true
						}
					}
				}
			}
		}
		if changed {
			if encoded, mErr := json.Marshal(evs); mErr == nil {
				updates = append(updates, evUpdate{id: id, raw: encoded})
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, u := range updates {
		if _, err := tx.Exec(ctx, `
			UPDATE kb_proposals SET evidence_uris = $2::jsonb, updated_at = now()
			WHERE id = $1::uuid
		`, u.id, u.raw); err != nil {
			return fmt.Errorf("kb: update kb_proposals evidence_uris on move: %w", err)
		}
	}
	return nil
}

// expireProposalsForDeleteTx expires active proposals targeting a deleted file or folder subtree
// inside the delete transaction and returns paired approval IDs to cancel post-commit (P0-C2).
func (s *VFSService) expireProposalsForDeleteTx(ctx context.Context, tx pgx.Tx, spaceID, cleanPath string, isFolder bool) ([]string, error) {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil, nil
	}
	reason := fmt.Sprintf("目标文档 %s 已被删除，该更新建议已自动作废", cleanPath)
	var (
		rows pgx.Rows
		err  error
	)
	if isFolder {
		prefixLike := escapeLikePrefix(cleanPath) + "/%"
		rows, err = tx.Query(ctx, `
			UPDATE kb_proposals
			SET status = 'expired',
			    conflict_reason = $4,
			    updated_at = now()
			WHERE space_id = $1::uuid
			  AND status IN ('pending', 'approved')
			  AND (target_rel_path = $2 OR target_rel_path LIKE $3 ESCAPE '\')
			RETURNING COALESCE(approval_id::text, '')
		`, spaceID, cleanPath, prefixLike, reason)
	} else {
		rows, err = tx.Query(ctx, `
			UPDATE kb_proposals
			SET status = 'expired',
			    conflict_reason = $3,
			    updated_at = now()
			WHERE space_id = $1::uuid
			  AND status IN ('pending', 'approved')
			  AND target_rel_path = $2
			RETURNING COALESCE(approval_id::text, '')
		`, spaceID, cleanPath, reason)
	}
	if err != nil {
		return nil, fmt.Errorf("kb: expire proposals on delete: %w", err)
	}
	defer rows.Close()
	var approvalIDs []string
	for rows.Next() {
		var apvID string
		if scanErr := rows.Scan(&apvID); scanErr == nil && apvID != "" {
			approvalIDs = append(approvalIDs, apvID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return approvalIDs, nil
}

func (s *VFSService) cancelProposalApprovalsPostCommit(ctx context.Context, approvalIDs []string, actorID, reason string) {
	if s == nil || s.approvals == nil || len(approvalIDs) == 0 {
		return
	}
	decider := strings.TrimSpace(actorID)
	if decider == "" {
		decider = "system:vfs-delete"
	}
	for _, apvID := range approvalIDs {
		if _, err := s.approvals.Decide(ctx, apvID, decider, approvals.DecisionRejected, reason); err != nil && !errors.Is(err, approvals.ErrAlreadyDecided) && !errors.Is(err, approvals.ErrExpired) && !errors.Is(err, approvals.ErrNotFound) {
			slog.Warn("kb: cancel paired proposal approval after delete failed", "approval_id", apvID, "error", err)
		}
	}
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

func proposalSelectColumns(summaryOnly bool) string {
	if summaryOnly {
		return `id::text, org_id::text, space_id::text, proposal_type, target_rel_path,
		       COALESCE(target_file_id::text, ''), base_sha256, base_version_no,
		       title, rationale, summary_points, '' AS proposed_content, '' AS unified_diff,
		       evidence_uris, confidence_score, risk_level, trigger_source,
		       trigger_event_id, COALESCE(gap_id::text, ''), digest_batch_key,
		       COALESCE(approval_id::text, ''), status, conflict_reason, security_alerts,
		       COALESCE(origin_actor_id::text, ''), COALESCE(created_by::text, ''),
		       created_by_agent, applied_version_no, applied_at, expires_at,
		       created_at, updated_at`
	}
	return `id::text, org_id::text, space_id::text, proposal_type, target_rel_path,
	       COALESCE(target_file_id::text, ''), base_sha256, base_version_no,
	       title, rationale, summary_points, proposed_content, unified_diff,
	       evidence_uris, confidence_score, risk_level, trigger_source,
	       trigger_event_id, COALESCE(gap_id::text, ''), digest_batch_key,
	       COALESCE(approval_id::text, ''), status, conflict_reason, security_alerts,
	       COALESCE(origin_actor_id::text, ''), COALESCE(created_by::text, ''),
	       created_by_agent, applied_version_no, applied_at, expires_at,
	       created_at, updated_at`
}

// ListProposals lists proposals in spaceSlug filtered by status/target_path/trigger_source/digest_batch_key,
// supporting summary_only=true (omitting large proposed_content/unified_diff TOAST columns),
// enforcing caller path ACL without page under-fill, and restricting quarantined items to space admins.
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
	targetLike := escapeLikePrefix(targetPrefix) + "/%"
	statusFilter := strings.TrimSpace(f.Status)
	trigFilter := strings.TrimSpace(f.TriggerSource)
	digestFilter := strings.TrimSpace(f.DigestBatchKey)

	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
	if err != nil {
		return nil, err
	}

	out := &ListProposalsResult{
		SpaceSlug: space.Slug,
		Proposals: []KBProposal{},
	}

	if len(policies) == 0 {
		q := fmt.Sprintf(`
			SELECT %s
			FROM kb_proposals
			WHERE space_id = $1::uuid
			  AND ($2 = '' OR status = $2)
			  AND ($3 = '' OR target_rel_path = $3 OR target_rel_path LIKE $4 ESCAPE '\')
			  AND ($5 = '' OR trigger_source = $5)
			  AND ($6 = '' OR digest_batch_key = $6)
			  AND ($7 OR status <> 'quarantined')
			ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'conflict' THEN 1 ELSE 2 END, created_at DESC, id DESC
			LIMIT $8 OFFSET $9
		`, proposalSelectColumns(f.SummaryOnly))
		rows, qErr := s.pool.Query(ctx, q, space.ID, statusFilter, targetPrefix, targetLike, trigFilter, digestFilter, isAdmin, limit, offset)
		if qErr != nil {
			return nil, fmt.Errorf("kb: list proposals: %w", qErr)
		}
		defer rows.Close()
		for rows.Next() {
			p, scanErr := scanProposalRow(rows, space.Slug)
			if scanErr != nil {
				return nil, scanErr
			}
			out.Proposals = append(out.Proposals, p)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}

		if err := s.pool.QueryRow(ctx, `
			SELECT
				COUNT(*) FILTER (
					WHERE ($2 = '' OR status = $2)
					  AND ($3 = '' OR target_rel_path = $3 OR target_rel_path LIKE $4 ESCAPE '\')
					  AND ($5 = '' OR trigger_source = $5)
					  AND ($6 = '' OR digest_batch_key = $6)
					  AND ($7 OR status <> 'quarantined')
				)::int,
				COUNT(*) FILTER (WHERE status = 'pending')::int,
				CASE WHEN $7 THEN COUNT(*) FILTER (WHERE status = 'quarantined')::int ELSE 0 END
			FROM kb_proposals
			WHERE space_id = $1::uuid
		`, space.ID, statusFilter, targetPrefix, targetLike, trigFilter, digestFilter, isAdmin).Scan(&out.Total, &out.PendingCount, &out.QuarantinedCount); err != nil {
			slog.Warn("kb: count proposals failed", "space_id", space.ID, "error", err)
		}
		return out, nil
	}

	// Restricted policies active: scan lightweight metadata (zero TOAST reads) in exact display order,
	// filter by caller path ACL BEFORE applying offset/limit so pagination NEVER under-fills pages!
	metaRows, err := s.pool.Query(ctx, `
		SELECT id::text, status, target_rel_path, trigger_source, digest_batch_key
		FROM kb_proposals
		WHERE space_id = $1::uuid
		  AND ($2 OR status <> 'quarantined')
		ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'conflict' THEN 1 ELSE 2 END, created_at DESC, id DESC
	`, space.ID, isAdmin)
	if err != nil {
		return nil, fmt.Errorf("kb: list proposals acl scan: %w", err)
	}
	pageIDs := make([]string, 0, limit)
	matchedVisible := 0
	for metaRows.Next() {
		var id, st, tp, trig, digest string
		if scanErr := metaRows.Scan(&id, &st, &tp, &trig, &digest); scanErr != nil {
			metaRows.Close()
			return nil, scanErr
		}
		eff, _ := evaluatePathWithPolicies(policies, tp, false, caller, l1SpacePerm)
		if aclPermRank(eff) < aclPermRank(ACLPermRead) {
			continue
		}
		if st == ProposalStatusPending {
			out.PendingCount++
		} else if st == ProposalStatusQuarantined && isAdmin {
			out.QuarantinedCount++
		}
		if statusFilter != "" && st != statusFilter {
			continue
		}
		if targetPrefix != "" && tp != targetPrefix && !strings.HasPrefix(tp, targetPrefix+"/") {
			continue
		}
		if trigFilter != "" && trig != trigFilter {
			continue
		}
		if digestFilter != "" && digest != digestFilter {
			continue
		}
		if matchedVisible >= offset && len(pageIDs) < limit {
			pageIDs = append(pageIDs, id)
		}
		matchedVisible++
	}
	metaRows.Close()
	if err := metaRows.Err(); err != nil {
		return nil, err
	}
	out.Total = matchedVisible
	if len(pageIDs) == 0 {
		return out, nil
	}

	// Fetch ONLY the <= limit visible rows for the requested page.
	q := fmt.Sprintf(`
		SELECT %s
		FROM kb_proposals
		WHERE space_id = $1::uuid AND id = ANY($2::uuid[])
	`, proposalSelectColumns(f.SummaryOnly))
	rows, err := s.pool.Query(ctx, q, space.ID, pageIDs)
	if err != nil {
		return nil, fmt.Errorf("kb: fetch proposal page: %w", err)
	}
	defer rows.Close()
	byID := make(map[string]KBProposal, len(pageIDs))
	for rows.Next() {
		p, scanErr := scanProposalRow(rows, space.Slug)
		if scanErr != nil {
			return nil, scanErr
		}
		byID[p.ID] = p
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range pageIDs {
		if p, ok := byID[id]; ok {
			out.Proposals = append(out.Proposals, p)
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
