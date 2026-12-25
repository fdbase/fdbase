package ontology

import (
	"errors"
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
	SQL             string
	Args            []any
	AlwaysTrue      bool
	AlwaysFalse     bool
	ReferencedProps []string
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

// --- OSP Parameterized SQL Compiler ---

func isSafeJSONBColIdent(col string) bool {
	if len(col) == 0 || len(col) > 64 {
		return false
	}
	for i := 0; i < len(col); i++ {
		c := col[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.') {
			return false
		}
	}
	return !strings.HasPrefix(col, ".") && !strings.HasSuffix(col, ".") && !strings.Contains(col, "..")
}

// CompileOSPSQL compiles a restricted OSP `rowFilter` expression into a strictly parameterized
// PostgreSQL WHERE predicate over `jsonbCol` (e.g. `data` or `payload_jsonb`).
// All principal.* values are statically resolved and bound via `$N` placeholders (zero string interpolation).
// Every object.* property segment is strictly validated as a safe ontology identifier (and against
// allowedProps when non-nil), preventing any SQL injection.
func CompileOSPSQL(
	rowFilter string,
	principal extsdk.Principal,
	allowedProps map[string]extsdk.PropertyDef,
	jsonbCol string,
	startArgIdx int,
) (CompiledOSPSQL, error) {
	if strings.TrimSpace(rowFilter) == "" {
		return CompiledOSPSQL{SQL: "TRUE", AlwaysTrue: true}, nil
	}
	node, err := parsePolicyAST(rowFilter)
	if err != nil {
		return CompiledOSPSQL{}, err
	}
	return compileOSPSQLFromAST(node, principal, allowedProps, jsonbCol, startArgIdx)
}

func compileOSPSQLFromAST(
	node polNode,
	principal extsdk.Principal,
	allowedProps map[string]extsdk.PropertyDef,
	jsonbCol string,
	startArgIdx int,
) (CompiledOSPSQL, error) {
	if node == nil {
		return CompiledOSPSQL{SQL: "TRUE", AlwaysTrue: true}, nil
	}
	if !isSafeJSONBColIdent(jsonbCol) {
		return CompiledOSPSQL{}, fmt.Errorf("%w: unsafe jsonb column identifier %q", ErrPolicyViolation, jsonbCol)
	}
	if startArgIdx < 1 {
		startArgIdx = 1
	}
	c := &sqlCompiler{
		principal:    principal,
		allowedProps: allowedProps,
		jsonbCol:     jsonbCol,
		nextArg:      startArgIdx,
		refProps:     make(map[string]struct{}),
	}
	frag, err := c.compileBool(node)
	if err != nil {
		return CompiledOSPSQL{}, err
	}
	var refs []string
	if len(c.refProps) > 0 {
		refs = make([]string, 0, len(c.refProps))
		for k := range c.refProps {
			refs = append(refs, k)
		}
		sort.Strings(refs)
	}
	return CompiledOSPSQL{
		SQL:             frag.sql,
		Args:            c.args,
		AlwaysTrue:      frag.isConst && frag.constVal,
		AlwaysFalse:     frag.isConst && !frag.constVal,
		ReferencedProps: refs,
	}, nil
}

type sqlBoolFrag struct {
	sql      string
	isConst  bool
	constVal bool
}

type sqlCompiler struct {
	principal    extsdk.Principal
	allowedProps map[string]extsdk.PropertyDef
	jsonbCol     string
	nextArg      int
	args         []any
	refProps     map[string]struct{}
}

func (c *sqlCompiler) addArg(v any) string {
	idx := c.nextArg
	c.nextArg++
	c.args = append(c.args, v)
	return fmt.Sprintf("$%d", idx)
}

func (c *sqlCompiler) propSQLText(n *polPathNode) (string, error) {
	if n == nil || n.root != "object" || len(n.segs) != 1 {
		return "", fmt.Errorf("%w: SQL OSP supports top-level object.<property> references", ErrPolicyViolation)
	}
	prop := n.segs[0]
	if !extsdk.IsValidOntologyIdent(prop) {
		return "", fmt.Errorf("%w: unsafe object property %q", ErrPolicyViolation, prop)
	}
	if len(c.allowedProps) > 0 {
		if _, ok := c.allowedProps[prop]; !ok {
			return "", fmt.Errorf("%w: unknown object property %q in rowFilter", ErrPolicyViolation, prop)
		}
	}
	c.refProps[prop] = struct{}{}
	// Safe: prop is guaranteed ^[a-z][a-z0-9_]{0,63}$ and jsonbCol is validated safe identifier.
	return fmt.Sprintf("(%s->>'%s')", c.jsonbCol, prop), nil
}

func nodeReferencesObject(node polNode) bool {
	switch n := node.(type) {
	case *polPathNode:
		return n.root == "object"
	case *polListNode:
		for _, item := range n.items {
			if nodeReferencesObject(item) {
				return true
			}
		}
		return false
	case *polNotNode:
		return nodeReferencesObject(n.inner)
	case *polLogicNode:
		return nodeReferencesObject(n.left) || nodeReferencesObject(n.right)
	case *polCmpNode:
		return nodeReferencesObject(n.left) || nodeReferencesObject(n.right)
	default:
		return false
	}
}

func (c *sqlCompiler) compileBool(node polNode) (sqlBoolFrag, error) {
	// Constant-fold any subtree that only depends on principal.* and literals.
	if !nodeReferencesObject(node) {
		v, err := evalPolicyNode(node, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		b, ok := v.(bool)
		if !ok {
			return sqlBoolFrag{}, fmt.Errorf("%w: constant policy expression must be boolean", ErrPolicyViolation)
		}
		if b {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}

	switch n := node.(type) {
	case *polNotNode:
		sub, err := c.compileBool(n.inner)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if sub.isConst {
			if !sub.constVal {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(NOT (%s))", sub.sql)}, nil

	case *polLogicNode:
		l, err := c.compileBool(n.left)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if n.op == tokAnd && l.isConst && !l.constVal {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		if n.op == tokOr && l.isConst && l.constVal {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		r, err := c.compileBool(n.right)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if n.op == tokAnd {
			if l.isConst && l.constVal {
				return r, nil
			}
			if r.isConst {
				if r.constVal {
					return l, nil
				}
				return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
			}
			return sqlBoolFrag{sql: fmt.Sprintf("((%s) AND (%s))", l.sql, r.sql)}, nil
		}
		// tokOr
		if l.isConst && !l.constVal {
			return r, nil
		}
		if r.isConst {
			if !r.constVal {
				return l, nil
			}
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("((%s) OR (%s))", l.sql, r.sql)}, nil

	case *polCmpNode:
		return c.compileCmp(n)

	case *polPathNode:
		// Bare boolean object property, e.g. `object.is_public`.
		col, err := c.propSQLText(n)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = 'true')", col)}, nil

	default:
		return sqlBoolFrag{}, fmt.Errorf("%w: invalid boolean node in OSP SQL compilation", ErrPolicyViolation)
	}
}

func (c *sqlCompiler) compileCmp(n *polCmpNode) (sqlBoolFrag, error) {
	leftObj, leftIsObj := n.left.(*polPathNode)
	if leftIsObj && leftObj.root != "object" {
		leftIsObj = false
	}
	rightObj, rightIsObj := n.right.(*polPathNode)
	if rightIsObj && rightObj.root != "object" {
		rightIsObj = false
	}

	// Case 1: object.prop <op> <const/principal>
	if leftIsObj && !rightIsObj {
		col, err := c.propSQLText(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rv, err := evalPolicyNode(n.right, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		return c.compileObjectVsConst(col, n.op, n.negated, rv)
	}

	// Case 2: <const/principal> <op> object.prop (flip comparison for ==, !=, <, <=, >, >=).
	if !leftIsObj && rightIsObj && n.op != tokIn {
		col, err := c.propSQLText(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		lv, err := evalPolicyNode(n.left, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		flipped := flipCompareOp(n.op)
		return c.compileObjectVsConst(col, flipped, n.negated, lv)
	}

	// Case 3: object.prop1 <op> object.prop2
	if leftIsObj && rightIsObj && (n.op == tokEq || n.op == tokNeq) {
		lcol, err := c.propSQLText(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rcol, err := c.propSQLText(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		sqlOp := "="
		if n.op == tokNeq {
			sqlOp = "<>"
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", lcol, sqlOp, rcol)}, nil
	}

	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported comparison form in OSP SQL compiler", ErrPolicyViolation)
}

func (c *sqlCompiler) compileObjectVsConst(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	switch op {
	case tokIn:
		list := toStringSlice(rv)
		if len(list) == 0 {
			if negated {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(list)
		if negated {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::text[])))", col, col, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::text[]))", col, ph)}, nil

	case tokEq:
		if rv == nil {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL)", col)}, nil
		}
		if num, ok := toFloat64(rv); ok {
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision = %s ELSE FALSE END)", col, col, ph)}, nil
		}
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", col, ph)}, nil

	case tokNeq:
		if rv == nil {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT NULL)", col)}, nil
		}
		if num, ok := toFloat64(rv); ok {
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision <> %s ELSE TRUE END)", col, col, ph)}, nil
		}
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, ph)}, nil

	case tokLt, tokLte, tokGt, tokGte:
		if rv == nil {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		sqlOp := map[polTokKind]string{tokLt: "<", tokLte: "<=", tokGt: ">", tokGte: ">="}[op]
		if num, ok := toFloat64(rv); ok {
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision %s %s ELSE FALSE END)", col, col, sqlOp, ph)}, nil
		}
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", col, sqlOp, ph)}, nil
	}
	return sqlBoolFrag{}, errors.New("unsupported comparison operator")
}

func flipCompareOp(op polTokKind) polTokKind {
	switch op {
	case tokLt:
		return tokGt
	case tokLte:
		return tokGte
	case tokGt:
		return tokLt
	case tokGte:
		return tokLte
	default:
		return op
	}
}

// CompileFiltersSQL compiles pushable structured FilterClauses into a strictly parameterized
// PostgreSQL WHERE predicate over `jsonbCol` (`data` or `payload_jsonb`).
// Filters targeting formula properties, properties with non-nil defaults, or unsupported operators
// are returned in `remaining` for in-memory evaluation so semantics remain 100% exact.
func CompileFiltersSQL(
	filters []FilterClause,
	objDef extsdk.ObjectTypeDef,
	jsonbCol string,
	startArgIdx int,
) (sqlOut string, argsOut []any, pushed []FilterClause, remaining []FilterClause, alwaysFalse bool, err error) {
	if len(filters) == 0 {
		return "", nil, nil, nil, false, nil
	}
	propByKey := make(map[string]extsdk.PropertyDef, len(objDef.Properties))
	for _, pd := range objDef.Properties {
		propByKey[pd.Key] = pd
	}
	return compileFiltersSQLWithProps(filters, propByKey, jsonbCol, startArgIdx)
}

func compileFiltersSQLWithProps(
	filters []FilterClause,
	propByKey map[string]extsdk.PropertyDef,
	jsonbCol string,
	startArgIdx int,
) (sqlOut string, argsOut []any, pushed []FilterClause, remaining []FilterClause, alwaysFalse bool, err error) {
	if len(filters) == 0 {
		return "", nil, nil, nil, false, nil
	}
	if !isSafeJSONBColIdent(jsonbCol) {
		return "", nil, nil, nil, false, fmt.Errorf("%w: unsafe jsonb column identifier %q", ErrPolicyViolation, jsonbCol)
	}
	if startArgIdx < 1 {
		startArgIdx = 1
	}

	c := &sqlCompiler{
		allowedProps: propByKey,
		jsonbCol:     jsonbCol,
		nextArg:      startArgIdx,
		refProps:     make(map[string]struct{}),
	}

	clauses := make([]string, 0, len(filters))
	for _, f := range filters {
		prop := strings.TrimSpace(f.Property)
		pd, ok := propByKey[prop]
		if !ok || pd.Type == extsdk.PropTypeFormula || pd.Default != nil || !extsdk.IsValidOntologyIdent(prop) {
			remaining = append(remaining, f)
			continue
		}
		// Synthetic primary-key aliases not stored inside JSONB are kept in-memory unless mapped explicitly.
		if prop == "_record_id" {
			remaining = append(remaining, f)
			continue
		}
		var colExpr string
		if prop == "source_pk" && jsonbCol == "payload_jsonb" {
			colExpr = "p.source_pk"
		} else {
			colExpr = fmt.Sprintf("(%s->>'%s')", jsonbCol, prop)
		}

		op := strings.ToLower(strings.TrimSpace(f.Op))
		var frag sqlBoolFrag
		switch op {
		case "", "eq", "=":
			frag, err = c.compileObjectVsConst(colExpr, tokEq, false, f.Value)
		case "neq", "!=":
			frag, err = c.compileObjectVsConst(colExpr, tokNeq, false, f.Value)
		case "gt", ">":
			frag, err = c.compileObjectVsConst(colExpr, tokGt, false, f.Value)
		case "gte", ">=":
			frag, err = c.compileObjectVsConst(colExpr, tokGte, false, f.Value)
		case "lt", "<":
			frag, err = c.compileObjectVsConst(colExpr, tokLt, false, f.Value)
		case "lte", "<=":
			frag, err = c.compileObjectVsConst(colExpr, tokLte, false, f.Value)
		case "in":
			frag, err = c.compileObjectVsConst(colExpr, tokIn, false, f.Value)
		case "contains":
			if f.Value == nil {
				frag = sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}
			} else {
				ph := c.addArg(fmt.Sprint(f.Value))
				frag = sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT NULL AND STRPOS(LOWER(%s), LOWER(%s)) > 0)", colExpr, colExpr, ph)}
			}
		default:
			remaining = append(remaining, f)
			continue
		}
		if err != nil {
			return "", nil, nil, nil, false, err
		}
		pushed = append(pushed, f)
		if frag.isConst {
			if !frag.constVal {
				return "FALSE", nil, pushed, remaining, true, nil
			}
			continue
		}
		clauses = append(clauses, frag.sql)
	}

	if len(clauses) == 0 {
		return "", nil, pushed, remaining, false, nil
	}
	return "(" + strings.Join(clauses, " AND ") + ")", c.args, pushed, remaining, false, nil
}

// CombineParameterizedWhereSQL safely joins two `$1..$N` parameterized SQL WHERE predicates
// with AND, rebinding placeholders in the second clause so they follow args1.
func CombineParameterizedWhereSQL(sql1 string, args1 []any, sql2 string, args2 []any) (string, []any) {
	s1 := strings.TrimSpace(sql1)
	s2 := strings.TrimSpace(sql2)
	if s1 == "" || strings.EqualFold(s1, "TRUE") {
		if s2 == "" || strings.EqualFold(s2, "TRUE") {
			return "", nil
		}
		return s2, append([]any(nil), args2...)
	}
	if s2 == "" || strings.EqualFold(s2, "TRUE") {
		return s1, append([]any(nil), args1...)
	}
	shifted := shiftSQLPlaceholders(s2, len(args1))
	outArgs := make([]any, 0, len(args1)+len(args2))
	outArgs = append(outArgs, args1...)
	outArgs = append(outArgs, args2...)
	return "(" + s1 + ") AND (" + shifted + ")", outArgs
}

func shiftSQLPlaceholders(rawSQL string, offset int) string {
	if offset <= 0 || !strings.ContainsRune(rawSQL, '$') {
		return rawSQL
	}
	var sb strings.Builder
	sb.Grow(len(rawSQL) + 16)
	inSingleQuote := false
	for i := 0; i < len(rawSQL); {
		ch := rawSQL[i]
		if inSingleQuote {
			sb.WriteByte(ch)
			if ch == '\'' {
				if i+1 < len(rawSQL) && rawSQL[i+1] == '\'' {
					sb.WriteByte('\'')
					i += 2
					continue
				}
				inSingleQuote = false
			}
			i++
			continue
		}
		if ch == '\'' {
			inSingleQuote = true
			sb.WriteByte(ch)
			i++
			continue
		}
		if ch == '$' {
			j := i + 1
			for j < len(rawSQL) && rawSQL[j] >= '0' && rawSQL[j] <= '9' {
				j++
			}
			if j > i+1 {
				if idx, err := strconv.Atoi(rawSQL[i+1 : j]); err == nil && idx >= 1 {
					sb.WriteByte('$')
					sb.WriteString(strconv.Itoa(idx + offset))
					i = j
					continue
				}
			}
		}
		sb.WriteByte(ch)
		i++
	}
	return sb.String()
}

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
