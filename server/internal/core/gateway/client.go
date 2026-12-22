package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// ErrNoUsableModel indicates no enabled model provider with credentials (or local runtime)
// is available for the requested organization/space.
var ErrNoUsableModel = fmt.Errorf("%w: no usable model provider configured", ErrModelNotFound)

const (
	defaultClientMaxTokens     = 4096
	maxClientErrorBodyBytes    = 8 * 1024
	maxClientSSELineBytes      = 4 << 20 // 4 MiB per SSE frame
	maxClientEmbeddingRespSize = 32 << 20
)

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

// ChatMessage represents a single turn in a multi-turn LLM conversation.
type ChatMessage struct {
	Role             string         `json:"role"` // system | user | assistant | tool
	Content          string         `json:"content,omitempty"`
	ReasoningContent string         `json:"reasoning_content,omitempty"`
	Name             string         `json:"name,omitempty"`
	ToolCallID       string         `json:"tool_call_id,omitempty"`
	ToolCalls        []ChatToolCall `json:"tool_calls,omitempty"`
}

// ChatToolDef describes a callable tool exposed to the LLM.
type ChatToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

// ChatRequest configures a direct control-plane chat completion call via the Model Gateway.
type ChatRequest struct {
	OrgID          string
	SpaceID        string
	UserID         string
	ConversationID string
	RunID          string
	ModelAlias     string
	Messages       []ChatMessage
	Tools          []ChatToolDef
	MaxTokens      int
	Temperature    *float64
	Source         string
	Stream         bool
}

// ChatDelta carries incremental streamed tokens from an upstream LLM.
type ChatDelta struct {
	ThinkingDelta string
	TextDelta     string
}

// ChatUsage summarizes token accounting and estimated cost for an LLM call.
type ChatUsage struct {
	PromptTokens       int    `json:"prompt_tokens"`
	CompletionTokens   int    `json:"completion_tokens"`
	CachedTokens       int    `json:"cached_tokens,omitempty"`
	TotalTokens        int    `json:"total_tokens"`
	EstimatedCostCents int64  `json:"estimated_cost_cents,omitempty"`
	Model              string `json:"model,omitempty"`
	ProviderSlug       string `json:"provider_slug,omitempty"`
}

// ChatResponse is the assembled terminal output of a chat completion call.
type ChatResponse struct {
	Content          string
	ReasoningContent string
	ToolCalls        []ChatToolCall
	FinishReason     string
	Usage            ChatUsage
}

// EmbedRequest configures a batch text embedding call through the Model Gateway.
type EmbedRequest struct {
	OrgID      string
	SpaceID    string
	ModelAlias string
	Texts      []string
	Dimensions int
}

// EmbedResponse returns normalized float32 embedding vectors ordered identically to EmbedRequest.Texts.
type EmbedResponse struct {
	Embeddings [][]float32
	Model      string
	Dim        int
	Usage      ChatUsage
}

// ClientConfig configures SSRF network boundaries for the direct control-plane Gateway Client.
type ClientConfig struct {
	AllowPrivateLAN bool
	BlockedPorts    []int
}

// ClientOption customizes a Gateway Client.
type ClientOption func(*Client)

// WithClientConfig configures SSRF policy settings for Client outbound transports.
func WithClientConfig(cfg ClientConfig) ClientOption {
	return func(cl *Client) {
		cl.cfg = cfg
		cl.rebuildSafeClients()
	}
}

// WithClientAllowPrivateLAN configures whether non-local providers may dial RFC1918 / Tailnet targets.
func WithClientAllowPrivateLAN(allow bool) ClientOption {
	return func(cl *Client) {
		cl.cfg.AllowPrivateLAN = allow
		cl.rebuildSafeClients()
	}
}

// WithClientBlockedPorts configures destination ports denied on loopback/private targets.
func WithClientBlockedPorts(ports ...int) ClientOption {
	return func(cl *Client) {
		cl.cfg.BlockedPorts = append([]int(nil), ports...)
		cl.rebuildSafeClients()
	}
}

// WithClientHTTP overrides the upstream http.Client used by Client.
func WithClientHTTP(c *http.Client) ClientOption {
	return func(cl *Client) {
		if c != nil {
			cl.customHTTPClient = c
		}
	}
}

// WithClientLogger overrides the logger used by Client.
func WithClientLogger(l *slog.Logger) ClientOption {
	return func(cl *Client) {
		if l != nil {
			cl.logger = l
		}
	}
}

// WithAllowEnvFallback controls whether Client falls back to OPENAI_API_KEY / ANTHROPIC_API_KEY /
// MINIMAX_API_KEY environment variables when no DB provider is configured (default: true).
func WithAllowEnvFallback(allow bool) ClientOption {
	return func(cl *Client) {
		cl.allowEnvFallback = allow
	}
}

// Client executes control-plane LLM chat completions (OpenAI-compatible & Anthropic) and
// embeddings using decrypted organization credentials resolved from the Model Gateway backend.
// Decrypted keys never leave control-plane memory and all outbound traffic is SSRF-guarded via netsec.
type Client struct {
	backend          ProxyBackend
	cfg              ClientConfig
	customHTTPClient *http.Client
	remoteHTTPClient *http.Client
	localHTTPClient  *http.Client
	logger           *slog.Logger
	allowEnvFallback bool
}

