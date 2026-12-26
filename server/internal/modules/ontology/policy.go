package ontology

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxPolicyASTNodes = 128
	maxPolicyDepth    = 16
)

// CompiledOSPSQL holds a parameterized PostgreSQL WHERE clause produced from a safe OSP rowFilter AST.
type CompiledOSPSQL struct {
	SQL              string
	Args             []any
	AlwaysTrue       bool
	AlwaysFalse      bool
	DegradedInMemory bool
	ReferencedProps  []string
}

// --- Lexer ---

type polTokKind int

const (
	tokEOF polTokKind = iota
	tokIdent
	tokString
	tokNumber
	tokBool
	tokNull
	tokLParen
	tokRParen
	tokLBracket
	tokRBracket
	tokComma
	tokAnd
	tokOr
	tokNot
	tokIn
	tokEq
	tokNeq
	tokLt
	tokLte
	tokGt
	tokGte
)

type polToken struct {
	kind polTokKind
	text string
	num  float64
	bval bool
}

func lexPolicyExpr(src string) ([]polToken, error) {
	if err := extsdk.ValidateOntologyPolicyExpr(src); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrPolicyViolation, err)
	}
	s := strings.TrimSpace(src)
	var toks []polToken
	i := 0
	n := len(s)
	for i < n {
		c := s[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			i++
			continue
		}
		switch c {
		case '(':
			toks = append(toks, polToken{kind: tokLParen, text: "("})
			i++
			continue
		case ')':
			toks = append(toks, polToken{kind: tokRParen, text: ")"})
			i++
			continue
		case '[':
			toks = append(toks, polToken{kind: tokLBracket, text: "["})
			i++
			continue
		case ']':
			toks = append(toks, polToken{kind: tokRBracket, text: "]"})
			i++
			continue
		case ',':
			toks = append(toks, polToken{kind: tokComma, text: ","})
			i++
			continue
		case '&':
			if i+1 < n && s[i+1] == '&' {
				toks = append(toks, polToken{kind: tokAnd, text: "&&"})
				i += 2
				continue
			}
			return nil, fmt.Errorf("%w: unexpected '&'", ErrPolicyViolation)
		case '|':
			if i+1 < n && s[i+1] == '|' {
				toks = append(toks, polToken{kind: tokOr, text: "||"})
				i += 2
				continue
			}
			return nil, fmt.Errorf("%w: unexpected '|'", ErrPolicyViolation)
		case '=':
			if i+1 < n && s[i+1] == '=' {
				toks = append(toks, polToken{kind: tokEq, text: "=="})
				i += 2
				continue
			}
			return nil, fmt.Errorf("%w: expected '=='", ErrPolicyViolation)
		case '!':
			if i+1 < n && s[i+1] == '=' {
				toks = append(toks, polToken{kind: tokNeq, text: "!="})
				i += 2
				continue
			}
			toks = append(toks, polToken{kind: tokNot, text: "!"})
			i++
			continue
		case '<':
			if i+1 < n && s[i+1] == '=' {
				toks = append(toks, polToken{kind: tokLte, text: "<="})
				i += 2
				continue
			}
			toks = append(toks, polToken{kind: tokLt, text: "<"})
			i++
			continue
		case '>':
			if i+1 < n && s[i+1] == '=' {
				toks = append(toks, polToken{kind: tokGte, text: ">="})
				i += 2
				continue
			}
			toks = append(toks, polToken{kind: tokGt, text: ">"})
			i++
			continue
		case '\'', '"':
			quote := c
			i++
			var sb strings.Builder
			closed := false
			for i < n {
				ch := s[i]
				if ch == '\\' && i+1 < n {
					next := s[i+1]
					switch next {
					case 'n':
						sb.WriteByte('\n')
					case 't':
						sb.WriteByte('\t')
					case 'r':
						sb.WriteByte('\r')
					default:
						sb.WriteByte(next)
					}
					i += 2
					continue
				}
				if ch == quote {
					i++
					closed = true
					break
				}
				sb.WriteByte(ch)
				i++
			}
			if !closed {
				return nil, fmt.Errorf("%w: unterminated string literal", ErrPolicyViolation)
			}
			toks = append(toks, polToken{kind: tokString, text: sb.String()})
			continue
		}

		// Number literal (including optional leading '-' followed by digit).
		if (c >= '0' && c <= '9') || (c == '-' && i+1 < n && s[i+1] >= '0' && s[i+1] <= '9') {
			start := i
			if c == '-' {
				i++
			}
			hasDot := false
			for i < n {
				ch := s[i]
				if ch >= '0' && ch <= '9' {
					i++
					continue
				}
				if ch == '.' && !hasDot {
					hasDot = true
					i++
					continue
				}
				break
			}
			raw := s[start:i]
			f, err := strconv.ParseFloat(raw, 64)
			if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
				return nil, fmt.Errorf("%w: invalid number %q", ErrPolicyViolation, raw)
			}
			toks = append(toks, polToken{kind: tokNumber, text: raw, num: f})
			continue
		}

		// Identifier / keyword / dotted path.
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' {
			start := i
			for i < n {
				ch := s[i]
				if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '.' {
					i++
					continue
				}
				break
			}
			word := s[start:i]
			switch word {
			case "true":
				toks = append(toks, polToken{kind: tokBool, text: word, bval: true})
			case "false":
				toks = append(toks, polToken{kind: tokBool, text: word, bval: false})
			case "null", "nil":
				toks = append(toks, polToken{kind: tokNull, text: word})
			case "and":
				toks = append(toks, polToken{kind: tokAnd, text: word})
			case "or":
				toks = append(toks, polToken{kind: tokOr, text: word})
			case "not":
				toks = append(toks, polToken{kind: tokNot, text: word})
			case "in":
				toks = append(toks, polToken{kind: tokIn, text: word})
			default:
				toks = append(toks, polToken{kind: tokIdent, text: word})
			}
			continue
		}

		return nil, fmt.Errorf("%w: unexpected character %q", ErrPolicyViolation, string(c))
	}
	toks = append(toks, polToken{kind: tokEOF})
	return toks, nil
}

