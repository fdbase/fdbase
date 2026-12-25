package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// DAGWave represents a single topological execution barrier inside an opt-in DAG workflow.
// Steps within the same non-barrier wave have zero dependencies on one another and execute
// concurrently with bounded goroutines. Every approval_gate step always occupies its own
// singleton wave (IsApprovalBarrier=true) so 0-RAM HITL suspension and resume stay strictly
// isolated from parallel siblings.
type DAGWave struct {
	WaveIndex         int
	StepIndices       []int
	IsApprovalBarrier bool
}

// DAGPlan is the validated, cycle-free topological wave partition of an opt-in DAG workflow.
type DAGPlan struct {
	Waves      []DAGWave
	stepToWave map[int]int
}

// WaveOfStep returns the wave index containing stepIndex, or -1 if out of range.
func (p DAGPlan) WaveOfStep(stepIndex int) int {
	if p.stepToWave == nil {
		return -1
	}
	w, ok := p.stepToWave[stepIndex]
	if !ok {
		return -1
	}
	return w
}

// hasExplicitDAG reports whether any step explicitly opts into DAG wave execution via
// `depends_on` or `parallel_group`. Workflows returning false MUST run strictly sequentially.
func hasExplicitDAG(steps []WorkflowStep) bool {
	for _, st := range steps {
		if len(st.DependsOn) > 0 || strings.TrimSpace(st.ParallelGroup) != "" {
			return true
		}
	}
	return false
}

