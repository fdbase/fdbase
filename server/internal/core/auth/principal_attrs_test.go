package auth_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
)

func TestPrincipalAttrsJSONAndCloneIsolation(t *testing.T) {
	// 1. Empty Attrs must be omitted from JSON for backward compatibility.
	emptyP := auth.Principal{
		User:       auth.User{ID: "u-1", OrgID: "o-1", Role: auth.RoleMember},
		AuthMethod: auth.AuthMethodCookie,
	}
	rawEmpty, err := json.Marshal(emptyP)
	if err != nil {
		t.Fatalf("marshal empty principal: %v", err)
	}
	if strings.Contains(string(rawEmpty), `"attrs"`) {
		t.Fatalf("expected attrs to be omitted when nil, got %s", string(rawEmpty))
	}
	if _, ok := emptyP.Attr("regions"); ok {
		t.Fatalf("expected missing attr on empty principal")
	}
	if emptyP.CloneAttrs() != nil {
		t.Fatalf("expected nil CloneAttrs on empty principal")
	}

	// 2. Populated Attrs round-trip cleanly and CloneAttrs isolates nested mutations.
	p := auth.Principal{
		User:       auth.User{ID: "u-2", OrgID: "o-1", Role: auth.RoleFDE},
		AuthMethod: auth.AuthMethodBearer,
		Attrs: map[string]any{
			"regions":    []string{"eu", "apac"},
			"clearance":  3,
			"department": "foreign_trade",
			"nested": map[string]any{
				"tiers": []any{"gold", "silver"},
			},
		},
	}

	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatalf("marshal principal with attrs: %v", err)
	}
	var decoded auth.Principal
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal principal with attrs: %v", err)
	}
	dept, ok := decoded.Attr("department")
	if !ok || dept != "foreign_trade" {
		t.Fatalf("decoded Attr(department) = (%v, %v), want foreign_trade", dept, ok)
	}

	cloned := p.CloneAttrs()
	cloned["department"] = "tampered"
	cloned["regions"].([]string)[0] = "tampered"
	cloned["nested"].(map[string]any)["tiers"].([]any)[0] = "tampered"

	if got, _ := p.Attr("department"); got != "foreign_trade" {
		t.Fatalf("original department mutated: %v", got)
	}
	if got := p.Attrs["regions"].([]string)[0]; got != "eu" {
		t.Fatalf("original regions slice mutated: %v", got)
	}
	if got := p.Attrs["nested"].(map[string]any)["tiers"].([]any)[0]; got != "gold" {
		t.Fatalf("original nested slice mutated: %v", got)
	}

	// 3. Deep nesting > 8 must return nil rather than leaking a live mutable slice/map reference.
	leaf := []string{"secret"}
	deep := map[string]any{"leaf": leaf}
	for i := 0; i < 10; i++ {
		deep = map[string]any{"next": deep}
	}
	deepP := auth.Principal{Attrs: deep}
	clonedDeep := deepP.CloneAttrs()
	cur := any(clonedDeep)
	for i := 0; i < 10; i++ {
		m, ok := cur.(map[string]any)
		if !ok || m == nil {
			cur = nil
			break
		}
		cur = m["next"]
	}
	if cur != nil {
		t.Fatalf("expected nil beyond max clone depth, got %T (%v)", cur, cur)
	}
}
