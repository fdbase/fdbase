package gateway

import (
	"encoding/json"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway/catalogdata"
)

const maxPasteInputBytes = 128 * 1024 // 128 KiB hard ceiling for in-memory parsing

// PasteParseResult holds structured fields parsed purely in memory from pasted text
// (API key(s), curl command, .env snippet, JSON, or YAML).
//
// Security invariant: plaintext API keys and raw header secrets carry `json:"-"` and are
// NEVER serialized into external HTTP responses or logged. External callers receive only
// masked previews (`api_key_masked`, `api_keys_masked`, `headers_masked`, `header_names`).
type PasteParseResult struct {
	Format          string            `json:"format"` // "api_key" | "key_pool" | "curl" | "env" | "json" | "yaml"
	ProviderSlug    string            `json:"provider_slug,omitempty"`
	ProviderName    string            `json:"provider_name,omitempty"`
	Protocol        string            `json:"protocol,omitempty"`
	BaseURL         string            `json:"base_url,omitempty"`
	Model           string            `json:"model,omitempty"`
	PricingCurrency string            `json:"pricing_currency,omitempty"`
	HasAPIKey       bool              `json:"has_api_key"`
	APIKeyMasked    string            `json:"api_key_masked,omitempty"`
	APIKeysMasked   []string          `json:"api_keys_masked,omitempty"`
	KeyCount        int               `json:"key_count"`
	HeaderNames     []string          `json:"header_names,omitempty"`
	HeadersMasked   map[string]string `json:"headers_masked,omitempty"`
	Warnings        []string          `json:"warnings,omitempty"`

	// Control-plane in-memory only fields — excluded from JSON serialization.
	APIKey       string            `json:"-"`
	APIKeys      []string          `json:"-"`
	ExtraHeaders map[string]string `json:"-"`
}

// ParsePaste parses raw pasted credentials or snippets purely in memory without writing to disk
// or logging secrets. Supported formats: single/multi API keys, curl commands, .env / export
// blocks, JSON objects, and YAML configuration snippets.
// Returns *GatewayError with ErrCodeInvalidPasteInput when raw cannot be recognized.
func ParsePaste(raw string) (PasteParseResult, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxPasteInputBytes {
		return PasteParseResult{}, NewGatewayError(ErrCodeInvalidPasteInput, "paste input is empty or exceeds size limit")
	}

	var (
		res PasteParseResult
		ok  bool
	)

	switch {
	case looksLikeCurl(trimmed):
		res, ok = parseCurlPaste(trimmed)
	case strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}"):
		res, ok = parseJSONPaste(trimmed)
	case looksLikeEnv(trimmed):
		res, ok = parseEnvPaste(trimmed)
	case looksLikeYAML(trimmed):
		res, ok = parseYAMLPaste(trimmed)
	default:
		res, ok = parseKeyListPaste(trimmed)
	}

	if !ok {
		return PasteParseResult{}, NewGatewayError(ErrCodeInvalidPasteInput, "could not recognize API key, curl, .env, JSON, or YAML configuration from pasted text")
	}

	finalizePasteResult(&res)
	if !res.HasAPIKey && res.BaseURL == "" && res.Model == "" {
		return PasteParseResult{}, NewGatewayError(ErrCodeInvalidPasteInput, "no recognizable API key, base URL, or model found in pasted text")
	}
	return res, nil
}

