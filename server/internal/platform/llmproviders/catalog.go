package llmproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/llmproviders/catalogdata"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const maxCatalogRefreshBytes = 4 << 20 // 4 MiB

var (
	catalogRefreshMu  sync.RWMutex
	catalogRefreshURL string
)

// SetCatalogRefreshURL configures the optional remote catalog refresh endpoint
// (wired from FDBASE_CATALOG_REFRESH_URL). Empty value restores offline-only embedded catalog mode.
func SetCatalogRefreshURL(rawURL string) {
	catalogRefreshMu.Lock()
	catalogRefreshURL = strings.TrimSpace(rawURL)
	catalogRefreshMu.Unlock()
}

// GetCatalogRefreshURL returns the currently configured remote catalog refresh URL.
func GetCatalogRefreshURL() string {
	catalogRefreshMu.RLock()
	defer catalogRefreshMu.RUnlock()
	return catalogRefreshURL
}

// FetchCatalogSnapshot fetches and validates a remote catalog JSON document from rawURL
// (defaulting to GetCatalogRefreshURL()) using netsec SSRF protection, same-origin redirect
// blocking, and a strict 4 MiB response body cap.
func FetchCatalogSnapshot(ctx context.Context, rawURL string, allowPrivateLAN bool, client *http.Client) ([]CatalogEntry, error) {
	target := strings.TrimSpace(rawURL)
	if target == "" {
		target = GetCatalogRefreshURL()
	}
	if target == "" {
		return nil, fmt.Errorf("gateway: FDBASE_CATALOG_REFRESH_URL is not configured")
	}
	policy := netsec.PolicyForProvider(false, allowPrivateLAN)
	if client == nil {
		if _, err := policy.ValidateURL(target); err != nil {
			return nil, MapNetsecError(err, false)
		}
		client = netsec.NewSafeHTTPClient(policy, 15*time.Second)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gateway: catalog refresh returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxCatalogRefreshBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxCatalogRefreshBytes {
		return nil, fmt.Errorf("gateway: catalog refresh payload exceeds 4 MiB")
	}
	var doc struct {
		Providers []CatalogEntry `json:"providers"`
	}
	if err := json.Unmarshal(body, &doc); err == nil && len(doc.Providers) > 0 {
		return doc.Providers, nil
	}
	var arr []CatalogEntry
	if err := json.Unmarshal(body, &arr); err != nil {
		return nil, fmt.Errorf("gateway: decode catalog refresh JSON: %w", err)
	}
	return arr, nil
}

// CatalogEntry re-exports the embedded provider catalog template structure so HTTP handlers
// and callers do not need to import the internal catalogdata subpackage directly.
type CatalogEntry = catalogdata.CatalogEntry

// SearchCatalog searches the embedded 200+ provider catalog with optional query, region,
// protocol, and limit filters. Empty query preserves canonical ordering (11 FDBase presets first,
// then curated, then long-tail).
func SearchCatalog(query, region, protocol string, limit int) []CatalogEntry {
	return catalogdata.Search(query, region, protocol, limit)
}

// LookupCatalog returns a provider template by case-insensitive slug from the embedded catalog.
func LookupCatalog(slug string) (CatalogEntry, bool) {
	return catalogdata.Lookup(slug)
}

// AllCatalog returns a defensive copy of every provider template in the embedded catalog.
func AllCatalog() []CatalogEntry {
	return catalogdata.All()
}

// CuratedCatalog returns a defensive copy of all curated provider templates.
func CuratedCatalog() []CatalogEntry {
	return catalogdata.Curated()
}

// CatalogCount returns the total number of embedded provider templates.
func CatalogCount() int {
	return catalogdata.Count()
}

// MatchKeyPrefix detects a provider template from an unambiguous API key prefix.
func MatchKeyPrefix(apiKey string) (CatalogEntry, bool) {
	return catalogdata.MatchKeyPrefix(apiKey)
}

// LookupPresetOrCatalog resolves provider defaults first from the 11 canonical BuiltinPresets
// and then falls back to the 200+ embedded catalogdata entries.
func LookupPresetOrCatalog(slug string) (ProviderPreset, bool) {
	if p, ok := LookupPreset(slug); ok {
		return p, true
	}
	if entry, ok := catalogdata.Lookup(slug); ok {
		return ProviderPreset{
			Slug:                  entry.Slug,
			Name:                  entry.Name,
			Region:                entry.Region,
			Protocol:              entry.Protocol,
			BaseURL:               entry.BaseURL,
			PricingCurrency:       entry.PricingCurrency,
			GatewayRewriteProfile: entry.GatewayRewriteProfile,
			IsLocal:               entry.IsLocal,
			SampleModels:          append([]string(nil), entry.SampleModels...),
		}, true
	}
	return ProviderPreset{}, false
}

// InferModelCapabilities derives lightweight baseline capability tags (vision, reasoning,
// tools, embedding, context_window) from canonical model IDs when upstream /models metadata
// does not supply explicit fields.
func InferModelCapabilities(modelID string) map[string]any {
	id := strings.ToLower(strings.TrimSpace(modelID))
	caps := map[string]any{
		"tools":     false,
		"vision":    false,
		"reasoning": false,
		"embedding": false,
	}
	if id == "" {
		return caps
	}

	// Embeddings
	if strings.Contains(id, "embed") || strings.Contains(id, "bge-") || strings.HasPrefix(id, "bge") ||
		strings.Contains(id, "rerank") || strings.Contains(id, "e5-") {
		caps["embedding"] = true
		return caps
	}

	// Reasoning models
	if strings.Contains(id, "reasoner") || strings.Contains(id, "thinking") ||
		strings.Contains(id, "deepseek-r1") || strings.Contains(id, "qwq") ||
		strings.HasPrefix(id, "o1") || strings.HasPrefix(id, "o3") || strings.HasPrefix(id, "o4") ||
		strings.Contains(id, "/o1") || strings.Contains(id, "/o3") || strings.Contains(id, "/o4") ||
		strings.Contains(id, "claude-opus-4") || strings.Contains(id, "claude-sonnet-4") ||
		strings.Contains(id, "claude-3-7") || strings.Contains(id, "gemini-2.5") ||
		strings.Contains(id, "gpt-5") || strings.Contains(id, "kimi-k2") || strings.Contains(id, "glm-5") {
		caps["reasoning"] = true
	}

	// Vision / multimodal
	if strings.Contains(id, "vision") || strings.Contains(id, "-vl") || strings.Contains(id, "vl-") ||
		strings.Contains(id, "gpt-4o") || strings.Contains(id, "gpt-4.1") || strings.Contains(id, "gpt-5") ||
		strings.Contains(id, "claude-3") || strings.Contains(id, "claude-sonnet-4") ||
		strings.Contains(id, "claude-opus-4") || strings.Contains(id, "claude-haiku-4") ||
		strings.Contains(id, "gemini-") || strings.Contains(id, "pixtral") ||
		strings.Contains(id, "qwen-vl") || strings.Contains(id, "qwen2.5-vl") || strings.Contains(id, "qwen3-vl") ||
		strings.Contains(id, "glm-4v") || strings.Contains(id, "kimi-k2.5") {
		caps["vision"] = true
	}

	// Tool calling
	if strings.Contains(id, "gpt-") || strings.Contains(id, "claude-") ||
		strings.Contains(id, "gemini-") || strings.Contains(id, "deepseek-") ||
		strings.Contains(id, "qwen") || strings.Contains(id, "glm-") ||
		strings.Contains(id, "kimi-") || strings.Contains(id, "moonshot-") ||
		strings.Contains(id, "doubao-") || strings.Contains(id, "minimax") ||
		strings.Contains(id, "llama3") || strings.Contains(id, "llama-3") ||
		strings.Contains(id, "mistral") || strings.Contains(id, "grok-") ||
		strings.HasPrefix(id, "o1") || strings.HasPrefix(id, "o3") || strings.HasPrefix(id, "o4") {
		caps["tools"] = true
	}

	// Approximate context window hints
	switch {
	case strings.Contains(id, "gemini-2.5") || strings.Contains(id, "gemini-1.5") || strings.Contains(id, "gpt-4.1"):
		caps["context_window"] = 1048576
	case strings.Contains(id, "gpt-5"):
		caps["context_window"] = 400000
	case strings.Contains(id, "claude-"):
		caps["context_window"] = 200000
	case strings.Contains(id, "deepseek-") || strings.Contains(id, "gpt-4o") || strings.Contains(id, "kimi-k2") || strings.Contains(id, "qwen3"):
		caps["context_window"] = 128000
	}

	return caps
}
