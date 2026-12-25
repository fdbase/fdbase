package collab

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	modcollab "github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func mountBareCollabRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	api := humachi.New(r, huma.DefaultConfig("Collab Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestCollabErrorMapperStatuses(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{"not found", modcollab.ErrNotFound, http.StatusNotFound},
		{"conflict", modcollab.ErrConflict, http.StatusConflict},
		{"invalid input", modcollab.ErrInvalidInput, http.StatusBadRequest},
		{"forbidden", modcollab.ErrForbidden, http.StatusForbidden},
		{"db required", modcollab.ErrDatabaseRequired, http.StatusServiceUnavailable},
		{"unknown", errors.New("unexpected error"), http.StatusInternalServerError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := httpx.MapErrStatus(tc.err); got != tc.want {
				t.Fatalf("MapErrStatus(%v) = %d, want %d", tc.err, got, tc.want)
			}
		})
	}
}

func TestCollabHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{}
	router := mountBareCollabRouter(h)

	// Read endpoints degrade to 200 with empty arrays when Collab service is nil.
	readCases := []struct {
		path    string
		contain string
	}{
		{"/api/v1/spaces/eng/backlinks?uri=fdb://eng/vfs/file/a.md", `"inbound":[]`},
		{"/api/v1/spaces/eng/comments?uri=fdb://eng/vfs/file/a.md", `"items":[]`},
		{"/api/v1/dashboard/widgets", `"items":[]`},
		{"/api/v1/collab/mentions", `"items":[]`},
		{"/api/v1/spaces/eng/mentionable-users", `"items":[]`},
	}
	for _, tc := range readCases {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tc.contain) {
			t.Fatalf("GET %s nil collab: code=%d body=%s", tc.path, rec.Code, rec.Body.String())
		}
	}

	// Write endpoints return 503 SERVICE_UNAVAILABLE when Collab service is nil.
	writeCases := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/spaces/eng/backlinks", `{"from_uri":"fdb://eng/vfs/file/a.md","to_uri":"fdb://eng/vfs/file/b.md"}`},
		{http.MethodDelete, "/api/v1/spaces/eng/backlinks/00000000-0000-0000-0000-000000000001", ""},
		{http.MethodPost, "/api/v1/spaces/eng/comments", `{"target_uri":"fdb://eng/vfs/file/a.md","body":"hi"}`},
		{http.MethodPost, "/api/v1/comments/00000000-0000-0000-0000-000000000001/resolve", ""},
		{http.MethodPatch, "/api/v1/comments/00000000-0000-0000-0000-000000000001", `{"body":"edited"}`},
		{http.MethodDelete, "/api/v1/comments/00000000-0000-0000-0000-000000000001", ""},
		{http.MethodPost, "/api/v1/dashboard/widgets", `{"kind":"kpi"}`},
		{http.MethodDelete, "/api/v1/dashboard/widgets/00000000-0000-0000-0000-000000000001", ""},
	}
	for _, tc := range writeCases {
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
			t.Fatalf("%s %s nil collab expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Nil/empty graph hydration must be a safe no-op.
	h.hydrateBacklinkGraphTitles(context.Background(), nil)
	h.hydrateBacklinkGraphTitles(context.Background(), &modcollab.BacklinkGraph{})
}

func TestCollabRoutes_PG17_FullLifecycleACLAndHydration(t *testing.T) {
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := modcollab.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}

	collabSvc := modcollab.NewService(tk.Pool, tk.EventBus)
	tablesStore := tables.NewStore(tk.Pool)
	convSvc := conversations.NewService(conversations.NewPGStore(tk.Pool), nil, nil, nil)

	// Private project URI gate: any URI containing "secret-proj" is denied to non-owners.
	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Collab = collabSvc
	h.Approvals = tk.Approvals
	h.CheckURIProjectAccess = func(rCtx context.Context, rawURI string, _ bool) error {
		if strings.Contains(rawURI, "secret-proj") && httpx.CurrentUserID(rCtx) != tk.Owner.User.ID {
			return httpx.NewCodedError(http.StatusForbidden, "FORBIDDEN", "private project resource")
		}
		return nil
	}
	h.ResolveURITitle = func(rCtx context.Context, parsed extsdk.ResourceURI) string {
		switch parsed.Kind {
		case "table":
			if tws, tErr := tablesStore.GetTableWithSchema(rCtx, parsed.ResourceID); tErr == nil {
				return tws.Table.Name
			}
		case "conversation":
			if cv, cErr := convSvc.GetConversation(rCtx, parsed.ResourceID); cErr == nil {
				return cv.Title
			}
		case "project":
			return "Project-" + parsed.ResourceID
		}
		return ""
	}

	// Create spaces and users with granular ACLs.
	sp1 := tk.CreateSpace(t, "eng-collab", "Engineering Collab")
	sp2 := tk.CreateSpace(t, "fin-collab", "Finance Collab")

	writer1 := tk.CreateUser(t, "writer1", "writer1@test.local", "StrongPass!1234", "member")
	writer2 := tk.CreateUser(t, "writer2", "writer2@test.local", "StrongPass!1234", "member")
	reader := tk.CreateUser(t, "reader1", "reader1@test.local", "StrongPass!1234", "member")
	outsider := tk.CreateUser(t, "outsider1", "outsider1@test.local", "StrongPass!1234", "member")

	tk.GrantSpaceAccess(t, sp1.Slug, writer1.User.ID, "write")
	tk.GrantSpaceAccess(t, sp1.Slug, writer2.User.ID, "write")
	tk.GrantSpaceAccess(t, sp1.Slug, reader.User.ID, "read")
	tk.GrantSpaceAccess(t, sp2.Slug, outsider.User.ID, "write")

	// Seed real Table, Conversation, and Approval in sp1 to test real title hydration!
	tbl, err := tablesStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp1.ID,
		Name:      "BOM Pricing Table",
		CreatedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	conv, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp1.ID,
		OwnerID: tk.Owner.User.ID,
		Title:   "Architecture Review Thread",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	apv, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp1.ID,
		Kind:        "file_delete",
		RequestedBy: tk.Owner.User.ID,
		ContextSummary: json.RawMessage(`{"title":"Approve Q4 Spec Release"}`),
	})
	if err != nil {
		t.Fatalf("Approvals.Create: %v", err)
	}

	fileURI := "fdb://" + sp1.Slug + "/vfs/file/docs/design.md"
	tableURI := "fdb://" + sp1.Slug + "/base/table/" + tbl.Table.ID
	convURI := "fdb://" + sp1.Slug + "/chat/conversation/" + conv.ID
	apvURI := "fdb://" + sp1.Slug + "/core/approval/" + apv.ID
	projURI := "fdb://" + sp1.Slug + "/ext:projects/project/p42"
	secretURI := "fdb://" + sp1.Slug + "/vfs/file/secret-proj/hidden.md"

	// --- 1. BACKLINKS CRUD, ACL, PRIVATE FILTERING & TITLE HYDRATION ---
	t.Run("Backlinks_CRUD_ACL_And_Hydration", func(t *testing.T) {
		// Missing space -> 404
		resp, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/no-such-space/backlinks", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET missing space backlinks expected 404, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/no-such-space/backlinks", map[string]any{
			"from_uri": fileURI, "to_uri": tableURI,
		})
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("POST missing space backlinks expected 404, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/no-such-space/backlinks/00000000-0000-0000-0000-000000000001", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("DELETE missing space backlinks expected 404, got %d", resp.StatusCode)
		}

		// Outsider denied GET/POST/DELETE -> 403
		resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/backlinks", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider GET backlinks expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
			"from_uri": fileURI, "to_uri": tableURI,
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider POST backlinks expected 403, got %d", resp.StatusCode)
		}

		// Reader denied POST -> 403
		resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
			"from_uri": fileURI, "to_uri": tableURI,
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader POST backlinks expected 403, got %d", resp.StatusCode)
		}

		// Writer blocked by CheckURIProjectAccess on FromURI and ToURI -> 403
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
			"from_uri": secretURI, "to_uri": fileURI,
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer POST secret FromURI expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
			"from_uri": fileURI, "to_uri": secretURI,
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer POST secret ToURI expected 403, got %d", resp.StatusCode)
		}

		// Invalid URI -> 400
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
			"from_uri": "https://invalid.example/a", "to_uri": fileURI,
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("invalid URI POST expected 400, got %d", resp.StatusCode)
		}

		// Create rich links covering file, table, conversation, approval, custom project, and private secret link (as owner).
		createLink := func(actor testkernel.TestActor, from, to, rel string) modcollab.Backlink {
			t.Helper()
			r, body := tk.AuthRequest(t, actor, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/backlinks", map[string]any{
				"from_uri": from,
				"to_uri":   to,
				"relation": rel,
			})
			if r.StatusCode != http.StatusCreated {
				t.Fatalf("POST backlink %s -> %s expected 201, got %d: %s", from, to, r.StatusCode, body)
			}
			var bl modcollab.Backlink
			if err := json.Unmarshal(body, &bl); err != nil {
				t.Fatalf("unmarshal backlink: %v", err)
			}
			return bl
		}

		blFileToTable := createLink(writer1, fileURI, tableURI, "extracts_to")
		_ = createLink(writer1, convURI, fileURI, "discusses")
		_ = createLink(writer1, apvURI, fileURI, "approves")
		_ = createLink(writer1, projURI, fileURI, "tracks")
		_ = createLink(tk.Owner, secretURI, fileURI, "secret_in")
		_ = createLink(tk.Owner, fileURI, secretURI, "secret_out")

		// Reader querying secretURI directly -> 403
		resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/backlinks?uri="+url.QueryEscape(secretURI), nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader GET secretURI expected 403, got %d", resp.StatusCode)
		}
		// Invalid query URI -> 400
		resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/backlinks?uri=http://bad", nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("GET invalid query URI expected 400, got %d", resp.StatusCode)
		}

		// Reader fetches backlinks for fileURI -> secret edges/nodes MUST be filtered out, titles MUST be hydrated!
		resp, raw := tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/backlinks?uri="+url.QueryEscape(fileURI), nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET backlinks expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var graph struct {
			URI      string                `json:"uri"`
			Inbound  []modcollab.Backlink  `json:"inbound"`
			Outbound []modcollab.Backlink  `json:"outbound"`
			Nodes    []modcollab.GraphNode `json:"nodes"`
			Edges    []modcollab.GraphEdge `json:"edges"`
		}
		if err := json.Unmarshal(raw, &graph); err != nil {
			t.Fatalf("unmarshal graph: %v", err)
		}
		if len(graph.Outbound) != 1 || len(graph.Inbound) != 3 {
			t.Fatalf("expected 1 outbound (table) and 3 inbound (conv, apv, proj) with secret filtered out, got out=%d in=%d", len(graph.Outbound), len(graph.Inbound))
		}
		if graph.Outbound[0].FromTitle != "design.md" || graph.Outbound[0].ToTitle != "BOM Pricing Table" {
			t.Fatalf("expected hydrated file & table titles, got from=%q to=%q", graph.Outbound[0].FromTitle, graph.Outbound[0].ToTitle)
		}
		nodeTitles := make(map[string]string)
		for _, n := range graph.Nodes {
			if strings.Contains(n.URI, "secret-proj") {
				t.Fatalf("secret node leaked to reader: %+v", n)
			}
			nodeTitles[n.URI] = n.Title
		}
		if nodeTitles[convURI] != "Architecture Review Thread" {
			t.Fatalf("expected conversation title hydrated, got %q", nodeTitles[convURI])
		}
		if nodeTitles[projURI] != "Project-p42" {
			t.Fatalf("expected custom ResolveURITitle hydrated, got %q", nodeTitles[projURI])
		}
		if apv.Title != "" && nodeTitles[apvURI] != apv.Title {
			t.Fatalf("expected approval title %q hydrated, got %q", apv.Title, nodeTitles[apvURI])
		}

		// Owner sees ALL links including secret-proj edges.
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/backlinks?uri="+url.QueryEscape(fileURI), nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("owner GET backlinks expected 200, got %d", resp.StatusCode)
		}
		var ownerGraph struct {
			Inbound  []modcollab.Backlink `json:"inbound"`
			Outbound []modcollab.Backlink `json:"outbound"`
		}
		_ = json.Unmarshal(raw, &ownerGraph)
		if len(ownerGraph.Inbound) != 4 || len(ownerGraph.Outbound) != 2 {
			t.Fatalf("owner expected 4 inbound and 2 outbound, got in=%d out=%d", len(ownerGraph.Inbound), len(ownerGraph.Outbound))
		}

		// Reader cannot delete backlink -> 403
		resp, _ = tk.AuthRequest(t, reader, http.MethodDelete, "/api/v1/spaces/"+sp1.Slug+"/backlinks/"+blFileToTable.ID, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader DELETE backlink expected 403, got %d", resp.StatusCode)
		}
		// Writer deletes backlink -> 200, second delete -> 404
		resp, raw = tk.AuthRequest(t, writer1, http.MethodDelete, "/api/v1/spaces/"+sp1.Slug+"/backlinks/"+blFileToTable.ID, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), blFileToTable.ID) {
			t.Fatalf("writer DELETE backlink expected 200, got %d: %s", resp.StatusCode, raw)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodDelete, "/api/v1/spaces/"+sp1.Slug+"/backlinks/"+blFileToTable.ID, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("second DELETE backlink expected 404, got %d", resp.StatusCode)
		}
	})

	// --- 2. COMMENTS CRUD, THREADING, MENTIONS INBOX, ACL & AUTHORSHIP GUARD ---
	t.Run("Comments_Mentions_Resolve_And_AuthorshipGuard", func(t *testing.T) {
		// Missing space & outsider ACL -> 404 / 403
		resp, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/no-such-space/comments", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET missing space comments expected 404, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/comments", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider GET comments expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/comments", map[string]any{
			"target_uri": fileURI, "body": "reader cannot post",
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader POST comment expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/comments", map[string]any{
			"target_uri": secretURI, "body": "blocked secret",
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer1 POST secret comment expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/comments", map[string]any{
			"target_uri": "https://invalid", "body": "bad uri",
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("writer1 POST invalid URI comment expected 400, got %d", resp.StatusCode)
		}

		// Writer1 creates root comment mentioning reader
		resp, raw := tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/comments", map[string]any{
			"target_uri":  fileURI + "#L12",
			"body":        "Please review section 1 @reader1",
			"mentions":    []string{reader.User.ID},
			"anchor_json": map[string]any{"line": 12},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST comment expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var rootCm modcollab.Comment
		if err := json.Unmarshal(raw, &rootCm); err != nil {
			t.Fatalf("unmarshal root comment: %v", err)
		}

		// Owner creates a secret-project comment in sp1 mentioning reader (must be hidden from reader in space-wide list & mentions inbox!)
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp1.Slug+"/comments", map[string]any{
			"target_uri": secretURI,
			"body":       "Secret project mention @reader1",
			"mentions":   []string{reader.User.ID},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("owner POST secret comment expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var secretCm modcollab.Comment
		_ = json.Unmarshal(raw, &secretCm)

		// Outsider creates a comment in sp2 mentioning reader (reader has NO access to sp2 -> must be hidden from reader's mentions inbox!)
		resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/spaces/"+sp2.Slug+"/comments", map[string]any{
			"target_uri": "fdb://" + sp2.Slug + "/vfs/file/fin.xlsx",
			"body":       "Finance mention @reader1",
			"mentions":   []string{reader.User.ID},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("outsider POST sp2 comment expected 201, got %d", resp.StatusCode)
		}

		// Reader listing space-wide comments in sp1 sees ONLY rootCm (secretCm filtered out).
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/comments", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET space comments expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var listOut struct {
			Items []modcollab.Comment `json:"items"`
		}
		_ = json.Unmarshal(raw, &listOut)
		if len(listOut.Items) != 1 || listOut.Items[0].ID != rootCm.ID {
			t.Fatalf("expected only rootCm for reader, got %+v", listOut.Items)
		}
		// Reader querying secretURI directly -> 403
		resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/comments?uri="+url.QueryEscape(secretURI), nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader GET secretURI comments expected 403, got %d", resp.StatusCode)
		}

		// Reader's Mentions Inbox: filters out BOTH sp2 (inaccessible space) AND secretCm (private project)!
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/collab/mentions?only_open=true&limit=20", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET mentions expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var inboxOut struct {
			Items []modcollab.Comment `json:"items"`
		}
		_ = json.Unmarshal(raw, &inboxOut)
		if len(inboxOut.Items) != 1 || inboxOut.Items[0].ID != rootCm.ID {
			t.Fatalf("mentions inbox expected ONLY [rootCm], got %+v", inboxOut.Items)
		}

		// Mentionable users endpoint: outsider -> 403, missing space -> 404, reader -> 200
		resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/mentionable-users", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("outsider GET mentionable-users expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/no-such-space/mentionable-users", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("missing space GET mentionable-users expected 404, got %d", resp.StatusCode)
		}
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/spaces/"+sp1.Slug+"/mentionable-users?q=writer", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("reader GET mentionable-users expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var usersOut struct {
			Items []modcollab.MentionUser `json:"items"`
		}
		_ = json.Unmarshal(raw, &usersOut)
		if len(usersOut.Items) != 2 {
			t.Fatalf("expected 2 users matching 'writer', got %+v", usersOut.Items)
		}

		// Resolve / PATCH / DELETE ACL & Authorship checks:
		// Non-existent comment -> 404
		missingID := "00000000-0000-0000-0000-000000000999"
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/comments/"+missingID+"/resolve", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("resolve missing comment expected 404, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPatch, "/api/v1/comments/"+missingID, map[string]any{"body": "x"})
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("PATCH missing comment expected 404, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodDelete, "/api/v1/comments/"+missingID, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("DELETE missing comment expected 404, got %d", resp.StatusCode)
		}

		// Reader cannot resolve/PATCH/DELETE -> 403
		resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/comments/"+rootCm.ID+"/resolve", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader resolve expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, reader, http.MethodPatch, "/api/v1/comments/"+rootCm.ID, map[string]any{"body": "x"})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader PATCH expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, reader, http.MethodDelete, "/api/v1/comments/"+rootCm.ID, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("reader DELETE expected 403, got %d", resp.StatusCode)
		}

		// Writer1 blocked by CheckURIProjectAccess on secretCm resolve/PATCH/DELETE -> 403
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/comments/"+secretCm.ID+"/resolve", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer1 resolve secretCm expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodPatch, "/api/v1/comments/"+secretCm.ID, map[string]any{"body": "x"})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer1 PATCH secretCm expected 403, got %d", resp.StatusCode)
		}
		resp, _ = tk.AuthRequest(t, writer1, http.MethodDelete, "/api/v1/comments/"+secretCm.ID, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("writer1 DELETE secretCm expected 403, got %d", resp.StatusCode)
		}

		// REGRESSION TEST: writer2 (has space write, but NOT author and NOT admin) tries PATCH & DELETE on writer1's comment -> MUST return 403 Forbidden (never 500)!
		resp, raw = tk.AuthRequest(t, writer2, http.MethodPatch, "/api/v1/comments/"+rootCm.ID, map[string]any{"body": "hijack"})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("non-author writer2 PATCH expected 403 Forbidden, got %d: %s", resp.StatusCode, raw)
		}
		resp, raw = tk.AuthRequest(t, writer2, http.MethodDelete, "/api/v1/comments/"+rootCm.ID, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("non-author writer2 DELETE expected 403 Forbidden, got %d: %s", resp.StatusCode, raw)
		}

		// Author writer1 edits body -> 200
		resp, raw = tk.AuthRequest(t, writer1, http.MethodPatch, "/api/v1/comments/"+rootCm.ID, map[string]any{"body": "Updated section 1"})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("author PATCH expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var patched modcollab.Comment
		_ = json.Unmarshal(raw, &patched)
		if patched.Body != "Updated section 1" {
			t.Fatalf("expected updated body, got %q", patched.Body)
		}

		// Resolve rootCm -> 200, verify mentions inbox with only_open=true now returns empty!
		resp, raw = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/comments/"+rootCm.ID+"/resolve", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST resolve expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var resolved modcollab.Comment
		_ = json.Unmarshal(raw, &resolved)
		if resolved.ResolvedAt == nil {
			t.Fatalf("expected resolved_at populated")
		}
		resp, raw = tk.AuthRequest(t, reader, http.MethodGet, "/api/v1/collab/mentions?only_open=true", nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
			t.Fatalf("expected empty open mentions after resolve, got %d: %s", resp.StatusCode, raw)
		}

		// Owner (admin) deletes writer1's comment -> 200
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/comments/"+rootCm.ID, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), rootCm.ID) {
			t.Fatalf("owner DELETE comment expected 200, got %d: %s", resp.StatusCode, raw)
		}
	})

	// --- 3. DASHBOARD WIDGETS CRUD & USER ISOLATION ---
	t.Run("DashboardWidgets_CRUD_And_UserIsolation", func(t *testing.T) {
		resp, raw := tk.AuthRequest(t, writer1, http.MethodGet, "/api/v1/dashboard/widgets", nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
			t.Fatalf("GET empty widgets expected 200 [], got %d: %s", resp.StatusCode, raw)
		}

		// Create widget
		resp, raw = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/dashboard/widgets", map[string]any{
			"kind":        "recent_docs",
			"layout_json": map[string]any{"x": 0, "y": 0, "w": 6, "h": 4},
			"config_json": map[string]any{"limit": 10},
			"position":    1,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST widget expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var w modcollab.DashboardWidget
		if err := json.Unmarshal(raw, &w); err != nil || w.ID == "" {
			t.Fatalf("unmarshal widget: err=%v w=%+v", err, w)
		}

		// Update widget
		resp, raw = tk.AuthRequest(t, writer1, http.MethodPost, "/api/v1/dashboard/widgets", map[string]any{
			"id":          w.ID,
			"kind":        "recent_docs",
			"layout_json": map[string]any{"x": 2, "y": 0, "w": 8, "h": 4},
			"position":    0,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST update widget expected 200, got %d: %s", resp.StatusCode, raw)
		}

		// Cross-user overwrite by ID -> 409 Conflict
		resp, _ = tk.AuthRequest(t, reader, http.MethodPost, "/api/v1/dashboard/widgets", map[string]any{
			"id":   w.ID,
			"kind": "hijack",
		})
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("cross-user widget upsert expected 409, got %d", resp.StatusCode)
		}

		// Cross-user delete -> 404
		resp, _ = tk.AuthRequest(t, reader, http.MethodDelete, "/api/v1/dashboard/widgets/"+w.ID, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("cross-user widget delete expected 404, got %d", resp.StatusCode)
		}

		// List returns 1 widget
		resp, raw = tk.AuthRequest(t, writer1, http.MethodGet, "/api/v1/dashboard/widgets", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET widgets expected 200, got %d", resp.StatusCode)
		}
		var wList struct {
			Items []modcollab.DashboardWidget `json:"items"`
		}
		_ = json.Unmarshal(raw, &wList)
		if len(wList.Items) != 1 || wList.Items[0].ID != w.ID || wList.Items[0].Position != 0 {
			t.Fatalf("unexpected widgets list: %+v", wList.Items)
		}

		// Owner deletes widget -> 200
		resp, raw = tk.AuthRequest(t, writer1, http.MethodDelete, "/api/v1/dashboard/widgets/"+w.ID, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), w.ID) {
			t.Fatalf("DELETE widget expected 200, got %d: %s", resp.StatusCode, raw)
		}
	})

	// --- 4. HYDRATE INVALID URI EDGE CASE & NO-AUTH FALLBACK ---
	t.Run("HydrateInvalidURI_And_NoAuthFallback", func(t *testing.T) {
		g := &modcollab.BacklinkGraph{
			Nodes: []modcollab.GraphNode{{URI: "not-a-valid-uri"}, {URI: "fdb://" + sp1.Slug + "/vfs/file/plain.txt"}},
		}
		h.hydrateBacklinkGraphTitles(ctx, g)
		if g.Nodes[0].Title != "" || g.Nodes[1].Title != "plain.txt" {
			t.Fatalf("unexpected hydrated nodes: %+v", g.Nodes)
		}

		// Mount a router with Auth=nil to cover isAdmin=true fallback on PATCH & DELETE
		cm, err := collabSvc.CreateComment(ctx, modcollab.CreateCommentInput{
			OrgID:     tk.Org.ID,
			SpaceID:   sp1.ID,
			TargetURI: fileURI,
			AuthorID:  writer1.User.ID,
			Body:      "no-auth test",
		})
		if err != nil {
			t.Fatalf("CreateComment: %v", err)
		}
		noAuthRouter := mountBareCollabRouter(&Handler{
			Store:  tk.Store,
			Collab: collabSvc,
		})
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/comments/"+cm.ID, strings.NewReader(`{"body":"no-auth edited"}`))
		req.Header.Set("Content-Type", "application/json")
		noAuthRouter.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("no-auth PATCH expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		rec = httptest.NewRecorder()
		noAuthRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/comments/"+cm.ID, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("no-auth DELETE expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
	})
}
