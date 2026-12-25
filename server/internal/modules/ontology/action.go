package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ExecuteAction runs the complete Kinetic ActionType pipeline:
//  1. Typed parameter validation & defaults
//  2. Target object resolution with OSP enforcement
//  3. Safe expr-lang/expr business precondition validations (bounded AST/memory)
//  4. Dry-run Staging Diff preview
//  5. Conditional L1 HITL approval gating (`core/approvals`, exit-10 / `pending_approval` semantics)
//  6. Atomic effects execution (local mutations, links, wire_function, connector_writeback, CloudEvents)
//  7. Immutable L1 `audit_logs` recording + reversible pre-execution snapshot
func (s *Service) ExecuteAction(
	ctx context.Context,
	orgID, spaceID, spaceSlug string,
	principal extsdk.Principal,
	in ActionExecuteInput,
) (*ActionExecuteResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	compiled, err := s.getCompiledSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}
	cat, ok := compiled.Actions[in.ActionType]
	if !ok {
		return nil, fmt.Errorf("%w: actionType %q not found in namespace %q", ErrNotFound, in.ActionType, in.Namespace)
	}
	actDef := cat.Def

	actionURI := extsdk.FormatActionURI(in.Namespace, actDef.ID)
	execID := uuid.NewString()

	// 1. Validate & coerce typed parameters.
	params, err := validateAndCoerceActionParams(actDef, in.Parameters)
	if err != nil {
		return nil, err
	}

	// 2. Load target objects (enforcing OSP fail-closed) and build evaluation environment.
	// Evaluate mutate_object patches ONCE and capture them in evalEffects for reuse across stagingDiff and commit.
	targetsMap, targetMeta, err := s.resolveActionTargets(ctx, spaceID, spaceSlug, principal, compiled, actDef, params)
	if err != nil {
		return nil, err
	}
	_, evalEnv, evalEffects := buildProjectedTargetsCompiled(cat, params, targetsMap, principal)

	// 3. Evaluate AOT-compiled safe expr-lang/expr business precondition validations.
	valFailures, err := evaluateActionValidationsCompiled(cat, evalEnv)
	if err != nil {
		return nil, err
	}
	if len(valFailures) > 0 {
		s.recordActionExecutionRow(ctx, execID, orgID, spaceID, in.Namespace, actDef.ID, ActionStatusRejected, principal, params, nil, nil, nil, "", valFailures[0].Message, true)
		s.recordAudit(ctx, AuditRecordParams{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    principal.UserID,
			Action:     "ontology.action.rejected",
			TargetType: "ontology_action",
			TargetID:   actionURI,
			Detail: map[string]any{
				"execution_id":      execID,
				"validation_errors": valFailures,
			},
		})
		s.publishDomainEvent(ctx, EventOntologyActionRejected, orgID, spaceID, FormatObjectURI(spaceSlug, in.Namespace, actDef.ID, execID), map[string]any{
			"execution_id":      execID,
			"action_uri":        actionURI,
			"validation_errors": valFailures,
		})
		return &ActionExecuteResult{
			ExecutionID:      execID,
			ActionURI:        actionURI,
			Namespace:        in.Namespace,
			ActionType:       actDef.ID,
			Status:           ActionStatusRejected,
			ValidationErrors: valFailures,
			Error:            valFailures[0].Message,
		}, nil
	}

	// 4. Compute deterministic Staging Diff preview (and pre-execution snapshot), reusing evaluated patches.
	stagingDiff, snapshotBefore, err := s.computeStagingDiff(ctx, spaceSlug, in.Namespace, execID, compiled, cat, params, targetsMap, targetMeta, evalEnv, evalEffects, principal, in.DryRun)
	if err != nil {
		return nil, err
	}

	// 5. Evaluate conditional HITL approval gate using AOT-compiled condition.
	requiresApproval, approverRoles, err := evaluateHITLGateCompiled(cat, evalEnv)
	if err != nil {
		return nil, err
	}

	// Dry-run returns staging preview + approval prediction with ZERO side effects.
	if in.DryRun {
		return &ActionExecuteResult{
			ExecutionID:      execID,
			ActionURI:        actionURI,
			Namespace:        in.Namespace,
			ActionType:       actDef.ID,
			Status:           ActionStatusDryRun,
			RequiresApproval: requiresApproval,
			ApproverRoles:    approverRoles,
			StagingDiff:      stagingDiff,
		}, nil
	}

	// Route through L1 core/approvals when HITL gate triggers (unless backed by a live-verified, single-use upstream L1 approval).
	preApprovedID := strings.TrimSpace(in.PreApprovedID)
	if preApprovedID != "" {
		approvalBridge, _, _, _ := s.getGovBridges()
		verifier, ok := approvalBridge.(PreApprovalVerifier)
		if !ok || verifier == nil {
			return nil, fmt.Errorf("%w: pre-approval verifier not configured for %s", ErrForbidden, actionURI)
		}
		if decidedBy, vErr := verifier.VerifyPreApproval(ctx, PreApprovalVerifyParams{
			ApprovalID: preApprovedID,
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActionURI:  actionURI,
		}); vErr != nil || strings.TrimSpace(decidedBy) == "" {
			if vErr != nil {
				return nil, vErr
			}
			return nil, fmt.Errorf("%w: pre-approval %s missing decider", ErrForbidden, preApprovedID)
		}
	}
	if requiresApproval && preApprovedID == "" {
		approvalBridge, _, _, _ := s.getGovBridges()
		if approvalBridge == nil {
			return nil, fmt.Errorf("%w: HITL approval required for %s but approvals bridge is not configured", ErrActionFailed, actionURI)
		}
		subjectURI := FormatObjectURI(spaceSlug, in.Namespace, actDef.ID, execID)
		summaryRaw, _ := json.Marshal(map[string]any{
			"title":          fmt.Sprintf("Ontology Action: %s.%s", in.Namespace, actDef.ID),
			"namespace":      in.Namespace,
			"action_type":    actDef.ID,
			"action_uri":     actionURI,
			"execution_id":   execID,
			"subject_uri":    subjectURI,
			"risk_level":     effectiveRiskLevel(actDef),
			"approver_roles": approverRoles,
			"diff_count":     len(stagingDiff),
		})
		payloadRaw, _ := json.Marshal(map[string]any{
			"execution_id":   execID,
			"namespace":      in.Namespace,
			"action_type":    actDef.ID,
			"space_slug":     spaceSlug,
			"parameters":     params,
			"staging_diff":   stagingDiff,
			"approver_roles": approverRoles,
		})
		approvalID, _, err := approvalBridge.CreateApproval(ctx, ApprovalCreateParams{
			OrgID:          orgID,
			SpaceID:        spaceID,
			SpaceSlug:      spaceSlug,
			Kind:           ApprovalKindOntologyAction,
			ActorID:        principal.UserID,
			ContextSummary: summaryRaw,
			Payload:        payloadRaw,
		})
		if err != nil {
			return nil, fmt.Errorf("ontology: create HITL approval: %w", err)
		}

		s.recordActionExecutionRow(ctx, execID, orgID, spaceID, in.Namespace, actDef.ID, ActionStatusPendingApproval, principal, params, stagingDiff, snapshotBefore, nil, approvalID, "", false)
		s.recordAudit(ctx, AuditRecordParams{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    principal.UserID,
			Action:     "ontology.action.pending_approval",
			TargetType: "ontology_action",
			TargetID:   actionURI,
			Detail: map[string]any{
				"execution_id":   execID,
				"approval_id":    approvalID,
				"approver_roles": approverRoles,
			},
		})
		s.publishDomainEvent(ctx, EventOntologyActionPending, orgID, spaceID, subjectURI, map[string]any{
			"execution_id": execID,
			"approval_id":  approvalID,
			"action_uri":   actionURI,
		})
		return &ActionExecuteResult{
			ExecutionID:      execID,
			ActionURI:        actionURI,
			Namespace:        in.Namespace,
			ActionType:       actDef.ID,
			Status:           ActionStatusPendingApproval,
			RequiresApproval: true,
			ApprovalID:       approvalID,
			ApproverRoles:    approverRoles,
			ExitCodeHint:     10,
			StagingDiff:      stagingDiff,
		}, nil
	}

	// 6. Direct atomic commit (no HITL required, or live-verified single-use upstream L1 approval).
	if preApprovedID != "" {
		if err := s.claimPreApprovedExecutionRow(ctx, execID, orgID, spaceID, in.Namespace, actDef.ID, principal, params, stagingDiff, snapshotBefore, preApprovedID); err != nil {
			return nil, err
		}
	} else {
		s.recordActionExecutionRow(ctx, execID, orgID, spaceID, in.Namespace, actDef.ID, ActionStatusExecuting, principal, params, stagingDiff, snapshotBefore, nil, "", "", false)
	}
	return s.commitActionEffects(ctx, orgID, spaceID, spaceSlug, execID, preApprovedID, principal, compiled, cat, params, targetsMap, targetMeta, evalEnv, evalEffects, stagingDiff, snapshotBefore)
}

