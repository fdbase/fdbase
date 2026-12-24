package gateway

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

var jsonUnicodeEscapeBytes = []byte(`\u`)

// keyNeedsJSONEscape reports whether k contains any byte that may be backslash-escaped
// inside a JSON string literal (excluding \uXXXX which is checked separately).
func keyNeedsJSONEscape(k string) bool {
	for i := 0; i < len(k); i++ {
		c := k[i]
		if c < 0x20 || c == '"' || c == '\\' || c == '/' {
			return true
		}
	}
	return false
}

// bytesContainsString reports whether s appears as a literal byte subsequence in b
// with zero heap allocations using stdlib SIMD bytes.IndexByte.
func bytesContainsString(b []byte, s string) bool {
	n := len(s)
	if n == 0 {
		return true
	}
	if n > len(b) {
		return false
	}
	first := s[0]
	if n == 1 {
		return bytes.IndexByte(b, first) >= 0
	}
	second := s[1]
	last := s[n-1]
	off := 0
	limit := len(b) - n
	for off <= limit {
		idx := bytes.IndexByte(b[off:limit+1], first)
		if idx < 0 {
			return false
		}
		pos := off + idx
		if b[pos+1] == second && b[pos+n-1] == last {
			match := true
			for j := 2; j < n-1; j++ {
				if b[pos+j] != s[j] {
					match = false
					break
				}
			}
			if match {
				return true
			}
		}
		off = pos + 1
	}
	return false
}

// rawMayContainRestoreKey returns false ONLY when it is mathematically impossible for any
// decoded JSON string (or nested stringified JSON) or plain text in raw to contain any
// non-empty key in restoreMap. Performs zero heap allocations on clean inputs.
func rawMayContainRestoreKey(raw []byte, restoreMap map[string]string) bool {
	if bytes.Index(raw, jsonUnicodeEscapeBytes) >= 0 {
		return true
	}
	hasBackslash := bytes.IndexByte(raw, '\\') >= 0
	for k := range restoreMap {
		if k == "" {
			continue
		}
		if hasBackslash && keyNeedsJSONEscape(k) {
			return true
		}
		if bytesContainsString(raw, k) {
			return true
		}
	}
	return false
}

// piiRestorePlan precomputes sorted keys, common prefix, and a single strings.Replacer
// so recursive JSON restoration avoids re-sorting and rebuilding replacers per string field.
type piiRestorePlan struct {
	keys            []string
	singleKey       string
	singleVal       string
	replacer        *strings.Replacer
	commonPrefix    string
	singleFirstByte byte
}

func newPIIRestorePlan(restoreMap map[string]string) *piiRestorePlan {
	keys := sortedRestoreKeys(restoreMap)
	if len(keys) == 0 {
		return nil
	}
	p := &piiRestorePlan{
		keys:         keys,
		commonPrefix: keys[0],
	}
	if len(keys) == 1 {
		p.singleKey = keys[0]
		p.singleVal = restoreMap[keys[0]]
		p.singleFirstByte = keys[0][0]
		return p
	}
	pairs := make([]string, 0, len(keys)*2)
	single := keys[0][0]
	sameFirst := true
	for idx, k := range keys {
		pairs = append(pairs, k, restoreMap[k])
		if k[0] != single {
			sameFirst = false
		}
		if idx > 0 {
			n := min(len(p.commonPrefix), len(k))
			i := 0
			for i < n && p.commonPrefix[i] == k[i] {
				i++
			}
			p.commonPrefix = p.commonPrefix[:i]
		}
	}
	if sameFirst {
		p.singleFirstByte = single
	}
	p.replacer = strings.NewReplacer(pairs...)
	return p
}

func (p *piiRestorePlan) mayContainString(s string) bool {
	if p == nil || s == "" {
		return false
	}
	if len(p.commonPrefix) >= 2 {
		return strings.Contains(s, p.commonPrefix)
	}
	if p.singleFirstByte != 0 {
		return strings.IndexByte(s, p.singleFirstByte) >= 0
	}
	for _, k := range p.keys {
		if strings.Contains(s, k) {
			return true
		}
	}
	return false
}

func (p *piiRestorePlan) replace(s string) string {
	if p == nil || s == "" || !p.mayContainString(s) {
		return s
	}
	if len(p.keys) == 1 {
		if !strings.Contains(s, p.singleKey) {
			return s
		}
		return strings.ReplaceAll(s, p.singleKey, p.singleVal)
	}
	return p.replacer.Replace(s)
}