// --- AST ---

type polNode interface {
	polNodeMarker()
}

type polLitNode struct {
	val any // string | float64 | bool | nil
}

type polListNode struct {
	items []polNode
}

type polPathNode struct {
	root string // "principal" or "object"
	segs []string
}

type polNotNode struct {
	inner polNode
}

type polLogicNode struct {
	op    polTokKind // tokAnd | tokOr
	left  polNode
	right polNode
}

type polCmpNode struct {
	op      polTokKind // tokEq | tokNeq | tokLt | tokLte | tokGt | tokGte | tokIn
	negated bool       // true for `not in`
	left    polNode
	right   polNode
}

func (*polLitNode) polNodeMarker()   {}
func (*polListNode) polNodeMarker()  {}
func (*polPathNode) polNodeMarker()  {}
func (*polNotNode) polNodeMarker()   {}
func (*polLogicNode) polNodeMarker() {}
func (*polCmpNode) polNodeMarker()   {}

type polParser struct {
	toks  []polToken
	pos   int
	nodes int
	depth int
}

func parsePolicyAST(src string) (polNode, error) {
	toks, err := lexPolicyExpr(src)
	if err != nil {
		return nil, err
	}
	p := &polParser{toks: toks}
	node, err := p.parseOr()
	if err != nil {
		return nil, err
	}
	if p.peek().kind != tokEOF {
		return nil, fmt.Errorf("%w: unexpected token %q", ErrPolicyViolation, p.peek().text)
	}
	return node, nil
}

func (p *polParser) peek() polToken {
	if p.pos >= len(p.toks) {
		return polToken{kind: tokEOF}
	}
	return p.toks[p.pos]
}

