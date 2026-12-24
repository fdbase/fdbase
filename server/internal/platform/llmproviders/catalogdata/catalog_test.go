package catalogdata_test

import (
	"bytes"
	"compress/gzip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/llmproviders/catalogdata"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to resolve caller path")
	}
	// file = <repo>/server/internal/platform/llmproviders/catalogdata/catalog_test.go
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", ".."))
}

func TestCatalogInvariants(t *testing.T) {
	all := catalogdata.All()
	if len(all) < 220 {
		t.Fatalf("expected >= 220 catalog entries, got %d", len(all))
	}
	if catalogdata.Count() != len(all) {
		t.Fatalf("Count()=%d does not match len(All())=%d", catalogdata.Count(), len(all))
	}

	validRegions := map[string]bool{
		catalogdata.RegionCN:     true,
		catalogdata.RegionGlobal: true,
		catalogdata.RegionLocal:  true,
	}
	validGroups := map[string]bool{
		catalogdata.GroupDomestic: true,
		catalogdata.GroupGlobal:   true,
		catalogdata.GroupGateway:  true,
		catalogdata.GroupLocal:    true,
	}
	validTiers := map[string]bool{
		catalogdata.TierCurated: true,
		catalogdata.TierMore:    true,
	}
	validProtocols := map[string]bool{
		catalogdata.ProtocolOpenAI:          true,
		catalogdata.ProtocolOpenAIResponses: true,
		catalogdata.ProtocolAnthropic:       true,
		catalogdata.ProtocolGemini:          true,
	}
	validCurrencies := map[string]bool{
		catalogdata.CurrencyUSD: true,
		catalogdata.CurrencyCNY: true,
	}
	validIconTones := map[string]bool{
		catalogdata.IconToneMono:  true,
		catalogdata.IconToneColor: true,
	}
	validIconFrames := map[string]bool{
		catalogdata.IconFrameNone:  true,
		catalogdata.IconFrameLight: true,
		catalogdata.IconFrameDark:  true,
	}

	seenSlugs := make(map[string]struct{}, len(all))
	curatedCount := 0
	moreCount := 0
	curatedGroups := map[string]int{}

	for _, e := range all {
		if e.Slug == "" {
			t.Fatalf("found catalog entry with empty slug")
		}
		if e.Slug != strings.ToLower(strings.TrimSpace(e.Slug)) {
			t.Errorf("slug %q must be trimmed lowercase", e.Slug)
		}
		if _, dup := seenSlugs[e.Slug]; dup {
			t.Errorf("duplicate slug: %q", e.Slug)
		}
		seenSlugs[e.Slug] = struct{}{}

		if strings.TrimSpace(e.Name) == "" {
			t.Errorf("%s: empty name", e.Slug)
		}
		if strings.TrimSpace(e.NameZH) == "" {
			t.Errorf("%s: empty name_zh", e.Slug)
		}
		if !validRegions[e.Region] {
			t.Errorf("%s: invalid region %q", e.Slug, e.Region)
		}
		if !validGroups[e.Group] {
			t.Errorf("%s: invalid group %q", e.Slug, e.Group)
		}
		if !validTiers[e.Tier] {
			t.Errorf("%s: invalid tier %q", e.Slug, e.Tier)
		}
		if !validProtocols[e.Protocol] {
			t.Errorf("%s: invalid protocol %q", e.Slug, e.Protocol)
		}
		if !validCurrencies[e.PricingCurrency] {
			t.Errorf("%s: invalid pricing_currency %q", e.Slug, e.PricingCurrency)
		}
		if !validIconTones[e.IconTone] {
			t.Errorf("%s: invalid icon_tone %q", e.Slug, e.IconTone)
		}
		if !validIconFrames[e.IconFrame] {
			t.Errorf("%s: invalid icon_frame %q", e.Slug, e.IconFrame)
		}

		parsedURL, err := url.Parse(e.BaseURL)
		if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") || parsedURL.Host == "" {
			t.Errorf("%s: invalid base_url %q", e.Slug, e.BaseURL)
		}

		if e.Icon != "" && !strings.HasPrefix(e.IconPath, "/provider-icons/") {
			t.Errorf("%s: icon=%q must have /provider-icons/ icon_path, got %q", e.Slug, e.Icon, e.IconPath)
		}
		if e.Icon == "" && e.IconPath != "" {
			t.Errorf("%s: icon_path=%q set while icon is empty", e.Slug, e.IconPath)
		}
		if e.SampleModels == nil || e.KeyPrefixHints == nil || e.Aliases == nil {
			t.Errorf("%s: slices must be non-nil", e.Slug)
		}

		if e.Tier == catalogdata.TierCurated {
			curatedCount++
			curatedGroups[e.Group]++
		} else {
			moreCount++
		}
	}

	if curatedCount < 45 {
		t.Errorf("expected >= 45 curated entries, got %d", curatedCount)
	}
	if moreCount < 170 {
		t.Errorf("expected >= 170 more entries, got %d", moreCount)
	}
	for g := range validGroups {
		if curatedGroups[g] == 0 {
			t.Errorf("curated tier missing entries for group %q", g)
		}
	}
	if len(catalogdata.Curated()) != curatedCount {
		t.Errorf("Curated() length %d != expected %d", len(catalogdata.Curated()), curatedCount)
	}
}