// NewClient constructs a control-plane Gateway Client backed by netsec.NewSafeTransport.
func NewClient(backend ProxyBackend, opts ...ClientOption) *Client {
	cl := &Client{
		backend:          backend,
		logger:           slog.Default(),
		allowEnvFallback: true,
	}
	cl.rebuildSafeClients()
	for _, opt := range opts {
		if opt != nil {
			opt(cl)
		}
	}
	return cl
}

func (c *Client) rebuildSafeClients() {
	build := func(isLocal bool) *http.Client {
		policy := netsec.PolicyForProvider(isLocal, c.cfg.AllowPrivateLAN, c.cfg.BlockedPorts...)
		tr := netsec.NewSafeTransport(policy)
		tr.MaxIdleConns = 64
		tr.ResponseHeaderTimeout = 120 * time.Second
		tr.DisableCompression = true
		return &http.Client{
			Transport:     tr,
			Timeout:       0, // Rely on caller ctx for long reasoning streams.
			CheckRedirect: netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects),
		}
	}
	c.remoteHTTPClient = build(false)
	c.localHTTPClient = build(true)
}

func (c *Client) httpClientFor(isLocal bool) *http.Client {
	if c.customHTTPClient != nil {
		return c.customHTTPClient
	}
	if isLocal {
		return c.localHTTPClient
	}
	return c.remoteHTTPClient
}

// ResolveUsableModel resolves an enabled provider and model respecting space local_only policy
// and ensuring credentials exist (or provider is local). Returns ErrNoUsableModel when none is configured.
func (c *Client) ResolveUsableModel(ctx context.Context, orgID, spaceID, protocol, aliasOrModel string) (*ResolvedModel, error) {
	if c == nil {
		return nil, ErrNoUsableModel
	}

	localOnly := false
	if c.backend != nil && strings.TrimSpace(spaceID) != "" {
		policy, err := c.backend.SpaceModelPolicy(ctx, spaceID)
		if err != nil {
			return nil, fmt.Errorf("gateway: check space policy: %w", err)
		}
		localOnly = strings.EqualFold(strings.TrimSpace(policy), ModelPolicyLocalOnly)
	}

	if c.backend != nil && strings.TrimSpace(orgID) != "" {
		resolved, err := c.backend.ResolveModelForProtocol(ctx, orgID, protocol, aliasOrModel)
		if err == nil && resolved != nil {
			if localOnly && !resolved.Provider.IsLocal {
				return nil, ErrLocalOnlyViolation
			}
			if !resolved.Provider.IsLocal && strings.TrimSpace(resolved.APIKey) == "" {
				return nil, ErrNoUsableModel
			}
			cp := *resolved
			cp.UpstreamModel = normalizeResolvedModelName(&cp, aliasOrModel)
			return &cp, nil
		}
		if err != nil && !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrModelNotFound) {
			return nil, err
		}
	}

	if c.allowEnvFallback && !localOnly {
		if envModel := resolveEnvFallbackModel(protocol, aliasOrModel); envModel != nil {
			return envModel, nil
		}
	}

	return nil, ErrNoUsableModel
}

// HasUsableModel reports whether a usable chat model provider is available for (orgID, spaceID, modelAlias).
func (c *Client) HasUsableModel(ctx context.Context, orgID, spaceID, modelAlias string) bool {
	if c == nil {
		return false
	}
	_, err := c.ResolveUsableModel(ctx, orgID, spaceID, "", modelAlias)
	return err == nil
}

// ChatCompletion executes a non-streaming (or buffered) chat completion and returns the full response.
func (c *Client) ChatCompletion(ctx context.Context, req ChatRequest) (ChatResponse, error) {
	req.Stream = false
	return c.StreamChatCompletion(ctx, req, nil)
}

// StreamChatCompletion resolves the target provider, streams chat completion tokens via onDelta,
// handles both OpenAI-compatible and Anthropic protocols, applies compat request rewriting,
// and records usage in the gateway ledger.
func (c *Client) StreamChatCompletion(ctx context.Context, req ChatRequest, onDelta func(ChatDelta)) (ChatResponse, error) {
	if c == nil {
		return ChatResponse{}, ErrNoUsableModel
	}
	if err := ctx.Err(); err != nil {
		return ChatResponse{}, err
	}

	resolved, err := c.ResolveUsableModel(ctx, req.OrgID, req.SpaceID, "", req.ModelAlias)
	if err != nil {
		return ChatResponse{}, err
	}

	stream := req.Stream || onDelta != nil
	start := time.Now()
	var resp ChatResponse
	if strings.EqualFold(strings.TrimSpace(resolved.Provider.Protocol), ProtocolAnthropic) {
		resp, err = c.doAnthropicChat(ctx, resolved, req, stream, onDelta)
	} else {
		resp, err = c.doOpenAIChat(ctx, resolved, req, stream, onDelta)
	}
	if err != nil {
		return ChatResponse{}, err
	}

	resp.Usage.Model = resolved.UpstreamModel
	resp.Usage.ProviderSlug = resolved.Provider.Slug
	resp.Usage.TotalTokens = resp.Usage.PromptTokens + resp.Usage.CompletionTokens
	resp.Usage.EstimatedCostCents = estimateCostCents(resolved, resp.Usage.PromptTokens, resp.Usage.CompletionTokens, resp.Usage.CachedTokens)

	c.recordUsageBestEffort(ctx, req, resolved, resp.Usage, time.Since(start))
	return resp, nil
}

