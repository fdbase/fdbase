package extsdk

import (
	"reflect"
	"testing"
)

func TestIsPublicChannelVisibility(t *testing.T) {
	for _, v := range []string{"space", "SPACE", "  Space  "} {
		if !IsPublicChannelVisibility(v) {
			t.Errorf("IsPublicChannelVisibility(%q) = false, want true", v)
		}
	}
	for _, v := range []string{"", "private", "dm", "group", "org"} {
		if IsPublicChannelVisibility(v) {
			t.Errorf("IsPublicChannelVisibility(%q) = true, want false", v)
		}
	}
}

func TestDerivePublicChannelPrincipal_DowngradesAndIsolates(t *testing.T) {
	base := Principal{
		UserID:    "user-admin-1",
		OrgID:     "org-1",
		Role:      RoleAdmin,
		SpaceSlug: "eng",
		Scopes:    []string{"*", "write", "admin"},
		SpaceRoles: map[string]string{
			"sp-public": "admin",
			"sp-secret": "admin",
		},
		Attrs: map[string]any{
			"department":    "finance",
			"department_id": "dept-fin-1",
			"clearance":     "executive",
			"regions":       []string{"EU", "US"},
		},
	}

	publicScope := map[string]any{
		"visible_ids":       []string{"pub-1", "pub-2"},
		"visibility":        "private", // caller must NOT be able to override reserved keys
		"public_space_id":   "sp-hijack",
		"caller_principals": []string{"user:admin"},
	}

	derived := DerivePublicChannelPrincipal(base, "sp-public", publicScope)

	if derived.Role != RoleChannelPublic {
		t.Fatalf("Role = %q, want %q", derived.Role, RoleChannelPublic)
	}
	if !derived.IsPublicChannelPrincipal() {
		t.Fatalf("expected IsPublicChannelPrincipal() == true")
	}
	if derived.HasMinRole(RoleViewer) || derived.HasMinRole(RoleMember) || derived.HasMinRole(RoleAdmin) || derived.HasMinRole(RoleOwner) {
		t.Fatalf("SECURITY FAILURE: channel_public principal must fail all HasMinRole checks >= viewer")
	}
	if derived.UserID != "space:sp-public" {
		t.Fatalf("UserID = %q, want %q", derived.UserID, "space:sp-public")
	}
	if derived.OrgID != "org-1" || derived.SpaceSlug != "eng" {
		t.Fatalf("OrgID/SpaceSlug mismatch: %+v", derived)
	}
	if !reflect.DeepEqual(derived.Scopes, []string{"read"}) {
		t.Fatalf("Scopes = %v, want [read]", derived.Scopes)
	}
	if !derived.HasScope("read") || derived.HasScope("write") || derived.HasScope("*") {
		t.Fatalf("unexpected scope checks on derived principal: %+v", derived.Scopes)
	}
	if !reflect.DeepEqual(derived.SpaceRoles, map[string]string{"sp-public": "read"}) {
		t.Fatalf("SpaceRoles = %v, want {sp-public: read}", derived.SpaceRoles)
	}

	// All private attributes from base must be completely stripped.
	for _, privKey := range []string{"department", "department_id", "clearance", "regions"} {
		if v, exists := derived.Attr(privKey); exists {
			t.Fatalf("SECURITY FAILURE: private attr %q leaked into channel_public principal: %v", privKey, v)
		}
	}

	// Reserved keys must enforce canonical public channel markers (cannot be spoofed via publicScope).
	if v, _ := derived.Attr("visibility"); v != "space" {
		t.Fatalf("attrs.visibility = %v, want space", v)
	}
	if v, _ := derived.Attr("public_space_id"); v != "sp-public" {
		t.Fatalf("attrs.public_space_id = %v, want sp-public", v)
	}
	if v, _ := derived.Attr("caller_principals"); !reflect.DeepEqual(v, []string{"space:sp-public"}) {
		t.Fatalf("attrs.caller_principals = %v, want [space:sp-public]", v)
	}
	if v, _ := derived.Attr("visible_ids"); !reflect.DeepEqual(v, []string{"pub-1", "pub-2"}) {
		t.Fatalf("attrs.visible_ids = %v, want [pub-1 pub-2]", v)
	}

	// Mutating inputs after derivation must NOT affect derived principal.
	publicScope["visible_ids"].([]string)[0] = "tampered"
	if got := derived.Attrs["visible_ids"].([]string)[0]; got != "pub-1" {
		t.Fatalf("derived attrs were mutated via input slice: %v", got)
	}

	// Empty spaceID still downgrades safely with no space roles or synthetic space user ID.
	emptyDerived := DerivePublicChannelPrincipal(base, "", nil)
	if emptyDerived.Role != RoleChannelPublic || emptyDerived.UserID != "" || len(emptyDerived.SpaceRoles) != 0 {
		t.Fatalf("unexpected empty-space derivation: %+v", emptyDerived)
	}
	if _, exists := emptyDerived.Attr("department"); exists {
		t.Fatalf("private attr leaked on empty-space derivation")
	}
}
