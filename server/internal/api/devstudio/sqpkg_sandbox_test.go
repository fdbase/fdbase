package devstudio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
)

func TestSQPKGAndSandbox_UnitHelpers(t *testing.T) {
	// 1. Token signer Issue / Verify / Tamper / Wrong slug / Nil signer
	var nilSigner *appAssetTokenSigner
	if nilSigner.Issue("org", "app", "v1") != "" {
		t.Fatal("nil signer Issue must return empty string")
	}
	if _, _, ok := nilSigner.Verify("a.b", "app"); ok {
		t.Fatal("nil signer Verify must fail")
	}

	signer := NewAppAssetTokenSigner()
	tok := signer.Issue("org-1", "demo-app", "v1.2.3")
	if tok == "" {
		t.Fatal("expected non-empty token")
	}
	orgID, ver, ok := signer.Verify(tok, "demo-app")
	if !ok || orgID != "org-1" || ver != "v1.2.3" {
		t.Fatalf("Verify valid token failed: org=%q ver=%q ok=%v", orgID, ver, ok)
	}
	if _, _, ok := signer.Verify(tok, "other-app"); ok {
		t.Fatal("Verify must reject mismatched slug")
	}
	if _, _, ok := signer.Verify(tok+"tamper", "demo-app"); ok {
		t.Fatal("Verify must reject tampered signature")
	}
	if _, _, ok := signer.Verify("not-a-valid-token", "demo-app"); ok {
		t.Fatal("Verify must reject malformed token")
	}

	// 2. HTML asset token injection (with & without existing query, idempotent on re-run)
	htmlIn := []byte(`<script src="./app.js"></script><link href="./styles.css?v=2"><script src="./already.js?__fdbase_asset=keep"></script>`)
	rewritten := string(InjectAssetTokenIntoHTML(htmlIn, "TOK123"))
	if !strings.Contains(rewritten, `./app.js?__fdbase_asset=TOK123`) ||
		!strings.Contains(rewritten, `./styles.css?v=2&__fdbase_asset=TOK123`) ||
		!strings.Contains(rewritten, `./already.js?__fdbase_asset=keep`) {
		t.Fatalf("unexpected rewritten HTML: %s", rewritten)
	}
	if string(InjectAssetTokenIntoHTML(htmlIn, "")) != string(htmlIn) {
		t.Fatal("empty token should leave HTML untouched")
	}

	// 3. isAppHTMLAssetPath
	if !isAppHTMLAssetPath("") || !isAppHTMLAssetPath("index.html") || !isAppHTMLAssetPath("nested/page.HTM") || isAppHTMLAssetPath("bundle.js") {
		t.Fatal("isAppHTMLAssetPath mismatch")
	}

	// 4. normalizeL1ComposerManifestToToneBlocks
	if normalizeL1ComposerManifestToToneBlocks("s", "n", nil, "not-slice") != nil {
		t.Fatal("non-slice blocks must return nil")
	}
	norm := normalizeL1ComposerManifestToToneBlocks("crm-dash", "CRM", map[string]any{"title": "CRM Board"}, []any{
		map[string]any{"type": string(moddevstudio.BlockMetricStrip), "title": "KPI", "subtitle": "today", "props": map[string]any{"dense": true}},
		map[string]any{"type": string(moddevstudio.BlockKanbanBlock), "id": "kb_1"},
	})
	if norm == nil {
		t.Fatal("expected normalized tone blocks map")
	}
	doc, err := moddevstudio.ValidateToneBlocksMap(norm)
	if err != nil || doc.Title != "CRM Board" || len(doc.Blocks) != 2 {
		t.Fatalf("normalized tone blocks failed validation: doc=%+v err=%v", doc, err)
	}

	// 5. sanitizeSQPKGAppSlug
	if got := sanitizeSQPKGAppSlug("", "Sales_Pkg", 1); got != "sales_pkg-app-1" {
		t.Fatalf("sanitizeSQPKGAppSlug empty blockID = %q", got)
	}
	if got := sanitizeSQPKGAppSlug("123_Widget!", "pkg", 2); !strings.HasPrefix(got, "app-2-") {
		t.Fatalf("sanitizeSQPKGAppSlug leading digit = %q", got)
	}
	long := sanitizeSQPKGAppSlug(strings.Repeat("a", 60), "pkg", 3)
	if len(long) > 48 {
		t.Fatalf("sanitizeSQPKGAppSlug exceeded 48 chars: len=%d", len(long))
	}
}

