package workflows

import (
	"encoding/json"
	"fmt"
	"strings"
)

// CompileLinearStepsToDAG deterministically compiles a v1 linear workflow (`steps[]`) into
// an equivalent Workflow v2 DAG, preserving exact `condition.on_false` semantics
// (`stop`, `skip_next`, `jump`, `fail`, `continue`) and assigning stable ReactFlow grid coordinates.
func CompileLinearStepsToDAG(wf Workflow) WorkflowGraph {
	triggerType := strings.TrimSpace(wf.TriggerType)
	if triggerType == "" {
		triggerType = TriggerManual
	}
	trigCfgMap := map[string]any{
		"trigger_type": triggerType,
	}
	if len(wf.TriggerConfig) > 0 && json.Valid(wf.TriggerConfig) {
		var parsed any
		if json.Unmarshal(wf.TriggerConfig, &parsed) == nil && parsed != nil {
			trigCfgMap["trigger_config"] = parsed
		}
	}
	trigCfgBytes, _ := json.Marshal(trigCfgMap)

	trigName := strings.TrimSpace(wf.Name)
	if trigName == "" {
		trigName = "Trigger"
	}

	nodes := make([]WorkflowNode, 0, len(wf.Steps)+1)
	nodes = append(nodes, WorkflowNode{
		ID:       VirtualTriggerNodeID,
		Type:     NodeTypeTrigger,
		Name:     trigName,
		Position: NodePosition{X: 80, Y: 180},
		Config:   trigCfgBytes,
	})

	// Precompute unique deterministic node IDs aligned with v1 stepOutputKey so
	// both {{steps.<id>.*}} and {{nodes.<id>.*}} resolve identically.
	nodeIDs := make([]string, len(wf.Steps))
	usedIDs := map[string]bool{VirtualTriggerNodeID: true}
	for i, step := range wf.Steps {
		base := stepOutputKey(step, i)
		candidate := base
		for suffix := 2; usedIDs[candidate]; suffix++ {
			candidate = fmt.Sprintf("%s_%d", base, suffix)
		}
		usedIDs[candidate] = true
		nodeIDs[i] = candidate
	}

	for i, step := range wf.Steps {
		cfg := step.Config
		if len(cfg) == 0 || !json.Valid(cfg) {
			cfg = json.RawMessage(`{}`)
		}
		var retry *RetryPolicy
		if step.MaxRetries > 0 || step.RetryBackoffMS > 0 {
			retry = &RetryPolicy{
				MaxRetries: step.MaxRetries,
				BackoffMS:  step.RetryBackoffMS,
			}
		}
		name := strings.TrimSpace(step.Name)
		if name == "" {
			name = nodeIDs[i]
		}
		nodes = append(nodes, WorkflowNode{
			ID:       nodeIDs[i],
			Type:     strings.TrimSpace(step.Type),
			Name:     name,
			Position: NodePosition{X: 80 + float64(i+1)*280, Y: 180},
			Config:   cfg,
			Retry:    retry,
		})
	}

	edges := make([]WorkflowEdge, 0, len(wf.Steps)+2)
	edgeSeq := 0
	addEdge := func(src, srcHandle, dst, dstHandle string) {
		edgeSeq++
		if srcHandle == "" {
			srcHandle = "default"
		}
		if dstHandle == "" {
			dstHandle = "default"
		}
		edges = append(edges, WorkflowEdge{
			ID:           fmt.Sprintf("e_%d_%s_%s", edgeSeq, src, dst),
			Source:       src,
			SourceHandle: srcHandle,
			Target:       dst,
			TargetHandle: dstHandle,
		})
	}

	if len(wf.Steps) > 0 {
		addEdge(VirtualTriggerNodeID, "default", nodeIDs[0], "default")
	}

	for i, step := range wf.Steps {
		srcID := nodeIDs[i]
		hasNext := i+1 < len(wf.Steps)

		switch strings.TrimSpace(step.Type) {
		case StepTypeCondition:
			var cfg conditionStepConfig
			if len(step.Config) > 0 {
				_ = json.Unmarshal(step.Config, &cfg)
			}
			onFalse := strings.ToLower(strings.TrimSpace(cfg.OnFalse))
			if onFalse == "" {
				if strings.TrimSpace(cfg.JumpToStepID) != "" {
					onFalse = "jump"
				} else {
					onFalse = "stop"
				}
			}
			if hasNext {
				addEdge(srcID, "true", nodeIDs[i+1], "default")
			}
			switch onFalse {
			case "continue":
				if hasNext {
					addEdge(srcID, "false", nodeIDs[i+1], "default")
				}
			case "skip_next":
				if i+2 < len(wf.Steps) {
					addEdge(srcID, "false", nodeIDs[i+2], "default")
				}
			case "jump":
				targetIdx := findStepIndexByID(wf.Steps, i+1, cfg.JumpToStepID)
				if targetIdx >= 0 && targetIdx < len(nodeIDs) {
					addEdge(srcID, "false", nodeIDs[targetIdx], "default")
				}
			case "stop", "fail":
				// Intentionally leave false handle unconnected:
				// - "stop" terminates the branch cleanly (run succeeds).
				// - "fail" is enforced directly by the condition node evaluator.
			}

		case StepTypeApprovalGate:
			if hasNext {
				addEdge(srcID, "approved", nodeIDs[i+1], "default")
			}

		default:
			if hasNext {
				addEdge(srcID, "default", nodeIDs[i+1], "default")
			}
		}
	}

	return WorkflowGraph{
		SchemaVersion: 2,
		Nodes:         nodes,
		Edges:         edges,
		Viewport:      &GraphViewport{X: 0, Y: 0, Zoom: 1},
	}
}

