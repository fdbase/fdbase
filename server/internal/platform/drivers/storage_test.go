package drivers

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestLocalRootStorageCRUDAndAtomicWrite(t *testing.T) {
	rootDir := t.TempDir()
	st, err := NewLocalRootStorage(rootDir)
	if err != nil {
		t.Fatalf("NewLocalRootStorage: %v", err)
	}
	defer st.Close()

	ctx := context.Background()

	// Write nested file atomically
	if err := st.WriteAtomic(ctx, "docs/2026/quote.md", []byte("# Quote v1"), 0o644); err != nil {
		t.Fatalf("WriteAtomic v1: %v", err)
	}
	data, err := st.Read(ctx, "docs/2026/quote.md")
	if err != nil || string(data) != "# Quote v1" {
		t.Fatalf("Read v1 = %q, err=%v", data, err)
	}

	// Overwrite atomically
	if err := st.WriteAtomic(ctx, "docs/2026/quote.md", []byte("# Quote v2"), 0o644); err != nil {
		t.Fatalf("WriteAtomic v2: %v", err)
	}
	data, err = st.Read(ctx, "docs/2026/quote.md")
	if err != nil || string(data) != "# Quote v2" {
		t.Fatalf("Read v2 = %q, err=%v", data, err)
	}

	// Stat
	info, err := st.Stat(ctx, "docs/2026/quote.md")
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if info.RelPath != "docs/2026/quote.md" || info.IsDir || info.Size != int64(len("# Quote v2")) {
		t.Fatalf("unexpected FileInfo: %+v", info)
	}

	// List
	if err := st.WriteAtomic(ctx, "docs/2026/alpha.txt", []byte("a"), 0o644); err != nil {
		t.Fatalf("WriteAtomic alpha: %v", err)
	}
	if err := st.WriteAtomic(ctx, "docs/2026/subdir/nested.txt", []byte("n"), 0o644); err != nil {
		t.Fatalf("WriteAtomic nested: %v", err)
	}
	entries, err := st.List(ctx, "docs/2026")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d: %+v", len(entries), entries)
	}
	// Dirs sorted first, then files alphabetically
	if entries[0].Name != "subdir" || !entries[0].IsDir || entries[1].Name != "alpha.txt" || entries[2].Name != "quote.md" {
		t.Fatalf("unexpected List order: %+v", entries)
	}

	// Delete
	if err := st.Delete(ctx, "docs/2026/alpha.txt"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := st.Stat(ctx, "docs/2026/alpha.txt"); !os.IsNotExist(err) {
		t.Fatalf("expected file removed, got err=%v", err)
	}
}

func TestLocalRootStorageConcurrentAtomicWrites(t *testing.T) {
	st, err := NewLocalRootStorage(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalRootStorage: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			payload := []byte("payload-consistent-block")
			if id%2 == 0 {
				payload = []byte("other-consistent-payload")
			}
			if err := st.WriteAtomic(ctx, "concurrent.txt", payload, 0o644); err != nil {
				t.Errorf("concurrent WriteAtomic %d: %v", id, err)
			}
		}(i)
	}
	wg.Wait()

	got, err := st.Read(ctx, "concurrent.txt")
	if err != nil {
		t.Fatalf("Read after concurrent writes: %v", err)
	}
	if string(got) != "payload-consistent-block" && string(got) != "other-consistent-payload" {
		t.Fatalf("torn write detected: %q", got)
	}
}

func TestLocalRootStorageBlocksSymlinkAndTraversalEscapes(t *testing.T) {
	base := t.TempDir()
	outsideDir := filepath.Join(base, "outside")
	rootDir := filepath.Join(base, "space-root")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatalf("mkdir root: %v", err)
	}

	secretFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("TOP-SECRET-KEY"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}

	// Create escaping symlinks inside rootDir (simulating malicious archive extract or TOCTOU attacker):
	// 1. Absolute file symlink pointing outside root
	if err := os.Symlink(secretFile, filepath.Join(rootDir, "abs-link.txt")); err != nil {
		t.Fatalf("symlink abs-link: %v", err)
	}
	// 2. Relative file symlink pointing outside root
	if err := os.Symlink("../outside/secret.txt", filepath.Join(rootDir, "rel-link.txt")); err != nil {
		t.Fatalf("symlink rel-link: %v", err)
	}
	// 3. Intermediate directory symlink pointing outside root
	if err := os.Symlink(outsideDir, filepath.Join(rootDir, "escape-dir")); err != nil {
		t.Fatalf("symlink escape-dir: %v", err)
	}

	st, err := NewLocalRootStorage(rootDir)
	if err != nil {
		t.Fatalf("NewLocalRootStorage: %v", err)
	}
	defer st.Close()

	ctx := context.Background()

	escapePaths := []string{
		"../outside/secret.txt",
		"nested/../../outside/secret.txt",
		secretFile,
		"/etc/hosts",
		"bad\x00name.txt",
		"abs-link.txt",
		"rel-link.txt",
		"escape-dir/secret.txt",
	}

	for _, p := range escapePaths {
		if data, err := st.Read(ctx, p); err == nil {
			t.Fatalf("SECURITY FAILURE: Read(%q) succeeded and returned %q", p, data)
		}
		if err := st.WriteAtomic(ctx, p, []byte("pwned"), 0o644); err == nil {
			t.Fatalf("SECURITY FAILURE: WriteAtomic(%q) succeeded", p)
		}
		if info, err := st.Stat(ctx, p); err == nil {
			t.Fatalf("SECURITY FAILURE: Stat(%q) succeeded: %+v", p, info)
		}
	}

	// Listing through an escaping directory symlink MUST fail
	if entries, err := st.List(ctx, "escape-dir"); err == nil {
		t.Fatalf("SECURITY FAILURE: List(escape-dir) succeeded: %+v", entries)
	}

	// Deleting a file through an escaping directory symlink MUST fail and preserve outside secret
	if err := st.Delete(ctx, "escape-dir/secret.txt"); err == nil {
		t.Fatalf("SECURITY FAILURE: Delete(escape-dir/secret.txt) succeeded")
	}

	// Verify the outside secret file remained completely untouched
	stillThere, err := os.ReadFile(secretFile)
	if err != nil || string(stillThere) != "TOP-SECRET-KEY" {
		t.Fatalf("SECURITY FAILURE: outside secret was altered or removed: %q err=%v", stillThere, err)
	}
}
