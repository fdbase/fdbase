package gateway

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
)

var (
	ErrNotFound           = errors.New("gateway: not found")
	ErrConflict           = errors.New("gateway: already exists")
	ErrInvalid            = errors.New("gateway: invalid input")
	ErrModelNotFound      = fmt.Errorf("%w: model or provider", ErrNotFound)
	ErrLocalOnlyViolation = errors.New("gateway: space local_only policy forbids non-local model provider")
)

var providerSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

// defaultUnitsPerUSD provides static baseline FX rates expressed as currency units per 1 USD.
// Callers may override per-record rates via UsageRecord.FXRate.
var defaultUnitsPerUSD = map[string]float64{
	"USD": 1.0,
	"CNY": 7.25,
	"EUR": 0.92,
	"GBP": 0.79,
	"JPY": 155.0,
	"HKD": 7.80,
	"SGD": 1.34,
}

// DefaultFXRate returns the multiplicative conversion factor from fromCurrency into toCurrency.
// Example: DefaultFXRate("USD", "CNY") == 7.25, DefaultFXRate("CNY", "USD") == 1/7.25.
func DefaultFXRate(fromCurrency, toCurrency string) float64 {
	from := strings.ToUpper(strings.TrimSpace(fromCurrency))
	to := strings.ToUpper(strings.TrimSpace(toCurrency))
	if from == "" {
		from = "USD"
	}
	if to == "" {
		to = "USD"
	}
	if from == to {
		return 1.0
	}
	fromPerUSD, okFrom := defaultUnitsPerUSD[from]
	toPerUSD, okTo := defaultUnitsPerUSD[to]
	if !okFrom || !okTo || fromPerUSD <= 0 || toPerUSD <= 0 {
		return 1.0
	}
	return toPerUSD / fromPerUSD
}

// FallbackTarget describes a single hop in model_aliases.fallback_chain.
type FallbackTarget struct {
	ProviderID   string   `json:"provider_id,omitempty"`
	ProviderSlug string   `json:"provider_slug,omitempty"`
	Model        string   `json:"model"`
	Weight       int      `json:"weight,omitempty"`
	OnErrors     []string `json:"on_errors,omitempty"`
}

// Provider represents a configured model provider safe for external API responses.
// It intentionally excludes plaintext or encrypted API keys and plaintext extra header values.
type Provider struct {
	ID                    string            `json:"id"`
	OrgID                 string            `json:"org_id"`
	Slug                  string            `json:"slug"`
	Name                  string            `json:"name"`
	ProviderPreset        string            `json:"provider_preset"`
	Protocol              string            `json:"protocol"`
	AuthMode              string            `json:"auth_mode"`
	PricingCurrency       string            `json:"pricing_currency"`
	BaseURL               string            `json:"base_url"`
	HasAPIKey             bool              `json:"has_api_key"`
	APIKeyMasked          string            `json:"api_key_masked"`
	KeyCount              int               `json:"key_count,omitempty"`
	ExtraHeaderKeys       []string          `json:"extra_header_keys"`
	ExtraHeadersMasked    map[string]string `json:"extra_headers_masked,omitempty"`
	IsLocal               bool              `json:"is_local"`
	GatewayRewriteProfile string            `json:"gateway_rewrite_profile"`
	Capabilities          map[string]any    `json:"capabilities"`
	CompatFlags           map[string]any    `json:"compat_flags"`
	RequestOptions        map[string]any    `json:"request_options"`
	DiscoveredModels      []DiscoveredModel `json:"discovered_models"`
	HealthStatus          string            `json:"health_status"`
	LastProbeAt           *time.Time        `json:"last_probe_at,omitempty"`
	LastProbeLatencyMS    *int              `json:"last_probe_latency_ms,omitempty"`
	LastProbeError        string            `json:"last_probe_error,omitempty"`
	Revision              int64             `json:"revision"`
	Enabled               bool              `json:"enabled"`
	CreatedAt             time.Time         `json:"created_at"`
	UpdatedAt             time.Time         `json:"updated_at"`
}

