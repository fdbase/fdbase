package workflowexec

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestValidateWebhookURL_SSRFProtection(t *testing.T) {
	ctx := context.Background()
	blocked := []struct {
		name string
		url  string
	}{
		{"loopback_ipv4", "http://127.0.0.1:8080/hook"},
		{"loopback_ipv6", "http://[::1]:8080/hook"},
		{"localhost", "http://localhost:8080/hook"},
		{"rfc1918_10", "http://10.0.0.5/hook"},
		{"rfc1918_172_16", "http://172.16.10.2/hook"},
		{"rfc1918_192_168", "http://192.168.1.10/hook"},
		{"link_local_metadata", "http://169.254.169.254/latest/meta-data/"},
		{"dot_internal_hostname", "http://metadata.corp.internal/v1/"},
		{"custom_internal_hostname", "https://billing.svc.internal/webhook"},
		{"non_http_scheme", "file:///etc/passwd"},
	}

	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := validateWebhookURL(ctx, tc.url, false); err == nil {
				t.Fatalf("expected SSRF error for %q, got nil", tc.url)
			}
		})
	}

	if u, err := validateWebhookURL(ctx, "http://127.0.0.1:8080/hook", true); err != nil || u == nil {
		t.Fatalf("allowPrivate=true should allow loopback, got u=%v err=%v", u, err)
	}
}

func TestHardenedWebhookClient_RedirectCapAndPerHopSSRF(t *testing.T) {
	clientAllow := newHardenedWebhookClient(true)
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/hop4", nil)
	via3 := []*http.Request{req, req, req}
	if err := clientAllow.CheckRedirect(req, via3); err == nil || !strings.Contains(err.Error(), "3 redirects") {
		t.Fatalf("expected 3-redirect cap error, got %v", err)
	}

	clientStrict := newHardenedWebhookClient(false)
	hopToLoopback := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/admin", nil)
	if err := clientStrict.CheckRedirect(hopToLoopback, []*http.Request{hopToLoopback}); err == nil {
		t.Fatalf("expected redirect to loopback to be blocked by SSRF policy")
	}

	var hops int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hops++
		http.Redirect(w, r, "/next", http.StatusFound)
	}))
	defer srv.Close()

	resp, err := clientAllow.Get(srv.URL + "/start")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "3 redirects") {
		t.Fatalf("expected redirect loop to stop after 3 redirects, got err=%v (hops=%d)", err, hops)
	}
}

