package tables

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- Comprehensive Unit Tests (No DB required) ---

func TestFormulaAllWhitelistedFunctionsAndEdgeCases(t *testing.T) {
	fx := DefaultFXProvider()
	fx.SetLockedRate("2026-02-01", "EUR", "USD", 1.10)
	fx.SetLockedPerUSD("2026-01-15", "CNY", 7.20)
	fx.SetLockedPerUSD("2026-01-15", "USD", 1.0)
	fx.SetSpotRate("CNY", 7.25)
	fx.SetSpotRate("INVALID_NEG", -1.0) // ignored

	eng := NewFormulaEngine(fx)
	if eng.FXProvider() != fx {
		t.Fatal("expected FXProvider() to return injected provider")
	}
	if cat := FormulaFunctionsCatalog(); len(cat) < 25 {
		t.Fatalf("expected >= 25 catalog functions, got %d", len(cat))
	}

	// StaticFXProvider direct/inverse pair overrides, historical snapshot fallback, RMB alias, errors.
	if r, err := fx.Rate("USD", "USD", ""); err != nil || r != 1.0 {
		t.Fatalf("same currency rate expected 1.0, got %v err=%v", r, err)
	}
	if r, err := fx.Rate("EUR", "USD", "2026-02-01T12:00:00Z"); err != nil || math.Abs(r-1.10) > 1e-9 {
		t.Fatalf("expected direct pair override 1.10, got %v err=%v", r, err)
	}
	if r, err := fx.Rate("USD", "EUR", "2026-02-01"); err != nil || math.Abs(r-(1.0/1.10)) > 1e-9 {
		t.Fatalf("expected inverse pair override, got %v err=%v", r, err)
	}
	// Historical snapshot fallback: 2026-02-10 should fall back to 2026-01-15 (CNY=7.20) or 2026-01-01.
	if r, err := fx.Rate("RMB", "USD", "2026-02-10"); err != nil || math.Abs(r-(1.0/7.20)) > 1e-6 {
		t.Fatalf("expected historical snapshot RMB->USD via 2026-01-15, got %v err=%v", r, err)
	}
	// Date earlier than any snapshot falls back to spot rate.
	if r, err := fx.Rate("CNY", "USD", "2020-01-01"); err != nil || math.Abs(r-(1.0/7.25)) > 1e-6 {
		t.Fatalf("expected pre-history fallback to spot 7.25, got %v err=%v", r, err)
	}
	if _, err := fx.Rate("", "USD", ""); !errors.Is(err, ErrFormulaInvalid) {
		t.Fatalf("expected ErrFormulaInvalid for empty currency, got %v", err)
	}
	if _, err := fx.Rate("ZZZ", "USD", ""); !errors.Is(err, ErrFormulaInvalid) {
		t.Fatalf("expected ErrFormulaInvalid for unknown from currency, got %v", err)
	}
	if _, err := fx.Rate("USD", "ZZZ", ""); !errors.Is(err, ErrFormulaInvalid) {
		t.Fatalf("expected ErrFormulaInvalid for unknown to currency, got %v", err)
	}

	env := map[string]any{
		"nil_val":  nil,
		"arr_any":  []any{"alpha", "", "beta", nil},
		"arr_str":  []string{"one", " ", "two"},
		"nums_any": []any{10, 20.5, "30"},
		"nums_f64": []float64{1.5, 2.5},
		"nums_int": []int{3, 4},
		"d1":       "2026-01-10",
		"d2":       "2026-03-15",
		"ts1":      "2026-01-10T00:00:00Z",
		"ts2":      "2026-01-11T12:00:00Z",
	}

	evalCases := []struct {
		expr string
		want any
	}{
		{`FX(nil_val, "CNY", "USD")`, 0.0},
		{`ROUND(nil_val)`, 0.0},
		{`ROUND(3.6)`, 4.0},
		{`ROUND(3.14159, 0)`, 3.0},
		{`ABS(nil_val)`, 0.0},
		{`CEIL(2.1)`, 3.0},
		{`CEIL(nil_val)`, 0.0},
		{`FLOOR(2.9)`, 2.0},
		{`FLOOR(nil_val)`, 0.0},
		{`MIN()`, 0.0},
		{`MAX()`, 0.0},
		{`AVG()`, 0.0},
		{`SUM(nums_f64, nums_int, nil_val)`, 11.0},
		{`IF(0, "yes", "no")`, "no"},
		{`IF("nonempty", "yes", "no")`, "yes"},
		{`IF(nil_val, "yes", "no")`, "no"},
		{`COALESCE(nil_val, "")`, nil},
		{`COUNT(arr_any, arr_str, "x", "", nil_val)`, 5},
		{`EMPTY(nil_val)`, true},
		{`EMPTY("")`, true},
		{`EMPTY("hi")`, false},
		{`LEN(nil_val)`, 0},
		{`LEN("你好world")`, 7},
		{`LEN(arr_any)`, 4},
		{`LEN(arr_str)`, 3},
		{`LEN(12345)`, 5},
		{`UPPER("abc")`, "ABC"},
		{`LOWER("ABC")`, "abc"},
		{`TRIM("  hello  ")`, "hello"},
		{`CONTAINS("Hello World", "world")`, true},
		{`CONTAINS("Hello", "")`, true},
		{`CONTAINS(nil_val, "x")`, false},
		{`CONTAINS(arr_any, "BET")`, true},
		{`CONTAINS(arr_any, "zzz")`, false},
		{`CONTAINS(arr_str, "TWO")`, true},
		{`CONTAINS(arr_str, "zzz")`, false},
		{`REPLACE("a-b-c", "-", "_")`, "a_b_c"},
		{`LEFT("你好世界", 2)`, "你好"},
		{`LEFT("ab", 10)`, "ab"},
		{`LEFT("ab", 0)`, ""},
		{`RIGHT("你好世界", 2)`, "世界"},
		{`RIGHT("ab", 10)`, "ab"},
		{`RIGHT("ab", -1)`, ""},
		{`DATEDIFF(d1, d2)`, 64.0},
		{`DATEDIFF(d1, d2, "months")`, 2.0},
		{`DATEDIFF(d1, d2, "years")`, 0.0},
		{`DATEDIFF(ts1, ts2, "hours")`, 36.0},
		{`DATEDIFF(nil_val, d2)`, nil},
		{`DATEADD(d1, 5)`, "2026-01-15"},
		{`DATEADD(d1, 2, "months")`, "2026-03-10"},
		{`DATEADD(d1, 1, "years")`, "2027-01-10"},
		{`DATEADD(ts1, 6, "hours")`, "2026-01-10T06:00:00Z"},
		{`DATEADD(nil_val, 5)`, nil},
		{`YEAR(d1)`, 2026},
		{`YEAR(nil_val)`, nil},
		{`MONTH(d2)`, 3},
		{`MONTH(nil_val)`, nil},
		{`DAY(d2)`, 15},
		{`DAY(nil_val)`, nil},
		{`CONCAT("a", nil_val, 1)`, "a1"},
	}

	for _, tc := range evalCases {
		got, err := eng.Eval(tc.expr, env)
		if err != nil {
			t.Errorf("Eval(%q) error: %v", tc.expr, err)
			continue
		}
		if got != tc.want {
			t.Errorf("Eval(%q) = %#v (%T), want %#v (%T)", tc.expr, got, got, tc.want, tc.want)
		}
	}

	// TODAY() and NOW() format assertions.
	todayVal, err := eng.Eval(`TODAY()`, nil)
	if err != nil || len(todayVal.(string)) != 10 {
		t.Fatalf("TODAY() = %v err=%v", todayVal, err)
	}
	nowVal, err := eng.Eval(`NOW()`, nil)
	if err != nil {
		t.Fatalf("NOW() err=%v", err)
	}
	if _, err := time.Parse(time.RFC3339, nowVal.(string)); err != nil {
		t.Fatalf("NOW() not RFC3339: %v", nowVal)
	}

	// Runtime error cases (bad arity, bad types, bad dates).
	errExprs := []string{
		`FX(10, "USD")`,
		`FX("bad", "USD", "CNY")`,
		`ROUND()`,
		`ROUND("bad")`,
		`ROUND(1.5, "bad")`,
		`ABS()`,
		`ABS("bad")`,
		`CEIL()`,
		`CEIL("bad")`,
		`FLOOR()`,
		`FLOOR("bad")`,
		`IF(true, 1)`,
		`EMPTY()`,
		`LEN()`,
		`UPPER()`,
		`LOWER()`,
		`TRIM()`,
		`CONTAINS("a")`,
		`REPLACE("a", "b")`,
		`LEFT("a")`,
		`LEFT("a", "bad")`,
		`RIGHT("a")`,
		`RIGHT("a", "bad")`,
		`TODAY(1)`,
		`NOW(1)`,
		`DATEDIFF("onlyone")`,
		`DATEDIFF("not-a-date", "2026-01-01")`,
		`DATEADD("onlyone")`,
		`DATEADD("not-a-date", 1)`,
		`DATEADD("2026-01-01", "bad")`,
		`YEAR()`,
		`YEAR("bad-date")`,
		`MONTH()`,
		`MONTH("bad-date")`,
		`DAY()`,
		`DAY("bad-date")`,
	}
	for _, exprStr := range errExprs {
		if _, err := eng.Eval(exprStr, env); err == nil {
			t.Errorf("expected error for Eval(%q), got nil", exprStr)
		}
	}

	// Compile errors: empty, unknown function, method call.
	for _, bad := range []string{"", "UNKNOWN_FN(1)", "foo.bar()"} {
		if _, err := eng.Compile(bad); !errors.Is(err, ErrFormulaInvalid) {
			t.Errorf("Compile(%q) expected ErrFormulaInvalid, got %v", bad, err)
		}
	}

	// Helper unit coverage: toFloat64, isTruthy, normalizeFormulaResult, aggregateRollup, SetCacheSize shrink.
	if n, ok := toFloat64(float32(1.5)); !ok || n != 1.5 {
		t.Fatalf("toFloat64(float32) = %v %v", n, ok)
	}
	if n, ok := toFloat64(int32(7)); !ok || n != 7 {
		t.Fatalf("toFloat64(int32) = %v %v", n, ok)
	}
	if n, ok := toFloat64(uint(8)); !ok || n != 8 {
		t.Fatalf("toFloat64(uint) = %v %v", n, ok)
	}
	if n, ok := toFloat64(uint64(9)); !ok || n != 9 {
		t.Fatalf("toFloat64(uint64) = %v %v", n, ok)
	}
	if n, ok := toFloat64(json.Number("12.5")); !ok || n != 12.5 {
		t.Fatalf("toFloat64(json.Number) = %v %v", n, ok)
	}
	if _, ok := toFloat64(math.NaN()); ok {
		t.Fatal("NaN should not convert to float64")
	}
	if _, ok := toFloat64(map[string]any{"x": 1}); ok {
		t.Fatal("map without amount should fail")
	}
	if _, ok := toFloat64(""); ok {
		t.Fatal("empty string should fail")
	}
	if _, ok := toFloat64(struct{}{}); ok {
		t.Fatal("struct should fail")
	}
	if !isTruthy(int64(2)) || isTruthy(int64(0)) || !isTruthy(int(1)) || isTruthy(int(0)) || !isTruthy(struct{}{}) {
		t.Fatal("unexpected isTruthy results")
	}
	if normalizeFormulaResult(math.Inf(1)) != nil || normalizeFormulaResult(math.NaN()) != nil {
		t.Fatal("expected NaN/Inf normalized to nil")
	}
	if toStringVal(time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)) == "" {
		t.Fatal("expected Stringer formatting")
	}

	// aggregateRollup all modes including empty slices.
	if aggregateRollup("count", []any{1, 2}) != 2 {
		t.Fatal("count mismatch")
	}
	if aggregateRollup("sum", []any{10, 20}) != 30.0 {
		t.Fatal("sum mismatch")
	}
	if aggregateRollup("avg", []any{10, 20}) != 15.0 || aggregateRollup("avg", nil) != 0.0 {
		t.Fatal("avg mismatch")
	}
	if aggregateRollup("min", []any{10, 5, 20}) != 5.0 || aggregateRollup("min", nil) != nil {
		t.Fatal("min mismatch")
	}
	if aggregateRollup("max", []any{10, 5, 20}) != 20.0 || aggregateRollup("max", nil) != nil {
		t.Fatal("max mismatch")
	}
	if got, ok := aggregateRollup("raw", []any{"a"}).([]any); !ok || len(got) != 1 {
		t.Fatalf("default rollup mismatch: %#v", got)
	}

	// Cache shrink via SetCacheSize.
	eng.SetCacheSize(0) // resets to default
	flds := []Field{{FieldKey: "a", Type: FieldTypeNumber}, {FieldKey: "b", Type: FieldTypeFormula, Options: map[string]any{"expression": "a + 1"}}}
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("t1", "v1", flds)
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("t2", "v1", flds)
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("t3", "v1", flds)
	eng.SetCacheSize(1)
	if eng.CacheLen() != 1 {
		t.Fatalf("expected CacheLen=1 after shrink, got %d", eng.CacheLen())
	}
}

