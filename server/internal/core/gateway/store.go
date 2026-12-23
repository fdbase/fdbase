package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"math/bits"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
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

// MaskAPIKey returns a redacted display mask (e.g. "sk-***xxxx") and never exposes the full secret.
// For comma/newline-separated key pools, masks the primary key and appends a pool count indicator when > 1.
func MaskAPIKey(plain string) string {
	s := strings.TrimSpace(plain)
	if s == "" {
		return ""
	}
	keys := SplitAPIKeys(s)
	if len(keys) > 1 {
		return maskSingleKey(keys[0])
	}
	if len(keys) == 1 {
		s = keys[0]
	}
	return maskSingleKey(s)
}

func maskSingleKey(s string) string {
	if s == "" {
		return ""
	}
	if len(s) <= 4 {
		return "****"
	}
	if strings.HasPrefix(s, "sk-") {
		if len(s) <= 7 {
			return "sk-***"
		}
		return "sk-***" + s[len(s)-4:]
	}
	if len(s) <= 6 {
		return "***"
	}
	return "***" + s[len(s)-4:]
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
}

// NewStore creates a gateway Store backed by PostgreSQL 17 and Vault encryption.
func NewStore(pool *pgxpool.Pool, vault *platformcrypto.Vault) (*Store, error) {
	if vault == nil {
		return nil, errors.New("gateway: crypto.Vault is required")
	}
	return &Store{pool: pool, vault: vault}, nil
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

const providerSelectCols = `
	id::text, org_id::text, slug, name, provider_preset, protocol, auth_mode,
	pricing_currency, base_url, api_key_enc, extra_headers_enc, is_local,
	gateway_rewrite_profile, capabilities, compat_flags, request_options,
	health_status, last_probe_at, last_probe_latency_ms, last_probe_error,
	discovered_models, revision, enabled, created_at, updated_at
`

// ListProviders lists all providers for an organization with redacted API key and header masks only.
func (s *Store) ListProviders(ctx context.Context, orgID string) ([]Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1
		ORDER BY created_at ASC, slug ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list providers: %w", err)
	}
	defer rows.Close()

	out := make([]Provider, 0)
	for rows.Next() {
		p, _, _, err := s.scanProviderRow(rows, false)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate providers: %w", err)
	}
	return out, nil
}

// GetProvider loads a single provider with redacted API key and header masks only.
func (s *Store) GetProvider(ctx context.Context, orgID, providerID string) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID)
	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Provider{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return Provider{}, mapPGError(err)
	}
	return p, nil
}

