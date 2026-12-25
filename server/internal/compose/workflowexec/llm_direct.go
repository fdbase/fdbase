package workflowexec

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
)

const (
	defaultLLMDirectTimeout = 45 * time.Second
	maxLLMDirectTimeout     = 120 * time.Second

	LLMModeChat     = "llm_chat"
	LLMModeClassify = "llm_classify"
	LLMModeExtract  = "llm_extract"
)

// GatewayChatClient narrows *gateway.Client to direct non-streaming chat completions
// so workflow LLM nodes bypass temporary Conversation creation while inheriting
// Model Gateway SSRF, PII Guard, local_only policy, and usage metering.
type GatewayChatClient interface {
	ChatCompletion(ctx context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error)
}

var _ GatewayChatClient = (*gateway.Client)(nil)

// DirectLLMExecutor executes lightweight llm_chat, llm_classify, and llm_extract workflow nodes
// directly via core/gateway.
type DirectLLMExecutor struct {
	Client GatewayChatClient
}

// NewDirectLLMExecutor constructs a direct Model Gateway workflow node executor.
func NewDirectLLMExecutor(client GatewayChatClient) *DirectLLMExecutor {
	return &DirectLLMExecutor{Client: client}
}

// ExecuteRequest dispatches a typed workflows.LLMDirectRequest from V2NodeExecutor.LLMDirect.
func (e *DirectLLMExecutor) ExecuteRequest(ctx context.Context, sc workflows.StepContext, req workflows.LLMDirectRequest) (json.RawMessage, error) {
	if e == nil || e.Client == nil {
		return nil, errors.New("workflows llm_direct: model gateway client unavailable")
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	switch mode {
	case "classify", LLMModeClassify, "classifier", "question_classifier":
		cats := make([]llmClassifyCategory, 0, len(req.Categories))
		for _, c := range req.Categories {
			cats = append(cats, llmClassifyCategory{
				ID:          c.ID,
				Label:       c.Label,
				Description: c.Description,
			})
		}
		raw, err := json.Marshal(llmClassifyConfig{
			ModelAlias:   req.Model,
			Input:        req.Prompt,
			SystemPrompt: req.SystemPrompt,
			Categories:   cats,
			Temperature:  req.Temperature,
			MaxTokens:    req.MaxTokens,
		})
		if err != nil {
			return nil, err
		}
		return e.Classify(ctx, sc, raw)

	case "extract", LLMModeExtract, "extractor", "parameter_extractor":
		raw, err := json.Marshal(llmExtractConfig{
			ModelAlias:   req.Model,
			Input:        req.Prompt,
			SystemPrompt: req.SystemPrompt,
			Schema:       req.ResponseSchema,
			Temperature:  req.Temperature,
			MaxTokens:    req.MaxTokens,
		})
		if err != nil {
			return nil, err
		}
		return e.Extract(ctx, sc, raw)

	default:
		raw, err := json.Marshal(llmChatConfig{
			ModelAlias:   req.Model,
			SystemPrompt: req.SystemPrompt,
			Prompt:       req.Prompt,
			Temperature:  req.Temperature,
			MaxTokens:    req.MaxTokens,
		})
		if err != nil {
			return nil, err
		}
		return e.Chat(ctx, sc, raw)
	}
}

// Execute dispatches llm_chat, llm_classify, or llm_extract based on mode (or cfg.mode).
func (e *DirectLLMExecutor) Execute(ctx context.Context, sc workflows.StepContext, mode string, rawCfg json.RawMessage) (json.RawMessage, error) {
	if e == nil || e.Client == nil {
		return nil, errors.New("workflows llm_direct: model gateway client unavailable")
	}

	resolvedMode := strings.ToLower(strings.TrimSpace(mode))
	if resolvedMode == "" && len(rawCfg) > 0 {
		var probe struct {
			Mode string `json:"mode"`
			Type string `json:"type"`
		}
		if json.Unmarshal(rawCfg, &probe) == nil {
			resolvedMode = strings.ToLower(strings.TrimSpace(firstNonEmpty(probe.Mode, probe.Type)))
		}
	}

	switch resolvedMode {
	case LLMModeClassify, "classify", "classifier", "question_classifier":
		return e.Classify(ctx, sc, rawCfg)
	case LLMModeExtract, "extract", "extractor", "parameter_extractor":
		return e.Extract(ctx, sc, rawCfg)
	case "", LLMModeChat, "chat", "llm":
		return e.Chat(ctx, sc, rawCfg)
	default:
		return nil, fmt.Errorf("workflows llm_direct: unsupported mode %q", resolvedMode)
	}
}

type llmClassifyCategory struct {
	ID          string `json:"id"`
	Handle      string `json:"handle,omitempty"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type llmClassifyConfig struct {
	ModelAlias       string                `json:"model_alias"`
	Input            string                `json:"input"`
	Text             string                `json:"text"`
	Query            string                `json:"query"`
	Prompt           string                `json:"prompt"`
	SystemPrompt     string                `json:"system_prompt"`
	Categories       []llmClassifyCategory `json:"categories"`
	Classes          []llmClassifyCategory `json:"classes"`
	FallbackCategory string                `json:"fallback_category"`
	Temperature      *float64              `json:"temperature"`
	MaxTokens        int                   `json:"max_tokens"`
	TimeoutSeconds   int                   `json:"timeout_seconds"`
}

// Classify executes an intent classifier node and returns the matched branch handle.
func (e *DirectLLMExecutor) Classify(ctx context.Context, sc workflows.StepContext, rawCfg json.RawMessage) (json.RawMessage, error) {
	if e == nil || e.Client == nil {
		return nil, errors.New("workflows llm_classify: model gateway client unavailable")
	}
	var cfg llmClassifyConfig
	if len(rawCfg) > 0 {
		if err := json.Unmarshal(rawCfg, &cfg); err != nil {
			return nil, fmt.Errorf("workflows llm_classify: invalid config: %w", err)
		}
	}

	inputText := firstNonEmpty(cfg.Input, cfg.Text, cfg.Query, cfg.Prompt)
	if inputText == "" {
		return nil, errors.New("workflows llm_classify: input text is required")
	}
	cats := cfg.Categories
	if len(cats) == 0 {
		cats = cfg.Classes
	}
	if len(cats) == 0 {
		return nil, errors.New("workflows llm_classify: at least one category is required")
	}

	var catDesc strings.Builder
	for i, c := range cats {
		id := strings.TrimSpace(c.ID)
		if id == "" {
			id = fmt.Sprintf("category_%d", i+1)
			cats[i].ID = id
		}
		label := firstNonEmpty(c.Label, id)
		cats[i].Label = label
		fmt.Fprintf(&catDesc, "- id: %q, label: %q", id, label)
		if desc := strings.TrimSpace(c.Description); desc != "" {
			fmt.Fprintf(&catDesc, ", description: %q", desc)
		}
		catDesc.WriteByte('\n')
	}

	sysPrompt := "You are a precise intent classifier. Choose exactly one category from the allowed list and respond ONLY with a JSON object: {\"category_id\":\"<id>\",\"confidence\":0.0,\"reason\":\"<short reason>\"}."
	if extra := strings.TrimSpace(cfg.SystemPrompt); extra != "" {
		sysPrompt = sysPrompt + "\nAdditional instructions:\n" + extra
	}
	userPrompt := fmt.Sprintf("Allowed categories:\n%s\nInput to classify:\n%s", catDesc.String(), inputText)

	temp := 0.0
	if cfg.Temperature != nil {
		temp = *cfg.Temperature
	}
	maxTokens := cfg.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 256
	}

	callCtx, cancel := withLLMTimeout(ctx, cfg.TimeoutSeconds)
	defer cancel()

	resp, err := e.Client.ChatCompletion(callCtx, gateway.ChatRequest{
		OrgID:      sc.OrgID,
		SpaceID:    sc.SpaceID,
		RunID:      sc.RunID,
		ModelAlias: firstNonEmpty(cfg.ModelAlias, "default"),
		Messages: []gateway.ChatMessage{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userPrompt},
		},
		Temperature: &temp,
		MaxTokens:   maxTokens,
		JSONMode:    true,
		Source:      "workflow_llm_classify",
	})
	if err != nil {
		return nil, fmt.Errorf("workflows llm_classify: %w", err)
	}

	var parsed struct {
		CategoryID string  `json:"category_id"`
		Category   string  `json:"category"`
		Handle     string  `json:"handle"`
		Confidence float64 `json:"confidence"`
		Reason     string  `json:"reason"`
	}
	cleaned := stripMarkdownJSONFence(resp.Content)
	_ = json.Unmarshal([]byte(cleaned), &parsed)

	candidate := firstNonEmpty(parsed.CategoryID, parsed.Category, parsed.Handle, strings.TrimSpace(cleaned))
	matched, ok := matchClassifyCategory(cats, candidate)
	if !ok && strings.TrimSpace(cfg.FallbackCategory) != "" {
		matched, ok = matchClassifyCategory(cats, cfg.FallbackCategory)
	}
	if !ok {
		matched = llmClassifyCategory{
			ID:     firstNonEmpty(cfg.FallbackCategory, "default"),
			Handle: firstNonEmpty(cfg.FallbackCategory, "default"),
			Label:  firstNonEmpty(cfg.FallbackCategory, "Default"),
		}
	}
	handle := strings.TrimSpace(matched.Handle)
	if handle == "" {
		id := strings.TrimSpace(matched.ID)
		if id == "" || id == "default" || strings.HasPrefix(id, "case_") {
			handle = firstNonEmpty(id, "default")
		} else {
			handle = "case_" + id
		}
	}

	return json.Marshal(map[string]any{
		"category_id":     matched.ID,
		"category_label":  matched.Label,
		"handle":          handle,
		"selected_handle": handle,
		"branch_handle":   handle,
		"confidence":      parsed.Confidence,
		"reason":          strings.TrimSpace(parsed.Reason),
		"model":           resp.Usage.Model,
		"usage":           resp.Usage,
		"mode":            "gateway_direct",
	})
}

type llmExtractField struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required,omitempty"`
}

type llmExtractConfig struct {
	ModelAlias     string            `json:"model_alias"`
	Input          string            `json:"input"`
	Text           string            `json:"text"`
	Prompt         string            `json:"prompt"`
	SystemPrompt   string            `json:"system_prompt"`
	Schema         json.RawMessage   `json:"schema"`
	JSONSchema     json.RawMessage   `json:"json_schema"`
	OutputSchema   json.RawMessage   `json:"output_schema"`
	Fields         []llmExtractField `json:"fields"`
	Temperature    *float64          `json:"temperature"`
	MaxTokens      int               `json:"max_tokens"`
	TimeoutSeconds int               `json:"timeout_seconds"`
}

// Extract executes a structured JSON Schema parameter extraction node.
func (e *DirectLLMExecutor) Extract(ctx context.Context, sc workflows.StepContext, rawCfg json.RawMessage) (json.RawMessage, error) {
	if e == nil || e.Client == nil {
		return nil, errors.New("workflows llm_extract: model gateway client unavailable")
	}
	var cfg llmExtractConfig
	if len(rawCfg) > 0 {
		if err := json.Unmarshal(rawCfg, &cfg); err != nil {
			return nil, fmt.Errorf("workflows llm_extract: invalid config: %w", err)
		}
	}

	inputText := firstNonEmpty(cfg.Input, cfg.Text, cfg.Prompt)
	if inputText == "" {
		return nil, errors.New("workflows llm_extract: input text is required")
	}

	schemaRaw := firstValidJSON(cfg.Schema, cfg.JSONSchema, cfg.OutputSchema)
	var requiredFields []string
	if len(schemaRaw) == 0 && len(cfg.Fields) > 0 {
		props := make(map[string]any, len(cfg.Fields))
		for _, f := range cfg.Fields {
			name := strings.TrimSpace(f.Name)
			if name == "" {
				continue
			}
			ft := firstNonEmpty(f.Type, "string")
			prop := map[string]any{"type": ft}
			if d := strings.TrimSpace(f.Description); d != "" {
				prop["description"] = d
			}
			props[name] = prop
			if f.Required {
				requiredFields = append(requiredFields, name)
			}
		}
		built := map[string]any{
			"type":       "object",
			"properties": props,
		}
		if len(requiredFields) > 0 {
			built["required"] = requiredFields
		}
		schemaRaw, _ = json.Marshal(built)
	} else if len(schemaRaw) > 0 {
		var schemaObj struct {
			Required []string `json:"required"`
		}
		if json.Unmarshal(schemaRaw, &schemaObj) == nil {
			requiredFields = schemaObj.Required
		}
	}

	if len(schemaRaw) == 0 {
		schemaRaw = json.RawMessage(`{"type":"object","properties":{}}`)
	}

	sysPrompt := "You are a structured data extraction engine. Extract fields strictly conforming to the provided JSON Schema and respond ONLY with a single valid JSON object."
	if extra := strings.TrimSpace(cfg.SystemPrompt); extra != "" {
		sysPrompt = sysPrompt + "\nAdditional instructions:\n" + extra
	}
	userPrompt := fmt.Sprintf("Target JSON Schema:\n%s\n\nSource text:\n%s", string(schemaRaw), inputText)

	temp := 0.1
	if cfg.Temperature != nil {
		temp = *cfg.Temperature
	}
	maxTokens := cfg.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 1024
	}

	callCtx, cancel := withLLMTimeout(ctx, cfg.TimeoutSeconds)
	defer cancel()

	resp, err := e.Client.ChatCompletion(callCtx, gateway.ChatRequest{
		OrgID:      sc.OrgID,
		SpaceID:    sc.SpaceID,
		RunID:      sc.RunID,
		ModelAlias: firstNonEmpty(cfg.ModelAlias, "default"),
		Messages: []gateway.ChatMessage{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userPrompt},
		},
		Temperature: &temp,
		MaxTokens:   maxTokens,
		JSONMode:    true,
		Source:      "workflow_llm_extract",
	})
	if err != nil {
		return nil, fmt.Errorf("workflows llm_extract: %w", err)
	}

	cleaned := stripMarkdownJSONFence(resp.Content)
	var extracted map[string]any
	if err := json.Unmarshal([]byte(cleaned), &extracted); err != nil {
		return nil, fmt.Errorf("workflows llm_extract: model returned invalid JSON object: %w", err)
	}
	for _, reqKey := range requiredFields {
		if _, exists := extracted[reqKey]; !exists {
			return nil, fmt.Errorf("workflows llm_extract: missing required extracted field %q", reqKey)
		}
	}

	return json.Marshal(map[string]any{
		"data":      extracted,
		"extracted": extracted,
		"raw_text":  cleaned,
		"model":     resp.Usage.Model,
		"usage":     resp.Usage,
		"mode":      "gateway_direct",
	})
}

