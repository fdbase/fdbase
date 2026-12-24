package tables

import (
	"fmt"
	"math"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestFormulaFastPathSemanticParity(t *testing.T) {
	eng := NewFormulaEngine(nil)

	env := map[string]any{
		"price":    125.5,
		"qty":      12.0,
		"int_a":    10,
		"int_b":    4,
		"zero":     0.0,
		"int_zero": 0,
		"discount": 0.15,
		"nil_val":  nil,
		"empty":    "",
		"region":   "cn-shanghai",
		"cjk":      "上海总部研发中心",
		"flag_t":   true,
		"flag_f":   false,
		"nums":     []any{10.0, 20.0, 30.0},
		"nan_val":  math.NaN(),
		"inf_val":  math.Inf(1),
		"ninf_val": math.Inf(-1),
		"big_a":    int64(1<<53 + 1),
		"big_b":    int64(1 << 53),
	}

	expressions := []string{
		`price * qty`,
		`int_a + int_b`,
		`int_a - int_b`,
		`int_a * int_b`,
		`int_a / int_b`,
		`int_a % int_b`,
		`price / zero`,
		`int_a / int_zero`,
		`-price`,
		`+int_a`,
		`!flag_f`,
		`flag_t && !flag_f`,
		`flag_f || flag_t`,
		`price > 100 ? "high" : "low"`,
		`ROUND(IF(qty > 10, price * qty * (1 - COALESCE(discount, 0)), price * qty), 2)`,
		`ROUND(COALESCE(nil_val, empty, price), 1)`,
		`ABS(-42.75)`,
		`CEIL(12.1)`,
		`FLOOR(12.9)`,
		`MIN(10, 3, 25, -4)`,
		`MAX(10, 3, 25, -4)`,
		`SUM(nums, 5)`,
		`AVG(nums)`,
		`COUNT(nums, nil_val, "ok")`,
		`EMPTY(nil_val)`,
		`EMPTY(empty)`,
		`EMPTY(region)`,
		`CONCAT(UPPER(region), "-", LEFT(cjk, 2), "-", RIGHT(cjk, 2))`,
		`LEN(cjk)`,
		`TRIM("  hello world  ")`,
		`LOWER("HELLO")`,
		`CONTAINS(cjk, "研发")`,
		`REPLACE(region, "-", "_")`,
		`FX(100, "USD", "USD")`,
		`YEAR("2026-12-24")`,
		`MONTH("2026-12-24")`,
		`DAY("2026-12-24")`,
		`DATEDIFF("2026-01-01", "2026-01-11", "days")`,
		`DATEADD("2026-01-01", 10, "days")`,
		`nil_val == nil`,
		`nil_val != nil`,
		`int_a == 10`,
		`"a" + "b"`,
		`ROUND(nan_val, 2)`,
		`ABS(inf_val)`,
		`CEIL(ninf_val)`,
		`FLOOR(nan_val)`,
		`ROUND(COALESCE(10, ROUND("bad")), 2)`,
		`big_a > big_b`,
		`big_a == big_b`,
		`big_a < big_b`,
		`big_a >= big_b`,
		`IF(big_a > big_b, 1, 0)`,
	}

	for _, exprStr := range expressions {
		entry, err := eng.compileWithMeta(exprStr)
		if err != nil {
			t.Fatalf("compileWithMeta(%q) failed: %v", exprStr, err)
		}
		gotFast, errFast := eng.Eval(exprStr, env)
		gotVM, errVM := eng.runVMProgram(entry.prog, env)
		if (errFast != nil) != (errVM != nil) {
			t.Fatalf("expr %q error mismatch: fast=%v vm=%v", exprStr, errFast, errVM)
		}
		if errFast != nil {
			continue
		}
		if f1, ok1 := gotFast.(float64); ok1 {
			f2, ok2 := gotVM.(float64)
			if !ok2 || math.Abs(f1-f2) > 1e-9 {
				t.Fatalf("expr %q float mismatch: fast=%v (%T) vm=%v (%T)", exprStr, gotFast, gotFast, gotVM, gotVM)
			}
			continue
		}
		if !reflect.DeepEqual(gotFast, gotVM) {
			t.Fatalf("expr %q result mismatch: fast=%#v (%T) vm=%#v (%T)", exprStr, gotFast, gotFast, gotVM, gotVM)
		}
	}
}

func TestFormulaExprCacheBoundedEviction(t *testing.T) {
	for _, capLimit := range []int{5, 24} {
		eng := NewFormulaEngine(nil)
		eng.SetExprCacheSize(capLimit)

		for i := 0; i < capLimit*10; i++ {
			exprStr := fmt.Sprintf("price * %d + %d", i+1, i)
			got, err := eng.Eval(exprStr, map[string]any{"price": 2.0})
			if err != nil {
				t.Fatalf("Eval(%q) error: %v", exprStr, err)
			}
			want := float64(2*(i+1) + i)
			if got != want {
				t.Fatalf("Eval(%q) = %v, want %v", exprStr, got, want)
			}
			if cur := eng.ExprCacheLen(); cur > capLimit {
				t.Fatalf("expr cache exceeded cap %d: got %d", capLimit, cur)
			}
		}

		// Verify cache hits increment on repeated evaluation.
		hitsBefore, _ := eng.ExprCacheStats()
		hotExpr := "ROUND(price * qty, 2)"
		for i := 0; i < 10; i++ {
			if _, err := eng.Eval(hotExpr, map[string]any{"price": 10.5, "qty": 3.0}); err != nil {
				t.Fatalf("Eval hotExpr failed: %v", err)
			}
		}
		hitsAfter, _ := eng.ExprCacheStats()
		if hitsAfter-hitsBefore < 9 {
			t.Fatalf("expected >= 9 cache hits, got %d", hitsAfter-hitsBefore)
		}
	}
}

func TestFormulaEngineConcurrentRace(t *testing.T) {
	eng := NewFormulaEngine(nil)
	eng.SetExprCacheSize(32)
	fields := buildBenchFormulaFields()
	sorted, progs, err := eng.ValidateAndSortComputedFields(fields)
	if err != nil {
		t.Fatalf("ValidateAndSortComputedFields: %v", err)
	}

	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(gid int) {
			defer wg.Done()
			for i := 0; i < 60; i++ {
				exprStr := fmt.Sprintf("ROUND(price * %d + qty, 2)", (gid*7+i)%48+1)
				val, err := eng.Eval(exprStr, map[string]any{"price": 12.5, "qty": float64(i)})
				if err != nil {
					t.Errorf("concurrent Eval failed: %v", err)
					return
				}
				want := roundFloat(12.5*float64((gid*7+i)%48+1)+float64(i), 2)
				if val != want {
					t.Errorf("concurrent Eval(%q) = %v, want %v", exprStr, val, want)
					return
				}
				comp, errs := eng.EvaluateRecordComputed(fields, sorted, progs, int64(i+1), map[string]any{
					"unit_price":   map[string]any{"amount": 100.0, "currency": "USD"},
					"qty":          float64(10 + i%5),
					"discount_pct": 0.1,
					"tax_rate":     0.08,
					"region":       "us-west",
				}, nil)
				if len(errs) > 0 || comp["grand_total"] == nil {
					t.Errorf("concurrent EvaluateRecordComputed failed: comp=%v errs=%v", comp, errs)
					return
				}
			}
		}(g)
	}
	wg.Wait()

	if eng.ExprCacheLen() > 32 {
		t.Fatalf("concurrent cache exceeded cap 32: got %d", eng.ExprCacheLen())
	}
}

