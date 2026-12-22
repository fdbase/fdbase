package policy

import (
	"fmt"
	"net"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// ScopeKBWriteOwnProvider restricts an extension to writing knowledge chunks
	// strictly under its own namespace: source_provider == "ext:" + slug.
	ScopeKBWriteOwnProvider = "kb:write_own_provider"
)

// SpaceGrant represents the permissions granted to a user/extension within a specific Space.
type SpaceGrant struct {
	SpaceSlug     string   `json:"space_slug"`
	Role          string   `json:"role,omitempty"`
	Scopes        []string `json:"scopes"`
	AllowCrossRef bool     `json:"allow_cross_ref,omitempty"`
	LocalOnly     bool     `json:"local_only,omitempty"`
}

// Decision is the deterministic authorization outcome of the zero-trust intersection check:
//
//	EffectivePerm = Manifest.permissions ∩ UserRBAC ∩ SpaceGrants
type Decision struct {
	Allowed         bool     `json:"allowed"`
	Reason          string   `json:"reason"`
	DeniedBy        string   `json:"denied_by,omitempty"` // "invalid_input" | "manifest" | "user_rbac" | "space_grant" | "provider_isolation" | "egress_policy"
	EffectiveScopes []string `json:"effective_scopes,omitempty"`
}

var roleRank = map[string]int{
	extsdk.RoleViewer: 1,
	extsdk.RoleMember: 2,
	extsdk.RoleAdmin:  3,
	extsdk.RoleOwner:  4,
}

// defaultRoleScopes defines the canonical capabilities permitted per RBAC role.
var defaultRoleScopes = map[string]map[string]bool{
	extsdk.RoleViewer: {
		"space:read":  true,
		"kb:read":     true,
		"table:read":  true,
		"conv:read":   true,
		"events:read": true,
	},
	extsdk.RoleMember: {
		"space:read":            true,
		"space:write":           true,
		"kb:read":               true,
		ScopeKBWriteOwnProvider: true,
		"table:read":            true,
		"table:write":           true,
		"conv:read":             true,
		"conv:write":            true,
		"approval:create":       true,
		"events:read":           true,
		"events:emit":           true,
	},
	extsdk.RoleAdmin: {
		"space:read":            true,
		"space:write":           true,
		"space:admin":           true,
		"kb:read":               true,
		ScopeKBWriteOwnProvider: true,
		"table:read":            true,
		"table:write":           true,
		"table:schema":          true,
		"conv:read":             true,
		"conv:write":            true,
		"approval:create":       true,
		"approval:decide":       true,
		"events:read":           true,
		"events:emit":           true,
		"ext:manage":            true,
	},
	extsdk.RoleOwner: {
		"space:read":            true,
		"space:write":           true,
		"space:admin":           true,
		"space:delete":          true,
		"kb:read":               true,
		ScopeKBWriteOwnProvider: true,
		"table:read":            true,
		"table:write":           true,
		"table:schema":          true,
		"conv:read":             true,
		"conv:write":            true,
		"approval:create":       true,
		"approval:decide":       true,
		"events:read":           true,
		"events:emit":           true,
		"ext:manage":            true,
		"org:admin":             true,
	},
}

