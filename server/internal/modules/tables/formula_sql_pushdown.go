package tables

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
	"github.com/jackc/pgx/v5/pgconn"
)

// ErrSQLPushdownUnsupported signals that a formula cannot be compiled into Track A SQL pushdown
// (e.g., cross-table lookup/rollup, FX(), NOW(), TODAY(), unsupported function) and must gracefully
// fall back to Track B (expr-lang Go VM + DAG).
var ErrSQLPushdownUnsupported = errors.New("tables: formula requires Track B sandbox evaluation")

// SQLPushdownResult holds a compiled safe, PG17-IMMUTABLE PostgreSQL expression for a same-row scalar formula.
type SQLPushdownResult struct {
	SQL        string
	ReturnKind FieldSQLExprKind // numeric | text | date
	PGType     string           // DOUBLE PRECISION | TEXT | BOOLEAN (non-empty when eligible for GENERATED ALWAYS AS STORED)
	Referenced []string         // referenced field_keys
}

type sqlCompiledNode struct {
	sql   string
	kind  FieldSQLExprKind // numeric | text | date | "bool"
	isNil bool
}

const sqlExprBool FieldSQLExprKind = "bool"

// isPhysicalGeneratedFormulaField reports whether f is backed by a PG17
// `GENERATED ALWAYS AS (...) STORED` physical column on a Tier-2 table.
func isPhysicalGeneratedFormulaField(f Field) bool {
	return f.Type == FieldTypeFormula &&
		strings.TrimSpace(f.SQLExpr) != "" &&
		isSafePhysicalColName(f.PhysicalCol)
}

// physicalGeneratedFieldPGType returns the PG column type for a Track A generated formula column.
func physicalGeneratedFieldPGType(f Field) string {
	expr := strings.TrimSpace(f.SQLExpr)
	switch {
	case strings.HasSuffix(expr, "::boolean)"):
		return "BOOLEAN"
	case strings.HasSuffix(expr, "::double precision)"):
		return "DOUBLE PRECISION"
	case strings.HasSuffix(expr, "::text)"):
		return "TEXT"
	}
	if f.Options != nil {
		if rt, ok := f.Options["return_type"].(string); ok {
			switch NormalizeFieldType(rt) {
			case FieldTypeCheckbox:
				return "BOOLEAN"
			case FieldTypeNumber, FieldTypePercent, FieldTypeCurrency:
				return "DOUBLE PRECISION"
			case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser:
				return "TEXT"
			}
		}
	}
	return "DOUBLE PRECISION"
}

// physicalGeneratedFieldExprKind maps a Track A generated formula column to FieldSQLExprKind.
func physicalGeneratedFieldExprKind(f Field) FieldSQLExprKind {
	if physicalGeneratedFieldPGType(f) == "DOUBLE PRECISION" {
		return FieldSQLExprNumeric
	}
	return FieldSQLExprText
}

// decodeGeneratedFormulaColValue normalizes a scanned PG17 GENERATED column value into
// the JSON-compatible Go value stored in Record.Computed.
func decodeGeneratedFormulaColValue(val any) (any, bool) {
	if val == nil {
		return nil, false
	}
	switch v := val.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil, false
		}
		return v, true
	case float32:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, false
		}
		return f, true
	case bool:
		return v, true
	case string:
		return v, true
	case int64:
		return float64(v), true
	case int32:
		return float64(v), true
	case int:
		return float64(v), true
	default:
		if n, ok := toFloat64(v); ok {
			return n, true
		}
		return toStringVal(v), true
	}
}

// hasTrackBComputedFields reports whether schema has any computed field that still requires
// Track B (Go VM or Rollup SQL pushdown) — i.e. excluding Tier-2 Track A GENERATED columns.
func hasTrackBComputedFields(schema TableWithSchema) bool {
	isPhys := schema.Table.StorageTier == StorageTierPhysical
	for _, f := range schema.Fields {
		if !IsComputedFieldType(f.Type) {
			continue
		}
		if isPhys && isPhysicalGeneratedFormulaField(f) {
			continue
		}
		return true
	}
	return false
}