type llmChatConfig struct {
	ModelAlias     string                `json:"model_alias"`
	SystemPrompt   string                `json:"system_prompt"`
	System         string                `json:"system"`
	Prompt         string                `json:"prompt"`
	UserPrompt     string                `json:"user_prompt"`
	Message        string                `json:"message"`
	Input          string                `json:"input"`
	Messages       []gateway.ChatMessage `json:"messages"`
	JSONMode       bool                  `json:"json_mode"`
	Temperature    *float64              `json:"temperature"`
	MaxTokens      int                   `json:"max_tokens"`
	TimeoutSeconds int                   `json:"timeout_seconds"`
}

// Chat executes a lightweight direct Model Gateway completion without creating a Conversation.
func (e *DirectLLMExecutor) Chat(ctx context.Context, sc workflows.StepContext, rawCfg json.RawMessage) (json.RawMessage, error) {
	if e == nil || e.Client == nil {
		return nil, errors.New("workflows llm_chat: model gateway client unavailable")
	}
	var cfg llmChatConfig
	if len(rawCfg) > 0 {
		if err := json.Unmarshal(rawCfg, &cfg); err != nil {
			return nil, fmt.Errorf("workflows llm_chat: invalid config: %w", err)
		}
	}

	msgs := make([]gateway.ChatMessage, 0, len(cfg.Messages)+2)
	if sys := firstNonEmpty(cfg.SystemPrompt, cfg.System); sys != "" {
		msgs = append(msgs, gateway.ChatMessage{Role: "system", Content: sys})
	}
	for _, m := range cfg.Messages {
		if strings.TrimSpace(m.Role) != "" && strings.TrimSpace(m.Content) != "" {
			msgs = append(msgs, m)
		}
	}
	if userPrompt := firstNonEmpty(cfg.Prompt, cfg.UserPrompt, cfg.Message, cfg.Input); userPrompt != "" {
		msgs = append(msgs, gateway.ChatMessage{Role: "user", Content: userPrompt})
	}
	if len(msgs) == 0 {
		return nil, errors.New("workflows llm_chat: prompt or messages is required")
	}

	maxTokens := cfg.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 2048
	}

	callCtx, cancel := withLLMTimeout(ctx, cfg.TimeoutSeconds)
	defer cancel()

	resp, err := e.Client.ChatCompletion(callCtx, gateway.ChatRequest{
		OrgID:       sc.OrgID,
		SpaceID:     sc.SpaceID,
		RunID:       sc.RunID,
		ModelAlias:  firstNonEmpty(cfg.ModelAlias, "default"),
		Messages:    msgs,
		Temperature: cfg.Temperature,
		MaxTokens:   maxTokens,
		JSONMode:    cfg.JSONMode,
		Source:      "workflow_llm_chat",
	})
	if err != nil {
		return nil, fmt.Errorf("workflows llm_chat: %w", err)
	}

	out := map[string]any{
		"content":       resp.Content,
		"text":          resp.Content,
		"finish_reason": resp.FinishReason,
		"model":         resp.Usage.Model,
		"usage":         resp.Usage,
		"mode":          "gateway_direct",
	}
	if strings.TrimSpace(resp.ReasoningContent) != "" {
		out["reasoning_content"] = resp.ReasoningContent
	}
	if cfg.JSONMode {
		cleaned := stripMarkdownJSONFence(resp.Content)
		var parsed any
		if json.Unmarshal([]byte(cleaned), &parsed) == nil {
			out["json"] = parsed
		}
	}
	return json.Marshal(out)
}