func TestBuiltin11AndLocalPresetsCompatibility(t *testing.T) {
	type expected struct {
		region   string
		protocol string
		baseURL  string
		currency string
		isLocal  bool
	}

	required11 := map[string]expected{
		"openai":     {region: "global", protocol: "openai", baseURL: "https://api.openai.com/v1", currency: "USD"},
		"anthropic":  {region: "global", protocol: "anthropic", baseURL: "https://api.anthropic.com", currency: "USD"},
		"gemini":     {region: "global", protocol: "openai", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", currency: "USD"},
		"openrouter": {region: "global", protocol: "openai", baseURL: "https://openrouter.ai/api/v1", currency: "USD"},
		"ollama":     {region: "local", protocol: "openai", baseURL: "http://127.0.0.1:11434/v1", currency: "USD", isLocal: true},
		"deepseek":   {region: "cn", protocol: "openai", baseURL: "https://api.deepseek.com/v1", currency: "CNY"},
		"bailian":    {region: "cn", protocol: "openai", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", currency: "CNY"},
		"zhipu":      {region: "cn", protocol: "openai", baseURL: "https://open.bigmodel.cn/api/paas/v4", currency: "CNY"},
		"kimi":       {region: "cn", protocol: "openai", baseURL: "https://api.moonshot.cn/v1", currency: "CNY"},
		"doubao":     {region: "cn", protocol: "openai", baseURL: "https://ark.cn-beijing.volces.com/api/v3", currency: "CNY"},
		"minimax":    {region: "cn", protocol: "anthropic", baseURL: "https://api.minimaxi.com/anthropic", currency: "CNY"},
	}

	// Ensure the 11 FDBase canonical presets are pinned at the top of All()
	all := catalogdata.All()
	pinnedTop := make(map[string]bool, 11)
	for _, e := range all[:11] {
		pinnedTop[e.Slug] = true
	}

	for slug, want := range required11 {
		if !pinnedTop[slug] {
			t.Errorf("canonical preset %q is not pinned in top 11 entries", slug)
		}
		got, ok := catalogdata.Lookup(slug)
		if !ok {
			t.Fatalf("missing required FDBase preset %q", slug)
		}
		if got.Tier != catalogdata.TierCurated {
			t.Errorf("%s: expected tier=curated, got %q", slug, got.Tier)
		}
		if got.Region != want.region {
			t.Errorf("%s: region=%q, want %q", slug, got.Region, want.region)
		}
		if got.Protocol != want.protocol {
			t.Errorf("%s: protocol=%q, want %q", slug, got.Protocol, want.protocol)
		}
		if got.BaseURL != want.baseURL {
			t.Errorf("%s: base_url=%q, want %q", slug, got.BaseURL, want.baseURL)
		}
		if got.PricingCurrency != want.currency {
			t.Errorf("%s: pricing_currency=%q, want %q", slug, got.PricingCurrency, want.currency)
		}
		if got.IsLocal != want.isLocal {
			t.Errorf("%s: is_local=%v, want %v", slug, got.IsLocal, want.isLocal)
		}
		if len(got.SampleModels) == 0 {
			t.Errorf("%s: expected non-empty sample_models", slug)
		}
	}

	localExtras := map[string]string{
		"lmstudio": "http://127.0.0.1:1234/v1",
		"vllm":     "http://127.0.0.1:8000/v1",
		"mlx":      "http://127.0.0.1:8080/v1",
	}
	for slug, wantURL := range localExtras {
		got, ok := catalogdata.Lookup(slug)
		if !ok {
			t.Fatalf("missing required local inference preset %q", slug)
		}
		if !got.IsLocal || got.Region != catalogdata.RegionLocal || got.Group != catalogdata.GroupLocal {
			t.Errorf("%s: expected local region/group/is_local, got region=%q group=%q is_local=%v",
				slug, got.Region, got.Group, got.IsLocal)
		}
		if got.Tier != catalogdata.TierCurated {
			t.Errorf("%s: expected tier=curated, got %q", slug, got.Tier)
		}
		if got.BaseURL != wantURL {
			t.Errorf("%s: base_url=%q, want %q", slug, got.BaseURL, wantURL)
		}
	}
}

func TestCatalogJSONGzipBudget(t *testing.T) {
	raw := catalogdata.RawJSON()
	if len(raw) == 0 {
		t.Fatal("embedded catalog.json is empty")
	}
	var buf bytes.Buffer
	gz, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		t.Fatalf("create gzip writer: %v", err)
	}
	if _, err := gz.Write(raw); err != nil {
		t.Fatalf("write gzip: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}

	const maxGzipBytes = 60 * 1024
	if buf.Len() > maxGzipBytes {
		t.Fatalf("catalog.json gzip size %d bytes exceeds %d bytes (60 KB) budget", buf.Len(), maxGzipBytes)
	}
	t.Logf("catalog.json raw=%d B, gzip=%d B (%.2f KB)", len(raw), buf.Len(), float64(buf.Len())/1024)
}

func TestStaticIconAssetsExist(t *testing.T) {
	publicDir := filepath.Join(repoRoot(t), "web", "public")
	if _, err := os.Stat(publicDir); err != nil {
		t.Fatalf("web/public directory missing at %s: %v", publicDir, err)
	}

	all := catalogdata.All()
	verified := 0
	for _, e := range all {
		if e.IconPath == "" {
			continue
		}
		if !strings.HasPrefix(e.IconPath, "/provider-icons/") {
			t.Errorf("%s: unexpected icon_path prefix %q", e.Slug, e.IconPath)
			continue
		}
		rel := strings.TrimPrefix(e.IconPath, "/")
		full := filepath.Join(publicDir, filepath.FromSlash(rel))
		info, err := os.Stat(full)
		if err != nil {
			t.Errorf("%s: declared icon_path %q missing at %s: %v", e.Slug, e.IconPath, full, err)
			continue
		}
		if info.IsDir() || info.Size() == 0 {
			t.Errorf("%s: icon file %s is empty or a directory", e.Slug, full)
			continue
		}
		verified++
	}
	if verified < 180 {
		t.Errorf("expected >= 180 catalog entries with verified static icons, got %d", verified)
	}
}

func TestLookupSearchAndKeyPrefix(t *testing.T) {
	// Case-insensitive lookup + immutability check
	got, ok := catalogdata.Lookup("  DeepSeek ")
	if !ok || got.Slug != "deepseek" {
		t.Fatalf("Lookup(DeepSeek) failed: ok=%v slug=%q", ok, got.Slug)
	}
	got.SampleModels[0] = "mutated-model"
	again, _ := catalogdata.Lookup("deepseek")
	if again.SampleModels[0] == "mutated-model" {
		t.Fatal("Lookup did not return a deep copy of SampleModels")
	}

	if _, ok := catalogdata.Lookup("nonexistent-provider-xyz"); ok {
		t.Fatal("expected nonexistent slug lookup to return false")
	}

	// Search by Chinese name, domain, alias, region, protocol, and limit
	zhHits := catalogdata.Search("智谱", "", "", 5)
	if len(zhHits) == 0 || zhHits[0].Slug != "zhipu" {
		t.Fatalf("expected Search(\"智谱\") top hit to be zhipu, got %+v", zhHits)
	}

	domainHits := catalogdata.Search("dashscope.aliyuncs.com", "cn", "openai", 5)
	if len(domainHits) == 0 || domainHits[0].Slug != "bailian" {
		t.Fatalf("expected domain search for dashscope.aliyuncs.com to return bailian, got %+v", domainHits)
	}

	anthHits := catalogdata.Search("", "", "anthropic", 0)
	if len(anthHits) < 4 {
		t.Fatalf("expected >= 4 anthropic protocol providers, got %d", len(anthHits))
	}
	for _, h := range anthHits {
		if h.Protocol != catalogdata.ProtocolAnthropic {
			t.Errorf("expected anthropic protocol, got %q for %s", h.Protocol, h.Slug)
		}
	}

	localHits := catalogdata.Search("", "local", "", 0)
	if len(localHits) < 4 {
		t.Fatalf("expected >= 4 local providers, got %d", len(localHits))
	}
	for _, h := range localHits {
		if h.Region != catalogdata.RegionLocal {
			t.Errorf("expected local region, got %q for %s", h.Region, h.Slug)
		}
	}

	limited := catalogdata.Search("", "", "", 10)
	if len(limited) != 10 {
		t.Fatalf("expected limit=10 to return 10 items, got %d", len(limited))
	}

	// Key prefix detection
	prefixCases := map[string]string{
		"sk-ant-api03-testkey": "anthropic",
		"sk-or-v1-testkey":     "openrouter",
		"sk-proj-testkey":      "openai",
		"AIzaSyTestKey12345":   "gemini",
		"gsk_testkey12345":     "groq",
		"xai-testkey12345":     "xai",
		"nvapi-testkey12345":   "nvidia",
	}
	for key, wantSlug := range prefixCases {
		entry, ok := catalogdata.MatchKeyPrefix(key)
		if !ok || entry.Slug != wantSlug {
			t.Errorf("MatchKeyPrefix(%q) = (%q, %v), want %q", key, entry.Slug, ok, wantSlug)
		}
	}
}

func TestCuratedDisplayNamesCleanAndAliasesSearchable(t *testing.T) {
	curated := catalogdata.Curated()
	globalCurated := make([]catalogdata.CatalogEntry, 0, 20)
	seenGlobalNames := map[string]string{}

	for _, e := range curated {
		if strings.ContainsAny(e.Name, "()（）") {
			t.Errorf("curated %s has parenthetical annotation in name: %q", e.Slug, e.Name)
		}
		if strings.ContainsAny(e.NameZH, "()（）") {
			t.Errorf("curated %s has parenthetical annotation in name_zh: %q", e.Slug, e.NameZH)
		}
		if e.Group == catalogdata.GroupGlobal {
			globalCurated = append(globalCurated, e)
			nameKey := strings.ToLower(e.NameZH)
			if prev, dup := seenGlobalNames[nameKey]; dup {
				t.Errorf("duplicate global curated display name %q: %s and %s", e.NameZH, prev, e.Slug)
			}
			seenGlobalNames[nameKey] = e.Slug
		}
	}

	// gemini-native and moonshotai must exist in catalog as tier="more" (not crowding global curated)
	for _, slug := range []string{"gemini-native", "moonshotai"} {
		e, ok := catalogdata.Lookup(slug)
		if !ok {
			t.Fatalf("expected %q to remain searchable in catalog", slug)
		}
		if e.Tier != catalogdata.TierMore {
			t.Errorf("expected %q tier=%q, got %q", slug, catalogdata.TierMore, e.Tier)
		}
	}

	// Top 6 global curated must be clean flagship vendors without duplicates or Kimi
	wantGlobalTop6 := []string{"openai", "anthropic", "gemini", "xai", "groq", "mistral"}
	if len(globalCurated) < len(wantGlobalTop6) {
		t.Fatalf("expected >= %d global curated entries, got %d", len(wantGlobalTop6), len(globalCurated))
	}
	for i, wantSlug := range wantGlobalTop6 {
		if globalCurated[i].Slug != wantSlug {
			t.Errorf("global curated[%d] = %q (%q), want %q", i, globalCurated[i].Slug, globalCurated[i].NameZH, wantSlug)
		}
	}

	// Stripped parenthetical terms must remain 100% searchable via aliases
	aliasCases := map[string]string{
		"深度求索":          "deepseek",
		"通义":            "bailian",
		"通义千问":          "bailian",
		"BigModel":      "zhipu",
		"月之暗面":          "kimi",
		"豆包":            "doubao",
		"稀宇科技":          "minimax",
		"Claude":        "anthropic",
		"Grok":          "xai",
		"Apple Silicon": "mlx",
		"推理时代":          "aihubmix",
		"gemini-native": "gemini-native",
	}
	for query, wantSlug := range aliasCases {
		hits := catalogdata.Search(query, "", "", 5)
		if len(hits) == 0 || hits[0].Slug != wantSlug {
			got := "<none>"
			if len(hits) > 0 {
				got = hits[0].Slug
			}
			t.Errorf("Search(%q) top hit = %q, want %q", query, got, wantSlug)
		}
	}

	localHits := catalogdata.Search("本地", "", "", 10)
	if len(localHits) < 4 {
		t.Errorf("Search(\"本地\") expected >= 4 hits, got %d", len(localHits))
	}
}

func TestCatalogConcurrentAccess(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = catalogdata.All()
			_ = catalogdata.Search("openai", "global", "openai", 5)
			_, _ = catalogdata.Lookup("bailian")
			_, _ = catalogdata.MatchKeyPrefix("sk-ant-api03-race")
		}()
	}
	wg.Wait()
}