func TestFormulaEvaluateRecordComputedNameCollisionParity(t *testing.T) {
	eng := NewFormulaEngine(nil)
	// Field "base" has Name "Shared"; computed field "calc" also has Name "Shared".
	// BuildEvalEnv keeps the first field's binding for "Shared", so "calc" must NOT overwrite "Shared".
	fields := []Field{
		{FieldKey: "base", Name: "Shared", Type: FieldTypeNumber},
		{FieldKey: "calc", Name: "Shared", Type: FieldTypeFormula, Options: map[string]any{"expression": "base * 2"}},
		{FieldKey: "check", Name: "Check", Type: FieldTypeFormula, Options: map[string]any{"expression": "Shared + calc"}},
	}
	sorted, progs, err := eng.ValidateAndSortComputedFields(fields)
	if err != nil {
		t.Fatalf("ValidateAndSortComputedFields: %v", err)
	}
	comp, errs := eng.EvaluateRecordComputed(fields, sorted, progs, 1, map[string]any{"base": 5.0}, nil)
	if len(errs) > 0 {
		t.Fatalf("unexpected errs: %v", errs)
	}
	// Shared == base (5.0), calc == 10.0, check == 5.0 + 10.0 == 15.0
	if comp["calc"] != 10.0 || comp["check"] != 15.0 {
		t.Fatalf("name collision mismatch: got calc=%v check=%v (want 10, 15)", comp["calc"], comp["check"])
	}

	// Guard against computed field Name colliding with "auto_number" or an earlier currency "<key>_currency".
	fields2 := []Field{
		{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency, Options: map[string]any{"currency": "USD"}},
		{FieldKey: "f_auto", Name: "auto_number", Type: FieldTypeFormula, Options: map[string]any{"expression": "price * 2"}},
		{FieldKey: "f_cur", Name: "price_currency", Type: FieldTypeFormula, Options: map[string]any{"expression": "price * 3"}},
		{FieldKey: "verify_auto", Name: "VerifyAuto", Type: FieldTypeFormula, Options: map[string]any{"expression": "auto_number + f_auto"}},
		{FieldKey: "verify_cur", Name: "VerifyCur", Type: FieldTypeFormula, Options: map[string]any{"expression": `CONCAT(price_currency, "-", f_cur)`}},
	}
	sorted2, progs2, err := eng.ValidateAndSortComputedFields(fields2)
	if err != nil {
		t.Fatalf("ValidateAndSortComputedFields(fields2): %v", err)
	}
	rowData := map[string]any{"price": map[string]any{"amount": 10.0, "currency": "EUR"}}
	comp2, errs2 := eng.EvaluateRecordComputed(fields2, sorted2, progs2, 7, rowData, nil)
	if len(errs2) > 0 {
		t.Fatalf("unexpected errs2: %v", errs2)
	}
	if comp2["verify_auto"] != 27.0 {
		t.Fatalf("auto_number collision mismatch: got %v, want 27", comp2["verify_auto"])
	}
	if comp2["verify_cur"] != "EUR-30" {
		t.Fatalf("currency alias collision mismatch: got %v, want EUR-30", comp2["verify_cur"])
	}
}

