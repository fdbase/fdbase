package ontology

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- Principal-Folded Zero-Alloc Policy Evaluator & Static PSP Plan ---

// compiledPolicyPred is a per-request principal-folded predicate over object properties.
// All principal.* subtrees are constant-folded and `in` lists are pre-hashed into O(1) sets,
// allowing defense-in-depth in-memory OSP checks to run in ~ns/row with zero allocations.
type compiledPolicyPred struct {
	isConst  bool
	constVal bool
	eval     func(obj map[string]any) (bool, error)
	err      error
}

func (p compiledPolicyPred) Eval(obj map[string]any) (bool, error) {
	if p.err != nil {
		return false, p.err
	}
	if p.isConst {
		return p.constVal, nil
	}
	return p.eval(obj)
}

func compileOSPForRequest(cot *CompiledObjectType, principal extsdk.Principal) compiledPolicyPred {
	if cot == nil || !cot.HasOSP {
		return compiledPolicyPred{isConst: true, constVal: true}
	}
	if cot.RowFilterErr != nil {
		return compiledPolicyPred{err: cot.RowFilterErr}
	}
	return compilePolicyPred(cot.RowFilterAST, principal)
}

// CompilePolicyExprForPrincipal parses and principal-folds a policy expression once for a principal.
func CompilePolicyExprForPrincipal(expr string, principal extsdk.Principal) (func(map[string]any) (bool, error), error) {
	if strings.TrimSpace(expr) == "" {
		return func(map[string]any) (bool, error) { return true, nil }, nil
	}
	node, err := parsePolicyAST(expr)
	if err != nil {
		return nil, err
	}
	pred := compilePolicyPred(node, principal)
	if pred.err != nil {
		return nil, pred.err
	}
	if pred.isConst {
		v := pred.constVal
		return func(map[string]any) (bool, error) { return v, nil }, nil
	}
	return pred.eval, nil
}

func compilePolicyPred(node polNode, principal extsdk.Principal) compiledPolicyPred {
	if node == nil {
		return compiledPolicyPred{isConst: true, constVal: true}
	}
	// Constant-fold any subtree that does not depend on object.*.
	if !nodeReferencesObject(node) {
		val, err := evalPolicyNode(node, principal, nil)
		if err != nil {
			return compiledPolicyPred{err: err}
		}
		b, ok := val.(bool)
		if !ok {
			return compiledPolicyPred{err: fmt.Errorf("%w: policy expression did not evaluate to boolean", ErrPolicyViolation)}
		}
		return compiledPolicyPred{isConst: true, constVal: b}
	}

	switch n := node.(type) {
	case *polNotNode:
		inner := compilePolicyPred(n.inner, principal)
		if inner.err != nil {
			return inner
		}
		if inner.isConst {
			return compiledPolicyPred{isConst: true, constVal: !inner.constVal}
		}
		fn := inner.eval
		return compiledPolicyPred{
			eval: func(obj map[string]any) (bool, error) {
				b, err := fn(obj)
				if err != nil {
					return false, err
				}
				return !b, nil
			},
		}

	case *polLogicNode:
		left := compilePolicyPred(n.left, principal)
		if left.err != nil {
			return left
		}
		if n.op == tokAnd {
			if left.isConst {
				if !left.constVal {
					return compiledPolicyPred{isConst: true, constVal: false}
				}
				return compilePolicyPred(n.right, principal)
			}
			right := compilePolicyPred(n.right, principal)
			lfn := left.eval
			if right.err != nil {
				rerr := right.err
				return compiledPolicyPred{
					eval: func(obj map[string]any) (bool, error) {
						lb, err := lfn(obj)
						if err != nil || !lb {
							return false, err
						}
						return false, rerr
					},
				}
			}
			if right.isConst {
				if right.constVal {
					return left
				}
				return compiledPolicyPred{
					eval: func(obj map[string]any) (bool, error) {
						_, err := lfn(obj)
						return false, err
					},
				}
			}
			rfn := right.eval
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					lb, err := lfn(obj)
					if err != nil || !lb {
						return false, err
					}
					return rfn(obj)
				},
			}
		}
		// tokOr
		if left.isConst {
			if left.constVal {
				return compiledPolicyPred{isConst: true, constVal: true}
			}
			return compilePolicyPred(n.right, principal)
		}
		right := compilePolicyPred(n.right, principal)
		lfn := left.eval
		if right.err != nil {
			rerr := right.err
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					lb, err := lfn(obj)
					if err != nil {
						return false, err
					}
					if lb {
						return true, nil
					}
					return false, rerr
				},
			}
		}
		if right.isConst {
			if !right.constVal {
				return left
			}
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					_, err := lfn(obj)
					if err != nil {
						return false, err
					}
					return true, nil
				},
			}
		}
		rfn := right.eval
		return compiledPolicyPred{
			eval: func(obj map[string]any) (bool, error) {
				lb, err := lfn(obj)
				if err != nil {
					return false, err
				}
				if lb {
					return true, nil
				}
				return rfn(obj)
			},
		}

	case *polPathNode:
		// Bare boolean object property, e.g. `object.is_public`.
		if len(n.segs) == 1 {
			key := n.segs[0]
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					b, ok := obj[key].(bool)
					if !ok {
						return false, fmt.Errorf("%w: policy expression did not evaluate to boolean", ErrPolicyViolation)
					}
					return b, nil
				},
			}
		}
		segs := n.segs
		return compiledPolicyPred{
			eval: func(obj map[string]any) (bool, error) {
				b, ok := lookupNestedMap(obj, segs).(bool)
				if !ok {
					return false, fmt.Errorf("%w: policy expression did not evaluate to boolean", ErrPolicyViolation)
				}
				return b, nil
			},
		}

	case *polCmpNode:
		return compilePolicyCmpPred(n, principal)

	default:
		return compiledPolicyPred{err: fmt.Errorf("%w: unsupported AST node", ErrPolicyViolation)}
	}
}

