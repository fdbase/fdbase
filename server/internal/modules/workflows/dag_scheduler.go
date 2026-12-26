package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

type edgeState string

const (
	edgeUnknown edgeState = "UNKNOWN"
	edgeTaken   edgeState = "TAKEN"
	edgeSkipped edgeState = "SKIPPED"

	defaultDAGConcurrency = 8
	maxDAGConcurrency     = 16
	defaultDAGMaxSteps    = 200
)

// dagFrontierState is the serializable snapshot persisted into workflow_runs.frontier_json
// whenever a DAG run suspends on one or more 0-RAM waits.
type dagFrontierState struct {
	EdgeStates     map[string]edgeState `json:"edge_states"`
	CompletedNodes map[string]bool      `json:"completed_nodes"`
	SkippedNodes   map[string]bool      `json:"skipped_nodes"`
	WaitingNodes   map[string]string    `json:"waiting_nodes"` // node_id -> wait_kind
	Vars           map[string]any       `json:"vars,omitempty"`
	HadErrorBranch bool                 `json:"had_error_branch,omitempty"`
	ExecutedSteps  int                  `json:"executed_steps,omitempty"`
}

// GraphExecInput controls direct in-memory or persisted DAG execution.
type GraphExecInput struct {
	TriggerEvent json.RawMessage
	PinData      map[string]json.RawMessage
	SeedOutputs  map[string]json.RawMessage
	TargetNodeID string
	DirtyNodes   []string
	DryRun       bool
	Persist      bool
	ResumeWaits  []WorkflowRunWait
	InitialState *dagFrontierState
}

type dagTask struct {
	nodeID        string
	attempt       int
	triggerHandle string
}

type dagWorkerResult struct {
	nodeID        string
	attempt       int
	triggerHandle string
	outcome       nodeExecOutcome
	err           error
	startedAt     time.Time
	finishedAt    time.Time
	inputCfg      json.RawMessage
}

