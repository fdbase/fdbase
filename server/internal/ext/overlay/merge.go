package overlay

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"unicode/utf8"
)

// Sentinel errors returned by the Three-Layer Overlay Engine.
var (
	ErrBundleNotFound    = errors.New("overlay: fit-out bundle not found")
	ErrOverlayNotFound   = errors.New("overlay: tenant overlay not found")
	ErrInvalidSlug       = errors.New("overlay: invalid fit-out slug")
	ErrInvalidSchemaName = errors.New("overlay: invalid app schema name")
	ErrInvalidInput      = errors.New("overlay: invalid input")
)

// EffectiveResult holds the deterministic 3-layer merged configuration and provenance metadata.
type EffectiveResult struct {
	Effective      map[string]any `json:"effective"`
	OverlayActive  bool           `json:"overlay_active"`
	OverriddenKeys []string       `json:"overridden_keys"`
}

// MergePatch applies an RFC 7396 JSON Merge Patch onto target and returns a brand-new map.
// Semantics:
//   - Input maps and nested slices/maps are NEVER mutated.
//   - A null value in patch deletes the corresponding key from the result.
//   - If both target[k] and patch[k] are JSON objects (map[string]any), they merge recursively.
//   - Arrays and scalar values replace the target value wholesale.
func MergePatch(target, patch map[string]any) map[string]any {
	if len(patch) == 0 {
		return cloneMap(target)
	}
	if len(target) == 0 {
		out := make(map[string]any, len(patch))
		for k, pv := range patch {
			if pv == nil {
				continue
			}
			if pm, ok := pv.(map[string]any); ok {
				out[k] = MergePatch(nil, pm)
				continue
			}
			out[k] = cloneValue(pv)
		}
		return out
	}

	capHint := len(target)
	if len(patch) > capHint {
		capHint = len(patch)
	}
	out := make(map[string]any, capHint)
	for k, tv := range target {
		if _, overridden := patch[k]; overridden {
			continue
		}
		out[k] = cloneValue(tv)
	}
	for k, pv := range patch {
		if pv == nil {
			continue
		}
		if pm, pIsMap := pv.(map[string]any); pIsMap {
			if tv, exists := target[k]; exists {
				if tm, tIsMap := tv.(map[string]any); tIsMap {
					out[k] = MergePatch(tm, pm)
					continue
				}
			}
			// Even when target[k] is missing or non-object, RFC 7396 strips null keys inside nested patch objects.
			out[k] = MergePatch(nil, pm)
			continue
		}
		out[k] = cloneValue(pv)
	}
	return out
}

// mergePatchOwned applies patch directly onto a caller-owned freshly cloned map,
// cloning all values copied from patch so patch is never mutated or aliased.
func mergePatchOwned(ownedTarget, patch map[string]any) map[string]any {
	if len(patch) == 0 {
		return ownedTarget
	}
	if ownedTarget == nil {
		return MergePatch(nil, patch)
	}
	for k, pv := range patch {
		if pv == nil {
			delete(ownedTarget, k)
			continue
		}
		if pm, pIsMap := pv.(map[string]any); pIsMap {
			if tv, exists := ownedTarget[k]; exists {
				if tm, tIsMap := tv.(map[string]any); tIsMap {
					ownedTarget[k] = mergePatchOwned(tm, pm)
					continue
				}
			}
			ownedTarget[k] = MergePatch(nil, pm)
			continue
		}
		ownedTarget[k] = cloneValue(pv)
	}
	return ownedTarget
}

// ComputeOverriddenKeys returns the sorted dot-separated leaf paths overridden by tenantOverlay.
func ComputeOverriddenKeys(tenantOverlay map[string]any) []string {
	if len(tenantOverlay) == 0 {
		return []string{}
	}
	initCap := len(tenantOverlay) * 6
	if initCap < 16 {
		initCap = 16
	}
	overridden := make([]string, 0, initCap)
	var (
		stackBuf [256]byte
		sb       strings.Builder
		spans    [64]leafSpan
		spanList = spans[:0]
	)
	sbCap := len(tenantOverlay) * 128
	if sbCap < 256 {
		sbCap = 256
	}
	sb.Grow(sbCap)
	collectLeafPathsFast(stackBuf[:0], tenantOverlay, &overridden, &sb, &spanList)
	if len(spanList) > 0 {
		all := sb.String()
		for _, sp := range spanList {
			overridden[sp.idx] = all[sp.start:sp.end]
		}
	}
	slices.Sort(overridden)
	return overridden
}