// isPGGeneratedColFallbackErr detects PG17 errors indicating a generated column expression is not
// immutable (42P17) or has a type/operator mismatch (42804/42883), enabling graceful Track B fallback.
func isPGGeneratedColFallbackErr(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	switch pgErr.Code {
	case "42P17", "42804", "42883":
		return true
	default:
		return false
	}
}

// CompileFormulaToSQL compiles a deterministic same-row scalar formula into a whitelisted,
// PG17-IMMUTABLE SQL expression (Track A). Returns ErrSQLPushdownUnsupported when any construct
// requires Track B (expr-lang sandbox + DAG), allowing callers to fall back transparently.
func CompileFormulaToSQL(expression string, fields []Field, storageTier string) (SQLPushdownResult, error) {
	exprStr := strings.TrimSpace(expression)
	if exprStr == "" {
		return SQLPushdownResult{}, fmt.Errorf("%w: empty expression", ErrSQLPushdownUnsupported)
	}
	tree, err := parser.Parse(exprStr)
	if err != nil {
		return SQLPushdownResult{}, fmt.Errorf("%w: %v", ErrFormulaInvalid, err)
	}

	var counter astNodeCounter
	ast.Walk(&tree.Node, &counter)
	if counter.forbidden != "" {
		return SQLPushdownResult{}, fmt.Errorf("%w: forbidden construct %s", ErrFormulaInvalid, counter.forbidden)
	}
	if counter.count > MaxFormulaASTNodes {
		return SQLPushdownResult{}, fmt.Errorf("%w: %d nodes > %d", ErrFormulaTooComplex, counter.count, MaxFormulaASTNodes)
	}

	byKey := make(map[string]Field, len(fields))
	byName := make(map[string]Field, len(fields))
	for _, f := range fields {
		byKey[f.FieldKey] = f
		if f.Name != "" {
			if _, exists := byName[f.Name]; !exists {
				byName[f.Name] = f
			}
		}
	}

	c := &sqlPushdownCompiler{
		byKey:       byKey,
		byName:      byName,
		storageTier: storageTier,
		refSeen:     make(map[string]struct{}),
	}
	compiled, err := c.compileNode(tree.Node)
	if err != nil {
		return SQLPushdownResult{}, err
	}
	if compiled.isNil {
		return SQLPushdownResult{}, fmt.Errorf("%w: literal nil formula requires Track B", ErrSQLPushdownUnsupported)
	}

	var (
		retKind FieldSQLExprKind
		pgType  string
		finalSQ string
	)
	switch compiled.kind {
	case FieldSQLExprNumeric:
		retKind = FieldSQLExprNumeric
		pgType = "DOUBLE PRECISION"
		finalSQ = fmt.Sprintf("((%s)::double precision)", compiled.sql)
	case sqlExprBool:
		retKind = FieldSQLExprText
		pgType = "BOOLEAN"
		finalSQ = fmt.Sprintf("((%s)::boolean)", compiled.sql)
	case FieldSQLExprText:
		retKind = FieldSQLExprText
		pgType = "TEXT"
		finalSQ = fmt.Sprintf("((%s)::text)", compiled.sql)
	case FieldSQLExprDate:
		// Date/Timestamp output formatting depends on DateStyle/TimeZone (STABLE, not IMMUTABLE),
		// so date-returning formulas stay on Track B for Tier-2 generated columns.
		if storageTier == StorageTierPhysical {
			return SQLPushdownResult{}, fmt.Errorf("%w: date-returning formula stays on Track B", ErrSQLPushdownUnsupported)
		}
		retKind = FieldSQLExprDate
		pgType = ""
		finalSQ = compiled.sql
	default:
		return SQLPushdownResult{}, fmt.Errorf("%w: unsupported return kind %q", ErrSQLPushdownUnsupported, compiled.kind)
	}

	return SQLPushdownResult{
		SQL:        finalSQ,
		ReturnKind: retKind,
		PGType:     pgType,
		Referenced: c.referenced,
	}, nil
}

type sqlPushdownCompiler struct {
	byKey       map[string]Field
	byName      map[string]Field
	storageTier string
	refSeen     map[string]struct{}
	referenced  []string
}

