package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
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

func sortedRestoreKeys(restoreMap map[string]string) []string {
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
	keys := sortedRestoreKeys(restoreMap)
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

// streamingPIIRestorer incrementally restores L0 PII redaction placeholders across arbitrary
// stream chunk boundaries using a minimal overlap tail buffer (only holding bytes when the
// raw chunk tail is a proper prefix of a known placeholder, preserving zero-buffer streaming latency
// and never re-scanning or double-replacing already-restored secrets).
type streamingPIIRestorer struct {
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

func newStreamingPIIRestorer(restoreMap map[string]string) *streamingPIIRestorer {
	if len(restoreMap) == 0 {
		return nil
	}
	keys := sortedRestoreKeys(restoreMap)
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
	return &streamingPIIRestorer{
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

func (r *streamingPIIRestorer) WriteString(chunk string) string {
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

func (r *streamingPIIRestorer) Write(chunk []byte) []byte {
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

func (r *streamingPIIRestorer) FlushString() string {
	if r == nil || r.pending == "" {
		return ""
	}
	out := r.replacer.Replace(r.pending)
	r.pending = ""
	return out
}

func (r *streamingPIIRestorer) Flush() []byte {
	out := r.FlushString()
	if out == "" {
		return nil
	}
	return []byte(out)
}

// ============================================================================
// 1. OpenAI Chat Completions -> Anthropic Messages (Request + Response + SSE)
//    Fixes P0-3: PiRPCRunner / OpenAI clients targeting Anthropic/MiniMax aliases.
// ============================================================================

// TranslateOpenAIChatToAnthropic converts an OpenAI /v1/chat/completions request body into
// an Anthropic /v1/messages request body.
func TranslateOpenAIChatToAnthropic(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := decodeJSONMap(body)
	if err != nil {
		return nil, false, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat request JSON").WithCause(err)
	}
	out, stream := translateOpenAIChatToAnthropicMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	if err != nil {
		return nil, stream, err
	}
	return encoded, stream, nil
}

func translateOpenAIChatToAnthropicMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
	model := strings.TrimSpace(upstreamModel)
	if model == "" {
		if m, ok := src["model"].(string); ok {
			model = strings.TrimSpace(m)
		}
	}
	stream, _ := src["stream"].(bool)

	var systemParts []string
	anthroMsgs := make([]map[string]any, 0)

	appendMessage := func(role string, content any) {
		// Coalesce consecutive messages of the same role to satisfy Anthropic's alternating-role requirement.
		if n := len(anthroMsgs); n > 0 && anthroMsgs[n-1]["role"] == role {
			prevBlocks := normalizeAnthropicBlocks(anthroMsgs[n-1]["content"])
			newBlocks := normalizeAnthropicBlocks(content)
			anthroMsgs[n-1]["content"] = append(prevBlocks, newBlocks...)
			return
		}
		anthroMsgs = append(anthroMsgs, map[string]any{
			"role":    role,
			"content": content,
		})
	}

	if rawMsgs, ok := src["messages"].([]any); ok {
		for _, item := range rawMsgs {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(fmt.Sprint(m["role"])))
			switch role {
			case "system", "developer":
				if txt := extractPlainTextContent(m["content"]); txt != "" {
					systemParts = append(systemParts, txt)
				}
			case "user":
				content := convertOpenAIUserContentToAnthropic(m["content"])
				appendMessage("user", content)
			case "assistant":
				blocks := convertOpenAIAssistantToAnthropicBlocks(m)
				if len(blocks) == 0 {
					appendMessage("assistant", "")
				} else {
					appendMessage("assistant", blocks)
				}
			case "tool":
				toolUseID, _ := m["tool_call_id"].(string)
				trBlock := map[string]any{
					"type":        "tool_result",
					"tool_use_id": toolUseID,
					"content":     extractPlainTextContent(m["content"]),
				}
				appendMessage("user", []map[string]any{trBlock})
			}
		}
	}

	maxTokens := defaultClientMaxTokens
	if v := jsonIntField(src, "max_tokens"); v > 0 {
		maxTokens = v
	} else if v := jsonIntField(src, "max_completion_tokens"); v > 0 {
		maxTokens = v
	}

	out := map[string]any{
		"model":      model,
		"max_tokens": maxTokens,
		"messages":   anthroMsgs,
		"stream":     stream,
	}
	if len(systemParts) > 0 {
		out["system"] = strings.Join(systemParts, "\n\n")
	}
	if temp, ok := src["temperature"]; ok && temp != nil {
		out["temperature"] = temp
	}
	if topP, ok := src["top_p"]; ok && topP != nil {
		out["top_p"] = topP
	}
	if stopRaw, ok := src["stop"]; ok && stopRaw != nil {
		switch sv := stopRaw.(type) {
		case string:
			if sv != "" {
				out["stop_sequences"] = []string{sv}
			}
		case []any:
			var seqs []string
			for _, s := range sv {
				if str, ok := s.(string); ok && str != "" {
					seqs = append(seqs, str)
				}
			}
			if len(seqs) > 0 {
				out["stop_sequences"] = seqs
			}
		}
	}
	if rawTools, ok := src["tools"].([]any); ok && len(rawTools) > 0 {
		tools := make([]map[string]any, 0, len(rawTools))
		for _, rt := range rawTools {
			tm, ok := rt.(map[string]any)
			if !ok {
				continue
			}
			fn, _ := tm["function"].(map[string]any)
			if fn == nil {
				continue
			}
			name, _ := fn["name"].(string)
			if strings.TrimSpace(name) == "" {
				continue
			}
			desc, _ := fn["description"].(string)
			schema, ok := fn["parameters"].(map[string]any)
			if !ok || schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{
				"name":         name,
				"description":  desc,
				"input_schema": schema,
			})
		}
		if len(tools) > 0 {
			out["tools"] = tools
		}
	}
	if tc, ok := src["tool_choice"]; ok && tc != nil {
		if converted := convertOpenAIToolChoiceToAnthropic(tc); converted != nil {
			out["tool_choice"] = converted
		}
	}

	return out, stream
}

// TranslateAnthropicResponseToOpenAIChat converts a non-streaming Anthropic Messages JSON
// response into a standard OpenAI Chat Completions JSON response.
func TranslateAnthropicResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	var parsed struct {
		ID         string `json:"id"`
		Model      string `json:"model"`
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type     string          `json:"type"`
			Text     string          `json:"text"`
			Thinking string          `json:"thinking"`
			ID       string          `json:"id"`
			Name     string          `json:"name"`
			Input    json.RawMessage `json:"input"`
		} `json:"content"`
		Usage rawAnthropicUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, UsageMetrics{}, fmt.Errorf("gateway: decode anthropic response: %w", err)
	}

	var textBuf, thinkBuf strings.Builder
	var toolCalls []ChatToolCall
	for _, blk := range parsed.Content {
		switch blk.Type {
		case "text":
			textBuf.WriteString(blk.Text)
		case "thinking":
			thinkBuf.WriteString(blk.Thinking)
		case "tool_use":
			args := strings.TrimSpace(string(blk.Input))
			if args == "" {
				args = "{}"
			}
			toolCalls = append(toolCalls, ChatToolCall{
				ID:   blk.ID,
				Type: "function",
				Function: ChatToolFunctionCall{
					Name:      blk.Name,
					Arguments: args,
				},
			})
		}
	}

	var metrics UsageMetrics
	parsed.Usage.applyStartTo(&metrics)
	metrics.CompletionTokens = parsed.Usage.OutputTokens
	metrics.Exact = true
	metrics.OutputBytes = textBuf.Len() + thinkBuf.Len()

	respID := parsed.ID
	if respID == "" {
		respID = fmt.Sprintf("chatcmpl-%d", time.Now().UnixNano())
	}
	respModel := parsed.Model
	if respModel == "" {
		respModel = model
	}

	msgObj := map[string]any{
		"role":    "assistant",
		"content": textBuf.String(),
	}
	if thinkBuf.Len() > 0 {
		msgObj["reasoning_content"] = thinkBuf.String()
	}
	if len(toolCalls) > 0 {
		msgObj["tool_calls"] = toolCalls
	}

	totalPromptForClient := metrics.PromptTokens + metrics.CacheWrite5mTokens + metrics.CacheWrite1hTokens + metrics.CachedTokens
	openaiResp := map[string]any{
		"id":      respID,
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   respModel,
		"choices": []map[string]any{
			{
				"index":         0,
				"message":       msgObj,
				"finish_reason": mapAnthropicStopReason(parsed.StopReason),
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     totalPromptForClient,
			"completion_tokens": metrics.CompletionTokens,
			"total_tokens":      totalPromptForClient + metrics.CompletionTokens,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": metrics.CachedTokens,
			},
		},
	}

	encoded, err := json.Marshal(openaiResp)
	return encoded, metrics, err
}

type openAIStreamToolFunc struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments"`
}

type openAIStreamToolCall struct {
	Index    int                  `json:"index"`
	ID       string               `json:"id,omitempty"`
	Type     string               `json:"type,omitempty"`
	Function openAIStreamToolFunc `json:"function"`
}

type openAIStreamDelta struct {
	Role             string                 `json:"role,omitempty"`
	Content          *string                `json:"content,omitempty"`
	ReasoningContent string                 `json:"reasoning_content,omitempty"`
	ToolCalls        []openAIStreamToolCall `json:"tool_calls,omitempty"`
}

type openAIStreamChoice struct {
	Index        int               `json:"index"`
	Delta        openAIStreamDelta `json:"delta"`
	FinishReason *string           `json:"finish_reason"`
}

type openAIStreamPromptDetails struct {
	CachedTokens int `json:"cached_tokens"`
}

type openAIStreamCompletionDetails struct {
	ReasoningTokens int `json:"reasoning_tokens"`
}

type openAIStreamUsage struct {
	PromptTokens            int                            `json:"prompt_tokens"`
	CompletionTokens        int                            `json:"completion_tokens"`
	TotalTokens             int                            `json:"total_tokens"`
	PromptTokensDetails     *openAIStreamPromptDetails     `json:"prompt_tokens_details,omitempty"`
	CompletionTokensDetails *openAIStreamCompletionDetails `json:"completion_tokens_details,omitempty"`
}

type openAIStreamChunk struct {
	ID      string               `json:"id"`
	Object  string               `json:"object"`
	Created int64                `json:"created"`
	Model   string               `json:"model"`
	Choices []openAIStreamChoice `json:"choices"`
	Usage   *openAIStreamUsage   `json:"usage,omitempty"`
}

