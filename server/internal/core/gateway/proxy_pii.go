package gateway

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"
)

// jsonStringInterior returns the JSON-escaped interior of s (without surrounding quotes)
// so restored secrets containing '"', '\\', '\n', '\r', '\t', or control chars never break
// JSON or SSE framing when substituted into partial JSON string fragments.
func jsonStringInterior(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return s
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(b) >= 2 && b[0] == '"' && b[len(b)-1] == '"' {
		return string(b[1 : len(b)-1])
	}
	return string(b)
}

// jsonEscapedRestoreMap builds a restore map whose values are escaped for direct insertion
// into JSON string interiors (such as streamed partial tool call argument JSON fragments).
func jsonEscapedRestoreMap(restoreMap map[string]string) map[string]string {
	if len(restoreMap) == 0 {
		return nil
	}
	out := make(map[string]string, len(restoreMap))
	for k, v := range restoreMap {
		if k == "" {
			continue
		}
		out[k] = jsonStringInterior(v)
	}
	return out
}

func marshalJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// restoreRedactedJSON restores L0 PII redaction placeholders inside JSON string values
// while keeping JSON serialization 100% valid even when restored secrets contain '"', '\\',
// or '\n'. Nested JSON objects/arrays stored inside string fields (such as tool call
// `arguments`) are restored recursively so inner JSON remains valid too.
func restoreRedactedJSON(raw []byte, restoreMap map[string]string) []byte {
	if len(restoreMap) == 0 || len(raw) == 0 {
		return raw
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return raw
	}
	if !json.Valid(trimmed) {
		return []byte(RestoreRedactedText(string(raw), restoreMap))
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		return []byte(RestoreRedactedText(string(raw), restoreMap))
	}
	restored, changed := restoreJSONValue(doc, restoreMap)
	if !changed {
		return raw
	}
	encoded, err := marshalJSONNoEscape(restored)
	if err != nil {
		return raw
	}
	return encoded
}

func restoreJSONValue(v any, restoreMap map[string]string) (any, bool) {
	switch tv := v.(type) {
	case string:
		if tv == "" {
			return tv, false
		}
		trimmed := strings.TrimSpace(tv)
		if len(trimmed) >= 2 && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid([]byte(trimmed)) {
			// Stringified JSON (e.g. OpenAI tool_calls[].function.arguments): restore recursively
			// so quotes/backslashes/newlines stay valid inside the inner JSON too.
			dec := json.NewDecoder(strings.NewReader(trimmed))
			dec.UseNumber()
			var inner any
			if err := dec.Decode(&inner); err == nil {
				if restoredInner, innerChanged := restoreJSONValue(inner, restoreMap); innerChanged {
					if enc, err := marshalJSONNoEscape(restoredInner); err == nil {
						return string(enc), true
					}
				}
				return tv, false
			}
		}
		out := RestoreRedactedText(tv, restoreMap)
		return out, out != tv
	case []any:
		changed := false
		for i, item := range tv {
			if next, ok := restoreJSONValue(item, restoreMap); ok {
				tv[i] = next
				changed = true
			}
		}
		return tv, changed
	case map[string]any:
		changed := false
		for k, val := range tv {
			if next, ok := restoreJSONValue(val, restoreMap); ok {
				tv[k] = next
				changed = true
			}
		}
		return tv, changed
	default:
		return v, false
	}
}

// ssePassthroughPIIRestorer restores L0 PII placeholders in same-protocol SSE passthrough
// streams without corrupting JSON/SSE framing and while handling placeholders split across
// consecutive `data:` frames.
type ssePassthroughPIIRestorer struct {
	protocol       string
	restoreMap     map[string]string
	jsonRestoreMap map[string]string
	lineBuf        bytes.Buffer
	pendingEvent   string

	// Per-stream incremental restorers keyed by choice/block/tool index.
	openAIText  map[int]*streamingPIIRestorer
	openAIThink map[int]*streamingPIIRestorer
	openAITool  map[string]*streamingPIIRestorer
	openAILast  struct {
		id    string
		model string
	}

	anthroText  map[int]*streamingPIIRestorer
	anthroThink map[int]*streamingPIIRestorer
	anthroTool  map[int]*streamingPIIRestorer

	respText  *streamingPIIRestorer
	respThink *streamingPIIRestorer
	respTool  map[string]*streamingPIIRestorer

	geminiText  *streamingPIIRestorer
	geminiThink *streamingPIIRestorer
}

