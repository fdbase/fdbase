package catalogdata

import (
	"strings"
	"testing"
)

func TestNormalizeEntryFillsNilSlices(t *testing.T) {
	got := normalizeEntry(CatalogEntry{Slug: "custom"})
	if got.SampleModels == nil || len(got.SampleModels) != 0 {
		t.Fatalf("expected non-nil empty SampleModels, got %#v", got.SampleModels)
	}
	if got.KeyPrefixHints == nil || len(got.KeyPrefixHints) != 0 {
		t.Fatalf("expected non-nil empty KeyPrefixHints, got %#v", got.KeyPrefixHints)
	}
	if got.Aliases == nil || len(got.Aliases) != 0 {
		t.Fatalf("expected non-nil empty Aliases, got %#v", got.Aliases)
	}

	existing := CatalogEntry{
		Slug:           "custom2",
		SampleModels:   []string{"m1"},
		KeyPrefixHints: []string{"sk-"},
		Aliases:        []string{"c2"},
	}
	got2 := normalizeEntry(existing)
	if len(got2.SampleModels) != 1 || len(got2.KeyPrefixHints) != 1 || len(got2.Aliases) != 1 {
		t.Fatalf("expected existing slices preserved, got %+v", got2)
	}
}

func TestLookupAndMatchKeyPrefixEdgeCases(t *testing.T) {
	for _, blank := range []string{"", "   ", "\t\n"} {
		if entry, ok := Lookup(blank); ok || entry.Slug != "" {
			t.Fatalf("Lookup(%q) = (%+v, %v), want empty/false", blank, entry, ok)
		}
	}

	// Short keys (< 4 chars) and unrecognized keys must not match.
	for _, key := range []string{"", "   ", "sk-", "abc", "unknown-nonexistent-prefix-123456"} {
		if entry, ok := MatchKeyPrefix(key); ok || entry.Slug != "" {
			t.Fatalf("MatchKeyPrefix(%q) = (%+v, %v), want empty/false", key, entry, ok)
		}
	}

	// Whitespace around a valid key must be trimmed and return a deep copy.
	entry, ok := MatchKeyPrefix("  sk-ant-api03-secret-token  ")
	if !ok || entry.Slug != "anthropic" {
		t.Fatalf("MatchKeyPrefix trimmed = (%q, %v), want anthropic", entry.Slug, ok)
	}
	entry.KeyPrefixHints[0] = "mutated"
	again, ok := MatchKeyPrefix("sk-ant-api03-secret-token")
	if !ok || again.KeyPrefixHints[0] == "mutated" {
		t.Fatalf("MatchKeyPrefix did not return a deep copy")
	}
}

func TestRegionAndProtocolFilterNormalization(t *testing.T) {
	regionCases := map[string]string{
		"":           "",
		"  ":         "",
		"all":        "",
		"ALL":        "",
		"cn":         RegionCN,
		"China":      RegionCN,
		"domestic":   RegionCN,
		"global":     RegionGlobal,
		"LOCAL":      RegionLocal,
		"eu-central": "eu-central",
	}
	for raw, want := range regionCases {
		if got := normalizeRegionFilter(raw); got != want {
			t.Errorf("normalizeRegionFilter(%q) = %q, want %q", raw, got, want)
		}
	}

	protocolCases := map[string]string{
		"":                   "",
		"all":                "",
		"openai":             ProtocolOpenAI,
		"openai-completions": ProtocolOpenAI,
		"openai_responses":   ProtocolOpenAIResponses,
		"openai-responses":   ProtocolOpenAIResponses,
		"anthropic":          ProtocolAnthropic,
		"anthropic-messages": ProtocolAnthropic,
		"gemini":             ProtocolGemini,
		"bedrock":            "bedrock",
	}
	for raw, want := range protocolCases {
		if got := normalizeProtocolFilter(raw); got != want {
			t.Errorf("normalizeProtocolFilter(%q) = %q, want %q", raw, got, want)
		}
	}

	// Search with alias filter strings and unknown filters.
	domestic := Search("", "domestic", "openai-completions", 0)
	if len(domestic) == 0 {
		t.Fatal("expected domestic + openai-completions search to return CN providers")
	}
	for _, e := range domestic {
		if e.Region != RegionCN || e.Protocol != ProtocolOpenAI {
			t.Errorf("unexpected entry %s: region=%q protocol=%q", e.Slug, e.Region, e.Protocol)
		}
	}

	geminiNative := Search("", "all", "gemini", 0)
	if len(geminiNative) == 0 {
		t.Fatal("expected protocol=gemini search to return at least gemini-native")
	}
	for _, e := range geminiNative {
		if e.Protocol != ProtocolGemini {
			t.Errorf("unexpected protocol %q for %s", e.Protocol, e.Slug)
		}
	}

	if hits := Search("", "unknown-region", "", 0); len(hits) != 0 {
		t.Fatalf("expected 0 hits for unknown region, got %d", len(hits))
	}
	if hits := Search("", "", "unknown-protocol", 0); len(hits) != 0 {
		t.Fatalf("expected 0 hits for unknown protocol, got %d", len(hits))
	}
}

