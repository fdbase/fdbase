package policy

import (
	"fmt"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// CompileOSPWithOptions compiles an OSP `rowFilter` expression with extended options such as
// custom JSONB column name, table alias, and physical column remapping.
func CompileOSPWithOptions(
	expr string,
	opts CompileOptions,
	principal extsdk.Principal,
) (CompiledOSP, error) {
	dialect := opts.Dialect
	if dialect == "" {
		dialect = DialectJSONB
	}
	if !IsValidDialect(dialect) {
		return CompiledOSP{}, fmt.Errorf("%w: unsupported dialect %q", ErrPolicyViolation, dialect)
	}

	jsonbCol := strings.TrimSpace(opts.JSONBColumn)
	if dialect == DialectJSONB {
		if jsonbCol == "" {
			jsonbCol = defaultJSONBCol
		}
		if !isSafeJSONBColIdent(jsonbCol) {
			return CompiledOSP{}, fmt.Errorf("%w: unsafe jsonb column identifier %q", ErrPolicyViolation, jsonbCol)
		}
	}

	tableAlias := strings.TrimSpace(opts.TableAlias)
	if tableAlias != "" && !extsdk.IsValidOntologyIdent(tableAlias) {
		return CompiledOSP{}, fmt.Errorf("%w: unsafe table alias %q", ErrPolicyViolation, tableAlias)
	}

	if strings.TrimSpace(expr) == "" {
		return CompiledOSP{SQL: "TRUE", AlwaysTrue: true}, nil
	}

	offset := opts.ArgOffset
	if offset < 0 {
		offset = 0
	}

	node, err := parsePolicyAST(expr)
	if err != nil {
		return CompiledOSP{}, err
	}

	c := &sqlCompiler{
		dialect:    dialect,
		principal:  principal,
		fieldTypes: opts.FieldTypes,
		columnMap:  opts.ColumnMap,
		jsonbCol:   jsonbCol,
		tableAlias: tableAlias,
		nextArg:    offset + 1,
		refProps:   make(map[string]struct{}),
	}
	frag, err := c.compileBool(node)
	if err != nil {
		return CompiledOSP{}, err
	}

	refs := make([]string, 0, len(c.refProps))
	for k := range c.refProps {
		refs = append(refs, k)
	}
	sort.Strings(refs)

	return CompiledOSP{
		SQL:             frag.sql,
		Args:            c.args,
		AlwaysTrue:      frag.isConst && frag.constVal,
		AlwaysFalse:     frag.isConst && !frag.constVal,
		ReferencedProps: refs,
	}, nil
}

// --- Dual-Dialect SQL Compiler ---

func isSafeJSONBColIdent(col string) bool {
	if len(col) == 0 || len(col) > 64 {
		return false
	}
	parts := strings.Split(col, ".")
	if len(parts) > 2 {
		return false
	}
	for _, part := range parts {
		if !extsdk.IsValidOntologyIdent(part) {
			return false
		}
	}
	return true
}

type sqlBoolFrag struct {
	sql      string
	isConst  bool
	constVal bool
}

type resolvedField struct {
	prop      string
	fieldType string // normalized lowercase type name
	sqlRef    string // DialectJSONB: "(data->>'fld_x')"; DialectPhysical: "\"fld_x\"" or "r.\"fld_x\""
}

type sqlCompiler struct {
	dialect    Dialect
	principal  extsdk.Principal
	fieldTypes map[string]string
	columnMap  map[string]string
	jsonbCol   string
	tableAlias string
	nextArg    int
	args       []any
	refProps   map[string]struct{}
}

func (c *sqlCompiler) addArg(v any) string {
	idx := c.nextArg
	c.nextArg++
	c.args = append(c.args, v)
	return fmt.Sprintf("$%d", idx)
}

func (c *sqlCompiler) resolveObjectField(n *polPathNode) (resolvedField, error) {
	if n == nil || n.root != "object" || len(n.segs) != 1 {
		return resolvedField{}, fmt.Errorf("%w: SQL OSP supports top-level object.<property> references", ErrPolicyViolation)
	}
	prop := n.segs[0]
	if !extsdk.IsValidOntologyIdent(prop) {
		return resolvedField{}, fmt.Errorf("%w: unsafe object property %q", ErrPolicyViolation, prop)
	}

	var fieldType string
	if c.fieldTypes != nil {
		ft, ok := c.fieldTypes[prop]
		if !ok {
			return resolvedField{}, fmt.Errorf("%w: unknown object property %q in rowFilter", ErrPolicyViolation, prop)
		}
		fieldType = strings.ToLower(strings.TrimSpace(ft))
	}

	c.refProps[prop] = struct{}{}

	if c.dialect == DialectPhysical {
		colName := prop
		if mapped, ok := c.columnMap[prop]; ok && mapped != "" {
			colName = mapped
		}
		if !extsdk.IsValidOntologyIdent(colName) {
			return resolvedField{}, fmt.Errorf("%w: unsafe physical column %q for property %q", ErrPolicyViolation, colName, prop)
		}
		sqlRef := fmt.Sprintf("%q", colName)
		if c.tableAlias != "" {
			sqlRef = fmt.Sprintf("%s.%q", c.tableAlias, colName)
		}
		return resolvedField{prop: prop, fieldType: fieldType, sqlRef: sqlRef}, nil
	}

	// DialectJSONB: prop is ^[a-z][a-z0-9_]{0,63}$ and jsonbCol is validated safe identifier.
	return resolvedField{
		prop:      prop,
		fieldType: fieldType,
		sqlRef:    fmt.Sprintf("(%s->>'%s')", c.jsonbCol, prop),
	}, nil
}

func (c *sqlCompiler) nodeReferencesObject(node polNode) bool {
	switch n := node.(type) {
	case *polPathNode:
		return n.root == "object"
	case *polListNode:
		for _, item := range n.items {
			if c.nodeReferencesObject(item) {
				return true
			}
		}
		return false
	case *polNotNode:
		return c.nodeReferencesObject(n.inner)
	case *polLogicNode:
		return c.nodeReferencesObject(n.left) || c.nodeReferencesObject(n.right)
	case *polCmpNode:
		return c.nodeReferencesObject(n.left) || c.nodeReferencesObject(n.right)
	default:
		return false
	}
}

func (c *sqlCompiler) compileBool(node polNode) (sqlBoolFrag, error) {
	// Constant-fold any subtree that depends only on principal.* and literals.
	if !c.nodeReferencesObject(node) {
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
		f, err := c.resolveObjectField(n)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if c.dialect == DialectPhysical && isBooleanFieldType(f.fieldType) {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS TRUE)", f.sqlRef)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = 'true')", f.sqlRef)}, nil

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
		f, err := c.resolveObjectField(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rv, err := evalPolicyNode(n.right, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		return c.compileFieldVsConst(f, n.op, n.negated, rv)
	}

	// Case 2: <const/principal> <op> object.prop (flip comparison for ==, !=, <, <=, >, >=).
	if !leftIsObj && rightIsObj && n.op != tokIn {
		f, err := c.resolveObjectField(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		lv, err := evalPolicyNode(n.left, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		flipped := flipCompareOp(n.op)
		return c.compileFieldVsConst(f, flipped, n.negated, lv)
	}

	// Case 3: object.prop1 <op> object.prop2
	if leftIsObj && rightIsObj && (n.op == tokEq || n.op == tokNeq) {
		lf, err := c.resolveObjectField(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rf, err := c.resolveObjectField(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		sqlOp := "="
		if n.op == tokNeq {
			sqlOp = "<>"
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", lf.sqlRef, sqlOp, rf.sqlRef)}, nil
	}

	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported comparison form in OSP SQL compiler", ErrPolicyViolation)
}

func (c *sqlCompiler) compileFieldVsConst(f resolvedField, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	if c.dialect == DialectPhysical {
		return c.compilePhysicalFieldVsConst(f, op, negated, rv)
	}
	return c.compileJSONBFieldVsConst(f, op, negated, rv)
}

func (c *sqlCompiler) compileJSONBFieldVsConst(f resolvedField, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	col := f.sqlRef
	isCurrency := f.fieldType == "currency"
	amtExpr := fmt.Sprintf("(%s->'%s'->>'amount')", c.jsonbCol, f.prop)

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
			if isCurrency {
				return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision = %s WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision = %s ELSE FALSE END)", col, col, ph, amtExpr, amtExpr, ph)}, nil
			}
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
			if isCurrency {
				return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision <> %s WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision <> %s ELSE TRUE END)", col, col, ph, amtExpr, amtExpr, ph)}, nil
			}
			return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision <> %s ELSE TRUE END)", col, col, ph)}, nil
		}
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, ph)}, nil

	case tokLt, tokLte, tokGt, tokGte:
		if rv == nil {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		sqlOp := orderedSQLOp(op)
		if num, ok := toFloat64(rv); ok {
			ph := c.addArg(num)
			if isCurrency {
				return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision %s %s WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision %s %s ELSE FALSE END)", col, col, sqlOp, ph, amtExpr, amtExpr, sqlOp, ph)}, nil
			}
			return sqlBoolFrag{sql: fmt.Sprintf("(CASE WHEN %s ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (%s)::double precision %s %s ELSE FALSE END)", col, col, sqlOp, ph)}, nil
		}
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", col, sqlOp, ph)}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalFieldVsConst(f resolvedField, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	col := f.sqlRef

	// Handle NULL equality/inequality uniformly across all physical column types.
	if rv == nil {
		switch op {
		case tokEq:
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL)", col)}, nil
		case tokNeq:
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT NULL)", col)}, nil
		case tokIn:
			if negated {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		case tokLt, tokLte, tokGt, tokGte:
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
	}

	switch {
	case f.fieldType == "currency":
		return c.compilePhysicalCurrency(col, op, negated, rv)
	case isNumericFieldType(f.fieldType):
		return c.compilePhysicalNumeric(col, op, negated, rv)
	case isBooleanFieldType(f.fieldType):
		return c.compilePhysicalBoolean(col, op, negated, rv)
	case isTemporalFieldType(f.fieldType):
		return c.compilePhysicalTemporal(col, f.fieldType, op, negated, rv)
	case isJSONBArrayFieldType(f.fieldType):
		return c.compilePhysicalJSONBArray(col, op, negated, rv)
	case isArrayFieldType(f.fieldType):
		return c.compilePhysicalArray(col, op, negated, rv)
	default:
		return c.compilePhysicalText(col, op, negated, rv)
	}
}