func newSSEPassthroughPIIRestorer(protocol string, restoreMap map[string]string) *ssePassthroughPIIRestorer {
	if len(restoreMap) == 0 {
		return nil
	}
	return &ssePassthroughPIIRestorer{
		protocol:       NormalizeProtocol(protocol),
		restoreMap:     restoreMap,
		jsonRestoreMap: jsonEscapedRestoreMap(restoreMap),
		openAIText:     make(map[int]*streamingPIIRestorer),
		openAIThink:    make(map[int]*streamingPIIRestorer),
		openAITool:     make(map[string]*streamingPIIRestorer),
		anthroText:     make(map[int]*streamingPIIRestorer),
		anthroThink:    make(map[int]*streamingPIIRestorer),
		anthroTool:     make(map[int]*streamingPIIRestorer),
		respTool:       make(map[string]*streamingPIIRestorer),
	}
}

func (s *ssePassthroughPIIRestorer) Write(chunk []byte) []byte {
	if s == nil || len(chunk) == 0 {
		return chunk
	}
	s.lineBuf.Write(chunk)
	var out bytes.Buffer
	for {
		data := s.lineBuf.Bytes()
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			break
		}
		line := data[:idx]
		hasCR := len(line) > 0 && line[len(line)-1] == '\r'
		if hasCR {
			line = line[:len(line)-1]
		}
		s.processLine(line, hasCR, &out)
		s.lineBuf.Next(idx + 1)
	}
	if out.Len() == 0 {
		return nil
	}
	return out.Bytes()
}

func (s *ssePassthroughPIIRestorer) Flush() []byte {
	if s == nil {
		return nil
	}
	var out bytes.Buffer
	if s.lineBuf.Len() > 0 {
		line := bytes.TrimRight(s.lineBuf.Bytes(), "\r\n")
		s.processLine(line, false, &out)
		s.lineBuf.Reset()
	}
	s.flushAllPending(&out)
	if out.Len() == 0 {
		return nil
	}
	return out.Bytes()
}

func (s *ssePassthroughPIIRestorer) writeLineEnding(out *bytes.Buffer, hasCR bool) {
	if hasCR {
		out.WriteByte('\r')
	}
	out.WriteByte('\n')
}

func (s *ssePassthroughPIIRestorer) processLine(line []byte, hasCR bool, out *bytes.Buffer) {
	if len(line) == 0 {
		s.pendingEvent = ""
		s.writeLineEnding(out, hasCR)
		return
	}
	if bytes.HasPrefix(line, sseEventPrefixBytes) {
		s.pendingEvent = string(bytes.TrimSpace(line[len(sseEventPrefixBytes):]))
		out.Write(line)
		s.writeLineEnding(out, hasCR)
		return
	}
	if !bytes.HasPrefix(line, sseDataPrefixBytes) {
		out.Write(line)
		s.writeLineEnding(out, hasCR)
		return
	}

	raw := bytes.TrimSpace(line[len(sseDataPrefixBytes):])
	if len(raw) == 0 {
		out.Write(line)
		s.writeLineEnding(out, hasCR)
		return
	}
	if bytes.Equal(raw, sseDoneBytes) {
		// Flush any held partial placeholder tails BEFORE forwarding [DONE].
		s.flushAllPending(out)
		out.Write(line)
		s.writeLineEnding(out, hasCR)
		return
	}

	var restored []byte
	switch s.protocol {
	case ProtocolOpenAI:
		restored = s.processOpenAIFrame(raw, out)
	case ProtocolAnthropic:
		restored = s.processAnthropicFrame(raw, out)
	case ProtocolOpenAIResponses:
		restored = s.processResponsesFrame(raw, out)
	case ProtocolGemini:
		restored = s.processGeminiFrame(raw, out)
	default:
		restored = restoreRedactedJSON(raw, s.restoreMap)
	}
	out.WriteString("data: ")
	out.Write(restored)
	s.writeLineEnding(out, hasCR)
}

