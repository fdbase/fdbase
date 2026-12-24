package gateway

import (
	"context"
	"errors"
	"io"
	"net/http"

	"github.com/realchendahuang/fdbase/server/internal/platform/llmproviders"
)

// Re-exported L2 protocol, auth, health, routing, and policy constants from platform/llmproviders.
const (
	ProtocolOpenAI          = llmproviders.ProtocolOpenAI
	ProtocolOpenAIResponses = llmproviders.ProtocolOpenAIResponses
	ProtocolAnthropic       = llmproviders.ProtocolAnthropic
	ProtocolGemini          = llmproviders.ProtocolGemini
	ProtocolBedrock         = llmproviders.ProtocolBedrock
	ProtocolVertex          = llmproviders.ProtocolVertex

	AuthModeAPIKey   = llmproviders.AuthModeAPIKey
	AuthModeNone     = llmproviders.AuthModeNone
	AuthModeOAuth2   = llmproviders.AuthModeOAuth2
	AuthModeAWSSigV4 = llmproviders.AuthModeAWSSigV4
	AuthModeVertexSA = llmproviders.AuthModeVertexSA

	HealthStatusUnknown   = llmproviders.HealthStatusUnknown
	HealthStatusHealthy   = llmproviders.HealthStatusHealthy
	HealthStatusDegraded  = llmproviders.HealthStatusDegraded
	HealthStatusUnhealthy = llmproviders.HealthStatusUnhealthy

	RoutingStrategyPriority   = llmproviders.RoutingStrategyPriority
	RoutingStrategyFailover   = llmproviders.RoutingStrategyFailover
	RoutingStrategyLatency    = llmproviders.RoutingStrategyLatency
	RoutingStrategyCost       = llmproviders.RoutingStrategyCost
	RoutingStrategyRoundRobin = llmproviders.RoutingStrategyRoundRobin

	ModelPolicyAny       = llmproviders.ModelPolicyAny
	ModelPolicyLocalOnly = llmproviders.ModelPolicyLocalOnly

	PIIPolicyOff        = llmproviders.PIIPolicyOff
	PIIPolicyBlock      = llmproviders.PIIPolicyBlock
	PIIPolicyRedact     = llmproviders.PIIPolicyRedact
	PIIPolicyRouteLocal = llmproviders.PIIPolicyRouteLocal
)

// Transparent type aliases preserve full Go type identity and zero OpenAPI schema drift
// across internal/api/gateway, internal/bootstrap, and internal/modules/* callers.
type (
	CatalogEntry         = llmproviders.CatalogEntry
	ProviderPreset       = llmproviders.ProviderPreset
	RewriteOptions       = llmproviders.RewriteOptions
	DiscoveredModel      = llmproviders.DiscoveredModel
	DiscoverDraftInput   = llmproviders.DiscoverDraftInput
	DiscoverRequest      = llmproviders.DiscoverRequest
	DiscoverModelsResult = llmproviders.DiscoverModelsResult
	PasteParseResult     = llmproviders.PasteParseResult
	NetworkPolicyConfig  = llmproviders.NetworkPolicyConfig
	ProviderTestResult   = llmproviders.ProviderTestResult
	ProbeDraftInput      = llmproviders.ProbeDraftInput
	ProbeRequest         = llmproviders.ProbeRequest
	ProbeModelResult     = llmproviders.ProbeModelResult
	UsageMetrics         = llmproviders.UsageMetrics
	ChatToolFunctionCall = llmproviders.ChatToolFunctionCall
	ChatToolCall         = llmproviders.ChatToolCall
)

// Internal aliases shared with L1 pipeline/proxy/client/pii code.
type (
	streamingPIIRestorer      = llmproviders.StreamingPIIRestorer
	rawOpenAIUsage            = llmproviders.RawOpenAIUsage
	rawAnthropicCacheCreation = llmproviders.RawAnthropicCacheCreation
	rawAnthropicUsage         = llmproviders.RawAnthropicUsage
	piiRestorePlan            = llmproviders.PIIRestorePlan
)

func wrapProviderError(err error) error {
	if err == nil {
		return nil
	}
	var pe *llmproviders.Error
	if errors.As(err, &pe) {
		return providerErrorToGatewayError(pe)
	}
	return err
}