// ProviderSecret holds decrypted upstream credentials for control-plane-only use.
type ProviderSecret struct {
	Provider     Provider          `json:"provider"`
	APIKey       string            `json:"-"`
	ExtraHeaders map[string]string `json:"-"`
}

// CreateProviderInput defines parameters for registering a model provider.
type CreateProviderInput struct {
	OrgID                 string            `json:"org_id"`
	Slug                  string            `json:"slug"`
	Name                  string            `json:"name"`
	ProviderPreset        string            `json:"provider_preset"`
	Protocol              string            `json:"protocol"`
	AuthMode              string            `json:"auth_mode,omitempty"`
	PricingCurrency       string            `json:"pricing_currency"`
	BaseURL               string            `json:"base_url"`
	APIKey                string            `json:"api_key"`
	ExtraHeaders          map[string]string `json:"extra_headers,omitempty"`
	IsLocal               *bool             `json:"is_local,omitempty"`
	GatewayRewriteProfile *string           `json:"gateway_rewrite_profile,omitempty"`
	Capabilities          map[string]any    `json:"capabilities,omitempty"`
	CompatFlags           map[string]any    `json:"compat_flags,omitempty"`
	RequestOptions        map[string]any    `json:"request_options,omitempty"`
	DiscoveredModels      []DiscoveredModel `json:"discovered_models,omitempty"`
	Enabled               *bool             `json:"enabled,omitempty"`
}

// UpdateProviderInput defines partial update fields for an existing model provider.
// When ExpectedRevision is non-nil, UpdateProvider enforces optimistic concurrency control
// and returns ErrCodeSettingsConflict (HTTP 409) if the persisted revision has moved.
type UpdateProviderInput struct {
	OrgID                 string            `json:"org_id"`
	ID                    string            `json:"id"`
	Name                  *string           `json:"name,omitempty"`
	Protocol              *string           `json:"protocol,omitempty"`
	AuthMode              *string           `json:"auth_mode,omitempty"`
	PricingCurrency       *string           `json:"pricing_currency,omitempty"`
	BaseURL               *string           `json:"base_url,omitempty"`
	APIKey                *string           `json:"api_key,omitempty"`
	ExtraHeaders          map[string]string `json:"extra_headers,omitempty"`
	ClearExtraHeaders     bool              `json:"clear_extra_headers,omitempty"`
	RemoveExtraHeaderKeys []string          `json:"remove_extra_header_keys,omitempty"`
	IsLocal               *bool             `json:"is_local,omitempty"`
	GatewayRewriteProfile *string           `json:"gateway_rewrite_profile,omitempty"`
	Capabilities          map[string]any    `json:"capabilities,omitempty"`
	CompatFlags           map[string]any    `json:"compat_flags,omitempty"`
	RequestOptions        map[string]any    `json:"request_options,omitempty"`
	DiscoveredModels      []DiscoveredModel `json:"discovered_models,omitempty"`
	ExpectedRevision      *int64            `json:"revision,omitempty"`
	Enabled               *bool             `json:"enabled,omitempty"`
}

