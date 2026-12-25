package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDAGValidatorRejectsCyclesLimitsPortsAndContainerBoundaries(t *testing.T) {
	t.Run("rejects cycle via Kahn", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "a", Type: NodeTypeSet},
				{ID: "b", Type: NodeTypeSet},
				{ID: "c", Type: NodeTypeSet},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "a", Target: "b"},
				{ID: "e2", Source: "b", Target: "c"},
				{ID: "e3", Source: "c", Target: "a"},
			},
		}
		err := ValidateWorkflowGraph(g)
		if !errors.Is(err, ErrGraphCycle) {
			t.Fatalf("expected ErrGraphCycle, got %v", err)
		}
	})

	t.Run("rejects >100 nodes", func(t *testing.T) {
		nodes := make([]WorkflowNode, MaxDAGNodes+1)
		for i := range nodes {
			nodes[i] = WorkflowNode{ID: fmt.Sprintf("n%d", i), Type: NodeTypeSet}
		}
		err := ValidateWorkflowGraph(WorkflowGraph{SchemaVersion: 2, Nodes: nodes})
		if !errors.Is(err, ErrInvalidGraph) {
			t.Fatalf("expected ErrInvalidGraph for >100 nodes, got %v", err)
		}
	})

	t.Run("rejects invalid handle and outgoing edge from end", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "cond", Type: NodeTypeIfElse},
				{ID: "end", Type: NodeTypeEnd},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "cond", SourceHandle: "case_bad", Target: "end"},
			},
		}
		if err := ValidateWorkflowGraph(g); !errors.Is(err, ErrInvalidGraph) {
			t.Fatalf("expected invalid handle error, got %v", err)
		}

		g2 := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "end", Type: NodeTypeEnd},
				{ID: "after", Type: NodeTypeSet},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "end", Target: "after"},
			},
		}
		if err := ValidateWorkflowGraph(g2); !errors.Is(err, ErrInvalidGraph) {
			t.Fatalf("expected outgoing edge from end rejected, got %v", err)
		}
	})

	t.Run("enforces iteration/loop container boundaries", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "root", Type: NodeTypeTrigger},
				{ID: "iter", Type: NodeTypeIteration},
				{ID: "child", Type: NodeTypeSet, ParentID: "iter"},
			},
			Edges: []WorkflowEdge{
				// Illegal cross-boundary edge directly from root to child!
				{ID: "e1", Source: "root", Target: "child"},
			},
		}
		if err := ValidateWorkflowGraph(g); !errors.Is(err, ErrInvalidGraph) {
			t.Fatalf("expected cross-boundary edge error, got %v", err)
		}

		// Valid loop_body entry is accepted.
		g.Edges = []WorkflowEdge{
			{ID: "e1", Source: "root", Target: "iter"},
			{ID: "e2", Source: "iter", SourceHandle: "loop_body", Target: "child"},
		}
		if err := ValidateWorkflowGraph(g); err != nil {
			t.Fatalf("expected valid container graph to pass, got %v", err)
		}
	})
}

func TestDAGSchedulerParallelForkJoinTrueConcurrency(t *testing.T) {
	var inFlight atomic.Int32
	var maxSeen atomic.Int32

	exec := ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			cur := inFlight.Add(1)
			for {
				prev := maxSeen.Load()
				if cur <= prev || maxSeen.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(45 * time.Millisecond)
			inFlight.Add(-1)
			return json.Marshal(map[string]any{"from": sc.NodeID})
		},
	}
	svc := NewService(nil, exec, nil)

	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "branch_a", Type: StepTypeNotify},
			{ID: "branch_b", Type: StepTypeNotify},
			{ID: "branch_c", Type: StepTypeNotify},
			{ID: "join", Type: NodeTypeMerge, JoinMode: JoinModeAll},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "branch_a"},
			{ID: "e2", Source: "trig", Target: "branch_b"},
			{ID: "e3", Source: "trig", Target: "branch_c"},
			{ID: "e4", Source: "branch_a", Target: "join"},
			{ID: "e5", Source: "branch_b", Target: "join"},
			{ID: "e6", Source: "branch_c", Target: "join"},
		},
	}

	start := time.Now()
	res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-1", Name: "Parallel"}, graph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"x":1}`),
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("ExecuteGraphInMemory failed: %v", err)
	}
	if res.Status != RunStatusSucceeded {
		t.Fatalf("expected succeeded, got %s (err=%s)", res.Status, res.Error)
	}
	if maxSeen.Load() < 2 {
		t.Fatalf("expected true parallel execution (max concurrent >= 2), got %d (elapsed=%v)", maxSeen.Load(), elapsed)
	}

	outputs := unmarshalOutputsMap(res.ContextJSON)
	for _, id := range []string{"branch_a", "branch_b", "branch_c", "join"} {
		if _, ok := outputs[id]; !ok {
			t.Fatalf("missing output for node %s", id)
		}
	}
}

