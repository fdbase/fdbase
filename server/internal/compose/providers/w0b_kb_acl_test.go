package providers

import (
	"testing"

	"github.com/fdbase/fdbase/server/internal/modules/kb"
)

func TestComposeAnchorAllowsPrincipals_FailClosedExternalConnectors(t *testing.T) {
	principals := []string{"space:sp-1", "user:u-1", "org:org-1"}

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
			anchor:   map[string]any{"rel_path": "page.md"},
			want:     false,
		},
		{
			name:     "external connector nil allowed_principals fails closed",
			provider: "confluence",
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
			name:     "external connector matching user principal allowed",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []any{"user:u-1"}},
			want:     true,
		},
		{
			name:     "external connector mismatched principal denied",
			provider: "feishu",
			anchor:   map[string]any{"allowed_principals": []string{"user:u-other"}},
			want:     false,
		},
		{
			name:     "external connector wildcard allowed",
			provider: "notion",
			anchor:   map[string]any{"allowed_principals": []string{"*"}},
			want:     true,
		},
		{
			name:     "vfs chunk without allowed_principals defers to PathACL",
			provider: kb.SourceProviderVFS,
			anchor:   map[string]any{"rel_path": "docs/a.md"},
			want:     true,
		},
		{
			name:     "kb chunk with mismatched allowed_principals denied",
			provider: "kb",
			anchor:   map[string]any{"allowed_principals": []string{"user:u-other"}},
			want:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := composeAnchorAllowsPrincipals(tc.provider, tc.anchor, principals); got != tc.want {
				t.Fatalf("composeAnchorAllowsPrincipals(%q, %#v) = %v, want %v", tc.provider, tc.anchor, got, tc.want)
			}
		})
	}
}
