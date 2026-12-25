package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"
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
	rec, err := s.GetSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}
	actDef, ok := findActionType(&rec.Effective, in.ActionType)
	if !ok {
		return nil, fmt.Errorf("%w: actionType %q not found in namespace %q", ErrNotFound, in.ActionType, in.Namespace)
	}

	actionURI := extsdk.FormatActionURI(in.Namespace, actDef.ID)
	execID := uuid.NewString()

	// 1. Validate & coerce typed parameters.
	params, err := validateAndCoerceActionParams(actDef, in.Parameters)
	if err != nil {
		return nil, err
	}

	// 2. Load target objects (enforcing OSP fail-closed) and build evaluation environment.
	targetsMap, targetMeta, err := s.resolveActionTargets(ctx, spaceID, spaceSlug, principal, &rec.Effective, actDef, params)
	if err != nil {
		return nil, err
	}
	projectedMap := buildProjectedTargets(actDef, params, targetsMap, principal)
	evalEnv := buildActionEvalEnv(params, targetsMap, projectedMap, principal)

	// 3. Evaluate safe expr-lang/expr business precondition validations.
	valFailures, err := evaluateActionValidations(actDef, evalEnv)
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

	// 4. Compute deterministic Staging Diff preview (and pre-execution snapshot).
	stagingDiff, snapshotBefore, err := s.computeStagingDiff(ctx, spaceSlug, in.Namespace, execID, &rec.Effective, actDef, params, targetsMap, targetMeta, evalEnv, principal, in.DryRun)
	if err != nil {
		return nil, err
	}

	// 5. Evaluate conditional HITL approval gate.
	requiresApproval, approverRoles, err := evaluateHITLGate(actDef, evalEnv)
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

	// Route through L1 core/approvals when HITL gate triggers.
	if requiresApproval {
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

	// 6. Direct atomic commit (no HITL required).
	s.recordActionExecutionRow(ctx, execID, orgID, spaceID, in.Namespace, actDef.ID, ActionStatusExecuting, principal, params, stagingDiff, snapshotBefore, nil, "", "", false)
	return s.commitActionEffects(ctx, orgID, spaceID, spaceSlug, execID, "", principal, &rec.Effective, actDef, params, targetsMap, targetMeta, evalEnv, stagingDiff, snapshotBefore)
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

	rec, err := s.GetSchema(ctx, spaceID, namespace)
	if err != nil {
		s.markExecutionFailed(ctx, execID, err.Error())
		return err
	}
	actDef, ok := findActionType(&rec.Effective, actionType)
	if !ok {
		s.markExecutionFailed(ctx, execID, "actionType no longer exists")
		return fmt.Errorf("%w: actionType %q", ErrNotFound, actionType)
	}

	targetsMap, targetMeta, err := s.resolveActionTargets(ctx, spaceID, spaceSlug, principal, &rec.Effective, actDef, params)
	if err != nil {
		s.markExecutionFailed(ctx, execID, err.Error())
		return err
	}
	projectedMap := buildProjectedTargets(actDef, params, targetsMap, principal)
	evalEnv := buildActionEvalEnv(params, targetsMap, projectedMap, principal)

	// Re-validate business preconditions right before commit (prevents TOCTOU if target changed while pending).
	valFailures, err := evaluateActionValidations(actDef, evalEnv)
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

	_, err = s.commitActionEffects(ctx, orgID, spaceID, spaceSlug, execID, evt.ApprovalID, principal, &rec.Effective, actDef, params, targetsMap, targetMeta, evalEnv, stagingDiff, snapshotBefore)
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
	schemaRec, err := s.GetSchema(ctx, spaceID, execRec.Namespace)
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

	if err := s.reverseSnapshotItems(ctx, spaceID, spaceSlug, &schemaRec.Effective, principal, execRec.SnapshotBefore, true); err != nil {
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
	schema *extsdk.OntologySchema,
	principal extsdk.Principal,
	snapshots []StagingDiffItem,
	failFast bool,
) error {
	nativeTbl, _, _, _, _ := s.getBackends()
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
		case extsdk.EffectMutateObject:
			if snap.ObjectType == "" || snap.ObjectID == "" || len(snap.Before) == 0 {
				continue
			}
			objDef, ok := findObjectType(schema, snap.ObjectType)
			if !ok || objDef.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				continue
			}
			if _, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, snap.ObjectID, sanitizeRestoreProps(snap.Before)); err != nil {
				if recordErr(fmt.Errorf("ontology: rollback mutate_object %s/%s: %w", snap.ObjectType, snap.ObjectID, err)) {
					return errs[0]
				}
			}

		case extsdk.EffectCreateObject:
			if snap.ObjectType == "" || snap.ObjectID == "" {
				continue
			}
			objDef, ok := findObjectType(schema, snap.ObjectType)
			if !ok || objDef.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				continue
			}
			if err := nativeTbl.DeleteTableRow(ctx, spaceID, objDef.Backing.TableSlug, snap.ObjectID, principal); err != nil {
				if !errors.Is(err, ErrNotFound) {
					if recordErr(fmt.Errorf("ontology: rollback create_object %s/%s: %w", snap.ObjectType, snap.ObjectID, err)) {
						return errs[0]
					}
				}
			}

		case extsdk.EffectDeleteObject:
			if snap.ObjectType == "" || len(snap.Before) == 0 {
				continue
			}
			objDef, ok := findObjectType(schema, snap.ObjectType)
			if !ok || objDef.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				continue
			}
			restoreData := sanitizeRestoreProps(snap.Before)
			if _, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, snap.ObjectID, restoreData); err != nil {
				if errors.Is(err, ErrNotFound) && snap.ObjectID != "" {
					// Backends backed by soft-delete tables cannot update deleted rows by ID; recreate with pre-delete payload.
					if _, recreateErr := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, "", restoreData); recreateErr != nil {
						if recordErr(fmt.Errorf("ontology: rollback delete_object recreate %s/%s: %w", snap.ObjectType, snap.ObjectID, recreateErr)) {
							return errs[0]
						}
					}
				} else if recordErr(fmt.Errorf("ontology: rollback delete_object %s/%s: %w", snap.ObjectType, snap.ObjectID, err)) {
					return errs[0]
				}
			}

		case extsdk.EffectCreateLink:
			if snap.LinkType == "" || snap.FromID == "" || snap.ToID == "" {
				continue
			}
			existed, hasMarker, prevMeta := extractLinkSnapshotMeta(snap.Before)
			if hasMarker && existed {
				if _, err := s.CreateLink(ctx, spaceID, spaceSlug, schema.Namespace, snap.LinkType, snap.FromID, snap.ToID, principal.UserID, prevMeta); err != nil {
					if recordErr(fmt.Errorf("ontology: rollback create_link restore %s %s->%s: %w", snap.LinkType, snap.FromID, snap.ToID, err)) {
						return errs[0]
					}
				}
			} else {
				if err := s.DeleteLink(ctx, spaceID, spaceSlug, schema.Namespace, snap.LinkType, snap.FromID, snap.ToID); err != nil {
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
			if _, err := s.CreateLink(ctx, spaceID, spaceSlug, schema.Namespace, snap.LinkType, snap.FromID, snap.ToID, principal.UserID, prevMeta); err != nil {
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
	objectType extsdk.ObjectTypeDef
	objectID   string
	backingURI string
	props      map[string]any
}

func (s *Service) commitActionEffects(
	ctx context.Context,
	orgID, spaceID, spaceSlug, execID, approvalID string,
	principal extsdk.Principal,
	schema *extsdk.OntologySchema,
	actDef extsdk.ActionTypeDef,
	params map[string]any,
	targetsMap map[string]map[string]any,
	targetMeta map[string]resolvedTargetMeta,
	evalEnv map[string]any,
	stagingDiff []StagingDiffItem,
	snapshotBefore []StagingDiffItem,
) (*ActionExecuteResult, error) {
	nativeTbl, _, extProj, _, wireExec := s.getBackends()
	outcomes := make([]EffectOutcome, 0, len(actDef.Effects))
	committedSnapshots := make([]StagingDiffItem, 0, len(actDef.Effects))
	actionURI := extsdk.FormatActionURI(schema.Namespace, actDef.ID)

	failWithSaga := func(cause error) (*ActionExecuteResult, error) {
		var compErr error
		if len(committedSnapshots) > 0 {
			compCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			compErr = s.reverseSnapshotItems(compCtx, spaceID, spaceSlug, schema, principal, committedSnapshots, false)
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
		switch eff.Kind {
		case extsdk.EffectMutateObject:
			tm, ok := targetMeta[eff.Target]
			if !ok {
				return failWithSaga(fmt.Errorf("%w: missing resolved target %q", ErrActionFailed, eff.Target))
			}
			if tm.objectType.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				return failWithSaga(fmt.Errorf("%w: mutate_object requires native_table backend for %q", ErrBackingUnavailable, tm.objectType.ID))
			}
			patch := evalPatchMap(eff.Patch, evalEnv)
			before := make(map[string]any, len(patch))
			for k := range patch {
				before[k] = tm.props[k]
			}
			updated, err := nativeTbl.UpsertTableRow(ctx, spaceID, tm.objectType.Backing.TableSlug, principal, tm.objectID, patch)
			if err != nil {
				return failWithSaga(err)
			}
			objID := tm.objectID
			if updated != nil && updated.ID != "" {
				objID = updated.ID
			}
			// Keep in-memory target props fresh so subsequent effects on the same target record accurate prior values.
			for k, v := range patch {
				tm.props[k] = v
			}
			targetMeta[eff.Target] = tm
			objURI := FormatObjectURI(spaceSlug, schema.Namespace, tm.objectType.ID, objID)
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   objID,
				ObjectURI:  objURI,
				Before:     before,
			})
			maskedOut, _ := ApplyPSP(tm.objectType, principal, patch)
			outcomes = append(outcomes, EffectOutcome{
				Index:     idx,
				Kind:      eff.Kind,
				Status:    "succeeded",
				ObjectURI: objURI,
				Output:    maskedOut,
			})

		case extsdk.EffectCreateObject:
			objDef, ok := findObjectType(schema, eff.ObjectType)
			if !ok || objDef.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				return failWithSaga(fmt.Errorf("%w: create_object requires native_table backend for %q", ErrBackingUnavailable, eff.ObjectType))
			}
			patch := evalPatchMap(eff.Patch, evalEnv)
			created, err := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, "", patch)
			if err != nil {
				return failWithSaga(err)
			}
			newID := ""
			if created != nil {
				newID = created.ID
			}
			objURI := FormatObjectURI(spaceSlug, schema.Namespace, objDef.ID, newID)
			committedSnapshots = append(committedSnapshots, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: objDef.ID,
				ObjectID:   newID,
				ObjectURI:  objURI,
			})
			maskedOut, _ := ApplyPSP(objDef, principal, patch)
			outcomes = append(outcomes, EffectOutcome{
				Index:     idx,
				Kind:      eff.Kind,
				Status:    "succeeded",
				ObjectURI: objURI,
				Output:    maskedOut,
			})

		case extsdk.EffectDeleteObject:
			tm, ok := targetMeta[eff.Target]
			if !ok || tm.objectType.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
				return failWithSaga(fmt.Errorf("%w: delete_object requires native_table backend", ErrBackingUnavailable))
			}
			beforeDelete := sanitizeRestoreProps(tm.props)
			if err := nativeTbl.DeleteTableRow(ctx, spaceID, tm.objectType.Backing.TableSlug, tm.objectID, principal); err != nil {
				return failWithSaga(err)
			}
			objURI := FormatObjectURI(spaceSlug, schema.Namespace, tm.objectType.ID, tm.objectID)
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
			fromID := evalStringOrExpr(eff.From, evalEnv)
			toID := evalStringOrExpr(eff.To, evalEnv)
			existingLink, err := s.getLinkByEndpoints(ctx, spaceID, schema.Namespace, eff.LinkType, fromID, toID)
			if err != nil {
				return failWithSaga(err)
			}
			link, err := s.CreateLink(ctx, spaceID, spaceSlug, schema.Namespace, eff.LinkType, fromID, toID, principal.UserID, nil)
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
			fromID := evalStringOrExpr(eff.From, evalEnv)
			toID := evalStringOrExpr(eff.To, evalEnv)
			existingLink, err := s.getLinkByEndpoints(ctx, spaceID, schema.Namespace, eff.LinkType, fromID, toID)
			if err != nil {
				return failWithSaga(err)
			}
			if err := s.DeleteLink(ctx, spaceID, spaceSlug, schema.Namespace, eff.LinkType, fromID, toID); err != nil {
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
			payload := evalPatchMap(eff.Payload, evalEnv)
			wbReq := extsdk.WritebackRequest{
				RequestID:   fmt.Sprintf("%s:%d", execID, idx),
				ConnectorID: eff.Connector,
				SpaceSlug:   spaceSlug,
				Operation:   eff.Operation,
				ApprovalID:  approvalID,
				ActionID:    schema.Namespace + "." + actDef.ID,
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
				Namespace:    schema.Namespace,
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
					objDef, ok := findObjectType(schema, m.ObjectType)
					if !ok {
						return failWithSaga(fmt.Errorf("%w: wire_function returned undeclared objectType %q", ErrPolicyViolation, m.ObjectType))
					}
					if objDef.Backing.Kind != extsdk.BackingKindNativeTable || nativeTbl == nil {
						return failWithSaga(fmt.Errorf("%w: wire_function mutation requires native_table for %q", ErrBackingUnavailable, m.ObjectType))
					}
					// Validate every patch key against ObjectType schema.
					if len(m.Patch) > 0 {
						allowedKeys := make(map[string]struct{}, len(objDef.Properties))
						for _, p := range objDef.Properties {
							allowedKeys[p.Key] = struct{}{}
						}
						for k := range m.Patch {
							if _, exists := allowedKeys[k]; !exists {
								return failWithSaga(fmt.Errorf("%w: wire_function patch references unknown property %q on %q", ErrPolicyViolation, k, m.ObjectType))
							}
						}
					}
					// Enforce OSP on targeted existing objects before mutate/delete and capture pre-mutation snapshot!
					var existingRow *authorizedRow
					if m.Kind == extsdk.EffectMutateObject || m.Kind == extsdk.EffectDeleteObject {
						var ospErr error
						existingRow, ospErr = s.fetchSingleAuthorizedRow(ctx, spaceID, spaceSlug, principal, objDef, m.ObjectID)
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
						updated, mErr := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, m.ObjectID, m.Patch)
						if mErr != nil {
							return failWithSaga(mErr)
						}
						objID := m.ObjectID
						if updated != nil && updated.ID != "" {
							objID = updated.ID
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectMutateObject,
							ObjectType: objDef.ID,
							ObjectID:   objID,
							ObjectURI:  FormatObjectURI(spaceSlug, schema.Namespace, objDef.ID, objID),
							Before:     before,
						})
					case extsdk.EffectCreateObject:
						created, mErr := nativeTbl.UpsertTableRow(ctx, spaceID, objDef.Backing.TableSlug, principal, m.ObjectID, m.Patch)
						if mErr != nil {
							return failWithSaga(mErr)
						}
						newID := m.ObjectID
						if created != nil && created.ID != "" {
							newID = created.ID
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectCreateObject,
							ObjectType: objDef.ID,
							ObjectID:   newID,
							ObjectURI:  FormatObjectURI(spaceSlug, schema.Namespace, objDef.ID, newID),
						})
					case extsdk.EffectDeleteObject:
						var beforeDel map[string]any
						if existingRow != nil {
							beforeDel = sanitizeRestoreProps(existingRow.props)
						}
						if mErr := nativeTbl.DeleteTableRow(ctx, spaceID, objDef.Backing.TableSlug, m.ObjectID, principal); mErr != nil {
							return failWithSaga(mErr)
						}
						committedSnapshots = append(committedSnapshots, StagingDiffItem{
							Index:      idx,
							Kind:       extsdk.EffectDeleteObject,
							ObjectType: objDef.ID,
							ObjectID:   m.ObjectID,
							ObjectURI:  FormatObjectURI(spaceSlug, schema.Namespace, objDef.ID, m.ObjectID),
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
					wb.ActionID = schema.Namespace + "." + actDef.ID
					if _, wbErr := s.dispatchWriteback(ctx, orgID, spaceID, principal, wb, extProj, wireExec); wbErr != nil {
						return failWithSaga(wbErr)
					}
				}
				for _, em := range wResp.Events {
					subj := em.Subject
					if subj == "" {
						subj = FormatObjectURI(spaceSlug, schema.Namespace, actDef.ID, execID)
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
			payload := evalPatchMap(eff.Payload, evalEnv)
			payload["execution_id"] = execID
			payload["action_uri"] = actionURI
			if approvalID != "" {
				payload["approval_id"] = approvalID
			}
			subj := FormatObjectURI(spaceSlug, schema.Namespace, actDef.ID, execID)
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

	subj := FormatObjectURI(spaceSlug, schema.Namespace, actDef.ID, execID)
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
		Namespace:     schema.Namespace,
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
	schema *extsdk.OntologySchema,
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
		objDef, ok := findObjectType(schema, p.ObjectType)
		if !ok {
			return nil, nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, p.ObjectType)
		}
		row, err := s.fetchSingleAuthorizedRow(ctx, spaceID, spaceSlug, principal, objDef, rawID)
		if err != nil {
			return nil, nil, err
		}
		targets[p.Name] = cloneMapShallow(row.props)
		meta[p.Name] = resolvedTargetMeta{
			objectType: objDef,
			objectID:   row.id,
			backingURI: row.backingURI,
			props:      cloneMapShallow(row.props),
		}
	}
	return targets, meta, nil
}

