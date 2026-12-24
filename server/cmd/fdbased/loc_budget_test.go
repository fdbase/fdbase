package main

import (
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

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read cmd/fdbased dir: %v", err)
	}

	total := 0
	fileCount := 0
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(".", name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		lines := strings.Count(string(data), "\n")
		if len(data) > 0 && data[len(data)-1] != '\n' {
			lines++
		}
		total += lines
		fileCount++
		t.Logf("  %s: %d LOC", name, lines)
	}

	t.Logf("server/cmd/fdbased non-test total: %d LOC across %d files (budget: < %d)", total, fileCount, maxNonTestLOC)
	if fileCount == 0 {
		t.Fatal("expected at least one non-test .go file in server/cmd/fdbased")
	}
	if total >= maxNonTestLOC {
		t.Fatalf("server/cmd/fdbased non-test LOC budget exceeded: got %d, want < %d", total, maxNonTestLOC)
	}
}
