package policy_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

func TestCompileOSP_DualDialectAndConstantFolding(t *testing.T) {
	fieldTypes := map[string]string{
		"fld_region":    "single_select",
		"fld_owner":     "text",
		"fld_amount":    "currency",
		"fld_qty":       "integer",
		"fld_is_public": "boolean",
		"fld_due_date":  "datetime",
		"fld_tags":      "multi_select",
	}

	expr := "principal.role in ['owner', 'admin'] || object.fld_region in principal.attrs.regions"

	// 1. Admin short-circuits to TRUE with zero args on both dialects.
	admin := extsdk.Principal{UserID: "u-admin", Role: "admin"}
	for _, dialect := range []policy.Dialect{policy.DialectJSONB, policy.DialectPhysical} {
		sqlClause, args, err := policy.CompileOSP(expr, dialect, admin, fieldTypes, 0)
		if err != nil {
			t.Fatalf("CompileOSP(%s, admin): %v", dialect, err)
		}
		if sqlClause != "TRUE" || len(args) != 0 {
			t.Fatalf("CompileOSP(%s, admin) = (%q, %v), want (TRUE, nil)", dialect, sqlClause, args)
		}
	}

	// 2. Scoped sales rep compiles to parameterized ANY($N::text[]) on both dialects with argOffset.
	salesEU := extsdk.Principal{
		UserID: "u-sales",
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU", "APAC"}},
	}

	sqlJSONB, argsJSONB, err := policy.CompileOSP(expr, policy.DialectJSONB, salesEU, fieldTypes, 2)
	if err != nil {
		t.Fatalf("CompileOSP(jsonb, salesEU): %v", err)
	}
	if sqlJSONB != "((data->>'fld_region') = ANY($3::text[]))" {
		t.Fatalf("jsonb SQL = %q", sqlJSONB)
	}
	if len(argsJSONB) != 1 || !reflect.DeepEqual(argsJSONB[0], []string{"EU", "APAC"}) {
		t.Fatalf("jsonb args = %#v", argsJSONB)
	}

	sqlPhys, argsPhys, err := policy.CompileOSP(expr, policy.DialectPhysical, salesEU, fieldTypes, 2)
	if err != nil {
		t.Fatalf("CompileOSP(physical, salesEU): %v", err)
	}
	if sqlPhys != `("fld_region" = ANY($3::text[]))` {
		t.Fatalf("physical SQL = %q", sqlPhys)
	}
	if len(argsPhys) != 1 || !reflect.DeepEqual(argsPhys[0], []string{"EU", "APAC"}) {
		t.Fatalf("physical args = %#v", argsPhys)
	}

	// 3. Missing regions fails closed -> FALSE with 0 args.
	salesNone := extsdk.Principal{UserID: "u-none", Role: "member"}
	for _, dialect := range []policy.Dialect{policy.DialectJSONB, policy.DialectPhysical} {
		sqlClause, args, err := policy.CompileOSP(expr, dialect, salesNone, fieldTypes, 0)
		if err != nil {
			t.Fatalf("CompileOSP(%s, salesNone): %v", dialect, err)
		}
		if sqlClause != "FALSE" || len(args) != 0 {
			t.Fatalf("CompileOSP(%s, salesNone) = (%q, %v), want (FALSE, nil)", dialect, sqlClause, args)
		}
	}

	// 4. Empty expression compiles to TRUE.
	sqlEmpty, argsEmpty, err := policy.CompileOSP("   ", policy.DialectPhysical, salesNone, fieldTypes, 5)
	if err != nil || sqlEmpty != "TRUE" || len(argsEmpty) != 0 {
		t.Fatalf("empty expr = (%q, %v, %v)", sqlEmpty, argsEmpty, err)
	}
}

