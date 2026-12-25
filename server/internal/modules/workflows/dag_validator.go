package workflows

import (
	"encoding/json"
	"fmt"
	"strings"
)

const (
	// MaxDAGNodes enforces the maximum node count allowed in a single Workflow v2 graph.
	MaxDAGNodes = 100
	// MaxLoopIterationsHardCap is the absolute iteration ceiling for a loop node.
	MaxLoopIterationsHardCap = 500
	// MaxIterationItemsHardCap is the absolute input slice ceiling for an iteration node.
	MaxIterationItemsHardCap = 500
	// MaxIterationConcurrencyCap is the maximum per-iteration fan-out concurrency.
	MaxIterationConcurrencyCap = 10
)

// ValidateWorkflowGraph validates structural, topological, port, container-boundary,
// and node-configuration invariants of a Workflow v2 DAG.
func ValidateWorkflowGraph(g WorkflowGraph) error {
	if len(g.Nodes) == 0 {
		return fmt.Errorf("%w: graph must contain at least one node", ErrInvalidGraph)
	}
	if len(g.Nodes) > MaxDAGNodes {
		return fmt.Errorf("%w: graph has %d nodes, exceeding maximum of %d", ErrInvalidGraph, len(g.Nodes), MaxDAGNodes)
	}

	nodeMap := make(map[string]WorkflowNode, len(g.Nodes))
	for i, raw := range g.Nodes {
		id := strings.TrimSpace(raw.ID)
		if id == "" {
			return fmt.Errorf("%w: nodes[%d].id is required", ErrInvalidGraph, i)
		}
		if _, dup := nodeMap[id]; dup {
			return fmt.Errorf("%w: duplicate node id %q", ErrInvalidGraph, id)
		}
		nodeType := strings.TrimSpace(raw.Type)
		if !IsValidDAGNodeType(nodeType) {
			return fmt.Errorf("%w: node %q has unsupported type %q", ErrInvalidGraph, id, raw.Type)
		}
		if len(raw.Config) > 0 && !json.Valid(raw.Config) {
			return fmt.Errorf("%w: node %q config is not valid JSON", ErrInvalidGraph, id)
		}
		if raw.Retry != nil {
			if raw.Retry.MaxRetries < 0 || raw.Retry.MaxRetries > 5 {
				return fmt.Errorf("%w: node %q retry.max_retries must be between 0 and 5", ErrInvalidGraph, id)
			}
			if raw.Retry.BackoffMS < 0 || raw.Retry.BackoffMS > 60000 {
				return fmt.Errorf("%w: node %q retry.backoff_ms must be between 0 and 60000", ErrInvalidGraph, id)
			}
		}
		if raw.ErrorPolicy != nil {
			if _, ok := NormalizeErrorStrategy(raw.ErrorPolicy.Strategy); !ok {
				return fmt.Errorf("%w: node %q has unsupported error_policy.strategy %q", ErrInvalidGraph, id, raw.ErrorPolicy.Strategy)
			}
			if len(raw.ErrorPolicy.DefaultOutput) > 0 && !json.Valid(raw.ErrorPolicy.DefaultOutput) {
				return fmt.Errorf("%w: node %q error_policy.default_output must be valid JSON", ErrInvalidGraph, id)
			}
		}
		jm, ok := NormalizeJoinMode(raw.JoinMode)
		if !ok {
			return fmt.Errorf("%w: node %q has unsupported join_mode %q", ErrInvalidGraph, id, raw.JoinMode)
		}
		if jm == JoinModeNOfM && raw.JoinRequired < 1 {
			return fmt.Errorf("%w: node %q with join_mode=n_of_m requires join_required >= 1", ErrInvalidGraph, id)
		}
		if len(raw.PinData) > 0 && !json.Valid(raw.PinData) {
			return fmt.Errorf("%w: node %q pin_data must be valid JSON", ErrInvalidGraph, id)
		}
		if err := validateNodeSpecificConfig(id, nodeType, raw.Config); err != nil {
			return err
		}

		n := raw
		n.ID = id
		n.Type = nodeType
		n.ParentID = strings.TrimSpace(raw.ParentID)
		nodeMap[id] = n
	}

	// Validate ParentID container references (only iteration/loop can be parents; no parent cycles).
	for id, n := range nodeMap {
		if n.ParentID == "" {
			continue
		}
		parent, exists := nodeMap[n.ParentID]
		if !exists {
			return fmt.Errorf("%w: node %q references unknown parent_id %q", ErrInvalidGraph, id, n.ParentID)
		}
		if NodeClassOf(parent.Type) != NodeClassContainer {
			return fmt.Errorf("%w: node %q parent_id %q (%s) is not a container node", ErrInvalidGraph, id, parent.ID, parent.Type)
		}
		// Walk ancestor chain to prevent parent cycles and nested container cycles.
		seen := map[string]bool{id: true}
		cur := parent.ID
		for cur != "" {
			if seen[cur] {
				return fmt.Errorf("%w: cyclic parent_id chain involving %q", ErrGraphCycle, id)
			}
			seen[cur] = true
			cur = nodeMap[cur].ParentID
		}
	}

	// Validate edges: endpoints, self-loops, duplicates, ports, and container boundaries.
	seenEdges := make(map[string]bool, len(g.Edges))
	inDegree := make(map[string]int, len(nodeMap))
	adj := make(map[string][]string, len(nodeMap))
	for id := range nodeMap {
		inDegree[id] = 0
	}

	for i, e := range g.Edges {
		srcID := strings.TrimSpace(e.Source)
		dstID := strings.TrimSpace(e.Target)
		if srcID == "" || dstID == "" {
			return fmt.Errorf("%w: edges[%d] must specify non-empty source and target", ErrInvalidGraph, i)
		}
		srcNode, ok := nodeMap[srcID]
		if !ok {
			return fmt.Errorf("%w: edges[%d] source %q not found", ErrInvalidGraph, i, srcID)
		}
		dstNode, ok := nodeMap[dstID]
		if !ok {
			return fmt.Errorf("%w: edges[%d] target %q not found", ErrInvalidGraph, i, dstID)
		}
		if srcID == dstID {
			return fmt.Errorf("%w: self-loop on node %q is not allowed", ErrGraphCycle, srcID)
		}

		srcHandle := strings.TrimSpace(e.SourceHandle)
		if srcHandle == "" {
			srcHandle = "default"
		}
		dstHandle := strings.TrimSpace(e.TargetHandle)
		if dstHandle == "" {
			dstHandle = "default"
		}

		if err := validateSourceHandle(srcNode, srcHandle); err != nil {
			return err
		}
		if err := validateEdgeContainerBoundary(srcNode, srcHandle, dstNode); err != nil {
			return err
		}

		edgeKey := srcID + "|" + srcHandle + "->" + dstID + "|" + dstHandle
		if seenEdges[edgeKey] {
			return fmt.Errorf("%w: duplicate edge %s", ErrInvalidGraph, edgeKey)
		}
		seenEdges[edgeKey] = true

		// Container loop_body edges enter a child subgraph and are validated separately from outer topo edges.
		if srcNode.ParentID == dstNode.ParentID {
			adj[srcID] = append(adj[srcID], dstID)
			inDegree[dstID]++
		}
	}

	// Kahn's topological cycle detection across all scopes (outer graph + every container subgraph).
	queue := make([]string, 0, len(nodeMap))
	for id, deg := range inDegree {
		if deg == 0 {
			queue = append(queue, id)
		}
	}
	visited := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		visited++
		for _, nxt := range adj[cur] {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if visited != len(nodeMap) {
		return fmt.Errorf("%w: detected cycle among %d node(s)", ErrGraphCycle, len(nodeMap)-visited)
	}

	return nil
}

func validateSourceHandle(src WorkflowNode, handle string) error {
	if handle == "error" {
		return nil
	}
	switch src.Type {
	case NodeTypeIfElse, StepTypeCondition:
		switch handle {
		case "true", "false", "default":
			return nil
		default:
			return fmt.Errorf("%w: node %q (%s) has invalid source_handle %q", ErrInvalidGraph, src.ID, src.Type, handle)
		}
	case StepTypeApprovalGate:
		switch handle {
		case "approved", "rejected", "default":
			return nil
		default:
			return fmt.Errorf("%w: node %q (approval_gate) has invalid source_handle %q", ErrInvalidGraph, src.ID, handle)
		}
	case NodeTypeSwitch, NodeTypeLLMClassify:
		if handle == "default" || strings.HasPrefix(handle, "case_") {
			return nil
		}
		return fmt.Errorf("%w: node %q (%s) requires source_handle 'default' or 'case_*', got %q", ErrInvalidGraph, src.ID, src.Type, handle)
	case NodeTypeIteration, NodeTypeLoop:
		switch handle {
		case "default", "done", "loop_body":
			return nil
		default:
			return fmt.Errorf("%w: container node %q (%s) has invalid source_handle %q", ErrInvalidGraph, src.ID, src.Type, handle)
		}
	case NodeTypeEnd:
		return fmt.Errorf("%w: end node %q cannot have outgoing edge %q", ErrInvalidGraph, src.ID, handle)
	default:
		if handle == "default" {
			return nil
		}
		return fmt.Errorf("%w: node %q (%s) only supports 'default' or 'error' source_handle, got %q", ErrInvalidGraph, src.ID, src.Type, handle)
	}
}

func validateEdgeContainerBoundary(src WorkflowNode, srcHandle string, dst WorkflowNode) error {
	if src.ParentID == dst.ParentID {
		return nil
	}
	// Legal entry from container node into its direct child via loop_body handle.
	if NodeClassOf(src.Type) == NodeClassContainer && dst.ParentID == src.ID && srcHandle == "loop_body" {
		return nil
	}
	return fmt.Errorf("%w: edge from %q (parent=%q) to %q (parent=%q) crosses container boundary illegally",
		ErrInvalidGraph, src.ID, src.ParentID, dst.ID, dst.ParentID)
}

func validateNodeSpecificConfig(nodeID, nodeType string, cfg json.RawMessage) error {
	if len(cfg) == 0 {
		return nil
	}
	switch nodeType {
	case NodeTypeTrigger:
		var tcfg struct {
			TriggerType     string `json:"trigger_type"`
			ReplayWindowSec int    `json:"replay_window_sec"`
		}
		if err := json.Unmarshal(cfg, &tcfg); err == nil {
			if tt := strings.TrimSpace(tcfg.TriggerType); tt != "" && !IsValidTriggerType(tt) {
				return fmt.Errorf("%w: trigger node %q has unsupported trigger_type %q", ErrInvalidGraph, nodeID, tt)
			}
			if tcfg.ReplayWindowSec < 0 || tcfg.ReplayWindowSec > 3600 {
				return fmt.Errorf("%w: trigger node %q replay_window_sec must be between 0 and 3600", ErrInvalidGraph, nodeID)
			}
		}
	case NodeTypeLoop:
		var lcfg struct {
			MaxIterations int `json:"max_iterations"`
		}
		if err := json.Unmarshal(cfg, &lcfg); err == nil {
			if lcfg.MaxIterations < 0 || lcfg.MaxIterations > MaxLoopIterationsHardCap {
				return fmt.Errorf("%w: loop node %q max_iterations must be between 0 and %d", ErrInvalidGraph, nodeID, MaxLoopIterationsHardCap)
			}
		}
	case NodeTypeIteration:
		var icfg struct {
			MaxConcurrency int    `json:"max_concurrency"`
			ErrorMode      string `json:"error_mode"`
			ErrorStrategy  string `json:"error_strategy"`
		}
		if err := json.Unmarshal(cfg, &icfg); err == nil {
			if icfg.MaxConcurrency < 0 || icfg.MaxConcurrency > MaxIterationConcurrencyCap {
				return fmt.Errorf("%w: iteration node %q max_concurrency must be between 0 and %d", ErrInvalidGraph, nodeID, MaxIterationConcurrencyCap)
			}
			errMode := strings.ToLower(strings.TrimSpace(icfg.ErrorMode))
			if errMode == "" {
				errMode = strings.ToLower(strings.TrimSpace(icfg.ErrorStrategy))
			}
			switch errMode {
			case "", "terminate", "continue", "omit":
			default:
				return fmt.Errorf("%w: iteration node %q has unsupported error_mode %q", ErrInvalidGraph, nodeID, errMode)
			}
		}
	case NodeTypeWaitTimer:
		var wcfg struct {
			DelaySeconds int `json:"delay_seconds"`
		}
		if err := json.Unmarshal(cfg, &wcfg); err == nil && wcfg.DelaySeconds < 0 {
			return fmt.Errorf("%w: wait_timer node %q delay_seconds must be >= 0", ErrInvalidGraph, nodeID)
		}
	}
	return nil
}
