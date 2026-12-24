package tables

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"
)

const (
	// DefaultFormulaCacheSize bounds the in-memory (table_id, schema_version) compiled program cache.
	DefaultFormulaCacheSize = 256
	recalcUpdateChunkSize   = 1000
)

type formulaCacheKey struct {
	tableID       string
	schemaVersion string
}

type compiledSchemaEntry struct {
	sortedComputed []Field
	programs       map[string]*vm.Program
	lastUsed       atomic.Int64
}

// FormulaEngine compiles and evaluates table formulas inside a strict expr-lang/expr sandbox,
// caching compiled *vm.Program sets by (table_id, schema_version) with bounded LRU eviction
// and caching compiled expressions + fast-path ASTs in a bounded sharded LRU cache.
type FormulaEngine struct {
	fx        FXRateProvider
	cacheMu   sync.RWMutex
	cache     map[formulaCacheKey]*compiledSchemaEntry
	cacheMax  int
	cacheSeq  atomic.Int64
	cacheHits atomic.Int64
	cacheMiss atomic.Int64

	exprShards   [exprCacheShardCount]exprCacheShard
	exprCacheMax atomic.Int64
	exprCacheSeq atomic.Int64
	exprHits     atomic.Int64
	exprMiss     atomic.Int64

	compileOptsOnce sync.Once
	compileOpts     []expr.Option
}

// NewFormulaEngine constructs a sandboxed FormulaEngine. When fx is nil, DefaultFXProvider() is used.
func NewFormulaEngine(fx FXRateProvider) *FormulaEngine {
	if fx == nil {
		fx = DefaultFXProvider()
	}
	eng := &FormulaEngine{
		fx:       fx,
		cache:    make(map[formulaCacheKey]*compiledSchemaEntry),
		cacheMax: DefaultFormulaCacheSize,
	}
	eng.initExprCacheLocked(DefaultExprCacheSize)
	return eng
}

// SetCacheSize configures the maximum number of (table_id, schema_version) entries retained in memory.
func (e *FormulaEngine) SetCacheSize(maxEntries int) {
	if maxEntries <= 0 {
		maxEntries = DefaultFormulaCacheSize
	}
	e.cacheMu.Lock()
	defer e.cacheMu.Unlock()
	e.cacheMax = maxEntries
	for len(e.cache) > e.cacheMax {
		e.evictOldestLocked()
	}
}

// InvalidateTable purges all cached compiled formula programs for tableID.
func (e *FormulaEngine) InvalidateTable(tableID string) {
	if tableID == "" {
		return
	}
	e.cacheMu.Lock()
	defer e.cacheMu.Unlock()
	for k := range e.cache {
		if k.tableID == tableID {
			delete(e.cache, k)
		}
	}
}

// CacheLen returns the current number of cached (table_id, schema_version) program sets.
func (e *FormulaEngine) CacheLen() int {
	e.cacheMu.RLock()
	defer e.cacheMu.RUnlock()
	return len(e.cache)
}

// CacheStats returns cumulative (hits, misses) for compiled schema lookups.
func (e *FormulaEngine) CacheStats() (hits, misses int64) {
	return e.cacheHits.Load(), e.cacheMiss.Load()
}

func (e *FormulaEngine) evictOldestLocked() {
	var oldestKey formulaCacheKey
	var oldestSeq int64
	first := true
	for k, entry := range e.cache {
		seq := entry.lastUsed.Load()
		if first || seq < oldestSeq {
			oldestKey = k
			oldestSeq = seq
			first = false
		}
	}
	if !first {
		delete(e.cache, oldestKey)
	}
}

// ComputeSchemaVersion derives a deterministic version fingerprint from the table's field
// definitions so any formula, field rename, or lookup/rollup change immediately invalidates cache.
func ComputeSchemaVersion(fields []Field) string {
	h := sha256.New()
	var sum [sha256.Size]byte
	for _, f := range fields {
		_, _ = io.WriteString(h, f.FieldKey)
		_, _ = io.WriteString(h, "|")
		_, _ = io.WriteString(h, f.Name)
		_, _ = io.WriteString(h, "|")
		_, _ = io.WriteString(h, f.Type)
		_, _ = io.WriteString(h, "|")
		_, _ = io.WriteString(h, GetFormulaExpression(f))
		_, _ = io.WriteString(h, "|")
		if f.Options != nil {
			for _, k := range schemaVersionOptionKeys {
				if v, ok := f.Options[k].(string); ok && v != "" {
					_, _ = io.WriteString(h, k)
					_, _ = io.WriteString(h, "=")
					_, _ = io.WriteString(h, v)
					_, _ = io.WriteString(h, ";")
				}
			}
		}
		_, _ = io.WriteString(h, "\n")
	}
	return hex.EncodeToString(h.Sum(sum[:0])[:12])
}

var schemaVersionOptionKeys = [...]string{"link_field_key", "source_field_key", "target_field_key", "aggregation"}

// ValidateAndSortComputedFieldsCached looks up or compiles and caches topologically sorted
// computed fields and *vm.Program instances keyed by (tableID, schemaVersion).
func (e *FormulaEngine) ValidateAndSortComputedFieldsCached(
	tableID string,
	schemaVersion string,
	fields []Field,
) ([]Field, map[string]*vm.Program, error) {
	if tableID == "" {
		return e.ValidateAndSortComputedFields(fields)
	}
	if schemaVersion == "" {
		schemaVersion = ComputeSchemaVersion(fields)
	}
	key := formulaCacheKey{tableID: tableID, schemaVersion: schemaVersion}

	e.cacheMu.RLock()
	if entry, ok := e.cache[key]; ok {
		entry.lastUsed.Store(e.cacheSeq.Add(1))
		sortedCopy := append([]Field(nil), entry.sortedComputed...)
		progsCopy := make(map[string]*vm.Program, len(entry.programs))
		for k, v := range entry.programs {
			progsCopy[k] = v
		}
		e.cacheMu.RUnlock()
		e.cacheHits.Add(1)
		return sortedCopy, progsCopy, nil
	}
	e.cacheMu.RUnlock()

	e.cacheMiss.Add(1)
	sorted, programs, err := e.ValidateAndSortComputedFields(fields)
	if err != nil {
		return nil, nil, err
	}

	e.cacheMu.Lock()
	if e.cache == nil {
		e.cache = make(map[formulaCacheKey]*compiledSchemaEntry)
	}
	if e.cacheMax <= 0 {
		e.cacheMax = DefaultFormulaCacheSize
	}
	if existing, ok := e.cache[key]; ok {
		existing.lastUsed.Store(e.cacheSeq.Add(1))
	} else {
		for len(e.cache) >= e.cacheMax {
			e.evictOldestLocked()
		}
		storedSorted := append([]Field(nil), sorted...)
		storedProgs := make(map[string]*vm.Program, len(programs))
		for k, v := range programs {
			storedProgs[k] = v
		}
		entry := &compiledSchemaEntry{
			sortedComputed: storedSorted,
			programs:       storedProgs,
		}
		entry.lastUsed.Store(e.cacheSeq.Add(1))
		e.cache[key] = entry
	}
	e.cacheMu.Unlock()

	return sorted, programs, nil
}

