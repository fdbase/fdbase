package overlay

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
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
	out := cloneMap(target)
	if len(patch) == 0 {
		return out
	}
	for k, pv := range patch {
		if pv == nil {
			delete(out, k)
			continue
		}
		pm, pIsMap := pv.(map[string]any)
		if pIsMap {
			if tv, exists := out[k]; exists {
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

// ComposeThreeLayer merges Layer 1 (Base) <- Layer 2 (Fit-Out Bundle) <- Layer 3 (Tenant Overlay)
// deterministically without mutating any input map, and returns provenance metadata.
func ComposeThreeLayer(base, fitout, tenantOverlay map[string]any) EffectiveResult {
	layer12 := MergePatch(base, fitout)
	effective := MergePatch(layer12, tenantOverlay)

	overridden := make([]string, 0)
	if len(tenantOverlay) > 0 {
		collectLeafPaths("", tenantOverlay, &overridden)
		sort.Strings(overridden)
	}
	return EffectiveResult{
		Effective:      effective,
		OverlayActive:  len(tenantOverlay) > 0,
		OverriddenKeys: overridden,
	}
}

// NormalizeJSONMap round-trips a map through JSON so typed Go slices/structs normalize
// to standard JSON types (map[string]any, []any, float64, string, bool, nil).
func NormalizeJSONMap(in map[string]any) (map[string]any, error) {
	if len(in) == 0 {
		return map[string]any{}, nil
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

func collectLeafPaths(prefix string, m map[string]any, out *[]string) {
	for k, v := range m {
		path := k
		if prefix != "" {
			path = prefix + "." + k
		}
		if sub, ok := v.(map[string]any); ok && len(sub) > 0 {
			collectLeafPaths(path, sub, out)
			continue
		}
		*out = append(*out, path)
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
