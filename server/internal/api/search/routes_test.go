package search_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"testing"

	apisearch "github.com/realchendahuang/fdbase/server/internal/api/search"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubSearchProv struct {
	name string
	hits []extsdk.SearchHit
}

func (p stubSearchProv) SearchProviderName() string { return p.name }

func (p stubSearchProv) Search(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	allowed := make(map[string]bool, len(q.SpaceSlugs))
	for _, s := range q.SpaceSlugs {
		allowed[s] = true
	}
	var out []extsdk.SearchHit
	for _, h := range p.hits {
		if h.SpaceSlug != "" && !allowed[h.SpaceSlug] {
			continue
		}
		out = append(out, h)
	}
	return &extsdk.SearchResponse{Hits: out}, nil
}

type stubResolver struct {
	provider string
	title    string
	summary  string
	route    string
}

func (r stubResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == r.provider && uri.Kind == "widget"
}

func (r stubResolver) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if uri.ResourceID == "missing" {
		return nil, nil
	}
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     r.title,
		Kind:      "widget",
		Provider:  r.provider,
		SpaceSlug: uri.Space,
		Summary:   r.summary,
		Metadata: providers.SetResolveRouteHint(map[string]any{
			"widget_id": uri.ResourceID,
		}, r.route),
	}, nil
}

