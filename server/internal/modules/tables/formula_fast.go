package tables

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/vm"
)

const (
	// DefaultExprCacheSize bounds the in-memory compiled-expression AST/VM cache per FormulaEngine.
	DefaultExprCacheSize = 2048
	exprCacheShardCount  = 16
)

var (
	errFastFallback = errors.New("formula fast-path fallback")

	formulaVMPool = sync.Pool{
		New: func() any {
			return &vm.VM{MemoryBudget: DefaultFormulaMemoryBudget}
		},
	}

	pow10Table = [...]float64{
		1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12,
	}
)

type compiledExprEntry struct {
	expr     string
	prog     *vm.Program
	fast     *fastExprNode
	idents   []string
	astNodes int
	lastUsed atomic.Int64
}

type exprCacheShard struct {
	mu      sync.RWMutex
	entries map[string]*compiledExprEntry
	max     int
}

func fnv1a64(s string) uint64 {
	const (
		offset64 = 14695981039346656037
		prime64  = 1099511628211
	)
	var h uint64 = offset64
	for i := 0; i < len(s); i++ {
		h ^= uint64(s[i])
		h *= prime64
	}
	return h
}

func (e *FormulaEngine) initExprCacheLocked(maxTotal int) {
	if maxTotal <= 0 {
		maxTotal = DefaultExprCacheSize
	}
	e.exprCacheMax.Store(int64(maxTotal))
	base := maxTotal / exprCacheShardCount
	rem := maxTotal % exprCacheShardCount
	for i := 0; i < exprCacheShardCount; i++ {
		capI := base
		if i < rem {
			capI++
		}
		sh := &e.exprShards[i]
		sh.mu.Lock()
		sh.max = capI
		if sh.entries == nil && capI > 0 {
			initCap := capI
			if initCap > 64 {
				initCap = 64
			}
			sh.entries = make(map[string]*compiledExprEntry, initCap)
		}
		for len(sh.entries) > sh.max {
			evictOldestExprLocked(sh)
		}
		sh.mu.Unlock()
	}
}

func evictOldestExprLocked(sh *exprCacheShard) {
	var oldestKey string
	var oldestSeq int64
	first := true
	for k, entry := range sh.entries {
		seq := entry.lastUsed.Load()
		if first || seq < oldestSeq {
			oldestKey = k
			oldestSeq = seq
			first = false
		}
	}
	if !first {
		delete(sh.entries, oldestKey)
	}
}

func (e *FormulaEngine) exprShardFor(exprStr string) *exprCacheShard {
	maxTotal := int(e.exprCacheMax.Load())
	if maxTotal <= 0 {
		maxTotal = DefaultExprCacheSize
	}
	h := fnv1a64(exprStr)
	if maxTotal < exprCacheShardCount {
		return &e.exprShards[h%uint64(maxTotal)]
	}
	return &e.exprShards[h&(exprCacheShardCount-1)]
}

// SetExprCacheSize configures the maximum number of compiled expression entries retained across all shards.
func (e *FormulaEngine) SetExprCacheSize(maxEntries int) {
	if maxEntries <= 0 {
		maxEntries = DefaultExprCacheSize
	}
	e.initExprCacheLocked(maxEntries)
}

// ExprCacheLen returns the current number of cached compiled expression entries.
func (e *FormulaEngine) ExprCacheLen() int {
	total := 0
	for i := 0; i < exprCacheShardCount; i++ {
		sh := &e.exprShards[i]
		sh.mu.RLock()
		total += len(sh.entries)
		sh.mu.RUnlock()
	}
	return total
}

// ExprCacheStats returns cumulative (hits, misses) for compiled expression lookups.
func (e *FormulaEngine) ExprCacheStats() (hits, misses int64) {
	return e.exprHits.Load(), e.exprMiss.Load()
}

func (e *FormulaEngine) lookupExprEntry(trimmed string) *compiledExprEntry {
	sh := e.exprShardFor(trimmed)
	sh.mu.RLock()
	entry := sh.entries[trimmed]
	sh.mu.RUnlock()
	if entry != nil {
		entry.lastUsed.Store(e.exprCacheSeq.Add(1))
		e.exprHits.Add(1)
	}
	return entry
}

func (e *FormulaEngine) storeExprEntry(entry *compiledExprEntry) *compiledExprEntry {
	sh := e.exprShardFor(entry.expr)
	sh.mu.Lock()
	if sh.max <= 0 {
		maxTotal := int(e.exprCacheMax.Load())
		if maxTotal <= 0 {
			maxTotal = DefaultExprCacheSize
			e.exprCacheMax.Store(int64(maxTotal))
		}
		if maxTotal < exprCacheShardCount {
			sh.max = 1
		} else {
			sh.max = maxTotal / exprCacheShardCount
		}
	}
	if sh.entries == nil {
		sh.entries = make(map[string]*compiledExprEntry, min(sh.max, 64))
	}
	if existing, ok := sh.entries[entry.expr]; ok {
		existing.lastUsed.Store(e.exprCacheSeq.Add(1))
		sh.mu.Unlock()
		return existing
	}
	for len(sh.entries) >= sh.max {
		evictOldestExprLocked(sh)
	}
	entry.lastUsed.Store(e.exprCacheSeq.Add(1))
	sh.entries[entry.expr] = entry
	sh.mu.Unlock()
	return entry
}