func finalizePasteResult(res *PasteParseResult) {
	// Normalize and deduplicate keys.
	var keys []string
	seen := make(map[string]struct{})
	addKey := func(k string) {
		k = strings.TrimSpace(k)
		k = strings.TrimPrefix(k, "Bearer ")
		k = strings.TrimPrefix(k, "bearer ")
		k = strings.TrimSpace(k)
		if k == "" {
			return
		}
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		keys = append(keys, k)
	}
	for _, k := range res.APIKeys {
		for _, sub := range SplitAPIKeys(k) {
			addKey(sub)
		}
	}
	if res.APIKey != "" {
		for _, sub := range SplitAPIKeys(res.APIKey) {
			addKey(sub)
		}
	}

	res.APIKeys = keys
	res.KeyCount = len(keys)
	if len(keys) > 0 {
		res.HasAPIKey = true
		res.APIKey = strings.Join(keys, ",")
		res.APIKeyMasked = MaskAPIKey(keys[0])
		res.APIKeysMasked = make([]string, len(keys))
		for i, k := range keys {
			res.APIKeysMasked[i] = MaskAPIKey(k)
		}
		if res.Format == "api_key" && len(keys) > 1 {
			res.Format = "key_pool"
		}
	}

	// Normalize endpoint URL and infer protocol if missing.
	if res.BaseURL != "" {
		normBase, inferredProto := normalizePastedEndpointURL(res.BaseURL)
		res.BaseURL = normBase
		if res.Protocol == "" && inferredProto != "" {
			res.Protocol = inferredProto
		}
	}
	if res.Protocol != "" {
		res.Protocol = NormalizeProtocol(res.Protocol)
	}

	// Enrich provider metadata from catalogdata (by explicit slug, URL host, or key prefix).
	var matched catalogdata.CatalogEntry
	var hasMatch bool
	if res.ProviderSlug != "" {
		matched, hasMatch = catalogdata.Lookup(res.ProviderSlug)
	}
	if !hasMatch && res.BaseURL != "" {
		matched, hasMatch = matchCatalogByBaseURL(res.BaseURL)
	}
	if !hasMatch && len(keys) > 0 {
		matched, hasMatch = catalogdata.MatchKeyPrefix(keys[0])
	}

	if hasMatch {
		if res.ProviderSlug == "" {
			res.ProviderSlug = matched.Slug
		}
		if res.ProviderName == "" {
			res.ProviderName = matched.Name
		}
		if res.Protocol == "" {
			res.Protocol = matched.Protocol
		}
		if res.BaseURL == "" {
			res.BaseURL = matched.BaseURL
		}
		if res.PricingCurrency == "" {
			res.PricingCurrency = matched.PricingCurrency
		}
	}

	// Mask any extra headers for safe external preview.
	if len(res.ExtraHeaders) > 0 {
		names := make([]string, 0, len(res.ExtraHeaders))
		masked := make(map[string]string, len(res.ExtraHeaders))
		for k, v := range res.ExtraHeaders {
			names = append(names, k)
			masked[k] = maskHeaderValue(k, v)
		}
		sort.Strings(names)
		res.HeaderNames = names
		res.HeadersMasked = masked
	}
}

func maskHeaderValue(name, val string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	if strings.Contains(lower, "key") || strings.Contains(lower, "auth") ||
		strings.Contains(lower, "token") || strings.Contains(lower, "secret") ||
		strings.Contains(lower, "cookie") {
		return MaskAPIKey(val)
	}
	return val
}

func matchCatalogByBaseURL(rawBase string) (catalogdata.CatalogEntry, bool) {
	u, err := url.Parse(strings.TrimSpace(rawBase))
	if err != nil || u.Hostname() == "" {
		return catalogdata.CatalogEntry{}, false
	}
	host := strings.ToLower(u.Hostname())
	var best catalogdata.CatalogEntry
	bestScore := 0
	for _, entry := range catalogdata.All() {
		eu, err := url.Parse(entry.BaseURL)
		if err != nil || eu.Hostname() == "" {
			continue
		}
		ehost := strings.ToLower(eu.Hostname())
		score := 0
		if ehost == host {
			score = 100
			if strings.HasPrefix(strings.ToLower(u.Path), strings.ToLower(strings.TrimRight(eu.Path, "/"))) {
				score += 20
			}
		} else if strings.HasSuffix(host, "."+ehost) || strings.HasSuffix(ehost, "."+host) {
			score = 50
		}
		if score > bestScore {
			bestScore = score
			best = entry
		}
	}
	return best, bestScore > 0
}

