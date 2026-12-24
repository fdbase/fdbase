package tables

import (
	"fmt"
	"testing"
)

func buildBenchFormulaFields() []Field {
	return []Field{
		{FieldKey: "unit_price", Name: "Unit Price", Type: FieldTypeCurrency, Options: map[string]any{"currency": "USD"}},
		{FieldKey: "qty", Name: "Quantity", Type: FieldTypeNumber},
		{FieldKey: "discount_pct", Name: "Discount", Type: FieldTypePercent},
		{FieldKey: "tax_rate", Name: "Tax Rate", Type: FieldTypePercent},
		{FieldKey: "region", Name: "Region", Type: FieldTypeText},
		{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
		{FieldKey: "currency", Name: "Currency", Type: FieldTypeText},
		{FieldKey: "notes", Name: "Notes", Type: FieldTypeText},
		{
			FieldKey: "subtotal",
			Name:     "Subtotal",
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": "ROUND(unit_price * qty, 2)"},
		},
		{
			FieldKey: "discounted",
			Name:     "Discounted",
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": "ROUND(subtotal * (1 - COALESCE(discount_pct, 0)), 2)"},
		},
		{
			FieldKey: "tax_amount",
			Name:     "Tax Amount",
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": "ROUND(discounted * COALESCE(tax_rate, 0.08), 2)"},
		},
		{
			FieldKey: "grand_total",
			Name:     "Grand Total",
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": "ROUND(discounted + tax_amount, 2)"},
		},
		{
			FieldKey: "tier_label",
			Name:     "Tier Label",
			Type:     FieldTypeFormula,
			Options:  map[string]any{"expression": `IF(grand_total >= 10000, CONCAT(UPPER(region), "-VIP"), IF(grand_total >= 1000, CONCAT(UPPER(region), "-STD"), "SMALL"))`},
		},
	}
}

func buildBenchRows(n int) []map[string]any {
	regions := []string{"us-west", "eu-central", "ap-east", "cn-shanghai"}
	rows := make([]map[string]any, n)
	for i := 0; i < n; i++ {
		rows[i] = map[string]any{
			"unit_price":   map[string]any{"amount": float64(25 + (i%200)*10), "currency": "USD"},
			"qty":          float64(1 + (i % 50)),
			"discount_pct": float64(i%15) / 100.0,
			"tax_rate":     0.08,
			"region":       regions[i%len(regions)],
			"sku":          fmt.Sprintf("SKU-%05d", i),
			"currency":     "USD",
			"notes":        "standard enterprise order",
		}
	}
	return rows
}

func BenchmarkEvaluateFormula_Complex1000Rows(b *testing.B) {
	eng := NewFormulaEngine(nil)
	exprStr := `ROUND(IF(qty > 10, unit_price * qty * (1 - COALESCE(discount_pct, 0)), unit_price * qty) * (1 + tax_rate), 2)`
	envs := make([]map[string]any, 1000)
	for i := range envs {
		envs[i] = map[string]any{
			"unit_price":   float64(25 + (i%200)*10),
			"qty":          float64(1 + (i % 50)),
			"discount_pct": float64(i%15) / 100.0,
			"tax_rate":     0.08,
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var last any
		for _, env := range envs {
			v, err := eng.Eval(exprStr, env)
			if err != nil {
				b.Fatal(err)
			}
			last = v
		}
		_ = last
	}
}

func BenchmarkEvaluateFormula_RecordComputed1000Rows(b *testing.B) {
	eng := NewFormulaEngine(nil)
	fields := buildBenchFormulaFields()
	sortedComputed, programs, err := eng.ValidateAndSortComputedFields(fields)
	if err != nil {
		b.Fatal(err)
	}
	rows := buildBenchRows(1000)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for rIdx, row := range rows {
			comp, errs := eng.EvaluateRecordComputed(fields, sortedComputed, programs, int64(rIdx+1), row, nil)
			if len(errs) > 0 {
				b.Fatalf("unexpected formula errors: %v", errs)
			}
			if comp["grand_total"] == nil {
				b.Fatal("expected grand_total")
			}
		}
	}
}

func BenchmarkEvaluateFormula_ValidateAndSort(b *testing.B) {
	eng := NewFormulaEngine(nil)
	fields := buildBenchFormulaFields()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _, err := eng.ValidateAndSortComputedFields(fields)
		if err != nil {
			b.Fatal(err)
		}
	}
}