// --- Fast-Path Compiled AST Evaluator ---

type fastNodeKind uint8

const (
	fastKindLiteral fastNodeKind = iota
	fastKindIdent
	fastKindUnary
	fastKindBinary
	fastKindConditional
	fastKindCall
)

type fastFuncID uint8

const (
	fastFnUnknown fastFuncID = iota
	fastFnFX
	fastFnROUND
	fastFnABS
	fastFnCEIL
	fastFnFLOOR
	fastFnMIN
	fastFnMAX
	fastFnIF
	fastFnCOALESCE
	fastFnSUM
	fastFnAVG
	fastFnCOUNT
	fastFnEMPTY
	fastFnCONCAT
	fastFnLEN
	fastFnUPPER
	fastFnLOWER
	fastFnTRIM
	fastFnCONTAINS
	fastFnREPLACE
	fastFnLEFT
	fastFnRIGHT
	fastFnTODAY
	fastFnNOW
	fastFnDATEDIFF
	fastFnDATEADD
	fastFnYEAR
	fastFnMONTH
	fastFnDAY
)

var fastFuncIDByName = map[string]fastFuncID{
	"FX":       fastFnFX,
	"ROUND":    fastFnROUND,
	"ABS":      fastFnABS,
	"CEIL":     fastFnCEIL,
	"FLOOR":    fastFnFLOOR,
	"MIN":      fastFnMIN,
	"MAX":      fastFnMAX,
	"IF":       fastFnIF,
	"COALESCE": fastFnCOALESCE,
	"SUM":      fastFnSUM,
	"AVG":      fastFnAVG,
	"COUNT":    fastFnCOUNT,
	"EMPTY":    fastFnEMPTY,
	"CONCAT":   fastFnCONCAT,
	"LEN":      fastFnLEN,
	"UPPER":    fastFnUPPER,
	"LOWER":    fastFnLOWER,
	"TRIM":     fastFnTRIM,
	"CONTAINS": fastFnCONTAINS,
	"REPLACE":  fastFnREPLACE,
	"LEFT":     fastFnLEFT,
	"RIGHT":    fastFnRIGHT,
	"TODAY":    fastFnTODAY,
	"NOW":      fastFnNOW,
	"DATEDIFF": fastFnDATEDIFF,
	"DATEADD":  fastFnDATEADD,
	"YEAR":     fastFnYEAR,
	"MONTH":    fastFnMONTH,
	"DAY":      fastFnDAY,
}

type fastOp uint8

const (
	fastOpInvalid fastOp = iota
	fastOpNeg
	fastOpPos
	fastOpNot
	fastOpAdd
	fastOpSub
	fastOpMul
	fastOpDiv
	fastOpMod
	fastOpEq
	fastOpNeq
	fastOpLt
	fastOpLte
	fastOpGt
	fastOpGte
	fastOpAnd
	fastOpOr
)

type fastExprNode struct {
	kind  fastNodeKind
	op    fastOp
	fnID  fastFuncID
	lit   any
	ident string
	left  *fastExprNode
	right *fastExprNode
	cond  *fastExprNode
	args  []*fastExprNode
}

func compileFastAST(node ast.Node) *fastExprNode {
	if node == nil {
		return nil
	}
	switch n := node.(type) {
	case *ast.FloatNode:
		return &fastExprNode{kind: fastKindLiteral, lit: n.Value}
	case *ast.IntegerNode:
		return &fastExprNode{kind: fastKindLiteral, lit: n.Value}
	case *ast.StringNode:
		return &fastExprNode{kind: fastKindLiteral, lit: n.Value}
	case *ast.BoolNode:
		return &fastExprNode{kind: fastKindLiteral, lit: n.Value}
	case *ast.NilNode:
		return &fastExprNode{kind: fastKindLiteral, lit: nil}
	case *ast.IdentifierNode:
		switch n.Value {
		case "true":
			return &fastExprNode{kind: fastKindLiteral, lit: true}
		case "false":
			return &fastExprNode{kind: fastKindLiteral, lit: false}
		case "nil":
			return &fastExprNode{kind: fastKindLiteral, lit: nil}
		default:
			return &fastExprNode{kind: fastKindIdent, ident: n.Value}
		}
	case *ast.UnaryNode:
		sub := compileFastAST(n.Node)
		if sub == nil {
			return nil
		}
		var op fastOp
		switch n.Operator {
		case "-":
			op = fastOpNeg
		case "+":
			op = fastOpPos
		case "!", "not":
			op = fastOpNot
		default:
			return nil
		}
		return &fastExprNode{kind: fastKindUnary, op: op, left: sub}
	case *ast.BinaryNode:
		l := compileFastAST(n.Left)
		r := compileFastAST(n.Right)
		if l == nil || r == nil {
			return nil
		}
		var op fastOp
		switch n.Operator {
		case "+":
			op = fastOpAdd
		case "-":
			op = fastOpSub
		case "*":
			op = fastOpMul
		case "/":
			op = fastOpDiv
		case "%":
			op = fastOpMod
		case "==":
			op = fastOpEq
		case "!=":
			op = fastOpNeq
		case "<":
			op = fastOpLt
		case "<=":
			op = fastOpLte
		case ">":
			op = fastOpGt
		case ">=":
			op = fastOpGte
		case "&&", "and":
			op = fastOpAnd
		case "||", "or":
			op = fastOpOr
		default:
			return nil
		}
		return &fastExprNode{kind: fastKindBinary, op: op, left: l, right: r}
	case *ast.ConditionalNode:
		c := compileFastAST(n.Cond)
		e1 := compileFastAST(n.Exp1)
		e2 := compileFastAST(n.Exp2)
		if c == nil || e1 == nil || e2 == nil {
			return nil
		}
		return &fastExprNode{kind: fastKindConditional, cond: c, left: e1, right: e2}
	case *ast.CallNode:
		ident, ok := n.Callee.(*ast.IdentifierNode)
		if !ok {
			return nil
		}
		fnID, ok := fastFuncIDByName[ident.Value]
		if !ok {
			return nil
		}
		args := make([]*fastExprNode, len(n.Arguments))
		for i, a := range n.Arguments {
			compiled := compileFastAST(a)
			if compiled == nil {
				return nil
			}
			args[i] = compiled
		}
		return &fastExprNode{kind: fastKindCall, fnID: fnID, args: args}
	case *ast.BuiltinNode:
		fnID, ok := fastFuncIDByName[n.Name]
		if !ok {
			return nil
		}
		args := make([]*fastExprNode, len(n.Arguments))
		for i, a := range n.Arguments {
			compiled := compileFastAST(a)
			if compiled == nil {
				return nil
			}
			args[i] = compiled
		}
		return &fastExprNode{kind: fastKindCall, fnID: fnID, args: args}
	default:
		return nil
	}
}