func TestBuildHardenedExecutor_CoreActionsAndErrors(t *testing.T) {
	ctx := context.Background()
	sc := workflows.StepContext{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		SpaceSlug:    "org-all",
		WorkflowID:   "wf-1",
		WorkflowName: "Test Workflow",
		RunID:        "run-1",
		StepIndex:    0,
	}

	strictExec := BuildHardenedExecutor(Deps{AllowPrivateWebhooks: false})
	if _, err := strictExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"http://127.0.0.1:9999/hook"}`)); err == nil {
		t.Fatalf("expected strict executor to block loopback webhook")
	}
	if _, err := strictExec.HTTPWebhook(ctx, sc, json.RawMessage(`{}`)); err == nil {
		t.Fatalf("expected error on missing webhook url")
	}
	if _, err := strictExec.TableUpsert(ctx, sc, json.RawMessage(`{}`)); err == nil {
		t.Fatalf("expected error when TablesStore is nil")
	}
	if _, _, err := strictExec.CreateApproval(ctx, sc, workflows.ApprovalCreateRequest{Title: "approve?"}); err == nil {
		t.Fatalf("expected error when ApprovalSvc is nil")
	}
	if _, err := strictExec.AgentPrompt(ctx, sc, json.RawMessage(`{"prompt":"hi"}`)); err == nil {
		t.Fatalf("expected error when ConvSvc is nil")
	}
	if _, err := strictExec.Notify(ctx, sc, json.RawMessage(`{"message":"hello"}`)); err == nil {
		t.Fatalf("expected Notify without event bus to return error")
	}
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	busExec := BuildHardenedExecutor(Deps{EventBus: bus})
	if _, err := busExec.Notify(ctx, sc, json.RawMessage(`{"message":"hello"}`)); err != nil {
		t.Fatalf("expected Notify with event bus to succeed, got %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"received":true}`))
		case "/fail":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`upstream down`))
		case "/slow":
			time.Sleep(300 * time.Millisecond)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	privExec := BuildHardenedExecutor(Deps{AllowPrivateWebhooks: true})
	rawOut, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/ok","method":"POST","body":{"hello":"world"}}`))
	if err != nil {
		t.Fatalf("expected loopback webhook success with AllowPrivateWebhooks=true, got %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(rawOut, &out); err != nil || out["status_code"] != float64(http.StatusOK) {
		t.Fatalf("expected status_code=200, got raw=%s err=%v", rawOut, err)
	}

	if _, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+srv.URL+`/fail","method":"POST"}`)); err == nil {
		t.Fatalf("expected error on 502 webhook response")
	}

	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer cancel()
	if _, err := privExec.HTTPWebhook(shortCtx, sc, json.RawMessage(`{"url":"`+srv.URL+`/slow","method":"GET"}`)); err == nil {
		t.Fatalf("expected timeout error on slow webhook")
	}

	// Invalid JSON config, custom header, default body, and >4KB response truncation + >256B error snippet truncation.
	if _, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{bad`)); err == nil {
		t.Fatalf("expected error on malformed webhook json")
	}
	var gotHeader string
	truncSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeader = r.Header.Get("X-Custom-Hook")
		if r.URL.Path == "/big" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(strings.Repeat("A", maxWebhookResponseSnippetBytes+128)))
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(strings.Repeat("E", 400)))
	}))
	defer truncSrv.Close()

	bigOutRaw, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+truncSrv.URL+`/big","headers":{"X-Custom-Hook":"yes"}}`))
	if err != nil {
		t.Fatalf("big webhook failed: %v", err)
	}
	if gotHeader != "yes" {
		t.Fatalf("expected custom header X-Custom-Hook=yes, got %q", gotHeader)
	}
	var bigOut map[string]any
	if err := json.Unmarshal(bigOutRaw, &bigOut); err != nil || bigOut["truncated"] != true {
		t.Fatalf("expected truncated=true, got %s err=%v", bigOutRaw, err)
	}
	if _, err := privExec.HTTPWebhook(ctx, sc, json.RawMessage(`{"url":"`+truncSrv.URL+`/err"}`)); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("expected truncated HTTP 500 error, got %v", err)
	}
}