func (p *polParser) next() polToken {
	t := p.peek()
	if p.pos < len(p.toks) {
		p.pos++
	}
	return t
}

func (p *polParser) countNode() error {
	p.nodes++
	if p.nodes > maxPolicyASTNodes {
		return fmt.Errorf("%w: policy AST exceeds max %d nodes", ErrPolicyViolation, maxPolicyASTNodes)
	}
	return nil
}

func (p *polParser) parseOr() (polNode, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokOr {
		p.next()
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		if err := p.countNode(); err != nil {
			return nil, err
		}
		left = &polLogicNode{op: tokOr, left: left, right: right}
	}
	return left, nil
}

func (p *polParser) parseAnd() (polNode, error) {
	left, err := p.parseNot()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokAnd {
		p.next()
		right, err := p.parseNot()
		if err != nil {
			return nil, err
		}
		if err := p.countNode(); err != nil {
			return nil, err
		}
		left = &polLogicNode{op: tokAnd, left: left, right: right}
	}
	return left, nil
}

func (p *polParser) parseNot() (polNode, error) {
	if p.peek().kind == tokNot {
		p.next()
		inner, err := p.parseNot()
		if err != nil {
			return nil, err
		}
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polNotNode{inner: inner}, nil
	}
	return p.parseCmp()
}

func (p *polParser) parseCmp() (polNode, error) {
	left, err := p.parsePrimary()
	if err != nil {
		return nil, err
	}
	k := p.peek().kind
	switch k {
	case tokEq, tokNeq, tokLt, tokLte, tokGt, tokGte, tokIn:
		p.next()
		right, err := p.parsePrimary()
		if err != nil {
			return nil, err
		}
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polCmpNode{op: k, left: left, right: right}, nil
	case tokNot:
		// Support `x not in [...]`.
		if p.pos+1 < len(p.toks) && p.toks[p.pos+1].kind == tokIn {
			p.next()
			p.next()
			right, err := p.parsePrimary()
			if err != nil {
				return nil, err
			}
			if err := p.countNode(); err != nil {
				return nil, err
			}
			return &polCmpNode{op: tokIn, negated: true, left: left, right: right}, nil
		}
	}
	return left, nil
}

func (p *polParser) parsePrimary() (polNode, error) {
	t := p.peek()
	switch t.kind {
	case tokLParen:
		p.depth++
		if p.depth > maxPolicyDepth {
			return nil, fmt.Errorf("%w: policy nesting exceeds max %d", ErrPolicyViolation, maxPolicyDepth)
		}
		p.next()
		inner, err := p.parseOr()
		if err != nil {
			return nil, err
		}
		if p.peek().kind != tokRParen {
			return nil, fmt.Errorf("%w: expected ')'", ErrPolicyViolation)
		}
		p.next()
		p.depth--
		return inner, nil
	case tokLBracket:
		p.depth++
		if p.depth > maxPolicyDepth {
			return nil, fmt.Errorf("%w: list nesting exceeds max %d", ErrPolicyViolation, maxPolicyDepth)
		}
		p.next()
		var items []polNode
		if p.peek().kind != tokRBracket {
			for {
				item, err := p.parsePrimary()
				if err != nil {
					return nil, err
				}
				items = append(items, item)
				if p.peek().kind != tokComma {
					break
				}
				p.next()
			}
		}
		if p.peek().kind != tokRBracket {
			return nil, fmt.Errorf("%w: expected ']'", ErrPolicyViolation)
		}
		p.next()
		p.depth--
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polListNode{items: items}, nil
	case tokString:
		p.next()
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polLitNode{val: t.text}, nil
	case tokNumber:
		p.next()
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polLitNode{val: t.num}, nil
	case tokBool:
		p.next()
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polLitNode{val: t.bval}, nil
	case tokNull:
		p.next()
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polLitNode{val: nil}, nil
	case tokIdent:
		p.next()
		parts := strings.Split(t.text, ".")
		root := parts[0]
		if root != "principal" && root != "object" {
			return nil, fmt.Errorf("%w: disallowed identifier root %q", ErrPolicyViolation, root)
		}
		if len(parts) < 2 {
			return nil, fmt.Errorf("%w: bare root %q requires property path", ErrPolicyViolation, root)
		}
		for _, seg := range parts[1:] {
			if !extsdk.IsValidOntologyIdent(seg) {
				return nil, fmt.Errorf("%w: invalid property segment %q in %q", ErrPolicyViolation, seg, t.text)
			}
		}
		if err := p.countNode(); err != nil {
			return nil, err
		}
		return &polPathNode{root: root, segs: parts[1:]}, nil
	default:
		return nil, fmt.Errorf("%w: unexpected token %q", ErrPolicyViolation, t.text)
	}
}