// --- extsdk.ApprovalHook implementation (resumes or rejects HITL-gated actions) ---

// HandlesApprovalKind reports whether this hook processes the given L1 approval kind.
func (s *Service) HandlesApprovalKind(kind string) bool {
	return strings.TrimSpace(kind) == ApprovalKindOntologyAction
}

// OnApprovalDecided is invoked automatically by Cordis ApprovalHookRegistry when a human
// approves, rejects, cancels, or expires an L1 `core/approvals` request for `ontology.action`.
func (s *Service) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if s == nil || s.pool == nil || strings.TrimSpace(evt.ApprovalID) == "" {
		return nil
	}

	// Atomically claim the pending_approval row so duplicate events can never double-commit.
	var (
		execID         string
		orgID          string
		spaceID        string
		namespace      string
		actionType     string
		principalRaw   []byte
		paramsRaw      []byte
		stagingRaw     []byte
		snapshotRaw    []byte
		targetStatus   string
	)
	if evt.Status == "approved" {
		targetStatus = ActionStatusExecuting
	} else {
		targetStatus = ActionStatusRejected
	}

	err := s.pool.QueryRow(ctx, `
		UPDATE ontology_action_executions
		SET status = $1,
		    completed_at = CASE WHEN $1 = 'rejected' THEN now() ELSE completed_at END,
		    error_message = CASE WHEN $1 = 'rejected' THEN $2 ELSE error_message END
		WHERE approval_id = $3 AND status = 'pending_approval'
		RETURNING id::text, org_id::text, space_id::text, namespace, action_type,
		          principal_json, parameters_json, staging_diff_json, snapshot_before_json
	`, targetStatus, "approval "+evt.Status, evt.ApprovalID).Scan(
		&execID, &orgID, &spaceID, &namespace, &actionType,
		&principalRaw, &paramsRaw, &stagingRaw, &snapshotRaw,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // Already processed or unknown approval.
	}
	if err != nil {
		return fmt.Errorf("ontology: claim approval execution %s: %w", evt.ApprovalID, err)
	}

	var principal extsdk.Principal
	var params map[string]any
	var stagingDiff []StagingDiffItem
	var snapshotBefore []StagingDiffItem
	_ = json.Unmarshal(principalRaw, &principal)
	_ = json.Unmarshal(paramsRaw, &params)
	_ = json.Unmarshal(stagingRaw, &stagingDiff)
	_ = json.Unmarshal(snapshotRaw, &snapshotBefore)

	if evt.Status != "approved" {
		s.recordAudit(ctx, AuditRecordParams{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    evt.ActorID,
			Action:     "ontology.action.approval_rejected",
			TargetType: "ontology_action",
			TargetID:   extsdk.FormatActionURI(namespace, actionType),
			Detail: map[string]any{
				"execution_id": execID,
				"approval_id":  evt.ApprovalID,
				"decision":     evt.Status,
			},
		})
		return nil
	}

	// Resolve spaceSlug.
	spaceSlug := "org-all"
	_, _, spaces, _ := s.getGovBridges()
	if spaces != nil {
		if sl, _, sErr := spaces.ResolveSpaceSlug(ctx, spaceID); sErr == nil && sl != "" {
			spaceSlug = sl
		}
	}

	compiled, err := s.getCompiledSchema(ctx, spaceID, namespace)
	if err != nil {
		s.markExecutionFailed(ctx, execID, err.Error())
		return err
	}
	cat, ok := compiled.Actions[actionType]
	if !ok {
		s.markExecutionFailed(ctx, execID, "actionType no longer exists")
		return fmt.Errorf("%w: actionType %q", ErrNotFound, actionType)
	}

	targetsMap, targetMeta, err := s.resolveActionTargets(ctx, spaceID, spaceSlug, principal, compiled, cat.Def, params)
	if err != nil {
		s.markExecutionFailed(ctx, execID, err.Error())
		return err
	}
	_, evalEnv, evalEffects := buildProjectedTargetsCompiled(cat, params, targetsMap, principal)

	// Re-validate business preconditions right before commit (prevents TOCTOU if target changed while pending).
	valFailures, err := evaluateActionValidationsCompiled(cat, evalEnv)
	if err != nil {
		s.markExecutionFailed(ctx, execID, err.Error())
		return err
	}
	if len(valFailures) > 0 {
		_, _ = s.pool.Exec(ctx, `
			UPDATE ontology_action_executions
			SET status = 'rejected', error_message = $1, completed_at = now()
			WHERE id = $2::uuid
		`, valFailures[0].Message, execID)
		s.recordAudit(ctx, AuditRecordParams{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    evt.ActorID,
			Action:     "ontology.action.rejected",
			TargetType: "ontology_action",
			TargetID:   extsdk.FormatActionURI(namespace, actionType),
			Detail: map[string]any{
				"execution_id":      execID,
				"approval_id":       evt.ApprovalID,
				"validation_errors": valFailures,
				"reason":            "precondition_changed_before_commit",
			},
		})
		return nil
	}

	_, err = s.commitActionEffects(ctx, orgID, spaceID, spaceSlug, execID, evt.ApprovalID, principal, compiled, cat, params, targetsMap, targetMeta, evalEnv, evalEffects, stagingDiff, snapshotBefore)
	return err
}