// Embed computes vector embeddings for req.Texts via an OpenAI-compatible /embeddings endpoint.
func (c *Client) Embed(ctx context.Context, req EmbedRequest) (EmbedResponse, error) {
	if c == nil {
		return EmbedResponse{}, ErrNoUsableModel
	}
	if err := ctx.Err(); err != nil {
		return EmbedResponse{}, err
	}
	if len(req.Texts) == 0 {
		return EmbedResponse{Embeddings: [][]float32{}}, nil
	}

	alias := strings.TrimSpace(req.ModelAlias)
	if alias == "" {
		alias = "embedding"
	}

	resolved, err := c.ResolveUsableModel(ctx, req.OrgID, req.SpaceID, ProtocolOpenAI, alias)
	if err != nil {
		return EmbedResponse{}, err
	}
	if strings.EqualFold(resolved.Provider.Protocol, ProtocolAnthropic) {
		return EmbedResponse{}, fmt.Errorf("%w: anthropic provider does not support OpenAI /embeddings", ErrNoUsableModel)
	}

	modelName := strings.TrimSpace(resolved.UpstreamModel)
	if modelName == "" || strings.EqualFold(modelName, "embedding") {
		modelName = pickEmbeddingModelFromProvider(resolved.Provider)
	}
	if modelName == "" {
		return EmbedResponse{}, fmt.Errorf("%w: no embedding model name configured", ErrNoUsableModel)
	}

	payload := map[string]any{
		"model": modelName,
		"input": req.Texts,
	}
	dim := req.Dimensions
	if dim <= 0 && resolved.EmbeddingDim > 0 {
		dim = resolved.EmbeddingDim
	}
	if dim > 0 && supportsDimensionsParam(modelName) {
		payload["dimensions"] = dim
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return EmbedResponse{}, fmt.Errorf("gateway: marshal embedding request: %w", err)
	}

	targetURL := buildUpstreamURL(resolved.Provider.BaseURL, ProtocolOpenAI, "/embeddings", "")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return EmbedResponse{}, fmt.Errorf("gateway: build embedding request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	applyExtraHeaders(httpReq.Header, resolved.ExtraHeaders)
	if key := firstAPIKey(resolved.APIKey); key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}

	start := time.Now()
	httpResp, err := c.httpClientFor(resolved.Provider.IsLocal).Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return EmbedResponse{}, mapNetsecError(err, false)
		}
		return EmbedResponse{}, fmt.Errorf("gateway: embedding request failed: %w", err)
	}
	defer httpResp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(httpResp.Body, maxClientEmbeddingRespSize))
	if err != nil {
		return EmbedResponse{}, fmt.Errorf("gateway: read embedding response: %w", err)
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return EmbedResponse{}, formatUpstreamHTTPError(httpResp.StatusCode, respBytes)
	}

	var parsed struct {
		Model string `json:"model"`
		Data  []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
		Usage struct {
			PromptTokens int `json:"prompt_tokens"`
			TotalTokens  int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(respBytes, &parsed); err != nil {
		return EmbedResponse{}, fmt.Errorf("gateway: decode embedding response: %w", err)
	}
	if len(parsed.Data) != len(req.Texts) {
		return EmbedResponse{}, fmt.Errorf("gateway: embedding response count mismatch: got %d, want %d", len(parsed.Data), len(req.Texts))
	}

	sort.Slice(parsed.Data, func(i, j int) bool {
		return parsed.Data[i].Index < parsed.Data[j].Index
	})

	vectors := make([][]float32, len(parsed.Data))
	outDim := 0
	for i, item := range parsed.Data {
		if len(item.Embedding) == 0 {
			return EmbedResponse{}, fmt.Errorf("gateway: empty embedding vector at index %d", i)
		}
		if outDim == 0 {
			outDim = len(item.Embedding)
		} else if len(item.Embedding) != outDim {
			return EmbedResponse{}, fmt.Errorf("gateway: inconsistent embedding dimension at index %d (%d != %d)", i, len(item.Embedding), outDim)
		}
		vectors[i] = item.Embedding
	}

	outModel := strings.TrimSpace(parsed.Model)
	if outModel == "" {
		outModel = modelName
	}

	usage := ChatUsage{
		PromptTokens: parsed.Usage.PromptTokens,
		TotalTokens:  parsed.Usage.TotalTokens,
		Model:        outModel,
		ProviderSlug: resolved.Provider.Slug,
	}
	if usage.PromptTokens == 0 && usage.TotalTokens > 0 {
		usage.PromptTokens = usage.TotalTokens
	}
	c.recordUsageBestEffort(ctx, ChatRequest{
		OrgID:   req.OrgID,
		SpaceID: req.SpaceID,
		Source:  "kb_embedder",
	}, resolved, usage, time.Since(start))

	return EmbedResponse{
		Embeddings: vectors,
		Model:      outModel,
		Dim:        outDim,
		Usage:      usage,
	}, nil
}

func (c *Client) doOpenAIChat(
	ctx context.Context,
	resolved *ResolvedModel,
	req ChatRequest,
	stream bool,
	onDelta func(ChatDelta),
) (ChatResponse, error) {
	messages := make([]map[string]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		entry := map[string]any{
			"role": m.Role,
		}
		if m.Content != "" || len(m.ToolCalls) == 0 {
			entry["content"] = m.Content
		}
		if m.ReasoningContent != "" {
			entry["reasoning_content"] = m.ReasoningContent
		}
		if m.Name != "" {
			entry["name"] = m.Name
		}
		if m.ToolCallID != "" {
			entry["tool_call_id"] = m.ToolCallID
		}
		if len(m.ToolCalls) > 0 {
			entry["tool_calls"] = m.ToolCalls
		}
		messages = append(messages, entry)
	}

	payload := map[string]any{
		"model":    resolved.UpstreamModel,
		"messages": messages,
		"stream":   stream,
	}
	if stream {
		payload["stream_options"] = map[string]any{"include_usage": true}
	}
	if req.MaxTokens > 0 {
		payload["max_tokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		payload["temperature"] = *req.Temperature
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			params := t.Parameters
			if len(bytes.TrimSpace(params)) == 0 || !json.Valid(params) {
				params = json.RawMessage(`{"type":"object","properties":{}}`)
			}
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  json.RawMessage(params),
				},
			})
		}
		payload["tools"] = tools
		payload["tool_choice"] = "auto"
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: marshal openai request: %w", err)
	}
	if resolved.Provider.GatewayRewriteProfile != "" {
		if rewritten, rErr := RewriteRequest(resolved.Provider.GatewayRewriteProfile, bodyBytes); rErr == nil {
			bodyBytes = rewritten
		}
	}

	targetURL := buildUpstreamURL(resolved.Provider.BaseURL, ProtocolOpenAI, "/chat/completions", "")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: build openai request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}
	httpReq.Header.Set("Accept-Encoding", "identity")
	applyExtraHeaders(httpReq.Header, resolved.ExtraHeaders)
	if key := firstAPIKey(resolved.APIKey); key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}

	httpResp, err := c.httpClientFor(resolved.Provider.IsLocal).Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return ChatResponse{}, mapNetsecError(err, false)
		}
		return ChatResponse{}, fmt.Errorf("gateway: openai request failed: %w", err)
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, maxClientErrorBodyBytes))
		return ChatResponse{}, formatUpstreamHTTPError(httpResp.StatusCode, errBody)
	}

	ct := strings.ToLower(httpResp.Header.Get("Content-Type"))
	if !stream || (strings.Contains(ct, "application/json") && !strings.Contains(ct, "text/event-stream")) {
		return parseOpenAINonStreamResponse(httpResp.Body, onDelta)
	}
	return parseOpenAIStreamResponse(ctx, httpResp.Body, onDelta)
}