// CreateProvider registers a new model provider, encrypting api_key and extra_headers with Vault + row-level AAD.
// Returned Provider contains only redacted APIKeyMasked and ExtraHeaderKeys/ExtraHeadersMasked.
func (s *Store) CreateProvider(ctx context.Context, in CreateProviderInput) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	presetSlug := strings.ToLower(strings.TrimSpace(in.ProviderPreset))
	preset, hasPreset := lookupPresetOrCatalog(presetSlug)
	if presetSlug == "" {
		presetSlug = "custom"
	}

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" && hasPreset {
		slug = preset.Slug
	}
	if !providerSlugPattern.MatchString(slug) {
		return Provider{}, fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9_-]{0,62}$", ErrInvalid)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		if hasPreset {
			name = preset.Name
		} else {
			name = slug
		}
	}

	protocol := NormalizeProtocol(in.Protocol)
	if protocol == "" && hasPreset {
		protocol = NormalizeProtocol(preset.Protocol)
	}
	if !IsValidProtocol(protocol) {
		return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", in.Protocol))
	}

	authMode := strings.ToLower(strings.TrimSpace(in.AuthMode))
	if authMode == "" {
		authMode = AuthModeAPIKey
	}
	if !IsValidAuthMode(authMode) {
		return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported auth_mode %q", in.AuthMode))
	}

	currency := strings.ToUpper(strings.TrimSpace(in.PricingCurrency))
	if currency == "" {
		if hasPreset && preset.PricingCurrency != "" {
			currency = preset.PricingCurrency
		} else {
			currency = "USD"
		}
	}

	baseURL := strings.TrimSpace(in.BaseURL)
	if !strings.HasSuffix(baseURL, "#") {
		baseURL = strings.TrimRight(baseURL, "/")
	}
	if baseURL == "" && hasPreset {
		baseURL = strings.TrimRight(preset.BaseURL, "/")
	}
	if err := validateBaseURL(baseURL); err != nil {
		return Provider{}, err
	}

	if err := validateExtraHeaders(in.ExtraHeaders); err != nil {
		return Provider{}, err
	}

	isLocal := false
	if hasPreset {
		isLocal = preset.IsLocal
	}
	if in.IsLocal != nil {
		isLocal = *in.IsLocal
	}

	rewriteProfile := ""
	if hasPreset {
		rewriteProfile = preset.GatewayRewriteProfile
	}
	if in.GatewayRewriteProfile != nil {
		rewriteProfile = strings.TrimSpace(*in.GatewayRewriteProfile)
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	caps := in.Capabilities
	if caps == nil {
		caps = map[string]any{}
	}
	capsJSON, err := json.Marshal(caps)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid capabilities json", ErrInvalid)
	}

	compat := SanitizeCompatFlags(protocol, in.CompatFlags)
	compatJSON, err := json.Marshal(compat)
	if err != nil {
		return Provider{}, NewGatewayError(ErrCodeInvalidCompat, "invalid compat_flags json").WithCause(err)
	}

	reqOpts := in.RequestOptions
	if reqOpts == nil {
		reqOpts = map[string]any{}
	}
	reqOptsJSON, err := json.Marshal(reqOpts)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid request_options json", ErrInvalid)
	}

	id := uuid.NewString()
	var apiKeyEnc *string
	plainKey := strings.TrimSpace(in.APIKey)
	if plainKey != "" {
		aad := platformcrypto.RowAAD("model_providers", id, "api_key_enc")
		enc, err := s.vault.EncryptSecret([]byte(plainKey), aad)
		if err != nil {
			return Provider{}, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt api key").WithCause(err)
		}
		apiKeyEnc = &enc
	}

	extraHeadersEnc, err := s.encryptExtraHeaders(id, in.ExtraHeaders)
	if err != nil {
		return Provider{}, err
	}

	discoveredModels := in.DiscoveredModels
	if discoveredModels == nil {
		discoveredModels = []DiscoveredModel{}
	}
	discoveredJSON, err := json.Marshal(discoveredModels)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid discovered_models json", ErrInvalid)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO model_providers (
			id, org_id, slug, name, provider_preset, protocol, auth_mode, pricing_currency,
			base_url, api_key_enc, extra_headers_enc, is_local, gateway_rewrite_profile,
			capabilities, compat_flags, request_options, discovered_models, enabled
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
		RETURNING `+providerSelectCols,
		id, in.OrgID, slug, name, presetSlug, protocol, authMode, currency,
		baseURL, apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile,
		capsJSON, compatJSON, reqOptsJSON, discoveredJSON, enabled)

	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		return Provider{}, mapPGError(err)
	}
	return p, nil
}

// UpdateProvider updates mutable fields of a model provider with optional revision optimistic locking.
//   - If ExpectedRevision is non-nil and does not match the stored revision, returns ErrCodeSettingsConflict (HTTP 409).
//   - Switching protocol automatically sanitizes compat_flags to remove incompatible keys.
//   - APIKey and ExtraHeaders are encrypted with Vault + row-level AAD; empty string / empty map clears them.
func (s *Store) UpdateProvider(ctx context.Context, in UpdateProviderInput) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}

	var (
		name            string
		protocol        string
		authMode        string
		pricingCurrency string
		baseURL         string
		apiKeyEnc       *string
		extraHeadersEnc *string
		isLocal         bool
		rewriteProfile  string
		capsRaw         []byte
		compatRaw       []byte
		reqOptsRaw      []byte
		discoveredRaw   []byte
		currentRevision int64
		enabled         bool
	)
	err := s.pool.QueryRow(ctx, `
		SELECT name, protocol, auth_mode, pricing_currency, base_url, api_key_enc, extra_headers_enc,
		       is_local, gateway_rewrite_profile, capabilities, compat_flags, request_options, discovered_models, revision, enabled
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, in.OrgID, in.ID).Scan(
		&name, &protocol, &authMode, &pricingCurrency, &baseURL, &apiKeyEnc, &extraHeadersEnc,
		&isLocal, &rewriteProfile, &capsRaw, &compatRaw, &reqOptsRaw, &discoveredRaw, &currentRevision, &enabled,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Provider{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return Provider{}, mapPGError(err)
	}

	if in.ExpectedRevision != nil && *in.ExpectedRevision != currentRevision {
		return Provider{}, NewGatewayError(ErrCodeSettingsConflict, "provider configuration was modified concurrently").
			WithParams(map[string]any{
				"expected_revision": *in.ExpectedRevision,
				"current_revision":  currentRevision,
			})
	}

	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	protocolChanged := false
	if in.Protocol != nil {
		p := NormalizeProtocol(*in.Protocol)
		if !IsValidProtocol(p) {
			return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", *in.Protocol))
		}
		if p != protocol {
			protocolChanged = true
		}
		protocol = p
	}
	if in.AuthMode != nil {
		am := strings.ToLower(strings.TrimSpace(*in.AuthMode))
		if !IsValidAuthMode(am) {
			return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported auth_mode %q", *in.AuthMode))
		}
		authMode = am
	}
	if in.PricingCurrency != nil {
		c := strings.ToUpper(strings.TrimSpace(*in.PricingCurrency))
		if c == "" {
			return Provider{}, fmt.Errorf("%w: pricing_currency cannot be empty", ErrInvalid)
		}
		pricingCurrency = c
	}
	if in.BaseURL != nil {
		u := strings.TrimSpace(*in.BaseURL)
		if !strings.HasSuffix(u, "#") {
			u = strings.TrimRight(u, "/")
		}
		if err := validateBaseURL(u); err != nil {
			return Provider{}, err
		}
		baseURL = u
	}
	if in.APIKey != nil {
		plain := strings.TrimSpace(*in.APIKey)
		if plain == "" {
			apiKeyEnc = nil
		} else {
			aad := platformcrypto.RowAAD("model_providers", in.ID, "api_key_enc")
			enc, err := s.vault.EncryptSecret([]byte(plain), aad)
			if err != nil {
				return Provider{}, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt api key").WithCause(err)
			}
			apiKeyEnc = &enc
		}
	}
	if in.ClearExtraHeaders {
		extraHeadersEnc = nil
	} else if in.ExtraHeaders != nil || len(in.RemoveExtraHeaderKeys) > 0 {
		// An explicit empty ExtraHeaders map with no remove keys clears all headers (backward-compatible).
		if in.ExtraHeaders != nil && len(in.ExtraHeaders) == 0 && len(in.RemoveExtraHeaderKeys) == 0 {
			extraHeadersEnc = nil
		} else {
			merged := map[string]string{}
			if extraHeadersEnc != nil && strings.TrimSpace(*extraHeadersEnc) != "" {
				aad := platformcrypto.RowAAD("model_providers", in.ID, "extra_headers_enc")
				dec, decErr := s.vault.DecryptSecret(*extraHeadersEnc, aad)
				if decErr != nil {
					return Provider{}, fmt.Errorf("gateway: decrypt existing extra_headers: %w", decErr)
				}
				_ = json.Unmarshal(dec, &merged)
				for i := range dec {
					dec[i] = 0
				}
			}
			for _, rmKey := range in.RemoveExtraHeaderKeys {
				delete(merged, strings.TrimSpace(rmKey))
			}
			for k, v := range in.ExtraHeaders {
				tk := strings.TrimSpace(k)
				tv := strings.TrimSpace(v)
				if tk == "" {
					continue
				}
				if tv == "" {
					delete(merged, tk)
				} else {
					merged[tk] = tv
				}
			}
			if len(merged) == 0 {
				extraHeadersEnc = nil
			} else {
				if err := validateExtraHeaders(merged); err != nil {
					return Provider{}, err
				}
				enc, err := s.encryptExtraHeaders(in.ID, merged)
				if err != nil {
					return Provider{}, err
				}
				extraHeadersEnc = enc
			}
		}
	}
	if in.IsLocal != nil {
		isLocal = *in.IsLocal
	}
	if in.GatewayRewriteProfile != nil {
		rewriteProfile = strings.TrimSpace(*in.GatewayRewriteProfile)
	}
	if in.Capabilities != nil {
		b, err := json.Marshal(in.Capabilities)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid capabilities json", ErrInvalid)
		}
		capsRaw = b
	}
	if in.CompatFlags != nil {
		sanitized := SanitizeCompatFlags(protocol, in.CompatFlags)
		b, err := json.Marshal(sanitized)
		if err != nil {
			return Provider{}, NewGatewayError(ErrCodeInvalidCompat, "invalid compat_flags json").WithCause(err)
		}
		compatRaw = b
	} else if protocolChanged && len(compatRaw) > 0 {
		var existingCompat map[string]any
		if json.Unmarshal(compatRaw, &existingCompat) == nil {
			if b, err := json.Marshal(SanitizeCompatFlags(protocol, existingCompat)); err == nil {
				compatRaw = b
			}
		}
	}
	if in.RequestOptions != nil {
		b, err := json.Marshal(in.RequestOptions)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid request_options json", ErrInvalid)
		}
		reqOptsRaw = b
	}
	if in.DiscoveredModels != nil {
		b, err := json.Marshal(in.DiscoveredModels)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid discovered_models json", ErrInvalid)
		}
		discoveredRaw = b
	}
	if len(discoveredRaw) == 0 {
		discoveredRaw = []byte("[]")
	}
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var row pgx.Row
	if in.ExpectedRevision != nil {
		row = s.pool.QueryRow(ctx, `
			UPDATE model_providers
			SET name = $3,
			    protocol = $4,
			    auth_mode = $5,
			    pricing_currency = $6,
			    base_url = $7,
			    api_key_enc = $8,
			    extra_headers_enc = $9,
			    is_local = $10,
			    gateway_rewrite_profile = $11,
			    capabilities = $12,
			    compat_flags = $13,
			    request_options = $14,
			    discovered_models = $15,
			    enabled = $16,
			    revision = revision + 1,
			    updated_at = now()
			WHERE org_id = $1 AND id = $2 AND revision = $17
			RETURNING `+providerSelectCols,
			in.OrgID, in.ID, name, protocol, authMode, pricingCurrency, baseURL,
			apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile, capsRaw, compatRaw, reqOptsRaw, discoveredRaw, enabled, *in.ExpectedRevision)
	} else {
		row = s.pool.QueryRow(ctx, `
			UPDATE model_providers
			SET name = $3,
			    protocol = $4,
			    auth_mode = $5,
			    pricing_currency = $6,
			    base_url = $7,
			    api_key_enc = $8,
			    extra_headers_enc = $9,
			    is_local = $10,
			    gateway_rewrite_profile = $11,
			    capabilities = $12,
			    compat_flags = $13,
			    request_options = $14,
			    discovered_models = $15,
			    enabled = $16,
			    revision = revision + 1,
			    updated_at = now()
			WHERE org_id = $1 AND id = $2
			RETURNING `+providerSelectCols,
			in.OrgID, in.ID, name, protocol, authMode, pricingCurrency, baseURL,
			apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile, capsRaw, compatRaw, reqOptsRaw, discoveredRaw, enabled)
	}

	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) && in.ExpectedRevision != nil {
			return Provider{}, NewGatewayError(ErrCodeSettingsConflict, "provider configuration was modified concurrently").
				WithParams(map[string]any{"expected_revision": *in.ExpectedRevision})
		}
		return Provider{}, mapPGError(err)
	}
	return p, nil
}

// UpdateProviderProbeHealth writes probe health metadata back to model_providers without bumping settings revision.
func (s *Store) UpdateProviderProbeHealth(ctx context.Context, orgID, providerID, healthStatus string, latencyMS int, probeErr string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	status := strings.ToLower(strings.TrimSpace(healthStatus))
	if !IsValidHealthStatus(status) {
		status = HealthStatusUnknown
	}
	if latencyMS < 0 {
		latencyMS = 0
	}
	if len(probeErr) > 1000 {
		probeErr = probeErr[:1000]
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE model_providers
		SET health_status = $3,
		    last_probe_at = now(),
		    last_probe_latency_ms = $4,
		    last_probe_error = $5,
		    updated_at = now()
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID, status, latencyMS, probeErr)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	return nil
}

// UpdateProviderDiscoveredModels persists discovered upstream models into model_providers.discovered_models.
func (s *Store) UpdateProviderDiscoveredModels(ctx context.Context, orgID, providerID string, models []DiscoveredModel) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	if models == nil {
		models = []DiscoveredModel{}
	}
	raw, err := json.Marshal(models)
	if err != nil {
		return fmt.Errorf("%w: marshal discovered_models: %v", ErrInvalid, err)
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE model_providers
		SET discovered_models = $3,
		    updated_at = now()
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID, raw)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	return nil
}