func (c *sqlCompiler) compilePhysicalCurrency(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	// Tier-2 physical currency columns are JSONB storing either a scalar JSON number or {"amount": N, "currency": "..."}.
	numExpr := fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s)->'amount'))", col, col)
	return c.compilePhysicalNumeric(numExpr, op, negated, rv)
}

func (c *sqlCompiler) compilePhysicalNumeric(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	switch op {
	case tokIn:
		nums := toFloat64Slice(rv)
		if len(nums) == 0 {
			if negated {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(nums)
		if negated {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::double precision[])))", col, col, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::double precision[]))", col, ph)}, nil
	case tokEq:
		num, ok := toFloat64OrNumericString(rv)
		if !ok {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(num)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", col, ph)}, nil
	case tokNeq:
		num, ok := toFloat64OrNumericString(rv)
		if !ok {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		ph := c.addArg(num)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, ph)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		num, ok := toFloat64OrNumericString(rv)
		if !ok {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(num)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", col, orderedSQLOp(op), ph)}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported numeric comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalBoolean(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	switch op {
	case tokIn:
		bools := toBoolSlice(rv)
		if len(bools) == 0 {
			if negated {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(bools)
		if negated {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::boolean[])))", col, col, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::boolean[]))", col, ph)}, nil
	case tokEq:
		b, ok := toBoolValue(rv)
		if !ok {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(b)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", col, ph)}, nil
	case tokNeq:
		b, ok := toBoolValue(rv)
		if !ok {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		ph := c.addArg(b)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, ph)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported boolean comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalTemporal(col, fieldType string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	castType := "timestamptz"
	if fieldType == "date" {
		castType = "date"
	}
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
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::%s[])))", col, col, ph, castType)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::%s[]))", col, ph, castType)}, nil
	case tokEq:
		s, ok := rv.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s::%s)", col, ph, castType)}, nil
	case tokNeq:
		s, ok := rv.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s::%s)", col, col, ph, castType)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		s, ok := rv.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s::%s)", col, orderedSQLOp(op), ph, castType)}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported temporal comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalJSONBArray(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	// Tier-2 multi_select/link/attachment columns are PG17 JSONB (GIN-indexed), so use ?| and ? operators.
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
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s ?| %s::text[]))", col, col, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s ?| %s::text[])", col, ph)}, nil
	case tokEq:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s ? %s)", col, ph)}, nil
	case tokNeq:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s ? %s))", col, col, ph)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported jsonb array comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalArray(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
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
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s && %s::text[]))", col, col, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s && %s::text[])", col, ph)}, nil
	case tokEq:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s))", ph, col)}, nil
	case tokNeq:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s)))", col, ph, col)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported array comparison operator", ErrPolicyViolation)
}

