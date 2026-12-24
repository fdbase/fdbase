package llmproviders

import (
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strconv"
	"time"
)

// extractOpenAIChatTextDeltaFast strictly walks a simple single-choice OpenAI
// chat.completion.chunk frame containing only a plain text delta (no usage, no non-null
// finish_reason, no reasoning/tool_calls, no backslash escapes) with zero allocations.
func extractOpenAIChatTextDeltaFast(raw []byte) (id, model, txt []byte, ok bool) {
	i := SkipJSONWS(raw, 0)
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
		i = SkipJSONWS(raw, i)
		if i >= len(raw) {
			return nil, nil, nil, false
		}
		if raw[i] == '}' {
			i = SkipJSONWS(raw, i+1)
			return id, model, txt, hasChoices && hasContent && i == len(raw)
		}
		if !firstTop {
			if raw[i] != ',' {
				return nil, nil, nil, false
			}
			i = SkipJSONWS(raw, i+1)
		}
		firstTop = false
		key, next, keyOK := ScanJSONSimpleKey(raw, i)
		if !keyOK {
			return nil, nil, nil, false
		}
		i = SkipJSONWS(raw, next)
		if i >= len(raw) || raw[i] != ':' {
			return nil, nil, nil, false
		}
		i = SkipJSONWS(raw, i+1)
		switch string(key) {
		case "id":
			val, vNext, vOK := ScanJSONSimpleKey(raw, i)
			if !vOK {
				return nil, nil, nil, false
			}
			id = val
			i = vNext
		case "model":
			val, vNext, vOK := ScanJSONSimpleKey(raw, i)
			if !vOK {
				return nil, nil, nil, false
			}
			model = val
			i = vNext
		case "object", "created", "system_fingerprint", "service_tier":
			vNext, vOK := SkipJSONValue(raw, i)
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
			i = SkipJSONWS(raw, i+1)
			if i >= len(raw) || raw[i] != '{' {
				return nil, nil, nil, false
			}
			i++
			firstCh := true
			for {
				i = SkipJSONWS(raw, i)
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
					i = SkipJSONWS(raw, i+1)
				}
				firstCh = false
				cKey, cNext, cOK := ScanJSONSimpleKey(raw, i)
				if !cOK {
					return nil, nil, nil, false
				}
				i = SkipJSONWS(raw, cNext)
				if i >= len(raw) || raw[i] != ':' {
					return nil, nil, nil, false
				}
				i = SkipJSONWS(raw, i+1)
				switch string(cKey) {
				case "index", "logprobs":
					vNext, vOK := SkipJSONValue(raw, i)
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
						i = SkipJSONWS(raw, i)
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
							i = SkipJSONWS(raw, i+1)
						}
						firstD = false
						dKey, dNext, dOK := ScanJSONSimpleKey(raw, i)
						if !dOK {
							return nil, nil, nil, false
						}
						i = SkipJSONWS(raw, dNext)
						if i >= len(raw) || raw[i] != ':' {
							return nil, nil, nil, false
						}
						i = SkipJSONWS(raw, i+1)
						switch string(dKey) {
						case "content":
							if hasContent {
								return nil, nil, nil, false
							}
							val, vNext, vOK := ScanJSONSimpleKey(raw, i)
							if !vOK {
								return nil, nil, nil, false
							}
							txt = val
							hasContent = true
							i = vNext
						case "role":
							vNext, vOK := SkipJSONValue(raw, i)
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
			i = SkipJSONWS(raw, i)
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
		toolRestorers  map[int]*StreamingPIIRestorer
		textRestorer   = NewStreamingPIIRestorer(restoreMap)
		thinkRestorer  = NewStreamingPIIRestorer(restoreMap)
		jsonRestoreMap = JSONEscapedRestoreMap(restoreMap)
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

	err := ScanSSEEventBytes(nil, r, func(_, data []byte) (bool, error) {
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
			Usage *RawOpenAIUsage `json:"usage"`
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
		chunk.Usage.ApplyTo(&metrics)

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
					toolRestorers = make(map[int]*StreamingPIIRestorer, 2)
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
							tr = NewStreamingPIIRestorer(jsonRestoreMap)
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