func (s *ssePassthroughPIIRestorer) getOpenAIText(idx int) *streamingPIIRestorer {
	r := s.openAIText[idx]
	if r == nil {
		r = newStreamingPIIRestorer(s.restoreMap)
		s.openAIText[idx] = r
	}
	return r
}

func (s *ssePassthroughPIIRestorer) getOpenAIThink(idx int) *streamingPIIRestorer {
	r := s.openAIThink[idx]
	if r == nil {
		r = newStreamingPIIRestorer(s.restoreMap)
		s.openAIThink[idx] = r
	}
	return r
}

func (s *ssePassthroughPIIRestorer) getOpenAITool(choiceIdx, toolIdx int) *streamingPIIRestorer {
	key := strconv.Itoa(choiceIdx) + ":" + strconv.Itoa(toolIdx)
	r := s.openAITool[key]
	if r == nil {
		r = newStreamingPIIRestorer(s.jsonRestoreMap)
		s.openAITool[key] = r
	}
	return r
}

func (s *ssePassthroughPIIRestorer) processOpenAIFrame(raw []byte, out *bytes.Buffer) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	if id, ok := obj["id"].(string); ok && id != "" {
		s.openAILast.id = id
	}
	if model, ok := obj["model"].(string); ok && model != "" {
		s.openAILast.model = model
	}

	choices, ok := obj["choices"].([]any)
	if !ok {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	for i, chRaw := range choices {
		ch, ok := chRaw.(map[string]any)
		if !ok {
			continue
		}
		choiceIdx := i
		if idxNum, ok := ch["index"].(json.Number); ok {
			if n, err := idxNum.Int64(); err == nil {
				choiceIdx = int(n)
			}
		}
		if delta, ok := ch["delta"].(map[string]any); ok {
			if txt, ok := delta["content"].(string); ok && txt != "" {
				delta["content"] = s.getOpenAIText(choiceIdx).WriteString(txt)
			}
			if think, ok := delta["reasoning_content"].(string); ok && think != "" {
				delta["reasoning_content"] = s.getOpenAIThink(choiceIdx).WriteString(think)
			}
			if think, ok := delta["reasoning"].(string); ok && think != "" {
				delta["reasoning"] = s.getOpenAIThink(choiceIdx).WriteString(think)
			}
			if tcs, ok := delta["tool_calls"].([]any); ok {
				for j, tcRaw := range tcs {
					tc, ok := tcRaw.(map[string]any)
					if !ok {
						continue
					}
					toolIdx := j
					if idxNum, ok := tc["index"].(json.Number); ok {
						if n, err := idxNum.Int64(); err == nil {
							toolIdx = int(n)
						}
					}
					if fn, ok := tc["function"].(map[string]any); ok {
						if args, ok := fn["arguments"].(string); ok && args != "" {
							fn["arguments"] = s.getOpenAITool(choiceIdx, toolIdx).WriteString(args)
						}
					}
				}
			}
		}
		// If finish_reason is non-nil on this choice, flush any pending tails BEFORE emitting finish chunk.
		if fr, exists := ch["finish_reason"]; exists && fr != nil && fr != "" {
			s.flushOpenAIChoice(choiceIdx, out)
		}
	}
	enc, err := marshalJSONNoEscape(obj)
	if err != nil {
		return raw
	}
	return enc
}

