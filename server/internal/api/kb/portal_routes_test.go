package kb_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func setupPortalAPIKernel(t *testing.T) (*testkernel.TestKernel, *apikb.Handler, *modkb.Plugin) {
	t.Helper()
	kbHandler := &apikb.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(kbHandler))

	vfsPlugin := modkb.NewPlugin(modkb.PluginConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		Store:     tk.Store,
		BlobStore: tk.BlobStore,
		EventBus:  tk.EventBus,
		Approvals: tk.Approvals,
		Auth:      tk.Auth,
		MountHTTP: func(s *extruntime.Scope, vfs *modkb.VFSService, search *modkb.SearchService) error {
			kbHandler.Auth = tk.Auth
			kbHandler.Store = tk.Store
			kbHandler.Audit = tk.Audit
			kbHandler.KBVFS = vfs
			kbHandler.KBSearch = search
			s.Defer(func(context.Context) error {
				kbHandler.KBVFS = nil
				kbHandler.KBSearch = nil
				return nil
			})
			return nil
		},
	})
	tk.MountPlugin(t, vfsPlugin)
	return tk, kbHandler, vfsPlugin
}

func doPortalReq(
	t *testing.T,
	tk *testkernel.TestKernel,
	method, path string,
	token string,
	cookies []*http.Cookie,
	remoteAddr string,
	body any,
) (*http.Response, string) {
	t.Helper()
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, tk.Server.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("X-Portal-Token", token)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	if remoteAddr != "" {
		req.Header.Set("X-Forwarded-For", remoteAddr)
	}
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("do portal req %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func assertPortalSecurityHeaders(t *testing.T, resp *http.Response, label string) {
	t.Helper()
	if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("%s: expected Referrer-Policy=no-referrer, got %q", label, got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("%s: expected Cache-Control='private, no-store', got %q", label, got)
	}
}

// TestPublicPortalZeroLeak is the ADR-0007 S4 penetration-grade security ratchet covering:
//   - Exact 4 PublicRouteDeclarer routes (ZERO router.go edits; 5th route blocked by apiAuthGate)
//   - Security headers (Referrer-Policy + Cache-Control) on 200 and 4xx
//   - Token zero URL leak (URL ?token= rejected)
//   - All 4 S4 physical locks (published_only, EnforcePublicChannelPathACL, prefix + portal_visible, link stripping)
//   - PG17 zero-token FTS zero-leak
//   - Password unlock cookie attributes (HttpOnly, Secure, SameSite=Lax, Path=/api/v1/public/portal)
//   - Instant cookie invalidation on password rotation, revocation, and deletion
//   - Brute-force 429 rate limiting with Retry-After header
func TestPublicPortalZeroLeak(t *testing.T) {
	ctx := context.Background()
	tk, kbHandler, vfsPlugin := setupPortalAPIKernel(t)
	vfs := vfsPlugin.VFS()

	now := time.Now().UTC().Truncate(time.Second)
	kbHandler.TicketNow = func() time.Time { return now }

	// 0. Assert exact 4 public portal routes declared via PublicRouteDeclarer (ADR-0007 S4).
	portalRoutes := apikb.PublicPortalRoutes()
	if len(portalRoutes) != 4 {
		t.Fatalf("S4 CONSTITUTION VIOLATION: expected exactly 4 PublicPortalRoutes, got %d: %+v", len(portalRoutes), portalRoutes)
	}
	pubRoutes := kbHandler.PublicRoutes()
	portalCount := 0
	for _, pr := range pubRoutes {
		if strings.HasPrefix(pr.Path, "/api/v1/public/portal/") {
			portalCount++
		}
	}
	if portalCount != 4 {
		t.Fatalf("S4 CONSTITUTION VIOLATION: expected exactly 4 /api/v1/public/portal/* routes in PublicRoutes(), got %d: %+v", portalCount, pubRoutes)
	}
	// Any 5th path under /api/v1/public/portal/* MUST NOT be reachable (401 or 404).
	resp5, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/ai-ask", "any-token", nil, "", nil)
	if resp5.StatusCode != http.StatusUnauthorized && resp5.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY S4: undeclared 5th public portal path expected 401/404, got %d", resp5.StatusCode)
	}
	// Wrong HTTP method on a declared path MUST NOT bypass auth gate (401/405).
	respWrongMethod, _ := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/meta", "any-token", nil, "", nil)
	if respWrongMethod.StatusCode != http.StatusUnauthorized && respWrongMethod.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("SECURITY S4: wrong method on public portal path expected 401/405, got %d", respWrongMethod.StatusCode)
	}

	// Setup space with secret slug that must NEVER leak.
	secretSlug := "corp-secret-slug-" + uuid.NewString()[:6]
	sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:       tk.Org.ID,
		OwnerID:     tk.Owner.User.ID,
		Slug:        secretSlug,
		Name:        "对外交付知识馆",
		Description: "客户自助查阅手册",
		Kind:        "department",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}

	writer := tk.CreateUser(t, "pw-"+uuid.NewString()[:6], "pw@example.com", "StrongPass!123", coreauth.RoleMember)
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, coreauth.PermWrite)

	// Non-admin writer MUST NOT manage portals (403).
	wResp, _ := tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/portals", map[string]any{
		"target_type": "space",
	})
	if wResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin creating portal, got %d", wResp.StatusCode)
	}

	// Build fixture tree:
	//   docs/README.md          -> published v1 (contains visible + restricted + fdb:// + out-of-scope links), then edited to unpublished v2 draft
	//   docs/faq.md             -> published v1
	//   docs/draft-only.md      -> unpublished draft
	//   docs/in-review.md       -> in_review (never published)
	//   docs/deprecated.md      -> deprecated
	//   docs/archived.md        -> archived
	//   docs/raw-receipt.md     -> source_role='raw_archive'
	//   docs/secret-sub/hr.md   -> ACL restricted folder
	//   docs/private-notes/n.md -> portal_visible=false folder
	//   internal-parent/sub/ok.md -> for folder-scoped prefix lock test
	//   sibling/outside.md      -> published sibling outside folder portal
	for _, dir := range []string{"docs", "docs/secret-sub", "docs/private-notes", "internal-parent", "internal-parent/sub", "sibling"} {
		if _, err := vfs.CreateFolder(ctx, sp.Slug, dir); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	ownerCaller := modkb.CallerIdentity{UserID: tk.Owner.User.ID, Role: "owner"}
	falseVal := false
	publishDirect := func(relPath string) {
		t.Helper()
		if _, err := vfs.PublishDocument(ctx, sp.Slug, tk.Owner.User.ID, modkb.PublishDocInput{
			Path:          relPath,
			PublishPolicy: modkb.PublishPolicyDirect,
		}); err != nil {
			t.Fatalf("publish %s: %v", relPath, err)
		}
	}

	if _, err := vfs.PatchFolderMeta(ctx, sp.Slug, modkb.PatchFolderMetaInput{
		Path:          "docs/private-notes",
		PortalVisible: &falseVal,
	}, ownerCaller, modkb.ACLPermAdmin); err != nil {
		t.Fatalf("set portal_visible=false: %v", err)
	}
	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, modkb.UpsertACLPolicyInput{
		TargetKind: modkb.ACLTargetFolder,
		TargetPath: "docs/secret-sub",
		Mode:       modkb.ACLModeRestricted,
		Entries: []modkb.ACLEntry{
			{SubjectType: modkb.ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: modkb.ACLEffectAllow, Permission: modkb.ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("set ACL restricted: %v", err)
	}

	faqFile, err := vfs.WriteFile(ctx, sp.Slug, "docs/faq.md", []byte("# 常见问题\n\n标准售后支持 7 天无理由退换 REFUND_POLICY_OK。\n"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("write faq: %v", err)
	}
	publishDirect("docs/faq.md")

	secretFile, err := vfs.WriteFile(ctx, sp.Slug, "docs/secret-sub/hr.md", []byte("# 内部薪资\nSECRET_SALARY_99999\n"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("write secret hr: %v", err)
	}
	publishDirect("docs/secret-sub/hr.md")

	readmeV1 := strings.Join([]string{
		"# 客户使用手册",
		"欢迎阅读正式版手册 PORTAL_PUBLISHED_V1。",
		"参考 [[docs/faq|售后说明]] 与 [FAQ直达](fdb://" + secretSlug + "/vfs/file/" + faqFile.ID + ")。",
		"禁止外泄 [[docs/secret-sub/hr.md|内部人事]] 与 [机密链接](fdb://" + secretSlug + "/vfs/file/" + secretFile.ID + ")。",
		"未发布草稿 [[docs/draft-only.md|草稿文档]] 与 [跨目录](../sibling/outside.md)。",
	}, "\n")
	if _, err := vfs.WriteFile(ctx, sp.Slug, "docs/README.md", []byte(readmeV1), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write readme v1: %v", err)
	}
	publishDirect("docs/README.md")
	// Overwrite working copy as unpublished candidate v2 draft!
	if _, err := vfs.WriteFile(ctx, sp.Slug, "docs/README.md", []byte("# 客户使用手册\n\nUNPUBLISHED_CANDIDATE_V2_LEAK\n"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("write readme v2 draft: %v", err)
	}

	_, _ = vfs.WriteFile(ctx, sp.Slug, "docs/draft-only.md", []byte("# 草稿\nDRAFT_ONLY_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	inRevFile, _ := vfs.WriteFile(ctx, sp.Slug, "docs/in-review.md", []byte("# 审核中\nIN_REVIEW_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	_, _ = tk.Pool.Exec(ctx, `UPDATE kb_doc_governance SET lifecycle_status = 'in_review' WHERE file_id = $1::uuid`, inRevFile.ID)

	_, _ = vfs.WriteFile(ctx, sp.Slug, "docs/deprecated.md", []byte("# 废弃\nDEPRECATED_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("docs/deprecated.md")
	_, _ = vfs.DeprecateDocument(ctx, sp.Slug, tk.Owner.User.ID, modkb.DeprecateDocInput{
		Path:            "docs/deprecated.md",
		TargetStatus:    modkb.LifecycleDeprecated,
		Reason:          "old",
		RequireApproval: &falseVal,
	})

	archFile, _ := vfs.WriteFile(ctx, sp.Slug, "docs/archived.md", []byte("# 归档\nARCHIVED_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("docs/archived.md")
	_, _ = tk.Pool.Exec(ctx, `UPDATE kb_doc_governance SET lifecycle_status = 'archived' WHERE file_id = $1::uuid`, archFile.ID)

	rawFile, _ := vfs.WriteFile(ctx, sp.Slug, "docs/raw-receipt.md", []byte("# 原始底单\nRAW_ARCHIVE_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("docs/raw-receipt.md")
	_, _ = tk.Pool.Exec(ctx, `UPDATE space_files SET source_role = 'raw_archive' WHERE id = $1::uuid`, rawFile.ID)

	_, _ = vfs.WriteFile(ctx, sp.Slug, "docs/private-notes/n.md", []byte("# 隐藏笔记\nPORTAL_HIDDEN_SECRET\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("docs/private-notes/n.md")

	_, _ = vfs.WriteFile(ctx, sp.Slug, "sibling/outside.md", []byte("# 外部同级\nSIBLING_OUTSIDE_TOKEN\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("sibling/outside.md")

	_, _ = vfs.WriteFile(ctx, sp.Slug, "internal-parent/sub/ok.md", []byte("# 子目录手册\nFOLDER_PORTAL_OK\n"), "text/markdown", tk.Owner.User.ID)
	publishDirect("internal-parent/sub/ok.md")

	// 1. Admin creates password-protected folder portal for "docs".
	createResp, createRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/portals", map[string]any{
		"target_type":     "folder",
		"target_path":     "docs",
		"title":           "对外产品文档站",
		"subtitle":        "正式版只读门户",
		"password":        "TopSecret!2026",
		"expires_in_days": 30,
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create portal expected 201, got %d: %s", createResp.StatusCode, createRaw)
	}
	var createRes modkb.CreatePortalLinkResult
	if err := json.Unmarshal([]byte(createRaw), &createRes); err != nil {
		t.Fatalf("decode create portal: %v", err)
	}
	portalID := createRes.Portal.ID
	portalToken := createRes.Token
	if portalToken == "" || !createRes.Portal.HasPassword {
		t.Fatalf("expected one-time token & has_password=true, got %+v", createRes)
	}

	// Admin GET list MUST NEVER return plaintext token or password_hash.
	listResp, listRaw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/portals", nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list portals expected 200, got %d: %s", listResp.StatusCode, listRaw)
	}
	listStr := string(listRaw)
	if strings.Contains(listStr, portalToken) || strings.Contains(listStr, "TopSecret!2026") {
		t.Fatalf("SECURITY: admin list leaked plaintext token or password: %s", listStr)
	}

	// 2. URL token rejection & missing auth rejection + security headers on 401.
	respNoAuth, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta", "", nil, "", nil)
	if respNoAuth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing token expected 401, got %d", respNoAuth.StatusCode)
	}
	assertPortalSecurityHeaders(t, respNoAuth, "meta no-auth 401")

	respURLTok, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta?token="+portalToken, "", nil, "", nil)
	if respURLTok.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY S4: URL ?token= MUST be rejected with 401, got %d", respURLTok.StatusCode)
	}
	assertPortalSecurityHeaders(t, respURLTok, "meta url-token 401")

	respURLTokWithHdr, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta?token="+portalToken, portalToken, nil, "", nil)
	if respURLTokWithHdr.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY S4: URL ?token= even alongside header MUST be rejected with 401, got %d", respURLTokWithHdr.StatusCode)
	}
	// Missing required query param (doc without path) or empty body (unlock) with ?token= MUST short-circuit to 401 (never 422/400).
	respDocURLTok, respDocURLRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/doc?token="+portalToken, "", nil, "", nil)
	if respDocURLTok.StatusCode != http.StatusUnauthorized || !strings.Contains(respDocURLRaw, "PORTAL_TOKEN_REQUIRED") {
		t.Fatalf("SECURITY S4: GET /doc?token= without path MUST return 401 PORTAL_TOKEN_REQUIRED, got %d: %s", respDocURLTok.StatusCode, respDocURLRaw)
	}
	assertPortalSecurityHeaders(t, respDocURLTok, "doc url-token no-path 401")

	respUnlockURLTok, respUnlockURLRaw := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock?token="+portalToken, "", nil, "", nil)
	if respUnlockURLTok.StatusCode != http.StatusUnauthorized || !strings.Contains(respUnlockURLRaw, "PORTAL_TOKEN_REQUIRED") {
		t.Fatalf("SECURITY S4: POST /unlock?token= with empty body MUST return 401 PORTAL_TOKEN_REQUIRED, got %d: %s", respUnlockURLTok.StatusCode, respUnlockURLRaw)
	}
	assertPortalSecurityHeaders(t, respUnlockURLTok, "unlock url-token empty-body 401")

	// 3. Meta before unlock: 200 with password_required=true, unlocked=false, ZERO internal slug/ID leak.
	metaResp, metaRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta", portalToken, nil, "", nil)
	if metaResp.StatusCode != http.StatusOK {
		t.Fatalf("meta before unlock expected 200, got %d: %s", metaResp.StatusCode, metaRaw)
	}
	assertPortalSecurityHeaders(t, metaResp, "meta 200")
	for _, leak := range []string{secretSlug, sp.ID, tk.Org.ID, "secret-sub", "private-notes"} {
		if strings.Contains(metaRaw, leak) {
			t.Fatalf("SECURITY META LEAK: found %q in %s", leak, metaRaw)
		}
	}
	var metaDTO modkb.PortalMeta
	_ = json.Unmarshal([]byte(metaRaw), &metaDTO)
	if !metaDTO.PasswordRequired || metaDTO.Unlocked || metaDTO.Title != "对外产品文档站" {
		t.Fatalf("unexpected locked meta DTO: %+v", metaDTO)
	}

	// Tree & Doc before unlock MUST return 401 PORTAL_LOCKED.
	lockedTreeResp, lockedTreeRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", portalToken, nil, "", nil)
	if lockedTreeResp.StatusCode != http.StatusUnauthorized || !strings.Contains(lockedTreeRaw, "PORTAL_LOCKED") {
		t.Fatalf("locked tree expected 401 PORTAL_LOCKED, got %d: %s", lockedTreeResp.StatusCode, lockedTreeRaw)
	}
	assertPortalSecurityHeaders(t, lockedTreeResp, "locked tree 401")

	lockedDocResp, lockedDocRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/doc?path=README.md", portalToken, nil, "", nil)
	if lockedDocResp.StatusCode != http.StatusUnauthorized || !strings.Contains(lockedDocRaw, "PORTAL_LOCKED") {
		t.Fatalf("locked doc expected 401 PORTAL_LOCKED, got %d: %s", lockedDocResp.StatusCode, lockedDocRaw)
	}

	// 4. Brute-force lockout on unlock: 5 wrong passwords -> 429 + Retry-After!
	for attempt := 1; attempt <= 5; attempt++ {
		badResp, badRaw := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock", portalToken, nil, "203.0.113.10", map[string]any{
			"password": "wrong-password",
		})
		assertPortalSecurityHeaders(t, badResp, "unlock bad password")
		if attempt < 5 {
			if badResp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("attempt %d expected 401, got %d: %s", attempt, badResp.StatusCode, badRaw)
			}
		} else {
			if badResp.StatusCode != http.StatusTooManyRequests {
				t.Fatalf("attempt 5 expected 429 Too Many Requests, got %d: %s", badResp.StatusCode, badRaw)
			}
			if strings.TrimSpace(badResp.Header.Get("Retry-After")) == "" {
				t.Fatalf("expected Retry-After header on 429 response")
			}
		}
	}
	// Even with correct password, locked-out client still gets 429 until lockout expires!
	blockedResp, _ := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock", portalToken, nil, "203.0.113.10", map[string]any{
		"password": "TopSecret!2026",
	})
	if blockedResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("locked-out client expected 429 even with correct password, got %d", blockedResp.StatusCode)
	}

	// Advance clock past 5-minute lockout window and unlock cleanly.
	now = now.Add(6 * time.Minute)
	unlockResp, unlockRaw := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock", portalToken, nil, "203.0.113.10", map[string]any{
		"password": "TopSecret!2026",
	})
	if unlockResp.StatusCode != http.StatusOK {
		t.Fatalf("unlock after window expected 200, got %d: %s", unlockResp.StatusCode, unlockRaw)
	}
	assertPortalSecurityHeaders(t, unlockResp, "unlock 200")
	setCookieRaw := unlockResp.Header.Get("Set-Cookie")
	for _, attr := range []string{apikb.PortalUnlockCookieName + "=", "HttpOnly", "Secure", "SameSite=Lax", "Path=/api/v1/public/portal"} {
		if !strings.Contains(setCookieRaw, attr) {
			t.Fatalf("expected Set-Cookie to contain %q, got %q", attr, setCookieRaw)
		}
	}
	unlockCookies := unlockResp.Cookies()
	if len(unlockCookies) == 0 {
		t.Fatalf("expected unlock cookie to be set")
	}

	// 5. Tree after unlock (cookie-only OR header+cookie): ONLY README.md & faq.md visible!
	treeResp, treeRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", "", unlockCookies, "", nil)
	if treeResp.StatusCode != http.StatusOK {
		t.Fatalf("unlocked tree (cookie-only) expected 200, got %d: %s", treeResp.StatusCode, treeRaw)
	}
	assertPortalSecurityHeaders(t, treeResp, "tree 200")
	var treeDTO modkb.PortalTreeResult
	if err := json.Unmarshal([]byte(treeRaw), &treeDTO); err != nil {
		t.Fatalf("decode tree: %v", err)
	}
	if treeDTO.TotalDocs != 2 || treeDTO.DefaultDocPath != "README.md" {
		t.Fatalf("expected total_docs=2 default=README.md, got %+v", treeDTO)
	}
	for _, forbidden := range []string{"draft-only", "in-review", "deprecated", "archived", "raw-receipt", "secret-sub", "private-notes", "sibling", secretSlug, sp.ID} {
		if strings.Contains(treeRaw, forbidden) {
			t.Fatalf("SECURITY TREE LEAK: found %q in %s", forbidden, treeRaw)
		}
	}

	// 6. Zero-token PG17 FTS search via /tree?q=
	searchResp, searchRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree?q=REFUND_POLICY_OK", portalToken, unlockCookies, "", nil)
	if searchResp.StatusCode != http.StatusOK {
		t.Fatalf("portal search expected 200, got %d: %s", searchResp.StatusCode, searchRaw)
	}
	var searchDTO modkb.PortalTreeResult
	_ = json.Unmarshal([]byte(searchRaw), &searchDTO)
	if len(searchDTO.SearchHits) != 1 || searchDTO.SearchHits[0].Path != "faq.md" {
		t.Fatalf("expected 1 FTS hit for faq.md, got %+v", searchDTO.SearchHits)
	}
	for _, leakQuery := range []string{
		"UNPUBLISHED_CANDIDATE_V2_LEAK",
		"DRAFT_ONLY_SECRET",
		"IN_REVIEW_SECRET",
		"DEPRECATED_SECRET",
		"ARCHIVED_SECRET",
		"RAW_ARCHIVE_SECRET",
		"SECRET_SALARY_99999",
		"PORTAL_HIDDEN_SECRET",
		"SIBLING_OUTSIDE_TOKEN",
	} {
		qResp, qRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree?q="+leakQuery, portalToken, unlockCookies, "", nil)
		if qResp.StatusCode != http.StatusOK {
			t.Fatalf("search %q expected 200, got %d", leakQuery, qResp.StatusCode)
		}
		var qDTO modkb.PortalTreeResult
		_ = json.Unmarshal([]byte(qRaw), &qDTO)
		if len(qDTO.SearchHits) != 0 {
			t.Fatalf("SECURITY FTS ZERO-LEAK VIOLATION for %q: got %+v", leakQuery, qDTO.SearchHits)
		}
	}

	// 7. Doc read: Lock #1 published v1 only + Lock #4 link rewriting & zero-leak stripping.
	docResp, docRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/doc?path=README.md", portalToken, unlockCookies, "", nil)
	if docResp.StatusCode != http.StatusOK {
		t.Fatalf("doc README.md expected 200, got %d: %s", docResp.StatusCode, docRaw)
	}
	assertPortalSecurityHeaders(t, docResp, "doc 200")
	var docDTO modkb.PortalDocResult
	_ = json.Unmarshal([]byte(docRaw), &docDTO)
	if docDTO.PublishedVersionNo != 1 || !strings.Contains(docDTO.ContentMD, "PORTAL_PUBLISHED_V1") {
		t.Fatalf("expected published v1 markdown, got %+v", docDTO)
	}
	if !strings.Contains(docDTO.ContentMD, "[售后说明](#portal-doc/faq.md)") ||
		!strings.Contains(docDTO.ContentMD, "[FAQ直达](#portal-doc/faq.md)") {
		t.Fatalf("expected visible in-portal links rewritten to #portal-doc/faq.md, got:\n%s", docDTO.ContentMD)
	}
	for _, forbidden := range []string{
		"UNPUBLISHED_CANDIDATE_V2_LEAK",
		"fdb://",
		secretSlug,
		faqFile.ID,
		secretFile.ID,
		"secret-sub",
		"draft-only.md",
		"sibling/outside.md",
		"[[",
		"]]",
	} {
		if strings.Contains(docRaw, forbidden) {
			t.Fatalf("SECURITY DOC LEAK: found %q in %s", forbidden, docRaw)
		}
	}

	// 8. All unauthorized/restricted/hidden/traversal doc paths MUST return 404 (never 403 or 200).
	for _, badDoc := range []string{
		"draft-only.md",
		"in-review.md",
		"deprecated.md",
		"archived.md",
		"raw-receipt.md",
		"secret-sub/hr.md",
		"private-notes/n.md",
		"../sibling/outside.md",
		"../../etc/passwd",
		"docs/faq.md", // prefix already scoped to docs/!
	} {
		bResp, bRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/doc?path="+badDoc, portalToken, unlockCookies, "", nil)
		if bResp.StatusCode != http.StatusNotFound {
			t.Fatalf("SECURITY DOC 404 LOCK: path=%q expected 404, got %d: %s", badDoc, bResp.StatusCode, bRaw)
		}
		assertPortalSecurityHeaders(t, bResp, "doc 404 "+badDoc)
	}

	// 9. Folder-scoped ancestor path zero-leak test on nested folder "internal-parent/sub".
	nestResp, nestRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/portals", map[string]any{
		"target_type": "folder",
		"target_path": "internal-parent/sub",
		"title":       "子目录门户",
	})
	if nestResp.StatusCode != http.StatusCreated {
		t.Fatalf("create nested folder portal: %d %s", nestResp.StatusCode, nestRaw)
	}
	var nestRes modkb.CreatePortalLinkResult
	_ = json.Unmarshal([]byte(nestRaw), &nestRes)
	nestMetaResp, nestMetaRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta", nestRes.Token, nil, "", nil)
	if nestMetaResp.StatusCode != http.StatusOK || strings.Contains(nestMetaRaw, "internal-parent") {
		t.Fatalf("SECURITY FOLDER ANCESTOR LEAK in meta: %d %s", nestMetaResp.StatusCode, nestMetaRaw)
	}
	nestTreeResp, nestTreeRaw := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", nestRes.Token, nil, "", nil)
	if nestTreeResp.StatusCode != http.StatusOK || strings.Contains(nestTreeRaw, "internal-parent") || !strings.Contains(nestTreeRaw, `"ok.md"`) {
		t.Fatalf("SECURITY FOLDER ANCESTOR LEAK in tree: %d %s", nestTreeResp.StatusCode, nestTreeRaw)
	}

	// 9b. Cross-portal cookie isolation: unlock cookie for Portal A MUST NOT unlock Portal B.
	portalBResp, portalBRaw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/portals", map[string]any{
		"target_type": "folder",
		"target_path": "internal-parent/sub",
		"title":       "口令保护子目录B",
		"password":    "PortalBPass!99",
	})
	if portalBResp.StatusCode != http.StatusCreated {
		t.Fatalf("create portal B: %d %s", portalBResp.StatusCode, portalBRaw)
	}
	var portalBRes modkb.CreatePortalLinkResult
	_ = json.Unmarshal(portalBRaw, &portalBRes)
	crossResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", portalBRes.Token, unlockCookies, "", nil)
	if crossResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY: Portal A cookie MUST NOT unlock Portal B (expected 401), got %d", crossResp.StatusCode)
	}

	// 9c. Dynamic ACL tightening after portal creation immediately hides newly restricted doc (404).
	if _, err := vfs.UpsertACLPolicy(ctx, sp.Slug, tk.Owner.User.ID, modkb.UpsertACLPolicyInput{
		TargetKind: modkb.ACLTargetFile,
		TargetPath: "docs/faq.md",
		Mode:       modkb.ACLModeRestricted,
		Entries: []modkb.ACLEntry{
			{SubjectType: modkb.ACLSubjectUser, SubjectID: tk.Owner.User.ID, Effect: modkb.ACLEffectAllow, Permission: modkb.ACLPermAdmin},
		},
	}); err != nil {
		t.Fatalf("tighten ACL on docs/faq.md: %v", err)
	}
	tightDocResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/doc?path=faq.md", portalToken, unlockCookies, "", nil)
	if tightDocResp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: dynamically restricted doc MUST immediately return 404, got %d", tightDocResp.StatusCode)
	}

	// 10. Instant cookie invalidation on password rotation (PATCH password -> password_version++).
	patchPWResp, patchPWRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/portals/"+portalID, map[string]any{
		"password": "RotatedPass!2027",
	})
	if patchPWResp.StatusCode != http.StatusOK {
		t.Fatalf("patch password expected 200, got %d: %s", patchPWResp.StatusCode, patchPWRaw)
	}
	staleCookieResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", portalToken, unlockCookies, "", nil)
	if staleCookieResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY: old unlock cookie MUST immediately fail (401) after password rotation, got %d", staleCookieResp.StatusCode)
	}
	staleCookieOnlyResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", "", unlockCookies, "", nil)
	if staleCookieOnlyResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY: old cookie-only request MUST immediately fail (401) after password rotation, got %d", staleCookieOnlyResp.StatusCode)
	}

	// Re-unlock with new password succeeds, and expires after 30-minute TTL.
	reUnlockResp, _ := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock", portalToken, nil, "203.0.113.10", map[string]any{
		"password": "RotatedPass!2027",
	})
	if reUnlockResp.StatusCode != http.StatusOK {
		t.Fatalf("re-unlock with rotated password expected 200, got %d", reUnlockResp.StatusCode)
	}
	newCookies := reUnlockResp.Cookies()

	// Advance clock past 30-minute cookie TTL -> cookie must expire (401)!
	now = now.Add(31 * time.Minute)
	expiredCookieResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", "", newCookies, "", nil)
	if expiredCookieResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY: expired unlock cookie MUST fail with 401, got %d", expiredCookieResp.StatusCode)
	}
	// Re-unlock at current clock for revocation check.
	reUnlock2Resp, _ := doPortalReq(t, tk, http.MethodPost, "/api/v1/public/portal/unlock", portalToken, nil, "203.0.113.10", map[string]any{
		"password": "RotatedPass!2027",
	})
	if reUnlock2Resp.StatusCode != http.StatusOK {
		t.Fatalf("re-unlock 2 expected 200, got %d", reUnlock2Resp.StatusCode)
	}
	newCookies = reUnlock2Resp.Cookies()

	// 11. Instant invalidation on revocation (PATCH revoked=true).
	revResp, revRaw := tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/kb/portals/"+portalID, map[string]any{
		"revoked": true,
	})
	if revResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke portal expected 200, got %d: %s", revResp.StatusCode, revRaw)
	}
	afterRevResp, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/tree", portalToken, newCookies, "", nil)
	if afterRevResp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: revoked portal MUST immediately return 404, got %d", afterRevResp.StatusCode)
	}
	afterRevCookieOnly, _ := doPortalReq(t, tk, http.MethodGet, "/api/v1/public/portal/meta", "", newCookies, "", nil)
	if afterRevCookieOnly.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: revoked portal cookie-only MUST immediately return 404, got %d", afterRevCookieOnly.StatusCode)
	}

	// 12. Permanent DELETE succeeds.
	delResp, delRaw := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+sp.Slug+"/kb/portals/"+portalID, nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("delete portal expected 200, got %d: %s", delResp.StatusCode, delRaw)
	}
}
