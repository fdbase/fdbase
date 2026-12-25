package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ACLEntry represents a single subject rule in kb_acl_entries.
type ACLEntry struct {
	ID          string `json:"id,omitempty"`
	PolicyID    string `json:"policy_id,omitempty"`
	SubjectType string `json:"subject_type"` // "department" | "user"
	SubjectID   string `json:"subject_id"`
	Effect      string `json:"effect"`     // "allow" | "deny"
	Permission  string `json:"permission"` // "read" | "write" | "admin"
}

// ACLPolicy represents a folder or file ACL policy in kb_acl_policies with its entries.
type ACLPolicy struct {
	ID         string     `json:"id"`
	SpaceID    string     `json:"space_id"`
	SpaceSlug  string     `json:"space_slug,omitempty"`
	TargetKind string     `json:"target_kind"` // "folder" | "file"
	TargetPath string     `json:"target_path"`
	Mode       string     `json:"mode"` // "inherit" | "restricted"
	UpdatedBy  string     `json:"updated_by,omitempty"`
	UpdatedAt  time.Time  `json:"updated_at"`
	Entries    []ACLEntry `json:"entries"`
}

// UpsertACLPolicyInput configures PUT /api/v1/spaces/{slug}/kb/acl.
type UpsertACLPolicyInput struct {
	TargetKind string     `json:"target_kind"`
	TargetPath string     `json:"target_path"`
	Mode       string     `json:"mode"`
	Entries    []ACLEntry `json:"entries"`
}

// CallerIdentity describes the authenticated caller for intersection ACL checks.
type CallerIdentity struct {
	OrgID        string
	UserID       string
	DepartmentID string
	Role         string
}

// CallerFromContext extracts CallerIdentity from an authenticated HTTP/Cordis context.
func CallerFromContext(ctx context.Context) (CallerIdentity, bool) {
	p, ok := coreauth.PrincipalFromContext(ctx)
	if !ok {
		return CallerIdentity{}, false
	}
	deptID := ""
	if p.User.DepartmentID != nil {
		deptID = strings.TrimSpace(*p.User.DepartmentID)
	}
	return CallerIdentity{
		OrgID:        strings.TrimSpace(p.Org.ID),
		UserID:       strings.TrimSpace(p.User.ID),
		DepartmentID: deptID,
		Role:         strings.TrimSpace(p.User.Role),
	}, true
}

// BuildCallerPrincipals constructs standard principal identifiers for private/DM retrieval
// (matching space_file_fts.allowed_principals GIN array format).
func BuildCallerPrincipals(spaceID, userID, deptID string) []string {
	out := make([]string, 0, 3)
	if sid := strings.TrimSpace(spaceID); sid != "" {
		out = append(out, "space:"+sid)
	}
	if uid := strings.TrimSpace(userID); uid != "" {
		out = append(out, "user:"+uid)
	}
	if did := strings.TrimSpace(deptID); did != "" {
		out = append(out, "dept:"+did)
	}
	return out
}

// IsPublicChannelVisibility reports whether a conversation visibility represents a
// space-wide public #channel ("space") subject to DECISIONS #20 minimal public visibility.
func IsPublicChannelVisibility(visibility string) bool {
	return strings.EqualFold(strings.TrimSpace(visibility), "space")
}

// BuildPublicChannelPrincipals implements DECISIONS #20 (zero-leak default in public #channels):
// narrows caller principals strictly to ['space:<space_id>'] so high-privilege members
// cannot leak restricted documents via @Agent inside public space channels.
func BuildPublicChannelPrincipals(spaceID string) []string {
	sid := strings.TrimSpace(spaceID)
	if sid == "" {
		return []string{}
	}
	return []string{"space:" + sid}
}

func aclPermRank(perm string) int {
	switch strings.ToLower(strings.TrimSpace(perm)) {
	case ACLPermRead:
		return 1
	case ACLPermWrite:
		return 2
	case ACLPermAdmin:
		return 3
	default:
		return 0
	}
}

func rankToACLPerm(rank int) string {
	switch rank {
	case 1:
		return ACLPermRead
	case 2:
		return ACLPermWrite
	case 3:
		return ACLPermAdmin
	default:
		return ""
	}
}

func minACLPerm(a, b string) string {
	ra, rb := aclPermRank(a), aclPermRank(b)
	if ra == 0 || rb == 0 {
		return ""
	}
	if ra < rb {
		return rankToACLPerm(ra)
	}
	return rankToACLPerm(rb)
}

func normalizeACLTargetPath(targetKind, rawPath string) (string, error) {
	kind := strings.ToLower(strings.TrimSpace(targetKind))
	switch kind {
	case ACLTargetFolder:
		p, err := normalizeParentPath(rawPath)
		if err != nil {
			return "", err
		}
		return p, nil
	case ACLTargetFile:
		p, err := sanitizeRelPath(rawPath, false)
		if err != nil {
			return "", err
		}
		return p, nil
	default:
		return "", fmt.Errorf("%w: target_kind must be folder or file", ErrInvalidInput)
	}
}

