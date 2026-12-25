package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDAGPlan_LinearOptInInvariant(t *testing.T) {
	linear := []WorkflowStep{
		{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"one"}`)},
		{ID: "s2", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"two"}`)},
		{ID: "s3", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"gate"}`)},
		{ID: "s4", Type: StepTypeTableUpsert, Config: json.RawMessage(`{"table":"t"}`)},
	}
	if hasExplicitDAG(linear) {
		t.Fatalf("expected linear workflow without depends_on/parallel_group to NOT enable DAG mode")
	}
	if err := validateSteps(linear); err != nil {
		t.Fatalf("validateSteps(linear) unexpected error: %v", err)
	}
}

func TestDAGPlan_TopologicalWavesAndValidation(t *testing.T) {
	t.Run("diamond depends_on partitions into 3 deterministic waves", func(t *testing.T) {
		steps := []WorkflowStep{
			{ID: "fetch", Type: StepTypeHTTPWebhook},
			{ID: "enrich_a", Type: StepTypeKBSearch, DependsOn: []string{"fetch"}},
			{ID: "enrich_b", Type: StepTypeAgentPrompt, DependsOn: []string{"fetch"}},
			{ID: "merge", Type: StepTypeTableUpsert, DependsOn: []string{"enrich_a", "enrich_b"}},
		}
		if !hasExplicitDAG(steps) {
			t.Fatalf("expected hasExplicitDAG=true")
		}
		plan, err := BuildDAGPlan(steps)
		if err != nil {
			t.Fatalf("BuildDAGPlan failed: %v", err)
		}
		if len(plan.Waves) != 3 {
			t.Fatalf("expected 3 waves, got %d: %+v", len(plan.Waves), plan.Waves)
		}
		if !reflect.DeepEqual(plan.Waves[0].StepIndices, []int{0}) {
			t.Fatalf("wave 0 = %v, want [0]", plan.Waves[0].StepIndices)
		}
		if !reflect.DeepEqual(plan.Waves[1].StepIndices, []int{1, 2}) {
			t.Fatalf("wave 1 = %v, want [1 2]", plan.Waves[1].StepIndices)
		}
		if !reflect.DeepEqual(plan.Waves[2].StepIndices, []int{3}) {
			t.Fatalf("wave 2 = %v, want [3]", plan.Waves[2].StepIndices)
		}
	})

	t.Run("parallel_group shorthand forms concurrent blocks with implicit barriers", func(t *testing.T) {
		steps := []WorkflowStep{
			{ID: "init", Type: StepTypeNotify},
			{ID: "p1", Type: StepTypeHTTPWebhook, ParallelGroup: "fetchers"},
			{ID: "p2", Type: StepTypeHTTPWebhook, ParallelGroup: "fetchers"},
			{ID: "p3", Type: StepTypeHTTPWebhook, ParallelGroup: "fetchers"},
			{ID: "done", Type: StepTypeTableUpsert},
		}
		plan, err := BuildDAGPlan(steps)
		if err != nil {
			t.Fatalf("BuildDAGPlan failed: %v", err)
		}
		if len(plan.Waves) != 3 {
			t.Fatalf("expected 3 waves, got %d: %+v", len(plan.Waves), plan.Waves)
		}
		if !reflect.DeepEqual(plan.Waves[0].StepIndices, []int{0}) ||
			!reflect.DeepEqual(plan.Waves[1].StepIndices, []int{1, 2, 3}) ||
			!reflect.DeepEqual(plan.Waves[2].StepIndices, []int{4}) {
			t.Fatalf("unexpected parallel_group waves: %+v", plan.Waves)
		}
	})

	t.Run("approval_gate is ALWAYS a singleton wave barrier even alongside parallel siblings", func(t *testing.T) {
		steps := []WorkflowStep{
			{ID: "init", Type: StepTypeNotify},
			{ID: "gate", Type: StepTypeApprovalGate, DependsOn: []string{"init"}},
			{ID: "side_a", Type: StepTypeNotify, DependsOn: []string{"init"}},
			{ID: "side_b", Type: StepTypeNotify, DependsOn: []string{"init"}},
			{ID: "final", Type: StepTypeTableUpsert, DependsOn: []string{"gate", "side_a", "side_b"}},
		}
		plan, err := BuildDAGPlan(steps)
		if err != nil {
			t.Fatalf("BuildDAGPlan failed: %v", err)
		}
		// Wave 0: [init]
		// Wave 1: [side_a, side_b] (concurrent non-gates)
		// Wave 2: [gate] (singleton approval barrier)
		// Wave 3: [final]
		if len(plan.Waves) != 4 {
			t.Fatalf("expected 4 waves, got %d: %+v", len(plan.Waves), plan.Waves)
		}
		if !reflect.DeepEqual(plan.Waves[1].StepIndices, []int{2, 3}) {
			t.Fatalf("wave 1 = %v, want [2 3]", plan.Waves[1].StepIndices)
		}
		if !reflect.DeepEqual(plan.Waves[2].StepIndices, []int{1}) || !plan.Waves[2].IsApprovalBarrier {
			t.Fatalf("wave 2 = %+v, want singleton approval barrier [1]", plan.Waves[2])
		}
		if !reflect.DeepEqual(plan.Waves[3].StepIndices, []int{4}) {
			t.Fatalf("wave 3 = %v, want [4]", plan.Waves[3].StepIndices)
		}
	})

	t.Run("approval_gate inside parallel_group splits into strict barrier", func(t *testing.T) {
		steps := []WorkflowStep{
			{ID: "a", Type: StepTypeNotify, ParallelGroup: "g1"},
			{ID: "gate", Type: StepTypeApprovalGate, ParallelGroup: "g1"},
			{ID: "b", Type: StepTypeNotify, ParallelGroup: "g1"},
		}
		plan, err := BuildDAGPlan(steps)
		if err != nil {
			t.Fatalf("BuildDAGPlan failed: %v", err)
		}
		if len(plan.Waves) != 3 {
			t.Fatalf("expected 3 waves around approval_gate barrier, got %d: %+v", len(plan.Waves), plan.Waves)
		}
		if !plan.Waves[1].IsApprovalBarrier || !reflect.DeepEqual(plan.Waves[1].StepIndices, []int{1}) {
			t.Fatalf("expected wave 1 to be singleton approval_gate barrier, got %+v", plan.Waves[1])
		}
	})

	t.Run("rejects cycles, self-dependencies, unknown refs, and duplicate IDs", func(t *testing.T) {
		cases := []struct {
			name  string
			steps []WorkflowStep
		}{
			{
				name: "self dependency",
				steps: []WorkflowStep{
					{ID: "a", Type: StepTypeNotify, DependsOn: []string{"a"}},
				},
			},
			{
				name: "2-node cycle",
				steps: []WorkflowStep{
					{ID: "a", Type: StepTypeNotify, DependsOn: []string{"b"}},
					{ID: "b", Type: StepTypeNotify, DependsOn: []string{"a"}},
				},
			},
			{
				name: "3-node cycle after valid root",
				steps: []WorkflowStep{
					{ID: "root", Type: StepTypeNotify},
					{ID: "a", Type: StepTypeNotify, DependsOn: []string{"root", "c"}},
					{ID: "b", Type: StepTypeNotify, DependsOn: []string{"a"}},
					{ID: "c", Type: StepTypeNotify, DependsOn: []string{"b"}},
				},
			},
			{
				name: "unknown depends_on target",
				steps: []WorkflowStep{
					{ID: "a", Type: StepTypeNotify, DependsOn: []string{"does_not_exist"}},
				},
			},
			{
				name: "duplicate step ID in DAG mode",
				steps: []WorkflowStep{
					{ID: "dup", Type: StepTypeNotify},
					{ID: "dup", Type: StepTypeNotify, DependsOn: []string{"dup"}},
				},
			},
			{
				name: "duplicate step ID in parallel_group mode",
				steps: []WorkflowStep{
					{ID: "dup", Type: StepTypeNotify, ParallelGroup: "p"},
					{ID: "dup", Type: StepTypeNotify, ParallelGroup: "p"},
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				err := validateSteps(tc.steps)
				if !errors.Is(err, ErrInvalidInput) {
					t.Fatalf("case %q: expected ErrInvalidInput, got %v", tc.name, err)
				}
			})
		}
	})
}

func TestMarshalOutputPatch_SpecialKeysAndMultiMerge(t *testing.T) {
	p1 := marshalOutputPatch(`step "quoted"\1`, json.RawMessage(`{"ok":true,"n":42}`))
	if !json.Valid(p1) {
		t.Fatalf("invalid single patch JSON: %s", string(p1))
	}
	var m1 map[string]json.RawMessage
	if err := json.Unmarshal(p1, &m1); err != nil {
		t.Fatalf("unmarshal single patch: %v", err)
	}
	if string(m1[`step "quoted"\1`]) != `{"ok":true,"n":42}` {
		t.Fatalf("unexpected single patch value: %s", string(m1[`step "quoted"\1`]))
	}

	pMulti := marshalMultiOutputPatch([]outputPatchEntry{
		{Key: "a", Val: json.RawMessage(`{"v":1}`)},
		{Key: "b", Val: json.RawMessage(`{"v":2}`)},
	})
	if string(pMulti) != `{"a":{"v":1},"b":{"v":2}}` {
		t.Fatalf("unexpected multi patch: %s", string(pMulti))
	}
	if string(marshalMultiOutputPatch(nil)) != `{}` {
		t.Fatalf("expected empty object for empty multi patch")
	}
}

func TestPG17_LinearBackwardCompatibility_StrictSequentialAndIncrementalContext(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var (
		inFlight atomic.Int32
		maxConc  atomic.Int32
		mu       sync.Mutex
		order    []string
	)

	svc := NewService(fx.pool, ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				prev := maxConc.Load()
				if cur <= prev || maxConc.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
			mu.Lock()
			order = append(order, sc.StepID)
			mu.Unlock()
			return json.Marshal(map[string]any{
				"step_id":  sc.StepID,
				"seq":      sc.StepIndex,
				"received": json.RawMessage(cfg),
			})
		},
	}, nil)

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "Strict Sequential Legacy Flow",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "s0", Type: StepTypeNotify, Config: json.RawMessage(`{"msg":"first"}`)},
			{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"msg":"prev={{steps.s0.step_id}}"}`)},
			{ID: "s2", Type: StepTypeNotify, Config: json.RawMessage(`{"msg":"prev={{steps.s1.step_id}}"}`)},
			{ID: "s3", Type: StepTypeNotify, Config: json.RawMessage(`{"msg":"prev={{steps.s2.step_id}}"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	res, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"origin":"legacy"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if res.Status != RunStatusSucceeded {
		t.Fatalf("status=%q err=%q", res.Status, res.Error)
	}
	if maxConc.Load() != 1 {
		t.Fatalf("linear workflow MUST execute strictly sequentially (maxConc=1), got %d", maxConc.Load())
	}
	wantOrder := []string{"s0", "s1", "s2", "s3"}
	if !reflect.DeepEqual(order, wantOrder) {
		t.Fatalf("execution order = %v, want %v", order, wantOrder)
	}
	if res.CurrentStepIndex != 4 {
		t.Fatalf("CurrentStepIndex = %d, want 4", res.CurrentStepIndex)
	}

	// Verify incremental context_json || $patch::jsonb retained ALL 4 step outputs intact.
	outputs := unmarshalOutputsMap(res.ContextJSON)
	if len(outputs) != 4 {
		t.Fatalf("expected 4 step outputs in context_json, got %d: %s", len(outputs), string(res.ContextJSON))
	}
	for _, id := range wantOrder {
		if _, ok := outputs[id]; !ok {
			t.Fatalf("missing output for %s in context_json: %s", id, string(res.ContextJSON))
		}
	}
	if !strings.Contains(string(outputs["s3"]), `"prev=s2"`) {
		t.Fatalf("expected s3 interpolated previous step s2, got %s", string(outputs["s3"]))
	}
}

func TestPG17_DAGWaveParallelism_ApprovalBarrierAndResume(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var (
		inFlight        atomic.Int32
		maxWaveObserved atomic.Int32
		postGateRan     atomic.Int32
		preGateCounts   sync.Map
	)

	svc := NewService(fx.pool, ActionExecutorFuncs{
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				prev := maxWaveObserved.Load()
				if cur <= prev || maxWaveObserved.CompareAndSwap(prev, cur) {
					break
				}
			}
			// Track invocation count per step ID to prove pre-gate steps are NEVER re-executed on resume.
			cntPtr, _ := preGateCounts.LoadOrStore(sc.StepID, new(atomic.Int32))
			cntPtr.(*atomic.Int32).Add(1)
			if strings.HasPrefix(sc.StepID, "post_") {
				postGateRan.Add(1)
			}
			time.Sleep(45 * time.Millisecond)
			return json.Marshal(map[string]any{
				"step": sc.StepID,
				"cfg":  json.RawMessage(cfg),
			})
		},
		CreateApprovalFunc: func(_ context.Context, sc StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
			if inFlight.Load() != 0 {
				return "", nil, fmt.Errorf("approval_gate ran concurrently with %d in-flight steps", inFlight.Load())
			}
			return "apv-dag-barrier-1", json.RawMessage(`{"approval_id":"apv-dag-barrier-1"}`), nil
		},
	}, nil)
	svc.SetMaxWaveConcurrency(3)

	// DAG:
	//   init (Wave 0)
	//   -> w1_a, w1_b, w1_c, w1_d (Wave 1, concurrent bounded by maxWaveConcurrency=3)
	//   -> gate (Wave 2, singleton approval_gate barrier!)
	//   -> post_1, post_2 (Wave 3, concurrent after approval, interpolating w1_* & gate!)
	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "DAG Diamond + Approval Barrier",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "init", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"phase":"init"}`)},
			{ID: "w1_a", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "w1_b", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "w1_c", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "w1_d", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "gate", Type: StepTypeApprovalGate, DependsOn: []string{"w1_a", "w1_b", "w1_c", "w1_d"}, Config: json.RawMessage(`{"title":"Approve DAG"}`)},
			{ID: "post_1", Type: StepTypeHTTPWebhook, DependsOn: []string{"gate"}, Config: json.RawMessage(`{"a":"{{steps.w1_a.step}}","dec":"{{steps.gate.decision}}"}`)},
			{ID: "post_2", Type: StepTypeHTTPWebhook, DependsOn: []string{"gate"}, Config: json.RawMessage(`{"d":"{{steps.w1_d.step}}","dec":"{{steps.gate.decision}}"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	suspended, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"req":"dag-1"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if suspended.Status != RunStatusWaitingApproval {
		t.Fatalf("status=%q err=%q, want waiting_approval", suspended.Status, suspended.Error)
	}
	if suspended.WaitingApprovalID != "apv-dag-barrier-1" {
		t.Fatalf("WaitingApprovalID=%q, want apv-dag-barrier-1", suspended.WaitingApprovalID)
	}
	if postGateRan.Load() != 0 {
		t.Fatalf("post-gate steps MUST NOT run before approval, got %d", postGateRan.Load())
	}
	if obs := maxWaveObserved.Load(); obs < 2 || obs > 3 {
		t.Fatalf("expected concurrent wave parallelism in [2,3] (bounded by 3), got %d", obs)
	}

	// Resume from approval -> Wave 3 (post_1, post_2) should run concurrently without re-running Waves 0..1.
	resumed, err := svc.ResumeFromApproval(ctx, "apv-dag-barrier-1", DecisionApproved)
	if err != nil {
		t.Fatalf("ResumeFromApproval: %v", err)
	}
	if resumed.Status != RunStatusSucceeded {
		t.Fatalf("resumed status=%q err=%q, want succeeded", resumed.Status, resumed.Error)
	}
	if postGateRan.Load() != 2 {
		t.Fatalf("expected both post-gate steps to run once, got %d", postGateRan.Load())
	}
	for _, preID := range []string{"init", "w1_a", "w1_b", "w1_c", "w1_d"} {
		v, ok := preGateCounts.Load(preID)
		if !ok || v.(*atomic.Int32).Load() != 1 {
			t.Fatalf("expected pre-gate step %s to run exactly once, got %v", preID, v)
		}
	}
	outputs := unmarshalOutputsMap(resumed.ContextJSON)
	if len(outputs) != 8 {
		t.Fatalf("expected 8 outputs in context_json, got %d: %s", len(outputs), string(resumed.ContextJSON))
	}
	var post1 struct {
		Step string            `json:"step"`
		Cfg  map[string]string `json:"cfg"`
	}
	if err := json.Unmarshal(outputs["post_1"], &post1); err != nil {
		t.Fatalf("unmarshal post_1: %v", err)
	}
	if post1.Cfg["a"] != "w1_a" || post1.Cfg["dec"] != "approved" {
		t.Fatalf("post_1 did not receive merged upstream + gate outputs: %+v", post1)
	}
	var post2 struct {
		Step string            `json:"step"`
		Cfg  map[string]string `json:"cfg"`
	}
	if err := json.Unmarshal(outputs["post_2"], &post2); err != nil {
		t.Fatalf("unmarshal post_2: %v", err)
	}
	if post2.Cfg["d"] != "w1_d" || post2.Cfg["dec"] != "approved" {
		t.Fatalf("post_2 did not receive merged upstream + gate outputs: %+v", post2)
	}
}

func TestPG17_DAGApprovalBarrierSiblingNotRerunOnResumeAndDryRunDraft(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var sideRuns atomic.Int32
	svc := NewService(fx.pool, ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			if sc.StepID == "side_work" {
				sideRuns.Add(1)
			}
			return json.Marshal(map[string]any{"id": sc.StepID, "cfg": json.RawMessage(cfg)})
		},
		CreateApprovalFunc: func(_ context.Context, _ StepContext, _ ApprovalCreateRequest) (string, json.RawMessage, error) {
			return "apv-dag-sibling-1", json.RawMessage(`{"approval_id":"apv-dag-sibling-1"}`), nil
		},
	}, nil)

	// Note: gate is at step index 1, side_work is at step index 2 (both depend on init).
	// DAG wave partitioning runs side_work in Wave 1 BEFORE gate in Wave 2, so resuming
	// from approval MUST resume at Wave 3 (final) without re-executing side_work!
	steps := []WorkflowStep{
		{ID: "init", Type: StepTypeNotify, Config: json.RawMessage(`{"v":"start"}`)},
		{ID: "gate", Type: StepTypeApprovalGate, DependsOn: []string{"init"}, Config: json.RawMessage(`{"title":"Gate"}`)},
		{ID: "side_work", Type: StepTypeNotify, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.id}}"}`)},
		{ID: "final", Type: StepTypeNotify, DependsOn: []string{"gate", "side_work"}, Config: json.RawMessage(`{"s":"{{steps.side_work.id}}","g":"{{steps.gate.decision}}"}`)},
	}

	// Verify DryRunDraft executes DAG in topological order cleanly in memory.
	draftRes, err := svc.DryRunDraft(ctx, DryRunDraftInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "DAG Draft",
		TriggerType: TriggerManual,
		Steps:       steps,
	})
	if err != nil {
		t.Fatalf("DryRunDraft DAG failed: %v", err)
	}
	if draftRes.Status != RunStatusSucceeded || len(draftRes.Nodes) != 4 {
		t.Fatalf("unexpected DryRunDraft DAG result: status=%q nodes=%d err=%q", draftRes.Status, len(draftRes.Nodes), draftRes.Error)
	}

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "DAG Sibling Approval Resume",
		TriggerType: TriggerManual,
		Steps:       steps,
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	susp, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if susp.Status != RunStatusWaitingApproval {
		t.Fatalf("status=%q, want waiting_approval", susp.Status)
	}
	if sideRuns.Load() != 1 {
		t.Fatalf("expected side_work to run once before gate barrier, got %d", sideRuns.Load())
	}

	resumed, err := svc.ResumeFromApproval(ctx, "apv-dag-sibling-1", DecisionApproved)
	if err != nil {
		t.Fatalf("ResumeFromApproval: %v", err)
	}
	if resumed.Status != RunStatusSucceeded {
		t.Fatalf("resumed status=%q err=%q, want succeeded", resumed.Status, resumed.Error)
	}
	if sideRuns.Load() != 1 {
		t.Fatalf("side_work MUST NOT re-run on approval resume; ran %d times", sideRuns.Load())
	}
	outs := unmarshalOutputsMap(resumed.ContextJSON)
	var finalOut struct {
		Cfg map[string]string `json:"cfg"`
	}
	if err := json.Unmarshal(outs["final"], &finalOut); err != nil {
		t.Fatalf("unmarshal final: %v", err)
	}
	if finalOut.Cfg["s"] != "side_work" || finalOut.Cfg["g"] != "approved" {
		t.Fatalf("final step missing expected upstream outputs: %+v", finalOut)
	}
}