func (c *sqlPushdownCompiler) resolveField(ident string) (sqlCompiledNode, error) {
	if ident == "auto_number" {
		return sqlCompiledNode{sql: "(auto_number)::double precision", kind: FieldSQLExprNumeric}, nil
	}
	f, ok := c.byKey[ident]
	if !ok {
		f, ok = c.byName[ident]
	}
	if !ok {
		return sqlCompiledNode{}, fmt.Errorf("%w: unknown identifier %q", ErrSQLPushdownUnsupported, ident)
	}
	// Cross-table / computed / AI fields stay on Track B so multi-stage DAG ordering is preserved
	// and PG17 never rejects a generated column referencing another generated column.
	if IsComputedFieldType(f.Type) || f.Type == FieldTypeLink || f.Type == FieldTypeAI {
		return sqlCompiledNode{}, fmt.Errorf("%w: computed/link/ai field %q requires Track B", ErrSQLPushdownUnsupported, f.FieldKey)
	}
	if !IsValidFieldKey(f.FieldKey) {
		return sqlCompiledNode{}, fmt.Errorf("%w: invalid field_key %q", ErrSQLPushdownUnsupported, f.FieldKey)
	}
	if _, seen := c.refSeen[f.FieldKey]; !seen {
		c.refSeen[f.FieldKey] = struct{}{}
		c.referenced = append(c.referenced, f.FieldKey)
	}

	if c.storageTier == StorageTierPhysical && isSafePhysicalColName(f.PhysicalCol) {
		qcol := quotePhysicalIdent(f.PhysicalCol)
		switch NormalizeFieldType(f.Type) {
		case FieldTypeNumber, FieldTypePercent, FieldTypeAutoNumber:
			return sqlCompiledNode{sql: fmt.Sprintf("(%s)::double precision", qcol), kind: FieldSQLExprNumeric}, nil
		case FieldTypeCurrency:
			return sqlCompiledNode{
				sql:  fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", qcol, qcol),
				kind: FieldSQLExprNumeric,
			}, nil
		case FieldTypeCheckbox:
			return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(%s, false)", qcol), kind: sqlExprBool}, nil
		case FieldTypeDate, FieldTypeDateTime:
			return sqlCompiledNode{sql: qcol, kind: FieldSQLExprDate}, nil
		case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser:
			return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(%s, '')", qcol), kind: FieldSQLExprText}, nil
		default:
			return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(fdbase_jsonb_text(%s), '')", qcol), kind: FieldSQLExprText}, nil
		}
	}

	// Tier-1 JSONB (or Tier-2 _extra overflow).
	if NormalizeFieldType(f.Type) == FieldTypeCheckbox {
		col := "data"
		if c.storageTier == StorageTierPhysical {
			col = physicalOverflowCol
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("(lower(COALESCE(fdbase_jsonb_text(%s -> '%s'), '')) IN ('true', '1', 'yes'))", col, f.FieldKey),
			kind: sqlExprBool,
		}, nil
	}
	compiled := CompileFieldSQLExpr(f)
	expr := compiled.Expr
	if c.storageTier == StorageTierPhysical {
		expr = strings.ReplaceAll(expr, "data ->", physicalOverflowCol+" ->")
	}
	return sqlCompiledNode{sql: expr, kind: compiled.Kind}, nil
}

func (c *sqlPushdownCompiler) ensureImmutableText(n sqlCompiledNode) (string, error) {
	if n.isNil {
		return "NULL::text", nil
	}
	if n.kind == FieldSQLExprDate && c.storageTier == StorageTierPhysical {
		return "", fmt.Errorf("%w: date-to-text conversion is not PG17 IMMUTABLE", ErrSQLPushdownUnsupported)
	}
	if n.kind == FieldSQLExprText {
		return n.sql, nil
	}
	return fmt.Sprintf("(%s)::text", n.sql), nil
}

