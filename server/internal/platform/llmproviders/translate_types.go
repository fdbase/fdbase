package llmproviders

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"
)

// UsageMetrics carries unified 6-dimensional raw token counters extracted during
// passthrough or cross-protocol streaming/non-streaming translation.
type UsageMetrics struct {
	PromptTokens        int
	CompletionTokens    int
	CachedTokens        int
	ReasoningTokens     int
	CacheWrite5mTokens  int
	CacheWrite1hTokens  int
	Exact               bool
	PromptExcludesCache bool
	OutputBytes         int
}

// EstimatedOutputTokens estimates output tokens from streamed bytes when an upstream
// terminates before emitting terminal usage metadata.
func (u UsageMetrics) EstimatedOutputTokens() int {
	if u.OutputBytes <= 0 {
		return 0
	}
	return max(1, (u.OutputBytes+3)/4)
}

func SortedRestoreKeys(restoreMap map[string]string) []string {
	keys := make([]string, 0, len(restoreMap))
	for k := range restoreMap {
		if k != "" {
			keys = append(keys, k)
		}
	}
	// Longest key first, then lexicographical tie-break for deterministic matching.
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) > len(keys[j])
		}
		return keys[i] < keys[j]
	})
	return keys
}

// RestoreRedactedText replaces redaction placeholders (from L0 PII redact mode) back with
// original values within the same request context using deterministic longest-first single-pass matching.
func RestoreRedactedText(s string, restoreMap map[string]string) string {
	if len(restoreMap) == 0 || s == "" {
		return s
	}
	// Zero-alloc fast path: if no non-empty placeholder key exists in s, skip sorting
	// and strings.NewReplacer construction completely.
	found := false
	for k := range restoreMap {
		if k != "" && strings.Contains(s, k) {
			found = true
			break
		}
	}
	if !found {
		return s
	}
	keys := SortedRestoreKeys(restoreMap)
	if len(keys) == 0 {
		return s
	}
	if len(keys) == 1 {
		k := keys[0]
		return strings.ReplaceAll(s, k, restoreMap[k])
	}
	pairs := make([]string, 0, len(keys)*2)
	for _, k := range keys {
		pairs = append(pairs, k, restoreMap[k])
	}
	return strings.NewReplacer(pairs...).Replace(s)
}

// StreamingPIIRestorer incrementally restores L0 PII redaction placeholders across arbitrary
// stream chunk boundaries using a minimal overlap tail buffer (only holding bytes when the
// raw chunk tail is a proper prefix of a known placeholder, preserving zero-buffer streaming latency
// and never re-scanning or double-replacing already-restored secrets).
type StreamingPIIRestorer struct {
	restoreMap        map[string]string
	keys              []string
	replacer          *strings.Replacer
	firstBytes        [256]bool
	singleFirstByte   byte
	commonPrefix      string
	commonPrefixBytes []byte
	maxKeyLen         int
	pending           string
}

func NewStreamingPIIRestorer(restoreMap map[string]string) *StreamingPIIRestorer {
	if len(restoreMap) == 0 {
		return nil
	}
	keys := SortedRestoreKeys(restoreMap)
	if len(keys) == 0 {
		return nil
	}
	maxLen := len(keys[0])
	pairs := make([]string, 0, len(keys)*2)
	var firstBytes [256]bool
	var single byte
	distinctFirst := 0
	commonPrefix := keys[0]
	for idx, k := range keys {
		pairs = append(pairs, k, restoreMap[k])
		b := k[0]
		if !firstBytes[b] {
			firstBytes[b] = true
			single = b
			distinctFirst++
		}
		if idx > 0 {
			n := min(len(commonPrefix), len(k))
			i := 0
			for i < n && commonPrefix[i] == k[i] {
				i++
			}
			commonPrefix = commonPrefix[:i]
		}
	}
	if distinctFirst != 1 {
		single = 0
	}
	var cpBytes []byte
	if len(commonPrefix) >= 2 {
		cpBytes = []byte(commonPrefix)
	}
	return &StreamingPIIRestorer{
		restoreMap:        restoreMap,
		keys:              keys,
		replacer:          strings.NewReplacer(pairs...),
		firstBytes:        firstBytes,
		singleFirstByte:   single,
		commonPrefix:      commonPrefix,
		commonPrefixBytes: cpBytes,
		maxKeyLen:         maxLen,
	}
}