func compilePolicyCmpPred(n *polCmpNode, principal extsdk.Principal) compiledPolicyPred {
	leftObj, leftIsObj := n.left.(*polPathNode)
	if leftIsObj && leftObj.root != "object" {
		leftIsObj = false
	}
	rightObj, rightIsObj := n.right.(*polPathNode)
	if rightIsObj && rightObj.root != "object" {
		rightIsObj = false
	}
	leftRefsObj := nodeReferencesObject(n.left)
	rightRefsObj := nodeReferencesObject(n.right)

	// Case 1: object.<path> <op> <const/principal>
	if leftIsObj && !rightRefsObj {
		rv, err := evalPolicyNode(n.right, principal, nil)
		if err != nil {
			return compiledPolicyPred{err: err}
		}
		return compileObjVsConstPred(leftObj.segs, n.op, n.negated, rv)
	}

	// Case 2: <const/principal> <op> object.<path> (flip comparison for non-`in`)
	if !leftRefsObj && rightIsObj && n.op != tokIn {
		lv, err := evalPolicyNode(n.left, principal, nil)
		if err != nil {
			return compiledPolicyPred{err: err}
		}
		return compileObjVsConstPred(rightObj.segs, flipCompareOp(n.op), n.negated, lv)
	}

	// Case 3: <const/principal> in object.<path>
	if !leftRefsObj && rightIsObj && n.op == tokIn {
		lv, err := evalPolicyNode(n.left, principal, nil)
		if err != nil {
			return compiledPolicyPred{err: err}
		}
		negated := n.negated
		if len(rightObj.segs) == 1 {
			key := rightObj.segs[0]
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					return policyValueIn(lv, obj[key]) != negated, nil
				},
			}
		}
		segs := rightObj.segs
		return compiledPolicyPred{
			eval: func(obj map[string]any) (bool, error) {
				return policyValueIn(lv, lookupNestedMap(obj, segs)) != negated, nil
			},
		}
	}

	// Case 4: object.<path1> <op> object.<path2>
	if leftIsObj && rightIsObj {
		op := n.op
		negated := n.negated
		if len(leftObj.segs) == 1 && len(rightObj.segs) == 1 {
			lk, rk := leftObj.segs[0], rightObj.segs[0]
			return compiledPolicyPred{
				eval: func(obj map[string]any) (bool, error) {
					return evalPolicyCompare(op, obj[lk], obj[rk]) != negated, nil
				},
			}
		}
		lsegs, rsegs := leftObj.segs, rightObj.segs
		return compiledPolicyPred{
			eval: func(obj map[string]any) (bool, error) {
				return evalPolicyCompare(op, lookupNestedMap(obj, lsegs), lookupNestedMap(obj, rsegs)) != negated, nil
			},
		}
	}

	// General fallback (e.g. list literal containing object.* expressions): preserve exact semantics.
	node := n
	p := principal
	return compiledPolicyPred{
		eval: func(obj map[string]any) (bool, error) {
			v, err := evalPolicyNode(node, p, obj)
			if err != nil {
				return false, err
			}
			b, ok := v.(bool)
			if !ok {
				return false, fmt.Errorf("%w: policy expression did not evaluate to boolean", ErrPolicyViolation)
			}
			return b, nil
		},
	}
}

