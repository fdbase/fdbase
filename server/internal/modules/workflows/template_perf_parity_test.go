package workflows

import (
	"encoding/json"
	"reflect"
	"sync"
	"testing"
)

func TestInterpolateTemplateEdgeCasesAndNativeTypes(t *testing.T) {
	sc := StepContext{
		OrgID:        "org-1",
		SpaceID:      "sp-1",
		SpaceSlug:    "ops",
		WorkflowID:   "wf-1",
		WorkflowName: "Alert Flow",
		RunID:        "run-1",
		StepIndex:    2,
		Depth:        1,
		TriggerEvent: json.RawMessage(`{"amount":42.5,"flag":true,"tags":["a","中文"],"nested":{"k":"v"}}`),
		PreviousOutputs: map[string]json.RawMessage{
			"s1":     json.RawMessage(`{"ok":true,"msg":"hello"}`),
			"broken": json.RawMessage(`{not valid json`), // unreferenced malformed step output must not fail lazy interpolation
		},
	}

	cfg := json.RawMessage(`{
		"num": "{{ trigger.amount }}",
		"bool": "{{trigger.flag}}",
		"arr": "{{trigger.tags}}",
		"obj": "{{trigger.nested}}",
		"missing_exact": "{{trigger.nope}}",
		"embedded": "Order={{trigger.amount}} tag={{trigger.tags.1}} step={{steps.s1.msg}} wf={{workflow.name}} run={{run.id}}/{{run.step_index}} sp={{space.slug}} org={{org.id}}",
		"empty_braces": "keep {{}} untouched",
		"whitespace_braces": "drop [{{   }}] spaces",
		"nested_braces": "prefix {{ a {{trigger.nested.k}} suffix",
		"triple_braces": "{{{trigger.nested.k}}}",
		"quad_braces": "{{{{trigger.nested.k}}}}",
		"triple_spaced": "{{{ trigger.nested.k }}}",
		"unclosed": "leave {{trigger.amount open",
		"static": "no placeholders here"
	}`)

	outRaw := InterpolateStepConfig(cfg, sc)
	var got map[string]any
	if err := json.Unmarshal(outRaw, &got); err != nil {
		t.Fatalf("unmarshal interpolated output: %v (raw=%s)", err, string(outRaw))
	}

	if got["num"] != 42.5 {
		t.Fatalf("expected native float64 42.5, got %#v", got["num"])
	}
	if got["bool"] != true {
		t.Fatalf("expected native bool true, got %#v", got["bool"])
	}
	if !reflect.DeepEqual(got["arr"], []any{"a", "中文"}) {
		t.Fatalf("expected native array, got %#v", got["arr"])
	}
	if !reflect.DeepEqual(got["obj"], map[string]any{"k": "v"}) {
		t.Fatalf("expected native object, got %#v", got["obj"])
	}
	if got["missing_exact"] != "" {
		t.Fatalf("expected empty string for missing exact placeholder, got %#v", got["missing_exact"])
	}
	wantEmbedded := "Order=42.5 tag=中文 step=hello wf=Alert Flow run=run-1/2 sp=ops org=org-1"
	if got["embedded"] != wantEmbedded {
		t.Fatalf("embedded mismatch:\n got: %q\nwant: %q", got["embedded"], wantEmbedded)
	}
	if got["empty_braces"] != "keep {{}} untouched" {
		t.Fatalf("empty_braces mismatch: %q", got["empty_braces"])
	}
	if got["whitespace_braces"] != "drop [] spaces" {
		t.Fatalf("whitespace_braces mismatch: %q", got["whitespace_braces"])
	}
	if got["nested_braces"] != "prefix {{ a v suffix" {
		t.Fatalf("nested_braces mismatch: %q", got["nested_braces"])
	}
	if got["triple_braces"] != "{v}" {
		t.Fatalf("triple_braces mismatch: got %q, want %q", got["triple_braces"], "{v}")
	}
	if got["quad_braces"] != "{{v}}" {
		t.Fatalf("quad_braces mismatch: got %q, want %q", got["quad_braces"], "{{v}}")
	}
	if got["triple_spaced"] != "{v}" {
		t.Fatalf("triple_spaced mismatch: got %q, want %q", got["triple_spaced"], "{v}")
	}
	if got["unclosed"] != "leave {{trigger.amount open" {
		t.Fatalf("unclosed mismatch: %q", got["unclosed"])
	}
	if got["static"] != "no placeholders here" {
		t.Fatalf("static mismatch: %q", got["static"])
	}

	// Malformed JSON config returns original untouched.
	badCfg := json.RawMessage(`{"a": "{{trigger.amount}"`)
	if string(InterpolateStepConfig(badCfg, sc)) != string(badCfg) {
		t.Fatalf("expected malformed JSON config to be returned untouched")
	}
}

func TestInterpolateAndConditionConcurrentRace(t *testing.T) {
	sc := buildBenchStepContext(15)
	cfg := json.RawMessage(`{"title":"[{{space.slug}}] {{trigger.order_id}}","approver":"{{steps.step_14.nested.approver}}","amount":"{{trigger.amount}}"}`)
	condCfg := json.RawMessage(`{"expression":"12500.5 >= 5000","on_false":"stop"}`)

	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				out := InterpolateStepConfig(cfg, sc)
				if len(out) == 0 {
					t.Errorf("empty interpolated output")
					return
				}
				res, err := evaluateConditionStep(condCfg)
				if err != nil || !res.Matched {
					t.Errorf("condition eval mismatch: err=%v matched=%v", err, res.Matched)
					return
				}
			}
		}()
	}
	wg.Wait()
}
