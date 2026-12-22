package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/expr-lang/expr/vm"
)

// FormulaEngine compiles and evaluates table formulas inside a strict expr-lang/expr sandbox.
type FormulaEngine struct {
	fx FXRateProvider
}

// NewFormulaEngine constructs a sandboxed FormulaEngine. When fx is nil, DefaultFXProvider() is used.
func NewFormulaEngine(fx FXRateProvider) *FormulaEngine {
	if fx == nil {
		fx = DefaultFXProvider()
	}
	return &FormulaEngine{fx: fx}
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
	"MIN":      {},
	"MAX":      {},
	"IF":       {},
	"COALESCE": {},
	"SUM":      {},
	"AVG":      {},
	"CONCAT":   {},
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
	"MIN":      {},
	"MAX":      {},
	"IF":       {},
	"COALESCE": {},
	"SUM":      {},
	"AVG":      {},
	"CONCAT":   {},
	"true":     {},
	"false":    {},
	"nil":      {},
}

// ExtractExpressionIdentifiers parses an expression and returns all non-builtin identifier names.
func ExtractExpressionIdentifiers(expression string) ([]string, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return []string{}, nil
	}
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
	out := make([]string, 0, len(collector.idents))
	for ident := range collector.idents {
		if _, isBuiltin := formulaBuiltinNames[ident]; isBuiltin {
			continue
		}
		out = append(out, ident)
	}
	return out, nil
}

// Compile compiles a formula expression with all default builtins disabled, AST node cap <= 200,
// and only the whitelisted business functions registered.
func (e *FormulaEngine) Compile(expression string) (*vm.Program, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty expression", ErrFormulaInvalid)
	}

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

	opts := append([]expr.Option{
		expr.DisableAllBuiltins(),
		expr.MaxNodes(MaxFormulaASTNodes),
		expr.AllowUndefinedVariables(),
	}, e.functionOptions()...)

	prog, err := expr.Compile(trimmed, opts...)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "exceeds maximum allowed nodes") {
			return nil, fmt.Errorf("%w: %v", ErrFormulaTooComplex, err)
		}
		return nil, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}
	return prog, nil
}

// Eval compiles and runs a single formula expression against the provided variable environment.
func (e *FormulaEngine) Eval(expression string, env map[string]any) (any, error) {
	prog, err := e.Compile(expression)
	if err != nil {
		return nil, err
	}
	return e.RunProgram(prog, env)
}

// RunProgram executes a compiled formula program with a bounded VM memory budget.
func (e *FormulaEngine) RunProgram(prog *vm.Program, env map[string]any) (any, error) {
	if env == nil {
		env = map[string]any{}
	}
	machine := &vm.VM{MemoryBudget: DefaultFormulaMemoryBudget}
	res, err := machine.Run(prog, env)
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
			prog, err := e.Compile(expression)
			if err != nil {
				return nil, nil, fmt.Errorf("field %s: %w", f.FieldKey, err)
			}
			programs[f.FieldKey] = prog

			idents, err := ExtractExpressionIdentifiers(expression)
			if err != nil {
				return nil, nil, fmt.Errorf("field %s: %w", f.FieldKey, err)
			}
			for _, ident := range idents {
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
			var sb strings.Builder
			for _, p := range params {
				if p == nil {
					continue
				}
				sb.WriteString(toStringVal(p))
			}
			return sb.String(), nil
		}),
	}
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
	errs := make(map[string]error)

	for _, f := range sortedComputed {
		switch f.Type {
		case FieldTypeLookup:
			vals := lookupValues[f.FieldKey]
			if vals == nil {
				vals = []any{}
			}
			computed[f.FieldKey] = vals
		case FieldTypeRollup:
			vals := lookupValues[f.FieldKey]
			agg := "sum"
			if f.Options != nil {
				if raw, ok := f.Options["aggregation"].(string); ok && raw != "" {
					agg = strings.ToLower(strings.TrimSpace(raw))
				}
			}
			computed[f.FieldKey] = aggregateRollup(agg, vals)
		case FieldTypeFormula:
			prog, ok := programs[f.FieldKey]
			if !ok {
				continue
			}
			env := BuildEvalEnv(fields, autoNumber, data, computed)
			res, err := e.RunProgram(prog, env)
			if err != nil {
				errs[f.FieldKey] = err
				computed[f.FieldKey] = nil
				continue
			}
			computed[f.FieldKey] = res
		}
	}
	return computed, errs
}

func aggregateRollup(agg string, vals []any) any {
	switch agg {
	case "count":
		return len(vals)
	case "sum":
		nums := flattenNumericArgs(vals)
		var total float64
		for _, n := range nums {
			total += n
		}
		return total
	case "avg":
		nums := flattenNumericArgs(vals)
		if len(nums) == 0 {
			return 0.0
		}
		var total float64
		for _, n := range nums {
			total += n
		}
		return total / float64(len(nums))
	case "min":
		nums := flattenNumericArgs(vals)
		if len(nums) == 0 {
			return nil
		}
		best := nums[0]
		for _, n := range nums[1:] {
			if n < best {
				best = n
			}
		}
		return best
	case "max":
		nums := flattenNumericArgs(vals)
		if len(nums) == 0 {
			return nil
		}
		best := nums[0]
		for _, n := range nums[1:] {
			if n > best {
				best = n
			}
		}
		return best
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

	sortedComputed, programs, err := s.formula.ValidateAndSortComputedFields(schema.Fields)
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

	// Preload linked target values for any lookup/rollup fields.
	lookupByRecord, err := s.loadLookupValues(ctx, tableID, schema.Fields, recordIDs)
	if err != nil {
		return 0, err
	}

	tx, err := s.pooled.Begin(ctx)
	if err != nil {
		return 0, fmt.Errorf("begin recalc tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	updated := 0
	for _, r := range recs {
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
		// Explicitly do NOT increment data_version!
		if _, err := tx.Exec(ctx, `
			UPDATE table_records
			SET computed = $1::jsonb, recalc_status = $2, updated_at = now()
			WHERE id = $3::uuid AND table_id = $4::uuid
		`, compJSON, RecalcStatusIdle, r.id, tableID); err != nil {
			return 0, mapPGError(err)
		}
		updated++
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
