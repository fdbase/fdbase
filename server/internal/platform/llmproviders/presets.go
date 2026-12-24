package llmproviders

import "strings"

const (
	ProtocolOpenAI          = "openai"
	ProtocolOpenAIResponses = "openai_responses"
	ProtocolAnthropic       = "anthropic"
	ProtocolGemini          = "gemini"
	ProtocolBedrock         = "bedrock"
	ProtocolVertex          = "vertex"

	AuthModeAPIKey   = "api_key"
	AuthModeNone     = "none"
	AuthModeOAuth2   = "oauth2"
	AuthModeAWSSigV4 = "aws_sigv4"
	AuthModeVertexSA = "vertex_sa"

	HealthStatusUnknown   = "unknown"
	HealthStatusHealthy   = "healthy"
	HealthStatusDegraded  = "degraded"
	HealthStatusUnhealthy = "unhealthy"

	RoutingStrategyPriority   = "priority"
	RoutingStrategyFailover   = "failover"
	RoutingStrategyLatency    = "latency"
	RoutingStrategyCost       = "cost"
	RoutingStrategyRoundRobin = "round_robin"

	ModelPolicyAny       = "any"
	ModelPolicyLocalOnly = "local_only"

	PIIPolicyOff        = "off"
	PIIPolicyBlock      = "block"
	PIIPolicyRedact     = "redact"
	PIIPolicyRouteLocal = "route_local"
)

// IsValidProtocol reports whether protocol is one of the 6 supported model_providers.protocol values.
func IsValidProtocol(protocol string) bool {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case ProtocolOpenAI, ProtocolOpenAIResponses, ProtocolAnthropic, ProtocolGemini, ProtocolBedrock, ProtocolVertex:
		return true
	default:
		return false
	}
}

// NormalizeProtocol normalizes common aliases (e.g. "openai-completions", "anthropic-messages")
// into the canonical database protocol identifier.
func NormalizeProtocol(protocol string) string {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "openai", "openai-completions", "openai_completions":
		return ProtocolOpenAI
	case "openai_responses", "openai-responses", "responses":
		return ProtocolOpenAIResponses
	case "anthropic", "anthropic-messages", "anthropic_messages":
		return ProtocolAnthropic
	case "gemini", "google", "google-gemini", "gemini-native":
		return ProtocolGemini
	case "bedrock", "aws-bedrock":
		return ProtocolBedrock
	case "vertex", "google-vertex":
		return ProtocolVertex
	default:
		return strings.ToLower(strings.TrimSpace(protocol))
	}
}

// IsValidAuthMode reports whether mode is one of the 5 supported model_providers.auth_mode values.
func IsValidAuthMode(mode string) bool {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case AuthModeAPIKey, AuthModeNone, AuthModeOAuth2, AuthModeAWSSigV4, AuthModeVertexSA:
		return true
	default:
		return false
	}
}

// IsValidHealthStatus reports whether status is one of the 4 supported model_providers.health_status values.
func IsValidHealthStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case HealthStatusUnknown, HealthStatusHealthy, HealthStatusDegraded, HealthStatusUnhealthy:
		return true
	default:
		return false
	}
}

// IsValidRoutingStrategy reports whether strategy is one of the 5 supported model_aliases.routing_strategy values.
func IsValidRoutingStrategy(strategy string) bool {
	switch strings.ToLower(strings.TrimSpace(strategy)) {
	case RoutingStrategyPriority, RoutingStrategyFailover, RoutingStrategyLatency, RoutingStrategyCost, RoutingStrategyRoundRobin:
		return true
	default:
		return false
	}
}

// ProviderPreset defines a symmetric built-in model provider preset covering both
// global and domestic (CN) LLM vendors plus local Ollama runtimes.
type ProviderPreset struct {
	Slug                  string   `json:"slug"`
	Name                  string   `json:"name"`
	Region                string   `json:"region"`
	Protocol              string   `json:"protocol"`
	BaseURL               string   `json:"base_url"`
	PricingCurrency       string   `json:"pricing_currency"`
	GatewayRewriteProfile string   `json:"gateway_rewrite_profile"`
	IsLocal               bool     `json:"is_local"`
	SampleModels          []string `json:"sample_models"`
}