// --- Principal resolution ---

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

// --- In-Memory Evaluator (OSP + PSP) ---

// EvalPolicyExpr safely evaluates an OSP `rowFilter` or PSP `allowWhen` predicate
// against principal and object properties (zero arbitrary code execution, fail-closed).
func EvalPolicyExpr(expr string, principal extsdk.Principal, objectProps map[string]any) (bool, error) {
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

// SQL compiler implementation lives in policy_sql.go (Tier-1 Index-Aligned SQL pushdown).

// --- PSP (Property Security Policy) Field Masking ---

// ApplyPSP deterministically enforces Property Security Policies (propertyMasks) on props
// prior to REST JSON or MCP Tool serialization. Returns a freshly cloned property map
// and the sorted list of masked/stripped property keys.
// Fail-closed: if a propertyMask expression fails to evaluate, the property is stripped/masked.
func ApplyPSP(objDef extsdk.ObjectTypeDef, principal extsdk.Principal, props map[string]any) (map[string]any, []string) {
	out := cloneMapShallow(props)
	if objDef.Policies == nil || len(objDef.Policies.PropertyMasks) == 0 {
		return out, nil
	}
	var masked []string
	for _, mask := range objDef.Policies.PropertyMasks {
		allowed, err := EvalPolicyExpr(mask.AllowWhen, principal, props)
		if err != nil || !allowed {
			if _, exists := out[mask.Property]; exists || mask.MaskValue != nil {
				masked = append(masked, mask.Property)
			}
			if mask.MaskValue != nil {
				out[mask.Property] = mask.MaskValue
			} else {
				delete(out, mask.Property)
			}
		}
	}
	sort.Strings(masked)
	return out, masked
}

// IsPropertyAllowedForPrincipal reports whether propKey is visible to principal under PSP.
func IsPropertyAllowedForPrincipal(objDef extsdk.ObjectTypeDef, principal extsdk.Principal, sampleProps map[string]any, propKey string) bool {
	if objDef.Policies == nil || len(objDef.Policies.PropertyMasks) == 0 {
		return true
	}
	for _, mask := range objDef.Policies.PropertyMasks {
		if mask.Property != propKey {
			continue
		}
		allowed, err := EvalPolicyExpr(mask.AllowWhen, principal, sampleProps)
		if err != nil || !allowed {
			return false
		}
	}
	return true
}

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case int32:
		return float64(n), true
	case uint64:
		return float64(n), true
	case uint:
		return float64(n), true
	case map[string]any:
		if amt, ok := n["amount"]; ok {
			return toFloat64(amt)
		}
		return 0, false
	default:
		return 0, false
	}
}

func toStringSlice(v any) []string {
	switch xs := v.(type) {
	case []string:
		out := make([]string, len(xs))
		copy(out, xs)
		return out
	case []any:
		out := make([]string, 0, len(xs))
		for _, item := range xs {
			if item != nil {
				out = append(out, fmt.Sprint(item))
			}
		}
		return out
	default:
		return nil
	}
}

func cloneMapShallow(src map[string]any) map[string]any {
	if src == nil {
		return map[string]any{}
	}
	out := make(map[string]any, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}
