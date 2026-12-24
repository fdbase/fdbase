package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestFdbasedDeclarativeShellLOCBudget enforces the architectural ratchet keeping
// server/cmd/fdbased/ strictly under 2,500 non-test lines of Go code so the binary
// entrypoint remains a thin declarative CLI shell over internal/bootstrap and internal/compose.
func TestFdbasedDeclarativeShellLOCBudget(t *testing.T) {
	const maxNonTestLOC = 2500

	total := 0
	fileCount := 0
	err := filepath.WalkDir(".", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if path != "." && (strings.HasPrefix(d.Name(), ".") || d.Name() == "testdata") {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		lines := strings.Count(string(data), "\n")
		if len(data) > 0 && data[len(data)-1] != '\n' {
			lines++
		}
		total += lines
		fileCount++
		t.Logf("  %s: %d LOC", filepath.ToSlash(path), lines)
		return nil
	})
	if err != nil {
		t.Fatalf("walk cmd/fdbased dir: %v", err)
	}

	t.Logf("server/cmd/fdbased non-test total: %d LOC across %d files (budget: < %d)", total, fileCount, maxNonTestLOC)
	if fileCount == 0 {
		t.Fatal("expected at least one non-test .go file in server/cmd/fdbased")
	}
	if total >= maxNonTestLOC {
		t.Fatalf("server/cmd/fdbased non-test LOC budget exceeded: got %d, want < %d", total, maxNonTestLOC)
	}
}