// RollbackActionExecution atomically claims and reverses all local effects recorded in `snapshot_before_json`
// (`create_object`, `mutate_object`, `delete_object`, `create_link`, `delete_link`) in reverse order.
// A CAS lock (`WHERE ... AND status = 'succeeded'`) prevents concurrent replay rollbacks.
func (s *Service) RollbackActionExecution(
	ctx context.Context,
	orgID, spaceID, executionID string,
	principal extsdk.Principal,
) (*ActionExecutionRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	execRec, err := s.GetActionExecution(ctx, spaceID, executionID)
	if err != nil {
		return nil, err
	}
	if execRec.Status != ActionStatusSucceeded {
		return nil, fmt.Errorf("%w: only succeeded action executions can be rolled back (got %q)", ErrConflict, execRec.Status)
	}
	compiled, err := s.getCompiledSchema(ctx, spaceID, execRec.Namespace)
	if err != nil {
		return nil, err
	}

	// Atomically claim the execution with a DB CAS lock so concurrent callers cannot double-rollback.
	tag, err := s.pool.Exec(ctx, `
		UPDATE ontology_action_executions
		SET status = 'rolled_back'
		WHERE id = $1::uuid AND space_id = $2::uuid AND status = 'succeeded'
	`, executionID, spaceID)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, fmt.Errorf("%w: action execution %q is no longer in succeeded state", ErrConflict, executionID)
	}

	spaceSlug := "org-all"
	_, _, spaces, _ := s.getGovBridges()
	if spaces != nil {
		if sl, _, sErr := spaces.ResolveSpaceSlug(ctx, spaceID); sErr == nil && sl != "" {
			spaceSlug = sl
		}
	}

	if err := s.reverseSnapshotItems(ctx, spaceID, spaceSlug, compiled, principal, execRec.SnapshotBefore, true); err != nil {
		// Restore status back to succeeded if rollback did not complete cleanly so state does not falsely claim rolled_back.
		restoreCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, _ = s.pool.Exec(restoreCtx, `
			UPDATE ontology_action_executions
			SET status = 'succeeded'
			WHERE id = $1::uuid AND space_id = $2::uuid AND status = 'rolled_back'
		`, executionID, spaceID)
		return nil, err
	}

	s.recordAudit(ctx, AuditRecordParams{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    principal.UserID,
		Action:     "ontology.action.rolled_back",
		TargetType: "ontology_action",
		TargetID:   executionID,
		Detail:     map[string]any{"namespace": execRec.Namespace, "action_type": execRec.ActionType},
	})
	return s.GetActionExecution(ctx, spaceID, executionID)
}

func sanitizeRestoreProps(props map[string]any) map[string]any {
	out := cloneMapShallow(props)
	delete(out, "_record_id")
	return out
}

func extractLinkSnapshotMeta(before map[string]any) (existed bool, hasMarker bool, meta map[string]any) {
	if before == nil {
		return false, false, nil
	}
	if rawExisted, ok := before["_existed"]; ok {
		if b, isBool := rawExisted.(bool); isBool {
			var m map[string]any
			if rawMeta, ok := before["metadata"].(map[string]any); ok {
				m = cloneMapShallow(rawMeta)
			}
			return b, true, m
		}
	}
	return true, false, cloneMapShallow(before)
}

// reverseSnapshotItems applies reverse-order Saga compensation / rollback over recorded snapshots.
// When failFast is true (explicit RollbackActionExecution), it returns on the first error;
// when failFast is false (automatic failure Saga compensation), it attempts all remaining steps and joins errors.
func (s *Service) reverseSnapshotItems(
	ctx context.Context,
	spaceID, spaceSlug string,
	compiled *CompiledOntology,
	principal extsdk.Principal,
	snapshots []StagingDiffItem,
	failFast bool,
) error {
	_, _, _, _, _ = s.getBackends()
	var errs []error
	recordErr := func(err error) bool {
		if err == nil {
			return false
		}
		errs = append(errs, err)
		return failFast
	}

	for i := len(snapshots) - 1; i >= 0; i-- {
		snap := snapshots[i]
		switch snap.Kind {
		case extsdk.EffectMutateObject, extsdk.EffectCreateObject, extsdk.EffectDeleteObject:
			if snap.ObjectType == "" || (snap.Kind != extsdk.EffectDeleteObject && snap.ObjectID == "") {
				continue
			}
			cot, ok := compiled.Objects[snap.ObjectType]
			if !ok {
				continue
			}
			if err := s.rollbackObjectSnapshot(ctx, spaceID, spaceSlug, compiled.Namespace, cot.Def, principal, snap); err != nil {
				if recordErr(fmt.Errorf("ontology: rollback %s %s/%s: %w", snap.Kind, snap.ObjectType, snap.ObjectID, err)) {
					return errs[0]
				}
			}

		case extsdk.EffectCreateLink:
			if snap.LinkType == "" || snap.FromID == "" || snap.ToID == "" {
				continue
			}
			existed, hasMarker, prevMeta := extractLinkSnapshotMeta(snap.Before)
			if hasMarker && existed {
				if _, err := s.CreateLink(ctx, spaceID, spaceSlug, compiled.Namespace, snap.LinkType, snap.FromID, snap.ToID, principal.UserID, prevMeta); err != nil {
					if recordErr(fmt.Errorf("ontology: rollback create_link restore %s %s->%s: %w", snap.LinkType, snap.FromID, snap.ToID, err)) {
						return errs[0]
					}
				}
			} else {
				if err := s.DeleteLink(ctx, spaceID, spaceSlug, compiled.Namespace, snap.LinkType, snap.FromID, snap.ToID); err != nil {
					if recordErr(fmt.Errorf("ontology: rollback create_link delete %s %s->%s: %w", snap.LinkType, snap.FromID, snap.ToID, err)) {
						return errs[0]
					}
				}
			}

		case extsdk.EffectDeleteLink:
			if snap.LinkType == "" || snap.FromID == "" || snap.ToID == "" {
				continue
			}
			existed, hasMarker, prevMeta := extractLinkSnapshotMeta(snap.Before)
			if hasMarker && !existed {
				continue
			}
			if _, err := s.CreateLink(ctx, spaceID, spaceSlug, compiled.Namespace, snap.LinkType, snap.FromID, snap.ToID, principal.UserID, prevMeta); err != nil {
				if recordErr(fmt.Errorf("ontology: rollback delete_link restore %s %s->%s: %w", snap.LinkType, snap.FromID, snap.ToID, err)) {
					return errs[0]
				}
			}
		}
	}
	return errors.Join(errs...)
}

// --- Effects Execution ---

