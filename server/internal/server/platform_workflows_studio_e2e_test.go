package server_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type wfStudioTestExecutor struct {
	notifyCalls   atomic.Int32
	webhookCalls  atomic.Int32
	failNextHook  atomic.Bool
	lastNotifText atomic.Value
}

func (e *wfStudioTestExecutor) Notify(_ context.Context, _ workflows.StepContext, config json.RawMessage) (json.RawMessage, error) {
	e.notifyCalls.Add(1)
	var cfg map[string]any
	_ = json.Unmarshal(config, &cfg)
	if msg, ok := cfg["message"].(string); ok {
		e.lastNotifText.Store(msg)
	}
	out, _ := json.Marshal(map[string]any{"delivered": true, "message": cfg["message"]})
	return out, nil
}

func (e *wfStudioTestExecutor) HTTPWebhook(_ context.Context, _ workflows.StepContext, config json.RawMessage) (json.RawMessage, error) {
	e.webhookCalls.Add(1)
	if e.failNextHook.CompareAndSwap(true, false) {
		return nil, fmt.Errorf("simulated upstream 503 error")
	}
	var cfg map[string]any
	_ = json.Unmarshal(config, &cfg)
	out, _ := json.Marshal(map[string]any{"status_code": 200, "url": cfg["url"]})
	return out, nil
}

func (e *wfStudioTestExecutor) TableUpsert(_ context.Context, _ workflows.StepContext, _ json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{"ok":true}`), nil
}

func (e *wfStudioTestExecutor) CreateApproval(_ context.Context, _ workflows.StepContext, _ workflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
	return "apr-test-1", json.RawMessage(`{"approval_id":"apr-test-1"}`), nil
}

func (e *wfStudioTestExecutor) AgentPrompt(_ context.Context, _ workflows.StepContext, _ json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{"assistant_output":"AI summary generated","conversation_id":"conv-test-1"}`), nil
}

