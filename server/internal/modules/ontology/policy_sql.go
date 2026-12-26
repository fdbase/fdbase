package ontology

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ErrUnsupportedOSPSQL indicates a valid OSP expression uses a construct that cannot be
// compiled to a Tier-1 SQL WHERE predicate and must fall back safely to in-memory evaluation.
var ErrUnsupportedOSPSQL = errors.New("ontology: unsupported OSP construct for SQL pushdown")

const (
	maxGINStringBytes = 512
	maxGINInValues    = 32
)

// reISOUTCLiteral matches the exact grammar accepted by PG17 IMMUTABLE helper `fdbase_jsonb_iso_utc`.
var reISOUTCLiteral = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z)?$`)

// --- OSP & Filter Index-Aligned Parameterized SQL Compiler (Tier 1) ---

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

// CompileOSPSQL compiles a restricted OSP `rowFilter` expression into a strictly parameterized,
// index-aligned PostgreSQL 17 WHERE predicate over `jsonbCol` (e.g. `data` or `payload_jsonb`).
//
// Tier-1 Index Alignment & Red-Team Safety Invariants:
//   - Emits `data @> $N::jsonb` (hitting `idx_tr_data_gin`) STRICTLY for positive (non-negated)
//     equality/`in` predicates on strictly typed string/enum/uuid/boolean properties on `native_table` (`data`).
//   - Emits `fdbase_jsonb_num` / `fdbase_jsonb_text` / `fdbase_jsonb_iso_utc` for ALL negated
//     predicates (`!=`, `not in`, any subtree under `NOT`), numeric/currency/date/mixed properties,
//     range comparisons (`<`, `<=`, `>`, `>=`), and `external_projection` (`payload_jsonb`),
//     aligning with PG17 partial B-Tree expression indexes and preserving `policyValuesEqual` coercion.
//   - All principal.* values are statically resolved and bound via `$N` placeholders (zero interpolation).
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
	return compileOSPSQLFromASTWithPK(node, principal, allowedProps, "", jsonbCol, startArgIdx)
}

func compileOSPSQLFromASTWithPK(
	node polNode,
	principal extsdk.Principal,
	allowedProps map[string]extsdk.PropertyDef,
	primaryKey string,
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
		primaryKey:   strings.TrimSpace(primaryKey),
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

type sqlPropTarget struct {
	prop           string
	hasDef         bool
	def            extsdk.PropertyDef
	isDirectColumn bool
	directColumn   string
	isPrimaryKey   bool
}

type sqlCompiler struct {
	principal    extsdk.Principal
	allowedProps map[string]extsdk.PropertyDef
	primaryKey   string
	jsonbCol     string
	nextArg      int
	args         []any
	refProps     map[string]struct{}
	underNot     bool
}

func (c *sqlCompiler) addArg(v any) string {
	idx := c.nextArg
	c.nextArg++
	c.args = append(c.args, v)
	return fmt.Sprintf("$%d", idx)
}

func (c *sqlCompiler) resolvePropTarget(n *polPathNode) (sqlPropTarget, error) {
	if n == nil || n.root != "object" {
		return sqlPropTarget{}, fmt.Errorf("%w: SQL OSP supports object.<property> references", ErrPolicyViolation)
	}
	if len(n.segs) != 1 {
		for _, seg := range n.segs {
			if !extsdk.IsValidOntologyIdent(seg) {
				return sqlPropTarget{}, fmt.Errorf("%w: unsafe object property %q", ErrPolicyViolation, seg)
			}
		}
		if len(c.allowedProps) > 0 && len(n.segs) > 0 {
			if _, ok := c.allowedProps[n.segs[0]]; !ok {
				return sqlPropTarget{}, fmt.Errorf("%w: unknown object property %q in rowFilter", ErrPolicyViolation, n.segs[0])
			}
		}
		return sqlPropTarget{}, fmt.Errorf("%w: nested object path %q requires in-memory OSP evaluation", ErrUnsupportedOSPSQL, strings.Join(n.segs, "."))
	}
	prop := n.segs[0]
	if !extsdk.IsValidOntologyIdent(prop) {
		return sqlPropTarget{}, fmt.Errorf("%w: unsafe object property %q", ErrPolicyViolation, prop)
	}
	var (
		pd     extsdk.PropertyDef
		hasDef bool
	)
	if len(c.allowedProps) > 0 {
		var ok bool
		pd, ok = c.allowedProps[prop]
		if !ok {
			return sqlPropTarget{}, fmt.Errorf("%w: unknown object property %q in rowFilter", ErrPolicyViolation, prop)
		}
		hasDef = true
	}
	c.refProps[prop] = struct{}{}
	t := sqlPropTarget{
		prop:   prop,
		hasDef: hasDef,
		def:    pd,
	}
	if prop == "source_pk" && c.jsonbCol == "payload_jsonb" {
		t.isDirectColumn = true
		t.directColumn = "p.source_pk"
	} else if c.primaryKey != "" && prop == c.primaryKey && (c.jsonbCol == "data" || c.jsonbCol == "payload_jsonb") {
		t.isPrimaryKey = true
	}
	return t, nil
}

func (c *sqlCompiler) primaryKeyFallbackColumn() string {
	if c.jsonbCol == "payload_jsonb" {
		return "p.source_pk"
	}
	return "id::text"
}

func (c *sqlCompiler) propJSONExpr(t sqlPropTarget) string {
	return fmt.Sprintf("%s -> '%s'", c.jsonbCol, t.prop)
}

func (c *sqlCompiler) propRawTextExpr(t sqlPropTarget) string {
	if t.isDirectColumn {
		return t.directColumn
	}
	if t.isPrimaryKey {
		return fmt.Sprintf("COALESCE((%s->>'%s'), %s)", c.jsonbCol, t.prop, c.primaryKeyFallbackColumn())
	}
	return fmt.Sprintf("(%s->>'%s')", c.jsonbCol, t.prop)
}

func (c *sqlCompiler) propTextExpr(t sqlPropTarget, maxValLen int) string {
	if t.isDirectColumn {
		return t.directColumn
	}
	if t.isPrimaryKey {
		if maxValLen > maxGINStringBytes {
			return fmt.Sprintf("COALESCE((%s->>'%s'), %s)", c.jsonbCol, t.prop, c.primaryKeyFallbackColumn())
		}
		return fmt.Sprintf("COALESCE(fdbase_jsonb_text(%s), %s)", c.propJSONExpr(t), c.primaryKeyFallbackColumn())
	}
	if maxValLen > maxGINStringBytes {
		return fmt.Sprintf("(%s->>'%s')", c.jsonbCol, t.prop)
	}
	if t.hasDef && t.def.Type == extsdk.PropTypeCurrency {
		je := c.propJSONExpr(t)
		return fmt.Sprintf("COALESCE(fdbase_jsonb_text(%s), fdbase_jsonb_text((%s) -> 'amount'))", je, je)
	}
	return fmt.Sprintf("fdbase_jsonb_text(%s)", c.propJSONExpr(t))
}

func (c *sqlCompiler) propNumExpr(t sqlPropTarget) string {
	je := c.propJSONExpr(t)
	if t.hasDef && t.def.Type == extsdk.PropTypeCurrency {
		return fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", je, je)
	}
	return fmt.Sprintf("fdbase_jsonb_num(%s)", je)
}

func (c *sqlCompiler) propDateExpr(t sqlPropTarget) string {
	return fmt.Sprintf("fdbase_jsonb_iso_utc(%s)", c.propJSONExpr(t))
}

func (c *sqlCompiler) canUseNativeGINString(t sqlPropTarget) bool {
	if c.underNot || c.jsonbCol != "data" || t.isDirectColumn || t.isPrimaryKey || !t.hasDef {
		return false
	}
	return isStrictlyTypedGINStringProp(t.def.Type)
}

func (c *sqlCompiler) canUseNativeGINBool(t sqlPropTarget) bool {
	if c.underNot || c.jsonbCol != "data" || t.isDirectColumn || t.isPrimaryKey || !t.hasDef {
		return false
	}
	return t.def.Type == extsdk.PropTypeBoolean
}

func isStrictlyTypedGINStringProp(pt extsdk.PropertyType) bool {
	switch pt {
	case extsdk.PropTypeText,
		extsdk.PropTypeSingleSelect,
		extsdk.PropTypeObjectRef,
		extsdk.PropTypeURI,
		extsdk.PropertyType("string"),
		extsdk.PropertyType("enum"),
		extsdk.PropertyType("uuid"):
		return true
	default:
		return false
	}
}

func isNumericPropertyType(pt extsdk.PropertyType) bool {
	switch pt {
	case extsdk.PropTypeNumber, extsdk.PropTypeInteger, extsdk.PropTypeCurrency, extsdk.PropTypePercent:
		return true
	default:
		return false
	}
}

func isDatePropertyType(pt extsdk.PropertyType) bool {
	return pt == extsdk.PropTypeDate || pt == extsdk.PropTypeDateTime
}

func isISOUTCLiteral(s string) bool {
	return reISOUTCLiteral.MatchString(s)
}

func allStringsSlice(v any) ([]string, bool) {
	switch xs := v.(type) {
	case []string:
		return xs, true
	case []any:
		out := make([]string, 0, len(xs))
		for _, item := range xs {
			s, ok := item.(string)
			if !ok {
				return nil, false
			}
			out = append(out, s)
		}
		return out, true
	default:
		return nil, false
	}
}

func allNumericSlice(v any) ([]string, bool) {
	xs, ok := v.([]any)
	if !ok || len(xs) == 0 {
		return nil, false
	}
	out := make([]string, 0, len(xs))
	for _, item := range xs {
		f, fok := toFloat64(item)
		if !fok {
			return nil, false
		}
		out = append(out, strconv.FormatFloat(f, 'f', -1, 64))
	}
	return out, true
}

func maxSliceStringLen(xs []string) int {
	maxLen := 0
	for _, s := range xs {
		if len(s) > maxLen {
			maxLen = len(s)
		}
	}
	return maxLen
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
		prevUnderNot := c.underNot
		c.underNot = true
		sub, err := c.compileBool(n.inner)
		c.underNot = prevUnderNot
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if sub.isConst {
			if !sub.constVal {
				return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
			}
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		// COALESCE(..., FALSE) preserves Go 2-valued boolean semantics when inner SQL evaluates to NULL.
		return sqlBoolFrag{sql: fmt.Sprintf("(NOT COALESCE((%s), FALSE))", sub.sql)}, nil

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
		t, err := c.resolvePropTarget(n)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if c.canUseNativeGINBool(t) {
			condJSON, _ := json.Marshal(map[string]any{t.prop: true})
			ph := c.addArg(string(condJSON))
			return sqlBoolFrag{sql: fmt.Sprintf("(data @> %s::jsonb)", ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = 'true')", c.propTextExpr(t, 4))}, nil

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
		t, err := c.resolvePropTarget(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rv, err := evalPolicyNode(n.right, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		return c.compilePropVsConst(t, n.op, n.negated, rv)
	}

	// Case 2: <const/principal> <op> object.prop (flip comparison for ==, !=, <, <=, >, >=, or scalar-in-array for `in` / `not in`).
	if !leftIsObj && rightIsObj {
		t, err := c.resolvePropTarget(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		lv, err := evalPolicyNode(n.left, c.principal, nil)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if n.op == tokIn {
			return c.compileConstInProp(lv, t, n.negated)
		}
		flipped := flipCompareOp(n.op)
		return c.compilePropVsConst(t, flipped, n.negated, lv)
	}

	// Case 3: object.prop1 <op> object.prop2 (2-valued NULL-safe comparison matching Go policyValuesEqual).
	if leftIsObj && rightIsObj && (n.op == tokEq || n.op == tokNeq) {
		lt, err := c.resolvePropTarget(leftObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		rt, err := c.resolvePropTarget(rightObj)
		if err != nil {
			return sqlBoolFrag{}, err
		}
		if lt.hasDef && rt.hasDef && isNumericPropertyType(lt.def.Type) && isNumericPropertyType(rt.def.Type) {
			lnum := c.propNumExpr(lt)
			rnum := c.propNumExpr(rt)
			if n.op == tokNeq {
				return sqlBoolFrag{sql: fmt.Sprintf("(%s IS DISTINCT FROM %s)", lnum, rnum)}, nil
			}
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT DISTINCT FROM %s)", lnum, rnum)}, nil
		}
		lcol := c.propTextExpr(lt, 0)
		rcol := c.propTextExpr(rt, 0)
		if n.op == tokNeq {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS DISTINCT FROM %s)", lcol, rcol)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT DISTINCT FROM %s)", lcol, rcol)}, nil
	}

	return sqlBoolFrag{}, fmt.Errorf("%w: unsupported comparison form in OSP SQL compiler", ErrUnsupportedOSPSQL)
}

func (c *sqlCompiler) compileConstInProp(lv any, t sqlPropTarget, negated bool) (sqlBoolFrag, error) {
	if lv == nil {
		if negated {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}
	if t.isDirectColumn {
		if negated {
			return sqlBoolFrag{sql: "TRUE", isConst: true, constVal: true}, nil
		}
		return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
	}
	je := c.propJSONExpr(t)
	if num, ok := toFloat64(lv); ok {
		ph := c.addArg(num)
		elemSQL := fmt.Sprintf("(CASE WHEN jsonb_typeof(%s) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(%s) AS elem WHERE fdbase_jsonb_num(elem) = %s) ELSE FALSE END)", je, je, ph)
		if negated {
			return sqlBoolFrag{sql: fmt.Sprintf("(NOT (%s))", elemSQL)}, nil
		}
		return sqlBoolFrag{sql: elemSQL}, nil
	}
	s := fmt.Sprint(lv)
	if !c.underNot && !negated && c.jsonbCol == "data" && len(s) <= maxGINStringBytes {
		condJSON, _ := json.Marshal(map[string]any{t.prop: []string{s}})
		ph := c.addArg(string(condJSON))
		return sqlBoolFrag{sql: fmt.Sprintf("(data @> %s::jsonb)", ph)}, nil
	}
	ph := c.addArg(s)
	if negated {
		return sqlBoolFrag{sql: fmt.Sprintf("(jsonb_typeof(%s) IS DISTINCT FROM 'array' OR NOT ((%s) @> to_jsonb(%s::text)))", je, je, ph)}, nil
	}
	return sqlBoolFrag{sql: fmt.Sprintf("(jsonb_typeof(%s) = 'array' AND (%s) @> to_jsonb(%s::text))", je, je, ph)}, nil
}

func (c *sqlCompiler) compilePrimaryKeyEqOrIn(t sqlPropTarget, op polTokKind, negated bool, rv any) (sqlBoolFrag, bool) {
	if !t.isPrimaryKey || negated {
		return sqlBoolFrag{}, false
	}
	jsonTextExpr := fmt.Sprintf("fdbase_jsonb_text(%s)", c.propJSONExpr(t))
	notHasKey := fmt.Sprintf("NOT (%s ? '%s')", c.jsonbCol, t.prop)
	switch op {
	case tokEq:
		if rv == nil {
			return sqlBoolFrag{}, false
		}
		s := fmt.Sprint(rv)
		if len(s) > maxGINStringBytes {
			jsonTextExpr = fmt.Sprintf("(%s->>'%s')", c.jsonbCol, t.prop)
		}
		if c.jsonbCol == "payload_jsonb" {
			ph := c.addArg(s)
			return sqlBoolFrag{sql: fmt.Sprintf("((p.source_pk = %[1]s AND %[2]s) OR %[3]s = %[1]s)", ph, notHasKey, jsonTextExpr)}, true
		}
		if _, err := uuid.Parse(s); err == nil {
			phUUID := c.addArg(s)
			phText := c.addArg(s)
			return sqlBoolFrag{sql: fmt.Sprintf("((id = %s::uuid AND %s) OR %s = %s)", phUUID, notHasKey, jsonTextExpr, phText)}, true
		}
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("((id::text = %[1]s AND %[2]s) OR %[3]s = %[1]s)", ph, notHasKey, jsonTextExpr)}, true

	case tokIn:
		list := toStringSlice(rv)
		if len(list) == 0 {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, true
		}
		if maxSliceStringLen(list) > maxGINStringBytes {
			jsonTextExpr = fmt.Sprintf("(%s->>'%s')", c.jsonbCol, t.prop)
		}
		if c.jsonbCol == "payload_jsonb" {
			ph := c.addArg(list)
			return sqlBoolFrag{sql: fmt.Sprintf("((p.source_pk = ANY(%[1]s::text[]) AND %[2]s) OR %[3]s = ANY(%[1]s::text[]))", ph, notHasKey, jsonTextExpr)}, true
		}
		validUUIDs := make([]string, 0, len(list))
		for _, item := range list {
			if _, err := uuid.Parse(item); err == nil {
				validUUIDs = append(validUUIDs, item)
			}
		}
		if len(validUUIDs) > 0 {
			phUUIDs := c.addArg(validUUIDs)
			phTexts := c.addArg(list)
			return sqlBoolFrag{sql: fmt.Sprintf("((id = ANY(%s::uuid[]) AND %s) OR %s = ANY(%s::text[]))", phUUIDs, notHasKey, jsonTextExpr, phTexts)}, true
		}
		ph := c.addArg(list)
		return sqlBoolFrag{sql: fmt.Sprintf("((id::text = ANY(%[1]s::text[]) AND %[2]s) OR %[3]s = ANY(%[1]s::text[]))", ph, notHasKey, jsonTextExpr)}, true
	}
	return sqlBoolFrag{}, false
}

func (c *sqlCompiler) compilePropVsConst(t sqlPropTarget, op polTokKind, negated bool, rv any) (sqlBoolFrag, error) {
	if frag, ok := c.compilePrimaryKeyEqOrIn(t, op, negated, rv); ok {
		return frag, nil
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
		if t.isDirectColumn {
			ph := c.addArg(list)
			if negated {
				return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::text[])))", t.directColumn, t.directColumn, ph)}, nil
			}
			return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::text[]))", t.directColumn, ph)}, nil
		}
		// Positive GIN containment for small strictly typed string/enum/uuid IN lists on native_table.
		if !negated && c.canUseNativeGINString(t) {
			if strItems, ok := allStringsSlice(rv); ok && len(strItems) > 0 && len(strItems) <= maxGINInValues && maxSliceStringLen(strItems) <= maxGINStringBytes {
				if len(strItems) == 1 {
					condJSON, _ := json.Marshal(map[string]any{t.prop: strItems[0]})
					ph := c.addArg(string(condJSON))
					return sqlBoolFrag{sql: fmt.Sprintf("(data @> %s::jsonb)", ph)}, nil
				}
				parts := make([]string, len(strItems))
				for i, item := range strItems {
					condJSON, _ := json.Marshal(map[string]any{t.prop: item})
					ph := c.addArg(string(condJSON))
					parts[i] = fmt.Sprintf("data @> %s::jsonb", ph)
				}
				return sqlBoolFrag{sql: "(" + strings.Join(parts, " OR ") + ")"}, nil
			}
		}
		// Numeric IN list aligned with fdbase_jsonb_num B-Tree index.
		if t.hasDef && isNumericPropertyType(t.def.Type) {
			if numStrs, ok := allNumericSlice(rv); ok {
				numExpr := c.propNumExpr(t)
				ph := c.addArg(numStrs)
				if negated {
					return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::numeric[])))", numExpr, numExpr, ph)}, nil
				}
				return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::numeric[]))", numExpr, ph)}, nil
			}
		}
		textExpr := c.propTextExpr(t, maxSliceStringLen(list))
		ph := c.addArg(list)
		if negated {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR NOT (%s = ANY(%s::text[])))", textExpr, textExpr, ph)}, nil
		}
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = ANY(%s::text[]))", textExpr, ph)}, nil

	case tokEq:
		if rv == nil {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL)", c.propRawTextExpr(t))}, nil
		}
		if t.isDirectColumn {
			ph := c.addArg(fmt.Sprint(rv))
			return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", t.directColumn, ph)}, nil
		}
		// Positive GIN containment STRICTLY for non-negated typed string/enum/uuid/boolean on native_table.
		if c.canUseNativeGINString(t) {
			if s, ok := rv.(string); ok && len(s) <= maxGINStringBytes {
				condJSON, _ := json.Marshal(map[string]any{t.prop: s})
				ph := c.addArg(string(condJSON))
				return sqlBoolFrag{sql: fmt.Sprintf("(data @> %s::jsonb)", ph)}, nil
			}
		}
		if c.canUseNativeGINBool(t) {
			if b, ok := rv.(bool); ok {
				condJSON, _ := json.Marshal(map[string]any{t.prop: b})
				ph := c.addArg(string(condJSON))
				return sqlBoolFrag{sql: fmt.Sprintf("(data @> %s::jsonb)", ph)}, nil
			}
		}
		if num, ok := toFloat64(rv); ok {
			numExpr := c.propNumExpr(t)
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", numExpr, ph)}, nil
		}
		if t.hasDef && isDatePropertyType(t.def.Type) {
			if s, ok := rv.(string); ok && isISOUTCLiteral(s) {
				dateExpr := c.propDateExpr(t)
				ph := c.addArg(s)
				return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", dateExpr, ph)}, nil
			}
		}
		s := fmt.Sprint(rv)
		textExpr := c.propTextExpr(t, len(s))
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s = %s)", textExpr, ph)}, nil

	case tokNeq:
		// Negated equality NEVER emits `data @>` (Red-Team Fix #1).
		if rv == nil {
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NOT NULL)", c.propRawTextExpr(t))}, nil
		}
		if t.isDirectColumn {
			ph := c.addArg(fmt.Sprint(rv))
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", t.directColumn, t.directColumn, ph)}, nil
		}
		if num, ok := toFloat64(rv); ok {
			numExpr := c.propNumExpr(t)
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", numExpr, numExpr, ph)}, nil
		}
		if t.hasDef && isDatePropertyType(t.def.Type) {
			if s, ok := rv.(string); ok && isISOUTCLiteral(s) {
				dateExpr := c.propDateExpr(t)
				ph := c.addArg(s)
				return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", dateExpr, dateExpr, ph)}, nil
			}
		}
		s := fmt.Sprint(rv)
		textExpr := c.propTextExpr(t, len(s))
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s IS NULL OR %s <> %s)", textExpr, textExpr, ph)}, nil

	case tokLt, tokLte, tokGt, tokGte:
		if rv == nil {
			return sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}, nil
		}
		sqlOp := map[polTokKind]string{tokLt: "<", tokLte: "<=", tokGt: ">", tokGte: ">="}[op]
		if t.isDirectColumn {
			ph := c.addArg(fmt.Sprint(rv))
			return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", t.directColumn, sqlOp, ph)}, nil
		}
		if num, ok := toFloat64(rv); ok {
			numExpr := c.propNumExpr(t)
			ph := c.addArg(num)
			return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", numExpr, sqlOp, ph)}, nil
		}
		if t.hasDef && isDatePropertyType(t.def.Type) {
			if s, ok := rv.(string); ok && isISOUTCLiteral(s) {
				dateExpr := c.propDateExpr(t)
				ph := c.addArg(s)
				return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", dateExpr, sqlOp, ph)}, nil
			}
		}
		s := fmt.Sprint(rv)
		textExpr := c.propTextExpr(t, len(s))
		ph := c.addArg(s)
		return sqlBoolFrag{sql: fmt.Sprintf("(%s %s %s)", textExpr, sqlOp, ph)}, nil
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

// CompileFiltersSQL compiles pushable structured FilterClauses into a strictly parameterized,
// index-aligned PostgreSQL WHERE predicate over `jsonbCol` (`data` or `payload_jsonb`).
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
	return compileFiltersSQLWithPropsAndPK(filters, propByKey, objDef.PrimaryKey, jsonbCol, startArgIdx)
}

func compileFiltersSQLWithProps(
	filters []FilterClause,
	propByKey map[string]extsdk.PropertyDef,
	jsonbCol string,
	startArgIdx int,
) (sqlOut string, argsOut []any, pushed []FilterClause, remaining []FilterClause, alwaysFalse bool, err error) {
	return compileFiltersSQLWithPropsAndPK(filters, propByKey, "", jsonbCol, startArgIdx)
}

func compileFiltersSQLWithPropsAndPK(
	filters []FilterClause,
	propByKey map[string]extsdk.PropertyDef,
	primaryKey string,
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

	pk := strings.TrimSpace(primaryKey)
	c := &sqlCompiler{
		allowedProps: propByKey,
		primaryKey:   pk,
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
		if prop == "_record_id" {
			remaining = append(remaining, f)
			continue
		}
		target := sqlPropTarget{
			prop:   prop,
			hasDef: true,
			def:    pd,
		}
		if prop == "source_pk" && jsonbCol == "payload_jsonb" {
			target.isDirectColumn = true
			target.directColumn = "p.source_pk"
		} else if pk != "" && prop == pk && (jsonbCol == "data" || jsonbCol == "payload_jsonb") {
			target.isPrimaryKey = true
		}

		op := strings.ToLower(strings.TrimSpace(f.Op))
		var frag sqlBoolFrag
		switch op {
		case "", "eq", "=":
			frag, err = c.compilePropVsConst(target, tokEq, false, f.Value)
		case "neq", "!=":
			frag, err = c.compilePropVsConst(target, tokNeq, false, f.Value)
		case "gt", ">":
			frag, err = c.compilePropVsConst(target, tokGt, false, f.Value)
		case "gte", ">=":
			frag, err = c.compilePropVsConst(target, tokGte, false, f.Value)
		case "lt", "<":
			frag, err = c.compilePropVsConst(target, tokLt, false, f.Value)
		case "lte", "<=":
			frag, err = c.compilePropVsConst(target, tokLte, false, f.Value)
		case "in":
			frag, err = c.compilePropVsConst(target, tokIn, false, f.Value)
		case "contains":
			if f.Value == nil {
				frag = sqlBoolFrag{sql: "FALSE", isConst: true, constVal: false}
			} else {
				valStr := fmt.Sprint(f.Value)
				colExpr := c.propTextExpr(target, len(valStr))
				ph := c.addArg(valStr)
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