type resolvedTargetMeta struct {
	compiledObj *CompiledObjectType
	objectType  extsdk.ObjectTypeDef
	objectID    string
	backingURI  string
	props       map[string]any
}

type evaluatedActionEffect struct {
	evaluated bool
	patch     map[string]any
	fromID    string
	toID      string
}

func (s *Service) commitActionEffects(
	ctx context.Context,
	orgID, spaceID, spaceSlug, execID, approvalID string,
	principal extsdk.Principal,
	compiled *CompiledOntology,
	cat *CompiledActionType,
	params map[string]any,
	targetsMap map[string]map[string]any,
	targetMeta map[string]resolvedTargetMeta,
	evalEnv map[string]any,
	evalEffects []evaluatedActionEffect,
	stagingDiff []StagingDiffItem,
	snapshotBefore []StagingDiffItem,
) (*ActionExecuteResult, error) {
	actDef := cat.Def
	_, _, extProj, _, wireExec := s.getBackends()
	outcomes := make([]EffectOutcome, 0, len(actDef.Effects))
	committedSnapshots := make([]StagingDiffItem, 0, len(actDef.Effects))
	actionURI := extsdk.FormatActionURI(compiled.Namespace, actDef.ID)
	pspPlans := make(map[string]*compiledPSPPlan)
	getPSPPlan := func(cot *CompiledObjectType) *compiledPSPPlan {
		if cot == nil {
			return nil
		}
		if p, ok := pspPlans[cot.Def.ID]; ok {
			return p
		}
		plan := compilePSPPlan(cot, principal)
		pspPlans[cot.Def.ID] = &plan
		return &plan
	}

	failWithSaga := func(cause error) (*ActionExecuteResult, error) {
		var compErr error
		if len(committedSnapshots) > 0 {
			compCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			compErr = s.reverseSnapshotItems(compCtx, spaceID, spaceSlug, compiled, principal, committedSnapshots, false)
			cancel()
		}
		errMsg := cause.Error()
		if compErr != nil {
			errMsg = fmt.Sprintf("%s (saga compensation error: %v)", errMsg, compErr)
		}
		s.markExecutionFailed(ctx, execID, errMsg)
		if len(committedSnapshots) > 0 {
			auditAction := "ontology.action.saga_compensated"
			detail := map[string]any{
				"execution_id":      execID,
				"compensated_steps": len(committedSnapshots),
				"cause":             cause.Error(),
			}
			if compErr != nil {
				auditAction = "ontology.action.saga_compensation_failed"
				detail["compensation_error"] = compErr.Error()
			}
			auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			s.recordAudit(auditCtx, AuditRecordParams{
				OrgID:      orgID,
				SpaceID:    spaceID,
				ActorType:  "user",
				ActorID:    principal.UserID,
				Action:     auditAction,
				TargetType: "ontology_action",
				TargetID:   actionURI,
				Detail:     detail,
			})
			cancel()
		}
		if compErr != nil {
			return nil, fmt.Errorf("%w (saga compensation failed: %v)", cause, compErr)
		}
		return nil, cause
	}

	for idx, eff := range actDef.Effects {
		ce := cat.Effects[idx]
		switch eff.Kind {
		case extsdk.EffectMutateObject:
			tm, ok := targetMeta[eff.Target]
			if !ok {
				return failWithSaga(fmt.Errorf("%w: missing resolved target %q", ErrActionFailed, eff.Target))
			}
			var patch map[string]any
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				patch = evalEffects[idx].patch
			} else {
				patch = evalCompiledPatchMap(ce.Patch, evalEnv)
			}
			before := make(map[string]any, len(patch))
			for k := range patch {
				before[k] = tm.props[k]
			}
			objID, err := s.mutateObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, tm.objectType, principal, tm.objectID, patch)
			if err != nil {
				return failWithSaga(err)
			}
			// Keep in-memory target props fresh so subsequent effects on the same target record accurate prior values.
			for k, v := range patch {
				tm.props[k] = v
			}
			targetMeta[eff.Target] = tm
			objURI := FormatObjectURI(spaceSlug, compiled.Namespace, tm.objectType.ID, objID)
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   objID,
				ObjectURI:  objURI,
				Before:     before,
			})
			maskedOut, _ := getPSPPlan(tm.compiledObj).Apply(patch, false)
			outcomes = append(outcomes, EffectOutcome{
				Index:     idx,
				Kind:      eff.Kind,
				Status:    "succeeded",
				ObjectURI: objURI,
				Output:    maskedOut,
			})

		case extsdk.EffectCreateObject:
			cot, ok := compiled.Objects[eff.ObjectType]
			if !ok {
				return failWithSaga(fmt.Errorf("%w: create_object references undeclared objectType %q", ErrNotFound, eff.ObjectType))
			}
			objDef := cot.Def
			var patch map[string]any
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				patch = evalEffects[idx].patch
			} else {
				patch = evalCompiledPatchMap(ce.Patch, evalEnv)
			}
			newID, err := s.createObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, objDef, principal, "", patch)
			if err != nil {
				return failWithSaga(err)
			}
			objURI := FormatObjectURI(spaceSlug, compiled.Namespace, objDef.ID, newID)
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: objDef.ID,
				ObjectID:   newID,
				ObjectURI:  objURI,
			})
			maskedOut, _ := getPSPPlan(cot).Apply(patch, false)
			outcomes = append(outcomes, EffectOutcome{
				Index:     idx,
				Kind:      eff.Kind,
				Status:    "succeeded",
				ObjectURI: objURI,
				Output:    maskedOut,
			})

		case extsdk.EffectDeleteObject:
			tm, ok := targetMeta[eff.Target]
			if !ok {
				return failWithSaga(fmt.Errorf("%w: delete_object missing resolved target %q", ErrActionFailed, eff.Target))
			}
			beforeDelete := sanitizeRestoreProps(tm.props)
			if err := s.deleteObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, tm.objectType, principal, tm.objectID); err != nil {
				return failWithSaga(err)
			}
			objURI := FormatObjectURI(spaceSlug, compiled.Namespace, tm.objectType.ID, tm.objectID)
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   tm.objectID,
				ObjectURI:  objURI,
				Before:     beforeDelete,
			})
			outcomes = append(outcomes, EffectOutcome{
				Index:     idx,
				Kind:      eff.Kind,
				Status:    "succeeded",
				ObjectURI: objURI,
			})

		case extsdk.EffectCreateLink:
			var fromID, toID string
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				fromID = evalEffects[idx].fromID
				toID = evalEffects[idx].toID
			} else {
				fromID = evalCompiledStringOrExpr(ce.FromExpr, eff.From, evalEnv)
				toID = evalCompiledStringOrExpr(ce.ToExpr, eff.To, evalEnv)
			}
			existingLink, err := s.getLinkByEndpoints(ctx, spaceID, compiled.Namespace, eff.LinkType, fromID, toID)
			if err != nil {
				return failWithSaga(err)
			}
			link, err := s.CreateLink(ctx, spaceID, spaceSlug, compiled.Namespace, eff.LinkType, fromID, toID, principal.UserID, nil)
			if err != nil {
				return failWithSaga(err)
			}
			var beforeLink map[string]any
			if existingLink != nil {
				beforeLink = map[string]any{
					"_existed": true,
					"metadata": cloneMapShallow(existingLink.Metadata),
				}
			}
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:    idx,
				Kind:     eff.Kind,
				LinkType: eff.LinkType,
				FromID:   fromID,
				ToID:     toID,
				Before:   beforeLink,
			})
			outcomes = append(outcomes, EffectOutcome{
				Index:  idx,
				Kind:   eff.Kind,
				Status: "succeeded",
				Output: map[string]any{"link_id": link.ID, "from": fromID, "to": toID},
			})

		case extsdk.EffectDeleteLink:
			var fromID, toID string
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				fromID = evalEffects[idx].fromID
				toID = evalEffects[idx].toID
			} else {
				fromID = evalCompiledStringOrExpr(ce.FromExpr, eff.From, evalEnv)
				toID = evalCompiledStringOrExpr(ce.ToExpr, eff.To, evalEnv)
			}
			existingLink, err := s.getLinkByEndpoints(ctx, spaceID, compiled.Namespace, eff.LinkType, fromID, toID)
			if err != nil {
				return failWithSaga(err)
			}
			if err := s.DeleteLink(ctx, spaceID, spaceSlug, compiled.Namespace, eff.LinkType, fromID, toID); err != nil {
				return failWithSaga(err)
			}
			beforeLink := map[string]any{"_existed": false}
			if existingLink != nil {
				beforeLink = map[string]any{
					"_existed": true,
					"metadata": cloneMapShallow(existingLink.Metadata),
				}
			}
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:    idx,
				Kind:     eff.Kind,
				LinkType: eff.LinkType,
				FromID:   fromID,
				ToID:     toID,
				Before:   beforeLink,
			})
			outcomes = append(outcomes, EffectOutcome{
				Index:  idx,
				Kind:   eff.Kind,
				Status: "succeeded",
				Output: map[string]any{"from": fromID, "to": toID},
			})

		case extsdk.EffectConnectorWriteback:
			var payload map[string]any
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				payload = evalEffects[idx].patch
			} else {
				payload = evalCompiledPatchMap(ce.Payload, evalEnv)
			}
			wbReq := extsdk.WritebackRequest{
				RequestID:   fmt.Sprintf("%s:%d", execID, idx),
				ConnectorID: eff.Connector,
				SpaceSlug:   spaceSlug,
				Operation:   eff.Operation,
				ApprovalID:  approvalID,
				ActionID:    compiled.Namespace + "." + actDef.ID,
				ActorID:     principal.UserID,
				Payload:     payload,
			}
			outcome, err := s.dispatchWriteback(ctx, orgID, spaceID, principal, wbReq, extProj, wireExec)
			if err != nil {
				return failWithSaga(err)
			}
			outcome.Index = idx
			outcomes = append(outcomes, outcome)

		case extsdk.EffectWireFunction:
			if wireExec == nil {
				return failWithSaga(fmt.Errorf("%w: wire_function %s.%s requires wire action executor", ErrBackingUnavailable, eff.PluginSlug, eff.FunctionName))
			}
			wReq := extsdk.ActionExecuteRequest{
				ExecutionID:  execID,
				Namespace:    compiled.Namespace,
				ActionType:   actDef.ID,
				FunctionName: eff.FunctionName,
				SpaceSlug:    spaceSlug,
				Principal:    principal,
				Parameters:   params,
				Targets:      targetsMap,
				ApprovalID:   approvalID,
				DryRun:       false,
			}
			wResp, err := wireExec.ExecuteAction(ctx, eff.PluginSlug, wReq)
			if err != nil {
				return failWithSaga(fmt.Errorf("ontology: wire action %s/%s: %w", eff.PluginSlug, eff.FunctionName, err))
			}
			if wResp != nil && (wResp.Status == "failed" || wResp.Status == "rejected") {
				msg := wResp.Error
				if msg == "" {
					msg = "wire function returned status " + wResp.Status
				}
				return failWithSaga(fmt.Errorf("%w: %s", ErrActionFailed, msg))
			}
			// Apply mutations, writebacks, and events returned by the Function-Backed Action
			// with strict schema validation, OSP row authorization, Saga snapshots, and anti-spoofing overrides.
			if wResp != nil {
				for _, m := range wResp.Mutations {
					cot, ok := compiled.Objects[m.ObjectType]
					if !ok {
						return failWithSaga(fmt.Errorf("%w: wire_function returned undeclared objectType %q", ErrPolicyViolation, m.ObjectType))
					}
					objDef := cot.Def
					if objDef.Backing.Kind != extsdk.BackingKindNativeTable && objDef.Backing.Kind != extsdk.BackingKindWireProvider {
						return failWithSaga(fmt.Errorf("%w: wire_function mutation requires native_table or wire_provider for %q", ErrBackingUnavailable, m.ObjectType))
					}
					// Validate every patch key against O(1) compiled ObjectType property map.
					for k := range m.Patch {
						if _, exists := cot.PropsByKey[k]; !exists {
							return failWithSaga(fmt.Errorf("%w: wire_function patch references unknown property %q on %q", ErrPolicyViolation, k, m.ObjectType))
						}
					}
					// Enforce OSP on targeted existing objects before mutate/delete and capture pre-mutation snapshot!
					var existingRow *authorizedRow
					if m.Kind == extsdk.EffectMutateObject || m.Kind == extsdk.EffectDeleteObject {
						var ospErr error
						existingRow, ospErr = s.fetchSingleAuthorizedRowCompiled(ctx, spaceID, spaceSlug, principal, compiled.Namespace, cot, m.ObjectID)
						if ospErr != nil {
							return failWithSaga(ospErr)
						}
					}
					switch m.Kind {
					case extsdk.EffectMutateObject:
						before := make(map[string]any, len(m.Patch))
						if existingRow != nil {
							for k := range m.Patch {
								before[k] = existingRow.props[k]
							}
						}
						objID, mErr := s.mutateObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, objDef, principal, m.ObjectID, m.Patch)
						if mErr != nil {
							return failWithSaga(mErr)
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectMutateObject,
							ObjectType: objDef.ID,
							ObjectID:   objID,
							ObjectURI:  FormatObjectURI(spaceSlug, compiled.Namespace, objDef.ID, objID),
							Before:     before,
						})
					case extsdk.EffectCreateObject:
						newID, mErr := s.createObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, objDef, principal, m.ObjectID, m.Patch)
						if mErr != nil {
							return failWithSaga(mErr)
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectCreateObject,
							ObjectType: objDef.ID,
							ObjectID:   newID,
							ObjectURI:  FormatObjectURI(spaceSlug, compiled.Namespace, objDef.ID, newID),
						})
					case extsdk.EffectDeleteObject:
						var beforeDel map[string]any
						if existingRow != nil {
							beforeDel = sanitizeRestoreProps(existingRow.props)
						}
						if mErr := s.deleteObjectBacking(ctx, spaceID, spaceSlug, compiled.Namespace, execID, approvalID, idx, objDef, principal, m.ObjectID); mErr != nil {
							return failWithSaga(mErr)
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectDeleteObject,
							ObjectType: objDef.ID,
							ObjectID:   m.ObjectID,
							ObjectURI:  FormatObjectURI(spaceSlug, compiled.Namespace, objDef.ID, m.ObjectID),
							Before:     beforeDel,
						})
					}
				}
				for wbIdx, wb := range wResp.Writebacks {
					if wb.RequestID == "" {
						wb.RequestID = fmt.Sprintf("%s:%d:wb:%d", execID, idx, wbIdx)
					}
					// Unconditionally override security-critical fields so a sidecar cannot spoof approval/actor/space.
					wb.SpaceSlug = spaceSlug
					wb.ApprovalID = approvalID
					wb.ActorID = principal.UserID
					wb.ActionID = compiled.Namespace + "." + actDef.ID
					if _, wbErr := s.dispatchWriteback(ctx, orgID, spaceID, principal, wb, extProj, wireExec); wbErr != nil {
						return failWithSaga(wbErr)
					}
				}
				for _, em := range wResp.Events {
					subj := em.Subject
					if subj == "" {
						subj = FormatObjectURI(spaceSlug, compiled.Namespace, actDef.ID, execID)
					}
					s.publishDomainEvent(ctx, em.Type, orgID, spaceID, subj, em.Data)
				}
			}
			var outMap map[string]any
			if wResp != nil {
				outMap = wResp.Output
			}
			outcomes = append(outcomes, EffectOutcome{
				Index:  idx,
				Kind:   eff.Kind,
				Status: "succeeded",
				Output: outMap,
			})

		case extsdk.EffectEmitEvent:
			var payload map[string]any
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				// Clone so injecting execution metadata never mutates stagingDiff.
				payload = cloneMapShallow(evalEffects[idx].patch)
			} else {
				payload = evalCompiledPatchMap(ce.Payload, evalEnv)
			}
			payload["execution_id"] = execID
			payload["action_uri"] = actionURI
			if approvalID != "" {
				payload["approval_id"] = approvalID
			}
			subj := FormatObjectURI(spaceSlug, compiled.Namespace, actDef.ID, execID)
			s.publishDomainEvent(ctx, eff.Type, orgID, spaceID, subj, payload)
			outcomes = append(outcomes, EffectOutcome{
				Index:   idx,
				Kind:    eff.Kind,
				Status:  "succeeded",
				EventID: execID,
				Output:  payload,
			})
		}
	}

	// Mark execution succeeded with full authoritative reversible snapshot and outcomes.
	if len(committedSnapshots) == 0 && len(snapshotBefore) > 0 {
		committedSnapshots = snapshotBefore
	}
	effectsJSON, _ := json.Marshal(outcomes)
	snapJSON, _ := json.Marshal(committedSnapshots)
	_, _ = s.pool.Exec(ctx, `
		UPDATE ontology_action_executions
		SET status = 'succeeded',
		    snapshot_before_json = $1::jsonb,
		    effects_result_json = $2::jsonb,
		    completed_at = now()
		WHERE id = $3::uuid
	`, string(snapJSON), string(effectsJSON), execID)

	subj := FormatObjectURI(spaceSlug, compiled.Namespace, actDef.ID, execID)
	s.publishDomainEvent(ctx, EventOntologyActionExecuted, orgID, spaceID, subj, map[string]any{
		"execution_id": execID,
		"action_uri":   actionURI,
		"approval_id":  approvalID,
		"effects":      len(outcomes),
	})
	s.recordAudit(ctx, AuditRecordParams{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    principal.UserID,
		Action:     "ontology.action.succeeded",
		TargetType: "ontology_action",
		TargetID:   actionURI,
		Detail: map[string]any{
			"execution_id": execID,
			"approval_id":  approvalID,
			"effects":      outcomes,
		},
	})

	return &ActionExecuteResult{
		ExecutionID:   execID,
		ActionURI:     actionURI,
		Namespace:     compiled.Namespace,
		ActionType:    actDef.ID,
		Status:        ActionStatusSucceeded,
		ApprovalID:    approvalID,
		StagingDiff:   stagingDiff,
		EffectsResult: outcomes,
	}, nil
}