func providerErrorToGatewayError(pe *llmproviders.Error) *GatewayError {
	if pe == nil {
		return nil
	}
	ge := NewGatewayError(pe.Code, pe.Message)
	if len(pe.Params) > 0 {
		ge.WithParams(pe.Params)
	}
	if pe.Detail != "" {
		ge.WithDetail(pe.Detail)
	}
	if pe.Cause != nil {
		ge.WithCause(pe.Cause)
	}
	if pe.Status > 0 {
		ge.WithStatus(pe.Status)
	}
	return ge
}

// --- Presets & Catalog ---

func IsValidProtocol(protocol string) bool       { return llmproviders.IsValidProtocol(protocol) }
func NormalizeProtocol(protocol string) string   { return llmproviders.NormalizeProtocol(protocol) }
func IsValidAuthMode(mode string) bool           { return llmproviders.IsValidAuthMode(mode) }
func IsValidHealthStatus(status string) bool     { return llmproviders.IsValidHealthStatus(status) }
func IsValidRoutingStrategy(strategy string) bool { return llmproviders.IsValidRoutingStrategy(strategy) }
func BuiltinPresets() []ProviderPreset           { return llmproviders.BuiltinPresets() }
func LookupPreset(slug string) (ProviderPreset, bool) {
	return llmproviders.LookupPreset(slug)
}
func SetCatalogRefreshURL(rawURL string) { llmproviders.SetCatalogRefreshURL(rawURL) }
func GetCatalogRefreshURL() string       { return llmproviders.GetCatalogRefreshURL() }
func FetchCatalogSnapshot(ctx context.Context, rawURL string, allowPrivateLAN bool, client *http.Client) ([]CatalogEntry, error) {
	entries, err := llmproviders.FetchCatalogSnapshot(ctx, rawURL, allowPrivateLAN, client)
	return entries, wrapProviderError(err)
}
func SearchCatalog(query, region, protocol string, limit int) []CatalogEntry {
	return llmproviders.SearchCatalog(query, region, protocol, limit)
}
func LookupCatalog(slug string) (CatalogEntry, bool)  { return llmproviders.LookupCatalog(slug) }
func AllCatalog() []CatalogEntry                      { return llmproviders.AllCatalog() }
func CuratedCatalog() []CatalogEntry                  { return llmproviders.CuratedCatalog() }
func CatalogCount() int                               { return llmproviders.CatalogCount() }
func MatchKeyPrefix(apiKey string) (CatalogEntry, bool) {
	return llmproviders.MatchKeyPrefix(apiKey)
}
func InferModelCapabilities(modelID string) map[string]any {
	return llmproviders.InferModelCapabilities(modelID)
}

// --- Compat ---

func RewriteRequest(profile string, body []byte) ([]byte, error) {
	return llmproviders.RewriteRequest(profile, body)
}
func RewriteRequestWithOptions(profile string, body []byte, opts RewriteOptions) ([]byte, error) {
	return llmproviders.RewriteRequestWithOptions(profile, body, opts)
}
func SanitizeCompatFlags(protocol string, flags map[string]any) map[string]any {
	return llmproviders.SanitizeCompatFlags(protocol, flags)
}
func ApplyCompatFlags(protocol string, flags map[string]any, body []byte) ([]byte, error) {
	return llmproviders.ApplyCompatFlags(protocol, flags, body)
}

// --- Paste & Key Utilities ---

func ParsePaste(raw string) (PasteParseResult, error) {
	res, err := llmproviders.ParsePaste(raw)
	return res, wrapProviderError(err)
}
func SplitAPIKeys(raw string) []string { return llmproviders.SplitAPIKeys(raw) }
func MaskAPIKey(plain string) string   { return llmproviders.MaskAPIKey(plain) }

// --- Discovery & Probing ---

