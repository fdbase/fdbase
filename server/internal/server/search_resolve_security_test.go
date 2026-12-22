package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/samples"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestGlobalSearchAndResourceResolveLocalMode(t *testing.T) {
	dir := t.TempDir()
	st, err := storage.NewLocalStore(dir)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	vfs := spaces.NewVFS(dir)
	if _, err := vfs.EnsureSpaceRoot("org-all", "Org All", ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}
	if _, err := vfs.WriteFile("org-all", "docs/readme.md", "# Welcome to FDBase\nGlobal search works."); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	router, _ := NewRouter(Dependencies{
		Config: config.Config{DataDir: dir},
		Store:  st,
		VFS:    vfs,
	})

	// 1. Federated search returns valid structured envelope even without PG services.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/search?q=Welcome&types=documents,tables", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/search expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var searchResp struct {
		Query  string             `json:"query"`
		Total  int                `json:"total"`
		Counts map[string]int     `json:"counts"`
		Items  []GlobalSearchItem `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &searchResp); err != nil {
		t.Fatalf("decode search response: %v", err)
	}
	if searchResp.Query != "Welcome" {
		t.Fatalf("expected query=Welcome, got %q", searchResp.Query)
	}

	// 2. Universal fdb:// resolver resolves VFS file in local mode.
	req = httptest.NewRequest(http.MethodGet, "/api/v1/resources/resolve?uri=fdb://org-all/vfs/file/docs/readme.md", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/resources/resolve expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resResp struct {
		URI       string `json:"uri"`
		Found     bool   `json:"found"`
		Title     string `json:"title"`
		SpaceSlug string `json:"space_slug"`
		RouteHint string `json:"route_hint"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resResp); err != nil {
		t.Fatalf("decode resolve response: %v", err)
	}
	if !resResp.Found || resResp.Title != "readme.md" || resResp.SpaceSlug != "org-all" {
		t.Fatalf("unexpected resolve response: %+v", resResp)
	}

	// 3. Invalid fdb:// URI with path traversal is rejected with 400.
	req = httptest.NewRequest(http.MethodGet, "/api/v1/resources/resolve?uri=fdb://org-all/vfs/file/../secret.txt", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal fdb:// URI, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. stripMarkdown removes headings (both line-start & mid-line), bold, inline code, links,
	//    italic underscores, and Granola template metadata markers cleanly.
	got := stripMarkdown("_Template: Granola Standard Co-Write_\n## **Q4 Margin** — see [Report](https://example.com) and `SKU-1` _draft_ ### Next Steps")
	if strings.ContainsAny(got, "#*`[") || strings.Contains(got, "Template:") || strings.Contains(got, "_draft_") || !strings.Contains(got, "Q4 Margin") || !strings.Contains(got, "Next Steps") || !strings.Contains(got, "draft") {
		t.Fatalf("stripMarkdown did not clean markdown properly: %q", got)
	}

	// 5. parseSearchTypes includes approvals by default and supports explicit approval filter.
	allTypes := parseSearchTypes("")
	if !allTypes["approvals"] {
		t.Fatalf("expected parseSearchTypes(\"\") to include approvals: %+v", allTypes)
	}
	onlyApv := parseSearchTypes("approval")
	if !onlyApv["approvals"] || onlyApv["documents"] {
		t.Fatalf("expected parseSearchTypes(\"approval\") to enable only approvals: %+v", onlyApv)
	}

	// 6. Meeting/document dedupe helpers recognize internal .meetings/ files and strip anchors.
	if !isInternalMeetingPath(".meetings/abc/notes.md") || isInternalMeetingPath("docs/meeting-notes.md") {
		t.Fatalf("isInternalMeetingPath mismatch")
	}
	if documentDedupeKey("sp1", "", "fdb://org-all/vfs/file/a.md#p=1") != documentDedupeKey("sp1", "", "fdb://org-all/vfs/file/a.md#p=2") {
		t.Fatalf("expected documentDedupeKey to strip fragment anchors")
	}
}

