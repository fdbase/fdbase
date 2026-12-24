package llmproviders

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

var jsonUnicodeEscapeBytes = []byte(`\u`)

// KeyNeedsJSONEscape reports whether k contains any byte that may be backslash-escaped
// inside a JSON string literal (excluding \uXXXX which is checked separately).
func KeyNeedsJSONEscape(k string) bool {
	for i := 0; i < len(k); i++ {
		c := k[i]
		if c < 0x20 || c == '"' || c == '\\' || c == '/' {
			return true
		}
	}
	return false
}

// BytesContainsString reports whether s appears as a literal byte subsequence in b
// with zero heap allocations using stdlib SIMD bytes.IndexByte.
func BytesContainsString(b []byte, s string) bool {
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

// RawMayContainRestoreKey returns false ONLY when it is mathematically impossible for any
// decoded JSON string (or nested stringified JSON) or plain text in raw to contain any
// non-empty key in restoreMap. Performs zero heap allocations on clean inputs.
func RawMayContainRestoreKey(raw []byte, restoreMap map[string]string) bool {
	if bytes.Index(raw, jsonUnicodeEscapeBytes) >= 0 {
		return true
	}
	hasBackslash := bytes.IndexByte(raw, '\\') >= 0
	for k := range restoreMap {
		if k == "" {
			continue
		}
		if hasBackslash && KeyNeedsJSONEscape(k) {
			return true
		}
		if BytesContainsString(raw, k) {
			return true
		}
	}
	return false
}

// PIIRestorePlan precomputes sorted keys, common prefix, and a single strings.Replacer
// so recursive JSON restoration avoids re-sorting and rebuilding replacers per string field.
type PIIRestorePlan struct {
	keys            []string
	singleKey       string
	singleVal       string
	replacer        *strings.Replacer
	commonPrefix    string
	singleFirstByte byte
}

// NewPIIRestorePlan compiles a reusable restore plan from restoreMap.
func NewPIIRestorePlan(restoreMap map[string]string) *PIIRestorePlan {
	keys := SortedRestoreKeys(restoreMap)
	if len(keys) == 0 {
		return nil
	}
	p := &PIIRestorePlan{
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

// MayContainString performs a fast pre-check before allocating replacements.
func (p *PIIRestorePlan) MayContainString(s string) bool {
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

// Replace substitutes all restoreMap keys in s using the precompiled plan.
func (p *PIIRestorePlan) Replace(s string) string {
	if p == nil || s == "" || !p.MayContainString(s) {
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

// JSONStringInterior returns the JSON-escaped interior of s (without surrounding quotes)
// so restored secrets containing '"', '\\', '\n', '\r', '\t', or control chars never break
// JSON or SSE framing when substituted into partial JSON string fragments.
func JSONStringInterior(s string) string {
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

// JSONEscapedRestoreMap builds a restore map whose values are escaped for direct insertion
// into JSON string interiors (such as streamed partial tool call argument JSON fragments).
func JSONEscapedRestoreMap(restoreMap map[string]string) map[string]string {
	if len(restoreMap) == 0 {
		return nil
	}
	out := make(map[string]string, len(restoreMap))
	for k, v := range restoreMap {
		if k == "" {
			continue
		}
		out[k] = JSONStringInterior(v)
	}
	return out
}

// MarshalJSONNoEscapeHint marshals v without HTML escaping using an initial buffer capacity hint.
func MarshalJSONNoEscapeHint(v any, sizeHint int) ([]byte, error) {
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

// RestoreRedactedJSON restores L0 PII redaction placeholders inside JSON string values
// while keeping JSON serialization 100% valid even when restored secrets contain '"', '\\',
// or '\n'. Nested JSON objects/arrays stored inside string fields (such as tool call
// `arguments`) are restored recursively so inner JSON remains valid too.
func RestoreRedactedJSON(raw []byte, restoreMap map[string]string) []byte {
	if len(restoreMap) == 0 || len(raw) == 0 {
		return raw
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return raw
	}
	if !RawMayContainRestoreKey(trimmed, restoreMap) {
		return raw
	}
	plan := NewPIIRestorePlan(restoreMap)
	if plan == nil {
		return raw
	}
	if !json.Valid(trimmed) {
		rawStr := string(raw)
		out := plan.Replace(rawStr)
		if out == rawStr {
			return raw
		}
		return []byte(out)
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		return []byte(plan.Replace(string(raw)))
	}
	restored, changed := RestoreJSONValueWithPlan(doc, plan)
	if !changed {
		return raw
	}
	encoded, err := MarshalJSONNoEscapeHint(restored, len(trimmed)+64)
	if err != nil {
		return raw
	}
	return encoded
}

// RestoreJSONValue restores placeholders recursively in a decoded JSON value.
func RestoreJSONValue(v any, restoreMap map[string]string) (any, bool) {
	plan := NewPIIRestorePlan(restoreMap)
	if plan == nil {
		return v, false
	}
	return RestoreJSONValueWithPlan(v, plan)
}

// RestoreJSONValueWithPlan restores placeholders recursively using a precompiled plan.
func RestoreJSONValueWithPlan(v any, plan *PIIRestorePlan) (any, bool) {
	switch tv := v.(type) {
	case string:
		if tv == "" || !plan.MayContainString(tv) {
			return tv, false
		}
		trimmed := strings.TrimSpace(tv)
		if len(trimmed) >= 2 && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid([]byte(trimmed)) {
			dec := json.NewDecoder(strings.NewReader(trimmed))
			dec.UseNumber()
			var inner any
			if err := dec.Decode(&inner); err == nil {
				if restoredInner, innerChanged := RestoreJSONValueWithPlan(inner, plan); innerChanged {
					if enc, err := MarshalJSONNoEscapeHint(restoredInner, len(trimmed)+32); err == nil {
						return string(enc), true
					}
				}
				return tv, false
			}
		}
		out := plan.Replace(tv)
		return out, out != tv
	case []any:
		changed := false
		for i, item := range tv {
			if next, ok := RestoreJSONValueWithPlan(item, plan); ok {
				tv[i] = next
				changed = true
			}
		}
		return tv, changed
	case map[string]any:
		changed := false
		for k, val := range tv {
			if next, ok := RestoreJSONValueWithPlan(val, plan); ok {
				tv[k] = next
				changed = true
			}
		}
		return tv, changed
	default:
		return v, false
	}
}