func (s *Service) dispatchWriteback(
	ctx context.Context,
	orgID, spaceID string,
	principal extsdk.Principal,
	req extsdk.WritebackRequest,
	extProj ExternalProjectionBackend,
	wireExec WireActionExecutor,
) (EffectOutcome, error) {
	if extProj != nil {
		wbCtx := WithWritebackTenant(ctx, orgID, spaceID)
		resp, err := extProj.EnqueueWriteback(wbCtx, req)
		if err != nil {
			return EffectOutcome{}, err
		}
		ref := ""
		status := string(extsdk.WritebackStatusPending)
		if resp != nil {
			ref = resp.ExternalRef
			if resp.Status != "" {
				status = string(resp.Status)
			}
		}
		return EffectOutcome{
			Kind:        extsdk.EffectConnectorWriteback,
			Status:      status,
			ExternalRef: ref,
			Output:      map[string]any{"request_id": req.RequestID, "connector": req.ConnectorID, "operation": req.Operation},
		}, nil
	}
	if wireExec != nil {
		resp, err := wireExec.ExecuteConnectorWriteback(ctx, req.ConnectorID, principal, req)
		if err != nil {
			// Only fall back to async EventBus outbox if no live wire peer is connected;
			// propagate real writeback execution failures to the caller!
			if !errors.Is(err, ErrBackingUnavailable) && !strings.Contains(strings.ToLower(err.Error()), "offline") {
				return EffectOutcome{}, fmt.Errorf("ontology: wire writeback %s.%s: %w", req.ConnectorID, req.Operation, err)
			}
		} else if resp != nil {
			return EffectOutcome{
				Kind:        extsdk.EffectConnectorWriteback,
				Status:      string(resp.Status),
				ExternalRef: resp.ExternalRef,
				Output:      resp.Result,
			}, nil
		}
	}
	// CloudEvent outbox trigger fallback when connectors module is decoupled via EventBus.
	s.publishDomainEvent(ctx, EventConnectorWritebackReq, orgID, spaceID, FormatObjectURI(req.SpaceSlug, "connectors", "writeback", req.RequestID), map[string]any{
		"request_id":   req.RequestID,
		"connector_id": req.ConnectorID,
		"space_slug":   req.SpaceSlug,
		"operation":    req.Operation,
		"approval_id":  req.ApprovalID,
		"action_id":    req.ActionID,
		"actor_id":     req.ActorID,
		"payload":      req.Payload,
	})
	return EffectOutcome{
		Kind:    extsdk.EffectConnectorWriteback,
		Status:  string(extsdk.WritebackStatusPending),
		Message: "dispatched via connector.writeback event",
		Output:  map[string]any{"request_id": req.RequestID, "connector": req.ConnectorID, "operation": req.Operation},
	}, nil
}