// FXProvider returns the underlying FXRateProvider.
func (e *FormulaEngine) FXProvider() FXRateProvider {
	return e.fx
}

// GetFormulaExpression extracts the expression string from a formula field's options.
func GetFormulaExpression(f Field) string {
	if f.Options == nil {
		return ""
	}
	for _, k := range []string{"expression", "formula"} {
		if raw, ok := f.Options[k]; ok {
			if s, ok := raw.(string); ok {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

var allowedFormulaFunctions = map[string]struct{}{
	"FX":       {},
	"ROUND":    {},
	"ABS":      {},
	"CEIL":     {},
	"FLOOR":    {},
	"MIN":      {},
	"MAX":      {},
	"IF":       {},
	"COALESCE": {},
	"SUM":      {},
	"AVG":      {},
	"COUNT":    {},
	"EMPTY":    {},
	"CONCAT":   {},
	"LEN":      {},
	"UPPER":    {},
	"LOWER":    {},
	"TRIM":     {},
	"CONTAINS": {},
	"REPLACE":  {},
	"LEFT":     {},
	"RIGHT":    {},
	"TODAY":    {},
	"NOW":      {},
	"DATEDIFF": {},
	"DATEADD":  {},
	"YEAR":     {},
	"MONTH":    {},
	"DAY":      {},
}

// FormulaFunctionsCatalog returns metadata for all whitelisted formula sandbox functions.
func FormulaFunctionsCatalog() []FormulaFunctionInfo {
	return []FormulaFunctionInfo{
		{Name: "FX", Signature: "FX(amount, from, to[, lockDate])", Description: "Convert currency using spot or lock-date FX rate", Category: "finance"},
		{Name: "ROUND", Signature: "ROUND(num[, places])", Description: "Round number to decimal places", Category: "math"},
		{Name: "ABS", Signature: "ABS(num)", Description: "Absolute value", Category: "math"},
		{Name: "CEIL", Signature: "CEIL(num)", Description: "Round up to nearest integer", Category: "math"},
		{Name: "FLOOR", Signature: "FLOOR(num)", Description: "Round down to nearest integer", Category: "math"},
		{Name: "MIN", Signature: "MIN(a, b, ...)", Description: "Minimum numeric value", Category: "math"},
		{Name: "MAX", Signature: "MAX(a, b, ...)", Description: "Maximum numeric value", Category: "math"},
		{Name: "SUM", Signature: "SUM(a, b, ...)", Description: "Sum of numbers or numeric array", Category: "math"},
		{Name: "AVG", Signature: "AVG(a, b, ...)", Description: "Average of numbers or numeric array", Category: "math"},
		{Name: "COUNT", Signature: "COUNT(a, ...)", Description: "Count of non-empty values or array items", Category: "logic"},
		{Name: "IF", Signature: "IF(cond, thenVal, elseVal)", Description: "Conditional branch", Category: "logic"},
		{Name: "COALESCE", Signature: "COALESCE(a, b, ...)", Description: "First non-empty value", Category: "logic"},
		{Name: "EMPTY", Signature: "EMPTY(val)", Description: "True if value is nil, empty string, or empty array", Category: "logic"},
		{Name: "CONCAT", Signature: "CONCAT(a, b, ...)", Description: "Concatenate values into a string", Category: "text"},
		{Name: "LEN", Signature: "LEN(val)", Description: "Character length of string or element count of array", Category: "text"},
		{Name: "UPPER", Signature: "UPPER(str)", Description: "Convert string to uppercase", Category: "text"},
		{Name: "LOWER", Signature: "LOWER(str)", Description: "Convert string to lowercase", Category: "text"},
		{Name: "TRIM", Signature: "TRIM(str)", Description: "Trim surrounding whitespace", Category: "text"},
		{Name: "CONTAINS", Signature: "CONTAINS(haystack, needle)", Description: "Case-insensitive substring or array membership check", Category: "text"},
		{Name: "REPLACE", Signature: "REPLACE(str, old, new)", Description: "Replace all occurrences of old with new", Category: "text"},
		{Name: "LEFT", Signature: "LEFT(str, n)", Description: "First n characters of string", Category: "text"},
		{Name: "RIGHT", Signature: "RIGHT(str, n)", Description: "Last n characters of string", Category: "text"},
		{Name: "TODAY", Signature: "TODAY()", Description: "Current UTC date (YYYY-MM-DD)", Category: "date"},
		{Name: "NOW", Signature: "NOW()", Description: "Current UTC timestamp (RFC3339)", Category: "date"},
		{Name: "DATEDIFF", Signature: "DATEDIFF(start, end[, unit])", Description: "Date difference (days/hours/months/years)", Category: "date"},
		{Name: "DATEADD", Signature: "DATEADD(date, amount[, unit])", Description: "Add days/months/years to a date", Category: "date"},
		{Name: "YEAR", Signature: "YEAR(date)", Description: "Extract 4-digit year", Category: "date"},
		{Name: "MONTH", Signature: "MONTH(date)", Description: "Extract month (1-12)", Category: "date"},
		{Name: "DAY", Signature: "DAY(date)", Description: "Extract day of month (1-31)", Category: "date"},
	}
}

// astNodeCounter counts AST nodes and enforces strict formula sandbox rules:
// no predicates/loops, no default builtins, and only whitelisted business functions may be called.
type astNodeCounter struct {
	count     int
	forbidden string
}

func (v *astNodeCounter) Visit(node *ast.Node) {
	if node == nil || *node == nil || v.forbidden != "" {
		return
	}
	v.count++
	switch n := (*node).(type) {
	case *ast.PredicateNode:
		v.forbidden = "predicate loop"
	case *ast.BuiltinNode:
		if _, ok := allowedFormulaFunctions[n.Name]; !ok {
			v.forbidden = fmt.Sprintf("builtin %q", n.Name)
		}
	case *ast.CallNode:
		ident, ok := n.Callee.(*ast.IdentifierNode)
		if !ok {
			v.forbidden = "dynamic or method call"
			return
		}
		if _, allowed := allowedFormulaFunctions[ident.Value]; !allowed {
			v.forbidden = fmt.Sprintf("function %q", ident.Value)
		}
	}
}

// astIdentCollector collects referenced identifier names from a parsed formula AST.
type astIdentCollector struct {
	idents map[string]struct{}
}

func (c *astIdentCollector) Visit(node *ast.Node) {
	if node == nil || *node == nil {
		return
	}
	switch n := (*node).(type) {
	case *ast.IdentifierNode:
		if n.Value != "" {
			c.idents[n.Value] = struct{}{}
		}
	}
}

var formulaBuiltinNames = map[string]struct{}{
	"FX":       {},
	"ROUND":    {},
	"ABS":      {},
	"CEIL":     {},
	"FLOOR":    {},
	"MIN":      {},
	"MAX":      {},
	"IF":       {},
	"COALESCE": {},
	"SUM":      {},
	"AVG":      {},
	"COUNT":    {},
	"EMPTY":    {},
	"CONCAT":   {},
	"LEN":      {},
	"UPPER":    {},
	"LOWER":    {},
	"TRIM":     {},
	"CONTAINS": {},
	"REPLACE":  {},
	"LEFT":     {},
	"RIGHT":    {},
	"TODAY":    {},
	"NOW":      {},
	"DATEDIFF": {},
	"DATEADD":  {},
	"YEAR":     {},
	"MONTH":    {},
	"DAY":      {},
	"true":     {},
	"false":    {},
	"nil":      {},
}

// InspectExpression parses an expression, enforces sandbox rules, and returns AST node count and referenced identifiers.
func InspectExpression(expression string) (int, []string, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return 0, []string{}, fmt.Errorf("%w: empty expression", ErrFormulaInvalid)
	}
	tree, err := parser.Parse(trimmed)
	if err != nil {
		return 0, nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}
	counter := &astNodeCounter{}
	ast.Walk(&tree.Node, counter)
	if counter.forbidden != "" {
		return counter.count, nil, fmt.Errorf("%w: %s is forbidden in formula sandbox", ErrFormulaInvalid, counter.forbidden)
	}
	if counter.count > MaxFormulaASTNodes {
		return counter.count, nil, fmt.Errorf("%w: %d nodes > max %d", ErrFormulaTooComplex, counter.count, MaxFormulaASTNodes)
	}

	collector := &astIdentCollector{idents: make(map[string]struct{})}
	ast.Walk(&tree.Node, collector)
	out := make([]string, 0, len(collector.idents))
	for ident := range collector.idents {
		if _, isBuiltin := formulaBuiltinNames[ident]; isBuiltin {
			continue
		}
		out = append(out, ident)
	}
	sort.Strings(out)
	return counter.count, out, nil
}

// ExtractExpressionIdentifiers parses an expression and returns all non-builtin identifier names.
func ExtractExpressionIdentifiers(expression string) ([]string, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return []string{}, nil
	}
	_, idents, err := InspectExpression(trimmed)
	return idents, err
}

func (e *FormulaEngine) getCompileOptions() []expr.Option {
	e.compileOptsOnce.Do(func() {
		fnOpts := e.functionOptions()
		opts := make([]expr.Option, 0, 3+len(fnOpts))
		opts = append(opts,
			expr.DisableAllBuiltins(),
			expr.MaxNodes(MaxFormulaASTNodes),
			expr.AllowUndefinedVariables(),
		)
		opts = append(opts, fnOpts...)
		e.compileOpts = opts
	})
	return e.compileOpts
}

func (e *FormulaEngine) compileWithMeta(expression string) (*compiledExprEntry, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty expression", ErrFormulaInvalid)
	}

	if cached := e.lookupExprEntry(trimmed); cached != nil {
		return cached, nil
	}
	e.exprMiss.Add(1)

	// Pre-parse to enforce strict AST node cap and disallow predicate/loop nodes.
	tree, err := parser.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}
	counter := &astNodeCounter{}
	ast.Walk(&tree.Node, counter)
	if counter.forbidden != "" {
		return nil, fmt.Errorf("%w: %s is forbidden in formula sandbox", ErrFormulaInvalid, counter.forbidden)
	}
	if counter.count > MaxFormulaASTNodes {
		return nil, fmt.Errorf("%w: %d nodes > max %d", ErrFormulaTooComplex, counter.count, MaxFormulaASTNodes)
	}

	collector := &astIdentCollector{idents: make(map[string]struct{})}
	ast.Walk(&tree.Node, collector)
	idents := make([]string, 0, len(collector.idents))
	for ident := range collector.idents {
		if _, isBuiltin := formulaBuiltinNames[ident]; isBuiltin {
			continue
		}
		idents = append(idents, ident)
	}
	sort.Strings(idents)

	prog, err := expr.Compile(trimmed, e.getCompileOptions()...)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "exceeds maximum allowed nodes") {
			return nil, fmt.Errorf("%w: %v", ErrFormulaTooComplex, err)
		}
		return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}

	entry := &compiledExprEntry{
		expr:     trimmed,
		prog:     prog,
		fast:     compileFastAST(tree.Node),
		idents:   idents,
		astNodes: counter.count,
	}
	return e.storeExprEntry(entry), nil
}