// ModelAlias maps a logical alias (e.g. default, fast, code, embedding, reasoning, vision)
// to an upstream provider/model plus multi-hop failover, rate/budget limits, and pricing metadata.
type ModelAlias struct {
	ID                         string           `json:"id"`
	OrgID                      string           `json:"org_id"`
	Alias                      string           `json:"alias"`
	ProviderID                 string           `json:"provider_id"`
	ProviderSlug               string           `json:"provider_slug,omitempty"`
	UpstreamModel              string           `json:"upstream_model"`
	FallbackProviderID         *string          `json:"fallback_provider_id,omitempty"`
	FallbackModel              *string          `json:"fallback_model,omitempty"`
	FallbackChain              []FallbackTarget `json:"fallback_chain"`
	RoutingStrategy            string           `json:"routing_strategy"`
	RateLimitRPM               *int             `json:"rate_limit_rpm,omitempty"`
	RateLimitTPM               *int             `json:"rate_limit_tpm,omitempty"`
	DailyBudgetMicros          *int64           `json:"daily_budget_micros,omitempty"`
	PricingCurrency            string           `json:"pricing_currency"`
	PricingOverrides           map[string]any   `json:"pricing_overrides"`
	ModelCapabilities          map[string]any   `json:"model_capabilities"`
	EmbeddingDim               *int             `json:"embedding_dim,omitempty"`
	InputPricePer1MCents       float64          `json:"input_price_per_1m_cents"`
	OutputPricePer1MCents      float64          `json:"output_price_per_1m_cents"`
	CachedInputPricePer1MCents float64          `json:"cached_input_price_per_1m_cents"`
	CreatedAt                  time.Time        `json:"created_at"`
	UpdatedAt                  time.Time        `json:"updated_at"`
}

// UpsertAliasInput creates or updates a model alias binding for an organization.
type UpsertAliasInput struct {
	OrgID                      string           `json:"org_id"`
	Alias                      string           `json:"alias"`
	ProviderID                 string           `json:"provider_id"`
	UpstreamModel              string           `json:"upstream_model"`
	FallbackProviderID         *string          `json:"fallback_provider_id,omitempty"`
	FallbackModel              *string          `json:"fallback_model,omitempty"`
	FallbackChain              []FallbackTarget `json:"fallback_chain,omitempty"`
	RoutingStrategy            string           `json:"routing_strategy,omitempty"`
	RateLimitRPM               *int             `json:"rate_limit_rpm,omitempty"`
	RateLimitTPM               *int             `json:"rate_limit_tpm,omitempty"`
	DailyBudgetMicros          *int64           `json:"daily_budget_micros,omitempty"`
	PricingCurrency            string           `json:"pricing_currency,omitempty"`
	PricingOverrides           map[string]any   `json:"pricing_overrides,omitempty"`
	ModelCapabilities          map[string]any   `json:"model_capabilities,omitempty"`
	EmbeddingDim               *int             `json:"embedding_dim,omitempty"`
	InputPricePer1MCents       float64          `json:"input_price_per_1m_cents"`
	OutputPricePer1MCents      float64          `json:"output_price_per_1m_cents"`
	CachedInputPricePer1MCents float64          `json:"cached_input_price_per_1m_cents"`
}

// ResolvedModel holds the resolved upstream target, decrypted key & headers (control-plane memory only),
// failover metadata, and pricing metadata for a gateway proxy request.
type ResolvedModel struct {
	Alias                      string
	UpstreamModel              string
	EmbeddingDim               int
	Provider                   Provider
	APIKey                     string            `json:"-"`
	ExtraHeaders               map[string]string `json:"-"`
	FallbackChain              []FallbackTarget
	RoutingStrategy            string
	RateLimitRPM               int
	RateLimitTPM               int
	DailyBudgetMicros          int64
	PricingCurrency            string
	PricingOverrides           map[string]any
	InputPricePer1MCents       float64
	OutputPricePer1MCents      float64
	CachedInputPricePer1MCents float64
}

// UsageRecord represents a single LLM invocation to be converted and appended to llm_usage_logs.
// Supports 6-dimensional raw token counters and integer micro-unit multi-currency billing.
type UsageRecord struct {
	OrgID                      string
	UserID                     string
	SpaceID                    string
	ConversationID             string
	RunID                      string
	ProviderID                 string
	Model                      string
	Source                     string
	Protocol                   string
	PromptTokens               int
	CompletionTokens           int
	CachedTokens               int
	ReasoningTokens            int
	CacheWrite5mTokens         int
	CacheWrite1hTokens         int
	PromptExcludesCache        bool
	PromptIncludesCache        bool
	OriginalCurrency           string
	BaseCurrency               string
	FXRate                     float64
	InputPricePer1MCents       float64
	OutputPricePer1MCents      float64
	CachedInputPricePer1MCents float64
	PricingOverrides           map[string]any
	CostMicros                 *int64
	EstimatedCostCents         *int64
	PreReservedMicros          int64
	IsEstimated                bool
	LatencyMS                  int
	CreatedAt                  time.Time
}

