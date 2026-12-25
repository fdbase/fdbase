package workflows

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

func (s *Service) executeIterationContainerNode(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	graph WorkflowGraph,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	parentVars map[string]any,
	dryRun bool,
) (nodeExecOutcome, error) {
	var cfg struct {
		ItemsExpr      string `json:"items_expr"`
		Items          []any  `json:"items"`
		MaxConcurrency int    `json:"max_concurrency"`
		ErrorMode      string `json:"error_mode"`     // terminate (default) | continue | omit
		ErrorStrategy  string `json:"error_strategy"` // alias of error_mode
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows iteration: invalid config: %w", err)
	}

	items := cfg.Items
	if strings.TrimSpace(cfg.ItemsExpr) != "" {
		env := BuildExprEnv(sc, parentVars, nil, 0)
		val, err := EvaluateExpr(cfg.ItemsExpr, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		items = toAnySlice(val)
	}

	if len(items) > MaxIterationItemsHardCap {
		return nodeExecOutcome{}, fmt.Errorf("%w: iteration items count %d exceeds hard cap %d", ErrInvalidInput, len(items), MaxIterationItemsHardCap)
	}

	subGraph := extractContainerSubgraph(graph, node.ID)
	if len(items) == 0 || len(subGraph.Nodes) == 0 {
		out, _ := json.Marshal(map[string]any{"results": []any{}, "count": 0})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default", "done"}}, nil
	}

	conc := cfg.MaxConcurrency
	if conc <= 0 {
		conc = 4
	}
	if conc > MaxIterationConcurrencyCap {
		conc = MaxIterationConcurrencyCap
	}
	errMode := strings.ToLower(strings.TrimSpace(cfg.ErrorMode))
	if errMode == "" {
		errMode = strings.ToLower(strings.TrimSpace(cfg.ErrorStrategy))
	}
	if errMode == "" {
		errMode = "terminate"
	}

	type iterResult struct {
		val     any
		err     error
		omitted bool
	}
	results := make([]iterResult, len(items))
	iterCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	workerCount := conc
	if workerCount > len(items) {
		workerCount = len(items)
	}
	jobs := make(chan int, workerCount)
	var wg sync.WaitGroup
	var firstErr error
	var errMu sync.Mutex

	for w := 0; w < workerCount; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				if iterCtx.Err() != nil {
					return
				}
				it := items[i]
				// Copy-on-write isolated variable frame per iteration element.
				frameVars := cloneAnyMap(parentVars)
				frameOutputs := cloneOutputsMap(sc.PreviousOutputs)
				subRes, err := s.runSubgraphInMemory(iterCtx, wf, run, subGraph, frameOutputs, frameVars, it, i, dryRun)
				if err != nil {
					switch errMode {
					case "continue":
						results[i] = iterResult{val: nil, err: err}
					case "omit":
						results[i] = iterResult{omitted: true, err: err}
					default:
						errMu.Lock()
						if firstErr == nil {
							firstErr = fmt.Errorf("iteration[%d]: %w", i, err)
							cancel()
						}
						errMu.Unlock()
						return
					}
					continue
				}
				results[i] = iterResult{val: subRes}
			}
		}()
	}

feedLoop:
	for idx := range items {
		select {
		case <-iterCtx.Done():
			break feedLoop
		case jobs <- idx:
		}
	}
	close(jobs)
	wg.Wait()

	if firstErr != nil {
		return nodeExecOutcome{}, firstErr
	}

	outItems := make([]any, 0, len(results))
	for _, r := range results {
		if r.omitted {
			continue
		}
		outItems = append(outItems, r.val)
	}
	out, _ := json.Marshal(map[string]any{"results": outItems, "count": len(outItems)})
	return nodeExecOutcome{Output: out, SelectedHandles: []string{"default", "done"}}, nil
}

