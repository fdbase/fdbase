package meetings

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// Canonical constants for meeting_evidence_links and L1 HITL approval cards.
const (
	ApprovalKindEvidenceAction = "meetings.evidence_action"

	TargetKindOntologyObject = "ontology_object"
	TargetKindOntologyAction = "ontology_action"
	TargetKindApprovalCard   = "approval_card"

	EvidenceLinkStatusPendingApproval = "pending_approval"
	EvidenceLinkStatusCommitted       = "committed"
	EvidenceLinkStatusRejected        = "rejected"

	// evidenceVerifyTimeToleranceMS tolerates minor ASR/UI rounding (±1.5s) while still pinning
	// the quote strictly to its matching transcript time window.
	evidenceVerifyTimeToleranceMS = int64(1500)
)

// MeetingEvidenceLink maps to the `meeting_evidence_links` table (0006_meeting_evidence_links.sql).
type MeetingEvidenceLink struct {
	ID          string         `json:"id"`
	OrgID       string         `json:"org_id"`
	SpaceID     string         `json:"space_id"`
	MeetingID   string         `json:"meeting_id"`
	SegmentIdx  int            `json:"segment_idx"`
	StartMS     int64          `json:"start_ms"`
	EndMS       int64          `json:"end_ms"`
	Speaker     string         `json:"speaker"`
	Quote       string         `json:"quote"`
	DeepLink    string         `json:"deep_link"`
	TargetKind  string         `json:"target_kind"` // ontology_object | ontology_action | approval_card
	TargetType  string         `json:"target_type"`
	TargetID    string         `json:"target_id,omitempty"`
	ApprovalID  string         `json:"approval_id,omitempty"`
	PayloadJSON map[string]any `json:"payload_json"`
	Status      string         `json:"status"` // pending_approval | committed | rejected
	CreatedBy   string         `json:"created_by,omitempty"`
	CreatedAt   time.Time      `json:"created_at"`
	UpdatedAt   time.Time      `json:"updated_at"`
}

// ProposeEvidenceActionInput configures an evidence-backed Ontology action or L1 HITL approval proposal.
type ProposeEvidenceActionInput struct {
	OrgID       string
	SpaceID     string
	SpaceSlug   string
	MeetingID   string
	SegmentIdx  int
	StartMS     int64
	EndMS       int64
	Speaker     string
	Quote       string
	Namespace   string
	TargetKind  string         // ontology_object | ontology_action | approval_card
	TargetType  string         // e.g. ProposeDecisionFromTranscript | CreateCommitmentWithHITL | EscalateRiskBlocker
	TargetID    string         // optional target object ID
	RiskLevel   string         // low | medium | high | critical (default: medium)
	Title       string         // optional human-readable title for HITL card
	Parameters  map[string]any // Ontology action parameters / object properties
	RequireHITL *bool          // default true; always forced true when ActorType == "agent"
	ActorType   string         // "user" | "agent"
	ActorUserID string
	ActorRole   string
}

// ProposeEvidenceActionResult returns the persisted evidence link plus optional approval/ontology execution metadata.
type ProposeEvidenceActionResult struct {
	Link           MeetingEvidenceLink                    `json:"link"`
	ApprovalID     string                                 `json:"approval_id,omitempty"`
	Status         string                                 `json:"status"`
	DeepLink       string                                 `json:"deep_link"`
	OntologyResult *contracts.MeetingOntologyActionResult `json:"ontology_result,omitempty"`
}

// SetOntologyActionBridge attaches or detaches the Layer 2 Ontology bridge across Cordis lifecycles.
func (s *Service) SetOntologyActionBridge(b contracts.MeetingOntologyActionBridge) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.ontologyActionBridge = b
	s.mu.Unlock()
}

// SetHITLApprovalBridge attaches or detaches the Layer 2 L1 HITL approval bridge across Cordis lifecycles.
func (s *Service) SetHITLApprovalBridge(b contracts.MeetingHITLApprovalBridge) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.hitlApprovalBridge = b
	s.mu.Unlock()
}

func (s *Service) getOntologyActionBridge() contracts.MeetingOntologyActionBridge {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	b := s.ontologyActionBridge
	s.mu.RUnlock()
	return b
}