func (r *StreamingPIIRestorer) WriteString(chunk string) string {
	if r == nil || chunk == "" {
		return chunk
	}
	if r.pending == "" {
		if len(r.commonPrefix) >= 2 {
			if !strings.Contains(chunk, r.commonPrefix) {
				tailStart := len(chunk) - (len(r.commonPrefix) - 1)
				if tailStart < 0 {
					tailStart = 0
				}
				if strings.IndexByte(chunk[tailStart:], r.commonPrefix[0]) < 0 {
					return chunk
				}
			}
		} else if r.singleFirstByte != 0 && strings.IndexByte(chunk, r.singleFirstByte) < 0 {
			return chunk
		}
	}
	src := chunk
	if r.pending != "" {
		src = r.pending + chunk
		r.pending = ""
	}
	if r.maxKeyLen == 1 {
		return r.replacer.Replace(src)
	}

	// Single-pass scan over raw input src (never re-scanning restored replacement text):
	// keys are sorted longest-first so complete matches win deterministically, while any
	// trailing proper prefix of a key is held in r.pending for the next chunk.
	var sb strings.Builder
	grew := false
	litStart := 0
	i := 0
	n := len(src)
	for i < n {
		if !r.firstBytes[src[i]] {
			i++
			continue
		}
		rem := src[i:]
		// If rem is a proper prefix of any key, hold it in pending rather than committing a shorter match or literal.
		held := false
		if len(rem) < r.maxKeyLen {
			for _, k := range r.keys {
				if len(rem) < len(k) && strings.HasPrefix(k, rem) {
					if i > litStart {
						if !grew {
							sb.Grow(i)
							grew = true
						}
						sb.WriteString(src[litStart:i])
					}
					r.pending = rem
					held = true
					break
				}
			}
		}
		if held {
			return sb.String()
		}
		// Check for longest complete key match at position i.
		matchedKey := ""
		for _, k := range r.keys {
			if len(rem) >= len(k) && strings.HasPrefix(rem, k) {
				matchedKey = k
				break
			}
		}
		if matchedKey != "" {
			if !grew {
				sb.Grow(n + 32)
				grew = true
			}
			if i > litStart {
				sb.WriteString(src[litStart:i])
			}
			sb.WriteString(r.restoreMap[matchedKey])
			i += len(matchedKey)
			litStart = i
			continue
		}
		i++
	}
	if litStart == 0 {
		return src
	}
	if litStart < n {
		sb.WriteString(src[litStart:])
	}
	return sb.String()
}

func (r *StreamingPIIRestorer) Write(chunk []byte) []byte {
	if r == nil || len(chunk) == 0 {
		return chunk
	}
	if r.pending == "" {
		if len(r.commonPrefixBytes) >= 2 {
			if !bytes.Contains(chunk, r.commonPrefixBytes) {
				tailStart := len(chunk) - (len(r.commonPrefixBytes) - 1)
				if tailStart < 0 {
					tailStart = 0
				}
				if bytes.IndexByte(chunk[tailStart:], r.commonPrefixBytes[0]) < 0 {
					return chunk
				}
			}
		} else if r.singleFirstByte != 0 && bytes.IndexByte(chunk, r.singleFirstByte) < 0 {
			return chunk
		}
	}
	out := r.WriteString(string(chunk))
	if out == "" {
		return nil
	}
	return []byte(out)
}

// HasPending reports whether the restorer is currently buffering a partial placeholder prefix.
func (r *StreamingPIIRestorer) HasPending() bool {
	return r != nil && r.pending != ""
}

func (r *StreamingPIIRestorer) FlushString() string {
	if r == nil || r.pending == "" {
		return ""
	}
	out := r.replacer.Replace(r.pending)
	r.pending = ""
	return out
}

func (r *StreamingPIIRestorer) Flush() []byte {
	out := r.FlushString()
	if out == "" {
		return nil
	}
	return []byte(out)
}

func extractPlainTextContent(content any) string {
	switch c := content.(type) {
	case string:
		return c
	case []any:
		var sb strings.Builder
		for _, item := range c {
			pm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if t, ok := pm["text"].(string); ok && t != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(t)
			}
		}
		return sb.String()
	default:
		return ""
	}
}

func jsonIntField(m map[string]any, key string) int {
	raw, ok := m[key]
	if !ok || raw == nil {
		return 0
	}
	switch v := raw.(type) {
	case json.Number:
		if iv, err := v.Int64(); err == nil {
			return int(iv)
		}
	case float64:
		return int(v)
	case int:
		return v
	}
	return 0
}

func SplitAnthropicCacheWrite(totalCreate int, hasDetail bool, e5m, e1h int) (w5m, w1h int) {
	if hasDetail && (e5m > 0 || e1h > 0) {
		return e5m, e1h
	}
	if totalCreate > 0 {
		return totalCreate, 0
	}
	return 0, 0
}

func mapAnthropicStopReason(reason string) string {
	switch reason {
	case "end_turn", "stop_sequence":
		return "stop"
	case "tool_use":
		return "tool_calls"
	case "max_tokens":
		return "length"
	default:
		if reason == "" {
			return "stop"
		}
		return reason
	}
}