func (c *sqlCompiler) compilePhysicalText(col string, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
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
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", col, ph)}, nil
	case tokNeq:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", col, col, ph)}, nil
	case tokLt, tokLte, tokGt, tokGte:
		ph := c.addArg(fmt.Sprint(rv))
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", col, orderedSQLOp(op), ph)}, nil
	}
	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported text comparison operator", ErrPolicyViolation)
}

func orderedSQLOp(op polTokKind) string {
	switch op {
	case tokLt:
		return "<"
	case tokLte:
		return "<="
	case tokGt:
		return ">"
	case tokGte:
		return ">="
	default:
		return "="
	}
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

// StorageColumnKind categorizes a logical field type into its canonical storage-aware OSP SQL kind.
type StorageColumnKind string

const (
	StorageColumnText       StorageColumnKind = "text"
	StorageColumnNumeric    StorageColumnKind = "numeric"
	StorageColumnCurrency   StorageColumnKind = "currency"
	StorageColumnBoolean    StorageColumnKind = "boolean"
	StorageColumnTemporal   StorageColumnKind = "temporal"
	StorageColumnJSONBArray StorageColumnKind = "jsonb_array"
	StorageColumnArray      StorageColumnKind = "array"
)

// NormalizeStorageFieldType maps table/ontology/discovery field type names into canonical
// OSP policy field type identifiers understood consistently by both DialectJSONB and DialectPhysical.
func NormalizeStorageFieldType(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "number", "float", "numeric", "percent", "rating":
		return "number"
	case "integer", "int", "auto_number":
		return "integer"
	case "currency":
		return "currency"
	case "boolean", "bool", "checkbox":
		return "boolean"
	case "date":
		return "date"
	case "datetime", "timestamp", "timestamptz", "created_time", "updated_time":
		return "datetime"
	case "single_select":
		return "single_select"
	case "multi_select":
		return "multi_select"
	case "link", "object_ref":
		return "link"
	case "attachment":
		return "attachment"
	case "text[]", "string_list":
		return "text[]"
	default:
		return "text"
	}
}

