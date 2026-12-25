package tables

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/db"
)

// FieldSQLExprKind classifies the canonical PostgreSQL 17 expression type compiled for a field.
type FieldSQLExprKind string

const (
	FieldSQLExprNumeric FieldSQLExprKind = "numeric"
	FieldSQLExprDate    FieldSQLExprKind = "date"
	FieldSQLExprText    FieldSQLExprKind = "text"
)

// CompiledFieldSQLExpr is the single source of truth for dynamic B-Tree index expressions,
// WHERE filter predicates, and ORDER BY sort clauses so PostgreSQL 17 planner AST matching
// never silently diverges.
type CompiledFieldSQLExpr struct {
	Kind      FieldSQLExprKind
	Expr      string
	Collation string
}

// IndexSQL returns the parenthesized expression fragment for CREATE INDEX ON table_records (...).
func (c CompiledFieldSQLExpr) IndexSQL() string {
	if c.Collation != "" {
		return fmt.Sprintf("(%s) COLLATE %s", c.Expr, c.Collation)
	}
	return fmt.Sprintf("(%s)", c.Expr)
}

// QueryExpr returns the expression fragment for WHERE predicates and ORDER BY clauses,
// matching IndexSQL() with identical PostgreSQL AST and collation.
func (c CompiledFieldSQLExpr) QueryExpr() string {
	if c.Collation != "" {
		return fmt.Sprintf("%s COLLATE %s", c.Expr, c.Collation)
	}
	return c.Expr
}

// CompileFieldSQLExpr produces the canonical IMMUTABLE PostgreSQL 17 SQL expression for field f.
// FieldKey must be validated via IsValidFieldKey before embedding into SQL.
func CompileFieldSQLExpr(f Field) CompiledFieldSQLExpr {
	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	jsonAccess := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)
	currencyExpr := fmt.Sprintf("COALESCE(fdbase_jsonb_num(%s), fdbase_jsonb_num((%s) -> 'amount'))", jsonAccess, jsonAccess)
	numExpr := fmt.Sprintf("fdbase_jsonb_num(%s)", jsonAccess)
	isoUTCExpr := fmt.Sprintf("fdbase_jsonb_iso_utc(%s)", jsonAccess)
	textExpr := fmt.Sprintf("fdbase_jsonb_text(%s)", jsonAccess)

	switch f.Type {
	case FieldTypeCurrency:
		return CompiledFieldSQLExpr{Kind: FieldSQLExprNumeric, Expr: currencyExpr}
	case FieldTypeNumber, FieldTypePercent, FieldTypeAutoNumber:
		return CompiledFieldSQLExpr{Kind: FieldSQLExprNumeric, Expr: numExpr}
	case FieldTypeDate, FieldTypeDateTime:
		return CompiledFieldSQLExpr{Kind: FieldSQLExprDate, Expr: isoUTCExpr, Collation: `"C"`}
	case FieldTypeFormula, FieldTypeRollup:
		if f.Options != nil {
			if rt, ok := f.Options["return_type"].(string); ok {
				switch NormalizeFieldType(rt) {
				case FieldTypeCurrency:
					return CompiledFieldSQLExpr{Kind: FieldSQLExprNumeric, Expr: currencyExpr}
				case FieldTypeNumber, FieldTypePercent:
					return CompiledFieldSQLExpr{Kind: FieldSQLExprNumeric, Expr: numExpr}
				case FieldTypeDate, FieldTypeDateTime:
					return CompiledFieldSQLExpr{Kind: FieldSQLExprDate, Expr: isoUTCExpr, Collation: `"C"`}
				case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeCheckbox:
					return CompiledFieldSQLExpr{Kind: FieldSQLExprText, Expr: textExpr}
				}
			}
		}
		return CompiledFieldSQLExpr{Kind: FieldSQLExprNumeric, Expr: numExpr}
	default:
		return CompiledFieldSQLExpr{Kind: FieldSQLExprText, Expr: textExpr}
	}
}

func normalizeDateFilterValue(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) == 10 {
		return s
	}
	if ts, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return ts.UTC().Format(time.RFC3339Nano)
	}
	return s
}

// --- Filter & Sort SQL Builders (strictly whitelisted against table schema) ---

