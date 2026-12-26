package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

func TestWorkflowChunkAllowsPrincipal_FailClosedExternalConnectors(t *testing.T) {
	const spacePrincipal = "space:sp-1"

	cases := []struct {
		name     string
		provider string
		anchor   map[string]any
		want     bool
	}{
		{
			name:     "external connector nil anchor_meta fails closed",
			provider: "feishu",
			anchor:   nil,
			want:     false,
		},
		{
			name:     "external connector missing allowed_principals fails closed",
			provider: "notion",
			anchor:   map[string]any{"rel_path": "docs/spec.md"},
			want:     false,
		},
		{
			name:     "external connector nil allowed_principals fails closed",
			provider: "slack",
			anchor:   map[string]any{"allowed_principals": nil},
			want:     false,
		},
		{
			name:     "external connector empty allowed_principals fails closed",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []string{}},
			want:     false,
		},
		{
			name:     "external connector mismatched principal fails closed",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []any{"space:sp-other", "user:u-1"}},
			want:     false,
		},
		{
			name:     "external connector matching space principal allowed",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []any{"space:sp-1"}},
			want:     true,
		},
		{
			name:     "external connector wildcard principal allowed",
			provider: "notion",
			anchor:   map[string]any{"allowed_principals": []string{"*"}},
			want:     true,
		},
		{
			name:     "vfs chunk without allowed_principals delegates to PathACL filter",
			provider: "vfs",
			anchor:   map[string]any{"rel_path": "public/readme.md"},
			want:     true,
		},
		{
			name:     "kb chunk with explicit denied allowed_principals fails closed",
			provider: "kb",
			anchor:   map[string]any{"allowed_principals": []string{"user:u-secret"}},
			want:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := workflowChunkAllowsPrincipal(tc.provider, tc.anchor, spacePrincipal); got != tc.want {
				t.Fatalf("workflowChunkAllowsPrincipal(%q, %#v) = %v, want %v", tc.provider, tc.anchor, got, tc.want)
			}
		})
	}
}

func TestFilterWorkflowKBSearchHits_VFSRequiresACLFilterAndExternalFailClosed(t *testing.T) {
	ctx := context.Background()
	const (
		spaceID        = "11111111-1111-1111-1111-111111111111"
		spacePrincipal = "space:" + spaceID
	)

	hits := []contracts.ChunkSearchHit{
		{
			ID:             "vfs-public",
			SpaceID:        spaceID,
			SourceProvider: "vfs",
			SourceURI:      "fdb://sp/kb/doc/pub",
			AnchorMeta:     map[string]any{"rel_path": "public/a.md"},
			Content:        "public doc",
		},
		{
			ID:             "vfs-restricted",
			SpaceID:        spaceID,
			SourceProvider: "kb",
			SourceURI:      "fdb://sp/kb/doc/secret",
			AnchorMeta:     map[string]any{"rel_path": "hr/salaries.md"},
			Content:        "secret doc",
		},
		{
			ID:             "ext-missing-acl",
			SpaceID:        spaceID,
			SourceProvider: "feishu",
			SourceURI:      "fdb://sp/feishu/doc/no-acl",
			AnchorMeta:     map[string]any{"title": "missing allowed_principals"},
			Content:        "external missing acl",
		},
		{
			ID:             "ext-allowed",
			SpaceID:        spaceID,
			SourceProvider: "notion",
			SourceURI:      "fdb://sp/notion/doc/ok",
			AnchorMeta:     map[string]any{"allowed_principals": []any{spacePrincipal}},
			Content:        "external allowed",
		},
	}

	// 1. Without SetKBHitACLFilter: VFS/KB hits MUST be dropped fail-closed; external hit without allowed_principals dropped;
	// only external hit with explicit matching allowed_principals passes.
	svcNoFilter := NewService(nil, nil, nil)
	gotNoFilter, err := svcNoFilter.filterWorkflowKBSearchHits(ctx, spaceID, spacePrincipal, hits, 10)
	if err != nil {
		t.Fatalf("filterWorkflowKBSearchHits without filter: %v", err)
	}
	if len(gotNoFilter) != 1 || gotNoFilter[0].ID != "ext-allowed" {
		t.Fatalf("expected only ext-allowed when ACL filter is nil, got %+v", gotNoFilter)
	}

	// 2. With SetKBHitACLFilter: PathACL drops restricted VFS doc and allows public VFS doc;
	// external doc without allowed_principals is STILL dropped fail-closed.
	svcWithFilter := NewService(nil, nil, nil)
	svcWithFilter.SetKBHitACLFilter(func(_ context.Context, gotSpace string, principals []string, in []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error) {
		if gotSpace != spaceID || len(principals) != 1 || principals[0] != spacePrincipal {
			t.Fatalf("unexpected filter args: space=%q principals=%v", gotSpace, principals)
		}
		var out []contracts.ChunkSearchHit
		for _, h := range in {
			if h.ID == "vfs-restricted" {
				continue
			}
			out = append(out, h)
		}
		return out, nil
	})
	gotFiltered, err := svcWithFilter.filterWorkflowKBSearchHits(ctx, spaceID, spacePrincipal, hits, 10)
	if err != nil {
		t.Fatalf("filterWorkflowKBSearchHits with filter: %v", err)
	}
	if len(gotFiltered) != 2 || gotFiltered[0].ID != "vfs-public" || gotFiltered[1].ID != "ext-allowed" {
		t.Fatalf("expected [vfs-public, ext-allowed], got %+v", gotFiltered)
	}

	// 3. ACL filter error propagates fail-closed.
	svcErrFilter := NewService(nil, nil, nil)
	svcErrFilter.SetKBHitACLFilter(func(context.Context, string, []string, []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error) {
		return nil, errors.New("acl db unavailable")
	})
	if _, err := svcErrFilter.filterWorkflowKBSearchHits(ctx, spaceID, spacePrincipal, hits, 10); err == nil {
		t.Fatalf("expected ACL filter error to propagate fail-closed")
	}
}