// BuildDAGPlan validates an opt-in DAG workflow (rejecting duplicate step keys, unknown
// depends_on references, self-dependencies, and cycles) and topologically partitions steps
// into deterministic concurrent waves respecting approval_gate as a strict singleton barrier.
func BuildDAGPlan(steps []WorkflowStep) (DAGPlan, error) {
	n := len(steps)
	if n == 0 {
		return DAGPlan{Waves: []DAGWave{}, stepToWave: map[int]int{}}, nil
	}

	keyToIdx := make(map[string]int, n)
	hasAnyDependsOn := false
	for i, st := range steps {
		key := stepOutputKey(st, i)
		if prevIdx, exists := keyToIdx[key]; exists {
			return DAGPlan{}, fmt.Errorf("%w: duplicate step key %q at steps[%d] and steps[%d] in DAG workflow", ErrInvalidInput, key, prevIdx, i)
		}
		keyToIdx[key] = i
		if len(st.DependsOn) > 0 {
			hasAnyDependsOn = true
		}
	}

	adj := make([][]int, n)
	inDegree := make([]int, n)
	edgeSeen := make(map[[2]int]struct{}, n*2)
	addEdge := func(from, to int) {
		edge := [2]int{from, to}
		if _, dup := edgeSeen[edge]; dup {
			return
		}
		edgeSeen[edge] = struct{}{}
		adj[from] = append(adj[from], to)
		inDegree[to]++
	}

	if hasAnyDependsOn {
		for i, st := range steps {
			for _, rawDep := range st.DependsOn {
				depKey := strings.TrimSpace(rawDep)
				if depKey == "" {
					return DAGPlan{}, fmt.Errorf("%w: steps[%d] has empty depends_on entry", ErrInvalidInput, i)
				}
				depIdx, ok := keyToIdx[depKey]
				if !ok {
					return DAGPlan{}, fmt.Errorf("%w: steps[%d] depends_on unknown step %q", ErrInvalidInput, i, depKey)
				}
				if depIdx == i {
					return DAGPlan{}, fmt.Errorf("%w: steps[%d] (%q) cannot depend on itself", ErrInvalidInput, i, depKey)
				}
				addEdge(depIdx, i)
			}
		}
	} else {
		// parallel_group-only workflow: partition contiguous non-gate steps sharing the same
		// non-empty parallel_group into concurrent blocks, with sequential barrier edges between
		// adjacent blocks. Every approval_gate always forms its own singleton barrier block.
		var blocks [][]int
		for i, st := range steps {
			pg := strings.TrimSpace(st.ParallelGroup)
			if st.Type == StepTypeApprovalGate || pg == "" {
				blocks = append(blocks, []int{i})
				continue
			}
			if len(blocks) > 0 {
				prevBlock := blocks[len(blocks)-1]
				prevStep := steps[prevBlock[0]]
				if prevStep.Type != StepTypeApprovalGate && strings.TrimSpace(prevStep.ParallelGroup) == pg {
					blocks[len(blocks)-1] = append(blocks[len(blocks)-1], i)
					continue
				}
			}
			blocks = append(blocks, []int{i})
		}
		for b := 1; b < len(blocks); b++ {
			for _, prevIdx := range blocks[b-1] {
				for _, curIdx := range blocks[b] {
					addEdge(prevIdx, curIdx)
				}
			}
		}
	}

	// Kahn's topological wave partitioning:
	// - Maintain ready queue split into non-gate nodes and approval_gate barrier nodes.
	// - Schedule all currently ready non-gate nodes into a single concurrent wave.
	// - When no non-gate nodes are ready, schedule the earliest ready approval_gate as its own
	//   singleton wave barrier so no sibling ever races with 0-RAM HITL suspension/resume.
	var readyNonGates []int
	var readyGates []int
	for i := 0; i < n; i++ {
		if inDegree[i] == 0 {
			if steps[i].Type == StepTypeApprovalGate {
				readyGates = append(readyGates, i)
			} else {
				readyNonGates = append(readyNonGates, i)
			}
		}
	}

	waves := make([]DAGWave, 0, n)
	stepToWave := make(map[int]int, n)
	scheduled := 0

	for len(readyNonGates) > 0 || len(readyGates) > 0 {
		var waveIndices []int
		isGateBarrier := false
		if len(readyNonGates) > 0 {
			sort.Ints(readyNonGates)
			waveIndices = readyNonGates
			readyNonGates = nil
		} else {
			sort.Ints(readyGates)
			waveIndices = []int{readyGates[0]}
			readyGates = readyGates[1:]
			isGateBarrier = true
		}

		waveIdx := len(waves)
		waves = append(waves, DAGWave{
			WaveIndex:         waveIdx,
			StepIndices:       waveIndices,
			IsApprovalBarrier: isGateBarrier,
		})
		for _, idx := range waveIndices {
			stepToWave[idx] = waveIdx
			scheduled++
			for _, next := range adj[idx] {
				inDegree[next]--
				if inDegree[next] == 0 {
					if steps[next].Type == StepTypeApprovalGate {
						readyGates = append(readyGates, next)
					} else {
						readyNonGates = append(readyNonGates, next)
					}
				}
			}
		}
	}

	if scheduled < n {
		var cycleKeys []string
		for i := 0; i < n; i++ {
			if inDegree[i] > 0 {
				cycleKeys = append(cycleKeys, stepOutputKey(steps[i], i))
			}
		}
		return DAGPlan{}, fmt.Errorf("%w: workflow DAG contains a cycle involving [%s]", ErrInvalidInput, strings.Join(cycleKeys, ", "))
	}

	return DAGPlan{Waves: waves, stepToWave: stepToWave}, nil
}

// executeDAGFromWaveEx executes an opt-in DAG workflow wave-by-wave starting at startWave.
// Singleton waves run inline without goroutine overhead; multi-step waves run concurrently
// with bounded goroutines and coalesce all node + incremental context_json updates into 2 RTTs/wave.
func (s *Service) executeDAGFromWaveEx(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	plan DAGPlan,
	startWave int,
	outputs map[string]json.RawMessage,
	dryRun bool,
) (WorkflowRunWithNodes, error) {
	if outputs == nil {
		outputs = make(map[string]json.RawMessage)
	}

	runMarkedDone := false
	for w := startWave; w < len(plan.Waves); w++ {
		wave := plan.Waves[w]
		isFinalWave := w == len(plan.Waves)-1

		// Singleton wave (including every approval_gate barrier).
		if len(wave.StepIndices) == 1 {
			stepIdx := wave.StepIndices[0]
			step := wf.Steps[stepIdx]
			res, done, stopRun, err := s.executeDAGSingletonWave(ctx, wf, &run, plan, w, stepIdx, step, outputs, dryRun, isFinalWave)
			if err != nil || done {
				return res, err
			}
			if isFinalWave && !stopRun {
				runMarkedDone = true
			}
			if stopRun {
				break
			}
			continue
		}

		// Multi-node concurrent wave.
		res, done, stopRun, err := s.executeDAGConcurrentWave(ctx, wf, &run, plan, w, outputs, dryRun, isFinalWave)
		if err != nil || done {
			return res, err
		}
		if isFinalWave && !stopRun {
			runMarkedDone = true
		}
		if stopRun {
			break
		}
	}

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
			s.markRunFailedBestEffort(ctx, run, &wf, fmt.Sprintf("mark DAG run succeeded: %v", err))
			return WorkflowRunWithNodes{}, fmt.Errorf("workflows: mark DAG run succeeded: %w", err)
		}
	}

	run.Status = RunStatusSucceeded
	run.CurrentStepIndex = len(wf.Steps)
	s.publishRunEvent(ctx, "ext.workflows.run.completed", wf, run)
	return s.GetRunWithNodes(ctx, run.ID)
}

