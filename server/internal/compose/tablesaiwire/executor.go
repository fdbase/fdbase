package tablesaiwire

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
)

const (
	defaultAIColumnTimeout   = 45 * time.Second
	defaultAIColumnMaxTokens = 2048
)

// ChatCompletionFunc abstracts gateway.Client.ChatCompletion for deterministic unit testing
// and custom host LLM provider overrides.
type ChatCompletionFunc func(ctx context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error)

// GatewayExecutor implements tables.AIFieldExecutor backed by FDBase's L1 Model Gateway.
// When no usable model or API key is configured, it returns tables.ErrAIProviderNotConfigured
// instead of fabricating synthetic cell values.
type GatewayExecutor struct {
	gwStore    *gateway.Store
	clientOpts []gateway.ClientOption
	chatFn     ChatCompletionFunc
	timeout    time.Duration
}

var _ tables.AIFieldExecutor = (*GatewayExecutor)(nil)

// GatewayOption customizes GatewayExecutor behavior.
type GatewayOption func(*GatewayExecutor)

// WithClientOptions forwards gateway.ClientOption values to gateway.NewClient.
func WithClientOptions(opts ...gateway.ClientOption) GatewayOption {
	return func(e *GatewayExecutor) {
		e.clientOpts = append(e.clientOpts, opts...)
	}
}

// WithChatCompletionFunc overrides the underlying ChatCompletion call (useful for tests or custom adapters).
func WithChatCompletionFunc(fn ChatCompletionFunc) GatewayOption {
	return func(e *GatewayExecutor) {
		e.chatFn = fn
	}
}

// WithTimeout overrides the per-cell upstream LLM timeout (default 45s).
func WithTimeout(d time.Duration) GatewayOption {
	return func(e *GatewayExecutor) {
		if d > 0 {
			e.timeout = d
		}
	}
}

// NewGatewayExecutor creates a tables.AIFieldExecutor wired to gwStore (or a custom ChatCompletionFunc).
func NewGatewayExecutor(gwStore *gateway.Store, opts ...GatewayOption) *GatewayExecutor {
	exec := &GatewayExecutor{
		gwStore: gwStore,
		timeout: defaultAIColumnTimeout,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(exec)
		}
	}
	return exec
}

// AttachGatewayExecutor wires a GatewayExecutor onto tblStore if no executor is already installed.
// Returns a cleanup callback suitable for Cordis Scope.Defer.
func AttachGatewayExecutor(tblStore *tables.Store, gwStore *gateway.Store, opts ...GatewayOption) func(context.Context) error {
	if tblStore == nil || gwStore == nil {
		return func(context.Context) error { return nil }
	}
	if tblStore.AIFieldExecutor() != nil {
		return func(context.Context) error { return nil }
	}
	tblStore.SetAIFieldExecutor(NewGatewayExecutor(gwStore, opts...))
	return func(context.Context) error {
		tblStore.SetAIFieldExecutor(nil)
		return nil
	}
}

// ExecuteAIField executes one sanitized AI column cell request through the Model Gateway.
func (e *GatewayExecutor) ExecuteAIField(ctx context.Context, req tables.AIFieldExecutionRequest) (tables.AIFieldExecutionResponse, error) {
	if e == nil || (e.chatFn == nil && e.gwStore == nil) {
		return tables.AIFieldExecutionResponse{}, tables.ErrAIProviderNotConfigured
	}

	systemPrompt, userPrompt := tables.BuildAIFieldMessages(req)
	promptHash := tables.ComputeAIPromptHash(req.Field.FieldKey, req.Prompt, req.SourceFields)

	modelAlias := strings.TrimSpace(req.ModelAlias)
	if modelAlias == "" {
		modelAlias = "default"
	}

	timeout := e.timeout
	if timeout <= 0 {
		timeout = defaultAIColumnTimeout
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	temp := 0.1
	chatReq := gateway.ChatRequest{
		OrgID:       strings.TrimSpace(req.OrgID),
		SpaceID:     strings.TrimSpace(req.SpaceID),
		UserID:      strings.TrimSpace(req.UserID),
		ModelAlias:  modelAlias,
		Temperature: &temp,
		MaxTokens:   defaultAIColumnMaxTokens,
		JSONMode:    true,
		Source:      "table_ai_column",
		Messages: []gateway.ChatMessage{
			{Role: "system", Content: systemPrompt},
			{Role: "user", Content: userPrompt},
		},
	}

	var (
		resp gateway.ChatResponse
		err  error
	)
	if e.chatFn != nil {
		resp, err = e.chatFn(callCtx, chatReq)
	} else {
		client := gateway.NewClient(e.gwStore, e.clientOpts...)
		resp, err = client.ChatCompletion(callCtx, chatReq)
	}
	if err != nil {
		if isUnconfiguredGatewayErr(err) {
			return tables.AIFieldExecutionResponse{}, fmt.Errorf("%w: %v", tables.ErrAIProviderNotConfigured, err)
		}
		return tables.AIFieldExecutionResponse{}, err
	}

	resolvedModel := strings.TrimSpace(resp.Usage.Model)
	if resolvedModel == "" {
		resolvedModel = modelAlias
	}
	return tables.ParseAIFieldLLMOutput(resp.Content, req.Field, resolvedModel, promptHash)
}

func isUnconfiguredGatewayErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, tables.ErrAIProviderNotConfigured) ||
		errors.Is(err, gateway.ErrNoUsableModel) ||
		errors.Is(err, gateway.ErrModelNotFound) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "no usable model") ||
		strings.Contains(msg, "api key not configured") ||
		strings.Contains(msg, "missing api key") ||
		strings.Contains(msg, "no provider configured")
}
