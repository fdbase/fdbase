package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// DecideProposal approves or rejects a single proposal.
// Enforces S1 TOCTOU ACL dominance, S2 high-risk self-approval block, S5 injection scan on edited_content,
// and optimistic locking via WriteFileWithExpectedSHA256 (conflict never overwrites human edits!).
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
		if _, aclErr := s.EnforcePathACL(ctx, space.ID, prop.TargetRelPath, false, in.Caller, in.L1SpacePerm, ACLPermWrite); aclErr != nil {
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
			return nil, domErr
		}
	}

	if s.approvals != nil && prop.ApprovalID != "" {
		decidedReq, dErr := s.approvals.Decide(ctx, prop.ApprovalID, actor, decision, in.Note)
		if dErr != nil {
			if errors.Is(dErr, approvals.ErrSelfApprovalForbidden) {
				return nil, ErrSelfApprovalBlocked
			}
			return nil, dErr
		}
		// Ensure hook execution completed synchronously (in unit tests or when Cordis hook hasn't fired yet).
		refreshed, rErr := s.getProposalByID(ctx, space, prop.ID)
		if rErr != nil {
			return nil, rErr
		}
		if refreshed.Status == ProposalStatusPending {
			evt := extsdk.ApprovalEvent{
				ApprovalID: decidedReq.ID,
				SpaceID:    decidedReq.SpaceID,
				Kind:       decidedReq.Kind,
				Status:     decidedReq.Status,
				ActorID:    actor,
				Payload:    decidedReq.Payload,
				DecidedAt:  s.now(),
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
	// Match by kb_proposals.id OR kb_proposals.approval_id so callers cannot smuggle cross-space approval IDs.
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

	// Fail-Closed whole-batch rejection (403) if ANY id is missing, belongs to another space, is not pending,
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
		if m.status != ProposalStatusPending {
			return nil, fmt.Errorf("%w: proposal %s is not pending (status=%s)", ErrACLForbidden, m.proposalID, m.status)
		}
		if in.EnforceCallerACL {
			if _, aclErr := s.EnforcePathACL(ctx, space.ID, m.targetRelPath, false, in.Caller, l1SpacePerm, ACLPermWrite); aclErr != nil {
				return nil, aclErr
			}
		}
		ordered = append(ordered, m)
	}

	out := &BatchDecideProposalsResult{
		Decision: decision,
		Results:  make([]BatchDecideProposalItem, 0, len(ordered)),
	}

	// Separate items eligible for L1 approvals.BatchDecide vs high-risk items (always rejected individually, Fail-Closed).
	var eligibleApprovalIDs []string
	approvalToProp := make(map[string]batchMeta)
	for _, m := range ordered {
		if IsProposalHighRisk(m.riskLevel) {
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
		if s.approvals != nil && m.approvalID != "" {
			// Verify S1 dominance before delegating to L1 BatchDecide on approve.
			if decision == approvals.DecisionApproved {
				if p, pErr := s.getProposalByID(ctx, space, m.proposalID); pErr == nil {
					if domErr := s.CheckACLDominance(ctx, space.ID, p.TargetRelPath, p.EvidenceURIs); domErr != nil {
						_, _ = s.pool.Exec(ctx, `
							UPDATE kb_proposals SET status = 'expired', conflict_reason = $2, updated_at = $3
							WHERE id = $1::uuid AND status = 'pending'
						`, m.proposalID, "审批前复核发现引用原件权限已收紧", s.now())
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

		// Direct fallback when approvals service is not wired.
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
		out.Succeeded++
		out.Results = append(out.Results, BatchDecideProposalItem{
			ProposalID: m.proposalID,
			ApprovalID: m.approvalID,
			OK:         true,
			Status:     decRes.Proposal.Status,
			RiskLevel:  m.riskLevel,
		})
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
			// Sync hook if not already applied asynchronously.
			refreshed, rErr := s.getProposalByID(ctx, space, m.proposalID)
			if rErr == nil && refreshed.Status == ProposalStatusPending && item.Approval != nil {
				_ = s.HandleProposalApprovalDecided(ctx, extsdk.ApprovalEvent{
					ApprovalID: item.Approval.ID,
					SpaceID:    item.Approval.SpaceID,
					Kind:       item.Approval.Kind,
					Status:     item.Approval.Status,
					ActorID:    actor,
					Payload:    item.Approval.Payload,
					DecidedAt:  s.now(),
				})
				refreshed, _ = s.getProposalByID(ctx, space, m.proposalID)
			}
			finalStatus := decision
			if refreshed != nil {
				finalStatus = refreshed.Status
			}
			out.Succeeded++
			out.Results = append(out.Results, BatchDecideProposalItem{
				ProposalID: m.proposalID,
				ApprovalID: item.ID,
				OK:         true,
				Status:     finalStatus,
				RiskLevel:  m.riskLevel,
			})
		}
	}

	return out, nil
}

// HandleProposalApprovalDecided is the L1 HITL ApprovalHook callback for kb:proposal_apply.
// Enforces:
//   - S2: high-risk DecidedBy != OriginActorID
//   - S1: TOCTOU CheckACLDominance before applying
//   - Optimistic lock via WriteFileWithExpectedSHA256 (transitions to conflict instead of overwriting human edits!)
//   - Atomic publish sync for live documents + linked knowledge gap resolution.
func (s *VFSService) HandleProposalApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || !s.hasProposalsTable(ctx) {
		return nil
	}
	var payload kbProposalApprovalPayload
	if len(evt.Payload) > 0 {
		_ = json.Unmarshal(evt.Payload, &payload)
	}
	if payload.ProposalID == "" && strings.TrimSpace(evt.ApprovalID) != "" {
		if _, err := uuid.Parse(evt.ApprovalID); err == nil {
			_ = s.pool.QueryRow(ctx, `
				SELECT id::text, space_id::text, target_rel_path, proposal_type, COALESCE(origin_actor_id::text, ''), risk_level
				FROM kb_proposals
				WHERE approval_id = $1::uuid
				LIMIT 1
			`, evt.ApprovalID).Scan(&payload.ProposalID, &payload.SpaceID, &payload.TargetRelPath, &payload.ProposalType, &payload.OriginActorID, &payload.RiskLevel)
		}
	}
	if payload.ProposalID == "" {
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
	prop, err := s.getProposalByID(ctx, space, payload.ProposalID)
	if err != nil {
		return err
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
	// S2 defense-in-depth inside hook (Fail-Closed): forbid high-risk self-approval by origin_actor_id.
	if IsProposalHighRisk(prop.RiskLevel) && prop.OriginActorID != "" && actor != "" && strings.EqualFold(actor, prop.OriginActorID) {
		return ErrSelfApprovalBlocked
	}

	// S1 defense-in-depth TOCTOU check inside hook.
	if domErr := s.CheckACLDominance(ctx, space.ID, prop.TargetRelPath, prop.EvidenceURIs); domErr != nil {
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'expired',
			    conflict_reason = '审批生效前复核发现源文档 ACL 已收紧，已阻止落盘',
			    updated_at = $2
			WHERE id = $1::uuid AND status = 'pending'
		`, prop.ID, decidedAt)
		return domErr
	}

	// Atomic claim (pending -> approved): exactly one of the synchronous decide path or the async
	// Cordis ApprovalHook dispatch may apply the proposal; the loser returns idempotently.
	claimTag, err := s.pool.Exec(ctx, `
		UPDATE kb_proposals SET status = 'approved', updated_at = $2
		WHERE id = $1::uuid AND status = 'pending'
	`, prop.ID, decidedAt)
	if err != nil {
		return err
	}
	if claimTag.RowsAffected() == 0 {
		return nil
	}
	failClaim := func(reason string) {
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_proposals SET status = 'conflict', conflict_reason = $2, updated_at = $3
			WHERE id = $1::uuid AND status = 'approved'
		`, prop.ID, truncatePluginSnippet(reason, 400), decidedAt)
	}

	// Execute proposal according to proposal_type.
	switch prop.ProposalType {
	case ProposalTypeDeprecateDoc:
		sf, del, mErr := s.lookupFileMeta(ctx, space, prop.TargetRelPath)
		if mErr != nil || del || sf == nil {
			failClaim("目标文档已不存在，无法废止")
			return fmt.Errorf("%w: %s", ErrFileNotFound, prop.TargetRelPath)
		}
		if _, dErr := s.applyDocumentDeprecated(ctx, space, sf.ID, sf.RelPath, LifecycleDeprecated, actor, prop.Rationale, decidedAt); dErr != nil {
			failClaim(dErr.Error())
			return dErr
		}
		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'applied', applied_at = $2, updated_at = $2
			WHERE id = $1::uuid AND status = 'approved'
		`, prop.ID, decidedAt)
		return err

	case ProposalTypeVerifyRenew:
		if _, vErr := s.VerifyDocument(ctx, space.Slug, actor, VerifyDocInput{
			Path: prop.TargetRelPath,
			Note: prop.Rationale,
		}); vErr != nil {
			failClaim(vErr.Error())
			return vErr
		}
		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'applied', applied_at = $2, updated_at = $2
			WHERE id = $1::uuid AND status = 'approved'
		`, prop.ID, decidedAt)
		return err

	default:
		conflictMsg := fmt.Sprintf("同事已更新 %s，为避免覆盖最新编辑，本建议已转为冲突态，请另存为新建议合并", prop.TargetRelPath)
		// create_doc with empty base: if someone created the target meanwhile, never overwrite it.
		if strings.TrimSpace(prop.BaseSHA256) == "" {
			if existing, del, _ := s.lookupFileMeta(ctx, space, prop.TargetRelPath); existing != nil && !del {
				failClaim(conflictMsg)
				return nil
			}
		}
		// Write via optimistic lock WriteFileWithExpectedSHA256!
		// If base_sha256 mismatches, transition gracefully to 'conflict' and NEVER overwrite human edits!
		sf, wErr := s.WriteFileWithExpectedSHA256(ctx, space.Slug, prop.TargetRelPath, []byte(prop.ProposedContent), "text/markdown", actor, prop.BaseSHA256)
		if wErr != nil {
			if errors.Is(wErr, ErrVersionConflict) {
				failClaim(conflictMsg)
				return nil
			}
			failClaim(wErr.Error())
			return wErr
		}

		// Mark file as living handbook if newly created/updated via proposal.
		_, _ = s.pool.Exec(ctx, `
			UPDATE space_files SET source_role = $2 WHERE id = $1::uuid AND source_role = ''
		`, sf.ID, SourceRoleLivingHandbook)

		// Atomically promote approved proposal to published version so live readers & AI stay fresh.
		if _, pubErr := s.promoteDocumentPublished(ctx, space, sf.ID, sf.RelPath, sf.VersionNo, sf.SHA256, actor, decidedAt); pubErr != nil {
			failClaim(pubErr.Error())
			return pubErr
		}

		// Clear any prior security review flag once an admin explicitly approves an updated version.
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_doc_governance
			SET security_review_required = false, security_review_reason = ''
			WHERE file_id = $1::uuid
		`, sf.ID)

		_, err = s.pool.Exec(ctx, `
			UPDATE kb_proposals
			SET status = 'applied',
			    target_file_id = $2::uuid,
			    applied_version_no = $3,
			    applied_at = $4,
			    updated_at = $4
			WHERE id = $1::uuid AND status = 'approved'
		`, prop.ID, sf.ID, sf.VersionNo, decidedAt)
		if err != nil {
			return err
		}

		// If linked to a knowledge gap, mark the gap resolved.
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
}
