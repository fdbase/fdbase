package llmproviders

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// RewriteOptions customizes optional engine-agnostic request rewriting behaviors.
type RewriteOptions struct {
	// OllamaIncludeUsage controls whether stream_options.include_usage is injected for
	// streaming Ollama requests when not explicitly specified by the caller. Nil defaults to true.
	OllamaIncludeUsage *bool
}

// RewriteRequest performs engine-agnostic JSON request body rewriting for domestic
// reasoning models and local OpenAI-compatible runtimes (deepseek, qwen, zai, kimi, ollama).
func RewriteRequest(profile string, body []byte) ([]byte, error) {
	return RewriteRequestWithOptions(profile, body, RewriteOptions{})
}

// RewriteRequestWithOptions rewrites a JSON LLM request body according to profile and options.
func RewriteRequestWithOptions(profile string, body []byte, opts RewriteOptions) ([]byte, error) {
	normProfile := NormalizeRewriteProfile(profile)
	if normProfile == "" || len(bytes.TrimSpace(body)) == 0 {
		return body, nil
	}

	payload, err := DecodeJSONMap(body)
	if err != nil {
		return nil, fmt.Errorf("gateway: compat decode request body: %w", err)
	}
	if !RewriteProfileMap(normProfile, payload, opts) {
		return body, nil
	}

	out, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("gateway: compat encode request body: %w", err)
	}
	return out, nil
}

// RewriteProfileMap applies a vendor rewrite profile directly to an already-decoded JSON map.
// Returns true if profile matched a supported rewriter.
func RewriteProfileMap(profile string, payload map[string]any, opts RewriteOptions) bool {
	if payload == nil {
		return false
	}
	switch NormalizeRewriteProfile(profile) {
	case "deepseek":
		rewriteDeepSeek(payload)
		return true
	case "qwen":
		rewriteQwen(payload)
		return true
	case "zai":
		rewriteZai(payload)
		return true
	case "kimi":
		rewriteKimi(payload)
		return true
	case "ollama":
		rewriteOllama(payload, opts)
		return true
	default:
		return false
	}
}

// ReplaceModelInMap replaces the top-level "model" field in an already-decoded JSON map.
func ReplaceModelInMap(payload map[string]any, upstreamModel string) bool {
	if payload == nil || upstreamModel == "" {
		return false
	}
	if cur, ok := payload["model"].(string); ok && cur == upstreamModel {
		return false
	}
	payload["model"] = upstreamModel
	return true
}

func NormalizeRewriteProfile(profile string) string {
	switch strings.ToLower(strings.TrimSpace(profile)) {
	case "", "none", "passthrough":
		return ""
	case "deepseek":
		return "deepseek"
	case "qwen", "bailian", "dashscope", "doubao", "ark":
		return "qwen"
	case "zai", "zhipu", "glm":
		return "zai"
	case "kimi", "moonshot":
		return "kimi"
	case "ollama", "vllm", "sglang":
		return "ollama"
	default:
		return strings.ToLower(strings.TrimSpace(profile))
	}
}

func DecodeJSONMap(body []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	if m == nil {
		return nil, fmt.Errorf("expected JSON object")
	}
	return m, nil
}

func stripStore(m map[string]any) {
	delete(m, "store")
}

func normalizeMaxTokens(m map[string]any) {
	if v, ok := m["max_completion_tokens"]; ok {
		if _, hasMax := m["max_tokens"]; !hasMax {
			m["max_tokens"] = v
		}
		delete(m, "max_completion_tokens")
	}
}

// preserveAssistantReasoningContent keeps assistant reasoning_content intact across multi-turn
// conversations, normalizes legacy "reasoning" fields into "reasoning_content", and optionally
// ensures assistant tool_call messages include reasoning_content when required by the vendor.
func preserveAssistantReasoningContent(m map[string]any, ensureOnToolCalls bool) {
	msgs, ok := m["messages"].([]any)
	if !ok {
		return
	}
	for _, raw := range msgs {
		msg, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		role, _ := msg["role"].(string)
		if role != "assistant" {
			continue
		}

		if _, hasRC := msg["reasoning_content"]; !hasRC {
			if r, ok := msg["reasoning"].(string); ok {
				msg["reasoning_content"] = r
				delete(msg, "reasoning")
			} else if extracted := extractThinkingFromContent(msg); extracted != "" {
				msg["reasoning_content"] = extracted
			}
		} else {
			delete(msg, "reasoning")
		}

		if ensureOnToolCalls {
			if _, hasTC := msg["tool_calls"]; hasTC {
				if _, hasRC := msg["reasoning_content"]; !hasRC {
					msg["reasoning_content"] = ""
				}
			}
		}
	}
}

