package policy

import (
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestStorageAwareFieldTypeNormalizationAndCompileOptions(t *testing.T) {
	cases := []struct {
		raw      string
		wantNorm string
		wantKind StorageColumnKind
	}{
		{"text", "text", StorageColumnText},
		{"ai", "text", StorageColumnText},
		{"number", "number", StorageColumnNumeric},
		{"percent", "number", StorageColumnNumeric},
		{"rating", "number", StorageColumnNumeric},
		{"auto_number", "integer", StorageColumnNumeric},
		{"currency", "currency", StorageColumnCurrency},
		{"checkbox", "boolean", StorageColumnBoolean},
		{"boolean", "boolean", StorageColumnBoolean},
		{"date", "date", StorageColumnTemporal},
		{"datetime", "datetime", StorageColumnTemporal},
		{"created_time", "datetime", StorageColumnTemporal},
		{"multi_select", "multi_select", StorageColumnJSONBArray},
		{"link", "link", StorageColumnJSONBArray},
		{"object_ref", "link", StorageColumnJSONBArray},
		{"attachment", "attachment", StorageColumnJSONBArray},
		{"text[]", "text[]", StorageColumnArray},
	}
	for _, tc := range cases {
		if got := NormalizeStorageFieldType(tc.raw); got != tc.wantNorm {
			t.Errorf("NormalizeStorageFieldType(%q) = %q, want %q", tc.raw, got, tc.wantNorm)
		}
		if got := ClassifyFieldType(tc.raw); got != tc.wantKind {
			t.Errorf("ClassifyFieldType(%q) = %q, want %q", tc.raw, got, tc.wantKind)
		}
	}

	fieldTypes := map[string]string{
		"region": "text",
		"amount": "currency",
		"active": "checkbox",
		"tags":   "multi_select",
	}
	colMap := map[string]string{
		"region": "f_region",
		"amount": "amount_v2",
		"active": "active",
		"tags":   "tags",
	}
	principal := extsdk.Principal{UserID: "u1", Role: "member", Attrs: map[string]any{"region": "APAC"}}
	expr := `object.region == principal.attrs.region && object.active && object.amount <= 5000 && object.tags in ['vip']`

	jsonbOpts := BuildStorageCompileOptions(false, fieldTypes, colMap, "", 0)
	if jsonbOpts.Dialect != DialectJSONB || jsonbOpts.JSONBColumn != "data" || jsonbOpts.ColumnMap != nil {
		t.Fatalf("unexpected Tier-1 options: %+v", jsonbOpts)
	}
	compiledT1, err := CompileOSPWithOptions(expr, jsonbOpts, principal)
	if err != nil {
		t.Fatalf("CompileOSPWithOptions Tier-1: %v", err)
	}
	if !strings.Contains(compiledT1.SQL, "data->>'region'") || !strings.Contains(compiledT1.SQL, "data->'amount'->>'amount'") {
		t.Fatalf("unexpected Tier-1 SQL: %s", compiledT1.SQL)
	}

	physOpts := BuildStorageCompileOptions(true, fieldTypes, colMap, "r", 2)
	if physOpts.Dialect != DialectPhysical || physOpts.TableAlias != "r" || physOpts.ArgOffset != 2 {
		t.Fatalf("unexpected Tier-2 options: %+v", physOpts)
	}
	compiledT2, err := CompileOSPWithOptions(expr, physOpts, principal)
	if err != nil {
		t.Fatalf("CompileOSPWithOptions Tier-2: %v", err)
	}
	if !strings.Contains(compiledT2.SQL, `r."f_region" = $3`) || !strings.Contains(compiledT2.SQL, `r."active" IS TRUE`) || !strings.Contains(compiledT2.SQL, `r."amount_v2"`) {
		t.Fatalf("unexpected Tier-2 SQL: %s", compiledT2.SQL)
	}
}
