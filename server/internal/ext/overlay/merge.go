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

// MaxMergeDepth bounds recursive map/slice traversal in MergePatch, NormalizeJSONMap,
// and ComputeOverriddenKeys to prevent stack exhaustion on adversarially nested payloads.
const MaxMergeDepth = 16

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
//   - If both target[k] and patch[k] are JSON objects (map[string]any), they merge recursively
//     up to MaxMergeDepth levels.
//   - Arrays and scalar values replace the target value wholesale.
func MergePatch(target, patch map[string]any) map[string]any {
	return mergePatchDepth(target, patch, 0)
}

func mergePatchDepth(target, patch map[string]any, depth int) map[string]any {
	if depth >= MaxMergeDepth {
		if len(patch) == 0 {
			return cloneMapDepth(target, depth)
		}
		return map[string]any{}
	}
	if len(patch) == 0 {
		return cloneMapDepth(target, depth)
	}
	if len(target) == 0 {
		out := make(map[string]any, len(patch))
		for k, pv := range patch {
			if pv == nil {
				continue
			}
			if pm, ok := pv.(map[string]any); ok {
				out[k] = mergePatchDepth(nil, pm, depth+1)
				continue
			}
			out[k] = cloneValueDepth(pv, depth+1)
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
		out[k] = cloneValueDepth(tv, depth+1)
	}
	for k, pv := range patch {
		if pv == nil {
			continue
		}
		if pm, pIsMap := pv.(map[string]any); pIsMap {
			if tv, exists := target[k]; exists {
				if tm, tIsMap := tv.(map[string]any); tIsMap {
					out[k] = mergePatchDepth(tm, pm, depth+1)
					continue
				}
			}
			// Even when target[k] is missing or non-object, RFC 7396 strips null keys inside nested patch objects.
			out[k] = mergePatchDepth(nil, pm, depth+1)
			continue
		}
		out[k] = cloneValueDepth(pv, depth+1)
	}
	return out
}

// mergePatchOwned applies patch directly onto a caller-owned freshly cloned map,
// cloning all values copied from patch so patch is never mutated or aliased.
func mergePatchOwned(ownedTarget, patch map[string]any) map[string]any {
	return mergePatchOwnedDepth(ownedTarget, patch, 0)
}

func mergePatchOwnedDepth(ownedTarget, patch map[string]any, depth int) map[string]any {
	if depth >= MaxMergeDepth {
		if ownedTarget == nil {
			return map[string]any{}
		}
		return ownedTarget
	}
	if len(patch) == 0 {
		return ownedTarget
	}
	if ownedTarget == nil {
		return mergePatchDepth(nil, patch, depth)
	}
	for k, pv := range patch {
		if pv == nil {
			delete(ownedTarget, k)
			continue
		}
		if pm, pIsMap := pv.(map[string]any); pIsMap {
			if tv, exists := ownedTarget[k]; exists {
				if tm, tIsMap := tv.(map[string]any); tIsMap {
					ownedTarget[k] = mergePatchOwnedDepth(tm, pm, depth+1)
					continue
				}
			}
			ownedTarget[k] = mergePatchDepth(nil, pm, depth+1)
			continue
		}
		ownedTarget[k] = cloneValueDepth(pv, depth+1)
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
	collectLeafPathsFast(stackBuf[:0], tenantOverlay, 0, &overridden, &sb, &spanList)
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
// (map[string]any, []any, float64, string, bool, nil) without aliasing caller inputs,
// and enforces MaxMergeDepth nesting limits (fail-closed).
func NormalizeJSONMap(in map[string]any) (map[string]any, error) {
	if len(in) == 0 {
		return map[string]any{}, nil
	}
	out, ok, depthExceeded := cloneCanonicalMap(in, 0)
	if depthExceeded {
		return nil, fmt.Errorf("%w: nesting depth exceeds maximum (%d)", ErrInvalidInput, MaxMergeDepth)
	}
	if ok {
		return out, nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal json map: %v", ErrInvalidInput, err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, fmt.Errorf("%w: unmarshal json map: %v", ErrInvalidInput, err)
	}
	if decoded == nil {
		return map[string]any{}, nil
	}
	if err := checkJSONDepth(decoded, 0); err != nil {
		return nil, err
	}
	return decoded, nil
}

func checkJSONDepth(v any, depth int) error {
	if depth > MaxMergeDepth {
		return fmt.Errorf("%w: nesting depth exceeds maximum (%d)", ErrInvalidInput, MaxMergeDepth)
	}
	switch tv := v.(type) {
	case map[string]any:
		for _, child := range tv {
			if err := checkJSONDepth(child, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range tv {
			if err := checkJSONDepth(child, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func cloneCanonicalMap(m map[string]any, depth int) (map[string]any, bool, bool) {
	if depth > MaxMergeDepth {
		return nil, false, true
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		if !utf8.ValidString(k) {
			return nil, false, false
		}
		cv, ok, exceeded := cloneCanonicalValue(v, depth+1)
		if exceeded {
			return nil, false, true
		}
		if !ok {
			return nil, false, false
		}
		out[k] = cv
	}
	return out, true, false
}

func cloneCanonicalValue(v any, depth int) (any, bool, bool) {
	if depth > MaxMergeDepth {
		return nil, false, true
	}
	switch tv := v.(type) {
	case nil, bool:
		return v, true, false
	case float64:
		if math.IsNaN(tv) || math.IsInf(tv, 0) {
			return nil, false, false
		}
		return v, true, false
	case string:
		if !utf8.ValidString(tv) {
			return nil, false, false
		}
		return v, true, false
	case map[string]any:
		if tv == nil {
			return nil, true, false
		}
		return cloneCanonicalMap(tv, depth)
	case []any:
		if tv == nil {
			return nil, true, false
		}
		cp := make([]any, len(tv))
		for i := range tv {
			cv, ok, exceeded := cloneCanonicalValue(tv[i], depth+1)
			if exceeded {
				return nil, false, true
			}
			if !ok {
				return nil, false, false
			}
			cp[i] = cv
		}
		return cp, true, false
	default:
		return nil, false, false
	}
}

func collectLeafPathsFast(buf []byte, m map[string]any, depth int, out *[]string, sb *strings.Builder, spans *[]leafSpan) {
	baseLen := len(buf)
	for k, v := range m {
		if sub, ok := v.(map[string]any); ok && len(sub) > 0 && depth < MaxMergeDepth {
			if baseLen > 0 {
				buf = append(buf, '.')
			}
			buf = append(buf, k...)
			collectLeafPathsFast(buf, sub, depth+1, out, sb, spans)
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
	return cloneMapDepth(m, 0)
}

func cloneValue(v any) any {
	return cloneValueDepth(v, 0)
}

func cloneMapDepth(m map[string]any, depth int) map[string]any {
	if depth >= MaxMergeDepth {
		return map[string]any{}
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = cloneValueDepth(v, depth+1)
	}
	return out
}

func cloneValueDepth(v any, depth int) any {
	if depth >= MaxMergeDepth {
		switch v.(type) {
		case map[string]any:
			return map[string]any{}
		case []any:
			return []any{}
		default:
			return v
		}
	}
	switch tv := v.(type) {
	case map[string]any:
		return cloneMapDepth(tv, depth)
	case []any:
		cp := make([]any, len(tv))
		for i := range tv {
			cp[i] = cloneValueDepth(tv[i], depth+1)
		}
		return cp
	default:
		return tv
	}
}
