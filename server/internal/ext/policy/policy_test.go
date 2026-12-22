package policy_test

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/policy"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestEvaluateThreeWayIntersection(t *testing.T) {
	manifestPerms := extsdk.Permissions{
		RequiredRole:  extsdk.RoleMember,
		Scopes:        []string{"space:read", policy.ScopeKBWriteOwnProvider, "approval:create", "approval:decide"},
		EgressDomains: []string{"github.com", "*.gitlab.com"},
	}

	spaceGrant := policy.SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"space:read", policy.ScopeKBWriteOwnProvider, "approval:create"},
	}

	// 1. Allowed when present in Manifest ∩ UserRBAC(member) ∩ SpaceGrant and matching own provider
	dec := policy.Evaluate("git-kb", manifestPerms, extsdk.RoleMember, spaceGrant, policy.ScopeKBWriteOwnProvider, "ext:git-kb")
	if !dec.Allowed {
		t.Fatalf("expected allowed, got denied (%s): %s", dec.DeniedBy, dec.Reason)
	}
	if len(dec.EffectiveScopes) != 3 {
		t.Fatalf("expected 3 effective scopes, got %v", dec.EffectiveScopes)
	}

	// 2. Denied by manifest when scope not declared by extension
	dec = policy.Evaluate("git-kb", manifestPerms, extsdk.RoleOwner, policy.SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"space:delete"},
	}, "space:delete", "")
	if dec.Allowed || dec.DeniedBy != "manifest" {
		t.Fatalf("expected denied by manifest, got %+v", dec)
	}

	// 3. Denied by user_rbac when user role is below manifest.requiredRole
	dec = policy.Evaluate("git-kb", manifestPerms, extsdk.RoleViewer, spaceGrant, "space:read", "")
	if dec.Allowed || dec.DeniedBy != "user_rbac" {
		t.Fatalf("expected denied by user_rbac for viewer below requiredRole=member, got %+v", dec)
	}

	// 4. Denied by user_rbac when member requests admin-only scope (approval:decide)
	dec = policy.Evaluate("git-kb", manifestPerms, extsdk.RoleMember, policy.SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{"approval:decide"},
	}, "approval:decide", "")
	if dec.Allowed || dec.DeniedBy != "user_rbac" {
		t.Fatalf("expected denied by user_rbac for member requesting approval:decide, got %+v", dec)
	}

	// 5. Denied by space_grant when admin has RBAC & manifest has scope, but space did not grant it
	dec = policy.Evaluate("git-kb", manifestPerms, extsdk.RoleAdmin, spaceGrant, "approval:decide", "")
	if dec.Allowed || dec.DeniedBy != "space_grant" {
		t.Fatalf("expected denied by space_grant, got %+v", dec)
	}
}

func TestEvaluateKBWriteOwnProviderIsolation(t *testing.T) {
	manifestPerms := extsdk.Permissions{
		RequiredRole: extsdk.RoleMember,
		Scopes:       []string{policy.ScopeKBWriteOwnProvider},
	}
	spaceGrant := policy.SpaceGrant{
		SpaceSlug: "eng",
		Scopes:    []string{policy.ScopeKBWriteOwnProvider},
	}

	// Allowed ONLY for own provider "ext:git-kb"
	if dec := policy.Evaluate("git-kb", manifestPerms, extsdk.RoleAdmin, spaceGrant, policy.ScopeKBWriteOwnProvider, "ext:git-kb"); !dec.Allowed {
		t.Fatalf("expected own provider write allowed, got %+v", dec)
	}

	// Denied for empty, core providers, or another extension's provider
	forbiddenTargets := []string{"", "vfs", "base", "conv", "ext:jira", "ext:git-kb-2", "git-kb"}
	for _, target := range forbiddenTargets {
		dec := policy.Evaluate("git-kb", manifestPerms, extsdk.RoleOwner, spaceGrant, policy.ScopeKBWriteOwnProvider, target)
		if dec.Allowed || dec.DeniedBy != "provider_isolation" {
			t.Fatalf("expected provider_isolation denial for target=%q, got %+v", target, dec)
		}
	}
}

func TestEvaluateEgressAndLocalOnly(t *testing.T) {
	perms := extsdk.Permissions{
		EgressDomains: []string{"github.com", "*.gitlab.com"},
	}

	if dec := policy.EvaluateEgress(perms, policy.SpaceGrant{SpaceSlug: "eng"}, "github.com:443"); !dec.Allowed {
		t.Fatalf("expected github.com allowed, got %+v", dec)
	}
	if dec := policy.EvaluateEgress(perms, policy.SpaceGrant{SpaceSlug: "eng"}, "api.gitlab.com"); !dec.Allowed {
		t.Fatalf("expected wildcard subdomain api.gitlab.com allowed, got %+v", dec)
	}
	if dec := policy.EvaluateEgress(perms, policy.SpaceGrant{SpaceSlug: "eng"}, "gitlab.com"); dec.Allowed {
		t.Fatalf("expected bare apex gitlab.com NOT to match *.gitlab.com")
	}
	if dec := policy.EvaluateEgress(perms, policy.SpaceGrant{SpaceSlug: "eng"}, "evil.com"); dec.Allowed {
		t.Fatalf("expected non-whitelisted host evil.com denied")
	}
	if dec := policy.EvaluateEgress(perms, policy.SpaceGrant{SpaceSlug: "secret", LocalOnly: true}, "github.com"); dec.Allowed {
		t.Fatalf("expected local_only space to block all external egress")
	}
}