// SpaceUsageSummary aggregates token usage, cost, and cache savings per space.
type SpaceUsageSummary struct {
	SpaceID            string `json:"space_id"`
	Requests           int64  `json:"requests"`
	PromptTokens       int64  `json:"prompt_tokens"`
	CompletionTokens   int64  `json:"completion_tokens"`
	CachedTokens       int64  `json:"cached_tokens"`
	ReasoningTokens    int64  `json:"reasoning_tokens,omitempty"`
	CacheWrite5mTokens int64  `json:"cache_write_5m_tokens,omitempty"`
	CacheWrite1hTokens int64  `json:"cache_write_1h_tokens,omitempty"`
	TotalTokens        int64  `json:"total_tokens"`
	CostMicros         int64  `json:"cost_micros,omitempty"`
	CostCents          int64  `json:"cost_cents"`
	CacheSavedCents    int64  `json:"cache_saved_cents"`
}

// ModelUsageSummary aggregates token usage, cost, and cache savings per model.
type ModelUsageSummary struct {
	Model              string `json:"model"`
	OriginalCurrency   string `json:"original_currency"`
	Requests           int64  `json:"requests"`
	PromptTokens       int64  `json:"prompt_tokens"`
	CompletionTokens   int64  `json:"completion_tokens"`
	CachedTokens       int64  `json:"cached_tokens"`
	ReasoningTokens    int64  `json:"reasoning_tokens,omitempty"`
	CacheWrite5mTokens int64  `json:"cache_write_5m_tokens,omitempty"`
	CacheWrite1hTokens int64  `json:"cache_write_1h_tokens,omitempty"`
	TotalTokens        int64  `json:"total_tokens"`
	CostMicros         int64  `json:"cost_micros,omitempty"`
	CostCents          int64  `json:"cost_cents"`
	CacheSavedCents    int64  `json:"cache_saved_cents"`
}

// CurrencyUsageSummary aggregates usage grouped by provider billing currency (converted to org base_currency).
type CurrencyUsageSummary struct {
	OriginalCurrency string `json:"original_currency"`
	Requests         int64  `json:"requests"`
	TotalTokens      int64  `json:"total_tokens"`
	CostMicros       int64  `json:"cost_micros,omitempty"`
	CostCents        int64  `json:"cost_cents"`
}

// DailyUsagePoint represents a single UTC day aggregate in UsageSummaryReport.
type DailyUsagePoint struct {
	Date             string `json:"date"`
	Requests         int64  `json:"requests"`
	PromptTokens     int64  `json:"prompt_tokens"`
	CompletionTokens int64  `json:"completion_tokens"`
	CachedTokens     int64  `json:"cached_tokens"`
	TotalTokens      int64  `json:"total_tokens"`
	CostMicros       int64  `json:"cost_micros"`
	CostCents        int64  `json:"cost_cents"`
	CacheSavedCents  int64  `json:"cache_saved_cents"`
}

// AliasTodayUsage summarizes today's UTC usage against a logical alias's daily budget.
type AliasTodayUsage struct {
	Alias             string `json:"alias"`
	Requests          int64  `json:"requests"`
	TotalTokens       int64  `json:"total_tokens"`
	CostMicros        int64  `json:"cost_micros"`
	DailyBudgetMicros *int64 `json:"daily_budget_micros,omitempty"`
	PricingCurrency   string `json:"pricing_currency,omitempty"`
}