func parseOpenAINonStreamResponse(r io.Reader, onDelta func(ChatDelta)) (ChatResponse, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxJSONUsageCaptureBytes))
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: read openai response: %w", err)
	}
	var parsed struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content          string         `json:"content"`
				ReasoningContent string         `json:"reasoning_content"`
				Reasoning        string         `json:"reasoning"`
				ToolCalls        []ChatToolCall `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens         int `json:"prompt_tokens"`
			CompletionTokens     int `json:"completion_tokens"`
			PromptCacheHitTokens int `json:"prompt_cache_hit_tokens"`
			PromptTokensDetails  *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"prompt_tokens_details"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: decode openai response: %w", err)
	}

	var out ChatResponse
	if len(parsed.Choices) > 0 {
		ch := parsed.Choices[0]
		out.Content = ch.Message.Content
		out.ReasoningContent = ch.Message.ReasoningContent
		if out.ReasoningContent == "" {
			out.ReasoningContent = ch.Message.Reasoning
		}
		out.ToolCalls = ch.Message.ToolCalls
		out.FinishReason = ch.FinishReason
	}
	if parsed.Usage != nil {
		out.Usage.PromptTokens = parsed.Usage.PromptTokens
		out.Usage.CompletionTokens = parsed.Usage.CompletionTokens
		cached := parsed.Usage.PromptCacheHitTokens
		if parsed.Usage.PromptTokensDetails != nil && parsed.Usage.PromptTokensDetails.CachedTokens > cached {
			cached = parsed.Usage.PromptTokensDetails.CachedTokens
		}
		out.Usage.CachedTokens = cached
	}
	if onDelta != nil {
		if out.ReasoningContent != "" {
			onDelta(ChatDelta{ThinkingDelta: out.ReasoningContent})
		}
		if out.Content != "" {
			onDelta(ChatDelta{TextDelta: out.Content})
		}
	}
	return out, nil
}

func parseOpenAIStreamResponse(ctx context.Context, r io.Reader, onDelta func(ChatDelta)) (ChatResponse, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), maxClientSSELineBytes)

	var (
		contentBuf   strings.Builder
		reasoningBuf strings.Builder
		finishReason string
		usage        ChatUsage
	)
	type partialTC struct {
		id   string
		typ  string
		name string
		args strings.Builder
	}
	toolCallMap := make(map[int]*partialTC)

	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return ChatResponse{}, err
		}
		line := strings.TrimRight(scanner.Text(), "\r")
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" {
			continue
		}
		if data == "[DONE]" {
			break
		}

		var chunk struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens         int `json:"prompt_tokens"`
				CompletionTokens     int `json:"completion_tokens"`
				PromptCacheHitTokens int `json:"prompt_cache_hit_tokens"`
				PromptTokensDetails  *struct {
					CachedTokens int `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}

		if chunk.Usage != nil {
			usage.PromptTokens = chunk.Usage.PromptTokens
			usage.CompletionTokens = chunk.Usage.CompletionTokens
			cached := chunk.Usage.PromptCacheHitTokens
			if chunk.Usage.PromptTokensDetails != nil && chunk.Usage.PromptTokensDetails.CachedTokens > cached {
				cached = chunk.Usage.PromptTokensDetails.CachedTokens
			}
			usage.CachedTokens = cached
		}

		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				finishReason = ch.FinishReason
			}
			think := ch.Delta.ReasoningContent
			if think == "" {
				think = ch.Delta.Reasoning
			}
			if think != "" {
				reasoningBuf.WriteString(think)
				if onDelta != nil {
					onDelta(ChatDelta{ThinkingDelta: think})
				}
			}
			if ch.Delta.Content != "" {
				contentBuf.WriteString(ch.Delta.Content)
				if onDelta != nil {
					onDelta(ChatDelta{TextDelta: ch.Delta.Content})
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				acc := toolCallMap[tc.Index]
				if acc == nil {
					acc = &partialTC{typ: "function"}
					toolCallMap[tc.Index] = acc
				}
				if tc.ID != "" {
					acc.id = tc.ID
				}
				if tc.Type != "" {
					acc.typ = tc.Type
				}
				if tc.Function.Name != "" {
					acc.name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					acc.args.WriteString(tc.Function.Arguments)
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return ChatResponse{}, ctx.Err()
		}
		return ChatResponse{}, fmt.Errorf("gateway: read openai stream: %w", err)
	}

	var toolCalls []ChatToolCall
	if len(toolCallMap) > 0 {
		indices := make([]int, 0, len(toolCallMap))
		for idx := range toolCallMap {
			indices = append(indices, idx)
		}
		sort.Ints(indices)
		toolCalls = make([]ChatToolCall, 0, len(indices))
		for i, idx := range indices {
			acc := toolCallMap[idx]
			id := acc.id
			if id == "" {
				id = fmt.Sprintf("call_%d", i+1)
			}
			typ := acc.typ
			if typ == "" {
				typ = "function"
			}
			args := strings.TrimSpace(acc.args.String())
			if args == "" {
				args = "{}"
			}
			toolCalls = append(toolCalls, ChatToolCall{
				ID:   id,
				Type: typ,
				Function: ChatToolFunctionCall{
					Name:      acc.name,
					Arguments: args,
				},
			})
		}
	}

	return ChatResponse{
		Content:          contentBuf.String(),
		ReasoningContent: reasoningBuf.String(),
		ToolCalls:        toolCalls,
		FinishReason:     finishReason,
		Usage:            usage,
	}, nil
}