func TestTypesValidationAndHelpersUnit(t *testing.T) {
	// NormalizeFieldType + Actor types + FieldImpactError
	if NormalizeFieldType("relation") != FieldTypeLink || NormalizeFieldType("select") != FieldTypeSingleSelect || NormalizeFieldType(" TEXT ") != FieldTypeText {
		t.Fatal("NormalizeFieldType mismatch")
	}
	if normalizeRecordActorType("system") != ActorSystem || normalizeRecordActorType("unknown") != ActorUser {
		t.Fatal("normalizeRecordActorType mismatch")
	}
	if normalizeRevisionActorType("import") != ActorImport || normalizeRevisionActorType("unknown") != ActorUser {
		t.Fatal("normalizeRevisionActorType mismatch")
	}
	impErr := &FieldImpactError{Impact: FieldImpact{FieldKey: "price", DependentFields: []FieldDependency{{FieldKey: "total"}}}}
	if !errors.Is(impErr, ErrFieldHasDependents) || !strings.Contains(impErr.Error(), "price") {
		t.Fatalf("unexpected FieldImpactError: %v", impErr)
	}

	// validateCellType across all types.
	if msg := validateCellType(Field{Name: "chk", Type: FieldTypeCheckbox}, "true"); msg == "" {
		t.Fatal("expected checkbox error for string")
	}
	if msg := validateCellType(Field{Name: "chk", Type: FieldTypeCheckbox}, true); msg != "" {
		t.Fatalf("unexpected error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "dt", Type: FieldTypeDate}, "2026-03-01"); msg != "" {
		t.Fatalf("unexpected date error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "dt", Type: FieldTypeDateTime}, "2026-03-01 12:30:00"); msg != "" {
		t.Fatalf("unexpected datetime error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "dt", Type: FieldTypeDate}, "not-a-date"); msg == "" {
		t.Fatal("expected invalid date error")
	}
	if msg := validateCellType(Field{Name: "u", Type: FieldTypeURL}, "https://example.com"); msg != "" {
		t.Fatalf("unexpected url error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "u", Type: FieldTypeURL}, "fdb://space/file/1"); msg != "" {
		t.Fatalf("unexpected fdb url error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "u", Type: FieldTypeURL}, "ftp://bad"); msg == "" {
		t.Fatal("expected ftp url error")
	}
	if msg := validateCellType(Field{Name: "u", Type: FieldTypeURL}, 123); msg == "" {
		t.Fatal("expected non-string url error")
	}
	if msg := validateCellType(Field{Name: "e", Type: FieldTypeEmail}, "a@b.com"); msg != "" {
		t.Fatalf("unexpected email error: %s", msg)
	}
	if msg := validateCellType(Field{Name: "e", Type: FieldTypeEmail}, "not-an-email"); msg == "" {
		t.Fatal("expected invalid email error")
	}
	if msg := validateCellType(Field{Name: "e", Type: FieldTypeEmail}, 42); msg == "" {
		t.Fatal("expected non-string email error")
	}
	ssField := Field{Name: "st", Type: FieldTypeSingleSelect, Options: map[string]any{"choices": []any{"open", map[string]any{"value": "closed"}, map[string]any{"name": "pending"}}}}
	if msg := validateCellType(ssField, "closed"); msg != "" {
		t.Fatalf("unexpected single_select error: %s", msg)
	}
	if msg := validateCellType(ssField, "invalid"); msg == "" {
		t.Fatal("expected invalid single_select choice error")
	}
	if msg := validateCellType(ssField, 123); msg == "" {
		t.Fatal("expected non-string single_select error")
	}
	msField := Field{Name: "tags", Type: FieldTypeMultiSelect, Options: map[string]any{"choices": []string{"vip", "urgent"}}}
	if msg := validateCellType(msField, []string{"vip"}); msg != "" {
		t.Fatalf("unexpected multi_select error: %s", msg)
	}
	if msg := validateCellType(msField, []string{"vip", "bad"}); msg == "" {
		t.Fatal("expected invalid multi_select choice error")
	}
	if msg := validateCellType(msField, "not-a-slice"); msg == "" {
		t.Fatal("expected non-slice multi_select error")
	}

	// formatCellForXLSX / formatCellForCSV / sanitizeSheetName
	if got := formatCellForXLSX(Field{Type: FieldTypeCurrency}, map[string]any{"amount": 99.5, "currency": "usd"}); got != "USD 99.5" {
		t.Fatalf("expected USD 99.5, got %v", got)
	}
	if got := formatCellForXLSX(Field{Type: FieldTypeCurrency}, map[string]any{"amount": 99.5}); got != 99.5 {
		t.Fatalf("expected 99.5, got %v", got)
	}
	if got := formatCellForXLSX(Field{Type: FieldTypeText}, map[string]any{"k": "v"}); got == "" {
		t.Fatal("expected formatted map")
	}
	if got := formatCellForXLSX(Field{Type: FieldTypeMultiSelect}, []any{"a", "b"}); got != "a, b" {
		t.Fatalf("expected a, b, got %v", got)
	}
	if got := formatCellForXLSX(Field{Type: FieldTypeMultiSelect}, []string{"x", "y"}); got != "x, y" {
		t.Fatalf("expected x, y, got %v", got)
	}
	if got := formatCellForCSV(Field{Type: FieldTypeText}, nil); got != "" {
		t.Fatalf("expected empty csv cell for nil, got %q", got)
	}
	if got := sanitizeSheetName("A/B\\C?D*E[F]:G_1234567890123456789012345"); len([]rune(got)) != 31 || strings.ContainsAny(got, `/\?*[]:`) {
		t.Fatalf("unexpected sanitized sheet name: %q", got)
	}
	if got := sanitizeSheetName("   "); got != "Sheet1" {
		t.Fatalf("expected Sheet1, got %q", got)
	}

	// formatGroupKey, readFieldValue, buildIndexExpression, mapPGError, extractFilterStringList, isDestructiveTypeChange
	if formatGroupKey([]any{"a", "b"}) != "a, b" || formatGroupKey([]any{}) != "(empty)" || formatGroupKey("   ") != "(empty)" || formatGroupKey(true) != "true" {
		t.Fatal("formatGroupKey mismatch")
	}
	if readFieldValue(Field{Type: FieldTypeAutoNumber}, 7, nil, nil) != int64(7) {
		t.Fatal("readFieldValue auto_number mismatch")
	}
	if readFieldValue(Field{FieldKey: "c", Type: FieldTypeFormula}, 1, nil, map[string]any{"c": 9}) != 9 {
		t.Fatal("readFieldValue computed mismatch")
	}
	if readFieldValue(Field{FieldKey: "d", Type: FieldTypeText}, 1, map[string]any{"d": "hi"}, nil) != "hi" {
		t.Fatal("readFieldValue data mismatch")
	}
	if !strings.Contains(buildIndexExpression(Field{FieldKey: "d", Type: FieldTypeDate}), "fdbase_jsonb_iso_utc") {
		t.Fatal("date index expression mismatch")
	}
	if !strings.Contains(buildIndexExpression(Field{FieldKey: "f", Type: FieldTypeFormula, Options: map[string]any{"return_type": FieldTypeDate}}), "fdbase_jsonb_iso_utc") {
		t.Fatal("formula date index expression mismatch")
	}
	if !strings.Contains(buildIndexExpression(Field{FieldKey: "f", Type: FieldTypeFormula, Options: map[string]any{"return_type": FieldTypeNumber}}), "fdbase_jsonb_num") {
		t.Fatal("formula num index expression mismatch")
	}
	if !strings.Contains(buildIndexExpression(Field{FieldKey: "f", Type: FieldTypeFormula}), "fdbase_jsonb_num") {
		t.Fatal("formula default index expression mismatch")
	}
	if !strings.Contains(buildIndexExpression(Field{FieldKey: "t", Type: FieldTypeText}), "fdbase_jsonb_text") {
		t.Fatal("text index expression mismatch")
	}

	if mapPGError(nil) != nil {
		t.Fatal("nil error should map to nil")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505", Message: "dup"}), ErrConflict) {
		t.Fatal("23505 should map to ErrConflict")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "22P02", Message: "bad uuid"}), ErrInvalid) {
		t.Fatal("22P02 should map to ErrInvalid")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23503", Message: "fk"}), ErrNotFound) {
		t.Fatal("23503 should map to ErrNotFound")
	}

	if got := extractFilterStringList([]string{" a ", "", "b"}); len(got) != 2 {
		t.Fatalf("unexpected []string list: %v", got)
	}
	if got := extractFilterStringList([]any{"x", 42}); len(got) != 2 {
		t.Fatalf("unexpected []any list: %v", got)
	}
	if got := extractFilterStringList("p, q , "); len(got) != 2 {
		t.Fatalf("unexpected csv string list: %v", got)
	}
	if got := extractFilterStringList(99); len(got) != 1 || got[0] != "99" {
		t.Fatalf("unexpected scalar list: %v", got)
	}
	if extractFilterStringList(nil) != nil {
		t.Fatal("nil should return nil")
	}
	if got := extractStringSlice("single"); len(got) != 1 || got[0] != "single" {
		t.Fatalf("extractStringSlice string: %v", got)
	}
	if isDestructiveTypeChange(FieldTypeNumber, FieldTypeCurrency) || isDestructiveTypeChange(FieldTypeCurrency, FieldTypeNumber) || isDestructiveTypeChange(FieldTypeSingleSelect, FieldTypeText) || !isDestructiveTypeChange(FieldTypeText, FieldTypeNumber) {
		t.Fatal("isDestructiveTypeChange mismatch")
	}

	// StripSensitiveRecord & StripSensitiveRevisions & StripSensitiveProposal
	sFields := []Field{
		{FieldKey: "pub", Name: "Pub", Type: FieldTypeText},
		{FieldKey: "sec", Name: "Sec", Type: FieldTypeNumber, Sensitive: true},
	}
	rec := Record{
		Data:        map[string]any{"pub": "ok", "sec": 99},
		Computed:    map[string]any{"sec": 99},
		CellSources: map[string]CellSource{"pub": {URI: "u1"}, "sec": {URI: "u2"}},
	}
	StripSensitiveRecord(sFields, &rec, false)
	if _, ok := rec.Data["sec"]; ok || rec.Data["pub"] != "ok" {
		t.Fatalf("StripSensitiveRecord failed: %+v", rec)
	}
	revs := []RecordRevision{{BeforeDiff: map[string]any{"pub": "1", "sec": 10}, AfterDiff: map[string]any{"pub": "2", "sec": 20}}}
	strippedRevs := StripSensitiveRevisions(sFields, revs, false)
	if _, ok := strippedRevs[0].AfterDiff["sec"]; ok || strippedRevs[0].AfterDiff["pub"] != "2" {
		t.Fatalf("StripSensitiveRevisions failed: %+v", strippedRevs)
	}
	if len(StripSensitiveRevisions(sFields, nil, false)) != 0 {
		t.Fatal("nil revisions should return empty slice")
	}

	// Nil-pool Store error guards.
	nilStore := NewStore(nil)
	if nilStore.Pool() != nil {
		t.Fatal("expected nil Pool()")
	}
	var dummyNil *Store
	if dummyNil.Pool() != nil || dummyNil.resolveChunkIndex() != nil {
		t.Fatal("expected nil-safe receiver methods")
	}
	dummyNil.SetChunkIndex(nil)
	dummyNil.InvalidateTableSchema("x")
	dummyNil.InvalidateAllTableSchemas()
	if has, err := dummyNil.HasSpaceTables(context.Background(), "x"); err != nil || has {
		t.Fatalf("expected false,nil for nil store HasSpaceTables, got %v %v", has, err)
	}
	if _, err := CleanupInvalidIndexes(context.Background(), nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for nil directPool, got %v", err)
	}
}

func TestAIExtractHeuristicsAndHelpersUnit(t *testing.T) {
	// ParseChunkAnchorMeta
	page, bbox := ParseChunkAnchorMeta([]byte(`{"page": 3, "bbox": [10.5, 20.0, 100.0, 200.0]}`))
	if page != 3 || len(bbox) != 4 || bbox[0] != 10.5 {
		t.Fatalf("ParseChunkAnchorMeta mismatch: page=%d bbox=%v", page, bbox)
	}
	if p, b := ParseChunkAnchorMeta([]byte(`{"page": "7"}`)); p != 7 || b != nil {
		t.Fatalf("string page mismatch: p=%d b=%v", p, b)
	}
	if p, b := ParseChunkAnchorMeta([]byte(`not-json`)); p != 0 || b != nil {
		t.Fatalf("invalid json mismatch: p=%d b=%v", p, b)
	}
	if p, _ := toIntFromAny(int(4)); p != 4 {
		t.Fatal("int conversion failed")
	}
	if p, _ := toIntFromAny(int64(5)); p != 5 {
		t.Fatal("int64 conversion failed")
	}
	if !isLikelyUTF8Text([]byte("hello world")) || isLikelyUTF8Text([]byte{0x50, 0x4b, 0x00, 0x04}) {
		t.Fatal("isLikelyUTF8Text mismatch")
	}

	// SplitTextIntoEvidenceChunks
	longText := strings.Repeat("line of content\n", 40)
	parts := SplitTextIntoEvidenceChunks(longText, 120)
	if len(parts) < 2 {
		t.Fatalf("expected multiple chunks, got %d", len(parts))
	}
	if SplitTextIntoEvidenceChunks("   ", 100) != nil {
		t.Fatal("expected nil for empty text")
	}

	// CoerceExtractedValue
	fields := []Field{
		{FieldKey: "customer", Name: "客户名称", Type: FieldTypeText},
		{FieldKey: "email", Name: "Email", Type: FieldTypeEmail},
		{FieldKey: "website", Name: "Website", Type: FieldTypeURL},
		{FieldKey: "quote", Name: "报价", Type: FieldTypeCurrency},
		{FieldKey: "margin", Name: "毛利率", Type: FieldTypePercent},
		{FieldKey: "delivery", Name: "交期", Type: FieldTypeDate},
		{FieldKey: "approved", Name: "已审批", Type: FieldTypeCheckbox},
		{FieldKey: "tags", Name: "标签", Type: FieldTypeMultiSelect},
		{FieldKey: "stage", Name: "阶段", Type: FieldTypeSingleSelect, Options: map[string]any{
			"choices": []any{
				map[string]any{"value": "won", "label": "已成交"},
				"negotiating",
			},
		}},
	}

	if v := CoerceExtractedValue(fields[3], map[string]any{"amount": "USD 1,250.50"}); v != 1250.5 {
		t.Fatalf("currency map coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[6], "是"); v != true {
		t.Fatalf("checkbox coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[6], "否"); v != false {
		t.Fatalf("checkbox false coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[6], "maybe"); v != nil {
		t.Fatalf("checkbox invalid coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[7], []any{"a", " b "}); len(v.([]string)) != 2 {
		t.Fatalf("multi_select []any coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[7], "a, b"); len(v.([]string)) != 2 {
		t.Fatalf("multi_select string coercion = %v", v)
	}
	if v := CoerceExtractedValue(fields[8], "已成交"); v != "won" {
		t.Fatalf("single_select label->value coercion = %v", v)
	}

	// Strategy 2: Key:Value blocks
	kvChunk := AIExtractEvidenceChunk{
		ID:          "C1",
		SourceTitle: "quote.txt",
		URI:         "fdb://demo/vfs/file/1",
		Page:        1,
		Content:     "客户名称：星海贸易\n报价：$4,200.00\n阶段：已成交\n已审批：yes\n---\n客户名称：蓝鲸科技\n报价：USD 8,500\n标签：vip, urgent",
	}
	kvRows := ExtractRowsHeuristic(fields, []AIExtractEvidenceChunk{kvChunk})
	if len(kvRows) != 2 || kvRows[0].Data["customer"] != "星海贸易" || kvRows[0].Data["stage"] != "won" || kvRows[1].Data["quote"] != 8500.0 {
		t.Fatalf("unexpected KV extracted rows: %+v", kvRows)
	}

	// Strategy 3: Prose fallback
	proseChunk := AIExtractEvidenceChunk{
		ID:          "C2",
		SourceTitle: "email.txt",
		URI:         "fdb://demo/vfs/file/2",
		Page:        1,
		Content:     "ACME Annual Renewal\nContact buyer@acme.test via https://acme.test/quote before 2026-06-30. Total USD 12,340.50 with 22.5% margin. Status: 已成交.",
	}
	proseRows := ExtractRowsHeuristic(fields, []AIExtractEvidenceChunk{proseChunk})
	if len(proseRows) != 1 {
		t.Fatalf("expected 1 prose row, got %+v", proseRows)
	}
	pd := proseRows[0].Data
	if pd["email"] != "buyer@acme.test" || pd["website"] != "https://acme.test/quote" || pd["delivery"] != "2026-06-30" || pd["quote"] != 12340.5 || pd["margin"] != 22.5 || pd["stage"] != "won" {
		t.Fatalf("unexpected prose row data: %+v", pd)
	}

	// BuildAIExtractSummary (>2 docs)
	sum := BuildAIExtractSummary(AIExtractModeHeuristic, []AIExtractSourceDoc{{Title: "a.pdf"}, {Title: "b.pdf"}, {Title: "c.pdf"}}, 3, "extract deals")
	if !strings.Contains(sum, "等 3 份来源") || !strings.Contains(sum, "extract deals") {
		t.Fatalf("unexpected summary: %q", sum)
	}
}

// --- PG17 Comprehensive Integration Tests ---

type stubChunkIndex struct {
	contracts.ChunkIndexStore
	chunks []contracts.ChunkRecord
}

func (s *stubChunkIndex) ListVFSFileChunks(_ context.Context, _, _, _ string, _ int) ([]contracts.ChunkRecord, error) {
	return s.chunks, nil
}

func TestPG17_TablesMigrateSpaceHooksAndFullCRUDLifecycle(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// EmbeddedMigrations & idempotent Migrate
	migs := EmbeddedMigrations()
	if len(migs) == 0 {
		t.Fatal("expected embedded migrations for tables")
	}
	if err := Migrate(ctx, env.direct); err != nil {
		t.Fatalf("idempotent Migrate failed: %v", err)
	}

	// Store with EventBus & FXProvider & ChunkIndex
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	var evMu sync.Mutex
	var gotEvents []drivers.Event
	evCh := make(chan drivers.Event, 4)
	sub, err := bus.Subscribe(extsdk.EventBaseRecordUpserted, func(_ context.Context, ev drivers.Event) {
		evMu.Lock()
		gotEvents = append(gotEvents, ev)
		evMu.Unlock()
		select {
		case evCh <- ev:
		default:
		}
	})
	if err != nil {
		t.Fatalf("subscribe event bus: %v", err)
	}
	defer sub.Unsubscribe()

	store := NewStoreWithPools(
		env.pool,
		env.direct,
		WithFXProvider(DefaultFXProvider()),
		WithEventBus(bus),
		WithChunkIndex(&stubChunkIndex{}),
	)
	if store.Pool() != env.pool {
		t.Fatal("expected Pool() to match env.pool")
	}

	// SpaceHooks: HasSpaceTables false before table creation.
	hasBefore, err := store.HasSpaceTables(ctx, env.spaceID)
	if err != nil || hasBefore {
		t.Fatalf("expected HasSpaceTables=false initially, got %v err=%v", hasBefore, err)
	}

	// CreateTable
	tws, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:              env.orgID,
		SpaceID:            env.spaceID,
		Slug:               "deals_full",
		Name:               "Deals Full",
		Description:        "Initial desc",
		ApprovalLockFields: []string{"status"},
		CreatedBy:          env.userID,
		Fields: []AddFieldInput{
			{FieldKey: "name", Name: "Deal Name", Type: FieldTypeText},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeCurrency},
			{FieldKey: "cost", Name: "Cost", Type: FieldTypeCurrency, Sensitive: true},
			{FieldKey: "margin", Name: "Margin", Type: FieldTypeFormula, Options: map[string]any{"expression": "amount - cost"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// SpaceHooks: HasSpaceTables true now, OnSpaceDelete evicts cache.
	hasAfter, err := store.HasSpaceTables(ctx, env.spaceID)
	if err != nil || !hasAfter {
		t.Fatalf("expected HasSpaceTables=true after create, got %v err=%v", hasAfter, err)
	}
	if err := store.OnSpaceDelete(ctx, env.spaceID, env.slug); err != nil {
		t.Fatalf("OnSpaceDelete: %v", err)
	}

	// ListTables by SpaceSlug and GetTableBySlug
	listed, err := store.ListTables(ctx, ListTablesFilter{OrgID: env.orgID, SpaceSlug: env.slug})
	if err != nil || len(listed) != 1 || listed[0].ID != tws.Table.ID {
		t.Fatalf("ListTables by space slug failed: %+v err=%v", listed, err)
	}
	bySlug, err := store.GetTableBySlug(ctx, env.spaceID, "deals_full")
	if err != nil || bySlug.Table.ID != tws.Table.ID {
		t.Fatalf("GetTableBySlug failed: %+v err=%v", bySlug, err)
	}

	// UpdateTable (valid + error cases)
	newName := "Deals Updated"
	newDesc := "Updated desc"
	pfID := tws.Fields[0].ID
	updatedTbl, err := store.UpdateTable(ctx, tws.Table.ID, UpdateTableInput{
		Name:               &newName,
		Description:        &newDesc,
		PrimaryFieldID:     &pfID,
		ApprovalLockFields: []string{"amount"},
	})
	if err != nil || updatedTbl.Name != newName || updatedTbl.PrimaryFieldID != pfID {
		t.Fatalf("UpdateTable failed: %+v err=%v", updatedTbl, err)
	}
	emptyName := "  "
	if _, err := store.UpdateTable(ctx, tws.Table.ID, UpdateTableInput{Name: &emptyName}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty table name, got %v", err)
	}
	badPF := uuid.NewString()
	if _, err := store.UpdateTable(ctx, tws.Table.ID, UpdateTableInput{PrimaryFieldID: &badPF}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for unknown primary_field_id, got %v", err)
	}

	// Views CRUD: CreateView, UpdateView, DeleteView (protect last remaining view)
	v1 := tws.Views[0]
	if err := store.DeleteView(ctx, tws.Table.ID, v1.ID); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid deleting last remaining view, got %v", err)
	}
	v2, err := store.CreateView(ctx, tws.Table.ID, "Kanban", ViewKindKanban, map[string]any{"group_by": "name"})
	if err != nil || v2.Kind != ViewKindKanban {
		t.Fatalf("CreateView: %+v err=%v", v2, err)
	}
	v2Name := "Board View"
	v2Kind := ViewKindGallery
	v2Pos := 5
	v2Upd, err := store.UpdateView(ctx, tws.Table.ID, v2.ID, UpdateViewInput{
		Name:     &v2Name,
		Kind:     &v2Kind,
		Config:   map[string]any{"cover_field": "name"},
		Position: &v2Pos,
	})
	if err != nil || v2Upd.Name != v2Name || v2Upd.Kind != ViewKindGallery || v2Upd.Position != 5 {
		t.Fatalf("UpdateView: %+v err=%v", v2Upd, err)
	}
	badKind := "invalid_kind"
	if _, err := store.UpdateView(ctx, tws.Table.ID, v2.ID, UpdateViewInput{Kind: &badKind}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad view kind, got %v", err)
	}
	if err := store.DeleteView(ctx, tws.Table.ID, v2.ID); err != nil {
		t.Fatalf("DeleteView v2: %v", err)
	}
	if err := store.DeleteView(ctx, tws.Table.ID, uuid.NewString()); !errors.Is(err, ErrInvalid) {
		// Only 1 view remains, so guard triggers ErrInvalid first.
		t.Fatalf("expected ErrInvalid when only 1 view remains, got %v", err)
	}

	// Fields: UpdateField (immutable field_key, destructive type change blocked by formula dependency unless Force, MergeOptions) & ReorderFields
	amountFld := tws.Fields[1]
	newKey := "renamed_key"
	if _, err := store.UpdateField(ctx, tws.Table.ID, amountFld.ID, UpdateFieldInput{FieldKey: &newKey}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid mutating field_key, got %v", err)
	}
	textType := FieldTypeText
	if _, err := store.UpdateField(ctx, tws.Table.ID, amountFld.ID, UpdateFieldInput{Type: &textType}); !errors.Is(err, ErrFieldHasDependents) {
		t.Fatalf("expected ErrFieldHasDependents for destructive type change on formula dep, got %v", err)
	}
	updAmtName := "Deal Amount"
	updPos := 1
	updSens := false
	updPreset := "extract_price"
	updFld, err := store.UpdateField(ctx, tws.Table.ID, amountFld.ID, UpdateFieldInput{
		Name:          &updAmtName,
		AIBlockPreset: &updPreset,
		Options:       map[string]any{"currency": "USD"},
		MergeOptions:  true,
		Position:      &updPos,
		Sensitive:     &updSens,
	})
	if err != nil || updFld.Name != updAmtName || updFld.AIBlockPreset != updPreset {
		t.Fatalf("UpdateField failed: %+v err=%v", updFld, err)
	}

	// ReorderFields (partial list appends remaining fields in order)
	reordered, err := store.ReorderFields(ctx, tws.Table.ID, []string{tws.Fields[2].ID, tws.Fields[0].ID})
	if err != nil || len(reordered) != len(tws.Fields) || reordered[0].ID != tws.Fields[2].ID || reordered[1].ID != tws.Fields[0].ID {
		t.Fatalf("ReorderFields failed: %+v err=%v", reordered, err)
	}
	if _, err := store.ReorderFields(ctx, tws.Table.ID, []string{uuid.NewString()}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for unknown field_id in reorder, got %v", err)
	}

	// UpsertRecord + approval_lock_fields enforcement + EventBus + GetRecord + SoftDeleteRecord + locked protection
	actor := Actor{Type: ActorUser, ID: env.userID}
	if _, lockErr := store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"name": "Acme Deal", "amount": 1000.0, "cost": 400.0},
	}); !errors.Is(lockErr, ErrApprovalRequired) {
		t.Fatalf("expected ErrApprovalRequired when writing locked field amount, got %v", lockErr)
	}
	rec, err := store.UpsertRecord(WithApprovedExecution(ctx, "test-approved-crud"), tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"name": "Acme Deal", "amount": 1000.0, "cost": 400.0},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}
	select {
	case ev := <-evCh:
		if ev.Type != extsdk.EventBaseRecordUpserted {
			t.Fatalf("unexpected CloudEvent type: %s", ev.Type)
		}
	case <-time.After(2 * time.Second):
		evMu.Lock()
		n := len(gotEvents)
		evMu.Unlock()
		t.Fatalf("timed out waiting for CloudEvent (got %d)", n)
	}
	gotNoSens, err := store.GetRecord(ctx, tws.Table.ID, rec.ID, false)
	if err != nil {
		t.Fatalf("GetRecord: %v", err)
	}
	if _, leaked := gotNoSens.Data["cost"]; leaked {
		t.Fatal("sensitive field cost leaked in GetRecord")
	}

	// Lock record -> SoftDeleteRecord must return ErrRecordLocked
	lockTrue := true
	if _, err := store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{RecordID: rec.ID, Data: map[string]any{"name": "Acme Deal"}, Locked: &lockTrue}); err != nil {
		t.Fatalf("lock record: %v", err)
	}
	if err := store.SoftDeleteRecord(ctx, tws.Table.ID, rec.ID, actor); !errors.Is(err, ErrRecordLocked) {
		t.Fatalf("expected ErrRecordLocked on SoftDeleteRecord, got %v", err)
	}
	// Unlock -> unapproved SoftDeleteRecord must hit approval_lock_fields gate, approved succeeds
	lockFalse := false
	if _, err := store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{RecordID: rec.ID, Data: map[string]any{"name": "Acme Deal"}, Locked: &lockFalse}); err != nil {
		t.Fatalf("unlock record: %v", err)
	}
	if err := store.SoftDeleteRecord(ctx, tws.Table.ID, rec.ID, actor); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("expected ErrApprovalRequired on SoftDeleteRecord with locked field amount, got %v", err)
	}
	if err := store.SoftDeleteRecord(WithApprovedExecution(ctx, "test-approved-delete"), tws.Table.ID, rec.ID, actor); err != nil {
		t.Fatalf("SoftDeleteRecord: %v", err)
	}
	if err := store.SoftDeleteRecord(WithApprovedExecution(ctx, "test-approved-delete-2"), tws.Table.ID, rec.ID, actor); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second SoftDeleteRecord, got %v", err)
	}

	// ListRevisionsFiltered strips sensitive columns when canViewSensitive=false
	revsNoSens, err := store.ListRevisionsFiltered(ctx, tws.Table.ID, rec.ID, 10, false)
	if err != nil || len(revsNoSens) == 0 {
		t.Fatalf("ListRevisionsFiltered failed: len=%d err=%v", len(revsNoSens), err)
	}
	for _, r := range revsNoSens {
		if _, leaked := r.AfterDiff["cost"]; leaked {
			t.Fatalf("sensitive field cost leaked in revision after_diff: %+v", r)
		}
		if _, leaked := r.BeforeDiff["cost"]; leaked {
			t.Fatalf("sensitive field cost leaked in revision before_diff: %+v", r)
		}
	}

	// CleanupInvalidIndexes on store
	if _, err := store.CleanupInvalidIndexes(ctx); err != nil {
		t.Fatalf("CleanupInvalidIndexes: %v", err)
	}

	// DeleteTable
	if err := store.DeleteTable(ctx, tws.Table.ID); err != nil {
		t.Fatalf("DeleteTable: %v", err)
	}
	if err := store.DeleteTable(ctx, tws.Table.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound deleting already-deleted table, got %v", err)
	}
}

func TestPG17_BulkDuplicateStagedBatchesAndLinksReverseRecalc(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Target table: suppliers
	suppliers, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Suppliers",
		Fields: []AddFieldInput{
			{FieldKey: "company", Name: "Company", Type: FieldTypeText},
			{FieldKey: "rating", Name: "Rating", Type: FieldTypeNumber},
			{FieldKey: "secret_tier", Name: "Secret Tier", Type: FieldTypeText, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("create suppliers: %v", err)
	}
	sup1, err := env.store.UpsertRecord(ctx, suppliers.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"company": "Alpha Mfg", "rating": 100.0, "secret_tier": "S"}})
	if err != nil {
		t.Fatalf("seed sup1: %v", err)
	}
	sup2, err := env.store.UpsertRecord(ctx, suppliers.Table.ID, actor, UpsertRecordInput{Data: map[string]any{"company": "Beta Works", "rating": 200.0, "secret_tier": "A"}})
	if err != nil {
		t.Fatalf("seed sup2: %v", err)
	}

	// Source table: orders linking to suppliers with lookup + rollup + formula
	orders, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Purchase Orders",
		Fields: []AddFieldInput{
			{FieldKey: "po_no", Name: "PO No", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "supplier_links", Name: "Suppliers", Type: FieldTypeLink, Options: map[string]any{"target_table_id": suppliers.Table.ID}},
			{FieldKey: "supplier_names", Name: "Supplier Names", Type: FieldTypeLookup, Options: map[string]any{"link_field_key": "supplier_links", "target_field_key": "company"}},
			{FieldKey: "rating_sum", Name: "Rating Sum", Type: FieldTypeRollup, Options: map[string]any{"link_field_key": "supplier_links", "target_field_key": "rating", "aggregation": "sum"}},
			{FieldKey: "weighted", Name: "Weighted", Type: FieldTypeFormula, Options: map[string]any{"expression": "rating_sum * qty"}},
		},
	})
	if err != nil {
		t.Fatalf("create orders: %v", err)
	}

	// SearchLinkCandidates
	candRes, err := env.store.SearchLinkCandidates(ctx, orders.Table.ID, "supplier_links", "Alpha", 10, false)
	if err != nil || len(candRes.Items) != 1 || candRes.Items[0].ID != sup1.ID || candRes.Items[0].DisplayTitle != "Alpha Mfg" {
		t.Fatalf("SearchLinkCandidates failed: %+v err=%v", candRes, err)
	}
	if _, err := env.store.SearchLinkCandidates(ctx, orders.Table.ID, "po_no", "", 10, false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for non-link field, got %v", err)
	}
	if _, err := env.store.SearchLinkCandidates(ctx, orders.Table.ID, "nonexistent", "", 10, false); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown field, got %v", err)
	}

	// ProposeUpsertBatch dry-run resolves live lookup/rollup values via loadProposalLookupValues!
	prop, err := env.store.ProposeUpsertBatch(ctx, orders.Table.ID, actor, []BatchRowInput{
		{Data: map[string]any{"po_no": "PO-100", "qty": 2.0, "supplier_links": []string{sup1.ID, sup2.ID}}},
	})
	if err != nil {
		t.Fatalf("ProposeUpsertBatch: %v", err)
	}
	if prop.Rows[0].PreviewComputed["rating_sum"] != 300.0 || prop.Rows[0].PreviewComputed["weighted"] != 600.0 {
		t.Fatalf("expected proposal lookup/rollup dry-run 300/600, got %+v", prop.Rows[0].PreviewComputed)
	}

	// Durable StagedBatch CRUD: Save, List, Get, Delete
	if err := env.store.SaveStagedBatch(ctx, StagedBatchRecord{
		ID:          prop.ProposalID,
		TableID:     orders.Table.ID,
		SpaceID:     env.spaceID,
		SummaryText: "PO Proposal",
		ExtractMode: "manual",
		Rows:        []BatchRowInput{{Data: map[string]any{"po_no": "PO-100", "qty": 2.0, "supplier_links": []string{sup1.ID, sup2.ID}}}},
		Proposal:    prop,
		CreatedBy:   env.userID,
	}); err != nil {
		t.Fatalf("SaveStagedBatch: %v", err)
	}
	batches, err := env.store.ListStagedBatches(ctx, orders.Table.ID)
	if err != nil || len(batches) != 1 || batches[0].ID != prop.ProposalID {
		t.Fatalf("ListStagedBatches failed: %+v err=%v", batches, err)
	}
	gotBatch, found, err := env.store.GetStagedBatch(ctx, orders.Table.ID, prop.ProposalID)
	if err != nil || !found || gotBatch.SummaryText != "PO Proposal" {
		t.Fatalf("GetStagedBatch failed: found=%v batch=%+v err=%v", found, gotBatch, err)
	}
	if _, foundBad, err := env.store.GetStagedBatch(ctx, orders.Table.ID, "not-a-uuid"); err != nil || foundBad {
		t.Fatalf("expected false,nil for invalid uuid, got %v %v", foundBad, err)
	}
	deleted, err := env.store.DeleteStagedBatch(ctx, orders.Table.ID, prop.ProposalID)
	if err != nil || !deleted {
		t.Fatalf("DeleteStagedBatch failed: deleted=%v err=%v", deleted, err)
	}
	if del2, err := env.store.DeleteStagedBatch(ctx, orders.Table.ID, "not-a-uuid"); err != nil || del2 {
		t.Fatalf("expected false,nil deleting invalid uuid, got %v %v", del2, err)
	}

	// CommitBatch -> creates PO-100 linked to sup1 & sup2
	commitRes, err := env.store.CommitBatch(ctx, orders.Table.ID, actor, prop.ProposalID, []BatchRowInput{
		{Data: map[string]any{"po_no": "PO-100", "qty": 2.0, "supplier_links": []string{sup1.ID, sup2.ID}}},
	})
	if err != nil || commitRes.Inserted != 1 {
		t.Fatalf("CommitBatch failed: %+v err=%v", commitRes, err)
	}
	poID := commitRes.RecordIDs[0]

	// Reverse recalculation: update sup1 rating 100 -> 500 via BulkRecords and verify orders.rating_sum updates to 700!
	bulkUpd, err := env.store.BulkRecords(ctx, suppliers.Table.ID, actor, BulkRecordsInput{
		Action:    "update",
		RecordIDs: []string{sup1.ID},
		Patch:     map[string]any{"rating": 500.0},
	})
	if err != nil || bulkUpd.Updated != 1 {
		t.Fatalf("BulkRecords patch update: %+v err=%v", bulkUpd, err)
	}
	poAfter, err := env.store.GetRecord(ctx, orders.Table.ID, poID, true)
	if err != nil {
		t.Fatalf("GetRecord poAfter: %v", err)
	}
	if poAfter.Computed["rating_sum"] != 700.0 || poAfter.Computed["weighted"] != 1400.0 {
		t.Fatalf("expected reverse recalc rating_sum=700 weighted=1400, got %+v", poAfter.Computed)
	}

	// DuplicateRecord
	dupRec, err := env.store.DuplicateRecord(ctx, orders.Table.ID, poID, actor)
	if err != nil || dupRec.ID == poID || dupRec.AutoNumber <= poAfter.AutoNumber || dupRec.Computed["rating_sum"] != 700.0 {
		t.Fatalf("DuplicateRecord failed: %+v err=%v", dupRec, err)
	}

	// BulkRecords: ValuesList (insert + update), duplicate, delete, and invalid inputs
	bulkMix, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{
		Action: "update",
		ValuesList: []BulkRowValue{
			{RecordID: poID, Data: map[string]any{"qty": 3.0}},
			{Data: map[string]any{"po_no": "PO-200", "qty": 1.0, "supplier_links": []string{sup2.ID}}},
		},
	})
	if err != nil || bulkMix.Inserted != 1 || bulkMix.Updated != 1 || bulkMix.Affected != 2 {
		t.Fatalf("BulkRecords ValuesList failed: %+v err=%v", bulkMix, err)
	}
	bulkDup, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{
		Action:    "duplicate",
		RecordIDs: []string{poID},
	})
	if err != nil || bulkDup.Inserted != 1 {
		t.Fatalf("BulkRecords duplicate failed: %+v err=%v", bulkDup, err)
	}
	bulkDel, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{
		Action:    "delete",
		RecordIDs: []string{dupRec.ID, bulkDup.RecordIDs[0]},
	})
	if err != nil || bulkDel.Deleted != 2 {
		t.Fatalf("BulkRecords delete failed: %+v err=%v", bulkDel, err)
	}
	// Undo bulk delete restores both soft-deleted rows!
	undoDel, err := env.store.UndoBatch(ctx, orders.Table.ID, actor, bulkDel.BatchID)
	if err != nil || undoDel.Restored != 2 {
		t.Fatalf("UndoBatch of bulk delete failed: %+v err=%v", undoDel, err)
	}

	// BulkRecords validation errors
	if _, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{Action: "drop"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad bulk action, got %v", err)
	}
	if _, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{Action: "update"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty bulk update, got %v", err)
	}
	if _, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{Action: "update", RecordIDs: []string{poID}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for missing patch, got %v", err)
	}
	if _, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{Action: "delete"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty bulk delete, got %v", err)
	}
	if _, err := env.store.BulkRecords(ctx, orders.Table.ID, actor, BulkRecordsInput{Action: "duplicate"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty bulk duplicate, got %v", err)
	}
}