func (s *ssePassthroughPIIRestorer) flushOpenAIChoice(choiceIdx int, out *bytes.Buffer) {
	delta := map[string]any{}
	if r := s.openAIThink[choiceIdx]; r != nil {
		if tail := r.FlushString(); tail != "" {
			delta["reasoning_content"] = tail
		}
	}
	if r := s.openAIText[choiceIdx]; r != nil {
		if tail := r.FlushString(); tail != "" {
			delta["content"] = tail
		}
	}
	prefix := strconv.Itoa(choiceIdx) + ":"
	var toolKeys []string
	for k := range s.openAITool {
		if strings.HasPrefix(k, prefix) {
			toolKeys = append(toolKeys, k)
		}
	}
	sort.Strings(toolKeys)
	var toolDeltas []map[string]any
	for _, k := range toolKeys {
		if tail := s.openAITool[k].FlushString(); tail != "" {
			tIdx, _ := strconv.Atoi(strings.TrimPrefix(k, prefix))
			toolDeltas = append(toolDeltas, map[string]any{
				"index":    tIdx,
				"function": map[string]any{"arguments": tail},
			})
		}
	}
	if len(toolDeltas) > 0 {
		delta["tool_calls"] = toolDeltas
	}
	if len(delta) == 0 {
		return
	}
	frame := map[string]any{
		"id":      s.openAILast.id,
		"object":  "chat.completion.chunk",
		"model":   s.openAILast.model,
		"choices": []map[string]any{{"index": choiceIdx, "delta": delta, "finish_reason": nil}},
	}
	if enc, err := marshalJSONNoEscape(frame); err == nil {
		out.WriteString("data: ")
		out.Write(enc)
		out.WriteString("\n\n")
	}
}

func (s *ssePassthroughPIIRestorer) processAnthropicFrame(raw []byte, out *bytes.Buffer) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	evType, _ := obj["type"].(string)
	if evType == "" {
		evType = s.pendingEvent
	}
	blkIdx := 0
	if idxNum, ok := obj["index"].(json.Number); ok {
		if n, err := idxNum.Int64(); err == nil {
			blkIdx = int(n)
		}
	}
	switch evType {
	case "content_block_delta":
		if delta, ok := obj["delta"].(map[string]any); ok {
			dType, _ := delta["type"].(string)
			switch dType {
			case "text_delta":
				if txt, ok := delta["text"].(string); ok && txt != "" {
					r := s.anthroText[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.restoreMap)
						s.anthroText[blkIdx] = r
					}
					delta["text"] = r.WriteString(txt)
				}
			case "thinking_delta":
				if think, ok := delta["thinking"].(string); ok && think != "" {
					r := s.anthroThink[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.restoreMap)
						s.anthroThink[blkIdx] = r
					}
					delta["thinking"] = r.WriteString(think)
				}
			case "input_json_delta":
				if pj, ok := delta["partial_json"].(string); ok && pj != "" {
					r := s.anthroTool[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.jsonRestoreMap)
						s.anthroTool[blkIdx] = r
					}
					delta["partial_json"] = r.WriteString(pj)
				}
			}
		}
	case "content_block_stop":
		s.flushAnthropicBlock(blkIdx, out)
	case "message_delta", "message_stop":
		s.flushAllAnthropic(out)
	default:
		if restored, changed := restoreJSONValue(obj, s.restoreMap); changed {
			if m, ok := restored.(map[string]any); ok {
				obj = m
			}
		}
	}
	enc, err := marshalJSONNoEscape(obj)
	if err != nil {
		return raw
	}
	return enc
}