// jsonStringInterior returns the JSON-escaped interior of s (without surrounding quotes)
// so restored secrets containing '"', '\\', '\n', '\r', '\t', or control chars never break
// JSON or SSE framing when substituted into partial JSON string fragments.
func jsonStringInterior(s string) string {
	// Zero-alloc fast path for plain ASCII secrets without quotes, backslashes, or control chars.
	needsEscape := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c == '"' || c == '\\' || c >= utf8.RuneSelf {
			needsEscape = true
			break
		}
	}
	if !needsEscape {
		return s
	}
	var buf bytes.Buffer
	buf.Grow(len(s) + 16)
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

func marshalJSONNoEscapeHint(v any, sizeHint int) ([]byte, error) {
	var buf bytes.Buffer
	if sizeHint > 0 {
		buf.Grow(sizeHint)
	}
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
	// Zero-alloc fast path: if no placeholder key (nor a \u / JSON-escaped form) can exist
	// in raw, skip json.Valid, json.Decoder, map/slice allocation, and re-marshaling entirely.
	if !rawMayContainRestoreKey(trimmed, restoreMap) {
		return raw
	}
	plan := newPIIRestorePlan(restoreMap)
	if plan == nil {
		return raw
	}
	if !json.Valid(trimmed) {
		rawStr := string(raw)
		out := plan.replace(rawStr)
		if out == rawStr {
			return raw
		}
		return []byte(out)
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		return []byte(plan.replace(string(raw)))
	}
	restored, changed := restoreJSONValueWithPlan(doc, plan)
	if !changed {
		return raw
	}
	encoded, err := marshalJSONNoEscapeHint(restored, len(trimmed)+64)
	if err != nil {
		return raw
	}
	return encoded
}

func restoreJSONValue(v any, restoreMap map[string]string) (any, bool) {
	plan := newPIIRestorePlan(restoreMap)
	if plan == nil {
		return v, false
	}
	return restoreJSONValueWithPlan(v, plan)
}

func restoreJSONValueWithPlan(v any, plan *piiRestorePlan) (any, bool) {
	switch tv := v.(type) {
	case string:
		if tv == "" || !plan.mayContainString(tv) {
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
				if restoredInner, innerChanged := restoreJSONValueWithPlan(inner, plan); innerChanged {
					if enc, err := marshalJSONNoEscapeHint(restoredInner, len(trimmed)+32); err == nil {
						return string(enc), true
					}
				}
				return tv, false
			}
		}
		out := plan.replace(tv)
		return out, out != tv
	case []any:
		changed := false
		for i, item := range tv {
			if next, ok := restoreJSONValueWithPlan(item, plan); ok {
				tv[i] = next
				changed = true
			}
		}
		return tv, changed
	case map[string]any:
		changed := false
		for k, val := range tv {
			if next, ok := restoreJSONValueWithPlan(val, plan); ok {
				tv[k] = next
				changed = true
			}
		}
		return tv, changed
	default:
		return v, false
	}
}

type sseFastFilterMode uint8

const (
	sseFastNone sseFastFilterMode = iota
	sseFastCommonPrefix2
	sseFastSingleByte
	sseFastKeyScan
)

