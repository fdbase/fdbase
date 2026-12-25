package projects_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apiprojects "github.com/fdbase/fdbase/server/internal/api/projects"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type stubKBChunkIndex struct {
	contracts.ChunkIndexStore
	hits []contracts.ChunkSearchHit
}

func (s *stubKBChunkIndex) Search(_ context.Context, _ contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	return s.hits, nil
}

func setupProjectsAPIKernel(t *testing.T) (*testkernel.TestKernel, *modprojects.Service, *apiprojects.Handler) {
	t.Helper()
	handler := &apiprojects.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	if err := modprojects.Migrate(context.Background(), tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}
	svc := modprojects.NewService(tk.Pool, tk.EventBus)
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Projects = svc
	return tk, svc, handler
}

func TestErrorMapperRegistration(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
	}{
		{"forbidden", modprojects.ErrForbidden, http.StatusForbidden},
		{"not_found", modprojects.ErrNotFound, http.StatusNotFound},
		{"conflict", modprojects.ErrConflict, http.StatusConflict},
		{"invalid_state", modprojects.ErrInvalidState, http.StatusConflict},
		{"invalid_input", modprojects.ErrInvalidInput, http.StatusBadRequest},
		{"unknown", errors.New("unexpected boom"), http.StatusInternalServerError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := httpx.MapErr(tc.err)
			var statusErr huma.StatusError
			if !errors.As(mapped, &statusErr) {
				t.Fatalf("expected huma.StatusError, got %T (%v)", mapped, mapped)
			}
			if statusErr.GetStatus() != tc.status {
				t.Fatalf("MapErr(%v): want HTTP %d, got %d", tc.err, tc.status, statusErr.GetStatus())
			}
		})
	}
}

