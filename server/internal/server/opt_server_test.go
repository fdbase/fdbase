package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	apidevstudio "github.com/realchendahuang/fdbase/server/internal/api/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestAppAssetTokenSignerAndHTMLInjection(t *testing.T) {
	signer := apidevstudio.NewAppAssetTokenSigner()
	tok := signer.Issue("org-1", "quote-app", "v1.2.0")
	if tok == "" {
		t.Fatalf("expected non-empty signed asset token")
	}

	orgID, ver, ok := signer.Verify(tok, "quote-app")
	if !ok || orgID != "org-1" || ver != "v1.2.0" {
		t.Fatalf("verify failed: ok=%v org=%q ver=%q", ok, orgID, ver)
	}
	if _, _, ok := signer.Verify(tok, "other-app"); ok {
		t.Fatalf("token must not verify for a different slug")
	}
	if _, _, ok := signer.Verify(tok+"tamper", "quote-app"); ok {
		t.Fatalf("tampered token must be rejected")
	}

	htmlIn := []byte(`<link rel="stylesheet" href="./styles.css"><script type="module" src="./app.js"></script><a href="https://example.com">ext</a>`)
	rewritten := string(apidevstudio.InjectAssetTokenIntoHTML(htmlIn, tok))
	if !strings.Contains(rewritten, `./styles.css?__fdbase_asset=`+tok) {
		t.Fatalf("expected styles.css tokenized: %s", rewritten)
	}
	if !strings.Contains(rewritten, `./app.js?__fdbase_asset=`+tok) {
		t.Fatalf("expected app.js tokenized: %s", rewritten)
	}
	if strings.Contains(rewritten, "https://example.com?__fdbase_asset") {
		t.Fatalf("external links must not receive asset token: %s", rewritten)
	}

	if !strings.Contains(devstudio.L2SandboxCSP, "connect-src 'none'") {
		t.Fatalf("L2SandboxCSP must enforce connect-src 'none': %s", devstudio.L2SandboxCSP)
	}
	if !strings.Contains(devstudio.L2SandboxCSP, "form-action 'none'") {
		t.Fatalf("L2SandboxCSP must enforce form-action 'none': %s", devstudio.L2SandboxCSP)
	}
	if !strings.Contains(devstudio.L2SandboxCSP, "sandbox allow-scripts allow-forms") {
		t.Fatalf("L2SandboxCSP must enforce sandbox allow-scripts allow-forms: %s", devstudio.L2SandboxCSP)
	}
	if strings.Contains(devstudio.L2SandboxCSP, "allow-same-origin") {
		t.Fatalf("L2SandboxCSP must never allow-same-origin: %s", devstudio.L2SandboxCSP)
	}
}