func (s *Service) executeDAGSingletonWave(
	ctx context.Context,
	wf Workflow,
	run *WorkflowRun,
	plan DAGPlan,
	waveIdx int,
	stepIdx int,
	step WorkflowStep,
	outputs map[string]json.RawMessage,
	dryRun bool,
	isFinalWave bool,
) (WorkflowRunWithNodes, bool, bool, error) {
	rawCfg, err := normalizeJSONObject("step.config", step.Config)
	if err != nil {
		res, fErr := s.failRun(ctx, wf, *run, stepIdx, "", err)
		return res, true, false, fErr
	}

	sc := StepContext{
		OrgID:                 wf.OrgID,
		SpaceID:               wf.SpaceID,
		SpaceSlug:             wf.SpaceSlug,
		WorkflowID:            wf.ID,
		WorkflowName:          wf.Name,
		RunID:                 run.ID,
		StepIndex:             stepIdx,
		StepID:                step.ID,
		StepName:              step.Name,
		RunAsServicePrincipal: wf.RunAsServicePrincipal,
		Depth:                 run.Depth,
		TriggerEvent:          run.TriggerEvent,
		PreviousOutputs:       snapshotOutputsMap(outputs),
	}
	stepCfg := InterpolateStepConfig(rawCfg, sc)
	run.CurrentStepIndex = stepIdx

	if step.Type == StepTypeApprovalGate && !dryRun {
		nodeID, err := s.startStepNode(ctx, run.ID, stepIdx, step.Type, stepCfg, 1)
		if err != nil {
			s.markRunFailedBestEffort(ctx, *run, &wf, err.Error())
			return WorkflowRunWithNodes{}, true, false, err
		}

		req := buildApprovalCreateRequest(wf, *run, stepIdx, step, stepCfg)
		stepCtx, stepCancel, stepDur := s.withStepTimeout(ctx)
		approvalID, out, execErr := s.executor.CreateApproval(stepCtx, sc, req)
		stepTimedOut := errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
		stepCancel()
		if execErr != nil {
			if stepTimedOut {
				execErr = fmt.Errorf("step %d (%s) timed out after %s: %w", stepIdx, step.Type, stepDur, execErr)
			}
			res, fErr := s.failRun(ctx, wf, *run, stepIdx, nodeID, execErr)
			return res, true, false, fErr
		}
		if stepTimedOut {
			res, fErr := s.failRun(ctx, wf, *run, stepIdx, nodeID, fmt.Errorf("step %d (%s) timed out after %s: %w", stepIdx, step.Type, stepDur, context.DeadlineExceeded))
			return res, true, false, fErr
		}
		approvalID = strings.TrimSpace(approvalID)
		if approvalID == "" {
			res, fErr := s.failRun(ctx, wf, *run, stepIdx, nodeID, errors.New("approval executor returned empty approval_id"))
			return res, true, false, fErr
		}

		outNorm := normalizeApprovalGateOutput(approvalID, out)
		outKey := stepOutputKey(step, stepIdx)
		outputs[outKey] = outNorm
		ctxPatch := marshalOutputPatch(outKey, outNorm)
		if err := s.persistApprovalSuspensionTx(ctx, nodeID, run.ID, stepIdx, approvalID, outNorm, ctxPatch); err != nil {
			return WorkflowRunWithNodes{}, true, false, err
		}

		run.Status = RunStatusWaitingApproval
		run.WaitingApprovalID = approvalID
		s.publishRunEvent(ctx, "ext.workflows.run.waiting_approval", wf, *run)
		res, gErr := s.GetRunWithNodes(ctx, run.ID)
		return res, true, false, gErr
	}

	if step.Type == StepTypeCondition {
		condRes, condErr := evaluateConditionStep(stepCfg)
		if condErr != nil {
			persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			_ = s.persistConditionStepFailed(persistCtx, run.ID, stepIdx, stepCfg, emptyJSONObject, condErr.Error())
			cancel()
			run.Status = RunStatusFailed
			run.Error = condErr.Error()
			s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, *run)
			res, gErr := s.GetRunWithNodes(ctx, run.ID)
			return res, true, false, gErr
		}
		outKey := stepOutputKey(step, stepIdx)
		outputs[outKey] = condRes.Output
		ctxPatch := marshalOutputPatch(outKey, condRes.Output)
		if !condRes.Matched && condRes.OnFalse == "fail" {
			failMsg := condRes.FailMessage
			if failMsg == "" {
				failMsg = fmt.Sprintf("condition step %d evaluated to false", stepIdx)
			}
			persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			_ = s.persistConditionStepFailed(persistCtx, run.ID, stepIdx, stepCfg, condRes.Output, failMsg)
			cancel()
			run.Status = RunStatusFailed
			run.Error = failMsg
			s.publishRunEvent(ctx, "ext.workflows.run.failed", wf, *run)
			res, gErr := s.GetRunWithNodes(ctx, run.ID)
			return res, true, false, gErr
		}

		markDone := isFinalWave
		nextIdx := stepIdx
		if markDone {
			nextIdx = len(wf.Steps)
		}
		if err := s.persistConditionStep(ctx, run.ID, stepIdx, nextIdx, stepCfg, condRes.Output, ctxPatch, markDone); err != nil {
			s.markRunFailedBestEffort(ctx, *run, &wf, fmt.Sprintf("persist condition step transition: %v", err))
			return WorkflowRunWithNodes{}, true, false, err
		}
		if !condRes.Matched && condRes.OnFalse == "stop" {
			var skipped []skippedNodeRecord
			for remW := waveIdx + 1; remW < len(plan.Waves); remW++ {
				for _, remIdx := range plan.Waves[remW].StepIndices {
					skipped = append(skipped, buildSkippedNodeRecord(remIdx, wf.Steps[remIdx], "condition evaluated to false (stop)"))
				}
			}
			s.recordSkippedNodesBatch(ctx, run.ID, skipped)
			return WorkflowRunWithNodes{}, false, true, nil
		}
		return WorkflowRunWithNodes{}, false, false, nil
	}

	maxRetries, baseBackoff := resolveStepRetryPolicy(step, stepCfg)
	var (
		nodeID  string
		stepOut json.RawMessage
		execErr error
	)
	for attempt := 1; attempt <= maxRetries+1; attempt++ {
		nodeID, err = s.startStepNode(ctx, run.ID, stepIdx, step.Type, stepCfg, attempt)
		if err != nil {
			s.markRunFailedBestEffort(ctx, *run, &wf, err.Error())
			return WorkflowRunWithNodes{}, true, false, err
		}
		if dryRun {
			stepOut, execErr = s.simulateStepDryRun(ctx, sc, step, stepCfg)
		} else {
			stepOut, execErr = s.executeStandardStep(ctx, sc, stepIdx, step, stepCfg)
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
				res, fErr := s.failRun(ctx, wf, *run, stepIdx, "", ctx.Err())
				return res, true, false, fErr
			case <-timer.C:
			}
			continue
		}
		res, fErr := s.failRun(ctx, wf, *run, stepIdx, nodeID, execErr)
		return res, true, false, fErr
	}

	stepOutNorm, err := normalizeJSONObject("step_output", stepOut)
	if err != nil {
		stepOutNorm = emptyJSONObject
	}
	outKey := stepOutputKey(step, stepIdx)
	outputs[outKey] = stepOutNorm
	ctxPatch := marshalOutputPatch(outKey, stepOutNorm)

	nextIdx := stepIdx
	if isFinalWave {
		nextIdx = len(wf.Steps)
	}
	if err := s.persistStepSucceeded(ctx, nodeID, run.ID, nextIdx, stepOutNorm, ctxPatch, isFinalWave); err != nil {
		s.markRunFailedBestEffort(ctx, *run, &wf, fmt.Sprintf("persist step transition: %v", err))
		return WorkflowRunWithNodes{}, true, false, err
	}
	return WorkflowRunWithNodes{}, false, false, nil
}

