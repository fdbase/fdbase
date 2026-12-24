package llmproviders

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	anthroEvBlockDelta = []byte("content_block_delta")
)

// extractAnthropicTextDeltaFast strictly walks top-level JSON fields of an Anthropic
// content_block_delta text_delta frame with zero allocations. Any unknown keys, nesting
// spoofing, backslash escapes, or control chars return (nil, false) to fall back to json.Unmarshal.
func extractAnthropicTextDeltaFast(raw []byte) ([]byte, bool) {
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
			val, nextIdx, ok := ScanJSONSimpleKey(raw, i)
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
				i = SkipJSONWS(raw, i)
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
					i = SkipJSONWS(raw, i+1)
				}
				firstDKey = false
				dKey, dNext, ok := ScanJSONSimpleKey(raw, i)
				if !ok {
					return nil, false
				}
				i = SkipJSONWS(raw, dNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, false
				}
				i = SkipJSONWS(raw, i+1)
				switch string(dKey) {
				case "type":
					dVal, vNext, ok := ScanJSONSimpleKey(raw, i)
					if !ok || string(dVal) != "text_delta" {
						return nil, false
					}
					dIsText = true
					i = vNext
				case "text":
					if dHasText {
						return nil, false
					}
					dVal, vNext, ok := ScanJSONSimpleKey(raw, i)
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
		toolRestorers  = make(map[int]*StreamingPIIRestorer)
		nextToolIdx    int
		textRestorer   = NewStreamingPIIRestorer(restoreMap)
		thinkRestorer  = NewStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = JSONEscapedRestoreMap(restoreMap)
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
			Usage *RawAnthropicUsage `json:"usage"`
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
		Usage *RawAnthropicUsage `json:"usage"`
		Error *struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}

	err := ScanSSEEventBytes(nil, r, func(currentEvent, data []byte) (bool, error) {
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
					ev.Message.Usage.ApplyStartTo(&metrics)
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
						initArgs = string(RestoreRedactedJSON([]byte(trimmedInput), restoreMap))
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
						tr = NewStreamingPIIRestorer(jsonRestoreMap)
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
				ev.Usage.ApplyDeltaTo(&metrics)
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
