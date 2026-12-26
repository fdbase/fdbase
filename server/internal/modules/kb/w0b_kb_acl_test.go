package kb

import (
	"context"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

func TestAnchorMetaAllowsPrincipalSet_FailClosedExternalConnectors(t *testing.T) {
	principalSet := map[string]struct{}{
		"space:sp-1": {},
		"user:u-1":   {},
	}

	cases := []struct {
		name     string
		provider string
		anchor   map[string]any
		want     bool
	}{
		{
			name:     "external connector nil anchor fails closed",
			provider: "feishu",
			anchor:   nil,
			want:     false,
		},
		{
			name:     "external connector missing allowed_principals fails closed",
			provider: "notion",
			anchor:   map[string]any{"title": "spec"},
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
			name:     "external connector mismatched principal denied",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []any{"user:u-other"}},
			want:     false,
		},
		{
			name:     "external connector matching principal allowed",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []any{"user:u-1"}},
			want:     true,
		},
		{
			name:     "external connector wildcard allowed",
			provider: "notion",
			anchor:   map[string]any{"allowed_principals": []string{"*"}},
			want:     true,
		},
		{
			name:     "vfs chunk without allowed_principals defers to space_file_fts",
			provider: SourceProviderVFS,
			anchor:   map[string]any{"rel_path": "docs/a.md"},
			want:     true,
		},
		{
			name:     "kb chunk without allowed_principals defers to space_file_fts",
			provider: "kb",
			anchor:   nil,
			want:     true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := anchorMetaAllowsPrincipalSet(tc.provider, tc.anchor, principalSet); got != tc.want {
				t.Fatalf("anchorMetaAllowsPrincipalSet(%q, %#v) = %v, want %v", tc.provider, tc.anchor, got, tc.want)
			}
		})
	}
}

func TestFilterChunkHitsForPrincipals_ExternalConnectorFailClosed(t *testing.T) {
	svc := NewSearchService(nil)
	hits := []contracts.ChunkSearchHit{
		{
			ID:             "ext-missing",
			SpaceID:        "sp-1",
			SourceProvider: "feishu",
			AnchorMeta:     map[string]any{"title": "no acl"},
		},
		{
			ID:             "ext-nil-meta",
			SpaceID:        "sp-1",
			SourceProvider: "notion",
			AnchorMeta:     nil,
		},
		{
			ID:             "ext-denied",
			SpaceID:        "sp-1",
			SourceProvider: "feishu",
			AnchorMeta:     map[string]any{"allowed_principals": []string{"user:u-other"}},
		},
		{
			ID:             "ext-allowed",
			SpaceID:        "sp-1",
			SourceProvider: "feishu",
			AnchorMeta:     map[string]any{"allowed_principals": []string{"space:sp-1"}},
		},
	}

	got, err := svc.FilterChunkHitsForPrincipals(context.Background(), []string{"sp-1"}, []string{"space:sp-1"}, hits)
	if err != nil {
		t.Fatalf("FilterChunkHitsForPrincipals: %v", err)
	}
	if len(got) != 1 || got[0].ID != "ext-allowed" {
		t.Fatalf("expected only ext-allowed, got %+v", got)
	}
}
