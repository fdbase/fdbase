package policy

import (
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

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