func TestCompileOSP_DialectPhysicalTypedPredicates(t *testing.T) {
	fieldTypes := map[string]string{
		"fld_region":    "text",
		"fld_amount":    "currency",
		"fld_qty":       "number",
		"fld_is_public": "boolean",
		"fld_due_date":  "datetime",
		"fld_ship_date": "date",
		"fld_tags":      "multi_select",
		"fld_native":    "text[]",
	}
	p := extsdk.Principal{
		UserID: "u-1",
		Role:   "member",
		Attrs: map[string]any{
			"max_amount":   50000,
			"allowed_tags": []string{"vip", "export"},
		},
	}

	// Compound expression covering boolean, JSONB currency, numeric, temporal (datetime & date),
	// JSONB multi_select (?|), and native text[] (&&).
	expr := "object.fld_is_public && object.fld_amount <= principal.attrs.max_amount && object.fld_qty >= 10 && object.fld_due_date >= '2026-01-01T00:00:00Z' && object.fld_ship_date >= '2026-02-01' && object.fld_tags in principal.attrs.allowed_tags && object.fld_native in principal.attrs.allowed_tags"
	res, err := policy.CompileOSPWithOptions(expr, policy.CompileOptions{
		Dialect:    policy.DialectPhysical,
		TableAlias: "r",
		FieldTypes: fieldTypes,
		ColumnMap: map[string]string{
			"fld_amount": "fld_amount_v2",
		},
		ArgOffset: 1,
	}, p)
	if err != nil {
		t.Fatalf("CompileOSPWithOptions: %v", err)
	}

	expectedSubstrings := []string{
		`(r."fld_is_public" IS TRUE)`,
		`(COALESCE(fdbase_jsonb_num(r."fld_amount_v2"), fdbase_jsonb_num((r."fld_amount_v2")->'amount')) <= $2)`,
		`(r."fld_qty" >= $3)`,
		`(r."fld_due_date" >= $4::timestamptz)`,
		`(r."fld_ship_date" >= $5::date)`,
		`(r."fld_tags" ?| $6::text[])`,
		`(r."fld_native" && $7::text[])`,
	}
	for _, want := range expectedSubstrings {
		if !strings.Contains(res.SQL, want) {
			t.Errorf("compiled physical SQL missing %q:\n  got: %s", want, res.SQL)
		}
	}
	if len(res.Args) != 6 {
		t.Fatalf("expected 6 args, got %d: %#v", len(res.Args), res.Args)
	}
	if res.Args[0] != float64(50000) || res.Args[1] != float64(10) || res.Args[2] != "2026-01-01T00:00:00Z" || res.Args[3] != "2026-02-01" {
		t.Fatalf("unexpected args: %#v", res.Args)
	}
	wantRefs := []string{"fld_amount", "fld_due_date", "fld_is_public", "fld_native", "fld_qty", "fld_ship_date", "fld_tags"}
	if !reflect.DeepEqual(res.ReferencedProps, wantRefs) {
		t.Fatalf("ReferencedProps = %v, want %v", res.ReferencedProps, wantRefs)
	}

	// JSONB multi_select equality / inequality / not-in MUST use PG17 ? and ?| operators (never && or ANY).
	eqTagSQL, eqTagArgs, err := policy.CompileOSP("object.fld_tags == 'vip' && object.fld_tags != 'archived' && object.fld_tags not in ['blocked']", policy.DialectPhysical, p, fieldTypes, 0)
	if err != nil {
		t.Fatalf("CompileOSP(multi_select eq/neq/not in): %v", err)
	}
	for _, want := range []string{`("fld_tags" ? $1)`, `("fld_tags" IS NULL OR NOT ("fld_tags" ? $2))`, `("fld_tags" IS NULL OR NOT ("fld_tags" ?| $3::text[]))`} {
		if !strings.Contains(eqTagSQL, want) {
			t.Fatalf("expected %q in multi_select SQL, got: %s", want, eqTagSQL)
		}
	}
	if len(eqTagArgs) != 3 {
		t.Fatalf("expected 3 args for multi_select ops, got %#v", eqTagArgs)
	}

	// Numeric column compared against non-numeric string fails closed without emitting unsafe SQL casts.
	sqlBadNum, argsBadNum, err := policy.CompileOSP("object.fld_amount == 'not-a-number'", policy.DialectPhysical, p, fieldTypes, 0)
	if err != nil || sqlBadNum != "FALSE" || len(argsBadNum) != 0 {
		t.Fatalf("expected non-numeric eq on currency column to fold to FALSE, got (%q, %v, %v)", sqlBadNum, argsBadNum, err)
	}
	sqlBadNeq, argsBadNeq, err := policy.CompileOSP("object.fld_amount != 'not-a-number'", policy.DialectPhysical, p, fieldTypes, 0)
	if err != nil || sqlBadNeq != "TRUE" || len(argsBadNeq) != 0 {
		t.Fatalf("expected non-numeric neq on currency column to fold to TRUE, got (%q, %v, %v)", sqlBadNeq, argsBadNeq, err)
	}
}