// appendJSONString appends s as a RFC 8259 / encoding/json-compatible quoted JSON string to dst
// with zero heap allocations on the fast path.
func appendJSONString(dst []byte, s string) []byte {
	const hexDigits = "0123456789abcdef"
	dst = append(dst, '"')
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '\\' && b != '"' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			switch b {
			case '\\', '"':
				dst = append(dst, '\\', b)
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hexDigits[b>>4], hexDigits[b&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\ufffd`...)
			i++
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\u202`...)
			dst = append(dst, hexDigits[r&0x0f])
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	dst = append(dst, '"')
	return dst
}

// openAISSEChunkWriter emits OpenAI chat.completion.chunk SSE frames into a single reusable
// buffer using a pre-encoded static header prefix, eliminating per-chunk json.Marshal reflection.
type openAISSEChunkWriter struct {
	w            io.Writer
	flusher      http.Flusher
	onFirstChunk func()
	firstSent    bool

	msgID   string
	model   string
	created int64

	// prefix = `data: {"id":"...","object":"chat.completion.chunk","created":...,"model":"...","choices":[`
	prefix []byte
	buf    []byte
}

func newOpenAISSEChunkWriter(w io.Writer, flusher http.Flusher, msgID, model string, created int64, onFirstChunk func()) openAISSEChunkWriter {
	cw := openAISSEChunkWriter{
		w:            w,
		flusher:      flusher,
		onFirstChunk: onFirstChunk,
		msgID:        msgID,
		model:        model,
		created:      created,
		prefix:       make([]byte, 0, 192),
		buf:          make([]byte, 0, 384),
	}
	cw.rebuildPrefix()
	return cw
}

func (cw *openAISSEChunkWriter) setIdentity(msgID, model string) {
	changed := false
	if msgID != "" && msgID != cw.msgID {
		cw.msgID = msgID
		changed = true
	}
	if model != "" && model != cw.model {
		cw.model = model
		changed = true
	}
	if changed {
		cw.rebuildPrefix()
	}
}

func (cw *openAISSEChunkWriter) rebuildPrefix() {
	b := cw.prefix[:0]
	b = append(b, `data: {"id":`...)
	b = appendJSONString(b, cw.msgID)
	b = append(b, `,"object":"chat.completion.chunk","created":`...)
	b = strconv.AppendInt(b, cw.created, 10)
	b = append(b, `,"model":`...)
	b = appendJSONString(b, cw.model)
	b = append(b, `,"choices":[`...)
	cw.prefix = b
}

func (cw *openAISSEChunkWriter) flushBuf() error {
	if !cw.firstSent {
		cw.firstSent = true
		if cw.onFirstChunk != nil {
			cw.onFirstChunk()
		}
	}
	if _, err := cw.w.Write(cw.buf); err != nil {
		return err
	}
	if cw.flusher != nil {
		cw.flusher.Flush()
	}
	return nil
}

func (cw *openAISSEChunkWriter) writeRole(includeEmptyContent bool) error {
	b := append(cw.buf[:0], cw.prefix...)
	if includeEmptyContent {
		b = append(b, `{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`+"\n\n"...)
	} else {
		b = append(b, `{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}`+"\n\n"...)
	}
	cw.buf = b
	return cw.flushBuf()
}

func appendJSONBytes(dst, s []byte) []byte {
	const hexDigits = "0123456789abcdef"
	dst = append(dst, '"')
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '\\' && b != '"' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			switch b {
			case '\\', '"':
				dst = append(dst, '\\', b)
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hexDigits[b>>4], hexDigits[b&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRune(s[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\ufffd`...)
			i++
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\u202`...)
			dst = append(dst, hexDigits[r&0x0f])
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	dst = append(dst, '"')
	return dst
}

func (cw *openAISSEChunkWriter) writeTextDeltaBytes(txt []byte) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"content":`...)
	b = appendJSONBytes(b, txt)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeTextDelta(txt string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"content":`...)
	b = appendJSONString(b, txt)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeReasoningDelta(think string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"reasoning_content":`...)
	b = appendJSONString(b, think)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeToolCallDelta(index int, id, name, args string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"tool_calls":[{"index":`...)
	b = strconv.AppendInt(b, int64(index), 10)
	if id != "" {
		b = append(b, `,"id":`...)
		b = appendJSONString(b, id)
		b = append(b, `,"type":"function"`...)
	}
	b = append(b, `,"function":{`...)
	if name != "" {
		b = append(b, `"name":`...)
		b = appendJSONString(b, name)
		b = append(b, `,"arguments":`...)
	} else {
		b = append(b, `"arguments":`...)
	}
	b = appendJSONString(b, args)
	b = append(b, `}}]},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeFinish(reason string, inlineUsage *openAIStreamUsage) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{},"finish_reason":`...)
	b = appendJSONString(b, reason)
	b = append(b, `}]`...)
	if inlineUsage != nil {
		b = appendOpenAIUsageFields(b, inlineUsage)
	}
	b = append(b, "}\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeUsageChunk(u *openAIStreamUsage) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, ']')
	b = appendOpenAIUsageFields(b, u)
	b = append(b, "}\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func appendOpenAIUsageFields(b []byte, u *openAIStreamUsage) []byte {
	b = append(b, `,"usage":{"prompt_tokens":`...)
	b = strconv.AppendInt(b, int64(u.PromptTokens), 10)
	b = append(b, `,"completion_tokens":`...)
	b = strconv.AppendInt(b, int64(u.CompletionTokens), 10)
	b = append(b, `,"total_tokens":`...)
	b = strconv.AppendInt(b, int64(u.TotalTokens), 10)
	if u.PromptTokensDetails != nil {
		b = append(b, `,"prompt_tokens_details":{"cached_tokens":`...)
		b = strconv.AppendInt(b, int64(u.PromptTokensDetails.CachedTokens), 10)
		b = append(b, '}')
	}
	if u.CompletionTokensDetails != nil {
		b = append(b, `,"completion_tokens_details":{"reasoning_tokens":`...)
		b = strconv.AppendInt(b, int64(u.CompletionTokensDetails.ReasoningTokens), 10)
		b = append(b, '}')
	}
	b = append(b, '}')
	return b
}

var (
	anthroEvBlockDelta = []byte("content_block_delta")
)

// extractAnthropicTextDeltaFast strictly walks top-level JSON fields of an Anthropic
// content_block_delta text_delta frame with zero allocations. Any unknown keys, nesting
// spoofing, backslash escapes, or control chars return (nil, false) to fall back to json.Unmarshal.
func extractAnthropicTextDeltaFast(raw []byte) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i++
	var (
		hasType  bool
		hasDelta bool
		txtBytes []byte
		firstTop = true
	)
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			return txtBytes, hasType && hasDelta && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, false
			}
			i = skipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return nil, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "type":
			val, nextIdx, ok := scanJSONSimpleKey(raw, i)
			if !ok || string(val) != "content_block_delta" {
				return nil, false
			}
			hasType = true
			i = nextIdx
		case "index":
			if i < len(raw) && raw[i] == '-' {
				i++
			}
			start := i
			for i < len(raw) && raw[i] >= '0' && raw[i] <= '9' {
				i++
			}
			if i == start {
				return nil, false
			}
		case "delta":
			if hasDelta || i >= len(raw) || raw[i] != '{' {
				return nil, false
			}
			i++
			var (
				dIsText   bool
				dHasText  bool
				firstDKey = true
			)
			for {
				i = skipJSONWS(raw, i)
				if i >= len(raw) {
					return nil, false
				}
				if raw[i] == '}' {
					i++
					break
				}
				if !firstDKey {
					if raw[i] != ',' {
						return nil, false
					}
					i = skipJSONWS(raw, i+1)
				}
				firstDKey = false
				dKey, dNext, ok := scanJSONSimpleKey(raw, i)
				if !ok {
					return nil, false
				}
				i = skipJSONWS(raw, dNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, false
				}
				i = skipJSONWS(raw, i+1)
				switch string(dKey) {
				case "type":
					dVal, vNext, ok := scanJSONSimpleKey(raw, i)
					if !ok || string(dVal) != "text_delta" {
						return nil, false
					}
					dIsText = true
					i = vNext
				case "text":
					if dHasText {
						return nil, false
					}
					dVal, vNext, ok := scanJSONSimpleKey(raw, i)
					if !ok {
						return nil, false
					}
					txtBytes = dVal
					dHasText = true
					i = vNext
				default:
					return nil, false
				}
			}
			if !dIsText || !dHasText {
				return nil, false
			}
			hasDelta = true
		default:
			return nil, false
		}
	}
}

