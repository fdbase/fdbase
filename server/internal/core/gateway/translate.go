package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

// RestoreRedactedText replaces redaction placeholders (from L0 PII redact mode) back with
// original values within the same request context.
func RestoreRedactedText(s string, restoreMap map[string]string) string {
	if len(restoreMap) == 0 || s == "" {
		return s
	}
	out := s
	for placeholder, orig := range restoreMap {
		if strings.Contains(out, placeholder) {
			out = strings.ReplaceAll(out, placeholder, orig)
		}
	}
	return out
}

// streamingPIIRestorer incrementally restores L0 PII redaction placeholders across arbitrary
// stream chunk boundaries using a minimal overlap tail buffer (only holding bytes when the
// chunk tail is a proper prefix of a known placeholder, preserving zero-buffer streaming latency).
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
	maxLen := 0
	keys := make([]string, 0, len(restoreMap))
	pairs := make([]string, 0, len(restoreMap)*2)
	var firstBytes [256]bool
	var single byte
	distinctFirst := 0
	commonPrefix := ""
	firstKey := true
	for k, v := range restoreMap {
		if len(k) > maxLen {
			maxLen = len(k)
		}
		if len(k) > 0 {
			keys = append(keys, k)
			pairs = append(pairs, k, v)
			b := k[0]
			if !firstBytes[b] {
				firstBytes[b] = true
				single = b
				distinctFirst++
			}
			if firstKey {
				commonPrefix = k
				firstKey = false
			} else {
				n := min(len(commonPrefix), len(k))
				i := 0
				for i < n && commonPrefix[i] == k[i] {
					i++
				}
				commonPrefix = commonPrefix[:i]
			}
		}
	}
	if maxLen <= 1 {
		return nil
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
	combined := r.replacer.Replace(src)
	if r.maxKeyLen <= 1 {
		return combined
	}

	// Inspect at most the last (maxKeyLen - 1) bytes for any partial placeholder prefix.
	start := len(combined) - (r.maxKeyLen - 1)
	if start < 0 {
		start = 0
	}
	for i := start; i < len(combined); i++ {
		if !r.firstBytes[combined[i]] {
			continue
		}
		tail := combined[i:]
		for _, k := range r.keys {
			if len(tail) < len(k) && strings.HasPrefix(k, tail) {
				r.pending = tail
				return combined[:i]
			}
		}
	}
	return combined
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
	anthroBlockDeltaPrefix = []byte(`{"type":"content_block_delta",`)
	anthroTextDeltaMarker  = []byte(`"type":"text_delta"`)
	anthroTextKeyMarker    = []byte(`"text":"`)
	anthroEvBlockDelta     = []byte("content_block_delta")
)