func (c *sqlPushdownCompiler) unifyBranches(a, b sqlCompiledNode) (string, string, FieldSQLExprKind, error) {
	if a.isNil && b.isNil {
		return "NULL::text", "NULL::text", FieldSQLExprText, nil
	}
	if a.isNil {
		switch b.kind {
		case FieldSQLExprNumeric:
			return "NULL::double precision", fmt.Sprintf("(%s)::double precision", b.sql), FieldSQLExprNumeric, nil
		case sqlExprBool:
			return "NULL::boolean", asBoolSQL(b), sqlExprBool, nil
		case FieldSQLExprDate:
			return "NULL", b.sql, FieldSQLExprDate, nil
		default:
			bt, err := c.ensureImmutableText(b)
			if err != nil {
				return "", "", "", err
			}
			return "NULL::text", bt, FieldSQLExprText, nil
		}
	}
	if b.isNil {
		bs, as, k, err := c.unifyBranches(b, a)
		return as, bs, k, err
	}
	if a.kind == b.kind {
		switch a.kind {
		case FieldSQLExprNumeric:
			return fmt.Sprintf("(%s)::double precision", a.sql), fmt.Sprintf("(%s)::double precision", b.sql), FieldSQLExprNumeric, nil
		case sqlExprBool:
			return asBoolSQL(a), asBoolSQL(b), sqlExprBool, nil
		case FieldSQLExprDate:
			return a.sql, b.sql, FieldSQLExprDate, nil
		default:
			return a.sql, b.sql, FieldSQLExprText, nil
		}
	}
	at, err := c.ensureImmutableText(a)
	if err != nil {
		return "", "", "", err
	}
	bt, err := c.ensureImmutableText(b)
	if err != nil {
		return "", "", "", err
	}
	return at, bt, FieldSQLExprText, nil
}

func (c *sqlPushdownCompiler) compileNode(n ast.Node) (sqlCompiledNode, error) {
	switch node := n.(type) {
	case *ast.IntegerNode:
		return sqlCompiledNode{sql: strconv.Itoa(node.Value), kind: FieldSQLExprNumeric}, nil
	case *ast.FloatNode:
		return sqlCompiledNode{sql: strconv.FormatFloat(node.Value, 'f', -1, 64), kind: FieldSQLExprNumeric}, nil
	case *ast.BoolNode:
		if node.Value {
			return sqlCompiledNode{sql: "TRUE", kind: sqlExprBool}, nil
		}
		return sqlCompiledNode{sql: "FALSE", kind: sqlExprBool}, nil
	case *ast.NilNode:
		return sqlCompiledNode{sql: "NULL", kind: FieldSQLExprText, isNil: true}, nil
	case *ast.StringNode:
		escaped := strings.ReplaceAll(node.Value, "'", "''")
		return sqlCompiledNode{sql: "'" + escaped + "'::text", kind: FieldSQLExprText}, nil
	case *ast.IdentifierNode:
		return c.resolveField(node.Value)
	case *ast.UnaryNode:
		inner, err := c.compileNode(node.Node)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		switch node.Operator {
		case "-":
			return sqlCompiledNode{sql: fmt.Sprintf("(-((%s)::double precision))", inner.sql), kind: FieldSQLExprNumeric}, nil
		case "+":
			return sqlCompiledNode{sql: fmt.Sprintf("(+((%s)::double precision))", inner.sql), kind: FieldSQLExprNumeric}, nil
		case "!", "not":
			return sqlCompiledNode{sql: fmt.Sprintf("(NOT (%s))", asBoolSQL(inner)), kind: sqlExprBool}, nil
		default:
			return sqlCompiledNode{}, fmt.Errorf("%w: unsupported unary operator %q", ErrSQLPushdownUnsupported, node.Operator)
		}
	case *ast.BinaryNode:
		return c.compileBinary(node)
	case *ast.ConditionalNode:
		cond, err := c.compileNode(node.Cond)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		tExpr, err := c.compileNode(node.Exp1)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		fExpr, err := c.compileNode(node.Exp2)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		ts, fs, kind, err := c.unifyBranches(tExpr, fExpr)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("(CASE WHEN %s THEN %s ELSE %s END)", asBoolSQL(cond), ts, fs),
			kind: kind,
		}, nil
	case *ast.CallNode:
		return c.compileCall(node)
	default:
		return sqlCompiledNode{}, fmt.Errorf("%w: unsupported AST node %T", ErrSQLPushdownUnsupported, n)
	}
}

