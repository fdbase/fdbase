package imcard

import (
	"fmt"
	"net"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Space permission levels matching space_grants.permission.
const (
	SpacePermNone  = "none"
	SpacePermRead  = "read"
	SpacePermWrite = "write"
	SpacePermAdmin = "admin"

	// ScopeKBWriteOwnProvider restricts an extension to writing knowledge chunks
	// strictly under its own namespace: source_provider == "ext:" + slug.
	ScopeKBWriteOwnProvider = "kb:write_own_provider"
)

// SpacePermission describes either a user's personal grant or a group chat's bound grant
// on a specific Space.
type SpacePermission struct {
	SpaceID    string   `json:"space_id"`
	SpaceSlug  string   `json:"space_slug,omitempty"`
	Permission string   `json:"permission"` // "none" | "read" | "write" | "admin"
	Scopes     []string `json:"scopes,omitempty"`
	LocalOnly  bool     `json:"local_only,omitempty"`
}

// GroupPermissionResult is the deterministic output of IntersectGroupPermission, enforcing
// the FDBase group-chat anti-privilege-escalation intersection model:
//
//	EffectivePerm = InitiatorRBAC ∩ UserSpacePerm ∩ GroupBoundSpacePerm
type GroupPermissionResult struct {
	Allowed             bool     `json:"allowed"`
	SpaceID             string   `json:"space_id,omitempty"`
	EffectivePermission string   `json:"effective_permission"`
	EffectiveScopes     []string `json:"effective_scopes,omitempty"`
	LocalOnly           bool     `json:"local_only"`
	DeniedReason        string   `json:"denied_reason,omitempty"`
}

// SpaceGrant represents the permissions granted to a user/extension within a specific Space.
type SpaceGrant struct {
	SpaceSlug     string   `json:"space_slug"`
	Role          string   `json:"role,omitempty"`
	Scopes        []string `json:"scopes"`
	AllowCrossRef bool     `json:"allow_cross_ref,omitempty"`
	LocalOnly     bool     `json:"local_only,omitempty"`
}

// PolicyDecision is the deterministic authorization outcome of the zero-trust intersection check:
//
//	EffectivePerm = Manifest.permissions ∩ UserRBAC ∩ SpaceGrants
type PolicyDecision struct {
	Allowed         bool     `json:"allowed"`
	Reason          string   `json:"reason"`
	DeniedBy        string   `json:"denied_by,omitempty"` // "invalid_input" | "manifest" | "user_rbac" | "space_grant" | "provider_isolation" | "egress_policy"
	EffectiveScopes []string `json:"effective_scopes,omitempty"`
}

var spacePermRank = map[string]int{
	SpacePermNone:  0,
	SpacePermRead:  1,
	SpacePermWrite: 2,
	SpacePermAdmin: 3,
}

// roleRank defines the authoritative RBAC hierarchy across channels and extensions (including fde).
var roleRank = map[string]int{
	extsdk.RoleViewer: 1,
	extsdk.RoleMember: 2,
	extsdk.RoleFDE:    2,
	extsdk.RoleAdmin:  3,
	extsdk.RoleOwner:  4,
}

// roleMaxSpacePerm bounds the highest space permission an org RBAC role may exercise in group chat.
var roleMaxSpacePerm = map[string]string{
	extsdk.RoleViewer: SpacePermRead,
	extsdk.RoleMember: SpacePermWrite,
	extsdk.RoleFDE:    SpacePermWrite,
	extsdk.RoleAdmin:  SpacePermAdmin,
	extsdk.RoleOwner:  SpacePermAdmin,
}

// roleAllowedScopes is the single authoritative scope ceiling per RBAC role (including fde).
var roleAllowedScopes = map[string]map[string]bool{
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
	extsdk.RoleFDE: {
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

func defaultScopesForSpacePerm(perm string) map[string]bool {
	switch perm {
	case SpacePermRead:
		return map[string]bool{
			"space:read": true,
			"kb:read":    true,
			"table:read": true,
			"conv:read":  true,
		}
	case SpacePermWrite:
		return map[string]bool{
			"space:read":      true,
			"space:write":     true,
			"kb:read":         true,
			"table:read":      true,
			"table:write":     true,
			"conv:read":       true,
			"conv:write":      true,
			"approval:create": true,
		}
	case SpacePermAdmin:
		return map[string]bool{
			"space:read":      true,
			"space:write":     true,
			"space:admin":     true,
			"kb:read":         true,
			"table:read":      true,
			"table:write":     true,
			"table:schema":    true,
			"conv:read":       true,
			"conv:write":      true,
			"approval:create": true,
			"approval:decide": true,
		}
	default:
		return nil
	}
}

func normalizeSpacePerm(raw string) (string, bool) {
	p := strings.ToLower(strings.TrimSpace(raw))
	if p == "" {
		return SpacePermNone, true
	}
	_, ok := spacePermRank[p]
	return p, ok
}

func scopesForPermission(sp SpacePermission, normPerm string) map[string]bool {
	base := defaultScopesForSpacePerm(normPerm)
	if len(base) == 0 {
		return nil
	}
	if len(sp.Scopes) == 0 {
		return base
	}
	out := make(map[string]bool, len(sp.Scopes))
	for _, s := range sp.Scopes {
		s = strings.TrimSpace(s)
		if s == "" || strings.Contains(s, "*") {
			continue
		}
		if base[s] {
			out[s] = true
		}
	}
	return out
}

// IntersectGroupPermission enforces FDBase Channel Plugin Protocol v1.0 group-chat
// anti-privilege-escalation rules:
//   - A group chat MUST be bound to a single non-empty groupSpacePerm.SpaceID.
//   - The initiator must hold a valid org RBAC role and access to that same space.
//   - Effective permission & scopes are strictly the 3-way intersection:
//     userRole RBAC ∩ userSpacePerm ∩ groupSpacePerm.
//   - LocalOnly is OR-combined so stricter data-residency policy always wins.
func IntersectGroupPermission(userRole string, userSpacePerm, groupSpacePerm SpacePermission) GroupPermissionResult {
	localOnly := userSpacePerm.LocalOnly || groupSpacePerm.LocalOnly

	groupSpaceID := strings.TrimSpace(groupSpacePerm.SpaceID)
	if groupSpaceID == "" {
		return GroupPermissionResult{
			Allowed:             false,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "group chat must be bound to a single space_id",
		}
	}

	userSpaceID := strings.TrimSpace(userSpacePerm.SpaceID)
	if userSpaceID != "" && userSpaceID != groupSpaceID {
		return GroupPermissionResult{
			Allowed:             false,
			SpaceID:             groupSpaceID,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "user space grant does not match group bound space_id",
		}
	}

	role := strings.ToLower(strings.TrimSpace(userRole))
	roleScopes, roleOK := roleAllowedScopes[role]
	if !roleOK {
		return GroupPermissionResult{
			Allowed:             false,
			SpaceID:             groupSpaceID,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "unknown initiator RBAC role",
		}
	}

	uPerm, uOK := normalizeSpacePerm(userSpacePerm.Permission)
	gPerm, gOK := normalizeSpacePerm(groupSpacePerm.Permission)
	if !uOK || !gOK {
		return GroupPermissionResult{
			Allowed:             false,
			SpaceID:             groupSpaceID,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "invalid space permission level",
		}
	}

	effectivePerm := minSpacePerm(roleMaxSpacePerm[role], uPerm, gPerm)
	if effectivePerm == SpacePermNone {
		return GroupPermissionResult{
			Allowed:             false,
			SpaceID:             groupSpaceID,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "no overlapping space permission between initiator and group",
		}
	}

	uScopes := scopesForPermission(userSpacePerm, uPerm)
	gScopes := scopesForPermission(groupSpacePerm, gPerm)

	effectiveScopes := make([]string, 0)
	for s := range roleScopes {
		if uScopes[s] && gScopes[s] {
			effectiveScopes = append(effectiveScopes, s)
		}
	}
	sort.Strings(effectiveScopes)

	if len(effectiveScopes) == 0 {
		return GroupPermissionResult{
			Allowed:             false,
			SpaceID:             groupSpaceID,
			EffectivePermission: SpacePermNone,
			LocalOnly:           localOnly,
			DeniedReason:        "empty effective scope intersection",
		}
	}

	return GroupPermissionResult{
		Allowed:             true,
		SpaceID:             groupSpaceID,
		EffectivePermission: effectivePerm,
		EffectiveScopes:     effectiveScopes,
		LocalOnly:           localOnly,
	}
}

// UserRBACScopes returns a sorted list of scopes permitted for the given RBAC role.
func UserRBACScopes(userRole string) []string {
	allowed, ok := roleAllowedScopes[strings.ToLower(strings.TrimSpace(userRole))]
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

// EffectiveExtensionScopes computes the strict 3-way intersection:
//
//	Manifest.permissions.scopes ∩ UserRBAC(userRole) ∩ SpaceGrant.Scopes
//
// Wildcard scopes are never expanded to prevent privilege escalation.
func EffectiveExtensionScopes(manifestPerms extsdk.Permissions, userRole string, spacePerm SpaceGrant) []string {
	role := strings.ToLower(strings.TrimSpace(userRole))
	userAllowed, ok := roleAllowedScopes[role]
	if !ok {
		return nil
	}
	if manifestPerms.RequiredRole != "" {
		reqRank, reqOK := roleRank[strings.ToLower(strings.TrimSpace(manifestPerms.RequiredRole))]
		if !reqOK || roleRank[role] < reqRank {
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

// EvaluateExtensionPolicy enforces FDBase Zero-Trust Capability Intersection:
//
//	EffectivePerm = Manifest.permissions ∩ UserRBAC ∩ SpaceGrants
//
// For knowledge base writes (`kb:write_own_provider`), it strictly enforces provider
// ownership: targetProvider MUST equal "ext:" + extensionSlug.
func EvaluateExtensionPolicy(
	extensionSlug string,
	manifestPerms extsdk.Permissions,
	userRole string,
	spacePerm SpaceGrant,
	requestedScope string,
	targetProvider string,
) PolicyDecision {
	if strings.TrimSpace(extensionSlug) == "" {
		return PolicyDecision{Allowed: false, DeniedBy: "invalid_input", Reason: "extension slug is required"}
	}
	if strings.TrimSpace(requestedScope) == "" {
		return PolicyDecision{Allowed: false, DeniedBy: "invalid_input", Reason: "requested scope is required"}
	}

	role := strings.ToLower(strings.TrimSpace(userRole))
	userRank, ok := roleRank[role]
	if !ok {
		return PolicyDecision{
			Allowed:  false,
			DeniedBy: "user_rbac",
			Reason:   fmt.Sprintf("unknown user RBAC role %q", userRole),
		}
	}

	effective := EffectiveExtensionScopes(manifestPerms, role, spacePerm)

	if manifestPerms.RequiredRole != "" {
		reqRank, reqOK := roleRank[strings.ToLower(strings.TrimSpace(manifestPerms.RequiredRole))]
		if !reqOK {
			return PolicyDecision{
				Allowed:         false,
				DeniedBy:        "manifest",
				Reason:          fmt.Sprintf("manifest declares invalid requiredRole %q", manifestPerms.RequiredRole),
				EffectiveScopes: effective,
			}
		}
		if userRank < reqRank {
			return PolicyDecision{
				Allowed:         false,
				DeniedBy:        "user_rbac",
				Reason:          fmt.Sprintf("user role %q does not meet manifest requiredRole %q", userRole, manifestPerms.RequiredRole),
				EffectiveScopes: effective,
			}
		}
	}

	if !containsScope(manifestPerms.Scopes, requestedScope) {
		return PolicyDecision{
			Allowed:         false,
			DeniedBy:        "manifest",
			Reason:          fmt.Sprintf("extension manifest does not declare scope %q", requestedScope),
			EffectiveScopes: effective,
		}
	}

	if !roleAllowedScopes[role][requestedScope] {
		return PolicyDecision{
			Allowed:         false,
			DeniedBy:        "user_rbac",
			Reason:          fmt.Sprintf("user role %q is not permitted scope %q", userRole, requestedScope),
			EffectiveScopes: effective,
		}
	}

	if !containsScope(spacePerm.Scopes, requestedScope) {
		return PolicyDecision{
			Allowed:         false,
			DeniedBy:        "space_grant",
			Reason:          fmt.Sprintf("space %q has not granted scope %q", spacePerm.SpaceSlug, requestedScope),
			EffectiveScopes: effective,
		}
	}

	if requestedScope == ScopeKBWriteOwnProvider || strings.HasPrefix(requestedScope, "kb:write") {
		ownProvider := "ext:" + extensionSlug
		if targetProvider != ownProvider {
			return PolicyDecision{
				Allowed:         false,
				DeniedBy:        "provider_isolation",
				Reason:          fmt.Sprintf("scope %q only permits writing targetProvider %q, got %q", requestedScope, ownProvider, targetProvider),
				EffectiveScopes: effective,
			}
		}
	}

	return PolicyDecision{
		Allowed:         true,
		Reason:          "allowed by Manifest ∩ UserRBAC ∩ SpaceGrants",
		EffectiveScopes: effective,
	}
}

// EvaluateManifestPolicy is a convenience wrapper around EvaluateExtensionPolicy taking a *extsdk.Manifest directly.
func EvaluateManifestPolicy(
	m *extsdk.Manifest,
	userRole string,
	spacePerm SpaceGrant,
	requestedScope string,
	targetProvider string,
) PolicyDecision {
	if m == nil {
		return PolicyDecision{Allowed: false, DeniedBy: "invalid_input", Reason: "manifest is nil"}
	}
	return EvaluateExtensionPolicy(m.Slug, m.Permissions, userRole, spacePerm, requestedScope, targetProvider)
}

// EvaluateExtensionEgress checks whether an extension is permitted to connect to targetHost
// under both manifest.permissions.egressDomains and space local_only constraints.
func EvaluateExtensionEgress(manifestPerms extsdk.Permissions, spacePerm SpaceGrant, targetHost string) PolicyDecision {
	host := strings.ToLower(strings.TrimSpace(targetHost))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if host == "" {
		return PolicyDecision{Allowed: false, DeniedBy: "invalid_input", Reason: "target host is empty"}
	}

	if spacePerm.LocalOnly {
		return PolicyDecision{
			Allowed:  false,
			DeniedBy: "egress_policy",
			Reason:   fmt.Sprintf("space %q enforces local_only; external egress to %q is blocked", spacePerm.SpaceSlug, host),
		}
	}

	for _, allowed := range manifestPerms.EgressDomains {
		pat := strings.ToLower(strings.TrimSpace(allowed))
		if pat == host {
			return PolicyDecision{Allowed: true, Reason: fmt.Sprintf("host %q matches egress domain %q", host, pat)}
		}
		if strings.HasPrefix(pat, "*.") {
			suffix := pat[1:]
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return PolicyDecision{Allowed: true, Reason: fmt.Sprintf("host %q matches wildcard egress domain %q", host, pat)}
			}
		}
	}
	return PolicyDecision{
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

func minSpacePerm(perms ...string) string {
	best := SpacePermAdmin
	bestRank := spacePermRank[best]
	for _, p := range perms {
		r, ok := spacePermRank[p]
		if !ok {
			return SpacePermNone
		}
		if r < bestRank {
			bestRank = r
			best = p
		}
	}
	return best
}