func compileObjVsConstPred(segs []string, op polTokKind, negated bool, rv any) compiledPolicyPred {
	single := len(segs) == 1
	key := ""
	if single {
		key = segs[0]
	}

	switch op {
	case tokEq, tokNeq:
		neg := (op == tokNeq) != negated
		if rv == nil {
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					return (obj[key] == nil) != neg, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				return (lookupNestedMap(obj, segs) == nil) != neg, nil
			}}
		}
		if rf, ok := toFloat64(rv); ok {
			rfStr := fmt.Sprint(rv)
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					v := obj[key]
					var eq bool
					if v != nil {
						if vf, vok := toFloat64(v); vok {
							eq = vf == rf
						} else if vs, sok := v.(string); sok {
							eq = vs == rfStr
						} else {
							eq = fmt.Sprint(v) == rfStr
						}
					}
					return eq != neg, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				v := lookupNestedMap(obj, segs)
				var eq bool
				if v != nil {
					if vf, vok := toFloat64(v); vok {
						eq = vf == rf
					} else if vs, sok := v.(string); sok {
						eq = vs == rfStr
					} else {
						eq = fmt.Sprint(v) == rfStr
					}
				}
				return eq != neg, nil
			}}
		}
		if rb, ok := rv.(bool); ok {
			rbStr := strconv.FormatBool(rb)
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					v := obj[key]
					var eq bool
					if v != nil {
						if vb, bok := v.(bool); bok {
							eq = vb == rb
						} else if vs, sok := v.(string); sok {
							eq = vs == rbStr
						} else {
							eq = fmt.Sprint(v) == rbStr
						}
					}
					return eq != neg, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				v := lookupNestedMap(obj, segs)
				var eq bool
				if v != nil {
					if vb, bok := v.(bool); bok {
						eq = vb == rb
					} else if vs, sok := v.(string); sok {
						eq = vs == rbStr
					} else {
						eq = fmt.Sprint(v) == rbStr
					}
				}
				return eq != neg, nil
			}}
		}
		if rs, ok := rv.(string); ok {
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					v := obj[key]
					var eq bool
					if v != nil {
						if vs, sok := v.(string); sok {
							eq = vs == rs
						} else {
							eq = fmt.Sprint(v) == rs
						}
					}
					return eq != neg, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				v := lookupNestedMap(obj, segs)
				var eq bool
				if v != nil {
					if vs, sok := v.(string); sok {
						eq = vs == rs
					} else {
						eq = fmt.Sprint(v) == rs
					}
				}
				return eq != neg, nil
			}}
		}
		rStr := fmt.Sprint(rv)
		return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
			var v any
			if single {
				v = obj[key]
			} else {
				v = lookupNestedMap(obj, segs)
			}
			var eq bool
			if v != nil {
				if vs, sok := v.(string); sok {
					eq = vs == rStr
				} else {
					eq = policyValuesEqual(v, rv)
				}
			}
			return eq != neg, nil
		}}

	case tokIn:
		if rv == nil {
			return compiledPolicyPred{isConst: true, constVal: negated}
		}
		switch hs := rv.(type) {
		case []string:
			if len(hs) == 0 {
				return compiledPolicyPred{isConst: true, constVal: negated}
			}
			strSet := make(map[string]struct{}, len(hs))
			for _, item := range hs {
				strSet[item] = struct{}{}
			}
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					v := obj[key]
					var found bool
					if v != nil {
						if vs, ok := v.(string); ok {
							_, found = strSet[vs]
						} else {
							_, found = strSet[fmt.Sprint(v)]
						}
					}
					return found != negated, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				v := lookupNestedMap(obj, segs)
				var found bool
				if v != nil {
					if vs, ok := v.(string); ok {
						_, found = strSet[vs]
					} else {
						_, found = strSet[fmt.Sprint(v)]
					}
				}
				return found != negated, nil
			}}

		case []any:
			if len(hs) == 0 {
				return compiledPolicyPred{isConst: true, constVal: negated}
			}
			strSet := make(map[string]struct{}, len(hs))
			var numSet map[float64]struct{}
			var hasFalse, hasTrue, hasNonNumStr, hasNonBoolStr bool
			for _, item := range hs {
				if item == nil {
					continue
				}
				strSet[fmt.Sprint(item)] = struct{}{}
				if f, ok := toFloat64(item); ok {
					if numSet == nil {
						numSet = make(map[float64]struct{}, len(hs))
					}
					numSet[f] = struct{}{}
				} else {
					hasNonNumStr = true
				}
				if b, ok := item.(bool); ok {
					if b {
						hasTrue = true
					} else {
						hasFalse = true
					}
				} else {
					hasNonBoolStr = true
				}
			}
			if len(strSet) == 0 {
				return compiledPolicyPred{isConst: true, constVal: negated}
			}
			matchVal := func(v any) bool {
				if v == nil {
					return false
				}
				switch tv := v.(type) {
				case string:
					_, ok := strSet[tv]
					return ok
				case bool:
					if tv {
						if hasTrue {
							return true
						}
						if hasNonBoolStr {
							_, ok := strSet["true"]
							return ok
						}
						return false
					}
					if hasFalse {
						return true
					}
					if hasNonBoolStr {
						_, ok := strSet["false"]
						return ok
					}
					return false
				default:
					if vf, ok := toFloat64(v); ok {
						if len(numSet) > 0 {
							if _, hit := numSet[vf]; hit {
								return true
							}
						}
						if hasNonNumStr {
							_, hit := strSet[fmt.Sprint(v)]
							return hit
						}
						return false
					}
					_, hit := strSet[fmt.Sprint(v)]
					return hit
				}
			}
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					return matchVal(obj[key]) != negated, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				return matchVal(lookupNestedMap(obj, segs)) != negated, nil
			}}

		default:
			// Non-slice haystacks (e.g. string) never match under policyValueIn.
			return compiledPolicyPred{isConst: true, constVal: negated}
		}

	case tokLt, tokLte, tokGt, tokGte:
		if rv == nil {
			return compiledPolicyPred{isConst: true, constVal: negated}
		}
		if rf, ok := toFloat64(rv); ok {
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					vf, vok := toFloat64(obj[key])
					if !vok {
						return negated, nil
					}
					return compareFloatOp(op, vf, rf) != negated, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				vf, vok := toFloat64(lookupNestedMap(obj, segs))
				if !vok {
					return negated, nil
				}
				return compareFloatOp(op, vf, rf) != negated, nil
			}}
		}
		if rs, ok := rv.(string); ok {
			if single {
				return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
					vs, sok := obj[key].(string)
					if !sok {
						return negated, nil
					}
					return compareStringOp(op, vs, rs) != negated, nil
				}}
			}
			return compiledPolicyPred{eval: func(obj map[string]any) (bool, error) {
				vs, sok := lookupNestedMap(obj, segs).(string)
				if !sok {
					return negated, nil
				}
				return compareStringOp(op, vs, rs) != negated, nil
			}}
		}
		return compiledPolicyPred{isConst: true, constVal: negated}
	}

	return compiledPolicyPred{err: fmt.Errorf("%w: unsupported comparison operator", ErrPolicyViolation)}
}