func (c *sqlPushdownCompiler) compileBinary(node *ast.BinaryNode) (sqlCompiledNode, error) {
	left, err := c.compileNode(node.Left)
	if err != nil {
		return sqlCompiledNode{}, err
	}
	right, err := c.compileNode(node.Right)
	if err != nil {
		return sqlCompiledNode{}, err
	}
	switch node.Operator {
	case "+":
		if left.kind == FieldSQLExprText || right.kind == FieldSQLExprText {
			lt, err := c.ensureImmutableText(left)
			if err != nil {
				return sqlCompiledNode{}, err
			}
			rt, err := c.ensureImmutableText(right)
			if err != nil {
				return sqlCompiledNode{}, err
			}
			return sqlCompiledNode{
				sql:  fmt.Sprintf("(COALESCE(%s, '') || COALESCE(%s, ''))", lt, rt),
				kind: FieldSQLExprText,
			}, nil
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("((%s)::double precision + (%s)::double precision)", left.sql, right.sql),
			kind: FieldSQLExprNumeric,
		}, nil
	case "-", "*":
		return sqlCompiledNode{
			sql:  fmt.Sprintf("((%s)::double precision %s (%s)::double precision)", left.sql, node.Operator, right.sql),
			kind: FieldSQLExprNumeric,
		}, nil
	case "/":
		// Division-by-zero safe via NULLIF(..., 0).
		return sqlCompiledNode{
			sql:  fmt.Sprintf("((%s)::double precision / NULLIF((%s)::double precision, 0))", left.sql, right.sql),
			kind: FieldSQLExprNumeric,
		}, nil
	case "%":
		return sqlCompiledNode{
			sql:  fmt.Sprintf("MOD((%s)::numeric, NULLIF((%s)::numeric, 0))::double precision", left.sql, right.sql),
			kind: FieldSQLExprNumeric,
		}, nil
	case "==":
		if left.isNil {
			return sqlCompiledNode{sql: fmt.Sprintf("((%s) IS NULL)", right.sql), kind: sqlExprBool}, nil
		}
		if right.isNil {
			return sqlCompiledNode{sql: fmt.Sprintf("((%s) IS NULL)", left.sql), kind: sqlExprBool}, nil
		}
		ls, rs, _, err := c.unifyBranches(left, right)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) = (%s))", ls, rs), kind: sqlExprBool}, nil
	case "!=":
		if left.isNil {
			return sqlCompiledNode{sql: fmt.Sprintf("((%s) IS NOT NULL)", right.sql), kind: sqlExprBool}, nil
		}
		if right.isNil {
			return sqlCompiledNode{sql: fmt.Sprintf("((%s) IS NOT NULL)", left.sql), kind: sqlExprBool}, nil
		}
		ls, rs, _, err := c.unifyBranches(left, right)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) <> (%s))", ls, rs), kind: sqlExprBool}, nil
	case "<", "<=", ">", ">=":
		ls, rs, _, err := c.unifyBranches(left, right)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) %s (%s))", ls, node.Operator, rs), kind: sqlExprBool}, nil
	case "&&", "and":
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) AND (%s))", asBoolSQL(left), asBoolSQL(right)), kind: sqlExprBool}, nil
	case "||", "or":
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) OR (%s))", asBoolSQL(left), asBoolSQL(right)), kind: sqlExprBool}, nil
	default:
		return sqlCompiledNode{}, fmt.Errorf("%w: unsupported binary operator %q", ErrSQLPushdownUnsupported, node.Operator)
	}
}