func DiscoverDraft(ctx context.Context, in DiscoverDraftInput, policyCfg NetworkPolicyConfig) (DiscoverModelsResult, error) {
	res, err := llmproviders.DiscoverDraft(ctx, in, policyCfg)
	return res, wrapProviderError(err)
}
func DiscoverModels(ctx context.Context, req DiscoverRequest, policyCfg NetworkPolicyConfig, httpClient *http.Client) (DiscoverModelsResult, error) {
	res, err := llmproviders.DiscoverModels(ctx, req, policyCfg, httpClient)
	return res, wrapProviderError(err)
}
func ProbeDraft(ctx context.Context, in ProbeDraftInput, policyCfg NetworkPolicyConfig) (ProbeModelResult, error) {
	res, err := llmproviders.ProbeDraft(ctx, in, policyCfg)
	return res, wrapProviderError(err)
}
func ProbeModel(ctx context.Context, req ProbeRequest, policyCfg NetworkPolicyConfig, httpClient *http.Client) (ProbeModelResult, error) {
	res, err := llmproviders.ProbeModel(ctx, req, policyCfg, httpClient)
	return res, wrapProviderError(err)
}

// ProbeProvider executes a bounded, netsec SSRF-guarded reachability probe against a decrypted ProviderSecret.
func ProbeProvider(ctx context.Context, sec *ProviderSecret, httpClient *http.Client) *ProviderTestResult {
	if sec == nil {
		return llmproviders.ProbeProvider(ctx, nil, httpClient)
	}
	return llmproviders.ProbeProvider(ctx, &llmproviders.ProbeProviderInput{
		Protocol:              sec.Provider.Protocol,
		BaseURL:               sec.Provider.BaseURL,
		APIKey:                sec.APIKey,
		AuthMode:              sec.Provider.AuthMode,
		IsLocal:               sec.Provider.IsLocal,
		ProviderPreset:        sec.Provider.ProviderPreset,
		GatewayRewriteProfile: sec.Provider.GatewayRewriteProfile,
		Slug:                  sec.Provider.Slug,
		ExtraHeaders:          sec.ExtraHeaders,
	}, httpClient)
}

// --- Protocol Translation ---

func RestoreRedactedText(s string, restoreMap map[string]string) string {
	return llmproviders.RestoreRedactedText(s, restoreMap)
}
func TranslateOpenAIChatToAnthropic(body []byte, upstreamModel string) ([]byte, bool, error) {
	out, stream, err := llmproviders.TranslateOpenAIChatToAnthropic(body, upstreamModel)
	return out, stream, wrapProviderError(err)
}
func TranslateAnthropicResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	out, u, err := llmproviders.TranslateAnthropicResponseToOpenAIChat(body, model)
	return out, u, wrapProviderError(err)
}
func StreamAnthropicToOpenAIChat(r io.Reader, w io.Writer, flusher http.Flusher, model string, restoreMap map[string]string, onFirstChunk func()) (UsageMetrics, error) {
	u, err := llmproviders.StreamAnthropicToOpenAIChat(r, w, flusher, model, restoreMap, onFirstChunk)
	return u, wrapProviderError(err)
}
func TranslateAnthropicToOpenAIChat(body []byte, upstreamModel string) ([]byte, bool, error) {
	out, stream, err := llmproviders.TranslateAnthropicToOpenAIChat(body, upstreamModel)
	return out, stream, wrapProviderError(err)
}
func TranslateOpenAIChatResponseToAnthropic(body []byte, model string) ([]byte, UsageMetrics, error) {
	out, u, err := llmproviders.TranslateOpenAIChatResponseToAnthropic(body, model)
	return out, u, wrapProviderError(err)
}
func StreamOpenAIChatToAnthropic(r io.Reader, w io.Writer, flusher http.Flusher, model string, restoreMap map[string]string, onFirstChunk func()) (UsageMetrics, error) {
	u, err := llmproviders.StreamOpenAIChatToAnthropic(r, w, flusher, model, restoreMap, onFirstChunk)
	return u, wrapProviderError(err)
}
func TranslateOpenAIChatToResponses(body []byte, upstreamModel string) ([]byte, bool, error) {
	out, stream, err := llmproviders.TranslateOpenAIChatToResponses(body, upstreamModel)
	return out, stream, wrapProviderError(err)
}
func TranslateResponsesResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	out, u, err := llmproviders.TranslateResponsesResponseToOpenAIChat(body, model)
	return out, u, wrapProviderError(err)
}
func TranslateOpenAIChatToGemini(body []byte, upstreamModel string) ([]byte, bool, error) {
	out, stream, err := llmproviders.TranslateOpenAIChatToGemini(body, upstreamModel)
	return out, stream, wrapProviderError(err)
}
func TranslateGeminiResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	out, u, err := llmproviders.TranslateGeminiResponseToOpenAIChat(body, model)
	return out, u, wrapProviderError(err)
}
func StreamResponsesToOpenAIChat(r io.Reader, w io.Writer, flusher http.Flusher, model string, restoreMap map[string]string, onFirstChunk func()) (UsageMetrics, error) {
	u, err := llmproviders.StreamResponsesToOpenAIChat(r, w, flusher, model, restoreMap, onFirstChunk)
	return u, wrapProviderError(err)
}
func StreamGeminiToOpenAIChat(r io.Reader, w io.Writer, flusher http.Flusher, model string, restoreMap map[string]string, onFirstChunk func()) (UsageMetrics, error) {
	u, err := llmproviders.StreamGeminiToOpenAIChat(r, w, flusher, model, restoreMap, onFirstChunk)
	return u, wrapProviderError(err)
}