func (e *FormulaEngine) evalFastBool(n *fastExprNode, env map[string]any) (bool, bool) {
	switch n.kind {
	case fastKindLiteral:
		b, ok := n.lit.(bool)
		return b, ok
	case fastKindIdent:
		b, ok := env[n.ident].(bool)
		return b, ok
	case fastKindUnary:
		if n.op == fastOpNot {
			v, ok := e.evalFastBool(n.left, env)
			return !v, ok
		}
		return false, false
	case fastKindBinary:
		switch n.op {
		case fastOpAnd:
			lb, ok := e.evalFastBool(n.left, env)
			if !ok {
				return false, false
			}
			if !lb {
				return false, true
			}
			return e.evalFastBool(n.right, env)
		case fastOpOr:
			lb, ok := e.evalFastBool(n.left, env)
			if !ok {
				return false, false
			}
			if lb {
				return true, true
			}
			return e.evalFastBool(n.right, env)
		case fastOpLt, fastOpLte, fastOpGt, fastOpGte:
			if lf, lok := e.evalFastFloat(n.left, env); lok {
				if rf, rok := e.evalFastFloat(n.right, env); rok {
					switch n.op {
					case fastOpLt:
						return lf < rf, true
					case fastOpLte:
						return lf <= rf, true
					case fastOpGt:
						return lf > rf, true
					case fastOpGte:
						return lf >= rf, true
					}
				}
			}
		}
	}
	return false, false
}

