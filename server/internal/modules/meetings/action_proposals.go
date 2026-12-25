package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// ApprovalKindMeetingActionProposal is the canonical Layer 1 core/approvals kind for
	// meeting-evidence-backed Open Enterprise Ontology action proposals (ADR-0011 Step 3).
	ApprovalKindMeetingActionProposal = "meetings.action_proposal"

	// Action proposal lifecycle statuses matching 0006_step3_honest_retrieval_and_action_proposals.sql.
	ProposalStatusDraft           = "draft"
	ProposalStatusPendingApproval = "pending_approval"
	ProposalStatusApproved        = "approved"
	ProposalStatusExecuted        = "executed"
	ProposalStatusRejected        = "rejected"
	ProposalStatusFailed          = "failed"

	// Default 15-second raw audio playback clip window embedded in HITL approval preview cards.
	DefaultProposalPlaybackWindowMS int64 = 15_000
)

// Compile-time assertion proving meetings.Service implements Cordis extsdk.ApprovalHook
// so L1 core/approvals decisions automatically trigger Ontology Action execution via L2 bridge.
var _ extsdk.ApprovalHook = (*Service)(nil)

// MeetingActionProposal maps to `meeting_action_proposals`.
type MeetingActionProposal struct {
	ID                  string         `json:"id"`
	OrgID               string         `json:"org_id"`
	SpaceID             string         `json:"space_id"`
	MeetingID           string         `json:"meeting_id"`
	CreatedBy           string         `json:"created_by,omitempty"`
	DecidedBy           string         `json:"decided_by,omitempty"`
	Title               string         `json:"title"`
	Summary             string         `json:"summary"`
	EvidenceURI         string         `json:"evidence_uri"`
	EvidenceStartMS     int64          `json:"evidence_start_ms"`
	EvidenceEndMS       int64          `json:"evidence_end_ms"`
	PlaybackStartMS     int64          `json:"playback_start_ms"`
	PlaybackEndMS       int64          `json:"playback_end_ms"`
	PlaybackAnchorURI   string         `json:"playback_anchor_uri"`
	AudioRangeURL       string         `json:"audio_range_url"`
	ActionURI           string         `json:"action_uri"`
	RiskLevel           string         `json:"risk_level"`
	Payload             map[string]any `json:"payload"`
	ToneCard            map[string]any `json:"tone_card,omitempty"`
	ApprovalID          string         `json:"approval_id,omitempty"`
	Status              string         `json:"status"`
	ExecutionResult     map[string]any `json:"execution_result,omitempty"`
	ErrorMessage        string         `json:"error_message,omitempty"`
	DecidedAt           *time.Time     `json:"decided_at,omitempty"`
	ExecutedAt          *time.Time     `json:"executed_at,omitempty"`
	CreatedAt           time.Time      `json:"created_at"`
	UpdatedAt           time.Time      `json:"updated_at"`
}

// CreateActionProposalInput configures creating a millisecond-evidence-backed Ontology action proposal.
type CreateActionProposalInput struct {
	OrgID       string
	MeetingID   string
	Title       string
	Summary     string
	EvidenceURI string         // required: fdb://<space>/ext:meetings/meeting/<id>#t=<start_ms>-<end_ms>
	ActionURI   string         // required: action://<namespace>/<action_type>
	RiskLevel   string         // optional: low|medium|high|critical (default high)
	Payload     map[string]any // Ontology action parameters
	Draft       bool           // when true, saves as draft without creating L1 approval yet
	ActorUserID string
	ActorRole   string
}

// ParsedEvidenceAnchor holds validated millisecond coordinates extracted from an evidence_uri.
type ParsedEvidenceAnchor struct {
	CanonicalURI string
	SpaceSlug    string
	MeetingID    string
	StartMS      int64
	EndMS        int64
}

