package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

// ============================================================================
// Shared Safe HTTP Client Pool & Upstream Transport Execution
// ============================================================================

type safeHTTPClientPool struct {
	allowPrivateLAN bool
	blockedPorts    []int
	maxIdleConns    int
	custom          *http.Client
	remote          *http.Client
	local           *http.Client
}

func (p *safeHTTPClientPool) rebuild() {
	build := func(isLocal bool) *http.Client {
		policy := netsec.PolicyForProvider(isLocal, p.allowPrivateLAN, p.blockedPorts...)
		tr := netsec.NewSafeTransport(policy)
		if p.maxIdleConns > 0 {
			tr.MaxIdleConns = p.maxIdleConns
		}
		tr.ResponseHeaderTimeout = 120 * time.Second
		// Disable automatic gzip so SSE chunks stream immediately without decompression buffering.
		tr.DisableCompression = true
		return &http.Client{
			Transport:     tr,
			Timeout:       0, // Never impose an overall timeout on streaming reasoning models.
			CheckRedirect: netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects),
		}
	}
	p.remote = build(false)
	p.local = build(true)
}

func (p *safeHTTPClientPool) clientFor(isLocal bool) *http.Client {
	if p.custom != nil {
		return p.custom
	}
	if isLocal {
		return p.local
	}
	return p.remote
}

func (p *safeHTTPClientPool) validateTargetURL(targetURL string, isLocal bool) error {
	if p.custom != nil {
		return nil
	}
	policy := netsec.PolicyForProvider(isLocal, p.allowPrivateLAN, p.blockedPorts...)
	if _, err := policy.ValidateURL(targetURL); err != nil {
		return mapNetsecError(err, false)
	}
	return nil
}

type upstreamJSONCall struct {
	Protocol     string
	Suffix       string
	Body         []byte
	Stream       bool
	ErrorPrefix  string
	Resolved     *ResolvedModel
	APIKey       string
	ExtraHeaders map[string]string
}

// doUpstreamJSON executes a direct JSON POST to an upstream LLM provider via the shared
// SSRF-guarded HTTP pool, normalizing transport/SSRF errors and non-2xx HTTP responses.
func (p *safeHTTPClientPool) doUpstreamJSON(ctx context.Context, call upstreamJSONCall) (*http.Response, error) {
	proto := NormalizeProtocol(call.Protocol)
	targetURL := buildProviderEndpointURL(call.Resolved.Provider.BaseURL, proto, call.Suffix, "")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(call.Body))
	if err != nil {
		return nil, fmt.Errorf("gateway: build %s request: %w", call.ErrorPrefix, err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if call.Stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}
	httpReq.Header.Set("Accept-Encoding", "identity")
	if proto == ProtocolAnthropic {
		httpReq.Header.Set("anthropic-version", defaultAnthropicVersion)
	}
	applyExtraHeaders(httpReq.Header, call.ExtraHeaders)
	applyUpstreamAuthHeaders(httpReq.Header, proto, call.Resolved.Provider.AuthMode, call.APIKey)

	httpResp, err := p.clientFor(call.Resolved.Provider.IsLocal).Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) || errors.Is(err, netsec.ErrCrossOriginRedirect) || errors.Is(err, netsec.ErrTooManyRedirects) {
			return nil, mapNetsecError(err, false)
		}
		return nil, fmt.Errorf("gateway: %s request failed: %w", call.ErrorPrefix, err)
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, maxClientErrorBodyBytes))
		_ = httpResp.Body.Close()
		return nil, formatUpstreamHTTPError(httpResp.StatusCode, errBody)
	}
	return httpResp, nil
}

// classifyProxyTransportError maps netsec SSRF/redirect errors to proxy HTTP error metadata.
func classifyProxyTransportError(err error) (status int, errType, code, msg string, fatal bool) {
	if netsec.IsSSRFBlocked(err) {
		return http.StatusForbidden, "security_error", ErrCodeSSRFBlocked, "upstream target blocked by SSRF policy", true
	}
	if errors.Is(err, netsec.ErrCrossOriginRedirect) || errors.Is(err, netsec.ErrTooManyRedirects) {
		return http.StatusBadGateway, "security_error", ErrCodeProbeRedirect, err.Error(), true
	}
	return http.StatusBadGateway, "upstream_error", "upstream_unreachable", err.Error(), false
}