func compareFloatOp(op polTokKind, a, b float64) bool {
	switch op {
	case tokLt:
		return a < b
	case tokLte:
		return a <= b
	case tokGt:
		return a > b
	case tokGte:
		return a >= b
	default:
		return false
	}
}

func compareStringOp(op polTokKind, a, b string) bool {
	switch op {
	case tokLt:
		return a < b
	case tokLte:
		return a <= b
	case tokGt:
		return a > b
	case tokGte:
		return a >= b
	default:
		return false
	}
}

type resolvedPSPMask struct {
	property  string
	maskValue any
	isStatic  bool
	pred      compiledPolicyPred
}

// compiledPSPPlan pre-resolves all principalOnly PSP masks once per request so per-row
// masking skips already-allowed fields and avoids re-parsing allowWhen expressions.
type compiledPSPPlan struct {
	noOp       bool
	hasDynamic bool
	masks      []resolvedPSPMask
}

func compilePSPPlan(cot *CompiledObjectType, principal extsdk.Principal) compiledPSPPlan {
	if cot == nil || len(cot.PropertyMasks) == 0 {
		return compiledPSPPlan{noOp: true}
	}
	var masks []resolvedPSPMask
	hasDynamic := false
	for _, cm := range cot.PropertyMasks {
		if cm.AllowWhenErr != nil {
			masks = append(masks, resolvedPSPMask{
				property:  cm.Def.Property,
				maskValue: cm.Def.MaskValue,
				isStatic:  true,
			})
			continue
		}
		if cm.AllowWhenAST == nil {
			continue // empty AllowWhen is always allowed
		}
		pred := compilePolicyPred(cm.AllowWhenAST, principal)
		if pred.err != nil {
			masks = append(masks, resolvedPSPMask{
				property:  cm.Def.Property,
				maskValue: cm.Def.MaskValue,
				isStatic:  true,
			})
			continue
		}
		if pred.isConst {
			if pred.constVal {
				continue // allowed for this principal across every row
			}
			masks = append(masks, resolvedPSPMask{
				property:  cm.Def.Property,
				maskValue: cm.Def.MaskValue,
				isStatic:  true,
			})
			continue
		}
		hasDynamic = true
		masks = append(masks, resolvedPSPMask{
			property:  cm.Def.Property,
			maskValue: cm.Def.MaskValue,
			isStatic:  false,
			pred:      pred,
		})
	}
	if len(masks) == 0 {
		return compiledPSPPlan{noOp: true}
	}
	return compiledPSPPlan{
		noOp:       false,
		hasDynamic: hasDynamic,
		masks:      masks,
	}
}

