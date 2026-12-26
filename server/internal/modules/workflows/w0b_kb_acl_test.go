package workflows

import (
	"context"
	"errors"
	"testing"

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