func (s *ssePassthroughPIIRestorer) flushAnthropicBlock(blkIdx int, out *bytes.Buffer) {
	emit := func(delta map[string]any) {
		frame := map[string]any{
			"type":  "content_block_delta",
			"index": blkIdx,
			"delta": delta,
		}
		if enc, err := marshalJSONNoEscape(frame); err == nil {
			out.WriteString("event: content_block_delta\ndata: ")
			out.Write(enc)
			out.WriteString("\n\n")
		}
	}
	if r := s.anthroThink[blkIdx]; r != nil {
		if tail := r.FlushString(); tail != "" {
			emit(map[string]any{"type": "thinking_delta", "thinking": tail})
		}
	}
	if r := s.anthroText[blkIdx]; r != nil {
		if tail := r.FlushString(); tail != "" {
			emit(map[string]any{"type": "text_delta", "text": tail})
		}
	}
	if r := s.anthroTool[blkIdx]; r != nil {
		if tail := r.FlushString(); tail != "" {
			emit(map[string]any{"type": "input_json_delta", "partial_json": tail})
		}
	}
}

func (s *ssePassthroughPIIRestorer) flushAllAnthropic(out *bytes.Buffer) {
	seen := make(map[int]struct{})
	for k := range s.anthroThink {
		seen[k] = struct{}{}
	}
	for k := range s.anthroText {
		seen[k] = struct{}{}
	}
	for k := range s.anthroTool {
		seen[k] = struct{}{}
	}
	var idxs []int
	for k := range seen {
		idxs = append(idxs, k)
	}
	sort.Ints(idxs)
	for _, idx := range idxs {
		s.flushAnthropicBlock(idx, out)
	}
}

func (s *ssePassthroughPIIRestorer) processResponsesFrame(raw []byte, out *bytes.Buffer) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	evType, _ := obj["type"].(string)
	if evType == "" {
		evType = s.pendingEvent
	}
	switch evType {
	case "response.output_text.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			if s.respText == nil {
				s.respText = newStreamingPIIRestorer(s.restoreMap)
			}
			obj["delta"] = s.respText.WriteString(delta)
		}
	case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			if s.respThink == nil {
				s.respThink = newStreamingPIIRestorer(s.restoreMap)
			}
			obj["delta"] = s.respThink.WriteString(delta)
		}
	case "response.function_call_arguments.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			itemID, _ := obj["item_id"].(string)
			r := s.respTool[itemID]
			if r == nil {
				r = newStreamingPIIRestorer(s.jsonRestoreMap)
				s.respTool[itemID] = r
			}
			obj["delta"] = r.WriteString(delta)
		}
	case "response.output_text.done", "response.function_call_arguments.done", "response.completed", "response.incomplete":
		s.flushResponses(out)
		if restored, changed := restoreJSONValue(obj, s.restoreMap); changed {
			if m, ok := restored.(map[string]any); ok {
				obj = m
			}
		}
	default:
		if restored, changed := restoreJSONValue(obj, s.restoreMap); changed {
			if m, ok := restored.(map[string]any); ok {
				obj = m
			}
		}
	}
	enc, err := marshalJSONNoEscape(obj)
	if err != nil {
		return raw
	}
	return enc
}

