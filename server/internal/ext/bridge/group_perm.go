package bridge

import (
	"sort"
	"strings"
)

// Space permission levels matching 0003_kernel_core.sql space_grants.permission.
const (
	SpacePermNone  = "none"
	SpacePermRead  = "read"
	SpacePermWrite = "write"
	SpacePermAdmin = "admin"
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

var spacePermRank = map[string]int{
	SpacePermNone:  0,
	SpacePermRead:  1,
	SpacePermWrite: 2,
	SpacePermAdmin: 3,
}

// roleMaxSpacePerm bounds the highest space permission an org RBAC role may exercise in group chat.
var roleMaxSpacePerm = map[string]string{
	"viewer": SpacePermRead,
	"member": SpacePermWrite,
	"fde":    SpacePermWrite,
	"admin":  SpacePermAdmin,
	"owner":  SpacePermAdmin,
}

var roleAllowedScopes = map[string]map[string]bool{
	"viewer": {
		"space:read": true,
		"kb:read":    true,
		"table:read": true,
		"conv:read":  true,
	},
	"member": {
		"space:read":      true,
		"space:write":     true,
		"kb:read":         true,
		"table:read":      true,
		"table:write":     true,
		"conv:read":       true,
		"conv:write":      true,
		"approval:create": true,
	},
	"fde": {
		"space:read":      true,
		"space:write":     true,
		"kb:read":         true,
		"table:read":      true,
		"table:write":     true,
		"conv:read":       true,
		"conv:write":      true,
		"approval:create": true,
	},
	"admin": {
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
	},
	"owner": {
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
	// When explicit scopes are provided, intersect with the permission level's allowed ceiling
	// so explicit scopes can only narrow, never escalate above sp.Permission.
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
