package workflowexec

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
)

type stubChunkIndexStore struct {
	contracts.ChunkIndexStore
	lastQuery contracts.ChunkSearchQuery
	hits      []contracts.ChunkSearchHit
}

func (s *stubChunkIndexStore) HasPGVector(context.Context) bool { return false }
func (s *stubChunkIndexStore) SetPGVectorAvailable(bool)        {}
func (s *stubChunkIndexStore) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.lastQuery = q
	return s.hits, nil
}

func TestHardenedExecutor_KBSearch_EnforcesNonNilPrincipalsAndFailClosedACL(t *testing.T) {
	ctx := context.Background()
	const (
		orgID          = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
		otherOrgID     = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
		spaceID        = "11111111-1111-1111-1111-111111111111"
		userID         = "22222222-2222-2222-2222-222222222222"
		deptID         = "33333333-3333-3333-3333-333333333333"
		spacePrincipal = "space:" + spaceID
	)

	stubIdx := &stubChunkIndexStore{
		hits: []contracts.ChunkSearchHit{
			{
				ID:             "vfs-doc",
				SpaceID:        spaceID,
				SourceProvider: "vfs",
				SourceKind:     "file",
				SourceURI:      "fdb://sp/kb/doc/pub",
				HeadingPath:    "public/guide.md",
				Content:        "public onboarding guide",
				AnchorMeta:     map[string]any{"rel_path": "public/guide.md"},
				Score:          0.95,
			},
			{
				ID:             "ext-missing-acl",
				SpaceID:        spaceID,
				SourceProvider: "feishu",
				SourceKind:     "doc",
				SourceURI:      "fdb://sp/feishu/doc/no-acl",
				Content:        "external missing allowed_principals",
				AnchorMeta:     map[string]any{"title": "no-acl"},
				Score:          0.92,
			},
			{
				ID:             "ext-empty-acl",
				SpaceID:        spaceID,
				SourceProvider: "notion",
				SourceKind:     "doc",
				SourceURI:      "fdb://sp/notion/doc/empty-acl",
				Content:        "external empty allowed_principals",
				AnchorMeta:     map[string]any{"allowed_principals": []any{}},
				Score:          0.91,
			},
			{
				ID:             "ext-user-only",
				SpaceID:        spaceID,
				SourceProvider: "notion",
				SourceKind:     "doc",
				SourceURI:      "fdb://sp/notion/doc/user-only",
				Content:        "restricted to specific user",
				AnchorMeta:     map[string]any{"allowed_principals": []any{"user:" + userID}},
				Score:          0.90,
			},
			{
				ID:             "ext-space-allowed",
				SpaceID:        spaceID,
				SourceProvider: "feishu",
				SourceKind:     "doc",
				SourceURI:      "fdb://sp/feishu/doc/space-ok",
				Content:        "space-wide feishu doc",
				AnchorMeta:     map[string]any{"allowed_principals": []any{spacePrincipal}},
				Score:          0.89,
			},
		},
	}

	searchSvc := kb.NewSearchServiceWithIndex(nil, stubIdx)
	exec := BuildHardenedV2Executor(Deps{KBSearch: searchSvc})
	sc := workflows.StepContext{OrgID: orgID, SpaceID: spaceID}
	stepCfg := json.RawMessage(`{"query":"guide","top_k":10}`)

	type hitView struct {
		ID         string         `json:"id"`
		SpaceID    string         `json:"space_id"`
		AnchorMeta map[string]any `json:"anchor_meta"`
	}
	decode := func(t *testing.T, raw json.RawMessage) []hitView {
		t.Helper()
		var out struct {
			Hits []hitView `json:"hits"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal KBSearch output: %v", err)
		}
		return out.Hits
	}

	// 1. Headless workflow (no user principal in ctx): passes ["space:<id>"], drops ext-missing-acl,
	// ext-empty-acl, and ext-user-only; returns vfs-doc + ext-space-allowed with space_id & anchor_meta.
	rawHeadless, err := exec.KBSearch(ctx, sc, stepCfg)
	if err != nil {
		t.Fatalf("KBSearch headless: %v", err)
	}
	if len(stubIdx.lastQuery.AllowedPrincipals) != 1 || stubIdx.lastQuery.AllowedPrincipals[0] != spacePrincipal {
		t.Fatalf("expected AllowedPrincipals=[%s], got %#v", spacePrincipal, stubIdx.lastQuery.AllowedPrincipals)
	}
	headlessHits := decode(t, rawHeadless)
	if len(headlessHits) != 2 || headlessHits[0].ID != "vfs-doc" || headlessHits[1].ID != "ext-space-allowed" {
		t.Fatalf("unexpected headless hits: %+v", headlessHits)
	}
	if headlessHits[0].SpaceID != spaceID || headlessHits[0].AnchorMeta["rel_path"] != "public/guide.md" {
		t.Fatalf("expected space_id and anchor_meta propagated for first-line ACL filter, got %+v", headlessHits[0])
	}

	// 2. Authenticated caller in same org: passes space + user + dept principals so ext-user-only passes,
	// while ext-missing-acl and ext-empty-acl remain blocked fail-closed.
	dept := deptID
	authCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: orgID},
		User: auth.User{ID: userID, DepartmentID: &dept},
	})
	rawAuth, err := exec.KBSearch(authCtx, sc, stepCfg)
	if err != nil {
		t.Fatalf("KBSearch authenticated: %v", err)
	}
	if len(stubIdx.lastQuery.AllowedPrincipals) != 3 {
		t.Fatalf("expected 3 principals (space, user, dept), got %#v", stubIdx.lastQuery.AllowedPrincipals)
	}
	authHits := decode(t, rawAuth)
	if len(authHits) != 3 || authHits[0].ID != "vfs-doc" || authHits[1].ID != "ext-user-only" || authHits[2].ID != "ext-space-allowed" {
		t.Fatalf("unexpected authenticated hits: %+v", authHits)
	}

	// 3. Cross-org caller: resolveWorkflowKBSearchPrincipals returns non-nil empty []string{},
	// triggering fail-closed empty return in kb.SearchService.Search without querying index.
	crossOrgCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: otherOrgID},
		User: auth.User{ID: userID},
	})
	rawCrossOrg, err := exec.KBSearch(crossOrgCtx, sc, stepCfg)
	if err != nil {
		t.Fatalf("KBSearch cross-org: %v", err)
	}
	crossOrgHits := decode(t, rawCrossOrg)
	if len(crossOrgHits) != 0 {
		t.Fatalf("expected 0 hits for cross-org caller (fail-closed), got %+v", crossOrgHits)
	}
}
