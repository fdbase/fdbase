package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const proposalStuckApprovedTimeout = 2 * time.Minute

// DecideProposal approves or rejects a single proposal.
// Enforces S1 TOCTOU ACL dominance, S2 high-risk self-approval block, S5 injection scan on edited_content,
// and single-transaction atomic apply with optimistic locking (conflict never overwrites human edits!).
func (s *VFSService) DecideProposal(ctx context.Context, spaceSlug, proposalID, actorID string, in DecideProposalInput) (*DecideProposalResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(proposalID)); err != nil {
		return nil, fmt.Errorf("%w: invalid proposal id", ErrInvalidInput)
	}
	decision, err := normalizeProposalDecision(in.Decision)
	if err != nil {
		return nil, err
	}
	actor := strings.TrimSpace(actorID)
	if actor == "" {
		return nil, fmt.Errorf("%w: actor_id is required", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	prop, err := s.getProposalByID(ctx, space, proposalID)
	if err != nil {
		return nil, err
	}
	// S1: Enforce caller's path write ACL on target_rel_path when invoked from user context
	// (space PermAdmin does NOT implicitly bypass mode='restricted' policies).
	if in.EnforceCallerACL {
		if _, aclErr := s.enforcePathACLFresh(ctx, space.ID, prop.TargetRelPath, false, in.Caller, in.L1SpacePerm, ACLPermWrite); aclErr != nil {
			return nil, aclErr
		}
	}
	if prop.Status == ProposalStatusQuarantined {
		if decision != approvals.DecisionRejected {
			return nil, fmt.Errorf("%w: quarantined proposal cannot be approved", ErrACLForbidden)
		}
		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'rejected', updated_at = $2
			WHERE id = $1::uuid AND status = 'quarantined'
		`, prop.ID, s.now())
		if err != nil {
			return nil, err
		}
		if s.approvals != nil && prop.ApprovalID != "" {
			_, _ = s.approvals.Decide(ctx, prop.ApprovalID, actor, approvals.DecisionRejected, in.Note)
		}
		refreshed, rErr := s.getProposalByID(ctx, space, prop.ID)
		if rErr != nil {
			return nil, rErr
		}
		return &DecideProposalResult{Proposal: refreshed}, nil
	}
	if prop.Status == ProposalStatusConflict {
		if decision != approvals.DecisionRejected {
			return nil, fmt.Errorf("%w: proposal is in status %q", ErrGovernanceConflict, prop.Status)
		}
		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'rejected', updated_at = $2
			WHERE id = $1::uuid AND status = 'conflict'
		`, prop.ID, s.now())
		if err != nil {
			return nil, err
		}
		if s.approvals != nil && prop.ApprovalID != "" {
			_, _ = s.approvals.Decide(ctx, prop.ApprovalID, actor, approvals.DecisionRejected, in.Note)
		}
		refreshed, rErr := s.getProposalByID(ctx, space, prop.ID)
		if rErr != nil {
			return nil, rErr
		}
		return &DecideProposalResult{Proposal: refreshed}, nil
	}
	if prop.Status != ProposalStatusPending {
		return nil, fmt.Errorf("%w: proposal is in status %q", ErrGovernanceConflict, prop.Status)
	}

	// S2 (Fail-Closed): Physically block high-risk self-approval even when triggered via AI Gardener!
	if decision == approvals.DecisionApproved && IsProposalHighRisk(prop.RiskLevel) &&
		prop.OriginActorID != "" && strings.EqualFold(actor, prop.OriginActorID) {
		return nil, ErrSelfApprovalBlocked
	}

	// If reviewer supplied edited_content on approve, verify S5 prompt injection, recompute risk (never downgrade!),
	// re-verify S2 self-approval under upgraded risk, and persist updated content/diff/risk_level.
	if decision == approvals.DecisionApproved && strings.TrimSpace(in.EditedContent) != "" && in.EditedContent != prop.ProposedContent {
		if flagged, signals := DetectPromptInjection(in.EditedContent); flagged {
			alertsJSON, _ := json.Marshal(signals)
			_, _ = s.pool.Exec(ctx, `
				UPDATE kb_proposals
				SET status = 'quarantined', security_alerts = $2::jsonb, updated_at = $3
				WHERE id = $1::uuid
			`, prop.ID, alertsJSON, s.now())
			if s.approvals != nil && prop.ApprovalID != "" {
				_, _ = s.approvals.Decide(ctx, prop.ApprovalID, actor, approvals.DecisionRejected, "edited content flagged by injection guard")
			}
			s.publishInjectionFlaggedEvent(ctx, space, prop.ID, prop.TargetRelPath, signals, actor)
			return nil, fmt.Errorf("%w: edited content flagged by injection guard", ErrACLForbidden)
		}
		var oldContent string
		authorityTier := AuthorityTierStandard
		oldVer := 0
		if prop.BaseVersionNo != nil {
			oldVer = *prop.BaseVersionNo
		}
		if sf, del, mErr := s.lookupFileMeta(ctx, space, prop.TargetRelPath); mErr == nil && !del && sf != nil {
			if gov, gErr := s.loadDocGovernanceByFileID(ctx, space, sf.ID, sf.RelPath); gErr == nil && gov != nil {
				authorityTier = gov.AuthorityTier
			}
		}
		if fc, rErr := s.ReadTextFile(ctx, space.Slug, prop.TargetRelPath); rErr == nil {
			oldContent = fc.Content
		}
		newDiff, _ := buildUnifiedDiff(prop.TargetRelPath, oldVer, oldVer+1, oldContent, in.EditedContent)
		newChangedLines := countDiffChangedLines(newDiff)
		recomputedRisk := ComputeProposalRiskLevel(space.Kind, authorityTier, prop.ProposalType, newChangedLines)
		effectiveRisk := maxProposalRisk(prop.RiskLevel, recomputedRisk)

		// S2: Re-enforce self-approval block if edited_content escalated risk to high!
		if IsProposalHighRisk(effectiveRisk) && prop.OriginActorID != "" && strings.EqualFold(actor, prop.OriginActorID) {
			return nil, ErrSelfApprovalBlocked
		}

		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET proposed_content = $2, unified_diff = $3, risk_level = $4, updated_at = $5
			WHERE id = $1::uuid AND status = 'pending'
		`, prop.ID, in.EditedContent, newDiff, effectiveRisk, s.now())
		if err != nil {
			return nil, fmt.Errorf("kb: save edited proposal content: %w", err)
		}
		prop.ProposedContent = in.EditedContent
		prop.UnifiedDiff = newDiff
		prop.RiskLevel = effectiveRisk
	}

	// S1 TOCTOU re-check BEFORE deciding L1 approval or writing disk!
	if decision == approvals.DecisionApproved {
		if domErr := s.CheckACLDominance(ctx, space.ID, prop.TargetRelPath, prop.EvidenceURIs); domErr != nil {
			reason := "审批前复核发现引用原件权限已收紧，已自动拦截落盘"
			_, _ = s.pool.Exec(ctx, `
				UPDATE kb_proposals SET status = 'expired', conflict_reason = $2, updated_at = $3
				WHERE id = $1::uuid AND status = 'pending'
			`, prop.ID, reason, s.now())
			if s.approvals != nil && prop.ApprovalID != "" {
				_, _ = s.approvals.Decide(ctx, prop.ApprovalID, actor, approvals.DecisionRejected, reason)
			}
			return nil, domErr
		}
	}

	if s.approvals != nil && prop.ApprovalID != "" {
		decidedReq, dErr := s.approvals.Decide(ctx, prop.ApprovalID, actor, decision, in.Note)
		if dErr != nil {
			if errors.Is(dErr, approvals.ErrSelfApprovalForbidden) {
				return nil, ErrSelfApprovalBlocked
			}
			// P0-C1 Crash Recovery: if L1 approval was already decided (e.g. process crashed right after
			// L1 commit before KB applied), fetch authoritative L1 state and drive idempotent completion.
			if errors.Is(dErr, approvals.ErrAlreadyDecided) {
				existingReq, gErr := s.approvals.Get(ctx, prop.ApprovalID)
				if gErr == nil && existingReq.Status != approvals.StatusPending {
					decidedReq = existingReq
				} else {
					return nil, dErr
				}
			} else {
				return nil, dErr
			}
		}
		// Ensure hook execution completed synchronously (serialized with async Cordis hook via FOR UPDATE).
		refreshed, rErr := s.getProposalByID(ctx, space, prop.ID)
		if rErr != nil {
			return nil, rErr
		}
		if refreshed.Status == ProposalStatusPending || refreshed.Status == ProposalStatusApproved {
			evtActor := strings.TrimSpace(decidedReq.DecidedBy)
			if evtActor == "" {
				evtActor = actor
			}
			evtTime := s.now()
			if decidedReq.DecidedAt != nil && !decidedReq.DecidedAt.IsZero() {
				evtTime = decidedReq.DecidedAt.UTC()
			}
			evt := extsdk.ApprovalEvent{
				ApprovalID: decidedReq.ID,
				SpaceID:    decidedReq.SpaceID,
				Kind:       decidedReq.Kind,
				Status:     decidedReq.Status,
				ActorID:    evtActor,
				Payload:    decidedReq.Payload,
				DecidedAt:  evtTime,
			}
			if hErr := s.HandleProposalApprovalDecided(ctx, evt); hErr != nil {
				return nil, hErr
			}
			refreshed, rErr = s.getProposalByID(ctx, space, prop.ID)
			if rErr != nil {
				return nil, rErr
			}
		}
		return &DecideProposalResult{
			Proposal:           refreshed,
			Applied:            refreshed.Status == ProposalStatusApplied,
			Conflict:           refreshed.Status == ProposalStatusConflict,
			PublishedVersionNo: refreshed.AppliedVersionNo,
		}, nil
	}

	// Fallback when L1 approvals service is not wired in unit test harness.
	evt := extsdk.ApprovalEvent{
		SpaceID:   space.ID,
		Kind:      ApprovalKindProposalApply,
		Status:    decision,
		ActorID:   actor,
		DecidedAt: s.now(),
	}
	evt.Payload, _ = json.Marshal(kbProposalApprovalPayload{
		ProposalID:    prop.ID,
		SpaceID:       space.ID,
		SpaceSlug:     space.Slug,
		TargetRelPath: prop.TargetRelPath,
		ProposalType:  prop.ProposalType,
		OriginActorID: prop.OriginActorID,
		RiskLevel:     prop.RiskLevel,
	})
	if err := s.HandleProposalApprovalDecided(ctx, evt); err != nil {
		return nil, err
	}
	refreshed, err := s.getProposalByID(ctx, space, prop.ID)
	if err != nil {
		return nil, err
	}
	return &DecideProposalResult{
		Proposal:           refreshed,
		Applied:            refreshed.Status == ProposalStatusApplied,
		Conflict:           refreshed.Status == ProposalStatusConflict,
		PublishedVersionNo: refreshed.AppliedVersionNo,
	}, nil
}

// BatchDecideProposals implements ADR-0007 S2 hardened batch approval:
//   - Atomically verifies in DB that EVERY supplied proposal_id/approval_id belongs to current space.ID
//     and is currently in status='pending'. Any cross-space, unknown, or non-pending ID rejects the
//     ENTIRE batch with 403 ErrACLForbidden before calling L1 BatchDecide!
//   - Caller MUST hold Space PermAdmin (l1SpacePerm checked in service as well as HTTP route).
//   - High-risk / critical proposals are rejected individually and require single-item review.
//   - NEVER swallows hook errors; strictly computes Succeeded/Failed and OK from final DB state.
func (s *VFSService) BatchDecideProposals(ctx context.Context, spaceSlug, actorID, l1SpacePerm string, in BatchDecideProposalsInput) (*BatchDecideProposalsResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermAdmin) {
		return nil, ErrACLForbidden
	}
	decision, err := normalizeProposalDecision(in.Decision)
	if err != nil {
		return nil, err
	}
	actor := strings.TrimSpace(actorID)
	if actor == "" {
		return nil, fmt.Errorf("%w: actor_id is required", ErrInvalidInput)
	}
	if len(in.ProposalIDs) == 0 {
		return nil, fmt.Errorf("%w: proposal_ids must not be empty", ErrInvalidInput)
	}
	if len(in.ProposalIDs) > 100 {
		return nil, fmt.Errorf("%w: maximum 100 proposals per batch", ErrInvalidInput)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	// Deduplicate and validate UUID format.
	uniqueIDs := make([]string, 0, len(in.ProposalIDs))
	seen := make(map[string]struct{}, len(in.ProposalIDs))
	for _, raw := range in.ProposalIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, parseErr := uuid.Parse(id); parseErr != nil {
			return nil, fmt.Errorf("%w: invalid proposal id %q", ErrInvalidInput, id)
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return nil, fmt.Errorf("%w: proposal_ids must not be empty", ErrInvalidInput)
	}

	// S2 ATOMIC PRE-CHECK: Every single ID MUST match a pending proposal belonging to THIS space.ID!
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, target_rel_path, status, risk_level, COALESCE(approval_id::text, ''), COALESCE(origin_actor_id::text, '')
		FROM kb_proposals
		WHERE id = ANY($1::uuid[]) OR approval_id = ANY($1::uuid[])
	`, uniqueIDs)
	if err != nil {
		return nil, fmt.Errorf("kb: verify batch proposal ownership: %w", err)
	}
	type batchMeta struct {
		proposalID    string
		spaceID       string
		targetRelPath string
		status        string
		riskLevel     string
		approvalID    string
		originActorID string
	}
	byInputID := make(map[string]batchMeta, len(uniqueIDs))
	for rows.Next() {
		var m batchMeta
		if scanErr := rows.Scan(&m.proposalID, &m.spaceID, &m.targetRelPath, &m.status, &m.riskLevel, &m.approvalID, &m.originActorID); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		if _, ok := seen[m.proposalID]; ok {
			byInputID[m.proposalID] = m
		}
		if m.approvalID != "" {
			if _, ok := seen[m.approvalID]; ok {
				byInputID[m.approvalID] = m
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Fail-Closed whole-batch rejection (403) if ANY id is missing, belongs to another space, is not in a
	// valid status for the requested decision (pending for approve; pending/quarantined/conflict for reject),
	// or fails caller's fine-grained path write ACL!
	ordered := make([]batchMeta, 0, len(uniqueIDs))
	for _, id := range uniqueIDs {
		m, ok := byInputID[id]
		if !ok {
			return nil, fmt.Errorf("%w: proposal %s does not belong to space %s", ErrACLForbidden, id, space.Slug)
		}
		if !strings.EqualFold(m.spaceID, space.ID) {
			return nil, fmt.Errorf("%w: cross-space batch decision forbidden for %s", ErrACLForbidden, id)
		}
		validStatus := m.status == ProposalStatusPending
		if decision == approvals.DecisionRejected {
			validStatus = validStatus || m.status == ProposalStatusQuarantined || m.status == ProposalStatusConflict
		}
		if !validStatus {
			return nil, fmt.Errorf("%w: proposal %s is not pending (status=%s)", ErrACLForbidden, m.proposalID, m.status)
		}
		if in.EnforceCallerACL {
			if _, aclErr := s.enforcePathACLFresh(ctx, space.ID, m.targetRelPath, false, in.Caller, l1SpacePerm, ACLPermWrite); aclErr != nil {
				return nil, aclErr
			}
		}
		ordered = append(ordered, m)
	}

	out := &BatchDecideProposalsResult{
		Decision: decision,
		Results:  make([]BatchDecideProposalItem, 0, len(ordered)),
	}

	isTerminalOK := func(finalStatus string) bool {
		if decision == approvals.DecisionApproved {
			return finalStatus == ProposalStatusApplied
		}
		return finalStatus == ProposalStatusRejected || finalStatus == ProposalStatusExpired
	}

	// Separate items eligible for L1 approvals.BatchDecide vs high-risk items (batch approve always blocks
	// high-risk Fail-Closed; batch reject closes both kb_proposals and paired L1 approval_requests cleanly).
	var eligibleApprovalIDs []string
	approvalToProp := make(map[string]batchMeta)
	for _, m := range ordered {
		if decision == approvals.DecisionApproved && IsProposalHighRisk(m.riskLevel) {
			out.Failed++
			out.Results = append(out.Results, BatchDecideProposalItem{
				ProposalID: m.proposalID,
				ApprovalID: m.approvalID,
				OK:         false,
				Status:     m.status,
				RiskLevel:  m.riskLevel,
				Error:      "high-risk proposal requires individual review",
			})
			continue
		}
		// Batch reject of quarantined/conflict/high-risk proposals delegates to DecideProposal so
		// kb_proposals and paired L1 approval_requests are synchronously closed without hitting
		// approvals.BatchDecide's high-risk approve guard.
		if s.approvals != nil && m.approvalID != "" && m.status == ProposalStatusPending && !IsProposalHighRisk(m.riskLevel) {
			if decision == approvals.DecisionApproved {
				if p, pErr := s.getProposalByID(ctx, space, m.proposalID); pErr == nil {
					if domErr := s.CheckACLDominance(ctx, space.ID, p.TargetRelPath, p.EvidenceURIs); domErr != nil {
						reason := "审批前复核发现引用原件权限已收紧"
						_, _ = s.pool.Exec(ctx, `
							UPDATE kb_proposals SET status = 'expired', conflict_reason = $2, updated_at = $3
							WHERE id = $1::uuid AND status = 'pending'
						`, m.proposalID, reason, s.now())
						_, _ = s.approvals.Decide(ctx, m.approvalID, actor, approvals.DecisionRejected, reason)
						out.Failed++
						out.Results = append(out.Results, BatchDecideProposalItem{
							ProposalID: m.proposalID,
							ApprovalID: m.approvalID,
							OK:         false,
							Status:     ProposalStatusExpired,
							RiskLevel:  m.riskLevel,
							Error:      domErr.Error(),
						})
						continue
					}
				}
			}
			eligibleApprovalIDs = append(eligibleApprovalIDs, m.approvalID)
			approvalToProp[m.approvalID] = m
			continue
		}

		// Direct path for rejected quarantined/conflict/high-risk items or when approvals service is not wired.
		decRes, dErr := s.DecideProposal(ctx, space.Slug, m.proposalID, actor, DecideProposalInput{
			Decision: decision,
			Note:     in.Note,
		})
		if dErr != nil {
			out.Failed++
			out.Results = append(out.Results, BatchDecideProposalItem{
				ProposalID: m.proposalID,
				ApprovalID: m.approvalID,
				OK:         false,
				Status:     m.status,
				RiskLevel:  m.riskLevel,
				Error:      dErr.Error(),
			})
			continue
		}
		finalStatus := decRes.Proposal.Status
		if isTerminalOK(finalStatus) {
			out.Succeeded++
			out.Results = append(out.Results, BatchDecideProposalItem{
				ProposalID: m.proposalID,
				ApprovalID: m.approvalID,
				OK:         true,
				Status:     finalStatus,
				RiskLevel:  m.riskLevel,
			})
		} else {
			errMsg := decRes.Proposal.ConflictReason
			if errMsg == "" {
				errMsg = fmt.Sprintf("proposal ended in status %q", finalStatus)
			}
			out.Failed++
			out.Results = append(out.Results, BatchDecideProposalItem{
				ProposalID: m.proposalID,
				ApprovalID: m.approvalID,
				OK:         false,
				Status:     finalStatus,
				RiskLevel:  m.riskLevel,
				Error:      errMsg,
			})
		}
	}

	if len(eligibleApprovalIDs) > 0 && s.approvals != nil {
		batchRes, bErr := s.approvals.BatchDecide(ctx, approvals.BatchDecideInput{
			OrgID:    space.OrgID,
			IDs:      eligibleApprovalIDs,
			Actor:    actor,
			Decision: decision,
			Note:     in.Note,
		})
		if bErr != nil {
			return nil, bErr
		}
		for _, item := range batchRes.Results {
			m := approvalToProp[item.ID]
			if !item.OK {
				out.Failed++
				out.Results = append(out.Results, BatchDecideProposalItem{
					ProposalID: m.proposalID,
					ApprovalID: item.ID,
					OK:         false,
					Status:     item.Status,
					RiskLevel:  m.riskLevel,
					Error:      item.Error,
				})
				continue
			}
			// Sync hook if not already applied asynchronously — NEVER swallow hook error!
			var hookErr error
			refreshed, rErr := s.getProposalByID(ctx, space, m.proposalID)
			if rErr == nil && (refreshed.Status == ProposalStatusPending || refreshed.Status == ProposalStatusApproved) && item.Approval != nil {
				hookErr = s.HandleProposalApprovalDecided(ctx, extsdk.ApprovalEvent{
					ApprovalID: item.Approval.ID,
					SpaceID:    item.Approval.SpaceID,
					Kind:       item.Approval.Kind,
					Status:     item.Approval.Status,
					ActorID:    actor,
					Payload:    item.Approval.Payload,
					DecidedAt:  s.now(),
				})
				refreshed, rErr = s.getProposalByID(ctx, space, m.proposalID)
			}
			// Belt-and-suspenders for batch reject: ensure paired L1 approval is not left pending even
			// if an upstream L1 mock/cache returned OK without flipping status.
			if decision == approvals.DecisionRejected && s.approvals != nil && m.approvalID != "" {
				if apvCheck, gErr := s.approvals.Get(ctx, m.approvalID); gErr == nil && apvCheck.Status == approvals.StatusPending {
					_, _ = s.approvals.Decide(ctx, m.approvalID, actor, approvals.DecisionRejected, in.Note)
				}
			}
			finalStatus := ""
			var conflictReason string
			if refreshed != nil {
				finalStatus = refreshed.Status
				conflictReason = refreshed.ConflictReason
			}
			if hookErr == nil && rErr == nil && isTerminalOK(finalStatus) {
				out.Succeeded++
				out.Results = append(out.Results, BatchDecideProposalItem{
					ProposalID: m.proposalID,
					ApprovalID: item.ID,
					OK:         true,
					Status:     finalStatus,
					RiskLevel:  m.riskLevel,
				})
			} else {
				errMsg := ""
				switch {
				case hookErr != nil:
					errMsg = hookErr.Error()
				case rErr != nil:
					errMsg = rErr.Error()
				case conflictReason != "":
					errMsg = conflictReason
				default:
					errMsg = fmt.Sprintf("proposal did not reach target state (status=%q)", finalStatus)
				}
				out.Failed++
				out.Results = append(out.Results, BatchDecideProposalItem{
					ProposalID: m.proposalID,
					ApprovalID: item.ID,
					OK:         false,
					Status:     finalStatus,
					RiskLevel:  m.riskLevel,
					Error:      errMsg,
				})
			}
		}
	}

	return out, nil
}

// HandleProposalApprovalDecided is the L1 HITL ApprovalHook callback for kb:proposal_apply.
// Enforces:
//   - P0-S1: strict ApprovalID & SpaceID binding + approver path ACLPenWrite verification.
//   - S2: high-risk DecidedBy != OriginActorID.
//   - S1: TOCTOU CheckACLDominance before applying.
//   - P0-C1: CAS Blob pre-write + single-PG-transaction atomic apply of space_files +
//     space_file_versions + kb_doc_governance + kb_proposals(applied) with FOR UPDATE serialization
//     and idempotent re-entry for stuck approved proposals (> 2m).
func (s *VFSService) HandleProposalApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil
	}
	var payload kbProposalApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &payload)
	}
	evtApprovalID := strings.TrimSpace(evt.ApprovalID)
	if payload.ProposalID == "" && evtApprovalID != "" {
		if _, err := uuid.Parse(evtApprovalID); err == nil {
			_ = s.pool.QueryRow(ctx, `
				SELECT id::text, space_id::text, target_rel_path, proposal_type, COALESCE(origin_actor_id::text, ''), risk_level
				FROM kb_proposals
				WHERE approval_id = $1::uuid
				LIMIT 1
			`, evtApprovalID).Scan(&payload.ProposalID, &payload.SpaceID, &payload.TargetRelPath, &payload.ProposalType, &payload.OriginActorID, &payload.RiskLevel)
		}
	}
	if payload.ProposalID == "" {
		return nil
	}

	spaceIDLookup := strings.TrimSpace(payload.SpaceID)
	if spaceIDLookup == "" {
		spaceIDLookup = strings.TrimSpace(evt.SpaceID)
	}
	space, err := s.lookupSpaceByID(ctx, spaceIDLookup)
	if err != nil {
		if payload.SpaceSlug != "" {
			space, err = s.lookupSpace(ctx, payload.SpaceSlug)
		}
		if err != nil {
			return err
		}
	}
	prop, err := s.getProposalByID(ctx, space, payload.ProposalID)
	if err != nil {
		return err
	}

	// P0-S1 Iron Gate: strictly verify event SpaceID & ApprovalID match the target proposal!
	evtSpaceID := strings.TrimSpace(evt.SpaceID)
	if evtSpaceID == "" || !strings.EqualFold(evtSpaceID, prop.SpaceID) {
		return fmt.Errorf("%w: approval event space_id mismatch for proposal %s", ErrACLForbidden, prop.ID)
	}
	if prop.ApprovalID != "" {
		if evtApprovalID == "" || !strings.EqualFold(evtApprovalID, prop.ApprovalID) {
			return fmt.Errorf("%w: approval_id mismatch for proposal %s", ErrACLForbidden, prop.ID)
		}
	} else if s.approvals != nil && evtApprovalID == "" {
		return fmt.Errorf("%w: missing approval_id for proposal %s", ErrACLForbidden, prop.ID)
	}

	if prop.Status != ProposalStatusPending && prop.Status != ProposalStatusApproved {
		// Idempotent: already applied, rejected, conflict, expired, or quarantined.
		return nil
	}

	decidedAt := evt.DecidedAt
	if decidedAt.IsZero() {
		decidedAt = s.now()
	}

	if evt.Status != approvals.StatusApproved {
		nextStatus := ProposalStatusRejected
		if evt.Status == approvals.StatusExpired || evt.Status == approvals.StatusCancelled {
			nextStatus = ProposalStatusExpired
		}
		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = $2, updated_at = $3
			WHERE id = $1::uuid AND status IN ('pending', 'approved')
		`, prop.ID, nextStatus, decidedAt)
		return err
	}

	actor := strings.TrimSpace(evt.ActorID)
	if actor == "" {
		return fmt.Errorf("%w: approver actor_id is required", ErrACLForbidden)
	}

	// P0-S1 Iron Gate: re-resolve approver identity & verify path ACLPermWrite on target_rel_path!
	if err := s.verifyApproverPathWriteACL(ctx, space, prop.TargetRelPath, actor); err != nil {
		return err
	}

	// S2 defense-in-depth inside hook (Fail-Closed): forbid high-risk self-approval by origin_actor_id.
	if IsProposalHighRisk(prop.RiskLevel) && prop.OriginActorID != "" && strings.EqualFold(actor, prop.OriginActorID) {
		return ErrSelfApprovalBlocked
	}

	return s.applyProposalAtomic(ctx, space, prop, actor, decidedAt, false)
}

func (s *VFSService) verifyApproverPathWriteACL(ctx context.Context, space spaceRecord, targetRelPath, actorID string) error {
	caller := CallerIdentity{
		OrgID:  space.OrgID,
		UserID: actorID,
	}
	if _, err := uuid.Parse(actorID); err == nil && s.pool != nil {
		if deptID, dErr := s.lookupUserDepartment(ctx, space.OrgID, actorID); dErr == nil {
			caller.DepartmentID = deptID
		}
	}
	l1Perm, err := s.ResolveCallerSpacePerm(ctx, space, caller)
	if err != nil {
		return fmt.Errorf("%w: resolve approver space permission: %v", ErrACLForbidden, err)
	}
	if _, aclErr := s.enforcePathACLFresh(ctx, space.ID, targetRelPath, false, caller, l1Perm, ACLPermWrite); aclErr != nil {
		return aclErr
	}
	return nil
}

func (s *VFSService) enforcePathACLFresh(ctx context.Context, spaceID, relPath string, isDir bool, caller CallerIdentity, l1SpacePerm, requiredPerm string) (string, error) {
	if aclPermRank(l1SpacePerm) == 0 {
		return "", ErrACLForbidden
	}
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, spaceID)
	if err != nil {
		return "", err
	}
	eff, _, err := evaluatePathACLWithPolicies(policies, relPath, isDir, caller, l1SpacePerm)
	if err != nil {
		return "", err
	}
	if aclPermRank(eff) < aclPermRank(requiredPerm) {
		return "", ErrACLForbidden
	}
	return eff, nil
}

// ReapStuckApprovedProposals scans proposals stuck after a partial crash:
//  1. Proposals in status='pending' with a non-null approval_id whose paired L1 approval is
//     already terminal (approved/rejected/expired/cancelled) — driving HandleProposalApprovalDecided
//     with the authoritative L1 ApprovalRequest & real DecidedBy (preserving full approver ACL check).
//  2. Proposals stuck in status='approved' for >= proposalStuckApprovedTimeout (2 minutes) —
//     idempotently completing apply (using L1 DecidedBy whenever paired with L1 approval).
//
// Only increments recovered when the proposal's DB status actually advances. Safe for multi-replica calls.
func (s *VFSService) ReapStuckApprovedProposals(ctx context.Context) (int, error) {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return 0, nil
	}
	cutoff := s.now().Add(-proposalStuckApprovedTimeout)
	var (
		rows pgx.Rows
		err  error
	)
	if s.approvals != nil {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, space_id::text, status, COALESCE(approval_id::text, ''), COALESCE(created_by::text, COALESCE(origin_actor_id::text, ''))
			FROM kb_proposals
			WHERE (status = 'approved' AND updated_at <= $1)
			   OR (status = 'pending' AND approval_id IS NOT NULL AND updated_at <= $1)
			ORDER BY updated_at ASC
			LIMIT 50
		`, cutoff)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, space_id::text, status, COALESCE(approval_id::text, ''), COALESCE(created_by::text, COALESCE(origin_actor_id::text, ''))
			FROM kb_proposals
			WHERE status = 'approved' AND updated_at <= $1
			ORDER BY updated_at ASC
			LIMIT 50
		`, cutoff)
	}
	if err != nil {
		return 0, fmt.Errorf("kb: query stuck approved proposals: %w", err)
	}
	type stuckItem struct {
		id         string
		spaceID    string
		status     string
		approvalID string
		fallbackBy string
	}
	var items []stuckItem
	for rows.Next() {
		var it stuckItem
		if scanErr := rows.Scan(&it.id, &it.spaceID, &it.status, &it.approvalID, &it.fallbackBy); scanErr == nil {
			items = append(items, it)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	recovered := 0
	for _, it := range items {
		space, sErr := s.lookupSpaceByID(ctx, it.spaceID)
		if sErr != nil {
			continue
		}
		if s.approvals != nil && it.approvalID != "" {
			apvReq, gErr := s.approvals.Get(ctx, it.approvalID)
			if gErr != nil {
				slog.Warn("kb: reaper failed to load paired L1 approval", "proposal_id", it.id, "approval_id", it.approvalID, "error", gErr)
				continue
			}
			if apvReq.Status == approvals.StatusPending {
				// Still genuinely awaiting human decision in L1.
				continue
			}
			decidedAt := s.now()
			if apvReq.DecidedAt != nil && !apvReq.DecidedAt.IsZero() {
				decidedAt = apvReq.DecidedAt.UTC()
			}
			evt := extsdk.ApprovalEvent{
				ApprovalID: apvReq.ID,
				SpaceID:    apvReq.SpaceID,
				Kind:       apvReq.Kind,
				Status:     apvReq.Status,
				ActorID:    strings.TrimSpace(apvReq.DecidedBy),
				Payload:    apvReq.Payload,
				DecidedAt:  decidedAt,
			}
			if hErr := s.HandleProposalApprovalDecided(ctx, evt); hErr != nil {
				slog.Warn("kb: reaper HandleProposalApprovalDecided failed", "proposal_id", it.id, "approval_id", it.approvalID, "error", hErr)
				continue
			}
			after, aErr := s.getProposalByID(ctx, space, it.id)
			if aErr == nil && after != nil && after.Status != it.status {
				recovered++
			}
			continue
		}

		// No paired L1 approval (e.g. unit test harness without L1 service): only reap status='approved'.
		if it.status != ProposalStatusApproved {
			continue
		}
		prop, pErr := s.getProposalByID(ctx, space, it.id)
		if pErr != nil || prop.Status != ProposalStatusApproved {
			continue
		}
		actor := it.fallbackBy
		if actor == "" {
			actor = "system:proposal-reaper"
		}
		if aErr := s.applyProposalAtomic(ctx, space, prop, actor, s.now(), true); aErr != nil {
			slog.Warn("kb: reap stuck approved proposal failed", "proposal_id", it.id, "error", aErr)
			continue
		}
		after, rErr := s.getProposalByID(ctx, space, it.id)
		if rErr == nil && after != nil && after.Status != it.status {
			recovered++
		}
	}
	return recovered, nil
}

// applyProposalAtomic executes proposal application with crash consistency:
//   - Pre-writes content-addressed Blob (if BlobStore configured) outside PG tx.
//   - Locks kb_proposals row FOR UPDATE in a single PG transaction (serializing sync DecideProposal
//     and async ApprovalHook with zero race conditions).
//   - Atomically verifies optimistic lock + updates space_files, space_file_versions,
//     kb_doc_governance, and kb_proposals(applied) inside that single transaction.
func (s *VFSService) applyProposalAtomic(
	ctx context.Context,
	space spaceRecord,
	prop *KBProposal,
	actor string,
	decidedAt time.Time,
	forceReentry bool,
) error {
	// S1 defense-in-depth TOCTOU check BEFORE acquiring write locks.
	if domErr := s.CheckACLDominance(ctx, space.ID, prop.TargetRelPath, prop.EvidenceURIs); domErr != nil {
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'expired',
			    conflict_reason = '审批生效前复核发现源文档 ACL 已收紧，已阻止落盘',
			    updated_at = $2
			WHERE id = $1::uuid AND status IN ('pending', 'approved')
		`, prop.ID, decidedAt)
		return domErr
	}

	switch prop.ProposalType {
	case ProposalTypeDeprecateDoc:
		return s.applyDeprecateProposalAtomic(ctx, space, prop, actor, decidedAt, forceReentry)
	case ProposalTypeVerifyRenew:
		return s.applyVerifyRenewProposalAtomic(ctx, space, prop, actor, decidedAt, forceReentry)
	default:
		return s.applyContentProposalAtomic(ctx, space, prop, actor, decidedAt, forceReentry)
	}
}

