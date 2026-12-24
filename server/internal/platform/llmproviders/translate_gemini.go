package llmproviders

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// TranslateOpenAIChatToGemini converts an OpenAI Chat Completions payload into a native
// Gemini generateContent / streamGenerateContent request body.
func TranslateOpenAIChatToGemini(body []byte, upstreamModel string) ([]byte, bool, error) {
	src, err := DecodeJSONMap(body)
	if err != nil {
		return nil, false, NewError(ErrCodeInvalidAPI, "invalid OpenAI chat JSON").WithCause(err)
	}
	out, stream := TranslateOpenAIChatToGeminiMap(src, upstreamModel)
	encoded, err := json.Marshal(out)
	return encoded, stream, err
}

func TranslateOpenAIChatToGeminiMap(src map[string]any, _ string) (map[string]any, bool) {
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

// extractGeminiTextDeltaFast strictly walks a simple single-candidate, single-part
// Gemini text SSE chunk (no usageMetadata, no finishReason, no error, no thought/functionCall,
// no backslash escapes) with zero heap allocations.
func extractGeminiTextDeltaFast(raw []byte) ([]byte, bool) {
	i := SkipJSONWS(raw, 0)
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
		i = SkipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			i = SkipJSONWS(raw, i+1)
			return txtBytes, hasCandidates && hasText && i == len(raw)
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
		case "modelVersion", "responseId":
			vNext, ok := SkipJSONValue(raw, i)
			if !ok {
				return nil, false
			}
			i = vNext
		case "candidates":
			if hasCandidates || i >= len(raw) || raw[i] != '[' {
				return nil, false
			}
			i = SkipJSONWS(raw, i+1)
			if i >= len(raw) || raw[i] != '{' {
				return nil, false
			}
			i++
			firstCand := true
			for {
				i = SkipJSONWS(raw, i)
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
					i = SkipJSONWS(raw, i+1)
				}
				firstCand = false
				cKey, cNext, ok := ScanJSONSimpleKey(raw, i)
				if !ok {
					return nil, false
				}
				i = SkipJSONWS(raw, cNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, false
				}
				i = SkipJSONWS(raw, i+1)
				switch string(cKey) {
				case "index":
					vNext, ok := SkipJSONValue(raw, i)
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
						i = SkipJSONWS(raw, i)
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
							i = SkipJSONWS(raw, i+1)
						}
						firstCont = false
						ctKey, ctNext, ok := ScanJSONSimpleKey(raw, i)
						if !ok {
							return nil, false
						}
						i = SkipJSONWS(raw, ctNext)
						if i >= len(raw) || raw[i] != ':' {
							return nil, false
						}
						i = SkipJSONWS(raw, i+1)
						switch string(ctKey) {
						case "role":
							vNext, ok := SkipJSONValue(raw, i)
							if !ok {
								return nil, false
							}
							i = vNext
						case "parts":
							if i >= len(raw) || raw[i] != '[' {
								return nil, false
							}
							i = SkipJSONWS(raw, i+1)
							if i >= len(raw) || raw[i] != '{' {
								return nil, false
							}
							i++
							firstPart := true
							for {
								i = SkipJSONWS(raw, i)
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
									i = SkipJSONWS(raw, i+1)
								}
								firstPart = false
								pKey, pNext, ok := ScanJSONSimpleKey(raw, i)
								if !ok {
									return nil, false
								}
								i = SkipJSONWS(raw, pNext)
								if i >= len(raw) || raw[i] != ':' {
									return nil, false
								}
								i = SkipJSONWS(raw, i+1)
								if string(pKey) != "text" || hasText {
									return nil, false
								}
								val, vNext, ok := ScanJSONSimpleKey(raw, i)
								if !ok {
									return nil, false
								}
								txtBytes = val
								hasText = true
								i = vNext
							}
							i = SkipJSONWS(raw, i)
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
			i = SkipJSONWS(raw, i)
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
		textRestorer  = NewStreamingPIIRestorer(restoreMap)
		thinkRestorer = NewStreamingPIIRestorer(restoreMap)
		cw            = newOpenAISSEChunkWriter(w, flusher, msgID, model, now.Unix(), onFirstChunk)
	)

	emitRoleIfNeeded := func() error {
		if sawRole {
			return nil
		}
		sawRole = true
		return cw.writeRole(true)
	}

	err := ScanSSEEventBytes(nil, r, func(_, rawData []byte) (bool, error) {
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
						args = string(RestoreRedactedJSON([]byte(args), restoreMap))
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