func normalizePastedEndpointURL(raw string) (baseURL string, inferredProto string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	// Preserve explicit '#' literal endpoint marker.
	if strings.HasSuffix(raw, "#") {
		return raw, ""
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return raw, ""
	}
	p := strings.TrimRight(u.Path, "/")
	lowerP := strings.ToLower(p)

	switch {
	case strings.HasSuffix(lowerP, "/chat/completions"):
		u.Path = p[:len(p)-len("/chat/completions")]
		inferredProto = ProtocolOpenAI
	case strings.HasSuffix(lowerP, "/completions"):
		u.Path = p[:len(p)-len("/completions")]
		inferredProto = ProtocolOpenAI
	case strings.HasSuffix(lowerP, "/embeddings"):
		u.Path = p[:len(p)-len("/embeddings")]
		inferredProto = ProtocolOpenAI
	case strings.HasSuffix(lowerP, "/responses"):
		u.Path = p[:len(p)-len("/responses")]
		inferredProto = ProtocolOpenAIResponses
	case strings.HasSuffix(lowerP, "/v1/messages"):
		u.Path = p[:len(p)-len("/v1/messages")]
		inferredProto = ProtocolAnthropic
	case strings.HasSuffix(lowerP, "/messages"):
		u.Path = p[:len(p)-len("/messages")]
		inferredProto = ProtocolAnthropic
	case strings.Contains(lowerP, ":generatecontent") || strings.Contains(lowerP, ":streamgeneratecontent"):
		if idx := strings.Index(lowerP, "/models/"); idx >= 0 {
			u.Path = p[:idx]
		}
		inferredProto = ProtocolGemini
	}
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/"), inferredProto
}

// --- 1. curl parser ---

func looksLikeCurl(s string) bool {
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		l = strings.TrimSpace(strings.TrimPrefix(l, "$"))
		lower := strings.ToLower(l)
		return lower == "curl" || strings.HasPrefix(lower, "curl ") || strings.HasPrefix(lower, "curl\t")
	}
	return false
}

func parseCurlPaste(raw string) (PasteParseResult, bool) {
	// Join backslash line continuations.
	joined := regexp.MustCompile(`\\\r?\n`).ReplaceAllString(raw, " ")
	tokens := splitShellArgs(joined)
	if len(tokens) == 0 {
		return PasteParseResult{}, false
	}

	res := PasteParseResult{
		Format:       "curl",
		ExtraHeaders: make(map[string]string),
	}

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok == "$" || strings.EqualFold(tok, "curl") {
			continue
		}

		// Flags with values
		switch tok {
		case "-H", "--header":
			if i+1 < len(tokens) {
				i++
				applyCurlHeader(&res, tokens[i])
			}
			continue
		case "-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--json":
			if i+1 < len(tokens) {
				i++
				extractModelFromCurlData(&res, tokens[i])
			}
			continue
		case "-u", "--user":
			if i+1 < len(tokens) {
				i++
			}
			continue
		case "-X", "--request":
			if i+1 < len(tokens) {
				i++
			}
			continue
		case "--url":
			if i+1 < len(tokens) {
				i++
				if isHTTPURL(tokens[i]) && res.BaseURL == "" {
					res.BaseURL = tokens[i]
				}
			}
			continue
		}

		// Inline --header=... / --data=...
		if strings.HasPrefix(tok, "--header=") {
			applyCurlHeader(&res, strings.TrimPrefix(tok, "--header="))
			continue
		}
		if strings.HasPrefix(tok, "-H") && len(tok) > 2 {
			applyCurlHeader(&res, tok[2:])
			continue
		}
		if strings.HasPrefix(tok, "--data=") || strings.HasPrefix(tok, "--data-raw=") {
			_, val, _ := strings.Cut(tok, "=")
			extractModelFromCurlData(&res, val)
			continue
		}
		if strings.HasPrefix(tok, "--url=") {
			u := strings.TrimPrefix(tok, "--url=")
			if isHTTPURL(u) && res.BaseURL == "" {
				res.BaseURL = u
			}
			continue
		}

		if isHTTPURL(tok) && res.BaseURL == "" {
			res.BaseURL = tok
		}
	}

	// Extract Gemini key from query param if present before URL normalization strips query.
	if res.BaseURL != "" && res.APIKey == "" {
		if u, err := url.Parse(res.BaseURL); err == nil {
			if qk := strings.TrimSpace(u.Query().Get("key")); qk != "" {
				res.APIKey = qk
			}
		}
	}

	if res.BaseURL == "" && res.APIKey == "" && res.Model == "" {
		return PasteParseResult{}, false
	}
	return res, true
}