// loadSpaceRestrictedPolicies loads all mode='restricted' ACL policies and their entries for spaceID
// in a single query for O(1) batched evaluation across tree listings and path checks.
func (s *VFSService) loadSpaceRestrictedPolicies(ctx context.Context, spaceID string) ([]ACLPolicy, error) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT p.id::text, p.space_id::text, p.target_kind, p.target_path, p.mode,
		       COALESCE(p.updated_by::text, ''), p.updated_at,
		       COALESCE(e.id::text, ''), COALESCE(e.subject_type, ''),
		       COALESCE(e.subject_id::text, ''), COALESCE(e.effect, ''), COALESCE(e.permission, '')
		FROM kb_acl_policies p
		LEFT JOIN kb_acl_entries e ON e.policy_id = p.id
		WHERE p.space_id = $1::uuid AND p.mode = 'restricted'
		ORDER BY length(p.target_path) DESC, p.target_kind ASC, p.id ASC
	`, spaceID)
	if err != nil {
		return nil, fmt.Errorf("kb: query restricted acl policies: %w", err)
	}
	defer rows.Close()

	byID := make(map[string]int)
	var out []ACLPolicy
	for rows.Next() {
		var (
			pid, sid, kind, tpath, mode, updatedBy string
			updatedAt                              time.Time
			eid, sType, sID, effect, perm          string
		)
		if err := rows.Scan(
			&pid, &sid, &kind, &tpath, &mode, &updatedBy, &updatedAt,
			&eid, &sType, &sID, &effect, &perm,
		); err != nil {
			return nil, fmt.Errorf("kb: scan restricted acl policy: %w", err)
		}
		idx, ok := byID[pid]
		if !ok {
			idx = len(out)
			byID[pid] = idx
			out = append(out, ACLPolicy{
				ID:         pid,
				SpaceID:    sid,
				TargetKind: kind,
				TargetPath: tpath,
				Mode:       mode,
				UpdatedBy:  updatedBy,
				UpdatedAt:  updatedAt.UTC(),
				Entries:    []ACLEntry{},
			})
		}
		if eid != "" {
			out[idx].Entries = append(out[idx].Entries, ACLEntry{
				ID:          eid,
				PolicyID:    pid,
				SubjectType: sType,
				SubjectID:   sID,
				Effect:      effect,
				Permission:  perm,
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// policyCoversPath returns true if policy p applies to relPath (as exact match or ancestor folder).
// isDir indicates whether relPath itself is a folder.
func policyCoversPath(p ACLPolicy, relPath string, isDir bool) bool {
	if p.TargetKind == ACLTargetFile {
		return !isDir && p.TargetPath == relPath
	}
	// TargetKind == "folder"
	if p.TargetPath == "" {
		return true
	}
	if relPath == p.TargetPath {
		return true
	}
	return strings.HasPrefix(relPath, p.TargetPath+"/")
}

// evalSingleRestrictedPolicy evaluates caller against one restricted policy's entries.
// Explicit deny always overrides allow. Returns "" when access is denied.
func evalSingleRestrictedPolicy(p ACLPolicy, caller CallerIdentity) string {
	bestRank := 0
	for _, e := range p.Entries {
		matched := false
		switch e.SubjectType {
		case ACLSubjectUser:
			matched = caller.UserID != "" && strings.EqualFold(e.SubjectID, caller.UserID)
		case ACLSubjectDepartment:
			matched = caller.DepartmentID != "" && strings.EqualFold(e.SubjectID, caller.DepartmentID)
		}
		if !matched {
			continue
		}
		if e.Effect == ACLEffectDeny {
			return ""
		}
		if e.Effect == ACLEffectAllow {
			if r := aclPermRank(e.Permission); r > bestRank {
				bestRank = r
			}
		}
	}
	return rankToACLPerm(bestRank)
}

// evaluatePathWithPolicies computes strict intersection:
// EffectivePerm(u, path) = min(L1 SpacePerm(u, s), PathACL(u, path)).
// Never amplifies L1 space_grants; evaluates every restricted policy on the ancestor chain.
func evaluatePathWithPolicies(policies []ACLPolicy, relPath string, isDir bool, caller CallerIdentity, l1SpacePerm string) (effectivePerm string, nearestScopeID string) {
	if aclPermRank(l1SpacePerm) == 0 {
		return "", ""
	}
	effective := strings.ToLower(strings.TrimSpace(l1SpacePerm))
	for _, p := range policies {
		if p.Mode != ACLModeRestricted {
			continue
		}
		if !policyCoversPath(p, relPath, isDir) {
			continue
		}
		if nearestScopeID == "" {
			nearestScopeID = p.ID
		}
		pathPerm := evalSingleRestrictedPolicy(p, caller)
		effective = minACLPerm(effective, pathPerm)
		if effective == "" {
			return "", nearestScopeID
		}
	}
	return effective, nearestScopeID
}

// ResolveCallerSpacePerm resolves the caller's L1 space permission via core/auth.
// Returns "" if caller has no L1 access or belongs to a different organization.
func (s *VFSService) ResolveCallerSpacePerm(ctx context.Context, space spaceRecord, caller CallerIdentity) (string, error) {
	if caller.OrgID != "" && space.OrgID != "" && !strings.EqualFold(caller.OrgID, space.OrgID) {
		return "", nil
	}
	if s.auth == nil {
		// Unauthenticated/no-auth test harness mode falls back to admin only when no auth service is wired.
		return ACLPermAdmin, nil
	}
	if caller.UserID == "" {
		return "", nil
	}
	perm, err := s.auth.EffectiveSpacePerm(ctx, caller.UserID, space.ID)
	if err != nil {
		return "", err
	}
	return perm, nil
}

// ResolveCallerSpacePermByID is a convenient exported wrapper around ResolveCallerSpacePerm
// for Layer 2/compose providers that only hold spaceID & orgID.
func (s *VFSService) ResolveCallerSpacePermByID(ctx context.Context, spaceID, orgID string, caller CallerIdentity) (string, error) {
	return s.ResolveCallerSpacePerm(ctx, spaceRecord{ID: spaceID, OrgID: orgID}, caller)
}

// ResolveCallerIdentity extracts CallerIdentity from ctx or extsdk.Principal,
// enriching DepartmentID from PG users when not present in context.
func (s *VFSService) ResolveCallerIdentity(ctx context.Context, principal extsdk.Principal) CallerIdentity {
	if caller, ok := CallerFromContext(ctx); ok && caller.UserID != "" {
		if caller.DepartmentID == "" && s != nil && s.pool != nil {
			if deptID, err := s.lookupUserDepartment(ctx, caller.OrgID, caller.UserID); err == nil {
				caller.DepartmentID = deptID
			}
		}
		return caller
	}
	caller := CallerIdentity{
		OrgID:  strings.TrimSpace(principal.OrgID),
		UserID: strings.TrimSpace(principal.UserID),
		Role:   strings.TrimSpace(principal.Role),
	}
	if principal.Attrs != nil {
		if dept, ok := principal.Attrs["department_id"].(string); ok {
			caller.DepartmentID = strings.TrimSpace(dept)
		}
	}
	if caller.DepartmentID == "" && caller.UserID != "" && s != nil && s.pool != nil {
		if deptID, err := s.lookupUserDepartment(ctx, caller.OrgID, caller.UserID); err == nil {
			caller.DepartmentID = deptID
		}
	}
	return caller
}

// EvaluatePathACL computes EffectivePerm(caller, relPath) = min(L1 SpacePerm, PathACL).
// Always normalizes relPath before matching restricted policies so variants like ./secret/doc.md,
// /secret/doc.md, secret//doc.md, or a/../secret/doc.md can never bypass ACL rules.
func (s *VFSService) EvaluatePathACL(ctx context.Context, spaceID, relPath string, isDir bool, caller CallerIdentity, l1SpacePerm string) (string, string, error) {
	if aclPermRank(l1SpacePerm) == 0 {
		return "", "", ErrACLForbidden
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return "", "", err
	}
	kind := ACLTargetFile
	if isDir {
		kind = ACLTargetFolder
	}
	normPath, normErr := normalizeACLTargetPath(kind, relPath)
	if normErr != nil {
		// Fail closed: if a cleaned path probe falls under a restricted policy, return 403 Forbidden;
		// otherwise reject the malformed/traversal path directly with ErrInvalidPath.
		probe := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
		probe = strings.TrimLeft(probe, "/")
		probe = path.Clean(probe)
		if probe == "." {
			probe = ""
		}
		if probe != ".." && !strings.HasPrefix(probe, "../") && len(policies) > 0 {
			if eff, scopeID := evaluatePathWithPolicies(policies, probe, isDir, caller, l1SpacePerm); eff == "" {
				return "", scopeID, ErrACLForbidden
			}
		}
		return "", "", normErr
	}
	eff, scopeID := evaluatePathWithPolicies(policies, normPath, isDir, caller, l1SpacePerm)
	if eff == "" {
		return "", scopeID, ErrACLForbidden
	}
	return eff, scopeID, nil
}

// ResolveRestoreTargetPaths resolves all affected rel_paths for a restore request
// (by trash_batch_id, version_id, file_id, or path) so HTTP routes enforce path ACL before mutating.
func (s *VFSService) ResolveRestoreTargetPaths(ctx context.Context, spaceID, fileID, relPath, versionID, trashBatchID string) ([]string, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	out := make([]string, 0, 2)
	addUnique := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		for _, existing := range out {
			if existing == p {
				return
			}
		}
		out = append(out, p)
	}

	if bid := strings.TrimSpace(trashBatchID); bid != "" {
		if _, err := uuid.Parse(bid); err == nil {
			rows, err := s.pool.Query(ctx, `
				SELECT rel_path FROM space_files WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid
				UNION
				SELECT rel_path FROM space_folders WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid
			`, spaceID, bid)
			if err != nil {
				return nil, fmt.Errorf("kb: resolve restore targets by trash_batch_id: %w", err)
			}
			defer rows.Close()
			for rows.Next() {
				var p string
				if err := rows.Scan(&p); err != nil {
					return nil, fmt.Errorf("kb: scan restore target: %w", err)
				}
				addUnique(p)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("kb: iterate restore targets: %w", err)
			}
		}
		return out, nil
	}

	if vid := strings.TrimSpace(versionID); vid != "" {
		if _, err := uuid.Parse(vid); err == nil {
			var p string
			err := s.pool.QueryRow(ctx, `
				SELECT f.rel_path
				FROM space_file_versions v
				JOIN space_files f ON f.id = v.file_id
				WHERE v.id = $1::uuid AND f.space_id = $2::uuid
				LIMIT 1
			`, vid, spaceID).Scan(&p)
			if err == nil {
				addUnique(p)
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return nil, fmt.Errorf("kb: resolve restore target by version_id: %w", err)
			}
		}
		if rp := strings.TrimSpace(relPath); rp != "" {
			addUnique(rp)
		}
		return out, nil
	}

	if fid := strings.TrimSpace(fileID); fid != "" {
		if _, err := uuid.Parse(fid); err == nil {
			var p string
			err := s.pool.QueryRow(ctx, `
				SELECT rel_path FROM space_files WHERE id = $1::uuid AND space_id = $2::uuid LIMIT 1
			`, fid, spaceID).Scan(&p)
			if err == nil {
				addUnique(p)
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return nil, fmt.Errorf("kb: resolve restore target by file_id: %w", err)
			}
		} else {
			// RestoreFile treats non-UUID file_id as a rel_path fallback; enforce path ACL on it too.
			addUnique(fid)
		}
	}
	if rp := strings.TrimSpace(relPath); rp != "" {
		addUnique(rp)
	}
	return out, nil
}

// EnforcePathACL enforces EffectivePerm(caller, relPath) >= requiredPerm.
func (s *VFSService) EnforcePathACL(ctx context.Context, spaceID, relPath string, isDir bool, caller CallerIdentity, l1SpacePerm, requiredPerm string) (string, error) {
	eff, _, err := s.EvaluatePathACL(ctx, spaceID, relPath, isDir, caller, l1SpacePerm)
	if err != nil {
		return "", err
	}
	if aclPermRank(eff) < aclPermRank(requiredPerm) {
		return "", ErrACLForbidden
	}
	return eff, nil
}

// EnforcePublicChannelPathACL enforces DECISIONS #20 zero-leak default for public #channels
// (visibility='space'): only paths NOT covered by any mode='restricted' ACL policy are readable,
// regardless of whether the invoking user is an org owner/admin or explicitly allowed on the path.
// Always caps the effective permission to ACLPermRead so unpublished drafts are not exposed.
func (s *VFSService) EnforcePublicChannelPathACL(ctx context.Context, spaceID, relPath string, isDir bool, l1SpacePerm string) (string, error) {
	if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermRead) {
		return "", ErrACLForbidden
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return "", err
	}
	kind := ACLTargetFile
	if isDir {
		kind = ACLTargetFolder
	}
	normPath, normErr := normalizeACLTargetPath(kind, relPath)
	if normErr != nil {
		return "", normErr
	}
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, normPath, isDir) {
			return "", ErrACLForbidden
		}
	}
	return ACLPermRead, nil
}

// FilterTreeEntriesForPublicChannel prunes ALL entries covered by any mode='restricted' policy
// for DECISIONS #20 public #channel listings (even when invoked by an owner/admin).
func (s *VFSService) FilterTreeEntriesForPublicChannel(ctx context.Context, spaceID string, entries []TreeEntry, l1SpacePerm string) ([]TreeEntry, error) {
	if aclPermRank(l1SpacePerm) < aclPermRank(ACLPermRead) {
		return []TreeEntry{}, nil
	}
	if len(entries) == 0 {
		return entries, nil
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return nil, err
	}
	if len(policies) == 0 {
		return entries, nil
	}
	filtered := make([]TreeEntry, 0, len(entries))
	for _, entry := range entries {
		restricted := false
		for _, p := range policies {
			if p.Mode == ACLModeRestricted && policyCoversPath(p, entry.RelPath, entry.IsDir) {
				restricted = true
				break
			}
		}
		if !restricted {
			filtered = append(filtered, entry)
		}
	}
	return filtered, nil
}

// EnforceMoveACL enforces intersection ACL for move/rename operations and prevents
// non-admin writers from declassifying restricted files/folders by moving them outside
// a restricted policy scope or relocating restricted policy roots.
func (s *VFSService) EnforceMoveACL(ctx context.Context, spaceID, fromPath, toPath string, caller CallerIdentity, l1SpacePerm string) error {
	srcEff, _, err := s.EvaluatePathACL(ctx, spaceID, fromPath, false, caller, l1SpacePerm)
	if err != nil {
		return err
	}
	if aclPermRank(srcEff) < aclPermRank(ACLPermWrite) {
		return ErrACLForbidden
	}
	dstEff, _, err := s.EvaluatePathACL(ctx, spaceID, toPath, false, caller, l1SpacePerm)
	if err != nil {
		return err
	}
	if aclPermRank(dstEff) < aclPermRank(ACLPermWrite) {
		return ErrACLForbidden
	}

	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return err
	}
	if len(policies) == 0 {
		return nil
	}

	srcClean, srcErr := sanitizeRelPath(fromPath, false)
	dstClean, dstErr := sanitizeRelPath(toPath, false)
	if srcErr != nil || dstErr != nil {
		return ErrACLForbidden
	}

	requiresAdmin := false
	for _, p := range policies {
		if p.Mode != ACLModeRestricted {
			continue
		}
		// Policy attached directly to src or nested under src/ (moving a restricted policy root/subtree).
		if p.TargetPath == srcClean || strings.HasPrefix(p.TargetPath, srcClean+"/") {
			requiresAdmin = true
			break
		}
		// Ancestor restricted folder covering src that does NOT also cover dst (escaping restricted scope -> declassification).
		if p.TargetKind == ACLTargetFolder && policyCoversPath(p, srcClean, false) && !policyCoversPath(p, dstClean, false) {
			requiresAdmin = true
			break
		}
	}
	if requiresAdmin {
		if aclPermRank(srcEff) < aclPermRank(ACLPermAdmin) || aclPermRank(dstEff) < aclPermRank(ACLPermAdmin) {
			return ErrACLForbidden
		}
	}
	return nil
}

// rewriteACLPoliciesForMoveTx cascades kb_acl_policies.target_path rewrites inside the move transaction
// so moving a restricted file or folder never strips its ACL policy.
func (s *VFSService) rewriteACLPoliciesForMoveTx(ctx context.Context, tx pgx.Tx, spaceID, srcClean, dstClean string, isDir bool) error {
	if s == nil || !s.hasGovernanceTables(ctx) {
		return nil
	}
	if !isDir {
		_, err := tx.Exec(ctx, `
			UPDATE kb_acl_policies
			SET target_path = $3, updated_at = now()
			WHERE space_id = $1::uuid AND target_kind = 'file' AND target_path = $2
		`, spaceID, srcClean, dstClean)
		if err != nil {
			return fmt.Errorf("kb: rewrite file acl policy path: %w", err)
		}
		return nil
	}
	srcPrefixLike := escapeLikePrefix(srcClean) + "/%"
	_, err := tx.Exec(ctx, `
		UPDATE kb_acl_policies
		SET target_path = $3 || substr(target_path, char_length($2) + 1),
		    updated_at = now()
		WHERE space_id = $1::uuid
		  AND (target_path = $2 OR target_path LIKE $4 ESCAPE '\')
	`, spaceID, srcClean, dstClean, srcPrefixLike)
	if err != nil {
		return fmt.Errorf("kb: rewrite subtree acl policy paths: %w", err)
	}
	return nil
}

// rewriteFTSRelPathForMoveTx keeps space_file_fts.rel_path atomically synchronized with space_files on move.
func (s *VFSService) rewriteFTSRelPathForMoveTx(ctx context.Context, tx pgx.Tx, spaceID, srcClean, dstClean string, isDir bool) error {
	if s == nil || !s.hasGovernanceTables(ctx) {
		return nil
	}
	if !isDir {
		_, err := tx.Exec(ctx, `
			UPDATE space_file_fts
			SET rel_path = $3, updated_at = now()
			WHERE space_id = $1::uuid AND rel_path = $2
		`, spaceID, srcClean, dstClean)
		if err != nil {
			return fmt.Errorf("kb: rewrite file fts rel_path: %w", err)
		}
		return nil
	}
	srcPrefixLike := escapeLikePrefix(srcClean) + "/%"
	_, err := tx.Exec(ctx, `
		UPDATE space_file_fts
		SET rel_path = $3 || substr(rel_path, char_length($2) + 1),
		    updated_at = now()
		WHERE space_id = $1::uuid
		  AND rel_path LIKE $4 ESCAPE '\'
	`, spaceID, srcClean, dstClean, srcPrefixLike)
	if err != nil {
		return fmt.Errorf("kb: rewrite subtree fts rel_path: %w", err)
	}
	return nil
}

// FilterTreeEntriesForCaller prunes restricted folder/file entries that caller cannot read.
func (s *VFSService) FilterTreeEntriesForCaller(ctx context.Context, spaceID string, entries []TreeEntry, caller CallerIdentity, l1SpacePerm string) ([]TreeEntry, error) {
	if aclPermRank(l1SpacePerm) == 0 {
		return []TreeEntry{}, nil
	}
	if len(entries) == 0 {
		return entries, nil
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return nil, err
	}
	if len(policies) == 0 {
		return entries, nil
	}
	filtered := make([]TreeEntry, 0, len(entries))
	for _, entry := range entries {
		eff, scopeID := evaluatePathWithPolicies(policies, entry.RelPath, entry.IsDir, caller, l1SpacePerm)
		if aclPermRank(eff) < aclPermRank(ACLPermRead) {
			continue
		}
		if scopeID != "" {
			entry.ACLRestricted = true
		}
		filtered = append(filtered, entry)
	}
	return filtered, nil
}

// ComputeAllowedPrincipals materializes standard allowed_principals TEXT[] for relPath:
//   - Inherit space visibility -> ['space:<space_id>']
//   - Restricted policy chain  -> ['dept:<did>', 'user:<uid>', ...] minus explicit deny, intersected across chain.
func (s *VFSService) ComputeAllowedPrincipals(ctx context.Context, space spaceRecord, relPath string) (string, []string, error) {
	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
	if err != nil {
		return "", nil, err
	}
	return s.computeAllowedPrincipalsWithPolicies(ctx, space, relPath, policies)
}

func (s *VFSService) computeAllowedPrincipalsWithPolicies(ctx context.Context, space spaceRecord, relPath string, policies []ACLPolicy) (string, []string, error) {
	return s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, relPath, policies, nil)
}

func (s *VFSService) computeAllowedPrincipalsWithPoliciesCached(
	ctx context.Context,
	space spaceRecord,
	relPath string,
	policies []ACLPolicy,
	userDeptCache map[string]string,
) (string, []string, error) {
	var matching []ACLPolicy
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, relPath, false) {
			matching = append(matching, p)
		}
	}
	if len(matching) == 0 {
		return "", []string{"space:" + space.ID}, nil
	}

	nearestScopeID := matching[0].ID

	// Build allowed principal set for each restricted policy, then intersect across the chain.
	var current map[string]struct{}
	for _, p := range matching {
		pSet, err := s.principalsForSinglePolicy(ctx, space.OrgID, p, userDeptCache)
		if err != nil {
			return "", nil, err
		}
		if current == nil {
			current = pSet
			continue
		}
		next, err := s.intersectPrincipalSets(ctx, space.OrgID, current, pSet, userDeptCache)
		if err != nil {
			return "", nil, err
		}
		current = next
		if len(current) == 0 {
			break
		}
	}

	out := make([]string, 0, len(current))
	for k := range current {
		out = append(out, k)
	}
	sort.Strings(out)
	return nearestScopeID, out, nil
}

func (s *VFSService) principalsForSinglePolicy(ctx context.Context, orgID string, p ACLPolicy, userDeptCache map[string]string) (map[string]struct{}, error) {
	denyUsers := make(map[string]struct{})
	denyDepts := make(map[string]struct{})
	allowUsers := make(map[string]struct{})
	allowDepts := make(map[string]struct{})

	for _, e := range p.Entries {
		switch e.Effect {
		case ACLEffectDeny:
			if e.SubjectType == ACLSubjectUser {
				denyUsers[e.SubjectID] = struct{}{}
			} else if e.SubjectType == ACLSubjectDepartment {
				denyDepts[e.SubjectID] = struct{}{}
			}
		case ACLEffectAllow:
			if aclPermRank(e.Permission) == 0 {
				continue
			}
			if e.SubjectType == ACLSubjectUser {
				allowUsers[e.SubjectID] = struct{}{}
			} else if e.SubjectType == ACLSubjectDepartment {
				allowDepts[e.SubjectID] = struct{}{}
			}
		}
	}

	result := make(map[string]struct{})

	// Process allowed departments (minus denied departments; expand if a member user is explicitly denied).
	for deptID := range allowDepts {
		if _, denied := denyDepts[deptID]; denied {
			continue
		}
		if len(denyUsers) > 0 && s.pool != nil {
			hasConflictingDeniedUser, err := s.deptHasAnyUser(ctx, orgID, deptID, denyUsers)
			if err != nil {
				return nil, err
			}
			if hasConflictingDeniedUser {
				memberIDs, err := s.listDeptUsersExcluding(ctx, orgID, deptID, denyUsers)
				if err != nil {
					return nil, err
				}
				for _, uid := range memberIDs {
					result["user:"+uid] = struct{}{}
				}
				continue
			}
		}
		result["dept:"+deptID] = struct{}{}
	}

	// Process allowed individual users (minus denied users and users whose department is denied).
	for uid := range allowUsers {
		if _, denied := denyUsers[uid]; denied {
			continue
		}
		if len(denyDepts) > 0 && s.pool != nil {
			deptID, err := s.lookupUserDepartmentCached(ctx, orgID, uid, userDeptCache)
			if err == nil && deptID != "" {
				if _, deptDenied := denyDepts[deptID]; deptDenied {
					continue
				}
			}
		}
		result["user:"+uid] = struct{}{}
	}

	return result, nil
}

func (s *VFSService) intersectPrincipalSets(ctx context.Context, orgID string, a, b map[string]struct{}, userDeptCache map[string]string) (map[string]struct{}, error) {
	out := make(map[string]struct{})
	for k := range a {
		if _, ok := b[k]; ok {
			out[k] = struct{}{}
		}
	}
	// Handle user-vs-dept overlap: if a has user:U and b has dept:D (or vice versa) where U belongs to D, keep user:U.
	checkCross := func(userSide, deptSide map[string]struct{}) {
		for k := range userSide {
			if !strings.HasPrefix(k, "user:") {
				continue
			}
			if _, exists := out[k]; exists {
				continue
			}
			uid := strings.TrimPrefix(k, "user:")
			deptID, err := s.lookupUserDepartmentCached(ctx, orgID, uid, userDeptCache)
			if err == nil && deptID != "" {
				if _, ok := deptSide["dept:"+deptID]; ok {
					out[k] = struct{}{}
				}
			}
		}
	}
	if s.pool != nil {
		checkCross(a, b)
		checkCross(b, a)
	}
	return out, nil
}

func (s *VFSService) deptHasAnyUser(ctx context.Context, orgID, deptID string, userSet map[string]struct{}) (bool, error) {
	ids := make([]string, 0, len(userSet))
	for uid := range userSet {
		ids = append(ids, uid)
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM users
			WHERE org_id = $1::uuid AND department_id = $2::uuid AND id = ANY($3::uuid[])
		)
	`, orgID, deptID, ids).Scan(&exists)
	return exists, err
}