func buildRecordFTSPrefixQuery(raw string) string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len(tok) > 64 {
			tok = tok[:64]
		}
		tokens = append(tokens, tok+":*")
	}
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
		if len(tokens) >= 8 {
			break
		}
	}
	flush()
	return strings.Join(tokens, " & ")
}

func buildRecordWhereSQL(tableID string, fields []Field, in QueryRecordsInput) (*db.Builder, error) {
	return buildRecordWhereSQLMode(tableID, fields, in, false)
}

func buildRecordWhereSQLMode(tableID string, fields []Field, in QueryRecordsInput, useFTS bool) (*db.Builder, error) {
	fieldByKey := make(map[string]Field, len(fields))
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
	}

	whereB := db.NewBuilder()
	whereB.WriteString(` WHERE table_id = `)
	whereB.WriteArg(tableID)
	whereB.WriteString(`::uuid `)
	if !in.IncludeDeleted {
		whereB.WriteString(` AND deleted_at IS NULL `)
	}

	if len(in.RecordIDs) > 0 {
		validIDs := make([]string, 0, len(in.RecordIDs))
		for _, rid := range in.RecordIDs {
			trimmed := strings.TrimSpace(rid)
			if trimmed == "" {
				continue
			}
			if _, err := uuid.Parse(trimmed); err != nil {
				return nil, fmt.Errorf("%w: invalid record_id %q", ErrInvalid, trimmed)
			}
			validIDs = append(validIDs, trimmed)
		}
		if len(validIDs) > 0 {
			whereB.WriteString(` AND id = ANY(`)
			whereB.WriteArg(validIDs)
			whereB.WriteString(`::uuid[]) `)
		}
	}

	if cur := strings.TrimSpace(in.Cursor); cur != "" {
		curNum, err := strconv.ParseInt(cur, 10, 64)
		if err != nil || curNum < 0 {
			return nil, fmt.Errorf("%w: invalid cursor %q", ErrInvalid, cur)
		}
		whereB.WriteString(` AND auto_number < `)
		whereB.WriteArg(curNum)
		whereB.WriteString(` `)
	}

	if len(in.Filters) > 0 {
		conj := "AND"
		if strings.EqualFold(strings.TrimSpace(in.FilterConjunction), "or") {
			conj = "OR"
		}
		whereB.WriteString(` AND (`)
		for i, flt := range in.Filters {
			if i > 0 {
				whereB.WriteString(" " + conj + " ")
			}
			whereB.WriteString("(")
			if err := appendFilterPredicateSQL(whereB, flt, fieldByKey, in.CanViewSensitive); err != nil {
				return nil, err
			}
			whereB.WriteString(")")
		}
		whereB.WriteString(`) `)
	}

	if extraSQL := strings.TrimSpace(in.ExtraWhereSQL); extraSQL != "" {
		if err := appendExtraWherePredicateSQL(whereB, extraSQL, in.ExtraWhereArgs); err != nil {
			return nil, err
		}
	}

	if kw := strings.TrimSpace(in.Search); kw != "" {
		if useFTS {
			if tsQuery := buildRecordFTSPrefixQuery(kw); tsQuery != "" {
				whereB.WriteString(` AND ((jsonb_to_tsvector('simple', data, '["string", "numeric", "boolean"]') || jsonb_to_tsvector('simple', computed, '["string", "numeric", "boolean"]')) @@ to_tsquery('simple', `)
				whereB.WriteArg(tsQuery)
				whereB.WriteString(`)`)
				if num, err := strconv.ParseInt(kw, 10, 64); err == nil {
					whereB.WriteString(` OR auto_number = `)
					whereB.WriteArg(num)
				}
				whereB.WriteString(`) `)
				return whereB, nil
			}
		}

		// Substring search path: bind a single shared ILIKE parameter instead of repeating 20+ parameters.
		likePattern := "%" + escapeLike(kw) + "%"
		whereB.WriteString(` AND (auto_number::text ILIKE `)
		whereB.WriteArg(likePattern)
		_, argsSoFar := whereB.Build()
		patPlaceholder := fmt.Sprintf("$%d", len(argsSoFar))
		for _, f := range fields {
			if f.Sensitive && !in.CanViewSensitive {
				continue
			}
			if !IsValidFieldKey(f.FieldKey) {
				continue
			}
			col := "data"
			if IsComputedFieldType(f.Type) {
				col = "computed"
			}
			jsonExpr := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)
			switch f.Type {
			case FieldTypeMultiSelect, FieldTypeLink, FieldTypeLookup:
				whereB.WriteString(fmt.Sprintf(
					` OR (jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem ILIKE %s)) OR fdbase_jsonb_text(%s) ILIKE %s`,
					jsonExpr, jsonExpr, patPlaceholder, jsonExpr, patPlaceholder,
				))
			case FieldTypeCurrency:
				whereB.WriteString(fmt.Sprintf(
					` OR COALESCE(fdbase_jsonb_text(%s), fdbase_jsonb_text((%s) -> 'amount')) ILIKE %s`,
					jsonExpr, jsonExpr, patPlaceholder,
				))
			default:
				whereB.WriteString(fmt.Sprintf(` OR fdbase_jsonb_text(%s) ILIKE %s`, jsonExpr, patPlaceholder))
			}
		}
		whereB.WriteString(`) `)
	}

	return whereB, nil
}