func TestDAGSchedulerIfElseSwitchAndSkipPropagationNoDeadlock(t *testing.T) {
	svc := NewService(nil, nil, nil)

	// IF/ELSE -> two branches converging into a JoinModeAll merge node.
	// The untaken branch must propagate SKIPPED so the merge node still fires without deadlocking!
	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "if_vip", Type: NodeTypeIfElse, Config: json.RawMessage(`{"expr":"trigger.amount >= 100 && trigger.code startsWith 'VIP'"}`)},
			{ID: "vip_path", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"tier":"vip"}}`)},
			{ID: "std_path", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"tier":"standard"}}`)},
			{ID: "merge", Type: NodeTypeMerge, JoinMode: JoinModeAll},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "if_vip"},
			{ID: "e2", Source: "if_vip", SourceHandle: "true", Target: "vip_path"},
			{ID: "e3", Source: "if_vip", SourceHandle: "false", Target: "std_path"},
			{ID: "e4", Source: "vip_path", Target: "merge"},
			{ID: "e5", Source: "std_path", Target: "merge"},
		},
	}

	res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-if"}, graph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"amount":250,"code":"VIP-99"}`),
	})
	if err != nil {
		t.Fatalf("if_else run failed: %v", err)
	}
	if res.Status != RunStatusSucceeded {
		t.Fatalf("expected succeeded, got %s (%s)", res.Status, res.Error)
	}
	outputs := unmarshalOutputsMap(res.ContextJSON)
	if _, ok := outputs["vip_path"]; !ok {
		t.Fatalf("expected vip_path to run")
	}
	if _, ok := outputs["std_path"]; ok {
		t.Fatalf("expected std_path to be skipped")
	}
	if _, ok := outputs["merge"]; !ok {
		t.Fatalf("expected merge node to run after skip propagation")
	}

	// Switch multi-branch test.
	swGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "sw", Type: NodeTypeSwitch, Config: json.RawMessage(`{
				"value_expr": "trigger.priority",
				"cases": [
					{"id": "p0", "value": "urgent"},
					{"id": "p1", "expr": "trigger.priority == 'high'"}
				]
			}`)},
			{ID: "n_p0", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"picked":"p0"}}`)},
			{ID: "n_p1", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"picked":"p1"}}`)},
			{ID: "n_def", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"picked":"default"}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "sw"},
			{ID: "e2", Source: "sw", SourceHandle: "case_p0", Target: "n_p0"},
			{ID: "e3", Source: "sw", SourceHandle: "case_p1", Target: "n_p1"},
			{ID: "e4", Source: "sw", SourceHandle: "default", Target: "n_def"},
		},
	}

	swRes, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-sw"}, swGraph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"priority":"high"}`),
	})
	if err != nil || swRes.Status != RunStatusSucceeded {
		t.Fatalf("switch run failed: status=%s err=%v (%s)", swRes.Status, err, swRes.Error)
	}
	swOut := unmarshalOutputsMap(swRes.ContextJSON)
	if _, ok := swOut["n_p1"]; !ok {
		t.Fatalf("expected case_p1 to execute, outputs=%v", swOut)
	}
	if _, ok := swOut["n_p0"]; ok {
		t.Fatalf("expected case_p0 skipped")
	}
	if _, ok := swOut["n_def"]; ok {
		t.Fatalf("expected default skipped")
	}
}