// ============================================================================
// Shared 6-Dimensional Usage Accounting Core
// ============================================================================

type usageLedgerInput struct {
	OrgID                     string
	UserID                    string
	SpaceID                   string
	ConversationID            string
	RunID                     string
	Source                    string
	Resolved                  *ResolvedModel
	RequestBodyLen            int
	Metrics                   UsageMetrics
	Aborted                   bool
	Latency                   time.Duration
	PromptIncludesCacheCompat bool
	PreReservedMicros         int64
	ReservedAt                time.Time
}

func buildUsageRecord(in usageLedgerInput) UsageRecord {
	promptTokens := in.Metrics.PromptTokens
	completionTokens := in.Metrics.CompletionTokens
	cachedTokens := in.Metrics.CachedTokens
	isEstimated := in.Aborted || !in.Metrics.Exact
	if isEstimated {
		if promptTokens == 0 && in.RequestBodyLen > 0 {
			promptTokens = max(1, (in.RequestBodyLen+3)/4)
		}
		estOut := in.Metrics.EstimatedOutputTokens()
		if completionTokens < estOut {
			completionTokens = estOut
		}
	}

	modelName := in.Resolved.UpstreamModel
	if modelName == "" {
		modelName = in.Resolved.Alias
	}
	currency := in.Resolved.PricingCurrency
	if currency == "" {
		currency = in.Resolved.Provider.PricingCurrency
	}

	return UsageRecord{
		OrgID:                      in.OrgID,
		UserID:                     in.UserID,
		SpaceID:                    in.SpaceID,
		ConversationID:             in.ConversationID,
		RunID:                      in.RunID,
		ProviderID:                 in.Resolved.Provider.ID,
		Model:                      modelName,
		Source:                     in.Source,
		Protocol:                   in.Resolved.Provider.Protocol,
		PromptTokens:               promptTokens,
		CompletionTokens:           completionTokens,
		CachedTokens:               cachedTokens,
		ReasoningTokens:            in.Metrics.ReasoningTokens,
		CacheWrite5mTokens:         in.Metrics.CacheWrite5mTokens,
		CacheWrite1hTokens:         in.Metrics.CacheWrite1hTokens,
		PromptExcludesCache:        in.Metrics.PromptExcludesCache && !in.PromptIncludesCacheCompat,
		PromptIncludesCache:        in.PromptIncludesCacheCompat,
		OriginalCurrency:           currency,
		InputPricePer1MCents:       in.Resolved.InputPricePer1MCents,
		OutputPricePer1MCents:      in.Resolved.OutputPricePer1MCents,
		CachedInputPricePer1MCents: in.Resolved.CachedInputPricePer1MCents,
		PricingOverrides:           in.Resolved.PricingOverrides,
		PreReservedMicros:          in.PreReservedMicros,
		IsEstimated:                isEstimated,
		LatencyMS:                  int(in.Latency.Milliseconds()),
		CreatedAt: func() time.Time {
			if !in.ReservedAt.IsZero() {
				return in.ReservedAt.UTC()
			}
			return time.Now().UTC()
		}(),
	}
}

func recordUsageDetached(reqCtx context.Context, backend ProxyBackend, logger *slog.Logger, rec UsageRecord, logMsg string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(reqCtx), detachedUsageWriteTimeout)
	defer cancel()
	if err := backend.RecordUsage(ctx, rec); err != nil && logger != nil {
		logger.Warn(logMsg,
			"org_id", rec.OrgID,
			"model", rec.Model,
			"is_estimated", rec.IsEstimated,
			"error", err,
		)
	}
}

const maxSSEUsageLineBytes = 1 << 20 // 1 MiB cap prevents OOM on newline-free SSE streams

// usageTracker side-channel parses OpenAI, Responses, Anthropic, and Gemini SSE or JSON payloads
// for 6-dimensional token usage without buffering or delaying response chunks.
type usageTracker struct {
	protocol string
	isSSE    bool

	lineBuf       bytes.Buffer
	lineTruncated bool
	jsonBuf       bytes.Buffer
	currentEvent  string

	metrics        UsageMetrics
	anthroSawStart bool
	anthroSawDelta bool
}