func (s *VFSService) listDeptUsersExcluding(ctx context.Context, orgID, deptID string, exclude map[string]struct{}) ([]string, error) {
	excl := make([]string, 0, len(exclude))
	for uid := range exclude {
		excl = append(excl, uid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text FROM users
		WHERE org_id = $1::uuid AND department_id = $2::uuid AND status = 'active'
		  AND NOT (id = ANY($3::uuid[]))
	`, orgID, deptID, excl)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (s *VFSService) lookupUserDepartmentCached(ctx context.Context, orgID, userID string, cache map[string]string) (string, error) {
	if cache != nil {
		if deptID, ok := cache[strings.ToLower(userID)]; ok {
			return deptID, nil
		}
	}
	deptID, err := s.lookupUserDepartment(ctx, orgID, userID)
	if err == nil && cache != nil {
		cache[strings.ToLower(userID)] = deptID
	}
	return deptID, err
}

func (s *VFSService) preloadPolicyUserDepartments(ctx context.Context, orgID string, policies []ACLPolicy) map[string]string {
	cache := make(map[string]string)
	if s == nil || s.pool == nil || len(policies) == 0 {
		return cache
	}
	uidSet := make(map[string]struct{})
	for _, p := range policies {
		for _, e := range p.Entries {
			if e.SubjectType == ACLSubjectUser {
				if _, err := uuid.Parse(e.SubjectID); err == nil {
					uidSet[strings.ToLower(e.SubjectID)] = struct{}{}
				}
			}
		}
	}
	if len(uidSet) == 0 {
		return cache
	}
	uids := make([]string, 0, len(uidSet))
	for uid := range uidSet {
		uids = append(uids, uid)
		cache[uid] = "" // default empty if user has no department or doesn't exist
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, COALESCE(department_id::text, '')
		FROM users
		WHERE org_id = $1::uuid AND id = ANY($2::uuid[])
	`, orgID, uids)
	if err != nil {
		return cache
	}
	defer rows.Close()
	for rows.Next() {
		var uid, deptID string
		if rows.Scan(&uid, &deptID) == nil {
			cache[strings.ToLower(uid)] = deptID
		}
	}
	return cache
}

func (s *VFSService) lookupUserDepartment(ctx context.Context, orgID, userID string) (string, error) {
	var deptID string
	err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(department_id::text, '') FROM users
		WHERE org_id = $1::uuid AND id = $2::uuid
		LIMIT 1
	`, orgID, userID).Scan(&deptID)
	if err != nil {
		return "", err
	}
	return deptID, nil
}

func (s *VFSService) verifySubjectsInOrgBatch(ctx context.Context, orgID string, userIDs, deptIDs []string) error {
	if len(userIDs) > 0 {
		rows, err := s.pool.Query(ctx, `
			SELECT id::text FROM users WHERE org_id = $1::uuid AND id = ANY($2::uuid[])
		`, orgID, userIDs)
		if err != nil {
			return fmt.Errorf("kb: verify acl user subjects: %w", err)
		}
		found := make(map[string]bool, len(userIDs))
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				found[strings.ToLower(id)] = true
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, uid := range userIDs {
			if !found[strings.ToLower(uid)] {
				return fmt.Errorf("%w: user %s does not belong to organization", ErrACLForbidden, uid)
			}
		}
	}
	if len(deptIDs) > 0 {
		rows, err := s.pool.Query(ctx, `
			SELECT id::text FROM departments WHERE org_id = $1::uuid AND id = ANY($2::uuid[])
		`, orgID, deptIDs)
		if err != nil {
			return fmt.Errorf("kb: verify acl department subjects: %w", err)
		}
		found := make(map[string]bool, len(deptIDs))
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				found[strings.ToLower(id)] = true
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, did := range deptIDs {
			if !found[strings.ToLower(did)] {
				return fmt.Errorf("%w: department %s does not belong to organization", ErrACLForbidden, did)
			}
		}
	}
	return nil
}

func (s *VFSService) verifySubjectInOrg(ctx context.Context, orgID, subjectType, subjectID string) error {
	if _, err := uuid.Parse(subjectID); err != nil {
		return fmt.Errorf("%w: invalid subject_id %q", ErrInvalidInput, subjectID)
	}
	var exists bool
	switch subjectType {
	case ACLSubjectUser:
		err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM users WHERE id = $1::uuid AND org_id = $2::uuid)
		`, subjectID, orgID).Scan(&exists)
		if err != nil {
			return fmt.Errorf("kb: verify acl user subject: %w", err)
		}
		if !exists {
			return fmt.Errorf("%w: user %s does not belong to organization", ErrACLForbidden, subjectID)
		}
	case ACLSubjectDepartment:
		err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1::uuid AND org_id = $2::uuid)
		`, subjectID, orgID).Scan(&exists)
		if err != nil {
			return fmt.Errorf("kb: verify acl department subject: %w", err)
		}
		if !exists {
			return fmt.Errorf("%w: department %s does not belong to organization", ErrACLForbidden, subjectID)
		}
	default:
		return fmt.Errorf("%w: subject_type must be department or user", ErrInvalidInput)
	}
	return nil
}

// ListACLPolicies returns ACL policies in spaceSlug, optionally filtered by target_kind / target_path.
func (s *VFSService) ListACLPolicies(ctx context.Context, spaceSlug, targetKind, targetPath string) ([]ACLPolicy, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	kindFilter := strings.ToLower(strings.TrimSpace(targetKind))
	pathFilter := strings.TrimSpace(targetPath)
	if kindFilter != "" && kindFilter != ACLTargetFolder && kindFilter != ACLTargetFile {
		return nil, fmt.Errorf("%w: target_kind must be folder or file", ErrInvalidInput)
	}
	if pathFilter != "" && kindFilter != "" {
		norm, err := normalizeACLTargetPath(kindFilter, pathFilter)
		if err != nil {
			return nil, err
		}
		pathFilter = norm
	}

	rows, err := s.pool.Query(ctx, `
		SELECT p.id::text, p.space_id::text, p.target_kind, p.target_path, p.mode,
		       COALESCE(p.updated_by::text, ''), p.updated_at,
		       COALESCE(e.id::text, ''), COALESCE(e.subject_type, ''),
		       COALESCE(e.subject_id::text, ''), COALESCE(e.effect, ''), COALESCE(e.permission, '')
		FROM kb_acl_policies p
		LEFT JOIN kb_acl_entries e ON e.policy_id = p.id
		WHERE p.space_id = $1::uuid
		  AND ($2 = '' OR p.target_kind = $2)
		  AND ($3 = '' OR p.target_path = $3)
		ORDER BY p.target_kind ASC, p.target_path ASC, e.subject_type ASC, e.subject_id ASC
	`, space.ID, kindFilter, pathFilter)
	if err != nil {
		return nil, fmt.Errorf("kb: list acl policies: %w", err)
	}
	defer rows.Close()

	byID := make(map[string]int)
	out := make([]ACLPolicy, 0)
	for rows.Next() {
		var (
			pid, sid, kind, tpath, mode, updatedBy string
			updatedAt                              time.Time
			eid, sType, sID, effect, perm          string
		)
		if err := rows.Scan(
			&pid, &sid, &kind, &tpath, &mode, &updatedBy, &updatedAt,
			&eid, &sType, &sID, &effect, &perm,
		); err != nil {
			return nil, fmt.Errorf("kb: scan acl policy: %w", err)
		}
		idx, ok := byID[pid]
		if !ok {
			idx = len(out)
			byID[pid] = idx
			out = append(out, ACLPolicy{
				ID:         pid,
				SpaceID:    sid,
				SpaceSlug:  space.Slug,
				TargetKind: kind,
				TargetPath: tpath,
				Mode:       mode,
				UpdatedBy:  updatedBy,
				UpdatedAt:  updatedAt.UTC(),
				Entries:    []ACLEntry{},
			})
		}
		if eid != "" {
			out[idx].Entries = append(out[idx].Entries, ACLEntry{
				ID:          eid,
				PolicyID:    pid,
				SubjectType: sType,
				SubjectID:   sID,
				Effect:      effect,
				Permission:  perm,
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// UpsertACLPolicy atomically creates or replaces a folder/file ACL policy and its entries,
// reprojects allowed_principals across all affected files, and emits kb.doc.acl_changed.
func (s *VFSService) UpsertACLPolicy(ctx context.Context, spaceSlug, actorID string, in UpsertACLPolicyInput) (*ACLPolicy, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	kind := strings.ToLower(strings.TrimSpace(in.TargetKind))
	normPath, err := normalizeACLTargetPath(kind, in.TargetPath)
	if err != nil {
		return nil, err
	}
	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	if mode == "" {
		mode = ACLModeInherit
	}
	if mode != ACLModeInherit && mode != ACLModeRestricted {
		return nil, fmt.Errorf("%w: mode must be inherit or restricted", ErrInvalidInput)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	// Validate every entry and batch-verify subjects belong to space's organization (anti cross-tenant IDOR).
	cleanEntries := make([]ACLEntry, 0, len(in.Entries))
	seenSubj := make(map[string]struct{}, len(in.Entries))
	var userIDs, deptIDs []string
	for _, raw := range in.Entries {
		st := strings.ToLower(strings.TrimSpace(raw.SubjectType))
		sid := strings.TrimSpace(raw.SubjectID)
		eff := strings.ToLower(strings.TrimSpace(raw.Effect))
		if eff == "" {
			eff = ACLEffectAllow
		}
		perm := strings.ToLower(strings.TrimSpace(raw.Permission))
		if perm == "" {
			perm = ACLPermRead
		}
		if eff != ACLEffectAllow && eff != ACLEffectDeny {
			return nil, fmt.Errorf("%w: effect must be allow or deny", ErrInvalidInput)
		}
		if aclPermRank(perm) == 0 {
			return nil, fmt.Errorf("%w: permission must be read, write, or admin", ErrInvalidInput)
		}
		if st != ACLSubjectUser && st != ACLSubjectDepartment {
			return nil, fmt.Errorf("%w: subject_type must be department or user", ErrInvalidInput)
		}
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid subject_id %q", ErrInvalidInput, sid)
		}
		key := st + ":" + strings.ToLower(sid)
		if _, dup := seenSubj[key]; dup {
			continue
		}
		seenSubj[key] = struct{}{}
		if st == ACLSubjectUser {
			userIDs = append(userIDs, sid)
		} else {
			deptIDs = append(deptIDs, sid)
		}
		cleanEntries = append(cleanEntries, ACLEntry{
			SubjectType: st,
			SubjectID:   sid,
			Effect:      eff,
			Permission:  perm,
		})
	}
	if err := s.verifySubjectsInOrgBatch(ctx, space.OrgID, userIDs, deptIDs); err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin upsert acl tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var policy ACLPolicy
	err = tx.QueryRow(ctx, `
		INSERT INTO kb_acl_policies (space_id, target_kind, target_path, mode, updated_by, updated_at)
		VALUES ($1::uuid, $2, $3, $4, $5::uuid, now())
		ON CONFLICT (space_id, target_kind, target_path)
		DO UPDATE SET
			mode = EXCLUDED.mode,
			updated_by = EXCLUDED.updated_by,
			updated_at = now()
		RETURNING id::text, space_id::text, target_kind, target_path, mode,
		          COALESCE(updated_by::text, ''), updated_at
	`, space.ID, kind, normPath, mode, nullableUUID(actorID)).Scan(
		&policy.ID, &policy.SpaceID, &policy.TargetKind, &policy.TargetPath, &policy.Mode,
		&policy.UpdatedBy, &policy.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("kb: upsert kb_acl_policies: %w", err)
	}
	policy.SpaceSlug = space.Slug
	policy.UpdatedAt = policy.UpdatedAt.UTC()

	if _, err := tx.Exec(ctx, `DELETE FROM kb_acl_entries WHERE policy_id = $1::uuid`, policy.ID); err != nil {
		return nil, fmt.Errorf("kb: clear old kb_acl_entries: %w", err)
	}

	policy.Entries = make([]ACLEntry, 0, len(cleanEntries))
	for _, e := range cleanEntries {
		var saved ACLEntry
		if err := tx.QueryRow(ctx, `
			INSERT INTO kb_acl_entries (policy_id, subject_type, subject_id, effect, permission)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5)
			RETURNING id::text, policy_id::text, subject_type, subject_id::text, effect, permission
		`, policy.ID, e.SubjectType, e.SubjectID, e.Effect, e.Permission).Scan(
			&saved.ID, &saved.PolicyID, &saved.SubjectType, &saved.SubjectID, &saved.Effect, &saved.Permission,
		); err != nil {
			return nil, fmt.Errorf("kb: insert kb_acl_entries: %w", err)
		}
		policy.Entries = append(policy.Entries, saved)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit upsert acl tx: %w", err)
	}

	affectedIDs, samplePrincipals, err := s.ReprojectACLForTarget(ctx, space, kind, normPath)
	if err != nil {
		return nil, err
	}
	s.publishACLEvent(ctx, space, policy.ID, kind, normPath, mode, affectedIDs, samplePrincipals, actorID)
	return &policy, nil
}

// DeleteACLPolicy deletes a folder/file ACL policy (by policyID or target_kind+target_path),
// reprojects allowed_principals across affected files, and emits kb.doc.acl_changed.
func (s *VFSService) DeleteACLPolicy(ctx context.Context, spaceSlug, actorID, policyID, targetKind, targetPath string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}

	var deletedID, deletedKind, deletedPath string
	if pid := strings.TrimSpace(policyID); pid != "" {
		if _, err := uuid.Parse(pid); err != nil {
			return fmt.Errorf("%w: invalid policy_id", ErrInvalidInput)
		}
		err = s.pool.QueryRow(ctx, `
			DELETE FROM kb_acl_policies
			WHERE id = $1::uuid AND space_id = $2::uuid
			RETURNING id::text, target_kind, target_path
		`, pid, space.ID).Scan(&deletedID, &deletedKind, &deletedPath)
	} else {
		kind := strings.ToLower(strings.TrimSpace(targetKind))
		normPath, nErr := normalizeACLTargetPath(kind, targetPath)
		if nErr != nil {
			return nErr
		}
		err = s.pool.QueryRow(ctx, `
			DELETE FROM kb_acl_policies
			WHERE space_id = $1::uuid AND target_kind = $2 AND target_path = $3
			RETURNING id::text, target_kind, target_path
		`, space.ID, kind, normPath).Scan(&deletedID, &deletedKind, &deletedPath)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrPolicyNotFound
		}
		return fmt.Errorf("kb: delete acl policy: %w", err)
	}

	affectedIDs, samplePrincipals, err := s.ReprojectACLForTarget(ctx, space, deletedKind, deletedPath)
	if err != nil {
		return err
	}
	s.publishACLEvent(ctx, space, deletedID, deletedKind, deletedPath, ACLModeInherit, affectedIDs, samplePrincipals, actorID)
	return nil
}

// ReprojectACLForTarget recalculates acl_scope_id and allowed_principals for every active file
// covered by (targetKind, targetPath) and updates both kb_doc_governance and space_file_fts.
func (s *VFSService) ReprojectACLForTarget(ctx context.Context, space spaceRecord, targetKind, targetPath string) ([]string, []string, error) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil, nil, nil
	}
	policies, err := s.loadSpaceRestrictedPolicies(ctx, space.ID)
	if err != nil {
		return nil, nil, err
	}

	var rows pgx.Rows
	if targetKind == ACLTargetFile {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, rel_path FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, space.ID, targetPath)
	} else if targetPath == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, rel_path FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
		`, space.ID)
	} else {
		prefix := escapeLikePrefix(targetPath) + "/%"
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, rel_path FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		`, space.ID, targetPath, prefix)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("kb: query affected files for acl reprojection: %w", err)
	}
	defer rows.Close()

	type fileRow struct {
		id      string
		relPath string
	}
	var files []fileRow
	for rows.Next() {
		var fr fileRow
		if err := rows.Scan(&fr.id, &fr.relPath); err != nil {
			return nil, nil, err
		}
		files = append(files, fr)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	// Preload user->department mappings once and memoize effective principals per distinct policy chain
	// so reprojecting a 1,000-file folder computes each distinct policy chain at most once.
	userDeptCache := s.preloadPolicyUserDepartments(ctx, space.OrgID, policies)
	type chainOutcome struct {
		scopeID    string
		principals []string
	}
	chainCache := make(map[string]chainOutcome)

	type fileProjection struct {
		id         string
		relPath    string
		scopeID    string
		principals []string
	}
	projections := make([]fileProjection, 0, len(files))
	affectedIDs := make([]string, 0, len(files))
	var representativePrincipals []string

	for _, f := range files {
		var keyB strings.Builder
		for _, p := range policies {
			if p.Mode == ACLModeRestricted && policyCoversPath(p, f.relPath, false) {
				keyB.WriteString(p.ID)
				keyB.WriteByte('|')
			}
		}
		chainKey := keyB.String()
		outcome, hit := chainCache[chainKey]
		if !hit {
			scopeID, principals, err := s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, f.relPath, policies, userDeptCache)
			if err != nil {
				return nil, nil, err
			}
			outcome = chainOutcome{scopeID: scopeID, principals: principals}
			chainCache[chainKey] = outcome
		}
		if representativePrincipals == nil {
			representativePrincipals = outcome.principals
		}
		affectedIDs = append(affectedIDs, f.id)
		projections = append(projections, fileProjection{
			id:         f.id,
			relPath:    f.relPath,
			scopeID:    outcome.scopeID,
			principals: outcome.principals,
		})
	}

	if len(projections) > 0 {
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("kb: begin acl reproject tx: %w", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		const batchChunk = 500
		for start := 0; start < len(projections); start += batchChunk {
			end := start + batchChunk
			if end > len(projections) {
				end = len(projections)
			}
			batch := &pgx.Batch{}
			for _, pr := range projections[start:end] {
				batch.Queue(`
					UPDATE kb_doc_governance
					SET acl_scope_id = $2::uuid, updated_at = now()
					WHERE file_id = $1::uuid
				`, pr.id, nullableUUID(pr.scopeID))
				batch.Queue(`
					INSERT INTO space_file_fts (file_id, space_id, rel_path, title, lifecycle_status, acl_scope_id, allowed_principals, updated_at)
					VALUES (
						$1::uuid, $2::uuid, $3, $3,
						COALESCE((SELECT lifecycle_status FROM kb_doc_governance WHERE file_id = $1::uuid), 'draft'),
						$4::uuid, $5::text[], now()
					)
					ON CONFLICT (file_id) DO UPDATE SET
						rel_path = EXCLUDED.rel_path,
						acl_scope_id = EXCLUDED.acl_scope_id,
						allowed_principals = EXCLUDED.allowed_principals,
						updated_at = now()
				`, pr.id, space.ID, pr.relPath, nullableUUID(pr.scopeID), pr.principals)
			}
			br := tx.SendBatch(ctx, batch)
			for i := 0; i < batch.Len(); i++ {
				if _, execErr := br.Exec(); execErr != nil {
					_ = br.Close()
					return nil, nil, fmt.Errorf("kb: batch reproject acl index: %w", execErr)
				}
			}
			if closeErr := br.Close(); closeErr != nil {
				return nil, nil, fmt.Errorf("kb: close acl reproject batch: %w", closeErr)
			}
		}

		if err := tx.Commit(ctx); err != nil {
			return nil, nil, fmt.Errorf("kb: commit acl reproject tx: %w", err)
		}
	}

	if representativePrincipals == nil {
		// Even when folder currently has 0 files, compute representative principals for the event.
		probe := targetPath
		if targetKind == ACLTargetFolder {
			if probe == "" {
				probe = "__probe__"
			} else {
				probe = probe + "/__probe__"
			}
		}
		_, representativePrincipals, _ = s.computeAllowedPrincipalsWithPoliciesCached(ctx, space, probe, policies, userDeptCache)
	}
	return affectedIDs, representativePrincipals, nil
}

func (s *VFSService) publishACLEvent(ctx context.Context, space spaceRecord, policyID, targetKind, targetPath, mode string, affectedFileIDs, allowedPrincipals []string, actorID string) {
	if mode == ACLModeRestricted {
		_ = s.OnACLPolicyTightened(ctx, space, targetKind, targetPath, actorID)
	}
	if s.eventBus == nil {
		return
	}
	if affectedFileIDs == nil {
		affectedFileIDs = []string{}
	}
	if allowedPrincipals == nil {
		allowedPrincipals = []string{}
	}
	data, err := json.Marshal(map[string]any{
		"space_id":           space.ID,
		"space_slug":         space.Slug,
		"policy_id":          policyID,
		"target_kind":        targetKind,
		"target_path":        targetPath,
		"mode":               mode,
		"affected_file_ids":  affectedFileIDs,
		"allowed_principals": allowedPrincipals,
		"actor_id":           actorID,
	})
	if err != nil {
		return
	}
	subjectURI := fmt.Sprintf("fdb://%s/kb/collection/%s", space.Slug, policyID)
	if len(affectedFileIDs) == 1 && targetKind == ACLTargetFile {
		subjectURI = BuildDocSourceURI(space.Slug, affectedFileIDs[0])
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        EventKBDocACLChanged,
		Source:      "/modules/kb/acl",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  subjectURI,
		Time:        s.now(),
		Data:        data,
	})
}
