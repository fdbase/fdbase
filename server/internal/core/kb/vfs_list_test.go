package kb

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestListFilesExcludesInternalDirs(t *testing.T) {
	pool, _, _ := openTestPG(t)
	dir := t.TempDir()
	svc, err := NewVFSService(VFSConfig{DataDir: dir, Pool: pool})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.EnsureSpace("org-all"); err != nil {
		t.Fatalf("EnsureSpace: %v", err)
	}
	spaceDir := filepath.Join(dir, "spaces", "org-all")
	for _, internal := range []string{".trash", ".versions", ".fdbase-tmp-staging"} {
		if err := os.MkdirAll(filepath.Join(spaceDir, internal), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", internal, err)
		}
		if err := os.WriteFile(filepath.Join(spaceDir, internal, "hidden.txt"), []byte("hidden"), 0o644); err != nil {
			t.Fatalf("write %s/hidden.txt: %v", internal, err)
		}
	}
	if err := os.WriteFile(filepath.Join(spaceDir, "visible.md"), []byte("# Visible"), 0o644); err != nil {
		t.Fatalf("write visible.md: %v", err)
	}

	entries, err := svc.ListFiles(context.Background(), "org-all", "")
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "visible.md" {
		t.Fatalf("expected only visible.md (no .trash/.versions/.fdbase-tmp-*), got %+v", entries)
	}
}