// Compile compiles a formula expression with all default builtins disabled, AST node cap <= 200,
// and only the whitelisted business functions registered.
func (e *FormulaEngine) Compile(expression string) (*vm.Program, error) {
	entry, err := e.compileWithMeta(expression)
	if err != nil {
		return nil, err
	}
	return entry.prog, nil
}

// Eval compiles (with bounded sharded caching) and runs a single formula expression against env.
func (e *FormulaEngine) Eval(expression string, env map[string]any) (any, error) {
	entry, err := e.compileWithMeta(expression)
	if err != nil {
		return nil, err
	}
	if env == nil {
		env = emptyFormulaEnv
	}
	if entry.fast != nil {
		res, fErr := e.evalFastNode(entry.fast, env)
		if fErr == nil {
			return normalizeFormulaResult(res), nil
		}
		if !errors.Is(fErr, errFastFallback) {
			return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, fErr)
		}
	}
	return e.runVMProgram(entry.prog, env)
}

var emptyFormulaEnv = map[string]any{}

// RunProgram executes a compiled formula program with a bounded VM memory budget.
func (e *FormulaEngine) RunProgram(prog *vm.Program, env map[string]any) (any, error) {
	if env == nil {
		env = emptyFormulaEnv
	}
	if prog != nil {
		if src := prog.Source().String(); src != "" {
			if entry := e.lookupExprEntry(src); entry != nil && entry.prog == prog && entry.fast != nil {
				res, fErr := e.evalFastNode(entry.fast, env)
				if fErr == nil {
					return normalizeFormulaResult(res), nil
				}
				if !errors.Is(fErr, errFastFallback) {
					return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, fErr)
				}
			}
		}
	}
	return e.runVMProgram(prog, env)
}