func TestProjectsHTTPFullLifecycleACLAndHumanReviewerGate(t *testing.T) {
	tk, _, _ := setupProjectsAPIKernel(t)
	sp := tk.CreateSpace(t, "eng-hub", "Engineering Hub")

	reader := tk.CreateUser(t, "eng_reader", "eng_reader@testkernel.local", "Pass!2026", "member")
	writer := tk.CreateUser(t, "eng_writer", "eng_writer@testkernel.local", "Pass!2026", "member")
	outsider := tk.CreateUser(t, "eng_out", "eng_out@testkernel.local", "Pass!2026", "member")

	tk.GrantSpaceAccess(t, sp.Slug, reader.User.ID, auth.PermRead)
	tk.GrantSpaceAccess(t, sp.Slug, writer.User.ID, auth.PermWrite)
	// outsider intentionally gets ZERO space grant.

	// 1. Unauthenticated request -> 401.
	resp, raw := tk.DoRequest(t, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/projects", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET projects expected 401, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Outsider without Space ACL -> 403 on list & create.
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/projects", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider list projects expected 403, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/projects", map[string]any{
		"name": "Unauthorized Project",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider create project expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Space read-only user cannot create project (403).
	resp, raw = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/projects", map[string]any{
		"name": "Reader Project",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only user create project expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Owner creates a space-visible project (201) and a private project (201).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/projects", map[string]any{
		"slug":       "api-core",
		"name":       "API Core",
		"brief_md":   "Core HTTP services brief.",
		"visibility": "space",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space project expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var pubProj modprojects.Project
	if err := json.Unmarshal(raw, &pubProj); err != nil {
		t.Fatalf("decode pubProj: %v", err)
	}
	if pubProj.Slug != "api-core" || pubProj.Visibility != modprojects.VisibilitySpace {
		t.Fatalf("unexpected pubProj: %+v", pubProj)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/projects", map[string]any{
		"slug":       "secret-mna",
		"name":       "Secret M&A",
		"brief_md":   "Private deal room.",
		"visibility": "private",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create private project expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var privProj modprojects.Project
	if err := json.Unmarshal(raw, &privProj); err != nil {
		t.Fatalf("decode privProj: %v", err)
	}

	// 5. List projects: reader sees ONLY api-core (private hidden); owner sees both.
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/projects?status=active&q=API", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reader list projects expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var listOut struct {
		Items []modprojects.Project `json:"items"`
	}
	if err := json.Unmarshal(raw, &listOut); err != nil || len(listOut.Items) != 1 || listOut.Items[0].ID != pubProj.ID {
		t.Fatalf("expected reader to see only pubProj, got %s (err=%v)", raw, err)
	}

	// Writer (not a member of privProj) gets 403 on GET/PATCH/DELETE privProj.
	resp, _ = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/projects/"+privProj.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member writer GET private project expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/projects/"+privProj.ID, map[string]any{"name": "Hack"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member writer PATCH private project expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/projects/"+privProj.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member writer DELETE private project expected 403, got %d", resp.StatusCode)
	}

	// 6. Members API: Owner adds writer as editor on privProj -> writer can GET & PATCH brief,
	//    but CANNOT manage members or toggle visibility (403)!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+privProj.ID+"/members", map[string]any{
		"user_id": writer.User.ID,
		"role":    "editor",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("add editor member expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/projects/"+privProj.ID+"/members", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), writer.User.ID) {
		t.Fatalf("list members expected 200 with writer, got %d: %s", resp.StatusCode, raw)
	}
	// Editor can PATCH brief_md.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/projects/"+privProj.ID, map[string]any{
		"brief_md": "Updated by editor.",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Updated by editor.") {
		t.Fatalf("editor PATCH brief expected 200, got %d: %s", resp.StatusCode, raw)
	}
	// Editor CANNOT change visibility (requires manage access -> 403).
	resp, _ = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/projects/"+privProj.ID, map[string]any{
		"visibility": "space",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("editor toggling visibility expected 403, got %d", resp.StatusCode)
	}
	// Editor CANNOT add/remove members (requires manage access -> 403).
	resp, _ = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/projects/"+privProj.ID+"/members", map[string]any{
		"user_id": reader.User.ID,
		"role":    "viewer",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("editor adding member expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/projects/"+privProj.ID+"/members/"+tk.Owner.User.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("editor removing member expected 403, got %d", resp.StatusCode)
	}

	// Owner removes writer from privProj -> 200, writer immediately locked out (403).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/projects/"+privProj.ID+"/members/"+writer.User.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), writer.User.ID) {
		t.Fatalf("owner remove member expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, writer, http.MethodGet, "/api/v1/projects/"+privProj.ID, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("removed member GET privProj expected 403, got %d", resp.StatusCode)
	}

	// PATCH status="completed" normalizes to "archived".
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/projects/"+privProj.ID, map[string]any{
		"status": "completed",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH status=completed expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var archivedProj modprojects.Project
	_ = json.Unmarshal(raw, &archivedProj)
	if archivedProj.Status != modprojects.StatusArchived {
		t.Fatalf("expected completed normalized to archived, got %q", archivedProj.Status)
	}

	// 7. Links API: POST -> GET -> PATCH -> DELETE (+ reader 403 on writes).
	resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/links", map[string]any{
		"target_uri": "https://example.com/spec",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader POST link expected 403, got %d", resp.StatusCode)
	}

	w := float32(1.2)
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/links", map[string]any{
		"target_uri": "fdb://" + sp.Slug + "/vfs/file/.fdbase/MEMORY.md",
		"relation":   "source",
		"pinned":     true,
		"weight":     w,
		"note":       "White-box memory",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("writer POST link expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var createdLink modprojects.ProjectLink
	_ = json.Unmarshal(raw, &createdLink)

	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/projects/"+pubProj.ID+"/links", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), createdLink.ID) {
		t.Fatalf("reader GET links expected 200 with link, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, writer, http.MethodPatch, "/api/v1/projects/"+pubProj.ID+"/links/"+createdLink.ID, map[string]any{
		"relation": "reference",
		"pinned":   false,
		"note":     "Updated note",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Updated note") {
		t.Fatalf("writer PATCH link expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 8. Memories API + Human Reviewer Cookie Gate!
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories", map[string]any{
		"kind":       "decision",
		"title":      "Use Huma v2",
		"content_md": "All REST routes use Huma v2 typed schemas.",
		"authority":  "agent",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST propose memory expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var mem1 modprojects.ProjectMemory
	_ = json.Unmarshal(raw, &mem1)
	if mem1.Status != modprojects.MemoryStatusProposed {
		t.Fatalf("expected proposed memory, got %q", mem1.Status)
	}

	// Propose a second memory to test reject.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories", map[string]any{
		"kind":       "fact",
		"title":      "Unverified claim",
		"content_md": "Needs rejection.",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST propose mem2 expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var mem2 modprojects.ProjectMemory
	_ = json.Unmarshal(raw, &mem2)

	// CRITICAL SECURITY PIN: Bearer token (non-cookie) MUST be rejected with 403 on approve & reject!
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories/"+mem1.ID+"/approve", nil, tk.Owner.BearerToken, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("approve with Bearer token MUST return 403 human reviewer gate, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.DoRequest(t, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories/"+mem2.ID+"/reject", nil, tk.Owner.BearerToken, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reject with Bearer token MUST return 403 human reviewer gate, got %d: %s", resp.StatusCode, raw)
	}

	// Approve mem1 via human session cookie -> 200 active!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories/"+mem1.ID+"/approve", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie approve expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var approvedMem modprojects.ProjectMemory
	_ = json.Unmarshal(raw, &approvedMem)
	if approvedMem.Status != modprojects.MemoryStatusActive {
		t.Fatalf("expected active after approve, got %q", approvedMem.Status)
	}

	// Reject mem2 via human session cookie -> 200 rejected!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories/"+mem2.ID+"/reject", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cookie reject expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// List memories with filter.
	resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/projects/"+pubProj.ID+"/memories?status=active&kind=decision", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), mem1.ID) {
		t.Fatalf("GET memories expected 200 with mem1, got %d: %s", resp.StatusCode, raw)
	}

	// 9. Context Pack HTTP endpoint: deterministic PackHash, 7 sections, L1 invariants preserved.
	packBody := map[string]any{
		"query":         "Huma REST conventions",
		"budget_tokens": 4000,
		"l1_invariants": []string{"Never bypass Space ACL."},
	}
	resp1, raw1 := tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/context/pack", packBody)
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("POST context/pack #1 expected 200, got %d: %s", resp1.StatusCode, raw1)
	}
	resp2, raw2 := tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/context/pack", packBody)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("POST context/pack #2 expected 200, got %d: %s", resp2.StatusCode, raw2)
	}
	var pOut1, pOut2 struct {
		Manifest     apiprojects.ContextPackManifestView  `json:"manifest"`
		L1Invariants []string                             `json:"l1_invariants"`
		Sections     []apiprojects.ContextPackSectionView `json:"sections"`
		TotalTokens  int                                  `json:"total_tokens"`
	}
	_ = json.Unmarshal(raw1, &pOut1)
	_ = json.Unmarshal(raw2, &pOut2)
	if len(pOut1.Sections) != 7 || pOut1.Manifest.PackHash == "" || pOut1.Manifest.PackHash != pOut2.Manifest.PackHash {
		t.Fatalf("expected deterministic 7-section Context Pack, got len=%d hash1=%q hash2=%q", len(pOut1.Sections), pOut1.Manifest.PackHash, pOut2.Manifest.PackHash)
	}
	if len(pOut1.L1Invariants) != 1 || pOut1.L1Invariants[0] != "Never bypass Space ACL." {
		t.Fatalf("unexpected L1Invariants: %+v", pOut1.L1Invariants)
	}

	// Archive active mem1 -> 200 archived.
	resp, raw = tk.AuthRequest(t, writer, http.MethodPost, "/api/v1/projects/"+pubProj.ID+"/memories/"+mem1.ID+"/archive", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"archived"`) {
		t.Fatalf("archive memory expected 200 archived, got %d: %s", resp.StatusCode, raw)
	}

	// Delete link -> 200, Delete project -> 200, GET deleted project -> 404.
	resp, _ = tk.AuthRequest(t, writer, http.MethodDelete, "/api/v1/projects/"+pubProj.ID+"/links/"+createdLink.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE link expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/projects/"+pubProj.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE project expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/projects/"+pubProj.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET deleted project expected 404, got %d", resp.StatusCode)
	}
}

func TestExportedAccessHelpersAndCollabURIGuard(t *testing.T) {
	tk, svc, _ := setupProjectsAPIKernel(t)
	ctx := context.Background()

	sp1 := tk.CreateSpace(t, "helper-sp1", "Helper Space 1")
	sp2 := tk.CreateSpace(t, "helper-sp2", "Helper Space 2")
	member := tk.CreateUser(t, "helper_mem", "helper_mem@testkernel.local", "Pass!2026", "member")
	tk.GrantSpaceAccess(t, sp1.Slug, member.User.ID, auth.PermRead)

	privProj, err := svc.CreateProject(ctx, modprojects.CreateProjectInput{
		SpaceID:    sp1.ID,
		Slug:       "helper-priv",
		Name:       "Helper Private",
		Visibility: modprojects.VisibilityPrivate,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	mem, err := svc.ProposeMemory(ctx, modprojects.ProposeMemoryInput{
		ProjectID: privProj.ID,
		Kind:      modprojects.MemoryKindDecision,
		Title:     "Secret Decision",
		ContentMD: "Private only.",
	})
	if err != nil {
		t.Fatalf("ProposeMemory: %v", err)
	}

	ownerCtx := auth.WithPrincipal(ctx, auth.Principal{
		User:       tk.Owner.User,
		Org:        tk.Org,
		AuthMethod: auth.AuthMethodCookie,
	})
	memberCtx := auth.WithPrincipal(ctx, auth.Principal{
		User:       member.User,
		Org:        tk.Org,
		AuthMethod: auth.AuthMethodCookie,
	})

	// CheckProjectAccess nil project -> 404; nil authSvc -> nil.
	if err := apiprojects.CheckProjectAccess(ownerCtx, tk.Auth, svc, nil, false); err == nil {
		t.Fatal("expected error for nil project")
	}
	if err := apiprojects.CheckProjectAccess(ctx, nil, svc, privProj, false); err != nil {
		t.Fatalf("expected nil when authSvc is nil, got %v", err)
	}

	// CheckProjectIDAccess: empty/nil -> nil, wrong space -> 403, missing -> 404, owner -> nil, non-member -> 403.
	if err := apiprojects.CheckProjectIDAccess(ownerCtx, tk.Auth, svc, "", sp1.ID); err != nil {
		t.Fatalf("empty projectID should return nil, got %v", err)
	}
	if err := apiprojects.CheckProjectIDAccess(ownerCtx, tk.Auth, nil, privProj.ID, sp1.ID); err != nil {
		t.Fatalf("nil projSvc should return nil, got %v", err)
	}
	if err := apiprojects.CheckProjectIDAccess(ownerCtx, tk.Auth, svc, privProj.ID, sp2.ID); err == nil {
		t.Fatal("expected 403 for project in different space")
	}
	if err := apiprojects.CheckProjectIDAccess(ownerCtx, tk.Auth, svc, uuid.NewString(), sp1.ID); err == nil {
		t.Fatal("expected 404 for unknown project")
	}
	if err := apiprojects.CheckProjectIDAccess(ownerCtx, tk.Auth, svc, privProj.ID, sp1.ID); err != nil {
		t.Fatalf("expected owner access allowed, got %v", err)
	}
	if err := apiprojects.CheckProjectIDAccess(memberCtx, tk.Auth, svc, privProj.ID, sp1.ID); err == nil {
		t.Fatal("expected non-member denied on private project")
	}

	// CheckCollabURIProjectAccess: empty, non-URI, non-projects provider, unknown kind, project URI, memory URI.
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "", false); err != nil {
		t.Fatalf("empty URI: %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "not-a-uri", false); err != nil {
		t.Fatalf("non-URI: %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "fdb://"+sp1.Slug+"/vfs/file/abc", false); err != nil {
		t.Fatalf("non-projects URI: %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "fdb://"+sp1.Slug+"/ext:projects/other/abc", false); err != nil {
		t.Fatalf("unknown kind URI: %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "fdb://"+sp1.Slug+"/ext:projects/project/"+uuid.NewString(), false); err != nil {
		t.Fatalf("not-found project URI should return nil, got %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, "fdb://"+sp1.Slug+"/ext:projects/memory/"+uuid.NewString(), false); err != nil {
		t.Fatalf("not-found memory URI should return nil, got %v", err)
	}
	projURI := "fdb://" + sp1.Slug + "/ext:projects/project/" + privProj.ID
	memURI := "fdb://" + sp1.Slug + "/ext:projects/memory/" + mem.ID
	if err := apiprojects.CheckCollabURIProjectAccess(ownerCtx, tk.Auth, svc, projURI, false); err != nil {
		t.Fatalf("owner project URI should be allowed, got %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, projURI, false); err == nil {
		t.Fatal("non-member project URI MUST be denied (403)")
	}
	if err := apiprojects.CheckCollabURIProjectAccess(ownerCtx, tk.Auth, svc, memURI, false); err != nil {
		t.Fatalf("owner memory URI should be allowed, got %v", err)
	}
	if err := apiprojects.CheckCollabURIProjectAccess(memberCtx, tk.Auth, svc, memURI, false); err == nil {
		t.Fatal("non-member memory URI MUST be denied (403)")
	}
}

func TestNilProjectsServiceDegradesGracefully(t *testing.T) {
	handler := &apiprojects.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Projects = nil // explicitly degraded / module disabled

	sp := tk.CreateSpace(t, "nil-svc-sp", "Nil Service Space")
	fakeID := uuid.NewString()

	// List endpoints return 200 with empty items array.
	for _, path := range []string{
		"/api/v1/spaces/" + sp.Slug + "/projects",
		"/api/v1/projects/" + fakeID + "/members",
		"/api/v1/projects/" + fakeID + "/links",
		"/api/v1/projects/" + fakeID + "/memories",
	} {
		resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, path, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
			t.Fatalf("GET %s with nil Projects expected 200 empty items, got %d: %s", path, resp.StatusCode, raw)
		}
	}

	// Single-item & mutation endpoints return 503 SERVICE_UNAVAILABLE.
	calls := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/spaces/" + sp.Slug + "/projects", map[string]any{"name": "X"}},
		{http.MethodGet, "/api/v1/projects/" + fakeID, nil},
		{http.MethodPatch, "/api/v1/projects/" + fakeID, map[string]any{"name": "Y"}},
		{http.MethodDelete, "/api/v1/projects/" + fakeID, nil},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/members", map[string]any{"user_id": fakeID, "role": "viewer"}},
		{http.MethodDelete, "/api/v1/projects/" + fakeID + "/members/" + fakeID, nil},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/links", map[string]any{"target_uri": "https://example.com"}},
		{http.MethodPatch, "/api/v1/projects/" + fakeID + "/links/" + fakeID, map[string]any{"note": "n"}},
		{http.MethodDelete, "/api/v1/projects/" + fakeID + "/links/" + fakeID, nil},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/context/pack", map[string]any{"query": "q"}},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/memories", map[string]any{"kind": "fact", "title": "t", "content_md": "c"}},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/memories/" + fakeID + "/approve", nil},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/memories/" + fakeID + "/reject", nil},
		{http.MethodPost, "/api/v1/projects/" + fakeID + "/memories/" + fakeID + "/archive", nil},
	}
	for _, c := range calls {
		resp, raw := tk.AuthRequest(t, tk.Owner, c.method, c.path, c.body)
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s %s with nil Projects expected 503, got %d: %s", c.method, c.path, resp.StatusCode, raw)
		}
	}
}

func TestProjectsHTTPErrorMappingsAndKBSearchEvidence(t *testing.T) {
	tk, svc, handler := setupProjectsAPIKernel(t)
	handler.RegisterRaw(nil, nil) // verify no-op raw registrar

	sp := tk.CreateSpace(t, "err-kb-sp", "Error & KB Space")
	reader := tk.CreateUser(t, "err_reader", "err_reader@testkernel.local", "Pass!2026", "member")
	outsider := tk.CreateUser(t, "err_out", "err_out@testkernel.local", "Pass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, reader.User.ID, auth.PermRead)

	// Create project for error/evidence scenarios.
	proj, err := svc.CreateProject(context.Background(), modprojects.CreateProjectInput{
		SpaceID: sp.ID,
		Slug:    "err-proj",
		Name:    "Error & Evidence Project",
		BriefMD: "Testing HTTP error mapping and KBSearch evidence.",
		OwnerID: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// GET project happy path (200).
	resp, raw := tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/projects/"+proj.ID, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), proj.ID) {
		t.Fatalf("GET /api/v1/projects/{id} expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 404 on unknown space for list & create.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/missing-space-slug/projects", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing space projects expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/missing-space-slug/projects", map[string]any{"name": "X"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST missing space project expected 404, got %d", resp.StatusCode)
	}

	// 400 on invalid query filter / duplicate slug 409 / invalid update / invalid link / invalid memory.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/projects?status=bogus", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET invalid status filter expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/projects", map[string]any{"slug": "err-proj", "name": "Dup"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate slug expected 409, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/projects/"+proj.ID, map[string]any{"status": "bogus"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid status update expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/members", map[string]any{"user_id": uuid.NewString(), "role": "viewer"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("add missing user expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/projects/"+proj.ID+"/members/"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("remove missing member expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/links", map[string]any{"target_uri": "ftp://bad"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("add bad URI link expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/projects/"+proj.ID+"/links/"+uuid.NewString(), map[string]any{"note": "n"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("patch missing link expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/projects/"+proj.ID+"/links/"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("delete missing link expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/projects/"+proj.ID+"/memories?status=bogus", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("list memories invalid status expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories", map[string]any{"kind": "bogus", "title": "t", "content_md": "c"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("propose memory invalid kind expected 400, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+uuid.NewString()+"/approve", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("approve missing memory expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+uuid.NewString()+"/reject", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("reject missing memory expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+uuid.NewString()+"/archive", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("archive missing memory expected 404, got %d", resp.StatusCode)
	}

	// Missing project 404 across all /api/v1/projects/{id}/* endpoints.
	missingID := uuid.NewString()
	missingCalls := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPatch, "/api/v1/projects/" + missingID, map[string]any{"name": "X"}},
		{http.MethodDelete, "/api/v1/projects/" + missingID, nil},
		{http.MethodGet, "/api/v1/projects/" + missingID + "/members", nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/members", map[string]any{"user_id": reader.User.ID, "role": "viewer"}},
		{http.MethodDelete, "/api/v1/projects/" + missingID + "/members/" + reader.User.ID, nil},
		{http.MethodGet, "/api/v1/projects/" + missingID + "/links", nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/links", map[string]any{"target_uri": "https://example.com"}},
		{http.MethodPatch, "/api/v1/projects/" + missingID + "/links/" + missingID, map[string]any{"note": "n"}},
		{http.MethodDelete, "/api/v1/projects/" + missingID + "/links/" + missingID, nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/context/pack", map[string]any{"query": "q"}},
		{http.MethodGet, "/api/v1/projects/" + missingID + "/memories", nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/memories", map[string]any{"kind": "fact", "title": "t", "content_md": "c"}},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/memories/" + missingID + "/approve", nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/memories/" + missingID + "/reject", nil},
		{http.MethodPost, "/api/v1/projects/" + missingID + "/memories/" + missingID + "/archive", nil},
	}
	for _, mc := range missingCalls {
		r, body := tk.AuthRequest(t, tk.Owner, mc.method, mc.path, mc.body)
		if r.StatusCode != http.StatusNotFound {
			t.Fatalf("%s %s missing project expected 404, got %d: %s", mc.method, mc.path, r.StatusCode, body)
		}
	}

	// Outsider (no space grant) 403 on read endpoints; reader (read-only) 403 on write endpoints; unauth 401 on approve/reject.
	for _, path := range []string{
		"/api/v1/projects/" + proj.ID + "/members",
		"/api/v1/projects/" + proj.ID + "/links",
		"/api/v1/projects/" + proj.ID + "/memories",
	} {
		r, _ := tk.AuthRequest(t, outsider, http.MethodGet, path, nil)
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider GET %s expected 403, got %d", path, r.StatusCode)
		}
	}
	r, _ := tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/projects/"+proj.ID+"/context/pack", map[string]any{"query": "x"})
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST context/pack expected 403, got %d", r.StatusCode)
	}
	for _, wc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPatch, "/api/v1/projects/" + proj.ID + "/links/" + missingID, map[string]any{"note": "n"}},
		{http.MethodDelete, "/api/v1/projects/" + proj.ID + "/links/" + missingID, nil},
		{http.MethodPost, "/api/v1/projects/" + proj.ID + "/memories", map[string]any{"kind": "fact", "title": "t", "content_md": "c"}},
		{http.MethodPost, "/api/v1/projects/" + proj.ID + "/memories/" + missingID + "/approve", nil},
		{http.MethodPost, "/api/v1/projects/" + proj.ID + "/memories/" + missingID + "/reject", nil},
		{http.MethodPost, "/api/v1/projects/" + proj.ID + "/memories/" + missingID + "/archive", nil},
	} {
		r, _ := tk.AuthRequest(t, reader, wc.method, wc.path, wc.body)
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("reader %s %s expected 403, got %d", wc.method, wc.path, r.StatusCode)
		}
	}
	r, _ = tk.DoRequest(t, http.MethodPost, "/api/v1/projects/"+proj.ID+"/memories/"+missingID+"/approve", nil, "", nil, nil)
	if r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth approve expected 401, got %d", r.StatusCode)
	}

	// Wire KBSearch with stub ChunkIndexStore -> verify EvidenceFetcher hits enter Context Pack sources!
	stubIdx := &stubKBChunkIndex{
		hits: []contracts.ChunkSearchHit{
			{
				ID:          "chunk-1",
				SourceKind:  "markdown",
				SourceURI:   "fdb://" + sp.Slug + "/vfs/file/spec.md",
				SourceRev:   "rev-101",
				HeadingPath: "Pricing > Floor",
				Content:     "Minimum margin is 25%.",
				Score:       0.92,
			},
			{
				ID:          "chunk-2",
				SourceKind:  "markdown",
				SourceURI:   "fdb://" + sp.Slug + "/vfs/file/no-heading.md",
				SourceRev:   "rev-102",
				HeadingPath: "",
				Content:     "Fallback title uses SourceURI.",
				Score:       0.75,
			},
		},
	}
	handler.KBSearch = apibridge.NewKBSearch(kb.NewSearchServiceWithIndex(tk.Pool, stubIdx))

	resp, raw = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/projects/"+proj.ID+"/context/pack", map[string]any{
		"query": "margin floor",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST context/pack with KBSearch expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if !strings.Contains(string(raw), "Pricing > Floor") || !strings.Contains(string(raw), "fdb://"+sp.Slug+"/vfs/file/no-heading.md") {
		t.Fatalf("expected KBSearch hits (with and without HeadingPath) in Context Pack, got: %s", raw)
	}

	// Empty hits from KBSearch degrades cleanly.
	stubIdx.hits = nil
	resp, raw = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/projects/"+proj.ID+"/context/pack", map[string]any{
		"query": "nothing matches",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST context/pack with empty KBSearch hits expected 200, got %d: %s", resp.StatusCode, raw)
	}
}