func (s *VFSService) canClaimLockedProposal(status string, updatedAt time.Time, forceReentry bool) bool {
	if status == ProposalStatusPending {
		return true
	}
	if status == ProposalStatusApproved {
		return forceReentry || s.now().Sub(updatedAt) >= proposalStuckApprovedTimeout
	}
	return false
}

func (s *VFSService) applyDeprecateProposalAtomic(ctx context.Context, space spaceRecord, prop *KBProposal, actor string, decidedAt time.Time, forceReentry bool) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("kb: begin deprecate proposal tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var curStatus string
	var curUpdatedAt time.Time
	if err := tx.QueryRow(ctx, `
		SELECT status, updated_at FROM kb_proposals
		WHERE id = $1::uuid AND space_id = $2::uuid
		FOR UPDATE
	`, prop.ID, space.ID).Scan(&curStatus, &curUpdatedAt); err != nil {
		return err
	}
	if !s.canClaimLockedProposal(curStatus, curUpdatedAt, forceReentry) {
		return nil
	}

	var fileID string
	err = tx.QueryRow(ctx, `
		SELECT id::text FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		FOR UPDATE
	`, space.ID, prop.TargetRelPath).Scan(&fileID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = tx.Exec(ctx, `
				UPDATE kb_proposals SET status = 'conflict', conflict_reason = '目标文档已不存在，无法废止', updated_at = $2
				WHERE id = $1::uuid
			`, prop.ID, decidedAt)
			_ = tx.Commit(ctx)
			return fmt.Errorf("%w: %s", ErrFileNotFound, prop.TargetRelPath)
		}
		return err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE kb_doc_governance
		SET lifecycle_status = $2, pending_approval_id = NULL, updated_at = $3
		WHERE file_id = $1::uuid
	`, fileID, LifecycleDeprecated, decidedAt.UTC()); err != nil {
		return fmt.Errorf("kb: deprecate document in proposal tx: %w", err)
	}
	_, _ = tx.Exec(ctx, `
		UPDATE space_file_fts SET lifecycle_status = $2, updated_at = $3 WHERE file_id = $1::uuid
	`, fileID, LifecycleDeprecated, decidedAt.UTC())
	if _, err := tx.Exec(ctx, `
		UPDATE kb_proposals SET status = 'applied', target_file_id = $2::uuid, applied_at = $3, updated_at = $3
		WHERE id = $1::uuid
	`, prop.ID, fileID, decidedAt); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("kb: commit deprecate proposal tx: %w", err)
	}

	s.publishGovernanceEvent(ctx, EventKBDocDeprecated, space, fileID, prop.TargetRelPath, map[string]any{
		"file_id":          fileID,
		"space_id":         space.ID,
		"space_slug":       space.Slug,
		"rel_path":         prop.TargetRelPath,
		"lifecycle_status": LifecycleDeprecated,
		"reason":           strings.TrimSpace(prop.Rationale),
		"actor_id":         actor,
	})
	return nil
}

func (s *VFSService) applyVerifyRenewProposalAtomic(ctx context.Context, space spaceRecord, prop *KBProposal, actor string, decidedAt time.Time, forceReentry bool) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("kb: begin verify_renew proposal tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var curStatus string
	var curUpdatedAt time.Time
	if err := tx.QueryRow(ctx, `
		SELECT status, updated_at FROM kb_proposals
		WHERE id = $1::uuid AND space_id = $2::uuid
		FOR UPDATE
	`, prop.ID, space.ID).Scan(&curStatus, &curUpdatedAt); err != nil {
		return err
	}
	if !s.canClaimLockedProposal(curStatus, curUpdatedAt, forceReentry) {
		return nil
	}

	var fileID string
	err = tx.QueryRow(ctx, `
		SELECT id::text FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		FOR UPDATE
	`, space.ID, prop.TargetRelPath).Scan(&fileID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = tx.Exec(ctx, `
				UPDATE kb_proposals SET status = 'conflict', conflict_reason = '目标文档已不存在，无法续期复审', updated_at = $2
				WHERE id = $1::uuid
			`, prop.ID, decidedAt)
			_ = tx.Commit(ctx)
			return fmt.Errorf("%w: %s", ErrFileNotFound, prop.TargetRelPath)
		}
		return err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO kb_doc_governance (file_id, space_id, last_verified_at, review_state, updated_at)
		VALUES ($1::uuid, $2::uuid, $3, 'ok', $3)
		ON CONFLICT (file_id) DO UPDATE SET
			last_verified_at = EXCLUDED.last_verified_at,
			next_review_at = CASE
				WHEN kb_doc_governance.review_cycle_days IS NOT NULL
				THEN EXCLUDED.last_verified_at + (kb_doc_governance.review_cycle_days || ' days')::interval
				ELSE kb_doc_governance.next_review_at
			END,
			review_state = 'ok',
			updated_at = EXCLUDED.updated_at
	`, fileID, space.ID, decidedAt.UTC()); err != nil {
		return fmt.Errorf("kb: verify document in proposal tx: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		UPDATE kb_proposals SET status = 'applied', target_file_id = $2::uuid, applied_at = $3, updated_at = $3
		WHERE id = $1::uuid
	`, prop.ID, fileID, decidedAt); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *VFSService) applyContentProposalAtomic(ctx context.Context, space spaceRecord, prop *KBProposal, actor string, decidedAt time.Time, forceReentry bool) error {
	cleanPath, err := sanitizeRelPath(prop.TargetRelPath, false)
	if err != nil {
		return err
	}
	wm, err := s.checkDiskForWrite(ctx)
	if err != nil {
		return err
	}
	data := []byte(prop.ProposedContent)
	sizeBytes := int64(len(data))
	if err := s.checkSpaceQuota(ctx, space, cleanPath, sizeBytes); err != nil {
		return err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return err
	}

	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	const mimeType = "text/markdown"

	// 1. Pre-write content-addressed Blob OUTSIDE PG transaction (idempotent & crash-safe).
	var blobKey string
	if s.blobStore != nil {
		blobKey = drivers.CASBlobKey(space.OrgID, digest)
		if _, putErr := s.blobStore.Put(ctx, blobKey, bytes.NewReader(data), sizeBytes, mimeType); putErr != nil {
			return fmt.Errorf("kb: store proposal blob %s: %w", blobKey, putErr)
		}
		if s.assetCache != nil {
			_, _, _ = s.assetCache.Put(s.assetCache.CacheKey("blobstore", blobKey, ""), data)
		}
	}

	// Pre-compute allowed principals outside transaction.
	scopeID, principals, pErr := s.ComputeAllowedPrincipals(ctx, space, cleanPath)
	if pErr != nil || len(principals) == 0 {
		principals = []string{"space:" + space.ID}
	}
	hasBlobCol := s.hasBlobKeyColumn(ctx)

	// 2. Single PG transaction: lock proposal FOR UPDATE, enforce optimistic lock on space_files FOR UPDATE,
	//    upsert space_files + space_file_versions + kb_doc_governance(published) + kb_proposals(applied).
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("kb: begin atomic proposal apply tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var curStatus string
	var curUpdatedAt time.Time
	if err := tx.QueryRow(ctx, `
		SELECT status, updated_at FROM kb_proposals
		WHERE id = $1::uuid AND space_id = $2::uuid
		FOR UPDATE
	`, prop.ID, space.ID).Scan(&curStatus, &curUpdatedAt); err != nil {
		return err
	}
	if !s.canClaimLockedProposal(curStatus, curUpdatedAt, forceReentry) {
		return nil
	}

	conflictMsg := fmt.Sprintf("同事已更新 %s，为避免覆盖最新编辑，本建议已转为冲突态，请另存为新建议合并", cleanPath)
	expectedSHA := normalizeExpectedSHA256(prop.BaseSHA256)

	var existingID, existingSHA string
	lockErr := tx.QueryRow(ctx, `
		SELECT id::text, COALESCE(sha256, '')
		FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		FOR UPDATE
	`, space.ID, cleanPath).Scan(&existingID, &existingSHA)

	if expectedSHA == "" {
		// create_doc with empty base: if target already exists, transition to conflict rather than overwriting.
		if lockErr == nil {
			if _, uErr := tx.Exec(ctx, `
				UPDATE kb_proposals SET status = 'conflict', conflict_reason = $2, updated_at = $3
				WHERE id = $1::uuid
			`, prop.ID, conflictMsg, decidedAt); uErr != nil {
				return uErr
			}
			return tx.Commit(ctx)
		}
		if !errors.Is(lockErr, pgx.ErrNoRows) {
			return fmt.Errorf("kb: lock target file for proposal: %w", lockErr)
		}
	} else {
		// update_doc with expected base_sha256: missing file (deleted/moved) OR SHA mismatch => conflict (never resurrect!).
		if errors.Is(lockErr, pgx.ErrNoRows) || (lockErr == nil && !strings.EqualFold(strings.TrimSpace(existingSHA), expectedSHA)) {
			if _, uErr := tx.Exec(ctx, `
				UPDATE kb_proposals SET status = 'conflict', conflict_reason = $2, updated_at = $3
				WHERE id = $1::uuid
			`, prop.ID, conflictMsg, decidedAt); uErr != nil {
				return uErr
			}
			return tx.Commit(ctx)
		}
		if lockErr != nil {
			return fmt.Errorf("kb: lock target file for proposal: %w", lockErr)
		}
	}

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, cleanPath); err != nil {
		return err
	}

	actorArg := nullableUUID(actor)
	var sf SpaceFile
	var refinedAt, deletedAt sql.NullTime
	err = tx.QueryRow(ctx, `
		INSERT INTO space_files (
			space_id, rel_path, size_bytes, mime_type, sha256,
			updated_by, updated_at, refinery_tier, refinery_status, source_role
		)
		VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7, 'meta_only', 'pending', $8)
		ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL
		DO UPDATE SET
			size_bytes = EXCLUDED.size_bytes,
			mime_type = EXCLUDED.mime_type,
			sha256 = EXCLUDED.sha256,
			updated_by = COALESCE(EXCLUDED.updated_by, space_files.updated_by),
			updated_at = EXCLUDED.updated_at,
			source_role = CASE WHEN space_files.source_role = '' THEN EXCLUDED.source_role ELSE space_files.source_role END,
			refinery_status = CASE
				WHEN space_files.sha256 = EXCLUDED.sha256 THEN space_files.refinery_status
				ELSE 'pending'
			END
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, cleanPath, sizeBytes, mimeType, digest, actorArg, decidedAt.UTC(), SourceRoleLivingHandbook).Scan(
		&sf.ID, &sf.SpaceID, &sf.RelPath, &sf.SizeBytes, &sf.MimeType, &sf.SHA256,
		&sf.RefineryTier, &sf.RefineryStatus, &sf.RefineryCacheSHA256,
		&refinedAt, &sf.UpdatedBy, &sf.UpdatedAt, &sf.CreatedAt, &deletedAt,
	)
	if err != nil {
		return fmt.Errorf("kb: atomic proposal upsert space_files: %w", err)
	}
	sf.SpaceSlug = space.Slug
	sf.DiskWarning = wm.Warning
	if refinedAt.Valid {
		t := refinedAt.Time.UTC()
		sf.RefinedAt = &t
	}
	sf.UpdatedAt = sf.UpdatedAt.UTC()
	sf.CreatedAt = sf.CreatedAt.UTC()

	var versionNo int
	err = tx.QueryRow(ctx, `
		INSERT INTO space_file_versions (
			file_id, version_no, sha256, size_bytes, note, snapshot_path, created_by
		)
		VALUES (
			$1::uuid,
			COALESCE((SELECT MAX(version_no) FROM space_file_versions WHERE file_id = $1::uuid), 0) + 1,
			$2, $3, 'proposal_apply', '', $4::uuid
		)
		RETURNING version_no
	`, sf.ID, digest, sizeBytes, actorArg).Scan(&versionNo)
	if err != nil {
		return fmt.Errorf("kb: atomic proposal insert space_file_versions: %w", err)
	}
	sf.VersionNo = versionNo

	if blobKey != "" && hasBlobCol {
		if _, bkErr := tx.Exec(ctx, `UPDATE space_files SET blob_key = $2 WHERE id = $1::uuid`, sf.ID, blobKey); bkErr != nil {
			return fmt.Errorf("kb: atomic proposal update space_files blob_key: %w", bkErr)
		}
		if _, vkErr := tx.Exec(ctx, `UPDATE space_file_versions SET blob_key = $3 WHERE file_id = $1::uuid AND version_no = $2`, sf.ID, versionNo, blobKey); vkErr != nil {
			return fmt.Errorf("kb: atomic proposal update space_file_versions blob_key: %w", vkErr)
		}
		sf.BlobKey = blobKey
	}

	// Atomically promote to published & clear any prior security_review_required alert inside the SAME tx!
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb_doc_governance (
			file_id, space_id, lifecycle_status, published_version_no, published_sha256,
			published_at, published_by, candidate_version_no, pending_approval_id,
			last_verified_at, acl_scope_id, security_review_required, security_review_reason, updated_at
		)
		VALUES ($1::uuid, $2::uuid, 'published', $3, $4, $5, $6::uuid, NULL, NULL, $5, $7::uuid, false, '', $5)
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
			security_review_required = false,
			security_review_reason = '',
			updated_at = EXCLUDED.updated_at
	`, sf.ID, space.ID, versionNo, digest, decidedAt.UTC(), actorArg, nullableUUID(scopeID)); err != nil {
		return fmt.Errorf("kb: atomic proposal promote kb_doc_governance: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE kb_proposals
		SET status = 'applied',
		    target_file_id = $2::uuid,
		    applied_version_no = $3,
		    applied_at = $4,
		    updated_at = $4
		WHERE id = $1::uuid
	`, prop.ID, sf.ID, versionNo, decidedAt.UTC()); err != nil {
		return fmt.Errorf("kb: atomic proposal mark applied: %w", err)
	}

	// Write working copy on local os.Root right before commit; if disk write fails, PG tx rolls back cleanly.
	if err := handle.storage.WriteAtomic(ctx, cleanPath, data, 0o644); err != nil {
		return fmt.Errorf("kb: atomic write proposal target %s: %w", cleanPath, err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("kb: commit atomic proposal apply tx: %w", err)
	}

	// 3. Post-commit non-transactional side-effects (local snapshot copy, FTS index, events, gap resolution).
	if blobKey == "" && sizeBytes >= 0 && sizeBytes <= maxVersionSnapshotBytes {
		s.writeLocalVersionSnapshotAsyncSafe(ctx, space, sf.ID, cleanPath, versionNo)
	}
	s.upsertFileFTS(ctx, space, sf.ID, cleanPath, LifecyclePublished, scopeID, principals, data)

	s.publishGovernanceEvent(ctx, EventKBDocPublished, space, sf.ID, cleanPath, map[string]any{
		"file_id":              sf.ID,
		"space_id":             space.ID,
		"space_slug":           space.Slug,
		"rel_path":             cleanPath,
		"lifecycle_status":     LifecyclePublished,
		"published_version_no": versionNo,
		"published_sha256":     digest,
		"allowed_principals":   principals,
		"actor_id":             actor,
	})

	extractedURIs := ExtractMarkdownLinks(string(data), space.Slug)
	s.publishFileEventWithLinks(ctx, "vfs.file.upserted", space, &sf, actor, extractedURIs)

	if prop.GapID != "" {
		targetURI := BuildDocSourceURI(space.Slug, sf.ID)
		resolvedStatus := GapStatusResolved
		_, _ = s.PatchKnowledgeGap(ctx, space.Slug, prop.GapID, PatchKnowledgeGapInput{
			Status:            &resolvedStatus,
			ResolvedTargetURI: &targetURI,
		}, actor)
	}
	return nil
}
