package drivers

import (
	"errors"
	"strings"
	"testing"
)

func TestPluginCASBlobKey_ValidationAndIsolation(t *testing.T) {
	validDigest := strings.Repeat("a", 64)
	key, err := PluginCASBlobKey("org-123", "ext-mail-archive", strings.ToUpper(validDigest))
	if err != nil {
		t.Fatalf("PluginCASBlobKey valid: %v", err)
	}
	want := "blobs/org-123/ext/ext-mail-archive/aa/" + validDigest
	if key != want {
		t.Fatalf("PluginCASBlobKey = %q, want %q", key, want)
	}
	if key == CASBlobKey("org-123", validDigest) {
		t.Fatalf("plugin CAS key must never collide with core space CASBlobKey")
	}

	badCases := []struct {
		name   string
		org    string
		slug   string
		digest string
	}{
		{"empty_org", "", "ext-a", validDigest},
		{"traversal_org", "../other", "ext-a", validDigest},
		{"slash_org", "org/a", "ext-a", validDigest},
		{"empty_slug", "org-1", "", validDigest},
		{"uppercase_slug", "org-1", "Ext-A", validDigest},
		{"traversal_slug", "org-1", "../kb", validDigest},
		{"short_digest", "org-1", "ext-a", "deadbeef"},
		{"non_hex_digest", "org-1", "ext-a", strings.Repeat("z", 64)},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := PluginCASBlobKey(tc.org, tc.slug, tc.digest); !errors.Is(err, ErrInvalidPath) {
				t.Fatalf("expected ErrInvalidPath for %+v, got %v", tc, err)
			}
		})
	}
}