func buildProjectedTargets(
	actDef extsdk.ActionTypeDef,
	params map[string]any,
	targets map[string]map[string]any,
	principal extsdk.Principal,
) map[string]map[string]any {
	projected := make(map[string]map[string]any, len(targets))
	for k, v := range targets {
		projected[k] = cloneMapShallow(v)
	}
	baseEnv := buildActionEvalEnv(params, targets, projected, principal)
	for _, eff := range actDef.Effects {
		if eff.Kind != extsdk.EffectMutateObject {
			continue
		}
		proj, exists := projected[eff.Target]
		if !exists {
			continue
		}
		patch := evalPatchMap(eff.Patch, baseEnv)
		for k, v := range patch {
			proj[k] = v
		}
	}
	return projected
}

func buildActionEvalEnv(
	params map[string]any,
	targets map[string]map[string]any,
	projected map[string]map[string]any,
	principal extsdk.Principal,
) map[string]any {
	pAttrs := principal.CloneAttrs()
	if pAttrs == nil {
		pAttrs = map[string]any{}
	}
	return map[string]any{
		"params":    params,
		"target":    targets,
		"projected": projected,
		"principal": map[string]any{
			"user_id": principal.UserID,
			"org_id":  principal.OrgID,
			"role":    principal.Role,
			"scopes":  principal.Scopes,
			"attrs":   pAttrs,
		},
	}
}