// evalFastFloat evaluates pure numeric subexpressions in unboxed float64 registers with zero heap allocations.
func (e *FormulaEngine) evalFastFloat(n *fastExprNode, env map[string]any) (float64, bool) {
	switch n.kind {
	case fastKindLiteral:
		return fastAsFloat(n.lit)
	case fastKindIdent:
		return fastAsFloat(env[n.ident])
	case fastKindUnary:
		v, ok := e.evalFastFloat(n.left, env)
		if !ok {
			return 0, false
		}
		switch n.op {
		case fastOpNeg:
			return -v, true
		case fastOpPos:
			return v, true
		default:
			return 0, false
		}
	case fastKindBinary:
		switch n.op {
		case fastOpAdd, fastOpSub, fastOpMul, fastOpDiv:
			lf, lok := e.evalFastFloat(n.left, env)
			if !lok {
				return 0, false
			}
			rf, rok := e.evalFastFloat(n.right, env)
			if !rok {
				return 0, false
			}
			switch n.op {
			case fastOpAdd:
				return lf + rf, true
			case fastOpSub:
				return lf - rf, true
			case fastOpMul:
				return lf * rf, true
			case fastOpDiv:
				if rf == 0 {
					return 0, false
				}
				return lf / rf, true
			}
		}
		return 0, false
	case fastKindConditional:
		cond, ok := e.evalFastBool(n.cond, env)
		if !ok {
			return 0, false
		}
		if cond {
			return e.evalFastFloat(n.left, env)
		}
		return e.evalFastFloat(n.right, env)
	case fastKindCall:
		switch n.fnID {
		case fastFnROUND:
			if len(n.args) < 1 || len(n.args) > 2 {
				return 0, false
			}
			val, ok := e.evalFastFloat(n.args[0], env)
			if !ok {
				return 0, false
			}
			places := 0
			if len(n.args) == 2 {
				p, pok := e.evalFastFloat(n.args[1], env)
				if !pok {
					return 0, false
				}
				places = int(p)
			}
			return roundFloat(val, places), true
		case fastFnABS:
			if len(n.args) != 1 {
				return 0, false
			}
			val, ok := e.evalFastFloat(n.args[0], env)
			if !ok {
				return 0, false
			}
			return math.Abs(val), true
		case fastFnCEIL:
			if len(n.args) != 1 {
				return 0, false
			}
			val, ok := e.evalFastFloat(n.args[0], env)
			if !ok {
				return 0, false
			}
			return math.Ceil(val), true
		case fastFnFLOOR:
			if len(n.args) != 1 {
				return 0, false
			}
			val, ok := e.evalFastFloat(n.args[0], env)
			if !ok {
				return 0, false
			}
			return math.Floor(val), true
		case fastFnCOALESCE:
			var foundVal float64
			found := false
			for _, a := range n.args {
				if v, ok := e.evalFastFloat(a, env); ok {
					if !found {
						foundVal = v
						found = true
					}
					continue
				}
				// Verify remaining args are side-effect-free nil/empty values; otherwise fall back
				// so eager-eval errors (e.g. COALESCE(10, ROUND("bad"))) match VM behavior exactly.
				if a.kind == fastKindIdent {
					raw := env[a.ident]
					if raw == nil {
						continue
					}
					if s, ok := raw.(string); ok && s == "" {
						continue
					}
					if found {
						continue
					}
					return 0, false
				}
				if a.kind == fastKindLiteral {
					if a.lit == nil {
						continue
					}
					if s, ok := a.lit.(string); ok && s == "" {
						continue
					}
					if found {
						continue
					}
					return 0, false
				}
				return 0, false
			}
			if found {
				return foundVal, true
			}
			return 0, false
		case fastFnIF:
			if len(n.args) != 3 {
				return 0, false
			}
			cond, ok := e.evalFastBool(n.args[0], env)
			if !ok {
				return 0, false
			}
			// Verify both branches are side-effect-free pure floats so eager call error parity holds.
			v1, ok1 := e.evalFastFloat(n.args[1], env)
			v2, ok2 := e.evalFastFloat(n.args[2], env)
			if !ok1 || !ok2 {
				return 0, false
			}
			if cond {
				return v1, true
			}
			return v2, true
		}
	}
	return 0, false
}

func (e *FormulaEngine) evalFastNode(n *fastExprNode, env map[string]any) (any, error) {
	switch n.kind {
	case fastKindLiteral:
		return n.lit, nil
	case fastKindIdent:
		return env[n.ident], nil
	case fastKindUnary:
		if n.op == fastOpNot {
			if b, ok := e.evalFastBool(n, env); ok {
				return b, nil
			}
		}
		v, err := e.evalFastNode(n.left, env)
		if err != nil {
			return nil, err
		}
		switch n.op {
		case fastOpNeg:
			switch x := v.(type) {
			case float64:
				return -x, nil
			case int:
				return -x, nil
			case int64:
				return -x, nil
			default:
				return nil, errFastFallback
			}
		case fastOpPos:
			switch x := v.(type) {
			case float64:
				return x, nil
			case int:
				return x, nil
			case int64:
				return x, nil
			default:
				return nil, errFastFallback
			}
		case fastOpNot:
			if b, ok := v.(bool); ok {
				return !b, nil
			}
			return nil, errFastFallback
		default:
			return nil, errFastFallback
		}
	case fastKindConditional:
		if cond, ok := e.evalFastBool(n.cond, env); ok {
			if cond {
				return e.evalFastNode(n.left, env)
			}
			return e.evalFastNode(n.right, env)
		}
		cv, err := e.evalFastNode(n.cond, env)
		if err != nil {
			return nil, err
		}
		b, ok := cv.(bool)
		if !ok {
			return nil, errFastFallback
		}
		if b {
			return e.evalFastNode(n.left, env)
		}
		return e.evalFastNode(n.right, env)
	case fastKindBinary:
		if n.op == fastOpLt || n.op == fastOpLte || n.op == fastOpGt || n.op == fastOpGte || n.op == fastOpAnd || n.op == fastOpOr {
			if b, ok := e.evalFastBool(n, env); ok {
				return b, nil
			}
		}
		if n.op == fastOpDiv {
			if f, ok := e.evalFastFloat(n, env); ok {
				return f, nil
			}
		}
		// Short-circuit boolean operators first.
		if n.op == fastOpAnd {
			lv, err := e.evalFastNode(n.left, env)
			if err != nil {
				return nil, err
			}
			lb, ok := lv.(bool)
			if !ok {
				return nil, errFastFallback
			}
			if !lb {
				return false, nil
			}
			rv, err := e.evalFastNode(n.right, env)
			if err != nil {
				return nil, err
			}
			rb, ok := rv.(bool)
			if !ok {
				return nil, errFastFallback
			}
			return rb, nil
		}
		if n.op == fastOpOr {
			lv, err := e.evalFastNode(n.left, env)
			if err != nil {
				return nil, err
			}
			lb, ok := lv.(bool)
			if !ok {
				return nil, errFastFallback
			}
			if lb {
				return true, nil
			}
			rv, err := e.evalFastNode(n.right, env)
			if err != nil {
				return nil, err
			}
			rb, ok := rv.(bool)
			if !ok {
				return nil, errFastFallback
			}
			return rb, nil
		}

		lv, err := e.evalFastNode(n.left, env)
		if err != nil {
			return nil, err
		}
		rv, err := e.evalFastNode(n.right, env)
		if err != nil {
			return nil, err
		}
		return evalFastBinary(n.op, lv, rv)
	case fastKindCall:
		// Zero-alloc unboxed numeric fast path for ROUND/ABS/CEIL/FLOOR.
		switch n.fnID {
		case fastFnROUND, fastFnABS, fastFnCEIL, fastFnFLOOR:
			if f, ok := e.evalFastFloat(n, env); ok {
				return f, nil
			}
		case fastFnIF:
			if len(n.args) == 3 {
				if cond, ok := e.evalFastBool(n.args[0], env); ok {
					// Fast-path string/literal branches without evaluating & boxing unnecessary numeric comparisons.
					if v1, err1 := e.evalFastNode(n.args[1], env); err1 == nil {
						if v2, err2 := e.evalFastNode(n.args[2], env); err2 == nil {
							if cond {
								return v1, nil
							}
							return v2, nil
						}
					}
				}
			}
		}
		var argBuf [8]any
		var args []any
		if len(n.args) <= len(argBuf) {
			args = argBuf[:len(n.args)]
		} else {
			args = make([]any, len(n.args))
		}
		for i, a := range n.args {
			v, err := e.evalFastNode(a, env)
			if err != nil {
				return nil, err
			}
			args[i] = v
		}
		return e.evalFastFunc(n.fnID, args)
	default:
		return nil, errFastFallback
	}
}