func TestB3SecurityAndOverhaulEndpoints_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 B3 overhaul test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG: %v", err)
	}
	defer adminPool.Close()

	dbName := "fdbase_b3_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+dbName); err != nil {
		t.Fatalf("CREATE DATABASE %s: %v", dbName, err)
	}
	defer func() {
		_, _ = adminPool.Exec(context.Background(), "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", dbName)
		_, _ = adminPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+dbName)
	}()

	cfg, err := pgxpool.ParseConfig(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	cfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connect test DB: %v", err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	dir := t.TempDir()
	vault, err := crypto.NewVault(crypto.VaultConfig{DataDir: dir})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()
	authSvc := auth.NewService(pool, bus)
	pgStore := storage.NewPostgresStore(pool)
	memAdm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{Pool: pool, DataDir: dir, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfsSvc.Close()
	refinerySvc, err := kb.NewRefineryService(kb.RefineryConfig{Pool: pool, VFS: vfsSvc, DataDir: dir, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinerySvc.Close()
	searchSvc := kb.NewSearchService(pool)
	tableStore := tables.NewStore(pool, tables.WithEventBus(bus))
	approvalSvc := approvals.NewService(pool, bus)
	convSvc := conversations.NewService(conversations.NewPGStore(pool), conversations.NewHub(0), memAdm, nil)
	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{Pool: pool, DirectPool: pool, Vault: vault, EventBus: bus, ArtifactsDir: dir})
	if err != nil {
		t.Fatalf("devstudio.NewModule: %v", err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatalf("devstudio.Init: %v", err)
	}
	devSvc := devMod.Service()

	r, _ := NewRouter(Dependencies{
		Config:        config.Config{DataDir: dir, PublicURL: "http://example.com"},
		DBPool:        pool,
		Store:         pgStore,
		VFS:           spaces.NewVFS(dir),
		Auth:          authSvc,
		Conversations: convSvc,
		KBVFS:         vfsSvc,
		KBRefinery:    refinerySvc,
		KBSearch:      searchSvc,
		Tables:        tableStore,
		Approvals:     approvalSvc,
		DevStudio:     devSvc,
		EventBus:      bus,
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
		r.ServeHTTP(rec, req)
		return rec
	}

	// Bootstrap Owner with default_locale="en" and verify org-all is localized to "Company Space"
	rec := doReq(http.MethodPost, "/api/v1/setup/bootstrap", nil, `{"org_name":"B3 Corp","mode":"enterprise","default_locale":"en","username":"owner","password":"OwnerPassword123!"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", rec.Code, rec.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c
		}
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"Company Space"`) {
		t.Fatalf("expected localized 'Company Space' for en bootstrap, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"slug":"personal"`) {
		t.Fatalf("expected empty placeholder 'personal' space to be reconciled after bootstrap, got: %s", rec.Body.String())
	}

	// Create TWO email-less users -> must NOT collide on users_email_key (SQL NULL email)
	rec = doReq(http.MethodPost, "/api/v1/users", ownerCookie, `{"username":"viewer1","display_name":"Viewer","role":"member","password":"ViewerPassword123!"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create viewer1 failed: %d %s", rec.Code, rec.Body.String())
	}
	var viewer auth.User
	_ = json.Unmarshal(rec.Body.Bytes(), &viewer)

	rec = doReq(http.MethodPost, "/api/v1/users", ownerCookie, `{"username":"viewer2","display_name":"Viewer Two","role":"member","password":"ViewerPassword123!"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create second email-less user failed (email NULL regression): %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(http.MethodPut, "/api/v1/spaces/org-all/grants", ownerCookie, fmt.Sprintf(`{"subject_type":"user","subject_id":%q,"permission":"read"}`, viewer.ID))
	if rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
		t.Fatalf("grant read failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/auth/login", nil, `{"username":"viewer1","password":"ViewerPassword123!"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("viewer login failed: %d %s", rec.Code, rec.Body.String())
	}
	var viewerCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			viewerCookie = c
		}
	}

	// P0-1: Viewer MUST be blocked (403) from sending conversation messages or aborting!
	rec = doReq(http.MethodPost, "/api/v1/conversations", ownerCookie, `{"space_slug":"org-all","title":"Owner Chat"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("owner create conversation failed: %d %s", rec.Code, rec.Body.String())
	}
	var conv conversations.Conversation
	_ = json.Unmarshal(rec.Body.Bytes(), &conv)

	rec = doReq(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", viewerCookie, `{"content":"should fail"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("SECURITY: viewer must get 403 on POST conversations/messages, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/abort", viewerCookie, `{}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("SECURITY: viewer must get 403 on POST conversations/abort, got %d: %s", rec.Code, rec.Body.String())
	}

	// Conversations Rename & Delete
	rec = doReq(http.MethodPatch, "/api/v1/conversations/"+conv.ID, ownerCookie, `{"title":"Renamed Chat"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"Renamed Chat"`) {
		t.Fatalf("PATCH conversation failed: %d %s", rec.Code, rec.Body.String())
	}

	// P0-2: Viewer MUST be blocked (403) from querying ERP connector!
	t.Setenv("FDBASE_ALLOW_SELF_DB_ERP", "true")
	erpBody, _ := json.Marshal(map[string]any{
		"slug":           "b3-erp",
		"name":           "B3 ERP",
		"driver":         "postgres",
		"dsn":            cfg.ConnString(),
		"allowed_tables": []string{"spaces"},
	})
	rec = doReq(http.MethodPost, "/api/v1/erp-connectors", ownerCookie, string(erpBody))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create ERP connector failed: %d %s", rec.Code, rec.Body.String())
	}
	var erp struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &erp)
	rec = doReq(http.MethodPost, "/api/v1/erp-connectors/"+erp.ID+"/query", viewerCookie, `{"sql":"SELECT slug FROM spaces"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("SECURITY: viewer must get 403 on ERP query, got %d: %s", rec.Code, rec.Body.String())
	}

	// P0-3: Viewer MUST be blocked (403) from creating approvals!
	rec = doReq(http.MethodPost, "/api/v1/approvals", viewerCookie, `{"space_slug":"org-all","kind":"tool_l3","summary":"sneaky approval"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("SECURITY: viewer must get 403 on POST /api/v1/approvals, got %d: %s", rec.Code, rec.Body.String())
	}

	// Approvals Cancel + BatchDecide (low-risk allowed, high-risk blocked by default)
	rec = doReq(http.MethodPost, "/api/v1/approvals", ownerCookie, `{"space_slug":"org-all","kind":"extract_import","summary":"Low risk import"}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("create low-risk approval failed: %d %s", rec.Code, rec.Body.String())
	}
	var lowApv struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &lowApv)

	rec = doReq(http.MethodPost, "/api/v1/approvals", ownerCookie, `{"space_slug":"org-all","kind":"git_write","summary":"High risk git push"}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("create high-risk approval failed: %d %s", rec.Code, rec.Body.String())
	}
	var highApv struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &highApv)

	batchBody, _ := json.Marshal(map[string]any{
		"ids":      []string{lowApv.ApprovalID, highApv.ApprovalID},
		"decision": "approved",
		"note":     "batch triage",
	})
	rec = doReq(http.MethodPost, "/api/v1/approvals/batch-decide", ownerCookie, string(batchBody))
	if rec.Code != http.StatusOK {
		t.Fatalf("batch-decide failed: %d %s", rec.Code, rec.Body.String())
	}
	var batchRes approvals.BatchDecideResult
	_ = json.Unmarshal(rec.Body.Bytes(), &batchRes)
	if batchRes.Succeeded != 1 || batchRes.Failed != 1 {
		t.Fatalf("expected 1 succeeded (low) and 1 failed (high), got %+v", batchRes)
	}

	// Cancel the remaining high-risk pending approval
	rec = doReq(http.MethodPost, "/api/v1/approvals/"+highApv.ApprovalID+"/cancel", ownerCookie, `{}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"cancelled"`) {
		t.Fatalf("cancel approval failed: %d %s", rec.Code, rec.Body.String())
	}

	// Install sales-crm-starter sample kit & test Tables CSV export/import + Aggregate + Views + Revisions!
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/samples/"+samples.KitSalesCRMStarter+"/install", ownerCookie, `{}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusCreated {
		t.Fatalf("install sales-crm-starter failed: %d %s", rec.Code, rec.Body.String())
	}
	var sampleRes struct {
		TableID string `json:"table_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &sampleRes)

	// Table Aggregate by fld_stage
	rec = doReq(http.MethodGet, "/api/v1/tables/"+sampleRes.TableID+"/aggregate?group_by=fld_stage&metric=sum&metric_field=fld_deal_value_usd", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"negotiation"`) {
		t.Fatalf("table aggregate failed: %d %s", rec.Code, rec.Body.String())
	}

	// Table CSV Export & Import
	rec = doReq(http.MethodGet, "/api/v1/tables/"+sampleRes.TableID+"/export/csv", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "OPP-2026-014") {
		t.Fatalf("table CSV export failed: %d %s", rec.Code, rec.Body.String())
	}
	importBody, _ := json.Marshal(map[string]string{
		"csv": "fld_deal_id,fld_deal_name,fld_account_name,fld_stage,fld_deal_value_usd,fld_discount_pct,fld_win_probability_pct\nOPP-2026-099,CSV Deal,CSV Corp,lead,15000,5,30\n",
	})
	rec = doReq(http.MethodPost, "/api/v1/tables/"+sampleRes.TableID+"/import/csv", ownerCookie, string(importBody))
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"inserted":1`) {
		t.Fatalf("table CSV import failed: %d %s", rec.Code, rec.Body.String())
	}

	// Table-wide revisions without ?record_id must return 200 (not 500 invalid uuid "")!
	rec = doReq(http.MethodGet, "/api/v1/tables/"+sampleRes.TableID+"/revisions", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[{`) {
		t.Fatalf("table-wide GET /revisions failed: %d %s", rec.Code, rec.Body.String())
	}

	// Sample kit alias `trade-quote-starter` -> `trade-quote-bilingual`
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/samples/trade-quote-starter/install", ownerCookie, `{}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusCreated {
		t.Fatalf("install trade-quote-starter alias failed: %d %s", rec.Code, rec.Body.String())
	}

	// Space file versions + version_id rollback + move + reindex + soft-delete + trash + restore
	rec = doReq(http.MethodPut, "/api/v1/spaces/org-all/file", ownerCookie, `{"path":"notes/alpha.md","content":"# Alpha Plan v1\nOriginal revenue target"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("write file v1 failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPut, "/api/v1/spaces/org-all/file", ownerCookie, `{"path":"notes/alpha.md","content":"# Alpha Plan v2\nUpdated revenue target"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("write file v2 failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/files/versions?path=notes/alpha.md", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"version_no":1`) {
		t.Fatalf("list file versions failed: %d %s", rec.Code, rec.Body.String())
	}
	var versOut struct {
		Items []kb.FileVersion `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &versOut)
	var v1ID string
	for _, v := range versOut.Items {
		if v.VersionNo == 1 {
			v1ID = v.ID
			break
		}
	}
	if v1ID == "" {
		t.Fatalf("expected version 1 id in versions list: %+v", versOut.Items)
	}
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/files/restore", ownerCookie, fmt.Sprintf(`{"path":"notes/alpha.md","version_id":%q}`, v1ID))
	if rec.Code != http.StatusOK {
		t.Fatalf("restore file version_id failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/file?path=notes/alpha.md", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Original revenue target") {
		t.Fatalf("expected rolled-back v1 content, got %d: %s", rec.Code, rec.Body.String())
	}

	// Verify UUID-based file read works (belt-and-suspenders for fdb://<space>/vfs/file/<uuid>)
	// and .trash/.versions internal folders are excluded from root file listing.
	var alphaFileID string
	for _, v := range versOut.Items {
		if v.FileID != "" {
			alphaFileID = v.FileID
			break
		}
	}
	if alphaFileID == "" {
		t.Fatalf("expected file_id on version record")
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/file?path="+alphaFileID, ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Original revenue target") {
		t.Fatalf("expected UUID-based file read to return 200 with file content, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/files", ownerCookie, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("list root files failed: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `".trash"`) || strings.Contains(rec.Body.String(), `".versions"`) {
		t.Fatalf("internal .trash/.versions directories leaked into root files listing: %s", rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/files/move", ownerCookie, `{"from_path":"notes/alpha.md","to_path":"notes/alpha-v2.md"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"notes/alpha-v2.md"`) {
		t.Fatalf("move file failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/files/reindex", ownerCookie, `{"path":"notes/alpha-v2.md"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("reindex file failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodDelete, "/api/v1/spaces/org-all/file?path=notes/alpha-v2.md", ownerCookie, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete file failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/spaces/org-all/files/trash", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"notes/alpha-v2.md"`) {
		t.Fatalf("list trash failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodPost, "/api/v1/spaces/org-all/files/restore", ownerCookie, `{"path":"notes/alpha-v2.md"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"notes/alpha-v2.md"`) {
		t.Fatalf("restore file failed: %d %s", rec.Code, rec.Body.String())
	}

	// Federated Global Search (including approvals) + Universal fdb:// Resource Resolver
	rec = doReq(http.MethodGet, "/api/v1/search?q=Horizon", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"Horizon`) {
		t.Fatalf("global search failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/search?q=Low+risk+import&types=approvals", ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), lowApv.ApprovalID) {
		t.Fatalf("global search for approvals failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(http.MethodGet, "/api/v1/resources/resolve?uri=fdb://org-all/tables/table/"+sampleRes.TableID, ownerCookie, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"found":true`) {
		t.Fatalf("resolve table fdb:// URI failed: %d %s", rec.Code, rec.Body.String())
	}

	// Delete conversation
	rec = doReq(http.MethodDelete, "/api/v1/conversations/"+conv.ID, ownerCookie, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE conversation failed: %d %s", rec.Code, rec.Body.String())
	}
}
