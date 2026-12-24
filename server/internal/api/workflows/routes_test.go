package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	modworkflows "github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func mountWorkflowsUnitRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Workflows Unit Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestWorkflowsErrorMapperAndTriggerNormalizer(t *testing.T) {
	// Verify init() registered error mappings via httpx.MapErr.
	cases := []struct {
		err      error
		wantCode int
	}{
		{modworkflows.ErrNotFound, http.StatusNotFound},
		{modworkflows.ErrRunNotWaiting, http.StatusConflict},
		{modworkflows.ErrWorkflowDisabled, http.StatusConflict},
		{modworkflows.ErrInvalidInput, http.StatusBadRequest},
		{modworkflows.ErrMaxDepthExceeded, http.StatusBadRequest},
		{modworkflows.ErrInvalidCron, http.StatusBadRequest},
	}
	for _, tc := range cases {
		mapped := httpx.MapErr(tc.err)
		statusErr, ok := mapped.(huma.StatusError)
		if !ok || statusErr.GetStatus() != tc.wantCode {
			t.Fatalf("MapErr(%v) = %v, want HTTP %d", tc.err, mapped, tc.wantCode)
		}
	}

	// normalizeWorkflowTriggerType matrix.
	for _, tc := range []struct {
		in   string
		want string
	}{
		{"manual", modworkflows.TriggerManual},
		{" SCHEDULE ", modworkflows.TriggerSchedule},
		{"event", modworkflows.TriggerEvent},
		{"webhook", modworkflows.TriggerWebhook},
		{"table_change", modworkflows.TriggerEvent},
		{"file_ingested", modworkflows.TriggerEvent},
		{"unknown", modworkflows.TriggerManual},
		{"", modworkflows.TriggerManual},
	} {
		if got := normalizeWorkflowTriggerType(tc.in); got != tc.want {
			t.Fatalf("normalizeWorkflowTriggerType(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestWorkflowsHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{}
	router := mountWorkflowsUnitRouter(h)

	// Static catalogs still return 200 with populated items even when Workflows service is nil.
	for _, path := range []string{"/api/v1/workflows/templates", "/api/v1/workflows/events/catalog"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[{`) {
			t.Fatalf("GET %s expected 200 with non-empty items, got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// Read-only list endpoints degrade to 200 empty arrays when Workflows service is nil.
	for _, path := range []string{"/api/v1/spaces/ops/workflows", "/api/v1/workflows/wf-1/runs"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
			t.Fatalf("GET %s nil svc expected 200 empty items, got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// All other endpoints return 503 SERVICE_UNAVAILABLE when Workflows service is nil.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/spaces/ops/workflows", `{"name":"wf","steps":[]}`},
		{http.MethodPatch, "/api/v1/workflows/wf-1/toggle", `{"enabled":true}`},
		{http.MethodPost, "/api/v1/workflows/wf-1/trigger", `{}`},
		{http.MethodPut, "/api/v1/workflows/wf-1", `{"name":"wf2"}`},
		{http.MethodPatch, "/api/v1/workflows/wf-1", `{"name":"wf2"}`},
		{http.MethodDelete, "/api/v1/workflows/wf-1", ""},
		{http.MethodGet, "/api/v1/workflow-runs/run-1", ""},
		{http.MethodGet, "/api/v1/holidays/check", ""},
		{http.MethodPost, "/api/v1/holidays/import", `{"country_code":"CN","entries":[]}`},
		{http.MethodPost, "/api/v1/workflows/schedule/preview", `{"cron_expr":"0 9 * * *","workdays_only":false}`},
		{http.MethodPost, "/api/v1/workflows/wf-1/dry-run", `{}`},
		{http.MethodPost, "/api/v1/spaces/ops/workflows/dry-run", `{"steps":[]}`},
		{http.MethodPost, "/api/v1/workflow-runs/run-1/retry", `{}`},
		{http.MethodPost, "/api/v1/workflows/wf-1/webhook/rotate", ""},
		{http.MethodPost, "/api/v1/webhooks/workflows/whk_123", `{}`},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestWorkflowsAPI_TestKernel_FullLifecycleACLWebhooksHolidaysApprovalAndSpaceGuard(t *testing.T) {
	ctx := context.Background()

	// Mount Handler into TestKernel via WithExtraRegistrars; fields are wired right after kernel boots.
	h := &Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))

	// Apply mod-workflows & mod-devstudio isolated migrations into the temp PG17 DB.
	if err := modworkflows.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("modworkflows.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("devstudio.Migrate: %v", err)
	}

	var failNextHook atomic.Bool
	exec := modworkflows.ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc modworkflows.StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			return json.RawMessage(`{"delivered":true,"step":"` + sc.StepID + `"}`), nil
		},
		HTTPWebhookFunc: func(_ context.Context, sc modworkflows.StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			if failNextHook.Load() {
				return nil, fmt.Errorf("simulated downstream 502")
			}
			return json.RawMessage(`{"dispatched":true}`), nil
		},
		CreateApprovalFunc: func(apvCtx context.Context, sc modworkflows.StepContext, req modworkflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
			apv, err := k.Approvals.Create(apvCtx, approvals.CreateInput{
				OrgID:          req.OrgID,
				SpaceID:        req.SpaceID,
				SpaceSlug:      req.SpaceSlug,
				RunID:          req.RunID,
				Kind:           approvals.KindWorkflowGate,
				ContextSummary: req.ContextSummary,
				Payload:        req.Payload,
			})
			if err != nil {
				return "", nil, err
			}
			out, _ := json.Marshal(map[string]any{"approval_id": apv.ID, "status": apv.Status})
			return apv.ID, out, nil
		},
	}

	mod := modworkflows.NewModule(k.Pool, exec, k.EventBus)
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	t.Cleanup(func() { _ = mod.Stop(context.Background()) })

	dsSvc, err := devstudio.NewService(devstudio.ServiceConfig{
		Pool:         k.Pool,
		DirectPool:   k.Pool,
		Vault:        k.Vault,
		EventBus:     k.EventBus,
		ArtifactsDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}

	wfSvc := mod.Service()
	h.Auth = k.Auth
	h.Store = k.Store
	h.Workflows = wfSvc
	h.DevStudio = dsSvc

	// Also verify RegisterHuma auto-wires vault from DevStudio.
	_ = mountWorkflowsUnitRouter(h)

	// Register SpaceInUseGuard and SpaceDeleteHook backed by wfSvc.HasSpaceWorkflows.
	unregGuard := k.Store.RegisterSpaceInUseGuard("workflows", wfSvc.HasSpaceWorkflows)
	t.Cleanup(unregGuard)
	unregDelHook := k.Store.RegisterSpaceDeleteHook("workflows", func(hookCtx context.Context, spaceID, _ string) error {
		inUse, gErr := wfSvc.HasSpaceWorkflows(hookCtx, spaceID)
		if gErr != nil {
			return gErr
		}
		if inUse {
			return modworkflows.ErrWorkflowDisabled
		}
		return nil
	})
	t.Cleanup(unregDelHook)

	// Provision space and 3 members with distinct Space ACL roles: reader, writer, outsider.
	space := k.CreateSpace(t, "wf-ops", "Workflows Ops Space")
	reader := k.CreateUser(t, "wf_reader", "wf_reader@test.local", "StrongPass!1234", auth.RoleMember)
	writer := k.CreateUser(t, "wf_writer", "wf_writer@test.local", "StrongPass!1234", auth.RoleMember)
	outsider := k.CreateUser(t, "wf_outsider", "wf_outsider@test.local", "StrongPass!1234", auth.RoleMember)
	k.GrantSpaceAccess(t, space.Slug, reader.User.ID, auth.PermRead)
	k.GrantSpaceAccess(t, space.Slug, writer.User.ID, auth.PermWrite)

	// 1. Static catalogs via TestKernel HTTP.
	resp, body := k.AuthRequest(t, reader, http.MethodGet, "/api/v1/workflows/templates", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "meeting_weekly_todo") {
		t.Fatalf("GET templates failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/workflows/events/catalog", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "ext.meetings.enhanced") {
		t.Fatalf("GET events/catalog failed: %d %s", resp.StatusCode, body)
	}

	// 2. Space ACL 403 isolation on space-scoped endpoints.
	resp, _ = k.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflows", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET space workflows expected 403, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name": "Reader Denied", "steps": []any{},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST space workflows expected 403, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/dry-run", map[string]any{
		"steps": []any{},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST draft dry-run expected 403, got %d", resp.StatusCode)
	}

	// 3. Writer creates a workflow with legacy trigger_type "table_change" -> normalized to "event".
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name":         "Order Sync",
		"description":  "sync orders",
		"trigger_type": "table_change",
		"steps": []map[string]any{
			{"id": "s0", "type": "notify", "config": map[string]any{"title": "Start {{trigger.order_id}}"}},
			{"id": "s1", "type": "http_webhook", "config": map[string]any{"url": "https://erp.example/hook"}},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer create workflow expected 201, got %d: %s", resp.StatusCode, body)
	}
	var wf modworkflows.Workflow
	if err := json.Unmarshal(body, &wf); err != nil {
		t.Fatalf("decode workflow: %v", err)
	}
	if wf.TriggerType != modworkflows.TriggerEvent {
		t.Fatalf("expected table_change normalized to event, got %q", wf.TriggerType)
	}

	// SpaceDeleteHook blocks deleting space while workflow exists!
	resp, body = k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/spaces/"+space.Slug, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict deleting space with active workflow via SpaceDeleteHook, got %d: %s", resp.StatusCode, body)
	}

	// SpaceInUseGuard protects PlaceholderPersonalSpaceID during ReconcilePlaceholderPersonalSpace when a workflow exists.
	_, err = k.Pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'personal', 'personal', 'Personal Placeholder', '/tmp/fdbase-placeholder')
		ON CONFLICT (id) DO NOTHING
	`, "00000000-0000-0000-0000-000000000002", k.Org.ID, k.Owner.User.ID)
	if err != nil {
		t.Fatalf("seed placeholder personal space: %v", err)
	}
	placeholderWF, err := wfSvc.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
		OrgID:   k.Org.ID,
		SpaceID: "00000000-0000-0000-0000-000000000002",
		Name:    "Placeholder Guard WF",
	})
	if err != nil {
		t.Fatalf("create workflow in placeholder space: %v", err)
	}
	k.Store.ReconcilePlaceholderPersonalSpace(ctx, k.Org.ID)
	if _, err := k.Store.GetSpaceBySlug(ctx, k.Org.ID, "personal"); err != nil {
		t.Fatalf("SpaceInUseGuard should have protected placeholder personal space from reconciliation: %v", err)
	}
	if err := wfSvc.DeleteWorkflow(ctx, placeholderWF.ID); err != nil {
		t.Fatalf("delete placeholder workflow: %v", err)
	}
	k.Store.ReconcilePlaceholderPersonalSpace(ctx, k.Org.ID)
	if _, err := k.Store.GetSpaceBySlug(ctx, k.Org.ID, "personal"); err == nil {
		t.Fatalf("expected empty placeholder personal space to be reconciled once workflow deleted")
	}

	// Reader can list workflows; outsider cannot.
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+space.Slug+"/workflows", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), wf.ID) {
		t.Fatalf("reader list workflows failed: %d %s", resp.StatusCode, body)
	}

	// Draft dry-run & saved workflow dry-run.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows/dry-run", map[string]any{
		"name":          "Draft Test",
		"trigger_event": map[string]any{"order_id": "ORD-1"},
		"steps": []map[string]any{
			{"id": "n1", "type": "notify", "config": map[string]any{"title": "Order {{trigger.order_id}}"}},
		},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"is_dry_run":true`) {
		t.Fatalf("draft dry-run failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+wf.ID+"/dry-run", map[string]any{
		"trigger_event": map[string]any{"order_id": "ORD-2"},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"is_dry_run":true`) {
		t.Fatalf("saved dry-run failed: %d %s", resp.StatusCode, body)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflows/"+wf.ID+"/dry-run", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader dry-run expected 403, got %d", resp.StatusCode)
	}

	// 4. Trigger failing run, inspect via GET /runs and GET /workflow-runs/{run_id}, verify ACL, then retry to success!
	failNextHook.Store(true)
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+wf.ID+"/trigger", map[string]any{
		"trigger_event": map[string]any{"order_id": "ORD-FAIL"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("trigger failed run expected 200, got %d: %s", resp.StatusCode, body)
	}
	var failedRun modworkflows.WorkflowRunWithNodes
	if err := json.Unmarshal(body, &failedRun); err != nil || failedRun.Status != modworkflows.RunStatusFailed {
		t.Fatalf("expected failed run, got %+v err=%v", failedRun, err)
	}

	// Reader can list runs & get run details; outsider gets 403; reader cannot retry (403).
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/workflows/"+wf.ID+"/runs?limit=10", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), failedRun.ID) {
		t.Fatalf("reader list runs failed: %d %s", resp.StatusCode, body)
	}
	resp, _ = k.AuthRequest(t, outsider, http.MethodGet, "/api/v1/workflows/"+wf.ID+"/runs", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider list runs expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/workflow-runs/"+failedRun.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), failedRun.ID) {
		t.Fatalf("reader get run failed: %d %s", resp.StatusCode, body)
	}
	resp, _ = k.AuthRequest(t, outsider, http.MethodGet, "/api/v1/workflow-runs/"+failedRun.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider get run expected 403, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflow-runs/"+failedRun.ID+"/retry", map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader retry run expected 403, got %d", resp.StatusCode)
	}

	// Writer retries failed run -> succeeds! Retrying a succeeded run returns 409 Conflict.
	failNextHook.Store(false)
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflow-runs/"+failedRun.ID+"/retry", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer retry run expected 200, got %d: %s", resp.StatusCode, body)
	}
	var retriedRun modworkflows.WorkflowRunWithNodes
	if err := json.Unmarshal(body, &retriedRun); err != nil || retriedRun.Status != modworkflows.RunStatusSucceeded || retriedRun.ParentRunID != failedRun.ID {
		t.Fatalf("expected succeeded retried run, got %+v err=%v", retriedRun, err)
	}
	resp, _ = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflow-runs/"+retriedRun.ID+"/retry", map[string]any{})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("retrying succeeded run expected 409, got %d", resp.StatusCode)
	}

	// 5. PUT & PATCH update + toggle + ACL.
	resp, body = k.AuthRequest(t, writer, http.MethodPut, "/api/v1/workflows/"+wf.ID, map[string]any{
		"name":         "Order Sync v2",
		"trigger_type": "file_ingested",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"Order Sync v2"`) || !strings.Contains(string(body), `"event"`) {
		t.Fatalf("PUT workflow failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPatch, "/api/v1/workflows/"+wf.ID, map[string]any{
		"description": "patched desc",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"patched desc"`) {
		t.Fatalf("PATCH workflow failed: %d %s", resp.StatusCode, body)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPut, "/api/v1/workflows/"+wf.ID, map[string]any{"name": "denied"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader PUT workflow expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPatch, "/api/v1/workflows/"+wf.ID+"/toggle", map[string]any{"enabled": false})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"enabled":false`) {
		t.Fatalf("toggle workflow false failed: %d %s", resp.StatusCode, body)
	}
	// Triggering disabled workflow returns 409 Conflict.
	resp, _ = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+wf.ID+"/trigger", map[string]any{})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("trigger disabled workflow expected 409, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodPatch, "/api/v1/workflows/"+wf.ID+"/toggle", map[string]any{"enabled": true})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader toggle expected 403, got %d", resp.StatusCode)
	}

	// 6. Webhook workflow auto-rotation, explicit rotate, and inbound HMAC webhook endpoint + DevStudio delivery recording.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name":         "Inbound Alert Hook",
		"trigger_type": "webhook",
		"steps": []map[string]any{
			{"id": "n1", "type": "notify", "config": map[string]any{"title": "Alert {{trigger.msg}}"}},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create webhook workflow failed: %d %s", resp.StatusCode, body)
	}
	var whWF modworkflows.Workflow
	if err := json.Unmarshal(body, &whWF); err != nil || whWF.WebhookToken == "" || !whWF.HasWebhookSecret {
		t.Fatalf("expected auto-rotated webhook token on create, got %+v err=%v", whWF, err)
	}

	// Reader cannot rotate (403); writer rotates to obtain plaintext secret.
	resp, _ = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflows/"+whWF.ID+"/webhook/rotate", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader rotate webhook expected 403, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+whWF.ID+"/webhook/rotate", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("writer rotate webhook failed: %d %s", resp.StatusCode, body)
	}
	var rot modworkflows.RotateWebhookResult
	if err := json.Unmarshal(body, &rot); err != nil || rot.WebhookSecret == "" {
		t.Fatalf("decode rotate result: %+v err=%v", rot, err)
	}

	// Inbound webhook: > 1 MiB payload -> 413 PAYLOAD_TOO_LARGE.
	oversized := bytes.Repeat([]byte("a"), (1<<20)+16)
	overReq, _ := http.NewRequest(http.MethodPost, k.BaseURL+"/api/v1/webhooks/workflows/"+rot.WebhookToken, bytes.NewReader(oversized))
	overReq.AddCookie(k.Owner.Cookie)
	overReq.Header.Set("Origin", k.BaseURL)
	overResp, err := http.DefaultClient.Do(overReq)
	if err != nil {
		t.Fatalf("oversized webhook req: %v", err)
	}
	_ = overResp.Body.Close()
	if overResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized webhook expected 413, got %d", overResp.StatusCode)
	}

	// Inbound webhook: bad signature -> 401; valid signature -> 202 Accepted; disabled -> 409 Conflict; unknown token -> 404.
	ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
	whBody := []byte(`{"msg":"cpu-spike"}`)
	sendWebhook := func(token, tsHdr, sigHdr, delivID string, raw []byte) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, k.BaseURL+"/api/v1/webhooks/workflows/"+token, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-FDBase-Timestamp", tsHdr)
		req.Header.Set("X-FDBase-Signature", sigHdr)
		req.Header.Set("X-FDBase-Delivery-Id", delivID)
		req.AddCookie(k.Owner.Cookie)
		req.Header.Set("Origin", k.BaseURL)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("sendWebhook: %v", err)
		}
		defer r.Body.Close()
		var b bytes.Buffer
		_, _ = b.ReadFrom(r.Body)
		return r, b.Bytes()
	}

	resp, _ = sendWebhook(rot.WebhookToken, ts, "v1=invalid", "d-bad", whBody)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad sig webhook expected 401, got %d", resp.StatusCode)
	}
	goodSig := modworkflows.ComputeWebhookSignature(rot.WebhookSecret, ts, whBody)
	resp, body = sendWebhook(rot.WebhookToken, ts, goodSig, "d-ok-1", whBody)
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(body), `"accepted":true`) {
		t.Fatalf("valid signed webhook expected 202, got %d: %s", resp.StatusCode, body)
	}
	resp, _ = sendWebhook("whk_nonexistent", ts, goodSig, "d-404", whBody)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown webhook token expected 404, got %d", resp.StatusCode)
	}
	// Disable webhook workflow -> 409 Conflict.
	_, _ = k.AuthRequest(t, writer, http.MethodPatch, "/api/v1/workflows/"+whWF.ID+"/toggle", map[string]any{"enabled": false})
	resp, _ = sendWebhook(rot.WebhookToken, ts, goodSig, "d-dis", whBody)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("disabled webhook expected 409, got %d", resp.StatusCode)
	}

	// 7. HITL Approval Gate E2E via HTTP trigger + real Approvals decision + EventBus wakeup.
	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+space.Slug+"/workflows", map[string]any{
		"name": "HITL Gate Flow",
		"steps": []map[string]any{
			{"id": "gate", "type": "approval_gate", "config": map[string]any{"title": "Approve Deploy", "risk_level": "high"}},
			{"id": "post", "type": "notify", "config": map[string]any{"title": "Deployed"}},
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create HITL workflow failed: %d %s", resp.StatusCode, body)
	}
	var hitlWF modworkflows.Workflow
	_ = json.Unmarshal(body, &hitlWF)

	resp, body = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/workflows/"+hitlWF.ID+"/trigger", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("trigger HITL workflow failed: %d %s", resp.StatusCode, body)
	}
	var waitRun modworkflows.WorkflowRunWithNodes
	_ = json.Unmarshal(body, &waitRun)
	if waitRun.Status != modworkflows.RunStatusWaitingApproval || waitRun.WaitingApprovalID == "" {
		t.Fatalf("expected waiting_approval with approval_id, got %+v", waitRun)
	}

	// Owner approves the request via Layer 1 Approvals API -> EventBus wakes mod-workflows asynchronously.
	resp, body = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/approvals/"+waitRun.WaitingApprovalID+"/decide", map[string]any{
		"decision": "approve",
		"note":     "looks good",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve HITL gate failed: %d %s", resp.StatusCode, body)
	}
	deadline := time.Now().Add(5 * time.Second)
	var resumedRun modworkflows.WorkflowRunWithNodes
	for time.Now().Before(deadline) {
		resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/workflow-runs/"+waitRun.ID, nil)
		if resp.StatusCode == http.StatusOK {
			_ = json.Unmarshal(body, &resumedRun)
			if resumedRun.Status == modworkflows.RunStatusSucceeded {
				break
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	if resumedRun.Status != modworkflows.RunStatusSucceeded || len(resumedRun.Nodes) != 2 {
		t.Fatalf("expected HITL run to auto-resume to succeeded, got status=%s nodes=%d", resumedRun.Status, len(resumedRun.Nodes))
	}

	// 8. Holidays & Schedule Preview HTTP endpoints.
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/holidays/check", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"country_code":"CN"`) {
		t.Fatalf("default holiday check failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/holidays/check?country_code=CN&date=2026-05-09", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"is_workday":true`) {
		t.Fatalf("CN makeup workday check failed: %d %s", resp.StatusCode, body)
	}
	resp, _ = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/holidays/check?country=US&date=not-a-date", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid holiday date expected 400, got %d", resp.StatusCode)
	}

	// Non-admin member cannot import holidays (403); admin missing country -> 400; admin JSON + ICS import -> 200.
	resp, _ = k.AuthRequest(t, writer, http.MethodPost, "/api/v1/holidays/import", map[string]any{
		"country_code": "CN",
		"entries":      []map[string]any{{"date": "2026-08-08", "is_off_day": true, "name": "Founders Day"}},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-admin import holidays expected 403, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/holidays/import", map[string]any{
		"entries": []map[string]any{},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing country_code import expected 400, got %d", resp.StatusCode)
	}
	resp, body = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/holidays/import", map[string]any{
		"country": "cn",
		"entries": []map[string]any{{"date": "2026-08-10", "is_off_day": true, "name": "Company Day"}},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"imported":1`) {
		t.Fatalf("admin JSON import holidays failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodGet, "/api/v1/holidays/check?country=CN&date=2026-08-10", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"org_override":true`) || !strings.Contains(string(body), `"is_off_day":true`) {
		t.Fatalf("imported org override not visible in holiday check: %d %s", resp.StatusCode, body)
	}
	icsPayload := "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260811\nSUMMARY:ICS Holiday\nEND:VEVENT\nEND:VCALENDAR"
	resp, body = k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/holidays/import", map[string]any{
		"country_code": "US",
		"ics":          icsPayload,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"imported":1`) {
		t.Fatalf("admin ICS import holidays failed: %d %s", resp.StatusCode, body)
	}

	// Schedule preview: valid & invalid cron both return 200 with valid=true/false.
	resp, body = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflows/schedule/preview", map[string]any{
		"cron_expr": "0 9 * * 1-5", "timezone": "Asia/Shanghai", "holiday_country": "CN", "workdays_only": true, "count": 2,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"valid":true`) {
		t.Fatalf("valid schedule preview failed: %d %s", resp.StatusCode, body)
	}
	resp, body = k.AuthRequest(t, reader, http.MethodPost, "/api/v1/workflows/schedule/preview", map[string]any{
		"cron_expr": "invalid-cron", "workdays_only": false,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"valid":false`) {
		t.Fatalf("invalid schedule preview failed: %d %s", resp.StatusCode, body)
	}

	// 9. Delete workflows -> SpaceInUseGuard clears -> Space deletion succeeds!
	resp, _ = k.AuthRequest(t, reader, http.MethodDelete, "/api/v1/workflows/"+wf.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader delete workflow expected 403, got %d", resp.StatusCode)
	}
	for _, id := range []string{wf.ID, whWF.ID, hitlWF.ID} {
		resp, body = k.AuthRequest(t, writer, http.MethodDelete, "/api/v1/workflows/"+id, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), id) {
			t.Fatalf("delete workflow %s failed: %d %s", id, resp.StatusCode, body)
		}
	}
	// Unknown workflow returns 404.
	resp, _ = k.AuthRequest(t, writer, http.MethodDelete, "/api/v1/workflows/"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("delete unknown workflow expected 404, got %d", resp.StatusCode)
	}

	// Now SpaceInUseGuard allows space deletion.
	resp, body = k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/spaces/"+space.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting empty space after workflows removed, got %d: %s", resp.StatusCode, body)
	}
}