type waveNodeOutcome struct {
	stepIndex int
	nodeID    string
	outputKey string
	output    json.RawMessage
	stopRun   bool
	err       error
}

func (s *Service) executeDAGConcurrentWave(
	ctx context.Context,
	wf Workflow,
	run *WorkflowRun,
	plan DAGPlan,
	waveIdx int,
	outputs map[string]json.RawMessage,
	dryRun bool,
	isFinalWave bool,
) (WorkflowRunWithNodes, bool, bool, error) {
	wave := plan.Waves[waveIdx]
	waveSize := len(wave.StepIndices)

	// Freeze one read-only output snapshot shared safely by all goroutines in this wave.
	frozenOutputs := snapshotOutputsMap(outputs)

	stepIndices := make([]int, waveSize)
	stepTypes := make([]string, waveSize)
	stepInputs := make([]string, waveSize)
	stepCfgs := make([]json.RawMessage, waveSize)
	stepContexts := make([]StepContext, waveSize)

	for slot, stepIdx := range wave.StepIndices {
		step := wf.Steps[stepIdx]
		rawCfg, err := normalizeJSONObject("step.config", step.Config)
		if err != nil {
			res, fErr := s.failRun(ctx, wf, *run, stepIdx, "", err)
			return res, true, false, fErr
		}
		sc := StepContext{
			OrgID:                 wf.OrgID,
			SpaceID:               wf.SpaceID,
			SpaceSlug:             wf.SpaceSlug,
			WorkflowID:            wf.ID,
			WorkflowName:          wf.Name,
			RunID:                 run.ID,
			StepIndex:             stepIdx,
			StepID:                step.ID,
			StepName:              step.Name,
			RunAsServicePrincipal: wf.RunAsServicePrincipal,
			Depth:                 run.Depth,
			TriggerEvent:          run.TriggerEvent,
			PreviousOutputs:       frozenOutputs,
		}
		cfg := InterpolateStepConfig(rawCfg, sc)
		stepIndices[slot] = stepIdx
		stepTypes[slot] = step.Type
		stepInputs[slot] = string(cfg)
		stepCfgs[slot] = cfg
		stepContexts[slot] = sc
	}

	// Single CTE starts all nodes in this wave and updates current_step_index.
	firstIdx := wave.StepIndices[0]
	nodeIDByStep, err := s.startWaveNodes(ctx, run.ID, firstIdx, stepIndices, stepTypes, stepInputs)
	if err != nil {
		s.markRunFailedBestEffort(ctx, *run, &wf, err.Error())
		return WorkflowRunWithNodes{}, true, false, err
	}
	run.CurrentStepIndex = firstIdx

	outcomes := make([]waveNodeOutcome, waveSize)
	waveCtx, waveCancel := context.WithCancel(ctx)
	defer waveCancel()

	maxConc := s.resolveMaxWaveConcurrency()
	if maxConc > waveSize {
		maxConc = waveSize
	}
	sem := make(chan struct{}, maxConc)
	var wg sync.WaitGroup

	for slot := 0; slot < waveSize; slot++ {
		stepIdx := wave.StepIndices[slot]
		step := wf.Steps[stepIdx]
		sc := stepContexts[slot]
		stepCfg := stepCfgs[slot]
		initialNodeID := nodeIDByStep[stepIdx]

		wg.Add(1)
		go func(slot, stepIdx int, step WorkflowStep, sc StepContext, stepCfg json.RawMessage, nodeID string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-waveCtx.Done():
				outcomes[slot] = waveNodeOutcome{
					stepIndex: stepIdx,
					nodeID:    nodeID,
					outputKey: stepOutputKey(step, stepIdx),
					err:       waveCtx.Err(),
				}
				return
			}

			out := waveNodeOutcome{
				stepIndex: stepIdx,
				nodeID:    nodeID,
				outputKey: stepOutputKey(step, stepIdx),
			}

			if step.Type == StepTypeCondition {
				condRes, condErr := evaluateConditionStep(stepCfg)
				if condErr != nil {
					out.err = condErr
					outcomes[slot] = out
					waveCancel()
					return
				}
				out.output = condRes.Output
				if !condRes.Matched && condRes.OnFalse == "fail" {
					failMsg := condRes.FailMessage
					if failMsg == "" {
						failMsg = fmt.Sprintf("condition step %d evaluated to false", stepIdx)
					}
					out.err = errors.New(failMsg)
					outcomes[slot] = out
					waveCancel()
					return
				}
				if !condRes.Matched && condRes.OnFalse == "stop" {
					out.stopRun = true
				}
				outcomes[slot] = out
				return
			}

			maxRetries, baseBackoff := resolveStepRetryPolicy(step, stepCfg)
			var (
				stepOut json.RawMessage
				execErr error
			)
			for attempt := 1; attempt <= maxRetries+1; attempt++ {
				if attempt > 1 {
					retryNodeID, insErr := s.startStepNode(waveCtx, run.ID, stepIdx, step.Type, stepCfg, attempt)
					if insErr != nil {
						// Previous attempt node was already marked failed; avoid overwriting it.
						out.nodeID = ""
						execErr = insErr
						break
					}
					out.nodeID = retryNodeID
				}
				if dryRun {
					stepOut, execErr = s.simulateStepDryRun(waveCtx, sc, step, stepCfg)
				} else {
					stepOut, execErr = s.executeStandardStep(waveCtx, sc, stepIdx, step, stepCfg)
				}
				if execErr == nil {
					break
				}
				if attempt <= maxRetries {
					_, _ = s.pool.Exec(context.WithoutCancel(waveCtx), `
						UPDATE workflow_node_runs
						SET status = 'failed', error = $2, finished_at = now()
						WHERE id = $1::uuid
					`, out.nodeID, execErr.Error())
					delay := boundedRetryDelay(baseBackoff, attempt)
					timer := time.NewTimer(delay)
					select {
					case <-waveCtx.Done():
						timer.Stop()
						// Attempt node was already persisted as failed; do not overwrite its error.
						out.nodeID = ""
						execErr = waveCtx.Err()
					case <-timer.C:
						continue
					}
				}
				break
			}

			if execErr != nil {
				out.err = execErr
				outcomes[slot] = out
				waveCancel()
				return
			}
			norm, nErr := normalizeJSONObject("step_output", stepOut)
			if nErr != nil {
				norm = emptyJSONObject
			}
			out.output = norm
			outcomes[slot] = out
		}(slot, stepIdx, step, sc, stepCfg, initialNodeID)
	}
	wg.Wait()

	// Inspect outcomes in deterministic ascending step_index order, prioritizing root-cause
	// step errors over secondary sibling cancellations triggered by waveCancel().
	firstFailIdx := -1
	var firstFailErr error
	for _, out := range outcomes {
		if out.err == nil {
			continue
		}
		isSecondaryCancel := errors.Is(out.err, context.Canceled) && ctx.Err() == nil
		if firstFailErr == nil {
			firstFailIdx = out.stepIndex
			firstFailErr = out.err
		} else if errors.Is(firstFailErr, context.Canceled) && ctx.Err() == nil && !isSecondaryCancel {
			firstFailIdx = out.stepIndex
			firstFailErr = out.err
		}
	}

	if firstFailErr != nil {
		persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()

		nodeIDs := make([]string, 0, waveSize)
		nodeStatuses := make([]string, 0, waveSize)
		nodeOuts := make([]string, 0, waveSize)
		nodeErrors := make([]string, 0, waveSize)
		patchEntries := make([]outputPatchEntry, 0, waveSize)

		for _, out := range outcomes {
			if out.nodeID == "" {
				continue
			}
			nodeIDs = append(nodeIDs, out.nodeID)
			if out.err != nil {
				nodeStatuses = append(nodeStatuses, NodeStatusFailed)
				if len(out.output) > 0 {
					nodeOuts = append(nodeOuts, string(out.output))
				} else {
					nodeOuts = append(nodeOuts, "{}")
				}
				nodeErrors = append(nodeErrors, out.err.Error())
			} else {
				nodeStatuses = append(nodeStatuses, NodeStatusSucceeded)
				val := out.output
				if len(val) == 0 {
					val = emptyJSONObject
				}
				nodeOuts = append(nodeOuts, string(val))
				nodeErrors = append(nodeErrors, "")
				outputs[out.outputKey] = val
				patchEntries = append(patchEntries, outputPatchEntry{Key: out.outputKey, Val: val})
			}
		}

		ctxPatch := marshalMultiOutputPatch(patchEntries)
		_ = s.persistWaveFailed(persistCtx, run.ID, firstFailIdx, firstFailErr.Error(), nodeIDs, nodeStatuses, nodeOuts, nodeErrors, ctxPatch)
		run.Status = RunStatusFailed
		run.CurrentStepIndex = firstFailIdx
		run.Error = firstFailErr.Error()
		s.publishRunEvent(persistCtx, "ext.workflows.run.failed", wf, *run)
		res, gErr := s.GetRunWithNodes(persistCtx, run.ID)
		return res, true, false, gErr
	}

	// All nodes in the wave succeeded: build one deterministic merged patch and persist in 1 CTE.
	nodeIDs := make([]string, waveSize)
	nodeOuts := make([]string, waveSize)
	patchEntries := make([]outputPatchEntry, waveSize)
	stopRun := false
	for i, out := range outcomes {
		val := out.output
		if len(val) == 0 {
			val = emptyJSONObject
		}
		outputs[out.outputKey] = val
		nodeIDs[i] = out.nodeID
		nodeOuts[i] = string(val)
		patchEntries[i] = outputPatchEntry{Key: out.outputKey, Val: val}
		if out.stopRun {
			stopRun = true
		}
	}

	ctxPatch := marshalMultiOutputPatch(patchEntries)
	markDone := isFinalWave && !stopRun
	nextStepIdx := wave.StepIndices[waveSize-1]
	if markDone {
		nextStepIdx = len(wf.Steps)
	}
	if err := s.persistWaveSucceeded(ctx, run.ID, nextStepIdx, nodeIDs, nodeOuts, ctxPatch, markDone); err != nil {
		s.markRunFailedBestEffort(ctx, *run, &wf, fmt.Sprintf("persist wave transition: %v", err))
		return WorkflowRunWithNodes{}, true, false, err
	}

	if stopRun {
		var skipped []skippedNodeRecord
		for remW := waveIdx + 1; remW < len(plan.Waves); remW++ {
			for _, remIdx := range plan.Waves[remW].StepIndices {
				skipped = append(skipped, buildSkippedNodeRecord(remIdx, wf.Steps[remIdx], "condition evaluated to false (stop)"))
			}
		}
		s.recordSkippedNodesBatch(ctx, run.ID, skipped)
		return WorkflowRunWithNodes{}, false, true, nil
	}

	return WorkflowRunWithNodes{}, false, false, nil
}

