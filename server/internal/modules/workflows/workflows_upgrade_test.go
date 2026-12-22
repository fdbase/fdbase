package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestInterpolateStepConfigAndConditions(t *testing.T) {
	sc := StepContext{
		OrgID:        "org-1",
		SpaceID:      "sp-1",
		SpaceSlug:    "sales",
		WorkflowID:   "wf-1",
		WorkflowName: "Deal Escalation",
		RunID:        "run-1",
		StepIndex:    1,
		TriggerEvent: json.RawMessage(`{"customer":"Acme Corp","amount":12500,"tags":["vip","urgent"]}`),
		PreviousOutputs: map[string]json.RawMessage{
			"lookup": json.RawMessage(`{"count":2,"hits":[{"title":"Enterprise SLA","uri":"fdb://sales/vfs/file/1"}]}`),
		},
	}

	raw := json.RawMessage(`{
		"message": "Customer {{trigger.customer}} requested {{trigger.amount}} ({{steps.lookup.hits.0.title}})",
		"amount_num": "{{trigger.amount}}",
		"first_tag": "{{trigger.tags.0}}",
		"missing": "{{trigger.nonexistent}}"
	}`)
	got := InterpolateStepConfig(raw, sc)

	var decoded map[string]any
	if err := json.Unmarshal(got, &decoded); err != nil {
		t.Fatalf("unmarshal interpolated config: %v", err)
	}
	if decoded["message"] != "Customer Acme Corp requested 12500 (Enterprise SLA)" {
		t.Fatalf("unexpected interpolated message: %#v", decoded["message"])
	}
	if decoded["amount_num"] != float64(12500) {
		t.Fatalf("expected native numeric 12500, got %#v (%T)", decoded["amount_num"], decoded["amount_num"])
	}
	if decoded["first_tag"] != "vip" {
		t.Fatalf("expected first_tag=vip, got %#v", decoded["first_tag"])
	}
	if decoded["missing"] != "" {
		t.Fatalf("expected missing placeholder to resolve empty string, got %#v", decoded["missing"])
	}

	// Verify condition evaluation modes.
	cases := []struct {
		name string
		cfg  string
		want bool
	}{
		{"equals true", `{"left":"approved","operator":"equals","right":"approved"}`, true},
		{"equals numeric", `{"left":12500,"operator":"gt","right":10000}`, true},
		{"contains", `{"left":"Urgent Deal","operator":"contains","right":"urgent"}`, true},
		{"not_empty false", `{"left":"","operator":"not_empty"}`, false},
		{"expression eq", `{"expression":"vip == vip"}`, true},
		{"expression gt false", `{"expression":"5 > 10"}`, false},
		{"expression contains", `{"expression":"hello world contains world"}`, true},
		{"expression not_empty", `{"expression":"not_empty abc"}`, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := evaluateConditionStep(json.RawMessage(tc.cfg))
			if err != nil {
				t.Fatalf("evaluateConditionStep error: %v", err)
			}
			if res.Matched != tc.want {
				t.Fatalf("got matched=%v, want %v (out=%s)", res.Matched, tc.want, string(res.Output))
			}
		})
	}
}