const maxExactFloatInt64 = 1 << 53

func fastAsFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return x, true
	case int:
		if x > maxExactFloatInt64 || x < -maxExactFloatInt64 {
			return 0, false
		}
		return float64(x), true
	case int64:
		if x > maxExactFloatInt64 || x < -maxExactFloatInt64 {
			return 0, false
		}
		return float64(x), true
	default:
		return 0, false
	}
}

func evalFastBinary(op fastOp, lv, rv any) (any, error) {
	switch op {
	case fastOpAdd:
		if lf, ok := lv.(float64); ok {
			if rf, ok := fastAsFloat(rv); ok {
				return lf + rf, nil
			}
		} else if li, ok := lv.(int); ok {
			switch r := rv.(type) {
			case int:
				return li + r, nil
			case float64:
				return float64(li) + r, nil
			}
		} else if ls, ok := lv.(string); ok {
			if rs, ok := rv.(string); ok {
				return ls + rs, nil
			}
		} else if li, ok := lv.(int64); ok {
			switch r := rv.(type) {
			case int64:
				return li + r, nil
			case float64:
				return float64(li) + r, nil
			}
		}
		return nil, errFastFallback
	case fastOpSub:
		if lf, ok := lv.(float64); ok {
			if rf, ok := fastAsFloat(rv); ok {
				return lf - rf, nil
			}
		} else if li, ok := lv.(int); ok {
			switch r := rv.(type) {
			case int:
				return li - r, nil
			case float64:
				return float64(li) - r, nil
			}
		} else if li, ok := lv.(int64); ok {
			switch r := rv.(type) {
			case int64:
				return li - r, nil
			case float64:
				return float64(li) - r, nil
			}
		}
		return nil, errFastFallback
	case fastOpMul:
		if lf, ok := lv.(float64); ok {
			if rf, ok := fastAsFloat(rv); ok {
				return lf * rf, nil
			}
		} else if li, ok := lv.(int); ok {
			switch r := rv.(type) {
			case int:
				return li * r, nil
			case float64:
				return float64(li) * r, nil
			}
		} else if li, ok := lv.(int64); ok {
			switch r := rv.(type) {
			case int64:
				return li * r, nil
			case float64:
				return float64(li) * r, nil
			}
		}
		return nil, errFastFallback
	case fastOpDiv:
		lf, lok := fastAsFloat(lv)
		rf, rok := fastAsFloat(rv)
		if lok && rok && rf != 0 {
			return lf / rf, nil
		}
		return nil, errFastFallback
	case fastOpMod:
		if li, ok := lv.(int); ok {
			if ri, ok := rv.(int); ok && ri != 0 {
				return li % ri, nil
			}
		}
		return nil, errFastFallback
	case fastOpEq:
		switch l := lv.(type) {
		case float64:
			if r, ok := rv.(float64); ok {
				return l == r, nil
			}
		case int:
			if r, ok := rv.(int); ok {
				return l == r, nil
			}
		case int64:
			if r, ok := rv.(int64); ok {
				return l == r, nil
			}
		case string:
			if r, ok := rv.(string); ok {
				return l == r, nil
			}
		case bool:
			if r, ok := rv.(bool); ok {
				return l == r, nil
			}
		case nil:
			if rv == nil {
				return true, nil
			}
		}
		return nil, errFastFallback
	case fastOpNeq:
		switch l := lv.(type) {
		case float64:
			if r, ok := rv.(float64); ok {
				return l != r, nil
			}
		case int:
			if r, ok := rv.(int); ok {
				return l != r, nil
			}
		case int64:
			if r, ok := rv.(int64); ok {
				return l != r, nil
			}
		case string:
			if r, ok := rv.(string); ok {
				return l != r, nil
			}
		case bool:
			if r, ok := rv.(bool); ok {
				return l != r, nil
			}
		case nil:
			if rv == nil {
				return false, nil
			}
		}
		return nil, errFastFallback
	case fastOpLt, fastOpLte, fastOpGt, fastOpGte:
		if li, lok := lv.(int); lok {
			if ri, rok := rv.(int); rok {
				switch op {
				case fastOpLt:
					return li < ri, nil
				case fastOpLte:
					return li <= ri, nil
				case fastOpGt:
					return li > ri, nil
				case fastOpGte:
					return li >= ri, nil
				}
			}
		}
		if li, lok := lv.(int64); lok {
			if ri, rok := rv.(int64); rok {
				switch op {
				case fastOpLt:
					return li < ri, nil
				case fastOpLte:
					return li <= ri, nil
				case fastOpGt:
					return li > ri, nil
				case fastOpGte:
					return li >= ri, nil
				}
			}
		}
		if lf, lok := fastAsFloat(lv); lok {
			if rf, rok := fastAsFloat(rv); rok {
				switch op {
				case fastOpLt:
					return lf < rf, nil
				case fastOpLte:
					return lf <= rf, nil
				case fastOpGt:
					return lf > rf, nil
				case fastOpGte:
					return lf >= rf, nil
				}
			}
		}
		if ls, lok := lv.(string); lok {
			if rs, rok := rv.(string); rok {
				switch op {
				case fastOpLt:
					return ls < rs, nil
				case fastOpLte:
					return ls <= rs, nil
				case fastOpGt:
					return ls > rs, nil
				case fastOpGte:
					return ls >= rs, nil
				}
			}
		}
		return nil, errFastFallback
	default:
		return nil, errFastFallback
	}
}