// ParseAndValidateEvidenceURI strictly validates that rawURI points to expectedMeetingID
// using canonical `#t=<start_ms>-<end_ms>` millisecond coordinates within the meeting's bounds.
func ParseAndValidateEvidenceURI(rawURI, expectedMeetingID, expectedSpaceSlug string, durationSec int) (*ParsedEvidenceAnchor, error) {
	trimmed := strings.TrimSpace(rawURI)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: evidence_uri is required", ErrInvalidInput)
	}
	basePart, frag, hasFrag := strings.Cut(trimmed, "#")
	if !hasFrag || !strings.HasPrefix(frag, "t=") {
		return nil, fmt.Errorf("%w: evidence_uri must include #t=<start_ms>-<end_ms> anchor", ErrInvalidInput)
	}

	parsedURI, err := extsdk.ParseURI(basePart)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid evidence_uri base: %v", ErrInvalidInput, err)
	}
	if parsedURI.Provider != "ext:meetings" && parsedURI.Provider != "meetings" {
		return nil, fmt.Errorf("%w: evidence_uri provider must be ext:meetings, got %q", ErrInvalidInput, parsedURI.Provider)
	}
	if parsedURI.Kind != "meeting" {
		return nil, fmt.Errorf("%w: evidence_uri kind must be meeting, got %q", ErrInvalidInput, parsedURI.Kind)
	}
	if strings.TrimSpace(parsedURI.ResourceID) != strings.TrimSpace(expectedMeetingID) {
		return nil, fmt.Errorf("%w: evidence_uri meeting_id %q does not match target meeting %q", ErrInvalidInput, parsedURI.ResourceID, expectedMeetingID)
	}
	if sp := strings.TrimSpace(expectedSpaceSlug); sp != "" && !strings.EqualFold(parsedURI.Space, sp) {
		return nil, fmt.Errorf("%w: evidence_uri space %q does not match meeting space %q", ErrInvalidInput, parsedURI.Space, sp)
	}

	rangeStr := strings.TrimPrefix(frag, "t=")
	startStr, endStr, hasDash := strings.Cut(rangeStr, "-")
	if !hasDash || strings.TrimSpace(startStr) == "" || strings.TrimSpace(endStr) == "" {
		return nil, fmt.Errorf("%w: evidence_uri anchor must be #t=<start_ms>-<end_ms>", ErrInvalidInput)
	}
	startMS, err := strconv.ParseInt(strings.TrimSpace(startStr), 10, 64)
	if err != nil || startMS < 0 {
		return nil, fmt.Errorf("%w: invalid evidence start_ms %q", ErrInvalidInput, startStr)
	}
	endMS, err := strconv.ParseInt(strings.TrimSpace(endStr), 10, 64)
	if err != nil || endMS < startMS || endMS == startMS {
		return nil, fmt.Errorf("%w: evidence end_ms must be > start_ms (%d..%d)", ErrInvalidInput, startMS, endMS)
	}
	if durationSec > 0 {
		maxMS := int64(durationSec)*1000 + 5000 // +5s tolerance for rounding/final segment padding
		if startMS > maxMS {
			return nil, fmt.Errorf("%w: evidence start_ms %d exceeds meeting duration (%d ms)", ErrInvalidInput, startMS, int64(durationSec)*1000)
		}
	}

	slug := firstNonEmpty(strings.TrimSpace(expectedSpaceSlug), parsedURI.Space)
	return &ParsedEvidenceAnchor{
		CanonicalURI: BuildCanonicalEvidenceURI(slug, expectedMeetingID, startMS, endMS),
		SpaceSlug:    slug,
		MeetingID:    expectedMeetingID,
		StartMS:      startMS,
		EndMS:        endMS,
	}, nil
}

// Compute15sPlaybackWindow expands an evidence interval [startMS, endMS] into a 15-second
// raw audio preview window centered around the evidence (clamped cleanly to >= 0 and meeting duration).
func Compute15sPlaybackWindow(startMS, endMS int64, durationSec int) (playStart, playEnd int64) {
	if startMS < 0 {
		startMS = 0
	}
	if endMS < startMS {
		endMS = startMS
	}
	span := endMS - startMS
	if span >= DefaultProposalPlaybackWindowMS {
		playStart = startMS
		playEnd = endMS
	} else {
		pad := (DefaultProposalPlaybackWindowMS - span) / 2
		playStart = startMS - pad
		if playStart < 0 {
			playStart = 0
		}
		playEnd = playStart + DefaultProposalPlaybackWindowMS
	}
	if durationSec > 0 {
		maxMS := int64(durationSec) * 1000
		if playEnd > maxMS && maxMS > playStart {
			playEnd = maxMS
		}
	}
	if playEnd < endMS {
		playEnd = endMS
	}
	return playStart, playEnd
}