func applyCurlHeader(res *PasteParseResult, headerLine string) {
	k, v, ok := strings.Cut(headerLine, ":")
	if !ok {
		return
	}
	key := strings.TrimSpace(k)
	val := strings.TrimSpace(v)
	if key == "" || val == "" {
		return
	}
	lk := strings.ToLower(key)
	switch lk {
	case "authorization":
		token := val
		if len(token) > 7 && strings.EqualFold(token[:7], "Bearer ") {
			token = strings.TrimSpace(token[7:])
		}
		if token != "" && !isPlaceholderSecret(token) {
			res.APIKey = token
		}
	case "x-api-key", "api-key":
		if !isPlaceholderSecret(val) {
			res.APIKey = val
		}
		if lk == "x-api-key" && res.Protocol == "" {
			res.Protocol = ProtocolAnthropic
		}
	case "x-goog-api-key":
		if !isPlaceholderSecret(val) {
			res.APIKey = val
		}
		if res.Protocol == "" {
			res.Protocol = ProtocolGemini
		}
	case "anthropic-version":
		if res.Protocol == "" {
			res.Protocol = ProtocolAnthropic
		}
	case "content-type", "accept", "accept-encoding", "user-agent":
		// Standard transport headers are omitted from ExtraHeaders.
	default:
		res.ExtraHeaders[key] = val
	}
}

func extractModelFromCurlData(res *PasteParseResult, data string) {
	data = strings.TrimSpace(data)
	if data == "" {
		return
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(data), &payload); err == nil {
		if m, ok := payload["model"].(string); ok && strings.TrimSpace(m) != "" {
			res.Model = strings.TrimSpace(m)
		}
	}
}

func splitShellArgs(input string) []string {
	var args []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false
	hasToken := false

	for i := 0; i < len(input); i++ {
		ch := input[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			hasToken = true
			continue
		}
		if ch == '\\' && !inSingle {
			escaped = true
			hasToken = true
			continue
		}
		if ch == '\'' && !inDouble {
			inSingle = !inSingle
			hasToken = true
			continue
		}
		if ch == '"' && !inSingle {
			inDouble = !inDouble
			hasToken = true
			continue
		}
		if !inSingle && !inDouble && (ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r') {
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
			continue
		}
		cur.WriteByte(ch)
		hasToken = true
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return args
}

// --- 2. JSON parser ---

func parseJSONPaste(raw string) (PasteParseResult, bool) {
	var root map[string]any
	if err := json.Unmarshal([]byte(raw), &root); err != nil || len(root) == 0 {
		return PasteParseResult{}, false
	}

	res := PasteParseResult{
		Format:       "json",
		ExtraHeaders: make(map[string]string),
	}

	// Support single-key provider wrappers like {"openai": {"apiKey": "..."}} or {"provider": {...}}.
	extractFromMap := func(m map[string]any) {
		for k, v := range m {
			lk := strings.ToLower(strings.TrimSpace(k))
			switch lk {
			case "apikey", "api_key", "key", "token", "secret":
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" && !isPlaceholderSecret(s) {
					res.APIKeys = append(res.APIKeys, strings.TrimSpace(s))
				}
			case "apikeys", "api_keys", "keys":
				if arr, ok := v.([]any); ok {
					for _, item := range arr {
						if s, ok := item.(string); ok && strings.TrimSpace(s) != "" && !isPlaceholderSecret(s) {
							res.APIKeys = append(res.APIKeys, strings.TrimSpace(s))
						}
					}
				}
			case "baseurl", "base_url", "endpoint", "url", "api_base", "apibase":
				if s, ok := v.(string); ok && isHTTPURL(strings.TrimSpace(s)) {
					res.BaseURL = strings.TrimSpace(s)
				}
			case "model", "default_model", "defaultmodel", "model_id", "modelid":
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					res.Model = strings.TrimSpace(s)
				}
			case "protocol", "api", "type":
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					norm := NormalizeProtocol(s)
					if IsValidProtocol(norm) {
						res.Protocol = norm
					}
				}
			case "provider", "slug", "provider_slug", "preset":
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					res.ProviderSlug = strings.ToLower(strings.TrimSpace(s))
				}
			case "name":
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					res.ProviderName = strings.TrimSpace(s)
				}
			case "headers", "extra_headers", "extraheaders":
				if hm, ok := v.(map[string]any); ok {
					for hk, hv := range hm {
						if s, ok := hv.(string); ok && strings.TrimSpace(hk) != "" && strings.TrimSpace(s) != "" {
							res.ExtraHeaders[strings.TrimSpace(hk)] = strings.TrimSpace(s)
						}
					}
				}
			}
		}
	}

	extractFromMap(root)

	// If top-level did not directly contain credentials/URL, inspect one level of nested objects.
	if len(res.APIKeys) == 0 && res.BaseURL == "" {
		for k, v := range root {
			sub, ok := v.(map[string]any)
			if !ok {
				continue
			}
			if res.ProviderSlug == "" {
				if _, found := catalogdata.Lookup(k); found {
					res.ProviderSlug = strings.ToLower(k)
				}
			}
			extractFromMap(sub)
		}
	}

	if len(res.APIKeys) == 0 && res.BaseURL == "" && res.Model == "" {
		return PasteParseResult{}, false
	}
	return res, true
}

