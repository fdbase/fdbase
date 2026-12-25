package tables

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/expr-lang/expr/ast"
	"github.com/expr-lang/expr/parser"
)

// ErrSQLPushdownUnsupported signals that a formula cannot be compiled into Track A SQL pushdown
// (e.g., cross-table lookup/rollup, FX(), unsupported function) and must gracefully fall back to Track B.
var ErrSQLPushdownUnsupported = errors.New("tables: formula requires Track B sandbox evaluation")

// SQLPushdownResult holds a compiled safe PostgreSQL 17 expression for a same-row scalar formula.
type SQLPushdownResult struct {
	SQL        string
	ReturnKind FieldSQLExprKind // numeric | text | date
	Referenced []string         // referenced field_keys
}

type sqlCompiledNode struct {
	sql  string
	kind FieldSQLExprKind // numeric | text | date | "bool"
}

const sqlExprBool FieldSQLExprKind = "bool"

// CompileFormulaToSQL compiles a deterministic same-row scalar formula into a whitelisted
// PostgreSQL 17 SQL expression (Track A). Returns ErrSQLPushdownUnsupported when any construct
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
	retKind := compiled.kind
	if retKind == sqlExprBool {
		retKind = FieldSQLExprText
	}
	return SQLPushdownResult{
		SQL:        compiled.sql,
		ReturnKind: retKind,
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
		return sqlCompiledNode{sql: "auto_number::double precision", kind: FieldSQLExprNumeric}, nil
	}
	f, ok := c.byKey[ident]
	if !ok {
		f, ok = c.byName[ident]
	}
	if !ok {
		return sqlCompiledNode{}, fmt.Errorf("%w: unknown identifier %q", ErrSQLPushdownUnsupported, ident)
	}
	// Cross-table / computed / AI fields stay on Track B so multi-stage DAG ordering is preserved.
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
		switch NormalizeFieldType(f.Type) {
		case FieldTypeNumber, FieldTypePercent, FieldTypeAutoNumber:
			return sqlCompiledNode{sql: fmt.Sprintf("(%s)::double precision", f.PhysicalCol), kind: FieldSQLExprNumeric}, nil
		case FieldTypeCurrency:
			return sqlCompiledNode{
				sql:  fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", f.PhysicalCol, f.PhysicalCol),
				kind: FieldSQLExprNumeric,
			}, nil
		case FieldTypeCheckbox:
			return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(%s, false)", f.PhysicalCol), kind: sqlExprBool}, nil
		case FieldTypeDate, FieldTypeDateTime:
			expr, _ := physicalFieldExpr(f)
			return sqlCompiledNode{sql: expr, kind: FieldSQLExprDate}, nil
		default:
			return sqlCompiledNode{sql: fmt.Sprintf("COALESCE((%s)::text, '')", f.PhysicalCol), kind: FieldSQLExprText}, nil
		}
	}

	// Tier-1 JSONB (or Tier-2 _extra overflow).
	if NormalizeFieldType(f.Type) == FieldTypeCheckbox {
		col := "data"
		if c.storageTier == StorageTierPhysical {
			col = physicalOverflowCol
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("COALESCE((%s ->> '%s')::boolean, false)", col, f.FieldKey),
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
		return sqlCompiledNode{sql: "NULL", kind: FieldSQLExprText}, nil
	case *ast.StringNode:
		escaped := strings.ReplaceAll(node.Value, "'", "''")
		return sqlCompiledNode{sql: "'" + escaped + "'", kind: FieldSQLExprText}, nil
	case *ast.IdentifierNode:
		return c.resolveField(node.Value)
	case *ast.UnaryNode:
		inner, err := c.compileNode(node.Node)
		if err != nil {
			return sqlCompiledNode{}, err
		}
		switch node.Operator {
		case "-":
			return sqlCompiledNode{sql: fmt.Sprintf("(-(%s))", inner.sql), kind: FieldSQLExprNumeric}, nil
		case "+":
			return sqlCompiledNode{sql: fmt.Sprintf("(+(%s))", inner.sql), kind: FieldSQLExprNumeric}, nil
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
		return sqlCompiledNode{
			sql:  fmt.Sprintf("(CASE WHEN %s THEN %s ELSE %s END)", asBoolSQL(cond), tExpr.sql, fExpr.sql),
			kind: tExpr.kind,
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
			return sqlCompiledNode{
				sql:  fmt.Sprintf("(COALESCE((%s)::text, '') || COALESCE((%s)::text, ''))", left.sql, right.sql),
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
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) = (%s))", left.sql, right.sql), kind: sqlExprBool}, nil
	case "!=":
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) <> (%s))", left.sql, right.sql), kind: sqlExprBool}, nil
	case "<", "<=", ">", ">=":
		return sqlCompiledNode{sql: fmt.Sprintf("((%s) %s (%s))", left.sql, node.Operator, right.sql), kind: sqlExprBool}, nil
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
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = a.sql
		}
		return sqlCompiledNode{sql: fmt.Sprintf("COALESCE(%s)", strings.Join(parts, ", ")), kind: args[0].kind}, nil
	case "UPPER":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: UPPER expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("UPPER((%s)::text)", args[0].sql), kind: FieldSQLExprText}, nil
	case "LOWER":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: LOWER expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("LOWER((%s)::text)", args[0].sql), kind: FieldSQLExprText}, nil
	case "TRIM":
		if len(args) != 1 {
			return sqlCompiledNode{}, fmt.Errorf("%w: TRIM expects 1 arg", ErrFormulaInvalid)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("BTRIM((%s)::text)", args[0].sql), kind: FieldSQLExprText}, nil
	case "CONCAT":
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = fmt.Sprintf("COALESCE((%s)::text, '')", a.sql)
		}
		return sqlCompiledNode{sql: fmt.Sprintf("CONCAT(%s)", strings.Join(parts, ", ")), kind: FieldSQLExprText}, nil
	case "IF":
		if len(args) != 3 {
			return sqlCompiledNode{}, fmt.Errorf("%w: IF expects 3 args", ErrFormulaInvalid)
		}
		return sqlCompiledNode{
			sql:  fmt.Sprintf("(CASE WHEN %s THEN %s ELSE %s END)", asBoolSQL(args[0]), args[1].sql, args[2].sql),
			kind: args[1].kind,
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
		return sqlCompiledNode{sql: fmt.Sprintf("char_length(COALESCE((%s)::text, ''))::double precision", args[0].sql), kind: FieldSQLExprNumeric}, nil
	default:
		return sqlCompiledNode{}, fmt.Errorf("%w: function %s requires Track B", ErrSQLPushdownUnsupported, fn)
	}
}

func asBoolSQL(n sqlCompiledNode) string {
	if n.kind == sqlExprBool {
		return n.sql
	}
	if n.kind == FieldSQLExprNumeric {
		return fmt.Sprintf("(COALESCE((%s)::double precision, 0) <> 0)", n.sql)
	}
	return fmt.Sprintf("(COALESCE((%s)::text, '') <> '')", n.sql)
}