func TestDAGSchedulerIterationAndLoopContainers(t *testing.T) {
	svc := NewService(nil, nil, nil)

	// Iteration: multiply each item by 10 in isolated COW frames.
	iterGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "iter", Type: NodeTypeIteration, Config: json.RawMessage(`{"items_expr":"trigger.nums","max_concurrency":3}`)},
			{ID: "calc", Type: NodeTypeTransform, ParentID: "iter", Config: json.RawMessage(`{"assignments":{"scaled":"float(item) * 10 + float(index)"}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "iter"},
			{ID: "e2", Source: "iter", SourceHandle: "loop_body", Target: "calc"},
		},
	}
	iterRes, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-iter"}, iterGraph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"nums":[1,2,3,4]}`),
	})
	if err != nil || iterRes.Status != RunStatusSucceeded {
		t.Fatalf("iteration failed: status=%s err=%v (%s)", iterRes.Status, err, iterRes.Error)
	}
	var iterOut struct {
		Count   int              `json:"count"`
		Results []map[string]any `json:"results"`
	}
	if err := json.Unmarshal(unmarshalOutputsMap(iterRes.ContextJSON)["iter"], &iterOut); err != nil {
		t.Fatalf("unmarshal iter output: %v", err)
	}
	if iterOut.Count != 4 {
		t.Fatalf("expected 4 iteration results, got %d", iterOut.Count)
	}
	// Verify order preservation: item[2] = 3 -> 3*10 + 2 = 32.
	calc2, _ := iterOut.Results[2]["calc"].(map[string]any)
	if calc2["scaled"] != float64(32) {
		t.Fatalf("expected scaled=32 at index 2, got %+v", calc2)
	}

	// Loop: accumulate sum until >= 10, with strict max_iterations guard.
	loopGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "lp", Type: NodeTypeLoop, Config: json.RawMessage(`{
				"max_iterations": 20,
				"init_vars": {"sum": 0},
				"assign": {"sum": "float(vars.sum) + float(index) + 1"},
				"break_expr": "float(vars.sum) >= 10"
			}`)},
			{ID: "step_in_loop", Type: NodeTypeTransform, ParentID: "lp", Config: json.RawMessage(`{"assignments":{"cur":"float(vars.sum)"}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "lp"},
			{ID: "e2", Source: "lp", SourceHandle: "loop_body", Target: "step_in_loop"},
		},
	}
	loopRes, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-loop"}, loopGraph, GraphExecInput{})
	if err != nil || loopRes.Status != RunStatusSucceeded {
		t.Fatalf("loop failed: status=%s err=%v (%s)", loopRes.Status, err, loopRes.Error)
	}
	var lpOut struct {
		Iterations int            `json:"iterations"`
		Vars       map[string]any `json:"vars"`
	}
	_ = json.Unmarshal(unmarshalOutputsMap(loopRes.ContextJSON)["lp"], &lpOut)
	// 1 + 2 + 3 + 4 = 10 -> 4 iterations.
	if lpOut.Iterations != 4 || lpOut.Vars["sum"] != float64(10) {
		t.Fatalf("expected 4 iterations with sum=10, got iterations=%d vars=%+v", lpOut.Iterations, lpOut.Vars)
	}
}

func TestDAGSchedulerRetryNonBlockingAndErrorPolicies(t *testing.T) {
	var attempts atomic.Int32
	exec := ActionExecutorFuncs{
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			if sc.NodeID == "flaky" {
				n := attempts.Add(1)
				if n < 3 {
					return nil, fmt.Errorf("transient error %d", n)
				}
				return json.RawMessage(`{"ok":true,"attempt":3}`), nil
			}
			if sc.NodeID == "always_fail" {
				return nil, errors.New("upstream 503")
			}
			return json.RawMessage(`{"ok":true}`), nil
		},
	}
	svc := NewService(nil, exec, nil)

	t.Run("non-blocking retry succeeds on 3rd attempt", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "trig", Type: NodeTypeTrigger},
				{ID: "flaky", Type: StepTypeHTTPWebhook, Retry: &RetryPolicy{MaxRetries: 2, BackoffMS: 15}},
				{ID: "fast_sibling", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"fast":true}}`)},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "trig", Target: "flaky"},
				{ID: "e2", Source: "trig", Target: "fast_sibling"},
			},
		}
		res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-retry"}, g, GraphExecInput{})
		if err != nil || res.Status != RunStatusSucceeded {
			t.Fatalf("expected succeeded after retry, got status=%s err=%v (%s)", res.Status, err, res.Error)
		}
		if attempts.Load() != 3 {
			t.Fatalf("expected 3 attempts, got %d", attempts.Load())
		}
	})

	t.Run("error_policy route_error_edge yields partial_succeeded", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "trig", Type: NodeTypeTrigger},
				{
					ID:          "always_fail",
					Type:        StepTypeHTTPWebhook,
					ErrorPolicy: &ErrorPolicy{Strategy: ErrorStrategyRouteErrorEdge},
				},
				{ID: "happy_next", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"branch":"happy"}}`)},
				{ID: "fallback", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"handled":"{{nodes.always_fail.error_message}}"}}`)},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "trig", Target: "always_fail"},
				{ID: "e2", Source: "always_fail", SourceHandle: "default", Target: "happy_next"},
				{ID: "e3", Source: "always_fail", SourceHandle: "error", Target: "fallback"},
			},
		}
		res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-err"}, g, GraphExecInput{})
		if err != nil {
			t.Fatalf("route_error_edge failed: %v", err)
		}
		if res.Status != RunStatusPartialSucceeded {
			t.Fatalf("expected partial_succeeded, got %s", res.Status)
		}
		outs := unmarshalOutputsMap(res.ContextJSON)
		if _, ok := outs["happy_next"]; ok {
			t.Fatalf("happy_next should have been skipped")
		}
		if !strings.Contains(string(outs["fallback"]), "upstream 503") {
			t.Fatalf("expected fallback to receive error message, got %s", string(outs["fallback"]))
		}
	})

	t.Run("error_policy continue_default injects fallback output", func(t *testing.T) {
		g := WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []WorkflowNode{
				{ID: "trig", Type: NodeTypeTrigger},
				{
					ID:   "always_fail",
					Type: StepTypeHTTPWebhook,
					ErrorPolicy: &ErrorPolicy{
						Strategy:      ErrorStrategyContinueDefault,
						DefaultOutput: json.RawMessage(`{"fallback":true,"score":0}`),
					},
				},
				{ID: "after", Type: NodeTypeTransform, Config: json.RawMessage(`{"assignments":{"got":"nodes.always_fail.fallback"}}`)},
			},
			Edges: []WorkflowEdge{
				{ID: "e1", Source: "trig", Target: "always_fail"},
				{ID: "e2", Source: "always_fail", Target: "after"},
			},
		}
		res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-def"}, g, GraphExecInput{})
		if err != nil || res.Status != RunStatusSucceeded {
			t.Fatalf("continue_default failed: status=%s err=%v", res.Status, err)
		}
		if !strings.Contains(string(unmarshalOutputsMap(res.ContextJSON)["after"]), `"got":true`) {
			t.Fatalf("expected downstream to receive default output, got %s", string(unmarshalOutputsMap(res.ContextJSON)["after"]))
		}
	})
}

