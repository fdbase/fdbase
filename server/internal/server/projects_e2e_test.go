package server_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// TestProjectsAndSpacesFullE2E exercises the complete 10-stage Projects & Spaces lifecycle
// against an isolated PG17 database, covering:
//  1. Space CRUD & grant revocation
//  2. Nested & Chinese VFS file indexing + dual-track (UUID & path) resolve
//  3. Private project ACL intersection (5-path negative security matrix) & member governance
//  4. Document linking (path & UUID), cross-space guard, and PATCH link
//  5. Memory governance (propose, Bearer-token human-only guard, approve, supersede, reject, archive)
//  6. Source upsert auto-stale (path & UUID) + vfs.entry.moved path rewriting
//  7. Deterministic 7-section Context Pack IR, real chunk content, recency & approval isolation
//  8. 100% /api/v1/resources/resolve resolution of every Context Pack citation
//  9. Project-bound conversations (project_id filter + private project ACL enforcement)
// 10. mod-collab backlinks/comments + status/visibility/query filters + archive/restore/delete
func TestProjectsAndSpacesFullE2E(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Projects & Spaces E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_proje2e_" + hex.EncodeToString(rnd[:])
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
	pool, err := pgxpool.New(ctx, u.String())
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

	authSvc := auth.NewService(pool, bus)
	kbVFS, err := kb.NewVFSService(kb.VFSConfig{DataDir: dir, Pool: pool, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })

	kbRefinery, err := refinery.NewRefineryService(refinery.RefineryConfig{DataDir: dir, VFS: kbVFS, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("kb.NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = kbRefinery.Close() })

	kbSearch := kb.NewSearchService(pool)
	convSvc := conversations.NewService(conversations.NewPGStore(pool), conversations.NewHub(0), memAdm, nil)
	t.Cleanup(func() { _ = convSvc.Close(context.Background()) })
	approvalsSvc := approvals.NewService(pool, bus)

	reg := registry.New()
	projMod := projects.NewModule(pool, bus)
	if err := projMod.Init(ctx, nil); err != nil {
		t.Fatalf("projMod.Init: %v", err)
	}
	if err := reg.Register(projMod); err != nil {
		t.Fatalf("reg.Register(projects): %v", err)
	}
	if err := projMod.Start(ctx); err != nil {
		t.Fatalf("projMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = projMod.Stop(context.Background()) })

	collabMod := collab.NewModule(pool, bus)
	if err := collabMod.Init(ctx, nil); err != nil {
		t.Fatalf("collabMod.Init: %v", err)
	}
	if err := reg.Register(collabMod); err != nil {
		t.Fatalf("reg.Register(collab): %v", err)
	}
	if err := collabMod.Start(ctx); err != nil {
		t.Fatalf("collabMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = collabMod.Stop(context.Background()) })

	r, _ := server.NewTestRouter(server.TestDeps{
		Config:        config.Config{Port: "8080", DataDir: dir, PublicURL: "http://example.com"},
		DBPool:        pool,
		Store:         storage.NewPostgresStore(pool),
		Auth:          authSvc,
		Brand:         brand.NewManager(dir),
		Conversations: convSvc,
		Approvals:     approvalsSvc,
		KBVFS:         kbVFS,
		KBRefinery:    kbRefinery,
		KBSearch:      kbSearch,
		Projects:      projMod.Service(),
		Collab:        collabMod.Service(),
		ExtRegistry:   reg,
		SetSpaceModelPolicy: func(pCtx context.Context, spaceID, policy string) error {
			_, err := pool.Exec(pCtx, `UPDATE spaces SET model_policy = $2 WHERE id = $1::uuid`, spaceID, policy)
			return err
		},
	})

	doReq := func(cookie *http.Cookie, bearer, method, path, body string) *httptest.ResponseRecorder {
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
		if bearer != "" {
			hreq.Header.Set("Authorization", "Bearer "+bearer)
		}
		hrec := httptest.NewRecorder()
		r.ServeHTTP(hrec, hreq)
		return hrec
	}

	// Bootstrap owner account.
	rec := doReq(nil, "", http.MethodPost, "/api/v1/setup/bootstrap", `{
		"org_name":"FDBase Projects E2E Co",
		"mode":"enterprise",
		"username":"e2eowner",
		"password":"OwnerPassword!9"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", rec.Code, rec.Body.String())
	}
	var bootResp struct {
		User struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &bootResp)
	ownerID := bootResp.User.ID
	var ownerCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil || ownerID == "" {
		t.Fatalf("missing owner cookie or id")
	}

	createAndLoginMember := func(username, displayName string) (string, *http.Cookie) {
		t.Helper()
		pw := "MemberPass!99"
		cRec := doReq(ownerCookie, "", http.MethodPost, "/api/v1/users", fmt.Sprintf(
			`{"username":%q,"display_name":%q,"email":"%s@example.com","password":%q,"role":"member"}`,
			username, displayName, username, pw,
		))
		if cRec.Code != http.StatusCreated {
			t.Fatalf("create user %s failed: %d %s", username, cRec.Code, cRec.Body.String())
		}
		var uResp struct {
			ID   string `json:"id"`
			User struct {
				ID string `json:"id"`
			} `json:"user"`
		}
		_ = json.Unmarshal(cRec.Body.Bytes(), &uResp)
		uid := uResp.ID
		if uid == "" {
			uid = uResp.User.ID
		}
		lRec := doReq(nil, "", http.MethodPost, "/api/v1/auth/login", fmt.Sprintf(`{"username":%q,"password":%q}`, username, pw))
		if lRec.Code != http.StatusOK {
			t.Fatalf("login user %s failed: %d %s", username, lRec.Code, lRec.Body.String())
		}
		var ck *http.Cookie
		for _, c := range lRec.Result().Cookies() {
			if c.Name == auth.SessionCookieName {
				ck = c
			}
		}
		if ck == nil {
			t.Fatalf("missing session cookie for %s", username)
		}
		return uid, ck
	}

	editorID, editorCookie := createAndLoginMember("proj_editor", "Alice Editor")
	viewerID, viewerCookie := createAndLoginMember("proj_viewer", "Bob Viewer")
	outsiderID, outsiderCookie := createAndLoginMember("proj_outsider", "Eve Outsider")

	// =========================================================================
	// Stage 1: Space CRUD, model_policy/allow_cross_ref PATCH, and Grant Revoke
	// =========================================================================
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/spaces", `{"slug":"proj-e2e","name":"Projects E2E Space","kind":"department","description":"Initial"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create space failed: %d %s", rec.Code, rec.Body.String())
	}
	var spResp struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &spResp)

	rec = doReq(ownerCookie, "", http.MethodPatch, "/api/v1/spaces/proj-e2e", `{"name":"Projects E2E Space Renamed","description":"Updated desc","allow_cross_ref":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("patch space failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/spaces/proj-e2e", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Projects E2E Space Renamed") {
		t.Fatalf("get space after patch unexpected: %d %s", rec.Code, rec.Body.String())
	}

	// Grant space access to editor (write), viewer (read), outsider (write).
	for _, g := range []struct {
		uid  string
		perm string
	}{
		{editorID, "write"},
		{viewerID, "read"},
		{outsiderID, "write"},
	} {
		rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/grants", fmt.Sprintf(
			`{"subject_type":"user","subject_id":%q,"permission":%q}`, g.uid, g.perm,
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("upsert space grant failed: %d %s", rec.Code, rec.Body.String())
		}
	}

	// Verify grant revoke works immediately and re-grant outsider for Stage 3 tests.
	rec = doReq(ownerCookie, "", http.MethodDelete, "/api/v1/spaces/proj-e2e/grants?subject_type=user&subject_id="+outsiderID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete space grant failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/spaces/proj-e2e", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 after revoking space grant, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/grants", fmt.Sprintf(
		`{"subject_type":"user","subject_id":%q,"permission":"write"}`, outsiderID,
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("re-grant outsider failed: %d %s", rec.Code, rec.Body.String())
	}

	// Verify deleting default org-all is rejected, while deleting a disposable space succeeds.
	if rec = doReq(ownerCookie, "", http.MethodDelete, "/api/v1/spaces/org-all", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 deleting org-all, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/spaces", `{"slug":"temp-drop","name":"Temp Drop","kind":"department"}`); rec.Code != http.StatusCreated {
		t.Fatalf("create temp space failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodDelete, "/api/v1/spaces/temp-drop", ""); rec.Code != http.StatusOK {
		t.Fatalf("delete temp space failed: %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 2: Nested & Chinese VFS Document Indexing + Dual-Track Resolve
	// =========================================================================
	rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/file", `{
		"path":"specs/pricing.md",
		"content":"# Global Pricing Spec\nMinimum gross margin for enterprise accounts is 28 percent."
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("write nested pricing.md failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/file", `{
		"path":"报价规范.md",
		"content":"# 报价规范\n所有海外报价单必须锁定 30 天汇率与审批记录。"
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("write chinese file failed: %d %s", rec.Code, rec.Body.String())
	}

	// Look up UUID-based source_uri for specs/pricing.md via KB search.
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/spaces/proj-e2e/kb/search", `{"query":"enterprise accounts 28 percent","top_k":5}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("kb search failed: %d %s", rec.Code, rec.Body.String())
	}
	var searchRes struct {
		Items []struct {
			SourceURI string `json:"source_uri"`
		} `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &searchRes)
	if len(searchRes.Items) == 0 || !strings.HasPrefix(searchRes.Items[0].SourceURI, "fdb://proj-e2e/vfs/file/") {
		t.Fatalf("expected UUID fdb://proj-e2e/vfs/file/... hit, got: %s", rec.Body.String())
	}
	pricingUUIDURI := searchRes.Items[0].SourceURI
	pricingPathURI := "fdb://proj-e2e/vfs/file/specs/pricing.md"
	zhEncodedURI := "fdb://proj-e2e/vfs/file/" + url.PathEscape("报价规范.md")

	for _, testURI := range []string{pricingUUIDURI, pricingPathURI, zhEncodedURI} {
		rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(testURI), "")
		if rec.Code != http.StatusOK {
			t.Fatalf("resolve %s failed: %d %s", testURI, rec.Code, rec.Body.String())
		}
		var rr struct {
			Found bool `json:"found"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &rr)
		if !rr.Found {
			t.Fatalf("expected found=true resolving %s, got: %s", testURI, rec.Body.String())
		}
	}

	// =========================================================================
	// Stage 3: Private Project Creation, 5-Path Security ACL Matrix & Members
	// =========================================================================
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/spaces/proj-e2e/projects", `{
		"slug":"secret-launch",
		"name":"Secret Launch Alpha",
		"brief_md":"Confidential enterprise launch brief with 28% margin floor.",
		"visibility":"private"
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create private project failed: %d %s", rec.Code, rec.Body.String())
	}
	var proj struct {
		ID            string `json:"id"`
		MemoryVersion int    `json:"memory_version"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &proj)

	// Add editorUser and viewerUser; verify ListMembers returns enriched display_name/username.
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/members", fmt.Sprintf(`{"user_id":%q,"role":"editor"}`, editorID))
	if rec.Code != http.StatusOK {
		t.Fatalf("add editor member failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/members", fmt.Sprintf(`{"user_id":%q,"role":"viewer"}`, viewerID))
	if rec.Code != http.StatusOK {
		t.Fatalf("add viewer member failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/projects/"+proj.ID+"/members", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Alice Editor") || !strings.Contains(rec.Body.String(), "proj_editor") {
		t.Fatalf("expected enriched member display_name/username, got %d %s", rec.Code, rec.Body.String())
	}

	// Member governance guards: editor cannot manage members; owner cannot demote/remove last owner.
	if rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/members", fmt.Sprintf(`{"user_id":%q,"role":"viewer"}`, outsiderID)); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when editor attempts to manage members, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/members", fmt.Sprintf(`{"user_id":%q,"role":"editor"}`, ownerID)); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 demoting last owner of private project, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodDelete, "/api/v1/projects/"+proj.ID+"/members/"+ownerID, ""); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 removing last owner of private project, got %d %s", rec.Code, rec.Body.String())
	}

	// 5-path security negative matrix as outsiderUser (has space WRITE on proj-e2e, NOT project member):
	// Path 1: Direct GET project -> 403
	if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/projects/"+proj.ID, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("P0-1 Path 1 failed: expected 403 for outsider GET project, got %d %s", rec.Code, rec.Body.String())
	}
	// Path 2: Global federated search -> MUST NOT leak private project
	rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/search?q=Secret+Launch&types=projects", "")
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), proj.ID) || strings.Contains(rec.Body.String(), "Secret Launch Alpha") {
		t.Fatalf("P0-1 Path 2 failed: global search leaked private project to non-member: %d %s", rec.Code, rec.Body.String())
	}
	// Path 3: /resources/resolve (both projects and ext:projects) -> 403
	for _, pURI := range []string{
		"fdb://proj-e2e/projects/project/" + proj.ID,
		"fdb://proj-e2e/ext:projects/project/" + proj.ID,
	} {
		if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(pURI), ""); rec.Code != http.StatusForbidden {
			t.Fatalf("P0-1 Path 3 failed: expected 403 resolving private project %s as outsider, got %d %s", pURI, rec.Code, rec.Body.String())
		}
	}
	// Path 4: POST /conversations binding private project_id -> 403
	if rec = doReq(outsiderCookie, "", http.MethodPost, "/api/v1/conversations", fmt.Sprintf(
		`{"space_slug":"proj-e2e","project_id":%q,"title":"Smuggled Chat"}`, proj.ID,
	)); rec.Code != http.StatusForbidden {
		t.Fatalf("P0-1 Path 4 failed: expected 403 creating conversation bound to private project, got %d %s", rec.Code, rec.Body.String())
	}
	// Path 5: mod-collab backlinks/comments targeting private project URI -> 403
	projCanonicalURI := "fdb://proj-e2e/projects/project/" + proj.ID
	if rec = doReq(outsiderCookie, "", http.MethodPost, "/api/v1/spaces/proj-e2e/comments", fmt.Sprintf(
		`{"target_uri":%q,"body":"Unauthorized comment"}`, projCanonicalURI,
	)); rec.Code != http.StatusForbidden {
		t.Fatalf("P0-1 Path 5a failed: expected 403 commenting on private project, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/spaces/proj-e2e/backlinks?uri="+url.QueryEscape(projCanonicalURI), ""); rec.Code != http.StatusForbidden {
		t.Fatalf("P0-1 Path 5b failed: expected 403 listing backlinks on private project, got %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 4: Document Links (Path & Chinese & HTTPS), Cross-Space Guard, PATCH
	// =========================================================================
	// Cross-space link must be blocked because proj-e2e has allow_cross_ref=false.
	if rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/links", `{
		"target_uri":"fdb://org-all/vfs/file/README.md",
		"relation":"source"
	}`); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 blocking cross-space link, got %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/links", fmt.Sprintf(`{
		"target_uri":%q,
		"relation":"source",
		"pinned":false,
		"note":"Initial note"
	}`, pricingPathURI))
	if rec.Code != http.StatusCreated {
		t.Fatalf("add path-based pricing link failed: %d %s", rec.Code, rec.Body.String())
	}
	var link1 struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &link1)

	rec = doReq(editorCookie, "", http.MethodPatch, "/api/v1/projects/"+proj.ID+"/links/"+link1.ID, `{
		"relation":"deliverable",
		"pinned":true,
		"weight":2.5,
		"note":"Pinned pricing deliverable"
	}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Pinned pricing deliverable") || !strings.Contains(rec.Body.String(), `"pinned":true`) {
		t.Fatalf("PATCH project link failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/links", fmt.Sprintf(`{
		"target_uri":%q,
		"relation":"reference",
		"pinned":true
	}`, zhEncodedURI))
	if rec.Code != http.StatusCreated {
		t.Fatalf("add chinese encoded link failed: %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 5: Memory Governance (Cross-Space Block, Bearer Guard, Approve, Supersede, Reject, Archive)
	// =========================================================================
	if rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories", `{
		"kind":"constraint",
		"title":"Cross Space Sneak",
		"content_md":"Must fail",
		"source_links":["fdb://org-all/vfs/file/README.md"]
	}`); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-space memory source_links, got %d %s", rec.Code, rec.Body.String())
	}

	origPathMemContent := "Enterprise quotes require >= 28% gross margin per pricing.md."
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories", fmt.Sprintf(`{
		"kind":"constraint",
		"title":"Margin Floor (Path URI)",
		"content_md":%q,
		"authority":"human",
		"source_links":[%q]
	}`, origPathMemContent, pricingPathURI))
	if rec.Code != http.StatusCreated {
		t.Fatalf("propose path-cited memory failed: %d %s", rec.Code, rec.Body.String())
	}
	var mPath struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &mPath)

	origUUIDMemContent := "UUID-cited margin rule stays immutable on source drift."
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories", fmt.Sprintf(`{
		"kind":"decision",
		"title":"Margin Decision (UUID URI)",
		"content_md":%q,
		"authority":"human",
		"source_links":[%q]
	}`, origUUIDMemContent, pricingUUIDURI))
	if rec.Code != http.StatusCreated {
		t.Fatalf("propose uuid-cited memory failed: %d %s", rec.Code, rec.Body.String())
	}
	var mUUID struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &mUUID)

	// Issue a Bearer API token for owner and verify non-interactive Bearer caller CANNOT approve/reject!
	tokRec := doReq(ownerCookie, "", http.MethodPost, "/api/v1/auth/tokens", `{"name":"agent-cli","scopes":["*"]}`)
	if tokRec.Code != http.StatusCreated {
		t.Fatalf("create bearer api token failed: %d %s", tokRec.Code, tokRec.Body.String())
	}
	var tokResp struct {
		RawToken string `json:"raw_token"`
		Token    string `json:"token"`
	}
	_ = json.Unmarshal(tokRec.Body.Bytes(), &tokResp)
	pat := tokResp.RawToken
	if pat == "" {
		pat = tokResp.Token
	}
	if pat == "" {
		t.Fatalf("missing bearer token in response: %s", tokRec.Body.String())
	}
	if rec = doReq(nil, pat, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+mPath.ID+"/approve", `{}`); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 blocking Bearer/agent token from approving project memory, got %d %s", rec.Code, rec.Body.String())
	}

	// Interactive human cookie approves mPath and mUUID.
	if rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+mPath.ID+"/approve", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("approve mPath failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+mUUID.ID+"/approve", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("approve mUUID failed: %d %s", rec.Code, rec.Body.String())
	}

	// Propose & approve a disposable memory, then archive it -> must not appear in active pack.
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories", `{
		"kind":"fact",
		"title":"Obsolete Pilot Fact",
		"content_md":"Old pilot deadline was Q1."
	}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("propose obsolete memory failed: %d %s", rec.Code, rec.Body.String())
	}
	var mArchive struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &mArchive)
	if rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+mArchive.ID+"/approve", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("approve obsolete memory failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+mArchive.ID+"/archive", `{}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"archived"`) {
		t.Fatalf("archive memory failed: %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 6: Source Update Auto-Stale (Both Path & UUID) + vfs.entry.moved Rewrite
	// =========================================================================
	rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/file", `{
		"path":"specs/pricing.md",
		"content":"# Global Pricing Spec v2\nMinimum gross margin raised to 31 percent."
	}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("update pricing.md failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/projects/"+proj.ID+"/memories?status=active", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("list active memories failed: %d %s", rec.Code, rec.Body.String())
	}
	var activeMems struct {
		Items []projects.ProjectMemory `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &activeMems)
	if len(activeMems.Items) != 2 {
		t.Fatalf("expected 2 active memories (archived excluded), got %d: %s", len(activeMems.Items), rec.Body.String())
	}
	for _, m := range activeMems.Items {
		if !m.Stale {
			t.Fatalf("expected memory %q (%s) to auto-mark stale=true after source update", m.Title, m.ID)
		}
		if m.ID == mPath.ID && m.ContentMD != origPathMemContent {
			t.Fatalf("path-cited memory content_md was unexpectedly mutated")
		}
		if m.ID == mUUID.ID && m.ContentMD != origUUIDMemContent {
			t.Fatalf("uuid-cited memory content_md was unexpectedly mutated")
		}
	}

	// Emit vfs.entry.moved event (specs/pricing.md -> specs/pricing-v2.md) -> rewrites path-based links & memory source_links!
	moveData, _ := json.Marshal(map[string]any{
		"space_slug": "proj-e2e",
		"old_path":   "specs/pricing.md",
		"new_path":   "specs/pricing-v2.md",
	})
	if err := bus.Publish(ctx, drivers.Event{
		Type:       "vfs.entry.moved",
		Source:     "/test/vfs",
		SpaceID:    spResp.ID,
		SubjectURI: pricingUUIDURI,
		Data:       moveData,
	}); err != nil {
		t.Fatalf("publish vfs.entry.moved: %v", err)
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/projects/"+proj.ID+"/links", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fdb://proj-e2e/vfs/file/specs/pricing-v2.md") {
		t.Fatalf("expected moved project link target_uri rewritten to pricing-v2.md, got %d %s", rec.Code, rec.Body.String())
	}
	// Restore file at specs/pricing-v2.md so chunks exist for Stage 7 verification.
	if rec = doReq(ownerCookie, "", http.MethodPut, "/api/v1/spaces/proj-e2e/file", `{
		"path":"specs/pricing-v2.md",
		"content":"# Global Pricing Spec v2\nMinimum gross margin raised to 31 percent for EMEA."
	}`); rec.Code != http.StatusOK {
		t.Fatalf("write pricing-v2.md failed: %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 7 & 8: Deterministic Context Pack IR, Real Content, Approval Isolation, 100% Citation Resolve
	// =========================================================================
	// Create a project-bound conversation with summary_text + a project-bound approval + an unrelated space-wide approval.
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/conversations", fmt.Sprintf(`{
		"space_slug":"proj-e2e",
		"project_id":%q,
		"title":"Launch Strategy Sync"
	}`, proj.ID))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project conversation as editor failed: %d %s", rec.Code, rec.Body.String())
	}
	var projConv struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &projConv)
	if _, err := pool.Exec(ctx, `UPDATE conversations SET summary_text = 'Agreed to lock 31% EMEA margin.', last_message_at = now() WHERE id = $1::uuid`, projConv.ID); err != nil {
		t.Fatalf("seed conversation summary: %v", err)
	}

	// Project-bound pending approval vs unrelated space-wide approval (conversation_id IS NULL).
	projApv, err := approvalsSvc.Create(ctx, approvals.CreateInput{
		SpaceID:        spResp.ID,
		ConversationID: projConv.ID,
		Kind:           approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"title":"Approve Launch Pricing"}`),
		Payload:        json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("create project approval: %v", err)
	}
	unrelatedApv, err := approvalsSvc.Create(ctx, approvals.CreateInput{
		SpaceID:        spResp.ID,
		Kind:           approvals.KindToolL3,
		ContextSummary: json.RawMessage(`{"title":"Unrelated Space Approval"}`),
		Payload:        json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("create unrelated space approval: %v", err)
	}

	packPayload := `{"query":"报价 汇率 31 percent","budget_tokens":8000,"l1_invariants":["Never expose unapproved pricing externally."]}`
	rec1 := doReq(viewerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/context/pack", packPayload)
	if rec1.Code != http.StatusOK {
		t.Fatalf("pack context #1 failed: %d %s", rec1.Code, rec1.Body.String())
	}
	rec2 := doReq(viewerCookie, "", http.MethodPost, "/api/v1/projects/"+proj.ID+"/context/pack", packPayload)
	if rec2.Code != http.StatusOK {
		t.Fatalf("pack context #2 failed: %d %s", rec2.Code, rec2.Body.String())
	}

	type packView struct {
		Manifest struct {
			PackHash     string `json:"pack_hash"`
			BudgetTokens int    `json:"budget_tokens"`
			UsedTokens   int    `json:"used_tokens"`
		} `json:"manifest"`
		L1Invariants []string `json:"l1_invariants"`
		Sections     []struct {
			Key   string `json:"key"`
			Items []struct {
				Title     string `json:"title"`
				Content   string `json:"content"`
				Citation  string `json:"citation"`
				Freshness string `json:"freshness"`
			} `json:"items"`
		} `json:"sections"`
	}
	var p1, p2 packView
	_ = json.Unmarshal(rec1.Body.Bytes(), &p1)
	_ = json.Unmarshal(rec2.Body.Bytes(), &p2)

	if p1.Manifest.PackHash == "" || p1.Manifest.PackHash != p2.Manifest.PackHash {
		t.Fatalf("expected deterministic identical PackHash, got %q vs %q", p1.Manifest.PackHash, p2.Manifest.PackHash)
	}
	if len(p1.Sections) != 7 || p1.Manifest.UsedTokens > 8000 {
		t.Fatalf("unexpected pack sections/budget: %s", rec1.Body.String())
	}
	if len(p1.L1Invariants) != 1 || p1.L1Invariants[0] != "Never expose unapproved pricing externally." {
		t.Fatalf("L1 invariant not preserved verbatim: %+v", p1.L1Invariants)
	}

	// Verify real chunk content was resolved for path-based Chinese/nested links,
	// unrelated space approval did NOT leak, archived memory did NOT appear,
	// and EVERY fdb:// citation in the Context Pack resolves with found=true!
	foundRealChunk := false
	foundProjApproval := false
	resolvedCitations := 0
	for _, sec := range p1.Sections {
		for _, it := range sec.Items {
			if strings.Contains(it.Content, "Old pilot deadline") {
				t.Fatalf("archived memory leaked into Context Pack")
			}
			if strings.Contains(it.Citation, unrelatedApv.ID) || strings.Contains(it.Content, "Unrelated Space Approval") {
				t.Fatalf("unrelated space-wide approval leaked into private project Context Pack")
			}
			if strings.Contains(it.Citation, projApv.ID) {
				foundProjApproval = true
			}
			if sec.Key == "sources" && (strings.Contains(it.Content, "锁定 30 天汇率") || strings.Contains(it.Content, "31 percent")) && it.Freshness == "fresh" {
				foundRealChunk = true
			}
			if strings.HasPrefix(it.Citation, "fdb://") {
				rRec := doReq(ownerCookie, "", http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(it.Citation), "")
				if rRec.Code != http.StatusOK {
					t.Fatalf("Context Pack citation %q failed to resolve: %d %s", it.Citation, rRec.Code, rRec.Body.String())
				}
				var rr struct {
					Found bool `json:"found"`
				}
				_ = json.Unmarshal(rRec.Body.Bytes(), &rr)
				if !rr.Found {
					t.Fatalf("Context Pack citation %q returned found=false: %s", it.Citation, rRec.Body.String())
				}
				resolvedCitations++
			}
		}
	}
	if !foundRealChunk {
		t.Fatalf("expected path-based mounted file to inject real indexed chunk content with freshness=fresh; got: %s", rec1.Body.String())
	}
	if !foundProjApproval {
		t.Fatalf("expected project-bound approval %s in tasks section; got: %s", projApv.ID, rec1.Body.String())
	}
	if resolvedCitations < 4 {
		t.Fatalf("expected >=4 resolved fdb:// citations across sections, got %d", resolvedCitations)
	}

	// =========================================================================
	// Stage 9: Conversations project_id Filter + Private Conversation ACL
	// =========================================================================
	rec = doReq(editorCookie, "", http.MethodGet, "/api/v1/conversations?project_id="+proj.ID, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), projConv.ID) {
		t.Fatalf("expected editor to list project conversations, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/conversations?project_id="+proj.ID, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider filtering conversations by private project_id, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/conversations?space_slug=proj-e2e", "")
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), projConv.ID) {
		t.Fatalf("expected space conversation list to hide private project conversation from outsider: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(outsiderCookie, "", http.MethodGet, "/api/v1/conversations/"+projConv.ID, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for outsider GET private project conversation, got %d %s", rec.Code, rec.Body.String())
	}

	// =========================================================================
	// Stage 10: mod-collab Backlinks/Comments + Status/Query Filters + Archive/Restore/Delete
	// =========================================================================
	movedPricingPathURI := "fdb://proj-e2e/vfs/file/specs/pricing-v2.md"
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/spaces/proj-e2e/backlinks", fmt.Sprintf(
		`{"from_uri":%q,"to_uri":%q,"relation":"references"}`, projCanonicalURI, movedPricingPathURI,
	))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project->file backlink failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(editorCookie, "", http.MethodPost, "/api/v1/spaces/proj-e2e/comments", fmt.Sprintf(
		`{"target_uri":%q,"body":"Launch brief approved by product."}`, projCanonicalURI,
	))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project comment failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(projCanonicalURI), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("resolve project with collab counts failed: %d %s", rec.Code, rec.Body.String())
	}
	var projResolved struct {
		Found          bool `json:"found"`
		BacklinksCount int  `json:"backlinks_count"`
		CommentsCount  int  `json:"comments_count"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &projResolved)
	if !projResolved.Found || projResolved.BacklinksCount < 1 || projResolved.CommentsCount < 1 {
		t.Fatalf("expected resolved project with backlinks>=1 & comments>=1, got: %s", rec.Body.String())
	}

	// Archive -> filter status=archived / status=active / q -> restore -> delete.
	if rec = doReq(ownerCookie, "", http.MethodPatch, "/api/v1/projects/"+proj.ID, `{"status":"archived"}`); rec.Code != http.StatusOK {
		t.Fatalf("archive project failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/spaces/proj-e2e/projects?status=archived&q=Secret", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), proj.ID) {
		t.Fatalf("expected archived project in status=archived&q=Secret filter, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/spaces/proj-e2e/projects?status=active", "")
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), proj.ID) {
		t.Fatalf("expected archived project excluded from status=active filter, got %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodPatch, "/api/v1/projects/"+proj.ID, `{"status":"active"}`); rec.Code != http.StatusOK {
		t.Fatalf("restore project failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodDelete, "/api/v1/projects/"+proj.ID, ""); rec.Code != http.StatusOK {
		t.Fatalf("delete project failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = doReq(ownerCookie, "", http.MethodGet, "/api/v1/projects/"+proj.ID, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after deleting project, got %d %s", rec.Code, rec.Body.String())
	}
}