// EffectiveGraph returns the workflow's v2 DAG graph if present, or compiles its v1 linear steps
// losslessly on the fly so callers can execute or inspect every workflow uniformly.
func EffectiveGraph(wf Workflow) WorkflowGraph {
	if wf.Graph != nil && len(wf.Graph.Nodes) > 0 {
		return NormalizeWorkflowGraph(*wf.Graph)
	}
	return CompileLinearStepsToDAG(wf)
}

// NormalizeWorkflowGraph returns a clean copy of graph with defaults normalized for execution.
func NormalizeWorkflowGraph(g WorkflowGraph) WorkflowGraph {
	out := WorkflowGraph{
		SchemaVersion: g.SchemaVersion,
		Nodes:         make([]WorkflowNode, len(g.Nodes)),
		Edges:         make([]WorkflowEdge, len(g.Edges)),
		Settings:      g.Settings,
		Viewport:      g.Viewport,
	}
	if out.SchemaVersion < 2 {
		out.SchemaVersion = 2
	}
	for i, n := range g.Nodes {
		cp := n
		cp.ID = strings.TrimSpace(cp.ID)
		cp.Type = strings.TrimSpace(cp.Type)
		cp.Name = strings.TrimSpace(cp.Name)
		cp.ParentID = strings.TrimSpace(cp.ParentID)
		if len(cp.Config) == 0 {
			cp.Config = json.RawMessage(`{}`)
		}
		out.Nodes[i] = cp
	}
	for i, e := range g.Edges {
		cp := e
		cp.ID = strings.TrimSpace(cp.ID)
		cp.Source = strings.TrimSpace(cp.Source)
		cp.Target = strings.TrimSpace(cp.Target)
		cp.SourceHandle = strings.TrimSpace(cp.SourceHandle)
		if cp.SourceHandle == "" {
			cp.SourceHandle = "default"
		}
		cp.TargetHandle = strings.TrimSpace(cp.TargetHandle)
		if cp.TargetHandle == "" {
			cp.TargetHandle = "default"
		}
		if cp.ID == "" {
			cp.ID = fmt.Sprintf("edge_%d_%s_%s", i+1, cp.Source, cp.Target)
		}
		out.Edges[i] = cp
	}
	return out
}
