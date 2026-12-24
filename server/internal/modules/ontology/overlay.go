package ontology

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// MergeOntologyWithOverlay applies an L5 Tenant Overlay patch onto a base `fdbase.ontology/v1` schema
// without mutating inputs. Unlike raw RFC 7396 array replacement, named ontology collections
// (`objectTypes`, `properties`, `linkTypes`, `actionTypes`, `interfaces`, `propertyMasks`)
// are merged semantically by `id`/`key`/`property` so upgrading a base schema preserves
// customer-added properties, custom HITL approval thresholds, and custom policy overrides.
func MergeOntologyWithOverlay(base *extsdk.OntologySchema, tenantOverlay map[string]any) (*extsdk.OntologySchema, []string, error) {
	if base == nil {
		return nil, nil, fmt.Errorf("%w: base ontology schema is nil", ErrInvalidInput)
	}
	baseMap, err := structToMap(base)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: encode base ontology: %v", ErrInvalidInput, err)
	}
	if len(tenantOverlay) == 0 {
		cp, err := mapToOntologySchema(baseMap)
		if err != nil {
			return nil, nil, err
		}
		return cp, nil, nil
	}

	merged := semanticMergeOntologyMap(baseMap, tenantOverlay)
	effective, err := mapToOntologySchema(merged)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: merged ontology invalid: %v", ErrInvalidInput, err)
	}
	if err := effective.Validate(); err != nil {
		return nil, nil, fmt.Errorf("%w: merged ontology failed validation: %v", ErrInvalidInput, err)
	}
	if err := enforceOverlaySecurityInvariants(base, effective); err != nil {
		return nil, nil, err
	}
	overridden := overlay.ComputeOverriddenKeys(tenantOverlay)
	return effective, overridden, nil
}

// enforceOverlaySecurityInvariants ensures an L5 Tenant Overlay can never weaken mandatory
// base security controls:
//   - Base OSP rowFilter cannot be cleared or weakened (must match base or strictly tighten via `(<base>) && (...)`)
//   - Base PSP propertyMasks cannot be removed or weakened
//   - Base property sensitivity cannot be downgraded and base property types cannot be mutated
//   - Base ActionType validations cannot be dropped
//   - Base ActionType HITL AlwaysRequire cannot be disabled
func enforceOverlaySecurityInvariants(base, effective *extsdk.OntologySchema) error {
	effObjs := indexObjects(effective)
	for _, bo := range base.ObjectTypes {
		eo, ok := effObjs[bo.ID]
		if !ok {
			continue
		}
		// 1. Base property sensitivity & type protection.
		effProps := make(map[string]extsdk.PropertyDef, len(eo.Properties))
		for _, p := range eo.Properties {
			effProps[p.Key] = p
		}
		for _, bp := range bo.Properties {
			ep, exists := effProps[bp.Key]
			if !exists {
				return fmt.Errorf("%w: tenant overlay cannot remove base property %q on objectType %q", ErrPolicyViolation, bp.Key, bo.ID)
			}
			if ep.Type != bp.Type {
				return fmt.Errorf("%w: tenant overlay cannot change type of base property %q on objectType %q", ErrPolicyViolation, bp.Key, bo.ID)
			}
			if sensitivityRank(ep.Sensitivity) < sensitivityRank(bp.Sensitivity) {
				return fmt.Errorf("%w: tenant overlay cannot downgrade sensitivity of property %q on objectType %q (%q -> %q)",
					ErrPolicyViolation, bp.Key, bo.ID, bp.Sensitivity, ep.Sensitivity)
			}
		}
		// 2. Base OSP rowFilter & PSP propertyMasks protection.
		if bo.Policies != nil {
			if strings.TrimSpace(bo.Policies.RowFilter) != "" {
				if eo.Policies == nil || !isStrictPolicyTightening(bo.Policies.RowFilter, eo.Policies.RowFilter) {
					return fmt.Errorf("%w: tenant overlay cannot clear or weaken base rowFilter on objectType %q", ErrPolicyViolation, bo.ID)
				}
			}
			if len(bo.Policies.PropertyMasks) > 0 {
				effMasks := make(map[string]extsdk.PropertyMaskDef)
				if eo.Policies != nil {
					for _, m := range eo.Policies.PropertyMasks {
						effMasks[m.Property] = m
					}
				}
				for _, bm := range bo.Policies.PropertyMasks {
					em, ok := effMasks[bm.Property]
					if !ok || !isStrictPolicyTightening(bm.AllowWhen, em.AllowWhen) {
						return fmt.Errorf("%w: tenant overlay cannot remove or weaken base propertyMask %q on objectType %q", ErrPolicyViolation, bm.Property, bo.ID)
					}
				}
			}
		}
	}
	effActs := indexActions(effective)
	for _, ba := range base.ActionTypes {
		ea, ok := effActs[ba.ID]
		if !ok {
			continue
		}
		// 3. Base ActionType validations must be preserved.
		if len(ba.Validations) > 0 {
			effValExprs := make(map[string]bool, len(ea.Validations))
			for _, v := range ea.Validations {
				effValExprs[strings.TrimSpace(v.Expr)] = true
			}
			for _, bv := range ba.Validations {
				if !effValExprs[strings.TrimSpace(bv.Expr)] {
					return fmt.Errorf("%w: tenant overlay cannot drop base validation %q on actionType %q", ErrPolicyViolation, bv.Expr, ba.ID)
				}
			}
		}
		// 4. Base HITL AlwaysRequire cannot be disabled.
		if ba.HITL != nil && ba.HITL.AlwaysRequire {
			if ea.HITL == nil || !ea.HITL.AlwaysRequire {
				return fmt.Errorf("%w: tenant overlay cannot disable mandatory HITL alwaysRequire on actionType %q", ErrPolicyViolation, ba.ID)
			}
		}
	}
	return nil
}

