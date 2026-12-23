package gitkb

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func runGitCmd(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=FDBase Test",
		"GIT_AUTHOR_EMAIL=test@fdbase.local",
		"GIT_COMMITTER_NAME=FDBase Test",
		"GIT_COMMITTER_EMAIL=test@fdbase.local",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func TestGitExecutorListTreeDirNonRecursiveAndSymlinkFilter(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not found")
	}

	workDir := t.TempDir()
	mirrorDir := filepath.Join(t.TempDir(), "mirror.git")

	runGitCmd(t, workDir, "init", "-b", "main")
	if err := os.MkdirAll(filepath.Join(workDir, "src", "nested"), 0o755); err != nil {
		t.Fatalf("mkdir src/nested: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "README.md"), []byte("# Hello GitKB\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "src", "main.go"), []byte("package main\nfunc main() {}\n"), 0o644); err != nil {
		t.Fatalf("write src/main.go: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "src", "nested", "deep.go"), []byte("package nested\n"), 0o644); err != nil {
		t.Fatalf("write deep.go: %v", err)
	}
	// Create a symlink that MUST be hard-filtered out by ListTreeDir.
	if err := os.Symlink("/etc/passwd", filepath.Join(workDir, "evil-link")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	runGitCmd(t, workDir, "add", ".")
	runGitCmd(t, workDir, "commit", "-m", "initial commit")

	g := &GitExecutor{AllowFileProtocol: true}
	if _, _, err := g.SyncBareMirror(context.Background(), mirrorDir, workDir, "main", 1, nil); err != nil {
		t.Fatalf("SyncBareMirror: %v", err)
	}

	// Root listing: expect [tree: src, blob: README.md], NO evil-link, NO recursive nested files!
	rootEntries, err := g.ListTreeDir(context.Background(), mirrorDir, "main", "")
	if err != nil {
		t.Fatalf("ListTreeDir root: %v", err)
	}
	if len(rootEntries) != 2 {
		t.Fatalf("expected 2 root entries (src, README.md), got %+v", rootEntries)
	}
	if rootEntries[0].Name != "src" || rootEntries[0].Kind != "tree" || rootEntries[0].Path != "src" {
		t.Fatalf("expected first entry to be tree src, got %+v", rootEntries[0])
	}
	if rootEntries[1].Name != "README.md" || rootEntries[1].Kind != "blob" || rootEntries[1].Size <= 0 {
		t.Fatalf("expected second entry to be blob README.md, got %+v", rootEntries[1])
	}

	// Subdir listing ("src"): expect [tree: nested, blob: main.go], NOT deep.go!
	srcEntries, err := g.ListTreeDir(context.Background(), mirrorDir, "main", "src")
	if err != nil {
		t.Fatalf("ListTreeDir src: %v", err)
	}
	if len(srcEntries) != 2 {
		t.Fatalf("expected 2 entries in src (nested, main.go), got %+v", srcEntries)
	}
	if srcEntries[0].Path != "src/nested" || srcEntries[0].Kind != "tree" {
		t.Fatalf("expected src/nested tree, got %+v", srcEntries[0])
	}
	if srcEntries[1].Path != "src/main.go" || srcEntries[1].Kind != "blob" {
		t.Fatalf("expected src/main.go blob, got %+v", srcEntries[1])
	}
}