// ssePassthroughPIIRestorer restores L0 PII placeholders in same-protocol SSE passthrough
// streams without corrupting JSON/SSE framing and while handling placeholders split across
// consecutive `data:` frames.
type ssePassthroughPIIRestorer struct {
	protocol       string
	restoreMap     map[string]string
	jsonRestoreMap map[string]string
	restorePlan    *piiRestorePlan
	lineBuf        bytes.Buffer
	pendingEvent   string

	// Precomputed zero-alloc fast-path filter so clean SSE frames skip json.Decoder /
	// map[string]any / json.Encoder completely.
	fastMode        sseFastFilterMode
	cp2             [2]byte
	cp0Quote        [2]byte
	cp0Slash        [2]byte
	singleFirstByte byte
	fastKeys        []string

	// Per-stream incremental restorers keyed by choice/block/tool index (lazily allocated).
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
	s := &ssePassthroughPIIRestorer{
		protocol:   NormalizeProtocol(protocol),
		restoreMap: restoreMap,
	}

	// Compute fast-path filter with zero map/replacer allocations on construction.
	var (
		firstKey       string
		commonPrefix   string
		distinctFirst  int
		singleFirst    byte
		nonEmptyCount  int
		allPlainKeys   = true
		hasSingleByteK bool
	)
	for k := range restoreMap {
		if k == "" {
			continue
		}
		nonEmptyCount++
		if keyNeedsJSONEscape(k) {
			allPlainKeys = false
		}
		if len(k) == 1 {
			hasSingleByteK = true
		}
		if firstKey == "" {
			firstKey = k
			commonPrefix = k
			singleFirst = k[0]
			distinctFirst = 1
			continue
		}
		if k[0] != singleFirst {
			distinctFirst = 2
		}
		n := min(len(commonPrefix), len(k))
		i := 0
		for i < n && commonPrefix[i] == k[i] {
			i++
		}
		commonPrefix = commonPrefix[:i]
	}
	if nonEmptyCount == 0 {
		return nil
	}
	if allPlainKeys {
		if len(commonPrefix) >= 2 {
			s.fastMode = sseFastCommonPrefix2
			s.cp2 = [2]byte{commonPrefix[0], commonPrefix[1]}
			s.cp0Quote = [2]byte{commonPrefix[0], '"'}
			s.cp0Slash = [2]byte{commonPrefix[0], '\\'}
		} else if distinctFirst == 1 {
			s.fastMode = sseFastSingleByte
			s.singleFirstByte = singleFirst
		} else if nonEmptyCount <= 8 && !hasSingleByteK {
			s.fastMode = sseFastKeyScan
			s.fastKeys = make([]string, 0, nonEmptyCount)
			for k := range restoreMap {
				if k != "" {
					s.fastKeys = append(s.fastKeys, k)
				}
			}
		}
	}
	return s
}

func (s *ssePassthroughPIIRestorer) getJSONRestoreMap() map[string]string {
	if s.jsonRestoreMap == nil {
		s.jsonRestoreMap = jsonEscapedRestoreMap(s.restoreMap)
	}
	return s.jsonRestoreMap
}

func (s *ssePassthroughPIIRestorer) getRestorePlan() *piiRestorePlan {
	if s.restorePlan == nil {
		s.restorePlan = newPIIRestorePlan(s.restoreMap)
	}
	return s.restorePlan
}

func (s *ssePassthroughPIIRestorer) isKnownJSONProtocol() bool {
	switch s.protocol {
	case ProtocolOpenAI, ProtocolAnthropic, ProtocolOpenAIResponses, ProtocolGemini:
		return true
	default:
		return false
	}
}

func (s *ssePassthroughPIIRestorer) hasPending() bool {
	switch s.protocol {
	case ProtocolOpenAI:
		for _, r := range s.openAIText {
			if r.pending != "" {
				return true
			}
		}
		for _, r := range s.openAIThink {
			if r.pending != "" {
				return true
			}
		}
		for _, r := range s.openAITool {
			if r.pending != "" {
				return true
			}
		}
	case ProtocolAnthropic:
		for _, r := range s.anthroText {
			if r.pending != "" {
				return true
			}
		}
		for _, r := range s.anthroThink {
			if r.pending != "" {
				return true
			}
		}
		for _, r := range s.anthroTool {
			if r.pending != "" {
				return true
			}
		}
	case ProtocolOpenAIResponses:
		if (s.respText != nil && s.respText.pending != "") || (s.respThink != nil && s.respThink.pending != "") {
			return true
		}
		for _, r := range s.respTool {
			if r.pending != "" {
				return true
			}
		}
	case ProtocolGemini:
		return (s.geminiText != nil && s.geminiText.pending != "") || (s.geminiThink != nil && s.geminiThink.pending != "")
	}
	return false
}