func TestDAGPartialExecutionAndPinData(t *testing.T) {
	var sideEffectCalls atomic.Int32
	exec := ActionExecutorFuncs{
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			sideEffectCalls.Add(1)
			return json.Marshal(map[string]any{"live": sc.NodeID})
		},
	}
	svc := NewService(nil, exec, nil)

	// Graph: trig -> a (pinned!) -> b (target) -> c (downstream, must be pruned!)
	//         \-> unrelated (must be pruned!)
	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "a", Type: StepTypeHTTPWebhook, PinData: json.RawMessage(`{"user":"pinned_alice"}`)},
			{ID: "b", Type: NodeTypeTransform, Config: json.RawMessage(`{"assignments":{"greeting":"'Hello ' + nodes.a.user"}}`)},
			{ID: "c", Type: StepTypeHTTPWebhook},
			{ID: "unrelated", Type: StepTypeHTTPWebhook},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "a"},
			{ID: "e2", Source: "a", Target: "b"},
			{ID: "e3", Source: "b", Target: "c"},
			{ID: "e4", Source: "trig", Target: "unrelated"},
		},
	}

	res, err := svc.ExecuteGraphInMemory(context.Background(), Workflow{ID: "wf-partial"}, graph, GraphExecInput{
		TargetNodeID: "b",
	})
	if err != nil || res.Status != RunStatusSucceeded {
		t.Fatalf("partial run failed: status=%s err=%v (%s)", res.Status, err, res.Error)
	}
	if sideEffectCalls.Load() != 0 {
		t.Fatalf("expected 0 side-effect calls (a pinned, c & unrelated pruned), got %d", sideEffectCalls.Load())
	}
	outs := unmarshalOutputsMap(res.ContextJSON)
	if !strings.Contains(string(outs["b"]), "Hello pinned_alice") {
		t.Fatalf("expected node b to consume pinned output of a, got %s", string(outs["b"]))
	}
	if _, ranC := outs["c"]; ranC {
		t.Fatalf("expected downstream node c to be pruned")
	}
	if _, ranU := outs["unrelated"]; ranU {
		t.Fatalf("expected unrelated sibling node to be pruned")
	}
}