// --- Thin unexported bridges for L1 gateway internals ---

var (
	lookupPresetOrCatalog             = llmproviders.LookupPresetOrCatalog
	rewriteProfileMap                 = llmproviders.RewriteProfileMap
	replaceModelInMap                 = llmproviders.ReplaceModelInMap
	normalizeRewriteProfile           = llmproviders.NormalizeRewriteProfile
	decodeJSONMap                     = llmproviders.DecodeJSONMap
	applyCompatFlagsMap               = llmproviders.ApplyCompatFlagsMap
	buildProviderEndpointURL          = llmproviders.BuildProviderEndpointURL
	firstAPIKey                       = llmproviders.FirstAPIKey
	applyUpstreamAuthHeaders          = llmproviders.ApplyUpstreamAuthHeaders
	applyExtraHeaders                 = llmproviders.ApplyExtraHeaders
	sortedRestoreKeys                 = llmproviders.SortedRestoreKeys
	newStreamingPIIRestorer           = llmproviders.NewStreamingPIIRestorer
	translateOpenAIChatToAnthropicMap = llmproviders.TranslateOpenAIChatToAnthropicMap
	translateAnthropicToOpenAIChatMap = llmproviders.TranslateAnthropicToOpenAIChatMap
	translateOpenAIChatToResponsesMap = llmproviders.TranslateOpenAIChatToResponsesMap
	translateOpenAIChatToGeminiMap    = llmproviders.TranslateOpenAIChatToGeminiMap
	splitAnthropicCacheWrite          = llmproviders.SplitAnthropicCacheWrite
	scanSSEEvents                     = llmproviders.ScanSSEEvents
	scanSSEEventBytes                 = llmproviders.ScanSSEEventBytes
	skipJSONWS                        = llmproviders.SkipJSONWS
	scanJSONSimpleKey                 = llmproviders.ScanJSONSimpleKey
	scanJSONStringByteLen             = llmproviders.ScanJSONStringByteLen
	skipJSONValue                     = llmproviders.SkipJSONValue
	newPIIRestorePlan                 = llmproviders.NewPIIRestorePlan
	jsonStringInterior                = llmproviders.JSONStringInterior
	jsonEscapedRestoreMap             = llmproviders.JSONEscapedRestoreMap
	marshalJSONNoEscapeHint           = llmproviders.MarshalJSONNoEscapeHint
	restoreRedactedJSON               = llmproviders.RestoreRedactedJSON
	restoreJSONValue                  = llmproviders.RestoreJSONValue
	restoreJSONValueWithPlan          = llmproviders.RestoreJSONValueWithPlan
	rawMayContainRestoreKey           = llmproviders.RawMayContainRestoreKey
	keyNeedsJSONEscape                = llmproviders.KeyNeedsJSONEscape
	bytesContainsString               = llmproviders.BytesContainsString
)

func validateExtraHeaders(headers map[string]string) error {
	return wrapProviderError(llmproviders.ValidateExtraHeaders(headers))
}

func mapNetsecError(err error, isProbe bool) *GatewayError {
	return providerErrorToGatewayError(llmproviders.MapNetsecError(err, isProbe))
}