func TestExecuteKBSearchStep_ExecutorPath_FailClosedACL(t *testing.T) {
	ctx := context.Background()
	const (
		orgID          = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
		otherOrgID     = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
		spaceID        = "11111111-1111-1111-1111-111111111111"
		spacePrincipal = "space:" + spaceID
	)

	rawExecutorHits := []map[string]any{
		{
			"id":              "vfs-public",
			"space_id":        spaceID,
			"source_provider": "vfs",
			"source_kind":     "file",
			"source_uri":      "fdb://sp/kb/doc/pub",
			"snippet":         "public handbook",
			"anchor_meta":     map[string]any{"rel_path": "public/readme.md"},
			"score":           0.95,
		},
		{
			"id":              "vfs-restricted",
			"space_id":        spaceID,
			"source_provider": "vfs",
			"source_kind":     "file",
			"source_uri":      "fdb://sp/kb/doc/secret",
			"snippet":         "confidential salaries",
			"anchor_meta":     map[string]any{"rel_path": "hr/salaries.md"},
			"score":           0.94,
		},
		{
			"id":              "ext-missing-acl",
			"space_id":        spaceID,
			"source_provider": "feishu",
			"source_kind":     "doc",
			"source_uri":      "fdb://sp/feishu/doc/no-acl",
			"snippet":         "feishu doc without allowed_principals",
			"anchor_meta":     map[string]any{"title": "no-acl"},
			"score":           0.93,
		},
		{
			"id":              "ext-empty-acl",
			"space_id":        spaceID,
			"source_provider": "notion",
			"source_kind":     "doc",
			"source_uri":      "fdb://sp/notion/doc/empty-acl",
			"snippet":         "notion doc with empty allowed_principals",
			"anchor_meta":     map[string]any{"allowed_principals": []any{}},
			"score":           0.92,
		},
		{
			"id":              "ext-allowed",
			"space_id":        spaceID,
			"source_provider": "notion",
			"source_kind":     "doc",
			"source_uri":      "fdb://sp/notion/doc/ok",
			"snippet":         "notion doc explicitly allowed for space",
			"anchor_meta":     map[string]any{"allowed_principals": []any{spacePrincipal}},
			"score":           0.91,
		},
	}

	exec := ActionExecutorFuncs{
		KBSearchFunc: func(_ context.Context, _ StepContext, _ json.RawMessage) (json.RawMessage, error) {
			return json.Marshal(map[string]any{
				"query":   "handbook",
				"count":   len(rawExecutorHits),
				"hits":    rawExecutorHits,
				"summary": "unfiltered summary",
				"mode":    "kernel",
			})
		},
	}

	sc := StepContext{OrgID: orgID, SpaceID: spaceID}
	stepCfg := json.RawMessage(`{"query":"handbook","top_k":10}`)

	decodeHitIDs := func(t *testing.T, raw json.RawMessage) ([]string, string) {
		t.Helper()
		var out struct {
			Count   int    `json:"count"`
			Summary string `json:"summary"`
			Hits    []struct {
				ID string `json:"id"`
			} `json:"hits"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal executeKBSearchStep output: %v", err)
		}
		if out.Count != len(out.Hits) {
			t.Fatalf("count mismatch: count=%d len(hits)=%d", out.Count, len(out.Hits))
		}
		ids := make([]string, 0, len(out.Hits))
		for _, h := range out.Hits {
			ids = append(ids, h.ID)
		}
		return ids, out.Summary
	}

	// 1. Without SetKBHitACLFilter: KBSearchExecutor path MUST NOT short-circuit; VFS hits and
	// external hits with missing/empty allowed_principals are all dropped fail-closed.
	svcNoFilter := NewService(nil, exec, nil)
	rawNoFilter, err := svcNoFilter.executeKBSearchStep(ctx, sc, stepCfg)
	if err != nil {
		t.Fatalf("executeKBSearchStep without filter: %v", err)
	}
	idsNoFilter, summaryNoFilter := decodeHitIDs(t, rawNoFilter)
	if len(idsNoFilter) != 1 || idsNoFilter[0] != "ext-allowed" {
		t.Fatalf("expected only [ext-allowed] without ACL filter, got %v", idsNoFilter)
	}
	if strings.Contains(summaryNoFilter, "confidential salaries") {
		t.Fatalf("restricted content leaked into summary: %q", summaryNoFilter)
	}

	// 2. With SetKBHitACLFilter: restricted VFS doc and external docs with missing/empty
	// allowed_principals are dropped; authorized VFS + authorized external pass cleanly.
	svcWithFilter := NewService(nil, exec, nil)
	svcWithFilter.SetKBHitACLFilter(func(_ context.Context, gotSpace string, principals []string, in []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error) {
		if gotSpace != spaceID || len(principals) == 0 || principals[0] != spacePrincipal {
			t.Fatalf("unexpected filter args: space=%q principals=%v", gotSpace, principals)
		}
		out := make([]contracts.ChunkSearchHit, 0, len(in))
		for _, h := range in {
			if h.ID == "vfs-restricted" {
				continue
			}
			out = append(out, h)
		}
		return out, nil
	})
	rawWithFilter, err := svcWithFilter.executeKBSearchStep(ctx, sc, stepCfg)
	if err != nil {
		t.Fatalf("executeKBSearchStep with filter: %v", err)
	}
	idsWithFilter, summaryWithFilter := decodeHitIDs(t, rawWithFilter)
	if len(idsWithFilter) != 2 || idsWithFilter[0] != "vfs-public" || idsWithFilter[1] != "ext-allowed" {
		t.Fatalf("expected [vfs-public, ext-allowed], got %v", idsWithFilter)
	}
	if strings.Contains(summaryWithFilter, "confidential salaries") || strings.Contains(summaryWithFilter, "feishu doc") {
		t.Fatalf("blocked hit leaked into summary: %q", summaryWithFilter)
	}

	// 3. Cross-org caller in context fails closed with 0 hits.
	crossOrgCtx := coreauth.WithPrincipal(ctx, coreauth.Principal{
		Org:  coreauth.Organization{ID: otherOrgID},
		User: coreauth.User{ID: "user-cross"},
	})
	rawCrossOrg, err := svcWithFilter.executeKBSearchStep(crossOrgCtx, sc, stepCfg)
	if err != nil {
		t.Fatalf("executeKBSearchStep cross-org: %v", err)
	}
	idsCrossOrg, _ := decodeHitIDs(t, rawCrossOrg)
	if len(idsCrossOrg) != 0 {
		t.Fatalf("expected 0 hits for cross-org caller, got %v", idsCrossOrg)
	}
}
