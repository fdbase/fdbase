package kbconnectors

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// SpaceGrantSnapshot captures the effective Layer 1 space_grants and owner for a space.
type SpaceGrantSnapshot struct {
	OrgID      string
	SpaceID    string
	OwnerID    string
	OrgGranted bool
	DeptGrants map[string]bool
	UserGrants map[string]bool
}

// ResolvedExternalACL holds FDBase users and departments resolved from external connector principals.
type ResolvedExternalACL struct {
	UserIDs      map[string]bool
	DeptIDs      map[string]bool
	UserDeptByID map[string]string
}

// LoadSpaceGrantSnapshot queries Layer 1 core tables (spaces, space_grants) to build
// the authoritative FDBase space grant envelope for ACL intersection.
func LoadSpaceGrantSnapshot(ctx context.Context, pool *pgxpool.Pool, spaceID string) (SpaceGrantSnapshot, error) {
	snap := SpaceGrantSnapshot{
		SpaceID:    spaceID,
		DeptGrants: make(map[string]bool),
		UserGrants: make(map[string]bool),
	}
	if pool == nil {
		return snap, ErrDatabaseRequired
	}

	var ownerID *string
	if err := pool.QueryRow(ctx, `
		SELECT org_id::text, owner_id::text
		FROM spaces
		WHERE id = $1::uuid
	`, spaceID).Scan(&snap.OrgID, &ownerID); err != nil {
		return snap, fmt.Errorf("load space grants owner: %w", err)
	}
	if ownerID != nil && strings.TrimSpace(*ownerID) != "" {
		snap.OwnerID = strings.TrimSpace(*ownerID)
		snap.UserGrants[snap.OwnerID] = true
	}

	rows, err := pool.Query(ctx, `
		SELECT subject_type, subject_id::text
		FROM space_grants
		WHERE space_id = $1::uuid
	`, spaceID)
	if err != nil {
		return snap, fmt.Errorf("load space_grants: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var subType, subID string
		if err := rows.Scan(&subType, &subID); err != nil {
			return snap, err
		}
		subID = strings.TrimSpace(subID)
		if subID == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(subType)) {
		case "org":
			snap.OrgGranted = true
		case "department":
			snap.DeptGrants[subID] = true
		case "user":
			snap.UserGrants[subID] = true
		}
	}
	return snap, rows.Err()
}