// DeleteProvider deletes a provider by ID within an organization.
func (s *Store) DeleteProvider(ctx context.Context, orgID, providerID string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM model_providers WHERE org_id = $1 AND id = $2
	`, orgID, providerID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	return nil
}

// GetProviderDecrypted loads a provider and decrypts its upstream API key and extra headers in control-plane memory.
// Never serialize ProviderSecret.APIKey or ProviderSecret.ExtraHeaders to external HTTP responses.
func (s *Store) GetProviderDecrypted(ctx context.Context, orgID, providerID string) (ProviderSecret, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return ProviderSecret{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return ProviderSecret{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID)

	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ProviderSecret{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return ProviderSecret{}, mapPGError(err)
	}
	return ProviderSecret{
		Provider:     p,
		APIKey:       plain,
		ExtraHeaders: headers,
	}, nil
}

// ListLocalProviders returns all enabled local (is_local=true) providers with decrypted secrets
// for L0 PII route_local rerouting.
func (s *Store) ListLocalProviders(ctx context.Context, orgID string) ([]ProviderSecret, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND enabled = true AND is_local = true
		ORDER BY created_at ASC, slug ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list local providers: %w", err)
	}
	defer rows.Close()

	var out []ProviderSecret
	for rows.Next() {
		p, plain, headers, err := s.scanProviderRow(rows, true)
		if err != nil {
			return nil, err
		}
		out = append(out, ProviderSecret{
			Provider:     p,
			APIKey:       plain,
			ExtraHeaders: headers,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate local providers: %w", err)
	}
	return out, nil
}

// ListAliases returns all configured model aliases for an organization.
func (s *Store) ListAliases(ctx context.Context, orgID string) ([]ModelAlias, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT ma.id::text, ma.org_id::text, ma.alias, ma.provider_id::text,
		       mp.slug, ma.upstream_model,
		       ma.fallback_provider_id::text, ma.fallback_model,
		       ma.fallback_chain, ma.routing_strategy,
		       ma.rate_limit_rpm, ma.rate_limit_tpm, ma.daily_budget_micros,
		       ma.pricing_currency, ma.pricing_overrides, ma.model_capabilities,
		       ma.embedding_dim,
		       ma.input_price_per_1m_cents::double precision,
		       ma.output_price_per_1m_cents::double precision,
		       ma.cached_input_price_per_1m_cents::double precision,
		       ma.created_at, ma.updated_at
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1
		ORDER BY ma.alias ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list aliases: %w", err)
	}
	defer rows.Close()

	out := make([]ModelAlias, 0)
	for rows.Next() {
		a, err := scanAliasRow(rows)
		if err != nil {
			return nil, fmt.Errorf("gateway: scan alias: %w", err)
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate aliases: %w", err)
	}
	return out, nil
}

// UpsertAlias inserts or updates a logical model alias (e.g. "default", "fast", "code", "embedding", "reasoning", "vision").
func (s *Store) UpsertAlias(ctx context.Context, in UpsertAliasInput) (ModelAlias, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProviderID)); err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid provider_id", ErrInvalid)
	}
	alias := strings.TrimSpace(in.Alias)
	if alias == "" {
		return ModelAlias{}, fmt.Errorf("%w: alias is required", ErrInvalid)
	}
	upstreamModel := strings.TrimSpace(in.UpstreamModel)
	if upstreamModel == "" {
		return ModelAlias{}, NewGatewayError(ErrCodeInvalidModel, "upstream_model is required")
	}

	var fbProviderID any
	if in.FallbackProviderID != nil && strings.TrimSpace(*in.FallbackProviderID) != "" {
		if _, err := uuid.Parse(strings.TrimSpace(*in.FallbackProviderID)); err != nil {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "invalid fallback_provider_id")
		}
		fbProviderID = strings.TrimSpace(*in.FallbackProviderID)
	}

	// Enforce tenant ownership on primary, legacy fallback, and every fallback_chain provider_id.
	if ok, err := s.providerBelongsToOrg(ctx, in.OrgID, in.ProviderID); err != nil {
		return ModelAlias{}, mapPGError(err)
	} else if !ok {
		return ModelAlias{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found in organization")
	}
	if fbStr, ok := fbProviderID.(string); ok && fbStr != "" {
		if belongs, err := s.providerBelongsToOrg(ctx, in.OrgID, fbStr); err != nil {
			return ModelAlias{}, mapPGError(err)
		} else if !belongs {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "fallback_provider_id not found in organization")
		}
	}

	chain := in.FallbackChain
	if chain == nil {
		chain = []FallbackTarget{}
	}
	for i, hop := range chain {
		if strings.TrimSpace(hop.Model) == "" {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].model is required", i))
		}
		if strings.TrimSpace(hop.ProviderID) == "" && strings.TrimSpace(hop.ProviderSlug) == "" {
			return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d] requires provider_id or provider_slug", i))
		}
		if strings.TrimSpace(hop.ProviderID) != "" {
			if _, err := uuid.Parse(strings.TrimSpace(hop.ProviderID)); err != nil {
				return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].provider_id must be a valid UUID", i))
			}
			if belongs, err := s.providerBelongsToOrg(ctx, in.OrgID, strings.TrimSpace(hop.ProviderID)); err != nil {
				return ModelAlias{}, mapPGError(err)
			} else if !belongs {
				return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, fmt.Sprintf("fallback_chain[%d].provider_id not found in organization", i))
			}
		}
	}
	chainJSON, err := json.Marshal(chain)
	if err != nil {
		return ModelAlias{}, NewGatewayError(ErrCodeInvalidFallbackChain, "invalid fallback_chain json").WithCause(err)
	}

	strategy := strings.ToLower(strings.TrimSpace(in.RoutingStrategy))
	if strategy == "" {
		strategy = RoutingStrategyPriority
	}
	if !IsValidRoutingStrategy(strategy) {
		return ModelAlias{}, fmt.Errorf("%w: unsupported routing_strategy %q", ErrInvalid, in.RoutingStrategy)
	}

	currency := normalizeLedgerCurrency(in.PricingCurrency)
	if strings.TrimSpace(in.PricingCurrency) != "" &&
		strings.ToUpper(strings.TrimSpace(in.PricingCurrency)) != "USD" &&
		strings.ToUpper(strings.TrimSpace(in.PricingCurrency)) != "CNY" {
		return ModelAlias{}, fmt.Errorf("%w: pricing_currency must be USD or CNY", ErrInvalid)
	}

	pricingOverrides := in.PricingOverrides
	if pricingOverrides == nil {
		pricingOverrides = map[string]any{}
	}
	pricingOverridesJSON, err := json.Marshal(pricingOverrides)
	if err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid pricing_overrides json", ErrInvalid)
	}

	modelCaps := in.ModelCapabilities
	if modelCaps == nil {
		modelCaps = map[string]any{}
	}
	modelCapsJSON, err := json.Marshal(modelCaps)
	if err != nil {
		return ModelAlias{}, fmt.Errorf("%w: invalid model_capabilities json", ErrInvalid)
	}

	row := s.pool.QueryRow(ctx, `
		WITH upserted AS (
			INSERT INTO model_aliases (
				org_id, alias, provider_id, upstream_model,
				fallback_provider_id, fallback_model,
				fallback_chain, routing_strategy,
				rate_limit_rpm, rate_limit_tpm, daily_budget_micros,
				pricing_currency, pricing_overrides, model_capabilities,
				embedding_dim,
				input_price_per_1m_cents, output_price_per_1m_cents, cached_input_price_per_1m_cents
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
			ON CONFLICT (org_id, alias) DO UPDATE SET
				provider_id = EXCLUDED.provider_id,
				upstream_model = EXCLUDED.upstream_model,
				fallback_provider_id = EXCLUDED.fallback_provider_id,
				fallback_model = EXCLUDED.fallback_model,
				fallback_chain = EXCLUDED.fallback_chain,
				routing_strategy = EXCLUDED.routing_strategy,
				rate_limit_rpm = EXCLUDED.rate_limit_rpm,
				rate_limit_tpm = EXCLUDED.rate_limit_tpm,
				daily_budget_micros = EXCLUDED.daily_budget_micros,
				pricing_currency = EXCLUDED.pricing_currency,
				pricing_overrides = EXCLUDED.pricing_overrides,
				model_capabilities = EXCLUDED.model_capabilities,
				embedding_dim = EXCLUDED.embedding_dim,
				input_price_per_1m_cents = EXCLUDED.input_price_per_1m_cents,
				output_price_per_1m_cents = EXCLUDED.output_price_per_1m_cents,
				cached_input_price_per_1m_cents = EXCLUDED.cached_input_price_per_1m_cents,
				updated_at = now()
			RETURNING id, org_id, alias, provider_id, upstream_model,
			          fallback_provider_id, fallback_model,
			          fallback_chain, routing_strategy,
			          rate_limit_rpm, rate_limit_tpm, daily_budget_micros,
			          pricing_currency, pricing_overrides, model_capabilities,
			          embedding_dim,
			          input_price_per_1m_cents, output_price_per_1m_cents, cached_input_price_per_1m_cents,
			          created_at, updated_at
		)
		SELECT u.id::text, u.org_id::text, u.alias, u.provider_id::text,
		       mp.slug, u.upstream_model,
		       u.fallback_provider_id::text, u.fallback_model,
		       u.fallback_chain, u.routing_strategy,
		       u.rate_limit_rpm, u.rate_limit_tpm, u.daily_budget_micros,
		       u.pricing_currency, u.pricing_overrides, u.model_capabilities,
		       u.embedding_dim,
		       u.input_price_per_1m_cents::double precision,
		       u.output_price_per_1m_cents::double precision,
		       u.cached_input_price_per_1m_cents::double precision,
		       u.created_at, u.updated_at
		FROM upserted u
		JOIN model_providers mp ON mp.id = u.provider_id AND mp.org_id = u.org_id
	`, in.OrgID, alias, in.ProviderID, upstreamModel,
		fbProviderID, in.FallbackModel,
		chainJSON, strategy,
		in.RateLimitRPM, in.RateLimitTPM, in.DailyBudgetMicros,
		currency, pricingOverridesJSON, modelCapsJSON,
		in.EmbeddingDim,
		in.InputPricePer1MCents, in.OutputPricePer1MCents, in.CachedInputPricePer1MCents,
	)

	a, err := scanAliasRow(row)
	if err != nil {
		return ModelAlias{}, mapPGError(err)
	}
	return a, nil
}

func (s *Store) providerBelongsToOrg(ctx context.Context, orgID, providerID string) (bool, error) {
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM model_providers WHERE id = $1 AND org_id = $2)
	`, strings.TrimSpace(providerID), strings.TrimSpace(orgID)).Scan(&exists)
	if err != nil {
		return false, err
	}
	return exists, nil
}