func TestCompileOSP_DialectJSONBCurrencyAndNullAndFlipped(t *testing.T) {
	fieldTypes := map[string]string{
		"fld_amount":  "currency",
		"fld_owner":   "text",
		"fld_creator": "text",
	}
	p := extsdk.Principal{UserID: "u-42", Role: "member"}

	// Currency JSONB supports both scalar and {"amount": ...} with a single bound placeholder.
	sqlCur, argsCur, err := policy.CompileOSP("1000 < object.fld_amount && object.fld_owner == principal.user_id && object.fld_creator != null", policy.DialectJSONB, p, fieldTypes, 0)
	if err != nil {
		t.Fatalf("CompileOSP(jsonb currency): %v", err)
	}
	if !strings.Contains(sqlCur, "(data->'fld_amount'->>'amount')") || !strings.Contains(sqlCur, "> $1") {
		t.Fatalf("expected currency JSONB amount extraction and flipped '>' $1, got: %s", sqlCur)
	}
	if !strings.Contains(sqlCur, "((data->>'fld_owner') = $2)") {
		t.Fatalf("expected parameterized owner match, got: %s", sqlCur)
	}
	if !strings.Contains(sqlCur, "((data->>'fld_creator') IS NOT NULL)") {
		t.Fatalf("expected IS NOT NULL check, got: %s", sqlCur)
	}
	if len(argsCur) != 2 || argsCur[0] != float64(1000) || argsCur[1] != "u-42" {
		t.Fatalf("unexpected args: %#v", argsCur)
	}
}

