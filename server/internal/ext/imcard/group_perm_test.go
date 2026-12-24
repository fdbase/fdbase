package imcard

import (
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestIntersectGroupPermission_AntiEscalation(t *testing.T) {
	spaceA := "space-sales-001"

	// Case 1: Org owner in a read-only bound group is strictly capped at read (no escalation).
	res := IntersectGroupPermission("owner",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermRead, LocalOnly: true},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead || !res.LocalOnly {
		t.Fatalf("expected owner in read-only local group to be capped at read+local_only, got %+v", res)
	}
	for _, s := range res.EffectiveScopes {
		if strings.Contains(s, "write") || strings.Contains(s, "admin") || strings.Contains(s, "decide") {
			t.Fatalf("owner escalated beyond read-only group: got scope %q in %v", s, res.EffectiveScopes)
		}
	}

	// Case 2: Viewer in a write/admin group cannot escalate above viewer read scopes.
	res = IntersectGroupPermission("viewer",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead {
		t.Fatalf("expected viewer to be capped at read, got %+v", res)
	}

	// Case 3: Member with only read permission in a write group is capped at read.
	res = IntersectGroupPermission("member",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermRead},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermWrite},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead {
		t.Fatalf("expected read user in write group to get read, got %+v", res)
	}

	// Case 4: User without access to the group's bound space is denied.
	res = IntersectGroupPermission("member",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermNone},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermWrite},
	)
	if res.Allowed {
		t.Fatalf("expected denied when user has no space permission, got %+v", res)
	}

	// Case 5: Unbound group (missing space_id) is denied.
	res = IntersectGroupPermission("owner",
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
		SpacePermission{SpaceID: "", Permission: SpacePermWrite},
	)
	if res.Allowed {
		t.Fatalf("expected denied for unbound group, got %+v", res)
	}

	// Case 6: Cross-space mismatch is denied.
	res = IntersectGroupPermission("admin",
		SpacePermission{SpaceID: "space-other", Permission: SpacePermAdmin},
		SpacePermission{SpaceID: spaceA, Permission: SpacePermAdmin},
	)
	if res.Allowed {
		t.Fatalf("expected denied on space_id mismatch, got %+v", res)
	}
}

func TestEvaluateExtensionPolicyThreeWayIntersection(t *testing.T) {
	manifestPerms := extsdk.Permissions{
		RequiredRole:  extsdk.RoleMember,
		Scopes:        []string{"space:read", ScopeKBWriteOwnProvider, "approval:create", "approval:decide"},
		EgressDomains: []string{"github.com", "*.gitlab.com"},
	}
	spaceGrant := SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"space:read", ScopeKBWriteOwnProvider, "approval:create"},
	}

	// Member and FDE roles both pass 3-way intersection.
	for _, role := range []string{extsdk.RoleMember, extsdk.RoleFDE} {
		dec := EvaluateExtensionPolicy("git-kb", manifestPerms, role, spaceGrant, ScopeKBWriteOwnProvider, "ext:git-kb")
		if !dec.Allowed {
			t.Fatalf("role %q: expected allowed, got denied (%s): %s", role, dec.DeniedBy, dec.Reason)
		}
		if len(dec.EffectiveScopes) != 3 {
			t.Fatalf("role %q: expected 3 effective scopes, got %v", role, dec.EffectiveScopes)
		}
	}

	// Denied by manifest when scope not declared by extension
	dec := EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleOwner, SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"space:delete"},
	}, "space:delete", "")
	if dec.Allowed || dec.DeniedBy != "manifest" {
		t.Fatalf("expected denied by manifest, got %+v", dec)
	}

	// Denied by user_rbac when viewer is below requiredRole=member
	dec = EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleViewer, spaceGrant, "space:read", "")
	if dec.Allowed || dec.DeniedBy != "user_rbac" {
		t.Fatalf("expected denied by user_rbac for viewer, got %+v", dec)
	}

	// Denied by user_rbac when fde requests admin-only scope
	dec = EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleFDE, SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"approval:decide"},
	}, "approval:decide", "")
	if dec.Allowed || dec.DeniedBy != "user_rbac" {
		t.Fatalf("expected denied by user_rbac for fde requesting approval:decide, got %+v", dec)
	}

	// Denied by space_grant when space did not grant scope
	dec = EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleAdmin, spaceGrant, "approval:decide", "")
	if dec.Allowed || dec.DeniedBy != "space_grant" {
		t.Fatalf("expected denied by space_grant, got %+v", dec)
	}
}