func (e *FormulaEngine) runVMProgram(prog *vm.Program, env map[string]any) (any, error) {
	machine := formulaVMPool.Get().(*vm.VM)
	machine.MemoryBudget = DefaultFormulaMemoryBudget
	res, err := machine.Run(prog, env)
	clear(machine.Variables)
	formulaVMPool.Put(machine)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}
	return normalizeFormulaResult(res), nil
}

// ValidateAndSortComputedFields validates all formula expressions and performs Kahn topological
// sorting over computed fields (formula, lookup, rollup). Returns ErrCyclicFormula if any cycle exists.
func (e *FormulaEngine) ValidateAndSortComputedFields(fields []Field) ([]Field, map[string]*vm.Program, error) {
	byKey := make(map[string]Field, len(fields))
	byName := make(map[string]Field, len(fields))
	computed := make(map[string]Field)
	orderKeys := make([]string, 0)

	for _, f := range fields {
		byKey[f.FieldKey] = f
		if _, exists := byName[f.Name]; !exists && f.Name != "" {
			byName[f.Name] = f
		}
		if IsComputedFieldType(f.Type) {
			computed[f.FieldKey] = f
			orderKeys = append(orderKeys, f.FieldKey)
		}
	}

	if len(computed) == 0 {
		return []Field{}, map[string]*vm.Program{}, nil
	}

	programs := make(map[string]*vm.Program, len(computed))
	inDegree := make(map[string]int, len(computed))
	adj := make(map[string][]string, len(computed))
	for k := range computed {
		inDegree[k] = 0
	}

	resolveFieldKey := func(ref string) string {
		if _, ok := byKey[ref]; ok {
			return ref
		}
		if f, ok := byName[ref]; ok {
			return f.FieldKey
		}
		return ""
	}

	for _, key := range orderKeys {
		f := computed[key]
		var depKeys []string
		switch f.Type {
		case FieldTypeFormula:
			expression := GetFormulaExpression(f)
			if expression == "" {
				continue
			}
			entry, err := e.compileWithMeta(expression)
			if err != nil {
				return nil, nil, fmt.Errorf("field %s: %w", f.FieldKey, err)
			}
			programs[f.FieldKey] = entry.prog
			for _, ident := range entry.idents {
				if target := resolveFieldKey(ident); target != "" {
					depKeys = append(depKeys, target)
				}
			}
		case FieldTypeLookup, FieldTypeRollup:
			for _, optKey := range []string{"link_field_key", "source_field_key", "target_field_key"} {
				if raw, ok := f.Options[optKey]; ok {
					if s, ok := raw.(string); ok && s != "" {
						if target := resolveFieldKey(s); target != "" {
							depKeys = append(depKeys, target)
						}
					}
				}
			}
		}

		seenDep := make(map[string]struct{}, len(depKeys))
		for _, dep := range depKeys {
			if dep == f.FieldKey {
				return nil, nil, fmt.Errorf("%w: field %s references itself", ErrCyclicFormula, f.FieldKey)
			}
			if _, isComp := computed[dep]; !isComp {
				continue
			}
			if _, dup := seenDep[dep]; dup {
				continue
			}
			seenDep[dep] = struct{}{}
			adj[dep] = append(adj[dep], f.FieldKey)
			inDegree[f.FieldKey]++
		}
	}

	// Kahn's algorithm for cycle detection and deterministic evaluation order.
	queue := make([]string, 0, len(computed))
	for _, k := range orderKeys {
		if inDegree[k] == 0 {
			queue = append(queue, k)
		}
	}

	sorted := make([]Field, 0, len(computed))
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		sorted = append(sorted, computed[curr])
		for _, next := range adj[curr] {
			inDegree[next]--
			if inDegree[next] == 0 {
				queue = append(queue, next)
			}
		}
	}

	if len(sorted) != len(computed) {
		var cyclic []string
		for _, k := range orderKeys {
			if inDegree[k] > 0 {
				cyclic = append(cyclic, k)
			}
		}
		return nil, nil, fmt.Errorf("%w: cycle involving fields [%s]", ErrCyclicFormula, strings.Join(cyclic, ", "))
	}

	return sorted, programs, nil
}

// BuildEvalEnv constructs the formula variable map from record data, auto_number, and computed values.
// Currency objects ({amount, currency}) are unwrapped to numeric amount while keeping <key>_currency available.
func BuildEvalEnv(fields []Field, autoNumber int64, data map[string]any, computed map[string]any) map[string]any {
	env := make(map[string]any, len(fields)*2+2)
	env["auto_number"] = autoNumber

	setFieldVal := func(f Field, raw any) {
		val := unwrapFieldValueForFormula(f, raw)
		env[f.FieldKey] = val
		if f.Name != "" {
			if _, exists := env[f.Name]; !exists {
				env[f.Name] = val
			}
		}
		if f.Type == FieldTypeCurrency {
			if m, ok := raw.(map[string]any); ok {
				if cur, ok := m["currency"].(string); ok {
					env[f.FieldKey+"_currency"] = cur
				}
			} else if f.Options != nil {
				if cur, ok := f.Options["currency"].(string); ok {
					env[f.FieldKey+"_currency"] = cur
				}
			}
		}
	}

	for _, f := range fields {
		switch {
		case f.Type == FieldTypeAutoNumber:
			setFieldVal(f, autoNumber)
		case IsComputedFieldType(f.Type):
			if computed != nil {
				if v, ok := computed[f.FieldKey]; ok {
					setFieldVal(f, v)
					continue
				}
			}
			setFieldVal(f, nil)
		default:
			var v any
			if data != nil {
				v = data[f.FieldKey]
			}
			setFieldVal(f, v)
		}
	}
	return env
}

func unwrapFieldValueForFormula(f Field, raw any) any {
	if raw == nil {
		return nil
	}
	switch f.Type {
	case FieldTypeCurrency:
		if m, ok := raw.(map[string]any); ok {
			if amt, exists := m["amount"]; exists {
				if n, ok := toFloat64(amt); ok {
					return n
				}
			}
		}
		if n, ok := toFloat64(raw); ok {
			return n
		}
	case FieldTypeNumber, FieldTypePercent:
		if n, ok := toFloat64(raw); ok {
			return n
		}
	}
	return raw
}

