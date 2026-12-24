package kb

import (
	"reflect"
	"sort"
	"strings"
	"testing"
)

func TestVFSPathNormalizeAndHelpersParity(t *testing.T) {
	validCases := []struct {
		raw      string
		wantNorm string
		wantAnc  []string
		wantLike string
	}{
		{"", "", nil, ""},
		{".", "", nil, ""},
		{"/", "", nil, ""},
		{"   ", "", nil, ""},
		{" / ", "", nil, ""},
		{"a", "a", nil, "a"},
		{"a/b/", "a/b", []string{"a"}, "a/b"},
		{"a/b//", "a/b", []string{"a"}, "a/b"},
		{"  a/b/c/d  ", "a/b/c/d", []string{"a", "a/b", "a/b/c"}, "a/b/c/d"},
		{`win\dir\sub\file.md`, "win/dir/sub/file.md", []string{"win", "win/dir", "win/dir/sub"}, "win/dir/sub/file.md"},
		{"a/./b/c", "a/b/c", []string{"a", "a/b"}, "a/b/c"},
		{"docs/100%_final_v2/report.md", "docs/100%_final_v2/report.md", []string{"docs", "docs/100%_final_v2"}, `docs/100\%\_final\_v2/report.md`},
		{"\u00a0docs/中文/目录\u00a0", "docs/中文/目录", []string{"docs", "docs/中文"}, "docs/中文/目录"},
	}

	for _, tc := range validCases {
		got, err := normalizeParentPath(tc.raw)
		if err != nil {
			t.Fatalf("normalizeParentPath(%q) unexpected error: %v", tc.raw, err)
		}
		if got != tc.wantNorm {
			t.Fatalf("normalizeParentPath(%q) = %q, want %q", tc.raw, got, tc.wantNorm)
		}
		gotAnc := ancestorPaths(got)
		if !reflect.DeepEqual(gotAnc, tc.wantAnc) {
			t.Fatalf("ancestorPaths(%q) = %#v, want %#v", got, gotAnc, tc.wantAnc)
		}
		gotLike := escapeLikePrefix(got)
		if gotLike != tc.wantLike {
			t.Fatalf("escapeLikePrefix(%q) = %q, want %q", got, gotLike, tc.wantLike)
		}
	}

	invalidCases := []string{
		"/abs/path",
		"//",
		"a/../b",
		"..",
		"a/\x00/b",
		".trash/foo",
		"a/.versions/bar",
		"a/.fdbase-tmp-123/baz",
	}
	for _, raw := range invalidCases {
		if got, err := normalizeParentPath(raw); err == nil {
			t.Fatalf("normalizeParentPath(%q) expected error, got %q", raw, got)
		}
	}
}

func TestSortTreeEntriesCaseInsensitiveAndUTF8Parity(t *testing.T) {
	names := []string{
		"zebra.md", "Alpha.md", "alpha_2.md", "BETA.txt", "beta-1.txt",
		"Éclair.md", "éclair_2.md", "中文文档.md", "文档A.md", "文档a.md",
		"🚀launch.md", "00_index.md", "README.md", "readme.txt",
	}
	var base []TreeEntry
	for i, name := range names {
		base = append(base, TreeEntry{
			ID:    name,
			Name:  name,
			IsDir: i%3 == 0,
		})
	}

	got := append([]TreeEntry(nil), base...)
	sortTreeEntries(got)

	want := append([]TreeEntry(nil), base...)
	sort.Slice(want, func(i, j int) bool {
		if want[i].IsDir != want[j].IsDir {
			return want[i].IsDir
		}
		return strings.ToLower(want[i].Name) < strings.ToLower(want[j].Name)
	})

	for i := range got {
		if got[i].IsDir != want[i].IsDir || strings.ToLower(got[i].Name) != strings.ToLower(want[i].Name) {
			t.Fatalf("sort mismatch at %d: got=%+v want=%+v", i, got[i], want[i])
		}
	}
}