func TestV1ToV2CompatCompileAllConditionsAnd6BuiltinTemplates(t *testing.T) {
	svc := NewService(nil, nil, nil)
	ctx := context.Background()

	// 1. Verify all 6 built-in templates compile cleanly, pass validation, and dry-run as v2 DAGs.
	templates := ListBuiltinTemplates()
	if len(templates) < 6 {
		t.Fatalf("expected >= 6 builtin templates, got %d", len(templates))
	}
	for _, tpl := range templates {
		wf := Workflow{
			ID:            tpl.ID,
			Name:          tpl.NameEN,
			TriggerType:   tpl.TriggerType,
			TriggerConfig: tpl.TriggerConfig,
			Steps:         tpl.Steps,
		}
		g := CompileLinearStepsToDAG(wf)
		if err := ValidateWorkflowGraph(g); err != nil {
			t.Fatalf("template %s compiled graph failed validation: %v", tpl.ID, err)
		}
		res, err := svc.ExecuteGraphInMemory(ctx, wf, g, GraphExecInput{
			TriggerEvent: tpl.SampleTriggerEvent,
			DryRun:       true,
		})
		if err != nil || res.Status != RunStatusSucceeded {
			t.Fatalf("template %s compiled DAG dry-run failed: status=%s err=%v (%s)", tpl.ID, res.Status, err, res.Error)
		}
	}

	// 2. Verify all 5 condition.on_false semantics: stop, skip_next, jump, fail, continue.
	cases := []struct {
		name         string
		onFalse      string
		jumpTo       string
		wantStatus   string
		wantExecuted []string
		wantSkipped  []string
	}{
		{"stop", "stop", "", RunStatusSucceeded, []string{"c1"}, []string{"s2", "s3"}},
		{"skip_next", "skip_next", "", RunStatusSucceeded, []string{"c1", "s3"}, []string{"s2"}},
		{"jump", "jump", "s3", RunStatusSucceeded, []string{"c1", "s3"}, []string{"s2"}},
		{"fail", "fail", "", RunStatusFailed, []string{}, []string{"s2", "s3"}},
		{"continue", "continue", "", RunStatusSucceeded, []string{"c1", "s2", "s3"}, []string{}},
	}
	for _, tc := range cases {
		t.Run("on_false_"+tc.name, func(t *testing.T) {
			condCfg, _ := json.Marshal(map[string]any{
				"left":            "{{trigger.flag}}",
				"operator":        "equals",
				"right":           "yes",
				"on_false":        tc.onFalse,
				"jump_to_step_id": tc.jumpTo,
			})
			wf := Workflow{
				ID:          "wf-cond-" + tc.name,
				TriggerType: TriggerManual,
				Steps: []WorkflowStep{
					{ID: "c1", Type: StepTypeCondition, Config: condCfg},
					{ID: "s2", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"step2"}`)},
					{ID: "s3", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"step3"}`)},
				},
			}
			g := CompileLinearStepsToDAG(wf)
			if err := ValidateWorkflowGraph(g); err != nil {
				t.Fatalf("ValidateWorkflowGraph: %v", err)
			}
			res, err := svc.ExecuteGraphInMemory(ctx, wf, g, GraphExecInput{
				TriggerEvent: json.RawMessage(`{"flag":"no"}`),
				DryRun:       true,
			})
			if err != nil {
				t.Fatalf("ExecuteGraphInMemory: %v", err)
			}
			if res.Status != tc.wantStatus {
				t.Fatalf("status=%s, want %s (err=%s)", res.Status, tc.wantStatus, res.Error)
			}
			outs := unmarshalOutputsMap(res.ContextJSON)
			for _, id := range tc.wantExecuted {
				if _, ok := outs[id]; !ok {
					t.Fatalf("expected %s to execute, outputs=%v", id, outs)
				}
			}
			for _, id := range tc.wantSkipped {
				if _, ok := outs[id]; ok {
					t.Fatalf("expected %s to be skipped, outputs=%v", id, outs)
				}
			}
		})
	}
}

func TestTemplateOperatorsAndMatchFieldCompat(t *testing.T) {
	// Test starts_with, ends_with, not_exists, exists, is_empty, is_not_empty.
	tests := []struct {
		left  any
		op    string
		right any
		want  bool
	}{
		{"VIP-order-001", "starts_with", "vip-", true},
		{"order-001", "starts_with", "vip-", false},
		{"report-2026.pdf", "ends_with", ".PDF", true},
		{"report-2026.txt", "ends_with", ".pdf", false},
		{"", "not_exists", nil, true},
		{nil, "not_exists", nil, true},
		{"present", "not_exists", nil, false},
		{"", "is_empty", nil, true},
		{"val", "is_not_empty", nil, true},
		{"val", "exists", nil, true},
	}
	for _, tc := range tests {
		got, err := compareConditionValues(tc.left, tc.op, tc.right)
		if err != nil {
			t.Fatalf("op=%s unexpected err: %v", tc.op, err)
		}
		if got != tc.want {
			t.Fatalf("compareConditionValues(%v, %q, %v) = %v, want %v", tc.left, tc.op, tc.right, got, tc.want)
		}
	}

	// Bidirectional {{steps.*}} and {{nodes.*}} interpolation parity.
	sc := StepContext{
		PreviousOutputs: map[string]json.RawMessage{
			"fetch": json.RawMessage(`{"body":{"order_id":"ORD-42"}}`),
		},
	}
	out := InterpolateStepConfig(json.RawMessage(`{"a":"{{steps.fetch.body.order_id}}","b":"{{nodes.fetch.body.order_id}}"}`), sc)
	if string(out) != `{"a":"ORD-42","b":"ORD-42"}` {
		t.Fatalf("expected bidirectional steps/nodes interpolation, got %s", string(out))
	}

	// matchTriggerFilters compatibility with match_field variants.
	evt := json.RawMessage(`{"table_slug":"orders","status":"paid","amount":120}`)
	if !matchTriggerFilters(json.RawMessage(`{"match_field":"status","match_value":"paid"}`), evt) {
		t.Fatalf("expected match_field+match_value to match")
	}
	if matchTriggerFilters(json.RawMessage(`{"match_field":"status","match_value":"pending"}`), evt) {
		t.Fatalf("expected mismatched match_field+match_value to fail")
	}
	if !matchTriggerFilters(json.RawMessage(`{"match_field":"status=paid"}`), evt) {
		t.Fatalf("expected match_field key=value shorthand to match")
	}
	if !matchTriggerFilters(json.RawMessage(`{"match_field":{"table_slug":"orders"}}`), evt) {
		t.Fatalf("expected match_field map form to match")
	}
	if !matchTriggerFilters(json.RawMessage(`{"match_field":"status"}`), evt) {
		t.Fatalf("expected match_field presence check to match")
	}
	if matchTriggerFilters(json.RawMessage(`{"match_field":"missing_key"}`), evt) {
		t.Fatalf("expected missing match_field presence check to fail")
	}
}