type leafSpan struct {
	idx   int
	start int
	end   int
}

// ComposeThreeLayer merges Layer 1 (Base) <- Layer 2 (Fit-Out Bundle) <- Layer 3 (Tenant Overlay)
// deterministically without mutating any input map, and returns provenance metadata.
func ComposeThreeLayer(base, fitout, tenantOverlay map[string]any) EffectiveResult {
	effective := MergePatch(base, fitout)
	effective = mergePatchOwned(effective, tenantOverlay)

	overridden := ComputeOverriddenKeys(tenantOverlay)
	return EffectiveResult{
		Effective:      effective,
		OverlayActive:  len(tenantOverlay) > 0,
		OverriddenKeys: overridden,
	}
}

// NormalizeJSONMap ensures a map contains only canonical JSON types
// (map[string]any, []any, float64, string, bool, nil) without aliasing caller inputs.
// Canonical JSON maps take a zero-serialization fast path; exotic Go structs or typed
// maps/slices fall back to a JSON marshal/unmarshal round-trip.
func NormalizeJSONMap(in map[string]any) (map[string]any, error) {
	if len(in) == 0 {
		return map[string]any{}, nil
	}
	if out, ok := cloneCanonicalMap(in); ok {
		return out, nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal json map: %v", ErrInvalidInput, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("%w: unmarshal json map: %v", ErrInvalidInput, err)
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

func cloneCanonicalMap(m map[string]any) (map[string]any, bool) {
	out := make(map[string]any, len(m))
	for k, v := range m {
		if !utf8.ValidString(k) {
			return nil, false
		}
		cv, ok := cloneCanonicalValue(v)
		if !ok {
			return nil, false
		}
		out[k] = cv
	}
	return out, true
}

func cloneCanonicalValue(v any) (any, bool) {
	switch tv := v.(type) {
	case nil, bool:
		return v, true
	case float64:
		if math.IsNaN(tv) || math.IsInf(tv, 0) {
			return nil, false
		}
		return v, true
	case string:
		if !utf8.ValidString(tv) {
			return nil, false
		}
		return v, true
	case map[string]any:
		if tv == nil {
			return nil, true
		}
		return cloneCanonicalMap(tv)
	case []any:
		if tv == nil {
			return nil, true
		}
		cp := make([]any, len(tv))
		for i := range tv {
			cv, ok := cloneCanonicalValue(tv[i])
			if !ok {
				return nil, false
			}
			cp[i] = cv
		}
		return cp, true
	default:
		return nil, false
	}
}

func collectLeafPathsFast(buf []byte, m map[string]any, out *[]string, sb *strings.Builder, spans *[]leafSpan) {
	baseLen := len(buf)
	for k, v := range m {
		if sub, ok := v.(map[string]any); ok && len(sub) > 0 {
			if baseLen > 0 {
				buf = append(buf, '.')
			}
			buf = append(buf, k...)
			collectLeafPathsFast(buf, sub, out, sb, spans)
			buf = buf[:baseLen]
			continue
		}
		if baseLen == 0 {
			*out = append(*out, k)
		} else {
			start := sb.Len()
			sb.Write(buf)
			sb.WriteByte('.')
			sb.WriteString(k)
			end := sb.Len()
			idx := len(*out)
			*out = append(*out, "")
			*spans = append(*spans, leafSpan{idx: idx, start: start, end: end})
		}
	}
}

func cloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = cloneValue(v)
	}
	return out
}

func cloneValue(v any) any {
	switch tv := v.(type) {
	case map[string]any:
		return cloneMap(tv)
	case []any:
		cp := make([]any, len(tv))
		for i := range tv {
			cp[i] = cloneValue(tv[i])
		}
		return cp
	default:
		return tv
	}
}