func TestAppSandboxAssetHosting_AuthTokenVersionAndTraversal(t *testing.T) {
	env := newDevStudioTestEnv(t, false)
	owner := &env.tk.Owner

	// Register L2 microapp and build v1.0.0
	resp, raw := env.doJSON(t, owner, http.MethodPost, "/api/v1/apps", map[string]any{
		"slug": "sandbox-demo",
		"name": "Sandbox Demo",
		"kind": moddevstudio.AppKindStaticMicroapp,
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create app: %d %s", resp.StatusCode, raw)
	}
	var app DevAppView
	_ = json.Unmarshal(raw, &app)

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+app.ID+"/build-l2", map[string]any{
		"version":    "v1.0.0",
		"entry_html": `<!doctype html><html><body><script type="module" src="./app.js"></script></body></html>`,
		"script_js":  `console.log("v1");`,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("build-l2 v1: %d %s", resp.StatusCode, raw)
	}

	// 1. Unauthenticated access to /apps/sandbox-demo -> 401
	resp, _ = env.doJSON(t, nil, http.MethodGet, "/apps/sandbox-demo", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /apps/sandbox-demo expected 401, got %d", resp.StatusCode)
	}

	// 2. Authenticated owner fetches HTML -> 200 with injected __fdbase_asset token and strict CSP
	resp, htmlBytes := env.doJSON(t, owner, http.MethodGet, "/apps/sandbox-demo", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("authed /apps/sandbox-demo expected 200, got %d: %s", resp.StatusCode, htmlBytes)
	}
	if !strings.Contains(resp.Header.Get("Content-Type"), "text/html") || resp.Header.Get("X-FDBase-App-Version") != "v1.0.0" {
		t.Fatalf("unexpected headers: %+v", resp.Header)
	}
	m := regexp.MustCompile(`__fdbase_asset=([^"'&\s]+)`).FindSubmatch(htmlBytes)
	if len(m) != 2 {
		t.Fatalf("expected injected __fdbase_asset token in HTML: %s", htmlBytes)
	}
	assetTok := string(m[1])

	// 3. Opaque-origin unauthenticated fetch of subresource using signed asset token -> 200 + CORS header
	resp, jsBytes := env.doJSON(t, nil, http.MethodGet, "/apps/sandbox-demo/app.js?__fdbase_asset="+url.QueryEscape(assetTok), nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tokenized subresource fetch expected 200, got %d: %s", resp.StatusCode, jsBytes)
	}
	if resp.Header.Get("Access-Control-Allow-Origin") != "*" || !strings.Contains(string(jsBytes), "v1") {
		t.Fatalf("unexpected subresource response: headers=%+v body=%s", resp.Header, jsBytes)
	}

	// 4. Asset token cannot be used to fetch HTML entry without session -> 401
	resp, _ = env.doJSON(t, nil, http.MethodGet, "/apps/sandbox-demo/index.html?__fdbase_asset="+url.QueryEscape(assetTok), nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("asset token on HTML expected 401, got %d", resp.StatusCode)
	}

	// 5. Tampered asset token -> 401
	resp, _ = env.doJSON(t, nil, http.MethodGet, "/apps/sandbox-demo/app.js?__fdbase_asset=bad.token", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad asset token expected 401, got %d", resp.StatusCode)
	}

	// 6. Path traversal (%2e%2e) -> 400
	resp, _ = env.doJSON(t, owner, http.MethodGet, "/apps/sandbox-demo/%2e%2e/secret.txt", nil, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("path traversal expected 400, got %d", resp.StatusCode)
	}

	// 7. Build v2.0.0 -> old v1.0.0 asset token rejected with 401 version mismatch
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+app.ID+"/build-l2", map[string]any{
		"version":    "v2.0.0",
		"entry_html": `<html><body>v2</body></html>`,
		"script_js":  `console.log("v2");`,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("build-l2 v2: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, nil, http.MethodGet, "/apps/sandbox-demo/app.js?__fdbase_asset="+url.QueryEscape(assetTok), nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("stale version asset token expected 401, got %d", resp.StatusCode)
	}
}

func TestAppLogs_JSONAndSSEStreaming(t *testing.T) {
	env := newDevStudioTestEnv(t, false)
	owner := &env.tk.Owner

	app, err := env.svc.RegisterApp(context.Background(), moddevstudio.RegisterAppInput{
		OrgID: env.tk.Org.ID,
		Slug:  "log-app",
		Name:  "Log App",
	})
	if err != nil {
		t.Fatalf("RegisterApp: %v", err)
	}
	env.svc.LogHub().Append(app.ID, "info", "build", "line one")
	env.svc.LogHub().Append(app.ID, "info", "build", "line two")

	// 1. JSON mode with limit=1
	resp, raw := env.doJSON(t, owner, http.MethodGet, "/api/v1/apps/"+app.ID+"/logs?limit=1", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET logs JSON expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var histOut struct {
		Items []moddevstudio.DeployLogEntry `json:"items"`
	}
	if err := json.Unmarshal(raw, &histOut); err != nil || len(histOut.Items) != 1 || histOut.Items[0].Message != "line two" {
		t.Fatalf("unexpected JSON logs: %+v err=%v", histOut, err)
	}

	// 2. Non-existent app -> 404
	resp, _ = env.doJSON(t, owner, http.MethodGet, "/api/v1/apps/nonexistent-app/logs", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET nonexistent app logs expected 404, got %d", resp.StatusCode)
	}

	// 3. SSE streaming mode receives history + live appended entry, then exits cleanly on ctx cancel
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	req, err := http.NewRequestWithContext(sseCtx, http.MethodGet, env.server.URL+"/api/v1/apps/"+app.ID+"/logs?stream=1&after_seq=1", nil)
	if err != nil {
		t.Fatalf("new SSE req: %v", err)
	}
	req.AddCookie(owner.Cookie)
	sseResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("SSE connect failed: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK || !strings.Contains(sseResp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("unexpected SSE status/CT: %d %s", sseResp.StatusCode, sseResp.Header.Get("Content-Type"))
	}

	scanner := bufio.NewScanner(sseResp.Body)
	seenLineTwo := false
	seenLineThree := false
	liveSent := false
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, "line two") {
			seenLineTwo = true
			if !liveSent {
				liveSent = true
				env.svc.LogHub().Append(app.ID, "info", "deploy", "line three live")
			}
		}
		if strings.Contains(line, "line three live") {
			seenLineThree = true
			sseCancel()
			break
		}
	}
	if !seenLineTwo || !seenLineThree {
		t.Fatalf("SSE stream missed logs: seenLineTwo=%v seenLineThree=%v", seenLineTwo, seenLineThree)
	}
}

func TestSQPKG_ExportInspectAndImportEndToEnd(t *testing.T) {
	env := newDevStudioTestEnv(t, true)
	ctx := context.Background()
	owner := &env.tk.Owner
	viewer := env.tk.CreateUser(t, "sqpkg_viewer", "sqpkg_viewer@testkernel.local", "ViewerPass!2026", auth.RoleMember)

	srcSpace := env.tk.CreateSpace(t, "src-suite", "Source Suite")
	dstSpace := env.tk.CreateSpace(t, "dst-suite", "Dest Suite")
	env.tk.GrantSpaceAccess(t, srcSpace.Slug, viewer.User.ID, auth.PermRead)
	env.tk.GrantSpaceAccess(t, dstSpace.Slug, viewer.User.ID, auth.PermRead)

	// Seed rich space assets: KB MEMORY.md, Table, Skill, L1 ToneBlocks App, L1 Composer App, and Workflow
	if _, err := env.vfs.EnsureSpaceRootForMount(srcSpace.MountPath, srcSpace.OrgID, srcSpace.ID, srcSpace.Slug, srcSpace.Name, srcSpace.Description); err != nil {
		t.Fatalf("EnsureSpaceRootForMount: %v", err)
	}
	if _, err := env.vfs.WriteFile(ctx, srcSpace.Slug, "MEMORY.md", []byte("# Source Suite Memory\nKey SOPs."), "text/markdown; charset=utf-8", owner.User.ID); err != nil {
		t.Fatalf("WriteFile MEMORY.md: %v", err)
	}
	if _, err := env.tables.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     env.tk.Org.ID,
		SpaceID:   srcSpace.ID,
		SpaceSlug: srcSpace.Slug,
		Slug:      "leads",
		Name:      "Sales Leads",
		CreatedBy: owner.User.ID,
		Fields: []tables.AddFieldInput{
			{FieldKey: "fld_company", Name: "Company", Type: "text"},
		},
	}); err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	if _, err := env.svc.InstallSkill(ctx, moddevstudio.InstallSkillInput{
		OrgID:   env.tk.Org.ID,
		SpaceID: srcSpace.ID,
		Slug:    "lead-scorer",
		Name:    "Lead Scorer",
		Content: "---\nname: Lead Scorer\n---\n# Lead Scorer\nScore leads fairly.",
	}); err != nil {
		t.Fatalf("InstallSkill: %v", err)
	}
	if _, err := env.svc.RegisterApp(ctx, moddevstudio.RegisterAppInput{
		OrgID:   env.tk.Org.ID,
		SpaceID: srcSpace.ID,
		Slug:    "lead-board",
		Name:    "Lead Board",
		Kind:    moddevstudio.AppKindViewApp,
		Manifest: map[string]any{
			"title": "Lead Board",
			"blocks": []any{
				map[string]any{"type": string(moddevstudio.BlockMetricStrip), "title": "Total Leads"},
			},
		},
	}); err != nil {
		t.Fatalf("RegisterApp(L1): %v", err)
	}
	if _, err := env.wf.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
		OrgID:     env.tk.Org.ID,
		SpaceID:   srcSpace.ID,
		SpaceSlug: srcSpace.Slug,
		Name:      "Daily Lead Digest",
		Steps:     []modworkflows.WorkflowStep{{ID: "s1", Type: modworkflows.StepTypeNotify}},
	}); err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	// 1. Export SQPKG from srcSpace -> 200 application/zip
	resp, zipBytes := env.doJSON(t, owner, http.MethodPost, "/api/v1/spaces/"+srcSpace.Slug+"/sqpkg/export", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("export SQPKG expected 200, got %d: %s", resp.StatusCode, zipBytes)
	}
	if resp.Header.Get("Content-Type") != "application/zip" || !strings.Contains(resp.Header.Get("Content-Disposition"), "src-suite.sqpkg.zip") {
		t.Fatalf("unexpected export headers: %+v", resp.Header)
	}

	// 2. Inspect SQPKG against srcSpace detects existing tables, skills, apps, and workflows
	resp, raw := env.doJSON(t, &viewer, http.MethodPost, "/api/v1/spaces/"+srcSpace.Slug+"/sqpkg/inspect", map[string]any{
		"filename":       "src-suite.sqpkg.zip",
		"archive_base64": base64.StdEncoding.EncodeToString(zipBytes),
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("inspect SQPKG expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var inspectOut struct {
		Valid          bool     `json:"valid"`
		Tables         []string `json:"tables"`
		ExistingTables []string `json:"existing_tables"`
		Skills         []string `json:"skills"`
		ExistingSkills []string `json:"existing_skills"`
		Apps           []string `json:"apps"`
		ExistingApps   []string `json:"existing_apps"`
		Workflows      []string `json:"workflows"`
	}
	if err := json.Unmarshal(raw, &inspectOut); err != nil || !inspectOut.Valid ||
		len(inspectOut.ExistingTables) != 1 || len(inspectOut.ExistingSkills) != 1 ||
		len(inspectOut.ExistingApps) != 1 || len(inspectOut.Workflows) != 1 {
		t.Fatalf("unexpected inspect output: %+v err=%v", inspectOut, err)
	}

	// Invalid base64 -> 400
	resp, _ = env.doJSON(t, owner, http.MethodPost, "/api/v1/spaces/"+srcSpace.Slug+"/sqpkg/inspect", map[string]any{
		"archive_base64": "!!!not-base64!!!",
	}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid base64 inspect expected 400, got %d", resp.StatusCode)
	}

	// 3. Viewer (read-only) cannot import into dstSpace -> 403
	resp, _ = env.doJSON(t, &viewer, http.MethodPost, "/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer SQPKG import expected 403, got %d", resp.StatusCode)
	}

	// 4. Owner imports SQPKG via multipart/form-data into dstSpace -> materializes files, dirs, tables, skills
	var mpBuf bytes.Buffer
	mpWriter := multipart.NewWriter(&mpBuf)
	fw, err := mpWriter.CreateFormFile("file", "src-suite.sqpkg.zip")
	if err != nil {
		t.Fatalf("CreateFormFile: %v", err)
	}
	_, _ = fw.Write(zipBytes)
	_ = mpWriter.Close()

	mpReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", &mpBuf)
	mpReq.Header.Set("Content-Type", mpWriter.FormDataContentType())
	mpReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		mpReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	mpResp, err := http.DefaultClient.Do(mpReq)
	if err != nil {
		t.Fatalf("multipart import failed: %v", err)
	}
	mpRaw, _ := io.ReadAll(mpResp.Body)
	_ = mpResp.Body.Close()
	if mpResp.StatusCode != http.StatusOK {
		t.Fatalf("multipart import expected 200, got %d: %s", mpResp.StatusCode, mpRaw)
	}
	var impOut struct {
		Imported            bool     `json:"imported"`
		FilesImported       int      `json:"files_imported"`
		SkeletonDirsCreated int      `json:"skeleton_dirs_created"`
		TablesImported      int      `json:"tables_imported"`
		SkillsImported      int      `json:"skills_imported"`
		Warnings            []string `json:"warnings"`
	}
	if err := json.Unmarshal(mpRaw, &impOut); err != nil || !impOut.Imported ||
		impOut.FilesImported < 2 || impOut.SkeletonDirsCreated != 3 ||
		impOut.TablesImported != 1 || impOut.SkillsImported != 1 {
		t.Fatalf("unexpected import output: %+v raw=%s", impOut, mpRaw)
	}

	// Verify imported table actually exists in PG for dstSpace
	if tbl, err := env.tables.GetTableBySlug(ctx, dstSpace.ID, "leads"); err != nil || tbl.Table.Slug != "leads" {
		t.Fatalf("expected leads table materialized in dstSpace, got tbl=%+v err=%v", tbl, err)
	}

	// 5. Raw body re-import into dstSpace hits duplicate table/app/skill warning paths cleanly
	rawReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", bytes.NewReader(zipBytes))
	rawReq.Header.Set("Content-Type", "application/zip")
	rawReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		rawReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	rawResp, err := http.DefaultClient.Do(rawReq)
	if err != nil {
		t.Fatalf("raw re-import failed: %v", err)
	}
	rawBody, _ := io.ReadAll(rawResp.Body)
	_ = rawResp.Body.Close()
	if rawResp.StatusCode != http.StatusOK || !strings.Contains(string(rawBody), "already exists") {
		t.Fatalf("expected 200 with already-exists warnings on re-import, got %d: %s", rawResp.StatusCode, rawBody)
	}

	// 6. Invalid multipart upload missing 'file' field -> 400
	var badMP bytes.Buffer
	badW := multipart.NewWriter(&badMP)
	_ = badW.WriteField("other", "x")
	_ = badW.Close()
	badReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", &badMP)
	badReq.Header.Set("Content-Type", badW.FormDataContentType())
	badReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		badReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("bad multipart req failed: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing multipart file expected 400, got %d", badResp.StatusCode)
	}
}

