package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeMinimalGoldFitoutBundle(t *testing.T, requiresCoreVersion, tableJSON string) string {
	t.Helper()
	dir := t.TempDir()
	manifest := `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "fdbase.test-bitable-fitout",
  "slug": "test-bitable-fitout",
  "version": "1.0.0",
  "name": {"en": "Test Bitable Fitout", "zh-CN": "测试多维表套件"},
  "description": {"en": "Test template", "zh-CN": "测试模板"},
  "license": "Apache-2.0",
  "runtime": {"tier": "declarative", "transport": "none"},
  "declaredScopes": ["table:read", "table:write"]
}`
	if err := os.WriteFile(filepath.Join(dir, "fdbase-extension.json"), []byte(manifest), 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	fitoutSpec := `{
  "schema_version": "fdbase.fitout/v1",
  "slug": "test-bitable-fitout",
  "version": "1.0.0",
  "name": {"en": "Test Bitable Fitout", "zh-CN": "测试多维表套件"},
  "requires_core_version": "` + requiresCoreVersion + `",
  "storage_isolation": "none"
}`
	if err := os.WriteFile(filepath.Join(dir, "fitout.json"), []byte(fitoutSpec), 0o644); err != nil {
		t.Fatalf("write fitout.json: %v", err)
	}
	if tableJSON != "" {
		tablesDir := filepath.Join(dir, "tables")
		if err := os.MkdirAll(tablesDir, 0o755); err != nil {
			t.Fatalf("mkdir tables: %v", err)
		}
		if err := os.WriteFile(filepath.Join(tablesDir, "quotes.json"), []byte(tableJSON), 0o644); err != nil {
			t.Fatalf("write quotes.json: %v", err)
		}
	}
	return dir
}

func TestFitoutTablesContract_ValidFormulasFXAndSevenViewsPassesGold(t *testing.T) {
	validTable := `{
  "slug": "trade_quotes",
  "name": "Trade Quotes",
  "fields": [
    {"field_key": "fld_quoted_amount", "name": "Quoted", "type": "currency"},
    {"field_key": "fld_fx_currency", "name": "Currency", "type": "single_select"},
    {"field_key": "fld_quote_date", "name": "Quote Date", "type": "date"},
    {"field_key": "fld_factory_cost_cny", "name": "Cost", "type": "currency"},
    {"field_key": "fld_freight_usd", "name": "Freight", "type": "currency"},
    {"field_key": "fld_spot_cny", "name": "Spot CNY", "type": "formula", "options": {"expression": "ROUND(FX(fld_quoted_amount, fld_fx_currency, \"CNY\"), 2)"}},
    {
      "field_key": "fld_locked_margin_pct",
      "name": "Locked Margin %",
      "type": "formula",
      "options": {
        "expression": "(COALESCE(fld_quoted_amount, 0) > 0 && !EMPTY(fld_fx_currency)) ? ROUND((FX(fld_quoted_amount, fld_fx_currency, \"CNY\", fld_quote_date) - COALESCE(fld_factory_cost_cny, 0) - FX(COALESCE(fld_freight_usd, 0), \"USD\", \"CNY\", fld_quote_date)) / FX(fld_quoted_amount, fld_fx_currency, \"CNY\", fld_quote_date) * 100, 2) : 0"
      }
    }
  ],
  "views": [
    {"slug": "v1", "type": "grid"},
    {"slug": "v2", "type": "kanban"},
    {"slug": "v3", "type": "calendar"},
    {"slug": "v4", "type": "gallery"},
    {"slug": "v5", "type": "form"},
    {"slug": "v6", "type": "gantt"},
    {"slug": "v7", "type": "dashboard"}
  ]
}`
	dir := writeMinimalGoldFitoutBundle(t, ">=0.3.0", validTable)
	rep := runFitoutBundleSuiteWithOpts(context.Background(), dir, fitoutSuiteOptions{CoreVersion: "0.3.0"})
	if !rep.Passed || rep.Certification != TierGold {
		t.Fatalf("expected Gold PASS, got passed=%v cert=%s checks=%+v", rep.Passed, rep.Certification, rep.Checks)
	}
}

func TestFitoutTablesContract_RejectsBadFXAritySyntaxViewAndCoreVersion(t *testing.T) {
	cases := []struct {
		name        string
		reqCoreVer  string
		enforceCore string
		tableJSON   string
		wantSubstr  string
	}{
		{
			name:       "fx_too_few_args",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_amt","type":"currency"},{"field_key":"fld_fx","type":"formula","options":{"expression":"FX(fld_amt, \"USD\")"}}]}`,
			wantSubstr: "FX() expects 3..4 arguments, got 2",
		},
		{
			name:       "fx_too_many_args",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_amt","type":"currency"},{"field_key":"fld_fx","type":"formula","options":{"expression":"FX(fld_amt, \"USD\", \"CNY\", \"2026-01-01\", \"extra\")"}}]}`,
			wantSubstr: "FX() expects 3..4 arguments, got 5",
		},
		{
			name:       "unknown_function",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_x","type":"formula","options":{"expression":"EVAL(\"1+1\")"}}]}`,
			wantSubstr: `function "EVAL" is forbidden or unknown`,
		},
		{
			name:       "method_call_forbidden",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_a","type":"text"},{"field_key":"fld_x","type":"formula","options":{"expression":"fld_a.toUpper()"}}]}`,
			wantSubstr: "member/method access",
		},
		{
			name:       "syntax_unbalanced_paren",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_a","type":"number"},{"field_key":"fld_x","type":"formula","options":{"expression":"ROUND(fld_a, 2"}}]}`,
			wantSubstr: "missing closing ')'",
		},
		{
			name:       "undeclared_field_ref",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_a","type":"number"},{"field_key":"fld_x","type":"formula","options":{"expression":"fld_a + fld_missing"}}]}`,
			wantSubstr: `undeclared field "fld_missing"`,
		},
		{
			name:       "invalid_view_kind",
			reqCoreVer: ">=0.3.0",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_a","type":"text"}],"views":[{"slug":"v_bad","type":"spreadsheet"}]}`,
			wantSubstr: `unsupported view kind "spreadsheet"`,
		},
		{
			name:       "invalid_core_version_syntax",
			reqCoreVer: "not-a-semver",
			tableJSON:  `{"slug":"t1","fields":[{"field_key":"fld_a","type":"text"}]}`,
			wantSubstr: "invalid requires_core_version",
		},
		{
			name:        "incompatible_core_version_enforced",
			reqCoreVer:  ">=0.9.0",
			enforceCore: "0.3.0",
			tableJSON:   `{"slug":"t1","fields":[{"field_key":"fld_a","type":"text"}]}`,
			wantSubstr:  "incompatible with host core version",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := writeMinimalGoldFitoutBundle(t, tc.reqCoreVer, tc.tableJSON)
			rep := runFitoutBundleSuiteWithOpts(context.Background(), dir, fitoutSuiteOptions{CoreVersion: tc.enforceCore})
			if rep.Passed {
				t.Fatalf("expected FAIL for %s, got PASS", tc.name)
			}
			var found bool
			for _, c := range rep.Checks {
				if c.ID == "fitout.tables_contract" && c.Status == StatusFail && strings.Contains(c.Detail, tc.wantSubstr) {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected fitout.tables_contract failure containing %q, got checks=%+v", tc.wantSubstr, rep.Checks)
			}
		})
	}
}

func TestFitoutTablesContractAllowsArraySelectOptions(t *testing.T) {
	tableJSON := `{
		"slug": "starter",
		"name": "Starter",
		"fields": [
			{"field_key": "fld_status", "name": "Status", "type": "single_select", "options": ["Open", "Done"]},
			{"field_key": "fld_total", "name": "Total", "type": "formula", "options": {"expression": "ROUND(100, 2)"}}
		],
		"views": [{"slug": "grid", "name": "Grid", "type": "grid"}]
	}`
	dir := writeMinimalGoldFitoutBundle(t, ">=0.3.0", tableJSON)
	rep := runFitoutBundleSuiteWithOpts(context.Background(), dir, fitoutSuiteOptions{CoreVersion: "0.3.0"})
	if !rep.Passed {
		t.Fatalf("expected array select options to pass fitout.tables_contract, got checks=%+v", rep.Checks)
	}
}