func TestPG17_QueryFiltersSortsPreviewFormulaAndSearchRecords(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Filter Matrix",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "tags", Name: "Tags", Type: FieldTypeMultiSelect},
			{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "due", Name: "Due", Type: FieldTypeDate},
			{FieldKey: "active", Name: "Active", Type: FieldTypeCheckbox},
			{FieldKey: "secret", Name: "Secret", Type: FieldTypeNumber, Sensitive: true},
			{FieldKey: "label_calc", Name: "Label Calc", Type: FieldTypeFormula, Options: map[string]any{"expression": `CONCAT(title, "-OK")`, "return_type": FieldTypeText}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	seed := []map[string]any{
		{"title": "Alpha Widget", "tags": []string{"vip", "fast"}, "price": 100.0, "due": "2026-01-10", "active": true, "secret": 10.0},
		{"title": "Beta Gadget", "tags": []string{"std"}, "price": 250.0, "due": "2026-03-20", "active": false, "secret": 20.0},
		{"title": "星海订单处理", "tags": []string{}, "price": 500.0, "due": "2026-06-15", "active": true, "secret": 30.0},
	}
	for _, row := range seed {
		if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{Data: row}); err != nil {
			t.Fatalf("seed row: %v", err)
		}
	}

	// Matrix of filters across auto_number, array, numeric/currency, date, text, checkbox, OR conjunction.
	filterCases := []struct {
		name      string
		in        QueryRecordsInput
		wantTotal int64
	}{
		{"auto_number eq", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "eq", Value: 1}}}, 1},
		{"auto_number gte", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "gte", Value: 2}}}, 2},
		{"auto_number in", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "in", Value: []any{1, 3}}}}, 2},
		{"auto_number not_in", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "not_in", Value: []any{2}}}}, 2},
		{"auto_number in empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "in", Value: []string{}}}}, 0},
		{"auto_number not_in empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "not_in", Value: []string{}}}}, 3},
		{"auto_number is_empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "is_empty"}}}, 0},
		{"auto_number not_empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "auto_number", Op: "not_empty"}}}, 3},
		{"array eq", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "eq", Value: "vip"}}}, 1},
		{"array contains", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "contains", Value: "fa"}}}, 1},
		{"array not_contains", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "not_contains", Value: "vip"}}}, 2},
		{"array neq", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "neq", Value: "std"}}}, 2},
		{"array in", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "in", Value: []string{"vip", "std"}}}}, 2},
		{"array not_in", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "not_in", Value: []string{"vip"}}}}, 2},
		{"array is_empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "is_empty"}}}, 1},
		{"array not_empty", QueryRecordsInput{Filters: []QueryFilter{{Field: "tags", Op: "not_empty"}}}, 2},
		{"currency gt", QueryRecordsInput{Filters: []QueryFilter{{Field: "price", Op: "gt", Value: 150}}}, 2},
		{"currency neq", QueryRecordsInput{Filters: []QueryFilter{{Field: "price", Op: "neq", Value: 250}}}, 2},
		{"date gte", QueryRecordsInput{Filters: []QueryFilter{{Field: "due", Op: "gte", Value: "2026-03-01"}}}, 2},
		{"date neq", QueryRecordsInput{Filters: []QueryFilter{{Field: "due", Op: "neq", Value: "2026-01-10"}}}, 2},
		{"text starts_with", QueryRecordsInput{Filters: []QueryFilter{{Field: "title", Op: "starts_with", Value: "Alpha"}}}, 1},
		{"text not_contains", QueryRecordsInput{Filters: []QueryFilter{{Field: "title", Op: "not_contains", Value: "Widget"}}}, 2},
		{"text in", QueryRecordsInput{Filters: []QueryFilter{{Field: "title", Op: "in", Value: []string{"Alpha Widget", "Beta Gadget"}}}}, 2},
		{"text not_in", QueryRecordsInput{Filters: []QueryFilter{{Field: "title", Op: "not_in", Value: []string{"Alpha Widget"}}}}, 2},
		{"checkbox eq", QueryRecordsInput{Filters: []QueryFilter{{Field: "active", Op: "eq", Value: true}}}, 2},
		{"or conjunction", QueryRecordsInput{FilterConjunction: "or", Filters: []QueryFilter{{Field: "title", Op: "eq", Value: "Alpha Widget"}, {Field: "price", Op: "gte", Value: 500}}}, 2},
		{"search cjk fallback", QueryRecordsInput{Search: "订单"}, 1},
	}

	for _, tc := range filterCases {
		res, err := env.store.QueryRecords(ctx, tbl.Table.ID, tc.in)
		if err != nil {
			t.Errorf("%s failed: %v", tc.name, err)
			continue
		}
		if res.Total != tc.wantTotal {
			t.Errorf("%s: got total=%d, want %d", tc.name, res.Total, tc.wantTotal)
		}
	}

	// Sorts across system columns, currency, date, text formula
	for _, srt := range []QuerySort{
		{Field: "created_at", Desc: true},
		{Field: "updated_at", Desc: false},
		{Field: "price", Desc: true},
		{Field: "due", Desc: false},
		{Field: "label_calc", Desc: false},
	} {
		res, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{Limit: 2, Sorts: []QuerySort{srt}, SkipTotal: true})
		if err != nil || len(res.Items) != 2 || res.Total != -1 || res.NextCursor == "" {
			t.Fatalf("sort %+v failed: len=%d total=%d cursor=%q err=%v", srt, len(res.Items), res.Total, res.NextCursor, err)
		}
	}

	// Sensitive filter/sort blocked with ErrForbidden
	if _, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Filters: []QueryFilter{{Field: "secret", Op: "gt", Value: 5}},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden filtering sensitive field, got %v", err)
	}
	if _, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Sorts: []QuerySort{{Field: "secret", Desc: true}},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden sorting sensitive field, got %v", err)
	}

	// PreviewFormula: valid, sensitive blocked, cycle blocked, syntax error
	prevOK, err := env.store.PreviewFormula(ctx, tbl.Table.ID, `ROUND(price * 1.1, 2)`, "", 5, false)
	if err != nil || !prevOK.Valid || len(prevOK.Samples) != 3 || prevOK.Samples[0].Value != 110.0 {
		t.Fatalf("PreviewFormula valid failed: %+v err=%v", prevOK, err)
	}
	prevSens, err := env.store.PreviewFormula(ctx, tbl.Table.ID, `secret * 2`, "", 5, false)
	if err != nil || prevSens.Valid || !strings.Contains(prevSens.Error, "sensitive") {
		t.Fatalf("PreviewFormula sensitive guard failed: %+v err=%v", prevSens, err)
	}
	prevCycle, err := env.store.PreviewFormula(ctx, tbl.Table.ID, `label_calc`, "label_calc", 5, true)
	if err != nil || prevCycle.Valid || !strings.Contains(prevCycle.Error, "cyclic") {
		t.Fatalf("PreviewFormula cycle guard failed: %+v err=%v", prevCycle, err)
	}
	prevBad, err := env.store.PreviewFormula(ctx, tbl.Table.ID, `BAD_FN(price)`, "", 5, true)
	if err != nil || prevBad.Valid || prevBad.Error == "" {
		t.Fatalf("PreviewFormula invalid expr failed: %+v err=%v", prevBad, err)
	}

	// SearchRecords (search.go): FTS hit, CJK mid-word Phase 2 fallback, sensitive stripping, empty space guard
	ftsHits, err := env.store.SearchRecords(ctx, []string{env.spaceID}, "Alpha", 10, false)
	if err != nil || len(ftsHits) != 1 || ftsHits[0].Data["title"] != "Alpha Widget" {
		t.Fatalf("SearchRecords FTS failed: %+v err=%v", ftsHits, err)
	}
	if _, leaked := ftsHits[0].Data["secret"]; leaked {
		t.Fatal("SearchRecords leaked sensitive field secret")
	}
	cjkHits, err := env.store.SearchRecords(ctx, []string{env.spaceID}, "订单", 10, true)
	if err != nil || len(cjkHits) != 1 || cjkHits[0].Data["secret"] == nil {
		t.Fatalf("SearchRecords CJK fallback failed: %+v err=%v", cjkHits, err)
	}
	if none, err := env.store.SearchRecords(ctx, nil, "Alpha", 10, false); err != nil || len(none) != 0 {
		t.Fatalf("expected empty hits for empty spaces, got %+v err=%v", none, err)
	}
}