func (s *Service) executeLoopContainerNode(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	graph WorkflowGraph,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	parentVars map[string]any,
	dryRun bool,
) (nodeExecOutcome, error) {
	var cfg struct {
		MaxIterations int               `json:"max_iterations"`
		BreakExpr     string            `json:"break_expr"`
		ConditionExpr string            `json:"condition_expr"` // continue while true
		InitVars      map[string]any    `json:"init_vars"`
		Assign        map[string]string `json:"assign"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows loop: invalid config: %w", err)
	}
	maxIter := cfg.MaxIterations
	if maxIter <= 0 {
		maxIter = 50
	}
	if maxIter > MaxLoopIterationsHardCap {
		maxIter = MaxLoopIterationsHardCap
	}

	subGraph := extractContainerSubgraph(graph, node.ID)
	frameVars := cloneAnyMap(parentVars)
	for k, v := range cfg.InitVars {
		frameVars[k] = v
	}

	history := make([]any, 0)
	iterations := 0
	for k := 0; k < maxIter; k++ {
		if err := ctx.Err(); err != nil {
			return nodeExecOutcome{}, err
		}
		if strings.TrimSpace(cfg.ConditionExpr) != "" {
			env := BuildExprEnv(sc, frameVars, nil, k)
			keepGoing, err := EvaluateBoolExpr(cfg.ConditionExpr, env)
			if err != nil {
				return nodeExecOutcome{}, err
			}
			if !keepGoing {
				break
			}
		}

		// Isolated per-iteration variable frame; only explicit `assign` or child `set` writes propagate.
		iterOutputs := cloneOutputsMap(sc.PreviousOutputs)
		iterVars := cloneAnyMap(frameVars)
		var subOut map[string]any
		if len(subGraph.Nodes) > 0 {
			var updatedVars map[string]any
			var err error
			subOut, updatedVars, err = s.runSubgraphWithVars(ctx, wf, run, subGraph, iterOutputs, iterVars, nil, k, dryRun)
			if err != nil {
				return nodeExecOutcome{}, fmt.Errorf("loop[%d]: %w", k, err)
			}
			for vk, vv := range updatedVars {
				frameVars[vk] = vv
			}
		}
		iterations++
		history = append(history, subOut)

		// Apply explicit loop-level `assign` expressions into frameVars.
		stepSC := sc
		stepSC.PreviousOutputs = mergeOutputs(sc.PreviousOutputs, subOut)
		env := BuildExprEnv(stepSC, frameVars, subOut, k)
		for varName, exprStr := range cfg.Assign {
			val, err := EvaluateExpr(exprStr, env)
			if err != nil {
				return nodeExecOutcome{}, err
			}
			frameVars[varName] = val
		}

		if strings.TrimSpace(cfg.BreakExpr) != "" {
			breakEnv := BuildExprEnv(stepSC, frameVars, subOut, k)
			shouldBreak, err := EvaluateBoolExpr(cfg.BreakExpr, breakEnv)
			if err != nil {
				return nodeExecOutcome{}, err
			}
			if shouldBreak {
				break
			}
		}
	}

	out, _ := json.Marshal(map[string]any{
		"iterations": iterations,
		"results":    history,
		"vars":       frameVars,
	})
	return nodeExecOutcome{
		Output:          out,
		SelectedHandles: []string{"default", "done"},
		VarsUpdates:     frameVars,
	}, nil
}

func extractContainerSubgraph(graph WorkflowGraph, containerID string) WorkflowGraph {
	childSet := make(map[string]bool)
	nodes := make([]WorkflowNode, 0)
	for _, n := range graph.Nodes {
		if n.ParentID == containerID {
			cp := n
			cp.ParentID = ""
			nodes = append(nodes, cp)
			childSet[n.ID] = true
		}
	}
	edges := make([]WorkflowEdge, 0)
	for _, e := range graph.Edges {
		if childSet[e.Source] && childSet[e.Target] {
			edges = append(edges, e)
		}
	}
	return WorkflowGraph{SchemaVersion: 2, Nodes: nodes, Edges: edges}
}

func extractTopLevelGraph(g WorkflowGraph) WorkflowGraph {
	topSet := make(map[string]bool)
	nodes := make([]WorkflowNode, 0, len(g.Nodes))
	for _, n := range g.Nodes {
		if strings.TrimSpace(n.ParentID) == "" {
			nodes = append(nodes, n)
			topSet[n.ID] = true
		}
	}
	edges := make([]WorkflowEdge, 0, len(g.Edges))
	for _, e := range g.Edges {
		if topSet[e.Source] && topSet[e.Target] {
			edges = append(edges, e)
		}
	}
	return WorkflowGraph{SchemaVersion: g.SchemaVersion, Nodes: nodes, Edges: edges, Settings: g.Settings, Viewport: g.Viewport}
}

func pruneGraphForTarget(graph WorkflowGraph, targetNodeID string) (WorkflowGraph, error) {
	found := false
	revAdj := make(map[string][]string, len(graph.Nodes))
	for _, n := range graph.Nodes {
		if n.ID == targetNodeID {
			found = true
		}
	}
	if !found {
		return WorkflowGraph{}, fmt.Errorf("%w: %q", ErrNodeNotFound, targetNodeID)
	}
	for _, e := range graph.Edges {
		revAdj[e.Target] = append(revAdj[e.Target], e.Source)
	}

	keep := map[string]bool{targetNodeID: true}
	queue := []string{targetNodeID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, prev := range revAdj[cur] {
			if !keep[prev] {
				keep[prev] = true
				queue = append(queue, prev)
			}
		}
	}

	nodes := make([]WorkflowNode, 0, len(keep))
	for _, n := range graph.Nodes {
		if keep[n.ID] {
			nodes = append(nodes, n)
		}
	}
	edges := make([]WorkflowEdge, 0)
	for _, e := range graph.Edges {
		if keep[e.Source] && keep[e.Target] && e.Source != targetNodeID {
			edges = append(edges, e)
		}
	}
	return WorkflowGraph{SchemaVersion: graph.SchemaVersion, Nodes: nodes, Edges: edges, Settings: graph.Settings, Viewport: graph.Viewport}, nil
}

func computeDirtyDownstream(graph WorkflowGraph, dirtyNodes []string, targetID string) map[string]bool {
	adj := make(map[string][]string)
	for _, e := range graph.Edges {
		adj[e.Source] = append(adj[e.Source], e.Target)
	}
	dirty := map[string]bool{targetID: true}
	queue := []string{targetID}
	for _, d := range dirtyNodes {
		d = strings.TrimSpace(d)
		if d != "" && !dirty[d] {
			dirty[d] = true
			queue = append(queue, d)
		}
	}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[cur] {
			if !dirty[nxt] {
				dirty[nxt] = true
				queue = append(queue, nxt)
			}
		}
	}
	return dirty
}

func resolveDAGNodeRetry(node WorkflowNode) (int, time.Duration) {
	if node.Retry == nil {
		return 0, 100 * time.Millisecond
	}
	maxRetries := node.Retry.MaxRetries
	if maxRetries < 0 {
		maxRetries = 0
	}
	if maxRetries > 5 {
		maxRetries = 5
	}
	backoffMS := node.Retry.BackoffMS
	if backoffMS <= 0 {
		backoffMS = 50
	}
	if backoffMS > 5000 {
		backoffMS = 5000
	}
	return maxRetries, time.Duration(backoffMS) * time.Millisecond
}

func makeSkippedNodeRun(runID string, stepIdx int, node WorkflowNode, reason string) WorkflowNodeRun {
	now := time.Now().UTC()
	out, _ := json.Marshal(map[string]any{"skipped": true, "reason": reason})
	return WorkflowNodeRun{
		ID: uuid.NewString(), RunID: runID, StepIndex: stepIdx, NodeID: node.ID,
		StepType: node.Type, Status: NodeStatusSkipped, InputJSON: json.RawMessage(`{}`),
		OutputJSON: out, Attempt: 1, StartedAt: now, FinishedAt: &now,
	}
}

func cloneAnyMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func mergeOutputs(base map[string]json.RawMessage, sub map[string]any) map[string]json.RawMessage {
	merged := cloneOutputsMap(base)
	for k, v := range sub {
		if b, err := json.Marshal(v); err == nil {
			merged[k] = b
		}
	}
	return merged
}

func toAnySlice(v any) []any {
	if v == nil {
		return nil
	}
	switch x := v.(type) {
	case []any:
		return x
	case []string:
		out := make([]any, len(x))
		for i, s := range x {
			out[i] = s
		}
		return out
	case []map[string]any:
		out := make([]any, len(x))
		for i, m := range x {
			out[i] = m
		}
		return out
	default:
		return []any{v}
	}
}
