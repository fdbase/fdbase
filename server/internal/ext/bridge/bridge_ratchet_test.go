package bridge

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

// TestLegacyBridgeLOCRatchet enforces strict shrink-only ceilings on server/internal/ext/bridge/
// non-test source files so legacy WS RPC code never grows back alongside canonical ext/wire v2,
// and IM card/dialect/permission/HMAC logic remains cleanly isolated inside internal/ext/imcard.
func TestLegacyBridgeLOCRatchet(t *testing.T) {
	const (
		maxTotalNonTestLOC = 3150 // slimmer WS-RPC + ComputeNode Hub (imcard_aliases.go retired)
		maxLegacyWSRPCLOC  = 1400 // reverse_ws.go + ws_rpc.go combined ceiling
	)

	forbiddenExtractedFiles := map[string]bool{
		"card_degrade.go":          true,
		"card_dialects_builtin.go": true,
		"adapter_registry.go":      true,
		"group_perm.go":            true,
		"hmac.go":                  true,
		"imcard_aliases.go":        true,
	}

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir bridge: %v", err)
	}

	var (
		totalNonTestLOC int
		legacyWSRPCLOC  int
		nonTestFiles    int
	)

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		if forbiddenExtractedFiles[e.Name()] {
			t.Fatalf("extracted IM card/policy file %q must live in internal/ext/imcard, not internal/ext/bridge", e.Name())
		}
		raw, err := os.ReadFile(e.Name())
		if err != nil {
			t.Fatalf("read %s: %v", e.Name(), err)
		}
		lines := bytes.Count(raw, []byte("\n"))
		if len(raw) > 0 && raw[len(raw)-1] != '\n' {
			lines++
		}
		nonTestFiles++
		totalNonTestLOC += lines
		if e.Name() == "reverse_ws.go" || e.Name() == "ws_rpc.go" {
			legacyWSRPCLOC += lines
		}

		// Test-only clients must stay in *_test.go, never in production bridge code.
		src := string(raw)
		for _, forbidden := range []string{"type TestPluginClient ", "func DialTestPluginClient("} {
			if strings.Contains(src, forbidden) {
				t.Fatalf("%s must not define test-only symbol %q in production code", e.Name(), forbidden)
			}
		}
	}

	if nonTestFiles == 0 {
		t.Fatal("expected non-test Go files in server/internal/ext/bridge")
	}
	if totalNonTestLOC > maxTotalNonTestLOC {
		t.Fatalf("bridge non-test LOC ratchet exceeded: got %d > ceiling %d (shrink-only; new RPC features belong in internal/ext/wire)", totalNonTestLOC, maxTotalNonTestLOC)
	}
	if legacyWSRPCLOC > maxLegacyWSRPCLOC {
		t.Fatalf("legacy WS RPC (reverse_ws.go + ws_rpc.go) LOC ratchet exceeded: got %d > ceiling %d", legacyWSRPCLOC, maxLegacyWSRPCLOC)
	}
	t.Logf("bridge LOC ratchet OK: total=%d/%d, legacy_ws_rpc=%d/%d across %d non-test files",
		totalNonTestLOC, maxTotalNonTestLOC, legacyWSRPCLOC, maxLegacyWSRPCLOC, nonTestFiles)
}