func (e *wfStudioTestExecutor) KBSearch(_ context.Context, _ workflows.StepContext, _ json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{"summary":"Found 2 relevant knowledge chunks","hits":2}`), nil
}

func TestPlatformWorkflowsStudioE2E(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Workflows & Dev Studio E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_wfstudio_e2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	tempDSN := u.String()
	pool, err := pgxpool.New(ctx, tempDSN)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate isolated test db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}

	dir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	memAdm := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})

	var masterKey [32]byte
	_, _ = rand.Read(masterKey[:])
	vault, err := crypto.NewVault(crypto.VaultConfig{MasterKey: hex.EncodeToString(masterKey[:])})
	if err != nil {
		t.Fatalf("crypto.NewVault: %v", err)
	}

	authSvc := auth.NewService(pool, bus)
	convSvc := conversations.NewService(conversations.NewPGStore(pool), conversations.NewHub(0), memAdm, nil)
	t.Cleanup(func() { _ = convSvc.Close(context.Background()) })
	approvalsSvc := approvals.NewService(pool, bus)

	reg := registry.New()

	execSpy := &wfStudioTestExecutor{}
	wfMod := workflows.NewModule(pool, execSpy, bus)
	if err := wfMod.Init(ctx, nil); err != nil {
		t.Fatalf("wfMod.Init: %v", err)
	}
	if err := reg.Register(wfMod); err != nil {
		t.Fatalf("reg.Register(workflows): %v", err)
	}
	if err := wfMod.Start(ctx); err != nil {
		t.Fatalf("wfMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = wfMod.Stop(context.Background()) })

	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool:           pool,
		DirectPool:     pool,
		Vault:          vault,
		EventBus:       bus,
		ArtifactsDir:   dir + "/apps",
		AllowSelfDBERP: true,
		MCPNetPolicy:   &netsec.Policy{AllowLoopback: true, DisableProxy: true},
	})
	if err != nil {
		t.Fatalf("devstudio.NewModule: %v", err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatalf("devMod.Init: %v", err)
	}
	if err := reg.Register(devMod); err != nil {
		t.Fatalf("reg.Register(devstudio): %v", err)
	}
	if err := devMod.Start(ctx); err != nil {
		t.Fatalf("devMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = devMod.Stop(context.Background()) })

	r, _ := server.NewTestRouter(server.TestDeps{
		Config:        config.Config{Port: "8080", DataDir: dir, PublicURL: "http://example.com"},
		DBPool:        pool,
		Store:         storage.NewPostgresStore(pool),
		Auth:          authSvc,
		Brand:         brand.NewManager(dir),
		Conversations: convSvc,
		Approvals:     approvalsSvc,
		Workflows:     wfMod.Service(),
		DevStudio:     devMod.Service(),
		ExtRegistry:   reg,
	})

	doReq := func(cookie *http.Cookie, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		hreq := httptest.NewRequest(method, "http://example.com"+path, bodyReader)
		if body != "" {
			hreq.Header.Set("Content-Type", "application/json")
		}
		hreq.Header.Set("Origin", "http://example.com")
		if cookie != nil {
			hreq.AddCookie(cookie)
		}
		for k, v := range headers {
			hreq.Header.Set(k, v)
		}
		hrec := httptest.NewRecorder()
		r.ServeHTTP(hrec, hreq)
		return hrec
	}

	// Bootstrap owner account.
	rec := doReq(nil, http.MethodPost, "/api/v1/setup/bootstrap", `{
		"org_name":"FDBase WF Studio E2E",
		"mode":"enterprise",
		"username":"wfstudioowner",
		"password":"OwnerPassword!9"
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", rec.Code, rec.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("missing session cookie")
	}

	// Create a space.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces", `{
		"slug":"ops-lab",
		"name":"Operations Lab",
		"description":"E2E workspace"
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create space failed: %d %s", rec.Code, rec.Body.String())
	}
	var spaceResp struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &spaceResp)

	// =========================================================================
	// Part 1: Workflows Templates, Event Catalog, Webhook HMAC, Dry-Run, Retry, Schedule Cleanup
	// =========================================================================

	// 1. Templates & Event Catalog.
	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/workflows/templates", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /workflows/templates failed: %d %s", rec.Code, rec.Body.String())
	}
	var tmplResp struct {
		Items []workflows.WorkflowTemplate `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &tmplResp)
	if len(tmplResp.Items) < 6 {
		t.Fatalf("expected >=6 curated workflow templates, got %d", len(tmplResp.Items))
	}

	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/workflows/events/catalog", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /workflows/events/catalog failed: %d %s", rec.Code, rec.Body.String())
	}
	var evCatResp struct {
		Items []workflows.WorkflowEventCatalogItem `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &evCatResp)
	if len(evCatResp.Items) < 5 {
		t.Fatalf("expected >=5 event catalog entries, got %d", len(evCatResp.Items))
	}

	// 2. Create webhook-triggered workflow -> auto webhook token + rotate -> test invalid & valid HMAC.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/workflows", `{
		"name":"Inbound CRM Lead Webhook",
		"description":"Processes signed webhook payloads",
		"trigger_type":"webhook",
		"trigger_config":{"require_signature":true},
		"enabled":true,
		"steps":[
			{"id":"cond_1","name":"Priority Check","type":"condition","config":{"left":"{{trigger.priority}}","operator":"equals","right":"high","on_false":"stop"}},
			{"id":"notify_1","name":"Alert Ops","type":"notify","config":{"channel":"ops","message":"Lead {{trigger.lead_name}} received"}}
		]
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create webhook workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var webhookWF workflows.Workflow
	_ = json.Unmarshal(rec.Body.Bytes(), &webhookWF)
	if webhookWF.ID == "" || webhookWF.WebhookToken == "" {
		t.Fatalf("expected auto-generated webhook_token, got %+v", webhookWF)
	}

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/workflows/"+webhookWF.ID+"/webhook/rotate", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotate workflow webhook failed: %d %s", rec.Code, rec.Body.String())
	}
	var rotResp workflows.RotateWebhookResult
	_ = json.Unmarshal(rec.Body.Bytes(), &rotResp)
	if rotResp.WebhookToken == "" || rotResp.WebhookSecret == "" {
		t.Fatalf("expected non-empty rotated token & secret, got %+v", rotResp)
	}

	rawPayload := `{"priority":"high","lead_name":"Acme Corp"}`
	// Bad signature -> 401
	nowTS := strconv.FormatInt(time.Now().Unix(), 10)
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/webhooks/workflows/"+rotResp.WebhookToken, rawPayload, map[string]string{
		"X-FDBase-Timestamp": nowTS,
		"X-FDBase-Signature": "v1=deadbeef",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on invalid HMAC, got %d %s", rec.Code, rec.Body.String())
	}

	// Stale timestamp (>300s) -> 401
	staleTS := strconv.FormatInt(time.Now().Add(-10*time.Minute).Unix(), 10)
	staleSig := workflows.ComputeWebhookSignature(rotResp.WebhookSecret, staleTS, []byte(rawPayload))
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/webhooks/workflows/"+rotResp.WebhookToken, rawPayload, map[string]string{
		"X-FDBase-Timestamp": staleTS,
		"X-FDBase-Signature": staleSig,
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on stale timestamp, got %d %s", rec.Code, rec.Body.String())
	}

	// Valid HMAC -> 202 + executes notify step + records inbound delivery
	beforeNotify := execSpy.notifyCalls.Load()
	validSig := workflows.ComputeWebhookSignature(rotResp.WebhookSecret, nowTS, []byte(rawPayload))
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/webhooks/workflows/"+rotResp.WebhookToken, rawPayload, map[string]string{
		"X-FDBase-Timestamp":   nowTS,
		"X-FDBase-Signature":   validSig,
		"X-FDBase-Delivery-Id": "del-e2e-1",
	})
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 on valid webhook HMAC, got %d %s", rec.Code, rec.Body.String())
	}
	if execSpy.notifyCalls.Load() != beforeNotify+1 {
		t.Fatalf("expected notify step to execute once on valid webhook")
	}
	if got, _ := execSpy.lastNotifText.Load().(string); got != "Lead Acme Corp received" {
		t.Fatalf("unexpected rendered notify text: %q", got)
	}

	// 3. Dry-Run (saved workflow + unsaved draft) must produce 0 side effects and evaluate condition.
	beforeNotify = execSpy.notifyCalls.Load()
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/workflows/"+webhookWF.ID+"/dry-run", `{
		"trigger_event":{"priority":"high","lead_name":"DryRun Inc"}
	}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("saved workflow dry-run failed: %d %s", rec.Code, rec.Body.String())
	}
	var dryRunResp workflows.WorkflowRunWithNodes
	_ = json.Unmarshal(rec.Body.Bytes(), &dryRunResp)
	if !dryRunResp.IsDryRun || dryRunResp.Status != workflows.RunStatusSucceeded || len(dryRunResp.Nodes) != 2 {
		t.Fatalf("unexpected saved dry-run result: %+v", dryRunResp)
	}
	if execSpy.notifyCalls.Load() != beforeNotify {
		t.Fatalf("saved dry-run MUST NOT execute real notify side effect")
	}

	// Draft dry-run with condition=false -> skips second step.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/workflows/dry-run", `{
		"name":"Unsaved Draft",
		"trigger_type":"manual",
		"steps":[
			{"id":"c1","name":"Check","type":"condition","config":{"left":"{{trigger.score}}","operator":"gt","right":"80","on_false":"stop"}},
			{"id":"n1","name":"Notify","type":"notify","config":{"channel":"ops","message":"High score"}}
		],
		"trigger_event":{"score":42}
	}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("draft dry-run failed: %d %s", rec.Code, rec.Body.String())
	}
	var draftDry workflows.WorkflowRunWithNodes
	_ = json.Unmarshal(rec.Body.Bytes(), &draftDry)
	if !draftDry.IsDryRun || draftDry.Status != workflows.RunStatusSucceeded || len(draftDry.Nodes) != 2 || draftDry.Nodes[1].Status != workflows.NodeStatusSkipped {
		t.Fatalf("expected condition stop to mark step 2 skipped in draft dry-run, got %+v", draftDry)
	}

	// 4. Failed run -> Retry from failed step (reusing upstream step output, skipping step 0).
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/workflows", `{
		"name":"Retryable Pipeline",
		"trigger_type":"manual",
		"enabled":true,
		"steps":[
			{"id":"search_1","name":"KB Lookup","type":"kb_search","config":{"query":"policy"}},
			{"id":"hook_1","name":"Push Upstream","type":"http_webhook","config":{"url":"https://example.invalid/hook","body":{"summary":"{{steps.search_1.summary}}"}}},
			{"id":"notify_2","name":"Done","type":"notify","config":{"channel":"ops","message":"Pushed: {{steps.search_1.summary}}"}}
		]
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create retryable workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var retryWF workflows.Workflow
	_ = json.Unmarshal(rec.Body.Bytes(), &retryWF)

	execSpy.failNextHook.Store(true)
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/workflows/"+retryWF.ID+"/trigger", `{"trigger_event":{"topic":"q4"}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("trigger retryable workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var failedRun workflows.WorkflowRun
	_ = json.Unmarshal(rec.Body.Bytes(), &failedRun)
	if failedRun.Status != workflows.RunStatusFailed {
		t.Fatalf("expected first run to fail at http_webhook, got %+v", failedRun)
	}

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/workflow-runs/"+failedRun.ID+"/retry", `{}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("retry workflow run failed: %d %s", rec.Code, rec.Body.String())
	}
	var retriedRun workflows.WorkflowRun
	_ = json.Unmarshal(rec.Body.Bytes(), &retriedRun)
	if retriedRun.Status != workflows.RunStatusSucceeded || retriedRun.ParentRunID != failedRun.ID {
		t.Fatalf("expected succeeded retried run with parent_run_id=%s, got %+v", failedRun.ID, retriedRun)
	}
	if got, _ := execSpy.lastNotifText.Load().(string); got != "Pushed: Found 2 relevant knowledge chunks" {
		t.Fatalf("expected retried run to preserve upstream kb_search summary, got %q", got)
	}

	// 5. Event trigger filter (`ext.meetings.enhanced` + match filter).
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/workflows", `{
		"name":"Meeting Enhanced Watcher",
		"trigger_type":"event",
		"trigger_config":{"event_type":"ext.meetings.enhanced","match":{"category":"exec"}},
		"enabled":true,
		"steps":[
			{"id":"n_meet","name":"Notify Meeting","type":"notify","config":{"channel":"ops","message":"Exec meeting {{trigger.title}}"}}
		]
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create event workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	beforeNotify = execSpy.notifyCalls.Load()
	// Non-matching category -> skipped
	nonMatchData, _ := json.Marshal(map[string]any{
		"space_id": spaceResp.ID,
		"category": "casual",
		"title":    "Lunch Sync",
	})
	if err := wfMod.Service().HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type:    "ext.meetings.enhanced",
		SpaceID: spaceResp.ID,
		Data:    nonMatchData,
	}); err != nil {
		t.Fatalf("HandleDomainEvent non-match: %v", err)
	}
	if execSpy.notifyCalls.Load() != beforeNotify {
		t.Fatalf("non-matching event should not trigger workflow")
	}
	// Matching category -> runs
	matchData, _ := json.Marshal(map[string]any{
		"space_id": spaceResp.ID,
		"category": "exec",
		"title":    "Q4 Board Review",
	})
	if err := wfMod.Service().HandleDomainEvent(ctx, &extsdk.DomainEvent{
		Type:    "ext.meetings.enhanced",
		SpaceID: spaceResp.ID,
		Data:    matchData,
	}); err != nil {
		t.Fatalf("HandleDomainEvent match: %v", err)
	}
	if execSpy.notifyCalls.Load() != beforeNotify+1 {
		t.Fatalf("matching event should execute notify step once")
	}

	// 6. Schedule -> Manual switch disables orphan workflow_schedules row.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/workflows", `{
		"name":"Scheduled Brief",
		"trigger_type":"schedule",
		"schedule":{"cron_expr":"0 9 * * 1-5","timezone":"Asia/Shanghai","misfire_policy":"skip","workdays_only":false},
		"enabled":true,
		"steps":[{"id":"n_s","name":"Brief","type":"notify","config":{"channel":"ops","message":"hi"}}]
	}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create schedule workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var schedWF workflows.Workflow
	_ = json.Unmarshal(rec.Body.Bytes(), &schedWF)

	rec = doReq(ownerCookie, http.MethodPatch, "/api/v1/workflows/"+schedWF.ID, `{
		"trigger_type":"manual",
		"trigger_config":{}
	}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("switch schedule->manual failed: %d %s", rec.Code, rec.Body.String())
	}
	var schedEnabled bool
	if err := pool.QueryRow(ctx, `SELECT enabled FROM workflow_schedules WHERE workflow_id = $1::uuid`, schedWF.ID).Scan(&schedEnabled); err != nil {
		t.Fatalf("query workflow_schedules: %v", err)
	}
	if schedEnabled {
		t.Fatalf("expected workflow_schedules.enabled=false after switching trigger_type away from schedule")
	}

	// =========================================================================
	// Part 2: Dev Studio — MCP Catalog/Resources/External Tool Call, Outbound Webhooks, Apps/Releases/Probe/Delete, ERP CRUD/Test/Schema, SQPKG Export/Inspect, Extension Scaffold
	// =========================================================================

	// 7. Built-in MCP Catalog & resources/list JSON-RPC.
	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/mcp/catalog", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /mcp/catalog failed: %d %s", rec.Code, rec.Body.String())
	}
	var mcpCat struct {
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &mcpCat)
	if len(mcpCat.Tools) < 6 {
		t.Fatalf("expected built-in MCP catalog tools, got %d", len(mcpCat.Tools))
	}

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/mcp", `{"jsonrpc":"2.0","id":1,"method":"resources/list"}`, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fdb://ops-lab/space") {
		t.Fatalf("MCP resources/list expected fdb://ops-lab/space, got %d %s", rec.Code, rec.Body.String())
	}

	// 8. External MCP server registration + live tools/call proxy against httptest MCP server.
	mockMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": "2025-03-26"}})
		case "tools/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{"name": "echo_ping", "description": "Echo test tool", "inputSchema": map[string]any{"type": "object", "properties": map[string]any{"msg": map[string]any{"type": "string"}}}},
					},
				},
			})
		case "tools/call":
			args, _ := req.Params["arguments"].(map[string]any)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": fmt.Sprintf("echo:%v", args["msg"])}},
				},
			})
		}
	}))
	defer mockMCP.Close()

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/mcp-servers", fmt.Sprintf(`{
		"slug":"mock-external-mcp",
		"name":"Mock External MCP",
		"transport":"streamable_http",
		"endpoint_url":"%s"
	}`, mockMCP.URL), nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register external MCP failed: %d %s", rec.Code, rec.Body.String())
	}
	var mcpSrv struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &mcpSrv)

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/mcp-servers/"+mcpSrv.ID+"/tools/call", `{
		"tool_name":"echo_ping",
		"arguments":{"msg":"hello-portal"}
	}`, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "echo:hello-portal") {
		t.Fatalf("external MCP tools/call failed: %d %s", rec.Code, rec.Body.String())
	}

	// 9. Outbound Webhook Endpoint CRUD, Test Ping, Delivery Audit (including inbound), Replay, Rotate, Delete.
	var webhookHits atomic.Int32
	var lastSigHeader atomic.Value
	mockReceiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		webhookHits.Add(1)
		lastSigHeader.Store(r.Header.Get("X-FDBase-Signature"))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"received":true}`))
	}))
	defer mockReceiver.Close()

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/devstudio/webhooks", fmt.Sprintf(`{
		"name":"BI Receiver",
		"url":"%s",
		"events":["workflow.run.succeeded","base.record.upserted"],
		"enabled":true
	}`, mockReceiver.URL), nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create outbound webhook failed: %d %s", rec.Code, rec.Body.String())
	}
	var createdHook devstudio.CreatedWebhookEndpoint
	_ = json.Unmarshal(rec.Body.Bytes(), &createdHook)
	if createdHook.ID == "" || !strings.HasPrefix(createdHook.SigningSecret, "whsec_") {
		t.Fatalf("expected signing secret with whsec_ prefix, got %+v", createdHook)
	}

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/devstudio/webhooks/"+createdHook.ID+"/test", `{"payload":{"probe":"ok"}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("test outbound webhook failed: %d %s", rec.Code, rec.Body.String())
	}
	var testDel devstudio.WebhookDelivery
	_ = json.Unmarshal(rec.Body.Bytes(), &testDel)
	if testDel.Status != "succeeded" || testDel.ResponseStatus != 200 || webhookHits.Load() != 1 {
		t.Fatalf("expected succeeded test delivery, got %+v hits=%d", testDel, webhookHits.Load())
	}
	if sig, _ := lastSigHeader.Load().(string); !strings.HasPrefix(sig, "v1=") {
		t.Fatalf("expected signed webhook request header, got %q", sig)
	}

	// Replay delivery
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/devstudio/webhook-deliveries/"+testDel.ID+"/replay", "", nil)
	if rec.Code != http.StatusOK || webhookHits.Load() != 2 {
		t.Fatalf("replay outbound webhook failed: %d %s hits=%d", rec.Code, rec.Body.String(), webhookHits.Load())
	}

	// List deliveries should include both inbound workflow webhook and outbound deliveries
	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/devstudio/webhook-deliveries?limit=20", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list webhook deliveries failed: %d %s", rec.Code, rec.Body.String())
	}
	var delList struct {
		Items []devstudio.WebhookDelivery `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &delList)
	hasInbound, hasOutbound := false, false
	for _, d := range delList.Items {
		if d.Direction == "inbound" {
			hasInbound = true
		}
		if d.Direction == "outbound" {
			hasOutbound = true
		}
	}
	if !hasInbound || !hasOutbound {
		t.Fatalf("expected both inbound & outbound deliveries in audit log, got %d items (in=%v out=%v)", len(delList.Items), hasInbound, hasOutbound)
	}

	// Rotate & Delete outbound webhook
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/devstudio/webhooks/"+createdHook.ID+"/rotate-secret", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotate outbound webhook secret failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodDelete, "/api/v1/devstudio/webhooks/"+createdHook.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete outbound webhook failed: %d %s", rec.Code, rec.Body.String())
	}

	// 10. L1 App (L1BlockComposer manifest format) -> Publish -> Releases -> SQPKG Export + Inspect -> Delete App.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/apps", fmt.Sprintf(`{
		"space_id":"%s",
		"slug":"ops-board",
		"name":"Ops Board",
		"kind":"view_app",
		"manifest":{
			"schemaVersion":"1.0",
			"title":"Ops Board",
			"blocks":[
				{"type":"MetricStrip","items":[{"label":"Active Runs","value":"12"}]},
				{"type":"ApprovalActionCard","title":"Approve Release","riskLevel":"low"}
			]
		}
	}`, spaceResp.ID), nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create L1 app failed: %d %s", rec.Code, rec.Body.String())
	}
	var l1App devstudio.App
	_ = json.Unmarshal(rec.Body.Bytes(), &l1App)

	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/apps/"+l1App.ID+"/publish", `{"version":"1.0.0","notes":"initial"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("publish L1 app failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/apps/"+l1App.ID+"/releases", "", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "1.0.0") {
		t.Fatalf("GET /apps/{id}/releases failed: %d %s", rec.Code, rec.Body.String())
	}

	// Export SQPKG -> should contain normalized blocks/*.json AND workflows/*.json!
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/sqpkg/export", `{"name":"Ops Suite","version":"1.0.0"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("export sqpkg failed: %d %s", rec.Code, rec.Body.String())
	}
	zipBytes := rec.Body.Bytes()
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("exported sqpkg not valid zip: %v", err)
	}
	hasBlocks, hasWorkflows := false, false
	for _, f := range zr.File {
		if strings.HasPrefix(f.Name, "blocks/") {
			hasBlocks = true
		}
		if strings.HasPrefix(f.Name, "workflows/") {
			hasWorkflows = true
		}
	}
	if !hasBlocks || !hasWorkflows {
		t.Fatalf("expected exported sqpkg to include blocks/ and workflows/ entries (blocks=%v workflows=%v)", hasBlocks, hasWorkflows)
	}

	// Dry-run Inspect SQPKG archive
	inspectPayload, _ := json.Marshal(map[string]string{
		"archive_base64": base64.StdEncoding.EncodeToString(zipBytes),
	})
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/spaces/ops-lab/sqpkg/inspect", string(inspectPayload), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("inspect sqpkg failed: %d %s", rec.Code, rec.Body.String())
	}
	var inspectResp struct {
		Valid     bool     `json:"valid"`
		Apps      []string `json:"apps"`
		Workflows []string `json:"workflows"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &inspectResp)
	if !inspectResp.Valid || len(inspectResp.Apps) == 0 || len(inspectResp.Workflows) == 0 {
		t.Fatalf("unexpected sqpkg inspect output: %+v", inspectResp)
	}

	// Probe L3 (on L1 app returns 400 cleanly; delete app succeeds)
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/apps/"+l1App.ID+"/probe-l3", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 probing non-L3 app, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodDelete, "/api/v1/apps/"+l1App.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete app failed: %d %s", rec.Code, rec.Body.String())
	}

	// 11. ERP Connector Create / Update / Test / Schema / Delete against isolated temp PG17.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/erp-connectors", fmt.Sprintf(`{
		"slug":"isolated-pg17-erp",
		"name":"Isolated PG17 ERP",
		"driver":"postgres",
		"dsn":"%s",
		"allowed_tables":["workflows"],
		"row_limit":50,
		"timeout_ms":5000
	}`, tempDSN), nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create erp connector failed: %d %s", rec.Code, rec.Body.String())
	}
	var erpConn devstudio.ERPConnector
	_ = json.Unmarshal(rec.Body.Bytes(), &erpConn)

	rec = doReq(ownerCookie, http.MethodPatch, "/api/v1/erp-connectors/"+erpConn.ID, `{"name":"Isolated PG17 ERP v2","row_limit":100}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("update erp connector failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/erp-connectors/"+erpConn.ID+"/test", "", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("test erp connector failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodGet, "/api/v1/erp-connectors/"+erpConn.ID+"/schema", "", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "workflows") {
		t.Fatalf("erp schema inspect failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, http.MethodDelete, "/api/v1/erp-connectors/"+erpConn.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete erp connector failed: %d %s", rec.Code, rec.Body.String())
	}

	// 12. Extension Manifest Scaffold generator.
	rec = doReq(ownerCookie, http.MethodPost, "/api/v1/extensions/scaffold", `{
		"template":"mcp_bridge",
		"slug":"crm-bridge",
		"name":"CRM Bridge",
		"description":"Syncs CRM records via MCP"
	}`, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"valid":true`) {
		t.Fatalf("extension scaffold failed: %d %s", rec.Code, rec.Body.String())
	}
}