// ExecuteGraphInMemory runs a WorkflowGraph purely in memory (zero DB dependency) using the
// full concurrent 3-state-edge DAG scheduler. Ideal for draft dry-runs and unit tests.
func (s *Service) ExecuteGraphInMemory(
	ctx context.Context,
	wf Workflow,
	graph WorkflowGraph,
	in GraphExecInput,
) (WorkflowRunWithNodes, error) {
	norm := NormalizeWorkflowGraph(graph)
	if err := ValidateWorkflowGraph(norm); err != nil {
		return WorkflowRunWithNodes{}, err
	}
	trigEvt, err := normalizeJSONObject("trigger_event", in.TriggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	now := s.now()
	run := WorkflowRun{
		ID:            uuid.NewString(),
		WorkflowID:    wf.ID,
		OrgID:         wf.OrgID,
		SpaceID:       wf.SpaceID,
		Status:        RunStatusRunning,
		EngineVersion: 2,
		IsDryRun:      in.DryRun,
		IsPartialRun:  strings.TrimSpace(in.TargetNodeID) != "",
		TargetNodeID:  strings.TrimSpace(in.TargetNodeID),
		TriggerEvent:  trigEvt,
		StartedAt:     now,
		UpdatedAt:     now,
	}
	in.Persist = false
	return s.executeDAG(ctx, wf, run, norm, in)
}

// PartialRunWorkflow executes only the minimal ancestor subgraph leading to target_node_id,
// reusing upstream outputs from base_run_id (outside dirty_nodes) and short-circuiting any node
// that has Pin Data configured on the node or supplied in PartialRunInput.PinData.
func (s *Service) PartialRunWorkflow(ctx context.Context, workflowID string, in PartialRunInput) (WorkflowRunWithNodes, error) {
	targetID := strings.TrimSpace(in.TargetNodeID)
	if targetID == "" {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: target_node_id is required", ErrInvalidInput)
	}

	wf, err := s.GetWorkflow(ctx, workflowID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	var graph WorkflowGraph
	if in.Graph != nil && len(in.Graph.Nodes) > 0 {
		graph = NormalizeWorkflowGraph(*in.Graph)
	} else {
		graph = EffectiveGraph(wf)
	}
	if err := ValidateWorkflowGraph(graph); err != nil {
		return WorkflowRunWithNodes{}, err
	}

	triggerEvent := in.TriggerEvent
	seedOutputs := make(map[string]json.RawMessage)
	if baseID := strings.TrimSpace(in.BaseRunID); baseID != "" && s.pool != nil {
		baseRun, err := s.GetRunWithNodesForOrg(ctx, wf.OrgID, baseID)
		if err != nil {
			return WorkflowRunWithNodes{}, err
		}
		if baseRun.WorkflowID != wf.ID || baseRun.SpaceID != wf.SpaceID || baseRun.OrgID != wf.OrgID {
			return WorkflowRunWithNodes{}, ErrNotFound
		}
		if len(triggerEvent) == 0 {
			triggerEvent = baseRun.TriggerEvent
		}
		prev := unmarshalOutputsMap(baseRun.ContextJSON)
		dirtySet := computeDirtyDownstream(graph, in.DirtyNodes, targetID)
		for k, v := range prev {
			if !dirtySet[k] {
				seedOutputs[k] = v
			}
		}
	}

	triggerEvent, err = normalizeJSONObject("trigger_event", triggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	pinJSON := json.RawMessage(`{}`)
	if len(in.PinData) > 0 {
		if b, mErr := json.Marshal(in.PinData); mErr == nil {
			pinJSON = b
		}
	}

	run, err := s.insertDAGWorkflowRun(ctx, wf, RunStatusRunning, 0, "", triggerEvent, graph, pinJSON, in.DryRun, in.BaseRunID, true, targetID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	return s.executeDAG(ctx, wf, run, graph, GraphExecInput{
		TriggerEvent: triggerEvent,
		PinData:      in.PinData,
		SeedOutputs:  seedOutputs,
		TargetNodeID: targetID,
		DirtyNodes:   in.DirtyNodes,
		DryRun:       in.DryRun,
		Persist:      s.pool != nil,
	})
}

func (s *Service) runSubgraphInMemory(
	ctx context.Context,
	wf Workflow,
	parentRun WorkflowRun,
	subGraph WorkflowGraph,
	seedOutputs map[string]json.RawMessage,
	frameVars map[string]any,
	loopItem any,
	loopIndex int,
	dryRun bool,
) (map[string]any, error) {
	out, _, err := s.runSubgraphWithVars(ctx, wf, parentRun, subGraph, seedOutputs, frameVars, loopItem, loopIndex, dryRun)
	return out, err
}

func (s *Service) runSubgraphWithVars(
	ctx context.Context,
	wf Workflow,
	parentRun WorkflowRun,
	subGraph WorkflowGraph,
	seedOutputs map[string]json.RawMessage,
	frameVars map[string]any,
	loopItem any,
	loopIndex int,
	dryRun bool,
) (map[string]any, map[string]any, error) {
	res, finalVars, err := s.runDAGCore(ctx, wf, parentRun, subGraph, GraphExecInput{
		TriggerEvent: parentRun.TriggerEvent,
		SeedOutputs:  seedOutputs,
		DryRun:       dryRun,
		Persist:      false,
	}, frameVars, loopItem, loopIndex)
	if err != nil {
		return nil, finalVars, err
	}
	if res.Status == RunStatusFailed {
		return nil, finalVars, errors.New(res.Error)
	}
	parsed := make(map[string]any)
	_ = json.Unmarshal(res.ContextJSON, &parsed)
	return parsed, finalVars, nil
}

func (s *Service) executeDAG(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	graph WorkflowGraph,
	in GraphExecInput,
) (WorkflowRunWithNodes, error) {
	res, _, err := s.runDAGCore(ctx, wf, run, graph, in, nil, nil, 0)
	return res, err
}

// runDAGCore is the single-goroutine Actor Dispatcher + bounded WorkerPool DAG scheduler.
// All mutations to edgeStates, node completion sets, vars, and retry timers happen strictly
// on the dispatcher goroutine (zero lock contention). Retries use non-blocking time.AfterFunc.
func (s *Service) runDAGCore(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	fullGraph WorkflowGraph,
	in GraphExecInput,
	initialVars map[string]any,
	loopItem any,
	loopIndex int,
) (WorkflowRunWithNodes, map[string]any, error) {
	// Extract top-level graph (container children are executed inside their parent container).
	graph := extractTopLevelGraph(fullGraph)

	// Partial execution: prune to minimal ancestor subgraph reaching TargetNodeID.
	if targetID := strings.TrimSpace(in.TargetNodeID); targetID != "" {
		pruned, err := pruneGraphForTarget(graph, targetID)
		if err != nil {
			return WorkflowRunWithNodes{}, nil, err
		}
		graph = pruned
	}

	nodeMap := make(map[string]WorkflowNode, len(graph.Nodes))
	nodeOrder := make(map[string]int, len(graph.Nodes))
	inEdges := make(map[string][]WorkflowEdge, len(graph.Nodes))
	outEdges := make(map[string][]WorkflowEdge, len(graph.Nodes))
	for i, n := range graph.Nodes {
		nodeMap[n.ID] = n
		nodeOrder[n.ID] = i
	}
	for _, e := range graph.Edges {
		outEdges[e.Source] = append(outEdges[e.Source], e)
		inEdges[e.Target] = append(inEdges[e.Target], e)
	}

	state := &dagFrontierState{
		EdgeStates:     make(map[string]edgeState, len(graph.Edges)),
		CompletedNodes: make(map[string]bool, len(graph.Nodes)),
		SkippedNodes:   make(map[string]bool, len(graph.Nodes)),
		WaitingNodes:   make(map[string]string),
		Vars:           make(map[string]any),
	}
	for _, e := range graph.Edges {
		state.EdgeStates[e.ID] = edgeUnknown
	}
	if in.InitialState != nil {
		for k, v := range in.InitialState.EdgeStates {
			state.EdgeStates[k] = v
		}
		for k, v := range in.InitialState.CompletedNodes {
			state.CompletedNodes[k] = v
		}
		for k, v := range in.InitialState.SkippedNodes {
			state.SkippedNodes[k] = v
		}
		for k, v := range in.InitialState.WaitingNodes {
			state.WaitingNodes[k] = v
		}
		for k, v := range in.InitialState.Vars {
			state.Vars[k] = v
		}
		state.HadErrorBranch = in.InitialState.HadErrorBranch
		state.ExecutedSteps = in.InitialState.ExecutedSteps
	}
	for k, v := range initialVars {
		state.Vars[k] = v
	}

	outputs := cloneOutputsMap(in.SeedOutputs)
	if outputs == nil {
		outputs = make(map[string]json.RawMessage)
	}

	// Merge node-level PinData with request-level PinData (request takes precedence).
	pinMap := make(map[string]json.RawMessage)
	for _, n := range graph.Nodes {
		if len(n.PinData) > 0 && string(n.PinData) != "null" {
			pinMap[n.ID] = n.PinData
		}
	}
	for k, v := range in.PinData {
		if len(v) > 0 && string(v) != "null" {
			pinMap[k] = v
		}
	}

	maxConcurrency := defaultDAGConcurrency
	maxSteps := defaultDAGMaxSteps
	if fullGraph.Settings != nil {
		if fullGraph.Settings.MaxConcurrency > 0 {
			maxConcurrency = fullGraph.Settings.MaxConcurrency
			if maxConcurrency > maxDAGConcurrency {
				maxConcurrency = maxDAGConcurrency
			}
		}
		if fullGraph.Settings.MaxSteps > 0 {
			maxSteps = fullGraph.Settings.MaxSteps
		}
	}

	recordedNodes := make([]WorkflowNodeRun, 0, len(graph.Nodes))
	recordedWaits := make([]WorkflowRunWait, 0)
	pendingNewWaits := make([]WorkflowRunWait, 0)
	inFlight := make(map[string]bool)
	queued := make(map[string]bool)
	readyQueue := make([]dagTask, 0, len(graph.Nodes))

	// Helper: propagate SKIPPED recursively down dead branches to avoid join deadlocks.
	var propagateSkip func(edge WorkflowEdge)
	var evaluateNodeReadiness func(nodeID string)

	propagateSkip = func(edge WorkflowEdge) {
		if state.EdgeStates[edge.ID] != edgeUnknown {
			return
		}
		state.EdgeStates[edge.ID] = edgeSkipped
		evaluateNodeReadiness(edge.Target)
	}

	evaluateNodeReadiness = func(nodeID string) {
		if state.CompletedNodes[nodeID] || state.SkippedNodes[nodeID] || inFlight[nodeID] || queued[nodeID] {
			return
		}
		if _, isWaiting := state.WaitingNodes[nodeID]; isWaiting {
			return
		}
		node, ok := nodeMap[nodeID]
		if !ok {
			return
		}
		incoming := inEdges[nodeID]
		if len(incoming) == 0 {
			queued[nodeID] = true
			readyQueue = append(readyQueue, dagTask{nodeID: nodeID, attempt: 1, triggerHandle: "root"})
			return
		}

		jm, _ := NormalizeJoinMode(node.JoinMode)
		takenCount := 0
		unknownCount := 0
		firstTakenHandle := ""
		for _, e := range incoming {
			switch state.EdgeStates[e.ID] {
			case edgeTaken:
				takenCount++
				if firstTakenHandle == "" {
					firstTakenHandle = e.SourceHandle
				}
			case edgeUnknown:
				unknownCount++
			}
		}

		switch jm {
		case JoinModeAny:
			if takenCount >= 1 {
				queued[nodeID] = true
				readyQueue = append(readyQueue, dagTask{nodeID: nodeID, attempt: 1, triggerHandle: firstTakenHandle})
				return
			}
			if unknownCount == 0 && takenCount == 0 {
				state.SkippedNodes[nodeID] = true
				recordedNodes = append(recordedNodes, makeSkippedNodeRun(run.ID, nodeOrder[nodeID], node, "all incoming branches skipped"))
				for _, oe := range outEdges[nodeID] {
					propagateSkip(oe)
				}
			}
		case JoinModeNOfM:
			req := node.JoinRequired
			if req < 1 {
				req = 1
			}
			if takenCount >= req {
				queued[nodeID] = true
				readyQueue = append(readyQueue, dagTask{nodeID: nodeID, attempt: 1, triggerHandle: firstTakenHandle})
				return
			}
			if takenCount+unknownCount < req {
				state.SkippedNodes[nodeID] = true
				recordedNodes = append(recordedNodes, makeSkippedNodeRun(run.ID, nodeOrder[nodeID], node, "insufficient taken branches for n_of_m join"))
				for _, oe := range outEdges[nodeID] {
					propagateSkip(oe)
				}
			}
		default: // JoinModeAll
			if unknownCount > 0 {
				return
			}
			if takenCount > 0 {
				queued[nodeID] = true
				readyQueue = append(readyQueue, dagTask{nodeID: nodeID, attempt: 1, triggerHandle: firstTakenHandle})
				return
			}
			// All incoming edges are SKIPPED -> skip node & propagate downstream.
			state.SkippedNodes[nodeID] = true
			recordedNodes = append(recordedNodes, makeSkippedNodeRun(run.ID, nodeOrder[nodeID], node, "all incoming branches skipped"))
			for _, oe := range outEdges[nodeID] {
				propagateSkip(oe)
			}
		}
	}

	activateHandles := func(nodeID string, handles []string) {
		selected := make(map[string]bool, len(handles))
		for _, h := range handles {
			if h != "" {
				selected[h] = true
			}
		}
		for _, oe := range outEdges[nodeID] {
			if selected[oe.SourceHandle] {
				if state.EdgeStates[oe.ID] == edgeUnknown {
					state.EdgeStates[oe.ID] = edgeTaken
					evaluateNodeReadiness(oe.Target)
				}
			} else {
				propagateSkip(oe)
			}
		}
	}

	// Process resumed waits (if resuming from a 0-RAM suspension).
	var fatalErr error
	for _, w := range in.ResumeWaits {
		delete(state.WaitingNodes, w.NodeID)
		state.CompletedNodes[w.NodeID] = true
		outputs[w.NodeID] = normalizeOutSafe(w.ResumeResultJSON)
		now := s.now()

		if w.WaitKind == WaitKindApproval {
			var dec struct {
				Decision string `json:"decision"`
			}
			_ = json.Unmarshal(w.ResumeResultJSON, &dec)
			decision := strings.ToLower(strings.TrimSpace(dec.Decision))
			if decision == DecisionApproved {
				nr := WorkflowNodeRun{
					ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[w.NodeID], NodeID: w.NodeID,
					StepType: StepTypeApprovalGate, BranchHandle: "approved", Status: NodeStatusSucceeded,
					InputJSON: w.PayloadJSON, OutputJSON: normalizeOutSafe(w.ResumeResultJSON),
					Attempt: 1, StartedAt: w.CreatedAt, FinishedAt: &now,
				}
				recordedNodes = append(recordedNodes, nr)
				if in.Persist {
					s.completeWaitingNodeRun(ctx, nr)
				}
				activateHandles(w.NodeID, []string{"approved", "default"})
			} else {
				// Check if explicit `rejected` outgoing edge exists; if not, fail run (v1 parity).
				hasRejectedEdge := false
				for _, oe := range outEdges[w.NodeID] {
					if oe.SourceHandle == "rejected" {
						hasRejectedEdge = true
						break
					}
				}
				if hasRejectedEdge {
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[w.NodeID], NodeID: w.NodeID,
						StepType: StepTypeApprovalGate, BranchHandle: "rejected", Status: NodeStatusSucceeded,
						InputJSON: w.PayloadJSON, OutputJSON: normalizeOutSafe(w.ResumeResultJSON),
						Attempt: 1, StartedAt: w.CreatedAt, FinishedAt: &now,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.completeWaitingNodeRun(ctx, nr)
					}
					activateHandles(w.NodeID, []string{"rejected"})
				} else {
					errMsg := fmt.Sprintf("approval %s", decision)
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[w.NodeID], NodeID: w.NodeID,
						StepType: StepTypeApprovalGate, BranchHandle: "rejected", Status: NodeStatusFailed,
						InputJSON: w.PayloadJSON, OutputJSON: normalizeOutSafe(w.ResumeResultJSON),
						Attempt: 1, Error: errMsg, StartedAt: w.CreatedAt, FinishedAt: &now,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.completeWaitingNodeRun(ctx, nr)
					}
					fatalErr = errors.New(errMsg)
					break
				}
			}
		} else {
			nodeType := NodeTypeWaitTimer
			if n, ok := nodeMap[w.NodeID]; ok {
				nodeType = n.Type
			}
			nr := WorkflowNodeRun{
				ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[w.NodeID], NodeID: w.NodeID,
				StepType: nodeType, BranchHandle: "default", Status: NodeStatusSucceeded,
				InputJSON: w.PayloadJSON, OutputJSON: normalizeOutSafe(w.ResumeResultJSON),
				Attempt: 1, StartedAt: w.CreatedAt, FinishedAt: &now,
			}
			recordedNodes = append(recordedNodes, nr)
			if in.Persist {
				s.completeWaitingNodeRun(ctx, nr)
			}
			activateHandles(w.NodeID, []string{"default"})
		}
	}

	// Seed initial roots when not resuming from a fatal wait rejection.
	if fatalErr == nil {
		// Deterministic root ordering.
		rootIDs := make([]string, 0)
		for _, n := range graph.Nodes {
			if len(inEdges[n.ID]) == 0 {
				rootIDs = append(rootIDs, n.ID)
			}
		}
		sort.SliceStable(rootIDs, func(i, j int) bool { return nodeOrder[rootIDs[i]] < nodeOrder[rootIDs[j]] })
		for _, rid := range rootIDs {
			evaluateNodeReadiness(rid)
		}
	}

	resultCh := make(chan dagWorkerResult, maxConcurrency*2)
	retryCh := make(chan dagTask, maxConcurrency*2)
	pendingTimers := 0
	var activeTimers []*time.Timer

	runCtx, cancelRun := context.WithCancel(ctx)
	var leaseLost atomic.Bool
	leaseLossCh := make(chan struct{}, 1)
	hbStop := make(chan struct{})
	var hbWG sync.WaitGroup
	if in.Persist && s.pool != nil && strings.TrimSpace(run.ID) != "" && strings.TrimSpace(run.LeaseOwner) != "" {
		hbWG.Add(1)
		go func() {
			defer hbWG.Done()
			ticker := time.NewTicker(s.runLeaseHeartbeat())
			defer ticker.Stop()
			for {
				select {
				case <-hbStop:
					return
				case <-runCtx.Done():
					return
				case <-ticker.C:
					ok, rErr := s.renewDAGRunLease(runCtx, run.ID)
					if rErr == nil && !ok {
						leaseLost.Store(true)
						select {
						case leaseLossCh <- struct{}{}:
						default:
						}
						cancelRun()
						return
					}
				}
			}
		}()
	}
	defer func() {
		close(hbStop)
		cancelRun()
		for _, tm := range activeTimers {
			tm.Stop()
		}
		hbWG.Wait()
	}()

	dispatchReady := func() {
		for len(readyQueue) > 0 && len(inFlight) < maxConcurrency && fatalErr == nil {
			task := readyQueue[0]
			readyQueue = readyQueue[1:]
			delete(queued, task.nodeID)

			node := nodeMap[task.nodeID]

			// Short-circuit 1: Pin Data (active in dry-run, partial-run, or explicit pin_data).
			if pinOut, hasPin := pinMap[node.ID]; hasPin && (in.DryRun || strings.TrimSpace(in.TargetNodeID) != "" || len(in.PinData) > 0) {
				now := s.now()
				normPin := normalizeOutSafe(pinOut)
				outputs[node.ID] = normPin
				state.CompletedNodes[node.ID] = true
				state.ExecutedSteps++
				nr := WorkflowNodeRun{
					ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
					StepType: node.Type, BranchHandle: task.triggerHandle, IterationIndex: loopIndex,
					Status: NodeStatusSucceeded, InputJSON: json.RawMessage(`{"pinned":true}`),
					OutputJSON: normPin, Attempt: 1, StartedAt: now, FinishedAt: &now,
				}
				recordedNodes = append(recordedNodes, nr)
				if in.Persist {
					s.persistDAGNodeRun(ctx, nr)
				}
				activateHandles(node.ID, []string{"default", "true", "approved", "done"})
				continue
			}

			// Short-circuit 2: Partial-run reused output from base run (upstream of dirty boundary).
			if strings.TrimSpace(in.TargetNodeID) != "" && node.ID != in.TargetNodeID {
				if reusedOut, hasSeed := in.SeedOutputs[node.ID]; hasSeed {
					now := s.now()
					outputs[node.ID] = normalizeOutSafe(reusedOut)
					state.CompletedNodes[node.ID] = true
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
						StepType: node.Type, BranchHandle: task.triggerHandle, IterationIndex: loopIndex,
						Status: NodeStatusSkipped, InputJSON: json.RawMessage(`{"reused":true}`),
						OutputJSON: outputs[node.ID], Attempt: 1, StartedAt: now, FinishedAt: &now,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.persistDAGNodeRun(ctx, nr)
					}
					activateHandles(node.ID, []string{"default", "true", "approved", "done"})
					continue
				}
			}

			if state.ExecutedSteps >= maxSteps {
				fatalErr = fmt.Errorf("workflows: exceeded max_steps limit (%d)", maxSteps)
				cancelRun()
				return
			}
			state.ExecutedSteps++
			inFlight[task.nodeID] = true

			sc := StepContext{
				OrgID:                 wf.OrgID,
				SpaceID:               wf.SpaceID,
				SpaceSlug:             wf.SpaceSlug,
				WorkflowID:            wf.ID,
				WorkflowName:          wf.Name,
				RunID:                 run.ID,
				StepIndex:             nodeOrder[node.ID],
				StepID:                node.ID,
				StepName:              node.Name,
				NodeID:                node.ID,
				IterationIndex:        loopIndex,
				RunAsServicePrincipal: wf.RunAsServicePrincipal,
				Depth:                 run.Depth,
				TriggerEvent:          run.TriggerEvent,
				PreviousOutputs:       cloneOutputsMap(outputs),
				Vars:                  cloneAnyMap(state.Vars),
				LoopItem:              loopItem,
			}
			varsSnap := cloneAnyMap(state.Vars)

			go func(t dagTask, n WorkflowNode, stepSC StepContext, varsCopy map[string]any) {
				startedAt := s.now()
				stepCtx, stepCancel, _ := s.withStepTimeout(runCtx)
				outcome, execErr := s.executeSingleDAGNode(stepCtx, wf, run, fullGraph, n, stepSC, varsCopy, loopItem, loopIndex, in.DryRun)
				stepCancel()
				finishedAt := s.now()
				resultCh <- dagWorkerResult{
					nodeID:        t.nodeID,
					attempt:       t.attempt,
					triggerHandle: t.triggerHandle,
					outcome:       outcome,
					err:           execErr,
					startedAt:     startedAt,
					finishedAt:    finishedAt,
					inputCfg:      n.Config,
				}
			}(task, node, sc, varsSnap)
		}
	}

	dispatchReady()

	for (len(inFlight) > 0 || pendingTimers > 0) && fatalErr == nil {
		select {
		case <-ctx.Done():
			fatalErr = ctx.Err()
			cancelRun()

		case <-leaseLossCh:
			fatalErr = ErrRunLeaseLost
			cancelRun()

		case rtTask := <-retryCh:
			pendingTimers--
			if !queued[rtTask.nodeID] && !inFlight[rtTask.nodeID] && fatalErr == nil {
				queued[rtTask.nodeID] = true
				readyQueue = append(readyQueue, rtTask)
				dispatchReady()
			}

		case res := <-resultCh:
			delete(inFlight, res.nodeID)
			node := nodeMap[res.nodeID]

			if res.err != nil {
				maxRetries, baseBackoff := resolveDAGNodeRetry(node)
				if res.attempt <= maxRetries && runCtx.Err() == nil {
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
						StepType: node.Type, BranchHandle: res.triggerHandle, IterationIndex: loopIndex,
						Status: NodeStatusFailed, InputJSON: normalizeOutSafe(res.inputCfg),
						OutputJSON: json.RawMessage(`{}`), Attempt: res.attempt,
						Error: res.err.Error(), StartedAt: res.startedAt, FinishedAt: &res.finishedAt,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.persistDAGNodeRun(ctx, nr)
					}

					delay := boundedRetryDelay(baseBackoff, res.attempt)
					nextTask := dagTask{nodeID: res.nodeID, attempt: res.attempt + 1, triggerHandle: res.triggerHandle}
					pendingTimers++
					tm := time.AfterFunc(delay, func() {
						select {
						case retryCh <- nextTask:
						case <-runCtx.Done():
						}
					})
					activeTimers = append(activeTimers, tm)
					dispatchReady()
					continue
				}

				// Apply node ErrorPolicy after retries exhausted.
				strategy := ErrorStrategyFailRun
				var defOut json.RawMessage
				if node.ErrorPolicy != nil {
					if normStrat, ok := NormalizeErrorStrategy(node.ErrorPolicy.Strategy); ok {
						strategy = normStrat
					}
					defOut = node.ErrorPolicy.DefaultOutput
				}

				switch strategy {
				case ErrorStrategyContinueDefault:
					out := normalizeOutSafe(defOut)
					outputs[node.ID] = out
					state.CompletedNodes[node.ID] = true
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
						StepType: node.Type, BranchHandle: res.triggerHandle, IterationIndex: loopIndex,
						Status: NodeStatusSucceeded, InputJSON: normalizeOutSafe(res.inputCfg),
						OutputJSON: out, Attempt: res.attempt, Error: res.err.Error(),
						StartedAt: res.startedAt, FinishedAt: &res.finishedAt,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.persistDAGNodeRun(ctx, nr)
					}
					activateHandles(node.ID, []string{"default"})

				case ErrorStrategyRouteErrorEdge:
					errOut, _ := json.Marshal(map[string]any{
						"error_code":     "NODE_EXECUTION_FAILED",
						"error_message":  res.err.Error(),
						"failed_node_id": node.ID,
					})
					outputs[node.ID] = errOut
					state.CompletedNodes[node.ID] = true
					state.HadErrorBranch = true
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
						StepType: node.Type, BranchHandle: "error", IterationIndex: loopIndex,
						Status: NodeStatusFailed, InputJSON: normalizeOutSafe(res.inputCfg),
						OutputJSON: errOut, Attempt: res.attempt, Error: res.err.Error(),
						StartedAt: res.startedAt, FinishedAt: &res.finishedAt,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.persistDAGNodeRun(ctx, nr)
					}
					activateHandles(node.ID, []string{"error"})

				default:
					nr := WorkflowNodeRun{
						ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
						StepType: node.Type, BranchHandle: res.triggerHandle, IterationIndex: loopIndex,
						Status: NodeStatusFailed, InputJSON: normalizeOutSafe(res.inputCfg),
						OutputJSON: normalizeOutSafe(res.outcome.Output), Attempt: res.attempt,
						Error: res.err.Error(), StartedAt: res.startedAt, FinishedAt: &res.finishedAt,
					}
					recordedNodes = append(recordedNodes, nr)
					if in.Persist {
						s.persistDAGNodeRun(ctx, nr)
					}
					fatalErr = res.err
					cancelRun()
				}
				dispatchReady()
				continue
			}

			// Handle 0-RAM Wait suspension (do NOT kill sibling parallel workers!).
			if res.outcome.WaitRequest != nil {
				wr := res.outcome.WaitRequest
				state.WaitingNodes[node.ID] = wr.WaitKind
				outputs[node.ID] = normalizeOutSafe(wr.Output)
				waitStatus := NodeStatusWaiting
				if wr.WaitKind == WaitKindApproval {
					waitStatus = NodeStatusWaitingApproval
				}
				nr := WorkflowNodeRun{
					ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
					StepType: node.Type, BranchHandle: res.triggerHandle, IterationIndex: loopIndex,
					Status: waitStatus, InputJSON: normalizeOutSafe(res.inputCfg),
					OutputJSON: normalizeOutSafe(wr.Output), Attempt: res.attempt,
					StartedAt: res.startedAt,
				}
				recordedNodes = append(recordedNodes, nr)
				if in.Persist {
					s.persistDAGNodeRun(ctx, nr)
				}
				waitRec := WorkflowRunWait{
					ID:             uuid.NewString(),
					OrgID:          wf.OrgID,
					RunID:          run.ID,
					NodeID:         node.ID,
					IterationIndex: loopIndex,
					WaitKind:       wr.WaitKind,
					ExternalKey:    wr.ExternalKey,
					ResumeAt:       wr.ResumeAt,
					PayloadJSON:    normalizeOutSafe(wr.Payload),
					Status:         WaitStatusWaiting,
					CreatedAt:      res.finishedAt,
				}
				pendingNewWaits = append(pendingNewWaits, waitRec)
				recordedWaits = append(recordedWaits, waitRec)
				dispatchReady()
				continue
			}

			// Normal node completion.
			outNorm := normalizeOutSafe(res.outcome.Output)
			outputs[node.ID] = outNorm
			state.CompletedNodes[node.ID] = true
			for k, v := range res.outcome.VarsUpdates {
				state.Vars[k] = v
			}

			handles := res.outcome.SelectedHandles
			if len(handles) == 0 && NodeClassOf(node.Type) != NodeClassResponse {
				handles = []string{"default"}
			}
			branchHandle := res.triggerHandle
			if len(handles) > 0 && NodeClassOf(node.Type) == NodeClassBranch {
				branchHandle = handles[0]
			}
			nr := WorkflowNodeRun{
				ID: uuid.NewString(), RunID: run.ID, StepIndex: nodeOrder[node.ID], NodeID: node.ID,
				StepType: node.Type, BranchHandle: branchHandle, IterationIndex: loopIndex,
				Status: NodeStatusSucceeded, InputJSON: normalizeOutSafe(res.inputCfg),
				OutputJSON: outNorm, Attempt: res.attempt,
				StartedAt: res.startedAt, FinishedAt: &res.finishedAt,
			}
			recordedNodes = append(recordedNodes, nr)
			if in.Persist {
				s.persistDAGNodeRun(ctx, nr)
			}

			activateHandles(node.ID, handles)
			dispatchReady()
		}
	}

	// Drain remaining in-flight workers on cancellation so no goroutine leaks.
	for len(inFlight) > 0 {
		res := <-resultCh
		delete(inFlight, res.nodeID)
	}

	now := s.now()
	ctxBytes := marshalOutputsMap(outputs)
	frontierBytes, _ := json.Marshal(state)
	run.ContextJSON = ctxBytes
	run.FrontierJSON = frontierBytes
	run.UpdatedAt = now

	if leaseLost.Load() || errors.Is(fatalErr, ErrRunLeaseLost) {
		return WorkflowRunWithNodes{}, state.Vars, ErrRunLeaseLost
	}

	if fatalErr != nil {
		run.Status = RunStatusFailed
		run.Error = fatalErr.Error()
		run.FinishedAt = &now
		if in.Persist {
			s.finalizeDAGRun(ctx, wf, run, nil)
		}
		return WorkflowRunWithNodes{WorkflowRun: run, Nodes: recordedNodes, Waits: recordedWaits}, state.Vars, nil
	}

	if len(state.WaitingNodes) > 0 {
		run.Status = RunStatusWaiting
		hasPendingApproval := false
		for _, wk := range state.WaitingNodes {
			if wk == WaitKindApproval {
				hasPendingApproval = true
				break
			}
		}
		if hasPendingApproval {
			run.Status = RunStatusWaitingApproval
		}
		for _, w := range pendingNewWaits {
			if w.WaitKind == WaitKindApproval {
				run.Status = RunStatusWaitingApproval
				run.WaitingApprovalID = w.ExternalKey
				break
			}
		}
		if in.Persist {
			if err := s.persistDAGSuspension(ctx, wf, run, pendingNewWaits); err != nil {
				return WorkflowRunWithNodes{}, state.Vars, err
			}
			// Before exiting suspension, drain any concurrent wakeups that arrived while suspending!
			if drained, ok, err := s.drainUnconsumedWaitsIfAny(ctx, wf, run.ID); err == nil && ok {
				return drained, state.Vars, nil
			}
			full, err := s.GetRunWithNodes(ctx, run.ID)
			return full, state.Vars, err
		}
		return WorkflowRunWithNodes{WorkflowRun: run, Nodes: recordedNodes, Waits: recordedWaits}, state.Vars, nil
	}

	if state.HadErrorBranch {
		run.Status = RunStatusPartialSucceeded
	} else {
		run.Status = RunStatusSucceeded
	}
	run.FinishedAt = &now
	if in.Persist {
		s.finalizeDAGRun(ctx, wf, run, nil)
		full, err := s.GetRunWithNodes(ctx, run.ID)
		if err == nil {
			return full, state.Vars, nil
		}
	}
	return WorkflowRunWithNodes{WorkflowRun: run, Nodes: recordedNodes, Waits: recordedWaits}, state.Vars, nil
}