func TestSearchAPI_NewTestKernel_FederatedSearchAndResolveACL(t *testing.T) {
	handler := &apisearch.Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	ctx := context.Background()

	if err := collab.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}
	collabSvc := collab.NewService(k.Pool, k.EventBus)

	spPublic := k.CreateSpace(t, "pub-space", "Public Space")
	spSecret := k.CreateSpace(t, "sec-space", "Secret Space")

	member := k.CreateUser(t, "alice", "alice@search.local", "AlicePass!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, spPublic.Slug, member.User.ID, auth.PermRead)

	// Register a dynamic search provider & resource resolver in Cordis Container.
	scope := k.Container.RootScope().Fork("plugin:widget-demo", extsdk.ScopeLevelHost)
	scope.RegisterSearchProvider(stubSearchProv{
		name: "widget-demo",
		hits: []extsdk.SearchHit{
			{
				URI:       "fdb://pub-space/widget-demo/widget/w-1",
				Title:     "Alpha Widget",
				Snippet:   "visible to alice",
				Kind:      "widget",
				Provider:  "widget-demo",
				SpaceSlug: spPublic.Slug,
				Score:     0.91,
			},
			{
				URI:       "fdb://sec-space/widget-demo/widget/w-2",
				Title:     "Secret Widget",
				Snippet:   "hidden from alice",
				Kind:      "widget",
				Provider:  "widget-demo",
				SpaceSlug: spSecret.Slug,
				Score:     0.99,
			},
		},
	})
	scope.RegisterResolver([]string{"widget-demo"}, stubResolver{
		provider: "widget-demo",
		title:    "Alpha Widget",
		summary:  "detailed widget summary",
		route:    "/widgets/w-1",
	})

	// Seed collab backlink + comment for Alpha Widget URI so resolve returns real counts.
	targetURI := "fdb://pub-space/widget-demo/widget/w-1"
	if _, err := collabSvc.CreateComment(ctx, collab.CreateCommentInput{
		OrgID:     k.Org.ID,
		SpaceID:   spPublic.ID,
		TargetURI: targetURI,
		AuthorID:  k.Owner.User.ID,
		Body:      "Looks great on Alpha Widget",
	}); err != nil {
		t.Fatalf("CreateComment: %v", err)
	}
	if _, err := collabSvc.AddBacklink(ctx, collab.AddBacklinkInput{
		SpaceID:  spPublic.ID,
		FromURI:  "fdb://pub-space/vfs/file/spec.md",
		ToURI:    targetURI,
		Relation: "references",
	}); err != nil {
		t.Fatalf("AddBacklink: %v", err)
	}

	// Register an extension panel + action matching widget-demo URIs.
	if err := k.ExtRegistry.RegisterManifest(&extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "com.fdbase.test.widget-inspector",
		Slug:          "widget-inspector",
		Name:          map[string]string{"en": "Widget Inspector"},
		Version:       "1.0.0",
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierDeclarative, Transport: extsdk.TransportNone},
		Contributes: extsdk.Contributes{
			UI: &extsdk.UIContributions{
				Panels: []extsdk.UIPanelContribution{{
					ID:         "inspector-panel",
					URIPattern: "fdb://*/widget-demo/widget/*",
					Entry:      "panels/inspector.js",
					Title:      map[string]string{"en": "Inspector"},
				}},
				Actions: []extsdk.UIActionContribution{{
					ID:     "refresh-widget",
					Target: "fdb://*/widget-demo/widget/*",
					Label:  map[string]string{"en": "Refresh"},
				}},
			},
		},
	}, nil); err != nil {
		t.Fatalf("ExtRegistry.RegisterManifest: %v", err)
	}

	handler.Service = &compose.SearchService{
		Auth:        k.Auth,
		Store:       k.Store,
		Container:   k.Container,
		ExtRegistry: k.ExtRegistry,
		Collab:      collabSvc,
	}

	// 1. Unauthenticated /api/v1/search -> 401
	resp, _ := k.DoRequest(t, http.MethodGet, "/api/v1/search?q=widget", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth search, got %d", resp.StatusCode)
	}

	// 2. Owner sees both public and secret space hits.
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/search?q=widget&limit=10", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner search status=%d body=%s", resp.StatusCode, string(raw))
	}
	var ownerRes struct {
		Query  string                                `json:"query"`
		Total  int                                   `json:"total"`
		Counts map[string]int                        `json:"counts"`
		Groups map[string][]compose.GlobalSearchItem `json:"groups"`
		Items  []compose.GlobalSearchItem            `json:"items"`
	}
	if err := json.Unmarshal(raw, &ownerRes); err != nil {
		t.Fatalf("unmarshal owner search: %v", err)
	}
	if ownerRes.Query != "widget" || ownerRes.Total != 3 || ownerRes.Counts["extensions"] != 2 || ownerRes.Counts["comments"] != 1 {
		t.Fatalf("expected owner to see 3 hits (2 extensions + 1 comment), got %+v", ownerRes)
	}

	// 3. Member only sees pub-space hits (1 comment + 1 extension), NEVER sec-space hit (permission-first!).
	resp, raw = k.AuthRequest(t, member, http.MethodGet, "/api/v1/search?q=widget&limit=10", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member search status=%d body=%s", resp.StatusCode, string(raw))
	}
	var memberRes struct {
		Total  int                        `json:"total"`
		Counts map[string]int             `json:"counts"`
		Items  []compose.GlobalSearchItem `json:"items"`
	}
	if err := json.Unmarshal(raw, &memberRes); err != nil {
		t.Fatalf("unmarshal member search: %v", err)
	}
	if memberRes.Total != 2 || memberRes.Counts["extensions"] != 1 || memberRes.Counts["comments"] != 1 {
		t.Fatalf("expected member to see 2 pub-space hits (1 ext + 1 comment), got %+v", memberRes)
	}
	for _, it := range memberRes.Items {
		if it.SpaceSlug != spPublic.Slug {
			t.Fatalf("ACL leak: member received hit from space %q: %+v", it.SpaceSlug, it)
		}
	}

	// 4. Member explicitly requesting sec-space -> 403 Forbidden.
	resp, _ = k.AuthRequest(t, member, http.MethodGet, "/api/v1/search?q=widget&space="+spSecret.Slug, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member searching secret space, got %d", resp.StatusCode)
	}

	// 5. Unknown space -> 404 Not Found.
	resp, _ = k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/search?q=widget&space=no-such-space", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown space, got %d", resp.StatusCode)
	}

	// 6. GET /api/v1/resources/resolve for authorized URI returns full metadata, backlinks, comments, panels & actions.
	resp, raw = k.AuthRequest(t, member, http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(targetURI), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member resolve status=%d body=%s", resp.StatusCode, string(raw))
	}
	var resolved struct {
		URI               string `json:"uri"`
		Found             bool   `json:"found"`
		Kind              string `json:"kind"`
		Title             string `json:"title"`
		Snippet           string `json:"snippet"`
		SpaceID           string `json:"space_id"`
		SpaceSlug         string `json:"space_slug"`
		SpaceName         string `json:"space_name"`
		RouteHint         string `json:"route_hint"`
		BacklinksCount    int    `json:"backlinks_count"`
		InboundBacklinks  int    `json:"inbound_backlinks"`
		OutboundBacklinks int    `json:"outbound_backlinks"`
		CommentsCount     int    `json:"comments_count"`
		Panels            []any  `json:"panels"`
		Actions           []any  `json:"actions"`
	}
	if err := json.Unmarshal(raw, &resolved); err != nil {
		t.Fatalf("unmarshal resolve: %v", err)
	}
	if !resolved.Found || resolved.Title != "Alpha Widget" || resolved.RouteHint != "/widgets/w-1" {
		t.Fatalf("unexpected resolved payload: %+v", resolved)
	}
	if resolved.SpaceID != spPublic.ID || resolved.SpaceSlug != spPublic.Slug || resolved.SpaceName != spPublic.Name {
		t.Fatalf("space fields mismatch: %+v", resolved)
	}
	if resolved.InboundBacklinks != 1 || resolved.BacklinksCount != 1 || resolved.CommentsCount != 1 {
		t.Fatalf("expected 1 inbound backlink and 1 comment, got %+v", resolved)
	}
	if len(resolved.Panels) != 1 || len(resolved.Actions) != 1 {
		t.Fatalf("expected 1 panel and 1 action, got panels=%d actions=%d", len(resolved.Panels), len(resolved.Actions))
	}

	// 7. Resolve unknown item in accessible space -> 200 with found=false.
	resp, raw = k.AuthRequest(t, member, http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape("fdb://pub-space/widget-demo/widget/missing"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resolve missing item status=%d body=%s", resp.StatusCode, string(raw))
	}
	var missingRes struct {
		Found bool `json:"found"`
	}
	_ = json.Unmarshal(raw, &missingRes)
	if missingRes.Found {
		t.Fatalf("expected found=false for missing item")
	}

	// 8. Resolve in forbidden space -> 403 Forbidden.
	resp, _ = k.AuthRequest(t, member, http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape("fdb://sec-space/widget-demo/widget/w-2"), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 resolving secret space URI, got %d", resp.StatusCode)
	}

	// 9. Resolve invalid URI -> 400 Bad Request; too-short URI -> 422 Unprocessable Entity.
	resp, _ = k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape("https://example.com/not-fdb"), nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-fdb URI, got %d", resp.StatusCode)
	}
	resp, _ = k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/resources/resolve?uri=short", nil)
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for short URI, got %d", resp.StatusCode)
	}
}