// accumulateNumericArgs aggregates numeric values in a single pass with zero slice allocations.
func accumulateNumericArgs(params []any, sum *float64, count *int, minVal *float64, maxVal *float64) {
	for _, p := range params {
		if p == nil {
			continue
		}
		switch v := p.(type) {
		case []any:
			accumulateNumericArgs(v, sum, count, minVal, maxVal)
		case []float64:
			for _, n := range v {
				if *count == 0 {
					*minVal = n
					*maxVal = n
				} else {
					if n < *minVal {
						*minVal = n
					}
					if n > *maxVal {
						*maxVal = n
					}
				}
				*sum += n
				*count++
			}
		case []int:
			for _, x := range v {
				n := float64(x)
				if *count == 0 {
					*minVal = n
					*maxVal = n
				} else {
					if n < *minVal {
						*minVal = n
					}
					if n > *maxVal {
						*maxVal = n
					}
				}
				*sum += n
				*count++
			}
		default:
			if n, ok := toFloat64(v); ok {
				if *count == 0 {
					*minVal = n
					*maxVal = n
				} else {
					if n < *minVal {
						*minVal = n
					}
					if n > *maxVal {
						*maxVal = n
					}
				}
				*sum += n
				*count++
			}
		}
	}
}

func roundFloat(val float64, places int) float64 {
	if places <= 0 {
		return math.Round(val)
	}
	var pow float64
	if places < len(pow10Table) {
		pow = pow10Table[places]
	} else {
		pow = math.Pow(10, float64(places))
	}
	return math.Round(val*pow) / pow
}

func leftRunes(s string, count int) string {
	if count <= 0 || s == "" {
		return ""
	}
	if count >= len(s) {
		return s
	}
	// Fast scan while bytes are ASCII.
	i := 0
	n := 0
	for i < len(s) && n < count {
		if s[i] < utf8.RuneSelf {
			i++
		} else {
			_, sz := utf8.DecodeRuneInString(s[i:])
			i += sz
		}
		n++
	}
	return s[:i]
}

func rightRunes(s string, count int) string {
	if count <= 0 || s == "" {
		return ""
	}
	if count >= len(s) {
		return s
	}
	// Scan backward by UTF-8 runes without allocating []rune.
	i := len(s)
	n := 0
	for i > 0 && n < count {
		if s[i-1] < utf8.RuneSelf {
			i--
		} else {
			_, sz := utf8.DecodeLastRuneInString(s[:i])
			i -= sz
		}
		n++
	}
	return s[i:]
}