func newUsageTracker(protocol string, isSSE bool) *usageTracker {
	return &usageTracker{
		protocol: NormalizeProtocol(protocol),
		isSSE:    isSSE,
	}
}

func (u *usageTracker) Write(p []byte) {
	if !u.isSSE {
		if u.jsonBuf.Len() < maxJSONUsageCaptureBytes {
			remain := maxJSONUsageCaptureBytes - u.jsonBuf.Len()
			if len(p) > remain {
				u.jsonBuf.Write(p[:remain])
			} else {
				u.jsonBuf.Write(p)
			}
		}
		return
	}

	for len(p) > 0 {
		idx := bytes.IndexByte(p, '\n')
		if u.lineTruncated {
			if idx < 0 {
				return
			}
			u.lineTruncated = false
			p = p[idx+1:]
			continue
		}
		if idx < 0 {
			if u.lineBuf.Len()+len(p) > maxSSEUsageLineBytes {
				u.lineBuf.Reset()
				u.lineTruncated = true
				return
			}
			u.lineBuf.Write(p)
			return
		}
		seg := p[:idx]
		if u.lineBuf.Len() == 0 {
			if len(seg) <= maxSSEUsageLineBytes {
				if len(seg) > 0 && seg[len(seg)-1] == '\r' {
					seg = seg[:len(seg)-1]
				}
				u.processSSELineBytes(seg)
			}
		} else {
			if u.lineBuf.Len()+len(seg) <= maxSSEUsageLineBytes {
				u.lineBuf.Write(seg)
				line := bytes.TrimRight(u.lineBuf.Bytes(), "\r")
				u.processSSELineBytes(line)
			}
			u.lineBuf.Reset()
		}
		p = p[idx+1:]
	}
}

func (u *usageTracker) Finish() {
	if u.isSSE {
		if u.lineTruncated {
			u.lineBuf.Reset()
			u.lineTruncated = false
			return
		}
		if u.lineBuf.Len() > 0 {
			line := bytes.TrimRight(u.lineBuf.Bytes(), "\r\n")
			u.processSSELineBytes(line)
			u.lineBuf.Reset()
		}
		return
	}
	if u.jsonBuf.Len() > 0 {
		u.parseJSONPayload(u.jsonBuf.Bytes())
	}
}

var (
	sseEventPrefixBytes   = []byte("event:")
	sseDataPrefixBytes    = []byte("data:")
	sseDoneBytes          = []byte("[DONE]")
	jsonKeyUsage          = []byte(`"usage"`)
	jsonKeyUsageMetadata  = []byte(`"usageMetadata"`)
	jsonKeyChoices        = []byte(`"choices"`)
	jsonKeyDeltaContent   = []byte(`"content":`)
	jsonKeyDeltaReasoning = []byte(`"reasoning`)
	jsonKeyDeltaToolCalls = []byte(`"tool_calls"`)
)

// scanOpenAIChoiceDeltaContentLen strictly walks top-level JSON structure to extract the exact
// unescaped byte length of choices[*].delta.content without allocating. Any nesting spoofing,
// sibling/unknown usage/reasoning/tool_calls fields, unicode escapes, or malformed JSON returns
// (0, false) so callers fall back to json.Unmarshal.
func scanOpenAIChoiceDeltaContentLen(raw []byte) (int, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return 0, false
	}
	i++
	totalContent := 0
	foundChoices := false
	firstTop := true
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return 0, false
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			return totalContent, foundChoices && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return 0, false
			}
			i = skipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return 0, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return 0, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "usage", "usageMetadata", "response":
			return 0, false
		case "choices":
			if foundChoices || i >= len(raw) || raw[i] != '[' {
				return 0, false
			}
			foundChoices = true
			i++
			firstChoice := true
			for {
				i = skipJSONWS(raw, i)
				if i >= len(raw) {
					return 0, false
				}
				if raw[i] == ']' {
					i++
					break
				}
				if !firstChoice {
					if raw[i] != ',' {
						return 0, false
					}
					i = skipJSONWS(raw, i+1)
				}
				firstChoice = false
				n, nextIdx, ok := scanOpenAIChoiceObject(raw, i)
				if !ok {
					return 0, false
				}
				totalContent += n
				i = nextIdx
			}
		default:
			nextIdx, ok := skipJSONValue(raw, i)
			if !ok {
				return 0, false
			}
			i = nextIdx
		}
	}
}