func evalActionExpr(expression string, env map[string]any) (any, error) {
	if err := extsdk.ValidateOntologyActionExpr(expression); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrPolicyViolation, err)
	}
	tree, err := parser.Parse(strings.TrimSpace(expression))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	vis := &strictSandboxASTVisitor{}
	ast.Walk(&tree.Node, vis)
	if vis.forbidden != "" {
		return nil, fmt.Errorf("%w: %s is forbidden in action sandbox", ErrPolicyViolation, vis.forbidden)
	}
	if vis.nodes > maxActionExprAST {
		return nil, fmt.Errorf("%w: action expression exceeds max %d AST nodes", ErrPolicyViolation, maxActionExprAST)
	}
	prog, err := expr.Compile(
		strings.TrimSpace(expression),
		expr.DisableAllBuiltins(),
		expr.MaxNodes(maxActionExprAST),
		expr.AllowUndefinedVariables(),
	)
	if err != nil {
		return nil, fmt.Errorf("%w: compile action expression: %v", ErrInvalidInput, err)
	}
	machine := vm.VM{MemoryBudget: maxActionVMBudget}
	return machine.Run(prog, env)
}

func evalActionBool(expression string, env map[string]any) (bool, error) {
	val, err := evalActionExpr(expression, env)
	if err != nil {
		return false, err
	}
	b, ok := val.(bool)
	if !ok {
		return false, fmt.Errorf("%w: expression %q did not evaluate to boolean", ErrInvalidInput, expression)
	}
	return b, nil
}