// BuildApprovalPreviewToneCard builds a validated L1 Tone Blocks IR (`tone.blocks/v1`)
// `ApprovalActionCard` payload carrying the action URI, millisecond evidence anchor,
// 15-second raw audio playback window, and verbatim quote excerpt.
func BuildApprovalPreviewToneCard(
	proposalID, meetingID, title, summary, actionURI, evidenceURI, playbackAnchorURI, audioRangeURL, quoteExcerpt, riskLevel string,
	playStartMS, playEndMS int64,
	payload map[string]any,
) (map[string]any, json.RawMessage) {
	safeTitle := sanitizeToneText(firstNonEmpty(title, "Meeting Action Proposal"))
	safeSummary := sanitizeToneText(summary)
	safeExcerpt := sanitizeToneText(quoteExcerpt)
	card := map[string]any{
		"schema_version": extsdk.ToneBlocksSchemaVersionV1,
		"root": map[string]any{
			"id":    "meeting_action_proposal_" + strings.ReplaceAll(proposalID, "-", ""),
			"type":  "ApprovalActionCard",
			"title": safeTitle,
			"props": map[string]any{
				"proposal_id":         proposalID,
				"meeting_id":          meetingID,
				"summary":             safeSummary,
				"risk_level":          riskLevel,
				"action_uri":          actionURI,
				"evidence_uri":        evidenceURI,
				"playback_anchor_uri": playbackAnchorURI,
				"audio_range_url":     audioRangeURL,
				"playback_start_ms":   playStartMS,
				"playback_end_ms":     playEndMS,
				"playback_window_sec": 15,
				"quote_excerpt":       safeExcerpt,
				"payload_preview":     payload,
			},
		},
	}
	raw, _ := json.Marshal(card)
	return card, raw
}

func sanitizeToneText(s string) string {
	return strings.NewReplacer("<", " ", ">", " ").Replace(strings.TrimSpace(s))
}

func extractEvidenceExcerpt(m *Meeting, startMS, endMS int64) string {
	if m == nil || len(m.Segments) == 0 {
		return ""
	}
	var parts []string
	for _, seg := range m.Segments {
		if seg.EndMS >= startMS && seg.StartMS <= endMS {
			spk := firstNonEmpty(seg.SpeakerName, seg.Speaker, seg.SpeakerID)
			if spk != "" {
				parts = append(parts, fmt.Sprintf("[%s] %s: %s", seg.Timestamp, spk, seg.Text))
			} else {
				parts = append(parts, fmt.Sprintf("[%s] %s", seg.Timestamp, seg.Text))
			}
			if len(parts) >= 4 {
				break
			}
		}
	}
	return clipRunesSimple(strings.Join(parts, " "), 360)
}

func normalizeProposalRiskLevel(raw string) (string, error) {
	r := strings.ToLower(strings.TrimSpace(raw))
	if r == "" {
		return "high", nil
	}
	switch r {
	case "low", "medium", "high", "critical":
		return r, nil
	default:
		return "", fmt.Errorf("%w: invalid risk_level %q (expected low|medium|high|critical)", ErrInvalidInput, raw)
	}
}