// --- Parameter Validation, Target Resolution, Sandbox Expressions & Staging Diff ---

func validateAndCoerceActionParams(actDef extsdk.ActionTypeDef, raw map[string]any) (map[string]any, error) {
	out := make(map[string]any, len(actDef.Parameters))
	for _, p := range actDef.Parameters {
		val, exists := raw[p.Name]
		if !exists || val == nil {
			if p.Default != nil {
				val = p.Default
				exists = true
			} else if p.Required {
				return nil, fmt.Errorf("%w: missing required parameter %q", ErrInvalidInput, p.Name)
			} else {
				continue
			}
		}
		coerced, err := coerceActionParamValue(p, val)
		if err != nil {
			return nil, fmt.Errorf("%w: parameter %q: %v", ErrInvalidInput, p.Name, err)
		}
		out[p.Name] = coerced
	}
	return out, nil
}

func coerceActionParamValue(p extsdk.ActionParamDef, val any) (any, error) {
	switch p.Type {
	case extsdk.ActionParamText, extsdk.ActionParamDate, extsdk.ActionParamDateTime:
		s, ok := val.(string)
		if !ok {
			return nil, fmt.Errorf("expected string, got %T", val)
		}
		return s, nil
	case extsdk.ActionParamObjectRef:
		s, ok := val.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return nil, fmt.Errorf("expected non-empty object_ref string")
		}
		return strings.TrimSpace(s), nil
	case extsdk.ActionParamURI:
		s, ok := val.(string)
		if !ok {
			return nil, fmt.Errorf("expected URI string")
		}
		if _, err := extsdk.ParseURI(s); err != nil {
			return nil, err
		}
		return s, nil
	case extsdk.ActionParamNumber, extsdk.ActionParamCurrency, extsdk.ActionParamPercent:
		f, ok := toFloat64(val)
		if !ok {
			return nil, fmt.Errorf("expected number, got %T", val)
		}
		return f, nil
	case extsdk.ActionParamInteger:
		f, ok := toFloat64(val)
		if !ok || math.Trunc(f) != f {
			return nil, fmt.Errorf("expected integer, got %v", val)
		}
		return int64(f), nil
	case extsdk.ActionParamBoolean:
		b, ok := val.(bool)
		if !ok {
			return nil, fmt.Errorf("expected boolean, got %T", val)
		}
		return b, nil
	case extsdk.ActionParamStringList:
		list := toStringSlice(val)
		if list == nil {
			return nil, fmt.Errorf("expected string list, got %T", val)
		}
		return list, nil
	case extsdk.ActionParamJSON:
		return val, nil
	default:
		return val, nil
	}
}