// frameMayContainOrPrefix returns false ONLY when raw JSON bytes cannot possibly contain
// any placeholder key OR any trailing proper prefix of a placeholder key at the end of a
// JSON string value. Zero heap allocations.
func (s *ssePassthroughPIIRestorer) frameMayContainOrPrefix(raw []byte) bool {
	if s.fastMode == sseFastNone {
		return true
	}
	if bytes.Index(raw, jsonUnicodeEscapeBytes) >= 0 {
		return true
	}
	switch s.fastMode {
	case sseFastCommonPrefix2:
		if bytes.Index(raw, s.cp2[:]) >= 0 {
			return true
		}
		if bytes.Index(raw, s.cp0Quote[:]) >= 0 {
			return true
		}
		if bytes.Index(raw, s.cp0Slash[:]) >= 0 {
			return true
		}
		return false
	case sseFastSingleByte:
		return bytes.IndexByte(raw, s.singleFirstByte) >= 0
	case sseFastKeyScan:
		var pair [2]byte
		for _, k := range s.fastKeys {
			pair[0], pair[1] = k[0], k[1]
			if bytes.Index(raw, pair[:]) >= 0 {
				return true
			}
			pair[1] = '"'
			if bytes.Index(raw, pair[:]) >= 0 {
				return true
			}
			pair[1] = '\\'
			if bytes.Index(raw, pair[:]) >= 0 {
				return true
			}
		}
		return false
	default:
		return true
	}
}

// canPassthroughWholeChunk returns true when an entire newline-terminated chunk can be
// forwarded untouched with zero copies, zero allocations, and zero JSON decoding.
func (s *ssePassthroughPIIRestorer) canPassthroughWholeChunk(chunk []byte) bool {
	if !s.isKnownJSONProtocol() || s.fastMode == sseFastNone || s.pendingEvent != "" {
		return false
	}
	if s.frameMayContainOrPrefix(chunk) {
		return false
	}
	hasOpenEvent := false
	rest := chunk
	for len(rest) > 0 {
		idx := bytes.IndexByte(rest, '\n')
		if idx < 0 {
			return false
		}
		line := rest[:idx]
		rest = rest[idx+1:]
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		if len(line) == 0 {
			hasOpenEvent = false
			continue
		}
		if bytes.HasPrefix(line, sseEventPrefixBytes) {
			hasOpenEvent = true
			continue
		}
		if bytes.HasPrefix(line, sseDataPrefixBytes) {
			raw := bytes.TrimSpace(line[len(sseDataPrefixBytes):])
			if len(raw) == 0 || bytes.Equal(raw, sseDoneBytes) {
				continue
			}
			if raw[0] != '{' {
				return false
			}
		}
	}
	return !hasOpenEvent
}