// --- 3. .env / export parser ---

var envLinePattern = regexp.MustCompile(`^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$`)

var envPrefixToSlug = map[string]string{
	"OPENAI":      "openai",
	"ANTHROPIC":   "anthropic",
	"CLAUDE":      "anthropic",
	"DEEPSEEK":    "deepseek",
	"GEMINI":      "gemini",
	"GOOGLE":      "gemini",
	"OPENROUTER":  "openrouter",
	"MOONSHOT":    "kimi",
	"KIMI":        "kimi",
	"ZHIPU":       "zhipu",
	"ZAI":         "zhipu",
	"DASHSCOPE":   "bailian",
	"BAILIAN":     "bailian",
	"QWEN":        "bailian",
	"ARK":         "doubao",
	"DOUBAO":      "doubao",
	"MINIMAX":     "minimax",
	"OLLAMA":      "ollama",
	"GROQ":        "groq",
	"XAI":         "xai",
	"MISTRAL":     "mistral",
	"TOGETHER":    "togetherai",
	"FIREWORKS":   "fireworks-ai",
	"PERPLEXITY":  "perplexity",
	"SILICONFLOW": "siliconflow",
	"NVIDIA":      "nvidia",
	"CEREBRAS":    "cerebras",
}

func looksLikeEnv(s string) bool {
	matchedLines := 0
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if envLinePattern.MatchString(l) {
			matchedLines++
		}
	}
	return matchedLines > 0
}

func parseEnvPaste(raw string) (PasteParseResult, bool) {
	res := PasteParseResult{
		Format:       "env",
		ExtraHeaders: make(map[string]string),
	}

	for _, line := range strings.Split(raw, "\n") {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		m := envLinePattern.FindStringSubmatch(l)
		if len(m) != 3 {
			continue
		}
		key := strings.ToUpper(strings.TrimSpace(m[1]))
		val := unquoteSimple(stripInlineComment(strings.TrimSpace(m[2])))
		if val == "" {
			continue
		}

		// Infer provider slug from env variable prefix (e.g. DEEPSEEK_API_KEY -> deepseek).
		if res.ProviderSlug == "" {
			for prefix, slug := range envPrefixToSlug {
				if key == prefix+"_API_KEY" || key == prefix+"_BASE_URL" || key == prefix+"_API_BASE" ||
					key == prefix+"_URL" || key == prefix+"_MODEL" || key == prefix+"_KEY" {
					res.ProviderSlug = slug
					break
				}
			}
		}

		switch {
		case strings.HasSuffix(key, "_API_KEY") || key == "API_KEY" || strings.HasSuffix(key, "_API_KEYS") ||
			key == "OPENAI_KEY" || key == "ANTHROPIC_KEY" || key == "LLM_API_KEY":
			if !isPlaceholderSecret(val) {
				res.APIKeys = append(res.APIKeys, val)
			}
		case strings.HasSuffix(key, "_BASE_URL") || strings.HasSuffix(key, "_API_BASE") ||
			key == "BASE_URL" || key == "API_BASE" || strings.HasSuffix(key, "_ENDPOINT") ||
			key == "OLLAMA_HOST":
			if isHTTPURL(val) {
				res.BaseURL = val
			}
		case strings.HasSuffix(key, "_MODEL") || key == "MODEL" || key == "DEFAULT_MODEL":
			res.Model = val
		case strings.HasSuffix(key, "_PROTOCOL") || key == "PROTOCOL":
			norm := NormalizeProtocol(val)
			if IsValidProtocol(norm) {
				res.Protocol = norm
			}
		}
	}

	if len(res.APIKeys) == 0 && res.BaseURL == "" && res.Model == "" {
		return PasteParseResult{}, false
	}
	return res, true
}