func (s *Service) resolveActionTargets(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	compiled *CompiledOntology,
	actDef extsdk.ActionTypeDef,
	params map[string]any,
) (map[string]map[string]any, map[string]resolvedTargetMeta, error) {
	targets := make(map[string]map[string]any)
	meta := make(map[string]resolvedTargetMeta)
	for _, p := range actDef.Parameters {
		if p.Type != extsdk.ActionParamObjectRef {
			continue
		}
		rawID, ok := params[p.Name].(string)
		if !ok || rawID == "" {
			continue
		}
		cot, ok := compiled.Objects[p.ObjectType]
		if !ok {
			return nil, nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, p.ObjectType)
		}
		row, err := s.fetchSingleAuthorizedRowCompiled(ctx, spaceID, spaceSlug, principal, compiled.Namespace, cot, rawID)
		if err != nil {
			return nil, nil, err
		}
		// row.props is freshly allocated by normalizeObjectPropertiesCompiled; clone once so targets stays immutable while meta.props tracks live mutations.
		targets[p.Name] = row.props
		meta[p.Name] = resolvedTargetMeta{
			compiledObj: cot,
			objectType:  cot.Def,
			objectID:    row.id,
			backingURI:  row.backingURI,
			props:       cloneMapShallow(row.props),
		}
	}
	return targets, meta, nil
}