func scanOpenAIChoiceObject(raw []byte, i int) (int, int, bool) {
	if i >= len(raw) || raw[i] != '{' {
		return 0, 0, false
	}
	i++
	contentLen := 0
	first := true
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return 0, 0, false
		}
		if raw[i] == '}' {
			return contentLen, i + 1, true
		}
		if !first {
			if raw[i] != ',' {
				return 0, 0, false
			}
			i = skipJSONWS(raw, i+1)
		}
		first = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return 0, 0, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return 0, 0, false
		}
		i = skipJSONWS(raw, i+1)
		if string(key) == "delta" {
			n, nextIdx, ok := scanOpenAIDeltaObject(raw, i)
			if !ok {
				return 0, 0, false
			}
			contentLen += n
			i = nextIdx
		} else {
			nextIdx, ok := skipJSONValue(raw, i)
			if !ok {
				return 0, 0, false
			}
			i = nextIdx
		}
	}
}

func scanOpenAIDeltaObject(raw []byte, i int) (int, int, bool) {
	if i >= len(raw) || raw[i] != '{' {
		return 0, 0, false
	}
	i++
	contentLen := 0
	first := true
	for {
		i = skipJSONWS(raw, i)
		if i >= len(raw) {
			return 0, 0, false
		}
		if raw[i] == '}' {
			return contentLen, i + 1, true
		}
		if !first {
			if raw[i] != ',' {
				return 0, 0, false
			}
			i = skipJSONWS(raw, i+1)
		}
		first = false
		key, next, ok := scanJSONSimpleKey(raw, i)
		if !ok {
			return 0, 0, false
		}
		i = skipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return 0, 0, false
		}
		i = skipJSONWS(raw, i+1)
		switch string(key) {
		case "content":
			if i+4 <= len(raw) && bytes.Equal(raw[i:i+4], []byte("null")) {
				i += 4
				continue
			}
			n, nextIdx, ok := scanJSONStringByteLen(raw, i)
			if !ok {
				return 0, 0, false
			}
			contentLen += n
			i = nextIdx
		case "reasoning_content", "reasoning", "tool_calls":
			return 0, 0, false
		default:
			nextIdx, ok := skipJSONValue(raw, i)
			if !ok {
				return 0, 0, false
			}
			i = nextIdx
		}
	}
}

func (u *usageTracker) processSSELineBytes(line []byte) {
	if len(line) == 0 {
		u.currentEvent = ""
		return
	}
	if line[0] == ':' {
		return
	}
	if bytes.HasPrefix(line, sseEventPrefixBytes) {
		u.currentEvent = string(bytes.TrimSpace(line[len(sseEventPrefixBytes):]))
		return
	}
	if !bytes.HasPrefix(line, sseDataPrefixBytes) {
		return
	}
	raw := bytes.TrimSpace(line[len(sseDataPrefixBytes):])
	if len(raw) == 0 || bytes.Equal(raw, sseDoneBytes) {
		return
	}
	// Ultra-fast zero-allocation path strictly for valid OpenAI Chat Completions text delta chunks.
	// Walks exact JSON depth (choices[*].delta.content) so nested/sibling fields cannot spoof OutputBytes.
	if u.isSSE && u.protocol == ProtocolOpenAI &&
		bytes.Contains(raw, jsonKeyChoices) &&
		!bytes.Contains(raw, jsonKeyUsage) &&
		!bytes.Contains(raw, jsonKeyDeltaReasoning) &&
		!bytes.Contains(raw, jsonKeyDeltaToolCalls) &&
		!bytes.Contains(raw, jsonKeyUsageMetadata) {
		if n, ok := scanOpenAIChoiceDeltaContentLen(raw); ok {
			u.metrics.OutputBytes += n
			return
		}
	}
	u.parseJSONPayload(raw)
}