// DeleteAlias removes a logical alias by name within an organization.
func (s *Store) DeleteAlias(ctx context.Context, orgID, alias string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM model_aliases WHERE org_id = $1 AND alias = $2
	`, orgID, strings.TrimSpace(alias))
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeAliasNotFound, "model alias not found")
	}
	return nil
}

// ResolveModel resolves an alias (e.g. "default"), "provider_slug/model", or upstream model name
// into a ResolvedModel containing the decrypted upstream provider credentials.
func (s *Store) ResolveModel(ctx context.Context, orgID, aliasOrModel string) (*ResolvedModel, error) {
	return s.ResolveModelForProtocol(ctx, orgID, "", aliasOrModel)
}

// ResolveModelForProtocol resolves a model or alias with an optional protocol preference
// when falling back to enabled organization providers.
func (s *Store) ResolveModelForProtocol(ctx context.Context, orgID, protocol, aliasOrModel string) (*ResolvedModel, error) {
	candidates, err := s.ResolveModelCandidates(ctx, orgID, protocol, aliasOrModel)
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, ErrModelNotFound
	}
	return candidates[0], nil
}

// ResolveModelCandidates resolves the ordered candidate list (primary + fallback_chain + legacy fallback)
// for a requested alias or model so ProxyHandler can perform L2/L3 pre-first-chunk failover.
func (s *Store) ResolveModelCandidates(ctx context.Context, orgID, protocol, aliasOrModel string) ([]*ResolvedModel, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	target := strings.TrimSpace(aliasOrModel)
	if target == "" {
		target = "default"
	}

	// 1. Exact alias match (builds primary + fallback_chain + legacy fallback).
	if list, err := s.resolveCandidatesByAlias(ctx, orgID, target); err == nil && len(list) > 0 {
		return list, nil
	} else if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	// 2. Explicit "<provider_slug>/<model_name>" format.
	if slug, model, ok := strings.Cut(target, "/"); ok && slug != "" && model != "" {
		if res, err := s.resolveByProviderSlug(ctx, orgID, strings.ToLower(slug), model); err == nil {
			return []*ResolvedModel{res}, nil
		} else if !errors.Is(err, ErrNotFound) {
			return nil, err
		}
	}

	// 3. Exact upstream_model match in model_aliases with an enabled provider.
	if res, err := s.resolveByUpstreamModel(ctx, orgID, target); err == nil {
		return []*ResolvedModel{res}, nil
	} else if !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	// 4. Fallback to first enabled provider matching protocol (or any enabled provider if protocol empty).
	if res, err := s.resolveFallbackProvider(ctx, orgID, protocol, target); err == nil {
		return []*ResolvedModel{res}, nil
	} else if !errors.Is(err, ErrNotFound) {
		return nil, err
	}

	return nil, ErrModelNotFound
}

func (s *Store) resolveCandidatesByAlias(ctx context.Context, orgID, alias string) ([]*ResolvedModel, error) {
	var (
		providerID     string
		upstreamModel  string
		fbProviderID   *string
		fbModel        *string
		chainRaw       []byte
		strategy       string
		rpm            *int
		tpm            *int
		dailyBudget    *int64
		pricingCurr    string
		overridesRaw   []byte
		embDim         *int
		inPrice        float64
		outPrice       float64
		cachedPrice    float64
		primaryEnabled bool
	)
	err := s.pool.QueryRow(ctx, `
		SELECT ma.provider_id::text, ma.upstream_model,
		       ma.fallback_provider_id::text, ma.fallback_model,
		       ma.fallback_chain, ma.routing_strategy,
		       ma.rate_limit_rpm, ma.rate_limit_tpm, ma.daily_budget_micros,
		       ma.pricing_currency, ma.pricing_overrides,
		       ma.embedding_dim,
		       ma.input_price_per_1m_cents::double precision,
		       ma.output_price_per_1m_cents::double precision,
		       ma.cached_input_price_per_1m_cents::double precision,
		       mp.enabled
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1 AND ma.alias = $2
	`, orgID, alias).Scan(
		&providerID, &upstreamModel, &fbProviderID, &fbModel,
		&chainRaw, &strategy, &rpm, &tpm, &dailyBudget,
		&pricingCurr, &overridesRaw, &embDim,
		&inPrice, &outPrice, &cachedPrice, &primaryEnabled,
	)
	if err != nil {
		return nil, mapPGError(err)
	}

	dim := 0
	if embDim != nil && *embDim > 0 {
		dim = *embDim
	}
	rpmVal, tpmVal := 0, 0
	if rpm != nil && *rpm > 0 {
		rpmVal = *rpm
	}
	if tpm != nil && *tpm > 0 {
		tpmVal = *tpm
	}
	var budgetVal int64
	if dailyBudget != nil && *dailyBudget > 0 {
		budgetVal = *dailyBudget
	}
	var chain []FallbackTarget
	if len(chainRaw) > 0 {
		_ = json.Unmarshal(chainRaw, &chain)
	}
	overrides := map[string]any{}
	if len(overridesRaw) > 0 {
		_ = json.Unmarshal(overridesRaw, &overrides)
	}

	buildResolved := func(sec ProviderSecret, model string) *ResolvedModel {
		return &ResolvedModel{
			Alias:                      alias,
			UpstreamModel:              model,
			EmbeddingDim:               dim,
			Provider:                   sec.Provider,
			APIKey:                     sec.APIKey,
			ExtraHeaders:               sec.ExtraHeaders,
			FallbackChain:              append([]FallbackTarget(nil), chain...),
			RoutingStrategy:            strategy,
			RateLimitRPM:               rpmVal,
			RateLimitTPM:               tpmVal,
			DailyBudgetMicros:          budgetVal,
			PricingCurrency:            pricingCurr,
			PricingOverrides:           overrides,
			InputPricePer1MCents:       inPrice,
			OutputPricePer1MCents:      outPrice,
			CachedInputPricePer1MCents: cachedPrice,
		}
	}

	out := make([]*ResolvedModel, 0, 1+len(chain)+1)
	seen := make(map[string]struct{})
	addCandidate := func(sec ProviderSecret, model string) {
		if !sec.Provider.Enabled {
			return
		}
		key := sec.Provider.ID + "::" + model
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		out = append(out, buildResolved(sec, model))
	}

	if primaryEnabled {
		if sec, err := s.GetProviderDecrypted(ctx, orgID, providerID); err == nil {
			addCandidate(sec, upstreamModel)
		}
	}

	for _, hop := range chain {
		hopModel := strings.TrimSpace(hop.Model)
		if hopModel == "" {
			hopModel = upstreamModel
		}
		var sec ProviderSecret
		var sErr error
		if strings.TrimSpace(hop.ProviderID) != "" {
			sec, sErr = s.GetProviderDecrypted(ctx, orgID, hop.ProviderID)
		} else if strings.TrimSpace(hop.ProviderSlug) != "" {
			sec, sErr = s.getProviderDecryptedBySlug(ctx, orgID, hop.ProviderSlug)
		} else {
			continue
		}
		if sErr == nil {
			addCandidate(sec, hopModel)
		}
	}

	if fbProviderID != nil && strings.TrimSpace(*fbProviderID) != "" {
		if sec, err := s.GetProviderDecrypted(ctx, orgID, *fbProviderID); err == nil {
			model := upstreamModel
			if fbModel != nil && strings.TrimSpace(*fbModel) != "" {
				model = strings.TrimSpace(*fbModel)
			}
			addCandidate(sec, model)
		}
	}

	if len(out) == 0 {
		return nil, ErrNotFound
	}
	return out, nil
}

func (s *Store) getProviderDecryptedBySlug(ctx context.Context, orgID, slug string) (ProviderSecret, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND slug = $2 AND enabled = true
	`, orgID, strings.ToLower(strings.TrimSpace(slug)))
	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		return ProviderSecret{}, mapPGError(err)
	}
	return ProviderSecret{Provider: p, APIKey: plain, ExtraHeaders: headers}, nil
}

func (s *Store) resolveByProviderSlug(ctx context.Context, orgID, slug, model string) (*ResolvedModel, error) {
	sec, err := s.getProviderDecryptedBySlug(ctx, orgID, slug)
	if err != nil {
		return nil, err
	}
	inPrice, outPrice, cachedPrice := s.lookupModelPricing(ctx, orgID, sec.Provider.ID, model)
	return &ResolvedModel{
		UpstreamModel:              model,
		Provider:                   sec.Provider,
		APIKey:                     sec.APIKey,
		ExtraHeaders:               sec.ExtraHeaders,
		PricingCurrency:            sec.Provider.PricingCurrency,
		InputPricePer1MCents:       inPrice,
		OutputPricePer1MCents:      outPrice,
		CachedInputPricePer1MCents: cachedPrice,
	}, nil
}