func TestPG17_DAGRetryRunReusesPriorWaves(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var (
		initRuns  atomic.Int32
		failOnce  atomic.Bool
	)
	failOnce.Store(true)

	svc := NewService(fx.pool, ActionExecutorFuncs{
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			if sc.StepID == "init" {
				initRuns.Add(1)
			}
			if sc.StepID == "w1_b" && failOnce.CompareAndSwap(true, false) {
				return nil, errors.New("transient-w1-b")
			}
			return json.Marshal(map[string]any{"step": sc.StepID, "cfg": json.RawMessage(cfg)})
		},
	}, nil)

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "DAG Retry Wave Reuse",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "init", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"v":"seed"}`)},
			{ID: "w1_a", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "w1_b", Type: StepTypeHTTPWebhook, DependsOn: []string{"init"}, Config: json.RawMessage(`{"from":"{{steps.init.step}}"}`)},
			{ID: "merge", Type: StepTypeHTTPWebhook, DependsOn: []string{"w1_a", "w1_b"}, Config: json.RawMessage(`{"a":"{{steps.w1_a.step}}","b":"{{steps.w1_b.step}}"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	first, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if first.Status != RunStatusFailed || !strings.Contains(first.Error, "transient-w1-b") {
		t.Fatalf("expected failed run with transient-w1-b, got status=%q err=%q", first.Status, first.Error)
	}

	retried, err := svc.RetryRun(ctx, fx.orgID, first.ID, RetryRunInput{})
	if err != nil {
		t.Fatalf("RetryRun: %v", err)
	}
	if retried.Status != RunStatusSucceeded {
		t.Fatalf("expected retried DAG run to succeed, got status=%q err=%q", retried.Status, retried.Error)
	}
	if initRuns.Load() != 1 {
		t.Fatalf("Wave 0 ('init') should have been reused without re-executing; initRuns=%d", initRuns.Load())
	}
	outs := unmarshalOutputsMap(retried.ContextJSON)
	if len(outs) != 4 {
		t.Fatalf("expected all 4 outputs in retried context_json, got %d: %s", len(outs), string(retried.ContextJSON))
	}
}