func (u *usageTracker) parseJSONPayload(raw []byte) {
	type responsesUsage struct {
		InputTokens        int `json:"input_tokens"`
		OutputTokens       int `json:"output_tokens"`
		InputTokensDetails *struct {
			CachedTokens int `json:"cached_tokens"`
		} `json:"input_tokens_details"`
		OutputTokensDetails *struct {
			ReasoningTokens int `json:"reasoning_tokens"`
		} `json:"output_tokens_details"`
	}
	var msg struct {
		Type  string `json:"type"`
		Usage *struct {
			rawOpenAIUsage
			rawAnthropicUsage
			InputTokensDetails *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"input_tokens_details"`
			OutputTokensDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
		UsageMetadata *struct {
			PromptTokenCount        int `json:"promptTokenCount"`
			CandidatesTokenCount    int `json:"candidatesTokenCount"`
			CachedContentTokenCount int `json:"cachedContentTokenCount"`
			ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
		} `json:"usageMetadata"`
		Response *struct {
			Usage *responsesUsage `json:"usage"`
		} `json:"response"`
		Choices []struct {
			Delta struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				Reasoning        string `json:"reasoning"`
				ToolCalls        []struct {
					Function struct {
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`
		Message *struct {
			Usage *rawAnthropicUsage `json:"usage"`
		} `json:"message"`
		Delta json.RawMessage `json:"delta"`
	}

	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}

	for _, ch := range msg.Choices {
		u.metrics.OutputBytes += len(ch.Delta.Content) + len(ch.Delta.ReasoningContent) + len(ch.Delta.Reasoning)
		for _, tc := range ch.Delta.ToolCalls {
			u.metrics.OutputBytes += len(tc.Function.Arguments)
		}
	}
	if len(msg.Delta) > 0 {
		trimmedDelta := bytes.TrimSpace(msg.Delta)
		if len(trimmedDelta) > 0 && trimmedDelta[0] == '"' {
			var strDelta string
			if err := json.Unmarshal(trimmedDelta, &strDelta); err == nil {
				u.metrics.OutputBytes += len(strDelta)
			}
		} else if len(trimmedDelta) > 0 && trimmedDelta[0] == '{' {
			var objDelta struct {
				Text        string `json:"text"`
				Thinking    string `json:"thinking"`
				PartialJSON string `json:"partial_json"`
			}
			if err := json.Unmarshal(trimmedDelta, &objDelta); err == nil {
				u.metrics.OutputBytes += len(objDelta.Text) + len(objDelta.Thinking) + len(objDelta.PartialJSON)
			}
		}
	}

	if msg.UsageMetadata != nil {
		u.metrics.PromptTokens = msg.UsageMetadata.PromptTokenCount
		u.metrics.CompletionTokens = msg.UsageMetadata.CandidatesTokenCount
		u.metrics.CachedTokens = msg.UsageMetadata.CachedContentTokenCount
		u.metrics.ReasoningTokens = msg.UsageMetadata.ThoughtsTokenCount
		u.metrics.Exact = true
		return
	}

	evType := msg.Type
	if evType == "" {
		evType = u.currentEvent
	}

	if evType == "message_start" && msg.Message != nil && msg.Message.Usage != nil {
		msg.Message.Usage.ApplyStartTo(&u.metrics)
		u.anthroSawStart = true
		return
	}
	if evType == "message_delta" && msg.Usage != nil {
		msg.Usage.rawAnthropicUsage.ApplyDeltaTo(&u.metrics)
		u.anthroSawDelta = true
		return
	}

	if msg.Response != nil && msg.Response.Usage != nil {
		ru := msg.Response.Usage
		u.metrics.PromptTokens = ru.InputTokens
		u.metrics.CompletionTokens = ru.OutputTokens
		if ru.InputTokensDetails != nil && ru.InputTokensDetails.CachedTokens > u.metrics.CachedTokens {
			u.metrics.CachedTokens = ru.InputTokensDetails.CachedTokens
		}
		if ru.OutputTokensDetails != nil && ru.OutputTokensDetails.ReasoningTokens > u.metrics.ReasoningTokens {
			u.metrics.ReasoningTokens = ru.OutputTokensDetails.ReasoningTokens
		}
		u.metrics.Exact = true
		return
	}

	if msg.Usage != nil {
		if u.protocol == ProtocolAnthropic && !u.isSSE {
			msg.Usage.rawAnthropicUsage.ApplyStartTo(&u.metrics)
			u.metrics.CompletionTokens = msg.Usage.OutputTokens
			u.anthroSawStart = true
			u.anthroSawDelta = true
			return
		}
		if msg.Usage.PromptTokens > 0 || msg.Usage.CompletionTokens > 0 {
			msg.Usage.rawOpenAIUsage.ApplyTo(&u.metrics)
		} else if msg.Usage.InputTokens > 0 || msg.Usage.OutputTokens > 0 {
			u.metrics.PromptTokens = msg.Usage.InputTokens
			u.metrics.CompletionTokens = msg.Usage.OutputTokens
			if msg.Usage.InputTokensDetails != nil {
				u.metrics.CachedTokens = msg.Usage.InputTokensDetails.CachedTokens
			}
			if msg.Usage.OutputTokensDetails != nil {
				u.metrics.ReasoningTokens = msg.Usage.OutputTokensDetails.ReasoningTokens
			}
			u.metrics.Exact = true
		}
	}
}