// ResolveExternalACLPrincipals resolves a document's external ACL principal strings against
// connector-provided subject mappings and Layer 1 identity tables (user_identities, departments, users).
func ResolveExternalACLPrincipals(
	ctx context.Context,
	pool *pgxpool.Pool,
	orgID string,
	docPrincipals []string,
	mappings []extsdk.ExternalACLSubjectMapping,
) (ResolvedExternalACL, error) {
	out := ResolvedExternalACL{
		UserIDs:      make(map[string]bool),
		DeptIDs:      make(map[string]bool),
		UserDeptByID: make(map[string]string),
	}
	if len(docPrincipals) == 0 || pool == nil {
		return out, nil
	}

	// Index connector-supplied mappings by external_principal (case-sensitive + trimmed).
	byPrincipal := make(map[string][]extsdk.ExternalACLSubjectMapping, len(mappings))
	for _, m := range mappings {
		key := strings.TrimSpace(m.ExternalPrincipal)
		if key != "" {
			byPrincipal[key] = append(byPrincipal[key], m)
		}
	}

	type extUserLookup struct {
		provider   string
		tenantKey  string
		externalID string
	}
	var userLookups []extUserLookup
	var emailLookups []string
	var deptExternalIDs []string
	var directUserIDs []string
	var directDeptIDs []string

	for _, raw := range docPrincipals {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}

		// 1. Direct FDBase principal tokens (if already mapped by plugin or caller).
		if strings.HasPrefix(p, extsdk.PrincipalPrefixUser) {
			if uid := strings.TrimSpace(strings.TrimPrefix(p, extsdk.PrincipalPrefixUser)); uid != "" {
				directUserIDs = append(directUserIDs, uid)
			}
			continue
		}
		if strings.HasPrefix(p, extsdk.PrincipalPrefixDept) {
			if did := strings.TrimSpace(strings.TrimPrefix(p, extsdk.PrincipalPrefixDept)); did != "" {
				directDeptIDs = append(directDeptIDs, did)
			}
			continue
		}
		if strings.HasPrefix(p, extsdk.PrincipalPrefixEmail) {
			if em := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(p, extsdk.PrincipalPrefixEmail))); em != "" {
				emailLookups = append(emailLookups, em)
			}
			continue
		}

		// 2. Explicit mappings returned by connector.resolve_acl.
		if matched, ok := byPrincipal[p]; ok {
			for _, m := range matched {
				switch strings.ToLower(strings.TrimSpace(m.SubjectType)) {
				case "user":
					if extID := strings.TrimSpace(m.ExternalID); extID != "" && strings.TrimSpace(m.Provider) != "" {
						userLookups = append(userLookups, extUserLookup{
							provider:   strings.TrimSpace(m.Provider),
							tenantKey:  strings.TrimSpace(m.TenantKey),
							externalID: extID,
						})
					}
					if em := strings.ToLower(strings.TrimSpace(m.Email)); em != "" {
						emailLookups = append(emailLookups, em)
					}
				case "department":
					if extID := strings.TrimSpace(m.ExternalID); extID != "" {
						deptExternalIDs = append(deptExternalIDs, extID)
					}
				}
			}
			continue
		}

		// 3. Fallback parsing for canonical ext_user:<provider>:<ext_id> and ext_dept:<provider>:<ext_dept_id>.
		if strings.HasPrefix(p, extsdk.PrincipalPrefixExtUser) {
			rest := strings.TrimPrefix(p, extsdk.PrincipalPrefixExtUser)
			if idx := strings.IndexByte(rest, ':'); idx > 0 && idx < len(rest)-1 {
				userLookups = append(userLookups, extUserLookup{
					provider:   strings.TrimSpace(rest[:idx]),
					externalID: strings.TrimSpace(rest[idx+1:]),
				})
			}
		} else if strings.HasPrefix(p, extsdk.PrincipalPrefixExtDept) {
			rest := strings.TrimPrefix(p, extsdk.PrincipalPrefixExtDept)
			if idx := strings.IndexByte(rest, ':'); idx > 0 && idx < len(rest)-1 {
				deptExternalIDs = append(deptExternalIDs, strings.TrimSpace(rest[idx+1:]))
			}
		}
	}

	// Verify direct user IDs belong to orgID and capture their department_id.
	if len(directUserIDs) > 0 {
		rows, err := pool.Query(ctx, `
			SELECT id::text, COALESCE(department_id::text, '')
			FROM users
			WHERE org_id = $1::uuid AND status = 'active' AND id::text = ANY($2::text[])
		`, orgID, directUserIDs)
		if err != nil {
			return out, fmt.Errorf("resolve direct users: %w", err)
		}
		for rows.Next() {
			var uid, did string
			if err := rows.Scan(&uid, &did); err != nil {
				rows.Close()
				return out, err
			}
			out.UserIDs[uid] = true
			if did != "" {
				out.UserDeptByID[uid] = did
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return out, err
		}
	}

	// Resolve user_identities lookups.
	for _, lk := range userLookups {
		var uid, did string
		var err error
		if lk.tenantKey != "" {
			err = pool.QueryRow(ctx, `
				SELECT u.id::text, COALESCE(u.department_id::text, '')
				FROM user_identities ui
				JOIN users u ON u.id = ui.user_id
				WHERE u.org_id = $1::uuid AND u.status = 'active'
				  AND ui.provider = $2 AND ui.tenant_key = $3 AND ui.external_uid = $4
				LIMIT 1
			`, orgID, lk.provider, lk.tenantKey, lk.externalID).Scan(&uid, &did)
		} else {
			err = pool.QueryRow(ctx, `
				SELECT u.id::text, COALESCE(u.department_id::text, '')
				FROM user_identities ui
				JOIN users u ON u.id = ui.user_id
				WHERE u.org_id = $1::uuid AND u.status = 'active'
				  AND ui.provider = $2 AND ui.external_uid = $3
				LIMIT 1
			`, orgID, lk.provider, lk.externalID).Scan(&uid, &did)
		}
		if err == nil && uid != "" {
			out.UserIDs[uid] = true
			if did != "" {
				out.UserDeptByID[uid] = did
			}
		}
	}

	// Resolve users by normalized email within orgID.
	if len(emailLookups) > 0 {
		rows, err := pool.Query(ctx, `
			SELECT id::text, COALESCE(department_id::text, '')
			FROM users
			WHERE org_id = $1::uuid AND status = 'active' AND lower(email) = ANY($2::text[])
		`, orgID, emailLookups)
		if err != nil {
			return out, fmt.Errorf("resolve email users: %w", err)
		}
		for rows.Next() {
			var uid, did string
			if err := rows.Scan(&uid, &did); err != nil {
				rows.Close()
				return out, err
			}
			out.UserIDs[uid] = true
			if did != "" {
				out.UserDeptByID[uid] = did
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return out, err
		}
	}

	// Verify direct department IDs belong to orgID.
	if len(directDeptIDs) > 0 {
		rows, err := pool.Query(ctx, `
			SELECT id::text
			FROM departments
			WHERE org_id = $1::uuid AND id::text = ANY($2::text[])
		`, orgID, directDeptIDs)
		if err != nil {
			return out, fmt.Errorf("resolve direct departments: %w", err)
		}
		for rows.Next() {
			var did string
			if err := rows.Scan(&did); err != nil {
				rows.Close()
				return out, err
			}
			out.DeptIDs[did] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return out, err
		}
	}

	// Resolve external department IDs via Layer 1 departments(org_id, external_dept_id).
	if len(deptExternalIDs) > 0 {
		rows, err := pool.Query(ctx, `
			SELECT id::text
			FROM departments
			WHERE org_id = $1::uuid AND external_dept_id = ANY($2::text[])
		`, orgID, deptExternalIDs)
		if err != nil {
			return out, fmt.Errorf("resolve external departments: %w", err)
		}
		for rows.Next() {
			var did string
			if err := rows.Scan(&did); err != nil {
				rows.Close()
				return out, err
			}
			out.DeptIDs[did] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return out, err
		}
	}

	return out, nil
}

// ComputeAllowedPrincipals computes the projected allowed_principals TEXT[] by intersecting
// external document ACL principals with FDBase space_grants.
//
// Security invariant:
//   - In "intersection" (default) and "strict_external" modes, an empty external ACL produces
//     an empty allowed_principals slice (fail-closed: zero unintended leakage).
//   - A user or department MUST satisfy BOTH external ACL and FDBase space_grants.
func ComputeAllowedPrincipals(mode string, space SpaceGrantSnapshot, extACL ResolvedExternalACL) []string {
	normMode := strings.ToLower(strings.TrimSpace(mode))
	if normMode == "" {
		normMode = extsdk.ConnectorACLMirrorIntersection
	}

	allowed := make(map[string]struct{})

	if normMode == extsdk.ConnectorACLMirrorSpaceOnly {
		if space.OrgGranted && space.OrgID != "" {
			allowed[extsdk.PrincipalPrefixOrg+space.OrgID] = struct{}{}
		}
		for did := range space.DeptGrants {
			if did != "" {
				allowed[extsdk.PrincipalPrefixDept+did] = struct{}{}
			}
		}
		for uid := range space.UserGrants {
			if uid != "" {
				allowed[extsdk.PrincipalPrefixUser+uid] = struct{}{}
			}
		}
		return sortedKeys(allowed)
	}

	// Intersection & strict_external modes:
	// Project only FDBase users and departments present in BOTH external ACL and space_grants.
	for uid := range extACL.UserIDs {
		if uid == "" {
			continue
		}
		deptID := extACL.UserDeptByID[uid]
		inSpace := space.OrgGranted ||
			space.UserGrants[uid] ||
			(space.OwnerID != "" && space.OwnerID == uid) ||
			(deptID != "" && space.DeptGrants[deptID])
		if inSpace {
			allowed[extsdk.PrincipalPrefixUser+uid] = struct{}{}
		}
	}

	for did := range extACL.DeptIDs {
		if did == "" {
			continue
		}
		if space.OrgGranted || space.DeptGrants[did] {
			allowed[extsdk.PrincipalPrefixDept+did] = struct{}{}
		}
	}

	return sortedKeys(allowed)
}

// BuildCallerPrincipals constructs the caller's canonical principal tokens (`user:<id>`,
// optional `dept:<id>`, and `org:<id>`) for PostgreSQL GIN array overlap checks:
//
//	WHERE allowed_principals && $caller_principals
func BuildCallerPrincipals(ctx context.Context, pool *pgxpool.Pool, orgID, userID string) ([]string, error) {
	uid := strings.TrimSpace(userID)
	oid := strings.TrimSpace(orgID)
	if uid == "" {
		return nil, nil
	}

	principals := map[string]struct{}{
		extsdk.PrincipalPrefixUser + uid: {},
	}
	if oid != "" {
		principals[extsdk.PrincipalPrefixOrg+oid] = struct{}{}
	}
	if pool == nil {
		return sortedKeys(principals), nil
	}

	var dbOrgID, deptID string
	err := pool.QueryRow(ctx, `
		SELECT org_id::text, COALESCE(department_id::text, '')
		FROM users
		WHERE id = $1::uuid AND status = 'active'
	`, uid).Scan(&dbOrgID, &deptID)
	if err != nil {
		return nil, fmt.Errorf("lookup caller principals: %w", err)
	}
	if oid != "" && dbOrgID != oid {
		return nil, ErrNotFound
	}
	if dbOrgID != "" {
		principals[extsdk.PrincipalPrefixOrg+dbOrgID] = struct{}{}
	}
	if deptID != "" {
		principals[extsdk.PrincipalPrefixDept+deptID] = struct{}{}
	}
	return sortedKeys(principals), nil
}

func sortedKeys(m map[string]struct{}) []string {
	if len(m) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