func (s *Service) computeStagingDiff(
	ctx context.Context,
	spaceSlug, namespace, execID string,
	compiled *CompiledOntology,
	cat *CompiledActionType,
	params map[string]any,
	targetsMap map[string]map[string]any,
	targetMeta map[string]resolvedTargetMeta,
	evalEnv map[string]any,
	evalEffects []evaluatedActionEffect,
	principal extsdk.Principal,
	dryRun bool,
) ([]StagingDiffItem, []StagingDiffItem, error) {
	actDef := cat.Def
	_, _, _, _, wireExec := s.getBackends()
	diffs := make([]StagingDiffItem, 0, len(actDef.Effects))
	snapshots := make([]StagingDiffItem, 0)
	pspPlans := make(map[string]*compiledPSPPlan)
	getPSPPlan := func(cot *CompiledObjectType) *compiledPSPPlan {
		if cot == nil {
			return nil
		}
		if p, ok := pspPlans[cot.Def.ID]; ok {
			return p
		}
		plan := compilePSPPlan(cot, principal)
		pspPlans[cot.Def.ID] = &plan
		return &plan
	}

	for idx, eff := range actDef.Effects {
		ce := cat.Effects[idx]
		switch eff.Kind {
		case extsdk.EffectMutateObject:
			tm := targetMeta[eff.Target]
			var patch map[string]any
			if idx < len(evalEffects) && evalEffects[idx].evaluated {
				patch = evalEffects[idx].patch
			} else {
				patch = evalCompiledPatchMap(ce.Patch, evalEnv)
				if idx < len(evalEffects) {
					evalEffects[idx] = evaluatedActionEffect{evaluated: true, patch: patch}
				}
			}
			before := make(map[string]any, len(patch))
			after := cloneMapShallow(tm.props)
			for k, v := range patch {
				before[k] = tm.props[k]
				after[k] = v
			}
			// Mask PSP-protected keys in the user-visible staging diff while keeping raw snapshot for rollback!
			plan := getPSPPlan(tm.compiledObj)
			beforeMasked, _ := plan.Apply(before, false)
			afterMasked, _ := plan.Apply(after, true)
			patchMasked, _ := plan.Apply(patch, false)
			uri := FormatObjectURI(spaceSlug, namespace, tm.objectType.ID, tm.objectID)
			diffs = append(diffs, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   tm.objectID,
				ObjectURI:  uri,
				Before:     beforeMasked,
				After:      afterMasked,
				Patch:      patchMasked,
			})
			snapshots = append(snapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   tm.objectID,
				ObjectURI:  uri,
				Before:     before,
			})

		case extsdk.EffectCreateObject:
			patch := evalCompiledPatchMap(ce.Patch, evalEnv)
			if idx < len(evalEffects) {
				evalEffects[idx] = evaluatedActionEffect{evaluated: true, patch: patch}
			}
			masked := patch
			if cot, ok := compiled.Objects[eff.ObjectType]; ok {
				masked, _ = getPSPPlan(cot).Apply(patch, false)
			}
			diffs = append(diffs, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: eff.ObjectType,
				After:      masked,
				Patch:      masked,
			})

		case extsdk.EffectDeleteObject:
			tm := targetMeta[eff.Target]
			beforeMasked, _ := getPSPPlan(tm.compiledObj).Apply(tm.props, false)
			diffs = append(diffs, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   tm.objectID,
				ObjectURI:  FormatObjectURI(spaceSlug, namespace, tm.objectType.ID, tm.objectID),
				Before:     beforeMasked,
			})

		case extsdk.EffectCreateLink, extsdk.EffectDeleteLink:
			fromID := evalCompiledStringOrExpr(ce.FromExpr, eff.From, evalEnv)
			toID := evalCompiledStringOrExpr(ce.ToExpr, eff.To, evalEnv)
			if idx < len(evalEffects) {
				evalEffects[idx] = evaluatedActionEffect{evaluated: true, fromID: fromID, toID: toID}
			}
			diffs = append(diffs, StagingDiffItem{
				Index:    idx,
				Kind:     eff.Kind,
				LinkType: eff.LinkType,
				FromID:   fromID,
				ToID:     toID,
			})

		case extsdk.EffectConnectorWriteback:
			payload := evalCompiledPatchMap(ce.Payload, evalEnv)
			if idx < len(evalEffects) {
				evalEffects[idx] = evaluatedActionEffect{evaluated: true, patch: payload}
			}
			diffs = append(diffs, StagingDiffItem{
				Index:     idx,
				Kind:      eff.Kind,
				Connector: eff.Connector,
				Operation: eff.Operation,
				Patch:     payload,
			})

		case extsdk.EffectEmitEvent:
			payload := evalCompiledPatchMap(ce.Payload, evalEnv)
			if idx < len(evalEffects) {
				evalEffects[idx] = evaluatedActionEffect{evaluated: true, patch: payload}
			}
			diffs = append(diffs, StagingDiffItem{
				Index:     idx,
				Kind:      eff.Kind,
				EventType: eff.Type,
				Patch:     payload,
			})

		case extsdk.EffectWireFunction:
			item := StagingDiffItem{
				Index:        idx,
				Kind:         eff.Kind,
				PluginSlug:   eff.PluginSlug,
				FunctionName: eff.FunctionName,
			}
			if dryRun && wireExec != nil {
				if resp, err := wireExec.ExecuteAction(ctx, eff.PluginSlug, extsdk.ActionExecuteRequest{
					ExecutionID:  execID,
					Namespace:    namespace,
					ActionType:   actDef.ID,
					FunctionName: eff.FunctionName,
					SpaceSlug:    spaceSlug,
					Principal:    principal,
					Parameters:   params,
					Targets:      targetsMap,
					DryRun:       true,
				}); err == nil && resp != nil {
					item.Patch = resp.Output
				}
			}
			diffs = append(diffs, item)
		}
	}
	return diffs, snapshots, nil
}

// evalPatchMap evaluates patch values: string expressions starting with `params.`, `target.`,
// `projected.`, or `principal.` (or wrapped in `${...}`) are evaluated in the safe action sandbox;
// all other values are preserved as literals.
func evalPatchMap(patch map[string]any, env map[string]any) map[string]any {
	out := make(map[string]any, len(patch))
	for k, v := range patch {
		out[k] = evalPatchValue(v, env)
	}
	return out
}

func evalPatchValue(v any, env map[string]any) any {
	switch tv := v.(type) {
	case string:
		trimmed := strings.TrimSpace(tv)
		exprText := ""
		if strings.HasPrefix(trimmed, "${") && strings.HasSuffix(trimmed, "}") && len(trimmed) > 3 {
			exprText = strings.TrimSpace(trimmed[2 : len(trimmed)-1])
		} else if strings.HasPrefix(trimmed, "params.") ||
			strings.HasPrefix(trimmed, "target.") ||
			strings.HasPrefix(trimmed, "projected.") ||
			strings.HasPrefix(trimmed, "principal.") {
			exprText = trimmed
		}
		if exprText != "" {
			if res, err := evalActionExpr(exprText, env); err == nil {
				return res
			}
		}
		return tv
	case map[string]any:
		return evalPatchMap(tv, env)
	default:
		return v
	}
}

func evalStringOrExpr(raw string, env map[string]any) string {
	val := evalPatchValue(raw, env)
	if val == nil {
		return ""
	}
	return fmt.Sprint(val)
}

func effectiveRiskLevel(actDef extsdk.ActionTypeDef) extsdk.RiskLevel {
	if actDef.RiskLevel != "" {
		return actDef.RiskLevel
	}
	return extsdk.RiskL2
}

func (s *Service) recordActionExecutionRow(
	ctx context.Context,
	execID, orgID, spaceID, namespace, actionType, status string,
	principal extsdk.Principal,
	params map[string]any,
	stagingDiff, snapshotBefore []StagingDiffItem,
	effectsResult []EffectOutcome,
	approvalID, errMsg string,
	completed bool,
) {
	if s == nil || s.pool == nil {
		return
	}
	pJSON, _ := json.Marshal(principal)
	paramsJSON, _ := json.Marshal(params)
	if stagingDiff == nil {
		stagingDiff = []StagingDiffItem{}
	}
	if snapshotBefore == nil {
		snapshotBefore = []StagingDiffItem{}
	}
	if effectsResult == nil {
		effectsResult = []EffectOutcome{}
	}
	stagingJSON, _ := json.Marshal(stagingDiff)
	snapJSON, _ := json.Marshal(snapshotBefore)
	effectsJSON, _ := json.Marshal(effectsResult)

	var completedAt *time.Time
	if completed {
		now := time.Now().UTC()
		completedAt = &now
	}
	_, _ = s.pool.Exec(ctx, `
		INSERT INTO ontology_action_executions (
			id, org_id, space_id, namespace, action_type, status,
			actor_id, actor_role, principal_json, parameters_json,
			staging_diff_json, snapshot_before_json, effects_result_json,
			approval_id, error_message, completed_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, $9::jsonb, $10::jsonb,
			$11::jsonb, $12::jsonb, $13::jsonb,
			$14, $15, $16
		)
	`, execID, orgID, spaceID, namespace, actionType, status,
		principal.UserID, principal.Role, string(pJSON), string(paramsJSON),
		string(stagingJSON), string(snapJSON), string(effectsJSON),
		approvalID, errMsg, completedAt)
}

func (s *Service) markExecutionFailed(ctx context.Context, execID, msg string) {
	if s == nil || s.pool == nil {
		return
	}
	failCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = s.pool.Exec(failCtx, `
		UPDATE ontology_action_executions
		SET status = 'failed', error_message = $1, completed_at = now()
		WHERE id = $2::uuid
	`, msg, execID)
}