func TestOptServerFullStackSecurityReliabilityAndPerf_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 opt-server full-stack test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_opt_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+tempDB); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, "DROP DATABASE IF EXISTS "+tempDB+" WITH (FORCE)")
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp pool: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, pool, time.Now().UTC()); err != nil {
		t.Fatalf("EnsureMonthlyPartitions: %v", err)
	}

	dataDir := t.TempDir()
	appsDir := filepath.Join(dataDir, "apps")
	_ = os.MkdirAll(appsDir, 0o755)
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, bus)
	brandMgr := brand.NewManager(dataDir)
	memAdm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	kbVFS, err := kb.NewVFSService(kb.VFSConfig{Pool: pool, DataDir: dataDir, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })
	tablesStore := tables.NewStore(pool, tables.WithEventBus(bus))
	approvalSvc := approvals.NewService(pool, bus)
	dualLedger := coreops.NewDualLedgerService(pool)

	if err := platformjobs.EnsureSchema(ctx, pool); err != nil {
		t.Fatalf("platformjobs.EnsureSchema: %v", err)
	}
	jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   pool,
		WorkerID:     "opt-test-worker",
		PollInterval: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}

	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool:         pool,
		DirectPool:   pool,
		Vault:        vault,
		EventBus:     bus,
		ArtifactsDir: appsDir,
	})
	if err != nil {
		t.Fatalf("devstudio.NewModule: %v", err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatalf("devMod.Init: %v", err)
	}
	if err := devMod.Start(ctx); err != nil {
		t.Fatalf("devMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = devMod.Stop(context.Background()) })

	wfExec := workflows.ActionExecutorFuncs{
		CreateApprovalFunc: func(eCtx context.Context, sc workflows.StepContext, req workflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
			created, err := approvalSvc.Create(eCtx, approvals.CreateInput{
				OrgID:          sc.OrgID,
				SpaceID:        sc.SpaceID,
				SpaceSlug:      sc.SpaceSlug,
				Kind:           approvals.KindWorkflowGate,
				ContextSummary: req.ContextSummary,
				Payload:        req.Payload,
			})
			if err != nil {
				return "", nil, err
			}
			out, _ := json.Marshal(map[string]any{"approval_id": created.ID})
			return created.ID, out, nil
		},
		NotifyFunc: func(_ context.Context, _ workflows.StepContext, _ json.RawMessage) (json.RawMessage, error) {
			time.Sleep(180 * time.Millisecond)
			return json.RawMessage(`{"notified":true}`), nil
		},
	}
	wfMod := workflows.NewModule(pool, wfExec, bus)
	if err := wfMod.Init(ctx, nil); err != nil {
		t.Fatalf("wfMod.Init: %v", err)
	}
	if err := wfMod.Start(ctx); err != nil {
		t.Fatalf("wfMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = wfMod.Stop(context.Background()) })

	router, _ := NewTestRouter(TestDeps{
		Config:     config.Config{DataDir: dataDir, AppsDir: appsDir, PublicURL: "http://example.com"},
		DBPool:     pool,
		Store:      pgStore,
		Auth:       authSvc,
		Brand:      brandMgr,
		KBVFS:      kbVFS,
		Tables:     tablesStore,
		Approvals:  approvalSvc,
		Workflows:  wfMod.Service(),
		DevStudio:  devMod.Service(),
		DualLedger: dualLedger,
		Jobs:       jobPool,
		EventBus:   bus,
	})

	doReq := func(method, path string, cookie *http.Cookie, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://example.com"+path, strings.NewReader(body))
		req.Header.Set("Origin", "http://example.com")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// Bootstrap Org A (ownerA).
	rec := doReq(http.MethodPost, "/api/v1/setup/bootstrap", nil, `{"org_name":"Org A","mode":"enterprise","username":"ownera","password":"OwnerAPassword123!"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap Org A failed: %d %s", rec.Code, rec.Body.String())
	}
	var bootA struct {
		Org struct {
			ID string `json:"id"`
		} `json:"org"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &bootA)
	orgAID := bootA.Org.ID
	var ownerACookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerACookie = c
		}
	}

	// Seed a second tenant Org B + ownerB directly in PG and log in as ownerB.
	orgBID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1::uuid, 'org-b', 'Org B', 'enterprise', 'USD', 'en', 'UTC')
	`, orgBID); err != nil {
		t.Fatalf("seed org B: %v", err)
	}
	if _, err := authSvc.CreateUser(ctx, auth.User{
		OrgID:  orgBID,
		Role:   auth.RoleOwner,
		Status: auth.StatusActive,
	}, auth.CreateUserInput{
		OrgID:       orgBID,
		Username:    "ownerb",
		DisplayName: "Owner B",
		Role:        auth.RoleOwner,
		Password:    "OwnerBPassword123!",
	}); err != nil {
		t.Fatalf("create owner B: %v", err)
	}
	loginB := doReq(http.MethodPost, "/api/v1/auth/login", nil, `{"username":"ownerb","password":"OwnerBPassword123!"}`)
	if loginB.Code != http.StatusOK {
		t.Fatalf("login owner B failed: %d %s", loginB.Code, loginB.Body.String())
	}
	var ownerBCookie *http.Cookie
	for _, c := range loginB.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerBCookie = c
		}
	}

	// 1. CreateApp persists `version` -> manifest.initial_version & builds L2.
	rec = doReq(http.MethodPost, "/api/v1/apps", ownerACookie, `{
		"slug": "tenant-a-app",
		"name": "Tenant A App",
		"kind": "static_microapp",
		"isolation_mode": "none",
		"version": "1.2.0"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create app failed: %d %s", rec.Code, rec.Body.String())
	}
	var createdApp apidevstudio.DevAppView
	if err := json.Unmarshal(rec.Body.Bytes(), &createdApp); err != nil {
		t.Fatalf("decode createdApp: %v", err)
	}
	if createdApp.Manifest["initial_version"] != "1.2.0" || createdApp.ManifestJSON["initial_version"] != "1.2.0" {
		t.Fatalf("expected manifest.initial_version=1.2.0, got manifest=%+v", createdApp.Manifest)
	}

	rec = doReq(http.MethodPost, "/api/v1/apps/"+createdApp.ID+"/build-l2", ownerACookie, `{
		"version": "1.2.0",
		"entry_html": "<h1>Tenant A Secret</h1>",
		"script_js": "console.log('a');"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("build-l2 failed: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Cross-tenant isolation: Org B MUST get 404 on Org A's publish/rollback/build-l2/deploy-l3/logs and /apps/{slug}/*.
	crossTenantChecks := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/apps/" + createdApp.ID + "/publish", `{"version":"9.9.9"}`},
		{http.MethodPost, "/api/v1/apps/" + createdApp.ID + "/rollback", `{"target_version":"1.2.0"}`},
		{http.MethodPost, "/api/v1/apps/" + createdApp.ID + "/build-l2", `{"version":"9.9.9","entry_html":"<h1>pwn</h1>"}`},
		{http.MethodPost, "/api/v1/apps/" + createdApp.ID + "/deploy-l3", `{"version":"9.9.9","image":"evil:latest"}`},
		{http.MethodGet, "/api/v1/apps/" + createdApp.ID + "/logs", ""},
		{http.MethodGet, "/apps/tenant-a-app/", ""},
	}
	for _, tc := range crossTenantChecks {
		r := doReq(tc.method, tc.path, ownerBCookie, tc.body)
		if r.Code != http.StatusNotFound {
			t.Fatalf("SECURITY: cross-tenant %s %s expected 404, got %d: %s", tc.method, tc.path, r.Code, r.Body.String())
		}
	}

	// 3. SQPKG real materialization (tables + tone blocks app + skill + skeleton dirs + MEMORY.md) & honest re-import counts.
	var sqpkgBuf bytes.Buffer
	err = devstudio.ExportSQPKG(ctx, devstudio.SQPKGPackage{
		Manifest: devstudio.SQPKGManifest{
			SchemaVersion: devstudio.SQPKGSchemaVersionV1,
			Slug:          "trade-suite",
			Name:          "Trade Suite",
			Version:       "1.0.0",
		},
		SpaceSkeleton: []string{"docs", "quotes"},
		MemoryMD:      "# Trade Suite Memory\nReal materialized memory.\n",
		Tables: []devstudio.SQPKGTableSchema{
			{
				Slug: "sqpkg-quotes",
				Name: "SQPKG Quotes",
				Fields: []devstudio.SQPKGTableFieldSchema{
					{FieldKey: "fld_sku", Name: "SKU", Type: "text"},
					{FieldKey: "fld_qty", Name: "Qty", Type: "number"},
				},
			},
		},
		ToneBlocks: []devstudio.ToneBlocksDocument{
			{
				SchemaVersion: devstudio.ToneBlocksSchemaVersionV1,
				ID:            "sqpkg-quote-board",
				Title:         "SQPKG Quote Board",
				Root: &devstudio.ToneBlockNode{
					ID:   "root-page",
					Type: devstudio.BlockAppPage,
					Props: map[string]any{
						"title": "Quote Board",
					},
				},
			},
		},
		Skills: []devstudio.SQPKGSkillFile{
			{
				Slug:    "sqpkg-margin-check",
				Content: "# Margin Check\nAlways verify gross margin >= 15%.\n",
			},
		},
	}, &sqpkgBuf)
	if err != nil {
		t.Fatalf("ExportSQPKG: %v", err)
	}

	impReq := httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/spaces/org-all/sqpkg/import", bytes.NewReader(sqpkgBuf.Bytes()))
	impReq.Header.Set("Content-Type", "application/zip")
	impReq.Header.Set("Origin", "http://example.com")
	impReq.AddCookie(ownerACookie)
	impRec := httptest.NewRecorder()
	router.ServeHTTP(impRec, impReq)
	if impRec.Code != http.StatusOK {
		t.Fatalf("SQPKG import failed: %d %s", impRec.Code, impRec.Body.String())
	}
	var impBody struct {
		TablesImported      int      `json:"tables_imported"`
		SkillsImported      int      `json:"skills_imported"`
		AppsImported        int      `json:"apps_imported"`
		FilesImported       int      `json:"files_imported"`
		SkeletonDirsCreated int      `json:"skeleton_dirs_created"`
		Warnings            []string `json:"warnings"`
	}
	if err := json.Unmarshal(impRec.Body.Bytes(), &impBody); err != nil {
		t.Fatalf("decode sqpkg import: %v", err)
	}
	if impBody.TablesImported != 1 || impBody.SkillsImported != 1 || impBody.AppsImported != 1 || impBody.FilesImported != 1 || impBody.SkeletonDirsCreated != 2 {
		t.Fatalf("expected real materialization counts (1/1/1/1/2), got %+v", impBody)
	}

	// Verify resources actually materialized in PG17 & VFS!
	sp, err := pgStore.GetSpaceBySlug(ctx, "00000000-0000-0000-0000-000000000010", "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := tablesStore.GetTableBySlug(ctx, sp.ID, "sqpkg-quotes"); err != nil {
		t.Fatalf("expected materialized SQPKG table in PG17: %v", err)
	}
	if _, err := devMod.Service().GetApp(ctx, "", "sqpkg-quote-board"); err != nil {
		t.Fatalf("expected materialized SQPKG Tone Blocks app in PG17: %v", err)
	}
	memRaw, _, err := kbVFS.ReadFile(ctx, "org-all", "MEMORY.md")
	if err != nil || !strings.Contains(string(memRaw), "Real materialized memory") {
		t.Fatalf("expected materialized MEMORY.md in KB VFS, got err=%v content=%q", err, string(memRaw))
	}

	// Second import into the same space MUST honestly report 0 new tables/apps (never lie len(...)) and emit warnings.
	impReq2 := httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/spaces/org-all/sqpkg/import", bytes.NewReader(sqpkgBuf.Bytes()))
	impReq2.Header.Set("Content-Type", "application/zip")
	impReq2.Header.Set("Origin", "http://example.com")
	impReq2.AddCookie(ownerACookie)
	impRec2 := httptest.NewRecorder()
	router.ServeHTTP(impRec2, impReq2)
	var impBody2 struct {
		TablesImported int      `json:"tables_imported"`
		AppsImported   int      `json:"apps_imported"`
		Warnings       []string `json:"warnings"`
	}
	_ = json.Unmarshal(impRec2.Body.Bytes(), &impBody2)
	if impBody2.TablesImported != 0 || impBody2.AppsImported != 0 || len(impBody2.Warnings) == 0 {
		t.Fatalf("expected honest 0 counts + warnings on duplicate import, got %+v", impBody2)
	}

	// 4. Workflow approval gate -> async HTTP decide (<500ms) -> auto resume -> ListWorkflows latest_run + Cancel/BatchDecide QueueHITLResume parity.
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/workflows", ownerACookie, `{
		"name": "HITL Async Flow",
		"trigger_type": "manual",
		"steps": [
			{"id":"gate","name":"Boss Gate","type":"approval_gate","config":{"title":"Approve shipment"}},
			{"id":"after","name":"Notify","type":"notify","config":{"message":"shipped"}}
		]
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var wf workflows.Workflow
	_ = json.Unmarshal(rec.Body.Bytes(), &wf)

	rec = doReq(http.MethodPost, "/api/v1/workflows/"+wf.ID+"/trigger", ownerACookie, `{}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("trigger workflow failed: %d %s", rec.Code, rec.Body.String())
	}
	var trigRun workflows.WorkflowRunWithNodes
	_ = json.Unmarshal(rec.Body.Bytes(), &trigRun)
	if trigRun.Status != workflows.RunStatusWaitingApproval || trigRun.WaitingApprovalID == "" {
		t.Fatalf("expected waiting_approval, got %+v", trigRun)
	}

	startDecide := time.Now()
	rec = doReq(http.MethodPost, "/api/v1/approvals/"+trigRun.WaitingApprovalID+"/decide", ownerACookie, `{"decision":"approved","note":"go"}`)
	decideLatency := time.Since(startDecide)
	if rec.Code != http.StatusOK {
		t.Fatalf("decide approval failed: %d %s", rec.Code, rec.Body.String())
	}
	if decideLatency > 500*time.Millisecond {
		t.Fatalf("POST /approvals/{id}/decide blocked for %v (must be <500ms async)", decideLatency)
	}

	// Wait for async workflow completion, then verify ListWorkflows returns latest_run=succeeded.
	deadline := time.Now().Add(3 * time.Second)
	for {
		rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/workflows", ownerACookie, "")
		if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), `"latest_run"`) && strings.Contains(rec.Body.String(), `"succeeded"`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected ListWorkflows latest_run=succeeded after async approval, got: %s", rec.Body.String())
		}
		time.Sleep(30 * time.Millisecond)
	}

	// Verify Cancel and BatchDecide both enqueue QueueHITLResume jobs.
	rec = doReq(http.MethodPost, "/api/v1/approvals", ownerACookie, `{"space_slug":"org-all","kind":"extract_import","summary":"for cancel"}`)
	var apvCancel struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &apvCancel)
	rec = doReq(http.MethodPost, "/api/v1/approvals/"+apvCancel.ApprovalID+"/cancel", ownerACookie, `{}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel approval failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(http.MethodPost, "/api/v1/approvals", ownerACookie, `{"space_slug":"org-all","kind":"extract_import","summary":"for batch"}`)
	var apvBatch struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &apvBatch)
	rec = doReq(http.MethodPost, "/api/v1/approvals/batch-decide", ownerACookie, fmt.Sprintf(`{"ids":[%q],"decision":"rejected","note":"risky"}`, apvBatch.ApprovalID))
	if rec.Code != http.StatusOK {
		t.Fatalf("batch-decide failed: %d %s", rec.Code, rec.Body.String())
	}

	jobsList, err := jobPool.ListJobs(ctx, platformjobs.ListFilter{Queue: platformjobs.QueueHITLResume, Limit: 20})
	if err != nil {
		t.Fatalf("ListJobs hitl_resume: %v", err)
	}
	seenDedupe := map[string]bool{}
	for _, j := range jobsList {
		seenDedupe[j.DedupeKey] = true
	}
	for _, id := range []string{trigRun.WaitingApprovalID, apvCancel.ApprovalID, apvBatch.ApprovalID} {
		if !seenDedupe["hitl_resume:"+id] {
			t.Fatalf("expected hitl_resume job enqueued for approval %s, jobs=%+v", id, jobsList)
		}
	}

	// 5. Dashboard Dual Ledger Impact real non-zero reconciliation (docs + approvals + rejected security event + workflow run).
	rec = doReq(http.MethodGet, "/api/v1/dashboard/dual-ledger?days=7", ownerACookie, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET dual-ledger failed: %d %s", rec.Code, rec.Body.String())
	}
	var ledger coreops.DualLedgerReport
	if err := json.Unmarshal(rec.Body.Bytes(), &ledger); err != nil {
		t.Fatalf("decode dual-ledger: %v", err)
	}
	if ledger.ImpactLedger.DocumentsProcessed < 1 || ledger.ImpactLedger.ApprovalsDecided < 2 || ledger.ImpactLedger.RisksBlocked < 1 || ledger.ImpactLedger.EstimatedHoursSaved <= 0 {
		t.Fatalf("expected all 4 Impact metrics non-zero on real activity, got %+v", ledger.ImpactLedger)
	}
	if ledger.CostLedger.SecurityEvents < 1 {
		t.Fatalf("expected security_events >= 1 from rejected batch-decide approval, got %+v", ledger.CostLedger)
	}

	// 6. Global search records batch sensitive-column stripping (non-admin member must never see sensitive column matches).
	tblA, err := tablesStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   orgAID,
		SpaceID: sp.ID,
		Slug:    "sec-tbl-a",
		Name:    "Sec Table A",
		Fields: []tables.AddFieldInput{
			{FieldKey: "fld_public", Name: "Public", Type: "text"},
			{FieldKey: "fld_cost_secret", Name: "Cost", Type: "text", Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("create sec table A: %v", err)
	}
	if _, err := tablesStore.UpsertRecord(ctx, tblA.Table.ID, tables.Actor{Type: tables.ActorUser, ID: "seed"}, tables.UpsertRecordInput{
		Data: map[string]any{"fld_public": "VisibleItem", "fld_cost_secret": "TOPSECRET_MARGIN_999"},
	}); err != nil {
		t.Fatalf("upsert sec record: %v", err)
	}

	// Create member user with read access to org-all and verify TOPSECRET_MARGIN_999 is stripped and NOT returned in search!
	memUserRec := doReq(http.MethodPost, "/api/v1/users", ownerACookie, `{"username":"member_s","display_name":"Member S","role":"member","password":"MemberPassword123!"}`)
	if memUserRec.Code != http.StatusCreated {
		t.Fatalf("create member_s failed: %d %s", memUserRec.Code, memUserRec.Body.String())
	}
	var memUser auth.User
	_ = json.Unmarshal(memUserRec.Body.Bytes(), &memUser)
	_ = doReq(http.MethodPut, "/api/v1/spaces/org-all/grants", ownerACookie, fmt.Sprintf(`{"subject_type":"user","subject_id":%q,"permission":"read"}`, memUser.ID))
	memLogin := doReq(http.MethodPost, "/api/v1/auth/login", nil, `{"username":"member_s","password":"MemberPassword123!"}`)
	var memCookie *http.Cookie
	for _, c := range memLogin.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			memCookie = c
		}
	}

	searchSecret := doReq(http.MethodGet, "/api/v1/search?q=TOPSECRET_MARGIN_999&types=records", memCookie, "")
	if searchSecret.Code != http.StatusOK {
		t.Fatalf("search secret status expected 200, got %d: %s", searchSecret.Code, searchSecret.Body.String())
	}
	var secretRes struct {
		Total int                `json:"total"`
		Items []compose.GlobalSearchItem `json:"items"`
	}
	_ = json.Unmarshal(searchSecret.Body.Bytes(), &secretRes)
	if secretRes.Total != 0 || len(secretRes.Items) != 0 {
		t.Fatalf("SECURITY: sensitive column matched in member search: %s", searchSecret.Body.String())
	}
	searchPublic := doReq(http.MethodGet, "/api/v1/search?q=VisibleItem&types=records", memCookie, "")
	if searchPublic.Code != http.StatusOK || !strings.Contains(searchPublic.Body.String(), "VisibleItem") || strings.Contains(searchPublic.Body.String(), "TOPSECRET_MARGIN_999") {
		t.Fatalf("expected VisibleItem without sensitive leak in member search: %d %s", searchPublic.Code, searchPublic.Body.String())
	}
}
