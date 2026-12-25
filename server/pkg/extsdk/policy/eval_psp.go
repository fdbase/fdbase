package policy

import (
	"fmt"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// EvaluatePSP deterministically evaluates PSP `propertyMasks` rules for principal across the
// target fields (or all mask rules when fields is empty).
//
// Returned map contains an entry with Masked=true for every field that must be stripped or
// replaced with MaskValue. Allowed fields are omitted (so zero-value MaskAction has Masked=false).
// Fail-closed: any evaluation error or malformed rule denies visibility; if duplicate rules
// target the same field, any denial takes precedence and cannot be undone by a later allow rule.
func EvaluatePSP(
	masks []extsdk.PropertyMaskDef,
	principal extsdk.Principal,
	fields []string,
) map[string]MaskAction {
	return EvaluatePSPForObject(masks, principal, fields, nil)
}

// EvaluatePSPForObject evaluates PSP `propertyMasks` rules against both principal and optional
// per-row object properties.
func EvaluatePSPForObject(
	masks []extsdk.PropertyMaskDef,
	principal extsdk.Principal,
	fields []string,
	objectProps map[string]any,
) map[string]MaskAction {
	out := make(map[string]MaskAction)
	if len(masks) == 0 {
		return out
	}

	var fieldSet map[string]struct{}
	if len(fields) > 0 {
		fieldSet = make(map[string]struct{}, len(fields))
		for _, f := range fields {
			fieldSet[f] = struct{}{}
		}
	}

	for _, mask := range masks {
		prop := strings.TrimSpace(mask.Property)
		if prop == "" {
			continue
		}
		if fieldSet != nil {
			if _, ok := fieldSet[prop]; !ok {
				continue
			}
		}
		allowed, err := EvalExpr(mask.AllowWhen, principal, objectProps)
		if err != nil || !allowed {
			action := MaskAction{
				Masked:    true,
				Strip:     mask.MaskValue == nil,
				MaskValue: mask.MaskValue,
			}
			// Fail-closed precedence: if an earlier rule already required stripping,
			// never downgrade to a replacement value.
			if prev, exists := out[prop]; exists && prev.Strip {
				continue
			}
			out[prop] = action
		}
	}
	return out
}

// ApplyPSP applies PSP `propertyMasks` to a single record property map prior to REST/MCP/OSDK
// serialization. Returns a freshly cloned map (never mutating props) and the sorted list of
// masked/stripped property keys.
func ApplyPSP(
	masks []extsdk.PropertyMaskDef,
	principal extsdk.Principal,
	props map[string]any,
) (map[string]any, []string) {
	out := cloneMapShallow(props)
	if len(masks) == 0 {
		return out, nil
	}
	actions := EvaluatePSPForObject(masks, principal, nil, props)
	if len(actions) == 0 {
		return out, nil
	}
	var masked []string
	for prop, action := range actions {
		if !action.Masked {
			continue
		}
		_, exists := out[prop]
		if action.Strip {
			if exists {
				masked = append(masked, prop)
			}
			delete(out, prop)
		} else {
			masked = append(masked, prop)
			out[prop] = action.MaskValue
		}
	}
	sort.Strings(masked)
	return out, masked
}

// EvalExpr safely evaluates an OSP `rowFilter` or PSP `allowWhen` predicate in memory
// against principal and object properties (zero arbitrary code execution, fail-closed).
func EvalExpr(expr string, principal extsdk.Principal, objectProps map[string]any) (bool, error) {
	if strings.TrimSpace(expr) == "" {
		return true, nil
	}
	node, err := parsePolicyAST(expr)
	if err != nil {
		return false, err
	}
	val, err := evalPolicyNode(node, principal, objectProps)
	if err != nil {
		return false, err
	}
	b, ok := val.(bool)
	if !ok {
		return false, fmt.Errorf("%w: policy expression did not evaluate to boolean", ErrPolicyViolation)
	}
	return b, nil
}

// --- Principal & In-Memory AST Evaluation ---

func resolvePrincipalPath(p extsdk.Principal, segs []string) any {
	if len(segs) == 0 {
		return nil
	}
	switch segs[0] {
	case "role":
		if len(segs) == 1 {
			return p.Role
		}
		return nil
	case "user_id", "id":
		if len(segs) == 1 {
			return p.UserID
		}
		return nil
	case "org_id":
		if len(segs) == 1 {
			return p.OrgID
		}
		return nil
	case "scopes":
		if len(segs) == 1 {
			out := make([]any, len(p.Scopes))
			for i, s := range p.Scopes {
				out[i] = s
			}
			return out
		}
		return nil
	case "attrs":
		if len(segs) == 1 {
			return p.Attrs
		}
		return lookupNestedMap(p.Attrs, segs[1:])
	default:
		return nil
	}
}

func lookupNestedMap(m map[string]any, segs []string) any {
	if len(m) == 0 || len(segs) == 0 {
		return nil
	}
	var cur any = m
	for _, seg := range segs {
		mp, ok := cur.(map[string]any)
		if !ok || mp == nil {
			return nil
		}
		val, exists := mp[seg]
		if !exists {
			return nil
		}
		cur = val
	}
	return cur
}

func evalPolicyNode(node polNode, p extsdk.Principal, obj map[string]any) (any, error) {
	switch n := node.(type) {
	case *polLitNode:
		return n.val, nil
	case *polListNode:
		out := make([]any, len(n.items))
		for i, item := range n.items {
			v, err := evalPolicyNode(item, p, obj)
			if err != nil {
				return nil, err
			}
			out[i] = v
		}
		return out, nil
	case *polPathNode:
		if n.root == "principal" {
			return resolvePrincipalPath(p, n.segs), nil
		}
		return lookupNestedMap(obj, n.segs), nil
	case *polNotNode:
		v, err := evalPolicyNode(n.inner, p, obj)
		if err != nil {
			return nil, err
		}
		b, ok := v.(bool)
		if !ok {
			return false, fmt.Errorf("%w: logical 'not' requires boolean operand", ErrPolicyViolation)
		}
		return !b, nil
	case *polLogicNode:
		lv, err := evalPolicyNode(n.left, p, obj)
		if err != nil {
			return nil, err
		}
		lb, ok := lv.(bool)
		if !ok {
			return false, fmt.Errorf("%w: logical operator requires boolean left operand", ErrPolicyViolation)
		}
		if n.op == tokAnd && !lb {
			return false, nil
		}
		if n.op == tokOr && lb {
			return true, nil
		}
		rv, err := evalPolicyNode(n.right, p, obj)
		if err != nil {
			return nil, err
		}
		rb, ok := rv.(bool)
		if !ok {
			return false, fmt.Errorf("%w: logical operator requires boolean right operand", ErrPolicyViolation)
		}
		if n.op == tokAnd {
			return lb && rb, nil
		}
		return lb || rb, nil
	case *polCmpNode:
		lv, err := evalPolicyNode(n.left, p, obj)
		if err != nil {
			return nil, err
		}
		rv, err := evalPolicyNode(n.right, p, obj)
		if err != nil {
			return nil, err
		}
		res := evalPolicyCompare(n.op, lv, rv)
		if n.negated {
			res = !res
		}
		return res, nil
	default:
		return false, fmt.Errorf("%w: unsupported AST node", ErrPolicyViolation)
	}
}

func evalPolicyCompare(op polTokKind, lv, rv any) bool {
	switch op {
	case tokEq:
		return policyValuesEqual(lv, rv)
	case tokNeq:
		return !policyValuesEqual(lv, rv)
	case tokIn:
		return policyValueIn(lv, rv)
	case tokLt, tokLte, tokGt, tokGte:
		cmp, ok := policyCompareOrdered(lv, rv)
		if !ok {
			return false
		}
		switch op {
		case tokLt:
			return cmp < 0
		case tokLte:
			return cmp <= 0
		case tokGt:
			return cmp > 0
		case tokGte:
			return cmp >= 0
		}
	}
	return false
}

func policyValuesEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	if af, aok := toFloat64(a); aok {
		if bf, bok := toFloat64(b); bok {
			return af == bf
		}
	}
	if ab, aok := a.(bool); aok {
		if bb, bok := b.(bool); bok {
			return ab == bb
		}
	}
	return fmt.Sprint(a) == fmt.Sprint(b)
}

func policyValueIn(needle, haystack any) bool {
	if needle == nil || haystack == nil {
		return false
	}
	// Only slices are valid haystacks; plain strings are rejected to prevent substring bypasses.
	switch hs := haystack.(type) {
	case []string:
		for _, item := range hs {
			if policyValuesEqual(needle, item) {
				return true
			}
		}
	case []any:
		for _, item := range hs {
			if policyValuesEqual(needle, item) {
				return true
			}
		}
	}
	return false
}

func policyCompareOrdered(a, b any) (int, bool) {
	if a == nil || b == nil {
		return 0, false
	}
	if af, aok := toFloat64(a); aok {
		if bf, bok := toFloat64(b); bok {
			switch {
			case af < bf:
				return -1, true
			case af > bf:
				return 1, true
			default:
				return 0, true
			}
		}
	}
	as, aok := a.(string)
	bs, bok := b.(string)
	if aok && bok {
		switch {
		case as < bs:
			return -1, true
		case as > bs:
			return 1, true
		default:
			return 0, true
		}
	}
	return 0, false
}