func (s *Store) resolveByUpstreamModel(ctx context.Context, orgID, upstreamModel string) (*ResolvedModel, error) {
	var alias string
	err := s.pool.QueryRow(ctx, `
		SELECT ma.alias
		FROM model_aliases ma
		JOIN model_providers mp ON mp.id = ma.provider_id AND mp.org_id = ma.org_id
		WHERE ma.org_id = $1 AND ma.upstream_model = $2 AND mp.enabled = true
		ORDER BY ma.created_at ASC
		LIMIT 1
	`, orgID, upstreamModel).Scan(&alias)
	if err != nil {
		return nil, mapPGError(err)
	}
	candidates, err := s.resolveCandidatesByAlias(ctx, orgID, alias)
	if err != nil || len(candidates) == 0 {
		return nil, ErrNotFound
	}
	return candidates[0], nil
}

func (s *Store) resolveFallbackProvider(ctx context.Context, orgID, protocol, model string) (*ResolvedModel, error) {
	normProto := NormalizeProtocol(protocol)
	var row pgx.Row
	if normProto != "" {
		row = s.pool.QueryRow(ctx, `
			SELECT `+providerSelectCols+`
			FROM model_providers
			WHERE org_id = $1 AND enabled = true AND protocol = $2
			ORDER BY created_at ASC
			LIMIT 1
		`, orgID, normProto)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT `+providerSelectCols+`
			FROM model_providers
			WHERE org_id = $1 AND enabled = true
			ORDER BY created_at ASC
			LIMIT 1
		`, orgID)
	}
	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		return nil, mapPGError(err)
	}
	inPrice, outPrice, cachedPrice := s.lookupModelPricing(ctx, orgID, p.ID, model)
	return &ResolvedModel{
		UpstreamModel:              model,
		Provider:                   p,
		APIKey:                     plain,
		ExtraHeaders:               headers,
		PricingCurrency:            p.PricingCurrency,
		InputPricePer1MCents:       inPrice,
		OutputPricePer1MCents:      outPrice,
		CachedInputPricePer1MCents: cachedPrice,
	}, nil
}

func (s *Store) lookupModelPricing(ctx context.Context, orgID, providerID, model string) (inP, outP, cachedP float64) {
	_ = s.pool.QueryRow(ctx, `
		SELECT input_price_per_1m_cents::double precision,
		       output_price_per_1m_cents::double precision,
		       cached_input_price_per_1m_cents::double precision
		FROM model_aliases
		WHERE org_id = $1 AND provider_id = $2 AND (upstream_model = $3 OR alias = $3)
		LIMIT 1
	`, orgID, providerID, model).Scan(&inP, &outP, &cachedP)
	return inP, outP, cachedP
}

// SpaceModelPolicy returns the persisted model_policy ("any" or "local_only") for a space
// strictly scoped to orgID. Fails closed on invalid UUIDs, missing/cross-org space, or DB errors.
func (s *Store) SpaceModelPolicy(ctx context.Context, orgID, spaceID string) (string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(orgID); err != nil {
		return "", fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return "", fmt.Errorf("%w: invalid space_id", ErrInvalid)
	}
	var policy string
	err := s.pool.QueryRow(ctx, `SELECT model_policy FROM spaces WHERE id = $1 AND org_id = $2`, spaceID, orgID).Scan(&policy)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", ErrNotFound
		}
		return "", err
	}
	policy = strings.TrimSpace(policy)
	if policy != ModelPolicyAny && policy != ModelPolicyLocalOnly {
		return "", fmt.Errorf("%w: invalid space model_policy %q", ErrInvalid, policy)
	}
	return policy, nil
}

// SpacePIIPolicy returns the effective PII policy ("off" | "block" | "redact" | "route_local")
// parsed from spaces.pii_redaction_policy JSONB (e.g. {"enabled":true,"mode":"route_local"}).
func (s *Store) SpacePIIPolicy(ctx context.Context, spaceID string) (string, error) {
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return PIIPolicyOff, nil
	}
	var raw []byte
	err := s.pool.QueryRow(ctx, `SELECT pii_redaction_policy FROM spaces WHERE id = $1`, spaceID).Scan(&raw)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return PIIPolicyOff, nil
		}
		return PIIPolicyOff, err
	}
	return parseSpacePIIPolicyJSON(raw), nil
}

func parseSpacePIIPolicyJSON(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return PIIPolicyOff
	}
	var strVal string
	if json.Unmarshal(raw, &strVal) == nil {
		return normalizePIIPolicy(strVal)
	}
	var obj struct {
		Enabled *bool  `json:"enabled"`
		Mode    string `json:"mode"`
		Action  string `json:"action"`
		Policy  string `json:"policy"`
	}
	if json.Unmarshal(raw, &obj) != nil {
		return PIIPolicyOff
	}
	if obj.Enabled != nil && !*obj.Enabled {
		return PIIPolicyOff
	}
	for _, candidate := range []string{obj.Mode, obj.Action, obj.Policy} {
		if norm := normalizePIIPolicy(candidate); norm != PIIPolicyOff {
			return norm
		}
	}
	if obj.Enabled != nil && *obj.Enabled {
		return PIIPolicyRedact
	}
	return PIIPolicyOff
}

// CheckBudgetLimit enforces persisted space/user monthly_budget_cents (in exact integer micro-units:
// SUM(cost_micros) >= budget_cents * 10000) and alias daily_budget_micros.
// Always scopes queries by org_id and fails closed on any database error or missing target entity.
// Returns *GatewayError with ErrCodeQuotaExceeded (HTTP 402) when a configured budget ceiling is reached.
func (s *Store) CheckBudgetLimit(ctx context.Context, orgID, spaceID, userID, model string, dailyBudgetMicros int64) error {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	// 1. Space monthly budget (exact integer micro-units: 1 cent = 10,000 micros)
	if spID := strings.TrimSpace(spaceID); spID != "" {
		if _, err := uuid.Parse(spID); err != nil {
			return fmt.Errorf("%w: invalid space_id", ErrInvalid)
		}
		var (
			budgetCents *int64
			spentMicros int64
		)
		if err := s.pool.QueryRow(ctx, `
			SELECT s.monthly_budget_cents,
			       CASE WHEN s.monthly_budget_cents IS NOT NULL AND s.monthly_budget_cents > 0 THEN (
			           SELECT COALESCE(SUM(cost_micros), 0)::bigint
			           FROM llm_usage_logs
			           WHERE org_id = $2 AND space_id = $1
			             AND created_at >= date_trunc('month', now())
			       ) ELSE 0::bigint END
			FROM spaces s
			WHERE s.id = $1 AND s.org_id = $2
		`, spID, orgID).Scan(&budgetCents, &spentMicros); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: space not found in organization", ErrNotFound)
			}
			return fmt.Errorf("gateway: query space monthly budget: %w", err)
		}
		if budgetCents != nil && *budgetCents > 0 {
			budgetMicros := *budgetCents * 10_000
			if spentMicros >= budgetMicros {
				return NewGatewayError(ErrCodeQuotaExceeded, "space monthly LLM budget exceeded").
					WithParams(map[string]any{
						"scope":         "space",
						"spent_micros":  spentMicros,
						"budget_micros": budgetMicros,
						"spent_cents":   spentMicros / 10_000,
						"budget_cents":  *budgetCents,
					})
			}
		}
	}
	// 2. User monthly budget (exact integer micro-units: 1 cent = 10,000 micros)
	if uID := strings.TrimSpace(userID); uID != "" {
		if _, err := uuid.Parse(uID); err != nil {
			return fmt.Errorf("%w: invalid user_id", ErrInvalid)
		}
		var (
			budgetCents *int64
			spentMicros int64
		)
		if err := s.pool.QueryRow(ctx, `
			SELECT u.monthly_budget_cents,
			       CASE WHEN u.monthly_budget_cents IS NOT NULL AND u.monthly_budget_cents > 0 THEN (
			           SELECT COALESCE(SUM(cost_micros), 0)::bigint
			           FROM llm_usage_logs
			           WHERE org_id = $2 AND user_id = $1
			             AND created_at >= date_trunc('month', now())
			       ) ELSE 0::bigint END
			FROM users u
			WHERE u.id = $1 AND u.org_id = $2
		`, uID, orgID).Scan(&budgetCents, &spentMicros); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: user not found in organization", ErrNotFound)
			}
			return fmt.Errorf("gateway: query user monthly budget: %w", err)
		}
		if budgetCents != nil && *budgetCents > 0 {
			budgetMicros := *budgetCents * 10_000
			if spentMicros >= budgetMicros {
				return NewGatewayError(ErrCodeQuotaExceeded, "user monthly LLM budget exceeded").
					WithParams(map[string]any{
						"scope":         "user",
						"spent_micros":  spentMicros,
						"budget_micros": budgetMicros,
						"spent_cents":   spentMicros / 10_000,
						"budget_cents":  *budgetCents,
					})
			}
		}
	}
	// 3. Alias daily budget (in integer micro-units)
	if dailyBudgetMicros > 0 && strings.TrimSpace(model) != "" {
		var spentMicros int64
		if err := s.pool.QueryRow(ctx, `
			SELECT COALESCE(SUM(cost_micros), 0)::bigint
			FROM llm_usage_logs
			WHERE org_id = $1 AND model = $2
			  AND created_at >= date_trunc('day', now())
		`, orgID, model).Scan(&spentMicros); err != nil {
			return fmt.Errorf("gateway: query alias daily spend: %w", err)
		}
		if spentMicros >= dailyBudgetMicros {
			return NewGatewayError(ErrCodeQuotaExceeded, "model daily budget exceeded").
				WithParams(map[string]any{"scope": "alias", "spent_micros": spentMicros, "budget_micros": dailyBudgetMicros})
		}
	}
	return nil
}

// CalculateCostMicros computes exact integer micro-unit billing (1 USD/CNY = 1,000,000 micros;
// 1 cent = 10,000 micros) plus backward-compatible estimated_cost_cents.
//
// Formula invariants:
//   - BYOS runs (source = "byos_acp" | "byos_local") always record 0 micros / 0 cents.
//   - Anthropic non-overlapping input formula (Protocol == "anthropic" || PromptExcludesCache ||
//     CacheWrite5mTokens > 0 || CacheWrite1hTokens > 0):
//       prompt_tokens is uncached input; total input = prompt + cache_write_5m + cache_write_1h + cached.
//       cache_write_5m = 1.25x input rate (5/4), cache_write_1h = 2.0x input rate,
//       cache_read = cached_input rate (defaults to 0.1x input rate when unset).
//   - OpenAI / DeepSeek / Gemini overlapping formula:
//       non_cached_prompt = max(0, prompt_tokens - cached_tokens).
func CalculateCostMicros(rec UsageRecord, fxRate float64) (costMicros int64, costCents int64) {
	source := strings.ToLower(strings.TrimSpace(rec.Source))
	if source == "byos_acp" || source == "byos_local" {
		return 0, 0
	}
	if fxRate <= 0 {
		fxRate = 1.0
	}

	if rec.CostMicros != nil {
		cm := max(int64(0), *rec.CostMicros)
		cents := roundDivInt64(cm, 10_000)
		if rec.EstimatedCostCents != nil {
			cents = *rec.EstimatedCostCents
		}
		return cm, cents
	}

	promptTokens := int64(max(0, rec.PromptTokens))
	completionTokens := int64(max(0, rec.CompletionTokens))
	cachedTokens := int64(max(0, rec.CachedTokens))
	cacheWrite5m := int64(max(0, rec.CacheWrite5mTokens))
	cacheWrite1h := int64(max(0, rec.CacheWrite1hTokens))

	// Convert price_per_1m_cents -> micros_per_1m_tokens (1 cent = 10,000 micros).
	inputMicrosPer1M := int64(math.Round(rec.InputPricePer1MCents * 10_000.0))
	outputMicrosPer1M := int64(math.Round(rec.OutputPricePer1MCents * 10_000.0))
	cachedMicrosPer1M := int64(math.Round(rec.CachedInputPricePer1MCents * 10_000.0))

	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "input_price_per_1m_cents"); ok {
		inputMicrosPer1M = int64(math.Round(v * 10_000.0))
	}
	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "output_price_per_1m_cents"); ok {
		outputMicrosPer1M = int64(math.Round(v * 10_000.0))
	}
	if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cached_input_price_per_1m_cents"); ok {
		cachedMicrosPer1M = int64(math.Round(v * 10_000.0))
	}

	isAnthropicFormula := strings.EqualFold(strings.TrimSpace(rec.Protocol), ProtocolAnthropic) ||
		rec.PromptExcludesCache || cacheWrite5m > 0 || cacheWrite1h > 0

	var (
		totalHi, totalLo uint64
		overflow128      bool
		totalBig         *big.Int
	)
	addTerm := func(tokens, rate int64) {
		if tokens <= 0 || rate <= 0 {
			return
		}
		if !overflow128 {
			hi, lo := bits.Mul64(uint64(tokens), uint64(rate))
			newLo, c1 := bits.Add64(totalLo, lo, 0)
			newHi, c2 := bits.Add64(totalHi, hi, c1)
			if c2 == 0 {
				totalHi, totalLo = newHi, newLo
				return
			}
			overflow128 = true
			totalBig = new(big.Int).SetUint64(totalHi)
			totalBig.Lsh(totalBig, 64)
			totalBig.Or(totalBig, new(big.Int).SetUint64(totalLo))
		}
		term := new(big.Int).Mul(big.NewInt(tokens), big.NewInt(rate))
		totalBig.Add(totalBig, term)
	}

	if isAnthropicFormula {
		// Anthropic: prompt_tokens excludes cache creation and cache read tokens by default.
		// If PromptIncludesCache is explicitly set (e.g. legacy proxy compatibility where PromptTokens
		// holds the sum), subtract cache write/read counts to recover uncached input without double-charging.
		uncachedPrompt := promptTokens
		if rec.PromptIncludesCache {
			uncachedPrompt = max(int64(0), promptTokens-cacheWrite5m-cacheWrite1h-cachedTokens)
		}
		write5mRate := roundDivInt64(inputMicrosPer1M*5, 4) // 1.25x
		write1hRate := inputMicrosPer1M * 2                 // 2.0x
		readRate := cachedMicrosPer1M
		if readRate <= 0 && inputMicrosPer1M > 0 {
			readRate = roundDivInt64(inputMicrosPer1M, 10) // 0.1x
		}
		if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cache_write_5m_price_per_1m_cents"); ok {
			write5mRate = int64(math.Round(v * 10_000.0))
		}
		if v, ok := pricingOverrideFloat(rec.PricingOverrides, "cache_write_1h_price_per_1m_cents"); ok {
			write1hRate = int64(math.Round(v * 10_000.0))
		}

		addTerm(uncachedPrompt, inputMicrosPer1M)
		addTerm(cacheWrite5m, write5mRate)
		addTerm(cacheWrite1h, write1hRate)
		addTerm(cachedTokens, readRate)
		addTerm(completionTokens, outputMicrosPer1M)
	} else {
		if cachedTokens > promptTokens && promptTokens > 0 {
			cachedTokens = promptTokens
		}
		nonCachedPrompt := max(int64(0), promptTokens-cachedTokens)
		addTerm(nonCachedPrompt, inputMicrosPer1M)
		addTerm(cachedTokens, cachedMicrosPer1M)
		addTerm(completionTokens, outputMicrosPer1M)
	}

	// origMicros = round(totalWeighted / 1_000_000)
	const microDenom = uint64(1_000_000)
	var origMicros int64
	if !overflow128 {
		sumLo, c := bits.Add64(totalLo, microDenom/2, 0)
		sumHi, c2 := bits.Add64(totalHi, 0, c)
		if c2 == 0 && sumHi < microDenom {
			q, _ := bits.Div64(sumHi, sumLo, microDenom)
			origMicros = int64(q)
		} else {
			totalBig = new(big.Int).SetUint64(totalHi)
			totalBig.Lsh(totalBig, 64)
			totalBig.Or(totalBig, new(big.Int).SetUint64(totalLo))
			overflow128 = true
		}
	}
	if overflow128 {
		denom := big.NewInt(1_000_000)
		halfDenom := big.NewInt(500_000)
		origMicrosBig := new(big.Int).Add(totalBig, halfDenom)
		origMicrosBig.Quo(origMicrosBig, denom)
		origMicros = origMicrosBig.Int64()
	}

	// Apply FX rate cleanly via scaled integer arithmetic (1e8 precision matching NUMERIC(18,8)).
	if fxRate == 1.0 {
		costMicros = origMicros
	} else {
		const fxDenom = uint64(100_000_000)
		fxScaled := int64(math.Round(fxRate * 100_000_000.0))
		if origMicros >= 0 && fxScaled >= 0 {
			hi, lo := bits.Mul64(uint64(origMicros), uint64(fxScaled))
			sumLo, c := bits.Add64(lo, fxDenom/2, 0)
			sumHi, c2 := bits.Add64(hi, 0, c)
			if c2 == 0 && sumHi < fxDenom {
				q, _ := bits.Div64(sumHi, sumLo, fxDenom)
				costMicros = int64(q)
			} else {
				prod := new(big.Int).Mul(big.NewInt(origMicros), big.NewInt(fxScaled))
				prod.Add(prod, big.NewInt(50_000_000))
				prod.Quo(prod, big.NewInt(100_000_000))
				costMicros = prod.Int64()
			}
		} else {
			prod := new(big.Int).Mul(big.NewInt(origMicros), big.NewInt(fxScaled))
			prod.Add(prod, big.NewInt(50_000_000))
			prod.Quo(prod, big.NewInt(100_000_000))
			costMicros = prod.Int64()
		}
	}

	costCents = roundDivInt64(costMicros, 10_000)
	if rec.EstimatedCostCents != nil {
		costCents = *rec.EstimatedCostCents
	}
	return costMicros, costCents
}

func roundDivInt64(n, d int64) int64 {
	if d <= 0 || n <= 0 {
		return 0
	}
	return (n + d/2) / d
}

func pricingOverrideFloat(overrides map[string]any, key string) (float64, bool) {
	if len(overrides) == 0 {
		return 0, false
	}
	raw, ok := overrides[key]
	if !ok {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case json.Number:
		if f, err := v.Float64(); err == nil {
			return f, true
		}
	}
	return 0, false
}

func normalizeLedgerCurrency(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "CNY":
		return "CNY"
	default:
		return "USD"
	}
}

// RecordUsage converts 6-dimensional token costs into integer micro-units + backward-compatible
// cents using FXRate (or DefaultFXRate when FXRate <= 0) and writes a row to llm_usage_logs.
func (s *Store) RecordUsage(ctx context.Context, rec UsageRecord) error {
	if _, err := uuid.Parse(strings.TrimSpace(rec.OrgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	origCurrency := normalizeLedgerCurrency(rec.OriginalCurrency)

	baseCurrency := strings.ToUpper(strings.TrimSpace(rec.BaseCurrency))
	if baseCurrency == "" {
		baseCurrency = s.orgBaseCurrency(ctx, rec.OrgID)
	}

	fxRate := rec.FXRate
	if fxRate <= 0 {
		fxRate = DefaultFXRate(origCurrency, baseCurrency)
	}

	source := strings.TrimSpace(rec.Source)
	if source == "" {
		source = "gateway"
	}

	promptTokens := max(0, rec.PromptTokens)
	completionTokens := max(0, rec.CompletionTokens)
	cachedTokens := max(0, rec.CachedTokens)
	reasoningTokens := max(0, rec.ReasoningTokens)
	cacheWrite5mTokens := max(0, rec.CacheWrite5mTokens)
	cacheWrite1hTokens := max(0, rec.CacheWrite1hTokens)

	isAnthropicFormula := strings.EqualFold(strings.TrimSpace(rec.Protocol), ProtocolAnthropic) ||
		rec.PromptExcludesCache || cacheWrite5mTokens > 0 || cacheWrite1hTokens > 0
	if !isAnthropicFormula && cachedTokens > promptTokens && promptTokens > 0 {
		cachedTokens = promptTokens
	}

	costMicros, costCents := CalculateCostMicros(rec, fxRate)

	createdAt := rec.CreatedAt
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}

	_, err := s.pool.Exec(ctx, `
		INSERT INTO llm_usage_logs (
			created_at, org_id, user_id, space_id, conversation_id, run_id,
			provider_id, model, source,
			prompt_tokens, completion_tokens, cached_tokens,
			reasoning_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
			original_currency, fx_rate_snapshot, cost_micros, estimated_cost_cents,
			is_estimated, latency_ms
		) VALUES (
			$1, $2, $3, $4, $5, $6,
			$7, $8, $9,
			$10, $11, $12,
			$13, $14, $15,
			$16, $17, $18, $19,
			$20, $21
		)
	`,
		createdAt,
		rec.OrgID,
		nullableUUID(rec.UserID),
		nullableUUID(rec.SpaceID),
		nullableUUID(rec.ConversationID),
		nullableUUID(rec.RunID),
		nullableUUID(rec.ProviderID),
		rec.Model,
		source,
		promptTokens,
		completionTokens,
		cachedTokens,
		reasoningTokens,
		cacheWrite5mTokens,
		cacheWrite1hTokens,
		origCurrency,
		fxRate,
		costMicros,
		costCents,
		rec.IsEstimated,
		max(0, rec.LatencyMS),
	)
	if err != nil {
		return fmt.Errorf("gateway: record llm usage: %w", err)
	}
	return nil
}

// UsageSummary aggregates cost, 6-dim token counts, and estimated prompt-cache savings over the past N days
// grouped by space, model, and original billing currency.
func (s *Store) UsageSummary(ctx context.Context, orgID string, days int) (UsageSummaryReport, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return UsageSummaryReport{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if days <= 0 {
		days = 30
	}
	if days > 3650 {
		days = 3650
	}

	report := UsageSummaryReport{
		OrgID:        orgID,
		BaseCurrency: s.orgBaseCurrency(ctx, orgID),
		Days:         days,
		BySpace:      make([]SpaceUsageSummary, 0),
		ByModel:      make([]ModelUsageSummary, 0),
		ByCurrency:   make([]CurrencyUsageSummary, 0),
	}

	const baseCTE = `
		WITH scoped AS (
			SELECT
				u.space_id,
				u.model,
				u.original_currency,
				u.prompt_tokens::bigint AS prompt_tokens,
				u.completion_tokens::bigint AS completion_tokens,
				u.cached_tokens::bigint AS cached_tokens,
				u.reasoning_tokens::bigint AS reasoning_tokens,
				u.cache_write_5m_tokens::bigint AS cache_write_5m_tokens,
				u.cache_write_1h_tokens::bigint AS cache_write_1h_tokens,
				u.cost_micros::bigint AS cost_micros,
				u.estimated_cost_cents::bigint AS estimated_cost_cents,
				COALESCE(
					GREATEST(
						0,
						ROUND(
							(u.cached_tokens::numeric * GREATEST(0, ma.input_price_per_1m_cents - ma.cached_input_price_per_1m_cents) / 1000000.0)
							* u.fx_rate_snapshot
						)
					)::bigint,
					0
				) AS cache_saved_cents
			FROM llm_usage_logs u
			LEFT JOIN LATERAL (
				SELECT input_price_per_1m_cents, cached_input_price_per_1m_cents
				FROM model_aliases m
				WHERE m.org_id = u.org_id
				  AND (m.upstream_model = u.model OR m.alias = u.model)
				ORDER BY (m.provider_id = u.provider_id) DESC, m.updated_at DESC
				LIMIT 1
			) ma ON true
			WHERE u.org_id = $1
			  AND u.created_at >= now() - make_interval(days => $2)
		)
	`

	// Totals
	if err := s.pool.QueryRow(ctx, baseCTE+`
		SELECT
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
	`, orgID, days).Scan(
		&report.TotalRequests,
		&report.TotalPromptTokens,
		&report.TotalCompletionTokens,
		&report.TotalCachedTokens,
		&report.TotalReasoningTokens,
		&report.TotalTokens,
		&report.TotalCostMicros,
		&report.TotalCostCents,
		&report.CacheSavedCents,
	); err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary totals: %w", err)
	}

	// By space
	spaceRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			COALESCE(space_id::text, '') AS space_id,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_5m_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_1h_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
		GROUP BY COALESCE(space_id::text, '')
		ORDER BY SUM(estimated_cost_cents) DESC, space_id ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by space: %w", err)
	}
	defer spaceRows.Close()
	for spaceRows.Next() {
		var item SpaceUsageSummary
		if err := spaceRows.Scan(
			&item.SpaceID, &item.Requests, &item.PromptTokens, &item.CompletionTokens,
			&item.CachedTokens, &item.ReasoningTokens, &item.CacheWrite5mTokens, &item.CacheWrite1hTokens,
			&item.TotalTokens, &item.CostMicros, &item.CostCents, &item.CacheSavedCents,
		); err != nil {
			return UsageSummaryReport{}, err
		}
		report.BySpace = append(report.BySpace, item)
	}
	if err := spaceRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// By model
	modelRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			model,
			original_currency,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens), 0)::bigint,
			COALESCE(SUM(completion_tokens), 0)::bigint,
			COALESCE(SUM(cached_tokens), 0)::bigint,
			COALESCE(SUM(reasoning_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_5m_tokens), 0)::bigint,
			COALESCE(SUM(cache_write_1h_tokens), 0)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint,
			COALESCE(SUM(cache_saved_cents), 0)::bigint
		FROM scoped
		GROUP BY model, original_currency
		ORDER BY SUM(estimated_cost_cents) DESC, model ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by model: %w", err)
	}
	defer modelRows.Close()
	for modelRows.Next() {
		var item ModelUsageSummary
		if err := modelRows.Scan(
			&item.Model, &item.OriginalCurrency, &item.Requests, &item.PromptTokens,
			&item.CompletionTokens, &item.CachedTokens, &item.ReasoningTokens,
			&item.CacheWrite5mTokens, &item.CacheWrite1hTokens,
			&item.TotalTokens, &item.CostMicros, &item.CostCents, &item.CacheSavedCents,
		); err != nil {
			return UsageSummaryReport{}, err
		}
		report.ByModel = append(report.ByModel, item)
	}
	if err := modelRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// By original currency
	currRows, err := s.pool.Query(ctx, baseCTE+`
		SELECT
			original_currency,
			COUNT(*)::bigint,
			COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint,
			COALESCE(SUM(cost_micros), 0)::bigint,
			COALESCE(SUM(estimated_cost_cents), 0)::bigint
		FROM scoped
		GROUP BY original_currency
		ORDER BY SUM(estimated_cost_cents) DESC, original_currency ASC
	`, orgID, days)
	if err != nil {
		return UsageSummaryReport{}, fmt.Errorf("gateway: usage summary by currency: %w", err)
	}
	defer currRows.Close()
	for currRows.Next() {
		var item CurrencyUsageSummary
		if err := currRows.Scan(&item.OriginalCurrency, &item.Requests, &item.TotalTokens, &item.CostMicros, &item.CostCents); err != nil {
			return UsageSummaryReport{}, err
		}
		report.ByCurrency = append(report.ByCurrency, item)
	}
	if err := currRows.Err(); err != nil {
		return UsageSummaryReport{}, err
	}

	// Daily time-series (UTC date buckets) for Control Plane trend visualization
	dailyRows, dErr := s.pool.Query(ctx, `
		SELECT
			to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day_key,
			COUNT(*)::bigint,
			COALESCE(SUM(u.prompt_tokens), 0)::bigint,
			COALESCE(SUM(u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cached_tokens), 0)::bigint,
			COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cost_micros), 0)::bigint,
			COALESCE(SUM(u.estimated_cost_cents), 0)::bigint
		FROM llm_usage_logs u
		WHERE u.org_id = $1
		  AND u.created_at >= now() - make_interval(days => $2)
		GROUP BY day_key
		ORDER BY day_key ASC
	`, orgID, days)
	if dErr == nil {
		series := make([]DailyUsagePoint, 0)
		for dailyRows.Next() {
			var pt DailyUsagePoint
			if err := dailyRows.Scan(
				&pt.Date, &pt.Requests, &pt.PromptTokens, &pt.CompletionTokens,
				&pt.CachedTokens, &pt.TotalTokens, &pt.CostMicros, &pt.CostCents,
			); err == nil {
				series = append(series, pt)
			}
		}
		dailyRows.Close()
		report.DailySeries = series
	}

	// Today's per-alias cost vs daily_budget_micros for Routing Control Plane meters
	aliasRows, aErr := s.pool.Query(ctx, `
		SELECT
			ma.alias,
			COUNT(u.id)::bigint,
			COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0)::bigint,
			COALESCE(SUM(u.cost_micros), 0)::bigint,
			ma.daily_budget_micros,
			COALESCE(ma.pricing_currency, '')
		FROM model_aliases ma
		LEFT JOIN llm_usage_logs u
			ON u.org_id = ma.org_id
			AND u.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
			AND (u.model = ma.alias OR (u.provider_id = ma.provider_id AND u.model = ma.upstream_model))
		WHERE ma.org_id = $1
		GROUP BY ma.alias, ma.daily_budget_micros, ma.pricing_currency
		ORDER BY ma.alias ASC
	`, orgID)
	if aErr == nil {
		byAlias := make([]AliasTodayUsage, 0)
		for aliasRows.Next() {
			var item AliasTodayUsage
			if err := aliasRows.Scan(
				&item.Alias, &item.Requests, &item.TotalTokens, &item.CostMicros,
				&item.DailyBudgetMicros, &item.PricingCurrency,
			); err == nil {
				byAlias = append(byAlias, item)
			}
		}
		aliasRows.Close()
		report.ByAliasToday = byAlias
	}

	return report, nil
}

func (s *Store) orgBaseCurrency(ctx context.Context, orgID string) string {
	var cur string
	if err := s.pool.QueryRow(ctx, `SELECT base_currency FROM organizations WHERE id = $1`, orgID).Scan(&cur); err == nil {
		cur = strings.ToUpper(strings.TrimSpace(cur))
		if cur != "" {
			return cur
		}
	}
	return "USD"
}

func (s *Store) encryptExtraHeaders(providerID string, headers map[string]string) (*string, error) {
	if len(headers) == 0 {
		return nil, nil
	}
	cleaned := make(map[string]string, len(headers))
	for k, v := range headers {
		ck := strings.TrimSpace(k)
		if ck != "" {
			cleaned[ck] = v
		}
	}
	if len(cleaned) == 0 {
		return nil, nil
	}
	raw, err := json.Marshal(cleaned)
	if err != nil {
		return nil, NewGatewayError(ErrCodeInvalidHeaders, "failed to marshal extra_headers").WithCause(err)
	}
	aad := platformcrypto.RowAAD("model_providers", providerID, "extra_headers_enc")
	enc, err := s.vault.EncryptSecret(raw, aad)
	for i := range raw {
		raw[i] = 0
	}
	if err != nil {
		return nil, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt extra_headers").WithCause(err)
	}
	return &enc, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func (s *Store) scanProviderRow(row rowScanner, keepPlaintext bool) (Provider, string, map[string]string, error) {
	var (
		p               Provider
		apiKeyEnc       *string
		extraHeadersEnc *string
		capsRaw         []byte
		compatRaw       []byte
		reqOptsRaw      []byte
		discoveredRaw   []byte
	)
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.Slug, &p.Name, &p.ProviderPreset, &p.Protocol, &p.AuthMode,
		&p.PricingCurrency, &p.BaseURL, &apiKeyEnc, &extraHeadersEnc, &p.IsLocal,
		&p.GatewayRewriteProfile, &capsRaw, &compatRaw, &reqOptsRaw,
		&p.HealthStatus, &p.LastProbeAt, &p.LastProbeLatencyMS, &p.LastProbeError,
		&discoveredRaw, &p.Revision, &p.Enabled, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return Provider{}, "", nil, err
	}

	p.Capabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &p.Capabilities)
	}
	p.CompatFlags = map[string]any{}
	if len(compatRaw) > 0 {
		_ = json.Unmarshal(compatRaw, &p.CompatFlags)
	}
	p.RequestOptions = map[string]any{}
	if len(reqOptsRaw) > 0 {
		_ = json.Unmarshal(reqOptsRaw, &p.RequestOptions)
	}
	p.DiscoveredModels = []DiscoveredModel{}
	if len(discoveredRaw) > 0 {
		_ = json.Unmarshal(discoveredRaw, &p.DiscoveredModels)
	}
	p.ExtraHeaderKeys = []string{}

	var plain string
	if apiKeyEnc != nil && strings.TrimSpace(*apiKeyEnc) != "" {
		p.HasAPIKey = true
		aad := platformcrypto.RowAAD("model_providers", p.ID, "api_key_enc")
		dec, err := s.vault.DecryptSecret(*apiKeyEnc, aad)
		if err != nil {
			if keepPlaintext {
				return Provider{}, "", nil, fmt.Errorf("gateway: decrypt provider %s key: %w", p.ID, err)
			}
			// Graceful degradation for UI metadata listing: keep the provider visible so
			// administrators can re-enter its API key or remove it after a master key change.
			p.HealthStatus = "unhealthy"
			p.LastProbeError = "credential_decrypt_failed"
		} else {
			plainStr := string(dec)
			p.APIKeyMasked = MaskAPIKey(plainStr)
			p.KeyCount = len(SplitAPIKeys(plainStr))
			if keepPlaintext {
				plain = plainStr
			}
			for i := range dec {
				dec[i] = 0
			}
		}
	}

	var decryptedHeaders map[string]string
	if extraHeadersEnc != nil && strings.TrimSpace(*extraHeadersEnc) != "" {
		aad := platformcrypto.RowAAD("model_providers", p.ID, "extra_headers_enc")
		dec, err := s.vault.DecryptSecret(*extraHeadersEnc, aad)
		if err != nil {
			if keepPlaintext {
				return Provider{}, "", nil, fmt.Errorf("gateway: decrypt provider %s extra_headers: %w", p.ID, err)
			}
			p.HealthStatus = "unhealthy"
			if p.LastProbeError == "" {
				p.LastProbeError = "credential_decrypt_failed"
			}
		} else {
			var parsed map[string]string
			if err := json.Unmarshal(dec, &parsed); err == nil && len(parsed) > 0 {
				keys := make([]string, 0, len(parsed))
				masked := make(map[string]string, len(parsed))
				for k, v := range parsed {
					keys = append(keys, k)
					masked[k] = MaskAPIKey(v)
				}
				sort.Strings(keys)
				p.ExtraHeaderKeys = keys
				p.ExtraHeadersMasked = masked
				if keepPlaintext {
					decryptedHeaders = parsed
				}
			}
			for i := range dec {
				dec[i] = 0
			}
		}
	}

	return p, plain, decryptedHeaders, nil
}

func scanAliasRow(row rowScanner) (ModelAlias, error) {
	var (
		a            ModelAlias
		chainRaw     []byte
		overridesRaw []byte
		capsRaw      []byte
	)
	if err := row.Scan(
		&a.ID, &a.OrgID, &a.Alias, &a.ProviderID, &a.ProviderSlug, &a.UpstreamModel,
		&a.FallbackProviderID, &a.FallbackModel,
		&chainRaw, &a.RoutingStrategy,
		&a.RateLimitRPM, &a.RateLimitTPM, &a.DailyBudgetMicros,
		&a.PricingCurrency, &overridesRaw, &capsRaw,
		&a.EmbeddingDim,
		&a.InputPricePer1MCents, &a.OutputPricePer1MCents, &a.CachedInputPricePer1MCents,
		&a.CreatedAt, &a.UpdatedAt,
	); err != nil {
		return ModelAlias{}, err
	}
	a.FallbackChain = []FallbackTarget{}
	if len(chainRaw) > 0 {
		_ = json.Unmarshal(chainRaw, &a.FallbackChain)
	}
	a.PricingOverrides = map[string]any{}
	if len(overridesRaw) > 0 {
		_ = json.Unmarshal(overridesRaw, &a.PricingOverrides)
	}
	a.ModelCapabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &a.ModelCapabilities)
	}
	return a, nil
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
