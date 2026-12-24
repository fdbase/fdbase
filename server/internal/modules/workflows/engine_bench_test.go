package workflows

import (
	"encoding/json"
	"fmt"
	"testing"
)

func buildBenchWorkflowSteps(n int) []WorkflowStep {
	steps := make([]WorkflowStep, n)
	for i := 0; i < n; i++ {
		st := StepTypeNotify
		cfg := fmt.Sprintf(`{"recipient":"user-%d","title":"Step %d for {{trigger.order_id}}","message":"Prev={{steps.step_%02d.status}}"}`, i, i, max(0, i-1))
		if i%5 == 2 && i+2 < n {
			st = StepTypeCondition
			cfg = fmt.Sprintf(`{"expression":"{{trigger.amount}} >= 500","on_false":"jump","jump_to_step_id":"step_%02d"}`, i+2)
		} else if i%5 == 3 {
			st = StepTypeTableUpsert
			cfg = `{"table_id":"tbl-1","data":{"order":"{{trigger.order_id}}","total":"{{trigger.amount}}"}}`
		}
		steps[i] = WorkflowStep{
			ID:     fmt.Sprintf("step_%02d", i),
			Name:   fmt.Sprintf("Step %d", i),
			Type:   st,
			Config: json.RawMessage(cfg),
		}
	}
	return steps
}

func buildBenchStepContext(prevCount int) StepContext {
	prev := make(map[string]json.RawMessage, prevCount)
	for i := 0; i < prevCount; i++ {
		key := fmt.Sprintf("step_%02d", i)
		prev[key] = json.RawMessage(fmt.Sprintf(`{"status":"ok","score":%d,"nested":{"approver":"mgr-%d","items":["a","b","c"]}}`, 80+i, i))
	}
	return StepContext{
		OrgID:        "org-001",
		SpaceID:      "space-001",
		SpaceSlug:    "finance",
		WorkflowID:   "wf-001",
		WorkflowName: "Invoice Approval Pipeline",
		RunID:        "run-999",
		StepIndex:    prevCount,
		StepID:       fmt.Sprintf("step_%02d", prevCount),
		TriggerEvent: json.RawMessage(`{"order_id":"ORD-2026-8842","amount":12500.5,"currency":"USD","customer":{"name":"Acme Corp","tier":"enterprise"},"tags":["urgent","q4"]}`),
		PreviousOutputs: prev,
	}
}

func BenchmarkWorkflowDAG_Validate40Steps(b *testing.B) {
	steps := buildBenchWorkflowSteps(40)
	trigCfg := json.RawMessage(`{"event_type":"base.record.upserted","dedupe_window_seconds":120}`)
	evtData := json.RawMessage(`{"depth":1,"dedupe_key":"ord-8842","amount":12500}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := validateSteps(steps); err != nil {
			b.Fatal(err)
		}
		for idx := 0; idx < len(steps); idx += 5 {
			_ = findStepIndexByID(steps, idx+1, fmt.Sprintf("step_%02d", min(len(steps)-1, idx+4)))
		}
		_, err := normalizeJSONObject("trigger_config", trigCfg)
		if err != nil {
			b.Fatal(err)
		}
		_ = parseDedupeWindow(trigCfg)
		_ = extractStringField(evtData, "dedupe_key")
		_ = extractIntField(evtData, "depth")
	}
}

func BenchmarkInterpolateTemplate_MultiStep(b *testing.B) {
	sc := buildBenchStepContext(25)
	cfg := json.RawMessage(`{
		"recipient": "ops@acme.io",
		"title": "[{{space.slug}}] Order {{trigger.order_id}} ({{trigger.customer.tier}})",
		"amount": "{{trigger.amount}}",
		"approver": "{{steps.step_24.nested.approver}}",
		"summary": "Workflow {{workflow.name}} run {{run.id}} step {{run.step_index}}: customer {{trigger.customer.name}} status={{steps.step_24.status}} score={{steps.step_24.score}} first_tag={{trigger.tags.0}}",
		"metadata": {
			"org": "{{org.id}}",
			"currency": "{{trigger.currency}}",
			"unchanged": "static-value-without-placeholders"
		}
	}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out := InterpolateStepConfig(cfg, sc)
		if len(out) == 0 {
			b.Fatal("empty interpolated output")
		}
	}
}

func BenchmarkInterpolateTemplate_ConditionEval(b *testing.B) {
	cfgs := []json.RawMessage{
		json.RawMessage(`{"expression":"12500.5 >= 5000","on_false":"stop"}`),
		json.RawMessage(`{"expression":"enterprise-vip contains vip","on_false":"skip_next"}`),
		json.RawMessage(`{"left":"USD","operator":"equals","right":"USD","on_false":"fail"}`),
		json.RawMessage(`{"expression":"not_empty ORD-2026-8842","on_false":"jump","jump_to_step_id":"step_10"}`),
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, c := range cfgs {
			res, err := evaluateConditionStep(c)
			if err != nil || !res.Matched {
				b.Fatalf("expected match, err=%v matched=%v", err, res.Matched)
			}
		}
	}
}