func (s *Service) getHITLApprovalBridge() contracts.MeetingHITLApprovalBridge {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	b := s.hitlApprovalBridge
	s.mu.RUnlock()
	return b
}

func isValidEvidenceTargetKind(kind string) bool {
	switch kind {
	case TargetKindOntologyObject, TargetKindOntologyAction, TargetKindApprovalCard:
		return true
	default:
		return false
	}
}

func normalizeQuoteForVerify(s string) string {
	var sb strings.Builder
	sb.Grow(len(s))
	prevSpace := true
	for _, r := range strings.TrimSpace(s) {
		if unicode.IsSpace(r) {
			if !prevSpace {
				sb.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		sb.WriteRune(unicode.ToLower(r))
		prevSpace = false
	}
	return strings.TrimSpace(sb.String())
}

// VerifyEvidenceQuote enforces the anti-hallucination invariant: the submitted quote and [start_ms, end_ms]
// must exist verbatim (up to whitespace normalization) in the meeting's ground-truth raw_segments_json /
// segments_json / transcript_md, and the meeting must not have been purged under burn_24h/burn_7d retention.
func VerifyEvidenceQuote(m *Meeting, segmentIdx int, startMS, endMS int64, quote string) (int, string, error) {
	if m == nil {
		return 0, "", fmt.Errorf("%w: meeting is required", ErrNotFound)
	}
	if m.RawPurgedAt != nil {
		return 0, "", fmt.Errorf("%w: meeting %s raw transcript burned at %s", ErrEvidenceRawBurned, m.ID, m.RawPurgedAt.UTC().Format(time.RFC3339))
	}
	if startMS < 0 || endMS < startMS {
		return 0, "", fmt.Errorf("%w: invalid timestamp range [%d, %d]", ErrInvalidInput, startMS, endMS)
	}
	normQuote := normalizeQuoteForVerify(quote)
	if normQuote == "" {
		return 0, "", fmt.Errorf("%w: quote is required", ErrInvalidInput)
	}

	segs := collectSearchableSegments(m)
	if len(segs) > 0 {
		// 1. Check exact segment_idx if within range and overlapping [startMS, endMS].
		if segmentIdx >= 0 && segmentIdx < len(segs) {
			seg := segs[segmentIdx]
			if segmentOverlapsWindow(seg.StartMS, seg.EndMS, startMS, endMS) &&
				strings.Contains(normalizeQuoteForVerify(seg.Text), normQuote) {
				return segmentIdx, resolveSegmentSpeakerLabel(seg), nil
			}
		}

		// 2. Scan all segments overlapping [startMS, endMS] (individually and as contiguous window).
		overlappingIdx := make([]int, 0)
		var concatBuf strings.Builder
		firstSpeaker := ""
		for i, seg := range segs {
			if !segmentOverlapsWindow(seg.StartMS, seg.EndMS, startMS, endMS) {
				continue
			}
			normSeg := normalizeQuoteForVerify(seg.Text)
			if strings.Contains(normSeg, normQuote) {
				return i, resolveSegmentSpeakerLabel(seg), nil
			}
			overlappingIdx = append(overlappingIdx, i)
			if concatBuf.Len() > 0 {
				concatBuf.WriteByte(' ')
			}
			concatBuf.WriteString(normSeg)
			if firstSpeaker == "" {
				firstSpeaker = resolveSegmentSpeakerLabel(seg)
			}
		}
		if len(overlappingIdx) > 0 && strings.Contains(concatBuf.String(), normQuote) {
			return overlappingIdx[0], firstSpeaker, nil
		}
		return 0, "", fmt.Errorf("%w: quote not found within [%d, %d]ms of meeting %s transcript segments", ErrEvidenceQuoteMismatch, startMS, endMS, m.ID)
	}

	// 3. Fallback to transcript_md only when no structured segments exist.
	normTranscript := normalizeQuoteForVerify(m.TranscriptMD)
	if normTranscript == "" {
		return 0, "", fmt.Errorf("%w: meeting %s has no ground-truth transcript available for verification", ErrEvidenceQuoteMismatch, m.ID)
	}
	if !strings.Contains(normTranscript, normQuote) {
		return 0, "", fmt.Errorf("%w: quote not found in meeting %s transcript", ErrEvidenceQuoteMismatch, m.ID)
	}
	if segmentIdx < 0 {
		segmentIdx = 0
	}
	return segmentIdx, "", nil
}

func segmentOverlapsWindow(segStart, segEnd, reqStart, reqEnd int64) bool {
	lo := reqStart - evidenceVerifyTimeToleranceMS
	if lo < 0 {
		lo = 0
	}
	hi := reqEnd + evidenceVerifyTimeToleranceMS
	if segEnd < segStart {
		segEnd = segStart
	}
	return segEnd >= lo && segStart <= hi
}

// ProposeEvidenceAction verifies a millisecond quote anchor against the meeting transcript,
// routes through L1 HITL approval by default (and unconditionally for AI agents), persists
// `meeting_evidence_links`, and writes immutable `audit_logs`.
func (s *Service) ProposeEvidenceAction(ctx context.Context, in ProposeEvidenceActionInput) (*ProposeEvidenceActionResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	m, err := s.GetMeeting(ctx, in.MeetingID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.OrgID) != "" && m.OrgID != strings.TrimSpace(in.OrgID) {
		return nil, fmt.Errorf("%w: meeting %q not found in organization", ErrNotFound, in.MeetingID)
	}
	if strings.TrimSpace(in.SpaceID) != "" && m.SpaceID != strings.TrimSpace(in.SpaceID) {
		return nil, fmt.Errorf("%w: meeting %q does not belong to space", ErrNotFound, in.MeetingID)
	}

	targetKind := strings.TrimSpace(in.TargetKind)
	if targetKind == "" {
		targetKind = TargetKindOntologyAction
	}
	if !isValidEvidenceTargetKind(targetKind) {
		return nil, fmt.Errorf("%w: unsupported target_kind %q", ErrInvalidInput, targetKind)
	}
	targetType := strings.TrimSpace(in.TargetType)
	if targetType == "" {
		return nil, fmt.Errorf("%w: target_type is required", ErrInvalidInput)
	}

	// Anti-hallucination verification against ground-truth transcript.
	verifiedIdx, verifiedSpeaker, err := VerifyEvidenceQuote(m, in.SegmentIdx, in.StartMS, in.EndMS, in.Quote)
	if err != nil {
		return nil, err
	}
	speaker := strings.TrimSpace(in.Speaker)
	if speaker == "" {
		speaker = verifiedSpeaker
	}
	quote := strings.TrimSpace(in.Quote)
	deepLink := FormatEvidenceDeepLink(m.ID, in.StartMS, in.EndMS)
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = m.SpaceSlug
	}
	actorType := strings.TrimSpace(in.ActorType)
	if actorType == "" {
		actorType = "user"
	}
	riskLevel := strings.ToLower(strings.TrimSpace(in.RiskLevel))
	if riskLevel == "" {
		riskLevel = "medium"
	}
	namespace := strings.TrimSpace(in.Namespace)
	if namespace == "" {
		namespace = "meetings"
	}

	// Default require_hitl = true; AI agents are NEVER permitted to bypass L1 HITL approval.
	requireHITL := true
	if in.RequireHITL != nil && !*in.RequireHITL && actorType != "agent" {
		requireHITL = false
	}

	params := make(map[string]any, len(in.Parameters)+4)
	for k, v := range in.Parameters {
		params[k] = v
	}
	params["evidence_anchor"] = map[string]any{
		"meeting_id":    m.ID,
		"meeting_title": m.Title,
		"segment_idx":   verifiedIdx,
		"start_ms":      in.StartMS,
		"end_ms":        in.EndMS,
		"speaker":       speaker,
		"quote":         quote,
		"deep_link":     deepLink,
	}

	linkID := uuid.NewString()
	payload := map[string]any{
		"link_id":     linkID,
		"meeting_id":  m.ID,
		"space_id":    m.SpaceID,
		"space_slug":  spaceSlug,
		"namespace":   namespace,
		"target_kind": targetKind,
		"target_type": targetType,
		"target_id":   strings.TrimSpace(in.TargetID),
		"parameters":  params,
		"anchor": map[string]any{
			"meeting_id":    m.ID,
			"meeting_title": m.Title,
			"segment_idx":   verifiedIdx,
			"start_ms":      in.StartMS,
			"end_ms":        in.EndMS,
			"speaker":       speaker,
			"quote":         quote,
			"deep_link":     deepLink,
		},
	}

	var (
		status     string
		approvalID string
		targetID   = strings.TrimSpace(in.TargetID)
		ontRes     *contracts.MeetingOntologyActionResult
	)

	if requireHITL {
		hitlBridge := s.getHITLApprovalBridge()
		if hitlBridge == nil {
			return nil, ErrApprovalBridgeUnavailable
		}
		cardTitle := strings.TrimSpace(in.Title)
		if cardTitle == "" {
			cardTitle = fmt.Sprintf("Meeting Evidence Action: %s (%s)", targetType, m.Title)
		}
		appRes, appErr := hitlBridge.CreateMeetingHITLApproval(ctx, contracts.MeetingHITLApprovalRequest{
			OrgID:       m.OrgID,
			SpaceID:     m.SpaceID,
			SpaceSlug:   spaceSlug,
			Kind:        ApprovalKindEvidenceAction,
			Title:       cardTitle,
			RiskLevel:   riskLevel,
			RequestedBy: strings.TrimSpace(in.ActorUserID),
			ActorType:   actorType,
			ActorID:     strings.TrimSpace(in.ActorUserID),
			ContextSummary: map[string]any{
				"title":         cardTitle,
				"risk_level":    riskLevel,
				"meeting_id":    m.ID,
				"meeting_title": m.Title,
				"segment_idx":   verifiedIdx,
				"start_ms":      in.StartMS,
				"end_ms":        in.EndMS,
				"speaker":       speaker,
				"quote":         quote,
				"deep_link":     deepLink,
				"target_kind":   targetKind,
				"target_type":   targetType,
				"target_id":     targetID,
				"link_id":       linkID,
			},
			Payload: payload,
		})
		if appErr != nil {
			return nil, fmt.Errorf("meetings: create HITL approval card: %w", appErr)
		}
		approvalID = strings.TrimSpace(appRes.ApprovalID)
		status = EvidenceLinkStatusPendingApproval
	} else {
		// Explicit human low-risk pass-through: commit directly via Ontology bridge if wired.
		if ontBridge := s.getOntologyActionBridge(); ontBridge != nil {
			res, oErr := ontBridge.ExecuteMeetingOntologyAction(ctx, contracts.MeetingOntologyActionRequest{
				OrgID:      m.OrgID,
				SpaceID:    m.SpaceID,
				SpaceSlug:  spaceSlug,
				UserID:     strings.TrimSpace(in.ActorUserID),
				UserRole:   strings.TrimSpace(in.ActorRole),
				Namespace:  namespace,
				TargetKind: targetKind,
				TargetType: targetType,
				TargetID:   targetID,
				Parameters: params,
			})
			if oErr != nil {
				return nil, fmt.Errorf("meetings: execute ontology action: %w", oErr)
			}
			ontRes = res
			if res != nil && strings.TrimSpace(res.TargetID) != "" {
				targetID = strings.TrimSpace(res.TargetID)
			}
		}
		status = EvidenceLinkStatusCommitted
	}

	rawPayload, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal evidence payload: %w", err)
	}
	var createdByArg any
	if uid := strings.TrimSpace(in.ActorUserID); uid != "" {
		if _, pErr := uuid.Parse(uid); pErr == nil {
			createdByArg = uid
		}
	}
	now := time.Now().UTC()
	_, err = s.pool.Exec(ctx, `
		INSERT INTO meeting_evidence_links (
			id, org_id, space_id, meeting_id, segment_idx, start_ms, end_ms,
			speaker, quote, deep_link, target_kind, target_type, target_id,
			approval_id, payload_json, status, created_by, created_at, updated_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
			$8, $9, $10, $11, $12, $13,
			$14, $15::jsonb, $16, $17::uuid, $18, $18
		)
	`, linkID, m.OrgID, m.SpaceID, m.ID, verifiedIdx, in.StartMS, in.EndMS,
		speaker, quote, deepLink, targetKind, targetType, targetID,
		approvalID, rawPayload, status, createdByArg, now)
	if err != nil {
		return nil, fmt.Errorf("meetings: persist evidence link: %w", err)
	}

	link := MeetingEvidenceLink{
		ID:          linkID,
		OrgID:       m.OrgID,
		SpaceID:     m.SpaceID,
		MeetingID:   m.ID,
		SegmentIdx:  verifiedIdx,
		StartMS:     in.StartMS,
		EndMS:       in.EndMS,
		Speaker:     speaker,
		Quote:       quote,
		DeepLink:    deepLink,
		TargetKind:  targetKind,
		TargetType:  targetType,
		TargetID:    targetID,
		ApprovalID:  approvalID,
		PayloadJSON: payload,
		Status:      status,
		CreatedBy:   strings.TrimSpace(in.ActorUserID),
		CreatedAt:   now,
		UpdatedAt:   now,
	}

	auditAction := "meetings.evidence_action.proposed"
	if status == EvidenceLinkStatusCommitted {
		auditAction = "meetings.evidence_action.committed"
	}
	s.recordEvidenceAudit(ctx, m.OrgID, m.SpaceID, actorType, strings.TrimSpace(in.ActorUserID), auditAction, link.ID, map[string]any{
		"meeting_id":  m.ID,
		"segment_idx": verifiedIdx,
		"start_ms":    in.StartMS,
		"end_ms":      in.EndMS,
		"deep_link":   deepLink,
		"target_kind": targetKind,
		"target_type": targetType,
		"target_id":   targetID,
		"approval_id": approvalID,
		"status":      status,
	})

	return &ProposeEvidenceActionResult{
		Link:           link,
		ApprovalID:     approvalID,
		Status:         status,
		DeepLink:       deepLink,
		OntologyResult: ontRes,
	}, nil
}