func sensitivityRank(s extsdk.PropertySensitivity) int {
	switch s {
	case extsdk.SensitivityConfidential:
		return 3
	case extsdk.SensitivityRestricted:
		return 2
	case extsdk.SensitivityInternal:
		return 1
	default:
		return 0
	}
}

// isStrictPolicyTightening parses both policy expressions into ASTs and returns true iff
// effAST equals baseAST or contains baseAST strictly along a root `&&`/`and`-only spine
// (never beneath `||`/`or` or `!`/`not`), mathematically guaranteeing eff(x) => base(x)
// and preventing operator-precedence bypasses like `(<base>) && false || true`.
func isStrictPolicyTightening(baseExpr, effExpr string) bool {
	baseAST, err := parsePolicyAST(baseExpr)
	if err != nil {
		return false
	}
	effAST, err := parsePolicyAST(effExpr)
	if err != nil {
		return false
	}
	return astContainsBaseOnAndSpine(effAST, baseAST)
}

func astContainsBaseOnAndSpine(node, baseAST polNode) bool {
	if reflect.DeepEqual(node, baseAST) {
		return true
	}
	if logic, ok := node.(*polLogicNode); ok && logic.op == tokAnd {
		return astContainsBaseOnAndSpine(logic.left, baseAST) || astContainsBaseOnAndSpine(logic.right, baseAST)
	}
	return false
}

func semanticMergeOntologyMap(base, patch map[string]any) map[string]any {
	// Start from base clone for scalar/map fields, then apply semantic array merging.
	out := overlay.MergePatch(base, stripSemanticArrays(patch))
	if arr, ok := patch["interfaces"].([]any); ok {
		baseArr, _ := base["interfaces"].([]any)
		out["interfaces"] = mergeByKey(baseArr, arr, "id", nil)
	}
	if arr, ok := patch["objectTypes"].([]any); ok {
		baseArr, _ := base["objectTypes"].([]any)
		out["objectTypes"] = mergeByKey(baseArr, arr, "id", mergeObjectTypeMap)
	}
	if arr, ok := patch["linkTypes"].([]any); ok {
		baseArr, _ := base["linkTypes"].([]any)
		out["linkTypes"] = mergeByKey(baseArr, arr, "id", nil)
	}
	if arr, ok := patch["actionTypes"].([]any); ok {
		baseArr, _ := base["actionTypes"].([]any)
		out["actionTypes"] = mergeByKey(baseArr, arr, "id", mergeActionTypeMap)
	}
	return out
}

func stripSemanticArrays(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		switch k {
		case "interfaces", "objectTypes", "linkTypes", "actionTypes":
			continue
		default:
			out[k] = v
		}
	}
	return out
}

func mergeObjectTypeMap(base, patch map[string]any) map[string]any {
	patchNoArr := make(map[string]any, len(patch))
	for k, v := range patch {
		if k == "properties" || k == "policies" {
			continue
		}
		patchNoArr[k] = v
	}
	out := overlay.MergePatch(base, patchNoArr)
	if propsPatch, ok := patch["properties"].([]any); ok {
		baseProps, _ := base["properties"].([]any)
		out["properties"] = mergeByKey(baseProps, propsPatch, "key", nil)
	}
	if polPatch, ok := patch["policies"].(map[string]any); ok {
		basePol, _ := base["policies"].(map[string]any)
		polNoArr := make(map[string]any, len(polPatch))
		for k, v := range polPatch {
			if k == "propertyMasks" {
				continue
			}
			polNoArr[k] = v
		}
		mergedPol := overlay.MergePatch(basePol, polNoArr)
		if masksPatch, ok := polPatch["propertyMasks"].([]any); ok {
			baseMasks, _ := basePol["propertyMasks"].([]any)
			mergedPol["propertyMasks"] = mergeByKey(baseMasks, masksPatch, "property", nil)
		}
		out["policies"] = mergedPol
	}
	return out
}

func mergeActionTypeMap(base, patch map[string]any) map[string]any {
	patchNoParams := make(map[string]any, len(patch))
	for k, v := range patch {
		if k == "parameters" {
			continue
		}
		patchNoParams[k] = v
	}
	out := overlay.MergePatch(base, patchNoParams)
	if paramsPatch, ok := patch["parameters"].([]any); ok {
		baseParams, _ := base["parameters"].([]any)
		out["parameters"] = mergeByKey(baseParams, paramsPatch, "name", nil)
	}
	return out
}