func appendExtraWherePredicateSQL(b *db.Builder, rawSQL string, args []any) error {
	s := strings.TrimSpace(rawSQL)
	if s == "" {
		return nil
	}
	if len(s) > 4096 {
		return fmt.Errorf("%w: extra_where_sql exceeds max length", ErrInvalid)
	}
	// Validate syntax safety outside single-quoted string literals and rebind $1..$N via Builder.WriteArg.
	var (
		inSingleQuote bool
		parenDepth    int
		segStart      int
	)
	flushLiteral := func(chunk string) error {
		if strings.ContainsAny(chunk, ";\x00") ||
			strings.Contains(chunk, "--") ||
			strings.Contains(chunk, "/*") ||
			strings.Contains(chunk, "*/") {
			return fmt.Errorf("%w: forbidden token in extra_where_sql", ErrInvalid)
		}
		if reForbiddenExtraWhereKeyword.MatchString(chunk) {
			return fmt.Errorf("%w: forbidden SQL keyword in extra_where_sql", ErrInvalid)
		}
		return nil
	}

	b.WriteString(` AND (`)
	for i := 0; i < len(s); {
		ch := s[i]
		if inSingleQuote {
			if ch == '\'' {
				if i+1 < len(s) && s[i+1] == '\'' {
					i += 2
					continue
				}
				inSingleQuote = false
				b.WriteString(s[segStart : i+1])
				i++
				segStart = i
				continue
			}
			i++
			continue
		}
		switch ch {
		case '\'':
			if err := flushLiteral(s[segStart:i]); err != nil {
				return err
			}
			b.WriteString(s[segStart:i])
			segStart = i
			inSingleQuote = true
			i++
		case '(':
			parenDepth++
			i++
		case ')':
			parenDepth--
			if parenDepth < 0 {
				return fmt.Errorf("%w: unbalanced parentheses in extra_where_sql", ErrInvalid)
			}
			i++
		case '$':
			j := i + 1
			for j < len(s) && s[j] >= '0' && s[j] <= '9' {
				j++
			}
			if j == i+1 {
				return fmt.Errorf("%w: invalid placeholder in extra_where_sql", ErrInvalid)
			}
			idx, err := strconv.Atoi(s[i+1 : j])
			if err != nil || idx < 1 || idx > len(args) {
				return fmt.Errorf("%w: placeholder $%s out of range (args=%d)", ErrInvalid, s[i+1:j], len(args))
			}
			if err := flushLiteral(s[segStart:i]); err != nil {
				return err
			}
			b.WriteString(s[segStart:i])
			b.WriteArg(args[idx-1])
			i = j
			segStart = i
		default:
			i++
		}
	}
	if inSingleQuote {
		return fmt.Errorf("%w: unterminated string literal in extra_where_sql", ErrInvalid)
	}
	if parenDepth != 0 {
		return fmt.Errorf("%w: unbalanced parentheses in extra_where_sql", ErrInvalid)
	}
	if segStart < len(s) {
		if err := flushLiteral(s[segStart:]); err != nil {
			return err
		}
		b.WriteString(s[segStart:])
	}
	b.WriteString(`) `)
	return nil
}

var reForbiddenExtraWhereKeyword = regexp.MustCompile(`(?i)\b(?:select|from|join|union|insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|execute|with|into|returning|call|set|lock|explain|pg_sleep)\b`)

