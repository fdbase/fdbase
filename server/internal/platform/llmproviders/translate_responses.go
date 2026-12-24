package llmproviders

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
)

// TranslateOpenAIChatToResponses converts an OpenAI Chat Completions payload into an
// OpenAI /v1/responses request payload.
func TranslateOpenAIChatToResponses(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := DecodeJSONMap(body)
	if err != nil {
		return nil, false, NewError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(err)
	}
	out, stream := TranslateOpenAIChatToResponsesMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func TranslateOpenAIChatToResponsesMap(src map[string]any, upstreamModel string) (map[string]any, bool) {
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

var respEvOutputTextDelta = []byte("response.output_text.delta")

// extractResponsesTextDeltaFast strictly walks an OpenAI Responses API
// `response.output_text.delta` SSE frame with zero allocations. Any unknown fields,
// non-text event types, or backslash escapes return (nil, false) to fall back to json.Unmarshal.
func extractResponsesTextDeltaFast(raw []byte) ([]byte, bool) {
	i := SkipJSONWS(raw, 0)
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
		i = SkipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			i = SkipJSONWS(raw, i+1)
			return txtBytes, hasType && hasDelta && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, false
			}
			i = SkipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, ok := ScanJSONSimpleKey(raw, i)
		if !ok {
			return nil, false
		}
		i = SkipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		i = SkipJSONWS(raw, i+1)
		switch string(key) {
		case "type":
			val, vNext, ok := ScanJSONSimpleKey(raw, i)
			if !ok || !bytes.Equal(val, respEvOutputTextDelta) {
				return nil, false
			}
			hasType = true
			i = vNext
		case "delta":
			if hasDelta {
				return nil, false
			}
			val, vNext, ok := ScanJSONSimpleKey(raw, i)
			if !ok {
				return nil, false
			}
			txtBytes = val
			hasDelta = true
			i = vNext
		case "item_id", "output_index", "content_index", "sequence_number", "logprobs", "obfuscation":
			vNext, ok := SkipJSONValue(raw, i)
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
		toolRestorers  map[int]*StreamingPIIRestorer
		textRestorer   = NewStreamingPIIRestorer(restoreMap)
		thinkRestorer  = NewStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = JSONEscapedRestoreMap(restoreMap)
		cw             = newOpenAISSEChunkWriter(w, flusher, msgID, model, now.Unix(), onFirstChunk)
	)
	ensureToolMaps := func() {
		if toolIdxByItem == nil {
			toolIdxByItem = make(map[string]int, 2)
			toolIdxByOut = make(map[int]int, 2)
			toolSawDelta = make(map[int]bool, 2)
			toolRestorers = make(map[int]*StreamingPIIRestorer, 2)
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

	err := ScanSSEEventBytes(nil, r, func(currentEvent, rawData []byte) (bool, error) {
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
					tr := NewStreamingPIIRestorer(jsonRestoreMap)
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
					tr = NewStreamingPIIRestorer(jsonRestoreMap)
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
					args = string(RestoreRedactedJSON([]byte(args), restoreMap))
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