// Metrics returns unified 6-dimensional usage counters.
func (u *usageTracker) Metrics() UsageMetrics {
	m := u.metrics
	if u.protocol == ProtocolAnthropic {
		m.PromptTokens = u.metrics.PromptTokens + u.metrics.CacheWrite5mTokens + u.metrics.CacheWrite1hTokens + u.metrics.CachedTokens
		m.PromptExcludesCache = false
		m.Exact = u.anthroSawStart && u.anthroSawDelta
	}
	return m
}

// ============================================================================
// Single-Pass JSON Request Pipeline (Model Extract + PII Guard + Rewrite + Translate)
// ============================================================================

// parsedRequestBody holds an incoming request body decoded at most once into a map[string]any,
// so model extraction, L0 PII Guard, rewrite profiles, compat flags, and cross-protocol
// translation operate on the same in-memory AST without repeated json.Unmarshal / json.Marshal.
type parsedRequestBody struct {
	raw     []byte
	obj     map[string]any
	mutated bool // true when obj diverges from raw (e.g. PII redaction applied)
	decErr  error
}

func parseRequestBodyOnce(raw []byte) *parsedRequestBody {
	p := &parsedRequestBody{raw: raw}
	if len(bytes.TrimSpace(raw)) == 0 {
		return p
	}
	obj, err := decodeJSONMap(raw)
	if err != nil {
		p.decErr = err
		return p
	}
	p.obj = obj
	return p
}

func (p *parsedRequestBody) extractModel(r *http.Request, protocol, suffix string) string {
	if p != nil && p.obj != nil {
		if m, ok := p.obj["model"].(string); ok && strings.TrimSpace(m) != "" {
			return strings.TrimSpace(m)
		}
	}
	if protocol == ProtocolGemini {
		if idx := strings.Index(suffix, "/models/"); idx >= 0 {
			rest := suffix[idx+len("/models/"):]
			if colon := strings.IndexByte(rest, ':'); colon > 0 {
				return strings.TrimSpace(rest[:colon])
			}
		}
	}
	if r != nil {
		return strings.TrimSpace(r.Header.Get("X-FDBase-Model"))
	}
	return ""
}

func (p *parsedRequestBody) applyPIIGuard(mode string) ([]PIIFinding, map[string]string, bool, error) {
	if p == nil || p.obj == nil {
		return nil, nil, false, nil
	}
	redacted, findings, restoreMap, routeLocal, err := applyPIIGuardMap(p.obj, mode)
	if err != nil {
		return findings, nil, false, err
	}
	if redacted {
		p.mutated = true
	}
	return findings, restoreMap, routeLocal, nil
}

type preparedOutbound struct {
	targetProtocol string
	targetSuffix   string
	rawQuery       string
	transMode      translationMode

	obj      map[string]any
	rawBytes []byte // non-nil when original raw bytes can be forwarded unchanged
	encoded  []byte // lazily marshaled from obj on first bytes() call
}

func (o *preparedOutbound) bytes() ([]byte, error) {
	if o.encoded != nil {
		return o.encoded, nil
	}
	if o.obj == nil {
		return o.rawBytes, nil
	}
	b, err := json.Marshal(o.obj)
	if err != nil {
		return nil, err
	}
	o.encoded = b
	return b, nil
}

