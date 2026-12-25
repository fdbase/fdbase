package internal_test

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const (
	// maxProductionGoFileLOC is the hard single-file LOC ceiling for all new or
	// refactored non-test Go source files under server/.
	maxProductionGoFileLOC = 1500

	// hardMonolithCeilingLOC is the absolute ceiling above which NO permanent
	// legacy allowlist entry is permitted.
	hardMonolithCeilingLOC = 2000
)

// legacyProductionFileSizeRatchet is a strict shrink-only allowlist of legacy
// production Go files currently in the 1,501–1,999 LOC range.
//
// Rules:
//   - NEVER add new files to this map.
//   - NEVER raise an existing cap; only lower caps or remove entries as files are split.
//   - EVERY entry MUST remain strictly below 2,000 LOC (enforced by test).
var legacyProductionFileSizeRatchet = map[string]int{
	"cmd/fdbase/main.go":                                  1718,
	"internal/api/devstudio/routes.go":                    1661,
	"internal/api/tables/routes.go":                       1802,
	"internal/core/approvals/service.go":                  1611,
	"internal/core/auth/oidc.go":                          1792,
	"internal/core/ops/update_service.go":                 1594,
	"internal/ext/bridge/compute_node_hub.go":             1670,
	"internal/modules/cloudassets/adapter_oauth_cloud.go": 1558,
	"internal/modules/cloudassets/service.go":             1723,
	"internal/modules/collab/service.go":                  1524,
	"internal/modules/conversations/runner_gateway.go":    1633,
	"internal/modules/conversations/service.go":           1523,
	"internal/modules/gitkb/service.go":                   1616,
	"internal/modules/kb/acl.go":                          1540,
	"internal/modules/kb/governance.go":                   1668,
	"internal/modules/kbconnectors/service.go":            1783,
	"internal/modules/meetings/ingest.go":                 1595,
	"internal/modules/ontology/action.go":                 1583,
	"internal/modules/tables/formula.go":                  1986,
	"internal/modules/tables/formula_fast.go":             1527,
	"internal/testkernel/testkernel.go":                   1824,
}

// pendingWave3CoreDataSplit temporarily tracks ONLY the 5 >=2,000 LOC core-data
// monoliths being split in parallel on branch refactor/w3-core-data.
//
// WAVE 3 INTEGRATOR ACTION: Delete all 5 entries from this map when merging
// refactor/w3-core-data with refactor/w3-biz-modules so the repository permanently
// locks 0 production Go files >= 2,000 LOC.
var pendingWave3CoreDataSplit = map[string]int{
	"internal/core/gateway/store.go":        2545,
	"internal/modules/kb/tree.go":           2021,
	"internal/modules/kb/vfs_service.go":    2722,
	"internal/modules/refinery/refinery.go": 2158,
	"internal/modules/tables/store.go":      3347,
}