func (s *ssePassthroughPIIRestorer) flushResponses(out *bytes.Buffer) {
	if s.respThink != nil {
		if tail := s.respThink.FlushString(); tail != "" {
			if enc, err := marshalJSONNoEscape(map[string]any{"type": "response.reasoning_text.delta", "delta": tail}); err == nil {
				out.WriteString("event: response.reasoning_text.delta\ndata: ")
				out.Write(enc)
				out.WriteString("\n\n")
			}
		}
	}
	if s.respText != nil {
		if tail := s.respText.FlushString(); tail != "" {
			if enc, err := marshalJSONNoEscape(map[string]any{"type": "response.output_text.delta", "delta": tail}); err == nil {
				out.WriteString("event: response.output_text.delta\ndata: ")
				out.Write(enc)
				out.WriteString("\n\n")
			}
		}
	}
	var keys []string
	for k := range s.respTool {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, itemID := range keys {
		if tail := s.respTool[itemID].FlushString(); tail != "" {
			frame := map[string]any{"type": "response.function_call_arguments.delta", "delta": tail}
			if itemID != "" {
				frame["item_id"] = itemID
			}
			if enc, err := marshalJSONNoEscape(frame); err == nil {
				out.WriteString("event: response.function_call_arguments.delta\ndata: ")
				out.Write(enc)
				out.WriteString("\n\n")
			}
		}
	}
}

func (s *ssePassthroughPIIRestorer) processGeminiFrame(raw []byte, out *bytes.Buffer) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	cands, ok := obj["candidates"].([]any)
	if !ok {
		return restoreRedactedJSON(raw, s.restoreMap)
	}
	hasFinish := false
	for _, cRaw := range cands {
		cand, ok := cRaw.(map[string]any)
		if !ok {
			continue
		}
		if fr, ok := cand["finishReason"].(string); ok && fr != "" {
			hasFinish = true
		}
		content, ok := cand["content"].(map[string]any)
		if !ok {
			continue
		}
		parts, ok := content["parts"].([]any)
		if !ok {
			continue
		}
		for _, pRaw := range parts {
			part, ok := pRaw.(map[string]any)
			if !ok {
				continue
			}
			if fc, ok := part["functionCall"].(map[string]any); ok {
				if restored, changed := restoreJSONValue(fc, s.restoreMap); changed {
					part["functionCall"] = restored
				}
				continue
			}
			txt, ok := part["text"].(string)
			if !ok || txt == "" {
				continue
			}
			if thought, _ := part["thought"].(bool); thought {
				if s.geminiThink == nil {
					s.geminiThink = newStreamingPIIRestorer(s.restoreMap)
				}
				part["text"] = s.geminiThink.WriteString(txt)
			} else {
				if s.geminiText == nil {
					s.geminiText = newStreamingPIIRestorer(s.restoreMap)
				}
				part["text"] = s.geminiText.WriteString(txt)
			}
		}
	}
	if hasFinish {
		s.flushGemini(out)
	}
	enc, err := marshalJSONNoEscape(obj)
	if err != nil {
		return raw
	}
	return enc
}

func (s *ssePassthroughPIIRestorer) flushGemini(out *bytes.Buffer) {
	var parts []map[string]any
	if s.geminiThink != nil {
		if tail := s.geminiThink.FlushString(); tail != "" {
			parts = append(parts, map[string]any{"text": tail, "thought": true})
		}
	}
	if s.geminiText != nil {
		if tail := s.geminiText.FlushString(); tail != "" {
			parts = append(parts, map[string]any{"text": tail})
		}
	}
	if len(parts) == 0 {
		return
	}
	frame := map[string]any{
		"candidates": []map[string]any{
			{"content": map[string]any{"role": "model", "parts": parts}},
		},
	}
	if enc, err := marshalJSONNoEscape(frame); err == nil {
		out.WriteString("data: ")
		out.Write(enc)
		out.WriteString("\n\n")
	}
}

func (s *ssePassthroughPIIRestorer) flushAllPending(out *bytes.Buffer) {
	switch s.protocol {
	case ProtocolOpenAI:
		seen := make(map[int]struct{})
		for k := range s.openAIText {
			seen[k] = struct{}{}
		}
		for k := range s.openAIThink {
			seen[k] = struct{}{}
		}
		for k := range s.openAITool {
			if colon := strings.IndexByte(k, ':'); colon > 0 {
				if idx, err := strconv.Atoi(k[:colon]); err == nil {
					seen[idx] = struct{}{}
				}
			}
		}
		var idxs []int
		for k := range seen {
			idxs = append(idxs, k)
		}
		sort.Ints(idxs)
		for _, idx := range idxs {
			s.flushOpenAIChoice(idx, out)
		}
	case ProtocolAnthropic:
		s.flushAllAnthropic(out)
	case ProtocolOpenAIResponses:
		s.flushResponses(out)
	case ProtocolGemini:
		s.flushGemini(out)
	}
}