func TestPG17WorkflowUpgradeInterpolationConditionRetryKBSearchAndUpdate(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()

	var notifyPayload map[string]any
	var webhookAttempts atomic.Int32
	exec := ActionExecutorFuncs{
		KBSearchFunc: func(_ context.Context, _ StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			var in struct {
				Query string `json:"query"`
			}
			_ = json.Unmarshal(cfg, &in)
			out, _ := json.Marshal(map[string]any{
				"query": in.Query,
				"count": 1,
				"top":   "Contract Policy v2",
			})
			return out, nil
		},
		HTTPWebhookFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			n := webhookAttempts.Add(1)
			if n < 3 {
				return nil, fmt.Errorf("transient error attempt %d", n)
			}
			return json.RawMessage(`{"dispatched":true,"status_code":200,"body":"ok"}`), nil
		},
		NotifyFunc: func(_ context.Context, _ StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			_ = json.Unmarshal(cfg, &notifyPayload)
			return json.RawMessage(`{"delivered":true}`), nil
		},
	}

	svc := NewService(fx.pool, exec, bus)

	// 1. Create workflow with kb_search -> condition (skip_next on false) -> skipped notify -> retry webhook -> final notify.
	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Name:        "Initial Name",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{
				ID:     "search",
				Type:   StepTypeKBSearch,
				Config: json.RawMessage(`{"query":"{{trigger.topic}}"}`),
			},
			{
				ID:     "check_high_value",
				Type:   StepTypeCondition,
				Config: json.RawMessage(`{"left":"{{trigger.amount}}","operator":"gt","right":50000,"on_false":"skip_next"}`),
			},
			{
				ID:     "vip_alert",
				Type:   StepTypeNotify,
				Config: json.RawMessage(`{"message":"VIP alert should be skipped"}`),
			},
			{
				ID:             "flaky_hook",
				Type:           StepTypeHTTPWebhook,
				Config:         json.RawMessage(`{"url":"https://example.com/hook"}`),
				MaxRetries:     3,
				RetryBackoffMS: 10,
			},
			{
				ID:     "summary",
				Type:   StepTypeNotify,
				Config: json.RawMessage(`{"message":"Found {{steps.search.top}} for {{trigger.topic}} (hook={{steps.flaky_hook.status_code}})"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}

	// 2. Test UpdateWorkflow bumps version and persists changes.
	newName := "Upgraded Pipeline"
	newDesc := "With interpolation, conditions, retries"
	updated, err := svc.UpdateWorkflow(ctx, wf.ID, UpdateWorkflowInput{
		Name:        &newName,
		Description: &newDesc,
	})
	if err != nil {
		t.Fatalf("UpdateWorkflow failed: %v", err)
	}
	if updated.Name != newName || updated.Description != newDesc || updated.Version != wf.Version+1 {
		t.Fatalf("unexpected updated workflow: %+v", updated)
	}

	// 3. TriggerRun and verify full execution trace.
	runRes, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"topic":"SLA Pricing","amount":1200}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun failed: %v", err)
	}
	if runRes.Status != RunStatusSucceeded {
		t.Fatalf("expected run succeeded, got %s (err=%s)", runRes.Status, runRes.Error)
	}
	if webhookAttempts.Load() != 3 {
		t.Fatalf("expected 3 webhook attempts, got %d", webhookAttempts.Load())
	}
	if notifyPayload["message"] != "Found Contract Policy v2 for SLA Pricing (hook=200)" {
		t.Fatalf("unexpected interpolated notify message: %#v", notifyPayload["message"])
	}

	// Verify node runs include skipped step 2 and 3 attempts (1, 2, 3) on step 3.
	var sawSkipped bool
	var maxHookAttempt int
	for _, n := range runRes.Nodes {
		if n.StepIndex == 2 && n.Status == NodeStatusSkipped {
			sawSkipped = true
		}
		if n.StepIndex == 3 && n.Attempt > maxHookAttempt {
			maxHookAttempt = n.Attempt
		}
	}
	if !sawSkipped {
		t.Fatalf("expected step 2 to be recorded as skipped; nodes=%+v", runRes.Nodes)
	}
	if maxHookAttempt != 3 {
		t.Fatalf("expected max attempt=3 on retried step 3, got %d", maxHookAttempt)
	}

	// 4. Verify GetRunWithNodesForOrg enforces org ownership.
	orgRun, err := svc.GetRunWithNodesForOrg(ctx, fx.orgID, runRes.ID)
	if err != nil || len(orgRun.Nodes) != len(runRes.Nodes) {
		t.Fatalf("GetRunWithNodesForOrg valid org failed: err=%v", err)
	}
	if _, err := svc.GetRunWithNodesForOrg(ctx, uuid.NewString(), runRes.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for wrong org, got %v", err)
	}

	// 5. Condition with on_false=stop skips all remaining steps cleanly.
	stopWf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Name:        "Condition Stop Test",
		TriggerType: TriggerManual,
		Steps: []WorkflowStep{
			{
				ID:     "gate",
				Type:   StepTypeCondition,
				Config: json.RawMessage(`{"left":"{{trigger.flag}}","operator":"equals","right":"go","on_false":"stop"}`),
			},
			{
				ID:     "never_runs",
				Type:   StepTypeNotify,
				Config: json.RawMessage(`{"message":"should not run"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow stopWf failed: %v", err)
	}
	stopRun, err := svc.TriggerRun(ctx, stopWf.ID, TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"flag":"halt"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun stopWf failed: %v", err)
	}
	if stopRun.Status != RunStatusSucceeded {
		t.Fatalf("expected stopWf run succeeded, got %s", stopRun.Status)
	}
	if len(stopRun.Nodes) != 2 || stopRun.Nodes[1].Status != NodeStatusSkipped {
		t.Fatalf("expected step 1 skipped on condition stop, got %+v", stopRun.Nodes)
	}
}

func TestPG17ClaimDueSchedulesHASafeAndProcess(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()

	var firedCount atomic.Int32
	exec := ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			firedCount.Add(1)
			return json.RawMessage(`{"delivered":true}`), nil
		},
	}
	svc := NewService(fx.pool, exec, bus)

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Name:        "Scheduled Digest",
		TriggerType: TriggerSchedule,
		Steps: []WorkflowStep{
			{ID: "n1", Type: StepTypeNotify, Config: json.RawMessage(`{"message":"scheduled ping"}`)},
		},
		Schedule: &UpsertScheduleInput{
			CronExpr:      "*/5 * * * *",
			Timezone:      "UTC",
			MisfirePolicy: MisfirePolicyFireOnce,
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow scheduled failed: %v", err)
	}

	// Set next_run_at slightly in the past so it is due right now.
	now := time.Now().UTC().Truncate(time.Second)
	dueAt := now.Add(-30 * time.Second)
	if _, err := fx.pool.Exec(ctx, `
		UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid
	`, wf.ID, dueAt); err != nil {
		t.Fatalf("update next_run_at failed: %v", err)
	}

	// Concurrently claim from 4 goroutines (simulating HA replicas): ONLY 1 claim may win!
	var wg sync.WaitGroup
	var totalClaimed atomic.Int32
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			claims, claimErr := svc.ClaimDueSchedules(ctx, now, 10)
			if claimErr != nil {
				t.Errorf("ClaimDueSchedules error: %v", claimErr)
				return
			}
			for _, c := range claims {
				if c.WorkflowID == wf.ID {
					totalClaimed.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	if totalClaimed.Load() != 1 {
		t.Fatalf("expected exactly 1 HA-safe claim for workflow %s, got %d", wf.ID, totalClaimed.Load())
	}

	// Verify next_run_at moved strictly into the future.
	reloaded, err := svc.GetWorkflow(ctx, wf.ID)
	if err != nil || reloaded.Schedule == nil || reloaded.Schedule.NextRunAt == nil {
		t.Fatalf("reload scheduled workflow failed: %v", err)
	}
	if !reloaded.Schedule.NextRunAt.After(now) {
		t.Fatalf("expected next_run_at > now (%s), got %s", now, reloaded.Schedule.NextRunAt)
	}

	// Now force due again and run ProcessDueSchedules end-to-end.
	if _, err := fx.pool.Exec(ctx, `
		UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid
	`, wf.ID, now.Add(-10*time.Second)); err != nil {
		t.Fatalf("re-arm next_run_at failed: %v", err)
	}
	triggered, err := svc.ProcessDueSchedules(ctx, now, 10)
	if err != nil {
		t.Fatalf("ProcessDueSchedules failed: %v", err)
	}
	if triggered < 1 || firedCount.Load() < 1 {
		t.Fatalf("expected ProcessDueSchedules to trigger workflow, triggered=%d fired=%d", triggered, firedCount.Load())
	}
}

func TestBuildApprovalCreateRequestRiskLevel(t *testing.T) {
	wf := Workflow{
		ID:        "wf-risk-1",
		OrgID:     "org-1",
		SpaceID:   "space-1",
		SpaceSlug: "ops",
		Name:      "External Payment Approval",
	}
	run := WorkflowRun{
		ID:           "run-risk-1",
		TriggerEvent: json.RawMessage(`{"amount":98000}`),
	}
	step := WorkflowStep{
		ID:   "gate_1",
		Name: "CFO Sign-Off",
		Type: StepTypeApprovalGate,
	}

	t.Run("injects validated high risk_level into default context_summary", func(t *testing.T) {
		req := buildApprovalCreateRequest(wf, run, 0, step, json.RawMessage(`{
			"title": "Approve wire transfer",
			"risk_level": "HIGH"
		}`))
		var ctxMap map[string]any
		if err := json.Unmarshal(req.ContextSummary, &ctxMap); err != nil {
			t.Fatalf("unmarshal context_summary: %v", err)
		}
		if ctxMap["risk_level"] != "high" {
			t.Fatalf("expected context_summary.risk_level=high, got %#v", ctxMap["risk_level"])
		}
		if ctxMap["workflow_id"] != wf.ID || ctxMap["run_id"] != run.ID {
			t.Fatalf("expected workflow/run metadata preserved, got %#v", ctxMap)
		}
	})

	t.Run("accepts all whitelisted risk levels and rejects invalid values", func(t *testing.T) {
		for _, tc := range []struct {
			input string
			want  string
		}{
			{"low", "low"},
			{"medium", "medium"},
			{"high", "high"},
			{"critical", "critical"},
			{" Critical ", "critical"},
			{"extreme", ""},
			{"", ""},
		} {
			req := buildApprovalCreateRequest(wf, run, 1, step, json.RawMessage(
				fmt.Sprintf(`{"risk_level":%q}`, tc.input),
			))
			var ctxMap map[string]any
			if err := json.Unmarshal(req.ContextSummary, &ctxMap); err != nil {
				t.Fatalf("unmarshal context_summary for %q: %v", tc.input, err)
			}
			got, exists := ctxMap["risk_level"]
			if tc.want == "" {
				if exists {
					t.Fatalf("expected invalid/empty risk_level %q to be omitted, got %#v", tc.input, got)
				}
			} else if got != tc.want {
				t.Fatalf("for input %q: expected %q, got %#v", tc.input, tc.want, got)
			}
		}
	})

	t.Run("merges step risk_level into custom context_summary when missing", func(t *testing.T) {
		req := buildApprovalCreateRequest(wf, run, 2, step, json.RawMessage(`{
			"risk_level": "high",
			"context_summary": {"amount": 98000, "vendor": "Acme"}
		}`))
		var ctxMap map[string]any
		if err := json.Unmarshal(req.ContextSummary, &ctxMap); err != nil {
			t.Fatalf("unmarshal context_summary: %v", err)
		}
		if ctxMap["risk_level"] != "high" {
			t.Fatalf("expected injected risk_level=high, got %#v", ctxMap["risk_level"])
		}
		if ctxMap["vendor"] != "Acme" {
			t.Fatalf("expected custom context_summary fields preserved, got %#v", ctxMap)
		}
	})

	t.Run("preserves explicit valid context_summary risk_level", func(t *testing.T) {
		req := buildApprovalCreateRequest(wf, run, 3, step, json.RawMessage(`{
			"risk_level": "low",
			"context_summary": {"risk_level": "critical", "reason": "manual override"}
		}`))
		var ctxMap map[string]any
		if err := json.Unmarshal(req.ContextSummary, &ctxMap); err != nil {
			t.Fatalf("unmarshal context_summary: %v", err)
		}
		if ctxMap["risk_level"] != "critical" {
			t.Fatalf("expected explicit context_summary.risk_level=critical to win, got %#v", ctxMap["risk_level"])
		}
	})
}