func TestEvaluateExtensionPolicyProviderIsolationAndEgress(t *testing.T) {
	manifestPerms := extsdk.Permissions{
		RequiredRole:  extsdk.RoleMember,
		Scopes:        []string{ScopeKBWriteOwnProvider},
		EgressDomains: []string{"github.com", "*.gitlab.com"},
	}
	spaceGrant := SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{ScopeKBWriteOwnProvider},
	}

	if dec := EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleAdmin, spaceGrant, ScopeKBWriteOwnProvider, "ext:git-kb"); !dec.Allowed {
		t.Fatalf("expected own provider write allowed, got %+v", dec)
	}
	for _, target := range []string{"", "vfs", "base", "conv", "ext:jira", "ext:git-kb-2", "git-kb"} {
		dec := EvaluateExtensionPolicy("git-kb", manifestPerms, extsdk.RoleOwner, spaceGrant, ScopeKBWriteOwnProvider, target)
		if dec.Allowed || dec.DeniedBy != "provider_isolation" {
			t.Fatalf("expected provider_isolation denial for target=%q, got %+v", target, dec)
		}
	}

	if dec := EvaluateExtensionEgress(manifestPerms, SpaceGrant{SpaceSlug: "eng"}, "github.com:443"); !dec.Allowed {
		t.Fatalf("expected github.com allowed, got %+v", dec)
	}
	if dec := EvaluateExtensionEgress(manifestPerms, SpaceGrant{SpaceSlug: "eng"}, "api.gitlab.com"); !dec.Allowed {
		t.Fatalf("expected wildcard subdomain allowed, got %+v", dec)
	}
	if dec := EvaluateExtensionEgress(manifestPerms, SpaceGrant{SpaceSlug: "eng"}, "gitlab.com"); dec.Allowed {
		t.Fatalf("expected bare apex gitlab.com denied")
	}
	if dec := EvaluateExtensionEgress(manifestPerms, SpaceGrant{SpaceSlug: "secret", LocalOnly: true}, "github.com"); dec.Allowed {
		t.Fatalf("expected local_only space to block external egress")
	}
}