func (e *FormulaEngine) functionOptions() []expr.Option {
	return []expr.Option{
		expr.Function("FX", func(params ...any) (any, error) {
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
		}),
		expr.Function("ROUND", func(params ...any) (any, error) {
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
			if places <= 0 {
				return math.Round(val), nil
			}
			pow := math.Pow(10, float64(places))
			return math.Round(val*pow) / pow, nil
		}),
		expr.Function("ABS", func(params ...any) (any, error) {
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
		}),
		expr.Function("MIN", func(params ...any) (any, error) {
			nums := flattenNumericArgs(params)
			if len(nums) == 0 {
				return 0.0, nil
			}
			best := nums[0]
			for _, n := range nums[1:] {
				if n < best {
					best = n
				}
			}
			return best, nil
		}),
		expr.Function("MAX", func(params ...any) (any, error) {
			nums := flattenNumericArgs(params)
			if len(nums) == 0 {
				return 0.0, nil
			}
			best := nums[0]
			for _, n := range nums[1:] {
				if n > best {
					best = n
				}
			}
			return best, nil
		}),
		expr.Function("IF", func(params ...any) (any, error) {
			if len(params) != 3 {
				return nil, fmt.Errorf("IF expects 3 arguments (cond, thenVal, elseVal)")
			}
			if isTruthy(params[0]) {
				return params[1], nil
			}
			return params[2], nil
		}),
		expr.Function("COALESCE", func(params ...any) (any, error) {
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
		}),
		expr.Function("SUM", func(params ...any) (any, error) {
			nums := flattenNumericArgs(params)
			var total float64
			for _, n := range nums {
				total += n
			}
			return total, nil
		}),
		expr.Function("AVG", func(params ...any) (any, error) {
			nums := flattenNumericArgs(params)
			if len(nums) == 0 {
				return 0.0, nil
			}
			var total float64
			for _, n := range nums {
				total += n
			}
			return total / float64(len(nums)), nil
		}),
		expr.Function("CONCAT", func(params ...any) (any, error) {
			return boundedConcat(params)
		}),
		expr.Function("CEIL", func(params ...any) (any, error) {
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
		}),
		expr.Function("FLOOR", func(params ...any) (any, error) {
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
		}),
		expr.Function("COUNT", func(params ...any) (any, error) {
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
		}),
		expr.Function("EMPTY", func(params ...any) (any, error) {
			if len(params) != 1 {
				return nil, fmt.Errorf("EMPTY expects 1 argument")
			}
			return isCellValueEmpty(params[0]), nil
		}),
		expr.Function("LEN", func(params ...any) (any, error) {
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
		}),
		expr.Function("UPPER", func(params ...any) (any, error) {
			if len(params) != 1 {
				return nil, fmt.Errorf("UPPER expects 1 argument")
			}
			return strings.ToUpper(toStringVal(params[0])), nil
		}),
		expr.Function("LOWER", func(params ...any) (any, error) {
			if len(params) != 1 {
				return nil, fmt.Errorf("LOWER expects 1 argument")
			}
			return strings.ToLower(toStringVal(params[0])), nil
		}),
		expr.Function("TRIM", func(params ...any) (any, error) {
			if len(params) != 1 {
				return nil, fmt.Errorf("TRIM expects 1 argument")
			}
			return strings.TrimSpace(toStringVal(params[0])), nil
		}),
		expr.Function("CONTAINS", func(params ...any) (any, error) {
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
		}),
		expr.Function("REPLACE", func(params ...any) (any, error) {
			if len(params) != 3 {
				return nil, fmt.Errorf("REPLACE expects 3 arguments (str, old, new)")
			}
			return boundedReplaceAll(toStringVal(params[0]), toStringVal(params[1]), toStringVal(params[2]))
		}),
		expr.Function("LEFT", func(params ...any) (any, error) {
			if len(params) != 2 {
				return nil, fmt.Errorf("LEFT expects 2 arguments (str, n)")
			}
			n, ok := toFloat64(params[1])
			if !ok {
				return nil, fmt.Errorf("LEFT count must be numeric")
			}
			count := int(n)
			if count <= 0 {
				return "", nil
			}
			runes := []rune(toStringVal(params[0]))
			if count >= len(runes) {
				return string(runes), nil
			}
			return string(runes[:count]), nil
		}),
		expr.Function("RIGHT", func(params ...any) (any, error) {
			if len(params) != 2 {
				return nil, fmt.Errorf("RIGHT expects 2 arguments (str, n)")
			}
			n, ok := toFloat64(params[1])
			if !ok {
				return nil, fmt.Errorf("RIGHT count must be numeric")
			}
			count := int(n)
			if count <= 0 {
				return "", nil
			}
			runes := []rune(toStringVal(params[0]))
			if count >= len(runes) {
				return string(runes), nil
			}
			return string(runes[len(runes)-count:]), nil
		}),
		expr.Function("TODAY", func(params ...any) (any, error) {
			if len(params) != 0 {
				return nil, fmt.Errorf("TODAY expects 0 arguments")
			}
			return time.Now().UTC().Format("2006-01-02"), nil
		}),
		expr.Function("NOW", func(params ...any) (any, error) {
			if len(params) != 0 {
				return nil, fmt.Errorf("NOW expects 0 arguments")
			}
			return time.Now().UTC().Format(time.RFC3339), nil
		}),
		expr.Function("DATEDIFF", func(params ...any) (any, error) {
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
		}),
		expr.Function("DATEADD", func(params ...any) (any, error) {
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
		}),
		expr.Function("YEAR", func(params ...any) (any, error) {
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
		}),
		expr.Function("MONTH", func(params ...any) (any, error) {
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
		}),
		expr.Function("DAY", func(params ...any) (any, error) {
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
		}),
	}
}

func parseFormulaTime(raw any) (time.Time, bool) {
	s := strings.TrimSpace(toStringVal(raw))
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05",
		"2006-01-02 15:04",
		"2006-01-02",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func flattenNumericArgs(params []any) []float64 {
	var out []float64
	for _, p := range params {
		if p == nil {
			continue
		}
		switch v := p.(type) {
		case []any:
			out = append(out, flattenNumericArgs(v)...)
		case []float64:
			out = append(out, v...)
		case []int:
			for _, n := range v {
				out = append(out, float64(n))
			}
		default:
			if n, ok := toFloat64(v); ok {
				out = append(out, n)
			}
		}
	}
	return out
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
	case uint:
		return float64(n), true
	case uint64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case string:
		s := strings.TrimSpace(n)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil
	case map[string]any:
		if amt, ok := n["amount"]; ok {
			return toFloat64(amt)
		}
		return 0, false
	default:
		return 0, false
	}
}

func toStringVal(v any) string {
	switch s := v.(type) {
	case nil:
		return ""
	case string:
		return s
	case fmt.Stringer:
		return s.String()
	default:
		return fmt.Sprintf("%v", v)
	}
}

func isTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case int:
		return x != 0
	case int64:
		return x != 0
	default:
		return true
	}
}

func normalizeFormulaResult(v any) any {
	if f, ok := v.(float64); ok {
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil
		}
	}
	return v
}

func currencyFieldSetsKey(f *Field, data map[string]any) bool {
	if f.Type != FieldTypeCurrency {
		return false
	}
	if data != nil {
		if m, ok := data[f.FieldKey].(map[string]any); ok {
			if _, ok := m["currency"].(string); ok {
				return true
			}
			return false
		}
	}
	if f.Options != nil {
		if _, ok := f.Options["currency"].(string); ok {
			return true
		}
	}
	return false
}

func matchesCurrencyAlias(fieldKey, name string) bool {
	const suffix = "_currency"
	return len(name) == len(fieldKey)+len(suffix) &&
		strings.HasSuffix(name, suffix) &&
		name[:len(fieldKey)] == fieldKey
}

func canWriteComputedFieldName(fields []Field, target Field, data map[string]any) bool {
	if target.Name == "" || target.Name == target.FieldKey || target.Name == "auto_number" {
		return false
	}
	seenTarget := false
	for i := range fields {
		f := &fields[i]
		if f.FieldKey == target.Name {
			return false
		}
		if f.Type == FieldTypeCurrency && matchesCurrencyAlias(f.FieldKey, target.Name) && currencyFieldSetsKey(f, data) {
			return false
		}
		if f.FieldKey == target.FieldKey {
			seenTarget = true
			continue
		}
		if !seenTarget && f.Name == target.Name {
			return false
		}
	}
	return true
}

// EvaluateRecordComputed evaluates all lookup/rollup/formula fields for a single record in topological order.
// lookupValues maps field_key -> slice of linked target values (when available from table_record_links).
func (e *FormulaEngine) EvaluateRecordComputed(
	fields []Field,
	sortedComputed []Field,
	programs map[string]*vm.Program,
	autoNumber int64,
	data map[string]any,
	lookupValues map[string][]any,
) (map[string]any, map[string]error) {
	computed := make(map[string]any, len(sortedComputed))
	var errs map[string]error

	// Lazily construct the evaluation env ONCE per record (only if any formula field runs),
	// then update computed field bindings incrementally in topological order.
	var env map[string]any
	ensureEnv := func() {
		if env != nil {
			return
		}
		env = make(map[string]any, len(fields)*2+2)
		env["auto_number"] = autoNumber
		for i := range fields {
			f := fields[i]
			var raw any
			switch {
			case f.Type == FieldTypeAutoNumber:
				raw = autoNumber
			case IsComputedFieldType(f.Type):
				if v, ok := computed[f.FieldKey]; ok {
					raw = v
				}
			default:
				if data != nil {
					raw = data[f.FieldKey]
				}
			}
			val := unwrapFieldValueForFormula(f, raw)
			env[f.FieldKey] = val
			if f.Name != "" {
				if _, exists := env[f.Name]; !exists {
					env[f.Name] = val
				}
			}
			if f.Type == FieldTypeCurrency {
				if m, ok := raw.(map[string]any); ok {
					if cur, ok := m["currency"].(string); ok {
						env[f.FieldKey+"_currency"] = cur
					}
				} else if f.Options != nil {
					if cur, ok := f.Options["currency"].(string); ok {
						env[f.FieldKey+"_currency"] = cur
					}
				}
			}
		}
	}

	updateComputedEnv := func(f Field, val any) {
		if env == nil {
			return
		}
		env[f.FieldKey] = val
		if canWriteComputedFieldName(fields, f, data) {
			env[f.Name] = val
		}
	}

	for _, f := range sortedComputed {
		switch f.Type {
		case FieldTypeLookup:
			vals := lookupValues[f.FieldKey]
			if vals == nil {
				vals = []any{}
			}
			computed[f.FieldKey] = vals
			updateComputedEnv(f, vals)
		case FieldTypeRollup:
			vals := lookupValues[f.FieldKey]
			agg := "sum"
			if f.Options != nil {
				if raw, ok := f.Options["aggregation"].(string); ok && raw != "" {
					agg = strings.ToLower(strings.TrimSpace(raw))
				}
			}
			val := aggregateRollup(agg, vals)
			computed[f.FieldKey] = val
			updateComputedEnv(f, val)
		case FieldTypeFormula:
			prog, ok := programs[f.FieldKey]
			if !ok {
				continue
			}
			ensureEnv()
			res, err := e.RunProgram(prog, env)
			if err != nil {
				if errs == nil {
					errs = make(map[string]error, 1)
				}
				errs[f.FieldKey] = err
				computed[f.FieldKey] = nil
				updateComputedEnv(f, nil)
				continue
			}
			computed[f.FieldKey] = res
			updateComputedEnv(f, res)
		}
	}
	return computed, errs
}

func aggregateRollup(agg string, vals []any) any {
	switch agg {
	case "count":
		return len(vals)
	case "sum":
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(vals, &sum, &cnt, &minVal, &maxVal)
		return sum
	case "avg":
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(vals, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return 0.0
		}
		return sum / float64(cnt)
	case "min":
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(vals, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return nil
		}
		return minVal
	case "max":
		var sum, minVal, maxVal float64
		var cnt int
		accumulateNumericArgs(vals, &sum, &cnt, &minVal, &maxVal)
		if cnt == 0 {
			return nil
		}
		return maxVal
	default:
		return vals
	}
}