func withLLMTimeout(ctx context.Context, timeoutSeconds int) (context.Context, context.CancelFunc) {
	dur := defaultLLMDirectTimeout
	if timeoutSeconds > 0 {
		dur = time.Duration(timeoutSeconds) * time.Second
		if dur > maxLLMDirectTimeout {
			dur = maxLLMDirectTimeout
		}
	}
	return context.WithTimeout(ctx, dur)
}

func stripMarkdownJSONFence(s string) string {
	cleaned := strings.TrimSpace(s)
	if strings.HasPrefix(cleaned, "```") {
		if idx := strings.IndexByte(cleaned, '\n'); idx >= 0 {
			cleaned = cleaned[idx+1:]
		} else {
			cleaned = strings.TrimPrefix(cleaned, "```json")
			cleaned = strings.TrimPrefix(cleaned, "```")
		}
		cleaned = strings.TrimSuffix(strings.TrimSpace(cleaned), "```")
	}
	return strings.TrimSpace(cleaned)
}

func matchClassifyCategory(cats []llmClassifyCategory, candidate string) (llmClassifyCategory, bool) {
	cand := strings.TrimSpace(candidate)
	if cand == "" {
		return llmClassifyCategory{}, false
	}
	for _, c := range cats {
		if strings.EqualFold(strings.TrimSpace(c.ID), cand) ||
			(c.Handle != "" && strings.EqualFold(strings.TrimSpace(c.Handle), cand)) {
			return c, true
		}
	}
	for _, c := range cats {
		if strings.EqualFold(strings.TrimSpace(c.Label), cand) {
			return c, true
		}
	}
	return llmClassifyCategory{}, false
}

func firstValidJSON(candidates ...json.RawMessage) json.RawMessage {
	for _, raw := range candidates {
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" || trimmed == "null" || trimmed == "{}" {
			continue
		}
		if json.Valid([]byte(trimmed)) {
			return json.RawMessage(trimmed)
		}
	}
	return nil
}