// dryRunDraftDAG simulates an unsaved opt-in DAG workflow draft in memory wave-by-wave.
func (s *Service) dryRunDraftDAG(
	ctx context.Context,
	wf Workflow,
	runID string,
	triggerEvent json.RawMessage,
	startedAt time.Time,
) (WorkflowRunWithNodes, error) {
	plan, err := BuildDAGPlan(wf.Steps)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	outputs := make(map[string]json.RawMessage, len(wf.Steps))
	nodes := make([]WorkflowNodeRun, 0, len(wf.Steps))
	finalStatus := RunStatusSucceeded
	finalErr := ""
	curStep := 0

	for w, wave := range plan.Waves {
		frozenOutputs := snapshotOutputsMap(outputs)
		waveFailed := false
		stopRun := false

		for _, stepIdx := range wave.StepIndices {
			curStep = stepIdx
			step := wf.Steps[stepIdx]
			stepStart := s.now()
			rawCfg, cfgErr := normalizeJSONObject("step.config", step.Config)
			if cfgErr != nil {
				finalStatus = RunStatusFailed
				finalErr = cfgErr.Error()
				waveFailed = true
				break
			}
			sc := StepContext{
				OrgID:                 wf.OrgID,
				SpaceID:               wf.SpaceID,
				SpaceSlug:             wf.SpaceSlug,
				WorkflowID:            wf.ID,
				WorkflowName:          wf.Name,
				RunID:                 runID,
				StepIndex:             stepIdx,
				StepID:                step.ID,
				StepName:              step.Name,
				RunAsServicePrincipal: wf.RunAsServicePrincipal,
				Depth:                 0,
				TriggerEvent:          triggerEvent,
				PreviousOutputs:       frozenOutputs,
			}
			stepCfg := InterpolateStepConfig(rawCfg, sc)

			if step.Type == StepTypeCondition {
				condRes, condErr := evaluateConditionStep(stepCfg)
				fin := s.now()
				if condErr != nil {
					nodes = append(nodes, WorkflowNodeRun{
						ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, StepType: step.Type,
						Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: emptyJSONObject,
						Attempt: 1, Error: condErr.Error(), StartedAt: stepStart, FinishedAt: &fin,
					})
					finalStatus = RunStatusFailed
					finalErr = condErr.Error()
					waveFailed = true
					break
				}
				outputs[stepOutputKey(step, stepIdx)] = condRes.Output
				if !condRes.Matched && condRes.OnFalse == "fail" {
					failMsg := condRes.FailMessage
					if failMsg == "" {
						failMsg = fmt.Sprintf("condition step %d evaluated to false", stepIdx)
					}
					nodes = append(nodes, WorkflowNodeRun{
						ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, StepType: step.Type,
						Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: condRes.Output,
						Attempt: 1, Error: failMsg, StartedAt: stepStart, FinishedAt: &fin,
					})
					finalStatus = RunStatusFailed
					finalErr = failMsg
					waveFailed = true
					break
				}
				nodes = append(nodes, WorkflowNodeRun{
					ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, StepType: step.Type,
					Status: NodeStatusSucceeded, InputJSON: stepCfg, OutputJSON: condRes.Output,
					Attempt: 1, StartedAt: stepStart, FinishedAt: &fin,
				})
				if !condRes.Matched && condRes.OnFalse == "stop" {
					stopRun = true
				}
				continue
			}

			out, simErr := s.simulateStepDryRun(ctx, sc, step, stepCfg)
			fin := s.now()
			if simErr != nil {
				nodes = append(nodes, WorkflowNodeRun{
					ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, StepType: step.Type,
					Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: emptyJSONObject,
					Attempt: 1, Error: simErr.Error(), StartedAt: stepStart, FinishedAt: &fin,
				})
				finalStatus = RunStatusFailed
				finalErr = simErr.Error()
				waveFailed = true
				break
			}
			outputs[stepOutputKey(step, stepIdx)] = out
			nodes = append(nodes, WorkflowNodeRun{
				ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, StepType: step.Type,
				Status: NodeStatusSucceeded, InputJSON: stepCfg, OutputJSON: out,
				Attempt: 1, StartedAt: stepStart, FinishedAt: &fin,
			})
		}

		if waveFailed {
			break
		}
		if stopRun {
			for remW := w + 1; remW < len(plan.Waves); remW++ {
				for _, remIdx := range plan.Waves[remW].StepIndices {
					skipOut, _ := json.Marshal(map[string]any{"skipped": true, "reason": "condition evaluated to false (stop)", "dry_run": true})
					tNow := s.now()
					nodes = append(nodes, WorkflowNodeRun{
						ID: uuid.NewString(), RunID: runID, StepIndex: remIdx, StepType: wf.Steps[remIdx].Type,
						Status: NodeStatusSkipped, InputJSON: emptyJSONObject, OutputJSON: skipOut,
						Attempt: 1, StartedAt: tNow, FinishedAt: &tNow,
					})
				}
			}
			break
		}
	}

	finishedAt := s.now()
	if finalStatus == RunStatusSucceeded {
		curStep = len(wf.Steps)
	}
	return WorkflowRunWithNodes{
		WorkflowRun: WorkflowRun{
			ID:               runID,
			WorkflowID:       wf.ID,
			OrgID:            wf.OrgID,
			SpaceID:          wf.SpaceID,
			Status:           finalStatus,
			CurrentStepIndex: curStep,
			IsDryRun:         true,
			TriggerEvent:     triggerEvent,
			ContextJSON:      marshalOutputsMap(outputs),
			Error:            finalErr,
			StartedAt:        startedAt,
			FinishedAt:       &finishedAt,
			UpdatedAt:        finishedAt,
		},
		Nodes: nodes,
	}, nil
}