// --- 4. YAML parser (zero third-party dependency lightweight parser) ---

var yamlLinePattern = regexp.MustCompile(`^(\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$`)

func looksLikeYAML(s string) bool {
	if !strings.Contains(s, ":") {
		return false
	}
	// Reject bare URLs (e.g. "https://api.openai.com/v1").
	if isHTTPURL(strings.TrimSpace(s)) {
		return false
	}
	knownKeys := 0
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") || l == "---" {
			continue
		}
		m := yamlLinePattern.FindStringSubmatch(line)
		if len(m) != 4 {
			continue
		}
		switch strings.ToLower(m[2]) {
		case "apikey", "api_key", "api-key", "baseurl", "base_url", "base-url", "endpoint", "url",
			"model", "default_model", "protocol", "api", "provider", "slug", "headers", "extra_headers":
			knownKeys++
		}
	}
	return knownKeys > 0
}

func parseYAMLPaste(raw string) (PasteParseResult, bool) {
	res := PasteParseResult{
		Format:       "yaml",
		ExtraHeaders: make(map[string]string),
	}

	inHeaders := false
	headersIndent := -1

	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || trimmed == "---" {
			continue
		}
		m := yamlLinePattern.FindStringSubmatch(line)
		if len(m) != 4 {
			continue
		}
		indent := len(m[1])
		key := strings.TrimSpace(m[2])
		val := unquoteSimple(stripInlineComment(strings.TrimSpace(m[3])))
		lk := strings.ToLower(key)

		if inHeaders {
			if indent > headersIndent && val != "" {
				res.ExtraHeaders[key] = val
				continue
			}
			inHeaders = false
			headersIndent = -1
		}

		if (lk == "headers" || lk == "extra_headers" || lk == "extraheaders") && val == "" {
			inHeaders = true
			headersIndent = indent
			continue
		}
		if val == "" {
			continue
		}

		switch lk {
		case "apikey", "api_key", "api-key", "key", "token":
			if !isPlaceholderSecret(val) {
				res.APIKeys = append(res.APIKeys, val)
			}
		case "baseurl", "base_url", "base-url", "endpoint", "url", "api_base":
			if isHTTPURL(val) {
				res.BaseURL = val
			}
		case "model", "default_model", "model_id":
			res.Model = val
		case "protocol", "api":
			norm := NormalizeProtocol(val)
			if IsValidProtocol(norm) {
				res.Protocol = norm
			}
		case "provider", "slug", "provider_slug":
			res.ProviderSlug = strings.ToLower(val)
		case "name":
			res.ProviderName = val
		}
	}

	if len(res.APIKeys) == 0 && res.BaseURL == "" && res.Model == "" {
		return PasteParseResult{}, false
	}
	return res, true
}

// --- 5. Single or multi API key list parser ---

var plausibleAPIKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._:/+=-]{12,512}$`)

func parseKeyListPaste(raw string) (PasteParseResult, bool) {
	candidates := SplitAPIKeys(raw)
	if len(candidates) == 0 {
		return PasteParseResult{}, false
	}

	res := PasteParseResult{
		Format: "api_key",
	}

	validCount := 0
	for _, item := range candidates {
		cand := strings.TrimSpace(item)
		if len(cand) > 7 && strings.EqualFold(cand[:7], "Bearer ") {
			cand = strings.TrimSpace(cand[7:])
		}
		if cand == "" {
			continue
		}
		// Reject URLs pasted alone as API keys.
		if isHTTPURL(cand) {
			if res.BaseURL == "" {
				res.BaseURL = cand
				validCount++
			}
			continue
		}
		// 1. Catalog prefix match is always accepted.
		if _, ok := catalogdata.MatchKeyPrefix(cand); ok {
			res.APIKeys = append(res.APIKeys, cand)
			validCount++
			continue
		}
		// 2. Generic recognizable API key format (e.g. sk-..., key-..., or mixed alnum secret).
		if looksLikeAPIKey(cand) {
			res.APIKeys = append(res.APIKeys, cand)
			validCount++
			continue
		}
		// Any unrecognized prose/garbage token invalidates the key-list parse.
		return PasteParseResult{}, false
	}

	if validCount == 0 {
		return PasteParseResult{}, false
	}
	if len(res.APIKeys) > 1 {
		res.Format = "key_pool"
	}
	return res, true
}

func looksLikeAPIKey(s string) bool {
	if isPlaceholderSecret(s) {
		return false
	}
	if !plausibleAPIKeyPattern.MatchString(s) {
		return false
	}
	lower := strings.ToLower(s)
	// Well-known prefixes (including generic sk- / api- / tok- / bearer tokens)
	for _, prefix := range []string{
		"sk-", "sk_", "pk-", "rk-", "key-", "api-", "pat-", "hf_", "gsk_", "xai-",
		"nvapi-", "csk-", "fw_", "aizasy", "r8_", "ak-", "ms-", "ds-",
	} {
		if strings.HasPrefix(lower, prefix) && len(s) >= len(prefix)+6 {
			return true
		}
	}
	// Zhipu / Volcengine UUID-like or dot-delimited hex keys (e.g. 32hex.16alnum)
	if strings.Contains(s, ".") {
		parts := strings.Split(s, ".")
		if len(parts) == 2 && len(parts[0]) >= 16 && len(parts[1]) >= 8 {
			return true
		}
	}
	// General high-entropy token: length >= 24 with both letters and digits.
	if len(s) >= 24 {
		hasLetter, hasDigit := false, false
		for i := 0; i < len(s); i++ {
			c := s[i]
			if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
				hasLetter = true
			} else if c >= '0' && c <= '9' {
				hasDigit = true
			}
		}
		return hasLetter && hasDigit
	}
	return false
}

func isHTTPURL(s string) bool {
	s = strings.TrimSpace(strings.TrimSuffix(s, "#"))
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func isPlaceholderSecret(s string) bool {
	ls := strings.ToLower(strings.TrimSpace(s))
	if ls == "" {
		return true
	}
	if strings.HasPrefix(ls, "$") || (strings.HasPrefix(ls, "<") && strings.HasSuffix(ls, ">")) ||
		(strings.HasPrefix(ls, "${") && strings.HasSuffix(ls, "}")) {
		return true
	}
	switch ls {
	case "your_api_key", "your-api-key", "api_key", "xxx", "changeme", "replace_me":
		return true
	}
	return false
}

func unquoteSimple(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

func stripInlineComment(s string) string {
	inSingle := false
	inDouble := false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble && i > 0 && (s[i-1] == ' ' || s[i-1] == '\t') {
				return strings.TrimSpace(s[:i])
			}
		}
	}
	return s
}

// SplitAPIKeys splits a single or comma/newline/semicolon-separated API key pool string
// into individual trimmed, deduplicated keys.
func SplitAPIKeys(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '\n' || r == '\r' || r == ';'
	})
	out := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		k := strings.TrimSpace(p)
		if k == "" {
			continue
		}
		if _, exists := seen[k]; exists {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, k)
	}
	return out
}