func TestBuildHardenedExecutor_KernelActionsPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	for name, mig := range map[string]func(context.Context, *tables.Store) error{} {
		_ = name
		_ = mig
	}
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := agentrooms.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("agentrooms.Migrate: %v", err)
	}

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	kbSearch := kb.NewSearchService(tk.Pool)
	arSvc := agentrooms.NewService(tk.Pool, agentrooms.WithEventBus(tk.EventBus))

	var runnerDelay atomic.Int64
	memAdm := platformmem.NewAdmission(platformmem.Config{})
	testRunner := agent.RunnerFunc(func(rCtx context.Context, req agent.RunRequest, emit func(agent.RunEvent)) (agent.RunResult, error) {
		if d := time.Duration(runnerDelay.Load()); d > 0 {
			select {
			case <-time.After(d):
			case <-rCtx.Done():
				return agent.RunResult{}, rCtx.Err()
			}
		}
		reply := "Workflow agent reply for: " + req.UserMessage.ContentMD
		if emit != nil {
			emit(agent.RunEvent{Type: agent.RunEventTextDelta, Delta: reply})
		}
		return agent.RunResult{ContentMD: reply}, nil
	})
	runSvc := agent.NewRunService(agent.NewPGRunStore(tk.Pool), memAdm, testRunner)
	t.Cleanup(func() { runSvc.Close(context.Background()) })

	exec := BuildHardenedExecutor(Deps{
		Approvals:            tk.Approvals,
		Tables:               tblStore,
		AgentRuns:            runSvc,
		AgentProfiles:        apibridge.NewAgentProfiles(arSvc),
		KBSearch:             kbSearch,
		EventBus:             tk.EventBus,
		AllowPrivateWebhooks: true,
	})
	kbExec, ok := exec.(workflows.KBSearchExecutor)
	if !ok {
		t.Fatalf("executor must implement workflows.KBSearchExecutor")
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}

	sc := workflows.StepContext{
		OrgID:        tk.Org.ID,
		SpaceID:      sp.ID,
		SpaceSlug:    sp.Slug,
		WorkflowID:   "wf-pg-1",
		WorkflowName: "PG17 Kernel Workflow",
		RunID:        "run-pg-1",
		StepIndex:    1,
		StepName:     "Step One",
	}

	// 1. CreateApproval.
	appID, appOut, err := exec.CreateApproval(ctx, sc, workflows.ApprovalCreateRequest{
		OrgID:          tk.Org.ID,
		SpaceID:        sp.ID,
		SpaceSlug:      sp.Slug,
		ContextSummary: json.RawMessage(`{"title":"Approve deployment"}`),
		Payload:        json.RawMessage(`{"env":"prod"}`),
	})
	if err != nil || appID == "" || !strings.Contains(string(appOut), `"mode":"kernel"`) {
		t.Fatalf("CreateApproval failed: id=%q out=%s err=%v", appID, appOut, err)
	}

	// 2. TableUpsert (error cases + slug resolve single upsert + batch rows).
	if _, err := exec.TableUpsert(ctx, sc, json.RawMessage(`{bad`)); err == nil {
		t.Fatalf("expected invalid json error on TableUpsert")
	}
	if _, err := exec.TableUpsert(ctx, sc, json.RawMessage(`{}`)); err == nil {
		t.Fatalf("expected missing table_id/table_slug error")
	}
	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Slug:      "wf-deals",
		Name:      "Workflow Deals",
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: "text"},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	singleOut, err := exec.TableUpsert(ctx, sc, json.RawMessage(`{"table_slug":"wf-deals","fields":{"title":"Deal A"}}`))
	if err != nil || !strings.Contains(string(singleOut), `"record_id"`) {
		t.Fatalf("TableUpsert single failed: out=%s err=%v", singleOut, err)
	}
	batchCfg, _ := json.Marshal(map[string]any{
		"table_id": tws.Table.ID,
		"rows": []map[string]any{
			{"data": map[string]any{"title": "Deal B"}},
			{"data": map[string]any{"title": "Deal C"}},
		},
	})
	batchOut, err := exec.TableUpsert(ctx, sc, batchCfg)
	if err != nil || !strings.Contains(string(batchOut), `"inserted":2`) {
		t.Fatalf("TableUpsert batch failed: out=%s err=%v", batchOut, err)
	}

	// 3. KBSearch (nil executor + validation + live search).
	nilKBExec := BuildHardenedExecutor(Deps{}).(workflows.KBSearchExecutor)
	if res, err := nilKBExec.KBSearch(ctx, sc, json.RawMessage(`{"query":"test"}`)); err != nil || res != nil {
		t.Fatalf("nil KBSearch: want (nil, nil), got res=%s err=%v", res, err)
	}
	if _, err := kbExec.KBSearch(ctx, sc, json.RawMessage(`{bad`)); err == nil {
		t.Fatalf("expected invalid json error on KBSearch")
	}
	if _, err := kbExec.KBSearch(ctx, sc, json.RawMessage(`{"query":"   "}`)); err == nil {
		t.Fatalf("expected empty query error on KBSearch")
	}
	kbOut, err := kbExec.KBSearch(ctx, sc, json.RawMessage(`{"query":"architecture","top_k":50}`))
	if err != nil || !strings.Contains(string(kbOut), `"mode":"kernel"`) {
		t.Fatalf("KBSearch failed: out=%s err=%v", kbOut, err)
	}

	// 4. Notify with event bus delivery & fallback fields.
	gotNotif := make(chan drivers.Event, 1)
	unsub, err := tk.EventBus.Subscribe("ext.workflows.notification.sent", func(_ context.Context, ev drivers.Event) {
		select {
		case gotNotif <- ev:
		default:
		}
	})
	if err != nil {
		t.Fatalf("EventBus.Subscribe: %v", err)
	}
	defer unsub.Unsubscribe()

	notifOut, err := exec.Notify(ctx, sc, json.RawMessage(`{"user_id":"u-1","summary":"Daily summary","channel":"slack","channel_slugs":["slack","dingtalk"]}`))
	if err != nil || !strings.Contains(string(notifOut), `"delivered":true`) {
		t.Fatalf("Notify failed: out=%s err=%v", notifOut, err)
	}
	select {
	case ev := <-gotNotif:
		if ev.SubjectURI == "" {
			t.Fatalf("expected non-empty SubjectURI on workflow notification event")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for workflow notification event")
	}

	// 5. AgentPrompt (validation, profile lookup, wait=false, wait=true completion, and wait timeout).
	if _, err := exec.AgentPrompt(ctx, sc, json.RawMessage(`{bad`)); err == nil {
		t.Fatalf("expected invalid json error on AgentPrompt")
	}
	if _, err := exec.AgentPrompt(ctx, sc, json.RawMessage(`{"prompt":"  "}`)); err == nil {
		t.Fatalf("expected empty prompt error on AgentPrompt")
	}

	prof, err := arSvc.CreateProfile(ctx, agentrooms.CreateProfileInput{
		OrgID:      tk.Org.ID,
		SpaceID:    sp.ID,
		Slug:       "wf-analyst",
		Name:       "Workflow Analyst",
		Kind:       agentrooms.AgentKindInternal,
		Engine:     agentrooms.EnginePi,
		ModelAlias: "default",
		PersonaMD:  "Analyze quarterly numbers carefully.",
	})
	if err != nil {
		t.Fatalf("CreateProfile: %v", err)
	}

	noWaitCfg, _ := json.Marshal(map[string]any{
		"agent_profile_id": prof.ID,
		"message":          "Summarize pipeline",
		"wait":             false,
	})
	noWaitRaw, err := exec.AgentPrompt(ctx, sc, noWaitCfg)
	if err != nil {
		t.Fatalf("AgentPrompt wait=false failed: %v", err)
	}
	var noWaitOut map[string]any
	if err := json.Unmarshal(noWaitRaw, &noWaitOut); err != nil || noWaitOut["agent_run_id"] == "" {
		t.Fatalf("unexpected AgentPrompt wait=false output: %s", noWaitRaw)
	}

	// Verify legacy `agent_id` alias resolves the same profile as `agent_profile_id`.
	legacyAliasCfg, _ := json.Marshal(map[string]any{
		"agent_id": prof.ID,
		"prompt":   "Summarize via legacy agent_id",
		"wait":     false,
	})
	legacyAliasRaw, err := exec.AgentPrompt(ctx, sc, legacyAliasCfg)
	if err != nil {
		t.Fatalf("AgentPrompt legacy agent_id failed: %v", err)
	}
	var legacyAliasOut map[string]any
	if err := json.Unmarshal(legacyAliasRaw, &legacyAliasOut); err != nil ||
		legacyAliasOut["agent_profile_id"] != prof.ID ||
		legacyAliasOut["agent_profile_name"] != prof.Name {
		t.Fatalf("expected legacy agent_id to resolve profile %q, got %s", prof.Name, legacyAliasRaw)
	}

	waitCfg, _ := json.Marshal(map[string]any{
		"prompt":          "Confirm readiness",
		"wait":            true,
		"timeout_seconds": 300, // exercises clamp to maxAgentPromptWaitTimeout
	})
	waitRaw, err := exec.AgentPrompt(ctx, sc, waitCfg)
	if err != nil {
		t.Fatalf("AgentPrompt wait=true failed: %v", err)
	}
	var waitOut map[string]any
	if err := json.Unmarshal(waitRaw, &waitOut); err != nil || waitOut["timed_out"] != false || !strings.Contains(waitOut["assistant_output"].(string), "Confirm readiness") {
		t.Fatalf("unexpected AgentPrompt wait=true output: %s", waitRaw)
	}

	// Timeout branch of headless RunService.StartRun(Wait: true).
	runnerDelay.Store(int64(2 * time.Second))
	timeoutCtx, tCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer tCancel()
	slowCfg, _ := json.Marshal(map[string]any{
		"prompt":          "Slow prompt",
		"wait":            true,
		"timeout_seconds": 1,
	})
	slowRaw, err := exec.AgentPrompt(timeoutCtx, sc, slowCfg)
	if err != nil {
		t.Fatalf("AgentPrompt slow failed: %v", err)
	}
	var slowOut map[string]any
	if err := json.Unmarshal(slowRaw, &slowOut); err != nil || slowOut["timed_out"] != true {
		t.Fatalf("expected AgentPrompt slow to report timed_out=true, got %s", slowRaw)
	}
}

