package aiwiring

import (
	"bytes"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// TestAIWiringFileLOCBudget enforces strict per-file LOC ceilings across server/internal/compose/aiwiring/
// so ai_wiring.go stays a thin entry glue file and no single non-test file grows back into a monolith,
// while verifying skills_loader.go reuses canonical internal/ext/manifest frontmatter parsing.
func TestAIWiringFileLOCBudget(t *testing.T) {
	const (
		maxFileLOC     = 700
		maxAIWiringLOC = 500
	)

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir aiwiring: %v", err)
	}

	requiredFiles := map[string]bool{
		"ai_wiring.go":     false,
		"context_pack.go":  false,
		"skills_loader.go": false,
		"hitl_waiter.go":   false,
	}

	var nonTestCount int
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		if e.Name() == "rooms_runner.go" {
			t.Fatalf("Stage 3 excision ratchet: rooms_runner.go must not be re-introduced into server/internal/compose/aiwiring")
		}
		raw, err := os.ReadFile(e.Name())
		if err != nil {
			t.Fatalf("read %s: %v", e.Name(), err)
		}
		lines := bytes.Count(raw, []byte("\n"))
		if len(raw) > 0 && raw[len(raw)-1] != '\n' {
			lines++
		}
		nonTestCount++
		if _, tracked := requiredFiles[e.Name()]; tracked {
			requiredFiles[e.Name()] = true
		}

		if lines > maxFileLOC {
			t.Fatalf("aiwiring LOC budget exceeded: %s has %d lines > max %d", e.Name(), lines, maxFileLOC)
		}
		if e.Name() == "ai_wiring.go" && lines >= maxAIWiringLOC {
			t.Fatalf("ai_wiring.go must stay thin (< %d lines), got %d", maxAIWiringLOC, lines)
		}

		src := string(raw)
		for _, forbidden := range []string{
			"func parseSkillFrontmatterForResolve(",
			"func hasComplexYAMLChar(",
			"func isAmbiguousYAMLScalar(",
		} {
			if strings.Contains(src, forbidden) {
				t.Fatalf("%s must not re-introduce hand-rolled YAML parser symbol %q (reuse internal/ext/manifest)", e.Name(), forbidden)
			}
		}
		if e.Name() == "skills_loader.go" && !strings.Contains(src, "manifest.ParseSkillFrontmatter(") {
			t.Fatalf("skills_loader.go must delegate frontmatter parsing to manifest.ParseSkillFrontmatter")
		}
		t.Logf("aiwiring file budget OK: %s = %d LOC", e.Name(), lines)
	}

	if nonTestCount == 0 {
		t.Fatal("expected non-test Go files in server/internal/compose/aiwiring")
	}
	for name, found := range requiredFiles {
		if !found {
			t.Fatalf("expected decomposed file %q in server/internal/compose/aiwiring", name)
		}
	}
}