func TestQJSWasmSandboxNormalTimeoutAndOOMProtection(t *testing.T) {
	ctx := context.Background()

	t.Run("normal execution with main(input) and console.log", func(t *testing.T) {
		res, err := RunJSCode(ctx, JSSandboxRequest{
			Code: `
				function main(input) {
					console.log("hello", input.trigger.name);
					return {
						doubled: input.trigger.value * 2,
						upper: input.trigger.name.toUpperCase()
					};
				}
			`,
			Input: map[string]any{
				"trigger": map[string]any{"name": "fdbase", "value": 21},
			},
			Timeout: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("RunJSCode normal failed: %v", err)
		}
		var out map[string]any
		if err := json.Unmarshal(res.Output, &out); err != nil {
			t.Fatalf("unmarshal output: %v", err)
		}
		if out["doubled"] != float64(42) || out["upper"] != "FDBASE" {
			t.Fatalf("unexpected output: %+v", out)
		}
		if !strings.Contains(res.Logs, "hello fdbase") {
			t.Fatalf("expected console log captured, got %q", res.Logs)
		}
	})

	t.Run("infinite loop killed by context timeout", func(t *testing.T) {
		start := time.Now()
		_, err := RunJSCode(ctx, JSSandboxRequest{
			Code:    `while (true) {}`,
			Timeout: 250 * time.Millisecond,
		})
		elapsed := time.Since(start)
		if !errors.Is(err, ErrSandboxTimeout) {
			t.Fatalf("expected ErrSandboxTimeout, got %v (elapsed=%v)", err, elapsed)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("timeout took too long: %v", elapsed)
		}
	})

	t.Run("OOM protection blocks 'a'.repeat(1e9) without crashing host", func(t *testing.T) {
		_, err := RunJSCode(ctx, JSSandboxRequest{
			Code:             `return { boom: 'a'.repeat(1e9) };`,
			Timeout:          2 * time.Second,
			MemoryLimitBytes: 16 * 1024 * 1024,
		})
		if err == nil {
			t.Fatalf("expected OOM error for 'a'.repeat(1e9), got nil")
		}
		if !errors.Is(err, ErrSandboxOOM) && !strings.Contains(strings.ToLower(err.Error()), "memory") && !strings.Contains(strings.ToLower(err.Error()), "string") {
			t.Fatalf("expected OOM/memory error, got: %v", err)
		}

		// Verify host process & subsequent Wasm sandbox runs remain 100% healthy!
		okRes, okErr := RunJSCode(ctx, JSSandboxRequest{
			Code:    `return { healthy: 1 + 1 };`,
			Timeout: 2 * time.Second,
		})
		if okErr != nil {
			t.Fatalf("subsequent RunJSCode failed after OOM trap: %v", okErr)
		}
		if !strings.Contains(string(okRes.Output), `"healthy":2`) {
			t.Fatalf("unexpected healthy output: %s", string(okRes.Output))
		}
	})
}

func TestCredentialDomainAllowlistValidation(t *testing.T) {
	allowed := []string{"api.stripe.com", "*.github.com"}

	if err := ValidateCredentialDomain(allowed, "https://api.stripe.com/v1/charges"); err != nil {
		t.Fatalf("expected exact domain match to pass: %v", err)
	}
	if err := ValidateCredentialDomain(allowed, "https://api.github.com:443/repos"); err != nil {
		t.Fatalf("expected wildcard subdomain match to pass: %v", err)
	}
	if err := ValidateCredentialDomain(allowed, "https://evil-attacker.com/steal"); !errors.Is(err, ErrCredentialDomainDenied) {
		t.Fatalf("expected ErrCredentialDomainDenied for attacker domain, got %v", err)
	}
	if err := ValidateCredentialDomain(allowed, "https://notgithub.com/steal"); !errors.Is(err, ErrCredentialDomainDenied) {
		t.Fatalf("expected suffix spoof domain rejected, got %v", err)
	}
	if err := ValidateCredentialDomain(allowed, "https://github.com/root"); !errors.Is(err, ErrCredentialDomainDenied) {
		t.Fatalf("expected apex domain rejected by *.github.com wildcard, got %v", err)
	}
}

func TestQAFixesConfigAliasesCodeExprAndSandboxOutputCap(t *testing.T) {
	ctx := context.Background()

	var capturedLLM LLMDirectRequest
	var capturedHTTP HTTPRequestV2Input
	svc := NewService(nil, nil, nil)
	svc.SetV2Executor(V2NodeExecutorFuncs{
		LLMDirectFunc: func(_ context.Context, _ StepContext, req LLMDirectRequest) (json.RawMessage, error) {
			capturedLLM = req
			return json.RawMessage(`{"category_id":"vip","handle":"case_vip"}`), nil
		},
		HTTPRequestV2Func: func(_ context.Context, _ StepContext, req HTTPRequestV2Input) (json.RawMessage, error) {
			capturedHTTP = req
			return json.RawMessage(`{"status_code":200,"body":{"ok":true}}`), nil
		},
	})

	// 1. Switch with frontend `expression: "{{trigger.category}}"` routes accurately instead of falling to default.
	swGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "sw", Type: NodeTypeSwitch, Config: json.RawMessage(`{
				"expression": "{{trigger.category}}",
				"cases": [
					{"id": "vip", "value": "vip"},
					{"id": "normal", "value": "normal"}
				]
			}`)},
			{ID: "vip_node", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"hit":"vip"}}`)},
			{ID: "def_node", Type: NodeTypeSet, Config: json.RawMessage(`{"values":{"hit":"default"}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "sw"},
			{ID: "e2", Source: "sw", SourceHandle: "case_vip", Target: "vip_node"},
			{ID: "e3", Source: "sw", SourceHandle: "default", Target: "def_node"},
		},
	}
	swRes, err := svc.ExecuteGraphInMemory(ctx, Workflow{ID: "wf-sw-alias"}, swGraph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"category":"vip"}`),
	})
	if err != nil || swRes.Status != RunStatusSucceeded {
		t.Fatalf("switch expression alias failed: status=%s err=%v (%s)", swRes.Status, err, swRes.Error)
	}
	swOuts := unmarshalOutputsMap(swRes.ContextJSON)
	if _, ok := swOuts["vip_node"]; !ok {
		t.Fatalf("expected vip_node executed via switch expression, outputs=%v", swOuts)
	}
	if _, ok := swOuts["def_node"]; ok {
		t.Fatalf("expected def_node skipped")
	}

	// 2. Code node with language="expr", LLM aliases, HTTP timeout_ms, wait_webhook correlation_key, iteration error_strategy.
	aliasGraph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "expr_code", Type: NodeTypeCode, Config: json.RawMessage(`{"language":"expr","code":"trigger.amount * 3"}`)},
			{ID: "cls", Type: NodeTypeLLMClassify, Config: json.RawMessage(`{
				"model_alias": "fast-model",
				"text": "urgent vip ticket",
				"classes": ["vip", "std"],
				"json_schema": {"type":"object"}
			}`)},
			{ID: "http_v2", Type: NodeTypeHTTPRequest, Config: json.RawMessage(`{
				"method": "POST",
				"url": "https://api.example.com/hook",
				"timeout_ms": 2500
			}`)},
			{ID: "wh_wait", Type: NodeTypeWaitWebhook, Config: json.RawMessage(`{"correlation_key":"corr-xyz-123"}`)},
			{ID: "iter", Type: NodeTypeIteration, Config: json.RawMessage(`{"items":[1,2],"error_strategy":"omit"}`)},
			{ID: "iter_child", Type: NodeTypeSet, ParentID: "iter", Config: json.RawMessage(`{"values":{"ok":true}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "expr_code"},
			{ID: "e2", Source: "expr_code", Target: "cls"},
			{ID: "e3", Source: "cls", SourceHandle: "case_vip", Target: "http_v2"},
			{ID: "e4", Source: "http_v2", Target: "iter"},
			{ID: "e5", Source: "iter", SourceHandle: "loop_body", Target: "iter_child"},
			{ID: "e6", Source: "iter", Target: "wh_wait"},
		},
	}
	if err := ValidateWorkflowGraph(aliasGraph); err != nil {
		t.Fatalf("ValidateWorkflowGraph(aliasGraph) failed: %v", err)
	}
	aliasRes, err := svc.ExecuteGraphInMemory(ctx, Workflow{ID: "wf-aliases"}, aliasGraph, GraphExecInput{
		TriggerEvent: json.RawMessage(`{"amount":7}`),
	})
	if err != nil {
		t.Fatalf("aliasGraph execution failed: %v", err)
	}
	if aliasRes.Status != RunStatusWaiting {
		t.Fatalf("expected RunStatusWaiting on wait_webhook, got %s (err=%s)", aliasRes.Status, aliasRes.Error)
	}
	outs := unmarshalOutputsMap(aliasRes.ContextJSON)
	if !strings.Contains(string(outs["expr_code"]), `"result":21`) {
		t.Fatalf("expected code language=expr result=21, got %s", string(outs["expr_code"]))
	}
	if capturedLLM.Model != "fast-model" || capturedLLM.Prompt != "urgent vip ticket" || len(capturedLLM.Categories) != 2 || len(capturedLLM.ResponseSchema) == 0 {
		t.Fatalf("LLM aliases not resolved properly: %+v", capturedLLM)
	}
	if capturedHTTP.TimeoutSeconds != 3 {
		t.Fatalf("expected timeout_ms=2500 -> TimeoutSeconds=3, got %d", capturedHTTP.TimeoutSeconds)
	}
	if len(aliasRes.Waits) != 1 || aliasRes.Waits[0].ExternalKey != "corr-xyz-123" {
		t.Fatalf("expected wait_webhook correlation_key='corr-xyz-123', got %+v", aliasRes.Waits)
	}

	// 3. validateStepsForSchema accepts v2 step types when allowDAGTypes=true and rejects them for v1.
	v2Steps := []WorkflowStep{
		{ID: "n1", Type: NodeTypeHTTPRequest, Config: json.RawMessage(`{"url":"https://example.com"}`)},
		{ID: "n2", Type: NodeTypeCode, Config: json.RawMessage(`{"code":"return {ok:true};"}`)},
		{ID: "n3", Type: NodeTypeSwitch, Config: json.RawMessage(`{}`)},
	}
	if err := validateStepsForSchema(v2Steps, true); err != nil {
		t.Fatalf("expected v2 step types allowed for schema_version=2: %v", err)
	}
	if err := validateSteps(v2Steps); err == nil {
		t.Fatalf("expected v1 validateSteps to reject v2-only step types")
	}

	// 4. QJS Wasm sandbox output size cap prevents PG WAL bloat.
	_, bigErr := RunJSCode(ctx, JSSandboxRequest{
		Code:           `return { blob: 'x'.repeat(2048) };`,
		Timeout:        2 * time.Second,
		MaxOutputBytes: 512,
	})
	if !errors.Is(bigErr, ErrSandboxOutputTooLarge) {
		t.Fatalf("expected ErrSandboxOutputTooLarge, got %v", bigErr)
	}
}