func (c *Client) doAnthropicChat(
	ctx context.Context,
	resolved *ResolvedModel,
	req ChatRequest,
	stream bool,
	onDelta func(ChatDelta),
) (ChatResponse, error) {
	var systemParts []string
	anthroMsgs := make([]map[string]any, 0, len(req.Messages))

	for _, m := range req.Messages {
		switch m.Role {
		case "system":
			if strings.TrimSpace(m.Content) != "" {
				systemParts = append(systemParts, m.Content)
			}
		case "user":
			anthroMsgs = append(anthroMsgs, map[string]any{
				"role":    "user",
				"content": m.Content,
			})
		case "assistant":
			if len(m.ToolCalls) == 0 {
				anthroMsgs = append(anthroMsgs, map[string]any{
					"role":    "assistant",
					"content": m.Content,
				})
				continue
			}
			blocks := make([]map[string]any, 0, len(m.ToolCalls)+1)
			if strings.TrimSpace(m.Content) != "" {
				blocks = append(blocks, map[string]any{
					"type": "text",
					"text": m.Content,
				})
			}
			for _, tc := range m.ToolCalls {
				var inputObj any = map[string]any{}
				if strings.TrimSpace(tc.Function.Arguments) != "" {
					var parsed any
					if json.Unmarshal([]byte(tc.Function.Arguments), &parsed) == nil {
						inputObj = parsed
					}
				}
				blocks = append(blocks, map[string]any{
					"type":  "tool_use",
					"id":    tc.ID,
					"name":  tc.Function.Name,
					"input": inputObj,
				})
			}
			anthroMsgs = append(anthroMsgs, map[string]any{
				"role":    "assistant",
				"content": blocks,
			})
		case "tool":
			trBlock := map[string]any{
				"type":        "tool_result",
				"tool_use_id": m.ToolCallID,
				"content":     m.Content,
			}
			// Coalesce consecutive tool results into a single user message per Anthropic API contract.
			if n := len(anthroMsgs); n > 0 && anthroMsgs[n-1]["role"] == "user" {
				if prevBlocks, ok := anthroMsgs[n-1]["content"].([]map[string]any); ok {
					anthroMsgs[n-1]["content"] = append(prevBlocks, trBlock)
					continue
				}
			}
			anthroMsgs = append(anthroMsgs, map[string]any{
				"role":    "user",
				"content": []map[string]any{trBlock},
			})
		}
	}

	maxTokens := req.MaxTokens
	if maxTokens <= 0 {
		maxTokens = defaultClientMaxTokens
	}
	payload := map[string]any{
		"model":      resolved.UpstreamModel,
		"max_tokens": maxTokens,
		"messages":   anthroMsgs,
		"stream":     stream,
	}
	if len(systemParts) > 0 {
		payload["system"] = strings.Join(systemParts, "\n\n")
	}
	if req.Temperature != nil {
		payload["temperature"] = *req.Temperature
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			schema := t.Parameters
			if len(bytes.TrimSpace(schema)) == 0 || !json.Valid(schema) {
				schema = json.RawMessage(`{"type":"object","properties":{}}`)
			}
			tools = append(tools, map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": json.RawMessage(schema),
			})
		}
		payload["tools"] = tools
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: marshal anthropic request: %w", err)
	}

	targetURL := buildUpstreamURL(resolved.Provider.BaseURL, ProtocolAnthropic, "/messages", "")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: build anthropic request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("anthropic-version", defaultAnthropicVersion)
	httpReq.Header.Set("Accept-Encoding", "identity")
	if stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}
	applyExtraHeaders(httpReq.Header, resolved.ExtraHeaders)
	if key := firstAPIKey(resolved.APIKey); key != "" {
		httpReq.Header.Set("x-api-key", key)
	}

	httpResp, err := c.httpClientFor(resolved.Provider.IsLocal).Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return ChatResponse{}, mapNetsecError(err, false)
		}
		return ChatResponse{}, fmt.Errorf("gateway: anthropic request failed: %w", err)
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(httpResp.Body, maxClientErrorBodyBytes))
		return ChatResponse{}, formatUpstreamHTTPError(httpResp.StatusCode, errBody)
	}

	ct := strings.ToLower(httpResp.Header.Get("Content-Type"))
	if !stream || (strings.Contains(ct, "application/json") && !strings.Contains(ct, "text/event-stream")) {
		return parseAnthropicNonStreamResponse(httpResp.Body, onDelta)
	}
	return parseAnthropicStreamResponse(ctx, httpResp.Body, onDelta)
}