func TestFormula_ReplaceAndConcatOOMGuard(t *testing.T) {
	eng := NewFormulaEngine(nil)

	// 1. Nested REPLACE exponential amplification (8 * 16^5 = 8 MiB) must be rejected cleanly before allocation.
	ampExpr := `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE("aaaaaaaa", "a", "aaaaaaaaaaaaaaaa"), "a", "aaaaaaaaaaaaaaaa"), "a", "aaaaaaaaaaaaaaaa"), "a", "aaaaaaaaaaaaaaaa"), "a", "aaaaaaaaaaaaaaaa")`
	if res, err := eng.Eval(ampExpr, nil); err == nil {
		t.Fatalf("expected nested REPLACE amplification to fail, got len=%d", len(toStringVal(res)))
	}
	// Also test the expr VM fallback path directly.
	prog, err := eng.Compile(ampExpr)
	if err != nil {
		t.Fatalf("Compile(ampExpr): %v", err)
	}
	if res, err := eng.runVMProgram(prog, emptyFormulaEnv); err == nil {
		t.Fatalf("expected VM nested REPLACE amplification to fail, got len=%d", len(toStringVal(res)))
	}

	// 2. Empty-needle REPLACE amplification (inserts between every rune) must also be bounded.
	emptyOldExpr := `REPLACE(seed, "", pad)`
	env := map[string]any{
		"seed": strings.Repeat("x", 1024),
		"pad":  strings.Repeat("y", 100), // 1025 * 100 > 65536
	}
	if _, err := eng.Eval(emptyOldExpr, env); err == nil {
		t.Fatalf("expected empty-needle REPLACE > 64 KiB to fail")
	}

	// 3. CONCAT exceeding MaxFormulaStringLen (64 KiB) must fail cleanly on both fast-path and VM.
	concatExpr := `CONCAT(a, b, c)`
	concatEnv := map[string]any{
		"a": strings.Repeat("A", 30000),
		"b": strings.Repeat("B", 30000),
		"c": strings.Repeat("C", 10000), // 70,000 > 65,536
	}
	if _, err := eng.Eval(concatExpr, concatEnv); err == nil {
		t.Fatalf("expected CONCAT > 64 KiB to fail on fast-path")
	}
	concatProg, err := eng.Compile(concatExpr)
	if err != nil {
		t.Fatalf("Compile(concatExpr): %v", err)
	}
	if _, err := eng.runVMProgram(concatProg, concatEnv); err == nil {
		t.Fatalf("expected CONCAT > 64 KiB to fail on VM path")
	}

	// 4. Legitimate strings within 64 KiB still succeed.
	okEnv := map[string]any{
		"a": strings.Repeat("A", 1024),
		"b": strings.Repeat("B", 1024),
		"c": "ok",
	}
	got, err := eng.Eval(concatExpr, okEnv)
	if err != nil || len(toStringVal(got)) != 2050 {
		t.Fatalf("expected legitimate CONCAT within limit to succeed, got len=%d err=%v", len(toStringVal(got)), err)
	}
}