func (e *FormulaEngine) evalFastFunc(fnID fastFuncID, params []any) (any, error) {
	switch fnID {
	case fastFnFX:
		if len(params) < 3 || len(params) > 4 {
			return nil, fmt.Errorf("FX expects 3 or 4 arguments (amount, from, to[, lockDate])")
		}
		if params[0] == nil {
			return 0.0, nil
		}
		amt, ok := toFloat64(params[0])
		if !ok {
			return nil, fmt.Errorf("FX amount must be numeric, got %T", params[0])
		}
		from := toStringVal(params[1])
		to := toStringVal(params[2])
		lockDate := ""
		if len(params) == 4 && params[3] != nil {
			lockDate = toStringVal(params[3])
		}
		rate, err := e.fx.Rate(from, to, lockDate)
		if err != nil {
			return nil, err
		}
		return amt * rate, nil
	case fastFnROUND:
		if len(params) < 1 || len(params) > 2 {
			return nil, fmt.Errorf("ROUND expects 1 or 2 arguments")
		}
		if params[0] == nil {
			return 0.0, nil
		}
		val, ok := toFloat64(params[0])
		if !ok {
			return nil, fmt.Errorf("ROUND value must be numeric")
		}
		places := 0
		if len(params) == 2 && params[1] != nil {
			p, ok := toFloat64(params[1])
			if !ok {
				return nil, fmt.Errorf("ROUND places must be numeric")
			}
			places = int(p)
		}
		return roundFloat(val, places), nil
	case fastFnABS:
		if len(params) != 1 {
			return nil, fmt.Errorf("ABS expects 1 argument")
		}
		if params[0] == nil {
			return 0.0, nil
		}
		val, ok := toFloat64(params[0])
		if !ok {
			return nil, fmt.Errorf("ABS value must be numeric")
		}
		return math.Abs(val), nil
	case fastFnCEIL:
		if len(params) != 1 {
			return nil, fmt.Errorf("CEIL expects 1 argument")
		}
		if params[0] == nil {
			return 0.0, nil
		}
		val, ok := toFloat64(params[0])
		if !ok {
			return nil, fmt.Errorf("CEIL value must be numeric")
		}
		return math.Ceil(val), nil
	case fastFnFLOOR:
		if len(params) != 1 {
			return nil, fmt.Errorf("FLOOR expects 1 argument")
		}
		if params[0] == nil {
			return 0.0, nil
		}
		val, ok := toFloat64(params[0])
		if !ok {
			return nil, fmt.Errorf("FLOOR value must be numeric")
		}
		return math.Floor(val), nil
	case fastFnMIN:
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(params, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return 0.0, nil
		}
		return minVal, nil
	case fastFnMAX:
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(params, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return 0.0, nil
		}
		return maxVal, nil
	case fastFnSUM:
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(params, &sum, &cnt, &minVal, &maxVal)
		return sum, nil
	case fastFnAVG:
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(params, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return 0.0, nil
		}
		return sum / float64(cnt), nil
	case fastFnIF:
		if len(params) != 3 {
			return nil, fmt.Errorf("IF expects 3 arguments (cond, thenVal, elseVal)")
		}
		if isTruthy(params[0]) {
			return params[1], nil
		}
		return params[2], nil
	case fastFnCOALESCE:
		for _, p := range params {
			if p == nil {
				continue
			}
			if s, ok := p.(string); ok && s == "" {
				continue
			}
			return p, nil
		}
		return nil, nil
	case fastFnCOUNT:
		var count int
		for _, p := range params {
			if p == nil {
				continue
			}
			switch v := p.(type) {
			case []any:
				for _, elem := range v {
					if !isCellValueEmpty(elem) {
						count++
					}
				}
			case []string:
				for _, elem := range v {
					if strings.TrimSpace(elem) != "" {
						count++
					}
				}
			default:
				if !isCellValueEmpty(v) {
					count++
				}
			}
		}
		return count, nil
	case fastFnEMPTY:
		if len(params) != 1 {
			return nil, fmt.Errorf("EMPTY expects 1 argument")
		}
		return isCellValueEmpty(params[0]), nil
	case fastFnCONCAT:
		var sb strings.Builder
		for _, p := range params {
			if p == nil {
				continue
			}
			sb.WriteString(toStringVal(p))
		}
		return sb.String(), nil
	case fastFnLEN:
		if len(params) != 1 {
			return nil, fmt.Errorf("LEN expects 1 argument")
		}
		if params[0] == nil {
			return 0, nil
		}
		switch v := params[0].(type) {
		case string:
			return utf8.RuneCountInString(v), nil
		case []any:
			return len(v), nil
		case []string:
			return len(v), nil
		default:
			return utf8.RuneCountInString(toStringVal(v)), nil
		}
	case fastFnUPPER:
		if len(params) != 1 {
			return nil, fmt.Errorf("UPPER expects 1 argument")
		}
		return strings.ToUpper(toStringVal(params[0])), nil
	case fastFnLOWER:
		if len(params) != 1 {
			return nil, fmt.Errorf("LOWER expects 1 argument")
		}
		return strings.ToLower(toStringVal(params[0])), nil
	case fastFnTRIM:
		if len(params) != 1 {
			return nil, fmt.Errorf("TRIM expects 1 argument")
		}
		return strings.TrimSpace(toStringVal(params[0])), nil
	case fastFnCONTAINS:
		if len(params) != 2 {
			return nil, fmt.Errorf("CONTAINS expects 2 arguments (haystack, needle)")
		}
		needle := strings.ToLower(strings.TrimSpace(toStringVal(params[1])))
		if needle == "" {
			return true, nil
		}
		switch h := params[0].(type) {
		case nil:
			return false, nil
		case []any:
			for _, elem := range h {
				if strings.Contains(strings.ToLower(toStringVal(elem)), needle) {
					return true, nil
				}
			}
			return false, nil
		case []string:
			for _, elem := range h {
				if strings.Contains(strings.ToLower(elem), needle) {
					return true, nil
				}
			}
			return false, nil
		default:
			return strings.Contains(strings.ToLower(toStringVal(h)), needle), nil
		}
	case fastFnREPLACE:
		if len(params) != 3 {
			return nil, fmt.Errorf("REPLACE expects 3 arguments (str, old, new)")
		}
		return strings.ReplaceAll(toStringVal(params[0]), toStringVal(params[1]), toStringVal(params[2])), nil
	case fastFnLEFT:
		if len(params) != 2 {
			return nil, fmt.Errorf("LEFT expects 2 arguments (str, n)")
		}
		n, ok := toFloat64(params[1])
		if !ok {
			return nil, fmt.Errorf("LEFT count must be numeric")
		}
		return leftRunes(toStringVal(params[0]), int(n)), nil
	case fastFnRIGHT:
		if len(params) != 2 {
			return nil, fmt.Errorf("RIGHT expects 2 arguments (str, n)")
		}
		n, ok := toFloat64(params[1])
		if !ok {
			return nil, fmt.Errorf("RIGHT count must be numeric")
		}
		return rightRunes(toStringVal(params[0]), int(n)), nil
	case fastFnTODAY:
		if len(params) != 0 {
			return nil, fmt.Errorf("TODAY expects 0 arguments")
		}
		return time.Now().UTC().Format("2006-01-02"), nil
	case fastFnNOW:
		if len(params) != 0 {
			return nil, fmt.Errorf("NOW expects 0 arguments")
		}
		return time.Now().UTC().Format(time.RFC3339), nil
	case fastFnDATEDIFF:
		if len(params) < 2 || len(params) > 3 {
			return nil, fmt.Errorf("DATEDIFF expects 2 or 3 arguments (start, end[, unit])")
		}
		if params[0] == nil || params[1] == nil {
			return nil, nil
		}
		t1, ok1 := parseFormulaTime(params[0])
		t2, ok2 := parseFormulaTime(params[1])
		if !ok1 || !ok2 {
			return nil, fmt.Errorf("DATEDIFF requires valid ISO date strings")
		}
		unit := "days"
		if len(params) == 3 && params[2] != nil {
			unit = strings.ToLower(strings.TrimSpace(toStringVal(params[2])))
		}
		diff := t2.Sub(t1)
		switch unit {
		case "hours", "hour", "h":
			return math.Round(diff.Hours()*100) / 100, nil
		case "months", "month", "m":
			return float64((t2.Year()-t1.Year())*12 + int(t2.Month()-t1.Month())), nil
		case "years", "year", "y":
			return float64(t2.Year() - t1.Year()), nil
		default:
			return math.Round((diff.Hours()/24.0)*100) / 100, nil
		}
	case fastFnDATEADD:
		if len(params) < 2 || len(params) > 3 {
			return nil, fmt.Errorf("DATEADD expects 2 or 3 arguments (date, amount[, unit])")
		}
		if params[0] == nil {
			return nil, nil
		}
		t, ok := parseFormulaTime(params[0])
		if !ok {
			return nil, fmt.Errorf("DATEADD requires a valid ISO date string")
		}
		amt, ok := toFloat64(params[1])
		if !ok {
			return nil, fmt.Errorf("DATEADD amount must be numeric")
		}
		unit := "days"
		if len(params) == 3 && params[2] != nil {
			unit = strings.ToLower(strings.TrimSpace(toStringVal(params[2])))
		}
		var out time.Time
		switch unit {
		case "months", "month", "m":
			out = t.AddDate(0, int(amt), 0)
		case "years", "year", "y":
			out = t.AddDate(int(amt), 0, 0)
		case "hours", "hour", "h":
			out = t.Add(time.Duration(amt) * time.Hour)
		default:
			out = t.AddDate(0, 0, int(amt))
		}
		if len(strings.TrimSpace(toStringVal(params[0]))) <= 10 && unit != "hours" && unit != "hour" && unit != "h" {
			return out.UTC().Format("2006-01-02"), nil
		}
		return out.UTC().Format(time.RFC3339), nil
	case fastFnYEAR:
		if len(params) != 1 {
			return nil, fmt.Errorf("YEAR expects 1 argument")
		}
		if params[0] == nil {
			return nil, nil
		}
		t, ok := parseFormulaTime(params[0])
		if !ok {
			return nil, fmt.Errorf("YEAR requires a valid ISO date string")
		}
		return t.Year(), nil
	case fastFnMONTH:
		if len(params) != 1 {
			return nil, fmt.Errorf("MONTH expects 1 argument")
		}
		if params[0] == nil {
			return nil, nil
		}
		t, ok := parseFormulaTime(params[0])
		if !ok {
			return nil, fmt.Errorf("MONTH requires a valid ISO date string")
		}
		return int(t.Month()), nil
	case fastFnDAY:
		if len(params) != 1 {
			return nil, fmt.Errorf("DAY expects 1 argument")
		}
		if params[0] == nil {
			return nil, nil
		}
		t, ok := parseFormulaTime(params[0])
		if !ok {
			return nil, fmt.Errorf("DAY requires a valid ISO date string")
		}
		return t.Day(), nil
	default:
		return nil, errFastFallback
	}
}