func TestPG17_DAGRetryRun_OutOfOrderStepZeroInWave1AndRetryBackoffCancel(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	t.Run("RetryRun when steps[0] depends on steps[1] reuses Wave 0 without re-executing it", func(t *testing.T) {
		var (
			step1Runs atomic.Int32
			failOnce  atomic.Bool
		)
		failOnce.Store(true)

		svc := NewService(fx.pool, ActionExecutorFuncs{
			HTTPWebhookFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
				if sc.StepID == "step1" {
					step1Runs.Add(1)
				}
				if sc.StepID == "step0" && failOnce.CompareAndSwap(true, false) {
					return nil, errors.New("fail-step0-in-wave1")
				}
				return json.Marshal(map[string]any{"step": sc.StepID, "cfg": json.RawMessage(cfg)})
			},
		}, nil)

		// steps[0] depends_on steps[1] -> Wave 0 = [1], Wave 1 = [0].
		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "DAG Out-of-Order Step 0 Retry",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "step0", Type: StepTypeHTTPWebhook, DependsOn: []string{"step1"}, Config: json.RawMessage(`{"from":"{{steps.step1.step}}"}`)},
				{ID: "step1", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"root":true}`)},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		first, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
		if err != nil {
			t.Fatalf("TriggerRun: %v", err)
		}
		if first.Status != RunStatusFailed || first.CurrentStepIndex != 0 {
			t.Fatalf("expected failed at step 0, got status=%q step=%d err=%q", first.Status, first.CurrentStepIndex, first.Error)
		}
		if step1Runs.Load() != 1 {
			t.Fatalf("expected step1 to run once in initial run, got %d", step1Runs.Load())
		}

		retried, err := svc.RetryRun(ctx, fx.orgID, first.ID, RetryRunInput{})
		if err != nil {
			t.Fatalf("RetryRun: %v", err)
		}
		if retried.Status != RunStatusSucceeded {
			t.Fatalf("expected retried run to succeed, got status=%q err=%q", retried.Status, retried.Error)
		}
		if step1Runs.Load() != 1 {
			t.Fatalf("Wave 0 (step1) MUST NOT be re-executed when retrying Wave 1 (step0); step1Runs=%d", step1Runs.Load())
		}
		// Verify step1 has exactly one skipped/reused node run and step0 has one succeeded node run.
		var sawStep1Skipped, sawStep0Succeeded bool
		for _, n := range retried.Nodes {
			if n.StepIndex == 1 {
				if n.Status != NodeStatusSkipped {
					t.Fatalf("expected step 1 node in retry run to be skipped/reused only, got %+v", n)
				}
				sawStep1Skipped = true
			}
			if n.StepIndex == 0 && n.Status == NodeStatusSucceeded {
				sawStep0Succeeded = true
			}
		}
		if !sawStep1Skipped || !sawStep0Succeeded {
			t.Fatalf("expected step1=skipped and step0=succeeded, got nodes=%+v", retried.Nodes)
		}
	})

	t.Run("sibling cancellation during retry backoff preserves attempt-1 error", func(t *testing.T) {
		attempt1Failed := make(chan struct{})
		svc := NewService(fx.pool, ActionExecutorFuncs{
			HTTPWebhookFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
				if sc.StepID == "retryer" {
					defer close(attempt1Failed)
					return nil, errors.New("attempt1-real-err")
				}
				// Wait until retryer has returned attempt 1 error and entered retry backoff sleep.
				<-attempt1Failed
				time.Sleep(25 * time.Millisecond)
				return nil, errors.New("sibling-terminal-err")
			},
		}, nil)

		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        "DAG Retry Backoff Cancel Error Preservation",
			TriggerType: TriggerManual,
			Steps: []WorkflowStep{
				{ID: "retryer", Type: StepTypeHTTPWebhook, ParallelGroup: "g", MaxRetries: 2, RetryBackoffMS: 1000},
				{ID: "sibling", Type: StepTypeHTTPWebhook, ParallelGroup: "g"},
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow: %v", err)
		}

		res, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
		if err != nil {
			t.Fatalf("TriggerRun: %v", err)
		}
		if res.Status != RunStatusFailed {
			t.Fatalf("expected failed run, got %q", res.Status)
		}
		var foundRetryerAttempt1 bool
		for _, n := range res.Nodes {
			if n.StepIndex == 0 && n.Attempt == 1 {
				foundRetryerAttempt1 = true
				if n.Error != "attempt1-real-err" {
					t.Fatalf("attempt-1 error was clobbered: got %q, want %q", n.Error, "attempt1-real-err")
				}
			}
		}
		if !foundRetryerAttempt1 {
			t.Fatalf("expected attempt-1 node for retryer in %+v", res.Nodes)
		}
	})
}

func TestPG17_DAGWaveFailureAtomicityAndParallelGroup(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	svc := NewService(fx.pool, ActionExecutorFuncs{
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, _ json.RawMessage) (json.RawMessage, error) {
			if sc.StepID == "p2" {
				return nil, errors.New("boom-p2")
			}
			time.Sleep(15 * time.Millisecond)
			return json.RawMessage(`{"ok":true}`), nil
		},
	}, nil)

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "DAG ParallelGroup Failure Test",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{ID: "p1", Type: StepTypeHTTPWebhook, ParallelGroup: "g1"},
			{ID: "p2", Type: StepTypeHTTPWebhook, ParallelGroup: "g1"},
			{ID: "p3", Type: StepTypeHTTPWebhook, ParallelGroup: "g1"},
			{ID: "after", Type: StepTypeHTTPWebhook},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	res, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun: %v", err)
	}
	if res.Status != RunStatusFailed {
		t.Fatalf("status=%q, want failed", res.Status)
	}
	if !strings.Contains(res.Error, "boom-p2") {
		t.Fatalf("expected error to contain boom-p2, got %q", res.Error)
	}
	// Step 3 ("after") MUST NOT have executed.
	for _, n := range res.Nodes {
		if n.StepIndex == 3 {
			t.Fatalf("downstream step 'after' must not run after wave failure: %+v", n)
		}
	}
}

func TestPG17_ClaimDueSchedules_BatchUNNEST_AllBranches(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, ActionExecutorFuncs{}, nil)

	now := time.Now().UTC().Truncate(time.Second)

	// Create 20 normal due workflows, 5 misfire-skip workflows (>5m overdue), and 1 corrupted cron schedule.
	const normalCount = 20
	const misfireCount = 5
	normalIDs := make(map[string]bool, normalCount)
	misfireIDs := make(map[string]bool, misfireCount)

	for i := 0; i < normalCount; i++ {
		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        fmt.Sprintf("UNNEST Normal %02d", i),
			TriggerType: TriggerSchedule,
			Steps:       []WorkflowStep{{ID: "n", Type: StepTypeNotify}},
			Schedule: &UpsertScheduleInput{
				CronExpr:      "*/5 * * * *",
				Timezone:      "UTC",
				MisfirePolicy: MisfirePolicyFireOnce,
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow normal %d: %v", i, err)
		}
		normalIDs[wf.ID] = true
		if _, err := fx.pool.Exec(ctx, `UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid`, wf.ID, now.Add(-30*time.Second)); err != nil {
			t.Fatalf("arm normal %d: %v", i, err)
		}
	}

	for i := 0; i < misfireCount; i++ {
		wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
			OrgID:       fx.orgID,
			SpaceSlug:   fx.spaceSlug,
			Name:        fmt.Sprintf("UNNEST Misfire %02d", i),
			TriggerType: TriggerSchedule,
			Steps:       []WorkflowStep{{ID: "n", Type: StepTypeNotify}},
			Schedule: &UpsertScheduleInput{
				CronExpr:      "*/5 * * * *",
				Timezone:      "UTC",
				MisfirePolicy: MisfirePolicySkip,
			},
		})
		if err != nil {
			t.Fatalf("CreateWorkflow misfire %d: %v", i, err)
		}
		misfireIDs[wf.ID] = true
		// 20 minutes past due -> exceeds 5m grace window -> silently skipped, next_run_at advanced, last_run_at untouched (NULL).
		if _, err := fx.pool.Exec(ctx, `UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid`, wf.ID, now.Add(-20*time.Minute)); err != nil {
			t.Fatalf("arm misfire %d: %v", i, err)
		}
	}

	// Corrupted cron schedule -> NextScheduledRun fails -> batch UNNEST sets next_run_at = NULL.
	corruptWF, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceSlug:   fx.spaceSlug,
		Name:        "UNNEST Corrupt Cron",
		TriggerType: TriggerSchedule,
		Steps:       []WorkflowStep{{ID: "n", Type: StepTypeNotify}},
		Schedule: &UpsertScheduleInput{
			CronExpr:      "*/5 * * * *",
			Timezone:      "UTC",
			MisfirePolicy: MisfirePolicyFireOnce,
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow corrupt: %v", err)
	}
	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_schedules SET cron_expr = 'not-a-cron', next_run_at = $2 WHERE workflow_id = $1::uuid`, corruptWF.ID, now.Add(-10*time.Second)); err != nil {
		t.Fatalf("corrupt schedule: %v", err)
	}

	claims, err := svc.ClaimDueSchedules(ctx, now, 50)
	if err != nil {
		t.Fatalf("ClaimDueSchedules: %v", err)
	}
	if len(claims) != normalCount {
		t.Fatalf("claimed %d schedules, want %d", len(claims), normalCount)
	}
	for _, c := range claims {
		if !normalIDs[c.WorkflowID] {
			t.Fatalf("unexpected claimed workflow %s", c.WorkflowID)
		}
		if c.Schedule.LastRunAt == nil || !c.Schedule.LastRunAt.Equal(now) {
			t.Fatalf("expected LastRunAt=%s, got %v", now, c.Schedule.LastRunAt)
		}
		if !c.NextRunAt.After(now) {
			t.Fatalf("expected NextRunAt > now, got %s", c.NextRunAt)
		}
	}

	// Verify misfire-skip schedules advanced next_run_at > now while leaving last_run_at NULL.
	for wfID := range misfireIDs {
		wf, err := svc.GetWorkflow(ctx, wfID)
		if err != nil || wf.Schedule == nil {
			t.Fatalf("GetWorkflow misfire %s: %v", wfID, err)
		}
		if wf.Schedule.LastRunAt != nil {
			t.Fatalf("misfire-skipped schedule %s should keep last_run_at=NULL, got %v", wfID, wf.Schedule.LastRunAt)
		}
		if wf.Schedule.NextRunAt == nil || !wf.Schedule.NextRunAt.After(now) {
			t.Fatalf("misfire-skipped schedule %s should advance next_run_at > now, got %v", wfID, wf.Schedule.NextRunAt)
		}
	}

	// Verify corrupt schedule had next_run_at cleared to NULL by UNNEST.
	corruptReloaded, err := svc.GetWorkflow(ctx, corruptWF.ID)
	if err != nil || corruptReloaded.Schedule == nil {
		t.Fatalf("GetWorkflow corrupt: %v", err)
	}
	if corruptReloaded.Schedule.NextRunAt != nil {
		t.Fatalf("corrupt schedule should have next_run_at=NULL, got %v", corruptReloaded.Schedule.NextRunAt)
	}
	if corruptReloaded.Schedule.LastRunAt != nil {
		t.Fatalf("corrupt schedule should keep last_run_at=NULL, got %v", corruptReloaded.Schedule.LastRunAt)
	}
}