func TestCompileOSP_SQLInjectionAndSecurityGuards(t *testing.T) {
	fieldTypes := map[string]string{
		"fld_region": "text",
		"fld_owner":  "text",
	}
	member := extsdk.Principal{UserID: "u-1", Role: "member"}

	// 1. Malicious payloads inside principal.attrs MUST stay strictly isolated in bound args.
	injPrincipal := extsdk.Principal{
		UserID: "u-inj' OR '1'='1",
		Role:   "member",
		Attrs: map[string]any{
			"regions": []string{"EU' OR '1'='1'; DROP TABLE table_records;--"},
		},
	}
	for _, dialect := range []policy.Dialect{policy.DialectJSONB, policy.DialectPhysical} {
		sqlClause, args, err := policy.CompileOSP(
			"object.fld_region in principal.attrs.regions || object.fld_owner == principal.user_id",
			dialect, injPrincipal, fieldTypes, 0,
		)
		if err != nil {
			t.Fatalf("CompileOSP(%s, injPrincipal): %v", dialect, err)
		}
		for _, forbidden := range []string{"DROP TABLE", "1'='1", "--", ";"} {
			if strings.Contains(sqlClause, forbidden) {
				t.Fatalf("SECURITY FAILURE (%s): principal payload leaked into SQL: %s", dialect, sqlClause)
			}
		}
		if len(args) != 2 {
			t.Fatalf("expected 2 bound args, got %d: %#v", len(args), args)
		}
	}

	// 2. Malicious / non-whitelisted expressions MUST be rejected with ErrPolicyViolation.
	badExprs := []string{
		"object.fld_region == 'EU'; DROP TABLE users--",
		"object.fld_region == 'EU' /* comment */",
		"object.unknown_col == 'EU'",
		"object.fld_region.nested == 'EU'",
		"eval('true')",
		"pg_sleep(10)",
		"principal.foo\n()",
		"users.password == 'x'",
		"object.fld_region == $1",
		"object.fld_region == 'EU' UNION SELECT * FROM users",
		"`fld_region` == 'EU'",
		"object.fld_region == '<script>alert(1)</script>'",
	}
	for _, dialect := range []policy.Dialect{policy.DialectJSONB, policy.DialectPhysical} {
		for _, bad := range badExprs {
			_, _, err := policy.CompileOSP(bad, dialect, member, fieldTypes, 0)
			if err == nil {
				t.Errorf("SECURITY FAILURE (%s): expected rejection for %q, got nil error", dialect, bad)
			} else if !errors.Is(err, policy.ErrPolicyViolation) {
				t.Errorf("expected ErrPolicyViolation for %q, got %v", bad, err)
			}
		}
	}

	// 3. Non-nil empty fieldTypes whitelist rejects all object.* references (fail-closed).
	if _, _, err := policy.CompileOSP("object.fld_region == 'EU'", policy.DialectJSONB, member, map[string]string{}, 0); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected ErrPolicyViolation for empty fieldTypes whitelist, got %v", err)
	}

	// 4. Invalid dialect, unsafe JSONBColumn, unsafe TableAlias, unsafe ColumnMap target.
	if _, _, err := policy.CompileOSP("object.fld_region == 'EU'", policy.Dialect("mysql"), member, fieldTypes, 0); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected invalid dialect rejection, got %v", err)
	}
	if _, err := policy.CompileOSPWithOptions("object.fld_region == 'EU'", policy.CompileOptions{
		Dialect:     policy.DialectJSONB,
		JSONBColumn: "data; DROP TABLE spaces--",
		FieldTypes:  fieldTypes,
	}, member); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected unsafe JSONBColumn rejection, got %v", err)
	}
	if _, err := policy.CompileOSPWithOptions("object.fld_region == 'EU'", policy.CompileOptions{
		Dialect:    policy.DialectPhysical,
		TableAlias: "r; DROP",
		FieldTypes: fieldTypes,
	}, member); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected unsafe TableAlias rejection, got %v", err)
	}
	if _, err := policy.CompileOSPWithOptions("object.fld_region == 'EU'", policy.CompileOptions{
		Dialect:    policy.DialectPhysical,
		FieldTypes: fieldTypes,
		ColumnMap:  map[string]string{"fld_region": `fld_region" OR 1=1--`},
	}, member); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected unsafe ColumnMap target rejection, got %v", err)
	}

	// 5. Rejects excessive AST nesting depth and string-substring bypass in `in`.
	deep := strings.Repeat("(", 20) + "object.fld_region == 'EU'" + strings.Repeat(")", 20)
	if _, _, err := policy.CompileOSP(deep, policy.DialectJSONB, member, fieldTypes, 0); !errors.Is(err, policy.ErrPolicyViolation) {
		t.Fatalf("expected deep nesting rejection, got %v", err)
	}

	strHaystackPrincipal := extsdk.Principal{
		UserID: "u-sub",
		Role:   "member",
		Attrs:  map[string]any{"regions": "EU"}, // string, NOT []string
	}
	ok, err := policy.EvalExpr("object.fld_region in principal.attrs.regions", strHaystackPrincipal, map[string]any{"fld_region": ""})
	if err != nil || ok {
		t.Fatalf("SECURITY FAILURE: string substring bypass returned ok=%v err=%v", ok, err)
	}
}