func extractThinkingFromContent(msg map[string]any) string {
	parts, ok := msg["content"].([]any)
	if !ok {
		return ""
	}
	var sb strings.Builder
	for _, p := range parts {
		pm, ok := p.(map[string]any)
		if !ok {
			continue
		}
		if t, _ := pm["type"].(string); t == "thinking" || t == "reasoning" {
			if txt, _ := pm["thinking"].(string); txt != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(txt)
			} else if txt, _ := pm["text"].(string); txt != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(txt)
			}
		}
	}
	return sb.String()
}

func disableStrictToolMode(m map[string]any) {
	if tools, ok := m["tools"].([]any); ok {
		for _, raw := range tools {
			tool, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			delete(tool, "strict")
			if fn, ok := tool["function"].(map[string]any); ok {
				delete(fn, "strict")
			}
		}
	}
	if rf, ok := m["response_format"].(map[string]any); ok {
		if js, ok := rf["json_schema"].(map[string]any); ok {
			delete(js, "strict")
		}
	}
}

func rewriteDeepSeek(m map[string]any) {
	stripStore(m)
	normalizeMaxTokens(m)
	delete(m, "reasoning_effort")
	preserveAssistantReasoningContent(m, true)
}

func rewriteQwen(m map[string]any) {
	stripStore(m)
	normalizeMaxTokens(m)
	preserveAssistantReasoningContent(m, false)

	if effortRaw, ok := m["reasoning_effort"]; ok {
		effort := strings.ToLower(strings.TrimSpace(fmt.Sprint(effortRaw)))
		switch effort {
		case "none", "off", "disabled", "false":
			m["enable_thinking"] = false
		case "low":
			if _, exists := m["enable_thinking"]; !exists {
				m["enable_thinking"] = true
			}
			if _, exists := m["thinking_budget"]; !exists {
				m["thinking_budget"] = 1024
			}
		case "medium":
			if _, exists := m["enable_thinking"]; !exists {
				m["enable_thinking"] = true
			}
			if _, exists := m["thinking_budget"]; !exists {
				m["thinking_budget"] = 4096
			}
		case "high", "max":
			if _, exists := m["enable_thinking"]; !exists {
				m["enable_thinking"] = true
			}
			if _, exists := m["thinking_budget"]; !exists {
				m["thinking_budget"] = 8192
			}
		default:
			if effort != "" {
				if _, exists := m["enable_thinking"]; !exists {
					m["enable_thinking"] = true
				}
			}
		}
		delete(m, "reasoning_effort")
	}
}

func rewriteZai(m map[string]any) {
	stripStore(m)
	normalizeMaxTokens(m)
	preserveAssistantReasoningContent(m, false)

	if effortRaw, ok := m["reasoning_effort"]; ok {
		effort := strings.ToLower(strings.TrimSpace(fmt.Sprint(effortRaw)))
		if _, hasThinking := m["thinking"]; !hasThinking {
			switch effort {
			case "none", "off", "disabled", "false":
				m["thinking"] = map[string]any{"type": "disabled"}
			default:
				if effort != "" {
					m["thinking"] = map[string]any{"type": "enabled"}
				}
			}
		}
		delete(m, "reasoning_effort")
	}

	// Enable tool_stream for streaming tool calls when not explicitly set (GLM 4.7+/5.x).
	if stream, _ := m["stream"].(bool); stream {
		if tools, ok := m["tools"].([]any); ok && len(tools) > 0 {
			if _, hasTS := m["tool_stream"]; !hasTS {
				m["tool_stream"] = true
			}
		}
	}
}

func rewriteKimi(m map[string]any) {
	stripStore(m)
	normalizeMaxTokens(m)
	disableStrictToolMode(m)
	preserveAssistantReasoningContent(m, true)
}

func rewriteOllama(m map[string]any, opts RewriteOptions) {
	stripStore(m)
	normalizeMaxTokens(m)
	preserveAssistantReasoningContent(m, false)

	stream, _ := m["stream"].(bool)
	if !stream {
		delete(m, "stream_options")
		return
	}

	includeUsage := true
	if opts.OllamaIncludeUsage != nil {
		includeUsage = *opts.OllamaIncludeUsage
	}

	if includeUsage {
		if rawOpts, ok := m["stream_options"].(map[string]any); ok {
			if _, exists := rawOpts["include_usage"]; !exists {
				rawOpts["include_usage"] = true
			}
		} else if m["stream_options"] == nil {
			m["stream_options"] = map[string]any{"include_usage": true}
		}
	} else {
		if rawOpts, ok := m["stream_options"].(map[string]any); ok {
			rawOpts["include_usage"] = false
		}
	}
}