// UserRBACScopes returns a sorted list of scopes permitted for the given RBAC role.
func UserRBACScopes(userRole string) []string {
	allowed, ok := defaultRoleScopes[userRole]
	if !ok {
		return nil
	}
	out := make([]string, 0, len(allowed))
	for s := range allowed {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// EffectiveScopes computes the strict 3-way intersection:
//
//	Manifest.permissions.scopes ∩ UserRBAC(userRole) ∩ SpaceGrant.Scopes
//
// Wildcard scopes are never expanded to prevent privilege escalation.
func EffectiveScopes(manifestPerms extsdk.Permissions, userRole string, spacePerm SpaceGrant) []string {
	userAllowed, ok := defaultRoleScopes[userRole]
	if !ok {
		return nil
	}
	if manifestPerms.RequiredRole != "" {
		reqRank, reqOK := roleRank[manifestPerms.RequiredRole]
		if !reqOK || roleRank[userRole] < reqRank {
			return nil
		}
	}

	spaceSet := make(map[string]bool, len(spacePerm.Scopes))
	for _, s := range spacePerm.Scopes {
		spaceSet[s] = true
	}

	effective := make(map[string]bool)
	for _, s := range manifestPerms.Scopes {
		if userAllowed[s] && spaceSet[s] {
			effective[s] = true
		}
	}

	out := make([]string, 0, len(effective))
	for s := range effective {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// Evaluate enforces FDBase Zero-Trust Capability Intersection:
//
//	EffectivePerm = Manifest.permissions ∩ UserRBAC ∩ SpaceGrants
//
// For knowledge base writes (`kb:write_own_provider`), it strictly enforces provider
// ownership: targetProvider MUST equal "ext:" + extensionSlug.
func Evaluate(
	extensionSlug string,
	manifestPerms extsdk.Permissions,
	userRole string,
	spacePerm SpaceGrant,
	requestedScope string,
	targetProvider string,
) Decision {
	if strings.TrimSpace(extensionSlug) == "" {
		return Decision{
			Allowed:  false,
			DeniedBy: "invalid_input",
			Reason:   "extension slug is required",
		}
	}
	if strings.TrimSpace(requestedScope) == "" {
		return Decision{
			Allowed:  false,
			DeniedBy: "invalid_input",
			Reason:   "requested scope is required",
		}
	}

	userRank, ok := roleRank[userRole]
	if !ok {
		return Decision{
			Allowed:  false,
			DeniedBy: "user_rbac",
			Reason:   fmt.Sprintf("unknown user RBAC role %q", userRole),
		}
	}

	effective := EffectiveScopes(manifestPerms, userRole, spacePerm)

	// 1. Check requiredRole floor declared by manifest.
	if manifestPerms.RequiredRole != "" {
		reqRank, reqOK := roleRank[manifestPerms.RequiredRole]
		if !reqOK {
			return Decision{
				Allowed:         false,
				DeniedBy:        "manifest",
				Reason:          fmt.Sprintf("manifest declares invalid requiredRole %q", manifestPerms.RequiredRole),
				EffectiveScopes: effective,
			}
		}
		if userRank < reqRank {
			return Decision{
				Allowed:         false,
				DeniedBy:        "user_rbac",
				Reason:          fmt.Sprintf("user role %q does not meet manifest requiredRole %q", userRole, manifestPerms.RequiredRole),
				EffectiveScopes: effective,
			}
		}
	}

	// 2. Check Manifest.permissions.scopes.
	if !containsScope(manifestPerms.Scopes, requestedScope) {
		return Decision{
			Allowed:         false,
			DeniedBy:        "manifest",
			Reason:          fmt.Sprintf("extension manifest does not declare scope %q", requestedScope),
			EffectiveScopes: effective,
		}
	}

	// 3. Check UserRBAC.
	if !defaultRoleScopes[userRole][requestedScope] {
		return Decision{
			Allowed:         false,
			DeniedBy:        "user_rbac",
			Reason:          fmt.Sprintf("user role %q is not permitted scope %q", userRole, requestedScope),
			EffectiveScopes: effective,
		}
	}

	// 4. Check SpaceGrants.
	if !containsScope(spacePerm.Scopes, requestedScope) {
		return Decision{
			Allowed:         false,
			DeniedBy:        "space_grant",
			Reason:          fmt.Sprintf("space %q has not granted scope %q", spacePerm.SpaceSlug, requestedScope),
			EffectiveScopes: effective,
		}
	}

	// 5. Enforce provider isolation for kb:write_own_provider (and any KB write targeting a provider).
	if requestedScope == ScopeKBWriteOwnProvider || strings.HasPrefix(requestedScope, "kb:write") {
		ownProvider := "ext:" + extensionSlug
		if targetProvider != ownProvider {
			return Decision{
				Allowed:         false,
				DeniedBy:        "provider_isolation",
				Reason:          fmt.Sprintf("scope %q only permits writing targetProvider %q, got %q", requestedScope, ownProvider, targetProvider),
				EffectiveScopes: effective,
			}
		}
	}

	return Decision{
		Allowed:         true,
		Reason:          "allowed by Manifest ∩ UserRBAC ∩ SpaceGrants",
		EffectiveScopes: effective,
	}
}

// EvaluateManifest is a convenience wrapper around Evaluate taking a *extsdk.Manifest directly.
func EvaluateManifest(
	m *extsdk.Manifest,
	userRole string,
	spacePerm SpaceGrant,
	requestedScope string,
	targetProvider string,
) Decision {
	if m == nil {
		return Decision{
			Allowed:  false,
			DeniedBy: "invalid_input",
			Reason:   "manifest is nil",
		}
	}
	return Evaluate(m.Slug, m.Permissions, userRole, spacePerm, requestedScope, targetProvider)
}

// EvaluateEgress checks whether an extension is permitted to connect to targetHost
// under both manifest.permissions.egressDomains and space local_only constraints.
func EvaluateEgress(manifestPerms extsdk.Permissions, spacePerm SpaceGrant, targetHost string) Decision {
	host := strings.ToLower(strings.TrimSpace(targetHost))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if host == "" {
		return Decision{Allowed: false, DeniedBy: "invalid_input", Reason: "target host is empty"}
	}

	if spacePerm.LocalOnly {
		return Decision{
			Allowed:  false,
			DeniedBy: "egress_policy",
			Reason:   fmt.Sprintf("space %q enforces local_only; external egress to %q is blocked", spacePerm.SpaceSlug, host),
		}
	}

	for _, allowed := range manifestPerms.EgressDomains {
		pat := strings.ToLower(strings.TrimSpace(allowed))
		if pat == host {
			return Decision{Allowed: true, Reason: fmt.Sprintf("host %q matches egress domain %q", host, pat)}
		}
		if strings.HasPrefix(pat, "*.") {
			suffix := pat[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return Decision{Allowed: true, Reason: fmt.Sprintf("host %q matches wildcard egress domain %q", host, pat)}
			}
		}
	}
	return Decision{
		Allowed:  false,
		DeniedBy: "egress_policy",
		Reason:   fmt.Sprintf("host %q is not in manifest egressDomains whitelist", host),
	}
}

func containsScope(scopes []string, target string) bool {
	for _, s := range scopes {
		if s == target {
			return true
		}
	}
	return false
}