func TestEvaluatePSP_AndApplyPSP(t *testing.T) {
	masks := []extsdk.PropertyMaskDef{
		{
			Property:  "fld_cost_price",
			AllowWhen: "principal.role in ['owner', 'admin'] || principal.attrs.department == 'finance'",
		},
		{
			Property:  "fld_margin_secret",
			AllowWhen: "principal.role == 'owner'",
			MaskValue: "***REDACTED***",
		},
		{
			Property:  "fld_broken_rule",
			AllowWhen: "eval('true')", // malformed/disallowed -> MUST fail closed!
		},
	}

	sales := extsdk.Principal{
		UserID: "u-sales",
		Role:   "member",
		Attrs:  map[string]any{"department": "sales"},
	}

	// 1. EvaluatePSP across all fields.
	actions := policy.EvaluatePSP(masks, sales, nil)
	if len(actions) != 3 {
		t.Fatalf("expected 3 masked fields for sales, got %#v", actions)
	}
	if !actions["fld_cost_price"].Masked || !actions["fld_cost_price"].Strip {
		t.Fatalf("expected fld_cost_price stripped, got %+v", actions["fld_cost_price"])
	}
	if !actions["fld_margin_secret"].Masked || actions["fld_margin_secret"].Strip || actions["fld_margin_secret"].MaskValue != "***REDACTED***" {
		t.Fatalf("expected fld_margin_secret redacted, got %+v", actions["fld_margin_secret"])
	}
	if !actions["fld_broken_rule"].Masked || !actions["fld_broken_rule"].Strip {
		t.Fatalf("SECURITY FAILURE: malformed PSP rule did not fail closed: %+v", actions["fld_broken_rule"])
	}

	// 2. EvaluatePSP restricted to specific fields list.
	subset := policy.EvaluatePSP(masks, sales, []string{"fld_order_no", "fld_cost_price"})
	if len(subset) != 1 || !subset["fld_cost_price"].Strip {
		t.Fatalf("expected only fld_cost_price in subset, got %#v", subset)
	}
	if subset["fld_order_no"].Masked {
		t.Fatalf("unmasked field fld_order_no reported as masked")
	}

	// 3. Finance member sees fld_cost_price; fld_margin_secret remains redacted.
	finance := extsdk.Principal{
		UserID: "u-fin",
		Role:   "member",
		Attrs:  map[string]any{"department": "finance"},
	}
	finActions := policy.EvaluatePSP(masks, finance, []string{"fld_cost_price", "fld_margin_secret"})
	if finActions["fld_cost_price"].Masked {
		t.Fatalf("expected finance member allowed to view fld_cost_price, got %+v", finActions["fld_cost_price"])
	}
	if !finActions["fld_margin_secret"].Masked || finActions["fld_margin_secret"].MaskValue != "***REDACTED***" {
		t.Fatalf("expected fld_margin_secret redacted for finance, got %+v", finActions["fld_margin_secret"])
	}

	// 4. Duplicate rules on same property stay fail-closed (a later allow cannot unmask a denial).
	dupMasks := []extsdk.PropertyMaskDef{
		{Property: "fld_cost_price", AllowWhen: "principal.role == 'owner'"},
		{Property: "fld_cost_price", AllowWhen: "principal.role == 'member'", MaskValue: "0"},
	}
	dupActions := policy.EvaluatePSP(dupMasks, sales, nil)
	if !dupActions["fld_cost_price"].Masked || !dupActions["fld_cost_price"].Strip {
		t.Fatalf("SECURITY FAILURE: duplicate PSP rules weakened strip decision: %+v", dupActions["fld_cost_price"])
	}

	// 5. ApplyPSP strips/redacts without mutating input map.
	orig := map[string]any{
		"fld_order_no":      "SO-1001",
		"fld_cost_price":    4200.50,
		"fld_margin_secret": "38%",
	}
	out, maskedKeys := policy.ApplyPSP(masks[:2], sales, orig)
	if _, exists := out["fld_cost_price"]; exists {
		t.Fatalf("SECURITY FAILURE: fld_cost_price leaked in ApplyPSP output: %+v", out)
	}
	if out["fld_margin_secret"] != "***REDACTED***" || out["fld_order_no"] != "SO-1001" {
		t.Fatalf("unexpected ApplyPSP output: %+v", out)
	}
	if !reflect.DeepEqual(maskedKeys, []string{"fld_cost_price", "fld_margin_secret"}) {
		t.Fatalf("maskedKeys = %v", maskedKeys)
	}
	if orig["fld_cost_price"] != 4200.50 {
		t.Fatalf("ApplyPSP mutated caller map")
	}
}