// OnEvidenceApprovalDecided handles L1 HITL approval completion callbacks for `meetings.evidence_action`,
// committing the verified action through the Ontology bridge on approval or marking it rejected.
func (s *Service) OnEvidenceApprovalDecided(ctx context.Context, approvalID, decisionStatus, decidedBy string) (*MeetingEvidenceLink, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	aid := strings.TrimSpace(approvalID)
	if aid == "" {
		return nil, fmt.Errorf("%w: approval_id is required", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, meeting_id::text,
		       segment_idx, start_ms, end_ms, speaker, quote, deep_link,
		       target_kind, target_type, target_id, approval_id, payload_json,
		       status, COALESCE(created_by::text, ''), created_at, updated_at
		FROM meeting_evidence_links
		WHERE approval_id = $1
		LIMIT 1
	`, aid)
	link, err := scanEvidenceLinkRow(row)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, nil
		}
		return nil, fmt.Errorf("meetings: lookup evidence link by approval %s: %w", aid, err)
	}
	if link.Status != EvidenceLinkStatusPendingApproval {
		return &link, nil
	}

	normStatus := strings.ToLower(strings.TrimSpace(decisionStatus))
	now := time.Now().UTC()

	switch normStatus {
	case "approved":
		targetID := link.TargetID
		if ontBridge := s.getOntologyActionBridge(); ontBridge != nil {
			ns, _ := link.PayloadJSON["namespace"].(string)
			if strings.TrimSpace(ns) == "" {
				ns = "meetings"
			}
			spaceSlug, _ := link.PayloadJSON["space_slug"].(string)
			params, _ := link.PayloadJSON["parameters"].(map[string]any)
			res, oErr := ontBridge.ExecuteMeetingOntologyAction(ctx, contracts.MeetingOntologyActionRequest{
				OrgID:      link.OrgID,
				SpaceID:    link.SpaceID,
				SpaceSlug:  spaceSlug,
				UserID:     strings.TrimSpace(decidedBy),
				UserRole:   "member",
				Namespace:  ns,
				TargetKind: link.TargetKind,
				TargetType: link.TargetType,
				TargetID:   link.TargetID,
				Parameters: params,
			})
			if oErr != nil {
				return nil, fmt.Errorf("meetings: commit approved ontology action: %w", oErr)
			}
			if res != nil && strings.TrimSpace(res.TargetID) != "" {
				targetID = strings.TrimSpace(res.TargetID)
			}
		}
		if _, err := s.pool.Exec(ctx, `
			UPDATE meeting_evidence_links
			SET status = $2, target_id = $3, updated_at = $4
			WHERE id = $1::uuid
		`, link.ID, EvidenceLinkStatusCommitted, targetID, now); err != nil {
			return nil, fmt.Errorf("meetings: mark evidence link committed: %w", err)
		}
		link.Status = EvidenceLinkStatusCommitted
		link.TargetID = targetID
		link.UpdatedAt = now
		s.recordEvidenceAudit(ctx, link.OrgID, link.SpaceID, "user", strings.TrimSpace(decidedBy), "meetings.evidence_action.committed", link.ID, map[string]any{
			"meeting_id":  link.MeetingID,
			"approval_id": aid,
			"target_kind": link.TargetKind,
			"target_type": link.TargetType,
			"target_id":   targetID,
			"deep_link":   link.DeepLink,
		})
		return &link, nil

	case "rejected", "cancelled", "expired":
		if _, err := s.pool.Exec(ctx, `
			UPDATE meeting_evidence_links
			SET status = $2, updated_at = $3
			WHERE id = $1::uuid
		`, link.ID, EvidenceLinkStatusRejected, now); err != nil {
			return nil, fmt.Errorf("meetings: mark evidence link rejected: %w", err)
		}
		link.Status = EvidenceLinkStatusRejected
		link.UpdatedAt = now
		s.recordEvidenceAudit(ctx, link.OrgID, link.SpaceID, "user", strings.TrimSpace(decidedBy), "meetings.evidence_action.rejected", link.ID, map[string]any{
			"meeting_id":      link.MeetingID,
			"approval_id":     aid,
			"decision_status": normStatus,
			"deep_link":       link.DeepLink,
		})
		return &link, nil
	default:
		return &link, nil
	}
}

// ListEvidenceLinks returns all persisted evidence anchors & approval states for a meeting.
func (s *Service) ListEvidenceLinks(ctx context.Context, meetingID string) ([]MeetingEvidenceLink, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(meetingID)); err != nil {
		return nil, fmt.Errorf("%w: invalid meeting_id %q", ErrInvalidInput, meetingID)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, meeting_id::text,
		       segment_idx, start_ms, end_ms, speaker, quote, deep_link,
		       target_kind, target_type, target_id, approval_id, payload_json,
		       status, COALESCE(created_by::text, ''), created_at, updated_at
		FROM meeting_evidence_links
		WHERE meeting_id = $1::uuid
		ORDER BY created_at DESC, id DESC
	`, meetingID)
	if err != nil {
		return nil, fmt.Errorf("meetings: list evidence links: %w", err)
	}
	defer rows.Close()

	out := make([]MeetingEvidenceLink, 0)
	for rows.Next() {
		item, err := scanEvidenceLinkRow(rows)
		if err != nil {
			return nil, fmt.Errorf("meetings: scan evidence link: %w", err)
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meetings: iterate evidence links: %w", err)
	}
	return out, nil
}

func scanEvidenceLinkRow(row rowScanner) (MeetingEvidenceLink, error) {
	var (
		link       MeetingEvidenceLink
		rawPayload []byte
	)
	if err := row.Scan(
		&link.ID, &link.OrgID, &link.SpaceID, &link.MeetingID,
		&link.SegmentIdx, &link.StartMS, &link.EndMS, &link.Speaker, &link.Quote, &link.DeepLink,
		&link.TargetKind, &link.TargetType, &link.TargetID, &link.ApprovalID, &rawPayload,
		&link.Status, &link.CreatedBy, &link.CreatedAt, &link.UpdatedAt,
	); err != nil {
		return MeetingEvidenceLink{}, err
	}
	if len(rawPayload) > 0 {
		_ = json.Unmarshal(rawPayload, &link.PayloadJSON)
	}
	if link.PayloadJSON == nil {
		link.PayloadJSON = map[string]any{}
	}
	return link, nil
}

func (s *Service) recordEvidenceAudit(ctx context.Context, orgID, spaceID, actorType, actorID, action, targetID string, detail map[string]any) {
	s.mu.RLock()
	rec := s.auditRecorder
	s.mu.RUnlock()
	if rec == nil {
		return
	}
	if actorType == "" {
		actorType = "system"
	}
	if actorID == "" {
		actorID = "system:meetings"
	}
	_ = rec.RecordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  actorType,
		ActorID:    actorID,
		Action:     action,
		TargetType: "meeting_evidence_link",
		TargetID:   targetID,
		Detail:     detail,
	})
}