// CreateActionProposal validates the millisecond evidence anchor & Ontology action_uri,
// persists `meeting_action_proposals`, optionally submits an L1 `core/approvals` high-risk
// HITL request carrying a Tone IR ApprovalActionCard + 15s raw audio playback anchor,
// and writes immutable `audit_logs`.
func (s *Service) CreateActionProposal(ctx context.Context, in CreateActionProposalInput) (*MeetingActionProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m, err := s.GetMeeting(ctx, in.MeetingID)
	if err != nil {
		return nil, err
	}
	if reqOrg := strings.TrimSpace(in.OrgID); reqOrg != "" && m.OrgID != reqOrg {
		return nil, fmt.Errorf("%w: meeting %q", ErrNotFound, in.MeetingID)
	}

	anchor, err := ParseAndValidateEvidenceURI(in.EvidenceURI, m.ID, m.SpaceSlug, m.DurationSec)
	if err != nil {
		return nil, err
	}
	parsedAction, err := extsdk.ParseActionURI(strings.TrimSpace(in.ActionURI))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	actionURI := parsedAction.String()

	riskLevel, err := normalizeProposalRiskLevel(in.RiskLevel)
	if err != nil {
		return nil, err
	}

	payload := in.Payload
	if payload == nil {
		payload = map[string]any{}
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal action proposal payload: %w", err)
	}

	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = fmt.Sprintf("Meeting Action: %s.%s", parsedAction.Namespace, parsedAction.ActionType)
	}
	summary := strings.TrimSpace(in.Summary)
	excerpt := extractEvidenceExcerpt(m, anchor.StartMS, anchor.EndMS)
	if summary == "" {
		if excerpt != "" {
			summary = fmt.Sprintf("Triggered from meeting %q: %s", m.Title, excerpt)
		} else {
			summary = fmt.Sprintf("Action %s proposed from meeting %q (%s).", actionURI, m.Title, anchor.CanonicalURI)
		}
	}

	playStart, playEnd := Compute15sPlaybackWindow(anchor.StartMS, anchor.EndMS, m.DurationSec)
	playbackAnchorURI := BuildCanonicalEvidenceURI(anchor.SpaceSlug, m.ID, playStart, playEnd)
	audioRangeURL := fmt.Sprintf("/api/v1/meetings/%s/audio?start_ms=%d&end_ms=%d", m.ID, playStart, playEnd)

	proposalID := uuid.NewString()
	toneCardMap, toneCardRaw := BuildApprovalPreviewToneCard(
		proposalID, m.ID, title, summary, actionURI, anchor.CanonicalURI, playbackAnchorURI, audioRangeURL, excerpt, riskLevel,
		playStart, playEnd, payload,
	)

	status := ProposalStatusDraft
	var approvalID string

	if !in.Draft {
		bridge := s.resolveActionApprovalBridge()
		if bridge == nil {
			return nil, fmt.Errorf("%w: action approval bridge is not configured", ErrInvalidInput)
		}
		ctxSummaryRaw, _ := json.Marshal(map[string]any{
			"title":               title,
			"summary":             summary,
			"risk_level":          riskLevel,
			"subject_uri":         anchor.CanonicalURI,
			"meeting_id":          m.ID,
			"proposal_id":         proposalID,
			"action_uri":          actionURI,
			"evidence_uri":        anchor.CanonicalURI,
			"playback_anchor_uri": playbackAnchorURI,
			"audio_range_url":     audioRangeURL,
			"playback_start_ms":   playStart,
			"playback_end_ms":     playEnd,
		})
		apvPayloadRaw, _ := json.Marshal(map[string]any{
			"proposal_id":         proposalID,
			"meeting_id":          m.ID,
			"action_uri":          actionURI,
			"evidence_uri":        anchor.CanonicalURI,
			"playback_anchor_uri": playbackAnchorURI,
			"audio_range_url":     audioRangeURL,
			"playback_start_ms":   playStart,
			"playback_end_ms":     playEnd,
			"quote_excerpt":       excerpt,
			"action_payload":      payload,
			"tone_card":           toneCardMap,
		})
		receipt, cErr := bridge.CreateApproval(ctx, contracts.MeetingActionApprovalRequest{
			OrgID:          m.OrgID,
			SpaceID:        m.SpaceID,
			SpaceSlug:      anchor.SpaceSlug,
			ProposalID:     proposalID,
			MeetingID:      m.ID,
			Title:          title,
			Summary:        summary,
			RiskLevel:      riskLevel,
			ActionURI:      actionURI,
			EvidenceURI:    anchor.CanonicalURI,
			PlaybackAnchor: playbackAnchorURI,
			RequestedBy:    strings.TrimSpace(in.ActorUserID),
			ContextSummary: ctxSummaryRaw,
			Payload:        apvPayloadRaw,
		})
		if cErr != nil {
			return nil, fmt.Errorf("meetings: create HITL approval for action proposal: %w", cErr)
		}
		if receipt != nil && strings.TrimSpace(receipt.ApprovalID) != "" {
			approvalID = strings.TrimSpace(receipt.ApprovalID)
		}
		status = ProposalStatusPendingApproval
	}

	now := time.Now().UTC()
	row := s.pool.QueryRow(ctx, `
		INSERT INTO meeting_action_proposals (
			id, org_id, space_id, meeting_id, created_by,
			title, summary,
			evidence_uri, evidence_start_ms, evidence_end_ms,
			playback_start_ms, playback_end_ms,
			action_uri, risk_level, payload_json, tone_card_json,
			approval_id, status, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
			$6, $7,
			$8, $9, $10,
			$11, $12,
			$13, $14, $15::jsonb, $16::jsonb,
			$17::uuid, $18, $19, $19
		)
		RETURNING
			id::text, org_id::text, space_id::text, meeting_id::text, created_by::text, decided_by::text,
			title, summary,
			evidence_uri, evidence_start_ms, evidence_end_ms,
			playback_start_ms, playback_end_ms,
			action_uri, risk_level,
			COALESCE(payload_json, '{}'::jsonb), COALESCE(tone_card_json, '{}'::jsonb),
			approval_id::text, status,
			COALESCE(execution_result_json, '{}'::jsonb), error_message,
			decided_at, executed_at, created_at, updated_at
	`,
		proposalID, m.OrgID, m.SpaceID, m.ID, nullableUUIDArg(in.ActorUserID),
		title, summary,
		anchor.CanonicalURI, anchor.StartMS, anchor.EndMS,
		playStart, playEnd,
		actionURI, riskLevel, string(payloadBytes), string(toneCardRaw),
		nullableUUIDArg(approvalID), status, now,
	)

	prop, err := scanActionProposalRow(row, anchor.SpaceSlug)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert action proposal: %w", err)
	}

	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      m.OrgID,
		SpaceID:    m.SpaceID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(in.ActorUserID),
		Action:     "meetings.action_proposal.created",
		TargetType: "meeting_action_proposal",
		TargetID:   prop.ID,
		Detail: map[string]any{
			"meeting_id":          m.ID,
			"action_uri":          prop.ActionURI,
			"evidence_uri":        prop.EvidenceURI,
			"playback_anchor_uri": prop.PlaybackAnchorURI,
			"approval_id":         prop.ApprovalID,
			"risk_level":          prop.RiskLevel,
			"status":              prop.Status,
		},
	})

	s.publishEvent(ctx, "ext.meetings.action_proposal.created", m.OrgID, m.SpaceID, prop.EvidenceURI, map[string]any{
		"proposal_id": prop.ID,
		"meeting_id":  m.ID,
		"action_uri":  prop.ActionURI,
		"approval_id": prop.ApprovalID,
		"status":      prop.Status,
	})

	return &prop, nil
}