func TestCombineWhereSQL(t *testing.T) {
	sqlOut, argsOut := policy.CombineWhereSQL(
		`table_id = $1 AND label <> '$1'`,
		[]any{"tbl-1"},
		`("fld_region" = ANY($1::text[])) AND ("fld_note" <> '$2') AND ("fld_amount" >= $2)`,
		[]any{[]string{"EU"}, 100.0},
	)
	wantSQL := `(table_id = $1 AND label <> '$1') AND (("fld_region" = ANY($2::text[])) AND ("fld_note" <> '$2') AND ("fld_amount" >= $3))`
	if sqlOut != wantSQL {
		t.Fatalf("CombineWhereSQL:\n  got:  %s\n  want: %s", sqlOut, wantSQL)
	}
	if len(argsOut) != 3 || argsOut[0] != "tbl-1" || argsOut[2] != 100.0 {
		t.Fatalf("unexpected combined args: %#v", argsOut)
	}
}

func TestCompileOSP_ScalarInObjectArrayAnd2VLAndIndexAlignment(t *testing.T) {
	fieldTypes := map[string]string{
		"acl_users": "multi_select",
		"acl_tags":  "text[]",
		"region":    "single_select",
		"owner":     "text",
		"backup":    "text",
	}
	p := extsdk.Principal{UserID: "u-77", Role: "member"}

	// 1. <principal.user_id> in object.<array_prop> across JSONB and Physical dialects.
	resJSONB, err := policy.CompileOSPWithOptions("principal.user_id in object.acl_users", policy.CompileOptions{
		Dialect:           policy.DialectJSONB,
		IndexAlignedJSONB: true,
		FieldTypes:        fieldTypes,
	}, p)
	if err != nil {
		t.Fatalf("CompileOSP(principal.user_id in object.acl_users, JSONB): %v", err)
	}
	if resJSONB.SQL != `(data @> $1::jsonb)` || len(resJSONB.Args) != 1 || resJSONB.Args[0] != `{"acl_users":["u-77"]}` {
		t.Fatalf("unexpected JSONB GIN array membership SQL: (%q, %#v)", resJSONB.SQL, resJSONB.Args)
	}

	resPhysJSONBArr, err := policy.CompileOSPWithOptions("principal.user_id in object.acl_users && principal.user_id in object.acl_tags", policy.CompileOptions{
		Dialect:    policy.DialectPhysical,
		FieldTypes: fieldTypes,
	}, p)
	if err != nil {
		t.Fatalf("CompileOSP(principal.user_id in physical arrays): %v", err)
	}
	if !strings.Contains(resPhysJSONBArr.SQL, `("acl_users" ? $1)`) || !strings.Contains(resPhysJSONBArr.SQL, `($2 = ANY("acl_tags"))`) {
		t.Fatalf("unexpected physical array membership SQL: %s", resPhysJSONBArr.SQL)
	}

	// 2. 2VL parity for NOT and field-vs-field != / ==.
	res2VL, err := policy.CompileOSPWithOptions("!(object.region == 'EU') && object.owner != object.backup", policy.CompileOptions{
		Dialect:           policy.DialectJSONB,
		IndexAlignedJSONB: true,
		FieldTypes:        fieldTypes,
	}, p)
	if err != nil {
		t.Fatalf("CompileOSP 2VL: %v", err)
	}
	if !strings.Contains(res2VL.SQL, "NOT COALESCE(") || !strings.Contains(res2VL.SQL, "IS DISTINCT FROM") {
		t.Fatalf("expected 2VL NOT COALESCE and IS DISTINCT FROM, got: %s", res2VL.SQL)
	}
	if strings.Contains(res2VL.SQL, "data @>") {
		t.Fatalf("negated subtree must never emit data @>, got: %s", res2VL.SQL)
	}
}
