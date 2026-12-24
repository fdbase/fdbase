package projects

import (
	"strings"
	"testing"
	"unicode/utf8"
)

// referenceTruncateToTokens is the exact original binary-search implementation used as a ground-truth oracle.
func referenceTruncateToTokens(text string, maxTokens int) string {
	if maxTokens <= 0 || text == "" {
		return ""
	}
	trimmed := strings.TrimSpace(text)
	if EstimateTokens(trimmed) <= maxTokens {
		return trimmed
	}

	runes := []rune(trimmed)
	const ellipsis = "…"
	if maxTokens <= 2 {
		lo, hi := 0, len(runes)
		for lo < hi {
			mid := (lo + hi + 1) / 2
			if EstimateTokens(string(runes[:mid])) <= maxTokens {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		if lo == 0 {
			return ""
		}
		return string(runes[:lo])
	}

	lo, hi := 0, len(runes)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		candidate := strings.TrimSpace(string(runes[:mid])) + ellipsis
		if EstimateTokens(candidate) <= maxTokens {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	if lo == 0 {
		return ""
	}
	return strings.TrimSpace(string(runes[:lo])) + ellipsis
}

func TestTruncateToTokensExactParityWithReference(t *testing.T) {
	samples := []string{
		"",
		"   \t\n  ",
		"hello",
		"hello world from fdbase",
		"abcd   efghij",
		"abcdefgh   ijklmn",
		"一二三四",
		"一二三四五六七八九十",
		"  混合文本 Mixed ASCII & 中文边界 🚀🔥 emoji 测试  ",
		strings.Repeat("Context Pack deterministic truncation 中文边界测试! ", 40),
		"prefix \xff\xfe invalid utf8 bytes suffix more words here",
	}
	budgets := []int{-1, 0, 1, 2, 3, 4, 5, 6, 8, 12, 24, 64, 500}

	for _, s := range samples {
		for _, budget := range budgets {
			got := TruncateToTokens(s, budget)
			want := referenceTruncateToTokens(s, budget)
			if got != want {
				t.Fatalf("TruncateToTokens(%q, %d) = %q (toks=%d), want %q (toks=%d)",
					s, budget, got, EstimateTokens(got), want, EstimateTokens(want))
			}
			if budget > 0 && EstimateTokens(got) > budget {
				t.Fatalf("TruncateToTokens(%q, %d) exceeded budget: got %d tokens", s, budget, EstimateTokens(got))
			}
			if utf8.ValidString(s) && !utf8.ValidString(got) {
				t.Fatalf("TruncateToTokens produced invalid UTF-8 for valid input %q (budget=%d)", s, budget)
			}
		}
	}
}

func TestEnforceBudgetOverflowInvariants(t *testing.T) {
	sections := buildBenchContextSections(20) // 140 items
	budget := 1500
	l1Tokens := 200

	enforceBudget(sections, budget, l1Tokens)

	total := totalSectionTokens(sections)
	if total+l1Tokens > budget {
		t.Fatalf("enforceBudget violated budget: total=%d + l1=%d > %d", total, l1Tokens, budget)
	}

	// Verify surviving items are valid UTF-8 and higher-authority fresh items are prioritized over stale inferred items.
	staleInferredLeft := 0
	freshHumanLeft := 0
	for _, sec := range sections {
		for _, it := range sec.Items {
			if !utf8.ValidString(it.Content) || !utf8.ValidString(it.Title) {
				t.Fatalf("invalid UTF-8 after enforceBudget in item %s", it.ID)
			}
			if it.Freshness == FreshnessStale && it.Authority == AuthorityInferred {
				staleInferredLeft++
			}
			if it.Freshness == FreshnessFresh && it.Authority == AuthorityHuman {
				freshHumanLeft++
			}
		}
	}
	if freshHumanLeft == 0 {
		t.Fatalf("expected fresh human items to survive budget enforcement")
	}
	if staleInferredLeft > 0 {
		t.Fatalf("expected stale inferred items to be evicted before fresh human items, got %d remaining", staleInferredLeft)
	}

	// Single-item extreme budget compression test.
	single := []ContextSection{
		{
			Key:             SectionBrief,
			AllocatedTokens: 50,
			Items: []ContextItem{
				{
					ID:        "only-1",
					Title:     "Very Long Project Brief Title That Exceeds Small Budgets",
					Content:   strings.Repeat("Detailed content block for extreme compression test. ", 20),
					Authority: AuthorityHuman,
					Freshness: FreshnessFresh,
				},
			},
		},
	}
	single[0].Items[0].Tokens = estimateItemTokens(single[0].Items[0])
	enforceBudget(single, 12, 0)
	if totalSectionTokens(single) > 12 {
		t.Fatalf("single-item extreme budget exceeded: %d > 12", totalSectionTokens(single))
	}
}
