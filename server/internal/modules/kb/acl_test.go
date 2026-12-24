package kb_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestACL_FineGrainedIntersection_TreePruning_AntiIDOR_AndPrincipalsProjection(t *testing.T) {
	ctx := context.Background()
	tk, vfsPlugin, _ := mountGovernanceTestKernel(t, nil)
	getEvents := subscribeEvents(t, tk.EventBus, kb.EventKBDocACLChanged)

	// 1. Seed two departments (Dept A & Dept B) + a second org for cross-tenant IDOR testing.
	var deptAID, deptBID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Dept-A-Finance') RETURNING id::text
	`, tk.Org.ID).Scan(&deptAID); err != nil {
		t.Fatalf("insert Dept A: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO departments (org_id, name) VALUES ($1::uuid, 'Dept-B-Marketing') RETURNING id::text
	`, tk.Org.ID).Scan(&deptBID); err != nil {
		t.Fatalf("insert Dept B: %v", err)
	}

	userA := tk.CreateUser(t, "user-a-"+uuid.NewString()[:6], "usera@example.com", "StrongPass!123", coreauth.RoleMember)
	userADenied := tk.CreateUser(t, "user-a-deny-"+uuid.NewString()[:6], "userad@example.com", "StrongPass!123", coreauth.RoleMember)
	userB := tk.CreateUser(t, "user-b-"+uuid.NewString()[:6], "userb@example.com", "StrongPass!123", coreauth.RoleMember)
	outsider := tk.CreateUser(t, "outsider-"+uuid.NewString()[:6], "outsider@example.com", "StrongPass!123", coreauth.RoleMember)

	// Assign departments in DB and invalidate auth cache via PATCH /api/v1/users or SQL + re-login.
	for _, assign := range []struct {
		uid, did string
	}{
		{userA.User.ID, deptAID},
		{userADenied.User.ID, deptAID},
		{userB.User.ID, deptBID},
	} {
		if _, err := tk.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, assign.uid, assign.did); err != nil {
			t.Fatalf("assign dept %s -> %s: %v", assign.uid, assign.did, err)
		}
	}

	// Create a cross-tenant organization & user to verify cross-tenant IDOR rejection.
	var otherOrgID, otherUserID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name) VALUES ($1, 'Other Corp') RETURNING id::text
	`, "other-org-"+uuid.NewString()[:6]).Scan(&otherOrgID); err != nil {
		t.Fatalf("insert other org: %v", err)
	}
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, display_name, password_hash, role, status)
		VALUES ($1::uuid, $2, 'Cross Tenant User', 'x', 'member', 'active')
		RETURNING id::text
	`, otherOrgID, "xtenant-"+uuid.NewString()[:6]).Scan(&otherUserID); err != nil {
		t.Fatalf("insert cross-tenant user: %v", err)
	}

	// Create space and grant BOTH Dept A and Dept B read access at L1 space_grants.
	// Note: outsider has ZERO L1 space_grants!
	sp := tk.CreateSpace(t, "acl-corp-"+uuid.NewString()[:6], "Corporate ACL Space")
	for _, deptID := range []string{deptAID, deptBID} {
		if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, coreauth.UpsertSpaceGrantInput{
			SpaceID:     sp.ID,
			SubjectType: coreauth.SubjectDepartment,
			SubjectID:   deptID,
			Permission:  coreauth.PermRead,
		}); err != nil {
			t.Fatalf("UpsertSpaceGrant dept %s: %v", deptID, err)
		}
	}

	// Create public and finance folders/files as Owner.
	for _, f := range []struct{ p, c string }{
		{"public/welcome.md", "# Welcome\nCompany-wide handbook.\n"},
		{"finance/payroll.md", "# Payroll\nConfidential executive compensation.\n"},
		{"finance/2026/bonus.md", "# Bonus 2026\nConfidential bonus sheet.\n"},
	} {
		resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
			"path":    f.p,
			"content": f.c,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PUT %s expected 200, got %d: %s", f.p, resp.StatusCode, raw)
		}
	}

	// Verify default inherit projection: allowed_principals == ['space:<space_id>'].
	govBefore, err := vfsPlugin.VFS().GetFileGovernance(ctx, sp.Slug, "finance/payroll.md")
	if err != nil {
		t.Fatalf("GetFileGovernance before ACL: %v", err)
	}
	if !slices.Equal(govBefore.AllowedPrincipals, []string{"space:" + sp.ID}) {
		t.Fatalf("inherit allowed_principals = %v, want [space:%s]", govBefore.AllowedPrincipals, sp.ID)
	}

	// 2. Configure restricted ACL on folder `finance` allowing ONLY Dept A (even granting ACL write to test non-amplification!).
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/kb/acl", map[string]any{
		"target_kind": "folder",
		"target_path": "finance",
		"mode":        "restricted",
		"entries": []map[string]any{
			{"subject_type": "department", "subject_id": deptAID, "effect": "allow", "permission": "write"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /kb/acl expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, kb.EventKBDocACLChanged, 1)

	// Verify allowed_principals projected to ['dept:<deptAID>'] for finance/* and unchanged for public/*.
	var payrollPrincipals, publicPrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'finance/payroll.md'
	`, sp.ID).Scan(&payrollPrincipals); err != nil {
		t.Fatalf("query payroll allowed_principals: %v", err)
	}
	if !slices.Equal(payrollPrincipals, []string{"dept:" + deptAID}) {
		t.Fatalf("payroll allowed_principals = %v, want [dept:%s]", payrollPrincipals, deptAID)
	}
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'public/welcome.md'
	`, sp.ID).Scan(&publicPrincipals); err != nil {
		t.Fatalf("query public allowed_principals: %v", err)
	}
	if !slices.Equal(publicPrincipals, []string{"space:" + sp.ID}) {
		t.Fatalf("public allowed_principals = %v, want [space:%s]", publicPrincipals, sp.ID)
	}

	// Decision #19 check: public channel principals ['space:<id>'] NEVER overlap restricted payroll principals ['dept:<deptAID>'].
	pubChannelPrincipals := kb.BuildPublicChannelPrincipals(sp.ID)
	if !slices.Equal(pubChannelPrincipals, []string{"space:" + sp.ID}) {
		t.Fatalf("BuildPublicChannelPrincipals = %v, want [space:%s]", pubChannelPrincipals, sp.ID)
	}
	for _, p := range pubChannelPrincipals {
		if slices.Contains(payrollPrincipals, p) {
			t.Fatalf("DECISION #19 VIOLATION: public channel principal %q overlapped restricted doc %v", p, payrollPrincipals)
		}
	}

	// 3. Dept A user: visible in GET /tree, 200 on GET /file & GET /download, BUT 403 on PUT /file (intersection min(L1 read, ACL write) == read!).
	resp, raw = tk.AuthRequest(t, userA, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"finance"`) {
		t.Fatalf("Dept A GET /tree should see finance, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, userA, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Confidential executive compensation") {
		t.Fatalf("Dept A GET /file expected 200, got %d: %s", resp.StatusCode, raw)
	}
	// Non-amplification: Dept A only has L1 PermRead -> PUT /file MUST fail 403 despite ACL entry saying write!
	resp, _ = tk.AuthRequest(t, userA, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "finance/payroll.md",
		"content": "tampered",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: ACL must never amplify L1 PermRead to PermWrite; got %d", resp.StatusCode)
	}

	// 4. Dept B user: `finance` MUST be pruned from GET /tree & POST /tree/batch, and direct GET /file, GET /download, GET /tree?path=finance MUST return 403!
	resp, raw = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Dept B GET /tree root expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "finance") {
		t.Fatalf("SECURITY: restricted folder `finance` leaked into Dept B tree: %s", raw)
	}
	if !strings.Contains(string(raw), `"public"`) {
		t.Fatalf("Dept B should still see public folder: %s", raw)
	}

	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree?path=finance", nil)
	if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: Dept B probing /tree?path=finance expected 403/404, got %d", resp.StatusCode)
	}

	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: Dept B direct GET /file expected 403/404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/2026/bonus.md"), nil)
	if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: Dept B nested restricted GET /file expected 403/404, got %d", resp.StatusCode)
	}

	// Blocker 1 regression: unnormalized path variants MUST ALL return 403 (never bypass ACL)!
	for _, tricky := range []string{
		"./finance/payroll.md",
		"/finance/payroll.md",
		"finance//payroll.md",
		"public/../finance/payroll.md",
	} {
		resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape(tricky), nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("SECURITY: path normalization bypass on GET /file?path=%q returned %d, want 403", tricky, resp.StatusCode)
		}
		dlTrickyReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/spaces/"+sp.Slug+"/download?path="+url.QueryEscape(tricky), nil)
		dlTrickyReq.Header.Set("Authorization", "Bearer "+userB.BearerToken)
		dlTrickyResp, dlErr := http.DefaultClient.Do(dlTrickyReq)
		if dlErr != nil {
			t.Fatalf("download %q: %v", tricky, dlErr)
		}
		_ = dlTrickyResp.Body.Close()
		if dlTrickyResp.StatusCode != http.StatusForbidden {
			t.Fatalf("SECURITY: path normalization bypass on GET /download?path=%q returned %d, want 403", tricky, dlTrickyResp.StatusCode)
		}
	}

	// Blocker 2 regression: federated resolver (both plugin vfsFileResolver & compose/providers VFSFileResolver)
	// and search provider MUST enforce path ACL for Dept B!
	payrollMeta, ok := vfsPlugin.VFS().LookupSpaceFile(ctx, sp.ID, "finance/payroll.md")
	if !ok || payrollMeta == nil {
		t.Fatalf("LookupSpaceFile finance/payroll.md failed")
	}
	payrollURI, err := extsdk.ParseURI("fdb://" + sp.Slug + "/kb/doc/" + payrollMeta.ID)
	if err != nil {
		t.Fatalf("ParseURI payroll: %v", err)
	}
	principalA := extsdk.Principal{UserID: userA.User.ID, OrgID: tk.Org.ID, Role: coreauth.RoleMember}
	principalB := extsdk.Principal{UserID: userB.User.ID, OrgID: tk.Org.ID, Role: coreauth.RoleMember}

	if resB, rErr := tk.Container.Resolvers().Resolve(ctx, principalB, payrollURI); resB != nil {
		t.Fatalf("SECURITY: plugin Resolver leaked restricted doc to Dept B: res=%+v err=%v", resB, rErr)
	}
	if resA, rErr := tk.Container.Resolvers().Resolve(ctx, principalA, payrollURI); rErr != nil || resA == nil {
		t.Fatalf("plugin Resolver should allow Dept A: res=%+v err=%v", resA, rErr)
	}

	provResolver := &providers.VFSFileResolver{Store: tk.Store, VFS: vfsPlugin.VFS()}
	if resB, rErr := provResolver.ResolveResource(ctx, principalB, payrollURI); rErr != nil || resB != nil {
		t.Fatalf("SECURITY: compose VFSFileResolver leaked restricted doc to Dept B: res=%+v err=%v", resB, rErr)
	}
	if resA, rErr := provResolver.ResolveResource(ctx, principalA, payrollURI); rErr != nil || resA == nil {
		t.Fatalf("compose VFSFileResolver should allow Dept A: res=%+v err=%v", resA, rErr)
	}

	// Federated search providers (plugin vfsSearchProvider + compose KBSearchProvider) must prune finance/payroll.md for Dept B.
	provSearch := &providers.KBSearchProvider{KBSearch: vfsPlugin.Search(), VFS: vfsPlugin.VFS()}
	searchCtx := providers.WithSearchScope(ctx, &providers.SearchScope{
		OrgID:           tk.Org.ID,
		AllowedSpaceIDs: []string{sp.ID},
		SpaceByID:       map[string]storage.Space{sp.ID: sp},
		PerTypeLimit:    10,
	})
	if sResB, sErr := provSearch.Search(searchCtx, principalB, extsdk.SearchQuery{Query: "payroll", Limit: 10}); sErr != nil {
		t.Fatalf("KBSearchProvider Dept B err: %v", sErr)
	} else if len(sResB.Hits) != 0 {
		t.Fatalf("SECURITY: KBSearchProvider leaked restricted doc to Dept B: %+v", sResB.Hits)
	}
	if sResA, sErr := provSearch.Search(searchCtx, principalA, extsdk.SearchQuery{Query: "payroll", Limit: 10}); sErr != nil || len(sResA.Hits) == 0 {
		t.Fatalf("KBSearchProvider expected hit for Dept A, got (%+v, %v)", sResA, sErr)
	}

	// Regression (Audit P1 #2): Agent/MCP tools (vfs.list_files, vfs.read_file, vfs.search)
	// MUST enforce both L1 space_grants and L2 fine-grained intersection path ACL.
	toolPrincipalA := extsdk.Principal{UserID: userA.User.ID, OrgID: tk.Org.ID, Role: coreauth.RoleMember, Scopes: []string{"space:read"}}
	toolPrincipalB := extsdk.Principal{UserID: userB.User.ID, OrgID: tk.Org.ID, Role: coreauth.RoleMember, Scopes: []string{"space:read"}}
	principalOutsider := extsdk.Principal{UserID: outsider.User.ID, OrgID: tk.Org.ID, Role: coreauth.RoleMember, Scopes: []string{"space:read"}}

	// vfs.list_files root for Dept B MUST prune restricted `finance` folder while keeping `public`.
	listRootB, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.list_files",
		SpaceSlug: sp.Slug,
		Principal: toolPrincipalB,
		Arguments: json.RawMessage(`{"path":""}`),
	})
	if err != nil || listRootB.IsError {
		t.Fatalf("vfs.list_files root for Dept B failed: res=%+v err=%v", listRootB, err)
	}
	if strings.Contains(string(listRootB.Data), "finance") {
		t.Fatalf("SECURITY: vfs.list_files leaked restricted folder finance to Dept B: %s", listRootB.Data)
	}
	if !strings.Contains(string(listRootB.Data), "public") {
		t.Fatalf("vfs.list_files root for Dept B should still contain public: %s", listRootB.Data)
	}
	// vfs.list_files directly targeting restricted `finance` MUST deny Dept B, and allow Dept A.
	listFinB, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.list_files",
		SpaceSlug: sp.Slug,
		Principal: toolPrincipalB,
		Arguments: json.RawMessage(`{"path":"finance"}`),
	})
	if err != nil || !listFinB.IsError {
		t.Fatalf("SECURITY: vfs.list_files on restricted finance MUST fail for Dept B, got res=%+v err=%v", listFinB, err)
	}
	listFinA, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.list_files",
		SpaceSlug: sp.Slug,
		Principal: toolPrincipalA,
		Arguments: json.RawMessage(`{"path":"finance"}`),
	})
	if err != nil || listFinA.IsError || !strings.Contains(string(listFinA.Data), "payroll.md") {
		t.Fatalf("vfs.list_files on finance expected payroll.md for Dept A, got res=%+v err=%v", listFinA, err)
	}

	// vfs.read_file MUST deny Dept B on finance/payroll.md and allow Dept A.
	readFinB, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.read_file",
		SpaceSlug: sp.Slug,
		Principal: toolPrincipalB,
		Arguments: json.RawMessage(`{"path":"finance/payroll.md"}`),
	})
	if err != nil || !readFinB.IsError || strings.Contains(readFinB.Content, "Confidential") {
		t.Fatalf("SECURITY: vfs.read_file leaked restricted doc to Dept B: res=%+v err=%v", readFinB, err)
	}
	readFinA, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.read_file",
		SpaceSlug: sp.Slug,
		Principal: toolPrincipalA,
		Arguments: json.RawMessage(`{"path":"finance/payroll.md"}`),
	})
	if err != nil || readFinA.IsError || !strings.Contains(readFinA.Content, "Confidential") {
		t.Fatalf("vfs.read_file expected success for Dept A: res=%+v err=%v", readFinA, err)
	}

	// vfs.search MUST enforce L1 space_grants (deny outsider) AND L2 path ACL (prune finance for Dept B, allow Dept A).
	searchArgsByID, _ := json.Marshal(map[string]any{"space_id": sp.ID, "query": "payroll", "top_k": 10})
	searchOut, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.search",
		Principal: principalOutsider,
		Arguments: searchArgsByID,
	})
	if err != nil || !searchOut.IsError {
		t.Fatalf("SECURITY: vfs.search allowed outsider without L1 space permission: res=%+v err=%v", searchOut, err)
	}
	searchB, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.search",
		Principal: toolPrincipalB,
		Arguments: searchArgsByID,
	})
	if err != nil || searchB.IsError {
		t.Fatalf("vfs.search for Dept B err=%v res=%+v", err, searchB)
	}
	if strings.Contains(string(searchB.Data), "payroll.md") || strings.Contains(string(searchB.Data), "Confidential") {
		t.Fatalf("SECURITY: vfs.search leaked restricted doc to Dept B: %s", searchB.Data)
	}
	searchA, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.search",
		Principal: toolPrincipalA,
		Arguments: searchArgsByID,
	})
	if err != nil || searchA.IsError || !strings.Contains(string(searchA.Data), "payroll.md") {
		t.Fatalf("vfs.search expected payroll.md hit for Dept A, got res=%+v err=%v", searchA, err)
	}

	// Blocker 2 regression: even if Dept B has L1 PermWrite on space, PATCH /entries/pin & POST /files/restore
	// on restricted finance/payroll.md MUST return 403!
	if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, coreauth.UpsertSpaceGrantInput{
		SpaceID:     sp.ID,
		SubjectType: coreauth.SubjectDepartment,
		SubjectID:   deptBID,
		Permission:  coreauth.PermWrite,
	}); err != nil {
		t.Fatalf("upgrade Dept B L1 perm to write: %v", err)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodPatch, "/api/v1/spaces/"+sp.Slug+"/entries/pin", map[string]any{
		"path":   "finance/payroll.md",
		"kind":   "file",
		"pinned": true,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: Dept B PATCH /entries/pin on restricted file returned %d, want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/restore", map[string]any{
		"file_id": payrollMeta.ID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: Dept B POST /files/restore by file_id on restricted file returned %d, want 403", resp.StatusCode)
	}
	// Regression (Audit Round 2 P1 #1): non-UUID file_id treated as rel_path fallback MUST ALSO enforce path ACL!
	resp, _ = tk.AuthRequest(t, userB, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/restore", map[string]any{
		"file_id": "finance/payroll.md",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: Dept B POST /files/restore with non-UUID file_id path on restricted file returned %d, want 403", resp.StatusCode)
	}
	// Restore Dept B back to PermRead for remaining assertions.
	if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, coreauth.UpsertSpaceGrantInput{
		SpaceID:     sp.ID,
		SubjectType: coreauth.SubjectDepartment,
		SubjectID:   deptBID,
		Permission:  coreauth.PermRead,
	}); err != nil {
		t.Fatalf("restore Dept B L1 perm to read: %v", err)
	}

	dlReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/spaces/"+sp.Slug+"/download?path="+url.QueryEscape("finance/payroll.md"), nil)
	dlReq.Header.Set("Authorization", "Bearer "+userB.BearerToken)
	dlResp, err := http.DefaultClient.Do(dlReq)
	if err != nil {
		t.Fatalf("Dept B download req: %v", err)
	}
	_ = dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusForbidden && dlResp.StatusCode != http.StatusNotFound {
		t.Fatalf("SECURITY: Dept B direct GET /download expected 403/404, got %d", dlResp.StatusCode)
	}

	// Governance listing also prunes restricted finance docs from Dept B.
	resp, raw = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/kb/governance", nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "finance/payroll.md") {
		t.Fatalf("SECURITY: Dept B /kb/governance leaked restricted doc: %d %s", resp.StatusCode, raw)
	}

	// 5. Explicit deny overrides department allow AND excludes denied user from allowed_principals projection!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/kb/acl", map[string]any{
		"target_kind": "folder",
		"target_path": "finance",
		"mode":        "restricted",
		"entries": []map[string]any{
			{"subject_type": "department", "subject_id": deptAID, "effect": "allow", "permission": "read"},
			{"subject_type": "user", "subject_id": userADenied.User.ID, "effect": "deny", "permission": "read"},
			{"subject_type": "user", "subject_id": outsider.User.ID, "effect": "allow", "permission": "admin"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /kb/acl with deny + outsider expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, kb.EventKBDocACLChanged, 2)

	// Denied Dept A user gets 403; non-denied Dept A user still gets 200!
	resp, _ = tk.AuthRequest(t, userADenied, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: explicit deny user in allowed dept expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, userA, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("non-denied Dept A user expected 200, got %d", resp.StatusCode)
	}
	var expandedPrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'finance/payroll.md'
	`, sp.ID).Scan(&expandedPrincipals); err != nil {
		t.Fatalf("query expanded principals: %v", err)
	}
	if slices.Contains(expandedPrincipals, "user:"+userADenied.User.ID) || slices.Contains(expandedPrincipals, "dept:"+deptAID) {
		t.Fatalf("SECURITY: denied user must not remain reachable via dept/user principal, got %v", expandedPrincipals)
	}
	if !slices.Contains(expandedPrincipals, "user:"+userA.User.ID) {
		t.Fatalf("expected non-denied Dept A member user:%s in %v", userA.User.ID, expandedPrincipals)
	}

	// 6. Outsider with NO L1 space_grants MUST NEVER bypass L1 even though explicitly listed as allow/admin in kb_acl_entries!
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: outsider without L1 space_grants bypassed L1 via kb_acl_entries! got %d", resp.StatusCode)
	}
	if _, _, err := vfsPlugin.VFS().EvaluatePathACL(ctx, sp.ID, "finance/payroll.md", false, kb.CallerIdentity{
		OrgID:  tk.Org.ID,
		UserID: outsider.User.ID,
	}, ""); !errors.Is(err, kb.ErrACLForbidden) {
		t.Fatalf("SECURITY: EvaluatePathACL with empty L1 perm expected ErrACLForbidden, got %v", err)
	}

	// 7. Cross-tenant user MUST be rejected when configuring kb_acl_entries!
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/kb/acl", map[string]any{
		"target_kind": "folder",
		"target_path": "finance",
		"mode":        "restricted",
		"entries": []map[string]any{
			{"subject_type": "user", "subject_id": otherUserID, "effect": "allow", "permission": "read"},
		},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: cross-tenant subject in kb_acl_entries expected 403, got %d", resp.StatusCode)
	}

	// 8. Delete ACL policy -> reverts to inherit -> allowed_principals returns to ['space:<id>'] & Dept B regains access.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+sp.Slug+"/kb/acl?target_kind=folder&target_path=finance", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /kb/acl expected 200, got %d: %s", resp.StatusCode, raw)
	}
	waitForEvent(t, getEvents, kb.EventKBDocACLChanged, 3)

	var restoredPrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'finance/payroll.md'
	`, sp.ID).Scan(&restoredPrincipals); err != nil {
		t.Fatalf("query restored principals: %v", err)
	}
	if !slices.Equal(restoredPrincipals, []string{"space:" + sp.ID}) {
		t.Fatalf("restored allowed_principals = %v, want [space:%s]", restoredPrincipals, sp.ID)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("finance/payroll.md"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Dept B expected 200 after removing restriction, got %d", resp.StatusCode)
	}

	// Blocker 1 regression: root-level restricted policy (target_kind="folder", target_path="")
	// MUST block Dept B even on GET /tree (root path "")!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/kb/acl", map[string]any{
		"target_kind": "folder",
		"target_path": "",
		"mode":        "restricted",
		"entries": []map[string]any{
			{"subject_type": "department", "subject_id": deptAID, "effect": "allow", "permission": "read"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT root /kb/acl expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: Dept B GET /tree root under restricted root policy returned %d, want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, userA, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Dept A GET /tree root under restricted root policy expected 200, got %d", resp.StatusCode)
	}

	// Regression (Audit Round 3 P1 #1 & #2):
	// 1) Non-admin writer MUST NOT declassify restricted files/folders by moving them outside restricted scope.
	// 2) Moving a restricted folder cascades kb_acl_policies.target_path and reprojects space_file_fts rel_path & allowed_principals.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+sp.Slug+"/kb/acl?target_kind=folder&target_path=", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE root /kb/acl expected 200, got %d", resp.StatusCode)
	}
	// Grant Dept A L1 PermWrite and restricted folder `finance` PermWrite (NOT PermAdmin).
	if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, coreauth.UpsertSpaceGrantInput{
		SpaceID:     sp.ID,
		SubjectType: coreauth.SubjectDepartment,
		SubjectID:   deptAID,
		Permission:  coreauth.PermWrite,
	}); err != nil {
		t.Fatalf("upgrade Dept A L1 perm to write: %v", err)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/kb/acl", map[string]any{
		"target_kind": "folder",
		"target_path": "finance",
		"mode":        "restricted",
		"entries": []map[string]any{
			{"subject_type": "department", "subject_id": deptAID, "effect": "allow", "permission": "write"},
			{"subject_type": "user", "subject_id": tk.Owner.User.ID, "effect": "allow", "permission": "admin"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("re-restrict finance expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Non-admin Dept A writer attempting to move restricted file out of `finance/` to `public/` MUST be blocked (403)!
	resp, _ = tk.AuthRequest(t, userA, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/move", map[string]any{
		"from_path": "finance/payroll.md",
		"to_path":   "public/payroll-leaked.md",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: non-admin writer declassified restricted file via /entries/move! got %d, want 403", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, userA, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/move", map[string]any{
		"from_path": "finance/payroll.md",
		"to_path":   "public/payroll-leaked.md",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: non-admin writer declassified restricted file via /files/move! got %d, want 403", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, userA, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/batch", map[string]any{
		"action":     "move",
		"paths":      []string{"finance/payroll.md"},
		"target_dir": "public",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"failed"`) || strings.Contains(string(raw), `"succeeded":["finance/payroll.md"]`) {
		t.Fatalf("SECURITY: non-admin writer declassified restricted file via /entries/batch! got %d: %s", resp.StatusCode, raw)
	}
	// Non-admin Dept A writer attempting to relocate restricted folder root `finance` -> `public/finance` MUST be blocked (403)!
	resp, _ = tk.AuthRequest(t, userA, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/move", map[string]any{
		"from_path": "finance",
		"to_path":   "public/finance",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: non-admin writer relocated restricted folder root via /entries/move! got %d, want 403", resp.StatusCode)
	}

	// Moving strictly WITHIN the same restricted folder (`finance/payroll.md` -> `finance/payroll-v2.md`) succeeds
	// AND updates space_file_fts.rel_path while preserving restricted allowed_principals (no space:<id>).
	resp, raw = tk.AuthRequest(t, userA, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/move", map[string]any{
		"from_path": "finance/payroll.md",
		"to_path":   "finance/payroll-v2.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("within-scope move expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var movedPrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'finance/payroll-v2.md'
	`, sp.ID).Scan(&movedPrincipals); err != nil {
		t.Fatalf("query moved space_file_fts rel_path: %v", err)
	}
	if !slices.Contains(movedPrincipals, "dept:"+deptAID) || slices.Contains(movedPrincipals, "space:"+sp.ID) {
		t.Fatalf("moved file allowed_principals = %v, want dept:%s and no space:%s", movedPrincipals, deptAID, sp.ID)
	}

	// Admin (Owner with ACL PermAdmin on finance) relocating restricted folder `finance` -> `vault/finance`
	// cascades kb_acl_policies.target_path, updates space_file_fts.rel_path & allowed_principals, and keeps Dept B blocked (403)!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/move", map[string]any{
		"from_path": "finance",
		"to_path":   "vault/finance",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin folder move finance->vault/finance expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var cascadedPolicyPath string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT target_path FROM kb_acl_policies WHERE space_id = $1::uuid AND target_kind = 'folder' AND mode = 'restricted' LIMIT 1
	`, sp.ID).Scan(&cascadedPolicyPath); err != nil || cascadedPolicyPath != "vault/finance" {
		t.Fatalf("expected cascaded kb_acl_policies.target_path='vault/finance', got %q (err=%v)", cascadedPolicyPath, err)
	}
	var subtreePrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'vault/finance/payroll-v2.md'
	`, sp.ID).Scan(&subtreePrincipals); err != nil {
		t.Fatalf("query moved subtree space_file_fts: %v", err)
	}
	if !slices.Contains(subtreePrincipals, "dept:"+deptAID) || slices.Contains(subtreePrincipals, "space:"+sp.ID) {
		t.Fatalf("moved subtree allowed_principals = %v, want dept:%s and no space:%s", subtreePrincipals, deptAID, sp.ID)
	}
	resp, _ = tk.AuthRequest(t, userB, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("vault/finance/payroll-v2.md"), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: Dept B accessed moved restricted doc vault/finance/payroll-v2.md, got %d want 403", resp.StatusCode)
	}

	// Moving a previously public file INTO restricted `vault/finance/` MUST reproject its allowed_principals (removing space:<id>)!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/entries/move", map[string]any{
		"from_path": "public/welcome.md",
		"to_path":   "vault/finance/welcome-classified.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("move public->vault/finance expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var classifiedPrincipals []string
	if err := tk.Pool.QueryRow(ctx, `
		SELECT allowed_principals FROM space_file_fts WHERE space_id = $1::uuid AND rel_path = 'vault/finance/welcome-classified.md'
	`, sp.ID).Scan(&classifiedPrincipals); err != nil {
		t.Fatalf("query reprojected classified file: %v", err)
	}
	if !slices.Contains(classifiedPrincipals, "dept:"+deptAID) || slices.Contains(classifiedPrincipals, "space:"+sp.ID) {
		t.Fatalf("SECURITY: file moved into restricted dir retained old allowed_principals=%v, want dept:%s and no space:%s", classifiedPrincipals, deptAID, sp.ID)
	}
}