// extractSimpleJSONBytesAfter extracts a unique unescaped RFC 8259 JSON string literal slice
// starting right after marker. Returns (nil, false) if the literal contains backslash escapes,
// unescaped control chars (< 0x20), or multiple occurrences so callers fall back to json.Unmarshal.
func extractSimpleJSONBytesAfter(raw, marker []byte) ([]byte, bool) {
	idx := bytes.Index(raw, marker)
	if idx < 0 {
		return nil, false
	}
	start := idx + len(marker)
	for i := start; i < len(raw); i++ {
		c := raw[i]
		if c == '\\' || c < 0x20 {
			return nil, false
		}
		if c == '"' {
			if bytes.Index(raw[i+1:], marker) >= 0 {
				return nil, false
			}
			return raw[start:i], true
		}
	}
	return nil, false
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
		nextToolIdx    int
		textRestorer   = newStreamingPIIRestorer(restoreMap)
		thinkRestorer  = newStreamingPIIRestorer(restoreMap)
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
		// content_block_delta text_delta frames; malformed, non-content_block_delta, or escaped
		// frames always fall back to json.Unmarshal for exact parity.
		if (len(currentEvent) == 0 || bytes.Equal(currentEvent, anthroEvBlockDelta)) &&
			bytes.HasPrefix(data, anthroBlockDeltaPrefix) &&
			bytes.Contains(data, anthroTextDeltaMarker) &&
			json.Valid(data) {
			if txtBytes, ok := extractSimpleJSONBytesAfter(data, anthroTextKeyMarker); ok {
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
					initArgs = trimmedInput
				}
				if err := cw.writeToolCallDelta(tIdx, ev.ContentBlock.ID, ev.ContentBlock.Name, initArgs); err != nil {
					return false, err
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
				metrics.OutputBytes += len(pj)
				tIdx := toolIndexByBlk[ev.Index]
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
		metrics      UsageMetrics
		msgID        = "msg_" + strconv.FormatInt(time.Now().UnixNano(), 10)
		respModel    = model
		started      bool
		textOpen     bool
		textIdx      = 0
		nextIdx      = 0
		finishReason = "end_turn"
		toolIdxMap   = make(map[int]int)
		textRestorer = newStreamingPIIRestorer(restoreMap)
		writeBuf     = make([]byte, 0, 384)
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

	writeTextDelta := func(idx int, txt string) error {
		buf := append(writeBuf[:0], "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":"...)
		buf = strconv.AppendInt(buf, int64(idx), 10)
		buf = append(buf, `,"delta":{"type":"text_delta","text":`...)
		buf = appendJSONString(buf, txt)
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

	ensureMessageStart := func() error {
		if started {
			return nil
		}
		return writeEvent("message_start", map[string]any{
			"type": "message_start",
			"message": map[string]any{
				"id":      msgID,
				"type":    "message",
				"role":    "assistant",
				"model":   respModel,
				"content": []any{},
				"usage": map[string]any{
					"input_tokens":  metrics.PromptTokens,
					"output_tokens": 0,
				},
			},
		})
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
			if err := writeEvent("content_block_start", map[string]any{
				"type":          "content_block_start",
				"index":         textIdx,
				"content_block": map[string]any{"type": "text", "text": ""},
			}); err != nil {
				return err
			}
		}
		metrics.OutputBytes += len(tail)
		return writeTextDelta(textIdx, tail)
	}

	err := scanSSEEventBytes(nil, r, func(_, data []byte) (bool, error) {
		var chunk struct {
			ID      string `json:"id"`
			Model   string `json:"model"`
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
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
			if ch.Delta.Content != "" {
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
						if err := writeEvent("content_block_start", map[string]any{
							"type":          "content_block_start",
							"index":         textIdx,
							"content_block": map[string]any{"type": "text", "text": ""},
						}); err != nil {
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
					metrics.OutputBytes += len(tc.Function.Arguments)
					if err := writeInputJSONDelta(blkIdx, tc.Function.Arguments); err != nil {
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

	_ = flushTextTail()
	_ = ensureMessageStart()
	if textOpen {
		_ = writeEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": textIdx})
	}
	for _, blkIdx := range toolIdxMap {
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
			case "user", "assistant":
				input = append(input, map[string]any{"role": role, "content": txt})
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
	return out, stream
}

// TranslateResponsesResponseToOpenAIChat converts a non-streaming OpenAI Responses JSON payload
// into an OpenAI Chat Completions JSON response.
func TranslateResponsesResponseToOpenAIChat(body []byte, model string) ([]byte, UsageMetrics, error) {
	var parsed struct {
		ID         string `json:"id"`
		Model      string `json:"model"`
		OutputText string `json:"output_text"`
		Output     []struct {
			Type    string `json:"type"`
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

	text := parsed.OutputText
	if text == "" {
		var sb strings.Builder
		for _, o := range parsed.Output {
			for _, c := range o.Content {
				if c.Text != "" {
					sb.WriteString(c.Text)
				}
			}
		}
		text = sb.String()
	}

	var metrics UsageMetrics
	metrics.OutputBytes = len(text)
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

	respModel := parsed.Model
	if respModel == "" {
		respModel = model
	}
	out := map[string]any{
		"id":      parsed.ID,
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   respModel,
		"choices": []map[string]any{
			{
				"index":         0,
				"message":       map[string]any{"role": "assistant", "content": text},
				"finish_reason": "stop",
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     metrics.PromptTokens,
			"completion_tokens": metrics.CompletionTokens,
			"total_tokens":      metrics.PromptTokens + metrics.CompletionTokens,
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
				contents = append(contents, map[string]any{
					"role":  "model",
					"parts": []map[string]string{{"text": txt}},
				})
			default:
				contents = append(contents, map[string]any{
					"role":  "user",
					"parts": []map[string]string{{"text": txt}},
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
		metrics       UsageMetrics
		msgID         = "chatcmpl-resp-" + strconv.FormatInt(now.UnixNano(), 10)
		sawRole       bool
		finishSent    bool
		finishReason  = "stop"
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
		Type     string `json:"type"`
		Delta    string `json:"delta"`
		Error    *struct {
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

	err := scanSSEEventBytes(nil, r, func(currentEvent, rawData []byte) (bool, error) {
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