// ClassifyFieldType classifies a field type into its canonical storage-aware OSP comparison kind.
func ClassifyFieldType(raw string) StorageColumnKind {
	t := NormalizeStorageFieldType(raw)
	switch {
	case t == "currency":
		return StorageColumnCurrency
	case isNumericFieldType(t):
		return StorageColumnNumeric
	case isBooleanFieldType(t):
		return StorageColumnBoolean
	case isTemporalFieldType(t):
		return StorageColumnTemporal
	case isJSONBArrayFieldType(t):
		return StorageColumnJSONBArray
	case isArrayFieldType(t):
		return StorageColumnArray
	default:
		return StorageColumnText
	}
}

// BuildStorageCompileOptions constructs a unified storage-aware CompileOptions for either
// Tier-1 JSONB (`isPhysical == false`) or Tier-2 strongly-typed physical storage (`isPhysical == true`).
func BuildStorageCompileOptions(
	isPhysical bool,
	fieldTypes map[string]string,
	columnMap map[string]string,
	tableAlias string,
	argOffset int,
) CompileOptions {
	normTypes := make(map[string]string, len(fieldTypes))
	for k, v := range fieldTypes {
		normTypes[k] = NormalizeStorageFieldType(v)
	}
	opts := CompileOptions{
		Dialect:     DialectJSONB,
		JSONBColumn: defaultJSONBCol,
		TableAlias:  strings.TrimSpace(tableAlias),
		FieldTypes:  normTypes,
		ArgOffset:   argOffset,
	}
	if isPhysical {
		opts.Dialect = DialectPhysical
		opts.JSONBColumn = ""
		if len(columnMap) > 0 {
			cp := make(map[string]string, len(columnMap))
			for k, v := range columnMap {
				cp[k] = v
			}
			opts.ColumnMap = cp
		}
	}
	return opts
}

func isNumericFieldType(t string) bool {
	switch t {
	case "number", "integer", "int", "float", "numeric", "currency", "percent", "rating", "auto_number":
		return true
	default:
		return false
	}
}

func isBooleanFieldType(t string) bool {
	switch t {
	case "boolean", "bool", "checkbox":
		return true
	default:
		return false
	}
}

func isTemporalFieldType(t string) bool {
	switch t {
	case "date", "datetime", "timestamp", "timestamptz":
		return true
	default:
		return false
	}
}

func isJSONBArrayFieldType(t string) bool {
	switch t {
	case "multi_select", "link", "attachment":
		return true
	default:
		return false
	}
}

func isArrayFieldType(t string) bool {
	switch t {
	case "text[]", "string_list":
		return true
	default:
		return false
	}
}