var builtinPresets = []ProviderPreset{
	// Global presets
	{
		Slug:                  "openai",
		Name:                  "OpenAI",
		Region:                "global",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://api.openai.com/v1",
		PricingCurrency:       "USD",
		GatewayRewriteProfile: "",
		IsLocal:               false,
		SampleModels: []string{
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-4.1",
			"text-embedding-3-large",
		},
	},
	{
		Slug:                  "anthropic",
		Name:                  "Anthropic",
		Region:                "global",
		Protocol:              ProtocolAnthropic,
		BaseURL:               "https://api.anthropic.com",
		PricingCurrency:       "USD",
		GatewayRewriteProfile: "",
		IsLocal:               false,
		SampleModels: []string{
			"claude-sonnet-4-6",
			"claude-opus-4-6",
			"claude-haiku-4-5",
		},
	},
	{
		Slug:                  "gemini",
		Name:                  "Google Gemini",
		Region:                "global",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://generativelanguage.googleapis.com/v1beta/openai",
		PricingCurrency:       "USD",
		GatewayRewriteProfile: "",
		IsLocal:               false,
		SampleModels: []string{
			"gemini-2.5-pro",
			"gemini-2.5-flash",
			"gemini-2.5-flash-lite",
		},
	},
	{
		Slug:                  "openrouter",
		Name:                  "OpenRouter",
		Region:                "global",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://openrouter.ai/api/v1",
		PricingCurrency:       "USD",
		GatewayRewriteProfile: "",
		IsLocal:               false,
		SampleModels: []string{
			"openai/gpt-5.4",
			"anthropic/claude-sonnet-4-6",
			"google/gemini-2.5-pro",
			"deepseek/deepseek-r1",
		},
	},
	{
		Slug:                  "ollama",
		Name:                  "Ollama (Local)",
		Region:                "local",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "http://127.0.0.1:11434/v1",
		PricingCurrency:       "USD",
		GatewayRewriteProfile: "ollama",
		IsLocal:               true,
		SampleModels: []string{
			"qwen3:32b",
			"deepseek-r1:32b",
			"llama3.3:70b",
			"bge-m3",
		},
	},

	// Domestic (China) presets
	{
		Slug:                  "deepseek",
		Name:                  "DeepSeek",
		Region:                "cn",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://api.deepseek.com/v1",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "deepseek",
		IsLocal:               false,
		SampleModels: []string{
			"deepseek-chat",
			"deepseek-reasoner",
		},
	},
	{
		Slug:                  "bailian",
		Name:                  "阿里云百炼 (Qwen)",
		Region:                "cn",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://dashscope.aliyuncs.com/compatible-mode/v1",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "qwen",
		IsLocal:               false,
		SampleModels: []string{
			"qwen3-max",
			"qwen3-plus",
			"qwen3-coder-plus",
			"text-embedding-v4",
		},
	},
	{
		Slug:                  "zhipu",
		Name:                  "智谱 GLM",
		Region:                "cn",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://open.bigmodel.cn/api/paas/v4",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "zai",
		IsLocal:               false,
		SampleModels: []string{
			"glm-5",
			"glm-4.7",
			"glm-4.7-flash",
		},
	},
	{
		Slug:                  "kimi",
		Name:                  "Kimi (Moonshot)",
		Region:                "cn",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://api.moonshot.cn/v1",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "kimi",
		IsLocal:               false,
		SampleModels: []string{
			"kimi-k2.5",
			"kimi-k2-thinking",
			"moonshot-v1-auto",
		},
	},
	{
		Slug:                  "doubao",
		Name:                  "火山方舟 (豆包)",
		Region:                "cn",
		Protocol:              ProtocolOpenAI,
		BaseURL:               "https://ark.cn-beijing.volces.com/api/v3",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "qwen",
		IsLocal:               false,
		SampleModels: []string{
			"doubao-seed-1-6",
			"doubao-seed-1-6-thinking",
			"doubao-seed-1-6-flash",
		},
	},
	{
		Slug:                  "minimax",
		Name:                  "MiniMax",
		Region:                "cn",
		Protocol:              ProtocolAnthropic,
		BaseURL:               "https://api.minimaxi.com/anthropic",
		PricingCurrency:       "CNY",
		GatewayRewriteProfile: "",
		IsLocal:               false,
		SampleModels: []string{
			"MiniMax-M2.7",
			"MiniMax-M2.7-highspeed",
			"MiniMax-M3",
		},
	},
}

// BuiltinPresets returns a deep copy of all built-in global and domestic model provider presets.
func BuiltinPresets() []ProviderPreset {
	out := make([]ProviderPreset, len(builtinPresets))
	for i, p := range builtinPresets {
		cp := p
		cp.SampleModels = append([]string(nil), p.SampleModels...)
		out[i] = cp
	}
	return out
}

// LookupPreset returns a built-in provider preset by case-insensitive slug.
func LookupPreset(slug string) (ProviderPreset, bool) {
	key := strings.ToLower(strings.TrimSpace(slug))
	for _, p := range builtinPresets {
		if p.Slug == key {
			cp := p
			cp.SampleModels = append([]string(nil), p.SampleModels...)
			return cp, true
		}
	}
	return ProviderPreset{}, false
}