func mergeByKey(
	baseArr, patchArr []any,
	keyField string,
	customMerge func(base, patch map[string]any) map[string]any,
) []any {
	if customMerge == nil {
		customMerge = overlay.MergePatch
	}
	index := make(map[string]int, len(baseArr))
	out := make([]any, 0, len(baseArr)+len(patchArr))
	for _, raw := range baseArr {
		m, ok := raw.(map[string]any)
		if !ok {
			out = append(out, raw)
			continue
		}
		cp := overlay.MergePatch(m, nil)
		if k, ok := cp[keyField].(string); ok && k != "" {
			index[k] = len(out)
		}
		out = append(out, cp)
	}
	for _, raw := range patchArr {
		pm, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		k, _ := pm[keyField].(string)
		if k == "" {
			continue
		}
		if pos, exists := index[k]; exists {
			bm, _ := out[pos].(map[string]any)
			out[pos] = customMerge(bm, pm)
		} else {
			index[k] = len(out)
			out = append(out, overlay.MergePatch(nil, pm))
		}
	}
	return out
}

// DiffOntologySchemas computes a deterministic structural diff between before and after.
func DiffOntologySchemas(before, after *extsdk.OntologySchema, fromVer, toVer int, preservedOverrides []string) OntologySchemaDiff {
	diff := OntologySchemaDiff{
		FromVersion:              fromVer,
		ToVersion:                toVer,
		PreservedTenantOverrides: append([]string(nil), preservedOverrides...),
	}
	if after != nil {
		diff.Namespace = after.Namespace
	} else if before != nil {
		diff.Namespace = before.Namespace
	}

	bObjs := indexObjects(before)
	aObjs := indexObjects(after)
	for id, ao := range aObjs {
		if bo, exists := bObjs[id]; !exists {
			diff.AddedObjects = append(diff.AddedObjects, id)
		} else if !reflect.DeepEqual(bo, ao) {
			diff.UpdatedObjects = append(diff.UpdatedObjects, id)
		}
	}
	for id := range bObjs {
		if _, exists := aObjs[id]; !exists {
			diff.RemovedObjects = append(diff.RemovedObjects, id)
		}
	}

	bLinks := indexLinks(before)
	aLinks := indexLinks(after)
	for id, al := range aLinks {
		if bl, exists := bLinks[id]; !exists {
			diff.AddedLinks = append(diff.AddedLinks, id)
		} else if !reflect.DeepEqual(bl, al) {
			diff.UpdatedLinks = append(diff.UpdatedLinks, id)
		}
	}
	for id := range bLinks {
		if _, exists := aLinks[id]; !exists {
			diff.RemovedLinks = append(diff.RemovedLinks, id)
		}
	}

	bActs := indexActions(before)
	aActs := indexActions(after)
	for id, aa := range aActs {
		if ba, exists := bActs[id]; !exists {
			diff.AddedActions = append(diff.AddedActions, id)
		} else if !reflect.DeepEqual(ba, aa) {
			diff.UpdatedActions = append(diff.UpdatedActions, id)
		}
	}
	for id := range bActs {
		if _, exists := aActs[id]; !exists {
			diff.RemovedActions = append(diff.RemovedActions, id)
		}
	}

	sort.Strings(diff.AddedObjects)
	sort.Strings(diff.UpdatedObjects)
	sort.Strings(diff.RemovedObjects)
	sort.Strings(diff.AddedLinks)
	sort.Strings(diff.UpdatedLinks)
	sort.Strings(diff.RemovedLinks)
	sort.Strings(diff.AddedActions)
	sort.Strings(diff.UpdatedActions)
	sort.Strings(diff.RemovedActions)
	return diff
}

func indexObjects(s *extsdk.OntologySchema) map[string]extsdk.ObjectTypeDef {
	out := map[string]extsdk.ObjectTypeDef{}
	if s == nil {
		return out
	}
	for _, o := range s.ObjectTypes {
		out[o.ID] = o
	}
	return out
}

func indexLinks(s *extsdk.OntologySchema) map[string]extsdk.LinkTypeDef {
	out := map[string]extsdk.LinkTypeDef{}
	if s == nil {
		return out
	}
	for _, l := range s.LinkTypes {
		out[l.ID] = l
	}
	return out
}

func indexActions(s *extsdk.OntologySchema) map[string]extsdk.ActionTypeDef {
	out := map[string]extsdk.ActionTypeDef{}
	if s == nil {
		return out
	}
	for _, a := range s.ActionTypes {
		out[a.ID] = a
	}
	return out
}

func structToMap(v any) (map[string]any, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	return m, nil
}

func mapToOntologySchema(m map[string]any) (*extsdk.OntologySchema, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	return extsdk.DecodeOntologyRaw(raw)
}

func computeOntologyChecksum(s *extsdk.OntologySchema) string {
	raw, _ := json.Marshal(s)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:16])
}