// StreamAnthropicToOpenAIChat translates an Anthropic SSE stream frame-by-frame into an
// OpenAI Chat Completions SSE stream with zero whole-response buffering and cross-chunk PII restoration.
func StreamAnthropicToOpenAIChat(
	r io.Reader,
	w io.Writer,
	flusher http.Flusher,
	model string,
	restoreMap map[string]string,
	onFirstChunk func(),
) (UsageMetrics, error) {
	now := time.Now()
	var (
		metrics        UsageMetrics
		msgID          = "chatcmpl-" + strconv.FormatInt(now.UnixNano(), 10)
		sawStart       bool
		sawDelta       bool
		finishReason   string
		toolIndexByBlk = make(map[int]int)
		toolRestorers  = make(map[int]*streamingPIIRestorer)
		nextToolIdx    int
		textRestorer   = newStreamingPIIRestorer(restoreMap)
		thinkRestorer  = newStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = jsonEscapedRestoreMap(restoreMap)
		cw             = newOpenAISSEChunkWriter(w, flusher, msgID, model, now.Unix(), onFirstChunk)
	)
	metrics.PromptExcludesCache = true

	emitText := func(txt string) error {
		if textRestorer != nil {
			txt = textRestorer.WriteString(txt)
		}
		if txt == "" {
			return nil
		}
		metrics.OutputBytes += len(txt)
		return cw.writeTextDelta(txt)
	}

	type anthropicSSEEvent struct {
		Type    string `json:"type"`
		Index   int    `json:"index"`
		Message *struct {
			ID    string             `json:"id"`
			Model string             `json:"model"`
			Usage *rawAnthropicUsage `json:"usage"`
		} `json:"message"`
		ContentBlock *struct {
			Type  string          `json:"type"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		} `json:"content_block"`
		Delta *struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			Thinking    string `json:"thinking"`
			PartialJSON string `json:"partial_json"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Usage *rawAnthropicUsage `json:"usage"`
		Error *struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}

	err := scanSSEEventBytes(nil, r, func(currentEvent, data []byte) (bool, error) {
		// Ultra-fast zero-reflection, zero-allocation path strictly for valid top-level
		// content_block_delta text_delta frames; unknown/nested keys or escapes fall back to json.Unmarshal.
		if len(currentEvent) == 0 || bytes.Equal(currentEvent, anthroEvBlockDelta) {
			if txtBytes, ok := extractAnthropicTextDeltaFast(data); ok {
				if len(txtBytes) == 0 {
					return false, nil
				}
				if textRestorer == nil {
					metrics.OutputBytes += len(txtBytes)
					return false, cw.writeTextDeltaBytes(txtBytes)
				}
				return false, emitText(string(txtBytes))
			}
		}

		var ev anthropicSSEEvent
		if err := json.Unmarshal(data, &ev); err != nil {
			return false, nil
		}
		evType := ev.Type
		if evType == "" {
			evType = string(currentEvent)
		}

		switch evType {
		case "message_start":
			if ev.Message != nil {
				cw.setIdentity(ev.Message.ID, ev.Message.Model)
				if ev.Message.Usage != nil {
					ev.Message.Usage.applyStartTo(&metrics)
					sawStart = true
				}
			}
			if err := cw.writeRole(false); err != nil {
				return false, err
			}

		case "content_block_start":
			if ev.ContentBlock != nil && ev.ContentBlock.Type == "tool_use" {
				tIdx := nextToolIdx
				nextToolIdx++
				toolIndexByBlk[ev.Index] = tIdx
				initArgs := ""
				trimmedInput := strings.TrimSpace(string(ev.ContentBlock.Input))
				if trimmedInput != "" && trimmedInput != "{}" {
					if len(restoreMap) > 0 {
						initArgs = string(restoreRedactedJSON([]byte(trimmedInput), restoreMap))
					} else {
						initArgs = trimmedInput
					}
				}
				if err := cw.writeToolCallDelta(tIdx, ev.ContentBlock.ID, ev.ContentBlock.Name, initArgs); err != nil {
					return false, err
				}
			}

		case "content_block_stop":
			if tIdx, ok := toolIndexByBlk[ev.Index]; ok {
				if tr := toolRestorers[tIdx]; tr != nil {
					if tail := tr.FlushString(); tail != "" {
						metrics.OutputBytes += len(tail)
						if err := cw.writeToolCallDelta(tIdx, "", "", tail); err != nil {
							return false, err
						}
					}
				}
			}

		case "content_block_delta":
			if ev.Delta == nil {
				return false, nil
			}
			switch ev.Delta.Type {
			case "text_delta":
				if ev.Delta.Text == "" {
					return false, nil
				}
				if err := emitText(ev.Delta.Text); err != nil {
					return false, err
				}
			case "thinking_delta":
				think := ev.Delta.Thinking
				if thinkRestorer != nil {
					think = thinkRestorer.WriteString(think)
				}
				if think == "" {
					return false, nil
				}
				metrics.OutputBytes += len(think)
				if err := cw.writeReasoningDelta(think); err != nil {
					return false, err
				}
			case "input_json_delta":
				pj := ev.Delta.PartialJSON
				if pj == "" {
					return false, nil
				}
				tIdx := toolIndexByBlk[ev.Index]
				if len(jsonRestoreMap) > 0 {
					tr := toolRestorers[tIdx]
					if tr == nil {
						tr = newStreamingPIIRestorer(jsonRestoreMap)
						toolRestorers[tIdx] = tr
					}
					pj = tr.WriteString(pj)
					if pj == "" {
						return false, nil
					}
				}
				metrics.OutputBytes += len(pj)
				if err := cw.writeToolCallDelta(tIdx, "", "", pj); err != nil {
					return false, err
				}
			}

		case "message_delta":
			if ev.Delta != nil && ev.Delta.StopReason != "" {
				finishReason = mapAnthropicStopReason(ev.Delta.StopReason)
			}
			if ev.Usage != nil {
				ev.Usage.applyDeltaTo(&metrics)
				sawDelta = true
			}

		case "error":
			msg := "upstream anthropic stream error"
			if ev.Error != nil && strings.TrimSpace(ev.Error.Message) != "" {
				msg = strings.TrimSpace(ev.Error.Message)
			}
			return false, errors.New(msg)
		}
		return false, nil
	})
	if err != nil {
		return metrics, err
	}

	// Flush any held PII placeholder tails before terminating the stream.
	if thinkRestorer != nil {
		if tail := thinkRestorer.FlushString(); tail != "" {
			metrics.OutputBytes += len(tail)
			_ = cw.writeReasoningDelta(tail)
		}
	}
	if textRestorer != nil {
		if tail := textRestorer.FlushString(); tail != "" {
			metrics.OutputBytes += len(tail)
			_ = cw.writeTextDelta(tail)
		}
	}
	if len(toolRestorers) > 0 {
		tIdxs := make([]int, 0, len(toolRestorers))
		for tIdx := range toolRestorers {
			tIdxs = append(tIdxs, tIdx)
		}
		sort.Ints(tIdxs)
		for _, tIdx := range tIdxs {
			if tail := toolRestorers[tIdx].FlushString(); tail != "" {
				metrics.OutputBytes += len(tail)
				_ = cw.writeToolCallDelta(tIdx, "", "", tail)
			}
		}
	}

	metrics.Exact = sawStart && sawDelta
	if finishReason == "" {
		finishReason = "stop"
	}

	totalPromptForClient := metrics.PromptTokens + metrics.CacheWrite5mTokens + metrics.CacheWrite1hTokens + metrics.CachedTokens
	_ = cw.writeFinish(finishReason, &openAIStreamUsage{
		PromptTokens:     totalPromptForClient,
		CompletionTokens: metrics.CompletionTokens,
		TotalTokens:      totalPromptForClient + metrics.CompletionTokens,
		PromptTokensDetails: &openAIStreamPromptDetails{
			CachedTokens: metrics.CachedTokens,
		},
	})
	_, _ = io.WriteString(w, "data: [DONE]\n\n")
	if flusher != nil {
		flusher.Flush()
	}
	return metrics, nil
}

// ============================================================================
// 2. Anthropic Messages -> OpenAI Chat Completions (Reverse Translation)
// ============================================================================

// TranslateAnthropicToOpenAIChat converts an Anthropic /v1/messages request into an
// OpenAI /v1/chat/completions request body.
func TranslateAnthropicToOpenAIChat(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := decodeJSONMap(body)
	if err != nil {
		return nil, false, NewGatewayError(ErrCodeInvalidAPI, "invalid Anthropic request JSON").WithCause(err)
	}
	out, stream := translateAnthropicToOpenAIChatMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func translateAnthropicToOpenAIChatMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
	model := strings.TrimSpace(upstreamModel)
	if model == "" {
		if m, ok := src["model"].(string); ok {
			model = strings.TrimSpace(m)
		}
	}
	stream, _ := src["stream"].(bool)

	messages := make([]map[string]any, 0)
	if sys := extractPlainTextContent(src["system"]); sys != "" {
		messages = append(messages, map[string]any{
			"role":    "system",
			"content": sys,
		})
	}

	if rawMsgs, ok := src["messages"].([]any); ok {
		for _, item := range rawMsgs {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(fmt.Sprint(m["role"])))
			switch c := m["content"].(type) {
			case string:
				messages = append(messages, map[string]any{"role": role, "content": c})
			case []any:
				var textParts []string
				var thinkParts []string
				var toolCalls []ChatToolCall
				var toolResults []map[string]any
				for _, blkRaw := range c {
					blk, ok := blkRaw.(map[string]any)
					if !ok {
						continue
					}
					switch fmt.Sprint(blk["type"]) {
					case "text":
						if t, ok := blk["text"].(string); ok {
							textParts = append(textParts, t)
						}
					case "thinking":
						if t, ok := blk["thinking"].(string); ok {
							thinkParts = append(thinkParts, t)
						}
					case "tool_use":
						argsBytes, _ := json.Marshal(blk["input"])
						if len(argsBytes) == 0 || string(argsBytes) == "null" {
							argsBytes = []byte("{}")
						}
						toolCalls = append(toolCalls, ChatToolCall{
							ID:   fmt.Sprint(blk["id"]),
							Type: "function",
							Function: ChatToolFunctionCall{
								Name:      fmt.Sprint(blk["name"]),
								Arguments: string(argsBytes),
							},
						})
					case "tool_result":
						toolResults = append(toolResults, map[string]any{
							"role":         "tool",
							"tool_call_id": fmt.Sprint(blk["tool_use_id"]),
							"content":      extractPlainTextContent(blk["content"]),
						})
					}
				}
				if len(toolResults) > 0 {
					messages = append(messages, toolResults...)
				}
				if len(textParts) > 0 || len(toolCalls) > 0 || len(thinkParts) > 0 {
					entry := map[string]any{
						"role":    role,
						"content": strings.Join(textParts, "\n"),
					}
					if len(thinkParts) > 0 {
						entry["reasoning_content"] = strings.Join(thinkParts, "\n")
					}
					if len(toolCalls) > 0 {
						entry["tool_calls"] = toolCalls
					}
					messages = append(messages, entry)
				}
			}
		}
	}

	out := map[string]any{
		"model":    model,
		"messages": messages,
		"stream":   stream,
	}
	if stream {
		out["stream_options"] = map[string]any{"include_usage": true}
	}
	if mt := jsonIntField(src, "max_tokens"); mt > 0 {
		out["max_tokens"] = mt
	}
	if temp, ok := src["temperature"]; ok && temp != nil {
		out["temperature"] = temp
	}
	if topP, ok := src["top_p"]; ok && topP != nil {
		out["top_p"] = topP
	}
	if stops, ok := src["stop_sequences"]; ok && stops != nil {
		out["stop"] = stops
	}
	if rawTools, ok := src["tools"].([]any); ok && len(rawTools) > 0 {
		tools := make([]map[string]any, 0, len(rawTools))
		for _, rt := range rawTools {
			tm, ok := rt.(map[string]any)
			if !ok {
				continue
			}
			name, _ := tm["name"].(string)
			if strings.TrimSpace(name) == "" {
				continue
			}
			schema := tm["input_schema"]
			if schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        name,
					"description": tm["description"],
					"parameters":  schema,
				},
			})
		}
		if len(tools) > 0 {
			out["tools"] = tools
		}
	}

	return out, stream
}