func appendFilterPredicateSQL(b *db.Builder, flt QueryFilter, fieldByKey map[string]Field, canViewSensitive bool) error {
	key := strings.TrimSpace(flt.Field)
	op := strings.ToLower(strings.TrimSpace(flt.Op))
	if key == "" {
		return fmt.Errorf("%w: filter field is required", ErrInvalid)
	}

	// Support system column auto_number directly.
	if key == "auto_number" {
		if op == "in" || op == "not_in" {
			vals := extractFilterStringList(flt.Value)
			nums := make([]int64, 0, len(vals))
			for _, v := range vals {
				n, ok := toFloat64(v)
				if !ok {
					return fmt.Errorf("%w: auto_number filter requires numeric values", ErrInvalid)
				}
				nums = append(nums, int64(n))
			}
			if len(nums) == 0 {
				if op == "in" {
					b.WriteString(` FALSE `)
				} else {
					b.WriteString(` TRUE `)
				}
				return nil
			}
			if op == "in" {
				b.WriteString(` auto_number = ANY(`).WriteArg(nums).WriteString(`::bigint[]) `)
			} else {
				b.WriteString(` NOT (auto_number = ANY(`).WriteArg(nums).WriteString(`::bigint[])) `)
			}
			return nil
		}
		num, ok := toFloat64(flt.Value)
		if !ok && op != "is_empty" && op != "not_empty" && op != "is_not_empty" {
			return fmt.Errorf("%w: auto_number filter requires numeric value", ErrInvalid)
		}
		switch op {
		case "eq", "=":
			b.WriteString(` auto_number = `).WriteArg(int64(num))
		case "neq", "!=":
			b.WriteString(` auto_number <> `).WriteArg(int64(num))
		case "gt", ">":
			b.WriteString(` auto_number > `).WriteArg(int64(num))
		case "gte", ">=":
			b.WriteString(` auto_number >= `).WriteArg(int64(num))
		case "lt", "<":
			b.WriteString(` auto_number < `).WriteArg(int64(num))
		case "lte", "<=":
			b.WriteString(` auto_number <= `).WriteArg(int64(num))
		case "is_empty":
			b.WriteString(` FALSE `)
		case "not_empty", "is_not_empty":
			b.WriteString(` TRUE `)
		default:
			return fmt.Errorf("%w: unsupported operator %q for auto_number", ErrInvalid, flt.Op)
		}
		return nil
	}

	f, ok := fieldByKey[key]
	if !ok {
		return fmt.Errorf("%w: unknown filter field %q", ErrInvalid, key)
	}
	if !IsValidFieldKey(f.FieldKey) {
		return fmt.Errorf("%w: invalid field_key %q", ErrInvalid, f.FieldKey)
	}
	if f.Sensitive && !canViewSensitive {
		return fmt.Errorf("%w: cannot filter on sensitive field %q", ErrForbidden, f.FieldKey)
	}

	col := "data"
	if IsComputedFieldType(f.Type) {
		col = "computed"
	}
	jsonExpr := fmt.Sprintf("%s -> '%s'", col, f.FieldKey)
	isArrayField := f.Type == FieldTypeMultiSelect || f.Type == FieldTypeLink || f.Type == FieldTypeLookup

	switch op {
	case "is_empty":
		if isArrayField {
			b.WriteString(fmt.Sprintf(
				` (%s IS NULL OR %s = 'null'::jsonb OR (jsonb_typeof(%s) = 'array' AND jsonb_array_length(%s) = 0) OR (jsonb_typeof(%s) <> 'array' AND COALESCE(fdbase_jsonb_text(%s), '') = '')) `,
				jsonExpr, jsonExpr, jsonExpr, jsonExpr, jsonExpr, jsonExpr,
			))
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NULL OR %s = 'null'::jsonb OR fdbase_jsonb_text(%s) = '') `, jsonExpr, jsonExpr, jsonExpr))
		}
		return nil
	case "not_empty", "is_not_empty":
		if isArrayField {
			b.WriteString(fmt.Sprintf(
				` (%s IS NOT NULL AND %s <> 'null'::jsonb AND ((jsonb_typeof(%s) = 'array' AND jsonb_array_length(%s) > 0) OR (jsonb_typeof(%s) <> 'array' AND COALESCE(fdbase_jsonb_text(%s), '') <> ''))) `,
				jsonExpr, jsonExpr, jsonExpr, jsonExpr, jsonExpr, jsonExpr,
			))
		} else {
			b.WriteString(fmt.Sprintf(` (%s IS NOT NULL AND %s <> 'null'::jsonb AND COALESCE(fdbase_jsonb_text(%s), 'x') <> '') `, jsonExpr, jsonExpr, jsonExpr))
		}
		return nil
	}

	// JSONB array fields (multi_select, link, lookup).
	if isArrayField {
		switch op {
		case "eq", "=", "contains":
			valStr := strings.TrimSpace(toStringVal(flt.Value))
			if op == "contains" {
				pat := "%" + escapeLike(valStr) + "%"
				b.WriteString(fmt.Sprintf(
					` ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem ILIKE `,
					jsonExpr, jsonExpr,
				))
				b.WriteArg(pat)
				b.WriteString(fmt.Sprintf(`)) OR fdbase_jsonb_text(%s) ILIKE `, jsonExpr))
				b.WriteArg(pat)
				b.WriteString(`) `)
			} else if col == "data" && !f.Indexed {
				// Push down array/scalar equality to JSONB containment (@>) so idx_tr_data_gin is hit.
				arrJSON, _ := json.Marshal(map[string]any{f.FieldKey: []string{valStr}})
				scalarJSON, _ := json.Marshal(map[string]any{f.FieldKey: valStr})
				b.WriteString(` (data @> `).WriteArg(string(arrJSON)).WriteString(`::jsonb OR data @> `).WriteArg(string(scalarJSON)).WriteString(`::jsonb) `)
			} else {
				b.WriteString(fmt.Sprintf(
					` ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem = `,
					jsonExpr, jsonExpr,
				))
				b.WriteArg(valStr)
				b.WriteString(fmt.Sprintf(`)) OR fdbase_jsonb_text(%s) = `, jsonExpr))
				b.WriteArg(valStr)
				b.WriteString(`) `)
			}
			return nil
		case "neq", "!=", "not_contains":
			valStr := strings.TrimSpace(toStringVal(flt.Value))
			if op == "not_contains" {
				pat := "%" + escapeLike(valStr) + "%"
				b.WriteString(fmt.Sprintf(
					` NOT ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem ILIKE `,
					jsonExpr, jsonExpr,
				))
				b.WriteArg(pat)
				b.WriteString(fmt.Sprintf(`)) OR COALESCE(fdbase_jsonb_text(%s), '') ILIKE `, jsonExpr))
				b.WriteArg(pat)
				b.WriteString(`) `)
			} else {
				b.WriteString(fmt.Sprintf(
					` NOT ((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem = `,
					jsonExpr, jsonExpr,
				))
				b.WriteArg(valStr)
				b.WriteString(fmt.Sprintf(`)) OR COALESCE(fdbase_jsonb_text(%s), '') = `, jsonExpr))
				b.WriteArg(valStr)
				b.WriteString(`) `)
			}
			return nil
		case "in", "not_in":
			vals := extractFilterStringList(flt.Value)
			if len(vals) == 0 {
				if op == "in" {
					b.WriteString(` FALSE `)
				} else {
					b.WriteString(` TRUE `)
				}
				return nil
			}
			if op == "in" && col == "data" && !f.Indexed && len(vals) <= 32 {
				b.WriteString(` (`)
				for i, v := range vals {
					if i > 0 {
						b.WriteString(` OR `)
					}
					arrJSON, _ := json.Marshal(map[string]any{f.FieldKey: []string{v}})
					scalarJSON, _ := json.Marshal(map[string]any{f.FieldKey: v})
					b.WriteString(`data @> `).WriteArg(string(arrJSON)).WriteString(`::jsonb OR data @> `).WriteArg(string(scalarJSON)).WriteString(`::jsonb`)
				}
				b.WriteString(`) `)
				return nil
			}
			prefix := ""
			if op == "not_in" {
				prefix = "NOT "
			}
			b.WriteString(fmt.Sprintf(
				` %s((jsonb_typeof(%s) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(%s) elem WHERE elem = ANY(`,
				prefix, jsonExpr, jsonExpr,
			))
			b.WriteArg(vals)
			b.WriteString(fmt.Sprintf(`::text[]))) OR COALESCE(fdbase_jsonb_text(%s), '') = ANY(`, jsonExpr))
			b.WriteArg(vals)
			b.WriteString(`::text[])) `)
			return nil
		default:
			return fmt.Errorf("%w: unsupported filter operator %q for array field %q", ErrInvalid, flt.Op, f.FieldKey)
		}
	}

	compiled := CompileFieldSQLExpr(f)
	isNumeric := isNumericFilterField(f, flt.Value)
	isDate := compiled.Kind == FieldSQLExprDate

	if isNumeric && op != "in" && op != "not_in" {
		num, ok := toFloat64(flt.Value)
		if !ok {
			return fmt.Errorf("%w: numeric value required for field %q", ErrInvalid, f.FieldKey)
		}
		numExpr := compiled.QueryExpr()
		if op == "neq" || op == "!=" {
			b.WriteString(fmt.Sprintf(" (%s IS NULL OR %s <> ", numExpr, numExpr)).WriteArg(num).WriteString(") ")
			return nil
		}
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(" %s %s ", numExpr, sqlOp)).WriteArg(num).WriteString(" ")
		return nil
	}

	if isDate && op != "contains" && op != "not_contains" && op != "starts_with" && op != "in" && op != "not_in" {
		dateStr := normalizeDateFilterValue(toStringVal(flt.Value))
		dateExpr := compiled.QueryExpr()
		if op == "neq" || op == "!=" {
			b.WriteString(fmt.Sprintf(" (%s IS NULL OR %s <> ", dateExpr, dateExpr)).WriteArg(dateStr).WriteString(") ")
			return nil
		}
		sqlOp, err := mapComparisonOp(op)
		if err != nil {
			return err
		}
		b.WriteString(fmt.Sprintf(" %s %s ", dateExpr, sqlOp)).WriteArg(dateStr).WriteString(" ")
		return nil
	}

	textExpr := fmt.Sprintf("fdbase_jsonb_text(%s)", jsonExpr)
	if f.Type == FieldTypeCurrency {
		textExpr = fmt.Sprintf("COALESCE(fdbase_jsonb_text(%s), fdbase_jsonb_text((%s) -> 'amount'))", jsonExpr, jsonExpr)
	}
	valStr := toStringVal(flt.Value)
	canPushGIN := col == "data" && !f.Indexed && isGINStringFieldType(f.Type)
	switch op {
	case "eq", "=":
		if canPushGIN && len(valStr) <= 512 {
			condJSON, _ := json.Marshal(map[string]any{f.FieldKey: valStr})
			b.WriteString(` data @> `).WriteArg(string(condJSON)).WriteString(`::jsonb `)
		} else if col == "data" && !f.Indexed && f.Type == FieldTypeCheckbox && (valStr == "true" || valStr == "false") {
			boolVal := valStr == "true"
			bJSON, _ := json.Marshal(map[string]any{f.FieldKey: boolVal})
			sJSON, _ := json.Marshal(map[string]any{f.FieldKey: valStr})
			b.WriteString(` (data @> `).WriteArg(string(bJSON)).WriteString(`::jsonb OR data @> `).WriteArg(string(sJSON)).WriteString(`::jsonb) `)
		} else {
			b.WriteString(fmt.Sprintf(" %s = ", textExpr)).WriteArg(valStr).WriteString(" ")
		}
	case "neq", "!=":
		b.WriteString(fmt.Sprintf(" (%s IS NULL OR %s <> ", textExpr, textExpr)).WriteArg(valStr).WriteString(") ")
	case "contains":
		b.WriteString(fmt.Sprintf(" %s ILIKE ", textExpr)).WriteArg("%" + escapeLike(valStr) + "%").WriteString(" ")
	case "not_contains":
		b.WriteString(fmt.Sprintf(" (%s IS NULL OR %s NOT ILIKE ", textExpr, textExpr)).WriteArg("%" + escapeLike(valStr) + "%").WriteString(") ")
	case "starts_with":
		b.WriteString(fmt.Sprintf(" %s ILIKE ", textExpr)).WriteArg(escapeLike(valStr) + "%").WriteString(" ")
	case "in":
		vals := extractFilterStringList(flt.Value)
		if len(vals) == 0 {
			b.WriteString(` FALSE `)
			return nil
		}
		if canPushGIN && len(vals) <= 32 {
			b.WriteString(` (`)
			for i, v := range vals {
				if i > 0 {
					b.WriteString(` OR `)
				}
				condJSON, _ := json.Marshal(map[string]any{f.FieldKey: v})
				b.WriteString(`data @> `).WriteArg(string(condJSON)).WriteString(`::jsonb`)
			}
			b.WriteString(`) `)
			return nil
		}
		b.WriteString(fmt.Sprintf(" %s = ANY(", textExpr)).WriteArg(vals).WriteString("::text[]) ")
	case "not_in":
		vals := extractFilterStringList(flt.Value)
		if len(vals) == 0 {
			b.WriteString(` TRUE `)
			return nil
		}
		b.WriteString(fmt.Sprintf(" (%s IS NULL OR NOT (%s = ANY(", textExpr, textExpr)).WriteArg(vals).WriteString("::text[]))) ")
	case "gt", ">", "gte", ">=", "lt", "<", "lte", "<=":
		sqlOp, _ := mapComparisonOp(op)
		b.WriteString(fmt.Sprintf(" %s %s ", textExpr, sqlOp)).WriteArg(valStr).WriteString(" ")
	default:
		return fmt.Errorf("%w: unsupported filter operator %q", ErrInvalid, flt.Op)
	}
	return nil
}

func extractFilterStringList(raw any) []string {
	if raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		out := make([]string, 0, len(v))
		for _, s := range v {
			if t := strings.TrimSpace(s); t != "" {
				out = append(out, t)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(v))
		for _, elem := range v {
			if t := strings.TrimSpace(toStringVal(elem)); t != "" {
				out = append(out, t)
			}
		}
		return out
	case string:
		parts := strings.Split(v, ",")
		out := make([]string, 0, len(parts))
		for _, p := range parts {
			if t := strings.TrimSpace(p); t != "" {
				out = append(out, t)
			}
		}
		return out
	default:
		if t := strings.TrimSpace(toStringVal(v)); t != "" {
			return []string{t}
		}
		return nil
	}
}

func buildSortClause(srt QuerySort, fieldByKey map[string]Field, canViewSensitive bool) (string, error) {
	key := strings.TrimSpace(srt.Field)
	dir := "ASC"
	if srt.Desc {
		dir = "DESC"
	}

	switch key {
	case "auto_number":
		return "auto_number " + dir, nil
	case "created_at":
		return "created_at " + dir, nil
	case "updated_at":
		return "updated_at " + dir, nil
	}

	f, ok := fieldByKey[key]
	if !ok {
		return "", fmt.Errorf("%w: unknown sort field %q", ErrInvalid, key)
	}
	if !IsValidFieldKey(f.FieldKey) {
		return "", fmt.Errorf("%w: invalid field_key %q", ErrInvalid, f.FieldKey)
	}
	if f.Sensitive && !canViewSensitive {
		return "", fmt.Errorf("%w: cannot sort on sensitive field %q", ErrForbidden, f.FieldKey)
	}

	compiled := CompileFieldSQLExpr(f)
	return fmt.Sprintf("%s %s NULLS LAST", compiled.QueryExpr(), dir), nil
}

func isGINStringFieldType(ft string) bool {
	switch ft {
	case FieldTypeText, FieldTypeLongText, FieldTypeSingleSelect, FieldTypeURL, FieldTypeEmail, FieldTypeUser, FieldTypeAI:
		return true
	default:
		return false
	}
}

func isNumericFilterField(f Field, val any) bool {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent, FieldTypeAutoNumber:
		return true
	case FieldTypeFormula, FieldTypeRollup:
		if CompileFieldSQLExpr(f).Kind != FieldSQLExprNumeric {
			return false
		}
		_, ok := toFloat64(val)
		return ok
	default:
		return false
	}
}

func mapComparisonOp(op string) (string, error) {
	switch op {
	case "eq", "=":
		return "=", nil
	case "neq", "!=":
		return "<>", nil
	case "gt", ">":
		return ">", nil
	case "gte", ">=":
		return ">=", nil
	case "lt", "<":
		return "<", nil
	case "lte", "<=":
		return "<=", nil
	default:
		return "", fmt.Errorf("%w: unsupported operator %q", ErrInvalid, op)
	}
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}