func (o *preparedOutbound) bodyAny() (any, error) {
	if o.obj != nil {
		return o.obj, nil
	}
	if len(bytes.TrimSpace(o.rawBytes)) == 0 {
		return nil, nil
	}
	var v any
	if err := json.Unmarshal(o.rawBytes, &v); err != nil {
		return nil, err
	}
	return v, nil
}

// prepareOutbound transforms the single-pass parsed request for a specific candidate without
// intermediate JSON round-trips. When cloneBeforeMutate is true (multiple failover candidates),
// same-protocol in-place mutations operate on an in-memory clone so subsequent candidates see
// the clean post-PII request.
func (p *parsedRequestBody) prepareOutbound(
	cand *ResolvedModel,
	clientProtocol, suffix, rawQuery string,
	cloneBeforeMutate bool,
	isNodeTunnel bool,
) (preparedOutbound, error) {
	targetProtocol := NormalizeProtocol(cand.Provider.Protocol)
	if targetProtocol == "" {
		targetProtocol = clientProtocol
	}

	out := preparedOutbound{
		targetProtocol: targetProtocol,
		targetSuffix:   suffix,
		rawQuery:       rawQuery,
		transMode:      translateNone,
	}

	isChatCompletions := clientProtocol == ProtocolOpenAI &&
		(suffix == "/chat/completions" || strings.HasSuffix(suffix, "/chat/completions"))
	isAnthropicMessages := clientProtocol == ProtocolAnthropic &&
		(suffix == "/messages" || strings.HasSuffix(suffix, "/messages"))

	switch {
	case isChatCompletions && targetProtocol == ProtocolAnthropic:
		if p.obj == nil {
			return out, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat request JSON").WithCause(p.decErr)
		}
		translated, _ := translateOpenAIChatToAnthropicMap(p.obj, cand.UpstreamModel)
		out.obj = translated
		out.targetSuffix = "/messages"
		out.transMode = translateAnthropicToOpenAIChat
		return out, nil

	case isAnthropicMessages && targetProtocol == ProtocolOpenAI:
		if p.obj == nil {
			return out, NewGatewayError(ErrCodeInvalidAPI, "invalid Anthropic request JSON").WithCause(p.decErr)
		}
		translated, _ := translateAnthropicToOpenAIChatMap(p.obj, cand.UpstreamModel)
		out.obj = translated
		out.targetSuffix = "/chat/completions"
		out.transMode = translateOpenAIChatToAnthropic
		return out, nil

	case !isNodeTunnel && isChatCompletions && targetProtocol == ProtocolOpenAIResponses:
		if p.obj == nil {
			return out, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(p.decErr)
		}
		translated, _ := translateOpenAIChatToResponsesMap(p.obj, cand.UpstreamModel)
		out.obj = translated
		out.targetSuffix = "/responses"
		out.transMode = translateResponsesToOpenAIChat
		return out, nil

	case !isNodeTunnel && isChatCompletions && targetProtocol == ProtocolGemini:
		if p.obj == nil {
			return out, NewGatewayError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(p.decErr)
		}
		translated, stream := translateOpenAIChatToGeminiMap(p.obj, cand.UpstreamModel)
		out.obj = translated
		cleanModel := strings.TrimPrefix(cand.UpstreamModel, "models/")
		if stream {
			out.targetSuffix = "/models/" + cleanModel + ":streamGenerateContent"
			if out.rawQuery == "" {
				out.rawQuery = "alt=sse"
			} else if !strings.Contains(out.rawQuery, "alt=") {
				out.rawQuery += "&alt=sse"
			}
		} else {
			out.targetSuffix = "/models/" + cleanModel + ":generateContent"
		}
		out.transMode = translateGeminiToOpenAIChat
		return out, nil
	}

	// Same-protocol native passthrough.
	if targetProtocol == ProtocolGemini && cand.UpstreamModel != "" {
		out.targetSuffix = rewriteGeminiModelSuffix(out.targetSuffix, cand.UpstreamModel)
	}
	if len(bytes.TrimSpace(p.raw)) == 0 {
		out.rawBytes = p.raw
		return out, nil
	}
	if p.obj == nil {
		// Non-JSON or malformed JSON body: surface error if rewrite profile requires JSON object.
		if !isNodeTunnel && normalizeRewriteProfile(cand.Provider.GatewayRewriteProfile) != "" {
			return out, fmt.Errorf("gateway: compat decode request body: %w", p.decErr)
		}
		out.rawBytes = p.raw
		return out, nil
	}

	needModelReplace := cand.UpstreamModel != "" && targetProtocol != ProtocolGemini
	if needModelReplace {
		if cur, ok := p.obj["model"].(string); ok && cur == cand.UpstreamModel {
			needModelReplace = false
		}
	}
	normProfile := ""
	if !isNodeTunnel {
		normProfile = normalizeRewriteProfile(cand.Provider.GatewayRewriteProfile)
	}
	hasCompatFlags := !isNodeTunnel && len(cand.Provider.CompatFlags) > 0

	// Inject stream_options.include_usage=true on OpenAI chat streams (respecting compat_flags.supportsUsageInStreaming)
	// so upstream providers emit exact terminal token usage instead of falling back to rough byte estimation.
	needIncludeUsage := false
	if targetProtocol == ProtocolOpenAI && isChatCompletions {
		if stream, _ := p.obj["stream"].(bool); stream {
			allowStreamUsage := true
			if v, ok := cand.Provider.CompatFlags["supportsUsageInStreaming"].(bool); ok && !v {
				allowStreamUsage = false
			}
			if allowStreamUsage {
				if rawOpts, ok := p.obj["stream_options"].(map[string]any); ok {
					if _, exists := rawOpts["include_usage"]; !exists {
						needIncludeUsage = true
					}
				} else if p.obj["stream_options"] == nil {
					needIncludeUsage = true
				}
			}
		}
	}

	if !p.mutated && !needModelReplace && normProfile == "" && !hasCompatFlags && !needIncludeUsage {
		// Zero-copy fast path: forward original raw bytes without re-marshaling.
		out.rawBytes = p.raw
		if isNodeTunnel {
			out.obj = p.obj
		}
		return out, nil
	}

	workObj := p.obj
	if cloneBeforeMutate && (needModelReplace || normProfile != "" || hasCompatFlags || needIncludeUsage) {
		workObj = cloneJSONMap(p.obj)
	}

	mutated := p.mutated
	if needModelReplace && replaceModelInMap(workObj, cand.UpstreamModel) {
		mutated = true
	}
	if needIncludeUsage {
		if rawOpts, ok := workObj["stream_options"].(map[string]any); ok {
			if _, exists := rawOpts["include_usage"]; !exists {
				rawOpts["include_usage"] = true
				mutated = true
			}
		} else if workObj["stream_options"] == nil {
			workObj["stream_options"] = map[string]any{"include_usage": true}
			mutated = true
		}
	}
	if normProfile != "" && rewriteProfileMap(normProfile, workObj, RewriteOptions{}) {
		mutated = true
	}
	if hasCompatFlags && applyCompatFlagsMap(targetProtocol, cand.Provider.CompatFlags, workObj) {
		mutated = true
	}

	if mutated || isNodeTunnel {
		out.obj = workObj
	} else {
		out.rawBytes = p.raw
	}
	return out, nil
}

func cloneJSONMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = cloneJSONValue(v)
	}
	return dst
}

func cloneJSONValue(v any) any {
	switch tv := v.(type) {
	case map[string]any:
		return cloneJSONMap(tv)
	case []any:
		cp := make([]any, len(tv))
		for i, item := range tv {
			cp[i] = cloneJSONValue(item)
		}
		return cp
	default:
		return v
	}
}

// rewriteGeminiModelSuffix rewrites `/models/<alias>:generateContent` (or `/models/<alias>...`)
// to use the resolved upstreamModel while preserving any prefix and `:action` suffix.
func rewriteGeminiModelSuffix(suffix, upstreamModel string) string {
	cleanModel := strings.TrimPrefix(strings.TrimSpace(upstreamModel), "models/")
	if cleanModel == "" {
		return suffix
	}
	const marker = "/models/"
	idx := strings.Index(suffix, marker)
	if idx < 0 {
		return suffix
	}
	rest := suffix[idx+len(marker):]
	if rest == "" {
		return suffix
	}
	end := len(rest)
	for i := 0; i < len(rest); i++ {
		if rest[i] == ':' || rest[i] == '/' || rest[i] == '?' {
			end = i
			break
		}
	}
	return suffix[:idx+len(marker)] + cleanModel + rest[end:]
}