func TestScoreTokenAndMultiTokenSearch(t *testing.T) {
	item := &indexedEntry{
		entry:        CatalogEntry{Slug: "acme-cloud", Tier: TierCurated},
		slugLower:    "acme-cloud",
		nameLower:    "acme ai platform",
		nameZHLower:  "极光云平台",
		baseURLLower: "https://api.acme-example.dev/v1",
		noteLower:    "supports fast batch inference",
		aliasesLower: []string{"jiguang", "acme-alias-pro"},
		modelsLower:  []string{"acme-ultra-70b"},
	}

	cases := []struct {
		tok  string
		want int
	}{
		{"acme-cloud", 100},     // exact slug
		{"jiguang", 95},         // exact alias
		{"acme-", 80},           // prefix slug
		{"极光云", 80},             // prefix nameZH
		{"acme-alias", 75},      // prefix alias
		{"cloud", 60},           // substring slug
		{"platform", 60},        // substring name
		{"云平", 60},              // substring nameZH
		{"alias-pro", 55},       // substring alias
		{"acme-example.dev", 40}, // baseURL substring
		{"ultra-70b", 25},       // model substring
		{"inference", 15},       // note substring
		{"nonexistent", 0},      // miss
	}
	for _, tc := range cases {
		if got := scoreToken(item, tc.tok); got != tc.want {
			t.Errorf("scoreToken(%q) = %d, want %d", tc.tok, got, tc.want)
		}
	}

	// Curated bonus (+5) and multi-token AND semantics.
	score, ok := scoreMatch(item, []string{"acme-cloud", "inference"})
	if !ok || score != 100+15+5 {
		t.Fatalf("scoreMatch(hit) = (%d, %v), want (120, true)", score, ok)
	}
	if s, ok := scoreMatch(item, []string{"acme-cloud", "missing"}); ok || s != 0 {
		t.Fatalf("scoreMatch(partial miss) = (%d, %v), want (0, false)", s, ok)
	}

	// Exercise model substring ranking via public Search.
	modelHits := Search("deepseek-r1", "", "", 5)
	if len(modelHits) == 0 {
		t.Fatal("expected model substring search for deepseek-r1 to match")
	}
	for _, h := range modelHits {
		matchedModel := false
		for _, m := range h.SampleModels {
			if strings.Contains(strings.ToLower(m), "deepseek-r1") {
				matchedModel = true
				break
			}
		}
		if !matchedModel {
			t.Errorf("expected hit %s to carry a deepseek-r1 sample model, got %v", h.Slug, h.SampleModels)
		}
	}

	if none := Search("deepseek zz_no_such_token_999", "", "", 5); len(none) != 0 {
		t.Fatalf("expected multi-token miss to return 0 results, got %d", len(none))
	}
}