func TestBuildHardenedExecutor_CrossSpaceAndCrossOrgIDORPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	convStore := conversations.NewPGStore(tk.Pool)
	convHub := conversations.NewHub(0)
	memAdm := platformmem.NewAdmission(platformmem.Config{})
	convSvc := conversations.NewService(
		convStore,
		convHub,
		memAdm,
		conversations.RunnerFunc(func(_ context.Context, req conversations.RunRequest, _ func(conversations.RunEvent)) (conversations.RunResult, error) {
			return conversations.RunResult{ContentMD: "reply: " + req.UserMessage.ContentMD}, nil
		}),
	)

	runSvc := agent.NewRunService(
		agent.NewPGRunStore(tk.Pool),
		memAdm,
		agent.RunnerFunc(func(_ context.Context, req agent.RunRequest, _ func(agent.RunEvent)) (agent.RunResult, error) {
			return agent.RunResult{ContentMD: "reply: " + req.UserMessage.ContentMD}, nil
		}),
	)
	t.Cleanup(func() { runSvc.Close(context.Background()) })

	exec := BuildHardenedExecutor(Deps{
		Tables:             tblStore,
		AgentRuns:          runSvc,
		ConversationLookup: convStore,
		EventBus:           tk.EventBus,
	})

	spA := tk.CreateSpace(t, "wf-space-a", "Workflow Space A")
	spB := tk.CreateSpace(t, "wf-space-b", "Workflow Space B")

	// Seed a second organization + space directly to test cross-tenant isolation.
	var otherOrgID, otherOwnerID, otherSpaceID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('wf-other-org', 'Other Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'wf_other_owner', 'wf_other_owner@test.local', 'Other Owner', 'owner', 'active')
		RETURNING id::text
	`, otherOrgID).Scan(&otherOwnerID); err != nil {
		t.Fatalf("seed other owner: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, allow_cross_ref)
		VALUES ($1::uuid, $2::uuid, 'team', 'wf-other-space', 'Other Space', '/tmp/wf-other-space', false)
		RETURNING id::text
	`, otherOrgID, otherOwnerID).Scan(&otherSpaceID); err != nil {
		t.Fatalf("seed other space: %v", err)
	}

	tblA, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   spA.ID,
		SpaceSlug: spA.Slug,
		Slug:      "items-a",
		Name:      "Items A",
		Fields:    []tables.AddFieldInput{{FieldKey: "title", Name: "Title", Type: "text"}},
	})
	if err != nil {
		t.Fatalf("CreateTable A: %v", err)
	}
	tblB, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   spB.ID,
		SpaceSlug: spB.Slug,
		Slug:      "items-b",
		Name:      "Items B",
		Fields:    []tables.AddFieldInput{{FieldKey: "title", Name: "Title", Type: "text"}},
	})
	if err != nil {
		t.Fatalf("CreateTable B: %v", err)
	}
	tblOtherOrg, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     otherOrgID,
		SpaceID:   otherSpaceID,
		SpaceSlug: "wf-other-space",
		Slug:      "items-other",
		Name:      "Items Other Org",
		Fields:    []tables.AddFieldInput{{FieldKey: "title", Name: "Title", Type: "text"}},
	})
	if err != nil {
		t.Fatalf("CreateTable OtherOrg: %v", err)
	}

	convA, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID: tk.Org.ID, SpaceID: spA.ID, SpaceSlug: spA.Slug, Title: "Conv A",
	})
	if err != nil {
		t.Fatalf("CreateConversation A: %v", err)
	}
	convB, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID: tk.Org.ID, SpaceID: spB.ID, SpaceSlug: spB.Slug, Title: "Conv B",
	})
	if err != nil {
		t.Fatalf("CreateConversation B: %v", err)
	}
	convOtherOrg, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID: otherOrgID, SpaceID: otherSpaceID, SpaceSlug: "wf-other-space", Title: "Conv Other Org",
	})
	if err != nil {
		t.Fatalf("CreateConversation OtherOrg: %v", err)
	}

	scSpaceA := workflows.StepContext{
		OrgID:        tk.Org.ID,
		SpaceID:      spA.ID,
		SpaceSlug:    spA.Slug,
		WorkflowID:   "wf-idor-1",
		WorkflowName: "IDOR Guard Workflow",
		RunID:        "run-idor-1",
		StepIndex:    0,
		StepName:     "Guard Step",
	}

	// 1. TableUpsert: cross-space table_id must be rejected.
	crossSpaceTblCfg, _ := json.Marshal(map[string]any{
		"table_id": tblB.Table.ID,
		"data":     map[string]any{"title": "Injected Cross-Space"},
	})
	if _, err := exec.TableUpsert(ctx, scSpaceA, crossSpaceTblCfg); err == nil {
		t.Fatalf("expected TableUpsert to reject cross-space table_id %s from space %s", tblB.Table.ID, spA.ID)
	}

	// 2. TableUpsert: cross-org table_id must be rejected (even when sc.SpaceID is empty).
	crossOrgTblCfg, _ := json.Marshal(map[string]any{
		"table_id": tblOtherOrg.Table.ID,
		"data":     map[string]any{"title": "Injected Cross-Org"},
	})
	if _, err := exec.TableUpsert(ctx, scSpaceA, crossOrgTblCfg); err == nil {
		t.Fatalf("expected TableUpsert to reject cross-org table_id %s", tblOtherOrg.Table.ID)
	}
	scOrgOnly := scSpaceA
	scOrgOnly.SpaceID = ""
	scOrgOnly.SpaceSlug = ""
	if _, err := exec.TableUpsert(ctx, scOrgOnly, crossOrgTblCfg); err == nil {
		t.Fatalf("expected TableUpsert to reject cross-org table_id even when sc.SpaceID is empty")
	}

	// 3. TableUpsert: same-space table_id succeeds.
	sameSpaceTblCfg, _ := json.Marshal(map[string]any{
		"table_id": tblA.Table.ID,
		"data":     map[string]any{"title": "Legit Same-Space"},
	})
	if out, err := exec.TableUpsert(ctx, scSpaceA, sameSpaceTblCfg); err != nil || !strings.Contains(string(out), `"record_id"`) {
		t.Fatalf("expected same-space TableUpsert to succeed, got out=%s err=%v", out, err)
	}

	// 4. AgentPrompt: cross-space conversation_id must be rejected.
	crossSpaceConvCfg, _ := json.Marshal(map[string]any{
		"conversation_id": convB.ID,
		"prompt":          "cross-space injection",
		"wait":            false,
	})
	if _, err := exec.AgentPrompt(ctx, scSpaceA, crossSpaceConvCfg); err == nil {
		t.Fatalf("expected AgentPrompt to reject cross-space conversation_id %s", convB.ID)
	}
	msgsB, err := convStore.ListMessages(ctx, convB.ID, 0, 10)
	if err != nil {
		t.Fatalf("ListMessages convB: %v", err)
	}
	if len(msgsB) != 0 {
		t.Fatalf("expected 0 messages in cross-space conversation %s after rejected AgentPrompt, got %d", convB.ID, len(msgsB))
	}

	// 5. AgentPrompt: cross-org conversation_id must be rejected.
	crossOrgConvCfg, _ := json.Marshal(map[string]any{
		"conversation_id": convOtherOrg.ID,
		"prompt":          "cross-org injection",
		"wait":            false,
	})
	if _, err := exec.AgentPrompt(ctx, scSpaceA, crossOrgConvCfg); err == nil {
		t.Fatalf("expected AgentPrompt to reject cross-org conversation_id %s", convOtherOrg.ID)
	}
	if _, err := exec.AgentPrompt(ctx, scOrgOnly, crossOrgConvCfg); err == nil {
		t.Fatalf("expected AgentPrompt to reject cross-org conversation_id when sc.SpaceID is empty")
	}

	// 6. AgentPrompt: same-space conversation_id succeeds.
	sameSpaceConvCfg, _ := json.Marshal(map[string]any{
		"conversation_id": convA.ID,
		"prompt":          "legit same-space prompt",
		"wait":            true,
	})
	if out, err := exec.AgentPrompt(ctx, scSpaceA, sameSpaceConvCfg); err != nil || !strings.Contains(string(out), "legit same-space prompt") {
		t.Fatalf("expected same-space AgentPrompt to succeed, got out=%s err=%v", out, err)
	}
}

