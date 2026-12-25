package workflows

import (
	"context"
	"testing"
)

func TestBuiltinTemplates_PreserveSixV1AndValidateFourV2(t *testing.T) {
	templates := ListBuiltinTemplates()
	if len(templates) != 10 {
		t.Fatalf("expected 10 builtin templates (6 v1 + 4 v2), got %d", len(templates))
	}

	wantV1IDs := []string{
		"meeting_weekly_todo",
		"form_ai_triage",
		"file_digest",
		"daily_inspect",
		"weekly_report",
		"webhook_alert_approval",
	}
	for i, wantID := range wantV1IDs {
		tpl := templates[i]
		if tpl.ID != wantID {
			t.Fatalf("v1 template[%d] expected ID %q, got %q", i, wantID, tpl.ID)
		}
		if len(tpl.Steps) == 0 {
			t.Fatalf("v1 template %q must keep its non-empty steps", tpl.ID)
		}
		if tpl.SchemaVersion == 2 || tpl.Graph != nil {
			t.Fatalf("v1 template %q must remain untouched v1 schema", tpl.ID)
		}
	}

	wantV2IDs := map[string]bool{
		"v2_parallel_approval":   false,
		"v2_ai_route_ontology":   false,
		"v2_dify_mcp_research":   false,
		"v2_saas_sync_iteration": false,
	}

	svc := NewService(nil, nil, nil)
	ctx := context.Background()

	for _, tpl := range templates[6:] {
		if _, ok := wantV2IDs[tpl.ID]; !ok {
			t.Fatalf("unexpected v2 template ID %q", tpl.ID)
		}
		wantV2IDs[tpl.ID] = true

		if tpl.SchemaVersion != 2 {
			t.Fatalf("v2 template %q expected SchemaVersion=2, got %d", tpl.ID, tpl.SchemaVersion)
		}
		if tpl.Graph == nil || len(tpl.Graph.Nodes) < 4 {
			t.Fatalf("v2 template %q missing complete DAG graph", tpl.ID)
		}
		if err := ValidateWorkflowGraph(*tpl.Graph); err != nil {
			t.Fatalf("v2 template %q failed ValidateWorkflowGraph: %v", tpl.ID, err)
		}

		// Execute full v2 DAG dry-run using sample trigger event.
		run, err := svc.DryRunDraft(ctx, DryRunDraftInput{
			Name:          tpl.NameEN,
			TriggerType:   tpl.TriggerType,
			TriggerEvent:  tpl.SampleTriggerEvent,
			SchemaVersion: 2,
			Graph:         tpl.Graph,
		})
		if err != nil {
			t.Fatalf("v2 template %q DryRunDraft failed: %v", tpl.ID, err)
		}
		if !run.IsDryRun || run.Status != RunStatusSucceeded {
			t.Fatalf("v2 template %q expected succeeded dry-run, got status=%s err=%s", tpl.ID, run.Status, run.Error)
		}
		if len(run.Nodes) == 0 {
			t.Fatalf("v2 template %q dry-run executed 0 nodes", tpl.ID)
		}
	}

	for id, seen := range wantV2IDs {
		if !seen {
			t.Fatalf("missing required v2 template %q", id)
		}
	}
}
