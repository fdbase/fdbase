package ontology

import (
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestCompileOSPSQL_Tier1IndexAligned_TypeSafeGINAndNegationGuard(t *testing.T) {
	props := map[string]extsdk.PropertyDef{
		"fld_region":   {Key: "fld_region", Type: extsdk.PropTypeText},
		"fld_stage":    {Key: "fld_stage", Type: extsdk.PropTypeSingleSelect},
		"fld_owner":    {Key: "fld_owner", Type: extsdk.PropTypeObjectRef},
		"fld_active":   {Key: "fld_active", Type: extsdk.PropTypeBoolean},
		"fld_amount":   {Key: "fld_amount", Type: extsdk.PropTypeNumber},
		"fld_cost":     {Key: "fld_cost", Type: extsdk.PropTypeCurrency},
		"fld_due_date": {Key: "fld_due_date", Type: extsdk.PropTypeDate},
		"fld_meta":     {Key: "fld_meta", Type: extsdk.PropTypeJSON},
	}
	p := extsdk.Principal{
		UserID: "u-1",
		Role:   "member",
		Attrs: map[string]any{
			"region":  "EU",
			"regions": []string{"EU", "APAC"},
		},
	}

	t.Run("positive_typed_string_enum_bool_uses_GIN_on_native_table", func(t *testing.T) {
		cases := []struct {
			expr     string
			wantSub  string
			wantArgs int
		}{
			{"object.fld_region == 'EU'", "data @> $1::jsonb", 1},
			{"object.fld_stage == 'closed_won'", "data @> $1::jsonb", 1},
			{"object.fld_owner == principal.user_id", "data @> $1::jsonb", 1},
			{"object.fld_active == true", "data @> $1::jsonb", 1},
			{"object.fld_active", "data @> $1::jsonb", 1},
			{"object.fld_region in principal.attrs.regions", "(data @> $1::jsonb OR data @> $2::jsonb)", 2},
		}
		for _, tc := range cases {
			c, err := CompileOSPSQL(tc.expr, p, props, "data", 1)
			if err != nil {
				t.Fatalf("CompileOSPSQL(%q): %v", tc.expr, err)
			}
			if !strings.Contains(c.SQL, tc.wantSub) {
				t.Errorf("expr %q: got SQL %q, want substring %q", tc.expr, c.SQL, tc.wantSub)
			}
			if len(c.Args) != tc.wantArgs {
				t.Errorf("expr %q: got %d args (%+v), want %d", tc.expr, len(c.Args), c.Args, tc.wantArgs)
			}
		}
	})

	t.Run("negated_predicates_NEVER_use_GIN_RedTeamFix1", func(t *testing.T) {
		negExprs := []string{
			"object.fld_region != 'BLOCKED'",
			"!(object.fld_region == 'BLOCKED')",
			"not (object.fld_stage in ['archived', 'deleted'])",
			"object.fld_region not in ['US', 'LATAM']",
			"!(object.fld_active == true)",
			"!(object.fld_active)",
			"object.fld_amount != 100",
			"!(object.fld_amount == 100)",
		}
		for _, expr := range negExprs {
			c, err := CompileOSPSQL(expr, p, props, "data", 1)
			if err != nil {
				t.Fatalf("CompileOSPSQL(%q): %v", expr, err)
			}
			if strings.Contains(c.SQL, "@>") {
				t.Fatalf("RED-TEAM VIOLATION: negated expr %q emitted GIN `@>`: %s", expr, c.SQL)
			}
			if !strings.Contains(c.SQL, "fdbase_jsonb_") {
				t.Fatalf("expected fdbase_jsonb_* helper for negated expr %q, got: %s", expr, c.SQL)
			}
		}
	})

	t.Run("numeric_currency_date_mixed_range_emit_index_aligned_helpers", func(t *testing.T) {
		cases := []struct {
			expr     string
			wantSub  string
			forbidAt bool
		}{
			{"object.fld_amount == 250", "fdbase_jsonb_num(data -> 'fld_amount') = $1", true},
			{"object.fld_amount >= 100", "fdbase_jsonb_num(data -> 'fld_amount') >= $1", true},
			{"object.fld_cost > 500", "COALESCE(fdbase_jsonb_num(data -> 'fld_cost'), fdbase_jsonb_num((data -> 'fld_cost') -> 'amount')) > $1", true},
			{"object.fld_due_date >= '2026-01-01'", "fdbase_jsonb_iso_utc(data -> 'fld_due_date') >= $1", true},
			{"object.fld_due_date == '2026-05-01T12:00:00Z'", "fdbase_jsonb_iso_utc(data -> 'fld_due_date') = $1", true},
			{"object.fld_region > 'B'", "fdbase_jsonb_text(data -> 'fld_region') > $1", true},
			{"object.fld_meta == 'raw'", "fdbase_jsonb_text(data -> 'fld_meta') = $1", true},
		}
		for _, tc := range cases {
			c, err := CompileOSPSQL(tc.expr, p, props, "data", 1)
			if err != nil {
				t.Fatalf("CompileOSPSQL(%q): %v", tc.expr, err)
			}
			if tc.forbidAt && strings.Contains(c.SQL, "@>") {
				t.Fatalf("expr %q must NOT emit `@>`, got: %s", tc.expr, c.SQL)
			}
			if !strings.Contains(c.SQL, tc.wantSub) {
				t.Errorf("expr %q: got SQL %q, want substring %q", tc.expr, c.SQL, tc.wantSub)
			}
		}
	})

	t.Run("external_projection_payload_jsonb_uses_btree_helpers_not_GIN", func(t *testing.T) {
		c, err := CompileOSPSQL("object.fld_region == 'EU' && object.fld_amount >= 10", p, props, "payload_jsonb", 1)
		if err != nil {
			t.Fatalf("CompileOSPSQL(payload_jsonb): %v", err)
		}
		if strings.Contains(c.SQL, "@>") {
			t.Fatalf("external_projection must not emit `@>`: %s", c.SQL)
		}
		if !strings.Contains(c.SQL, "fdbase_jsonb_text(payload_jsonb -> 'fld_region')") {
			t.Fatalf("expected fdbase_jsonb_text on payload_jsonb, got: %s", c.SQL)
		}
		if !strings.Contains(c.SQL, "fdbase_jsonb_num(payload_jsonb -> 'fld_amount')") {
			t.Fatalf("expected fdbase_jsonb_num on payload_jsonb, got: %s", c.SQL)
		}
	})
}

func TestCompileFiltersSQL_Tier1IndexAligned(t *testing.T) {
	obj := extsdk.ObjectTypeDef{
		ID: "deal",
		Properties: []extsdk.PropertyDef{
			{Key: "status", Type: extsdk.PropTypeSingleSelect},
			{Key: "active", Type: extsdk.PropTypeBoolean},
			{Key: "amount", Type: extsdk.PropTypeNumber},
			{Key: "close_date", Type: extsdk.PropTypeDate},
			{Key: "notes", Type: extsdk.PropTypeText},
		},
	}

	sqlOut, args, pushed, remaining, alwaysFalse, err := CompileFiltersSQL([]FilterClause{
		{Property: "status", Op: "eq", Value: "open"},
		{Property: "active", Op: "eq", Value: true},
		{Property: "status", Op: "neq", Value: "lost"},
		{Property: "amount", Op: "gte", Value: 100.0},
		{Property: "close_date", Op: "lte", Value: "2026-12-31"},
		{Property: "notes", Op: "contains", Value: "vip"},
	}, obj, "data", 1)
	if err != nil || alwaysFalse || len(remaining) != 0 || len(pushed) != 6 {
		t.Fatalf("unexpected CompileFiltersSQL result: err=%v alwaysFalse=%v pushed=%d rem=%d", err, alwaysFalse, len(pushed), len(remaining))
	}
	if !strings.Contains(sqlOut, "(data @> $1::jsonb)") {
		t.Errorf("expected positive status eq to use GIN `@>`, got: %s", sqlOut)
	}
	if !strings.Contains(sqlOut, "(data @> $2::jsonb)") {
		t.Errorf("expected positive bool eq to use GIN `@>`, got: %s", sqlOut)
	}
	if !strings.Contains(sqlOut, "fdbase_jsonb_text(data -> 'status') <> $3") {
		t.Errorf("expected negated status neq to use fdbase_jsonb_text, got: %s", sqlOut)
	}
	if !strings.Contains(sqlOut, "fdbase_jsonb_num(data -> 'amount') >= $4") {
		t.Errorf("expected numeric gte to use fdbase_jsonb_num, got: %s", sqlOut)
	}
	if !strings.Contains(sqlOut, "fdbase_jsonb_iso_utc(data -> 'close_date') <= $5") {
		t.Errorf("expected date lte to use fdbase_jsonb_iso_utc, got: %s", sqlOut)
	}
	if !strings.Contains(sqlOut, "STRPOS(LOWER(fdbase_jsonb_text(data -> 'notes')), LOWER($6)) > 0") {
		t.Errorf("expected contains to use fdbase_jsonb_text, got: %s", sqlOut)
	}
	if len(args) != 6 {
		t.Fatalf("expected 6 args, got %d", len(args))
	}
}