// TranslateOpenAIChatResponseToAnthropic converts a non-streaming OpenAI Chat Completions JSON
// response into an Anthropic Messages JSON response.
func TranslateOpenAIChatResponseToAnthropic(body []byte, model string) ([]byte, UsageMetrics, error) {
	var parsed struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content          string         `json:"content"`
				ReasoningContent string         `json:"reasoning_content"`
				ToolCalls        []ChatToolCall `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage *rawOpenAIUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, UsageMetrics{}, fmt.Errorf("gateway: decode openai response: %w", err)
	}

	blocks := make([]map[string]any, 0)
	stopReason := "end_turn"
	var outBytes int
	if len(parsed.Choices) > 0 {
		ch := parsed.Choices[0]
		stopReason = mapOpenAIFinishReasonToAnthropic(ch.FinishReason)
		if ch.Message.ReasoningContent != "" {
			blocks = append(blocks, map[string]any{"type": "thinking", "thinking": ch.Message.ReasoningContent})
			outBytes += len(ch.Message.ReasoningContent)
		}
		if ch.Message.Content != "" {
			blocks = append(blocks, map[string]any{"type": "text", "text": ch.Message.Content})
			outBytes += len(ch.Message.Content)
		}
		for _, tc := range ch.Message.ToolCalls {
			var inputObj any = map[string]any{}
			if strings.TrimSpace(tc.Function.Arguments) != "" {
				var p any
				if json.Unmarshal([]byte(tc.Function.Arguments), &p) == nil {
					inputObj = p
				}
			}
			blocks = append(blocks, map[string]any{
				"type":  "tool_use",
				"id":    tc.ID,
				"name":  tc.Function.Name,
				"input": inputObj,
			})
		}
	}

	var metrics UsageMetrics
	metrics.OutputBytes = outBytes
	parsed.Usage.applyTo(&metrics)

	respID := parsed.ID
	if respID == "" {
		respID = fmt.Sprintf("msg_%d", time.Now().UnixNano())
	}
	respModel := parsed.Model
	if respModel == "" {
		respModel = model
	}

	anthroResp := map[string]any{
		"id":            respID,
		"type":          "message",
		"role":          "assistant",
		"model":         respModel,
		"content":       blocks,
		"stop_reason":   stopReason,
		"stop_sequence": nil,
		"usage": map[string]any{
			"input_tokens":            max(0, metrics.PromptTokens-metrics.CachedTokens),
			"cache_read_input_tokens": metrics.CachedTokens,
			"output_tokens":           metrics.CompletionTokens,
		},
	}
	encoded, err := json.Marshal(anthroResp)
	return encoded, metrics, err
}

// extractOpenAIChatTextDeltaFast strictly walks a simple single-choice OpenAI
// chat.completion.chunk frame containing only a plain text delta (no usage, no non-null
// finish_reason, no reasoning/tool_calls, no backslash escapes) with zero allocations.
func extractOpenAIChatTextDeltaFast(raw []byte) (id, model, txt []byte, ok bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, nil, nil, false
	}
	i++
	var (
		hasChoices bool
		hasContent bool
		firstTop   = true
	)
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, nil, nil, false
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			return id, model, txt, hasChoices && hasContent && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, nil, nil, false
			}
			i = skipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, keyOK := scanJSONSimpleKey(raw, i)
		if !keyOK {
			return nil, nil, nil, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, nil, nil, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "id":
			val, vNext, vOK := scanJSONSimpleKey(raw, i)
			if !vOK {
				return nil, nil, nil, false
			}
			id = val
			i = vNext
		case "model":
			val, vNext, vOK := scanJSONSimpleKey(raw, i)
			if !vOK {
				return nil, nil, nil, false
			}
			model = val
			i = vNext
		case "object", "created", "system_fingerprint", "service_tier":
			vNext, vOK := skipJSONValue(raw, i)
			if !vOK {
				return nil, nil, nil, false
			}
			i = vNext
		case "usage":
			if i+4 <= len(raw) && string(raw[i:i+4]) == "null" {
				i += 4
			} else {
				return nil, nil, nil, false
			}
		case "choices":
			if hasChoices || i >= len(raw) || raw[i] != '[' {
				return nil, nil, nil, false
			}
			i = skipJSONWS(raw, i+1)
			if i >= len(raw) || raw[i] != '{' {
				return nil, nil, nil, false
			}
			i++
			firstCh := true
			for {
				i = skipJSONWS(raw, i)
				if i >= len(raw) {
					return nil, nil, nil, false
				}
				if raw[i] == '}' {
					i++
					break
				}
				if !firstCh {
					if raw[i] != ',' {
						return nil, nil, nil, false
					}
					i = skipJSONWS(raw, i+1)
				}
				firstCh = false
				cKey, cNext, cOK := scanJSONSimpleKey(raw, i)
				if !cOK {
					return nil, nil, nil, false
				}
				i = skipJSONWS(raw, cNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, nil, nil, false
				}
				i = skipJSONWS(raw, i+1)
				switch string(cKey) {
				case "index", "logprobs":
					vNext, vOK := skipJSONValue(raw, i)
					if !vOK {
						return nil, nil, nil, false
					}
					i = vNext
				case "finish_reason":
					if i+4 <= len(raw) && string(raw[i:i+4]) == "null" {
						i += 4
					} else if i+2 <= len(raw) && raw[i] == '"' && raw[i+1] == '"' {
						i += 2
					} else {
						return nil, nil, nil, false
					}
				case "delta":
					if i >= len(raw) || raw[i] != '{' {
						return nil, nil, nil, false
					}
					i++
					firstD := true
					for {
						i = skipJSONWS(raw, i)
						if i >= len(raw) {
							return nil, nil, nil, false
						}
						if raw[i] == '}' {
							i++
							break
						}
						if !firstD {
							if raw[i] != ',' {
								return nil, nil, nil, false
							}
							i = skipJSONWS(raw, i+1)
						}
						firstD = false
						dKey, dNext, dOK := scanJSONSimpleKey(raw, i)
						if !dOK {
							return nil, nil, nil, false
						}
						i = skipJSONWS(raw, dNext)
						if i >= len(raw) || raw[i] != ':' {
							return nil, nil, nil, false
						}
						i = skipJSONWS(raw, i+1)
						switch string(dKey) {
						case "content":
							if hasContent {
								return nil, nil, nil, false
							}
							val, vNext, vOK := scanJSONSimpleKey(raw, i)
							if !vOK {
								return nil, nil, nil, false
							}
							txt = val
							hasContent = true
							i = vNext
						case "role":
							vNext, vOK := skipJSONValue(raw, i)
							if !vOK {
								return nil, nil, nil, false
							}
							i = vNext
						default:
							return nil, nil, nil, false
						}
					}
				default:
					return nil, nil, nil, false
				}
			}
			i = skipJSONWS(raw, i)
			if i >= len(raw) || raw[i] != ']' {
				return nil, nil, nil, false
			}
			i++
			hasChoices = true
		default:
			return nil, nil, nil, false
		}
	}
}

// StreamOpenAIChatToAnthropic translates an OpenAI SSE stream frame-by-frame into Anthropic Messages SSE
// with cross-chunk PII restoration and zero per-chunk map/fmt allocations.
func StreamOpenAIChatToAnthropic(
	r io.Reader,
	w io.Writer,
	flusher http.Flusher,
	model string,
	restoreMap map[string]string,
	onFirstChunk func(),
) (UsageMetrics, error) {
	var (
		metrics        UsageMetrics
		msgID          = "msg_" + strconv.FormatInt(time.Now().UnixNano(), 10)
		respModel      = model
		started        bool
		thinkOpen      bool
		thinkIdx       = 0
		textOpen       bool
		textIdx        = 0
		nextIdx        = 0
		finishReason   = "end_turn"
		toolIdxMap     map[int]int
		toolOrder      []int
		toolRestorers  map[int]*streamingPIIRestorer
		textRestorer   = newStreamingPIIRestorer(restoreMap)
		thinkRestorer  = newStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = jsonEscapedRestoreMap(restoreMap)
		writeBuf       = make([]byte, 0, 384)
	)

	writeRaw := func(buf []byte) error {
		if !started {
			started = true
			if onFirstChunk != nil {
				onFirstChunk()
			}
		}
		if _, err := w.Write(buf); err != nil {
			return err
		}
		if flusher != nil {
			flusher.Flush()
		}
		return nil
	}

	writeEvent := func(event string, payload map[string]any) error {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		buf := append(writeBuf[:0], "event: "...)
		buf = append(buf, event...)
		buf = append(buf, "\ndata: "...)
		buf = append(buf, b...)
		buf = append(buf, "\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeThinkingDelta := func(idx int, think string) error {
		buf := append(writeBuf[:0], "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"delta":{"type":"thinking_delta","thinking":`...)
		buf = appendJSONString(buf, think)
		buf = append(buf, "}}\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeTextDelta := func(idx int, txt string) error {
		buf := append(writeBuf[:0], "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"delta":{"type":"text_delta","text":`...)
		buf = appendJSONString(buf, txt)
		buf = append(buf, "}}\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeTextDeltaBytes := func(idx int, txt []byte) error {
		buf := append(writeBuf[:0], "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"delta":{"type":"text_delta","text":`...)
		buf = appendJSONBytes(buf, txt)
		buf = append(buf, "}}\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeInputJSONDelta := func(idx int, partial string) error {
		buf := append(writeBuf[:0], "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"delta":{"type":"input_json_delta","partial_json":`...)
		buf = appendJSONString(buf, partial)
		buf = append(buf, "}}\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeBlockStop := func(idx int) error {
		buf := append(writeBuf[:0], "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, "}\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	writeTextBlockStart := func(idx int) error {
		buf := append(writeBuf[:0], "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"content_block":{"type":"text","text":""}}`+"\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	ensureMessageStart := func() error {
		if started {
			return nil
		}
		buf := append(writeBuf[:0], "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":"...)
		buf = appendJSONString(buf, msgID)
		buf = append(buf, `,"type":"message","role":"assistant","model":`...)
		buf = appendJSONString(buf, respModel)
		buf = append(buf, `,"content":[],"usage":{"input_tokens":`...)
		buf = strconv.AppendInt(buf, int64(metrics.PromptTokens), 10)
		buf = append(buf, `,"output_tokens":0}}}`+"\n\n"...)
		writeBuf = buf
		return writeRaw(buf)
	}

	flushThinkTail := func() error {
		if thinkRestorer == nil {
			return nil
		}
		tail := thinkRestorer.FlushString()
		if tail == "" {
			return nil
		}
		if err := ensureMessageStart(); err != nil {
			return err
		}
		if !thinkOpen {
			thinkIdx = nextIdx
			nextIdx++
			thinkOpen = true
			if err := writeEvent("content_block_start", map[string]any{
				"type":          "content_block_start",
				"index":         thinkIdx,
				"content_block": map[string]any{"type": "thinking", "thinking": ""},
			}); err != nil {
				return err
			}
		}
		metrics.OutputBytes += len(tail)
		return writeThinkingDelta(thinkIdx, tail)
	}

	flushTextTail := func() error {
		if textRestorer == nil {
			return nil
		}
		tail := textRestorer.FlushString()
		if tail == "" {
			return nil
		}
		if err := ensureMessageStart(); err != nil {
			return err
		}
		if !textOpen {
			textIdx = nextIdx
			nextIdx++
			textOpen = true
			if err := writeTextBlockStart(textIdx); err != nil {
				return err
			}
		}
		metrics.OutputBytes += len(tail)
		return writeTextDelta(textIdx, tail)
	}

	err := scanSSEEventBytes(nil, r, func(_, data []byte) (bool, error) {
		// Zero-alloc hot path for plain single-choice text delta chunks.
		if fID, fModel, fTxt, ok := extractOpenAIChatTextDeltaFast(data); ok {
			if len(fID) > 0 && !started {
				msgID = string(fID)
			}
			if len(fModel) > 0 && !started {
				respModel = string(fModel)
			}
			if len(fTxt) == 0 {
				return false, nil
			}
			if err := flushThinkTail(); err != nil {
				return false, err
			}
			if thinkOpen {
				_ = writeBlockStop(thinkIdx)
				thinkOpen = false
			}
			if textRestorer != nil {
				fTxt = textRestorer.Write(fTxt)
			}
			if len(fTxt) == 0 {
				return false, nil
			}
			if err := ensureMessageStart(); err != nil {
				return false, err
			}
			if !textOpen {
				textIdx = nextIdx
				nextIdx++
				textOpen = true
				if err := writeTextBlockStart(textIdx); err != nil {
					return false, err
				}
			}
			metrics.OutputBytes += len(fTxt)
			return false, writeTextDeltaBytes(textIdx, fTxt)
		}

		var chunk struct {
			ID      string `json:"id"`
			Model   string `json:"model"`
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *rawOpenAIUsage `json:"usage"`
		}
		if err := json.Unmarshal(data, &chunk); err != nil {
			return false, nil
		}
		if chunk.ID != "" {
			msgID = chunk.ID
		}
		if chunk.Model != "" {
			respModel = chunk.Model
		}
		chunk.Usage.applyTo(&metrics)

		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				finishReason = mapOpenAIFinishReasonToAnthropic(ch.FinishReason)
			}
			thinkDelta := ch.Delta.ReasoningContent
			if thinkDelta == "" {
				thinkDelta = ch.Delta.Reasoning
			}
			if thinkDelta != "" {
				if thinkRestorer != nil {
					thinkDelta = thinkRestorer.WriteString(thinkDelta)
				}
				if thinkDelta != "" {
					if err := ensureMessageStart(); err != nil {
						return false, err
					}
					if textOpen {
						if err := flushTextTail(); err != nil {
							return false, err
						}
						_ = writeBlockStop(textIdx)
						textOpen = false
					}
					if !thinkOpen {
						thinkIdx = nextIdx
						nextIdx++
						thinkOpen = true
						if err := writeEvent("content_block_start", map[string]any{
							"type":          "content_block_start",
							"index":         thinkIdx,
							"content_block": map[string]any{"type": "thinking", "thinking": ""},
						}); err != nil {
							return false, err
						}
					}
					metrics.OutputBytes += len(thinkDelta)
					if err := writeThinkingDelta(thinkIdx, thinkDelta); err != nil {
						return false, err
					}
				}
			}
			if ch.Delta.Content != "" {
				if err := flushThinkTail(); err != nil {
					return false, err
				}
				if thinkOpen {
					_ = writeBlockStop(thinkIdx)
					thinkOpen = false
				}
				txt := ch.Delta.Content
				if textRestorer != nil {
					txt = textRestorer.WriteString(txt)
				}
				if txt != "" {
					if err := ensureMessageStart(); err != nil {
						return false, err
					}
					if !textOpen {
						textIdx = nextIdx
						nextIdx++
						textOpen = true
						if err := writeTextBlockStart(textIdx); err != nil {
							return false, err
						}
					}
					metrics.OutputBytes += len(txt)
					if err := writeTextDelta(textIdx, txt); err != nil {
						return false, err
					}
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				if toolIdxMap == nil {
					toolIdxMap = make(map[int]int, 2)
					toolRestorers = make(map[int]*streamingPIIRestorer, 2)
				}
				if err := flushThinkTail(); err != nil {
					return false, err
				}
				if thinkOpen {
					_ = writeBlockStop(thinkIdx)
					thinkOpen = false
				}
				if err := flushTextTail(); err != nil {
					return false, err
				}
				if err := ensureMessageStart(); err != nil {
					return false, err
				}
				blkIdx, exists := toolIdxMap[tc.Index]
				if !exists {
					if textOpen {
						_ = writeEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": textIdx})
						textOpen = false
					}
					blkIdx = nextIdx
					nextIdx++
					toolIdxMap[tc.Index] = blkIdx
					toolOrder = append(toolOrder, blkIdx)
					id := tc.ID
					if id == "" {
						id = "toolu_" + strconv.Itoa(blkIdx)
					}
					if err := writeEvent("content_block_start", map[string]any{
						"type":  "content_block_start",
						"index": blkIdx,
						"content_block": map[string]any{
							"type":  "tool_use",
							"id":    id,
							"name":  tc.Function.Name,
							"input": map[string]any{},
						},
					}); err != nil {
						return false, err
					}
				}
				if tc.Function.Arguments != "" {
					args := tc.Function.Arguments
					if len(jsonRestoreMap) > 0 {
						tr := toolRestorers[blkIdx]
						if tr == nil {
							tr = newStreamingPIIRestorer(jsonRestoreMap)
							toolRestorers[blkIdx] = tr
						}
						args = tr.WriteString(args)
					}
					if args != "" {
						metrics.OutputBytes += len(args)
						if err := writeInputJSONDelta(blkIdx, args); err != nil {
							return false, err
						}
					}
				}
			}
		}
		return false, nil
	})
	if err != nil {
		return metrics, err
	}

	_ = flushThinkTail()
	_ = flushTextTail()
	_ = ensureMessageStart()
	if thinkOpen {
		_ = writeEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": thinkIdx})
	}
	if textOpen {
		_ = writeEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": textIdx})
	}
	sort.Ints(toolOrder)
	for _, blkIdx := range toolOrder {
		if tr := toolRestorers[blkIdx]; tr != nil {
			if tail := tr.FlushString(); tail != "" {
				metrics.OutputBytes += len(tail)
				_ = writeInputJSONDelta(blkIdx, tail)
			}
		}
		_ = writeEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": blkIdx})
	}
	_ = writeEvent("message_delta", map[string]any{
		"type":  "message_delta",
		"delta": map[string]any{"stop_reason": finishReason},
		"usage": map[string]any{"output_tokens": metrics.CompletionTokens},
	})
	_ = writeEvent("message_stop", map[string]any{"type": "message_stop"})
	return metrics, nil
}

// ============================================================================
// 3. OpenAI Chat Completions -> OpenAI Responses & Gemini Native Translation
// ============================================================================

// TranslateOpenAIChatToResponses converts an OpenAI Chat Completions payload into an
// OpenAI /v1/responses request payload.
func TranslateOpenAIChatToResponses(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := decodeJSONMap(body)
	if err != nil {
		return nil, false, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(err)
	}
	out, stream := translateOpenAIChatToResponsesMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func translateOpenAIChatToResponsesMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
	model := strings.TrimSpace(upstreamModel)
	if model == "" {
		if m, ok := src["model"].(string); ok {
			model = strings.TrimSpace(m)
		}
	}
	stream, _ := src["stream"].(bool)

	var instructions []string
	input := make([]map[string]any, 0)
	if rawMsgs, ok := src["messages"].([]any); ok {
		for _, item := range rawMsgs {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(fmt.Sprint(m["role"])))
			txt := extractPlainTextContent(m["content"])
			switch role {
			case "system", "developer":
				if txt != "" {
					instructions = append(instructions, txt)
				}
			case "user":
				input = append(input, map[string]any{"role": role, "content": txt})
			case "assistant":
				if txt != "" {
					input = append(input, map[string]any{"role": "assistant", "content": txt})
				}
				if rawTCs, ok := m["tool_calls"].([]any); ok && len(rawTCs) > 0 {
					for tcIdx, tcRaw := range rawTCs {
						tc, ok := tcRaw.(map[string]any)
						if !ok {
							continue
						}
						callID, _ := tc["id"].(string)
						if strings.TrimSpace(callID) == "" {
							callID = "call_" + strconv.Itoa(tcIdx+1)
						}
						fn, _ := tc["function"].(map[string]any)
						name, _ := fn["name"].(string)
						args, _ := fn["arguments"].(string)
						if strings.TrimSpace(args) == "" {
							args = "{}"
						}
						input = append(input, map[string]any{
							"type":      "function_call",
							"call_id":   callID,
							"name":      name,
							"arguments": args,
						})
					}
				} else if txt == "" {
					input = append(input, map[string]any{"role": "assistant", "content": ""})
				}
			case "tool":
				input = append(input, map[string]any{
					"type":    "function_call_output",
					"call_id": fmt.Sprint(m["tool_call_id"]),
					"output":  txt,
				})
			}
		}
	}

	out := map[string]any{
		"model":  model,
		"input":  input,
		"stream": stream,
	}
	if len(instructions) > 0 {
		out["instructions"] = strings.Join(instructions, "\n\n")
	}
	if mt := jsonIntField(src, "max_completion_tokens"); mt > 0 {
		out["max_output_tokens"] = mt
	} else if mt := jsonIntField(src, "max_tokens"); mt > 0 {
		out["max_output_tokens"] = mt
	}
	if temp, ok := src["temperature"]; ok && temp != nil {
		out["temperature"] = temp
	}
	if rawTools, ok := src["tools"].([]any); ok && len(rawTools) > 0 {
		respTools := make([]map[string]any, 0, len(rawTools))
		for _, item := range rawTools {
			tMap, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if tType, _ := tMap["type"].(string); tType == "function" {
				if fn, ok := tMap["function"].(map[string]any); ok {
					flat := map[string]any{"type": "function"}
					if name, _ := fn["name"].(string); name != "" {
						flat["name"] = name
					}
					if desc, _ := fn["description"].(string); desc != "" {
						flat["description"] = desc
					}
					if params, exists := fn["parameters"]; exists && params != nil {
						flat["parameters"] = params
					}
					if strict, exists := fn["strict"]; exists && strict != nil {
						flat["strict"] = strict
					}
					respTools = append(respTools, flat)
					continue
				}
			}
			respTools = append(respTools, tMap)
		}
		if len(respTools) > 0 {
			out["tools"] = respTools
		}
	}
	if tc, ok := src["tool_choice"]; ok && tc != nil {
		switch v := tc.(type) {
		case string:
			out["tool_choice"] = v
		case map[string]any:
			if tType, _ := v["type"].(string); tType == "function" {
				if fn, ok := v["function"].(map[string]any); ok {
					if name, _ := fn["name"].(string); name != "" {
						out["tool_choice"] = map[string]any{"type": "function", "name": name}
						break
					}
				}
			}
			out["tool_choice"] = v
		}
	}
	return out, stream
}

// TranslateResponsesResponseToOpenAIChat converts a non-streaming OpenAI Responses JSON payload
// into an OpenAI Chat Completions JSON response, preserving function_call, reasoning summaries,
// fallback IDs, token details, and finish_reason parity.
func TranslateResponsesResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	var parsed struct {
		ID                string `json:"id"`
		Model             string `json:"model"`
		Status            string `json:"status"`
		IncompleteDetails *struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
		OutputText string `json:"output_text"`
		Output     []struct {
			ID        string `json:"id"`
			Type      string `json:"type"`
			CallID    string `json:"call_id"`
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
			Summary   []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"summary"`
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"output"`
		Usage *struct {
			InputTokens        int `json:"input_tokens"`
			OutputTokens       int `json:"output_tokens"`
			InputTokensDetails *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"input_tokens_details"`
			OutputTokensDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, UsageMetrics{}, fmt.Errorf("gateway: decode responses payload: %w", err)
	}

	var textBuf, thinkBuf strings.Builder
	var toolCalls []ChatToolCall
	for _, o := range parsed.Output {
		switch o.Type {
		case "function_call":
			callID := strings.TrimSpace(o.CallID)
			if callID == "" {
				callID = strings.TrimSpace(o.ID)
			}
			if callID == "" {
				callID = "call_resp_" + strconv.Itoa(len(toolCalls)+1)
			}
			args := o.Arguments
			if strings.TrimSpace(args) == "" {
				args = "{}"
			}
			toolCalls = append(toolCalls, ChatToolCall{
				ID:   callID,
				Type: "function",
				Function: ChatToolFunctionCall{
					Name:      o.Name,
					Arguments: args,
				},
			})
		case "reasoning":
			for _, s := range o.Summary {
				if s.Text != "" {
					thinkBuf.WriteString(s.Text)
				}
			}
		default:
			for _, c := range o.Content {
				if c.Text != "" {
					textBuf.WriteString(c.Text)
				}
			}
		}
	}
	text := parsed.OutputText
	if text == "" {
		text = textBuf.String()
	}

	var metrics UsageMetrics
	metrics.OutputBytes = len(text) + thinkBuf.Len()
	for _, tc := range toolCalls {
		metrics.OutputBytes += len(tc.Function.Arguments)
	}
	if parsed.Usage != nil {
		metrics.PromptTokens = parsed.Usage.InputTokens
		metrics.CompletionTokens = parsed.Usage.OutputTokens
		if parsed.Usage.InputTokensDetails != nil {
			metrics.CachedTokens = parsed.Usage.InputTokensDetails.CachedTokens
		}
		if parsed.Usage.OutputTokensDetails != nil {
			metrics.ReasoningTokens = parsed.Usage.OutputTokensDetails.ReasoningTokens
		}
		metrics.Exact = true
	}

	finishReason := "stop"
	if strings.EqualFold(parsed.Status, "incomplete") {
		finishReason = "length"
		if parsed.IncompleteDetails != nil && strings.EqualFold(parsed.IncompleteDetails.Reason, "content_filter") {
			finishReason = "content_filter"
		}
	} else if len(toolCalls) > 0 {
		finishReason = "tool_calls"
	}

	respID := strings.TrimSpace(parsed.ID)
	if respID == "" {
		respID = "chatcmpl-resp-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	respModel := parsed.Model
	if respModel == "" {
		respModel = model
	}
	msg := map[string]any{"role": "assistant", "content": text}
	if thinkBuf.Len() > 0 {
		msg["reasoning_content"] = thinkBuf.String()
	}
	if len(toolCalls) > 0 {
		msg["tool_calls"] = toolCalls
	}
	out := map[string]any{
		"id":      respID,
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   respModel,
		"choices": []map[string]any{
			{
				"index":         0,
				"message":       msg,
				"finish_reason": finishReason,
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     metrics.PromptTokens,
			"completion_tokens": metrics.CompletionTokens,
			"total_tokens":      metrics.PromptTokens + metrics.CompletionTokens,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": metrics.CachedTokens,
			},
			"completion_tokens_details": map[string]any{
				"reasoning_tokens": metrics.ReasoningTokens,
			},
		},
	}
	encoded, err := json.Marshal(out)
	return encoded, metrics, err
}

// TranslateOpenAIChatToGemini converts an OpenAI Chat Completions payload into a native
// Gemini generateContent / streamGenerateContent request body.
func TranslateOpenAIChatToGemini(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := decodeJSONMap(body)
	if err != nil {
		return nil, false, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(err)
	}
	out, stream := translateOpenAIChatToGeminiMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func translateOpenAIChatToGeminiMap(src map[string]any, _ string) (map[string]any, bool) {
	stream, _ := src["stream"].(bool)

	var sysParts []string
	contents := make([]map[string]any, 0)
	callIDToName := make(map[string]string)
	if rawMsgs, ok := src["messages"].([]any); ok {
		for _, item := range rawMsgs {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(fmt.Sprint(m["role"])))
			txt := extractPlainTextContent(m["content"])
			switch role {
			case "system", "developer":
				if txt != "" {
					sysParts = append(sysParts, txt)
				}
			case "assistant":
				parts := make([]map[string]any, 0, 2)
				if txt != "" {
					parts = append(parts, map[string]any{"text": txt})
				}
				if rawTCs, ok := m["tool_calls"].([]any); ok {
					for _, tcRaw := range rawTCs {
						tc, ok := tcRaw.(map[string]any)
						if !ok {
							continue
						}
						callID, _ := tc["id"].(string)
						fn, _ := tc["function"].(map[string]any)
						name, _ := fn["name"].(string)
						if callID != "" && name != "" {
							callIDToName[callID] = name
						}
						argsObj := map[string]any{}
						if rawArgs, ok := fn["arguments"].(string); ok && strings.TrimSpace(rawArgs) != "" {
							var parsedArgs map[string]any
							if err := json.Unmarshal([]byte(rawArgs), &parsedArgs); err == nil && parsedArgs != nil {
								argsObj = parsedArgs
							}
						}
						parts = append(parts, map[string]any{
							"functionCall": map[string]any{
								"name": name,
								"args": argsObj,
							},
						})
					}
				}
				if len(parts) == 0 {
					parts = append(parts, map[string]any{"text": ""})
				}
				contents = append(contents, map[string]any{
					"role":  "model",
					"parts": parts,
				})
			case "tool":
				fnName, _ := m["name"].(string)
				if strings.TrimSpace(fnName) == "" {
					if callID, ok := m["tool_call_id"].(string); ok {
						if mapped := callIDToName[callID]; mapped != "" {
							fnName = mapped
						} else {
							fnName = callID
						}
					}
				}
				if strings.TrimSpace(fnName) == "" {
					fnName = "tool"
				}
				var respObj map[string]any
				if strings.TrimSpace(txt) != "" {
					if err := json.Unmarshal([]byte(txt), &respObj); err != nil || respObj == nil {
						respObj = map[string]any{"result": txt}
					}
				} else {
					respObj = map[string]any{}
				}
				contents = append(contents, map[string]any{
					"role": "user",
					"parts": []map[string]any{
						{
							"functionResponse": map[string]any{
								"name":     fnName,
								"response": respObj,
							},
						},
					},
				})
			default:
				contents = append(contents, map[string]any{
					"role":  "user",
					"parts": []map[string]any{{"text": txt}},
				})
			}
		}
	}

	out := map[string]any{
		"contents": contents,
	}
	if len(sysParts) > 0 {
		out["systemInstruction"] = map[string]any{
			"parts": []map[string]string{{"text": strings.Join(sysParts, "\n\n")}},
		}
	}
	genCfg := map[string]any{}
	if mt := jsonIntField(src, "max_tokens"); mt > 0 {
		genCfg["maxOutputTokens"] = mt
	} else if mt := jsonIntField(src, "max_completion_tokens"); mt > 0 {
		genCfg["maxOutputTokens"] = mt
	}
	if temp, ok := src["temperature"]; ok && temp != nil {
		genCfg["temperature"] = temp
	}
	if topP, ok := src["top_p"]; ok && topP != nil {
		genCfg["topP"] = topP
	}
	if len(genCfg) > 0 {
		out["generationConfig"] = genCfg
	}
	if rawTools, ok := src["tools"].([]any); ok && len(rawTools) > 0 {
		decls := make([]map[string]any, 0, len(rawTools))
		for _, item := range rawTools {
			tMap, ok := item.(map[string]any)
			if !ok {
				continue
			}
			fn, ok := tMap["function"].(map[string]any)
			if !ok {
				continue
			}
			name, _ := fn["name"].(string)
			if strings.TrimSpace(name) == "" {
				continue
			}
			decl := map[string]any{"name": name}
			if desc, _ := fn["description"].(string); desc != "" {
				decl["description"] = desc
			}
			if params, exists := fn["parameters"]; exists && params != nil {
				decl["parameters"] = params
			}
			decls = append(decls, decl)
		}
		if len(decls) > 0 {
			out["tools"] = []map[string]any{{"functionDeclarations": decls}}
		}
	}
	if tc, ok := src["tool_choice"]; ok && tc != nil {
		switch v := tc.(type) {
		case string:
			switch strings.ToLower(strings.TrimSpace(v)) {
			case "auto":
				out["toolConfig"] = map[string]any{"functionCallingConfig": map[string]any{"mode": "AUTO"}}
			case "none":
				out["toolConfig"] = map[string]any{"functionCallingConfig": map[string]any{"mode": "NONE"}}
			case "required":
				out["toolConfig"] = map[string]any{"functionCallingConfig": map[string]any{"mode": "ANY"}}
			}
		case map[string]any:
			if fn, ok := v["function"].(map[string]any); ok {
				if name, _ := fn["name"].(string); strings.TrimSpace(name) != "" {
					out["toolConfig"] = map[string]any{
						"functionCallingConfig": map[string]any{
							"mode":                 "ANY",
							"allowedFunctionNames": []string{name},
						},
					}
				}
			}
		}
	}

	return out, stream
}

func mapGeminiFinishReason(reason string) string {
	switch strings.ToUpper(strings.TrimSpace(reason)) {
	case "MAX_TOKENS":
		return "length"
	case "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII":
		return "content_filter"
	case "STOP", "":
		return "stop"
	default:
		return "stop"
	}
}

// TranslateGeminiResponseToOpenAIChat converts a native Gemini generateContent JSON response
// into an OpenAI Chat Completions JSON response, preserving thoughtsTokenCount, cachedContentTokenCount,
// and functionCall tool invocations.
func TranslateGeminiResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	var parsed struct {
		Candidates []struct {
			FinishReason string `json:"finishReason"`
			Content      struct {
				Parts []struct {
					Text         string `json:"text"`
					Thought      bool   `json:"thought"`
					FunctionCall *struct {
						Name string          `json:"name"`
						Args json.RawMessage `json:"args"`
					} `json:"functionCall"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata *struct {
			PromptTokenCount        int `json:"promptTokenCount"`
			CandidatesTokenCount    int `json:"candidatesTokenCount"`
			CachedContentTokenCount int `json:"cachedContentTokenCount"`
			ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, UsageMetrics{}, fmt.Errorf("gateway: decode gemini response: %w", err)
	}

	var textBuf, thinkBuf strings.Builder
	var toolCalls []ChatToolCall
	finishReason := "stop"
	if len(parsed.Candidates) > 0 {
		cand := parsed.Candidates[0]
		finishReason = mapGeminiFinishReason(cand.FinishReason)
		for _, p := range cand.Content.Parts {
			if p.FunctionCall != nil && strings.TrimSpace(p.FunctionCall.Name) != "" {
				args := strings.TrimSpace(string(p.FunctionCall.Args))
				if args == "" || args == "null" {
					args = "{}"
				}
				toolCalls = append(toolCalls, ChatToolCall{
					ID:   "call_gem_" + strconv.Itoa(len(toolCalls)+1),
					Type: "function",
					Function: ChatToolFunctionCall{
						Name:      p.FunctionCall.Name,
						Arguments: args,
					},
				})
				continue
			}
			if p.Thought {
				thinkBuf.WriteString(p.Text)
			} else {
				textBuf.WriteString(p.Text)
			}
		}
		if len(toolCalls) > 0 && finishReason == "stop" {
			finishReason = "tool_calls"
		}
	}

	var metrics UsageMetrics
	metrics.OutputBytes = textBuf.Len() + thinkBuf.Len()
	for _, tc := range toolCalls {
		metrics.OutputBytes += len(tc.Function.Arguments)
	}
	if parsed.UsageMetadata != nil {
		metrics.PromptTokens = parsed.UsageMetadata.PromptTokenCount
		metrics.CompletionTokens = parsed.UsageMetadata.CandidatesTokenCount
		metrics.CachedTokens = parsed.UsageMetadata.CachedContentTokenCount
		metrics.ReasoningTokens = parsed.UsageMetadata.ThoughtsTokenCount
		metrics.Exact = true
	}

	msg := map[string]any{"role": "assistant", "content": textBuf.String()}
	if thinkBuf.Len() > 0 {
		msg["reasoning_content"] = thinkBuf.String()
	}
	if len(toolCalls) > 0 {
		msg["tool_calls"] = toolCalls
	}
	out := map[string]any{
		"id":      "chatcmpl-gem-" + strconv.FormatInt(time.Now().UnixNano(), 10),
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []map[string]any{
			{"index": 0, "message": msg, "finish_reason": finishReason},
		},
		"usage": map[string]any{
			"prompt_tokens":     metrics.PromptTokens,
			"completion_tokens": metrics.CompletionTokens,
			"total_tokens":      metrics.PromptTokens + metrics.CompletionTokens,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": metrics.CachedTokens,
			},
			"completion_tokens_details": map[string]any{
				"reasoning_tokens": metrics.ReasoningTokens,
			},
		},
	}
	encoded, err := json.Marshal(out)
	return encoded, metrics, err
}

var respEvOutputTextDelta = []byte("response.output_text.delta")

// extractResponsesTextDeltaFast strictly walks an OpenAI Responses API
// `response.output_text.delta` SSE frame with zero allocations. Any unknown fields,
// non-text event types, or backslash escapes return (nil, false) to fall back to json.Unmarshal.
func extractResponsesTextDeltaFast(raw []byte) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i++
	var (
		hasType  bool
		hasDelta bool
		txtBytes []byte
		firstTop = true
	)
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			return txtBytes, hasType && hasDelta && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, false
			}
			i = skipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return nil, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "type":
			val, vNext, ok := scanJSONSimpleKey(raw, i)
			if !ok || !bytes.Equal(val, respEvOutputTextDelta) {
				return nil, false
			}
			hasType = true
			i = vNext
		case "delta":
			if hasDelta {
				return nil, false
			}
			val, vNext, ok := scanJSONSimpleKey(raw, i)
			if !ok {
				return nil, false
			}
			txtBytes = val
			hasDelta = true
			i = vNext
		case "item_id", "output_index", "content_index", "sequence_number", "logprobs", "obfuscation":
			vNext, ok := skipJSONValue(raw, i)
			if !ok {
				return nil, false
			}
			i = vNext
		default:
			return nil, false
		}
	}
}

// StreamResponsesToOpenAIChat converts an OpenAI /v1/responses SSE stream into OpenAI
// Chat Completions SSE chunks (chat.completion.chunk), restoring split PII placeholders and
// preserving cached & reasoning token counts with zero per-chunk map allocations.
func StreamResponsesToOpenAIChat(
	r io.Reader,
	w io.Writer,
	flusher http.Flusher,
	model string,
	restoreMap map[string]string,
	onFirstChunk func(),
) (UsageMetrics, error) {
	now := time.Now()
	var (
		metrics        UsageMetrics
		msgID          = "chatcmpl-resp-" + strconv.FormatInt(now.UnixNano(), 10)
		sawRole        bool
		finishSent     bool
		finishReason   = "stop"
		nextToolIdx    int
		toolIdxByItem  map[string]int
		toolIdxByOut   map[int]int
		toolSawDelta   map[int]bool
		toolRestorers  map[int]*streamingPIIRestorer
		textRestorer   = newStreamingPIIRestorer(restoreMap)
		thinkRestorer  = newStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = jsonEscapedRestoreMap(restoreMap)
		cw             = newOpenAISSEChunkWriter(w, flusher, msgID, model, now.Unix(), onFirstChunk)
	)
	ensureToolMaps := func() {
		if toolIdxByItem == nil {
			toolIdxByItem = make(map[string]int, 2)
			toolIdxByOut = make(map[int]int, 2)
			toolSawDelta = make(map[int]bool, 2)
			toolRestorers = make(map[int]*streamingPIIRestorer, 2)
		}
	}

	emitRoleIfNeeded := func() error {
		if sawRole {
			return nil
		}
		sawRole = true
		return cw.writeRole(true)
	}
	emitFinish := func() error {
		if finishSent {
			return nil
		}
		finishSent = true
		if thinkRestorer != nil {
			if tail := thinkRestorer.FlushString(); tail != "" {
				metrics.OutputBytes += len(tail)
				if err := emitRoleIfNeeded(); err != nil {
					return err
				}
				if err := cw.writeReasoningDelta(tail); err != nil {
					return err
				}
			}
		}
		if textRestorer != nil {
			if tail := textRestorer.FlushString(); tail != "" {
				metrics.OutputBytes += len(tail)
				if err := emitRoleIfNeeded(); err != nil {
					return err
				}
				if err := cw.writeTextDelta(tail); err != nil {
					return err
				}
			}
		}
		if len(toolRestorers) > 0 {
			tIdxs := make([]int, 0, len(toolRestorers))
			for tIdx := range toolRestorers {
				tIdxs = append(tIdxs, tIdx)
			}
			sort.Ints(tIdxs)
			for _, tIdx := range tIdxs {
				if tail := toolRestorers[tIdx].FlushString(); tail != "" {
					metrics.OutputBytes += len(tail)
					if err := emitRoleIfNeeded(); err != nil {
						return err
					}
					if err := cw.writeToolCallDelta(tIdx, "", "", tail); err != nil {
						return err
					}
				}
			}
		}
		if nextToolIdx > 0 && finishReason == "stop" {
			finishReason = "tool_calls"
		}
		if err := emitRoleIfNeeded(); err != nil {
			return err
		}
		if err := cw.writeFinish(finishReason, nil); err != nil {
			return err
		}
		if metrics.Exact {
			_ = cw.writeUsageChunk(&openAIStreamUsage{
				PromptTokens:     metrics.PromptTokens,
				CompletionTokens: metrics.CompletionTokens,
				TotalTokens:      metrics.PromptTokens + metrics.CompletionTokens,
				PromptTokensDetails: &openAIStreamPromptDetails{
					CachedTokens: metrics.CachedTokens,
				},
				CompletionTokensDetails: &openAIStreamCompletionDetails{
					ReasoningTokens: metrics.ReasoningTokens,
				},
			})
		}
		if _, err := io.WriteString(w, "data: [DONE]\n\n"); err != nil {
			return err
		}
		if flusher != nil {
			flusher.Flush()
		}
		return nil
	}

	type responsesSSEEvent struct {
		Type        string `json:"type"`
		Delta       string `json:"delta"`
		OutputIndex int    `json:"output_index"`
		ItemID      string `json:"item_id"`
		Arguments   string `json:"arguments"`
		Item        *struct {
			ID        string `json:"id"`
			Type      string `json:"type"`
			CallID    string `json:"call_id"`
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"item"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		Response *struct {
			ID     string `json:"id"`
			Model  string `json:"model"`
			Status string `json:"status"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
			Usage *struct {
				InputTokens        int `json:"input_tokens"`
				OutputTokens       int `json:"output_tokens"`
				InputTokensDetails *struct {
					CachedTokens int `json:"cached_tokens"`
				} `json:"input_tokens_details"`
				OutputTokensDetails *struct {
					ReasoningTokens int `json:"reasoning_tokens"`
				} `json:"output_tokens_details"`
			} `json:"usage"`
		} `json:"response"`
	}

	resolveRespToolIdx := func(itemID string, outIdx int) (int, bool) {
		if itemID != "" {
			if idx, ok := toolIdxByItem[itemID]; ok {
				return idx, true
			}
		}
		if idx, ok := toolIdxByOut[outIdx]; ok {
			return idx, true
		}
		return 0, false
	}

	err := scanSSEEventBytes(nil, r, func(currentEvent, rawData []byte) (bool, error) {
		if len(currentEvent) == 0 || bytes.Equal(currentEvent, respEvOutputTextDelta) {
			if txtBytes, ok := extractResponsesTextDeltaFast(rawData); ok {
				if len(txtBytes) == 0 {
					return false, nil
				}
				if textRestorer != nil {
					txtBytes = textRestorer.Write(txtBytes)
					if len(txtBytes) == 0 {
						return false, nil
					}
				}
				metrics.OutputBytes += len(txtBytes)
				if err := emitRoleIfNeeded(); err != nil {
					return false, err
				}
				return false, cw.writeTextDeltaBytes(txtBytes)
			}
		}

		var ev responsesSSEEvent
		if err := json.Unmarshal(rawData, &ev); err != nil {
			return false, nil
		}
		evType := string(currentEvent)
		if evType == "" {
			evType = strings.TrimSpace(ev.Type)
		}

		switch evType {
		case "response.created":
			if ev.Response != nil {
				cw.setIdentity(strings.TrimSpace(ev.Response.ID), strings.TrimSpace(ev.Response.Model))
			}
			if err := emitRoleIfNeeded(); err != nil {
				return false, err
			}

		case "response.output_item.added":
			if ev.Item != nil && ev.Item.Type == "function_call" {
				ensureToolMaps()
				tIdx := nextToolIdx
				nextToolIdx++
				if ev.Item.ID != "" {
					toolIdxByItem[ev.Item.ID] = tIdx
				}
				toolIdxByOut[ev.OutputIndex] = tIdx
				callID := strings.TrimSpace(ev.Item.CallID)
				if callID == "" {
					callID = strings.TrimSpace(ev.Item.ID)
				}
				if callID == "" {
					callID = "call_resp_" + strconv.Itoa(tIdx+1)
				}
				initArgs := ev.Item.Arguments
				if initArgs != "" && len(jsonRestoreMap) > 0 {
					tr := newStreamingPIIRestorer(jsonRestoreMap)
					toolRestorers[tIdx] = tr
					initArgs = tr.WriteString(initArgs)
				}
				if initArgs != "" {
					toolSawDelta[tIdx] = true
					metrics.OutputBytes += len(initArgs)
				}
				if err := emitRoleIfNeeded(); err != nil {
					return false, err
				}
				if err := cw.writeToolCallDelta(tIdx, callID, ev.Item.Name, initArgs); err != nil {
					return false, err
				}
			}

		case "response.function_call_arguments.delta":
			delta := ev.Delta
			if delta == "" {
				return false, nil
			}
			ensureToolMaps()
			tIdx, exists := resolveRespToolIdx(ev.ItemID, ev.OutputIndex)
			if !exists {
				tIdx = nextToolIdx
				nextToolIdx++
				if ev.ItemID != "" {
					toolIdxByItem[ev.ItemID] = tIdx
				}
				toolIdxByOut[ev.OutputIndex] = tIdx
			}
			toolSawDelta[tIdx] = true
			if len(jsonRestoreMap) > 0 {
				tr := toolRestorers[tIdx]
				if tr == nil {
					tr = newStreamingPIIRestorer(jsonRestoreMap)
					toolRestorers[tIdx] = tr
				}
				delta = tr.WriteString(delta)
				if delta == "" {
					return false, nil
				}
			}
			metrics.OutputBytes += len(delta)
			if err := emitRoleIfNeeded(); err != nil {
				return false, err
			}
			if err := cw.writeToolCallDelta(tIdx, "", "", delta); err != nil {
				return false, err
			}

		case "response.function_call_arguments.done":
			tIdx, exists := resolveRespToolIdx(ev.ItemID, ev.OutputIndex)
			if !exists {
				return false, nil
			}
			if tr := toolRestorers[tIdx]; tr != nil {
				if tail := tr.FlushString(); tail != "" {
					metrics.OutputBytes += len(tail)
					if err := emitRoleIfNeeded(); err != nil {
						return false, err
					}
					if err := cw.writeToolCallDelta(tIdx, "", "", tail); err != nil {
						return false, err
					}
				}
			}
			if !toolSawDelta[tIdx] && ev.Arguments != "" {
				args := ev.Arguments
				if len(restoreMap) > 0 {
					args = string(restoreRedactedJSON([]byte(args), restoreMap))
				}
				metrics.OutputBytes += len(args)
				if err := emitRoleIfNeeded(); err != nil {
					return false, err
				}
				if err := cw.writeToolCallDelta(tIdx, "", "", args); err != nil {
					return false, err
				}
			}

		case "response.output_text.delta":
			delta := ev.Delta
			if delta == "" {
				return false, nil
			}
			if textRestorer != nil {
				delta = textRestorer.WriteString(delta)
				if delta == "" {
					return false, nil
				}
			}
			metrics.OutputBytes += len(delta)
			if err := emitRoleIfNeeded(); err != nil {
				return false, err
			}
			if err := cw.writeTextDelta(delta); err != nil {
				return false, err
			}

		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			delta := ev.Delta
			if delta == "" {
				return false, nil
			}
			if thinkRestorer != nil {
				delta = thinkRestorer.WriteString(delta)
				if delta == "" {
					return false, nil
				}
			}
			metrics.OutputBytes += len(delta)
			if err := emitRoleIfNeeded(); err != nil {
				return false, err
			}
			if err := cw.writeReasoningDelta(delta); err != nil {
				return false, err
			}

		case "response.completed", "response.incomplete":
			if evType == "response.incomplete" {
				finishReason = "length"
			}
			if ev.Response != nil {
				cw.setIdentity(strings.TrimSpace(ev.Response.ID), strings.TrimSpace(ev.Response.Model))
				if strings.EqualFold(ev.Response.Status, "incomplete") {
					finishReason = "length"
				}
				if u := ev.Response.Usage; u != nil {
					metrics.PromptTokens = u.InputTokens
					metrics.CompletionTokens = u.OutputTokens
					if u.InputTokensDetails != nil {
						metrics.CachedTokens = u.InputTokensDetails.CachedTokens
					}
					if u.OutputTokensDetails != nil {
						metrics.ReasoningTokens = u.OutputTokensDetails.ReasoningTokens
					}
					metrics.Exact = true
				}
			}
			if err := emitFinish(); err != nil {
				return false, err
			}
			return true, nil

		case "response.failed", "error":
			msg := "upstream responses stream error"
			if ev.Error != nil && strings.TrimSpace(ev.Error.Message) != "" {
				msg = strings.TrimSpace(ev.Error.Message)
			} else if ev.Response != nil && ev.Response.Error != nil && strings.TrimSpace(ev.Response.Error.Message) != "" {
				msg = strings.TrimSpace(ev.Response.Error.Message)
			}
			return false, errors.New(msg)
		}
		return false, nil
	})
	if err != nil {
		return metrics, err
	}
	if !finishSent {
		if err := emitFinish(); err != nil {
			return metrics, err
		}
	}
	return metrics, nil
}

// extractGeminiTextDeltaFast strictly walks a simple single-candidate, single-part
// Gemini text SSE chunk (no usageMetadata, no finishReason, no error, no thought/functionCall,
// no backslash escapes) with zero heap allocations.
func extractGeminiTextDeltaFast(raw []byte) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i++
	var (
		hasCandidates bool
		hasText       bool
		txtBytes      []byte
		firstTop      = true
	)
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			return txtBytes, hasCandidates && hasText && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, false
			}
			i = skipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return nil, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "modelVersion", "responseId":
			vNext, ok := skipJSONValue(raw, i)
			if !ok {
				return nil, false
			}
			i = vNext
		case "candidates":
			if hasCandidates || i >= len(raw) || raw[i] != '[' {
				return nil, false
			}
			i = skipJSONWS(raw, i+1)
			if i >= len(raw) || raw[i] != '{' {
				return nil, false
			}
			i++
			firstCand := true
			for {
				i = skipJSONWS(raw, i)
				if i >= len(raw) {
					return nil, false
				}
				if raw[i] == '}' {
					i++
					break
				}
				if !firstCand {
					if raw[i] != ',' {
						return nil, false
					}
					i = skipJSONWS(raw, i+1)
				}
				firstCand = false
				cKey, cNext, ok := scanJSONSimpleKey(raw, i)
				if !ok {
					return nil, false
				}
				i = skipJSONWS(raw, cNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, false
				}
				i = skipJSONWS(raw, i+1)
				switch string(cKey) {
				case "index":
					vNext, ok := skipJSONValue(raw, i)
					if !ok {
						return nil, false
					}
					i = vNext
				case "content":
					if i >= len(raw) || raw[i] != '{' {
						return nil, false
					}
					i++
					firstCont := true
					for {
						i = skipJSONWS(raw, i)
						if i >= len(raw) {
							return nil, false
						}
						if raw[i] == '}' {
							i++
							break
						}
						if !firstCont {
							if raw[i] != ',' {
								return nil, false
							}
							i = skipJSONWS(raw, i+1)
						}
						firstCont = false
						ctKey, ctNext, ok := scanJSONSimpleKey(raw, i)
						if !ok {
							return nil, false
						}
						i = skipJSONWS(raw, ctNext)
						if i >= len(raw) || raw[i] != ':' {
							return nil, false
						}
						i = skipJSONWS(raw, i+1)
						switch string(ctKey) {
						case "role":
							vNext, ok := skipJSONValue(raw, i)
							if !ok {
								return nil, false
							}
							i = vNext
						case "parts":
							if i >= len(raw) || raw[i] != '[' {
								return nil, false
							}
							i = skipJSONWS(raw, i+1)
							if i >= len(raw) || raw[i] != '{' {
								return nil, false
							}
							i++
							firstPart := true
							for {
								i = skipJSONWS(raw, i)
								if i >= len(raw) {
									return nil, false
								}
								if raw[i] == '}' {
									i++
									break
								}
								if !firstPart {
									if raw[i] != ',' {
										return nil, false
									}
									i = skipJSONWS(raw, i+1)
								}
								firstPart = false
								pKey, pNext, ok := scanJSONSimpleKey(raw, i)
								if !ok {
									return nil, false
								}
								i = skipJSONWS(raw, pNext)
								if i >= len(raw) || raw[i] != ':' {
									return nil, false
								}
								i = skipJSONWS(raw, i+1)
								if string(pKey) != "text" || hasText {
									return nil, false
								}
								val, vNext, ok := scanJSONSimpleKey(raw, i)
								if !ok {
									return nil, false
								}
								txtBytes = val
								hasText = true
								i = vNext
							}
							i = skipJSONWS(raw, i)
							if i >= len(raw) || raw[i] != ']' {
								return nil, false
							}
							i++
						default:
							return nil, false
						}
					}
				default:
					return nil, false
				}
			}
			i = skipJSONWS(raw, i)
			if i >= len(raw) || raw[i] != ']' {
				return nil, false
			}
			i++
			hasCandidates = true
		default:
			return nil, false
		}
	}
}

// StreamGeminiToOpenAIChat converts a native Gemini streamGenerateContent?alt=sse stream
// into OpenAI Chat Completions SSE chunks, restoring split PII placeholders, preserving
// thoughtsTokenCount, cachedContentTokenCount, and functionCall tool invocations with zero
// per-chunk map allocations.
func StreamGeminiToOpenAIChat(
	r io.Reader,
	w io.Writer,
	flusher http.Flusher,
	model string,
	restoreMap map[string]string,
	onFirstChunk func(),
) (UsageMetrics, error) {
	now := time.Now()
	var (
		metrics       UsageMetrics
		msgID         = "chatcmpl-gem-" + strconv.FormatInt(now.UnixNano(), 10)
		sawRole       bool
		finishReason  = "stop"
		nextToolIdx   int
		textRestorer  = newStreamingPIIRestorer(restoreMap)
		thinkRestorer = newStreamingPIIRestorer(restoreMap)
		cw            = newOpenAISSEChunkWriter(w, flusher, msgID, model, now.Unix(), onFirstChunk)
	)

	emitRoleIfNeeded := func() error {
		if sawRole {
			return nil
		}
		sawRole = true
		return cw.writeRole(true)
	}

	err := scanSSEEventBytes(nil, r, func(_, rawData []byte) (bool, error) {
		if txtBytes, ok := extractGeminiTextDeltaFast(rawData); ok {
			if len(txtBytes) == 0 {
				return false, nil
			}
			if textRestorer != nil {
				txtBytes = textRestorer.Write(txtBytes)
				if len(txtBytes) == 0 {
					return false, nil
				}
			}
			metrics.OutputBytes += len(txtBytes)
			if err := emitRoleIfNeeded(); err != nil {
				return false, err
			}
			return false, cw.writeTextDeltaBytes(txtBytes)
		}

		var chunk struct {
			Candidates []struct {
				FinishReason string `json:"finishReason"`
				Content      struct {
					Parts []struct {
						Text         string `json:"text"`
						Thought      bool   `json:"thought"`
						FunctionCall *struct {
							Name string          `json:"name"`
							Args json.RawMessage `json:"args"`
						} `json:"functionCall"`
					} `json:"parts"`
				} `json:"content"`
			} `json:"candidates"`
			UsageMetadata *struct {
				PromptTokenCount        int `json:"promptTokenCount"`
				CandidatesTokenCount    int `json:"candidatesTokenCount"`
				CachedContentTokenCount int `json:"cachedContentTokenCount"`
				ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
			} `json:"usageMetadata"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rawData, &chunk); err != nil {
			return false, nil
		}
		if chunk.Error != nil && strings.TrimSpace(chunk.Error.Message) != "" {
			return false, errors.New(strings.TrimSpace(chunk.Error.Message))
		}

		if chunk.UsageMetadata != nil {
			metrics.PromptTokens = chunk.UsageMetadata.PromptTokenCount
			metrics.CompletionTokens = chunk.UsageMetadata.CandidatesTokenCount
			metrics.CachedTokens = chunk.UsageMetadata.CachedContentTokenCount
			metrics.ReasoningTokens = chunk.UsageMetadata.ThoughtsTokenCount
			metrics.Exact = true
		}

		if len(chunk.Candidates) > 0 {
			cand := chunk.Candidates[0]
			if cand.FinishReason != "" {
				finishReason = mapGeminiFinishReason(cand.FinishReason)
			}
			for _, p := range cand.Content.Parts {
				if p.FunctionCall != nil && strings.TrimSpace(p.FunctionCall.Name) != "" {
					if err := emitRoleIfNeeded(); err != nil {
						return false, err
					}
					args := strings.TrimSpace(string(p.FunctionCall.Args))
					if args == "" || args == "null" {
						args = "{}"
					} else if len(restoreMap) > 0 {
						args = string(restoreRedactedJSON([]byte(args), restoreMap))
					}
					metrics.OutputBytes += len(args)
					tIdx := nextToolIdx
					nextToolIdx++
					if err := cw.writeToolCallDelta(tIdx, "call_gem_"+strconv.Itoa(tIdx+1), p.FunctionCall.Name, args); err != nil {
						return false, err
					}
					continue
				}
				if p.Text == "" {
					continue
				}
				if p.Thought {
					txt := p.Text
					if thinkRestorer != nil {
						txt = thinkRestorer.WriteString(txt)
						if txt == "" {
							continue
						}
					}
					metrics.OutputBytes += len(txt)
					if err := emitRoleIfNeeded(); err != nil {
						return false, err
					}
					if err := cw.writeReasoningDelta(txt); err != nil {
						return false, err
					}
				} else {
					txt := p.Text
					if textRestorer != nil {
						txt = textRestorer.WriteString(txt)
						if txt == "" {
							continue
						}
					}
					metrics.OutputBytes += len(txt)
					if err := emitRoleIfNeeded(); err != nil {
						return false, err
					}
					if err := cw.writeTextDelta(txt); err != nil {
						return false, err
					}
				}
			}
		}
		return false, nil
	})
	if err != nil {
		return metrics, err
	}

	// Flush any held PII placeholder tails before terminating the stream.
	if thinkRestorer != nil {
		if tail := thinkRestorer.FlushString(); tail != "" {
			metrics.OutputBytes += len(tail)
			if err := emitRoleIfNeeded(); err != nil {
				return metrics, err
			}
			if err := cw.writeReasoningDelta(tail); err != nil {
				return metrics, err
			}
		}
	}
	if textRestorer != nil {
		if tail := textRestorer.FlushString(); tail != "" {
			metrics.OutputBytes += len(tail)
			if err := emitRoleIfNeeded(); err != nil {
				return metrics, err
			}
			if err := cw.writeTextDelta(tail); err != nil {
				return metrics, err
			}
		}
	}

	if nextToolIdx > 0 && finishReason == "stop" {
		finishReason = "tool_calls"
	}
	if err := emitRoleIfNeeded(); err != nil {
		return metrics, err
	}
	if err := cw.writeFinish(finishReason, nil); err != nil {
		return metrics, err
	}
	if metrics.Exact {
		_ = cw.writeUsageChunk(&openAIStreamUsage{
			PromptTokens:     metrics.PromptTokens,
			CompletionTokens: metrics.CompletionTokens,
			TotalTokens:      metrics.PromptTokens + metrics.CompletionTokens,
			PromptTokensDetails: &openAIStreamPromptDetails{
				CachedTokens: metrics.CachedTokens,
			},
			CompletionTokensDetails: &openAIStreamCompletionDetails{
				ReasoningTokens: metrics.ReasoningTokens,
			},
		})
	}
	if _, err := io.WriteString(w, "data: [DONE]\n\n"); err != nil {
		return metrics, err
	}
	if flusher != nil {
		flusher.Flush()
	}
	return metrics, nil
}

// --- Translation helper functions ---

func normalizeAnthropicBlocks(content any) []map[string]any {
	switch c := content.(type) {
	case string:
		if c == "" {
			return nil
		}
		return []map[string]any{{"type": "text", "text": c}}
	case []map[string]any:
		return c
	default:
		return nil
	}
}

func convertOpenAIUserContentToAnthropic(content any) any {
	switch c := content.(type) {
	case string:
		return c
	case []any:
		blocks := make([]map[string]any, 0, len(c))
		for _, item := range c {
			pm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			switch fmt.Sprint(pm["type"]) {
			case "text":
				if t, ok := pm["text"].(string); ok {
					blocks = append(blocks, map[string]any{"type": "text", "text": t})
				}
			case "image_url":
				if iu, ok := pm["image_url"].(map[string]any); ok {
					if rawURL, ok := iu["url"].(string); ok && strings.TrimSpace(rawURL) != "" {
						if strings.HasPrefix(rawURL, "data:") {
							if meta, data, ok := strings.Cut(strings.TrimPrefix(rawURL, "data:"), ","); ok {
								mediaType := strings.Split(meta, ";")[0]
								if mediaType == "" {
									mediaType = "image/png"
								}
								blocks = append(blocks, map[string]any{
									"type": "image",
									"source": map[string]any{
										"type":       "base64",
										"media_type": mediaType,
										"data":       data,
									},
								})
							}
						} else {
							blocks = append(blocks, map[string]any{
								"type": "image",
								"source": map[string]any{
									"type": "url",
									"url":  rawURL,
								},
							})
						}
					}
				}
			}
		}
		if len(blocks) == 0 {
			return ""
		}
		return blocks
	default:
		return ""
	}
}

func convertOpenAIAssistantToAnthropicBlocks(m map[string]any) []map[string]any {
	blocks := make([]map[string]any, 0)
	if txt := extractPlainTextContent(m["content"]); txt != "" {
		blocks = append(blocks, map[string]any{"type": "text", "text": txt})
	}
	if rawTCs, ok := m["tool_calls"].([]any); ok {
		for _, rawTC := range rawTCs {
			tc, ok := rawTC.(map[string]any)
			if !ok {
				continue
			}
			fn, _ := tc["function"].(map[string]any)
			if fn == nil {
				continue
			}
			var inputObj any = map[string]any{}
			if argsStr, ok := fn["arguments"].(string); ok && strings.TrimSpace(argsStr) != "" {
				var parsed any
				if json.Unmarshal([]byte(argsStr), &parsed) == nil {
					inputObj = parsed
				}
			}
			blocks = append(blocks, map[string]any{
				"type":  "tool_use",
				"id":    fmt.Sprint(tc["id"]),
				"name":  fmt.Sprint(fn["name"]),
				"input": inputObj,
			})
		}
	}
	return blocks
}

func convertOpenAIToolChoiceToAnthropic(tc any) any {
	switch v := tc.(type) {
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "auto":
			return map[string]any{"type": "auto"}
		case "required":
			return map[string]any{"type": "any"}
		case "none":
			return map[string]any{"type": "none"}
		}
	case map[string]any:
		if fn, ok := v["function"].(map[string]any); ok {
			if name, ok := fn["name"].(string); ok && name != "" {
				return map[string]any{"type": "tool", "name": name}
			}
		}
	}
	return nil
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

func splitAnthropicCacheWrite(totalCreate int, hasDetail bool, e5m, e1h int) (w5m, w1h int) {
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