func BenchmarkMarshalOutputPatch_vs_FullOutputsMap(b *testing.B) {
	outputs := make(map[string]json.RawMessage, 32)
	for i := 0; i < 32; i++ {
		outputs[fmt.Sprintf("step_%02d", i)] = json.RawMessage(
			fmt.Sprintf(`{"status":"succeeded","index":%d,"payload":"%s"}`, i, strings.Repeat("x", 512)),
		)
	}
	newVal := json.RawMessage(fmt.Sprintf(`{"status":"succeeded","index":32,"payload":"%s"}`, strings.Repeat("y", 512)))

	b.Run("IncrementalPatch", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			patch := marshalOutputPatch("step_32", newVal)
			if len(patch) == 0 {
				b.Fatal("empty patch")
			}
		}
	})

	b.Run("FullMarshalOutputsMap", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			outputs["step_32"] = newVal
			full := marshalOutputsMap(outputs)
			if len(full) == 0 {
				b.Fatal("empty full")
			}
		}
	})
}

func BenchmarkSnapshotOutputsMap_vs_DeepClone(b *testing.B) {
	outputs := make(map[string]json.RawMessage, 32)
	for i := 0; i < 32; i++ {
		outputs[fmt.Sprintf("step_%02d", i)] = json.RawMessage(
			fmt.Sprintf(`{"status":"succeeded","index":%d,"payload":"%s"}`, i, strings.Repeat("x", 512)),
		)
	}

	b.Run("ShallowSnapshot", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			s := snapshotOutputsMap(outputs)
			if len(s) != 32 {
				b.Fatal("bad len")
			}
		}
	})

	b.Run("DeepCloneLegacy", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			c := cloneOutputsMap(outputs)
			if len(c) != 32 {
				b.Fatal("bad len")
			}
		}
	})
}

func BenchmarkBuildDAGPlan_40Steps(b *testing.B) {
	steps := make([]WorkflowStep, 40)
	steps[0] = WorkflowStep{ID: "root", Type: StepTypeNotify}
	for i := 1; i < 39; i++ {
		dep := "root"
		if i > 10 {
			dep = fmt.Sprintf("s_%02d", i-10)
		}
		steps[i] = WorkflowStep{
			ID:        fmt.Sprintf("s_%02d", i),
			Type:      StepTypeHTTPWebhook,
			DependsOn: []string{dep},
		}
	}
	steps[39] = WorkflowStep{
		ID:        "final",
		Type:      StepTypeTableUpsert,
		DependsOn: []string{"s_35", "s_36", "s_37", "s_38"},
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan, err := BuildDAGPlan(steps)
		if err != nil || len(plan.Waves) == 0 {
			b.Fatalf("BuildDAGPlan failed: %v", err)
		}
	}
}