func evaluateActionValidations(actDef extsdk.ActionTypeDef, env map[string]any) ([]ValidationFailure, error) {
	var failures []ValidationFailure
	for _, v := range actDef.Validations {
		ok, err := evalActionBool(v.Expr, env)
		if err != nil {
			return nil, fmt.Errorf("validation %q: %w", v.Expr, err)
		}
		if !ok {
			failures = append(failures, ValidationFailure{
				Expr:    v.Expr,
				Message: v.Message,
			})
		}
	}
	return failures, nil
}

func evaluateHITLGate(actDef extsdk.ActionTypeDef, env map[string]any) (bool, []string, error) {
	if actDef.HITL != nil {
		if actDef.HITL.AlwaysRequire {
			return true, append([]string(nil), actDef.HITL.ApproverRoles...), nil
		}
		if strings.TrimSpace(actDef.HITL.RequireApprovalWhen) != "" {
			triggered, err := evalActionBool(actDef.HITL.RequireApprovalWhen, env)
			if err != nil {
				return false, nil, fmt.Errorf("hitl.requireApprovalWhen: %w", err)
			}
			if triggered {
				return true, append([]string(nil), actDef.HITL.ApproverRoles...), nil
			}
		}
	}
	if actDef.RiskLevel == extsdk.RiskL3 {
		var roles []string
		if actDef.HITL != nil {
			roles = append([]string(nil), actDef.HITL.ApproverRoles...)
		}
		return true, roles, nil
	}
	return false, nil, nil
}

