package tables

import (
	"testing"
)

func TestCoerceCSVCell(t *testing.T) {
	numField := Field{FieldKey: "qty", Type: FieldTypeNumber}
	if v, err := coerceCSVCell(numField, "1,250.5"); err != nil || v != 1250.5 {
		t.Fatalf("expected 1250.5, got %v (err=%v)", v, err)
	}

	curField := Field{FieldKey: "price", Type: FieldTypeCurrency}
	if v, err := coerceCSVCell(curField, "USD 30.00"); err != nil || v != 30.0 {
		t.Fatalf("expected 30.0, got %v (err=%v)", v, err)
	}
	if v, err := coerceCSVCell(curField, "$42,100.25"); err != nil || v != 42100.25 {
		t.Fatalf("expected 42100.25, got %v (err=%v)", v, err)
	}

	boolField := Field{FieldKey: "active", Type: FieldTypeCheckbox}
	if v, err := coerceCSVCell(boolField, "yes"); err != nil || v != true {
		t.Fatalf("expected true, got %v (err=%v)", v, err)
	}
	if v, err := coerceCSVCell(boolField, "0"); err != nil || v != false {
		t.Fatalf("expected false, got %v (err=%v)", v, err)
	}

	msField := Field{FieldKey: "tags", Type: FieldTypeMultiSelect}
	v, err := coerceCSVCell(msField, "alpha, beta , gamma")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	sl, ok := v.([]string)
	if !ok || len(sl) != 3 || sl[1] != "beta" {
		t.Fatalf("unexpected multi_select result: %#v", v)
	}

	pctField := Field{FieldKey: "margin", Name: "Margin", Type: FieldTypePercent}
	if !IsValidFieldType(FieldTypePercent) {
		t.Fatalf("expected FieldTypePercent to be valid")
	}
	if v, err := coerceCSVCell(pctField, "18.5%"); err != nil || v != 18.5 {
		t.Fatalf("expected 18.5, got %v (err=%v)", v, err)
	}
	if v, err := coerceCSVCell(pctField, "0.24"); err != nil || v != 0.24 {
		t.Fatalf("expected 0.24, got %v (err=%v)", v, err)
	}
	if msg := validateCellType(pctField, 18.5); msg != "" {
		t.Fatalf("expected valid percent number, got %q", msg)
	}
	if msg := validateCellType(pctField, "not-a-number"); msg == "" {
		t.Fatalf("expected invalid percent error for non-numeric string")
	}
	if got := formatCellForXLSX(pctField, 0.24); got != "24%" {
		t.Fatalf("expected 24%% from decimal percent, got %v", got)
	}
	if got := formatCellForXLSX(pctField, 18.5); got != "18.5%" {
		t.Fatalf("expected 18.5%% from whole percent, got %v", got)
	}
	if isDestructiveTypeChange(FieldTypePercent, FieldTypeNumber) {
		t.Fatalf("expected percent -> number to be non-destructive")
	}
}

func TestExtractNumericValueAndGroupKey(t *testing.T) {
	if v, ok := extractNumericValue(map[string]any{"amount": 199.5, "currency": "USD"}); !ok || v != 199.5 {
		t.Fatalf("expected 199.5 from currency map, got %v %v", v, ok)
	}
	if v, ok := extractNumericValue("$1,500"); !ok || v != 1500 {
		t.Fatalf("expected 1500 from formatted string, got %v %v", v, ok)
	}
	if got := formatGroupKey(nil); got != "(empty)" {
		t.Fatalf("expected (empty), got %q", got)
	}
	if got := formatGroupKey("  approved "); got != "approved" {
		t.Fatalf("expected approved, got %q", got)
	}
}
