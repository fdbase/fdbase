package kb

import (
	"reflect"
	"testing"
)

func TestIsMarkdownFile(t *testing.T) {
	cases := []struct {
		relPath  string
		mimeType string
		want     bool
	}{
		{"docs/wiki.md", "", true},
		{"docs/GUIDE.MARKDOWN", "", true},
		{"notes/doc", "text/markdown; charset=utf-8", true},
		{"notes/plain.txt", "text/plain", false},
		{"assets/logo.png", "image/png", false},
	}
	for _, tc := range cases {
		if got := IsMarkdownFile(tc.relPath, tc.mimeType); got != tc.want {
			t.Fatalf("IsMarkdownFile(%q, %q) = %v, want %v", tc.relPath, tc.mimeType, got, tc.want)
		}
	}
}

func TestExtractMarkdownLinks(t *testing.T) {
	md := `# Architecture Overview

See [Design Spec](fdb://eng/kb/doc/doc-001) and bare reference fdb://eng/tables/record/t1/r2.
Also wiki links: [[notes/roadmap.md]], [[notes/Q4 Plan.md#milestones|Q4 Milestones]], and [[fdb://eng/kb/doc/doc-002|Doc Two]].
Duplicate link should dedup: fdb://eng/kb/doc/doc-001 and [[notes/roadmap.md]].
Pure local heading anchor should be ignored: [[#section-1]].
Path traversal should be rejected: [[../secret.md]].

Inline code should be ignored: ` + "`fdb://eng/kb/doc/ignored-inline`" + ` and ` + "`[[ignored-inline.md]]`" + `.

` + "```markdown" + `
fdb://eng/kb/doc/ignored-fence
[[ignored-fence.md]]
` + "```" + `

~~~txt
fdb://eng/kb/doc/ignored-tilde
~~~

Trailing punctuation: fdb://eng/projects/issue/42, fdb://eng/meetings/meeting/m-9!
`

	got := ExtractMarkdownLinks(md, "eng")
	want := []string{
		"fdb://eng/vfs/file/notes/roadmap.md",
		"fdb://eng/vfs/file/notes/Q4%20Plan.md#milestones",
		"fdb://eng/kb/doc/doc-002",
		"fdb://eng/kb/doc/doc-001",
		"fdb://eng/tables/record/t1/r2",
		"fdb://eng/projects/issue/42",
		"fdb://eng/meetings/meeting/m-9",
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ExtractMarkdownLinks mismatch:\ngot:  %#v\nwant: %#v", got, want)
	}
}

func TestExtractMarkdownLinks_Empty(t *testing.T) {
	got := ExtractMarkdownLinks("# Just plain text\nNo links here.", "eng")
	if got == nil || len(got) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", got)
	}
}