func mapOpenAIFinishReasonToAnthropic(reason string) string {
	switch reason {
	case "tool_calls":
		return "tool_use"
	case "length":
		return "max_tokens"
	default:
		return "end_turn"
	}
}

// DefaultClientMaxTokens is the default max_tokens fallback when translating OpenAI requests
// to Anthropic Messages API (which requires max_tokens).
const DefaultClientMaxTokens = 4096

// ChatToolFunctionCall describes the function name and JSON arguments of a tool call.
type ChatToolFunctionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ChatToolCall represents a structured tool invocation emitted by an LLM.
type ChatToolCall struct {
	ID       string               `json:"id"`
	Type     string               `json:"type"` // "function"
	Function ChatToolFunctionCall `json:"function"`
}

// RawOpenAIUsage captures raw usage fields emitted by OpenAI-compatible responses/chunks.
type RawOpenAIUsage struct {
	PromptTokens         int `json:"prompt_tokens"`
	CompletionTokens     int `json:"completion_tokens"`
	PromptCacheHitTokens int `json:"prompt_cache_hit_tokens"`
	PromptTokensDetails  *struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionTokensDetails *struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

// ApplyTo maps OpenAI raw usage counters onto unified UsageMetrics.
func (u *RawOpenAIUsage) ApplyTo(m *UsageMetrics) {
	if u == nil || m == nil {
		return
	}
	m.PromptTokens = u.PromptTokens
	m.CompletionTokens = u.CompletionTokens
	cached := u.PromptCacheHitTokens
	if u.PromptTokensDetails != nil && u.PromptTokensDetails.CachedTokens > cached {
		cached = u.PromptTokensDetails.CachedTokens
	}
	m.CachedTokens = cached
	if u.CompletionTokensDetails != nil {
		m.ReasoningTokens = u.CompletionTokensDetails.ReasoningTokens
	}
	m.Exact = true
}

// RawAnthropicCacheCreation captures Anthropic ephemeral cache creation token breakdown.
type RawAnthropicCacheCreation struct {
	Ephemeral5mInputTokens int `json:"ephemeral_5m_input_tokens"`
	Ephemeral1hInputTokens int `json:"ephemeral_1h_input_tokens"`
}

// RawAnthropicUsage captures raw usage fields emitted by Anthropic Messages responses/events.
type RawAnthropicUsage struct {
	InputTokens              int                        `json:"input_tokens"`
	OutputTokens             int                        `json:"output_tokens"`
	CacheCreationInputTokens int                        `json:"cache_creation_input_tokens"`
	CacheReadInputTokens     int                        `json:"cache_read_input_tokens"`
	CacheCreation            *RawAnthropicCacheCreation `json:"cache_creation"`
}

// SplitCacheWrite splits Anthropic cache creation tokens into 5m and 1h buckets.
func (u *RawAnthropicUsage) SplitCacheWrite() (w5m, w1h int) {
	if u == nil {
		return 0, 0
	}
	var e5, e1 int
	if u.CacheCreation != nil {
		e5 = u.CacheCreation.Ephemeral5mInputTokens
		e1 = u.CacheCreation.Ephemeral1hInputTokens
	}
	return SplitAnthropicCacheWrite(u.CacheCreationInputTokens, u.CacheCreation != nil, e5, e1)
}

// ApplyStartTo applies Anthropic message_start usage counters onto unified UsageMetrics.
func (u *RawAnthropicUsage) ApplyStartTo(m *UsageMetrics) {
	if u == nil || m == nil {
		return
	}
	m.PromptTokens = u.InputTokens
	m.CachedTokens = u.CacheReadInputTokens
	m.CacheWrite5mTokens, m.CacheWrite1hTokens = u.SplitCacheWrite()
	if u.OutputTokens > m.CompletionTokens {
		m.CompletionTokens = u.OutputTokens
	}
	m.PromptExcludesCache = true
}

// ApplyDeltaTo applies Anthropic message_delta usage counters onto unified UsageMetrics.
func (u *RawAnthropicUsage) ApplyDeltaTo(m *UsageMetrics) {
	if u == nil || m == nil {
		return
	}
	if u.OutputTokens > 0 {
		m.CompletionTokens = u.OutputTokens
	}
	if u.InputTokens > 0 {
		m.PromptTokens = u.InputTokens
	}
	if u.CacheReadInputTokens > 0 {
		m.CachedTokens = u.CacheReadInputTokens
	}
	if u.CacheCreationInputTokens > 0 && m.CacheWrite5mTokens == 0 && m.CacheWrite1hTokens == 0 {
		m.CacheWrite5mTokens = u.CacheCreationInputTokens
	}
}