func parseAnthropicNonStreamResponse(r io.Reader, onDelta func(ChatDelta)) (ChatResponse, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxJSONUsageCaptureBytes))
	if err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: read anthropic response: %w", err)
	}
	var parsed struct {
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type     string          `json:"type"`
			Text     string          `json:"text"`
			Thinking string          `json:"thinking"`
			ID       string          `json:"id"`
			Name     string          `json:"name"`
			Input    json.RawMessage `json:"input"`
		} `json:"content"`
		Usage struct {
			InputTokens              int `json:"input_tokens"`
			OutputTokens             int `json:"output_tokens"`
			CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
			CacheReadInputTokens     int `json:"cache_read_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ChatResponse{}, fmt.Errorf("gateway: decode anthropic response: %w", err)
	}

	var contentBuf, thinkBuf strings.Builder
	var toolCalls []ChatToolCall
	for _, blk := range parsed.Content {
		switch blk.Type {
		case "text":
			contentBuf.WriteString(blk.Text)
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

	out := ChatResponse{
		Content:          contentBuf.String(),
		ReasoningContent: thinkBuf.String(),
		ToolCalls:        toolCalls,
		FinishReason:     parsed.StopReason,
		Usage: ChatUsage{
			PromptTokens:     parsed.Usage.InputTokens + parsed.Usage.CacheCreationInputTokens + parsed.Usage.CacheReadInputTokens,
			CompletionTokens: parsed.Usage.OutputTokens,
			CachedTokens:     parsed.Usage.CacheReadInputTokens,
		},
	}
	if onDelta != nil {
		if out.ReasoningContent != "" {
			onDelta(ChatDelta{ThinkingDelta: out.ReasoningContent})
		}
		if out.Content != "" {
			onDelta(ChatDelta{TextDelta: out.Content})
		}
	}
	return out, nil
}

func parseAnthropicStreamResponse(ctx context.Context, r io.Reader, onDelta func(ChatDelta)) (ChatResponse, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), maxClientSSELineBytes)

	var (
		contentBuf   strings.Builder
		thinkBuf     strings.Builder
		finishReason string
		usage        ChatUsage
		currentEvent string
	)
	type anthroBlock struct {
		typ  string
		id   string
		name string
		args strings.Builder
	}
	blocks := make(map[int]*anthroBlock)

	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return ChatResponse{}, err
		}
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			currentEvent = ""
			continue
		}
		if strings.HasPrefix(line, "event:") {
			currentEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}

		var ev struct {
			Type    string `json:"type"`
			Index   int    `json:"index"`
			Message *struct {
				Usage *struct {
					InputTokens              int `json:"input_tokens"`
					OutputTokens             int `json:"output_tokens"`
					CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
					CacheReadInputTokens     int `json:"cache_read_input_tokens"`
				} `json:"usage"`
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
			Usage *struct {
				InputTokens  int `json:"input_tokens"`
				OutputTokens int `json:"output_tokens"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(data), &ev); err != nil {
			continue
		}
		evType := ev.Type
		if evType == "" {
			evType = currentEvent
		}

		switch evType {
		case "message_start":
			if ev.Message != nil && ev.Message.Usage != nil {
				u := ev.Message.Usage
				usage.PromptTokens = u.InputTokens + u.CacheCreationInputTokens + u.CacheReadInputTokens
				usage.CachedTokens = u.CacheReadInputTokens
				if u.OutputTokens > usage.CompletionTokens {
					usage.CompletionTokens = u.OutputTokens
				}
			}
		case "content_block_start":
			if ev.ContentBlock != nil {
				blk := &anthroBlock{
					typ:  ev.ContentBlock.Type,
					id:   ev.ContentBlock.ID,
					name: ev.ContentBlock.Name,
				}
				if len(bytes.TrimSpace(ev.ContentBlock.Input)) > 0 && string(bytes.TrimSpace(ev.ContentBlock.Input)) != "{}" {
					blk.args.Write(ev.ContentBlock.Input)
				}
				blocks[ev.Index] = blk
			}
		case "content_block_delta":
			if ev.Delta == nil {
				continue
			}
			switch ev.Delta.Type {
			case "text_delta":
				if ev.Delta.Text != "" {
					contentBuf.WriteString(ev.Delta.Text)
					if onDelta != nil {
						onDelta(ChatDelta{TextDelta: ev.Delta.Text})
					}
				}
			case "thinking_delta":
				if ev.Delta.Thinking != "" {
					thinkBuf.WriteString(ev.Delta.Thinking)
					if onDelta != nil {
						onDelta(ChatDelta{ThinkingDelta: ev.Delta.Thinking})
					}
				}
			case "input_json_delta":
				if blk := blocks[ev.Index]; blk != nil {
					blk.args.WriteString(ev.Delta.PartialJSON)
				}
			}
		case "message_delta":
			if ev.Delta != nil && ev.Delta.StopReason != "" {
				finishReason = ev.Delta.StopReason
			}
			if ev.Usage != nil && ev.Usage.OutputTokens > 0 {
				usage.CompletionTokens = ev.Usage.OutputTokens
			}
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return ChatResponse{}, ctx.Err()
		}
		return ChatResponse{}, fmt.Errorf("gateway: read anthropic stream: %w", err)
	}

	var toolCalls []ChatToolCall
	if len(blocks) > 0 {
		indices := make([]int, 0, len(blocks))
		for idx := range blocks {
			indices = append(indices, idx)
		}
		sort.Ints(indices)
		for _, idx := range indices {
			blk := blocks[idx]
			if blk.typ != "tool_use" {
				continue
			}
			args := strings.TrimSpace(blk.args.String())
			if args == "" {
				args = "{}"
			}
			toolCalls = append(toolCalls, ChatToolCall{
				ID:   blk.id,
				Type: "function",
				Function: ChatToolFunctionCall{
					Name:      blk.name,
					Arguments: args,
				},
			})
		}
	}

	return ChatResponse{
		Content:          contentBuf.String(),
		ReasoningContent: thinkBuf.String(),
		ToolCalls:        toolCalls,
		FinishReason:     finishReason,
		Usage:            usage,
	}, nil
}

