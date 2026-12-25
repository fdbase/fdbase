package auth_test

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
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

func TestDerivePublicChannelPrincipal_AuthGuard(t *testing.T) {
	if auth.ValidRole(auth.RoleChannelPublic) {
		t.Fatalf("SECURITY FAILURE: RoleChannelPublic must NOT be accepted by ValidRole")
	}
	if !auth.IsPublicChannelVisibility("space") || !auth.IsPublicChannelVisibility(" SPACE ") {
		t.Fatalf("expected IsPublicChannelVisibility(space) == true")
	}
	if auth.IsPublicChannelVisibility("private") || auth.IsPublicChannelVisibility("") {
		t.Fatalf("expected IsPublicChannelVisibility(private/empty) == false")
	}

	deptID := "dept-fin-1"
	adminP := auth.Principal{
		User: auth.User{
			ID:           "user-admin-1",
			OrgID:        "org-1",
			DepartmentID: &deptID,
			Username:     "admin",
			Email:        "admin@acme.test",
			Role:         auth.RoleOwner,
			Status:       auth.StatusActive,
		},
		Org: auth.Organization{
			ID:       "org-1",
			Slug:     "acme",
			Name:     "Acme",
			Mode:     auth.ModeEnterprise,
			Settings: json.RawMessage(`{"secret_flag":true}`),
		},
		AuthMethod:  auth.AuthMethodCookie,
		SessionID:   "sess-1",
		TokenID:     "tok-1",
		TokenPrefix: "fdb_abc",
		Scopes:      []string{"*", "write"},
		Attrs: map[string]any{
			"department": "finance",
			"clearance":  "executive",
			"regions":    []string{"EU"},
		},
	}

	publicScope := map[string]any{
		"public_resource_ids": []string{"res-1"},
		"visibility":          "private", // must be overridden to "space"
		"public_space_id":     "sp-evil", // must be overridden to "sp-1"
	}
	derived := auth.DerivePublicChannelPrincipal(adminP, "sp-1", publicScope)

	if derived.User.Role != auth.RoleChannelPublic || !derived.IsPublicChannelPrincipal() {
		t.Fatalf("expected channel_public role, got %q", derived.User.Role)
	}
	if derived.User.ID != "space:sp-1" || derived.User.DepartmentID != nil || derived.User.Username != "" || derived.User.Email != "" {
		t.Fatalf("expected synthetic space user without personal identity, got %+v", derived.User)
	}
	if derived.AuthMethod != auth.AuthMethodDerived || derived.SessionID != "" || derived.TokenID != "" || derived.TokenPrefix != "" {
		t.Fatalf("expected stripped session/token metadata, got %+v", derived)
	}
	if len(derived.Org.Settings) != 0 {
		t.Fatalf("expected org settings stripped from derived principal, got %s", string(derived.Org.Settings))
	}
	if !derived.HasScope(auth.PermRead) || derived.HasScope(auth.PermWrite) || derived.HasScope("*") {
		t.Fatalf("SECURITY FAILURE: derived principal scopes must be strictly read-only, got %v", derived.Scopes)
	}
	for _, privKey := range []string{"department", "clearance", "regions"} {
		if v, exists := derived.Attr(privKey); exists {
			t.Fatalf("SECURITY FAILURE: private attr %q leaked into auth.Principal: %v", privKey, v)
		}
	}
	if v, _ := derived.Attr("visibility"); v != "space" {
		t.Fatalf("attrs.visibility = %v, want space", v)
	}
	if v, _ := derived.Attr("public_space_id"); v != "sp-1" {
		t.Fatalf("attrs.public_space_id = %v, want sp-1", v)
	}
	if v, _ := derived.Attr("caller_principals"); !reflect.DeepEqual(v, []string{"space:sp-1"}) {
		t.Fatalf("attrs.caller_principals = %v, want [space:sp-1]", v)
	}
	if v, _ := derived.Attr("public_resource_ids"); !reflect.DeepEqual(v, []string{"res-1"}) {
		t.Fatalf("attrs.public_resource_ids = %v, want [res-1]", v)
	}

	// Mutating input publicScope must not affect derived principal.
	publicScope["public_resource_ids"].([]string)[0] = "mutated"
	if got := derived.Attrs["public_resource_ids"].([]string)[0]; got != "res-1" {
		t.Fatalf("derived attrs mutated via input slice: %v", got)
	}

	// Even if someone forces AuthMethodCookie onto a channel_public principal, HasScope must still refuse write.
	tampered := derived
	tampered.AuthMethod = auth.AuthMethodCookie
	if tampered.HasScope(auth.PermWrite) {
		t.Fatalf("SECURITY FAILURE: channel_public must not inherit cookie wildcard scope")
	}

	// auth.Service.CanAccessSpace must fail closed (false, nil) for channel_public without attempting UUID SQL.
	svc := &auth.Service{}
	allowed, err := svc.CanAccessSpace(context.Background(), derived.User, "00000000-0000-0000-0000-000000000001", auth.PermRead)
	if err != nil || allowed {
		t.Fatalf("CanAccessSpace(channel_public) = (%v, %v), want (false, nil)", allowed, err)
	}
}
