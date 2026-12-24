package llmproviders

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// TranslateOpenAIChatToAnthropic converts an OpenAI /v1/chat/completions request body into
// an Anthropic /v1/messages request body.
func TranslateOpenAIChatToAnthropic(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := DecodeJSONMap(body)
	if err != nil {
		return nil, false, NewError(ErrCodeInvalidAPI, "invalid OpenAI chat request JSON").WithCause(err)
	}
	out, stream := TranslateOpenAIChatToAnthropicMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	if err != nil {
		return nil, stream, err
	}
	return encoded, stream, nil
}

func TranslateOpenAIChatToAnthropicMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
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

	maxTokens := DefaultClientMaxTokens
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
		Usage RawAnthropicUsage `json:"usage"`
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
	parsed.Usage.ApplyStartTo(&metrics)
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

// TranslateAnthropicToOpenAIChat converts an Anthropic /v1/messages request into an
// OpenAI /v1/chat/completions request body.
func TranslateAnthropicToOpenAIChat(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := DecodeJSONMap(body)
	if err != nil {
		return nil, false, NewError(ErrCodeInvalidAPI, "invalid Anthropic request JSON").WithCause(err)
	}
	out, stream := TranslateAnthropicToOpenAIChatMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func TranslateAnthropicToOpenAIChatMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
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
		Usage *RawOpenAIUsage `json:"usage"`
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
	parsed.Usage.ApplyTo(&metrics)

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