// ListActionProposals lists all action proposals belonging to a meeting ordered newest-first.
func (s *Service) ListActionProposals(ctx context.Context, meetingID string) ([]MeetingActionProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := s.GetMeeting(ctx, meetingID)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, space_id::text, meeting_id::text, created_by::text, decided_by::text,
			title, summary,
			evidence_uri, evidence_start_ms, evidence_end_ms,
			playback_start_ms, playback_end_ms,
			action_uri, risk_level,
			COALESCE(payload_json, '{}'::jsonb), COALESCE(tone_card_json, '{}'::jsonb),
			approval_id::text, status,
			COALESCE(execution_result_json, '{}'::jsonb), error_message,
			decided_at, executed_at, created_at, updated_at
		FROM meeting_action_proposals
		WHERE meeting_id = $1::uuid
		ORDER BY created_at DESC, id DESC
		LIMIT 200
	`, m.ID)
	if err != nil {
		return nil, fmt.Errorf("meetings: list action proposals: %w", err)
	}
	defer rows.Close()

	out := make([]MeetingActionProposal, 0)
	for rows.Next() {
		p, err := scanActionProposalRow(rows, m.SpaceSlug)
		if err != nil {
			return nil, fmt.Errorf("meetings: scan action proposal: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// GetActionProposal loads a single meeting action proposal by ID.
func (s *Service) GetActionProposal(ctx context.Context, proposalID string) (*MeetingActionProposal, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	proposalID = strings.TrimSpace(proposalID)
	if _, err := uuid.Parse(proposalID); err != nil {
		return nil, fmt.Errorf("%w: invalid proposal_id %q", ErrInvalidInput, proposalID)
	}
	row := s.pool.QueryRow(ctx, `
		SELECT
			p.id::text, p.org_id::text, p.space_id::text, p.meeting_id::text, p.created_by::text, p.decided_by::text,
			p.title, p.summary,
			p.evidence_uri, p.evidence_start_ms, p.evidence_end_ms,
			p.playback_start_ms, p.playback_end_ms,
			p.action_uri, p.risk_level,
			COALESCE(p.payload_json, '{}'::jsonb), COALESCE(p.tone_card_json, '{}'::jsonb),
			p.approval_id::text, p.status,
			COALESCE(p.execution_result_json, '{}'::jsonb), p.error_message,
			p.decided_at, p.executed_at, p.created_at, p.updated_at,
			COALESCE(sp.slug, '')
		FROM meeting_action_proposals p
		LEFT JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
	`, proposalID)

	var (
		p                                      MeetingActionProposal
		createdByPtr, decidedByPtr, apvPtr     *string
		payloadRaw, cardRaw, execResultRaw     []byte
		spaceSlug                              string
	)
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.MeetingID, &createdByPtr, &decidedByPtr,
		&p.Title, &p.Summary,
		&p.EvidenceURI, &p.EvidenceStartMS, &p.EvidenceEndMS,
		&p.PlaybackStartMS, &p.PlaybackEndMS,
		&p.ActionURI, &p.RiskLevel,
		&payloadRaw, &cardRaw,
		&apvPtr, &p.Status,
		&execResultRaw, &p.ErrorMessage,
		&p.DecidedAt, &p.ExecutedAt, &p.CreatedAt, &p.UpdatedAt,
		&spaceSlug,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: action proposal %q", ErrNotFound, proposalID)
		}
		return nil, fmt.Errorf("meetings: get action proposal: %w", err)
	}
	populateActionProposalDerived(&p, spaceSlug, createdByPtr, decidedByPtr, apvPtr, payloadRaw, cardRaw, execResultRaw)
	return &p, nil
}

// HandlesApprovalKind implements extsdk.ApprovalHook for `meetings.action_proposal`.
func (s *Service) HandlesApprovalKind(kind string) bool {
	return strings.TrimSpace(kind) == ApprovalKindMeetingActionProposal
}

// OnApprovalDecided is invoked automatically by Cordis ApprovalHookRegistry when a human
// approves, rejects, cancels, or expires a `meetings.action_proposal` L1 approval request.
// Uses an atomic PG row lock (`WHERE approval_id = $1 AND status = 'pending_approval'`)
// so duplicate events can NEVER double-execute the target Ontology Action.
func (s *Service) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || strings.TrimSpace(evt.ApprovalID) == "" {
		return nil
	}
	if kind := strings.TrimSpace(evt.Kind); kind != "" && kind != ApprovalKindMeetingActionProposal {
		return nil
	}
	if _, err := uuid.Parse(strings.TrimSpace(evt.ApprovalID)); err != nil {
		return nil
	}
	var spaceFilterArg any
	if sid := strings.TrimSpace(evt.SpaceID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return fmt.Errorf("%w: invalid approval event space_id %q", ErrInvalidInput, evt.SpaceID)
		}
		spaceFilterArg = sid
	}

	decidedAt := evt.DecidedAt
	if decidedAt.IsZero() {
		decidedAt = time.Now().UTC()
	} else {
		decidedAt = decidedAt.UTC()
	}

	targetStatus := ProposalStatusRejected
	if strings.EqualFold(strings.TrimSpace(evt.Status), "approved") {
		if strings.TrimSpace(evt.ActorID) == "" {
			return fmt.Errorf("%w: approved event missing actor_id", ErrInvalidInput)
		}
		targetStatus = ProposalStatusApproved
	}

	var (
		proposalID  string
		orgID       string
		spaceID     string
		spaceSlug   string
		meetingID   string
		actionURI   string
		evidenceURI string
		payloadRaw  []byte
	)
	err := s.pool.QueryRow(ctx, `
		UPDATE meeting_action_proposals p
		SET status = $2,
		    decided_by = $3::uuid,
		    decided_at = $4,
		    error_message = CASE WHEN $2 = 'rejected' THEN $5 ELSE error_message END,
		    updated_at = $4
		FROM spaces sp
		WHERE p.space_id = sp.id
		  AND p.approval_id = $1::uuid
		  AND ($6::uuid IS NULL OR p.space_id = $6::uuid)
		  AND p.status = 'pending_approval'
		RETURNING p.id::text, p.org_id::text, p.space_id::text, sp.slug,
		          p.meeting_id::text, p.action_uri, p.evidence_uri, COALESCE(p.payload_json, '{}'::jsonb)
	`, evt.ApprovalID, targetStatus, nullableUUIDArg(evt.ActorID), decidedAt, "approval "+evt.Status, spaceFilterArg).Scan(
		&proposalID, &orgID, &spaceID, &spaceSlug,
		&meetingID, &actionURI, &evidenceURI, &payloadRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // Already processed or unknown approval.
	}
	if err != nil {
		return fmt.Errorf("meetings: claim action proposal approval %s: %w", evt.ApprovalID, err)
	}

	if targetStatus != ProposalStatusApproved {
		s.recordAudit(ctx, contracts.AuditRecordInput{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    strings.TrimSpace(evt.ActorID),
			Action:     "meetings.action_proposal.rejected",
			TargetType: "meeting_action_proposal",
			TargetID:   proposalID,
			Detail: map[string]any{
				"meeting_id":  meetingID,
				"approval_id": evt.ApprovalID,
				"action_uri":  actionURI,
				"decision":    evt.Status,
			},
		})
		return nil
	}

	var payload map[string]any
	_ = json.Unmarshal(payloadRaw, &payload)
	if payload == nil {
		payload = map[string]any{}
	}

	bridge := s.resolveActionApprovalBridge()
	if bridge == nil {
		return s.markActionProposalOutcome(ctx, proposalID, orgID, spaceID, meetingID, actionURI, evidenceURI, evt.ApprovalID, evt.ActorID, ProposalStatusFailed, nil, "ontology action bridge unavailable")
	}

	execRes, execErr := bridge.ExecuteOntologyAction(ctx, contracts.MeetingActionExecuteRequest{
		OrgID:       orgID,
		SpaceID:     spaceID,
		SpaceSlug:   spaceSlug,
		ProposalID:  proposalID,
		MeetingID:   meetingID,
		ActionURI:   actionURI,
		EvidenceURI: evidenceURI,
		Payload:     payload,
		ActorUserID: strings.TrimSpace(evt.ActorID),
		ApprovalID:  evt.ApprovalID,
	})
	if execErr != nil {
		return s.markActionProposalOutcome(ctx, proposalID, orgID, spaceID, meetingID, actionURI, evidenceURI, evt.ApprovalID, evt.ActorID, ProposalStatusFailed, execRes, execErr.Error())
	}
	if execRes != nil && (execRes.Status == "failed" || execRes.Status == "rejected") {
		errMsg := firstNonEmpty(execRes.Error, "ontology action "+execRes.Status)
		return s.markActionProposalOutcome(ctx, proposalID, orgID, spaceID, meetingID, actionURI, evidenceURI, evt.ApprovalID, evt.ActorID, ProposalStatusFailed, execRes, errMsg)
	}
	return s.markActionProposalOutcome(ctx, proposalID, orgID, spaceID, meetingID, actionURI, evidenceURI, evt.ApprovalID, evt.ActorID, ProposalStatusExecuted, execRes, "")
}

func (s *Service) markActionProposalOutcome(
	ctx context.Context,
	proposalID, orgID, spaceID, meetingID, actionURI, evidenceURI, approvalID, actorID, status string,
	execRes *contracts.MeetingActionExecuteResult,
	errMsg string,
) error {
	now := time.Now().UTC()
	resBytes := []byte("{}")
	if execRes != nil {
		if b, err := json.Marshal(execRes); err == nil {
			resBytes = b
		}
	}
	var executedAtArg any
	if status == ProposalStatusExecuted {
		executedAtArg = now
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE meeting_action_proposals
		SET status = $2,
		    execution_result_json = $3::jsonb,
		    error_message = $4,
		    executed_at = $5,
		    updated_at = $6
		WHERE id = $1::uuid
	`, proposalID, status, string(resBytes), strings.TrimSpace(errMsg), executedAtArg, now); err != nil {
		return fmt.Errorf("meetings: update action proposal outcome %s: %w", proposalID, err)
	}

	auditAction := "meetings.action_proposal." + status
	detail := map[string]any{
		"meeting_id":   meetingID,
		"approval_id":  approvalID,
		"action_uri":   actionURI,
		"evidence_uri": evidenceURI,
		"status":       status,
	}
	if errMsg != "" {
		detail["error"] = errMsg
	}
	if execRes != nil && execRes.ExecutionID != "" {
		detail["ontology_execution_id"] = execRes.ExecutionID
	}
	s.recordAudit(ctx, contracts.AuditRecordInput{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    strings.TrimSpace(actorID),
		Action:     auditAction,
		TargetType: "meeting_action_proposal",
		TargetID:   proposalID,
		Detail:     detail,
	})
	s.publishEvent(ctx, "ext.meetings.action_proposal."+status, orgID, spaceID, evidenceURI, detail)
	return nil
}

