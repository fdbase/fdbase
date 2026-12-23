package bridge

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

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
