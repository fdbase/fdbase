// Package policy provides a pure-Go, zero-internal-dependency OSP (Object Security Policy)
// SQL compiler and PSP (Property Security Policy) field-masking evaluator for FDBase Layer 2.
//
// It supports both Tier-1 JSONB storage (DialectJSONB) and Tier-2 strongly-typed physical
// tables (DialectPhysical), enforcing strict static identifier whitelisting, bounded AST
// resource limits, fail-closed evaluation, and 100% parameterized PostgreSQL placeholders.
package policy

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxPolicyASTNodes = 128
	maxPolicyDepth    = 16
	defaultJSONBCol   = "data"
)

// ErrPolicyViolation is returned when an OSP/PSP expression or compiler option violates
// safety, syntax, identifier whitelist, or resource bounds.
var ErrPolicyViolation = errors.New("policy violation")

// Dialect identifies the target PostgreSQL storage representation for OSP SQL compilation.
type Dialect string

const (
	// DialectJSONB compiles object.<field> references against a JSONB document column (Tier-1).
	DialectJSONB Dialect = "jsonb"
	// DialectPhysical compiles object.<field> references against strongly-typed physical columns (Tier-2).
	DialectPhysical Dialect = "physical"
)

// IsValidDialect reports whether d is a supported SQL compilation dialect.
func IsValidDialect(d Dialect) bool {
	return d == DialectJSONB || d == DialectPhysical
}

// CompileOptions configures OSP SQL compilation for CompileOSPWithOptions.
type CompileOptions struct {
	// Dialect selects Tier-1 JSONB (default when empty) or Tier-2 physical columns.
	Dialect Dialect
	// JSONBColumn is the JSONB column expression (e.g. "data", "r.data", "payload_jsonb")
	// used by DialectJSONB. Defaults to "data" when empty.
	JSONBColumn string
	// TableAlias is an optional validated table alias (e.g. "r") prepended to physical columns
	// under DialectPhysical (emitting r."fld_region").
	TableAlias string
	// FieldTypes whitelists allowed object.<field> keys and maps each key to its canonical
	// field type (e.g. "text", "number", "integer", "currency", "percent", "boolean",
	// "date", "datetime", "single_select", "multi_select").
	// When non-nil, any object.<field> not present in FieldTypes is rejected (fail-closed).
	FieldTypes map[string]string
	// ColumnMap optionally maps logical field keys to validated physical column names under
	// DialectPhysical (e.g. "fld_amount" -> "fld_amount_v2" during zero-lock column migrations).
	ColumnMap map[string]string
	// IndexAlignedJSONB emits PG17 index-aligned predicates on Tier-1 `data` JSONB
	// (`data @> $N::jsonb` for positive typed text/single_select/boolean equality & small IN lists,
	// and `fdbase_jsonb_num` / `fdbase_jsonb_text` / `fdbase_jsonb_iso_utc` for partial B-Tree indexes).
	IndexAlignedJSONB bool
	// ArgOffset is the 0-based count of already-bound positional SQL arguments.
	// ArgOffset=0 emits $1, $2, ...; ArgOffset=2 emits $3, $4, ... (negative values clamp to 0).
	ArgOffset int
}

// CompiledOSP holds a parameterized PostgreSQL WHERE predicate produced from a safe OSP AST.
type CompiledOSP struct {
	SQL             string
	Args            []any
	AlwaysTrue      bool
	AlwaysFalse     bool
	ReferencedProps []string
}

// MaskAction describes the deterministic PSP masking decision for a single field.
type MaskAction struct {
	// Masked is true when the caller is not permitted to see the raw field value.
	Masked bool `json:"masked"`
	// Strip is true when the field must be removed completely from output payloads
	// (when PropertyMaskDef.MaskValue is nil).
	Strip bool `json:"strip"`
	// MaskValue holds the replacement value when Masked is true and Strip is false.
	MaskValue any `json:"mask_value,omitempty"`
}

// CompileOSP compiles an OSP `rowFilter` expression into a strictly parameterized PostgreSQL
// WHERE clause for the given storage Dialect.
//
// Parameters:
//   - expr: restricted OSP predicate (empty/whitespace compiles to "TRUE", nil, nil)
//   - dialect: DialectJSONB (Tier-1 `data` column) or DialectPhysical (Tier-2 physical columns)
//   - principal: authenticated caller envelope; all principal.* values are statically resolved
//     and bound as positional `$N` arguments (zero string interpolation)
//   - fieldTypes: static whitelist of allowed field keys -> canonical type names; when non-nil,
//     any reference to an unlisted field fails closed with ErrPolicyViolation
//   - argOffset: 0-based count of already-bound SQL parameters (0 emits $1, $2, ...; 2 emits $3, $4, ...)
func CompileOSP(
	expr string,
	dialect Dialect,
	principal extsdk.Principal,
	fieldTypes map[string]string,
	argOffset int,
) (sqlClause string, args []any, err error) {
	if !IsValidDialect(dialect) {
		return "", nil, fmt.Errorf("%w: unsupported dialect %q", ErrPolicyViolation, dialect)
	}
	res, err := CompileOSPWithOptions(expr, CompileOptions{
		Dialect:    dialect,
		FieldTypes: fieldTypes,
		ArgOffset:  argOffset,
	}, principal)
	if err != nil {
		return "", nil, err
	}
	return res.SQL, res.Args, nil
}

// CombineWhereSQL safely joins two `$1..$N` parameterized PostgreSQL WHERE predicates with AND,
// shifting placeholders in sql2 by len(args1) while preserving `$N` inside single-quoted literals.
func CombineWhereSQL(sql1 string, args1 []any, sql2 string, args2 []any) (string, []any) {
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

// --- Value Conversion Helpers ---

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case float32:
		f := float64(n)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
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

func toFloat64OrNumericString(v any) (float64, bool) {
	if f, ok := toFloat64(v); ok {
		return f, true
	}
	if s, ok := v.(string); ok {
		f, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f, true
		}
	}
	return 0, false
}

func toFloat64Slice(v any) []float64 {
	switch xs := v.(type) {
	case []float64:
		out := make([]float64, 0, len(xs))
		for _, n := range xs {
			if !math.IsNaN(n) && !math.IsInf(n, 0) {
				out = append(out, n)
			}
		}
		return out
	case []any:
		out := make([]float64, 0, len(xs))
		for _, item := range xs {
			if f, ok := toFloat64OrNumericString(item); ok {
				out = append(out, f)
			}
		}
		return out
	case []string:
		out := make([]float64, 0, len(xs))
		for _, item := range xs {
			if f, ok := toFloat64OrNumericString(item); ok {
				out = append(out, f)
			}
		}
		return out
	default:
		return nil
	}
}

func toBoolValue(v any) (bool, bool) {
	switch b := v.(type) {
	case bool:
		return b, true
	case string:
		switch strings.ToLower(strings.TrimSpace(b)) {
		case "true":
			return true, true
		case "false":
			return false, true
		}
	}
	return false, false
}

func toBoolSlice(v any) []bool {
	switch xs := v.(type) {
	case []bool:
		out := make([]bool, len(xs))
		copy(out, xs)
		return out
	case []any:
		out := make([]bool, 0, len(xs))
		for _, item := range xs {
			if b, ok := toBoolValue(item); ok {
				out = append(out, b)
			}
		}
		return out
	default:
		return nil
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