func scanActionProposalRow(row rowScanner, spaceSlug string) (MeetingActionProposal, error) {
	var (
		p                                  MeetingActionProposal
		createdByPtr, decidedByPtr, apvPtr *string
		payloadRaw, cardRaw, execResultRaw []byte
	)
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.MeetingID, &createdByPtr, &decidedByPtr,
		&p.Title, &p.Summary,
		&p.EvidenceURI, &p.EvidenceStartMS, &p.EvidenceEndMS,
		&p.PlaybackStartMS, &p.PlaybackEndMS,
		&p.ActionURI, &p.RiskLevel,
		&payloadRaw, &cardRaw,
		&apvPtr, &p.Status,
		&execResultRaw, &p.ErrorMessage,
		&p.DecidedAt, &p.ExecutedAt, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return MeetingActionProposal{}, err
	}
	populateActionProposalDerived(&p, spaceSlug, createdByPtr, decidedByPtr, apvPtr, payloadRaw, cardRaw, execResultRaw)
	return p, nil
}

func populateActionProposalDerived(
	p *MeetingActionProposal,
	spaceSlug string,
	createdByPtr, decidedByPtr, apvPtr *string,
	payloadRaw, cardRaw, execResultRaw []byte,
) {
	if createdByPtr != nil {
		p.CreatedBy = *createdByPtr
	}
	if decidedByPtr != nil {
		p.DecidedBy = *decidedByPtr
	}
	if apvPtr != nil {
		p.ApprovalID = *apvPtr
	}
	_ = json.Unmarshal(payloadRaw, &p.Payload)
	if p.Payload == nil {
		p.Payload = map[string]any{}
	}
	if len(cardRaw) > 0 && string(cardRaw) != "{}" {
		_ = json.Unmarshal(cardRaw, &p.ToneCard)
	}
	if len(execResultRaw) > 0 && string(execResultRaw) != "{}" {
		_ = json.Unmarshal(execResultRaw, &p.ExecutionResult)
	}
	p.PlaybackAnchorURI = BuildCanonicalEvidenceURI(spaceSlug, p.MeetingID, p.PlaybackStartMS, p.PlaybackEndMS)
	p.AudioRangeURL = fmt.Sprintf("/api/v1/meetings/%s/audio?start_ms=%d&end_ms=%d", p.MeetingID, p.PlaybackStartMS, p.PlaybackEndMS)
}