func (s *ssePassthroughPIIRestorer) Write(chunk []byte) []byte {
	if s == nil || len(chunk) == 0 {
		return chunk
	}
	// Whole-chunk zero-copy, zero-alloc fast path for clean SSE frames.
	if s.lineBuf.Len() == 0 && chunk[len(chunk)-1] == '\n' && !s.hasPending() && s.canPassthroughWholeChunk(chunk) {
		return chunk
	}

	var out bytes.Buffer
	out.Grow(len(chunk))

	if s.lineBuf.Len() == 0 {
		// Scan chunk directly without copying complete lines through s.lineBuf.
		rest := chunk
		for {
			idx := bytes.IndexByte(rest, '\n')
			if idx < 0 {
				if len(rest) > 0 {
					s.lineBuf.Write(rest)
				}
				break
			}
			line := rest[:idx]
			hasCR := len(line) > 0 && line[len(line)-1] == '\r'
			if hasCR {
				line = line[:len(line)-1]
			}
			s.processLine(line, hasCR, &out)
			rest = rest[idx+1:]
		}
	} else {
		s.lineBuf.Write(chunk)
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
	if s.lineBuf.Len() == 0 && !s.hasPending() {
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

	// Per-line zero-alloc fast path for clean JSON SSE frames when no placeholder tail is pending.
	if raw[0] == '{' && s.isKnownJSONProtocol() && !s.hasPending() && !s.frameMayContainOrPrefix(raw) {
		out.WriteString("data: ")
		out.Write(raw)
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
	if s.openAIText == nil {
		s.openAIText = make(map[int]*streamingPIIRestorer, 1)
	}
	r := s.openAIText[idx]
	if r == nil {
		r = newStreamingPIIRestorer(s.restoreMap)
		s.openAIText[idx] = r
	}
	return r
}

func (s *ssePassthroughPIIRestorer) getOpenAIThink(idx int) *streamingPIIRestorer {
	if s.openAIThink == nil {
		s.openAIThink = make(map[int]*streamingPIIRestorer, 1)
	}
	r := s.openAIThink[idx]
	if r == nil {
		r = newStreamingPIIRestorer(s.restoreMap)
		s.openAIThink[idx] = r
	}
	return r
}

func (s *ssePassthroughPIIRestorer) getOpenAITool(choiceIdx, toolIdx int) *streamingPIIRestorer {
	if s.openAITool == nil {
		s.openAITool = make(map[string]*streamingPIIRestorer, 1)
	}
	key := strconv.Itoa(choiceIdx) + ":" + strconv.Itoa(toolIdx)
	r := s.openAITool[key]
	if r == nil {
		r = newStreamingPIIRestorer(s.getJSONRestoreMap())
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
	changed := false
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
				next := s.getOpenAIText(choiceIdx).WriteString(txt)
				if next != txt {
					delta["content"] = next
					changed = true
				}
			}
			if think, ok := delta["reasoning_content"].(string); ok && think != "" {
				next := s.getOpenAIThink(choiceIdx).WriteString(think)
				if next != think {
					delta["reasoning_content"] = next
					changed = true
				}
			}
			if think, ok := delta["reasoning"].(string); ok && think != "" {
				next := s.getOpenAIThink(choiceIdx).WriteString(think)
				if next != think {
					delta["reasoning"] = next
					changed = true
				}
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
							next := s.getOpenAITool(choiceIdx, toolIdx).WriteString(args)
							if next != args {
								fn["arguments"] = next
								changed = true
							}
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
	if !changed {
		return raw
	}
	enc, err := marshalJSONNoEscapeHint(obj, len(raw)+64)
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
	if len(s.openAITool) > 0 {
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
	if enc, err := marshalJSONNoEscapeHint(frame, 192); err == nil {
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
	changed := false
	switch evType {
	case "content_block_delta":
		if delta, ok := obj["delta"].(map[string]any); ok {
			dType, _ := delta["type"].(string)
			switch dType {
			case "text_delta":
				if txt, ok := delta["text"].(string); ok && txt != "" {
					if s.anthroText == nil {
						s.anthroText = make(map[int]*streamingPIIRestorer, 1)
					}
					r := s.anthroText[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.restoreMap)
						s.anthroText[blkIdx] = r
					}
					if next := r.WriteString(txt); next != txt {
						delta["text"] = next
						changed = true
					}
				}
			case "thinking_delta":
				if think, ok := delta["thinking"].(string); ok && think != "" {
					if s.anthroThink == nil {
						s.anthroThink = make(map[int]*streamingPIIRestorer, 1)
					}
					r := s.anthroThink[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.restoreMap)
						s.anthroThink[blkIdx] = r
					}
					if next := r.WriteString(think); next != think {
						delta["thinking"] = next
						changed = true
					}
				}
			case "input_json_delta":
				if pj, ok := delta["partial_json"].(string); ok && pj != "" {
					if s.anthroTool == nil {
						s.anthroTool = make(map[int]*streamingPIIRestorer, 1)
					}
					r := s.anthroTool[blkIdx]
					if r == nil {
						r = newStreamingPIIRestorer(s.getJSONRestoreMap())
						s.anthroTool[blkIdx] = r
					}
					if next := r.WriteString(pj); next != pj {
						delta["partial_json"] = next
						changed = true
					}
				}
			}
		}
	case "content_block_stop":
		s.flushAnthropicBlock(blkIdx, out)
	case "message_delta", "message_stop":
		s.flushAllAnthropic(out)
	default:
		if restored, ok := restoreJSONValueWithPlan(obj, s.getRestorePlan()); ok {
			if m, ok := restored.(map[string]any); ok {
				obj = m
				changed = true
			}
		}
	}
	if !changed {
		return raw
	}
	enc, err := marshalJSONNoEscapeHint(obj, len(raw)+64)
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
		if enc, err := marshalJSONNoEscapeHint(frame, 160); err == nil {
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
	if len(s.anthroThink) == 0 && len(s.anthroText) == 0 && len(s.anthroTool) == 0 {
		return
	}
	seen := make(map[int]struct{}, len(s.anthroThink)+len(s.anthroText)+len(s.anthroTool))
	for k := range s.anthroThink {
		seen[k] = struct{}{}
	}
	for k := range s.anthroText {
		seen[k] = struct{}{}
	}
	for k := range s.anthroTool {
		seen[k] = struct{}{}
	}
	idxs := make([]int, 0, len(seen))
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
	changed := false
	switch evType {
	case "response.output_text.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			if s.respText == nil {
				s.respText = newStreamingPIIRestorer(s.restoreMap)
			}
			if next := s.respText.WriteString(delta); next != delta {
				obj["delta"] = next
				changed = true
			}
		}
	case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			if s.respThink == nil {
				s.respThink = newStreamingPIIRestorer(s.restoreMap)
			}
			if next := s.respThink.WriteString(delta); next != delta {
				obj["delta"] = next
				changed = true
			}
		}
	case "response.function_call_arguments.delta":
		if delta, ok := obj["delta"].(string); ok && delta != "" {
			if s.respTool == nil {
				s.respTool = make(map[string]*streamingPIIRestorer, 1)
			}
			itemID, _ := obj["item_id"].(string)
			r := s.respTool[itemID]
			if r == nil {
				r = newStreamingPIIRestorer(s.getJSONRestoreMap())
				s.respTool[itemID] = r
			}
			if next := r.WriteString(delta); next != delta {
				obj["delta"] = next
				changed = true
			}
		}
	case "response.output_text.done", "response.function_call_arguments.done", "response.completed", "response.incomplete":
		s.flushResponses(out)
		if restored, ok := restoreJSONValueWithPlan(obj, s.getRestorePlan()); ok {
			if m, ok := restored.(map[string]any); ok {
				obj = m
				changed = true
			}
		}
	default:
		if restored, ok := restoreJSONValueWithPlan(obj, s.getRestorePlan()); ok {
			if m, ok := restored.(map[string]any); ok {
				obj = m
				changed = true
			}
		}
	}
	if !changed {
		return raw
	}
	enc, err := marshalJSONNoEscapeHint(obj, len(raw)+64)
	if err != nil {
		return raw
	}
	return enc
}

func (s *ssePassthroughPIIRestorer) flushResponses(out *bytes.Buffer) {
	if s.respThink != nil {
		if tail := s.respThink.FlushString(); tail != "" {
			if enc, err := marshalJSONNoEscapeHint(map[string]any{"type": "response.reasoning_text.delta", "delta": tail}, 128); err == nil {
				out.WriteString("event: response.reasoning_text.delta\ndata: ")
				out.Write(enc)
				out.WriteString("\n\n")
			}
		}
	}
	if s.respText != nil {
		if tail := s.respText.FlushString(); tail != "" {
			if enc, err := marshalJSONNoEscapeHint(map[string]any{"type": "response.output_text.delta", "delta": tail}, 128); err == nil {
				out.WriteString("event: response.output_text.delta\ndata: ")
				out.Write(enc)
				out.WriteString("\n\n")
			}
		}
	}
	if len(s.respTool) > 0 {
		keys := make([]string, 0, len(s.respTool))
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
				if enc, err := marshalJSONNoEscapeHint(frame, 160); err == nil {
					out.WriteString("event: response.function_call_arguments.delta\ndata: ")
					out.Write(enc)
					out.WriteString("\n\n")
				}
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
	changed := false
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
				if restored, ok := restoreJSONValueWithPlan(fc, s.getRestorePlan()); ok {
					part["functionCall"] = restored
					changed = true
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
				if next := s.geminiThink.WriteString(txt); next != txt {
					part["text"] = next
					changed = true
				}
			} else {
				if s.geminiText == nil {
					s.geminiText = newStreamingPIIRestorer(s.restoreMap)
				}
				if next := s.geminiText.WriteString(txt); next != txt {
					part["text"] = next
					changed = true
				}
			}
		}
	}
	if hasFinish {
		s.flushGemini(out)
	}
	if !changed {
		return raw
	}
	enc, err := marshalJSONNoEscapeHint(obj, len(raw)+64)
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
	if enc, err := marshalJSONNoEscapeHint(frame, 192); err == nil {
		out.WriteString("data: ")
		out.Write(enc)
		out.WriteString("\n\n")
	}
}

func (s *ssePassthroughPIIRestorer) flushAllPending(out *bytes.Buffer) {
	switch s.protocol {
	case ProtocolOpenAI:
		if len(s.openAIText) == 0 && len(s.openAIThink) == 0 && len(s.openAITool) == 0 {
			return
		}
		seen := make(map[int]struct{}, len(s.openAIText)+len(s.openAIThink)+len(s.openAITool))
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
		idxs := make([]int, 0, len(seen))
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