func (s *Service) computeStagingDiff(
	ctx context.Context,
	spaceSlug, namespace, execID string,
	schema *extsdk.OntologySchema,
	actDef extsdk.ActionTypeDef,
	params map[string]any,
	targetsMap map[string]map[string]any,
	targetMeta map[string]resolvedTargetMeta,
	evalEnv map[string]any,
	principal extsdk.Principal,
	dryRun bool,
) ([]StagingDiffItem, []StagingDiffItem, error) {
	_, _, _, _, wireExec := s.getBackends()
	diffs := make([]StagingDiffItem, 0, len(actDef.Effects))
	snapshots := make([]StagingDiffItem, 0)

	for idx, eff := range actDef.Effects {
		switch eff.Kind {
		case extsdk.EffectMutateObject:
			tm := targetMeta[eff.Target]
			patch := evalPatchMap(eff.Patch, evalEnv)
			before := make(map[string]any, len(patch))
			after := cloneMapShallow(tm.props)
			for k, v := range patch {
				before[k] = tm.props[k]
				after[k] = v
			}
			// Mask PSP-protected keys in the user-visible staging diff while keeping raw snapshot for rollback!
			beforeMasked, _ := ApplyPSP(tm.objectType, principal, before)
			afterMasked, _ := ApplyPSP(tm.objectType, principal, after)
			patchMasked, _ := ApplyPSP(tm.objectType, principal, patch)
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
			patch := evalPatchMap(eff.Patch, evalEnv)
			masked := patch
			if objDef, ok := findObjectType(schema, eff.ObjectType); ok {
				masked, _ = ApplyPSP(objDef, principal, patch)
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
			beforeMasked, _ := ApplyPSP(tm.objectType, principal, tm.props)
			diffs = append(diffs, StagingDiffItem{
				Index:      idx,
				Kind:       eff.Kind,
				ObjectType: tm.objectType.ID,
				ObjectID:   tm.objectID,
				ObjectURI:  FormatObjectURI(spaceSlug, namespace, tm.objectType.ID, tm.objectID),
				Before:     beforeMasked,
			})

		case extsdk.EffectCreateLink, extsdk.EffectDeleteLink:
			diffs = append(diffs, StagingDiffItem{
				Index:    idx,
				Kind:     eff.Kind,
				LinkType: eff.LinkType,
				FromID:   evalStringOrExpr(eff.From, evalEnv),
				ToID:     evalStringOrExpr(eff.To, evalEnv),
			})

		case extsdk.EffectConnectorWriteback:
			diffs = append(diffs, StagingDiffItem{
				Index:     idx,
				Kind:      eff.Kind,
				Connector: eff.Connector,
				Operation: eff.Operation,
				Patch:     evalPatchMap(eff.Payload, evalEnv),
			})

		case extsdk.EffectEmitEvent:
			diffs = append(diffs, StagingDiffItem{
				Index:     idx,
				Kind:      eff.Kind,
				EventType: eff.Type,
				Patch:     evalPatchMap(eff.Payload, evalEnv),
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