func (c *sqlPushdownCompiler) compileCall(node *ast.CallNode) (sqlCompiledNode, error) {
	fnIdent, ok := node.Callee.(*ast.IdentifierNode)
	if !ok {
		return sqlCompiledNode{}, fmt.Errorf("%w: method/dynamic calls not supported in SQL pushdown", ErrSQLPushdownUnsupported)
	}
	fn := strings.ToUpper(strings.TrimSpace(fnIdent.Value))

	// Explicitly reject non-deterministic / external-dependency functions before compiling arguments.
	switch fn {
	case "NOW", "TODAY", "FX", "DATEDIFF", "DATEADD", "YEAR", "MONTH", "DAY", "SUM", "AVG", "COUNT":
		return sqlCompiledNode{}, fmt.Errorf("%w: function %s requires Track B", ErrSQLPushdownUnsupported, fn)
	}

	args := make([]sqlCompiledNode, len(node.Arguments))
	for i, argNode := range node.Arguments {
		compiled, err := c.compileNode(argNode)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		args[i] = compiled
	}

	switch fn {
	case "ROUND":
		if len(args) == 1 {
			return sqlCompiledNode{sql: fmt.Sprintf("ROUND((%s)::numeric)::double precision", args[0].sql), kind: FieldSQLExprNumeric}, nil
		}
		if len(args) == 2 {
			return sqlCompiledNode{
				sql:  fmt.Sprintf("ROUND((%s)::numeric, (%s)::integer)::double precision", args[0].sql, args[1].sql),
				kind: FieldSQLExprNumeric,
			}, nil
		}
		return sqlCompiledNode{}, fmt.Errorf("%w: ROUND expects 1 or 2 args", ErrFormulaInvalid)
	case "ABS":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: ABS expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("ABS((%s)::double precision)", args[0].sql), kind: FieldSQLExprNumeric}, nil
	case "CEIL", "CEILING":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: CEIL expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("CEIL((%s)::double precision)", args[0].sql), kind: FieldSQLExprNumeric}, nil
	case "FLOOR":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: FLOOR expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("FLOOR((%s)::double precision)", args[0].sql), kind: FieldSQLExprNumeric}, nil
	case "COALESCE":
		if len(args) < 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: COALESCE expects >= 1 arg", ErrFormulaInvalid)
		}
		targetKind := FieldSQLExprNumeric
		hasNonNil := false
		for _, a := range args {
			if a.isNil {
				continue
			}
			if !hasNonNil {
				targetKind = a.kind
				hasNonNil = true
			} else if a.kind != targetKind {
				targetKind = FieldSQLExprText
			}
		}
		if !hasNonNil {
			return sqlCompiledNode{sql: "NULL::text", kind: FieldSQLExprText, isNil: true}, nil
		}
		parts := make([]string, len(args))
		for i, a := range args {
			if a.isNil {
				switch targetKind {
				case FieldSQLExprNumeric:
					parts[i] = "NULL::double precision"
				case sqlExprBool:
					parts[i] = "NULL::boolean"
				default:
					parts[i] = "NULL::text"
				}
				continue
			}
			switch targetKind {
			case FieldSQLExprNumeric:
				parts[i] = fmt.Sprintf("(%s)::double precision", a.sql)
			case sqlExprBool:
				parts[i] = asBoolSQL(a)
			case FieldSQLExprDate:
				parts[i] = a.sql
			default:
				tSQL, err := c.ensureImmutableText(a)
				if err != nil {
					return sqlCompiledNode{}, err
				}
				parts[i] = tSQL
			}
		}
		return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(%s)", strings.Join(parts, ", ")), kind: targetKind}, nil
	case "UPPER":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: UPPER expects 1 arg", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("UPPER(COALESCE(%s, ''))", tSQL), kind: FieldSQLExprText}, nil
	case "LOWER":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: LOWER expects 1 arg", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("LOWER(COALESCE(%s, ''))", tSQL), kind: FieldSQLExprText}, nil
	case "TRIM":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: TRIM expects 1 arg", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("BTRIM(COALESCE(%s, ''))", tSQL), kind: FieldSQLExprText}, nil
	case "CONCAT":
		// Use PG17 IMMUTABLE text concatenation operator `||` instead of STABLE `CONCAT(VARIADIC "any")`
		// so generated columns `GENERATED ALWAYS AS (...) STORED` never fail PG 42P17 immutability checks.
		if len(args) == 0 {
			return sqlCompiledNode{sql: "''::text", kind: FieldSQLExprText}, nil
		}
		parts := make([]string, len(args))
		for i, a := range args {
			tSQL, err := c.ensureImmutableText(a)
			if err != nil {
				return sqlCompiledNode{}, err
			}
			parts[i] = fmt.Sprintf("COALESCE(%s, '')", tSQL)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("(%s)", strings.Join(parts, " || ")), kind: FieldSQLExprText}, nil
	case "LEFT":
		if len(args) != 2 {
			return sqlCompiledNode{}, fmt.Errorf("%w: LEFT expects 2 args", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("LEFT(COALESCE(%s, ''), GREATEST(0, COALESCE((%s)::integer, 0)))", tSQL, args[1].sql),
			kind: FieldSQLExprText,
		}, nil
	case "RIGHT":
		if len(args) != 2 {
			return sqlCompiledNode{}, fmt.Errorf("%w: RIGHT expects 2 args", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("RIGHT(COALESCE(%s, ''), GREATEST(0, COALESCE((%s)::integer, 0)))", tSQL, args[1].sql),
			kind: FieldSQLExprText,
		}, nil
	case "REPLACE":
		if len(args) != 3 {
			return sqlCompiledNode{}, fmt.Errorf("%w: REPLACE expects 3 args", ErrFormulaInvalid)
		}
		s0, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		s1, err := c.ensureImmutableText(args[1])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		s2, err := c.ensureImmutableText(args[2])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("REPLACE(COALESCE(%s, ''), COALESCE(%s, ''), COALESCE(%s, ''))", s0, s1, s2),
			kind: FieldSQLExprText,
		}, nil
	case "EMPTY":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: EMPTY expects 1 arg", ErrFormulaInvalid)
		}
		if args[0].kind == FieldSQLExprNumeric {
			return sqlCompiledNode{sql: fmt.Sprintf("((%s) IS NULL)", args[0].sql), kind: sqlExprBool}, nil
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("(COALESCE(%s, '') = '')", tSQL), kind: sqlExprBool}, nil
	case "IF":
		if len(args) != 3 {
			return sqlCompiledNode{}, fmt.Errorf("%w: IF expects 3 args", ErrFormulaInvalid)
		}
		ts, fs, kind, err := c.unifyBranches(args[1], args[2])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("(CASE WHEN %s THEN %s ELSE %s END)", asBoolSQL(args[0]), ts, fs),
			kind: kind,
		}, nil
	case "MAX":
		if len(args) < 2 {
			return sqlCompiledNode{}, fmt.Errorf("%w: MAX expects >= 2 args for SQL pushdown", ErrSQLPushdownUnsupported)
		}
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = fmt.Sprintf("(%s)::double precision", a.sql)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("GREATEST(%s)", strings.Join(parts, ", ")), kind: FieldSQLExprNumeric}, nil
	case "MIN":
		if len(args) < 2 {
			return sqlCompiledNode{}, fmt.Errorf("%w: MIN expects >= 2 args for SQL pushdown", ErrSQLPushdownUnsupported)
		}
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = fmt.Sprintf("(%s)::double precision", a.sql)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("LEAST(%s)", strings.Join(parts, ", ")), kind: FieldSQLExprNumeric}, nil
	case "LEN", "LENGTH":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: LEN expects 1 arg", ErrFormulaInvalid)
		}
		tSQL, err := c.ensureImmutableText(args[0])
		if err != nil {
			return sqlCompiledNode{}, err
		}
		return sqlCompiledNode{sql: fmt.Sprintf("char_length(COALESCE(%s, ''))::double precision", tSQL), kind: FieldSQLExprNumeric}, nil
	default:
		return sqlCompiledNode{}, fmt.Errorf("%w: function %s requires Track B", ErrSQLPushdownUnsupported, fn)
	}
}

func asBoolSQL(n sqlCompiledNode) string {
	if n.isNil {
		return "FALSE"
	}
	if n.kind == sqlExprBool {
		return n.sql
	}
	if n.kind == FieldSQLExprNumeric {
		return fmt.Sprintf("(COALESCE((%s)::double precision, 0) <> 0)", n.sql)
	}
	return fmt.Sprintf("(COALESCE((%s)::text, '') <> '')", n.sql)
}