func TestGroupPermAndPolicyComprehensiveEdgeCases(t *testing.T) {
	// UserRBACScopes
	if got := UserRBACScopes("unknown"); got != nil {
		t.Fatalf("expected nil for unknown role, got %v", got)
	}
	if got := UserRBACScopes(extsdk.RoleViewer); len(got) == 0 {
		t.Fatal("expected non-empty viewer scopes")
	}

	// IntersectGroupPermission with explicit scopes, wildcards skipped, admin default scopes, empty intersection
	resAdmin := IntersectGroupPermission(
		extsdk.RoleAdmin,
		SpacePermission{SpaceID: "sp1", Permission: SpacePermAdmin, Scopes: []string{"space:read", "*", "  ", "approval:decide"}},
		SpacePermission{SpaceID: "sp1", Permission: SpacePermAdmin},
	)
	if !resAdmin.Allowed || resAdmin.EffectivePermission != SpacePermAdmin || len(resAdmin.EffectiveScopes) != 2 {
		t.Fatalf("unexpected admin intersection: %+v", resAdmin)
	}

	// Empty effective scope intersection
	resEmptyScopes := IntersectGroupPermission(
		extsdk.RoleMember,
		SpacePermission{SpaceID: "sp1", Permission: SpacePermWrite, Scopes: []string{"kb:read"}},
		SpacePermission{SpaceID: "sp1", Permission: SpacePermWrite, Scopes: []string{"table:read"}},
	)
	if resEmptyScopes.Allowed || !strings.Contains(resEmptyScopes.DeniedReason, "empty effective scope") {
		t.Fatalf("expected empty scope denial, got %+v", resEmptyScopes)
	}

	// Invalid permission level, blank permission (-> none), unknown role, mismatched space
	if r := IntersectGroupPermission(extsdk.RoleAdmin, SpacePermission{SpaceID: "sp1", Permission: "bogus"}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected invalid space permission denial")
	}
	if r := IntersectGroupPermission(extsdk.RoleAdmin, SpacePermission{SpaceID: "sp1", Permission: ""}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected empty permission -> none denial")
	}
	if r := IntersectGroupPermission("alien", SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected unknown role denial")
	}
	if got := minSpacePerm(SpacePermAdmin, "bogus"); got != SpacePermNone {
		t.Fatalf("minSpacePerm unknown = %q, want none", got)
	}
	if got := defaultScopesForSpacePerm("bogus"); got != nil {
		t.Fatalf("defaultScopesForSpacePerm(bogus) = %v, want nil", got)
	}
	if got := scopesForPermission(SpacePermission{}, SpacePermNone); got != nil {
		t.Fatalf("scopesForPermission(none) = %v, want nil", got)
	}

	// EvaluateManifestPolicy & EvaluateExtensionPolicy failure paths
	if d := EvaluateManifestPolicy(nil, extsdk.RoleAdmin, SpaceGrant{}, "space:read", ""); d.Allowed || d.DeniedBy != "invalid_input" {
		t.Fatalf("expected invalid_input for nil manifest, got %+v", d)
	}
	m := &extsdk.Manifest{
		Slug: "git-kb",
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read", ScopeKBWriteOwnProvider, "org:admin"},
		},
	}
	if d := EvaluateExtensionPolicy("", m.Permissions, extsdk.RoleAdmin, SpaceGrant{}, "space:read", ""); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty slug invalid_input, got %+v", d)
	}
	if d := EvaluateExtensionPolicy("git-kb", m.Permissions, extsdk.RoleAdmin, SpaceGrant{}, "", ""); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty scope invalid_input, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, "bogus", SpaceGrant{}, "space:read", ""); d.DeniedBy != "user_rbac" {
		t.Fatalf("expected unknown role user_rbac denial, got %+v", d)
	}
	badRolePerms := extsdk.Permissions{RequiredRole: "superroot", Scopes: []string{"space:read"}}
	if d := EvaluateExtensionPolicy("git-kb", badRolePerms, extsdk.RoleOwner, SpaceGrant{Scopes: []string{"space:read"}}, "space:read", ""); d.DeniedBy != "manifest" {
		t.Fatalf("expected invalid requiredRole manifest denial, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, extsdk.RoleMember, SpaceGrant{Scopes: []string{"org:admin"}}, "org:admin", ""); d.DeniedBy != "user_rbac" {
		t.Fatalf("expected user_rbac scope denial, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, extsdk.RoleMember, SpaceGrant{SpaceSlug: "s1", Scopes: []string{"space:read"}}, "space:read", ""); !d.Allowed {
		t.Fatalf("expected allowed decision, got %+v", d)
	}

	// EvaluateExtensionEgress edge cases
	if d := EvaluateExtensionEgress(extsdk.Permissions{}, SpaceGrant{}, "   "); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty host invalid_input, got %+v", d)
	}
	if d := EvaluateExtensionEgress(extsdk.Permissions{EgressDomains: []string{"*.github.com"}}, SpaceGrant{}, "api.github.com:443"); !d.Allowed {
		t.Fatalf("expected host:port wildcard match, got %+v", d)
	}
}
