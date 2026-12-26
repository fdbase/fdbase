package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// --- Execution State Machine, 3 Anti-Storm Guardrails, & 0-RAM Approval Gate ---

// TriggerRun initiates a workflow execution through the sequential state machine with all
// 3 anti-storm guardrails enforced:
//  1. Hard recursion cutoff: depth > 3 returns ErrMaxDepthExceeded.
//  2. Dedupe window: matching (workflow_id, dedupe_key) within window records status='deduped' without running steps.
//  3. Digest buffer: notify steps with digest_by_user=true coalesce into a single per-recipient summary card.
func (s *Service) TriggerRun(ctx context.Context, workflowID string, in TriggerRunInput) (WorkflowRunWithNodes, error) {
	if in.Depth < 0 {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: depth must be >= 0", ErrInvalidInput)
	}
	// Anti-storm guardrail #1: hard recursion depth ceiling (depth <= 3).
	if in.Depth > MaxDepth {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: depth=%d", ErrMaxDepthExceeded, in.Depth)
	}

	if in.DryRun {
		return s.DryRunWorkflow(ctx, workflowID, DryRunInput{TriggerEvent: in.TriggerEvent})
	}

	wf, err := s.GetWorkflow(ctx, workflowID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if !wf.Enabled && !in.Force {
		return WorkflowRunWithNodes{}, ErrWorkflowDisabled
	}

	triggerEvent, err := normalizeJSONObject("trigger_event", in.TriggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	dedupeKey := strings.TrimSpace(in.DedupeKey)
	if dedupeKey == "" {
		dedupeKey = extractStringField(triggerEvent, "dedupe_key")
	}

	// Anti-storm guardrail #2: dedupe_window suppresses duplicate runs within the configured window.
	dedupeWindow := in.DedupeWindow
	if dedupeWindow <= 0 {
		dedupeWindow = parseDedupeWindow(wf.TriggerConfig)
	}
	if dedupeKey != "" && dedupeWindow > 0 {
		cutoff := s.now().Add(-dedupeWindow)
		var alreadyRan bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM workflow_runs
				WHERE workflow_id = $1::uuid
				  AND dedupe_key = $2
				  AND status <> 'deduped'
				  AND started_at >= $3
			)
		`, wf.ID, dedupeKey, cutoff).Scan(&alreadyRan); err != nil {
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: check dedupe window: %w", err)
		}
		if alreadyRan {
			dedupedRun, err := s.insertWorkflowRun(ctx, wf, RunStatusDeduped, in.Depth, dedupeKey, triggerEvent, true)
			if err != nil {
				return WorkflowRunWithNodes{}, err
			}
			return WorkflowRunWithNodes{
				WorkflowRun: dedupedRun,
				Nodes:       []WorkflowNodeRun{},
			}, nil
		}
	}

	if wf.SchemaVersion == 2 || (wf.Graph != nil && len(wf.Graph.Nodes) > 0) {
		graph := EffectiveGraph(wf)
		if err := ValidateWorkflowGraph(graph); err != nil {
			return WorkflowRunWithNodes{}, err
		}
		run, err := s.insertDAGWorkflowRun(ctx, wf, RunStatusRunning, in.Depth, dedupeKey, triggerEvent, graph, json.RawMessage(`{}`), false, "", false, "")
		if err != nil {
			return WorkflowRunWithNodes{}, err
		}
		s.publishRunEvent(ctx, "ext.workflows.run.started", wf, run)
		return s.executeDAG(ctx, wf, run, graph, GraphExecInput{
			TriggerEvent: triggerEvent,
			DryRun:       false,
			Persist:      true,
		})
	}

	run, err := s.insertWorkflowRun(ctx, wf, RunStatusRunning, in.Depth, dedupeKey, triggerEvent, false)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	s.publishRunEvent(ctx, "ext.workflows.run.started", wf, run)
	return s.executeFromStep(ctx, wf, run, 0, make(map[string]json.RawMessage))
}

// ResumeFromApproval wakes a 0-RAM suspended workflow run waiting on `approvalID`.
// If decision == "approved", execution resumes from current_step_index + 1;
// otherwise the gate node and workflow run transition to "failed".
func (s *Service) ResumeFromApproval(ctx context.Context, approvalID, decision string) (WorkflowRunWithNodes, error) {
	approvalID = strings.TrimSpace(approvalID)
	if approvalID == "" {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: approval_id is required", ErrInvalidInput)
	}
	decision = strings.ToLower(strings.TrimSpace(decision))
	switch decision {
	case DecisionApproved, DecisionRejected, DecisionExpired, DecisionCancelled:
	default:
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: unsupported approval decision %q", ErrInvalidInput, decision)
	}

	// Check Workflow v2 multi-wait table first (two-phase HA-safe wakeup).
	gatePayload, _ := json.Marshal(map[string]any{
		"approval_id": approvalID,
		"decision":    decision,
		"resumed_at":  s.now().Format(time.RFC3339Nano),
	})
	if v2Res, v2Err := s.ResumeWaitByKey(ctx, WaitKindApproval, approvalID, gatePayload); v2Err == nil {
		return v2Res, nil
	} else if !errors.Is(v2Err, ErrNotFound) {
		return WorkflowRunWithNodes{}, v2Err
	}

	// Fallback to v1 single waiting_approval_id wakeup for legacy linear runs.
	var run WorkflowRun
	var rawTrig, rawCtx []byte
	err := s.pool.QueryRow(ctx, `
		UPDATE workflow_runs
		SET status = 'running',
		    updated_at = now()
		WHERE waiting_approval_id = $1
		  AND status = 'waiting_approval'
		RETURNING
			id::text, workflow_id::text, org_id::text, space_id::text,
			status, depth, dedupe_key, current_step_index, waiting_approval_id,
			trigger_event, context_json, error, started_at, finished_at, updated_at
	`, approvalID).Scan(
		&run.ID, &run.WorkflowID, &run.OrgID, &run.SpaceID,
		&run.Status, &run.Depth, &run.DedupeKey, &run.CurrentStepIndex, &run.WaitingApprovalID,
		&rawTrig, &rawCtx, &run.Error, &run.StartedAt, &run.FinishedAt, &run.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			var existingStatus string
			checkErr := s.pool.QueryRow(ctx, `
				SELECT status FROM workflow_runs WHERE waiting_approval_id = $1 ORDER BY started_at DESC LIMIT 1
			`, approvalID).Scan(&existingStatus)
			if errors.Is(checkErr, pgx.ErrNoRows) {
				return WorkflowRunWithNodes{}, ErrNotFound
			}
			if checkErr != nil {
				return WorkflowRunWithNodes{}, fmt.Errorf("workflows: inspect run after resume miss: %w", checkErr)
			}
			return WorkflowRunWithNodes{}, fmt.Errorf("%w: current status is %s", ErrRunNotWaiting, existingStatus)
		}
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: atomic claim waiting run: %w", err)
	}
	run.TriggerEvent = json.RawMessage(rawTrig)
	run.ContextJSON = json.RawMessage(rawCtx)

	var wf Workflow
	if s.getWorkflowHook != nil {
		wf, err = s.getWorkflowHook(ctx, run.WorkflowID)
	} else {
		wf, err = s.GetWorkflow(ctx, run.WorkflowID)
	}
	if err != nil {
		errMsg := fmt.Sprintf("resume failed: load workflow: %v", err)
		slog.Error("workflows: ResumeFromApproval failed to load workflow; marking run failed",
			"run_id", run.ID, "workflow_id", run.WorkflowID, "approval_id", approvalID, "error", err)
		s.markRunFailedBestEffort(ctx, run, nil, errMsg)
		return WorkflowRunWithNodes{}, fmt.Errorf("workflows: resume load workflow %s: %w", run.WorkflowID, err)
	}

	outputs := unmarshalOutputsMap(run.ContextJSON)
	gateOutput, _ := json.Marshal(map[string]any{
		"approval_id": approvalID,
		"decision":    decision,
		"resumed_at":  s.now().Format(time.RFC3339Nano),
	})

	if decision != DecisionApproved {
		errMsg := fmt.Sprintf("approval %s", decision)
		if err := s.persistRejectedGateTx(ctx, run.ID, run.CurrentStepIndex, gateOutput, errMsg); err != nil {
			slog.Error("workflows: ResumeFromApproval failed persisting rejected gate transition",
				"run_id", run.ID, "approval_id", approvalID, "error", err)
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("resume failed: persist rejected gate: %v", err))
			return WorkflowRunWithNodes{}, err
		}

		run.Status = RunStatusFailed
		run.Error = errMsg
		s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, run)
		return s.GetRunWithNodes(ctx, run.ID)
	}

	// Approved: atomically mark the gate node succeeded, incrementally merge gate output into
	// context_json via PG17 `||`, clear waiting_approval_id, and continue from the next step/wave.
	ctxPatch := emptyJSONObject
	if run.CurrentStepIndex >= 0 && run.CurrentStepIndex < len(wf.Steps) {
		key := stepOutputKey(wf.Steps[run.CurrentStepIndex], run.CurrentStepIndex)
		outputs[key] = gateOutput
		ctxPatch = marshalOutputPatch(key, gateOutput)
	}
	if err := s.persistApprovedGateTx(ctx, run.ID, run.CurrentStepIndex, gateOutput, ctxPatch); err != nil {
		slog.Error("workflows: ResumeFromApproval failed persisting approved gate transition",
			"run_id", run.ID, "approval_id", approvalID, "error", err)
		s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("resume failed: persist approved gate: %v", err))
		return WorkflowRunWithNodes{}, err
	}
	run.WaitingApprovalID = ""

	if hasExplicitDAG(wf.Steps) {
		plan, planErr := BuildDAGPlan(wf.Steps)
		if planErr != nil {
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("resume failed: build DAG plan: %v", planErr))
			return WorkflowRunWithNodes{}, planErr
		}
		gateWave := plan.WaveOfStep(run.CurrentStepIndex)
		startWave := len(plan.Waves)
		if gateWave >= 0 {
			startWave = gateWave + 1
		}
		return s.executeDAGFromWaveEx(ctx, wf, run, plan, startWave, outputs, false)
	}

	return s.executeFromStep(ctx, wf, run, run.CurrentStepIndex+1, outputs)
}

func (s *Service) executeFromStep(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	startStep int,
	outputs map[string]json.RawMessage,
) (WorkflowRunWithNodes, error) {
	return s.executeFromStepEx(ctx, wf, run, startStep, outputs, false)
}

func (s *Service) executeFromStepEx(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	startStep int,
	outputs map[string]json.RawMessage,
	dryRun bool,
) (WorkflowRunWithNodes, error) {
	if outputs == nil {
		outputs = make(map[string]json.RawMessage)
	}

	// Opt-in concurrent DAG wave execution: ONLY active when depends_on or parallel_group
	// is explicitly declared on at least one step. Existing linear workflows remain strictly sequential.
	if hasExplicitDAG(wf.Steps) {
		plan, err := BuildDAGPlan(wf.Steps)
		if err != nil {
			return s.failRun(ctx, wf, run, startStep, "", err)
		}
		startWave := 0
		if startStep > 0 {
			if w := plan.WaveOfStep(startStep); w >= 0 {
				startWave = w
			} else {
				startWave = len(plan.Waves)
			}
		}
		return s.executeDAGFromWaveEx(ctx, wf, run, plan, startWave, outputs, dryRun)
	}

	runMarkedDone := false
	for i := startStep; i < len(wf.Steps); i++ {
		step := wf.Steps[i]
		rawCfg, err := normalizeJSONObject("step.config", step.Config)
		if err != nil {
			return s.failRun(ctx, wf, run, i, "", err)
		}

		sc := StepContext{
			OrgID:                 wf.OrgID,
			SpaceID:               wf.SpaceID,
			SpaceSlug:             wf.SpaceSlug,
			WorkflowID:            wf.ID,
			WorkflowName:          wf.Name,
			RunID:                 run.ID,
			StepIndex:             i,
			StepID:                step.ID,
			StepName:              step.Name,
			RunAsServicePrincipal: wf.RunAsServicePrincipal,
			Depth:                 run.Depth,
			TriggerEvent:          run.TriggerEvent,
			PreviousOutputs:       snapshotOutputsMap(outputs),
		}

		// Interpolate {{trigger.*}} and {{steps.<step_id>.*}} across step config before execution.
		stepCfg := InterpolateStepConfig(rawCfg, sc)
		run.CurrentStepIndex = i

		// Special case: 0-RAM HITL approval_gate suspension (never retried automatically).
		if step.Type == StepTypeApprovalGate && !dryRun {
			nodeID, err := s.startStepNode(ctx, run.ID, i, step.Type, stepCfg, 1)
			if err != nil {
				s.markRunFailedBestEffort(ctx, run, &wf, err.Error())
				return WorkflowRunWithNodes{}, err
			}

			req := buildApprovalCreateRequest(wf, run, i, step, stepCfg)
			stepCtx, stepCancel, stepDur := s.withStepTimeout(ctx)
			approvalID, out, execErr := s.executor.CreateApproval(stepCtx, sc, req)
			stepTimedOut := errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
			stepCancel()
			if execErr != nil {
				if stepTimedOut {
					execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, execErr)
				}
				return s.failRun(ctx, wf, run, i, nodeID, execErr)
			}
			if stepTimedOut {
				return s.failRun(ctx, wf, run, i, nodeID, fmt.Errorf("step %d (%s) timed out after %s: %w", i, step.Type, stepDur, context.DeadlineExceeded))
			}
			approvalID = strings.TrimSpace(approvalID)
			if approvalID == "" {
				return s.failRun(ctx, wf, run, i, nodeID, errors.New("approval executor returned empty approval_id"))
			}

			outNorm := normalizeApprovalGateOutput(approvalID, out)
			outKey := stepOutputKey(step, i)
			outputs[outKey] = outNorm
			ctxPatch := marshalOutputPatch(outKey, outNorm)

			if err := s.persistApprovalSuspensionTx(ctx, nodeID, run.ID, i, approvalID, outNorm, ctxPatch); err != nil {
				return WorkflowRunWithNodes{}, err
			}

			run.Status = RunStatusWaitingApproval
			run.WaitingApprovalID = approvalID
			s.publishRunEvent(ctx, "ext.workflows.run.waiting_approval", wf, run)
			// Immediately exit state machine releasing all in-memory state (0 MB footprint while waiting).
			return s.GetRunWithNodes(ctx, run.ID)
		}

		// Special case: condition branching / skipping step (evaluated purely in-memory, 1 RTT persist).
		if step.Type == StepTypeCondition {
			condRes, condErr := evaluateConditionStep(stepCfg)
			if condErr != nil {
				persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
				_ = s.persistConditionStepFailed(persistCtx, run.ID, i, stepCfg, emptyJSONObject, condErr.Error())
				cancel()
				run.Status = RunStatusFailed
				run.Error = condErr.Error()
				s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, run)
				return s.GetRunWithNodes(ctx, run.ID)
			}

			outKey := stepOutputKey(step, i)
			outputs[outKey] = condRes.Output
			ctxPatch := marshalOutputPatch(outKey, condRes.Output)

			if !condRes.Matched && condRes.OnFalse == "fail" {
				failMsg := condRes.FailMessage
				if failMsg == "" {
					failMsg = fmt.Sprintf("condition step %d evaluated to false", i)
				}
				persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
				_ = s.persistConditionStepFailed(persistCtx, run.ID, i, stepCfg, condRes.Output, failMsg)
				cancel()
				run.Status = RunStatusFailed
				run.Error = failMsg
				s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, run)
				return s.GetRunWithNodes(ctx, run.ID)
			}

			isFinal := i == len(wf.Steps)-1
			nextIdx := i
			if isFinal {
				nextIdx = len(wf.Steps)
			}
			if err := s.persistConditionStep(ctx, run.ID, i, nextIdx, stepCfg, condRes.Output, ctxPatch, isFinal); err != nil {
				s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("persist condition step transition: %v", err))
				return WorkflowRunWithNodes{}, err
			}
			if isFinal {
				runMarkedDone = true
			}

			if !condRes.Matched {
				var skipped []skippedNodeRecord
				switch condRes.OnFalse {
				case "stop":
					for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
						skipped = append(skipped, buildSkippedNodeRecord(skipIdx, wf.Steps[skipIdx], "condition evaluated to false (stop)"))
					}
					i = len(wf.Steps) // exit loop cleanly and mark run succeeded
				case "skip_next":
					if i+1 < len(wf.Steps) {
						skipped = append(skipped, buildSkippedNodeRecord(i+1, wf.Steps[i+1], "condition evaluated to false (skip_next)"))
						i++ // loop increment advances past skipped step
					}
				case "jump":
					targetIdx := findStepIndexByID(wf.Steps, i+1, condRes.JumpToStepID)
					if targetIdx < 0 {
						for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
							skipped = append(skipped, buildSkippedNodeRecord(skipIdx, wf.Steps[skipIdx], "condition jump target not found; skipped remaining"))
						}
						i = len(wf.Steps)
					} else {
						for skipIdx := i + 1; skipIdx < targetIdx; skipIdx++ {
							skipped = append(skipped, buildSkippedNodeRecord(skipIdx, wf.Steps[skipIdx], fmt.Sprintf("condition jumped to %s", condRes.JumpToStepID)))
						}
						i = targetIdx - 1 // loop increment lands on targetIdx
					}
				}
				if len(skipped) > 0 {
					s.recordSkippedNodesBatch(ctx, run.ID, skipped)
				}
			}
			continue
		}

		// Standard executable step with bounded retry & backoff recording actual attempt count.
		maxRetries, baseBackoff := resolveStepRetryPolicy(step, stepCfg)
		var (
			nodeID  string
			stepOut json.RawMessage
			execErr error
		)
		for attempt := 1; attempt <= maxRetries+1; attempt++ {
			nodeID, err = s.startStepNode(ctx, run.ID, i, step.Type, stepCfg, attempt)
			if err != nil {
				s.markRunFailedBestEffort(ctx, run, &wf, err.Error())
				return WorkflowRunWithNodes{}, err
			}

			if dryRun {
				stepOut, execErr = s.simulateStepDryRun(ctx, sc, step, stepCfg)
			} else {
				stepOut, execErr = s.executeStandardStep(ctx, sc, i, step, stepCfg)
			}

			if execErr == nil {
				break
			}

			if attempt <= maxRetries {
				_, _ = s.pool.Exec(ctx, `
					UPDATE workflow_node_runs
					SET status = 'failed', error = $2, finished_at = now()
					WHERE id = $1::uuid
				`, nodeID, execErr.Error())

				delay := boundedRetryDelay(baseBackoff, attempt)
				timer := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return s.failRun(ctx, wf, run, i, "", ctx.Err())
				case <-timer.C:
				}
				continue
			}

			return s.failRun(ctx, wf, run, i, nodeID, execErr)
		}

		stepOutNorm, err := normalizeJSONObject("step_output", stepOut)
		if err != nil {
			stepOutNorm = json.RawMessage(`{}`)
		}
		outKey := stepOutputKey(step, i)
		outputs[outKey] = stepOutNorm
		ctxPatch := marshalOutputPatch(outKey, stepOutNorm)

		isFinal := i == len(wf.Steps)-1
		nextIdx := i
		if isFinal {
			nextIdx = len(wf.Steps)
		}
		if err := s.persistStepSucceeded(ctx, nodeID, run.ID, nextIdx, stepOutNorm, ctxPatch, isFinal); err != nil {
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("persist step transition: %v", err))
			return WorkflowRunWithNodes{}, err
		}
		if isFinal {
			runMarkedDone = true
		}
	}

	// All steps succeeded (only needed when workflow had 0 steps or exited early via condition stop/skip).
	if !runMarkedDone {
		if _, err := s.pool.Exec(ctx, `
			UPDATE workflow_runs
			SET status = 'succeeded',
			    current_step_index = $2,
			    waiting_approval_id = '',
			    finished_at = now(),
			    updated_at = now()
			WHERE id = $1::uuid
		`, run.ID, len(wf.Steps)); err != nil {
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("mark run succeeded: %v", err))
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: mark run succeeded: %w", err)
		}
	}

	run.Status = RunStatusSucceeded
	run.CurrentStepIndex = len(wf.Steps)
	s.publishRunEvent(ctx, "ext.workflows.run.completed", wf, run)
	return s.GetRunWithNodes(ctx, run.ID)
}

func (s *Service) executeStandardStep(
	ctx context.Context,
	sc StepContext,
	stepIdx int,
	step WorkflowStep,
	stepCfg json.RawMessage,
) (json.RawMessage, error) {
	stepCtx, stepCancel, stepDur := s.withStepTimeout(ctx)
	var (
		stepOut json.RawMessage
		execErr error
	)
	switch step.Type {
	case StepTypeNotify:
		stepOut, execErr = s.executeNotifyStep(stepCtx, sc, stepCfg)
	case StepTypeHTTPWebhook:
		if pauseErr := s.checkOutboundPaused(stepCtx); pauseErr != nil {
			execErr = pauseErr
		} else {
			stepOut, execErr = s.executor.HTTPWebhook(stepCtx, sc, stepCfg)
		}
	case StepTypeTableUpsert:
		stepOut, execErr = s.executor.TableUpsert(stepCtx, sc, stepCfg)
	case StepTypeAgentPrompt:
		stepOut, execErr = s.executor.AgentPrompt(stepCtx, sc, stepCfg)
	case StepTypeKBSearch:
		stepOut, execErr = s.executeKBSearchStep(stepCtx, sc, stepCfg)
	default:
		execErr = fmt.Errorf("unsupported step type %q", step.Type)
	}
	stepTimedOut := errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
	stepCancel()
	if stepTimedOut {
		if execErr != nil {
			execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", stepIdx, step.Type, stepDur, execErr)
		} else {
			execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", stepIdx, step.Type, stepDur, context.DeadlineExceeded)
		}
	}
	return stepOut, execErr
}

func buildSkippedNodeRecord(stepIndex int, step WorkflowStep, reason string) skippedNodeRecord {
	out, _ := json.Marshal(map[string]any{
		"skipped": true,
		"reason":  reason,
	})
	return skippedNodeRecord{
		StepIndex:  stepIndex,
		StepType:   step.Type,
		OutputJSON: out,
	}
}

func findStepIndexByID(steps []WorkflowStep, fromIndex int, targetID string) int {
	targetID = strings.TrimSpace(targetID)
	if targetID == "" {
		return -1
	}
	for idx := fromIndex; idx < len(steps); idx++ {
		if strings.TrimSpace(steps[idx].ID) == targetID {
			return idx
		}
	}
	return -1
}

func resolveStepRetryPolicy(step WorkflowStep, stepCfg json.RawMessage) (int, time.Duration) {
	maxRetries := step.MaxRetries
	backoffMS := step.RetryBackoffMS

	if (maxRetries <= 0 || backoffMS <= 0) && len(stepCfg) > 0 {
		var cfg struct {
			MaxRetries     int `json:"max_retries"`
			RetryBackoffMS int `json:"retry_backoff_ms"`
		}
		if json.Unmarshal(stepCfg, &cfg) == nil {
			if maxRetries <= 0 && cfg.MaxRetries > 0 {
				maxRetries = cfg.MaxRetries
			}
			if backoffMS <= 0 && cfg.RetryBackoffMS > 0 {
				backoffMS = cfg.RetryBackoffMS
			}
		}
	}

	if maxRetries < 0 {
		maxRetries = 0
	}
	if maxRetries > 5 {
		maxRetries = 5
	}
	if backoffMS <= 0 {
		backoffMS = 100
	}
	if backoffMS > 5000 {
		backoffMS = 5000
	}
	return maxRetries, time.Duration(backoffMS) * time.Millisecond
}

func boundedRetryDelay(base time.Duration, attempt int) time.Duration {
	if base <= 0 {
		base = 100 * time.Millisecond
	}
	delay := base
	for i := 1; i < attempt; i++ {
		delay *= 2
		if delay >= 5*time.Second {
			return 5 * time.Second
		}
	}
	if delay > 5*time.Second {
		return 5 * time.Second
	}
	return delay
}

func resolveWorkflowStepPrincipals(ctx context.Context, sc StepContext) []string {
	principals := make([]string, 0, 3)
	spaceID := strings.TrimSpace(sc.SpaceID)
	orgID := strings.TrimSpace(sc.OrgID)
	if p, ok := coreauth.PrincipalFromContext(ctx); ok {
		if orgID != "" && strings.TrimSpace(p.Org.ID) != "" && strings.TrimSpace(p.Org.ID) != orgID {
			// Fail-closed: cross-org caller receives empty non-nil principal set.
			return principals
		}
		if spaceID != "" {
			principals = append(principals, "space:"+spaceID)
		}
		if uid := strings.TrimSpace(p.User.ID); uid != "" {
			principals = append(principals, "user:"+uid)
		}
		if p.User.DepartmentID != nil {
			if did := strings.TrimSpace(*p.User.DepartmentID); did != "" {
				principals = append(principals, "dept:"+did)
			}
		}
		return principals
	}
	if spaceID != "" {
		principals = append(principals, "space:"+spaceID)
	}
	return principals
}

func (s *Service) executeKBSearchStep(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	var cfg struct {
		Query string `json:"query"`
		TopK  int    `json:"top_k"`
	}
	if len(config) > 0 {
		if err := json.Unmarshal(config, &cfg); err != nil {
			return nil, fmt.Errorf("workflows kb_search: invalid config: %w", err)
		}
	}
	query := strings.TrimSpace(cfg.Query)
	if query == "" {
		return nil, fmt.Errorf("workflows kb_search: query is required")
	}
	topK := cfg.TopK
	if topK <= 0 {
		topK = 5
	}
	if topK > 20 {
		topK = 20
	}

	allowedPrincipals := resolveWorkflowStepPrincipals(ctx, sc)

	if kbExec, ok := s.executor.(KBSearchExecutor); ok {
		out, err := kbExec.KBSearch(ctx, sc, config)
		if err != nil {
			return nil, err
		}
		if len(out) > 0 {
			return s.filterWorkflowKBSearchExecutorOutput(ctx, sc.SpaceID, allowedPrincipals, out, topK)
		}
	}

	parts := db.SplitSearchQuery(query)
	if parts.IsEmpty() {
		out, _ := json.Marshal(map[string]any{
			"query": query,
			"count": 0,
			"hits":  []any{},
			"mode":  "fts_fallback",
		})
		return out, nil
	}

	ci := s.resolveChunkIndex()
	if ci == nil {
		out, _ := json.Marshal(map[string]any{
			"query":    query,
			"count":    0,
			"hits":     []any{},
			"snippets": "",
			"mode":     "rag_disabled",
		})
		return out, nil
	}

	rawHits, err := ci.Search(ctx, contracts.ChunkSearchQuery{
		AllowedSpaceIDs:   []string{sc.SpaceID},
		AllowedPrincipals: allowedPrincipals,
		Query:             query,
		TopK:              topK * 2,
	})
	if err != nil {
		return nil, fmt.Errorf("workflows kb_search: %w", err)
	}
	rawHits, err = s.filterWorkflowKBSearchHitsForPrincipals(ctx, sc.SpaceID, allowedPrincipals, rawHits, topK)
	if err != nil {
		return nil, fmt.Errorf("workflows kb_search acl filter: %w", err)
	}

	hits := make([]map[string]any, 0, len(rawHits))
	var snippets []string
	for _, h := range rawHits {
		snippet := strings.TrimSpace(h.Content)
		if len(snippet) > 320 {
			snippet = snippet[:320] + "..."
		}
		hits = append(hits, map[string]any{
			"id":              h.ID,
			"source_provider": h.SourceProvider,
			"source_kind":     h.SourceKind,
			"source_uri":      h.SourceURI,
			"heading_path":    h.HeadingPath,
			"snippet":         snippet,
			"score":           h.Score,
		})
		snippets = append(snippets, fmt.Sprintf("[%s] %s", h.SourceURI, snippet))
	}

	out, _ := json.Marshal(map[string]any{
		"query":   query,
		"count":   len(hits),
		"hits":    hits,
		"summary": strings.Join(snippets, "\n"),
		"mode":    "fts_fallback",
	})
	return out, nil
}

func (s *Service) filterWorkflowKBSearchExecutorOutput(
	ctx context.Context,
	spaceID string,
	allowedPrincipals []string,
	rawOut json.RawMessage,
	topK int,
) (json.RawMessage, error) {
	var payload map[string]any
	if err := json.Unmarshal(rawOut, &payload); err != nil {
		return nil, fmt.Errorf("workflows kb_search acl filter: decode executor output: %w", err)
	}
	rawHitsVal, hasHits := payload["hits"]
	if !hasHits || rawHitsVal == nil {
		payload["hits"] = []any{}
		payload["count"] = 0
		payload["summary"] = ""
		out, _ := json.Marshal(payload)
		return out, nil
	}
	rawHitsSlice, ok := rawHitsVal.([]any)
	if !ok {
		return nil, fmt.Errorf("workflows kb_search acl filter: unexpected hits payload type %T", rawHitsVal)
	}
	if len(rawHitsSlice) == 0 {
		return rawOut, nil
	}

	chunkHits := make([]contracts.ChunkSearchHit, 0, len(rawHitsSlice))
	for idx, item := range rawHitsSlice {
		m, ok := item.(map[string]any)
		if !ok {
			// Fail-closed: drop malformed hit entries.
			continue
		}
		hitSpaceID := strings.TrimSpace(anyString(m["space_id"]))
		if hitSpaceID == "" {
			hitSpaceID = strings.TrimSpace(spaceID)
		}
		id := strings.TrimSpace(anyString(m["id"]))
		if id == "" {
			id = fmt.Sprintf("hit-%d", idx)
		}
		snippet := anyString(m["snippet"])
		if snippet == "" {
			snippet = anyString(m["content"])
		}
		var anchor map[string]any
		if am, ok := m["anchor_meta"].(map[string]any); ok {
			anchor = am
		}
		var score float64
		if scVal, ok := m["score"].(float64); ok {
			score = scVal
		}
		chunkHits = append(chunkHits, contracts.ChunkSearchHit{
			ID:             id,
			SpaceID:        hitSpaceID,
			SourceProvider: anyString(m["source_provider"]),
			SourceKind:     anyString(m["source_kind"]),
			SourceURI:      anyString(m["source_uri"]),
			HeadingPath:    anyString(m["heading_path"]),
			Content:        snippet,
			AnchorMeta:     anchor,
			Score:          score,
		})
	}

	filtered, err := s.filterWorkflowKBSearchHitsForPrincipals(ctx, spaceID, allowedPrincipals, chunkHits, topK)
	if err != nil {
		return nil, fmt.Errorf("workflows kb_search acl filter: %w", err)
	}

	formattedHits := make([]map[string]any, 0, len(filtered))
	summaryLines := make([]string, 0, len(filtered))
	for _, h := range filtered {
		hitMap := map[string]any{
			"id":              h.ID,
			"source_provider": h.SourceProvider,
			"source_kind":     h.SourceKind,
			"source_uri":      h.SourceURI,
			"heading_path":    h.HeadingPath,
			"snippet":         h.Content,
			"score":           h.Score,
		}
		formattedHits = append(formattedHits, hitMap)
		summaryLines = append(summaryLines, fmt.Sprintf("[%s] %s", h.SourceURI, h.Content))
	}

	payload["hits"] = formattedHits
	payload["count"] = len(formattedHits)
	payload["summary"] = strings.Join(summaryLines, "\n")
	out, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("workflows kb_search acl filter: marshal output: %w", err)
	}
	return out, nil
}

func anyString(v any) string {
	s, _ := v.(string)
	return s
}

func (s *Service) filterWorkflowKBSearchHits(
	ctx context.Context,
	spaceID, spacePrincipal string,
	rawHits []contracts.ChunkSearchHit,
	topK int,
) ([]contracts.ChunkSearchHit, error) {
	var principals []string
	if p := strings.TrimSpace(spacePrincipal); p != "" {
		principals = []string{p}
	} else {
		principals = []string{}
	}
	return s.filterWorkflowKBSearchHitsForPrincipals(ctx, spaceID, principals, rawHits, topK)
}

func (s *Service) filterWorkflowKBSearchHitsForPrincipals(
	ctx context.Context,
	spaceID string,
	allowedPrincipals []string,
	rawHits []contracts.ChunkSearchHit,
	topK int,
) ([]contracts.ChunkSearchHit, error) {
	if len(rawHits) == 0 {
		return rawHits, nil
	}
	// Fail-closed: empty principal set can never access any document.
	if len(allowedPrincipals) == 0 {
		return []contracts.ChunkSearchHit{}, nil
	}
	aclFilter := s.resolveKBHitACLFilter()
	if aclFilter != nil {
		var err error
		rawHits, err = aclFilter(ctx, spaceID, allowedPrincipals, rawHits)
		if err != nil {
			return nil, err
		}
	}
	out := make([]contracts.ChunkSearchHit, 0, min(len(rawHits), topK))
	for _, h := range rawHits {
		prov := strings.ToLower(strings.TrimSpace(h.SourceProvider))
		isVFS := prov == "" || prov == "vfs" || prov == "kb"
		if isVFS {
			// Fail-closed: VFS chunks MUST be verified against PathACL via SetKBHitACLFilter.
			if aclFilter == nil {
				continue
			}
		}
		if !workflowChunkAllowsPrincipals(h.SourceProvider, h.AnchorMeta, allowedPrincipals) {
			continue
		}
		out = append(out, h)
		if len(out) >= topK {
			break
		}
	}
	return out, nil
}

func workflowChunkAllowsPrincipal(sourceProvider string, anchor map[string]any, spacePrincipal string) bool {
	if strings.TrimSpace(spacePrincipal) == "" {
		return false
	}
	return workflowChunkAllowsPrincipals(sourceProvider, anchor, []string{spacePrincipal})
}

func workflowChunkAllowsPrincipals(sourceProvider string, anchor map[string]any, allowedPrincipals []string) bool {
	if len(allowedPrincipals) == 0 {
		return false
	}
	principalSet := make(map[string]struct{}, len(allowedPrincipals))
	for _, p := range allowedPrincipals {
		if t := strings.TrimSpace(p); t != "" {
			principalSet[t] = struct{}{}
		}
	}
	if len(principalSet) == 0 {
		return false
	}
	prov := strings.ToLower(strings.TrimSpace(sourceProvider))
	isVFS := prov == "" || prov == "vfs" || prov == "kb"
	if anchor == nil {
		// Fail-closed for non-VFS external connector chunks; VFS chunks are verified by PathACL filter.
		return isVFS
	}
	raw, exists := anchor["allowed_principals"]
	if !exists || raw == nil {
		return isVFS
	}
	switch vals := raw.(type) {
	case []string:
		if len(vals) == 0 {
			return false
		}
		for _, v := range vals {
			t := strings.TrimSpace(v)
			if t == "*" {
				return true
			}
			if _, ok := principalSet[t]; ok {
				return true
			}
		}
		return false
	case []any:
		if len(vals) == 0 {
			return false
		}
		for _, item := range vals {
			if s, ok := item.(string); ok {
				t := strings.TrimSpace(s)
				if t == "*" {
					return true
				}
				if _, ok := principalSet[t]; ok {
					return true
				}
			}
		}
		return false
	default:
		return false
	}
}

func (s *Service) executeNotifyStep(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	var cfg struct {
		DigestByUser        bool           `json:"digest_by_user"`
		DigestWindowSeconds int            `json:"digest_window_seconds"`
		DigestWindow        string         `json:"digest_window"`
		Recipient           string         `json:"recipient"`
		UserID              string         `json:"user_id"`
		Title               string         `json:"title"`
		Message             string         `json:"message"`
		Body                string         `json:"body"`
		Metadata            map[string]any `json:"metadata"`
	}
	_ = json.Unmarshal(config, &cfg)

	// Anti-storm guardrail #3: digest_by_user coalesces multiple alerts to the same recipient.
	if cfg.DigestByUser && s.digest != nil {
		recipient := strings.TrimSpace(cfg.Recipient)
		if recipient == "" {
			recipient = strings.TrimSpace(cfg.UserID)
		}
		if recipient == "" {
			recipient = "default"
		}
		window := time.Duration(cfg.DigestWindowSeconds) * time.Second
		if window <= 0 && strings.TrimSpace(cfg.DigestWindow) != "" {
			if d, err := time.ParseDuration(strings.TrimSpace(cfg.DigestWindow)); err == nil && d > 0 {
				window = d
			}
		}
		title := strings.TrimSpace(cfg.Title)
		if title == "" {
			title = sc.WorkflowName
		}
		body := strings.TrimSpace(cfg.Body)
		if body == "" {
			body = strings.TrimSpace(cfg.Message)
		}
		count := s.digest.Add(DigestItem{
			WorkflowID:   sc.WorkflowID,
			WorkflowName: sc.WorkflowName,
			RunID:        sc.RunID,
			Recipient:    recipient,
			Title:        title,
			Body:         body,
			Metadata:     cfg.Metadata,
			QueuedAt:     s.now(),
		}, window)

		out, _ := json.Marshal(map[string]any{
			"buffered":       true,
			"digest_by_user": true,
			"recipient":      recipient,
			"pending_count":  count,
		})
		return out, nil
	}

	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return nil, pauseErr
	}
	return s.executor.Notify(ctx, sc, config)
}