func TestPG17_ExportImportCSVXLSXAndAIExtractEndToEnd(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "SKU Catalog",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "name", Name: "商品名称", Type: FieldTypeText},
			{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "discount", Name: "Discount", Type: FieldTypePercent},
			{FieldKey: "in_stock", Name: "In Stock", Type: FieldTypeCheckbox},
			{FieldKey: "tags", Name: "Tags", Type: FieldTypeMultiSelect},
			{FieldKey: "launch_date", Name: "Launch Date", Type: FieldTypeDate},
			{FieldKey: "secret_cost", Name: "Secret Cost", Type: FieldTypeCurrency, Sensitive: true},
			{FieldKey: "net_price", Name: "Net Price", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(price * (1 - discount / 100), 2)"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// 1. ImportCSV (with UTF-8 BOM + coercion error row)
	csvPayload := "\ufeffsku,商品名称,Price,Discount,In Stock,Tags,Launch Date,UnknownCol\n" +
		"SKU-01,Alpha Lamp,$120.00,10%,yes,\"home, led\",2026-01-15,ignored\n" +
		"SKU-02,Beta Fan,USD 80.00,5%,no,office,2026-02-20,ignored\n"
	impRes, err := env.store.ImportCSV(ctx, tbl.Table.ID, actor, strings.NewReader(csvPayload))
	if err != nil || impRes.Inserted != 2 || len(impRes.UnmatchedColumns) != 1 {
		t.Fatalf("ImportCSV failed: %+v err=%v", impRes, err)
	}

	// 2. ExportCSV (without sensitive column)
	var csvBuf bytes.Buffer
	if err := env.store.ExportCSV(ctx, tbl.Table.ID, false, &csvBuf); err != nil {
		t.Fatalf("ExportCSV: %v", err)
	}
	csvRows, err := csv.NewReader(&csvBuf).ReadAll()
	if err != nil || len(csvRows) != 3 {
		t.Fatalf("unexpected exported csv rows: %+v err=%v", csvRows, err)
	}
	for _, h := range csvRows[0] {
		if h == "secret_cost" {
			t.Fatal("sensitive column secret_cost leaked into ExportCSV header")
		}
	}

	// 3. ExportXLSX -> PreviewImport(xlsx) -> CommitImport(xlsx, upsert + stage_only + skip_invalid_rows)
	var xlsxBuf bytes.Buffer
	if err := env.store.ExportXLSX(ctx, tbl.Table.ID, false, &xlsxBuf); err != nil {
		t.Fatalf("ExportXLSX: %v", err)
	}
	prevXLSX, err := env.store.PreviewImport(ctx, tbl.Table.ID, "", xlsxBuf.Bytes(), "")
	if err != nil || prevXLSX.Format != "xlsx" || prevXLSX.TotalRows != 2 {
		t.Fatalf("PreviewImport xlsx failed: %+v err=%v", prevXLSX, err)
	}

	// TSV PreviewImport with coercion warnings
	tsvData := []byte("SKU\tPrice\tLaunch Date\nSKU-01\tnot-a-num\tbad-date\nSKU-03\t$200\t2026-04-01\n")
	prevTSV, err := env.store.PreviewImport(ctx, tbl.Table.ID, "csv", tsvData, "")
	if err != nil || len(prevTSV.Warnings) < 2 {
		t.Fatalf("PreviewImport TSV warnings expected >=2, got %+v err=%v", prevTSV, err)
	}

	// CommitImport with UpsertKeyField + SkipInvalidRows + StageOnly
	stageImp, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:          "csv",
		RawBytes:        tsvData,
		UpsertKeyField:  "sku",
		SkipInvalidRows: true,
		StageOnly:       true,
	})
	if err != nil || stageImp.Skipped != 1 || stageImp.Inserted != 1 || stageImp.StagedProposal == nil {
		t.Fatalf("CommitImport StageOnly failed: %+v err=%v", stageImp, err)
	}

	// CommitImport with UpsertKeyField updating existing SKU-01
	updCSV := []byte("sku,price\nSKU-01,150.00\n")
	upsertImp, err := env.store.CommitImport(ctx, tbl.Table.ID, actor, ImportCommitInput{
		Format:         "csv",
		RawBytes:       updCSV,
		UpsertKeyField: "sku",
	})
	if err != nil || upsertImp.Updated != 1 || upsertImp.Inserted != 0 {
		t.Fatalf("CommitImport upsert failed: %+v err=%v", upsertImp, err)
	}

	// XLSX error cases: missing sheet & corrupt xlsx
	if _, err := env.store.PreviewImport(ctx, tbl.Table.ID, "xlsx", xlsxBuf.Bytes(), "NoSuchSheet"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for missing sheet, got %v", err)
	}
	if _, err := env.store.PreviewImport(ctx, tbl.Table.ID, "xlsx", []byte("not-a-zip"), ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for corrupt xlsx, got %v", err)
	}
	// Empty sheet in xlsx
	ef := excelize.NewFile()
	var emptyXLSX bytes.Buffer
	_ = ef.Write(&emptyXLSX)
	_ = ef.Close()
	if _, err := env.store.PreviewImport(ctx, tbl.Table.ID, "xlsx", emptyXLSX.Bytes(), ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty xlsx sheet, got %v", err)
	}

	// 4. AIExtractTable with ChunkIndex + ReadSpaceFile + SearchKB + LLM + fallback + Upsert mode
	env.store.SetChunkIndex(&stubChunkIndex{
		chunks: []contracts.ChunkRecord{
			{
				SourceURI:  "fdb://" + env.slug + "/vfs/file/f1",
				Content:    "| sku | name | price |\n|---|---|---|\n| SKU-01 | Alpha Lamp Pro | $199.00 |",
				AnchorMeta: map[string]any{"page": 2.0, "bbox": []any{1.0, 2.0, 3.0, 4.0}},
			},
		},
	})
	defer env.store.SetChunkIndex(nil)

	aiRes, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{
		SpaceSlug:        env.slug,
		FilePaths:        []string{"docs/catalog.pdf", "docs/missing.txt"},
		Query:            "lamp",
		Mode:             "upsert",
		MatchFieldKey:    "sku",
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorAgent, ID: env.userID},
		CreatedBy:        env.userID,
		ReadSpaceFile: func(_ context.Context, _, relPath string) ([]byte, string, error) {
			if relPath == "docs/missing.txt" {
				return nil, "", errors.New("file not found")
			}
			return []byte("fallback plain text"), "file-1", nil
		},
		SearchKB: func(_ context.Context, _, _ string, _ int) ([]AIExtractEvidenceChunk, error) {
			return []AIExtractEvidenceChunk{{SourceTitle: "kb.md", URI: "fdb://kb/1", Page: 1, Content: "SKU-04: Gamma Desk"}}, nil
		},
		ChatComplete: func(_ context.Context, _ AIExtractPrompt) (string, error) {
			return "```json\n{\"rows\":[{\"data\":{\"sku\":\"SKU-01\",\"name\":\"Alpha Lamp Pro\",\"price\":199},\"sources\":{\"sku\":{\"chunk_id\":\"C1\",\"quote\":\"SKU-01\",\"confidence\":0.95}}}]}\n```", nil
		},
	})
	if err != nil {
		t.Fatalf("AIExtractTable LLM mode failed: %v", err)
	}
	if aiRes.ExtractMode != AIExtractModeLLM || aiRes.Summary.UpdateCount != 1 || len(aiRes.Warnings) != 1 {
		t.Fatalf("unexpected AIExtractResult: mode=%s summary=%+v warnings=%v", aiRes.ExtractMode, aiRes.Summary, aiRes.Warnings)
	}

	// LLM error -> ClassifyLLMError -> Heuristic fallback
	fallbackRes, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{
		SpaceSlug:         env.slug,
		RawText:           "sku: SKU-99\n商品名称: Delta Chair\nPrice: $320",
		SkipPersistStaged: true,
		ChatComplete: func(_ context.Context, _ AIExtractPrompt) (string, error) {
			return "", errors.New("upstream 503")
		},
		ClassifyLLMError: func(e error) string {
			return fmt.Sprintf("custom fallback: %v", e)
		},
	})
	if err != nil || fallbackRes.ExtractMode != AIExtractModeHeuristic || len(fallbackRes.Rows) != 1 {
		t.Fatalf("AIExtractTable fallback failed: %+v err=%v", fallbackRes, err)
	}

	// Empty evidence -> ErrInvalid; Unextractable content -> ErrNoExtractedRecords
	if _, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty evidence, got %v", err)
	}
	if _, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{
		RawText:      "---",
		TargetFields: []string{"price"},
	}); !errors.Is(err, ErrNoExtractedRecords) {
		t.Fatalf("expected ErrNoExtractedRecords when no fields extractable, got %v", err)
	}
}