func (c *Client) recordUsageBestEffort(ctx context.Context, req ChatRequest, resolved *ResolvedModel, usage ChatUsage, latency time.Duration) {
	if c.backend == nil || strings.TrimSpace(req.OrgID) == "" || resolved == nil || strings.TrimSpace(resolved.Provider.ID) == "" {
		return
	}
	source := strings.TrimSpace(req.Source)
	if source == "" {
		source = "gateway_runner"
	}
	rec := UsageRecord{
		OrgID:                      req.OrgID,
		UserID:                     req.UserID,
		SpaceID:                    req.SpaceID,
		ConversationID:             req.ConversationID,
		RunID:                      req.RunID,
		ProviderID:                 resolved.Provider.ID,
		Model:                      resolved.UpstreamModel,
		Source:                     source,
		PromptTokens:               usage.PromptTokens,
		CompletionTokens:           usage.CompletionTokens,
		CachedTokens:               usage.CachedTokens,
		OriginalCurrency:           resolved.Provider.PricingCurrency,
		InputPricePer1MCents:       resolved.InputPricePer1MCents,
		OutputPricePer1MCents:      resolved.OutputPricePer1MCents,
		CachedInputPricePer1MCents: resolved.CachedInputPricePer1MCents,
		IsEstimated:                usage.PromptTokens == 0 && usage.CompletionTokens == 0,
		LatencyMS:                  int(latency.Milliseconds()),
		CreatedAt:                  time.Now().UTC(),
	}
	uCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), detachedUsageWriteTimeout)
	defer cancel()
	if err := c.backend.RecordUsage(uCtx, rec); err != nil && c.logger != nil {
		c.logger.Warn("gateway client failed to record usage", "org_id", rec.OrgID, "model", rec.Model, "error", err)
	}
}

func normalizeResolvedModelName(resolved *ResolvedModel, requested string) string {
	if resolved == nil {
		return strings.TrimSpace(requested)
	}
	model := strings.TrimSpace(resolved.UpstreamModel)
	isGenericAlias := func(v string) bool {
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "", "default", "fast", "code", "smart", "chat":
			return true
		default:
			return false
		}
	}
	if !isGenericAlias(model) {
		return model
	}
	if preset, ok := LookupPreset(resolved.Provider.ProviderPreset); ok && len(preset.SampleModels) > 0 {
		return preset.SampleModels[0]
	}
	if preset, ok := LookupPreset(resolved.Provider.Slug); ok && len(preset.SampleModels) > 0 {
		return preset.SampleModels[0]
	}
	if model != "" {
		return model
	}
	return "gpt-4.1"
}