// UsageSummaryReport is the multi-currency gateway cost and token ledger report.
type UsageSummaryReport struct {
	OrgID                 string                 `json:"org_id"`
	BaseCurrency          string                 `json:"base_currency"`
	Days                  int                    `json:"days"`
	TotalRequests         int64                  `json:"total_requests"`
	TotalPromptTokens     int64                  `json:"total_prompt_tokens"`
	TotalCompletionTokens int64                  `json:"total_completion_tokens"`
	TotalCachedTokens     int64                  `json:"total_cached_tokens"`
	TotalReasoningTokens  int64                  `json:"total_reasoning_tokens,omitempty"`
	TotalTokens           int64                  `json:"total_tokens"`
	TotalCostMicros       int64                  `json:"total_cost_micros,omitempty"`
	TotalCostCents        int64                  `json:"total_cost_cents"`
	CacheSavedCents       int64                  `json:"cache_saved_cents"`
	BySpace               []SpaceUsageSummary    `json:"by_space"`
	ByModel               []ModelUsageSummary    `json:"by_model"`
	ByCurrency            []CurrencyUsageSummary `json:"by_currency"`
	DailySeries           []DailyUsagePoint      `json:"daily_series,omitempty"`
	ByAliasToday          []AliasTodayUsage      `json:"by_alias_today,omitempty"`
}

// Store implements PostgreSQL 17 persistence for model providers, model aliases,
// encrypted upstream credentials, and multi-currency partitioned usage logs.
type Store struct {
	pool  *pgxpool.Pool
	vault *platformcrypto.Vault

	policyMu  sync.RWMutex
	netPolicy NetworkPolicyConfig

	cache   *gatewayL1Cache
	flusher *usageLogFlusher
}

// NewStore creates a gateway Store backed by PostgreSQL 17 and Vault encryption.
func NewStore(pool *pgxpool.Pool, vault *platformcrypto.Vault) (*Store, error) {
	if vault == nil {
		return nil, errors.New("gateway: crypto.Vault is required")
	}
	return &Store{
		pool:  pool,
		vault: vault,
		cache: newGatewayL1Cache(DefaultGatewayCacheTTL, nil),
	}, nil
}

// SetNetworkPolicy configures the SSRF / timeout policy used by Store.ProbeModel and Store.DiscoverModels.
func (s *Store) SetNetworkPolicy(cfg NetworkPolicyConfig) {
	if s == nil {
		return
	}
	s.policyMu.Lock()
	s.netPolicy = cfg
	s.policyMu.Unlock()
}

// NetworkPolicy returns a copy of the active outbound network policy for probe/discover calls.
func (s *Store) NetworkPolicy() NetworkPolicyConfig {
	if s == nil {
		return NetworkPolicyConfig{}
	}
	s.policyMu.RLock()
	cfg := s.netPolicy
	s.policyMu.RUnlock()
	if len(cfg.BlockedPorts) > 0 {
		cfg.BlockedPorts = append([]int(nil), cfg.BlockedPorts...)
	}
	return cfg
}

type rowScanner interface {
	Scan(dest ...any) error
}

func validateBaseURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return NewGatewayError(ErrCodeInvalidBaseURL, "base_url is required")
	}
	check := strings.TrimSuffix(trimmed, "#")
	u, err := url.Parse(check)
	if err != nil || u.Host == "" {
		return NewGatewayError(ErrCodeInvalidBaseURL, "base_url must be a valid http(s) or compute-node:// URL")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return nil
	case "compute-node", "node":
		seg := strings.Trim(u.Path, "/")
		if seg == "" {
			return NewGatewayError(ErrCodeInvalidBaseURL, "compute-node base_url must specify engine path, e.g. compute-node://macbook/ollama")
		}
		return nil
	default:
		return NewGatewayError(ErrCodeInvalidBaseURL, "base_url must be a valid http(s) URL")
	}
}

func nullableUUID(s string) any {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return nil
	}
	if _, err := uuid.Parse(trimmed); err != nil {
		return nil
	}
	return trimmed
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s", ErrNotFound, pgErr.ConstraintName)
		case "22P02", "23514":
			return fmt.Errorf("%w: %s", ErrInvalid, pgErr.Message)
		}
	}
	return err
}