type stubChannelCardPoster struct {
	sent      []string
	broadcast int
}

func (s *stubChannelCardPoster) SendCardToChannel(_ context.Context, _, channelSlug, _ string, _ *extsdk.AbstractCardIR) (contracts.ExternalChannelDeliveryResult, error) {
	s.sent = append(s.sent, channelSlug)
	return contracts.ExternalChannelDeliveryResult{Slug: channelSlug, OK: true}, nil
}

func (s *stubChannelCardPoster) BroadcastApprovalCard(_ context.Context, _ *extsdk.AbstractCardIR) ([]contracts.ExternalChannelDeliveryResult, error) {
	s.broadcast++
	return []contracts.ExternalChannelDeliveryResult{{Slug: "feishu", OK: true}}, nil
}

type stubProfileReader struct {
	prof *contracts.AgentProfileBridgeSnapshot
}

func (s stubProfileReader) GetProfile(_ context.Context, _, _ string) (*contracts.AgentProfileBridgeSnapshot, error) {
	return s.prof, nil
}

func TestBuildHardenedExecutor_CordisDynamicDiscoveryAndGracefulDegradation(t *testing.T) {
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	c := extruntime.NewContainer()

	sc := workflows.StepContext{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		SpaceSlug:    "org-all",
		WorkflowID:   "wf-cordis",
		WorkflowName: "Cordis Decoupled WF",
		RunID:        "run-cordis",
		StepIndex:    2,
	}

	exec := BuildHardenedExecutor(Deps{
		Container: c,
		EventBus:  bus,
		PublicURL: "https://fdbase.example",
	})

	// 1. Channels disabled: Notify still publishes EventBus event and degrades cleanly to 0 channels_delivered.
	raw, err := exec.Notify(ctx, sc, json.RawMessage(`{"channel_slugs":["slack"],"message":"hello"}`))
	if err != nil {
		t.Fatalf("Notify without channels failed: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out["delivered"] != true || out["channels_delivered"] != float64(0) {
		t.Fatalf("unexpected degraded Notify output: %s err=%v", raw, err)
	}

	// 2. Channels hot-mounted via Cordis CapIMChannelCardPoster: Notify discovers poster dynamically.
	poster := &stubChannelCardPoster{}
	disposePoster := extruntime.Provide(c.RootScope(), extruntime.CapIMChannelCardPoster, contracts.IMChannelCardPoster(poster))
	rawTargeted, err := exec.Notify(ctx, sc, json.RawMessage(`{"channel_slugs":["slack","feishu"],"message":"alert"}`))
	if err != nil {
		t.Fatalf("Notify with Cordis poster failed: %v", err)
	}
	if err := json.Unmarshal(rawTargeted, &out); err != nil || out["channels_delivered"] != float64(2) || len(poster.sent) != 2 {
		t.Fatalf("expected 2 targeted deliveries, got out=%s sent=%v err=%v", rawTargeted, poster.sent, err)
	}
	rawBroadcast, err := exec.Notify(ctx, sc, json.RawMessage(`{"broadcast_channel":true,"message":"broadcast"}`))
	if err != nil {
		t.Fatalf("Notify broadcast failed: %v", err)
	}
	if err := json.Unmarshal(rawBroadcast, &out); err != nil || out["channels_delivered"] != float64(1) || poster.broadcast != 1 {
		t.Fatalf("expected 1 broadcast delivery, got out=%s broadcast=%d err=%v", rawBroadcast, poster.broadcast, err)
	}

	// 3. Unmount poster -> returns cleanly to 0 channels_delivered.
	disposePoster()
	rawAfter, err := exec.Notify(ctx, sc, json.RawMessage(`{"broadcast_channel":true,"message":"after-unmount"}`))
	if err != nil {
		t.Fatalf("Notify after unmount failed: %v", err)
	}
	if err := json.Unmarshal(rawAfter, &out); err != nil || out["channels_delivered"] != float64(0) {
		t.Fatalf("expected 0 deliveries after unmount, got %s err=%v", rawAfter, err)
	}

	// 4. Verify dynamic CapAgentProfileReader resolution via Container.
	deps := Deps{Container: c}
	if deps.resolveAgentProfiles() != nil {
		t.Fatalf("expected nil AgentProfileReader before provide")
	}
	dispProf := extruntime.Provide(c.RootScope(), extruntime.CapAgentProfileReader, contracts.AgentProfileReader(stubProfileReader{
		prof: &contracts.AgentProfileBridgeSnapshot{ID: "p1", Name: "Analyst", TargetNodeSlug: "gpu-1"},
	}))
	if r := deps.resolveAgentProfiles(); r == nil {
		t.Fatalf("expected dynamic AgentProfileReader from Container")
	} else if got, err := r.GetProfile(ctx, "org-1", "p1"); err != nil || got.TargetNodeSlug != "gpu-1" {
		t.Fatalf("unexpected profile lookup: %+v err=%v", got, err)
	}
	dispProf()
	if deps.resolveAgentProfiles() != nil {
		t.Fatalf("expected nil AgentProfileReader after dispose")
	}
}