func TestSQPKG_WorkflowV2ExportImportAndInvalidGraphRejection(t *testing.T) {
	env := newDevStudioTestEnv(t, true)
	ctx := context.Background()
	owner := &env.tk.Owner

	srcSpace := env.tk.CreateSpace(t, "sqpkg-v2-src", "SQPKG V2 Source")
	dstSpace := env.tk.CreateSpace(t, "sqpkg-v2-dst", "SQPKG V2 Dest")

	// Seed a Workflow v2 (with DAG graph + published_as_tool=true) and a legacy v1 workflow.
	pubTrue := true
	if _, err := env.wf.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
		OrgID:           env.tk.Org.ID,
		SpaceID:         srcSpace.ID,
		SpaceSlug:       srcSpace.Slug,
		Name:            "V2 DAG Approval Flow",
		TriggerType:     modworkflows.TriggerManual,
		SchemaVersion:   2,
		PublishedAsTool: &pubTrue,
		ToolSchema:      json.RawMessage(`{"type":"object","properties":{"id":{"type":"string"}}}`),
		Graph: &modworkflows.WorkflowGraph{
			SchemaVersion: 2,
			Nodes: []modworkflows.WorkflowNode{
				{ID: "trig", Type: modworkflows.NodeTypeTrigger, Name: "Start", Position: modworkflows.NodePosition{X: 40, Y: 100}, Config: json.RawMessage(`{"trigger_type":"manual"}`)},
				{ID: "end", Type: modworkflows.NodeTypeEnd, Name: "End", Position: modworkflows.NodePosition{X: 300, Y: 100}, Config: json.RawMessage(`{"ok":true}`)},
			},
			Edges: []modworkflows.WorkflowEdge{
				{ID: "e1", Source: "trig", SourceHandle: "default", Target: "end", TargetHandle: "default"},
			},
		},
	}); err != nil {
		t.Fatalf("CreateWorkflow(v2): %v", err)
	}
	if _, err := env.wf.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
		OrgID:     env.tk.Org.ID,
		SpaceID:   srcSpace.ID,
		SpaceSlug: srcSpace.Slug,
		Name:      "Legacy V1 Flow",
		Steps:     []modworkflows.WorkflowStep{{ID: "s1", Type: modworkflows.StepTypeNotify}},
	}); err != nil {
		t.Fatalf("CreateWorkflow(v1): %v", err)
	}

	// 1. Export SQPKG containing both v1 and v2 workflows -> 200 OK.
	resp, zipBytes := env.doJSON(t, owner, http.MethodPost, "/api/v1/spaces/"+srcSpace.Slug+"/sqpkg/export", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("export v2 SQPKG expected 200, got %d: %s", resp.StatusCode, zipBytes)
	}

	// 2. Import valid v2 + v1 SQPKG into dstSpace -> 200 OK.
	impReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", bytes.NewReader(zipBytes))
	impReq.Header.Set("Content-Type", "application/zip")
	impReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		impReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	impResp, err := http.DefaultClient.Do(impReq)
	if err != nil {
		t.Fatalf("import valid v2 SQPKG failed: %v", err)
	}
	impBody, _ := io.ReadAll(impResp.Body)
	_ = impResp.Body.Close()
	if impResp.StatusCode != http.StatusOK {
		t.Fatalf("valid v2 SQPKG import expected 200, got %d: %s", impResp.StatusCode, impBody)
	}

	// 3. Import SQPKG containing a cyclic Workflow v2 graph -> 400 Bad Request (rejected by ValidateWorkflowGraph).
	var badCycleBuf bytes.Buffer
	badCyclePkg := moddevstudio.SQPKGPackage{
		Manifest: moddevstudio.SQPKGManifest{
			SchemaVersion: moddevstudio.SQPKGSchemaVersionV1,
			Slug:          "bad-v2-cycle",
			Name:          "Bad V2 Cycle",
			Version:       "1.0.0",
			ExportedAt:    time.Now().UTC(),
		},
		ExtraFiles: map[string]string{
			"workflows/cyclic_v2.json": `{"name":"Cyclic","schema_version":2,"graph":{"schema_version":2,"nodes":[{"id":"a","type":"set"},{"id":"b","type":"set"}],"edges":[{"id":"e1","source":"a","target":"b"},{"id":"e2","source":"b","target":"a"}]}}`,
		},
	}
	if err := env.svc.ExportSQPKG(ctx, badCyclePkg, &badCycleBuf); err != nil {
		t.Fatalf("ExportSQPKG(badCycle): %v", err)
	}
	badReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", bytes.NewReader(badCycleBuf.Bytes()))
	badReq.Header.Set("Content-Type", "application/zip")
	badReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		badReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("import cyclic v2 SQPKG req failed: %v", err)
	}
	badBody, _ := io.ReadAll(badResp.Body)
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("cyclic v2 SQPKG expected 400, got %d: %s", badResp.StatusCode, badBody)
	}

	// 4. Import SQPKG containing an unsupported v2 node type -> 400 Bad Request via bridge ValidateWorkflowGraph.
	var badNodeBuf bytes.Buffer
	badNodePkg := moddevstudio.SQPKGPackage{
		Manifest: moddevstudio.SQPKGManifest{
			SchemaVersion: moddevstudio.SQPKGSchemaVersionV1,
			Slug:          "bad-v2-node",
			Name:          "Bad V2 Node",
			Version:       "1.0.0",
			ExportedAt:    time.Now().UTC(),
		},
		ExtraFiles: map[string]string{
			"workflows/bad_node.json": `{"name":"BadNode","schema_version":2,"graph":{"schema_version":2,"nodes":[{"id":"n1","type":"evil_exec_shell"}],"edges":[]}}`,
		},
	}
	if err := env.svc.ExportSQPKG(ctx, badNodePkg, &badNodeBuf); err != nil {
		t.Fatalf("ExportSQPKG(badNode): %v", err)
	}
	badNodeReq, _ := http.NewRequest(http.MethodPost, env.server.URL+"/api/v1/spaces/"+dstSpace.Slug+"/sqpkg/import", bytes.NewReader(badNodeBuf.Bytes()))
	badNodeReq.Header.Set("Content-Type", "application/zip")
	badNodeReq.AddCookie(owner.Cookie)
	if u, err := url.Parse(env.server.URL); err == nil {
		badNodeReq.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	badNodeResp, err := http.DefaultClient.Do(badNodeReq)
	if err != nil {
		t.Fatalf("import bad node v2 SQPKG req failed: %v", err)
	}
	badNodeBody, _ := io.ReadAll(badNodeResp.Body)
	_ = badNodeResp.Body.Close()
	if badNodeResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid node type v2 SQPKG expected 400, got %d: %s", badNodeResp.StatusCode, badNodeBody)
	}

	// 5. Fallback validator (nil bridge) still rejects cyclic v2 graphs while allowing legacy v1 workflows.
	if err := validateSQPKGWorkflowFiles(nil, map[string]string{
		"workflows/legacy_v1.json": `{"name":"Legacy","trigger_type":"manual","steps":[{"id":"s1","type":"notify"}]}`,
	}); err != nil {
		t.Fatalf("legacy v1 workflow should pass nil-bridge validation, got %v", err)
	}
	if err := validateSQPKGWorkflowFiles(nil, map[string]string{
		"workflows/cyclic.json": `{"schema_version":2,"graph":{"nodes":[{"id":"a","type":"set"},{"id":"b","type":"set"}],"edges":[{"source":"a","target":"b"},{"source":"b","target":"a"}]}}`,
	}); err == nil {
		t.Fatal("expected nil-bridge fallback validator to reject cyclic v2 graph")
	}
}