func TestSkillsLoader_ReusesManifestFrontmatterParsing(t *testing.T) {
	cases := []struct {
		name         string
		slug         string
		content      string
		prompt       string
		wantName     string
		wantDesc     string
		wantTriggers []string
		wantTools    []string
		wantActive   bool
		wantBodySub  string
	}{
		{
			name:         "BOM and canonical keys override aliases",
			slug:         "bom-skill",
			content:      "\ufeff---\ntitle: Alias Title\nname: Canonical Name\nsummary: Alias Summary\ndescription: Canonical Desc\ntriggers: one, two, ONE\nallowed-tools: kb_search, git_search\n---\nBody after BOM.",
			prompt:       "please handle TWO now",
			wantName:     "Canonical Name",
			wantDesc:     "Canonical Desc",
			wantTriggers: []string{"one", "two"},
			wantTools:    []string{"kb_search", "git_search"},
			wantActive:   true,
			wantBodySub:  "Body after BOM.",
		},
		{
			name:         "CRLF quoted YAML and flow array",
			slug:         "crlf-quoted",
			content:      "---\r\nname: \"Quoted: Name\"\r\ndescription: |\r\n  Line one.\r\n  Line two.\r\ntriggers: [alpha, beta]\r\nallowed_tools: [table_query]\r\n---\r\nQuoted body.",
			prompt:       "run /crlf-quoted",
			wantName:     "Quoted: Name",
			wantDesc:     "Line one.\nLine two.",
			wantTriggers: []string{"alpha", "beta"},
			wantTools:    []string{"table_query"},
			wantActive:   true,
			wantBodySub:  "Quoted body.",
		},
		{
			name:         "dots closing delimiter with inline comment",
			slug:         "dots-close",
			content:      "---\nname: Dots Close # inline comment\nkeywords:\n  - 报价\n...\nAfter dots.",
			prompt:       "请核对报价单",
			wantName:     "Dots Close",
			wantTriggers: []string{"报价"},
			wantActive:   true,
			wantBodySub:  "After dots.",
		},
		{
			name:        "unclosed frontmatter degrades cleanly",
			slug:        "unclosed",
			content:     "---\nname: Unclosed\nstill body",
			prompt:      "/unclosed",
			wantName:    "unclosed",
			wantActive:  true,
			wantBodySub: "still body",
		},
		{
			name:        "malformed YAML degrades cleanly without panic",
			slug:        "bad-yaml",
			content:     "---\nname: [unclosed\n---\nFallback body.",
			prompt:      "/skill:bad-yaml",
			wantName:    "bad-yaml",
			wantActive:  true,
			wantBodySub: "Fallback body.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := resolveProgressiveSkills([]contracts.SkillEntry{{
				Slug:      tc.slug,
				ContentMD: tc.content,
			}}, tc.prompt, nil)
			if len(res) != 1 {
				t.Fatalf("expected 1 skill prompt, got %d", len(res))
			}
			got := res[0]
			if got.Name != tc.wantName {
				t.Fatalf("Name = %q, want %q", got.Name, tc.wantName)
			}
			if tc.wantDesc != "" && got.Description != tc.wantDesc {
				t.Fatalf("Description = %q, want %q", got.Description, tc.wantDesc)
			}
			if !reflect.DeepEqual(got.Triggers, tc.wantTriggers) {
				t.Fatalf("Triggers = %v, want %v", got.Triggers, tc.wantTriggers)
			}
			if !reflect.DeepEqual(got.AllowedTools, tc.wantTools) {
				t.Fatalf("AllowedTools = %v, want %v", got.AllowedTools, tc.wantTools)
			}
			if got.Activated != tc.wantActive {
				t.Fatalf("Activated = %v, want %v", got.Activated, tc.wantActive)
			}
			if tc.wantActive && !strings.Contains(got.PromptMD, tc.wantBodySub) {
				t.Fatalf("PromptMD = %q, want substring %q", got.PromptMD, tc.wantBodySub)
			}
		})
	}
}

func TestMapApprovalStatusToDecision(t *testing.T) {
	if d, ok := mapApprovalStatusToDecision("apv-1", approvals.StatusPending, ""); ok || d.Approved {
		t.Fatalf("pending status should not resolve: (%+v, %v)", d, ok)
	}
	if d, ok := mapApprovalStatusToDecision("apv-1", approvals.StatusApproved, ""); !ok || !d.Approved || d.Note != approvals.StatusApproved {
		t.Fatalf("approved default note: (%+v, %v)", d, ok)
	}
	if d, ok := mapApprovalStatusToDecision("apv-1", approvals.StatusApproved, "ship it"); !ok || !d.Approved || d.Note != "ship it" {
		t.Fatalf("approved custom note: (%+v, %v)", d, ok)
	}
	for _, st := range []string{approvals.StatusRejected, approvals.StatusExpired, approvals.StatusCancelled} {
		if d, ok := mapApprovalStatusToDecision("apv-2", st, ""); !ok || d.Approved || d.Note != st {
			t.Fatalf("terminal negative status %q: (%+v, %v)", st, d, ok)
		}
	}
}
