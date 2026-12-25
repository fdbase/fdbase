package tables_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"

	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestAIColumnHTTP_FillProvenanceUnconfiguredAndApproval202(t *testing.T) {
	ctx := context.Background()
	h := &apitables.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	if err := coretables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	tblStore := coretables.NewStoreWithPools(tk.Pool, tk.Pool, coretables.WithEventBus(tk.EventBus))
	tblStore.SetApprovalRequester(coretables.ApprovalRequesterFunc(func(_ context.Context, _ coretables.TableApprovalRequest) (string, string, error) {
		return "app-ai-202", "pending", nil
	}))
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Tables = tblStore
	h.Gateway = tk.GatewayStore

	sp := tk.CreateSpace(t, "ai-col-"+uuid.NewString()[:6], "AI Columns Space")
	viewer := tk.CreateUser(t, "aiviewer", "aiviewer@test.local", "ViewerPass!2026", "member")
	editor := tk.CreateUser(t, "aieditor", "aieditor@test.local", "EditorPass!2026", "member")
	outsider := tk.CreateUser(t, "aioutsider", "aioutsider@test.local", "OutsiderPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, viewer.User.ID, "read")
	tk.GrantSpaceAccess(t, sp.Slug, editor.User.ID, "write")

	tws, err := tblStore.CreateTable(ctx, coretables.CreateTableInput{
		OrgID:              tk.Org.ID,
		SpaceID:            sp.ID,
		Slug:               "ai_leads",
		Name:               "AI Leads",
		ApprovalLockFields: []string{"ai_locked_offer"},
		Fields: []coretables.AddFieldInput{
			{FieldKey: "name", Name: "Name", Type: coretables.FieldTypeText},
			{FieldKey: "secret_cost", Name: "Secret Cost", Type: coretables.FieldTypeNumber, Sensitive: true},
			{
				FieldKey: "ai_summary",
				Name:     "AI Summary",
				Type:     coretables.FieldTypeAI,
				Options: map[string]any{
					"input_fields": []string{"name", "secret_cost"},
					"prompt":       "Summarize the lead",
				},
			},
			{
				FieldKey: "ai_locked_offer",
				Name:     "AI Locked Offer",
				Type:     coretables.FieldTypeAI,
				Options: map[string]any{
					"input_fields": []string{"name"},
					"prompt":       "Draft commercial offer",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	rec1, err := tblStore.UpsertRecord(ctx, tws.Table.ID, coretables.Actor{Type: coretables.ActorUser, ID: tk.Owner.User.ID}, coretables.UpsertRecordInput{
		Data: map[string]any{"name": "Orbit Robotics", "secret_cost": 7777},
	})
	if err != nil {
		t.Fatalf("seed rec1: %v", err)
	}

	// 1. RBAC: viewer gets 403 on POST /ai/fill, outsider gets 403 on GET /provenance
	resp, raw := tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/ai/fill", map[string]any{
		"mode":       "selection",
		"record_ids": []string{rec1.ID},
		"field_keys": []string{"ai_summary"},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer POST /ai/fill, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec1.ID+"/provenance", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider GET /provenance, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Unconfigured AI provider (empty GatewayStore, no custom executor) -> HTTP 503 AI_PROVIDER_NOT_CONFIGURED
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/ai/fill", map[string]any{
		"mode":       "selection",
		"record_ids": []string{rec1.ID},
		"field_keys": []string{"ai_summary"},
	})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 AI_PROVIDER_NOT_CONFIGURED, got %d: %s", resp.StatusCode, raw)
	}
	var errBody map[string]any
	_ = json.Unmarshal(raw, &errBody)
	if errBody["code"] != "AI_PROVIDER_NOT_CONFIGURED" {
		t.Fatalf("expected code=AI_PROVIDER_NOT_CONFIGURED, got %+v", errBody)
	}

	// 3. Attach mock executor -> HTTP 200 applied + verify sensitive column NOT fed for member editor
	var lastReq coretables.AIFieldExecutionRequest
	h.AIExecutor = coretables.AIFieldExecutorFunc(func(_ context.Context, req coretables.AIFieldExecutionRequest) (coretables.AIFieldExecutionResponse, error) {
		lastReq = req
		return coretables.AIFieldExecutionResponse{
			Value:      fmt.Sprintf("Lead summary: %v", req.RowData["name"]),
			Model:      "gpt-4o-mini",
			Confidence: 0.96,
			Citations:  []coretables.AICellCitation{{FieldKey: "name", Quote: fmt.Sprintf("%v", req.RowData["name"])}},
		}, nil
	})

	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/ai/fill", map[string]any{
		"mode":       "selection",
		"record_ids": []string{rec1.ID},
		"field_keys": []string{"ai_summary"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /ai/fill, got %d: %s", resp.StatusCode, raw)
	}
	if _, leaked := lastReq.RowData["secret_cost"]; leaked {
		t.Fatalf("CRITICAL: sensitive column secret_cost leaked to LLM for member editor: %+v", lastReq.RowData)
	}

	var fillOut coretables.AIFillResult
	if err := json.Unmarshal(raw, &fillOut); err != nil {
		t.Fatalf("unmarshal /ai/fill output: %v", err)
	}
	if fillOut.Status != "applied" || fillOut.UpdatedCount != 1 || fillOut.BatchID == "" || len(fillOut.Results) != 1 {
		t.Fatalf("unexpected /ai/fill response: %+v", fillOut)
	}
	if fillOut.Results[0].Provenance == nil || fillOut.Results[0].Provenance.SourceType != "ai_column" || fillOut.Results[0].Provenance.Model != "gpt-4o-mini" {
		t.Fatalf("unexpected /ai/fill provenance: %+v", fillOut.Results[0].Provenance)
	}

	// 4. GET /api/v1/tables/{id}/records/{record_id}/provenance -> 200 for viewer with full AI provenance
	resp, raw = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/tables/"+tws.Table.ID+"/records/"+rec1.ID+"/provenance", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on GET /provenance, got %d: %s", resp.StatusCode, raw)
	}
	var provOut coretables.RecordProvenanceResult
	if err := json.Unmarshal(raw, &provOut); err != nil {
		t.Fatalf("unmarshal /provenance: %v", err)
	}
	aiProv, ok := provOut.Cells["ai_summary"]
	if !ok || aiProv.SourceType != "ai_column" || aiProv.Model != "gpt-4o-mini" || aiProv.PromptHash == "" || aiProv.Confidence != 0.96 {
		t.Fatalf("unexpected provenance payload: %+v", provOut)
	}

	// 5. Approval-locked AI column -> HTTP 202 Accepted + code="APPROVAL_REQUIRED" + status="approval_required"
	resp, raw = tk.AuthRequest(t, editor, http.MethodPost, "/api/v1/tables/"+tws.Table.ID+"/ai/fill", map[string]any{
		"mode":       "selection",
		"record_ids": []string{rec1.ID},
		"field_keys": []string{"ai_locked_offer"},
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted on locked AI field, got %d: %s", resp.StatusCode, raw)
	}
	var appBody map[string]any
	if err := json.Unmarshal(raw, &appBody); err != nil {
		t.Fatalf("unmarshal 202 body: %v", err)
	}
	if appBody["code"] != "APPROVAL_REQUIRED" || appBody["status"] != "approval_required" || appBody["approval_id"] != "app-ai-202" || appBody["batch_id"] == "" {
		t.Fatalf("unexpected 202 APPROVAL_REQUIRED payload: %+v", appBody)
	}
}