// Per-protocol compat_flags allowlists aligned with @mariozechner/pi-ai and dsh-provider-studio
// (19 OpenAI Chat Completions + 4 OpenAI Responses + 7 Anthropic Messages = 30 flags).
var compatFlagsByProtocol = map[string]map[string]struct{}{
	ProtocolOpenAI: {
		"supportsStore":              {},
		"supportsDeveloperRole":      {},
		"supportsReasoningEffort":    {},
		"supportsUsageInStreaming":   {},
		"maxTokensField":             {},
		"requiresToolResultName":     {},
		"requiresAssistantAfterTool": {},
		"requiresThinkingAsText":     {},
		"requiresMistralToolIds":     {},
		"thinkingFormat":             {},
		"openRouterRouting":          {},
		"vercelGatewayRouting":       {},
		"supportsStrictMode":         {},
		"preserveReasoningContent":   {},
		"stripReasoningEffort":       {},
		"chatTemplateKwargs":         {},
		"enableThinkingField":        {},
		"toolStream":                 {},
		"stripSystemRole":            {},
	},
	ProtocolOpenAIResponses: {
		"supportsStore":           {},
		"supportsReasoningEffort": {},
		"supportsPreviousRespID":  {},
		"supportsTruncation":      {},
	},
	ProtocolAnthropic: {
		"cacheControlFormat":       {},
		"supportsExtendedThinking": {},
		"supportsInterleavedThink": {},
		"supportsPromptCaching":    {},
		"supportsTokenEfficient":   {},
		"anthropicBetaHeaders":     {},
		"stripThinkingSignature":   {},
	},
}

// SanitizeCompatFlags filters flags to only keys valid for protocol, automatically dropping
// stale keys when a provider switches protocols (e.g. openai -> anthropic).
func SanitizeCompatFlags(protocol string, flags map[string]any) map[string]any {
	if len(flags) == 0 {
		return map[string]any{}
	}
	normProto := NormalizeProtocol(protocol)
	allowed, hasWhitelist := compatFlagsByProtocol[normProto]
	out := make(map[string]any, len(flags))
	for k, v := range flags {
		if hasWhitelist {
			if _, ok := allowed[k]; !ok {
				continue
			}
		}
		out[k] = v
	}
	return out
}

// ApplyCompatFlags applies per-provider compat_flags overrides to a JSON request body.
func ApplyCompatFlags(protocol string, flags map[string]any, body []byte) ([]byte, error) {
	if len(flags) == 0 || len(bytes.TrimSpace(body)) == 0 {
		return body, nil
	}
	m, err := DecodeJSONMap(body)
	if err != nil {
		return body, nil
	}
	if !ApplyCompatFlagsMap(protocol, flags, m) {
		return body, nil
	}
	return json.Marshal(m)
}

// ApplyCompatFlagsMap applies per-provider compat_flags overrides directly to an already-decoded JSON map.
func ApplyCompatFlagsMap(protocol string, flags map[string]any, m map[string]any) bool {
	if len(flags) == 0 || m == nil {
		return false
	}
	normProto := NormalizeProtocol(protocol)
	changed := false

	switch normProto {
	case ProtocolOpenAI:
		if v, ok := flags["supportsStore"].(bool); ok && !v {
			if _, exists := m["store"]; exists {
				delete(m, "store")
				changed = true
			}
		}
		if field, ok := flags["maxTokensField"].(string); ok && field == "max_tokens" {
			if _, exists := m["max_completion_tokens"]; exists {
				normalizeMaxTokens(m)
				changed = true
			}
		}
		if v, ok := flags["supportsStrictMode"].(bool); ok && !v {
			disableStrictToolMode(m)
			changed = true
		}
		if v, ok := flags["supportsReasoningEffort"].(bool); ok && !v {
			if _, exists := m["reasoning_effort"]; exists {
				delete(m, "reasoning_effort")
				changed = true
			}
		}
		if v, ok := flags["supportsUsageInStreaming"].(bool); ok && !v {
			if _, exists := m["stream_options"]; exists {
				delete(m, "stream_options")
				changed = true
			}
		}
		if v, ok := flags["preserveReasoningContent"].(bool); ok && v {
			preserveAssistantReasoningContent(m, true)
			changed = true
		}
		if kwargs, ok := flags["chatTemplateKwargs"].(map[string]any); ok && len(kwargs) > 0 {
			if _, exists := m["chat_template_kwargs"]; !exists {
				m["chat_template_kwargs"] = kwargs
				changed = true
			}
		}
	case ProtocolOpenAIResponses:
		if v, ok := flags["supportsStore"].(bool); ok && !v {
			if _, exists := m["store"]; exists {
				delete(m, "store")
				changed = true
			}
		}
		if v, ok := flags["supportsReasoningEffort"].(bool); ok && !v {
			if _, exists := m["reasoning"]; exists {
				delete(m, "reasoning")
				changed = true
			}
		}
	}

	return changed
}