// RecalculateTable recomputes `computed` JSONB for all active records in tableID.
// Transitions recalc_status: calculating -> idle, and NEVER increments data_version.
func (s *Store) RecalculateTable(ctx context.Context, tableID string) (int, error) {
	if s.pooled == nil {
		return 0, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	rows, err := s.pooled.Query(ctx, `
		SELECT id::text
		FROM table_records
		WHERE table_id = $1::uuid AND deleted_at IS NULL
		ORDER BY auto_number ASC
	`, tableID)
	if err != nil {
		return 0, mapPGError(err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return 0, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(ids) == 0 {
		return 0, nil
	}
	return s.RecalculateRecords(ctx, tableID, ids)
}

// RecalculateRecords recomputes `computed` JSONB for the specified record IDs.
// Transitions recalc_status: calculating -> idle, and strictly NEVER increments data_version.
func (s *Store) RecalculateRecords(ctx context.Context, tableID string, recordIDs []string) (int, error) {
	if s.pooled == nil {
		return 0, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(recordIDs) == 0 {
		return 0, nil
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return 0, err
	}

	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFieldsCached(
		schema.Table.ID,
		ComputeSchemaVersion(schema.Fields),
		schema.Fields,
	)
	if err != nil {
		return 0, err
	}
	if len(sortedComputed) == 0 {
		return 0, nil
	}

	// Mark calculating (strictly without touching data_version).
	if _, err := s.pooled.Exec(ctx, `
		UPDATE table_records
		SET recalc_status = $1
		WHERE table_id = $2::uuid AND id = ANY($3::uuid[]) AND deleted_at IS NULL
	`, RecalcStatusCalculating, tableID, recordIDs); err != nil {
		return 0, mapPGError(err)
	}

	// Ensure recalc_status does not stay stuck in 'calculating' on early error.
	resetIdle := true
	defer func() {
		if resetIdle {
			_, _ = s.pooled.Exec(context.Background(), `
				UPDATE table_records
				SET recalc_status = $1
				WHERE table_id = $2::uuid AND id = ANY($3::uuid[]) AND recalc_status = $4
			`, RecalcStatusIdle, tableID, recordIDs, RecalcStatusCalculating)
		}
	}()

	// Load target records.
	recRows, err := s.pooled.Query(ctx, `
		SELECT id::text, auto_number, data
		FROM table_records
		WHERE table_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL
	`, tableID, recordIDs)
	if err != nil {
		return 0, mapPGError(err)
	}
	type rawRec struct {
		id         string
		autoNumber int64
		data       map[string]any
	}
	var recs []rawRec
	for recRows.Next() {
		var r rawRec
		var dataRaw []byte
		if err := recRows.Scan(&r.id, &r.autoNumber, &dataRaw); err != nil {
			recRows.Close()
			return 0, err
		}
		r.data = decodeJSONMap(dataRaw)
		recs = append(recs, r)
	}
	recRows.Close()
	if err := recRows.Err(); err != nil {
		return 0, err
	}

	if len(recs) == 0 {
		resetIdle = false
		return 0, nil
	}

	// Preload linked target values for any lookup/rollup fields.
	lookupByRecord, err := s.loadLookupValues(ctx, tableID, schema.Fields, recordIDs)
	if err != nil {
		return 0, err
	}

	ids := make([]string, len(recs))
	compJSONs := make([]string, len(recs))
	for i, r := range recs {
		computed, _ := s.formula.EvaluateRecordComputed(
			schema.Fields,
			sortedComputed,
			programs,
			r.autoNumber,
			r.data,
			lookupByRecord[r.id],
		)
		compJSON, err := json.Marshal(computed)
		if err != nil {
			return 0, err
		}
		ids[i] = r.id
		compJSONs[i] = string(compJSON)
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("begin recalc tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Batch UPDATE via PG17 unnest(...) instead of N+1 per-row UPDATE statements.
	// Explicitly do NOT increment data_version!
	updated := 0
	for start := 0; start < len(ids); start += recalcUpdateChunkSize {
		end := start + recalcUpdateChunkSize
		if end > len(ids) {
			end = len(ids)
		}
		tag, err := tx.Exec(ctx, `
			UPDATE table_records AS tr
			SET computed = v.computed,
			    recalc_status = $1,
			    updated_at = now()
			FROM unnest($2::uuid[], $3::jsonb[]) AS v(id, computed)
			WHERE tr.id = v.id
			  AND tr.table_id = $4::uuid
		`, RecalcStatusIdle, ids[start:end], compJSONs[start:end], tableID)
		if err != nil {
			return 0, mapPGError(err)
		}
		updated += int(tag.RowsAffected())
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, fmt.Errorf("commit recalc tx: %w", err)
	}
	resetIdle = false
	return updated, nil
}

// loadLookupValues resolves linked target record field values for lookup/rollup fields.
func (s *Store) loadLookupValues(
	ctx context.Context,
	tableID string,
	fields []Field,
	recordIDs []string,
) (map[string]map[string][]any, error) {
	result := make(map[string]map[string][]any)

	fieldByKey := make(map[string]Field, len(fields))
	var lookupFields []Field
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
		if f.Type == FieldTypeLookup || f.Type == FieldTypeRollup {
			lookupFields = append(lookupFields, f)
		}
	}
	if len(lookupFields) == 0 {
		return result, nil
	}

	for _, lf := range lookupFields {
		if lf.Options == nil {
			continue
		}
		linkFieldKey, _ := lf.Options["link_field_key"].(string)
		targetFieldKey, _ := lf.Options["target_field_key"].(string)
		if linkFieldKey == "" || targetFieldKey == "" {
			continue
		}
		linkField, ok := fieldByKey[linkFieldKey]
		if !ok {
			continue
		}

		rows, err := s.pooled.Query(ctx, `
			SELECT l.from_record_id::text, r.data, r.computed
			FROM table_record_links l
			JOIN table_records r ON r.id = l.to_record_id AND r.deleted_at IS NULL
			WHERE l.from_table_id = $1::uuid
			  AND l.field_id = $2::uuid
			  AND l.from_record_id = ANY($3::uuid[])
			ORDER BY l.position ASC
		`, tableID, linkField.ID, recordIDs)
		if err != nil {
			if errors.Is(err, context.Canceled) {
				return nil, err
			}
			return nil, mapPGError(err)
		}

		for rows.Next() {
			var fromID string
			var targetDataRaw, targetCompRaw []byte
			if err := rows.Scan(&fromID, &targetDataRaw, &targetCompRaw); err != nil {
				rows.Close()
				return nil, err
			}
			targetData := decodeJSONMap(targetDataRaw)
			targetComp := decodeJSONMap(targetCompRaw)
			val, exists := targetData[targetFieldKey]
			if !exists {
				val = targetComp[targetFieldKey]
			}
			if result[fromID] == nil {
				result[fromID] = make(map[string][]any)
			}
			result[fromID][lf.FieldKey] = append(result[fromID][lf.FieldKey], val)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// PreviewFormula validates a formula expression against the table's schema (syntax, AST cap, cycle check,
// sensitive-field guard) and dry-runs it against up to sampleLimit real active records.
func (s *Store) PreviewFormula(
	ctx context.Context,
	tableID, expression, fieldKey string,
	sampleLimit int,
	canViewSensitive bool,
) (FormulaPreviewResult, error) {
	res := FormulaPreviewResult{
		Valid:        false,
		MaxASTNodes:  MaxFormulaASTNodes,
		Dependencies: []string{},
		Functions:    FormulaFunctionsCatalog(),
		Samples:      []FormulaSampleResult{},
	}
	if s.pooled == nil {
		return res, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return res, err
	}

	exprStr := strings.TrimSpace(expression)
	astNodes, idents, inspectErr := InspectExpression(exprStr)
	res.ASTNodes = astNodes
	if inspectErr != nil {
		res.Error = inspectErr.Error()
		return res, nil
	}

	byKey := make(map[string]Field, len(schema.Fields))
	byName := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		byKey[f.FieldKey] = f
		if f.Name != "" {
			if _, exists := byName[f.Name]; !exists {
				byName[f.Name] = f
			}
		}
	}

	resolvedDeps := make([]string, 0, len(idents))
	depSeen := make(map[string]struct{})
	for _, ident := range idents {
		if ident == "auto_number" {
			continue
		}
		var matched *Field
		if f, ok := byKey[ident]; ok {
			fc := f
			matched = &fc
		} else if f, ok := byName[ident]; ok {
			fc := f
			matched = &fc
		} else if strings.HasSuffix(ident, "_currency") {
			base := strings.TrimSuffix(ident, "_currency")
			if f, ok := byKey[base]; ok && f.Type == FieldTypeCurrency {
				fc := f
				matched = &fc
			}
		}
		if matched != nil {
			if matched.Sensitive && !canViewSensitive {
				res.Error = fmt.Sprintf("cannot reference sensitive field %q", matched.FieldKey)
				return res, nil
			}
			if _, dup := depSeen[matched.FieldKey]; !dup {
				depSeen[matched.FieldKey] = struct{}{}
				resolvedDeps = append(resolvedDeps, matched.FieldKey)
			}
		}
	}
	res.Dependencies = resolvedDeps

	prog, compileErr := s.formula.Compile(exprStr)
	if compileErr != nil {
		res.Error = compileErr.Error()
		return res, nil
	}

	// Simulate schema with this candidate formula to catch direct/indirect cycles.
	candidateKey := strings.TrimSpace(fieldKey)
	if candidateKey == "" {
		candidateKey = "__preview_formula__"
	}
	simFields := make([]Field, 0, len(schema.Fields)+1)
	replaced := false
	for _, f := range schema.Fields {
		if f.FieldKey == candidateKey {
			fc := f
			fc.Type = FieldTypeFormula
			opts := cloneMap(f.Options)
			opts["expression"] = exprStr
			fc.Options = opts
			simFields = append(simFields, fc)
			replaced = true
		} else {
			simFields = append(simFields, f)
		}
	}
	if !replaced {
		simFields = append(simFields, Field{
			FieldKey: candidateKey,
			Name:     candidateKey,
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": exprStr},
		})
	}
	if _, _, cycleErr := s.formula.ValidateAndSortComputedFields(simFields); cycleErr != nil {
		res.Error = cycleErr.Error()
		return res, nil
	}

	res.Valid = true

	if sampleLimit <= 0 {
		sampleLimit = 5
	}
	if sampleLimit > 10 {
		sampleLimit = 10
	}

	qRes, err := s.QueryRecords(ctx, schema.Table.ID, QueryRecordsInput{
		Limit:            sampleLimit,
		Offset:           0,
		CanViewSensitive: canViewSensitive,
		Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
	})
	if err != nil {
		return res, err
	}

	primaryKey := primaryDisplayFieldKey(schema.Table, schema.Fields)
	samples := make([]FormulaSampleResult, 0, len(qRes.Items))
	for _, rec := range qRes.Items {
		label := fmt.Sprintf("#%d", rec.AutoNumber)
		if primaryKey != "" {
			if raw, ok := rec.Data[primaryKey]; ok && !isCellValueEmpty(raw) {
				label = fmt.Sprintf("#%d · %s", rec.AutoNumber, toStringVal(raw))
			}
		}
		env := BuildEvalEnv(schema.Fields, rec.AutoNumber, rec.Data, rec.Computed)
		val, runErr := s.formula.RunProgram(prog, env)
		sample := FormulaSampleResult{
			RecordID:   rec.ID,
			AutoNumber: rec.AutoNumber,
			Label:      label,
			Value:      val,
		}
		if runErr != nil {
			sample.Error = runErr.Error()
		}
		samples = append(samples, sample)
	}
	res.Samples = samples
	return res, nil
}

func primaryDisplayFieldKey(tbl Table, fields []Field) string {
	if tbl.PrimaryFieldID != "" {
		for _, f := range fields {
			if f.ID == tbl.PrimaryFieldID && !f.Sensitive {
				return f.FieldKey
			}
		}
	}
	for _, f := range fields {
		if !f.Sensitive && f.Type != FieldTypeAutoNumber && !IsComputedFieldType(f.Type) {
			return f.FieldKey
		}
	}
	return ""
}

// boundedConcat concatenates arguments while enforcing MaxFormulaStringLen (64 KiB)
// before allocating unbounded string buffers.
func boundedConcat(params []any) (string, error) {
	var sb strings.Builder
	for _, p := range params {
		if p == nil {
			continue
		}
		part := toStringVal(p)
		if len(part) > MaxFormulaStringLen || sb.Len() > MaxFormulaStringLen-len(part) {
			return "", fmt.Errorf("%w: CONCAT result exceeds max length %d bytes", ErrFormulaTooComplex, MaxFormulaStringLen)
		}
		sb.WriteString(part)
	}
	return sb.String(), nil
}

// boundedReplaceAll executes strings.ReplaceAll only after verifying the resulting length
// will not exceed MaxFormulaStringLen (64 KiB), preventing nested REPLACE OOM amplification.
func boundedReplaceAll(s, oldStr, newStr string) (string, error) {
	if len(s) > MaxFormulaStringLen {
		return "", fmt.Errorf("%w: REPLACE input exceeds max length %d bytes", ErrFormulaTooComplex, MaxFormulaStringLen)
	}
	if oldStr == "" {
		count := utf8.RuneCountInString(s) + 1
		if len(newStr) > 0 && len(newStr) > (MaxFormulaStringLen-len(s))/count {
			return "", fmt.Errorf("%w: REPLACE result exceeds max length %d bytes", ErrFormulaTooComplex, MaxFormulaStringLen)
		}
		return strings.ReplaceAll(s, oldStr, newStr), nil
	}
	count := strings.Count(s, oldStr)
	if count == 0 {
		return s, nil
	}
	delta := len(newStr) - len(oldStr)
	if delta > 0 && delta > (MaxFormulaStringLen-len(s))/count {
		return "", fmt.Errorf("%w: REPLACE result exceeds max length %d bytes", ErrFormulaTooComplex, MaxFormulaStringLen)
	}
	out := strings.ReplaceAll(s, oldStr, newStr)
	if len(out) > MaxFormulaStringLen {
		return "", fmt.Errorf("%w: REPLACE result exceeds max length %d bytes", ErrFormulaTooComplex, MaxFormulaStringLen)
	}
	return out, nil
}
