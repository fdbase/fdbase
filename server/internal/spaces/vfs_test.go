package spaces_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/spaces"
)

func TestVFSRoundTripAndTraversalGuard(t *testing.T) {
	dir := t.TempDir()
	vfs := spaces.NewVFS(dir)

	if _, err := vfs.EnsureSpaceRoot("org-all", "全员空间", "企业共享知识库"); err != nil {
		t.Fatalf("ensure root failed: %v", err)
	}

	if _, err := vfs.CreateFolder("org-all", "docs/hr"); err != nil {
		t.Fatalf("create folder failed: %v", err)
	}

	entry, err := vfs.WriteFile("org-all", "docs/hr/policy.md", "# 休假制度\n\n支持远程协同。")
	if err != nil {
		t.Fatalf("write file failed: %v", err)
	}
	if entry.RelPath != "docs/hr/policy.md" {
		t.Fatalf("unexpected rel path %q", entry.RelPath)
	}

	fc, err := vfs.ReadFile("org-all", "docs/hr/policy.md")
	if err != nil {
		t.Fatalf("read file failed: %v", err)
	}
	if fc.Content != "# 休假制度\n\n支持远程协同。" {
		t.Fatalf("unexpected content %q", fc.Content)
	}

	entries, err := vfs.ListEntries("org-all", "")
	if err != nil {
		t.Fatalf("list root failed: %v", err)
	}
	if len(entries) != 2 || !entries[0].IsDir || entries[0].Name != "docs" {
		t.Fatalf("expected [docs/, README.md], got %#v", entries)
	}

	for _, bad := range []string{"../secret", "docs/../../etc/passwd", "../org-all-evil", "/../../root"} {
		if _, _, err := vfs.Resolve("org-all", bad); !errors.Is(err, spaces.ErrPathEscape) {
			t.Fatalf("expected ErrPathEscape for %q, got %v", bad, err)
		}
	}

	// Verify symlinks escaping root are never readable.
	outside := filepath.Join(dir, "secret.txt")
	if err := os.WriteFile(outside, []byte("top-secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	spaceRoot, _ := vfs.SpaceDir("org-all")
	if err := os.Symlink(outside, filepath.Join(spaceRoot, "leak.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := vfs.ReadFile("org-all", "leak.txt"); !errors.Is(err, spaces.ErrPathEscape) {
		t.Fatalf("expected ErrPathEscape on symlink, got %v", err)
	}

	if err := vfs.DeleteEntry("org-all", "docs/hr/policy.md"); err != nil {
		t.Fatalf("delete file failed: %v", err)
	}
}