func TestDAGV2IterationItemsHardCapRejected(t *testing.T) {
	ctx := context.Background()
	svc := NewService(nil, nil, nil)

	oversized := make([]any, MaxIterationItemsHardCap+1)
	for i := range oversized {
		oversized[i] = i
	}
	iterCfg, err := json.Marshal(map[string]any{
		"items":           oversized,
		"max_concurrency": 4,
	})
	if err != nil {
		t.Fatalf("marshal oversized iteration config: %v", err)
	}

	graph := WorkflowGraph{
		SchemaVersion: 2,
		Nodes: []WorkflowNode{
			{ID: "trig", Type: NodeTypeTrigger},
			{ID: "iter", Type: NodeTypeIteration, Config: iterCfg},
			{ID: "iter_child", Type: NodeTypeSet, ParentID: "iter", Config: json.RawMessage(`{"values":{"ok":true}}`)},
		},
		Edges: []WorkflowEdge{
			{ID: "e1", Source: "trig", Target: "iter"},
			{ID: "e2", Source: "iter", SourceHandle: "loop_body", Target: "iter_child"},
		},
	}

	// Direct container execution must return ErrInvalidInput deterministically.
	_, directErr := svc.executeIterationContainerNode(
		ctx,
		Workflow{ID: "wf-iter-cap"},
		WorkflowRun{ID: "run-iter-cap"},
		graph,
		graph.Nodes[1],
		StepContext{PreviousOutputs: map[string]json.RawMessage{}},
		iterCfg,
		map[string]any{},
		true,
	)
	if !errors.Is(directErr, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when items exceed MaxIterationItemsHardCap (%d), got %v", MaxIterationItemsHardCap, directErr)
	}

	// Full DAG execution must fail the run deterministically with the hard-cap error.
	res, err := svc.ExecuteGraphInMemory(ctx, Workflow{ID: "wf-iter-cap"}, graph, GraphExecInput{})
	if err != nil {
		t.Fatalf("ExecuteGraphInMemory unexpected transport error: %v", err)
	}
	if res.Status != RunStatusFailed || !strings.Contains(res.Error, "exceeds hard cap") {
		t.Fatalf("expected RunStatusFailed with hard-cap error, got status=%s err=%q", res.Status, res.Error)
	}
}