func (plan *compiledPSPPlan) Apply(props map[string]any, ownProps bool) (map[string]any, []string) {
	if plan == nil || plan.noOp {
		if ownProps {
			if props == nil {
				return map[string]any{}, nil
			}
			return props, nil
		}
		return cloneMapShallow(props), nil
	}

	if !plan.hasDynamic {
		out := props
		if !ownProps || out == nil {
			out = cloneMapShallow(props)
		}
		var masked []string
		for _, m := range plan.masks {
			if _, exists := out[m.property]; exists || m.maskValue != nil {
				masked = append(masked, m.property)
			}
			if m.maskValue != nil {
				out[m.property] = m.maskValue
			} else {
				delete(out, m.property)
			}
		}
		if len(masked) > 1 {
			sort.Strings(masked)
		}
		return out, masked
	}

	// Evaluate all dynamic masks against the original unmasked props BEFORE mutating out.
	var stackDeny [16]bool
	deny := stackDeny[:0]
	if len(plan.masks) <= len(stackDeny) {
		deny = stackDeny[:len(plan.masks)]
	} else {
		deny = make([]bool, len(plan.masks))
	}
	for i, m := range plan.masks {
		if m.isStatic {
			deny[i] = true
			continue
		}
		allowed, err := m.pred.Eval(props)
		if err != nil || !allowed {
			deny[i] = true
		}
	}

	out := props
	if !ownProps || out == nil {
		out = cloneMapShallow(props)
	}
	var masked []string
	for i, m := range plan.masks {
		if !deny[i] {
			continue
		}
		if _, exists := out[m.property]; exists || m.maskValue != nil {
			masked = append(masked, m.property)
		}
		if m.maskValue != nil {
			out[m.property] = m.maskValue
		} else {
			delete(out, m.property)
		}
	}
	if len(masked) > 1 {
		sort.Strings(masked)
	}
	return out, masked
}

func isPropertyAllowedCompiled(cot *CompiledObjectType, principal extsdk.Principal, propKey string) bool {
	if cot == nil || len(cot.PropertyMasksByProp) == 0 {
		return true
	}
	indices, ok := cot.PropertyMasksByProp[propKey]
	if !ok {
		return true
	}
	for _, idx := range indices {
		cm := cot.PropertyMasks[idx]
		if cm.AllowWhenErr != nil {
			return false
		}
		if cm.AllowWhenAST == nil {
			continue
		}
		val, err := evalPolicyNode(cm.AllowWhenAST, principal, nil)
		if err != nil {
			return false
		}
		b, bok := val.(bool)
		if !bok || !b {
			return false
		}
	}
	return true
}