func pickEmbeddingModelFromProvider(p Provider) string {
	if p.Capabilities != nil {
		if v, ok := p.Capabilities["embedding_model"].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	checkPreset := func(slug string) string {
		if preset, ok := LookupPreset(slug); ok {
			for _, m := range preset.SampleModels {
				lm := strings.ToLower(m)
				if strings.Contains(lm, "embed") || strings.Contains(lm, "bge") {
					return m
				}
			}
		}
		return ""
	}
	if m := checkPreset(p.ProviderPreset); m != "" {
		return m
	}
	if m := checkPreset(p.Slug); m != "" {
		return m
	}
	return ""
}

func supportsDimensionsParam(model string) bool {
	lm := strings.ToLower(strings.TrimSpace(model))
	return strings.Contains(lm, "text-embedding-3") || strings.Contains(lm, "text-embedding-v3") || strings.Contains(lm, "text-embedding-v4")
}

func resolveEnvFallbackModel(protocol, aliasOrModel string) *ResolvedModel {
	wantAnthro := strings.EqualFold(strings.TrimSpace(protocol), ProtocolAnthropic)
	wantOpenAI := strings.EqualFold(strings.TrimSpace(protocol), ProtocolOpenAI)

	if !wantAnthro {
		if key := strings.TrimSpace(os.Getenv("OPENAI_API_KEY")); key != "" {
			baseURL := strings.TrimSpace(os.Getenv("OPENAI_BASE_URL"))
			if baseURL == "" {
				baseURL = "https://api.openai.com/v1"
			}
			model := strings.TrimSpace(os.Getenv("OPENAI_MODEL"))
			if strings.EqualFold(strings.TrimSpace(aliasOrModel), "embedding") {
				model = strings.TrimSpace(os.Getenv("OPENAI_EMBEDDING_MODEL"))
				if model == "" {
					model = "text-embedding-3-small"
				}
			} else if model == "" {
				model = "gpt-4.1-mini"
			}
			return &ResolvedModel{
				Alias:         aliasOrModel,
				UpstreamModel: model,
				Provider: Provider{
					Slug:            "env-openai",
					Name:            "OpenAI (Env)",
					ProviderPreset:  "openai",
					Protocol:        ProtocolOpenAI,
					PricingCurrency: "USD",
					BaseURL:         baseURL,
					HasAPIKey:       true,
					Enabled:         true,
				},
				APIKey: key,
			}
		}
	}

	if !wantOpenAI {
		if key := strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")); key != "" {
			baseURL := strings.TrimSpace(os.Getenv("ANTHROPIC_BASE_URL"))
			if baseURL == "" {
				baseURL = "https://api.anthropic.com"
			}
			model := strings.TrimSpace(os.Getenv("ANTHROPIC_MODEL"))
			if model == "" {
				model = "claude-sonnet-4-6"
			}
			return &ResolvedModel{
				Alias:         aliasOrModel,
				UpstreamModel: model,
				Provider: Provider{
					Slug:            "env-anthropic",
					Name:            "Anthropic (Env)",
					ProviderPreset:  "anthropic",
					Protocol:        ProtocolAnthropic,
					PricingCurrency: "USD",
					BaseURL:         baseURL,
					HasAPIKey:       true,
					Enabled:         true,
				},
				APIKey: key,
			}
		}
		if key := strings.TrimSpace(os.Getenv("MINIMAX_API_KEY")); key != "" {
			return &ResolvedModel{
				Alias:         aliasOrModel,
				UpstreamModel: "MiniMax-M2.7",
				Provider: Provider{
					Slug:            "env-minimax",
					Name:            "MiniMax (Env)",
					ProviderPreset:  "minimax",
					Protocol:        ProtocolAnthropic,
					PricingCurrency: "CNY",
					BaseURL:         "https://api.minimaxi.com/anthropic",
					HasAPIKey:       true,
					Enabled:         true,
				},
				APIKey: key,
			}
		}
	}
	return nil
}

func estimateCostCents(resolved *ResolvedModel, promptTokens, completionTokens, cachedTokens int) int64 {
	if resolved == nil {
		return 0
	}
	nonCached := max(0, promptTokens-cachedTokens)
	cost := (float64(nonCached)*resolved.InputPricePer1MCents +
		float64(cachedTokens)*resolved.CachedInputPricePer1MCents +
		float64(completionTokens)*resolved.OutputPricePer1MCents) / 1_000_000.0
	return int64(math.Round(cost))
}

func formatUpstreamHTTPError(status int, body []byte) error {
	trimmed := strings.TrimSpace(string(body))
	var envelope struct {
		Error struct {
			Message string `json:"message"`
			Type    string `json:"type"`
			Code    any    `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &envelope) == nil && strings.TrimSpace(envelope.Error.Message) != "" {
		return fmt.Errorf("gateway: upstream HTTP %d: %s", status, strings.TrimSpace(envelope.Error.Message))
	}
	if len(trimmed) > 300 {
		trimmed = trimmed[:300] + "..."
	}
	if trimmed == "" {
		return fmt.Errorf("gateway: upstream HTTP %d", status)
	}
	return fmt.Errorf("gateway: upstream HTTP %d: %s", status, trimmed)
}