// TestProductionGoFileSizeRatchet enforces the 1,500 LOC hard ceiling on all
// production Go source files under server/ (cmd/, internal/, pkg/) and ensures
// legacy transitional files only shrink over time with zero permanent >=2,000 LOC files.
func TestProductionGoFileSizeRatchet(t *testing.T) {
	serverRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve server root: %v", err)
	}

	// Enforce permanent allowlist invariants first: every legacy entry must be
	// strictly within (1500, 2000) and never duplicate pendingWave3CoreDataSplit.
	for relPath, capLOC := range legacyProductionFileSizeRatchet {
		if capLOC <= maxProductionGoFileLOC {
			t.Errorf("legacyProductionFileSizeRatchet[%q]=%d is <= %d; remove this unnecessary entry", relPath, capLOC, maxProductionGoFileLOC)
		}
		if capLOC >= hardMonolithCeilingLOC {
			t.Errorf("legacyProductionFileSizeRatchet[%q]=%d violates absolute monolith ceiling (< %d LOC)", relPath, capLOC, hardMonolithCeilingLOC)
		}
		if _, dup := pendingWave3CoreDataSplit[relPath]; dup {
			t.Errorf("duplicate entry %q in both legacyProductionFileSizeRatchet and pendingWave3CoreDataSplit", relPath)
		}
	}

	scanRoots := []string{
		filepath.Join(serverRoot, "cmd"),
		filepath.Join(serverRoot, "internal"),
		filepath.Join(serverRoot, "pkg"),
	}

	var (
		violations   []string
		filesScanned int
		seenLOC      = make(map[string]int)
	)

	for _, root := range scanRoots {
		if _, err := os.Stat(root); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				name := d.Name()
				if strings.HasPrefix(name, ".") || name == "testdata" || name == "vendor" || name == "bin" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}

			relFile, err := filepath.Rel(serverRoot, path)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(relFile)

			data, err := os.ReadFile(path)
			if err != nil {
				return fmt.Errorf("read %s: %w", relSlash, err)
			}
			loc := countFileLOC(data)
			seenLOC[relSlash] = loc
			filesScanned++

			if reason := checkProductionFileSize(relSlash, loc, legacyProductionFileSizeRatchet, pendingWave3CoreDataSplit); reason != "" {
				violations = append(violations, reason)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}

	if filesScanned == 0 {
		t.Fatalf("expected to scan production Go files under %s, scanned 0", serverRoot)
	}
	violations = append(violations, checkStaleRatchetEntries(seenLOC, legacyProductionFileSizeRatchet, pendingWave3CoreDataSplit)...)
	if len(violations) > 0 {
		sort.Strings(violations)
		t.Fatalf("Go production file size ratchet violations (%d):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}

func countFileLOC(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	lines := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		lines++
	}
	return lines
}

func checkProductionFileSize(relPath string, loc int, legacyCaps, pendingCaps map[string]int) string {
	if loc <= maxProductionGoFileLOC {
		return ""
	}
	if capLOC, ok := legacyCaps[relPath]; ok {
		if loc > capLOC {
			return fmt.Sprintf("%s has %d LOC, exceeding shrink-only legacy cap of %d LOC (must shrink toward <= %d LOC)", relPath, loc, capLOC, maxProductionGoFileLOC)
		}
		return ""
	}
	if capLOC, ok := pendingCaps[relPath]; ok {
		if loc > capLOC {
			return fmt.Sprintf("%s has %d LOC, exceeding pending Wave 3 core-data cap of %d LOC", relPath, loc, capLOC)
		}
		return ""
	}
	return fmt.Sprintf("%s has %d LOC, exceeding hard production single-file ceiling of %d LOC (split into cohesive same-package files)", relPath, loc, maxProductionGoFileLOC)
}

func checkStaleRatchetEntries(seenLOC, legacyCaps, pendingCaps map[string]int) []string {
	var stale []string
	checkMap := func(label string, caps map[string]int) {
		for relPath, capLOC := range caps {
			actualLOC, ok := seenLOC[relPath]
			if !ok {
				stale = append(stale, fmt.Sprintf("stale %s entry %q (cap %d LOC): file does not exist; remove entry to lock in ratchet", label, relPath, capLOC))
				continue
			}
			if actualLOC <= maxProductionGoFileLOC {
				stale = append(stale, fmt.Sprintf("stale %s entry %q (cap %d LOC): file is now %d LOC (<= %d); remove entry to lock in ratchet", label, relPath, capLOC, actualLOC, maxProductionGoFileLOC))
			}
		}
	}
	checkMap("legacyProductionFileSizeRatchet", legacyCaps)
	checkMap("pendingWave3CoreDataSplit", pendingCaps)
	sort.Strings(stale)
	return stale
}

func TestProductionGoFileSizeRatchetSelfTest(t *testing.T) {
	t.Run("countFileLOC", func(t *testing.T) {
		cases := []struct {
			name string
			in   string
			want int
		}{
			{"empty", "", 0},
			{"single line with newline", "package foo\n", 1},
			{"single line without newline", "package foo", 1},
			{"two lines with trailing newline", "a\nb\n", 2},
			{"two lines without trailing newline", "a\nb", 2},
		}
		for _, tc := range cases {
			if got := countFileLOC([]byte(tc.in)); got != tc.want {
				t.Errorf("%s: countFileLOC(%q) = %d, want %d", tc.name, tc.in, got, tc.want)
			}
		}
	})

	t.Run("enforcement rules", func(t *testing.T) {
		legacy := map[string]int{"internal/modules/example/legacy.go": 1650}
		pending := map[string]int{"internal/modules/tables/store.go": 3347}

		// Positive cases
		if msg := checkProductionFileSize("internal/modules/new/file.go", 1500, legacy, pending); msg != "" {
			t.Errorf("expected 1500 LOC to pass, got: %s", msg)
		}
		if msg := checkProductionFileSize("internal/modules/example/legacy.go", 1650, legacy, pending); msg != "" {
			t.Errorf("expected allowlisted legacy file at exact cap to pass, got: %s", msg)
		}
		if msg := checkProductionFileSize("internal/modules/example/legacy.go", 1501, legacy, pending); msg != "" {
			t.Errorf("expected allowlisted legacy file below cap to pass, got: %s", msg)
		}

		// Negative cases
		if msg := checkProductionFileSize("internal/modules/new/file.go", 1501, legacy, pending); msg == "" {
			t.Errorf("expected unlisted 1501 LOC file to fail")
		}
		if msg := checkProductionFileSize("internal/modules/example/legacy.go", 1651, legacy, pending); msg == "" {
			t.Errorf("expected allowlisted legacy file growing by +1 LOC to fail")
		}
		if msg := checkProductionFileSize("internal/modules/tables/store.go", 3348, legacy, pending); msg == "" {
			t.Errorf("expected pending Wave 3 file growing by +1 LOC to fail")
		}

		// Verify all 6 newly split Wave 3 business module monoliths are permanently off any allowlist.
		splitTargets := []string{
			"internal/modules/workflows/engine.go",
			"internal/modules/calendar/service.go",
			"internal/modules/projects/service.go",
			"internal/modules/meetings/service.go",
			"internal/modules/conversations/store.go",
			"internal/modules/channels/service.go",
		}
		for _, target := range splitTargets {
			if msg := checkProductionFileSize(target, 1501, legacyProductionFileSizeRatchet, pendingWave3CoreDataSplit); msg == "" {
				t.Errorf("split target %s must NOT be allowlisted; expected failure at 1501 LOC", target)
			}
		}
	})

	t.Run("stale ratchet entries rejected", func(t *testing.T) {
		legacy := map[string]int{
			"internal/modules/example/still_large.go": 1650,
			"internal/modules/example/shrunk.go":      1600,
			"internal/modules/example/deleted.go":     1700,
		}
		pending := map[string]int{
			"internal/modules/tables/store.go":   3347,
			"internal/modules/kb/missing_old.go": 2021,
		}
		seen := map[string]int{
			"internal/modules/example/still_large.go": 1501,
			"internal/modules/example/shrunk.go":      1500,
			"internal/modules/tables/store.go":        464,
		}

		got := checkStaleRatchetEntries(seen, legacy, pending)
		if len(got) != 4 {
			t.Fatalf("expected 4 stale ratchet violations (2 missing + 2 shrunk <= 1500), got %d: %v", len(got), got)
		}

		// Positive check: active entries that exist and remain > 1500 LOC pass cleanly.
		activeLegacy := map[string]int{"internal/modules/example/still_large.go": 1650}
		if gotActive := checkStaleRatchetEntries(seen, activeLegacy, nil); len(gotActive) != 0 {
			t.Errorf("expected 0 stale violations for active legacy entry > 1500 LOC, got: %v", gotActive)
		}
	})
}
